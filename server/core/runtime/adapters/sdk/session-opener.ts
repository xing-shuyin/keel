import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	type AgentSession,
	SessionManager,
	type ExtensionUIContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { assertSupportedTranscriptVersion, openSessionManagerAsync } from "../../session-open.js";
import { guardSession } from "../../session-turns.js";
import { prepareTranscriptForOpen } from "../../transcript-prepare.js";
import { calibrateSessionLeaf } from "../../session-branch.js";
import { conversationTitle } from "../../agent-formatters.js";
import { isRemoteWorkspaceUri } from "../../remote-workspace.js";
import { customSessionDirForSessionFile, resolvePiSessionDir } from "../../pi-session-dir.js";
import type { TurnCapableSession } from "../../contracts/session.js";
import type { TranscriptPlacement } from "../../contracts/transcript.js";
import type { PromptRenderBinding } from "../../contracts/prompt-render.js";
import { createPromptRenderExtension } from "./prompt-render.js";
import { createSanitizeUnavailableToolsExtension } from "./sanitize-unavailable-tools.js";
import { createToolSchemaDialectExtension } from "./tool-schema-dialect.js";
import { PI_HOST_OWNED_BUILTIN_EXTENSIONS, piSessionBuiltinExtensions } from "./pi-builtin-extensions.js";
import { guardLoadExtensionsResult } from "./subagent-schedule-guard.js";

export interface OpenSessionOptions {
	cwd: string;
	agentDir: string;
	/** 状态目录：转录健康签名索引落在它的 cache 下；缺省则不落盘（每次重扫）。 */
	dataDir?: string;

	placement?: TranscriptPlacement;

	sessionFile?: string;

	sessionId?: string;

	tools?: readonly string[];

	customTools?: readonly unknown[];

	uiContext?: unknown;

	disableScheduleRuntime?: boolean;

	promptRender?: PromptRenderBinding;
}

export interface OpenedSession {
	session: TurnCapableSession;
	sessionId: string;
	sessionFile?: string;

	title?: string;
	appendCustomEntry?(customType: string, data?: unknown): void;
	getEntries?(): readonly unknown[];
	dispose(): void;
}

export type OpenSessionPhase = "open-transcript" | "create-session";

export class OpenSessionError extends Error {
	readonly code = "session_open_failed";
	readonly phase: OpenSessionPhase;
	readonly cwd: string;
	readonly sessionFile?: string;

	constructor(phase: OpenSessionPhase, cwd: string, sessionFile: string | undefined, cause: unknown) {
		super(`打开会话失败（${phase}）：cwd=${cwd} file=${sessionFile ?? "<新建会话>"}：${describeCause(cause)}`, {
			cause,
		});
		this.name = "OpenSessionError";
		this.phase = phase;
		this.cwd = cwd;
		this.sessionFile = sessionFile;
	}
}

function describeCause(cause: unknown): string {
	if (cause instanceof Error && cause.message.trim()) return cause.message;
	return String(cause);
}

async function isExistingFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

async function openSessionManager(
	cwd: string,
	sessionFile: string | undefined,
	placement: TranscriptPlacement | undefined,
	sessionId: string | undefined,
	dataDir: string | undefined,
	agentDir: string,
): Promise<SessionManager> {
	if (sessionFile === undefined) {
		const options = sessionId ? { id: sessionId } : undefined;

		if (placement?.kind === "memory") return SessionManager.inMemory(cwd, options);
		const explicitDir = placement?.kind === "dir" ? placement.dir : undefined;
		// #1307：显式 placement.dir（bot / 子代理 / 调用方指定）优先；否则与 pi CLI 一致解析 sessionDir。
		const sessionDir = explicitDir || resolvePiSessionDir(cwd, { agentDir });
		if (sessionDir) {
			return SessionManager.create(cwd, sessionDir, options);
		}
		return SessionManager.create(cwd, undefined, options);
	}
	const existing = await isExistingFile(sessionFile);
	if (!existing) throw new Error("转录文件不存在，已拒绝在别处新建来假装打开（fail-closed）");

	assertSupportedTranscriptVersion(sessionFile);
	await prepareTranscriptForOpen(sessionFile, "generic", dataDir);
	// #1307：固定已有转录所在目录为非默认 customSessionDir，使会话内 /new、fork、clone 不再跳回全局默认目录。
	const customDir = customSessionDirForSessionFile(dirname(sessionFile), cwd, agentDir);
	const manager = await openSessionManagerAsync(sessionFile, customDir);

	calibrateSessionLeaf(manager);
	return manager;
}

