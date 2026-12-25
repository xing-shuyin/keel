/**
 * keel server entry.
 *
 * - Serves the built frontend (web/dist) in production; in dev, Vite serves it
 *   on :5173 and proxies /ws to this server.
 * - Exposes /api/health and a WebSocket endpoint at /ws carrying the chat
 *   protocol defined in protocol.ts.
 *
 * Env:
 *   KEEL_PORT     HTTP port (default 8787)
 *   KEEL_DATA_DIR where per-client UI state is stored (client-state.json,
 *   default: <home>/.pi-web). Chat sessions are NOT stored here — they live
 *   in the pi agent's global TUI session dir (~/.pi/agent/sessions/--<cwd>--/)
 *   via the SDK default, so this web UI, the dev instance, and the pi CLI/TUI
 *   all share one conversation list per project.
 *   PI_CODING_AGENT_DIR  pi config dir (auth/models/skills) — passed to the SDK
 */
// 必须排在所有 import 之前：先装上「Windows 不弹控制台」进程级开关，后面求值的模块
// （含 module 作用域里的 `promisify(execFile)` 捕获、插件里的 spawn）才都吃到它。
import "../shared/hide-console-windows.js";
import { migrateLegacyEnv } from "../shared/env-compat.js";
migrateLegacyEnv();
import { resolveDefaultDataDir } from "../shared/data-dir.js";
import { sleep } from "./async-utils.js";
import { createPendingCheckpointStore } from "./pending-checkpoint-store.js";
import { SessionDirectory } from "./session-directory.js";
import { runConversationMigration } from "./migration/startup.js";
import "./patch-remote-catalog.js";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { registerPromptTemplateRoutes } from "./prompt-templates.js";
import { registerGlobalPromptRoutes } from "./global-prompt-files.js";
import { createQuickAskRuntime, registerQuickAskRoutes } from "./quick-ask.js";
import { registerRecapRoutes } from "./recap.js";
import { registerComposerCompleteRoutes } from "./composer-complete.js";
import { QuickAskError, readQuickAskHistoryConversation } from "./quick-ask-context.js";
import { SandboxManager } from "./sandbox-service.js";
import { registerSystemScreenshotRoutes } from "./system-screenshot.js";
import { registerEngineUpdateRoutes } from "./engine-update.js";
import { createServer } from "node:http";
import { proxyHttp, type ProxyHit } from "./http-proxy.js";
import { createConnection } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { registerTtsRoutes } from "./tts-routes.js";
import { getSharedMemoryService, registerMemoryRoutes } from "./memory/index.js";
import { getSharedNotificationService, registerNotificationRoutes } from "./notifications.js";
import { registerConversationImportRoutes } from "./conversation-import-routes.js";
import { registerCustomCliRoutes } from "./custom-cli-routes.js";
import { registerModelUsageRoutes } from "./model-usage-routes.js";
import express from "express";
import { mobileOriginAuthorized, type MobileOriginOptions } from "./mobile-origin.js";
import { createMobilePushService } from "./mobile-push.js";
import { WebSocketServer } from "ws";
import { VERSION, getAgentDir } from "@earendil-works/pi-coding-agent";
import { sdkCopies, sdkOriginNote } from "./sdk-origin.js";
import { createGroupRouterModelDirectory } from "./group-router-models.js";
import { ApprovalRulesStore } from "./core/runtime/approval-rules.js";
import { resolveServerLang, type ServerLang } from "./core/runtime/i18n.js";
import { BackgroundTaskService } from "./background-task-service.js";
import { CoreUiBridges } from "./core-ui-bridge-adapter.js";
import { ClientStateStore } from "./client-state.js";
import { WS_MAX_PAYLOAD_BYTES } from "./payload-limits.js";
import { isLoopbackHost } from "./host-guard.js";
import { registerFileTransferRoutes } from "./file-transfer-routes.js";
import { startControlServer } from "./control-socket.js";
import { scheduleUploadCleanup } from "./uploads.js";
import { ensureWindowsBash, prependWindowsBashToPath } from "./ensure-bash.js";
import { augmentNodePath, augmentNodePathFromShell } from "./node-path.js";
import { OFFICIAL_THEME_CATALOG_URL } from "./theme-catalog.js";
import { isManaged } from "./managed.js";
import { launchOrigin, toServiceInfo } from "./launch-origin.js";
import { classifyKernelInstall, describeKernelInstall } from "./kernel-identity.js";
import { isTabAllowed, parseTabs } from "./tabs.js";
import { nativeCliDiscoveryHandler } from "./native-cli-routes.js";
import { listPacks } from "./locales.js";
import { PluginManager } from "./plugins.js";
import { PluginInstaller } from "./plugin-installer.js";
import { McpProjectRuntimeRegistry } from "./mcp-project-runtime.js";
import { createDeviceLanAccess } from "./device-center/device-lan-access.js";
import { isSelfAuthenticatedWebhook } from "./device-center/hub-webhooks.js";
import { ClaimStore } from "./claim-store.js";
import { BackgroundExecutorRegistry } from "./background-executors.js";
import { HeadlessBrowserFallback } from "./headless-browser.js";
import { initHttpProxy } from "./http-proxy.js";
import { globalLspPool } from "./lsp-tool.js";
import {
	TOKEN_COOKIE_MAX_AGE_SECONDS,
	buildPiWebTokenCookie,
	clearPiWebTokenCookies,
	isTlsRequest,
} from "./auth-cookie.js";
import { createAuthSessionStore } from "./auth-session.js";
import { AUTH_ERROR_PARAM, sanitizeNextPath } from "./auth-login.js";
import {
	isLoopbackAddress,
	loadServerFileConfig,
	resolveConfigEnv,
	saveServerFileConfig,
	setActiveServerConfig,
} from "./server-config.js";
import { setupGate } from "./setup-gate.js";
import { backgroundTaskHost, disposeBackgroundTaskHost } from "./bg-tasks/host.js";
import { buildLangCookie, readLangCookie, renderUnauthorizedHtml, resolvePageLang } from "./unauthorized-page.js";
import { formatStartupBannerLines } from "./startup-banner.js";
import { getAppVersion, getPkgRoot } from "./pkg-info.js";
import { bootKernel } from "./modules/kernel-boot/index.js";
import { startCatalogSync } from "./modules/catalog-sync/index.js";
import { createOriginPolicy } from "./modules/http-origin/index.js";
import { createEngineHooks } from "./modules/engine-hooks/index.js";
import { mountAuthGate } from "./modules/http-auth-gate/index.js";
import { createDeviceCenterRuntime } from "./modules/device-center-runtime/index.js";
import { isSuperagentWebhook, mountHttpPipeline } from "./modules/http-pipeline/index.js";
import { mountHealthRoute } from "./modules/health/index.js";
import { mountInternalMcpRoute, internalMcpUrl } from "./modules/internal-mcp/index.js";
import { registerBootExecutors } from "./modules/background-boot/index.js";
import { mountPluginClientPorts } from "./modules/plugin-client-ports/index.js";
import { createPluginConsentState } from "./modules/plugin-consent/index.js";
import { createCanvasRuntime } from "./modules/canvas-runtime/index.js";
import { createEngineRegistry } from "./modules/engine-registry/index.js";
import { ConversationDeliveryRouter } from "./core/runtime/conversation-delivery.js";
import { createRuntimeAccessors } from "./modules/runtime-accessors/index.js";
import { createEngineService } from "./modules/engine-service/index.js";
import { createSchedulerRuntime } from "./modules/scheduler-runtime/index.js";
import { mountHttpAssetsRoutes } from "./modules/http-assets/index.js";
import { mountHttpAuthRoutes } from "./modules/http-auth-routes/index.js";
import { mountHttpFilesRoutes } from "./modules/http-files/index.js";
import { initAttachmentStore } from "./attachment-store.js";
import { mountHttpPluginsRoutes } from "./modules/http-plugins/index.js";
import { configFilePath } from "./server-config.js";
import { type TrackedWebSocket, mountWsGateway } from "./modules/ws-gateway/index.js";
import { createAcpEnginePool } from "./modules/engine-pool/index.js";
import { createOwnerRouting } from "./modules/owner-routing/index.js";
import { installShutdown } from "./modules/shutdown/index.js";
import { createRequestAuth } from "./modules/request-auth/index.js";
import { mountWebStatic, RESTART_CHILD_ENV } from "./modules/web-static/index.js";
import { RemoteSshService, getGlobalRemoteSshService, setGlobalRemoteSshService } from "./remote-ssh-service.js";
import { registerCanvasHookRoutes } from "./canvas/canvas-hooks.js";
import { registerCanvasMediaRoutes } from "./canvas/canvas-media-routes.js";
import { CanvasTriggerRunner } from "./canvas/canvas-triggers.js";
import { ClientTerminalRegistry } from "./client-terminals.js";

