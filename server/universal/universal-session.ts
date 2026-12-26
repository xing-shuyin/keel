import { captureQuickAskConversation } from "../quick-ask-context.js";
import { randomUUID } from "node:crypto";
import {} from "../../shared/data-dir.js";
import { isDefaultConversationTitle } from "../../shared/session.js";
import type { DispatchSession, TerminalManagerLike } from "../engine-service.js";
import type {
	ClientMessage,
	CommandDef,
	ElsewhereRunning,
	PromptAttachment,
	ServerMessage,
	UiMessage,
	UiState,
	UiModelConfigEntry,
	WorktreeInfo,
	ToolBridgeEngineId,
	UiQueuedQuestion,
	UiToolApproval,
	QuestionAnswer,
	PlanState,
	PlanStep,
	AgentEngineCapabilities,
	QueuedPromptAttachment,
} from "../../shared/protocol.js";
import type { ComposerDraftValue } from "../core/runtime/composer-drafts.js";
import { PlanStore } from "../core/runtime/domains/goals/plan-store.js";
import { FilesService } from "../files-service.js";
import {} from "../payload-limits.js";
import { TerminalManager, makePersistentTerminalTools } from "../terminals.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type BackgroundPanel } from "../background-panel.js";
import {} from "../background-task-service.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import { ModelAdminService } from "../model-admin.js";
import { WebUIContext } from "../webui-context.js";
import { type UniversalUiBridge } from "./session-ui-bridge.js";
import {
	applyUniversalSandboxToSource,
	createUniversalSandbox,
	destroyUniversalSandbox,
	diffUniversalSandbox,
	persistUniversalSandbox,
	promoteUniversalSandbox,
	resetUniversalSandbox,
	type SandboxOpsHost,
} from "./sandbox-ops.js";
import { ApprovalQueue } from "./approval-queue.js";
import { SnapshotEmitter } from "./snapshot-emitter.js";
import { ModelRegistry } from "./model-registry.js";
import { generateScmCommitMessage } from "./scm-commit-message.js";
import { TurnStats } from "./turn-stats.js";
import { DetachGrace } from "./detach-grace.js";
import { handoffConversation as runHandoff } from "./handoff.js";
import { steerActiveTurn as runSteer } from "./turn-steer.js";
import { flushAssistantStretch as flushAssistantStretchMessages } from "./turn-messages.js";
import {
	checkpointTurn as checkpointTurnToDisk,
	scheduleTurnCheckpoint,
	type TurnCheckpointHost,
} from "./turn-checkpoint.js";
import {
	installSkill as installSkillToDisk,
	uninstallSkill as uninstallSkillFromDisk,
	type SkillInstallHost,
} from "./skill-install.js";
import type {
	AgentCompactionSummaryChunk,
	AgentCompactionUpdate,
	AgentEventSink,
	AgentTurnMeta,
	BaseAgentDriver,
} from "./driver-base.js";
import { type UniversalSubagentSpawnSpec } from "./subagent-spawn-plan.js";
import { type SubagentRuntime } from "./subagent-runtime.js";
import {} from "./drivers/claude-catalog.js";
import {} from "./drivers/claude-acp-driver.js";
import {} from "./drivers/codex-catalog.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import { buildRebuiltContext, planTurnOpen, type ActiveUniversalTurn } from "./turn-plan.js";
import {
	abortUniversalConversation,
	attachUniversalTurnError,
	emitUniversalDelta,
	guardUniversalSink,
	settleUniversalTranscript,
	type TurnAbortHost,
} from "./turn-abort.js";
import { continueUniversalTurn, handleActiveTurnInput, type UniversalTurnRunHost } from "./turn-run.js";
import { deleteUniversalMessage, type TranscriptEditHost } from "./transcript-edits.js";
import {
	createAcpReplayState,
	getLiveSubagentsCount,
	scheduleAcpReplay,
	type AcpSubagentRuntimeHost,
} from "./acp-subagent-runtime.js";
import { type ClientStateStore } from "../client-state.js";
import { messageTextWithQuotes } from "../../shared/text-quote.js";
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import { SandboxManager } from "../sandbox-service.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import { MarkerService } from "../marker-service.js";
import type { PageCallRequest, PageCallResult } from "../core/runtime/browser-page-tool.js";
import type { PhoneCallRequest, PhoneCallResult } from "../core/runtime/contracts/phone.js";
import { PageCallBridge, type PageCallBridgeHost } from "./page-call-bridge.js";
import {
	type ConversationBranchingHost,
	editUniversalMessage,
	forkUniversalSession,
	persistUniversalConversation,
	rollbackUniversalConversation,
} from "./conversation-branching.js";
import {
	type ConversationRemovalHost,
	deleteUniversalProjectSessions,
	deleteUniversalSession,
	dismissUniversalConversation,
	dismissUniversalFinishedSubagents,
} from "./conversation-removal.js";
import {
	type ConversationMetaHost,
	pinUniversalSession,
	renameUniversalConversation,
	renameUniversalSession,
	saveUniversalDraft,
	setUniversalConversationPinned,
} from "./conversation-meta.js";
import { finalizeUniversalTurn, type TurnFinalizeHost } from "./turn-finalize.js";
import {
	emitUniversalSessionState,
	pushUniversalSessionsForCwd,
	refreshUniversalSessions,
	resolveUniversalSessionDisplayName,
	searchUniversalSessions,
	sessionConversations,
	type SessionListHost,
	setUniversalSessionListLimit,
} from "./session-list.js";
import { hasUniversalHistoryRow, isPendingUniversalTurn } from "./session-rows.js";
import {
	type CompactionOpsHost,
	finishUniversalCompaction,
	handleUniversalCompactionSummaryChunk,
	handleUniversalCompactionUpdate,
	startUniversalCompaction,
} from "./compaction-ops.js";
import { pushUniversalSettings, setUniversalSettings, type SettingsBridgeHost } from "./settings-bridge.js";
import {
	applyUniversalModelToDrivers,
	clearUniversalDefaultModel,
	isUniversalModelCompatible,
	listUniversalModels,
	type ModelOpsHost,
	pickUniversalFallbackModel,
	pushUniversalDefaultModel,
	setUniversalDefaultModel,
	setUniversalModel,
	setUniversalThinking,
} from "./model-ops.js";
import {
	sendCompactedMessages,
	sendToolInfo,
	sendToolPrompt,
	type ToolIntrospectionHost,
} from "./tool-introspection.js";
import {
	addUniversalPlanStep,
	deleteUniversalPlanStep,
	type PlanOpsHost,
	updateUniversalPlan,
	updateUniversalPlanMarkdown,
	updateUniversalPlanStep,
} from "./plan-ops.js";
import { bridgeToolContext } from "../tool-bridge-host.js";
import type { AskUserPort } from "../core/runtime/adapters/tools/ask-question.js";
import { type AskUserWaiter } from "../core/runtime/domains/interactions/index.js";
import type { QuestionResult } from "../core/runtime/pending-question.js";
import { isToolBridgeEngineId } from "../tool-bridge-settings.js";
import { type InternalMcpToolDef } from "./internal-mcp.js";
import { SlashCommandsService, parseSlash } from "../slash-commands.js";
import { type DiscoveredSkill } from "../skill-discovery.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import type { ClaimStore } from "../claim-store.js";
import type { ParallelPeerView } from "../claim-files-tool.js";
import { TurnContextLedger, type TurnContextNote } from "../core/runtime/contracts/turn-context.js";
import type {
	PluginCommandDef,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginRunEvent,
} from "../plugins.js";
import { getAppVersion } from "../pkg-info.js";
import { type UpdateChecker } from "../update-service.js";
import { createQueuedEntry, removeQueuedEntry } from "../queue-utils.js";
import { SubagentTemplatesStore } from "../subagent-templates.js";
import { type SubagentToolHost, type SubagentSnapshot } from "../subagents.js";
import { type SubagentNotices } from "../subagent-notices.js";
import { type ContextWindowSource } from "../core/runtime/context-usage-percent.js";
import { THINKING_LEVELS } from "../../shared/thinking-levels.js";
import { PromptIdempotencyGate } from "../../shared/prompt-idempotency.js";
import { delegateNoticeText } from "../core/runtime/delegate-mode.js";
import { delegateCompletionNotice, dispatchToDelegate } from "./delegate-dispatch.js";
import { planModeNoticeText } from "../core/runtime/plan-mode.js";
import type { DriverFactory } from "./universal-service.js";
import { type ServerLang } from "../i18n.js";
import {
	fetchUniversalMcpMarket,
	fetchUniversalSkillContent,
	fetchUniversalSkillMarket,
	type MarketOpsHost,
} from "./market-ops.js";
import {
	collectSessionSkills,
	listSlashModels,
	reloadUniversalResources,
	type SessionResourcesHost,
} from "./session-resources.js";
import {
	createUniversalConversation,
	refreshUniversalWorktreeInfo,
	removeUniversalWorktree,
	resolveUniversalConversation,
	setUniversalCwd,
	setUniversalWorkspaceRoots,
	switchUniversalConversation,
	switchUniversalSession,
	type WorkspaceOpsHost,
} from "./workspace-ops.js";
import {
	exportPresetVia,
	importPresetVia,
	importPresetFromUrlVia,
	pushPresetCatalogVia,
	sharePresetVia,
	type PresetSharePort,
} from "../preset-share.js";
import {
	applyUniversalPreset,
	createPresetSharePort,
	deleteUniversalPreset,
	saveUniversalPreset,
	type PresetOpsHost,
} from "./preset-ops.js";
import {
	buildInternalMcpTools as buildSessionInternalMcpTools,
	toolBridgeCandidates as collectSessionToolBridgeCandidates,
	type SessionToolBridgeHost,
} from "./session-tool-bridge.js";
import { buildUniversalSnapshotState } from "./snapshot-projection.js";
import {
	bootstrapUniversalSession,
	composeUniversalSession,
	type UniversalSessionCompositionHost,
	type UniversalSessionOptions,
} from "./composition.js";
/**
 * A browser refresh or a short network drop detaches the last sink for a moment. Pending
 * approvals/questions wait this long for a reattach instead of being denied/cancelled at
 * once. A session that never had a client (plugin:/scheduler: runs) still fails fast.
 */
const DETACHED_CLIENT_GRACE_MS = 30_000;

export class UniversalSession implements DispatchSession {
	public cwd: string;
	private readonly clientId: string;
	private readonly sinks = new Set<(msg: ServerMessage) => void>();
	/** 帧 / 状态变化观察者（宿主共享视图用；`null` = 状态可能变了，帧 = 一次广播）。不进 `sinks`，不参与断连宽限计数。 */
	private readonly observers = new Set<(msg: ServerMessage | null) => void>();
	/** 快照出帧：闸、合帧定时器与待发全量标记都在模块里，这里只注入会话状态与发送能力。 */
	private readonly snapshotEmitter = new SnapshotEmitter({
		currentState: (id) => this.nextSnapshotState(id),
		send: (msg) => this.send(msg),
		sinks: () => this.sinks,
		isDisposed: () => this.disposed,
		onFlushed: () => this.notifyObservers(null),
	});
	private readonly store: UniversalSessionStore;
	private readonly idempotency = new PromptIdempotencyGate();
	private readonly stateStore?: ClientStateStore;
	private driver: BaseAgentDriver;
	private readonly sandboxes: SandboxManager;
	private readonly markerSvc: MarkerService;
	private worktreeInfo: WorktreeInfo | null = null;
	private readonly dataDir: string;

	private readonly files: FilesService;
	private readonly terminals: TerminalManager;
	private readonly bg: BackgroundPanel;
	private readonly modelAdmin: ModelAdminService;
	private readonly agentDir: string;

	private readonly slash: SlashCommandsService;
	private readonly pluginToolsProvider?: (cwd?: string) => unknown[];
	private readonly pluginCommandsProvider?: () => PluginCommandDef[];
	private readonly schedulerStore?: () => SchedulerStore | undefined;
	private readonly claimStore?: () => ClaimStore | undefined;
	private readonly parallelPeersProvider?: () =>
		| ((
				cwd: string,
				excludeConvId?: string,
				excludeClientId?: string,
		  ) => Array<ParallelPeerView & { sameClient?: boolean }>)
		| undefined;
	private readonly onQuit?: () => boolean;
	private readonly subagentTemplates: SubagentTemplatesStore;
	private skillsCache: DiscoveredSkill[] = [];

	private disposed = false;
	// 构造时并不知道本引擎是不是客户端的活动引擎：MultiEngineBroker.ensureAttached 挂载完会立刻
	// setEngineActive(engine === activeEngine)。若默认 true，后台挂载的引擎会在归属确定前的 attach
	// 帧里把「服务启动目录的空白对话」当活动对话推进合并侧栏——用户看到一条 cwd=服务启动目录的
	// 幻影「新对话」。默认 false，等归属确定（setEngineActive）后再亮出活动空白对话。
	private engineActive = false;
	private rev = 1;
	private version = 1;
	// 只由 `activateConversation()` / 少数建新对话的路径写入（构造器里必然写一次，TS 看不到方法内的赋值）。
	private activeConvId = "";
	private conversations = new Map<string, UniversalConversation>();
	private readonly conversationDrivers = new Map<string, BaseAgentDriver>();
	private readonly activeTurns = new Map<string, ActiveUniversalTurn>();
	private readonly conversationAborts = new Map<string, Promise<void>>();
	/** `session/load` 重放运行态（在途 / 已试 / 待 wait 的 promise / 抖动定时器）单源在 `acp-subagent-runtime.ts`。 */
	private readonly acpReplay = createAcpReplayState();
	/** 上面那份端口的缓存：只在第一次用到时装配，之后复用。 */
	private acpHostCache: AcpSubagentRuntimeHost | null = null;