export interface BranchFileOptions {
	sessionFile: string;

	leafId: string;
}

export async function createBranchFile(options: BranchFileOptions): Promise<string> {
	const source = resolve(options.sessionFile);
	if (!(await isExistingFile(source))) {
		throw new Error(`源转录不存在，已拒绝派生（fail-closed）：${source}`);
	}

	const manager = await openSessionManagerAsync(source);
	const branch = manager.createBranchedSession(options.leafId);
	if (!branch) throw new Error(`SDK 没有为分叉写出新转录（内存会话不支持派生）：${source}`);
	if (!(await isExistingFile(branch))) {
		throw new Error(`分叉路径上没有消息，SDK 未落盘任何内容：${branch}`);
	}
	assertSupportedTranscriptVersion(branch);
	return branch;
}

export async function openTurnSession(opts: OpenSessionOptions): Promise<OpenedSession> {
	const cwd = isRemoteWorkspaceUri(opts.cwd) ? opts.cwd : resolve(opts.cwd);
	const agentDir = resolve(opts.agentDir);
	const sessionFile = opts.sessionFile === undefined ? undefined : resolve(opts.sessionFile);

	let manager: SessionManager;
	try {
		manager = await openSessionManager(cwd, sessionFile, opts.placement, opts.sessionId, opts.dataDir, agentDir);
	} catch (error) {
		throw new OpenSessionError("open-transcript", cwd, sessionFile, error);
	}

	let session: AgentSession;
	try {
		const extensionFactories = [
			...(await piSessionBuiltinExtensions()),
			createSanitizeUnavailableToolsExtension(),
			createToolSchemaDialectExtension(),
			...(opts.promptRender ? [createPromptRenderExtension(opts.promptRender)] : []),
		];
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			resourceLoaderOptions: {
				extensionFactories,

				...(opts.disableScheduleRuntime ? { extensionsOverride: (base) => guardLoadExtensionsResult(base) } : {}),
				disabledBuiltinExtensions: [...PI_HOST_OWNED_BUILTIN_EXTENSIONS],
			},
		});
		const extensionToolNames = [...(services?.resourceLoader?.getExtensions?.()?.extensions ?? [])].flatMap((ext) =>
			ext.tools instanceof Map ? [...ext.tools.keys()] : [],
		);
		const customToolNames = (opts.customTools ?? [])
			.map((t) => (t && typeof t === "object" && "name" in t && typeof t.name === "string" ? t.name : ""))
			.filter(Boolean);
		const allowedTools = opts.tools
			? [...new Set([...opts.tools, ...extensionToolNames, ...customToolNames])]
			: undefined;
		session = (
			await createAgentSessionFromServices({
				services,
				sessionManager: manager,
				...(allowedTools ? { tools: allowedTools } : {}),
				...(opts.customTools ? { customTools: [...opts.customTools] as ToolDefinition[] } : {}),
			})
		).session;
	} catch (error) {
		throw new OpenSessionError("create-session", cwd, sessionFile, error);
	}

	if (opts.uiContext !== undefined) {
		try {
			await session.bindExtensions({ mode: "rpc", uiContext: opts.uiContext as ExtensionUIContext });
		} catch (error) {
			throw new OpenSessionError("create-session", cwd, sessionFile, error);
		}
	}
	const guarded = guardSession(session);
	const file = manager.getSessionFile();
	let disposed = false;
	return {
		session: guarded,
		sessionId: manager.getSessionId(),
		title: conversationTitle(session),
		...(file === undefined ? {} : { sessionFile: file }),
		appendCustomEntry(customType: string, data?: unknown) {
			manager.appendCustomEntry(customType, data);
		},
		getEntries() {
			return manager.getEntries?.() ?? [];
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			guarded.dispose();
		},
	};
}