for (const k of Object.keys(process.env)) {
	if (
		k === "npm_config_allow_scripts" ||
		k.startsWith("npm_config_") ||
		k.startsWith("npm_package_") ||
		k.startsWith("npm_lifecycle_")
	) {
		delete (process.env as Record<string, string | undefined>)[k];
	}
}

function cliFlag(name: string): string | undefined {
	const eq = `${name}=`;
	for (let i = 2; i < process.argv.length; i++) {
		const a = process.argv[i];
		if (a === name && i + 1 < process.argv.length) return process.argv[i + 1];
		if (a.startsWith(eq)) return a.slice(eq.length);
	}
	return undefined;
}

const DATA_DIR = resolveDefaultDataDir({ explicit: cliFlag("--data-dir") });
try {
	mkdirSync(DATA_DIR, { recursive: true });
} catch (err) {
	console.warn(`[data] 无法创建数据目录 ${DATA_DIR}: ${(err as Error).message}`);
}
const sharedStateStore = new ClientStateStore(join(DATA_DIR, "client-state.json"));
const pendingCheckpointStore = createPendingCheckpointStore();
/**
 * 审批规则库（单例）：设置页（pi 与 keel 共用一份规则表）与 keel 的规则先判都读它。
 * 两个实例各自 mtime 缓存会短暂分叉，所以只建一个。
 */
const sharedApprovalRules = new ApprovalRulesStore(join(DATA_DIR, "approval-rules.json"));
const EXPLICIT_CWD = cliFlag("--cwd");
const CWD = EXPLICIT_CWD ? resolve(EXPLICIT_CWD) : (sharedStateStore.getLastCwd() ?? "");
if (CWD) {
	try {
		mkdirSync(CWD, { recursive: true });
	} catch (err) {
		console.warn(`[cwd] 无法创建工作区目录 ${CWD}: ${(err as Error).message}`);
	}
}
const FILE_CFG = loadServerFileConfig(DATA_DIR);
setActiveServerConfig(FILE_CFG);
const PORT = Number(cliFlag("--port") ?? process.env.KEEL_PORT ?? FILE_CFG.port ?? 8787);
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
	console.error(`无效端口: ${cliFlag("--port") ?? process.env.KEEL_PORT} (--port / KEEL_PORT)`);
	console.error(`Invalid port: ${cliFlag("--port") ?? process.env.KEEL_PORT} (--port / KEEL_PORT)`);
	process.exit(1);
}
if (CWD) {
	try {
		if (resolve(CWD) === resolve(homedir())) {
			console.warn(
				`[ws] 工作区为用户主目录 ${CWD}：目录扫描可能因外部卷/同步盘挂载而长时间阻塞，` +
					`建议在界面中打开具体项目目录。`,
			);
		}
	} catch {}
}
// route runs before any client attaches). Reads the same global settings blob.

