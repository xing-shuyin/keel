import {
	applyBotToolGate,
	botToolGateHostOf,
	DEFAULT_AGENT_PRESET,
	DEFAULT_PERMISSION_PRESET,
	resolveToolLoadout,
	type ChatModeState,
	type PresetState,
} from "../domains/tools/index.js";
import { createProjectMemory } from "../domains/models/index.js";
import { withChatModeGates } from "../adapters/sdk/chat-mode.js";
import { createAskQuestionTool } from "../adapters/tools/ask-question.js";
import { createGuardedBuiltinTools } from "../adapters/tools/guarded.js";
import { makeBgTaskTool } from "../adapters/tools/bg-task.js";
import { makePatchTool } from "../adapters/tools/patch.js";
import { makeBrowserPageTool } from "../browser-page-tool.js";
import type { PageCallFn } from "../contracts/page.js";
import { wrapPatchToolWithPermission, type AskApprovalFn, type ToolGuardHook } from "../tool-guards.js";
import { approvalSuppressionReason } from "../tool-approval.js";
import { LOAD_TOOLS_TOOL_NAME } from "../tool-names.js";
import type { BashKills } from "../domains/background/index.js";
import { terminalBashOption } from "./terminal-bash-wiring.js";
import { gateConversationPreset } from "./preset-handlers.js";
import { subscribePluginSessionEvents } from "./plugin-engine-hooks.js";
import {
	bindSessionFileWithNotice,
	interruptedCompactionNotice,
	subscribeSessionCompactionAndRetry,
} from "./session-compaction.js";
import { createToolGating } from "./tool-gating.js";
import { createSessionGatingRefresh } from "./session-gating-refresh.js";
import { hasManualCompaction, restorePendingCheckpointNotice, takePendingCheckpoint } from "./manual-compaction.js";
import { compactionKeysChanged, gatingKeysChanged, pluginKeysChanged } from "./engine-sessions-settings-keys.js";
import { SessionRegistry } from "./session-registry.js";
import { resolveWorkspaceSessionDir } from "../remote-workspace.js";
import type { OpenedSession } from "../adapters/sdk/session-opener.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { BotChatPort, BotChatSessionEntry } from "../contracts/bots.js";
import type { TransportPort } from "../contracts/ports.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { RemoteSdkOperationsFactory } from "../contracts/remote-ops.js";
import type { SubagentRuntime } from "./subagent-runtime.js";
import type { HostFaces } from "./host-faces.js";
import { restoreTranscriptTitle } from "./host-frames.js";
import { restoreSubagentLink } from "../subagent-link.js";
import { restoreChannel } from "../channel-marker.js";
import { restoreAgentProfile, syncAgentProfileMarker } from "../agent-profile.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { PluginToolsBinder } from "./plugin-tools-binder.js";
import type { PluginAgentToolFilter } from "../adapters/tools/plugin-agent-tools.js";
import type { PluginRunEvent, PluginToolEvent } from "../contracts/plugin.js";
import type { LspPort } from "../contracts/lsp.js";
import type { HostToolPorts } from "../contracts/host-tools.js";
import { sessionHostToolsOf } from "./session-tool-mounts.js";
import { formatPlanSummary } from "../domains/goals/plan-store.js";
import type { CommunicationHostBundle } from "./communication-host.js";
import type { TranscriptClaims } from "./transcript-claims.js";
import { hostOwnedToolsOf, hostToolMountContext } from "./host-tool-mounts.js";
import { routePageCall, routePhoneCall } from "./host-call-routing.js";
export interface EngineSessionDeps {
	agentDir: string;
	cwd: string;
	clientId: string;
	stateStore: SettingsStorePort;
	chatModes: ChatModeState;
	presets: PresetState;
	bashKills: BashKills;
	subagents?: () => SubagentRuntime | undefined;
	askWaiter: ReturnType<typeof import("../domains/interactions/index.js").createAskUserWaiter>;
	findAskWaiter?: (
		clientId: string,
	) => ReturnType<typeof import("../domains/interactions/index.js").createAskUserWaiter> | undefined;
	findRuntime?: (clientId: string) => ClientRuntime | undefined;
	hasClientSocket?: (clientId: string) => boolean;
	fallbackPageCall?: PageCallFn;
	approvalWaiter: ReturnType<typeof import("../domains/interactions/index.js").createApprovalWaiter>;
	findApprovalWaiter?: (
		clientId: string,
	) => ReturnType<typeof import("../domains/interactions/index.js").createApprovalWaiter> | undefined;
	transport: TransportPort;
	pluginTools: PluginToolsBinder;
	pluginToolFilter(clientId: string, conv: Conversation): PluginAgentToolFilter;
	toolGuard?: () => ToolGuardHook | undefined;
	remoteOpsOf?: RemoteSdkOperationsFactory;
	langOf(clientId: string): string;
	/** LSP（宿主叶子 `server/lsp-tool.ts`）：内核只挂载工具定义与转发诊断，不 spawn 语言服务器。 */
	lsp?: LspPort;
	/** 定义归宿主的工具（`schedule` / `present_files` / `skill`）：实现全在宿主，内核只挂载定义。 */
	hostTools?: HostToolPorts;
	/** 跨对话协作宿主（`communicate`）：投递只走 `runtime.noteConversation`（唯一喂轮出口）。 */
	communication?: CommunicationHostBundle;
	mcpProjects?: () => { retain(cwd: string): () => void; prepare(cwd: string): Promise<unknown> } | undefined;
	/** 压缩 sidecar（宿主 `server/compaction-state.ts`）：落/清「上次压缩被中断」标记（#1042）。 */
	compactionMarker?: import("./session-compaction.js").CompactionMarkerPort;
	/** 待执行压缩正文的 sidecar（宿主 `server/pending-checkpoint-store.ts`）：重启后补做。 */
	pendingCheckpoint?: import("./manual-compaction.js").PendingCheckpointStorePort;
	bots?: () => BotChatPort | undefined;
	getRuntime(): ClientRuntime;
	getFaces(): HostFaces;
	claims?: TranscriptClaims;
	onToolEvent?(ev: PluginToolEvent): void;
	onRunEvent?(ev: PluginRunEvent): void;
}