	public get isStreaming(): boolean {
		return this.activeTurns.has(this.activeConvId);
	}
	private projectGeneration = 0;
	private switchingProject = false;
	private markerOrigins = new Map<string, { conv: UniversalConversation; cwd: string }>();
	private readonly deltaSeqByConversation = new Map<string, number>();
	/** 合帧定时器句柄：读写都委托给快照出帧模块（`turn-finalize` 等宿主端口用它）。 */
	private get snapshotTimer(): NodeJS.Timeout | null {
		return this.snapshotEmitter.snapshotTimer;
	}

	private set snapshotTimer(timer: NodeJS.Timeout | null) {
		this.snapshotEmitter.snapshotTimer = timer;
	}
	/**
	 * 每条对话上一次拼进正文的事实指纹（与内核 `TurnRunner.lastTurnContext` 同口径）：同一份事实
	 * 不重复拼。ACP 只有「正文」这一种物理落点，所以去重是省 token 与不让历史堆积过期简报的手段；
	 * 前缀缓存靠的仍是「落进转录」这个事实本身。
	 */
	private readonly turnContext = new TurnContextLedger();
	/** Engine permission requests awaiting a human answer: 审批队列（拒绝/超时/快照投影都归它）。 */
	private readonly approvals: ApprovalQueue;
	/** The last browser went away: hold approvals/questions briefly for a reconnect. */
	private readonly detachGrace = new DetachGrace(DETACHED_CLIENT_GRACE_MS, {
		isDisposed: () => this.disposed,
		sinkCount: () => this.sinks.size,
		onExpire: () => {
			this.denyPendingApprovals("no attached client");
			this.cancelPendingQuestions("no attached client");
		},
	});
	private readonly pageCalls = new PageCallBridge();
	private readonly askWaiter: AskUserWaiter;
	private readonly questionCreatedAt = new Map<string, number>();
	private readonly sessionDrafts = new Map<string, ComposerDraftValue>();

	private readonly engine: ToolBridgeEngineId;
	private readonly planStore: PlanStore;
	private readonly backgroundTasks?: BackgroundTaskService;
	private currentModel = "default";
	private thinkingLevel = "medium";
	private lang = "zh";
	private readonly modelRegistry = new ModelRegistry();
	private readonly turnStats = new TurnStats(this.modelRegistry, {
		currentModel: () => this.currentModel,
		agentDir: () => this.agentDir,
	});
	private modelsListed = false;
	private firstModelListId?: string;
	/** 每对话的累计成本读数基线（累计口径的成本取差分用）。 */

	private readonly driverFactory?: DriverFactory;
	private onRunEvent?: (event: PluginRunEvent) => void;
	private onConversationChanged?: () => void;
	private readonly crossEngineDeliver?: (parentId: string, text: string) => Promise<boolean> | boolean;
	/**
	 * 别处持有方投影（宿主注入）：本引擎里**别的席位**还开着的对话。
	 * 引擎自己那份 `conversations` 帧是逐席位的，没有这张表就永远看不到「同一引擎、另一个页面开着」的会话
	 * （跨引擎页由 broker 合并，引擎内部这一层得自己补）。
	 */
	private readonly elsewhereProvider?: () => ElsewhereRunning[];
	private readonly internalMcpUrl?: () => string | null;
	private lastPluginConversationId = "";
	/** 子代理运行态（派发/驱动/等待/交接/通知）单源在 `subagent-runtime.ts`，这里只转发。 */
	private readonly subagentRuntime: SubagentRuntime;
	/** 完成通知的合并/熔断/提交点与 pi 引擎同一份实现；本层只提供口（见 `noteConversation`）。 */
	private readonly subagentNotices: SubagentNotices;
	public readonly subagentHost: SubagentToolHost;
	private readonly uiBridge: UniversalUiBridge;
	/** 桌面部（statuses / widgets）：形状与寿命规则全在 `session-ui-bridge.ts`，这里只转发。 */
	public get webUi(): WebUIContext {
		return this.uiBridge.webUi;
	}
	private readonly elseWhereCheck?: (convId: string) => boolean;
	private readonly updater: UpdateChecker;
	constructor(opts: UniversalSessionOptions) {
		this.clientId = opts.clientId;
		this.cwd = opts.cwd;
		this.dataDir = opts.dataDir ?? (opts.stateStore as any)?.dataDir ?? "";
		this.agentDir = opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? "";
		const engine = opts.engine ?? opts.driver.engineId ?? opts.driver.id;
		this.engine = isToolBridgeEngineId(engine) ? engine : "claude";
		this.backgroundTasks = opts.backgroundTasks;
		this.schedulerStore = opts.schedulerStore;
		this.claimStore = opts.claimStore;
		this.parallelPeersProvider = opts.parallelPeersProvider;
		this.sinks.add(opts.send);
		this.store = opts.store;
		this.planStore = opts.planStore ?? new PlanStore();
		this.stateStore = opts.stateStore;
		this.driver = opts.driver;
		this.driverFactory = opts.driverFactory;
		this.pluginToolsProvider = opts.pluginToolsProvider;
		this.pluginCommandsProvider = opts.pluginCommandsProvider;
		this.onQuit = opts.onQuit;
		this.onRunEvent = opts.onRunEvent;
		this.onConversationChanged = opts.onConversationChanged;
		this.crossEngineDeliver = opts.crossEngineDeliver;
		this.elsewhereProvider = opts.elsewhere;
		this.elseWhereCheck = opts.isHeldElsewhere;
		this.internalMcpUrl = opts.internalMcpUrl;
		this.lang = opts.lang ?? "zh";

		const composed = composeUniversalSession(opts, this.compositionHost());
		this.approvals = composed.approvals;
		this.askWaiter = composed.askWaiter;
		this.sandboxes = composed.sandboxes;
		this.subagentNotices = composed.subagentNotices;
		this.uiBridge = composed.uiBridge;
		this.updater = composed.updater;
		this.subagentTemplates = composed.subagentTemplates;
		this.subagentRuntime = composed.subagentRuntime;
		this.subagentHost = composed.subagentHost;
		this.slash = composed.slash;
		this.markerSvc = composed.markerSvc;
		this.modelAdmin = composed.modelAdmin;
		this.files = composed.files;
		this.terminals = composed.terminals;
		this.bg = composed.bg;
		bootstrapUniversalSession(opts, this.compositionHost());
	}

	/**
	 * 组合根的回读口：装配期只接线，调用时才读会话运行态。
	 * driver 会随引擎热切换被替换，cwd/lang 也会变，所以一律走 getter 而不是快照。
	 */
	private compositionHost(): UniversalSessionCompositionHost {
		const session = this;
		return {
			get clientId() {
				return session.clientId;
			},
			get cwd() {
				return session.cwd;
			},
			get dataDir() {
				return session.dataDir;
			},
			get agentDir() {
				return session.agentDir;
			},
			get engine() {
				return session.engine;
			},
			get store() {
				return session.store;
			},
			get stateStore() {
				return session.stateStore;
			},
			get backgroundTasks() {
				return session.backgroundTasks;
			},
			get pluginCommandsProvider() {
				return session.pluginCommandsProvider;
			},
			get onQuit() {
				return session.onQuit;
			},
			get driver() {
				return session.driver;
			},
			get lang() {
				return session.lang;
			},
			get disposed() {
				return session.disposed;
			},
			get activeConvId() {
				return session.activeConvId;
			},
			get activeConv() {
				return session.activeConv;
			},
			get conversations() {
				return session.conversations;
			},
			get conversationDrivers() {
				return session.conversationDrivers;
			},
			get questionCreatedAt() {
				return session.questionCreatedAt;
			},
			isTurnActive: (convId) =>
				session.activeTurns.has(convId) || session.conversations.get(convId)?.subagentStreaming === true,
			releaseUiBridge: (convId) => session.uiBridge.release(convId),
			get markerOrigins() {
				return session.markerOrigins;
			},
			get sinks() {
				return session.sinks;
			},
			get switchingProject() {
				return session.switchingProject;
			},
			get projectGeneration() {
				return session.projectGeneration;
			},
			get currentModel() {
				return session.currentModel;
			},
			set currentModel(value: string) {
				session.currentModel = value;
			},
			get thinkingLevel() {
				return session.thinkingLevel;
			},
			set thinkingLevel(value: string) {
				session.thinkingLevel = value;
			},
			send: (msg) => session.send(msg),
			canWaitForDetachedClient: () => session.canWaitForDetachedClient(),
			emitNotice: (level, text, textEn) => session.emitNotice(level, text, textEn),
			emitConversations: () => session.emitConversations(),
			pushQuestionQueue: () => session.pushQuestionQueue(),
			flushSnapshot: (forceFull) => session.flushSnapshot(forceFull),
			noteConversation: (id, text) => session.noteConversation(id, text),
			markSubagentNotified: (runId) => session.subagentRuntime.markNotified(runId),
			markSubagentNotifyFailed: (runId, reason) => session.subagentRuntime.markNotifyFailed(runId, reason),
			createEmptyConversation: (title, ephemeral) => session.createEmptyConversation(title, ephemeral),
			activateConversation: (conv) => session.activateConversation(conv),
			refreshSessions: () => session.refreshSessions(),
			refreshWorktreeInfo: () => session.refreshWorktreeInfo(),
			pushSessionsForCwd: (targetCwd) => session.pushSessionsForCwd(targetCwd),
			getLang: () => session.getLang(),
			resolveCurrentModelInfo: () => session.resolveCurrentModelInfo(),
			seedBuiltinModels: (models) => session.seedBuiltinModels(models),
			activeConversationId: () => session.activeConversationId(),
			newChat: (preset, ephemeral, onReady) => session.newChat(preset, ephemeral, onReady),
			prompt: (text, attachments, queue, targetConv, rebuiltContext, clientId) =>
				session.prompt(text, attachments, queue, targetConv, rebuiltContext, clientId),
			setModel: (modelId) => session.setModel(modelId),
			setCwd: (path) => session.setCwd(path),
			setThinking: (level) => session.setThinking(level),
			renameConversation: (id, name) => session.renameConversation(id, name),
			compactActiveConversation: (instructions) => session.compactActiveConversation(instructions),
			reloadSessionResources: () => session.reloadSessionResources(),
			listModels: (refresh) => session.listModels(refresh),
			listAvailableModelsForSlash: () => session.listAvailableModelsForSlash(),
			collectUniversalSkills: (targetCwd) => session.collectUniversalSkills(targetCwd),
			spawnHostSubagent: (spec) => session.spawnHostSubagent(spec),
			subagentToSnapshot: (conv) => session.subagentRuntime.toSnapshot(conv),
			listSubagents: (scope) => session.listSubagents(scope),
			steerSubagent: (convId, message) => session.steerSubagent(convId, message),
			waitForSubagentChange: (ids, waitOpts) => session.subagentRuntime.waitForSubagentChange(ids, waitOpts),
			stopSubagent: (convId, failure) => session.stopSubagent(convId, failure),
			dismissConversation: (id, withFinishedSubagents, force) =>
				session.dismissConversation(id, withFinishedSubagents, force),
			handoffSubagent: (fromRunId, toRunId, payload) => session.handoffSubagent(fromRunId, toRunId, payload),
			liveSubagentCount: () => getLiveSubagentsCount(session.acpHost()),
			emptyStats: () => session.emptyStats(),
			deliverSubagentNotice: (parentId, text) => session.deliverSubagentNotice(parentId, text),
			scheduleThrottledSnapshot: (forceFull) => session.scheduleThrottledSnapshot(forceFull),
			requestApproval: (requestId, toolName, params, driver, opts) =>
				session.requestApproval(requestId, toolName, params, driver, opts),
			settleTurnCost: (conv, driver, meta) => session.settleTurnCost(conv, driver, meta),
		};
	}

	private seedBuiltinModels(models: ReadonlyArray<{ id: string; name: string }>): void {
		this.modelRegistry.seedBuiltin(this.driver.id, models);
	}

	private resolveCurrentModelInfo(): { id: string; name: string; provider: string; vision: boolean } {
		return this.modelRegistry.resolveInfo(this.currentModel, this.driver.id);
	}

	private resolveCurrentModelContextMeta(): {
		contextWindow: number;
		source: "discovered" | "override" | "unknown";
	} {
		return this.modelRegistry.resolveContextMeta(this.currentModel, this.agentDir);
	}

	private settleTurnCost(
		conv: UniversalConversation,
		driver: BaseAgentDriver,
		meta: AgentTurnMeta | undefined,
	): number {
		return this.turnStats.settleTurnCost(conv, driver, meta);
	}

	private emptyStats(contextWindow?: number): UniversalConversationStats {
		return this.turnStats.emptyStats(contextWindow);
	}