const HOST = cliFlag("--host") ?? process.env.KEEL_HOST ?? FILE_CFG.host ?? "127.0.0.1";
const ALLOW_HOSTS = (process.env.KEEL_ALLOW_HOSTS ?? FILE_CFG.allowHosts ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
const ALLOW_ORIGINS = (process.env.KEEL_ALLOW_ORIGINS ?? FILE_CFG.allowOrigins ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
let AUTH_TOKEN = (process.env.KEEL_TOKEN ?? FILE_CFG.token ?? "").trim();

const ALLOW_INSECURE_NO_AUTH = /^(1|true|yes)$/i.test(
	process.env.KEEL_INSECURE_NO_AUTH ?? process.env.KEEL_ALLOW_INSECURE_NO_AUTH ?? "",
);

let autoGeneratedToken = "";
if (!isLoopbackHost(HOST) && !AUTH_TOKEN && !ALLOW_INSECURE_NO_AUTH) {
	autoGeneratedToken = randomBytes(24).toString("hex");
	AUTH_TOKEN = autoGeneratedToken;
	// issue #969：自动生成的口令不再进 stdout（日志/CI/截图都有它）。落到 0600 的配置文件，
	// 启动日志只提示路径；下次启动会作为持久口令读回，不再“重启即换、无人可知”。
	try {
		saveServerFileConfig(DATA_DIR, { ...FILE_CFG, token: autoGeneratedToken });
	} catch (error) {
		console.error(`[auth] 无法写入自动生成的口令：${(error as Error).message}`);
	}
}
const LOCALE_BASE_URL =
	process.env.KEEL_LOCALE_BASE_URL?.trim() || "https://raw.githubusercontent.com/xing-shuyin/keel";
function appVersion(): string {
	return getAppVersion();
}
const SERVER_RUN_ID = randomUUID();
const SESSION_DIR_ROOT = join(getAgentDir(), "sessions");

const proxyInfo = initHttpProxy(getAgentDir());
if (proxyInfo.active) {
	console.log(`[proxy] Outbound HTTP proxy enabled: ${proxyInfo.proxyUrl}`);
}

// node / npm 装在版本管理器（fnm / nvm-windows / Volta / Scoop）下时，目录只由交互式 shell 的
// profile 注入 PATH；本进程继承的 PATH 里没有它，`bash -c "npm run …"` 就是 127 —— 后台任务面板
// 的一键启动因此「全部闪退」，而 `bash -i` 终端正常。启动时补一次，所有子进程都跟着有。
const nodePathDirs = augmentNodePath();
if (nodePathDirs.length > 0) console.log(`[path] prepended node dirs: ${nodePathDirs.join(delimiter)}`);
// 还找不到 npm/node 时走机制层：抓一次交互式登录 shell 的真实环境（VS Code resolveShellEnv 同款）。
// 硬超时可用 KEEL_PATH_CAPTURE_TIMEOUT_MS（默认 1500ms，夹 200ms～10s）单独放宽。
const shellPath = await augmentNodePathFromShell();
if (shellPath.reason === "merged")
	console.log(
		`[path] interactive-shell capture: +${shellPath.added} entries (${shellPath.ms}ms, timeout ${shellPath.timeoutMs}ms)`,
	);
else if (shellPath.reason === "failed")
	console.log(
		`[path] interactive-shell capture failed after ${shellPath.ms}ms (timeout ${shellPath.timeoutMs}ms, PATH left as-is)`,
	);

if (process.platform === "win32") {
	prependWindowsBashToPath();
	void ensureWindowsBash();
} else if (process.platform === "darwin") {
	const macPaths = [
		"/opt/homebrew/bin",
		"/usr/local/bin",
		join(homedir(), ".local", "bin"),
		join(homedir(), "Library", "pnpm"),
		join(homedir(), ".bun", "bin"),
		join(homedir(), ".local", "share", "fnm", "current", "bin"),
	];
	const fnmVersions = join(homedir(), ".local", "share", "fnm", "node-versions");
	if (existsSync(fnmVersions)) {
		try {
			for (const v of readdirSync(fnmVersions)) {
				macPaths.push(join(fnmVersions, v, "installation", "bin"));
			}
		} catch {}
	}
	const nvmVersions = join(homedir(), ".nvm", "versions", "node");
	if (existsSync(nvmVersions)) {
		try {
			for (const v of readdirSync(nvmVersions)) {
				macPaths.push(join(nvmVersions, v, "bin"));
			}
		} catch {}
	}
	const curParts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const curSet = new Set(curParts);
	const toAdd = macPaths.filter((p) => existsSync(p) && !curSet.has(p));
	if (toAdd.length > 0) {
		process.env.PATH = `${toAdd.join(delimiter)}${delimiter}${process.env.PATH ?? ""}`;
	}
}

const app = express();
const deviceLanAccess = createDeviceLanAccess();
const mobilePush = createMobilePushService({ dataDir: DATA_DIR });

const mobileOriginOptions: MobileOriginOptions = {
	tokenConfigured: () => Boolean(AUTH_TOKEN),
	authorize: (req) => tokenOk(req),
};

mountHttpPipeline({
	app,
	mobileOriginOptions,
	hasAuthToken: () => Boolean(AUTH_TOKEN),
	deviceLanAccess,
	allowHosts: ALLOW_HOSTS,
});

let canvasTriggerRunner: CanvasTriggerRunner | undefined;
registerCanvasHookRoutes(app, () => canvasTriggerRunner);

export { setupGate };

const authSessions = createAuthSessionStore();

function closeSocketsForSids(sids: Iterable<string>): void {
	const revoked = new Set(sids);
	if (revoked.size === 0) return;
	for (const client of wss.clients) {
		const tracked = client as TrackedWebSocket;
		if (tracked.authSid && revoked.has(tracked.authSid)) {
			try {
				client.close(4001, "session_revoked");
			} catch {}
		}
	}
}

// 鉴权单源在 server/modules/request-auth/：这里只注入口令与会话存储。
const requestAuth = createRequestAuth({
	authToken: AUTH_TOKEN,
	sessions: authSessions,
});
const { cookieToken, queryToken, tokenOk, verifyRequestAuth } = requestAuth;

function splatParam(req: { params: unknown }): string {
	const v = (req.params as unknown as Record<string, string | string[] | undefined>).splat;
	if (Array.isArray(v)) return v.join("/");
	return String(v ?? "");
}

function livePreviewCapability(req: { method: string; path: string }): ProxyHit | undefined {
	if (req.method !== "GET" && req.method !== "HEAD") return undefined;
	const candidate = /^\/__live-preview\/[a-f0-9]{64}(?=\/|$)/.exec(req.path)?.[0];
	if (!candidate) return undefined;
	const hit = pluginMgr.findProxy(req.path);
	if (!hit || hit.pluginId !== "live-preview" || !/^\/__live-preview\/[a-f0-9]{64}$/.test(hit.prefix)) return undefined;
	if (
		!timingSafeEqual(createHash("sha256").update(candidate).digest(), createHash("sha256").update(hit.prefix).digest())
	)
		return undefined;
	return hit;
}

app.use((req, res, next) => {
	if (!isSuperagentWebhook(req)) return next();
	const provider = req.path.slice(req.path.lastIndexOf("/") + 1);
	pluginMgr.handleHttp("superagent", "POST", `/webhooks/${provider}`, req, res);
});

mountInternalMcpRoute(app);

mountHttpAuthRoutes({
	app,
	getAuthToken: () => AUTH_TOKEN,
	setAuthToken: (token) => {
		AUTH_TOKEN = token;
	},
	authSessions,
	closeSocketsForSids,
	requestAuth,
	host: HOST,
	port: PORT,
	allowHosts: ALLOW_HOSTS,
	allowOrigins: ALLOW_ORIGINS,
	dataDir: DATA_DIR,
});

mountAuthGate(app, {
	authToken: () => AUTH_TOKEN,
	livePreviewCapability,
	proxyHttp,
	verifyRequestAuth,
	cookieToken,
	isTlsRequest,
	buildPiWebTokenCookie,
	TOKEN_COOKIE_MAX_AGE_SECONDS,
	queryToken,
	authSessions,
	clearPiWebTokenCookies,
	isSelfAuthenticatedWebhook,
	isLoopbackAddress,
	listPacks,
	DATA_DIR,
	readLangCookie,
	buildLangCookie,
	renderUnauthorizedHtml,
	PORT,
	AUTH_ERROR_PARAM,
	sanitizeNextPath,
	resolvePageLang,
});

mobilePush.registerRoutes(app);
registerTtsRoutes(app);
const memoryService = getSharedMemoryService(DATA_DIR);
registerMemoryRoutes(app, memoryService);
const notificationService = getSharedNotificationService(DATA_DIR);
registerNotificationRoutes(app, notificationService);
registerConversationImportRoutes(app, { dataDir: DATA_DIR });
registerCustomCliRoutes(app, { dataDir: DATA_DIR });
registerModelUsageRoutes(app, { dataDir: DATA_DIR });
registerCanvasMediaRoutes(app, DATA_DIR);

// Shared state store already initialized above before CWD resolution.
const sessionDirectory = new SessionDirectory({
	dataDir: DATA_DIR,
	agentDir: getAgentDir(),
	isSessionPinned: (cwd, file) => sharedStateStore.isSessionPinned(cwd, file),
});
const backgroundTasks = new BackgroundTaskService({
	dataDir: DATA_DIR,
	getSession: (clientId) => service.get(clientId),
	getWakeMode: (clientId) => sharedStateStore.getSettingsSnapshot(clientId).bgTaskWakeMode ?? "failures",
});
/**
 * 后台任务注册表（`server/bg-tasks/`）的**进程单例**：目录单源 `<dataDir>/bg-tasks/`。
 *
 * 它是 `bash({ background: true })`、`bg_task` 工具、`npm run` 脚本与顶栏面板**共用的唯一真值**
 * （旧 `server/job-runner.ts` 已删除）。boot 时做重启对账（上次说还在跑、进程已经不在了 → 按 failed
 * 收场，不复活不接管 pid），shutdown 时 `dispose()` 杀整棵进程树。
 *
 * 这里先建（带对账），`BackgroundTaskService` 装配时再用 `backgroundTaskHost(dataDir, hooks)` 把
 * onChange / onTerminal 挂上去 —— 单例只有一份，后给的 hook 只覆盖传了值的那几项。
 */
backgroundTaskHost(DATA_DIR);
registerPromptTemplateRoutes(app, DATA_DIR);
registerGlobalPromptRoutes(app, { dataDir: DATA_DIR, agentDir: getAgentDir() });
registerSystemScreenshotRoutes(app);
registerEngineUpdateRoutes(app);
const quickAskSandboxes = new SandboxManager(DATA_DIR);
/**
 * 沙盒注册表的**同一份实例**：内核的 `SandboxPort`（`createCoreSandbox`）与 AI 的 `sandbox` 工具
 * 共用它。`SandboxManager` 的注册表本来就按 dataDir 共享，这里显式复用是为了避免「工具再造一个
 * manager」——两份实例各自持有 `repo` 才是真正的并发写风险。
 */
const piSandboxManager = new SandboxManager(DATA_DIR);
/**
 * 会话快照读取的唯一装配点：随手问上下文与 recap 共用。
 * 有 owner 时走引擎的 `readQuickAskConversation`（按 conversationId 读活跃会话），
 * 没有则回落到历史会话文件。改这里的语义会同时影响两处，别在调用方各写一份。
 */
const readConversationSnapshot = async (
	source: { owner?: string; kind: "conversation"; conversationId?: string; sessionFile?: string },
	clientId: string | undefined,
	signal: AbortSignal,
) => {
	const owner = source.owner ?? clientId;
	if (!owner) return readQuickAskHistoryConversation(source, signal);
	const session = service.get(owner);
	if (!session?.readQuickAskConversation) throw new QuickAskError(404, "Reference owner was not found");
	return session.readQuickAskConversation(source, signal);
};
registerQuickAskRoutes(app, {
	getSettings: () => sharedStateStore.getSettingsSnapshot(""),
	getRuntime: (signal) => createQuickAskRuntime(getAgentDir(), signal),
	context: {
		getWorkspace: (clientId) => {
			const session = clientId ? service.get(clientId) : undefined;
			if (clientId && !session) throw new QuickAskError(404, "Reference client was not found");
			const cwd = session?.cwd ?? CWD;
			const sandbox = quickAskSandboxes.getByCwd(cwd);
			return { cwd, ...(sandbox ? { sandboxRoot: sandbox.path } : {}) };
		},
		readConversation: readConversationSnapshot,
	},
});
registerRecapRoutes(app, {
	getRuntime: (signal) => createQuickAskRuntime(getAgentDir(), signal),
	readConversation: readConversationSnapshot,
});
registerComposerCompleteRoutes(app, {
	getSettings: () => sharedStateStore.getSettingsSnapshot(""),
	getRuntime: (signal) => createQuickAskRuntime(getAgentDir(), signal),
});

const EXPLICIT_ENGINE_ARG = cliFlag("--engine") ?? resolveConfigEnv("engine", "KEEL_ENGINE");
let currentDefaultEngine: EngineId =
	EXPLICIT_ENGINE_ARG === "agy"
		? "agy"
		: EXPLICIT_ENGINE_ARG === "opencode"
			? "opencode"
			: EXPLICIT_ENGINE_ARG === "dsh"
				? "dsh"
				: EXPLICIT_ENGINE_ARG === "pi-acp"
					? "pi-acp"
					: EXPLICIT_ENGINE_ARG === "codex"
						? "codex"
						: EXPLICIT_ENGINE_ARG === "durable"
							? "durable"
							: EXPLICIT_ENGINE_ARG === "keel"
								? "keel"
								: EXPLICIT_ENGINE_ARG === "claude"
									? "claude"
									: EXPLICIT_ENGINE_ARG === "pi"
										? "pi"
										: (sharedStateStore.getDefaultEngine() ?? "pi");
const clientEngines = new Map<string, EngineId>();

/**
 * 连接级「跟着对话切引擎」钩子：跨引擎把某条对话接管到本页之后，页面必须真的切到那台引擎，
 * 否则接手的是后台引擎里的对话、主聊天区还停在原来那台（用户看着像「点了过户没反应」）。
 * 只有建 broker 的连接登一个（broker 是引擎活动态的唯一持有者）；没有 broker 的连接无引擎可切。
 */
const engineFollowerHooks = new Map<string, (engine: EngineId) => void>();

function resolveClientEngine(clientId: string): EngineId {
	const mem = clientEngines.get(clientId);
	if (mem) return mem;
	if (!EXPLICIT_ENGINE_ARG) {
		const saved = sharedStateStore.getClientEngine(clientId);
		if (saved) {
			clientEngines.set(clientId, saved);
			return saved;
		}
	}
	clientEngines.set(clientId, currentDefaultEngine);
	return currentDefaultEngine;
}

function setClientEngine(clientId: string, engine: EngineId): void {
	clientEngines.set(clientId, engine);
	currentDefaultEngine = engine;
	sharedStateStore.saveClientEngine(clientId, engine);
	sharedStateStore.saveDefaultEngine(engine);
}

const MANAGED = isManaged();
const ORIGIN = launchOrigin();
const SERVICE_INFO = toServiceInfo(ORIGIN);

/**
/**
 * 内核身份与单实例约束（`docs/archive/architecture-kernel.md`）：
 * 快照里的 uptime 基准 + 数据目录锁。锁被活进程占着就拒绝启动。
 */
const KERNEL_BOOT = await bootKernel({
	dataDir: DATA_DIR,
	port: PORT,
	cwd: CWD || DATA_DIR,
	version: appVersion(),
	restartChild: process.env[RESTART_CHILD_ENV] === "1",
});

const TABS = parseTabs();

app.get(
	"/api/native-cli/discovery",
	nativeCliDiscoveryHandler(() => isTabAllowed("terminal", TABS)),
);

registerFileTransferRoutes(
	app,
	(clientId) => service.get(clientId)?.cwd,
	undefined,
	(clientId) => (sharedStateStore.getSettingsSnapshot(clientId).folderUploadMaxMb ?? 32) * 1024 * 1024,
);

mountHealthRoute({
	app,
	appVersion,
	packageRoot: getPkgRoot,
	origin: ORIGIN,
	kernelBoot: KERNEL_BOOT,
	getCurrentDefaultEngine: () => currentDefaultEngine,
	getBackgroundExecutors: () => backgroundExecutors,
});

initAttachmentStore(DATA_DIR);

mountHttpFilesRoutes({
	app,
	cwd: CWD,
	getServiceCwd: (clientId) => service.get(clientId)?.cwd,
	getRemoteSshService: () => remoteSshService,
	backgroundTasks,
	sharedStateStore,
	splatParam,
});

const pkgRoot = getPkgRoot();
const BUILTIN_THEMES_DIR = join(pkgRoot, "themes");
const USER_THEMES_DIR = join(DATA_DIR, "themes");
const THEME_CATALOG_PATH = join(DATA_DIR, "theme-catalog.json");
const BOOT_THEME_CATALOG_URL =
	process.env.KEEL_THEME_CATALOG_URL === undefined
		? OFFICIAL_THEME_CATALOG_URL
		: process.env.KEEL_THEME_CATALOG_URL.trim();
const bootThemeCatalogDisabled = !BOOT_THEME_CATALOG_URL || /^(0|off|false|no)$/i.test(BOOT_THEME_CATALOG_URL);

// 「在文件管理器中显示」用哪个管理器：服务级系统集成配置（不是 per-client 设置），
// 存 `<dataDir>/file-manager.json`；没有配置就回自动探测到的那个，供设置页回显。

mountHttpAssetsRoutes({
	app,
	dataDir: DATA_DIR,
	builtinThemesDir: BUILTIN_THEMES_DIR,
	userThemesDir: USER_THEMES_DIR,
	themeCatalogPath: THEME_CATALOG_PATH,
	bootThemeCatalogUrl: BOOT_THEME_CATALOG_URL,
	officialThemeCatalogUrl: OFFICIAL_THEME_CATALOG_URL,
	localeBaseUrl: LOCALE_BASE_URL,
	appVersion,
	sharedStateStore,
});

mountHttpPluginsRoutes({
	app,
	pluginsDir: join(DATA_DIR, "plugins"),
	pluginSharedDir: join(pkgRoot, "plugin-sdk"),
	getPluginMgr: () => pluginMgr,
	proxyHttp,
	getWorkspace: (clientId) => {
		const cs = service.get(clientId);
		return cs ? { cwd: cs.cwd, workspaceRoots: cs.workspaceRoots } : undefined;
	},
	splatParam,
});

const { deviceDesktop, deviceCenter } = await createDeviceCenterRuntime({
	app,
	getAuthToken: () => AUTH_TOKEN,
	tokenOk,
	dataDir: DATA_DIR,
	cwd: CWD,
	sharedStateStore,
	getMcpProjects: () => mcpProjects,
	getGroupRouterModels: () => groupRouterModels,
	deviceLanAccess,
	allowHosts: ALLOW_HOSTS,
	allowOrigins: ALLOW_ORIGINS,
	port: PORT,
});

mountWebStatic(app, { dataDir: DATA_DIR });
const httpServer = createServer(app);
const wss = new WebSocketServer({
	noServer: true,
	maxPayload: WS_MAX_PAYLOAD_BYTES,
	perMessageDeflate: { threshold: 16 * 1024 },
});

const { originAllowed } = createOriginPolicy({
	allowHosts: ALLOW_HOSTS,
	allowOrigins: ALLOW_ORIGINS,
	hasAuthToken: Boolean(AUTH_TOKEN),
	mobileOriginAuthorized: (req) => mobileOriginAuthorized(req, mobileOriginOptions),
});

const BROADCAST_BACKPRESSURE_MAX_BYTES = 262_144;

import type { EngineId } from "../shared/protocol.js";

import type { EngineService } from "./engine-service.js";

const groupRouterModels = createGroupRouterModelDirectory(() => process.env.PI_CODING_AGENT_DIR ?? getAgentDir());
let piServiceInstance: EngineService | null = null;

const getInternalMcpUrl = (): string | null => internalMcpUrl(httpServer, PORT);
let wireEngineHooks: ((svc: EngineService) => void) | null = null;
let sharedSocketCount = 0;
let sharedQuiesced = false;
const acpPool = createAcpEnginePool({
	cwd: () => CWD,
	dataDir: () => DATA_DIR,
	agentDir: () => getAgentDir(),
	stateStore: () => sharedStateStore,
	backgroundTasks: () => backgroundTasks,
	internalMcpUrl: getInternalMcpUrl,
	// 跨引擎子代理完成通知：父对话在 pi 引擎时，交给 pi 服务的 deliverSubagentNotice 投递。
	crossEngineDeliver: async (parentId, text) => {
		const pi = piServiceInstance as unknown as {
			deliverSubagentNotice?: (id: string, t: string) => Promise<boolean>;
		} | null;
		if (!pi || typeof pi.deliverSubagentNotice !== "function") return false;
		try {
			return Boolean(await pi.deliverSubagentNotice(parentId, text));
		} catch (error) {
			console.warn("[subagent-notice] cross-engine delivery failed:", error instanceof Error ? error.message : error);
			return false;
		}
	},
	socketCount: () => sharedSocketCount,
	quiesced: () => sharedQuiesced,
	wireHooks: (service) => wireEngineHooks?.(service),
});

/**
 * core 模式的 UI 桥（每客户端一份）：dialog / overlay 的挂起表、`npm i -g` 进程与探针缓存全在这里。
 * 内核只按 id 转交（`resolveDialog` / `installPiAgent`），宿主交出的是同一份表与探针真值。
 */
const coreUiBridges = new CoreUiBridges({ agentDir: getAgentDir() });

const { coreWebUis, coreWebUiOf, engineHolders, activeEngines, allParallelProjectPeers, skillCatalogFor } =
	createRuntimeAccessors({
		acpPool,
		getPiServiceInstance: () => piServiceInstance,
		sharedStateStore,
	});

let conversationDelivery: ConversationDeliveryRouter | undefined;
const { ensureEngine } = createEngineRegistry({
	acpPool,
	cwd: CWD,
	dataDir: DATA_DIR,
	sharedStateStore,
	backgroundTasks,
	getInternalMcpUrl,
	sharedApprovalRules,
	piSandboxManager,
	getPiServiceInstance: () => piServiceInstance,
	setPiServiceInstance: (next) => {
		piServiceInstance = next;
	},
	getHeadlessBrowser: () => headlessBrowser,
	getMcpProjects: () => mcpProjects,
	pendingCheckpointStore,
	getScheduler: () => scheduler,
	getClaimStore: () => claimStore,
	memoryService,
	getSharedSocketCount: () => sharedSocketCount,
	isSharedQuiesced: () => sharedQuiesced,
	getWireEngineHooks: () => wireEngineHooks,
	allParallelProjectPeers,
	coreUiBridges,
	coreWebUis,
	coreWebUiOf,
	skillCatalogFor,
	resolveClientEngine,
	getGlobalRemoteSshService,
	appVersion,
	getConversationDelivery: () => conversationDelivery,
});

const ownerRouting = createOwnerRouting({ holders: engineHolders });
const { refuseOwnerRoute } = ownerRouting;

const service: EngineService = createEngineService({
	ensureEngine,
	resolveClientEngine,
	clientEngines,
	activeEngines,
	backgroundTasks,
	noteSharedSocketOpen: () => {
		sharedSocketCount++;
	},
	noteSharedSocketClose: () => {
		sharedSocketCount = Math.max(0, sharedSocketCount - 1);
	},
	getSharedQuiesced: () => sharedQuiesced,
	setSharedQuiesced: (value) => {
		sharedQuiesced = value;
	},
	getCurrentDefaultEngine: () => currentDefaultEngine,
	getPiServiceInstance: () => piServiceInstance,
	engineHolders,
	refuseOwnerRoute,
	engineFollowerHooks,
});

const pluginMgr = new PluginManager(DATA_DIR, CWD, join(pkgRoot, "plugins", "catalog.json"));
// 通用对话投递编排层：进程单例，事件由引擎 hooks 喂入，出站下接各插件自己的 DeliveryQueue。
conversationDelivery = new ConversationDeliveryRouter({
	sink: {
		send: (pluginId, req) => pluginMgr.deliveryFor(pluginId).sendNow(req),
		hasChannel: (pluginId, channel) => pluginMgr.deliveryFor(pluginId).hasSender(channel),
	},
});
const pluginInstaller = new PluginInstaller({ dataDir: DATA_DIR, pkgRoot, managed: MANAGED });
/**
 * 后台执行者统一监管：监听端口后启动 `kind: "boot"` 的执行者（常驻插件、定时任务），
 * 60s 探针写入 /api/health。以前插件只能寄生在首个 WS attach 上，没人开页面就不上线。
 */
const backgroundExecutors = new BackgroundExecutorRegistry({
	log: (level, message) => {
		if (level === "error") console.error(`[background] ${message}`);
		else if (level === "warning") console.warn(`[background] ${message}`);
		else console.log(`[background] ${message}`);
	},
});

const {
	reloadPluginsAndPush,
	pendingPathRequests,
	pendingPermissionRequests,
	pendingDomConsents,
	findDomConsentById,
	pushPluginGrants,
	pushPluginPermissions,
	confirmPluginInstallHelper,
} = createPluginConsentState({ pluginMgr, wss, cwd: CWD });

const remoteSshService = new RemoteSshService(DATA_DIR);
setGlobalRemoteSshService(remoteSshService);
pluginMgr.provideService("host", "remoteSsh", remoteSshService);

/** 并行认领表的唯一实例：pi 与工具桥接（Claude/Codex/DSH…）共用同一份，跨引擎互斥才成立。 */
const claimStore = new ClaimStore(join(DATA_DIR, "file-claims.json"));

const { canvasOrchestrator, broadcastCanvas, canvasTriggerStore, canvasTriggerRunnerInstance, canvasTriggerPoller } =
	createCanvasRuntime({
		wss,
		cwd: CWD,
		dataDir: DATA_DIR,
		ensureEngine,
		maxBackpressureBytes: BROADCAST_BACKPRESSURE_MAX_BYTES,
	});
canvasTriggerRunner = canvasTriggerRunnerInstance;

const clientTerminals = new ClientTerminalRegistry(CWD);
const headlessBrowser = new HeadlessBrowserFallback();

/**
 * 界面语言：优先取第一个已连接客户端声明的语言，否则回落到服务器启动语言。
 * 服务端可见文案（调度回执、插件授权、MCP 提示）与界面同语言。
 */
function uiLang(): ServerLang {
	for (const cid of clientEngines.keys()) {
		const lang = service.get(cid)?.getLang?.();
		if (lang) return lang;
	}
	return resolveServerLang(resolveConfigEnv("locale", "KEEL_LOCALE")?.trim() || "zh");
}

const { scheduler, pushNoticeToAll } = createSchedulerRuntime({
	wss,
	dataDir: DATA_DIR,
	maxBackpressureBytes: BROADCAST_BACKPRESSURE_MAX_BYTES,
	ensureEngine,
	engineHolders,
	canvas: canvasOrchestrator,
	getPiServiceInstance: () => piServiceInstance,
	notificationService,
	lang: uiLang,
});

const mcpProjects = new McpProjectRuntimeRegistry({
	dataDir: DATA_DIR,
	lang: uiLang,
	isProjectInUse: (cwd) => {
		const key = (value: string) => (process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value));
		return activeEngines().some((svc) => svc.mcpProjectCwds?.().some((project) => key(project) === key(cwd)));
	},
	agentDir: getAgentDir(),
	onToolsChanged: (cwd) => {
		service.applyPluginAgentTools();
		for (const svc of activeEngines()) svc.refreshMcpProject?.(cwd);
	},
	onNotice: (_cwd, level, text, textEn) => pushNoticeToAll(level, text, textEn),
	log: (...a) => console.log("[mcp]", ...a),
});
pluginMgr.mcpProjects = mcpProjects;
wireEngineHooks = createEngineHooks({
	mobilePush,
	deviceCenter,
	pluginMgr,
	mcpProjects,
	scheduleQuit,
	scheduler,
	claimStore,
	...(conversationDelivery ? { conversationDelivery } : {}),
	allParallelProjectPeers,
});

// ── 后台执行者登记：所有「无客户端连接也该活着」的组件都在这里启动 ──
registerBootExecutors({ backgroundExecutors, scheduler, pluginMgr, canvasTriggerPoller });

mountPluginClientPorts({
	pluginMgr,
	getPiServiceInstance: () => piServiceInstance,
	activeEngines,
	ensureEngine,
	acpEnginePool: acpPool,
	resolveClientEngine,
	getService: () => service,
	deviceCenter,
	stateStore: sharedStateStore,
	skillCatalogFor,
});

function scheduleQuit(): boolean {
	const isLaunchd = process.platform === "darwin" && process.ppid === 1;
	const isSystemd = process.platform === "linux" && !!process.env.INVOCATION_ID;
	const isWinWatchdog = ORIGIN.supervisor === "windows-watchdog";
	const inDocker = existsSync("/.dockerenv");
	if (isLaunchd || isSystemd || isWinWatchdog || inDocker) {
		setTimeout(() => {
			console.log("keel:quit — shutting down (supervisor will restart)…");
			if (isSystemd) process.exit(3);
			void shutdown();
		}, 300);
		return true;
	}
	setTimeout(() => {
		console.log("keel:quit — shutting down (restart to reload)…");
		void shutdown();
	}, 300);
	return true;
}
service.onQuit = scheduleQuit;

// 引擎在全部单例就绪后预热（pi 分支会立即读 headlessBrowser / mcpProjects 等）。
ensureEngine(currentDefaultEngine);

const { heartbeatTimer } = mountWsGateway({
	wss,
	httpServer,
	deviceLanAccess,
	deviceDesktop,
	originAllowed,
	tokenOk,
	verifyRequestAuth,
	cookieToken,
	queryToken,
	broadcastBackpressureMaxBytes: BROADCAST_BACKPRESSURE_MAX_BYTES,
	authToken: () => AUTH_TOKEN,
	autoGeneratedToken: () => autoGeneratedToken,
	pluginInstaller,
	pendingPathRequests,
	pendingPermissionRequests,
	pendingDomConsents,
	findDomConsentById,
	pushPluginGrants,
	pushPluginPermissions,
	reloadPluginsAndPush,
	confirmPluginInstallHelper,
	service,
	CWD,
	pluginMgr,
	setClientEngine,
	resolveClientEngine,
	ensureEngine,
	MANAGED,
	TABS,
	sharedStateStore,
	DATA_DIR,
	clientTerminals,
	backgroundTasks,
	scheduler,
	canvasTriggerStore,
	canvasTriggerRunnerInstance,
	broadcastCanvas,
	remoteSshService,
	canvasOrchestrator,
	engineHolders,
	ORIGIN,
	scheduleQuit,
	appVersion,
	SERVER_RUN_ID,
	SERVICE_INFO,
	HOST,
	ALLOW_INSECURE_NO_AUTH,
	sessionDirectory,
	engineFollowerHooks,
});

if (process.env[RESTART_CHILD_ENV] === "1") {
	const deadline = Date.now() + 20_000;
	const portFree = () =>
		new Promise<boolean>((resolve) => {
			const sock = createConnection({ port: PORT, host: "127.0.0.1" });
			sock.once("connect", () => {
				sock.destroy();
				resolve(false);
			});
			sock.once("error", () => resolve(true));
			sock.setTimeout(500, () => {
				sock.destroy();
				resolve(false);
			});
		});
	while (Date.now() < deadline) {
		if (await portFree()) break;
		await sleep(300);
	}
}

// 升级后自动检测并全量升级旧对话（幂等 marker；失败只记日志，绝不让服务起不来）。
await runConversationMigration({
	dataDir: DATA_DIR,
	agentDir: getAgentDir(),
	logger: (msg) => console.log(msg),
});

httpServer.listen(PORT, HOST, () => {
	const sdkNote = sdkOriginNote(sdkCopies(), VERSION);
	// 只报口令来源，不报口令本体（issue #969）：stdout 会进日志、CI 与工单。
	const tokenSource = process.env.KEEL_TOKEN?.trim()
		? "env KEEL_TOKEN"
		: FILE_CFG.token?.trim()
			? `file ${configFilePath(DATA_DIR)}`
			: autoGeneratedToken
				? `generated → ${configFilePath(DATA_DIR)} (0600)`
				: "";
	const bannerLines = formatStartupBannerLines({
		port: PORT,
		host: HOST,
		tokenSource,
		cwd: CWD,
		sessionDir: SESSION_DIR_ROOT,
		version: VERSION,
		sdkNote,
		kernelNote: [
			`v${appVersion()}`,
			describeKernelInstall(classifyKernelInstall(getPkgRoot())),
			ORIGIN.supervisor ?? "standalone",
			`lock ${KERNEL_BOOT.lockState}`,
		].join(" · "),
	});
	for (const line of bannerLines) {
		console.log(line);
	}
	if (autoGeneratedToken) {
		console.log("");
		console.log("  🛡️  零信任自愈保护已生效 (Zero-Trust Auto-Remediation)");
		console.log(`  检测到监听非回环地址且未配置口令，已生成访问口令并写入：`);
		console.log(`    ${configFilePath(DATA_DIR)}  (0600，仅属主可读)`);
		console.log(`  口令不再打印到日志（issue #969）。本机打开 /setup 可查看/重设；`);
		console.log(`  远程请用该文件里的口令登录，或直接设置 KEEL_TOKEN。`);
		console.log(`  若确实需要在局域网完全免密公开，可设置 KEEL_INSECURE_NO_AUTH=1 启动。`);
	} else if (!isLoopbackHost(HOST) && !AUTH_TOKEN && ALLOW_INSECURE_NO_AUTH) {
		const requireAuth = /^(1|true|yes)$/i.test(process.env.KEEL_REQUIRE_AUTH ?? "");
		if (requireAuth) {
			console.error("");
			console.error(
				`  [FATAL] KEEL_REQUIRE_AUTH is enabled, but server is bound to non-loopback host (${HOST}) without KEEL_TOKEN.`,
			);
			console.error("  Please set KEEL_TOKEN or bind to 127.0.0.1.");
			console.error("");
			process.exit(1);
		}
		console.warn("");
		console.warn("  ─────────────────────────────────────────────────────────────────────────────");
		console.warn(
			`  ⚠️  【安全告警】服务监听在非回环地址 (${HOST}:${PORT}) 且显式开启了全开放免密模式 (KEEL_INSECURE_NO_AUTH=1)！`,
		);
		console.warn("     局域网（或公网路由）任意设备均可在未授权状态下访问 Web 界面并执行系统命令！");
		console.warn("  ─────────────────────────────────────────────────────────────────────────────");
	}
	console.log("");
	// 无客户端连接也能跑的后台执行者（常驻插件 / 定时任务）：永不抛错、不阻断监听。
	void backgroundExecutors
		.startAll()
		.then(() => backgroundExecutors.probe())
		.then(() => backgroundExecutors.startProbing())
		.catch((err) => console.warn(`[background] start failed: ${(err as Error).message}`));
});

scheduleUploadCleanup();

startCatalogSync({
	dataDir: DATA_DIR,
	pluginCatalogUrlEnv: process.env.KEEL_PLUGIN_CATALOG_URL,
	pluginInstallEnv: process.env.KEEL_PLUGIN_CATALOG_INSTALL,
	pluginMgr,
	installer: pluginInstaller,
	afterInstall: reloadPluginsAndPush,
	themeCatalogUrl: BOOT_THEME_CATALOG_URL,
	themeCatalogPath: THEME_CATALOG_PATH,
	themeCatalogDisabled: bootThemeCatalogDisabled,
});

const stopControl = startControlServer({
	service,
	dataDir: DATA_DIR,
	port: PORT,
	authToken: () => AUTH_TOKEN,
	// `keel stop` 对「无 supervisor 的实例」（前台 `keel start`、桌面快捷方式直拉）唯一的收场通道：
	// 走正常 shutdown 流程（落盘、杀子进程树、释放端口），而不是被 CLI 按端口盲杀。
	onStop: () => void shutdown("SIGTERM"),
});

const shutdown = installShutdown({
	deviceCenter,
	deviceDesktop,
	headlessBrowser,
	stopControl,
	scheduler,
	canvasTriggerPoller,
	canvasTriggerStore,
	pluginMgr,
	pluginInstaller,
	mcpProjects,
	globalLspPool,
	clientTerminals,
	service,
	disposeBackgroundTaskHost,
	mobilePush,
	wss,
	httpServer,
	heartbeatTimer,
});