interface RegistryResourceMaps {
	clientId: string;
	mcpReleases: Map<string, () => void>;
	unsubscribers: Map<string, () => void>;
	jitUnsubscribers: Map<string, () => void>;
	forgetPluginTools(conversationId: string): void;
}
const registryResources = new WeakMap<SessionRegistry, RegistryResourceMaps>();
export function createEngineSessionRegistry(deps: EngineSessionDeps): SessionRegistry {
	const mcpReleases = new Map<string, () => void>();
	const unsubscribers = new Map<string, () => void>();
	/** JIT 自动激活那一份订阅（与插件事件的订阅分开，关会话时各自注销）。 */
	const jitUnsubscribers = new Map<string, () => void>();

	const askApprovalFor = (conv: Conversation): AskApprovalFn => {
		return async (_toolCallId, toolName, params, reason, reasonEn, _conversationId, category, hits, signal) => {
			if (approvalSuppressionReason(conv.approvalPolicy, true, category?.id, toolName, params) !== null) {
				return { decision: "approve" };
			}
			const currentClientId = conv.meta.clientId;
			const targetWaiter =
				(typeof currentClientId === "string" && currentClientId.length > 0
					? deps.findApprovalWaiter?.(currentClientId)
					: undefined) ?? deps.approvalWaiter;
			// 通用投递：审批等待也是交互投递（插件不需要解析工具参数或全频道广播）。
			let argsText: string | undefined;
			try {
				argsText = params !== undefined ? JSON.stringify(params) : undefined;
			} catch {}
			deps.onRunEvent?.({
				type: "approval_request",
				conversationId: conv.id,
				clientId: typeof currentClientId === "string" && currentClientId ? currentClientId : deps.clientId,
				...(conv.meta.sessionFile ? { sessionId: conv.meta.sessionFile, sessionFile: conv.meta.sessionFile } : {}),
				toolCallId: _toolCallId,
				toolName,
				...(argsText ? { argsText } : {}),
				...(reason !== undefined ? { reason } : reasonEn !== undefined ? { reason: reasonEn } : {}),
				at: Date.now(),
			});
			return targetWaiter.request({
				conversationId: conv.id,
				toolName,
				params,
				// 两种语言各带一份：弹窗按界面语言取（英文界面不能只剩中文）。
				...(reason !== undefined ? { reason } : reasonEn !== undefined ? { reason: reasonEn } : {}),
				...(reasonEn !== undefined ? { reasonEn } : {}),
				...(category ? { category } : {}),
				...(hits && hits.length > 0 ? { hits } : {}),
				...(signal ? { signal } : {}),
			});
		};
	};

	const isApprovalEnabled = (): boolean =>
		deps.stateStore.getSettingsSnapshot(deps.clientId).toolApprovalEnabled !== false;

	const getApprovalRules = () => deps.getFaces().settingsFrame?.approvalRules?.();

	const resumeAgentPreset = (conv: Conversation, opened: OpenedSession): void => {
		const preset = deps.presets.agentPresetOf(conv.id);
		if (!preset || preset === DEFAULT_AGENT_PRESET) return;
		gateConversationPreset({
			session: opened.session,
			preset,
			settings: deps.stateStore.getSettingsSnapshot(deps.clientId),
			modes: {
				planMode: deps.chatModes.planModeOf(conv.id),
				delegateMode: deps.chatModes.delegateModeOf(conv.id),
			},
		});
	};

	/**
	 * 执行客户端是不是一次 Bot 执行（设备任务）：是就拿到它的工具面。
	 * 按 `conv.meta.clientId`（对话转手后归新客户端）解析，与 ask / pageCall 同一口径。
	 */
	const botFaceOf = (conv: Conversation) => {
		const current = conv.meta.clientId;
		const targetClientId = typeof current === "string" && current.length > 0 ? current : deps.clientId;
		return deps.bots?.()?.toolFace?.({
			clientId: targetClientId,
			...(conv.meta.kind === "bot" && conv.meta.botId ? { botId: conv.meta.botId } : {}),
		});
	};

	/**
	 * Bot 执行的活动工具集 = 白名单 ∩ 全部工具（老 `applyToolGating` 的 Bot 早返回）。
	 *
	 * 拿不到工具面的写口就什么也不做：真实的 SDK 会话一定有那三件套（`presetToolHostOf` 靠的是
	 * 同一批方法），没有写口的只可能是假体/半成品会话——那种会话本来就没有可放行的工具表，
	 * 在这里抛错只会先在注册表里留一个已 dispose 的脏会话项（`onOpened` 排在登记之后）。
	 */
	const gateBotTools = (conv: Conversation, opened: OpenedSession): void => {
		const face = botFaceOf(conv);
		if (!face) return;
		const host = botToolGateHostOf(opened.session);
		if (!host) return;
		applyBotToolGate({ host, face });
	};

	/**
	 * 进项目：先把该项目记住的 provider key 全部激活，再给「还没开始」的会话套上项目模型。
	 *
	 * 老实现 `server/agent-service.ts:4908-4909`（开会话）、`:14543`（切会话）、`:17167`（换目录）
	 * 三处都是这个顺序与语义：key 先、模型后（模型恢复自己还会再查一次该 provider 的 pin），
	 * 静默 + 自愈（记忆里的 key / 模型已经不在了就当那条记忆失效，不弹错），最后补一帧。
	 */
	const restoreProjectMemory = async (conv: Conversation, opened: OpenedSession): Promise<void> => {
		const runtime = deps.getRuntime();
		const memory = runtime.options.modelMemory;
		if (!memory) return;
		// 对话转手后归新客户端（与 ask / pageCall / 工具门禁同一口径）。
		const owner = conv.meta.clientId;
		const clientId = typeof owner === "string" && owner.length > 0 ? owner : deps.clientId;
		const admin = runtime.options.modelAdmin;
		const project = createProjectMemory({ clientId, memory, ...(admin ? { admin } : {}) });
		try {
			await project.restoreKeysForProject(conv.meta.cwd);
			// Bot / 子代理对话的模型由身份或父对话固定：项目模型只套普通对话（老实现 `!botExecution`）。
			if (conv.meta.kind === "user") {
				await project.restoreModelForProject({
					cwd: conv.meta.cwd,
					session: opened.session,
					resolveModel: deps.getFaces().resolveModel,
					onModelChanged: () => runtime.options.onSessionModelChanged?.(conv.id),
				});
			}
		} catch {}
		// 退役掉的对话不再占出帧：它已经被后一次重绑换下来了（老实现的 `activeId` 比对）。
		if (runtime.isDisposed() || conv.phase === "retired") return;
		runtime.publisher.request();
	};

	/** 页内操作 / 手机操控：跨客户端的运行时优先（后台执行 / 手机侧发起时也找得到那个连接）。 */
	const routing = {
		findRuntime: deps.findRuntime,
		hasClientSocket: deps.hasClientSocket,
		fallbackPageCall: deps.fallbackPageCall,
		runtime: () => deps.getRuntime(),
	};
	const pageCallOf = (conv: Conversation): PageCallFn => routePageCall(conv, routing);

	const hostOwnedTools = (conv: Conversation): unknown[] =>
		hostOwnedToolsOf({
			conv,
			lsp: deps.lsp,
			hostTools: deps.hostTools,
			agentBotTool: deps.bots?.()?.creationTool,
			isBotFace: Boolean(botFaceOf(conv)),
			lang: () => deps.langOf(deps.clientId),
			pageCall: pageCallOf(conv),
			phoneCall: routePhoneCall(conv, routing),
			askApproval: askApprovalFor(conv),
		});

	/**
	 * 每轮当前事实（现在只有并行认领简报）：与 `claim_files` 同一支端口、同一份认领表，挂载条件
	 * 也跟工具对齐（Bot 执行不参与）。**投递位置与去重不在这里**（`domains/turns/turn-context.ts`）。
	 */
	const turnContextFor = (conv: Conversation) => {
		const make = deps.hostTools?.claimReminder;
		if (!make || botFaceOf(conv)) return undefined;
		return make({
			...hostToolMountContext({ conv, lang: () => deps.langOf(deps.clientId) }),
			title: conv.meta.title,
		});
	};

	return createRegistry();

	function createRegistry(): SessionRegistry {
		/** 门控只需要「按对话取会话」，而会话注册表正是本函数的返回值：先留口子，建好再补上。 */
		let registry: SessionRegistry | undefined;
		const sessionTools = (conv: Conversation): unknown[] =>
			sessionHostToolsOf({
				conv,
				isBotFace: Boolean(botFaceOf(conv)),
				lang: () => deps.langOf(deps.clientId),
				hostTools: deps.hostTools,
				communication: deps.communication,
				...(deps.pendingCheckpoint ? { pendingCheckpoint: deps.pendingCheckpoint } : {}),
				messages: () => registry?.get(conv.id)?.session.messages ?? [],
				updatePlan: (steps, activeStepId) =>
					deps.getRuntime().handlers().updatePlan?.(steps, activeStepId, conv.id) ?? null,
				describePlan: formatPlanSummary,
			});
		const gating = createToolGating({
			clientId: deps.clientId,
			stateStore: deps.stateStore,
			presets: deps.presets,
			chatModes: deps.chatModes,
			langOf: deps.langOf,
			flush: () => deps.getRuntime().publisher.request(),
			sessionOf: (conversationId) => registry?.get(conversationId)?.session,
		});
		const gatingRefresh = createSessionGatingRefresh({
			clientId: deps.clientId,
			pluginTools: deps.pluginTools,
			pluginToolFilter: (cid, conv) => deps.pluginToolFilter(cid, conv),
			gating,
			getRuntime: () => deps.getRuntime(),
			sessionOf: (conversationId) => registry?.get(conversationId)?.session,
			botFaceOf: (conv) => Boolean(botFaceOf(conv)),
		});
		/**
		 * 设置变了就重放门控（老实现 `SettingsService` → `host.applyToolGating()` 那一条）。
		 * keel 这条链没有 `subscribeSharedSettings`，所以在这里直接订存储：
		 * 不订就会变成「设置里已经打开的工具，已开的会话永远等不到它」。
		 */
		const unsubscribeSettings = deps.stateStore.subscribeSettings((change) => {
			const opened = registry;
			if (!opened) return;
			if (compactionKeysChanged(change.before, change.settings)) {
				const settingsFrame = deps.getFaces().settingsFrame;
				for (const conv of deps.getRuntime().registry.list()) {
					const session = opened.get(conv.id)?.session;
					if (session) settingsFrame?.applyCompactionOverrides?.(session);
				}
			}
			if (!gatingKeysChanged(change.before, change.settings)) return;
			const syncPlugins = pluginKeysChanged(change.before, change.settings);
			gatingRefresh.applySettings(syncPlugins);
		});
		const created = (registry = new SessionRegistry({
			agentDir: deps.agentDir,
			dataDir: deps.stateStore.dataDir,
			clientId: deps.clientId,
			claims: deps.claims,
			turnContextFor,
			// 扩展的 UI 上下文：子代理用 headless（dialog 立刻 null、不等浏览器），真对话用浏览器那份。
			uiContextOf: (conv) =>
				deps.getFaces().uiBridge?.uiContextFor(conv.meta.kind === "subagent" ? undefined : conv.id),
			/**
			 * 注册面 = **库存全量**（不是「此刻允许的那一批」）：SDK 只能激活已创建的工具，而设置随时会变
			 * （用户打开一个默认关闭的工具、把工具移进/移出按需名单）。老实现同样是「先把所有工具建出来，
			 * 再用 `setActiveToolsByName` 决定本次哪些活跃」——注册时就按设置减法的活，会让后来才被允许的
			 * 工具永远无法激活。平台不支持的工具不注册（否则会在错的系统上被门控放行）。
			 */
			toolsFor: () => {
				const inventory = resolveToolLoadout({ switches: { disabledAgentTools: [] } }).tools;
				return gating.lazyOn() ? [...inventory, LOAD_TOOLS_TOOL_NAME] : inventory;
			},
			customToolsFor: (conv) => [
				...withChatModeGates(
					[
						createAskQuestionTool({
							waiter: {
								askUser: (questions, signal) => {
									const currentClientId = conv.meta.clientId;
									const targetWaiter =
										(typeof currentClientId === "string" && currentClientId.length > 0
											? deps.findAskWaiter?.(currentClientId)
											: undefined) ?? deps.askWaiter;
									return targetWaiter.askUser(questions, signal, conv.id);
								},
							},
							conversationId: conv.id,
						}),
						...(deps.subagents?.() ? [deps.subagents()!.toolFor(() => conv.id)] : []),
						...sessionTools(conv),
						// `browser_page` 的定义在内核；`browser_script` / `browser_design` 的定义在宿主，
						// 三件走同一支 `pageCallOf(conv)`（宿主那两件由 `hostOwnedTools` 挂）。
						makeBrowserPageTool({ pageCall: pageCallOf(conv), lang: () => deps.langOf(deps.clientId) }, conv.id),
						...(() => {
							try {
								const mgr = deps.getFaces().terminalOf?.(conv.id, conv.meta.cwd) as
									{ persistentTools?: (cwd: string, lang?: () => string) => unknown[] } | undefined;
								return mgr?.persistentTools?.(conv.meta.cwd, () => deps.langOf(deps.clientId)) ?? [];
							} catch {
								return [];
							}
						})(),
						...createGuardedBuiltinTools({
							cwd: resolveWorkspaceSessionDir(deps.stateStore.dataDir, conv.meta.cwd),
							...(deps.remoteOpsOf ? { remoteOpsOf: deps.remoteOpsOf } : {}),
							getLang: () => deps.langOf(deps.clientId),
							getRules: getApprovalRules,
							isApprovalEnabled,
							conversationId: () => conv.id,
							bashKills: deps.bashKills,
							background: () => deps.getFaces().background,
							guard: deps.toolGuard,
							askApproval: askApprovalFor(conv),
							// 终端接管 bash：宿主工厂返回实现就替换内置 bash（见 `terminal-bash-wiring.ts`）。
							...terminalBashOption(deps, conv, resolveWorkspaceSessionDir(deps.stateStore.dataDir, conv.meta.cwd)),
						}),
						// 带 `soft` 参数的 `edit` 覆盖（定义归宿主叶子 `edit-tool.ts`）：同名后写覆盖上面的 guarded `edit`，
						// 与内置 `edit` 一样不额外进 modeGated 重包装，门控口径不变。
						...(deps.hostTools?.editTool
							? [
									deps.hostTools.editTool(
										hostToolMountContext({
											conv,
											lang: () => deps.langOf(deps.clientId),
											askApproval: askApprovalFor(conv),
										}),
									),
								]
							: []),
						makeBgTaskTool({ background: () => deps.getFaces().background, conversation: () => conv.id }),
						/**
						 * `patch` 是宿主工具（SDK 没内置它）：不注册就永远不能在活跃集里出现，
						 * 而它又是按需加载的典型样例（名单里最常被加载的一个）。
						 */
						wrapPatchToolWithPermission(
							makePatchTool({
								cwd: conv.meta.cwd,
								lang: () => deps.langOf(deps.clientId),
								// 实时诊断只转发宿主的查询（语言服务器子进程在宿主叶子里，内核不 spawn）。
								...(deps.lsp?.liveDiagnostics ? { liveDiagnostics: deps.lsp.liveDiagnostics } : {}),
							}),
							conv.meta.cwd,
							() =>
								deps.presets.permissionOf(conv.id) ??
								deps.stateStore.getSettingsSnapshot(deps.clientId).defaultPermissionPreset ??
								DEFAULT_PERMISSION_PRESET,
							() => [...deps.getRuntime().roots],
							() => deps.langOf(deps.clientId),
							askApprovalFor(conv),
							() => conv.id,
							getApprovalRules,
							isApprovalEnabled,
						),
						// 宿主工具（`lsp` / `agent_bot` / `schedule`，定义归宿主）：与 `patch` 同一批门控。
						...hostOwnedTools(conv),
						...deps.pluginTools.defsFor(deps.clientId, conv.id, deps.pluginToolFilter(deps.clientId, conv)),
					],
					{
						planMode: () => deps.chatModes.planModeOf(conv.id),
						delegateMode: () => deps.chatModes.delegateModeOf(conv.id),
						getLang: () => deps.langOf(deps.clientId),
						readOnlyContext: () => {
							const s = deps.stateStore.getSettingsSnapshot(deps.clientId);
							return {
								trustedReadOnlyTools: s.trustedReadOnlyTools?.length ? new Set(s.trustedReadOnlyTools) : undefined,
								trustedReadOnlyPlugins: s.trustedReadOnlyPlugins?.length
									? new Set(s.trustedReadOnlyPlugins)
									: undefined,
							};
						},
					},
				),
				// `load_tools` 只在按需加载真的生效时注册（开关开 + 名单非空）：关着时它连库存都不在，
				// 活跃集与模型请求的 tools 数组里也永远不会出现。
				...(gating.lazyOn() ? [gating.loadToolsToolFor(conv)] : []),
				// Bot 执行专属工具（`device_collab`）：老实现 `...(botExecution ? [makeDeviceCollabTool()] : [])`。
				...(botFaceOf(conv)?.tools() ?? []),
			],
			/** 模式开关拨完之后的重放（老实现 `setPlanMode` / `setDelegateMode` → `applyToolGating`）。 */
			/**
			 * 门控重放：模式开关（setPlanMode / setDelegateMode）与设置变更（宿主 applyToolGating）共用同一份。
			 * 不传 id = 所有已开会话都重放（设置改动对每个会话都成立）。
			 */
			replayToolGating: (conversationId) => {
				gatingRefresh.replayToolGating(conversationId);
			},
			onCloseAll: () => unsubscribeSettings(),
			botSessionDir: (botId) => deps.bots?.()?.sessionDir?.(botId),
			bindBotSession: async (conv, opened) => {
				const bots = deps.bots?.();
				if (!bots?.bindTranscriptSession) return;
				const curModel = opened.session.model as { provider?: string; id?: string } | undefined;
				const curModelStr = curModel?.provider && curModel?.id ? `${curModel.provider}/${curModel.id}` : undefined;
				const fallbackModel =
					deps.stateStore.getDefaultModel?.("pi") ??
					deps.stateStore.getProjectModel?.(deps.clientId, conv.meta.cwd, "pi") ??
					curModelStr;
				const binding = await bots.bindTranscriptSession({
					botId: conv.meta.botId,
					cwd: conv.meta.cwd,
					fallbackModel,
					entries: (opened.getEntries?.() ?? []) as readonly BotChatSessionEntry[],
					appendCustomEntry: (type, data) => opened.appendCustomEntry?.(type, data),
				});
				if (binding.bot) {
					conv.setBot(binding.bot.id, binding.bot.name);
				}
				if (binding.readOnly) {
					conv.setReadOnly(true);
				}
				if (binding.warningNotice) {
					deps.transport.send({
						type: "notice",
						level: "warning",
						text: binding.warningNotice.text,
						textEn: binding.warningNotice.textEn,
					});
				}
				if (binding.model && opened.session.setModel) {
					try {
						if (curModel?.provider !== binding.model.provider || curModel?.id !== binding.model.modelId) {
							const modelObj = await deps.getFaces().resolveModel(binding.model.provider, binding.model.modelId);
							if (modelObj) {
								await opened.session.setModel(modelObj);
							}
						}
					} catch {}
				}
			},
			prepare: async (conv) => {
				const release = deps.mcpProjects?.()?.retain(conv.meta.cwd);
				if (release) mcpReleases.set(conv.id, release);
				await deps.mcpProjects?.()?.prepare(conv.meta.cwd);
				if (conv.meta.kind !== "bot" && conv.meta.sessionFile) {
					const bound = deps.bots?.()?.resolveTranscriptBot?.(conv.meta.sessionFile);
					if (bound?.id) conv.setBot(bound.id);
				}
				if (conv.meta.kind === "bot" && conv.meta.botId) {
					await deps.bots?.()?.prepareChat?.(conv.meta.botId);
				}
			},
			onOpened: (conv, opened) => {
				const runtime = deps.getRuntime();
				const faces = deps.getFaces();
				const sessionFile = opened.sessionFile ?? conv.meta.sessionFile;
				// 家谱落盘：从子会话转录里读回父子边（完成 / 切走 / 重启后重开历史子会话时，
				// parentId 与 child 身份装回对话对象；运行中派发的路径自带 parentId，这里不动）。
				restoreSubagentLink(conv, opened);
				restoreChannel(conv, opened);
				restoreAgentProfile(conv, opened);
				syncAgentProfileMarker(conv, opened);
				restoreTranscriptTitle(conv, opened.title);
				// 上次压缩在进程死掉时没走完（#1042）：打开时提示一句，读完即删（只说一次）。
				const interruptedNotice = interruptedCompactionNotice(deps.compactionMarker, sessionFile);
				if (interruptedNotice && !deps.transport.isClosed()) deps.transport.send(interruptedNotice);
				runtime.noteSessionFile(opened.sessionFile, conv.meta.cwd);
				faces.settingsFrame?.applySessionOverrides?.(opened.session);
				wrapSessionReloadOverrides(opened.session, () =>
					deps.getFaces().settingsFrame?.applySessionOverrides?.(opened.session),
				);
				// 登记了但没来得及压的 checkpoint（进程在「工具返回 → 压缩开始」那几毫秒里被杀）：
				// 读回来当 pending，**不关门**——没回合可压就等下一轮，有回合就下一次收口补做。
				const restoredNotice = restorePendingCheckpointNotice(conv, sessionFile, deps.pendingCheckpoint);
				if (restoredNotice && !deps.transport.isClosed()) {
					deps.transport.send({ type: "notice", level: "info", ...restoredNotice });
				}
				// 压缩正文单源：模型自写的 checkpoint 交给会话上的压缩补丁——压缩时直接取走当结果，
				// 不另发摘要请求；排队期间自动阈值压缩让位（一次请求只压一次）。
				faces.settingsFrame?.installCompactionPatch?.(opened.session, {
					takeProvidedSummary: () => takePendingCheckpoint(conv, deps.pendingCheckpoint),
					isCheckpointPending: () => hasManualCompaction(conv),
					onAutoCompactionFailure: (info) => {
						if (deps.transport.isClosed()) return;
						const secs = Math.max(1, Math.round(info.cooldownMs / 1000));
						deps.transport.send({
							type: "notice",
							level: info.suspended ? "error" : "warning",
							text: info.suspended
								? `自动压缩连续失败 ${info.consecutiveFailures} 次（${info.error}），已暂停自动阈值压缩以避免重复消耗额度；可手动执行 /compact 或切换模型恢复。`
								: `自动压缩失败（${info.error}），${secs} 秒内不会自动重试。`,
							textEn: info.suspended
								? `Auto-compaction failed ${info.consecutiveFailures} times in a row (${info.error}); automatic threshold compaction is paused to prevent repeated charges. Run /compact or switch models to resume.`
								: `Auto-compaction failed (${info.error}); cooling down for ${secs}s before retrying.`,
						});
					},
				});
				faces.chatMode?.restore?.(conv.id);
				deps.presets.setPermission(conv.id, faces.presetTranscript?.readPermission?.(conv.id));
				resumeAgentPreset(conv, opened);
				// Bot 执行的门禁排在预设之后：白名单是最终口径（老实现的早返回）。
				gateBotTools(conv, opened);
				// 预设与 Bot 之后才重放按需加载门控（老实现同一个函数末尾）。Bot 执行不叠加（早返回）。
				if (!botFaceOf(conv)) gating.replay(conv, opened.session);
				// JIT 自动激活（issue #652）：SDK 先发 `tool_execution_start` 再因不在活跃集回 not found，
				// 这里把这个工具补进已加载集并重放门控——只为下一轮，不改本轮结果。
				// `agent_start`（每轮开跑前）也重放一次：SDK 的 `reload()`（切模式 / 重载扩展）会把
				// 「所有自定义工具」重新激活，不在这里拉回来，计划模式剔掉的写工具、按需未加载的工具会当轮复活。
				const jitUnsubscribe = opened.session.subscribe?.((event) => {
					const ev = event as { type?: string; toolName?: string } | undefined;
					if (ev?.type === "agent_start") {
						gatingRefresh.onAgentStart(conv, opened.session);
						return;
					}
					if (ev?.type !== "tool_execution_start" || typeof ev.toolName !== "string") return;
					gatingRefresh.onToolStart(conv, opened.session, ev.toolName);
				});
				if (jitUnsubscribe) jitUnsubscribers.set(conv.id, jitUnsubscribe);
				// 项目记忆（该项目的 {模型, provider key}）：晚于预设与门禁，失败不影响会话可用。
				// 返回 Promise 让 `ensure()` 等它落定：否则它和调用方随后的 `setModel(req.model)`
				// （插件显式指定的模型）抢同一格，项目模型会把它覆盖掉（用户看到的就是「模型选择记不住」）。
				const projectMemoryRestore = restoreProjectMemory(conv, opened);
				const requestOwnerPublish = () => {
					const cid = conv.meta.clientId;
					(typeof cid === "string" && cid.length > 0
						? (deps.findRuntime?.(cid) ?? runtime)
						: runtime
					).publisher.request();
				};
				const offPlugin = subscribePluginSessionEvents({
					session: opened.session,
					conv,
					clientId: deps.clientId,
					sessionId: opened.sessionId,
					onChange: requestOwnerPublish,
					onToolEvent: (ev) => deps.onToolEvent?.(ev),
					onRunEvent: (ev) => deps.onRunEvent?.(ev),
				});
				// 压缩门态（#1042）：`compaction_start/end` 是横幅与投递门的唯一写者。
				const offCompaction = subscribeSessionCompactionAndRetry({
					session: opened.session,
					conv,
					sessionFile,
					compactionMarker: deps.compactionMarker,
					trackToolEvent: (event) => runtime.turns.trackToolEvent(conv.id, event),
					requestPublish: () => runtime.publisher.request(),
					requestOwnerPublish,
					drainParkedPrompts: () => void runtime.drainParkedPrompts(conv.id),
				});
				// SDK 内置斜杠命令（如 `/name`）直接写 session_info 并发 `session_info_changed`，
				// 不经过宿主 renameSession：在此同步驻留内存标题并刷新侧栏会话行。
				const offInfoChanged = opened.session?.subscribe?.((event: unknown) => {
					if (!event || typeof event !== "object") return;
					const type = (event as { type?: string }).type;
					if (type !== "session_info_changed") return;
					const name =
						typeof (event as { name?: unknown }).name === "string" ? (event as { name: string }).name.trim() : "";
					if (!name) return;
					conv.rename(name);
					runtime.publisher.request();
					void runtime.optionalFrames()?.refreshSessions?.();
				});
				unsubscribers.set(conv.id, () => {
					offPlugin();
					offCompaction?.();
					if (typeof offInfoChanged === "function") offInfoChanged();
				});
				return projectMemoryRestore;
			},
			onClosed: (conversationId) => {
				gatingRefresh.onClosed(conversationId);
				for (const m of [mcpReleases, jitUnsubscribers, unsubscribers]) {
					m.get(conversationId)?.();
					m.delete(conversationId);
				}
				deps.pluginTools.forget(deps.clientId, conversationId);
				// 扩展绑定没了 = 它写下的 statuses / widgets 到此为止（回收只有这一个时机，#1130）。
				deps.getFaces().uiBridge?.releaseConversation?.(conversationId);
			},
			onTransferred: (other, sourceId, targetId) => {
				const src = registryResources.get(other);
				if (!src) return;
				gatingRefresh.onTransfer(sourceId, targetId);
				for (const [from, to] of [
					[src.mcpReleases, mcpReleases],
					[src.jitUnsubscribers, jitUnsubscribers],
					[src.unsubscribers, unsubscribers],
				] as const) {
					const fn = from.get(sourceId);
					if (fn) {
						from.delete(sourceId);
						to.set(targetId, fn);
					}
				}
				src.forgetPluginTools(sourceId);
				// 同一 context 内的 id 重映射：条目跟着走；跨客户端过户仍拿不到源侧条目（已知缺口）。
				deps.getFaces().uiBridge?.transferConversation?.(sourceId, targetId);
			},
			onSessionFile: (conv, sessionFile) =>
				bindSessionFileWithNotice(deps.getRuntime().registry, deps.transport, conv, sessionFile),
		}));
		registryResources.set(created, {
			clientId: deps.clientId,
			mcpReleases,
			unsubscribers,
			jitUnsubscribers,
			forgetPluginTools: (conversationId) => deps.pluginTools.forget(deps.clientId, conversationId),
		});
		return created;
	}

	function wrapSessionReloadOverrides(session: unknown, reapply: () => void): void {
		try {
			const target = session as {
				reload?: (this: unknown, ...args: unknown[]) => unknown;
				__keelSessionReloadWrap?: boolean;
			};
			if (!target || typeof target.reload !== "function" || target.__keelSessionReloadWrap) return;
			const original = target.reload;
			target.reload = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
				try {
					return await original.apply(this, args);
				} finally {
					try {
						reapply();
					} catch {}
				}
			};
			target.__keelSessionReloadWrap = true;
		} catch {}
	}
}