	private ensureStats(conv: UniversalConversation): UniversalConversationStats {
		return this.turnStats.ensureStats(conv);
	}

	private applyContextUsage(
		conv: UniversalConversation,
		tokens: number | null,
		contextWindow?: number,
		source?: ContextWindowSource,
	): void {
		this.turnStats.applyContextUsage(conv, tokens, contextWindow, source);
	}

	private get activeConv(): UniversalConversation {
		let conv = this.conversations.get(this.activeConvId);
		if (!conv) {
			conv = this.createEmptyConversation("新对话");
			this.activeConvId = conv.id;
			this.conversations.set(conv.id, conv);
		}
		return conv;
	}

	private createEmptyConversation(title: string, ephemeral = false): UniversalConversation {
		return createUniversalConversation({ cwd: this.cwd, title, ephemeral, stats: this.emptyStats() });
	}

	private freshDriver(cwd: string): BaseAgentDriver | null {
		if (this.driverFactory) return this.driverFactory(cwd);
		try {
			return new (this.driver.constructor as new (cwd: string) => BaseAgentDriver)(cwd);
		} catch {
			return null;
		}
	}

	private configureDriver(driver: BaseAgentDriver): void {
		void Promise.resolve(driver.setModel?.(this.currentModel)).catch(() => {});
		driver.setThinkingLevel?.(this.thinkingLevel);
	}

	private conversationDriver(conv: UniversalConversation): BaseAgentDriver {
		const existing = this.conversationDrivers.get(conv.id);
		if (existing) return existing;
		const cwd = conv.cwd ?? this.cwd;
		const driver = this.freshDriver(cwd) ?? this.driver;
		this.configureDriver(driver);
		// 换 / 新建驱动时把每对话一份的模式状态补上：驱动是按对话造的，不补就是“切回来就忘了”。
		driver.setPlanMode?.(conv.planMode === true);
		driver.setDelegateMode?.(conv.delegateMode === true);
		this.conversationDrivers.set(conv.id, driver);
		return driver;
	}

	attachSink(send: (msg: ServerMessage) => void): void {
		this.sinks.add(send);
		this.detachGrace.noteAttached();
		this.pushClaudePermission();
		this.pushSettings();
		void this.pushSlashCommands();
		const defModel = this.stateStore?.getDefaultModel(this.engine);
		send({ type: "default_model", modelId: defModel || null });
		this.send({ type: "terminal_list", scope: "conversation", conversationId: this.activeConvId, terminals: [] });
		this.bg.push();
		if (!this.modelsListed) {
			void this.listModels().catch(() => {});
		}
		void this.refreshSessions();
		void this.pushProjects();
		// 新 sink 没有基线，第一帧本来就是全量；不必（也不该）拿 `force` 把全场都顶成整包。
		this.flushSnapshot();
		this.pushQuestionQueue();
		this.uiBridge.syncCurrent(); // 新 sink 没有基线：把当前这一屏的 statuses / widgets 补一遍（纯投影）
	}

	detachSink(send: (msg: ServerMessage) => void): void {
		this.sinks.delete(send);
		if (this.sinks.size > 0 || this.disposed) return;
		// A refresh closes the old socket and reconnects a moment later. Keep pending
		// interactions answerable for a short grace instead of denying them immediately.
		this.detachGrace.arm();
	}

	/** No sink right now, but the last disconnect is still inside the grace window. */
	private canWaitForDetachedClient(): boolean {
		return this.detachGrace.canWait();
	}

	private cancelPendingQuestions(reason: string): void {
		const conversations = new Set(this.askWaiter.list().map((item) => item.conversationId));
		for (const conversationId of conversations) this.askWaiter.cancelConversation(conversationId, reason);
	}

	/**
	 * Pending engine approvals projected into the snapshot. A full snapshot is one of the
	 * things that used to wipe the approval dialog; keeping them in the state makes every
	 * snapshot (attach, new_chat, switch_session, takeover) restore the dialog by itself.
	 */
	private pendingApprovalsForSnapshot(conversationId: string): UiToolApproval[] {
		return this.approvals.pendingForSnapshot(conversationId);
	}

	sinkCount(): number {
		return this.sinks.size;
	}

	private askUserForConversation(conversationId: string): AskUserPort {
		return {
			askUser: async (questions, signal): Promise<QuestionResult> => {
				const driverSessionId = this.conversations.get(conversationId)?.driverSessionId;
				this.onRunEvent?.({
					type: "tool_start",
					conversationId,
					clientId: this.clientId,
					...(driverSessionId ? { sessionId: driverSessionId } : {}),
					toolCallId: `ask-${Date.now()}`,
					toolName: "ask_user_question",
					argsText: JSON.stringify({ questions }),
					at: Date.now(),
				});
				// During a refresh gap the question is queued (and re-pushed on attach); only a
				// session that never had a client fails fast.
				if (this.sinks.size === 0 && !this.canWaitForDetachedClient()) {
					return { cancelled: true, reason: "No attached client" };
				}
				if (this.stateStore?.getSettingsSnapshot(this.clientId)?.questionnaireEnabled === false)
					return { cancelled: true, reason: "Questionnaire disabled" };
				const timeoutSeconds = this.stateStore?.getSettingsSnapshot(this.clientId)?.questionTimeoutSeconds ?? 0;
				if (timeoutSeconds <= 0) return this.askWaiter.askUser(questions, signal, conversationId);
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
				timer.unref?.();
				try {
					const result = await this.askWaiter.askUser(
						questions,
						AbortSignal.any([signal, controller.signal]),
						conversationId,
					);
					return controller.signal.aborted ? { status: "timed_out", timed_out: true } : result;
				} finally {
					clearTimeout(timer);
				}
			},
		};
	}

	private pushQuestionQueue(): void {
		if (this.disposed) return;
		const questions: UiQueuedQuestion[] = this.askWaiter.list().map((item) => {
			const conv = this.conversations.get(item.conversationId);
			return {
				...item,
				owner: this.clientId,
				createdAt: this.questionCreatedAt.get(item.id) ?? Date.now(),
				audience: "user",
				...(conv?.cwd ? { cwd: conv.cwd } : {}),
			};
		});
		this.send({ type: "question_queue", questions });
	}

	resolveQuestion(id: string, answers: QuestionAnswer[], cancelled?: boolean, cancelReason?: string): boolean {
		return this.askWaiter.answer(id, answers, cancelled, cancelReason);
	}

	async answerQuestion(
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<void> {
		this.resolveQuestion(id, answers, cancelled, cancelReason);
	}

	private send(msg: ServerMessage): void {
		for (const sink of this.sinks) {
			try {
				sink(msg);
			} catch {}
		}
		this.notifyObservers(msg);
	}

	/** 观察宿主广播的帧与出帧信号（多端共享视图）：不是 sink，不参与断连宽限与待答审批判定。 */
	observe(fn: (msg: ServerMessage | null) => void): void {
		this.observers.add(fn);
	}

	private notifyObservers(msg: ServerMessage | null): void {
		for (const fn of this.observers) {
			try {
				fn(msg);
			} catch {}
		}
	}

	flushSnapshot(forceFull = false, conversationId?: string): void {
		this.snapshotEmitter.flushSnapshot(
			forceFull,
			conversationId,
			conversationId !== undefined && conversationId !== this.activeConvId,
		);
	}

	/**
	 * 应答一次「把状态给我」：请求是 per-connection 的，只给提出请求的那个 sink 出帧，
	 * 并按它自报的 `since` 判增量（不信任 `since`：对不上就回全量）。
	 */
	respondWithSnapshot(send: (msg: ServerMessage) => void, options: { since?: number; force?: boolean } = {}): void {
		this.snapshotEmitter.respondWithSnapshot(send, options);
	}

	private nextSnapshotState(conversationId?: string): UiState {
		this.rev++;
		this.version++;
		return this.buildSnapshotStateFor(
			(conversationId && this.conversations.get(conversationId)) || this.activeConv,
			this.rev,
		);
	}

	/** 为任意一条本席位持有的对话构建快照（共享视图不要求它是宿主当前活动对话）。 */
	sharedSnapshotState(convId: string, rev: number, shared: NonNullable<UiState["sharedConversation"]>): UiState | null {
		const conv = this.conversations.get(convId);
		if (!conv) return null;
		const state = this.buildSnapshotStateFor(conv, rev);
		const controller = this.activeTurns.get(convId)?.controllerId;
		return { ...state, sharedConversation: { ...shared, ...(controller ? { controller } : {}) } };
	}

	private buildSnapshotStateFor(conv: UniversalConversation, rev: number): UiState {
		const activeTurn = this.activeTurns.get(conv.id);
		return buildUniversalSnapshotState({
			clientId: this.clientId,
			cwd: conv.cwd ?? this.cwd,
			rev,
			version: this.version,
			conversation: conv,
			activeTurn,
			modelInfo: this.resolveCurrentModelInfo(),
			contextMeta: this.resolveCurrentModelContextMeta(),
			thinkingLevel: this.thinkingLevel,
			availableThinkingLevels:
				typeof this.driver.getSupportedThinkingLevels === "function"
					? this.driver.getSupportedThinkingLevels(this.currentModel)
					: [...THINKING_LEVELS],
			draft: this.sessionDrafts.get(conv.id) ?? null,
			engineCapabilities: this.engineCapabilities(),
			sandbox: this.sandboxes.getByCwd(conv.cwd ?? this.cwd) ?? null,
			worktree: this.worktreeInfo,
			workspaceRoots: this.stateStore?.getWorkspaceRoots(this.clientId, this.cwd) ?? [],
			actionSuggestions: this.markerSvc.getActionSuggestions(conv.id) ?? null,
			plan: this.planStore.getPlan(conv.id, conv.id),
			pendingQuestion: this.askWaiter.pendingForSnapshot(conv.id)[0],
			pendingApprovals: this.pendingApprovalsForSnapshot(conv.id),
			subagentHandoffs: this.subagentRuntime.handoffs(),
			modelDiscovery: (
				this.driver as {
					getDiscoveryState?: () =>
						{ status: "ok" | "stale" | "error" | "empty"; updatedAt?: number; error?: string } | undefined;
				}
			).getDiscoveryState?.(),
		});
	}

	getCapabilities() {
		return this.engineCapabilities();
	}

	/**
	 * 能力位只有**一个**写者：驱动自己。
	 *
	 * 曾经这里还折了第二层（会话级 `steeringUnsupported`），但「适配器有没有 steering 通道」
	 * 是安装级事实、归驱动持有；会话再存一份就成了两个真相，谁先写谁生效、作用域还对不上
	 * （driver 是每对话一份）。能力位的推导链现在是 `initialize` 广告 → 驱动 `getEngineCapabilities()`。
	 */
	private engineCapabilities(): AgentEngineCapabilities {
		return this.driver.getEngineCapabilities?.() ?? DEFAULT_UNIVERSAL_CAPABILITIES;
	}

	private scheduleThrottledSnapshot(forceFull = false): void {
		this.snapshotEmitter.scheduleThrottledSnapshot(forceFull);
	}

	/** 还没被命名的空白对话（跨页「另一处」行要不要透出，与左栏同一口径：单源在 `shared/session.ts`）。 */
	static isDefaultTitle(title?: string): boolean {
		return isDefaultConversationTitle(title);
	}

	setEngineActive(active: boolean): void {
		if (this.engineActive === active) return;
		this.engineActive = active;
		if (!this.disposed) this.emitConversations();
	}

	activeConversationId(): string {
		return this.activeConvId;
	}

	/**
	 * 本席位当下**持有**的对话（内存里那些）：跨页「另一处」行与过户的来源清单。
	 * 只读投影：调用方不得改返回的对象。
	 */
	heldConversations(): readonly UniversalConversation[] {
		return [...this.conversations.values()];
	}

	/** 这条会话在内存里还有活回合（正在跑 / 子代理还在流）。 */
	heldConversationStreaming(convId: string): boolean {
		const conv = this.conversations.get(convId);
		return Boolean(conv && (this.activeTurns.has(conv.id) || conv.subagentStreaming));
	}

	/** 卡在这条会话上的问卷标题（有它就连空白对话也得在「另一处」里透出来）。 */
	heldQuestionTitle(convId: string): string | undefined {
		return this.askWaiter.pendingForSnapshot(convId)[0]?.questions[0]?.question;
	}

	/** 这条会话上此刻有没有等回答的问答。 */
	heldConversationHasQuestion(convId: string): boolean {
		return this.askWaiter.pendingForSnapshot(convId).length > 0;
	}

	/** 本席位当前待答问卷（跨页预览 / 跳转用）：只读投影。 */
	pendingQuestions = (): ReturnType<AskUserWaiter["list"]> => this.askWaiter.list();

	/** 让本席位的对话列表重推一次（别处过户后，各页的「另一处」行跟着刷新）。 */
	republishConversations(): void {
		if (this.disposed) return;
		this.emitConversations();
	}

	readConversationForPlugins(opts?: PluginConversationQuery): PluginConversationSnapshot | null {
		if (opts?.clientId && opts.clientId !== this.clientId) return null;
		const conv = this.conversations.get(this.activeConvId);
		if (!conv) return null;
		const stats = conv.stats;
		return {
			clientId: this.clientId,
			conversationId: conv.id,
			isSubagent: Boolean(conv.isSubagent),
			sessionId: conv.driverSessionId ?? conv.id,
			title: conv.title,
			model: this.currentModel,
			engine: this.engine,
			at: conv.updatedAt,
			isStreaming: this.activeTurns.has(conv.id),
			messages: this.getMessagesOfConversation(conv.id) ?? [],
			streamingMessage: this.activeTurns.get(conv.id)?.streamingMessage ?? null,
			stats: {
				totalMessages: conv.messages.length,
				tokens: {
					input: stats?.tokens.input ?? 0,
					output: stats?.tokens.output ?? 0,
					total: stats?.tokens.total ?? 0,
				},
				cost: stats?.cost ?? 0,
			},
		};
	}

	getMessagesOfConversation(convId: string): UiMessage[] | undefined {
		if (!convId) return undefined;
		const conv = this.resolveConversationAcrossProjects(convId).conv;
		if (!conv) return undefined;
		const pending = this.activeTurns.get(conv.id)?.pendingToolResults;
		return pending && pending.length > 0 ? [...conv.messages, ...pending] : [...conv.messages];
	}

	async submitPrompt(req: {
		text: string;
		attachments?: PromptAttachment[];
		queue?: boolean;
		clientId?: string;
		controllerId?: string;
	}): Promise<void> {
		await this.prompt(req.text, req.attachments, req.queue, this.activeConv, "", req.clientId, req.controllerId);
	}

	/**
	 * 提一轮提示词。`clientId` 是端到端幂等键：同 `(会话, clientId)` 只受理一次
	 * （重连重发 / 多端共享转发 / 前端连击都靠它去重）；`internal` 给本会话自己的续投
	 * （回合收尾接续排队输入）走，那不是新入站，重过闸会把合法的续投误当成重复。
	 */
	async prompt(
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		targetConv = this.activeConv,
		rebuiltContext = "",
		clientId?: string,
		controllerId?: string,
		internal = false,
	): Promise<void> {
		const targetCwd = targetConv.cwd ?? this.cwd;
		const activeTurn = this.activeTurns.get(targetConv.id);
		const isSlash = Boolean(parseSlash(text));
		// 开场走哪条路是纯函数的事（`planTurnOpen`）：只读 / 停 / 排队 / 投递 / 开新一轮。
		// 这里只按结论执行，不再自己排优先级。
		const open = planTurnOpen({
			subagentReadOnly: targetConv.subagentReadOnly === true,
			switchingProject: this.switchingProject,
			disposed: this.disposed,
			abortRequested: this.conversationAborts.has(targetConv.id),
			activeTurn,
			queueRequested: queue === true,
			isSlash,
		});
		if (open.kind === "read-only") {
			this.emitNotice(
				"warning",
				"子代理会话是只读的：请回到父对话继续操作",
				"Subagent conversations are read-only; continue from the parent conversation.",
			);
			return;
		}
		// 审查者模式：用户请求转给常驻执行对话，本对话不跑模型（与 pi 侧同序：计划模式优先）。
		if (this.maybeDispatchToDelegate(targetConv, text)) return;
		assertEngineWorkspaceSupported(this.sandboxes, targetCwd, this.engine);
		if (open.kind === "stop") return;
		if (!internal && !this.idempotency.claim(targetConv.id, clientId)) return;
		// 私有可见性由 cast 桥接；turn-run.ts 的 Host 成员名与类上逐一对应。
		const host = this as unknown as UniversalTurnRunHost;
		if (activeTurn && (open.kind === "queue-follow-up" || open.kind === "deliver")) {
			const active = { turn: activeTurn, open, text, attachments, clientId, controllerId, isSlash };
			if (await handleActiveTurnInput(host, active)) return;
		}
		const next = { text, attachments, queue, targetConv, targetCwd, rebuiltContext, clientId, controllerId };
		await continueUniversalTurn(host, next);
	}
	/**
	 * Inject a follow-up into the running turn. Returns `false` when the engine
	 * cannot take it (no channel / settled turn / transport error), in which case
	 * the caller keeps the legacy abort+resend fallback.
	 */
	private async steerActiveTurn(
		turn: ActiveUniversalTurn,
		text: string,
		attachments?: PromptAttachment[],
		clientId?: string,
	): Promise<boolean> {
		return runSteer(
			{
				clientId: this.clientId,
				dataDir: this.dataDir,
				activeTurns: this.activeTurns,
				collectSkills: (cwd) => this.collectUniversalSkills(cwd),
				currentModel: () => this.currentModel,
				store: this.store,
				clearDraft: (id) => this.sessionDrafts.delete(id),
				flushAssistantStretch: (t) => this.flushAssistantStretch(t),
				emitConversations: () => this.emitConversations(),
				flushSnapshot: () => this.flushSnapshot(),
			},
			turn,
			text,
			attachments,
			clientId,
		);
	}

	/**
	 * ACP `compaction_update` → the existing compaction banner / summary card.
	 * The terminal frame carries the complete summary; a chunk-only engine still
	 * gets its text from `handleCompactionSummaryChunk`.
	 */
	private compactionOpsHost(): CompactionOpsHost {
		return {
			activeTurn: (conversationId) => this.activeTurns.get(conversationId),
			ensureStats: (conv) => this.ensureStats(conv),
			flushSnapshot: () => this.flushSnapshot(),
			notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			flushAssistantStretch: (turn) => this.flushAssistantStretch(turn),
			queueWrite: (cwd, conv) => this.store.queueWrite(cwd, conv),
			currentModel: () => this.currentModel,
		};
	}

	private handleCompactionUpdate(turn: ActiveUniversalTurn, update: AgentCompactionUpdate): void {
		handleUniversalCompactionUpdate(this.compactionOpsHost(), turn, update);
	}

	private handleCompactionSummaryChunk(turn: ActiveUniversalTurn, chunk: AgentCompactionSummaryChunk): void {
		handleUniversalCompactionSummaryChunk(this.compactionOpsHost(), turn, chunk);
	}

	private startCompaction(turn: ActiveUniversalTurn, compactionId: string, summary?: string): void {
		startUniversalCompaction(this.compactionOpsHost(), turn, compactionId, summary);
	}

	private finishCompaction(
		turn: ActiveUniversalTurn,
		compactionId: string,
		status: "completed" | "failed" | "cancelled",
		summary?: string,
		error?: string,
	): void {
		finishUniversalCompaction(this.compactionOpsHost(), turn, compactionId, status, summary, error);
	}

	/**
	 * Move the in-progress assistant message (and any settled tool results) into
	 * the transcript and reset the per-stretch accumulators. Used both at turn end
	 * and when a steering message splits the turn.
	 */
	private flushAssistantStretch(turn: ActiveUniversalTurn): void {
		flushAssistantStretchMessages(turn);
	}

	/**
	 * 把本回合的失败写成一条 assistant 错误气泡（形状与分类在 `makeTurnErrorMessage`）。
	 *
	 * 不往已吐过内容的 `streamingMessage` 上贴：`stopReason: "error"` 会让 `dangling-tools`
	 * 整条忽略那条消息里的 toolCall，它们就变成永远补不上的孤儿。推之前先 flush 本段，
	 * 保证错误气泡排在本回合已吐内容与工具结果之后。
	 */
	private turnAbortHost(): TurnAbortHost {
		return {
			activeTurns: this.activeTurns,
			conversationAborts: this.conversationAborts,
			deltaSeqByConversation: this.deltaSeqByConversation,
			store: this.store,
			getCwd: () => this.cwd,
			getCurrentModel: () => this.currentModel,
			flushAssistantStretch: (t) => this.flushAssistantStretch(t),
			denyPendingApprovals: (reason, convId) => this.denyPendingApprovals(reason, convId),
			cancelQuestions: (convId, reason) => this.askWaiter.cancelConversation(convId, reason),
			finalizeTurn: (t) => this.finalizeTurn(t),
			emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			emitConversations: () => this.emitConversations(),
			flushSnapshot: () => this.flushSnapshot(),
			refreshSessions: () => this.refreshSessions(),
			send: (msg) => this.send(msg),
			clientId: this.clientId,
			onRunEvent: (event) => this.onRunEvent?.(event),
		};
	}

	private attachTurnError(turn: ActiveUniversalTurn, errText: string): void {
		attachUniversalTurnError(this.turnAbortHost(), turn, errText);
	}

	private emitDelta(turn: ActiveUniversalTurn, assistantMessageEvent: { type: string; delta?: string }): void {
		emitUniversalDelta(this.turnAbortHost(), turn, assistantMessageEvent);
	}

	private checkpointTurn(turn: ActiveUniversalTurn): void {
		checkpointTurnToDisk(this.turnCheckpointHost(), turn);
	}

	private scheduleTurnCheckpoint(turn: ActiveUniversalTurn): void {
		scheduleTurnCheckpoint(this.turnCheckpointHost(), turn);
	}

	private turnCheckpointHost(): TurnCheckpointHost {
		return {
			isDisposed: () => this.disposed,
			isCurrentTurn: (t) => this.activeTurns.get(t.conv.id) === t,
			store: this.store,
		};
	}

	private finalizeTurn(turn: ActiveUniversalTurn, meta?: AgentTurnMeta): void {
		finalizeUniversalTurn(this.turnFinalizeHost(), turn, meta);
	}

	private turnFinalizeHost(): TurnFinalizeHost {
		return {
			activeTurn: (id) => this.activeTurns.get(id),
			activeTurnCount: () => this.activeTurns.size,
			deleteActiveTurn: (id) => this.activeTurns.delete(id),
			isDisposed: () => this.disposed,
			snapshotTimer: () => this.snapshotTimer,
			setSnapshotTimer: (timer) => {
				this.snapshotTimer = timer;
			},
			cancelQuestions: (id, reason) => this.askWaiter.cancelConversation(id, reason),
			onRunEvent: (event) => this.onRunEvent?.(event),
			clientId: () => this.clientId,
			acpHost: () => this.acpHost(),
			flushAssistantStretch: (t) => this.flushAssistantStretch(t),
			ensureStats: (conv) => this.ensureStats(conv),
			settleTurnCost: (conv, driver, meta) => this.settleTurnCost(conv, driver, meta),
			applyContextUsage: (conv, tokens, win) => this.applyContextUsage(conv, tokens, win),
			pushSlashCommands: () => this.pushSlashCommands(),
			queueWrite: (cwd, conv) => this.store.queueWrite(cwd, conv),
			rememberMarkerOrigin: (id, origin) => this.markerOrigins.set(id, origin),
			handleAssistantText: (id, text) => this.markerSvc.handleAssistantText(id, text),
			flushSnapshotForConversation: (id) => this.flushSnapshot(false, id),
			refreshSessions: () => this.refreshSessions(),
			prompt: (text, attachments, queued, conv, mode, cid, ctrl) =>
				this.prompt(text, attachments as any, queued as any, conv, mode, cid, ctrl, true),
		};
	}

	/** UI setting: Claude Code permission mode (env stays the fallback). */
	async setClaudePermissionMode(mode: string): Promise<void> {
		const options = this.driver.permissionModeOptions?.() ?? [];
		if (options.length === 0) return;
		if (!options.includes(mode)) {
			this.emitNotice(
				"warning",
				`未知权限模式「${mode}」，默认未改`,
				`Unknown permission mode "${mode}"; setting unchanged`,
			);
			return;
		}
		this.driver.setPermissionMode?.(mode);
		await this.stateStore?.saveSettings?.(this.clientId, { claudePermissionMode: mode });
		this.pushClaudePermission();
	}

	private pushClaudePermission(): void {
		const options = this.driver.permissionModeOptions?.();
		if (!options || options.length === 0) return;
		this.send({ type: "claude_permission", modes: options, current: this.driver.currentPermissionMode?.() ?? "" });
	}

	/** Approval reply routed here from dispatch (`tool_approval_response`). */
	/**
	 * Wrap a sink so late callbacks from a superseded turn are dropped.
	 *
	 * Root-stream callbacks are turn-scoped. Native-subagent and approval callbacks are
	 * **connection-scoped**: they must keep flowing after `finalizeTurn` removed the turn,
	 * while the ACP connection still owns the conversation (background children). Only the
	 * conversation being gone (or the host disposed) ends their reachability.
	 *
	 * Only *functions* are wrapped: plain data such as `supportsApproval` must pass through
	 * unchanged, otherwise `sink.supportsApproval === true` reads as a function and the
	 * driver concludes there is no approval channel. The wrapper also has to return the
	 * call's value, or async sink methods never resolve.
	 */
	private guardSink(sink: AgentEventSink, isCurrent: () => boolean, isReachable: () => boolean): AgentEventSink {
		return guardUniversalSink(sink, isCurrent, isReachable);
	}

	/**
	 * Ask the UI to approve one engine tool call. Shared by the session driver and its
	 * subagents: subagent prompts are surfaced in the parent conversation so a human can
	 * answer them, and they keep the same safety rails (deny when nobody is attached,
	 * watchdog for unattended clients).
	 */
	private requestApproval(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts?: {
			idPrefix?: string;
			reason?: string;
			reasonEn?: string;
			conversationTitle?: string;
			suggestions?: unknown[];
			conversationId?: string;
		},
	): void {
		const conversationId = opts?.conversationId ?? this.activeConvId;
		let argsText: string | undefined;
		try {
			argsText = JSON.stringify(params);
		} catch {}
		this.onRunEvent?.({
			type: "approval_request",
			conversationId,
			clientId: this.clientId,
			toolCallId: requestId,
			toolName,
			...(argsText ? { argsText } : {}),
			...((opts?.reason ?? opts?.reasonEn) ? { reason: opts?.reason ?? opts?.reasonEn } : {}),
			at: Date.now(),
		});
		this.approvals.request(requestId, toolName, params, driver, opts);
	}

	resolveToolApproval(
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
		_scope?: unknown,
	): boolean {
		return this.approvals.resolve(id, decision, editedParams, reason);
	}

	/** Deny every outstanding approval (turn aborted/ended) so the engine never hangs. */
	private denyPendingApprovals(reason: string, conversationId?: string): void {
		this.approvals.denyPending(reason, conversationId);
	}

	private async abortConversation(conversationId: string): Promise<void> {
		return abortUniversalConversation(this.turnAbortHost(), conversationId);
	}

	async abort(conversationId?: string): Promise<void> {
		await this.abortConversation(conversationId ?? this.activeConvId);
	}

	async abortBash(conversationId?: string): Promise<void> {
		await this.abortConversation(conversationId ?? this.activeConvId);
	}

	/** 规则与文案在 `transcript-edits.ts`；本类只给端口（改写后的收尾走 `settleTranscript`）。 */
	async deleteMessage(messageId: string, conversationId?: string): Promise<void> {
		await deleteUniversalMessage(this.transcriptEditHost(), messageId, conversationId);
	}

	/** 改写转录后的统一收尾：落盘 → 通知前端 → 刷新历史。 */
	private async settleTranscript(conv: UniversalConversation, resetDriver: boolean): Promise<void> {
		return settleUniversalTranscript(this.turnAbortHost(), conv, resetDriver);
	}

	private transcriptEditHost(): TranscriptEditHost {
		return {
			activeConversation: () => this.activeConv,
			findConversation: (id) => this.resolveConversationAcrossProjects(id).conv,
			hasActiveTurn: (id) => this.activeTurns.has(id),
			abortConversation: (id) => this.abortConversation(id),
			notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			flushSnapshot: () => this.flushSnapshot(),
			settleTranscript: (conv, resetDriver) => this.settleTranscript(conv, resetDriver),
		};
	}

	async retryLast(conversationId?: string): Promise<void> {
		const conv = (conversationId ? this.conversations.get(conversationId) : undefined) ?? this.activeConv;
		if (this.activeTurns.has(conv.id)) {
			await this.abortConversation(conv.id);
		}
		for (let i = conv.messages.length - 1; i >= 0; i--) {
			const m = conv.messages[i];
			if (m.role !== "user") continue;
			const retryText = messageTextWithQuotes(m).trim();
			if (!retryText) continue;
			let cutIdx = i;
			while (
				cutIdx > 0 &&
				conv.messages[cutIdx - 1]?.role === "custom" &&
				(conv.messages[cutIdx - 1] as { customType?: string })?.customType === "file"
			) {
				cutIdx--;
			}
			conv.messages.splice(cutIdx);
			conv.driverSessionId = undefined;
			conv.pendingContextRebuild = false;
			const context = buildRebuiltContext(conv.messages);
			conv.updatedAt = Date.now();
			if (!conv.isEphemeral) {
				await this.store.saveConversation(conv.cwd ?? this.cwd, conv);
			}
			this.emitConversations();
			this.flushSnapshot();
			void this.refreshSessions();
			await this.prompt(retryText, undefined, undefined, conv, context);
			return;
		}
	}

	removeQueued(kind: "steer" | "followUp", text: string, index?: number, id?: string, conversationId?: string): void {
		const turn = this.activeTurns.get(conversationId ?? this.activeConvId);
		const queue = kind === "steer" ? turn?.steeringQueue : turn?.followUpQueue;
		if (!queue) return;
		const next = removeQueuedEntry(queue, { id, text, index });
		if (next.length !== queue.length) {
			queue.splice(0, queue.length, ...next);
			this.emitConversations();
			this.flushSnapshot();
		}
	}

	async newChat(_preset?: string, ephemeral = false, onReady?: (id: string) => void): Promise<boolean | void> {
		const newConv = this.createEmptyConversation("新对话", Boolean(ephemeral));
		this.conversations.set(newConv.id, newConv);
		this.activeConvId = newConv.id;
		this.emitConversations();
		this.flushSnapshot();
		void this.refreshSessions();
		onReady?.(newConv.id);
		return true;
	}

	async readQuickAskConversation(
		source: import("../quick-ask-context.js").QuickAskConversationSource,
		signal: AbortSignal,
	): Promise<import("../quick-ask-context.js").QuickAskConversationSnapshot | undefined> {
		signal.throwIfAborted();
		const id = source.conversationId ?? source.sessionFile;
		if (
			!id ||
			!/^[a-zA-Z0-9_-]+$/.test(id) ||
			(source.conversationId && source.sessionFile && source.conversationId !== source.sessionFile)
		)
			return undefined;
		const { conv, cwd: resolvedCwd } = this.resolveConversationAcrossProjects(id);
		return conv
			? captureQuickAskConversation(conv.title, conv.id, conv.messages, conv.cwd ?? resolvedCwd ?? this.cwd)
			: undefined;
	}

	private resolveConversationAcrossProjects(id: string): { conv?: UniversalConversation; cwd?: string } {
		const { conversations, store, sessionCwdById } = this;
		return resolveUniversalConversation({ conversations, store, cwd: () => this.cwd, sessionCwdById }, id);
	}

	hasConversation(id: string): boolean {
		return this.conversations.has(id);
	}

	async switchConversation(id: string, notifyTransition = true): Promise<void> {
		await switchUniversalConversation(this.workspaceOpsHost(), id, notifyTransition);
	}

	async switchSession(path: string, sessionId?: string): Promise<void> {
		await switchUniversalSession(this.workspaceOpsHost(), path, sessionId);
	}

	async setPlanMode(enabled: boolean, conversationId?: string): Promise<void> {
		this.applyModeToggle("plan", enabled, conversationId);
	}

	private applyModeToggle(mode: "plan" | "delegate", enabled: boolean, conversationId?: string): void {
		const conv = this.conversations.get(conversationId ?? this.activeConvId);
		const field = mode === "plan" ? "planMode" : "delegateMode";
		if (!conv || conv[field] === enabled) return;
		conv[field] = enabled;
		conv.updatedAt = Date.now();
		const driver = this.conversationDriver(conv);
		if (mode === "plan") driver.setPlanMode?.(enabled);
		else driver.setDelegateMode?.(enabled);
		const notice = mode === "plan" ? planModeNoticeText(enabled) : delegateNoticeText(enabled);
		this.emitNotice("info", notice.text, notice.textEn);
		if (!conv.isEphemeral && hasUniversalHistoryRow(conv)) {
			void this.store.saveConversation(conv.cwd ?? this.cwd, conv).catch(() => undefined);
		}
		this.flushSnapshot();
	}

	/** 派活路由本体在 `server/universal/delegate-dispatch.ts`（分支可直测）；这里只接宿主能力。 */
	private maybeDispatchToDelegate(conv: UniversalConversation, text: string): boolean {
		if (conv.delegateMode !== true) return false;
		return dispatchToDelegate(
			{
				getConversation: (id) =>
					this.conversations.get(id) ?? this.store.loadConversation(conv.cwd ?? this.cwd, id) ?? undefined,
				createExecutor: (parent, title) => {
					const exec = this.createEmptyConversation(title, false);
					exec.cwd = parent.cwd ?? this.cwd;
					this.conversations.set(exec.id, exec);
					void this.store.saveConversation(exec.cwd, exec).catch(() => undefined);
					this.emitConversations();
					return exec;
				},
				setDelegateConvId: (parentId, execId) => {
					const parent = this.conversations.get(parentId);
					if (!parent) return;
					parent.delegateConvId = execId ?? undefined;
					void this.store.saveConversation(parent.cwd ?? this.cwd, parent).catch(() => undefined);
				},
				sendTo: (executor, trimmed) => {
					void this.prompt(trimmed, undefined, false, executor)
						.then(() => {
							const notice = delegateCompletionNotice(executor);
							if (notice) this.emitNotice("info", notice.text, notice.textEn);
							this.flushSnapshot();
						})
						.catch(() => undefined);
				},
				notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
				lang: () => this.lang,
				flush: () => this.flushSnapshot(),
			},
			conv,
			text,
		);
	}

	/**
	 * 跨引擎交接：把当前对话的**任务状态**（不是逐条历史）交给另一个引擎，新建一条目标对话。
	 * 源对话保持不动；目标对话带 `handoffFrom`，首轮上下文由 `pendingContextRebuild` 注入简报。
	 *
	 * `detailed = true` 时先让模型生成摘要（一次额外调用）；没有摘要器就**失败**，不静默降级。
	 */
	async handoffConversation(
		conversationId: string,
		targetEngine: string,
		options: { readonly detailed?: boolean } = {},
	): Promise<string | null> {
		return runHandoff(
			{
				cwd: () => this.cwd,
				engine: () => this.engine,
				driverName: () => this.driver.name,
				lang: () => (this.lang === "zh" ? "zh" : "en"),
				conversations: this.conversations,
				store: this.store,
				conversationDriver: (conv) => this.conversationDriver(conv),
				compactConversation: async (conv) => {
					await this.prompt("/compact", undefined, false, conv);
				},
				planStore: this.planStore,
				createEmptyConversation: (title, ephemeral) => this.createEmptyConversation(title, ephemeral),
				setActiveConversation: (id) => {
					this.activeConvId = id;
				},
				emitConversations: () => this.emitConversations(),
				flushSnapshot: () => this.flushSnapshot(),
				emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			},
			conversationId,
			targetEngine,
			options,
		);
	}
	async setDelegateMode(enabled: boolean, conversationId?: string): Promise<void> {
		this.applyModeToggle("delegate", enabled, conversationId);
	}

	async renameConversation(id: string, name: string): Promise<void> {
		await renameUniversalConversation(this.conversationMetaHost(), id, name);
	}

	async renameSession(path: string, name: string): Promise<void> {
		await renameUniversalSession(this.conversationMetaHost(), path, name);
	}

	async pinSession(path: string, pinned: boolean): Promise<void> {
		await pinUniversalSession(this.conversationMetaHost(), path, pinned);
	}

	async setConversationPinned(id: string, pinned: boolean): Promise<void> {
		await setUniversalConversationPinned(this.conversationMetaHost(), id, pinned);
	}

	saveDraft(sessionId: string, text: string, ts: number, attachments?: QueuedPromptAttachment[]): void {
		saveUniversalDraft(this.conversationMetaHost(), sessionId, text, ts, attachments);
	}

	private conversationMetaHost(): ConversationMetaHost {
		return {
			cwd: () => this.cwd,
			activeConversationId: () => this.activeConvId,
			activeConversation: () => this.activeConv,
			resolveConversationAcrossProjects: (id) => this.resolveConversationAcrossProjects(id),
			store: () => this.store,
			emitConversations: () => this.emitConversations(),
			flushSnapshot: () => this.flushSnapshot(),
			pushSessionsForCwd: (cwd) => this.pushSessionsForCwd(cwd),
			refreshSessions: () => this.refreshSessions(),
			sessionDrafts: () => this.sessionDrafts,
		};
	}
	async deleteSession(path: string): Promise<void> {
		await deleteUniversalSession(this.conversationRemovalHost(), path);
	}

	async deleteProjectSessions(projectCwd: string): Promise<void> {
		await deleteUniversalProjectSessions(this.conversationRemovalHost(), projectCwd);
	}

	async dismissConversation(id: string, withFinishedSubagents = false, force = false): Promise<void> {
		await dismissUniversalConversation(this.conversationRemovalHost(), id, withFinishedSubagents, force);
	}

	async dismissFinishedSubagents(parentId?: string): Promise<void> {
		await dismissUniversalFinishedSubagents(this.conversationRemovalHost(), parentId);
	}

	private conversationRemovalHost(): ConversationRemovalHost {
		return {
			cwd: () => this.cwd,
			activeConversationId: () => this.activeConvId,
			conversations: () => this.conversations,
			activeTurns: () => this.activeTurns,
			conversationDrivers: () => this.conversationDrivers,
			driver: () => this.driver,
			sessionCwdById: () => this.sessionCwdById,
			sessionDrafts: () => this.sessionDrafts,
			store: () => this.store,
			planStore: () => this.planStore,
			uiBridge: () => this.uiBridge,
			askWaiter: () => this.askWaiter,
			activateConversation: (conv) => this.activateConversation(conv),
			createEmptyConversation: (title, persisted) => this.createEmptyConversation(title, persisted),
			newChat: () => this.newChat(),
			stopSubagent: (id) => this.stopSubagent(id),
			abortConversation: (id) => this.abortConversation(id),
			emitConversations: () => this.emitConversations(),
			flushSnapshot: () => this.flushSnapshot(),
			pushSessionsForCwd: (cwd) => this.pushSessionsForCwd(cwd),
			refreshSessions: () => this.refreshSessions(),
			notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
		};
	}

	async rollbackSession(messageId: string, conversationId?: string, restoreWorkspace?: boolean): Promise<void> {
		await rollbackUniversalConversation(this.conversationBranchingHost(), messageId, conversationId, restoreWorkspace);
	}

	async persistConversation(id: string): Promise<void> {
		await persistUniversalConversation(this.conversationBranchingHost(), id);
	}

	async forkSession(messageId: string, position: "before" | "at" = "before", targetConvId?: string): Promise<void> {
		await forkUniversalSession(this.conversationBranchingHost(), messageId, position, targetConvId);
	}

	async editMessage(
		messageId: string,
		text: string,
		attachments?: PromptAttachment[],
		conversationId?: string,
	): Promise<void> {
		await editUniversalMessage(this.conversationBranchingHost(), messageId, text, attachments, conversationId);
	}

	private conversationBranchingHost(): ConversationBranchingHost {
		return {
			activeConversation: () => this.activeConv,
			activeConversationId: () => this.activeConvId,
			setActiveConversationId: (id) => {
				this.activeConvId = id;
			},
			activeTurns: () => this.activeTurns,
			conversationDriver: (conv) => this.conversationDriver(conv),
			conversations: () => this.conversations,
			createEmptyConversation: (title, persisted) => this.createEmptyConversation(title, persisted),
			cwd: () => this.cwd,
			emitConversations: () => this.emitConversations(),
			notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			flushSnapshot: () => this.flushSnapshot(),
			isStreaming: () => this.isStreaming,
			prompt: (text, attachments, queue, targetConv, rebuiltContext, clientId) =>
				this.prompt(text, attachments, queue, targetConv, rebuiltContext, clientId),
			refreshSessions: () => this.refreshSessions(),
			resolveConversationAcrossProjects: (id) => this.resolveConversationAcrossProjects(id),
			settleTranscript: (conv, resetDriver) => this.settleTranscript(conv, resetDriver),
			store: () => this.store,
			transcriptEditHost: () => this.transcriptEditHost(),
		};
	}

	private sessionListHost(): SessionListHost {
		return {
			cwd: () => this.cwd,
			conversations: () => this.conversations,
			listConversations: (cwd) => this.store.listConversations(cwd),
			listSubagentConversationsAcrossProjects: () => this.store.listSubagentConversationsAcrossProjects?.() ?? [],
			isStreaming: (conv) => Boolean(this.activeTurns.has(conv.id) || conv.subagentStreaming),
			isPending: (conv) => isPendingUniversalTurn(this.activeTurns.get(conv.id)),
			activeConversationId: () => this.activeConvId,
			engineActive: () => this.engineActive,
			questions: () => this.askWaiter.list(),
			lang: () => this.lang,
			sessionCwdById: () => this.sessionCwdById,
			sessionListLimits: () => this.sessionListLimits,
			notifyPluginConversationChanged: (activeId) => {
				if (this.lastPluginConversationId === activeId) return;
				this.lastPluginConversationId = activeId;
				this.onConversationChanged?.();
			},
			refreshUiBridge: () => this.uiBridge.refresh(),
			notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			send: (message) => this.send(message),
			elsewhere: () => this.elsewhereProvider?.() ?? [],
			isDefaultTitle: (title) => UniversalSession.isDefaultTitle(title),
		};
	}

	private readonly sessionCwdById = new Map<string, string>();
	private readonly sessionListLimits = new Map<string, number>();
	private sessionConversations(targetCwd: string): UniversalConversation[] {
		return sessionConversations(this.sessionListHost(), targetCwd);
	}
	private emitConversations(): UniversalConversation[] {
		return emitUniversalSessionState(this.sessionListHost(), this.engine);
	}
	async refreshSessions(): Promise<void> {
		refreshUniversalSessions(this.sessionListHost(), this.engine);
	}

	setSessionListLimit(cwd: string, limit?: number): number {
		return setUniversalSessionListLimit(this.sessionListHost(), cwd, limit);
	}

	async pushSessionsForCwd(targetCwd: string): Promise<void> {
		await pushUniversalSessionsForCwd(this.sessionListHost(), targetCwd, this.engine);
	}

	resolveSessionDisplayName(conv: UniversalConversation, firstMsg: string): string {
		return resolveUniversalSessionDisplayName(this.sessionListHost(), conv, firstMsg);
	}

	async pushProjects(): Promise<void> {
		if (typeof this.stateStore?.getRecentProjects !== "function") return;
		const projects = await this.stateStore.getRecentProjects(this.clientId);
		this.send({ type: "projects", projects });
	}

	async removeProject(path: string): Promise<void> {
		if (typeof this.stateStore?.removeProject !== "function") return;
		this.stateStore.removeProject(this.clientId, path);
		await this.pushProjects();
	}

	async renameProject(path: string, name: string): Promise<void> {
		if (typeof this.stateStore?.saveProjectName !== "function") return;
		this.stateStore.saveProjectName(path, name);
		await this.pushProjects();
	}

	async searchSessions(query: string, reqId: number): Promise<void> {
		await searchUniversalSessions(this.sessionListHost(), query, reqId);
	}

	async listFiles(path?: string): Promise<void> {
		await this.files.listFiles(path);
	}

	async searchFiles(query: string, reqId: number, scope?: string): Promise<void> {
		await this.files.searchFiles(query, reqId, scope);
	}

	async readFile(path: string): Promise<void> {
		await this.files.readFile(path);
	}

	async writeFile(path: string, text: string): Promise<void> {
		await this.files.writeFile(path, text);
	}

	async uploadFile(dirPath: string, name: string, data: string, uploadId?: string): Promise<void> {
		await this.files.uploadFile(dirPath, name, data, uploadId);
	}

	async createEntry(dir: string, name: string, kind: "file" | "dir"): Promise<void> {
		await this.files.createEntry(dir, name, kind);
	}

	async renameEntry(path: string, newName: string): Promise<void> {
		await this.files.renameEntry(path, newName);
	}

	async deleteEntry(path: string): Promise<void> {
		await this.files.deleteEntry(path);
	}

	async copyEntry(src: string, destDir: string, move?: boolean): Promise<void> {
		await this.files.copyEntry(src, destDir, move);
	}

	async revealEntry(path: string): Promise<void> {
		await this.files.revealEntry(path);
	}

	async openDefaultEntry(path: string): Promise<void> {
		await this.files.openDefaultEntry(path);
	}

	async scmQuery(
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		opts?: { path?: string; hash?: string },
	): Promise<void> {
		await this.files.scmQuery(kind, reqId, opts);
	}

	getTerminalManager(): TerminalManagerLike {
		return this.terminals;
	}

	getUserTerminalManager(): TerminalManagerLike {
		return this.terminals;
	}

	findTerminalManager(
		terminalId: string,
		_conversationId?: string,
		ownerKind?: "client" | "conversation",
	): TerminalManagerLike | undefined {
		if (ownerKind === "conversation") return undefined;
		return this.terminals.has(terminalId) ? this.terminals : undefined;
	}

	getTerminalCwd(): string {
		return this.cwd;
	}

	async killBackgroundServer(taskId?: string): Promise<boolean> {
		if (taskId?.startsWith("job:")) return (await this.backgroundTasks?.killJob(this.clientId, taskId)) ?? false;
		return false;
	}

	async killAllBackgroundServers(): Promise<string[]> {
		const killed = await this.bg.killAll();
		this.bg.push();
		return killed;
	}

	async listBgServers(): Promise<void> {
		this.bg.push();
	}

	async cleanBackgroundLeftovers(minutesOverride?: number): Promise<string[]> {
		// 阈值解析单源在 `bg-servers.resolveCleanupThresholdMs`（入参 > 设置项 > 兜底），与 core 适配器同口径。
		return this.bg.clean(minutesOverride);
	}

	private modelOpsHost(): ModelOpsHost {
		return {
			engine: () => this.engine,
			cwd: () => this.cwd,
			clientId: () => this.clientId,
			agentDir: () => this.agentDir,
			stateStore: () => this.stateStore,
			driver: () => this.driver,
			conversationDrivers: () => this.conversationDrivers,
			modelsMap: () => this.modelRegistry.modelsMap,
			modelsListed: () => this.modelsListed,
			setModelsListed: (value) => {
				this.modelsListed = value;
			},
			firstModelListId: () => this.firstModelListId,
			setFirstModelListId: (value) => {
				this.firstModelListId = value;
			},
			currentModel: () => this.currentModel,
			setCurrentModel: (value) => {
				this.currentModel = value;
			},
			thinkingLevel: () => this.thinkingLevel,
			setThinkingLevel: (value) => {
				this.thinkingLevel = value;
			},
			resolveCurrentModelInfo: () => this.resolveCurrentModelInfo(),
			send: (message) => this.send(message),
			notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			flushSnapshot: () => this.flushSnapshot(),
		};
	}

	private isModelCompatible(modelId: string): boolean {
		return isUniversalModelCompatible(this.modelOpsHost(), modelId);
	}

	private pickCompatibleFallbackModel(): string | undefined {
		return pickUniversalFallbackModel(this.modelOpsHost());
	}

	private async applyModelToDrivers(modelId: string): Promise<void> {
		await applyUniversalModelToDrivers(this.modelOpsHost(), modelId);
	}

	async listModels(refresh = false): Promise<void> {
		await listUniversalModels(this.modelOpsHost(), refresh);
	}

	async setModel(modelId: string): Promise<void> {
		await setUniversalModel(this.modelOpsHost(), modelId);
	}

	async setDefaultModel(modelId: string): Promise<void> {
		setUniversalDefaultModel(this.modelOpsHost(), modelId);
	}

	pushDefaultModel(): void {
		pushUniversalDefaultModel(this.modelOpsHost());
	}

	clearDefaultModel(): void {
		clearUniversalDefaultModel(this.modelOpsHost());
	}

	setThinking(level: string): void {
		setUniversalThinking(this.modelOpsHost(), level);
	}

	private workspaceOpsHost(): WorkspaceOpsHost {
		return {
			clientId: this.clientId,
			engine: this.engine,
			activeConversationId: () => this.activeConvId,
			sandboxes: this.sandboxes,
			store: this.store,
			stateStore: this.stateStore,
			conversations: this.conversations,
			conversationDrivers: this.conversationDrivers,
			getCwd: () => this.cwd,
			setCwdValue: (path) => {
				this.cwd = path;
			},
			getSwitchingProject: () => this.switchingProject,
			setSwitchingProject: (switching) => {
				this.switchingProject = switching;
			},
			bumpProjectGeneration: () => {
				this.projectGeneration++;
			},
			getDriver: () => this.driver,
			setDriver: (driver) => {
				this.driver = driver;
			},
			freshDriver: (cwd) => this.freshDriver(cwd),
			configureDriver: (driver) => this.configureDriver(driver),
			stopAllSubagents: () => this.subagentRuntime.stopAll(),
			activateConversation: (conv) => this.activateConversation(conv),
			createEmptyConversation: (title, ephemeral) => this.createEmptyConversation(title, ephemeral),
			refreshSessions: () => this.refreshSessions(),
			pushProjects: () => this.pushProjects(),
			getModelsListed: () => this.modelsListed,
			getCurrentModel: () => this.currentModel,
			isModelCompatible: (id) => this.isModelCompatible(id),
			pickCompatibleFallbackModel: () => this.pickCompatibleFallbackModel(),
			setModel: (id) => this.setModel(id),
			setWorktreeInfo: (info) => {
				this.worktreeInfo = info;
			},
			flushSnapshot: (forceFull) => this.flushSnapshot(forceFull),
			getLang: () => this.lang,
			emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			isHeldElsewhere: (convId) => this.elseWhereCheck?.(convId) === true,
			resolveConversationAcrossProjects: (id) => this.resolveConversationAcrossProjects(id),
			setCwd: (path) => this.setCwd(path),
			emitConversations: () => {
				this.emitConversations();
			},
			send: (msg) => this.send(msg),
		};
	}

	async setCwd(path: string): Promise<void> {
		return setUniversalCwd(this.workspaceOpsHost(), path);
	}

	async setWorkspaceRoots(roots?: string[]): Promise<void> {
		return setUniversalWorkspaceRoots(this.workspaceOpsHost(), roots);
	}

	async refreshWorktreeInfo(): Promise<void> {
		return refreshUniversalWorktreeInfo(this.workspaceOpsHost());
	}

	private pageCallHost(): PageCallBridgeHost {
		return {
			send: (message) => this.send(message),
			hasActiveClient: () => !this.disposed && this.sinks.size > 0,
		};
	}

	pageCall(req: PageCallRequest, signal: { aborted?: boolean }, conversationId?: string): Promise<PageCallResult> {
		return this.pageCalls.pageCall(req, signal, this.pageCallHost(), conversationId);
	}

	resolvePageCall(id: string, ok: boolean, result?: unknown, error?: string): void {
		this.pageCalls.resolvePageCall(id, ok, result, error);
	}

	phoneCall(req: PhoneCallRequest, signal: { aborted?: boolean }, conversationId?: string): Promise<PhoneCallResult> {
		return this.pageCalls.phoneCall(req, signal, this.pageCallHost(), conversationId);
	}

	resolvePhoneCall(id: string, ok: boolean, result?: unknown, error?: string): void {
		this.pageCalls.resolvePhoneCall(id, ok, result, error);
	}

	// 每轮事实的「该不该说 / 说过没有」全在单一账本（与内核 `TurnRunner` 同一实现）。
	private turnContextNoteFor(conversationId: string, text: string | undefined): TurnContextNote | undefined {
		return this.turnContext.noteFor(conversationId, text);
	}

	private commitTurnContext(conversationId: string, note: TurnContextNote | undefined): void {
		this.turnContext.commit(conversationId, note);
	}

	private toolBridgeHost(): SessionToolBridgeHost {
		return {
			clientId: this.clientId,
			agentDir: this.agentDir,
			dataDir: this.dataDir,
			engine: this.engine,
			getCwd: () => this.cwd,
			setCwd: (path) => this.setCwd(path),
			getLang: () => this.lang as ServerLang,
			getStateStore: () => this.stateStore,
			getSandboxes: () => this.sandboxes,
			getTerminals: () => this.terminals,
			getBackgroundTasks: () => this.backgroundTasks,
			getSchedulerStore: () => this.schedulerStore,
			getClaimStore: () => this.claimStore,
			getSubagentHost: () => this.subagentHost,
			getPluginToolsProvider: () => this.pluginToolsProvider,
			getConversation: (id) => this.conversations.get(id),
			nativeAskUser: () => Boolean(this.driver.capabilities.nativeAskUser),
			askUserForConversation: (convId) => this.askUserForConversation(convId),
			pageCall: (req, signal, convId) => this.pageCall(req, signal, convId),
			phoneCall: (req, signal, convId) => this.phoneCall(req, signal, convId),
			refreshWorktreeInfo: () => this.refreshWorktreeInfo(),
			flushSnapshot: () => this.flushSnapshot(),
		};
	}

	private toolBridgeCandidates(cwd = this.cwd, conversationId = this.activeConvId) {
		return collectSessionToolBridgeCandidates(this.toolBridgeHost(), cwd, conversationId);
	}

	private buildInternalMcpTools(conversationId = this.activeConvId): InternalMcpToolDef[] {
		return buildSessionInternalMcpTools(this.toolBridgeHost(), conversationId);
	}

	getTerminalTools(): ToolDefinition[] {
		return makePersistentTerminalTools(this.terminals, this.cwd, () => this.lang as ServerLang);
	}

	async execTerminalTool(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ output: string; details?: unknown }> {
		const tools = this.getTerminalTools();
		const tool = tools.find((t) => t.name === name);
		if (!tool) {
			throw new Error(`Terminal tool "${name}" not found`);
		}
		const res = (await tool.execute(
			`call_${Date.now()}`,
			args as never,
			signal as any,
			undefined as any,
			bridgeToolContext(this.cwd),
		)) as { content?: Array<{ type: string; text?: string }>; details?: unknown };
		const text = (res.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
		return { output: text, details: res.details };
	}

	private emitPlanUpdate(conversationId: string, plan: PlanState | null): void {
		this.send({ type: "plan_updated", conversationId, plan });
		if (conversationId === this.activeConvId) {
			this.flushSnapshot();
		}
	}

	private planOpsHost(): PlanOpsHost {
		return {
			activeConversationId: () => this.activeConvId,
			planStore: () => this.planStore,
			emitPlanUpdate: (conversationId, plan) => this.emitPlanUpdate(conversationId, plan),
		};
	}

	updatePlan(steps: PlanStep[], activeStepId?: string | null, conversationId?: string): void {
		updateUniversalPlan(this.planOpsHost(), steps, activeStepId, conversationId);
	}

	updatePlanMarkdown(markdown: string | null, conversationId?: string): void {
		updateUniversalPlanMarkdown(this.planOpsHost(), markdown, conversationId);
	}

	updatePlanStep(stepId: string, patch: Partial<PlanStep>, conversationId?: string): void {
		updateUniversalPlanStep(this.planOpsHost(), stepId, patch, conversationId);
	}

	deletePlanStep(stepId: string, conversationId?: string): void {
		deleteUniversalPlanStep(this.planOpsHost(), stepId, conversationId);
	}

	addPlanStep(step: PlanStep, afterStepId?: string, conversationId?: string): void {
		addUniversalPlanStep(this.planOpsHost(), step, afterStepId, conversationId);
	}

	private toolIntrospectionHost(): ToolIntrospectionHost {
		return {
			subagentHost: () => this.subagentHost,
			terminalTools: () => this.getTerminalTools(),
			activeConversation: () => this.activeConv,
			activeConversationId: () => this.activeConvId,
			conversation: (id) => this.conversations.get(id),
			send: (message) => this.send(message),
		};
	}

	getToolInfo(name: string): void {
		sendToolInfo(this.toolIntrospectionHost(), name);
	}

	getToolPrompt(name: string): void {
		sendToolPrompt(this.toolIntrospectionHost(), name);
	}

	getCompactedMessages(compactionMessageId: string, conversationId?: string): void {
		sendCompactedMessages(this.toolIntrospectionHost(), compactionMessageId, conversationId);
	}

	private sandboxOpsHost(): SandboxOpsHost {
		return {
			engine: this.engine,
			cwd: () => this.cwd,
			sandboxes: () => this.sandboxes,
			flushSnapshot: () => this.flushSnapshot(),
			notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			setCwd: (path) => this.setCwd(path),
			send: (message) => this.send(message),
		};
	}

	async createSandbox(opts: { name?: string; sourcePath?: string; ephemeral?: boolean }): Promise<void> {
		await createUniversalSandbox(this.sandboxOpsHost(), opts);
	}

	async resetSandbox(path?: string): Promise<void> {
		await resetUniversalSandbox(this.sandboxOpsHost(), path);
	}

	async persistSandbox(path?: string): Promise<void> {
		await persistUniversalSandbox(this.sandboxOpsHost(), path);
	}

	async promoteSandbox(targetPath: string, path?: string, switchToTarget = true): Promise<void> {
		await promoteUniversalSandbox(this.sandboxOpsHost(), targetPath, path, switchToTarget);
	}

	async diffSandbox(path?: string, requestId?: string): Promise<void> {
		await diffUniversalSandbox(this.sandboxOpsHost(), path, requestId);
	}

	async applySandboxToSource(path: string | undefined, expectedRevision: string): Promise<void> {
		await applyUniversalSandboxToSource(this.sandboxOpsHost(), path, expectedRevision);
	}

	async destroySandbox(path: string): Promise<void> {
		await destroyUniversalSandbox(this.sandboxOpsHost(), path);
	}

	async switchWorktree(targetPath: string): Promise<void> {
		await this.setCwd(targetPath);
	}

	async removeWorktree(targetPath: string, force = false): Promise<void> {
		return removeUniversalWorktree(this.workspaceOpsHost(), targetPath, force);
	}

	async completePath(path: string): Promise<void> {
		await this.files.completePath(path);
	}

	async makeDir(path: string, setAsCwd = false): Promise<void> {
		const created = await this.files.makeDir(path);
		if (created && setAsCwd) await this.setCwd(created);
	}

	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void {
		this.send({ type: "notice", level, text, textEn });
	}

	getLang(): string {
		return this.lang;
	}

	async setLocale(locale: string): Promise<void> {
		this.lang = locale;
	}

	activeConversations(): number {
		return this.activeTurns.size;
	}

	pendingMessages(): number {
		return 0;
	}

	async pushSlashCommands(): Promise<void> {
		await this.slash.push();
	}

	private resourcesHost(): SessionResourcesHost {
		return {
			agentDir: this.agentDir,
			getCwd: () => this.cwd,
			getDriver: () => this.driver,
			modelsMap: () => this.modelRegistry.modelsMap,
			setSkillsCache: (skills) => {
				this.skillsCache = skills;
			},
			hasModelAdmin: () => Boolean(this.modelAdmin),
			listModels: () => this.listModels(),
			pushSlashCommands: () => this.pushSlashCommands(),
		};
	}

	async listAvailableModelsForSlash(): Promise<Array<{ id: string; name: string; provider?: string }>> {
		return listSlashModels(this.resourcesHost());
	}

	async collectUniversalSkills(cwd = this.cwd): Promise<DiscoveredSkill[]> {
		return collectSessionSkills(this.resourcesHost(), cwd);
	}

	async compactActiveConversation(instructions?: string): Promise<void> {
		// Compaction must happen inside the engine's own context; trimming UI messages would only hide
		// history while the CLI session keeps the full context.
		if (this.driver.handlesNativeSlashCommand?.("compact")) {
			await this.prompt(`/compact ${instructions ?? ""}`.trim());
			return;
		}
		this.emitNotice(
			"info",
			`${this.driver.name} 引擎不支持手动压缩，上下文由 CLI 自动管理`,
			`${this.driver.name} does not support manual compaction; the CLI manages its context automatically`,
		);
	}

	async reloadSessionResources(): Promise<void> {
		return reloadUniversalResources(this.resourcesHost());
	}

	async listCommands(): Promise<void> {
		this.send({ type: "commands", commands: [], path: "" });
	}

	async saveCommands(_commands: CommandDef[]): Promise<void> {}

	refreshSettings(): void {
		this.pushSettings();
	}

	private settingsBridgeHost(): SettingsBridgeHost {
		return {
			stateStore: () => this.stateStore,
			clientId: () => this.clientId,
			engine: () => this.engine,
			cwd: () => this.cwd,
			driver: () => this.driver,
			markerService: () => this.markerSvc,
			askWaiter: () => this.askWaiter,
			skillsCache: () => this.skillsCache,
			subagentTemplates: () => this.subagentTemplates,
			modelsMap: () => this.modelRegistry.modelsMap,
			toolBridgeCandidates: () => this.toolBridgeCandidates(),
			hasInternalMcpUrl: () => Boolean(this.internalMcpUrl),
			send: (message) => this.send(message),
		};
	}

	pushSettings(): void {
		pushUniversalSettings(this.settingsBridgeHost());
	}

	async setSettings(partial: Record<string, unknown>): Promise<void> {
		await setUniversalSettings(this.settingsBridgeHost(), partial);
	}

	async reloadExtensions(): Promise<void> {}

	async checkUpdate(): Promise<void> {
		return this.updater.checkUpdate();
	}

	async checkUpdatesAll(force = false): Promise<void> {
		return this.updater.checkUpdatesAll(force);
	}

	async checkPluginUpdates(manual = false, id?: string): Promise<void> {
		return this.updater.checkPluginUpdates(manual, id);
	}

	resolveDialog(id: number, value: string | boolean | null): void {
		this.webUi.resolveDialog(id, value);
	}

	handleTuiOverlayInput(id: number, data: string): void {
		this.webUi.handleTuiOverlayInput(id, data);
	}

	handleTuiOverlayResize(id: number, cols: number, rows: number): void {
		this.webUi.handleTuiOverlayResize(id, cols, rows);
	}

	handleTuiOverlayCancel(id: number): void {
		this.webUi.handleTuiOverlayCancel(id);
	}

	installPiAgent(): Promise<void> {
		return Promise.resolve();
	}

	setProviderApiKey(provider: string, apiKey: string): Promise<void> {
		return this.modelAdmin.setProviderApiKey(provider, apiKey);
	}

	clearProviderApiKey(provider: string): Promise<void> {
		return this.modelAdmin.clearProviderApiKey(provider);
	}

	startProviderOAuth(provider: string): void {
		this.modelAdmin.startProviderOAuth(provider);
	}

	replyProviderOAuth(flowId: string, promptId: string, value: string): void {
		this.modelAdmin.replyProviderOAuth(flowId, promptId, value);
	}

	cancelProviderOAuth(flowId: string): void {
		this.modelAdmin.cancelProviderOAuth(flowId);
	}

	listProviderOAuthFlows(): void {
		this.modelAdmin.listProviderOAuthFlows();
	}

	logoutProviderOAuth(provider: string): Promise<void> {
		return this.modelAdmin.logoutProviderOAuth(provider);
	}

	listModelsConfig(): Promise<void> {
		return this.modelAdmin.listModelsConfig();
	}

	reloadModelsConfig(): Promise<void> {
		return this.modelAdmin.reloadModelsConfig();
	}

	saveModelConfig(providerId: string, config: unknown): Promise<void> {
		return this.modelAdmin.saveModelConfig(providerId, config as any);
	}

	deleteModelConfig(providerId: string): Promise<void> {
		return this.modelAdmin.deleteModelConfig(providerId);
	}

	listProviders(): Promise<void> {
		return this.modelAdmin.listProviders();
	}

	listProviderKeys(): void {
		this.modelAdmin.listProviderKeys();
	}

	addProviderKey(provider: string, apiKey: string, name?: string): Promise<void> {
		return this.modelAdmin.addProviderKey(provider, apiKey, name);
	}

	async activateProviderKey(provider: string, keyName: string): Promise<void> {
		await this.modelAdmin.activateProviderKey(provider, keyName);
	}

	removeProviderKey(provider: string, keyName: string): Promise<void> {
		return this.modelAdmin.removeProviderKey(provider, keyName);
	}

	fetchModelsList(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
		providerId?: string,
	): Promise<void> {
		return this.modelAdmin.fetchModelsList(reqId, baseUrl, apiKey, authHeader, api, () => this.getLang(), providerId);
	}

	testModelConnection(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
		providerId?: string,
	): Promise<void> {
		return this.modelAdmin.testConnection(reqId, baseUrl, apiKey, authHeader, api, () => this.getLang(), providerId);
	}

	refreshProviderModels(providerId: string, reqId: number): Promise<void> {
		return this.modelAdmin.refreshProviderModels(providerId, reqId, () => this.getLang());
	}

	refreshBuiltinModels(reqId: number): Promise<void> {
		return this.modelAdmin.refreshBuiltinModels(reqId);
	}

	appendBuiltinModel(providerId: string, model: UiModelConfigEntry, reqId: number): Promise<void> {
		return this.modelAdmin.appendBuiltinModel(providerId, model, reqId);
	}

	cloneProvider(provider: string, reqId: number): Promise<void> {
		return this.modelAdmin.cloneProvider(provider, reqId);
	}

	enrichModels(reqId: number, ids: string[], hints?: Record<string, string>): Promise<void> {
		return this.modelAdmin.enrichModels(reqId, ids, hints);
	}

	abortEnrichModels(reqId?: number): void {
		this.modelAdmin.abortEnrichModels(reqId);
	}

	setGoal(): Promise<void> {
		this.emitNotice("warning", "通用 Agent 模式暂不支持目标模式", "Goal mode not supported in universal agent");
		return Promise.resolve();
	}

	clearGoal(): Promise<void> {
		return Promise.resolve();
	}

	startGoalWizard(): Promise<void> {
		return Promise.resolve();
	}

	setGoalPrefs(): Promise<void> {
		return Promise.resolve();
	}

	private presetOpsHost(): PresetOpsHost {
		return {
			clientId: this.clientId,
			stateStore: this.stateStore,
			lang: () => this.getLang() as ServerLang,
			appVersion: () => getAppVersion(),
			pushSettings: () => this.pushSettings(),
			emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			send: (msg) => this.send(msg),
		};
	}

	async savePreset(name: string): Promise<void> {
		return saveUniversalPreset(this.presetOpsHost(), name);
	}

	async applyPreset(name: string): Promise<void> {
		return applyUniversalPreset(this.presetOpsHost(), name);
	}

	async deletePreset(name: string): Promise<void> {
		return deleteUniversalPreset(this.presetOpsHost(), name);
	}

	async scmGenCommitMessage(reqId: number): Promise<void> {
		return generateScmCommitMessage(
			{
				cwd: () => this.cwd,
				clientId: () => this.clientId,
				lang: () => this.getLang() as ServerLang,
				settings: () => this.stateStore?.getSettingsSnapshot(this.clientId),
				driver: () => this.driver,
				driverFactory: this.driverFactory,
				currentModel: () => this.currentModel,
				send: (msg) => this.send(msg),
			},
			reqId,
		);
	}

	private sharePort(): PresetSharePort {
		return createPresetSharePort(this.presetOpsHost());
	}

	async exportPreset(msg: Extract<ClientMessage, { type: "preset_export" }>): Promise<void> {
		exportPresetVia(this.sharePort(), msg);
	}

	async importPreset(msg: Extract<ClientMessage, { type: "preset_import" }>): Promise<void> {
		await importPresetVia(this.sharePort(), msg);
	}

	async importPresetFromUrl(msg: Extract<ClientMessage, { type: "preset_import_url" }>): Promise<void> {
		await importPresetFromUrlVia(this.sharePort(), msg);
	}

	async pushPresetCatalog(msg: Extract<ClientMessage, { type: "preset_catalog" }>): Promise<void> {
		await pushPresetCatalogVia(this.sharePort(), msg);
	}

	async sharePreset(msg: Extract<ClientMessage, { type: "preset_share" }>): Promise<void> {
		await sharePresetVia(this.sharePort(), msg);
	}

	async saveSubagentTemplate(template: Parameters<SubagentTemplatesStore["upsert"]>[0]): Promise<void> {
		const err = this.subagentTemplates.upsert(template);
		if (err) {
			this.emitNotice("error", `子代理模板保存失败：${err}`, `Failed to save subagent template: ${err}`);
			return;
		}
		this.pushSettings();
		const n = (template as { name?: string })?.name?.trim() ?? "";
		this.emitNotice("info", `子代理模板已保存：${n}`, `Subagent template saved: ${n}`);
	}

	async deleteSubagentTemplate(name: string): Promise<void> {
		this.subagentTemplates.remove(name);
		this.pushSettings();
		this.emitNotice("info", `子代理模板已删除：${name}`, `Subagent template deleted: ${name}`);
	}

	async installSkill(name: string, scope: "global" | "project", content: string): Promise<void> {
		return installSkillToDisk(this.skillInstallHost(), name, scope, content);
	}

	async uninstallSkill(name: string, scope: "global" | "project"): Promise<void> {
		return uninstallSkillFromDisk(this.skillInstallHost(), name, scope);
	}

	private skillInstallHost(): SkillInstallHost {
		return {
			agentDir: () => this.agentDir,
			cwd: () => this.cwd,
			emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			reloadSessionResources: () => this.reloadSessionResources(),
			pushSettings: () => this.pushSettings(),
		};
	}

	private marketOpsHost(): MarketOpsHost {
		return {
			dataDir: this.dataDir,
			send: (msg) => this.send(msg),
		};
	}

	async fetchMcpMarket(source?: string, query?: string, page?: number, refresh?: boolean): Promise<void> {
		return fetchUniversalMcpMarket(this.marketOpsHost(), source, query, page, refresh);
	}

	async fetchSkillMarket(repo?: string, refresh?: boolean): Promise<void> {
		return fetchUniversalSkillMarket(this.marketOpsHost(), repo, refresh);
	}

	async fetchSkillContent(repo: string, skillId: string): Promise<void> {
		return fetchUniversalSkillContent(this.marketOpsHost(), repo, skillId);
	}

	/**
	 * `acp-subagent-runtime.ts` 的端口：状态表直接给（同一张 Map），会变的读时求值——闭包捕获值
	 * 会在切工作区 / 换模型之后变成旧世界。只在第一次用到时装配一次。
	 */
	private acpHost(): AcpSubagentRuntimeHost {
		const cached = this.acpHostCache;
		if (cached) return cached;
		const host: AcpSubagentRuntimeHost = {
			conversations: this.conversations,
			acpReplay: this.acpReplay,
			getActiveConvId: () => this.activeConvId,
			setActiveConvId: (id) => {
				this.activeConvId = id;
			},
			cwd: () => this.cwd,
			lang: () => this.lang,
			currentModel: () => this.currentModel,
			isDisposed: () => this.disposed,
			defaultDriver: () => this.driver,
			conversationDriverOf: (convId) => this.conversationDrivers.get(convId),
			conversationDriver: (conv) => this.conversationDriver(conv),
			hasActiveTurn: (convId) => this.activeTurns.has(convId),
			emptyStats: () => this.emptyStats(),
			emitConversations: () => this.emitConversations(),
			flushSnapshot: () => this.flushSnapshot(),
			scheduleThrottledSnapshot: (forceFull) => this.scheduleThrottledSnapshot(forceFull),
			releaseUiBridge: (convId) => this.uiBridge.release(convId),
			notifySubagentWaitListeners: () => this.subagentRuntime.notifySubagentWaitListeners(),
		};
		this.acpHostCache = host;
		return host;
	}

	/**
	 * 让某条（可能来自存储的）对话成为当前对话——**所有会落到历史会话上的路径都走这里**。
	 *
	 * 原生子会话不落盘，从存储读回来的对话在内存里没有子行；重放必须在「它变成当前对话」这一处
	 * 排队，而不是在每个赋值 `activeConvId` 的调用点各补一次（漏一处就是「打开历史对话看不到子代理」）。
	 * 抖动的 250ms 顺带把「连点几条历史」合并成最后一条。
	 */
	private activateConversation(conv: UniversalConversation): void {
		this.conversations.set(conv.id, conv);
		this.activeConvId = conv.id;
		scheduleAcpReplay(this.acpHost(), conv.id);
	}

	/**
	 * 子代理完成通知的外投口（与 pi 引擎 `ClientRuntime.noteConversation` 同语义、同一个调用契约）：
	 * 回合在跑 → 排队等本轮收尾（**绝不 abort 用户正在看的那一轮**）；空闲 → 开新一轮。
	 * 投不进去（对话没了 / 只读 / 已释放）就抛错，让投递方记「未通知」而不是谎报已通知；
	 * 与 pi 的 `ClientRuntime.noteConversation` 一致：**等整轮**（通知簿记要等它真跑完）；
	 */
	async noteConversation(conversationId: string, text: string): Promise<void> {
		if (this.disposed) throw new Error("session is disposed");
		const conv = this.conversations.get(conversationId) ?? this.resolveConversationAcrossProjects(conversationId).conv;
		if (!conv) throw new Error(`conversation ${conversationId} is no longer available`);
		if (conv.subagentReadOnly) throw new Error(`conversation ${conversationId} is read-only`);
		if (this.switchingProject) throw new Error("workspace is switching");
		if (this.conversationAborts.has(conv.id)) throw new Error(`conversation ${conv.id} is stopping`);
		const turn = this.activeTurns.get(conv.id);
		if (turn) {
			turn.followUpQueue.push(createQueuedEntry(text));
			this.flushSnapshot();
			return;
		}
		await this.prompt(text, undefined, false, conv);
	}

	/**
	 * 定时任务唤醒（与 pi 的 `wakeConversation` 同口径：只说「已受理」）。
	 * 投递规则与 `noteConversation` **完全一致**（忙则排队、空闲起一轮、绝不 abort），差别只在等待语义：
	 * 一轮可能跑几分钟，调度执行器不能挂在整轮上。子代理完成通知仍走 `noteConversation`（与 pi 同语义）。
	 */
	async wakeConversation(conversationId: string, text: string): Promise<void> {
		const pending = this.noteConversation(conversationId, text);
		pending.catch(() => {});
		const rejection = await Promise.race([
			pending.then(
				() => null,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
		]);
		if (rejection) throw new Error(rejection);
	}

	/**
	 * 子代理收口 → 登记通知。开关、合并、熔断、提交点全在 `subagent-notices.ts`（单源），
	 * 本方法只做「能不能发」的白名单判断：被 stop 的不发，`notifyOnDone:false` 的不发。
	 */
	// ── 子代理：DispatchSession 契约的转发面（实现单源在 `subagent-runtime.ts`） ──

	async spawnSubagent(...args: Parameters<SubagentToolHost["spawnSubagent"]>): Promise<{ convId: string }> {
		return this.subagentRuntime.spawnSubagent(...args);
	}

	private async spawnHostSubagent(spec: UniversalSubagentSpawnSpec): Promise<{ convId: string }> {
		return this.subagentRuntime.spawnHostSubagent(spec);
	}

	async getSubagentResult(convId: string): Promise<SubagentSnapshot> {
		return this.subagentRuntime.getSubagentResult(convId);
	}

	async stopSubagent(convId: string, failure?: string): Promise<void> {
		return this.subagentRuntime.stopSubagent(convId, failure);
	}

	async waitSubagents(timeoutSeconds?: number, runIds?: string[], callerId?: string): Promise<SubagentSnapshot[]> {
		return this.subagentRuntime.waitSubagents(timeoutSeconds, runIds, callerId);
	}

	listSubagents(scope: "all" | "subagent" | "persistent" = "all"): SubagentSnapshot[] {
		return this.subagentRuntime.listSubagents(scope);
	}

	async steerSubagent(convId: string, message: string): Promise<void> {
		return this.subagentRuntime.steerSubagent(convId, message);
	}

	async detachSubagent(input?: string | { id?: string }): Promise<void> {
		return this.subagentRuntime.detachSubagent(input);
	}

	async deliverSubagentNotice(parentId: string, text: string): Promise<void> {
		const local = this.conversations.get(parentId) ?? this.resolveConversationAcrossProjects(parentId).conv;
		if (local || typeof this.crossEngineDeliver !== "function") return this.noteConversation(parentId, text);
		const delivered = await this.crossEngineDeliver(parentId, text);
		if (!delivered) return this.noteConversation(parentId, text);
	}

	async handoffSubagent(fromRunId: string, toRunId: string, payload: string): Promise<void> {
		return this.subagentRuntime.handoffSubagent(fromRunId, toRunId, payload);
	}

	dispose(): void {
		this.disposed = true;
		this.detachGrace.clear();
		if (this.acpReplay.timer) {
			clearTimeout(this.acpReplay.timer);
			this.acpReplay.timer = null;
		}
		this.acpReplay.pending = null;
		for (const item of this.askWaiter.list()) {
			this.askWaiter.cancelConversation(item.conversationId, "Session disposed");
		}
		this.denyPendingApprovals("disposed");
		this.pageCalls.dispose();
		for (const turn of this.activeTurns.values()) this.finalizeTurn(turn);
		this.projectGeneration++;
		this.snapshotEmitter.dispose();
		this.subagentRuntime.dispose();
		this.files.unwatchDir();
		this.bg.stop();
		this.modelAdmin.dispose();
		this.webUi.dispose();
		this.terminals.killAll({ shutdown: true });
		for (const driver of new Set([this.driver, ...this.conversationDrivers.values()])) {
			try {
				void driver.abort();
				void driver.dispose();
			} catch {}
		}
		this.conversationDrivers.clear();
	}
}
