import type { ClockPort, TransportPort } from "../contracts/ports.js";
import { isUnattendedClientId } from "../client-id-utils.js";
import type { ModelAdminPort } from "../contracts/model-admin.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { PluginAgentToolFilter } from "../adapters/tools/plugin-agent-tools.js";
import type { PluginToolsBinder } from "./plugin-tools-binder.js";
import type { GoalRunPort } from "../contracts/goals.js";
import { createGoalRunSinks } from "../domains/goals/index.js";
import { isInsideSessionsDir } from "../session-search.js";
import type { createProjectSource } from "../adapters/state/index.js";
import { createModelMemory } from "../adapters/state/model-memory.js";
import { conversationViewFromSession } from "../adapters/sdk/view.js";
import type { PluginRunEvent, PluginToolEvent } from "../contracts/plugin.js";
import { ChatModeState, PresetState } from "../domains/tools/index.js";
import { NativeCliConversations } from "../domains/native-cli/index.js";
import { conversationPresetViewOf } from "./preset-handlers.js";
import { createPlanStoreFor } from "./goal-handlers.js";
import {
	InteractionInbox,
	createApprovalWaiter,
	createAskUserWaiter,
	type AskUserWaiter,
} from "../domains/interactions/index.js";
import { renameSessionFile } from "../adapters/sdk/session-info.js";
import { createTerminalHost } from "../domains/terminals/index.js";
import type { SubagentRuntime } from "./subagent-runtime.js";
import { DEFAULT_PI_CAPABILITIES } from "../engine-capabilities.js";
import type { ElsewhereRunning, ServerMessage } from "../../../../shared/protocol.js";
import type { SnapshotDeliveryOptions, SnapshotProduct } from "../contracts/snapshot-view.js";
import type { MobileNotificationEvent } from "../mobile-notification-events.js";
import { ClientRuntime } from "./client-runtime.js";
import type { SessionRegistry } from "./session-registry.js";
import { createEngineSessionRegistry } from "./engine-sessions.js";
import { createCommunicationHost } from "./communication-host.js";
import { clearManualCompaction, hasManualCompaction, peekManualCompaction } from "./manual-compaction.js";
import { shouldResumeAfterCompaction, takeCompactionExternalInput } from "./session-compaction.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import type { ServerLang } from "../i18n.js";
import { pick } from "../i18n.js";
import { createHostFaces, type HostFaces } from "./host-faces.js";
import { SnapshotHost, type FrameSender } from "./snapshot-host.js";
import { checkHeldSessionNotice } from "./engine-elsewhere.js";
import { BashKills } from "../domains/background/index.js";
import { collectQueuedQuestions } from "./engine-takeover.js";
import type { CoreEngineOptions } from "./core-engine-options.js";
import type { EngineService } from "../engine-service.js";
import type { TranscriptClaims } from "./transcript-claims.js";

const systemClock: ClockPort = {
	now: () => Date.now(),
	after: (ms, fn) => {
		const timer = setTimeout(fn, ms);
		return () => clearTimeout(timer);
	},
};

interface CompactionOutcome {
	tokensBefore?: number;
	estimatedTokensAfter?: number;
}

function formatTokens(value: unknown): string {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value).toLocaleString() : "";
}

export interface ClientAssemblyContext {
	clientId: string;
	cwd: string;
	options: CoreEngineOptions;
	stateStore: SettingsStorePort;
	projectSource: ReturnType<typeof createProjectSource>;
	pluginTools: PluginToolsBinder;
	deliverTo: (clientId: string, msg: ServerMessage) => void;

	forwardSharedSnapshot: (clientId: string, product: SnapshotProduct, options?: SnapshotDeliveryOptions) => void;
	sharedViewerEntryOf?: (
		viewerId: string,
	) => { ownerId: string; conversationId: string; readOnly: boolean } | undefined;
	runtimes: Map<string, ClientRuntime>;
	sockets: ReadonlyMap<string, Set<FrameSender>>;

	claims: TranscriptClaims;
	askWaiters: Map<string, AskUserWaiter>;
	approvalWaiters?: Map<string, ReturnType<typeof createApprovalWaiter>>;
	modelAdminPort: () => ModelAdminPort | undefined;
	langOf: (clientId: string) => ServerLang;
	setLang: (clientId: string, lang: ServerLang) => void;
	listExternalRunning: (clientId: string) => ElsewhereRunning[];
	notifyExternalRunning: (clientId?: string) => void;
	toolGuard?: EngineService["toolGuard"];
	pluginToolFilter: (cid: string, conv: Conversation) => PluginAgentToolFilter;
	onToolEvent?: ((ev: PluginToolEvent) => void) | undefined;
	onRunEvent?: ((ev: PluginRunEvent) => void) | undefined;
	onClientCwdChanged?: ((cwd: string, roots: string[]) => void) | undefined;
	onTurnSettledOffline?: ((clientId: string, runtime: ClientRuntime) => void) | undefined;
	onConversationChanged?: (() => void) | undefined;
	onNotificationEvent?: (event: MobileNotificationEvent) => void | Promise<void>;
	pluginCommandsProvider?: EngineService["pluginCommandsProvider"];
	pluginBgTasksProvider?: EngineService["pluginBgTasksProvider"];
	pluginStopBgTask?: EngineService["pluginStopBgTask"];
	notifyPluginModelChange: (clientId: string, conversationId: string) => void;
	subagentsRegistry?: import("../domains/subagents/registry.js").SubagentRegistry;
	retainEvidence?: (
		clientId: string,
		conversation: Conversation,
	) => Partial<import("../domains/sessions/retain.js").DisplaceRetainFacts>;
	findSessionOwner?: (
		sessionFile: string,
		excludeClientId?: string,
	) =>
		{ title: string; isStreaming: boolean; connected?: boolean; clientId: string; conversationId: string } | undefined;

	attachSharedConversation?: (
		targetClientId: string,
		owner: { clientId: string; conversationId: string; title: string; isStreaming: boolean },
	) => Promise<boolean>;
	checkParallelWork?: (clientId: string, conv: Conversation | undefined) => void;
	fallbackPageCall?: import("../contracts/page.js").PageCallFn;
}

export function assembleClient(ctx: ClientAssemblyContext): {
	runtime: ClientRuntime;
	faces: HostFaces;
	sessions: SessionRegistry;
	deliver: (msg: ServerMessage) => void;
} {
	const { clientId, cwd, options, stateStore } = ctx;
	let runtime!: ClientRuntime;
	let faces!: HostFaces;
	let subagents: SubagentRuntime | undefined;
	let goalPort: GoalRunPort | undefined;

	const deliver = (msg: ServerMessage) => ctx.deliverTo(runtime?.clientId ?? clientId, msg);

	const snapshots = new SnapshotHost(
		() => ctx.sockets.get(runtime?.clientId ?? clientId) ?? [],
		(id, product, options) => ctx.forwardSharedSnapshot(id, product, options),
	);
	const transport: TransportPort = {
		send: deliver,
		isClosed: () => !ctx.runtimes.has(runtime?.clientId ?? clientId),

		publishSnapshot: (product, options) => snapshots.publish(runtime?.clientId ?? clientId, product, options),
	};

	const terminalHost = createTerminalHost({
		transport,

		cwdOf: (conversationId) => runtime.registry.get(conversationId)?.meta.cwd ?? "",
		lang: () => ctx.langOf(clientId),
		createManager: (input) => {
			const factory = options.terminalManager;
			if (!factory) throw new CoreEngineNotReadyError("terminal.manager");
			return factory(input);
		},
	});

	const chatModes = new ChatModeState();

	const planStore = createPlanStoreFor(stateStore.dataDir);
	const cliConversations = new NativeCliConversations();
	const presets = new PresetState();
	const bashKills = new BashKills();
	const inbox = new InteractionInbox(() => {});
	const approvalWaiter = createApprovalWaiter({
		inbox,
		transport,
		lang: () => ctx.langOf(clientId),
		onChanged: () => {
			runtime.pushConversations();
			runtime.publisher.flush({ forceFull: true });
			ctx.notifyExternalRunning(clientId);
		},
	});
	const askWaiter = createAskUserWaiter({
		inbox,
		transport,
		onChanged: () => {
			runtime.pushQuestionQueue();
			runtime.pushConversations();
			runtime.publisher.flush({ forceFull: true });
			ctx.notifyExternalRunning(clientId);
			for (const r of ctx.runtimes.values()) {
				if (r !== runtime) r.pushQuestionQueue();
			}
		},
	});
	ctx.askWaiters.set(clientId, askWaiter);
	ctx.approvalWaiters?.set(clientId, approvalWaiter);

	const communication = createCommunicationHost({
		runtime: () => runtime,
		askUser: (conversationId, questions, signal) => askWaiter.askUser(questions, signal, conversationId),

		reviveTarget: (id) => (typeof subagents?.revive === "function" ? subagents.revive(id) : Promise.resolve(undefined)),
	});

	const runManualCompaction = async (conversationId: string): Promise<void> => {
		const conv = runtime.registry.get(conversationId);
		if (!conv) return;
		const request = peekManualCompaction(conv);
		if (!request) return;
		let session: { compact?: (instructions?: string) => unknown } | undefined;
		let compacted = false;
		try {
			const opened = await sessions.ensure(conv);
			const compact = opened.session.compact;
			if (!compact) throw new Error("this session does not support manual compaction");
			session = opened.session;

			faces.settingsFrame?.applyCompactionBoundary?.(session, request.keepRecentTokens);
			const result = (await compact.call(opened.session, request.instructions)) as CompactionOutcome | undefined;
			compacted = true;
			const usedCheckpoint = !hasManualCompaction(conv);
			const chars = request.summary?.trim().length ?? 0;
			const from = formatTokens(result?.tokensBefore);
			const to = formatTokens(result?.estimatedTokensAfter);
			runtime.options.transport.send({
				type: "notice",
				level: "info",
				text: usedCheckpoint
					? `AI 自写的上下文正文已生效（${chars.toLocaleString()} 字${from && to ? `，${from} → ${to} tokens` : ""}，未另发摘要请求）`
					: `上下文已压缩${from && to ? `（${from} → ${to} tokens）` : ""}`,
				textEn: usedCheckpoint
					? `The checkpoint the model wrote is now the context (${chars.toLocaleString()} chars${from && to ? `, ${from} → ${to} tokens` : ""}; no extra summarization request)`
					: `Context compacted${from && to ? ` (${from} → ${to} tokens)` : ""}`,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			runtime.options.transport.send({
				type: "notice",
				level: "warning",
				text: `上下文压缩失败：${message}`,
				textEn: `Context compaction failed: ${message}`,
			});
		} finally {
			clearManualCompaction(conv, options.pendingCheckpoint);
			if (session) faces.settingsFrame?.applyCompactionBoundary?.(session, undefined);
		}

		const drained = await runtime.drainParkedPrompts(conv.id);
		// 本轮压缩里已经收到过新输入（用户消息 / 定时唤醒 / 旁述）：方向已经交出去了，
		// 不再按旧 checkpoint 自动续接；用户那一轮跑得快慢都不能改变这个判断（#1272）。
		const tookInput = takeCompactionExternalInput(conv);
		if (
			shouldResumeAfterCompaction({
				compacted,
				resume: request.resume === true,
				drained,
				tookInput,
			})
		)
			resumeAfterCompaction(conv);
	};

	const resumeAfterCompaction = (conv: Conversation): void => {
		const reachable = isUnattendedClientId(runtime.clientId) || (ctx.sockets.get(runtime.clientId)?.size ?? 0) > 0;
		if (!reachable || !conv.acceptsTurns || conv.phase !== "idle") return;

		const text = pick(
			ctx.langOf(runtime.clientId),
			"（上下文已压缩）继续：按 checkpoint 的 Next Steps 接着做，不要重述已完成的步骤。",
			"(Context compacted) Continue from the checkpoint's Next Steps; do not restate completed work.",
		);
		void runtime.feedTurn({ text, visibleText: "" }, false, conv).catch((error: unknown) => {
			console.error("[core] compaction resume failed:", error);
		});
	};

	const sessions = createEngineSessionRegistry({
		agentDir: options.agentDir ?? cwd,
		cwd,
		clientId,
		claims: ctx.claims,
		stateStore,
		chatModes,
		presets,
		bashKills,
		subagents: () => subagents,
		askWaiter,
		findAskWaiter: (cid) => ctx.askWaiters.get(cid),
		findApprovalWaiter: (cid) => ctx.approvalWaiters?.get(cid),
		findRuntime: (cid) => ctx.runtimes.get(cid),
		hasClientSocket: (cid) => !isUnattendedClientId(cid) && (ctx.sockets.get(cid)?.size ?? 0) > 0,
		fallbackPageCall: ctx.fallbackPageCall,
		approvalWaiter,
		transport,
		pluginTools: ctx.pluginTools,
		pluginToolFilter: (cid, conv) => ctx.pluginToolFilter(cid, conv),
		toolGuard: () => ctx.toolGuard,
		remoteOpsOf: options.remoteOpsOf,
		langOf: (cid) => ctx.langOf(cid),

		lsp: options.lsp,

		hostTools: options.hostTools,

		communication,
		mcpProjects: options.mcpProjects,
		bots: options.bots,
		getRuntime: () => runtime,
		getFaces: () => faces,
		...(options.compactionMarker ? { compactionMarker: options.compactionMarker } : {}),
		...(options.pendingCheckpoint ? { pendingCheckpoint: options.pendingCheckpoint } : {}),
		onToolEvent: (ev) => ctx.onToolEvent?.(ev),
		onRunEvent: (ev) => ctx.onRunEvent?.(ev),
	});

	const markerPort = options.markers?.({
		clientId,
		emit: deliver,
		isDisposed: () => ctx.runtimes.get(clientId) !== runtime,
		lang: () => ctx.langOf(clientId),
	});

	runtime = new ClientRuntime({
		clientId,
		sharedFileScope: () => {
			const entry = ctx.sharedViewerEntryOf?.(runtime.clientId);
			if (!entry) return undefined;
			const ownerRt = ctx.runtimes.get(entry.ownerId);
			const targetConv = ownerRt?.registry.get(entry.conversationId);
			const targetCwd = targetConv?.meta.cwd;
			// 只看服务端已验证的共享目标会话目录：绝不借用持有方当前活动会话（可能已切到 C）。
			if (!targetCwd) return undefined;
			return { cwd: targetCwd, readOnly: entry.readOnly };
		},
		cwd,
		onDispose: () => markerPort?.dispose?.(),
		workspaceRoots: cwd ? stateStore.getWorkspaceRoots(clientId, cwd) : [],
		clock: systemClock,
		transport,
		sessions,

		turnContextFor: (conversationId) => sessions.turnContextSource(conversationId),

		onTurnError: (conversationId, error) => {
			console.error(`[core] turn failed (${conversationId}):`, error);
			if (transport.isClosed()) return;
			const message = error instanceof Error ? error.message : String(error);
			transport.send({
				type: "notice",
				level: "error",
				text: `这一轮出错：${message}`,
				textEn: `Turn failed: ${message}`,
			});
		},
		turnEvents: {
			onStreamingChanged: (conversationId, streaming) => {
				if (streaming) {
					subagents?.reopen(conversationId, "continuation");
					const conv = runtime.registry.get(conversationId);
					if (conv?.meta.cwd && conv.meta.kind !== "subagent" && typeof stateStore.remember === "function") {
						try {
							stateStore.remember(runtime.clientId, conv.meta.cwd);
						} catch {}
						for (const peer of ctx.runtimes.values()) {
							void peer
								.optionalFrames()
								?.pushProjects()
								.catch(() => {});
						}
					}
				}
				runtime.pushConversations();
				ctx.notifyExternalRunning(runtime.clientId);
			},
			onTurnSettled: (conversationId, outcome, _at, error) => {
				markerPort?.onTurnSettled(conversationId, () => {
					const opened = sessions.get(conversationId);
					return opened?.session.getLastAssistantText?.() ?? "";
				});

				subagents?.settle(
					conversationId,
					outcome === "done" ? "done" : outcome === "aborted" ? "stopped" : "failed",
					error === undefined ? undefined : error instanceof Error ? error.message : String(error),
				);
				goalPort?.onTurnSettled?.(conversationId, outcome);
				runtime.pushConversations();
				runtime.flushSnapshotForConversation(conversationId);
				const settledCwd = runtime.registry.get(conversationId)?.meta.cwd;
				const frames = runtime.optionalFrames();
				if (settledCwd && frames?.refreshSessionsFor) void frames.refreshSessionsFor(settledCwd);
				else runtime.refreshSessions();
				ctx.notifyExternalRunning(runtime.clientId);
				if ((ctx.sockets.get(runtime.clientId)?.size ?? 0) === 0) {
					ctx.onTurnSettledOffline?.(runtime.clientId, runtime);
				}

				void runManualCompaction(conversationId);
			},
		},
		goalRun: options.goalRun
			? (hooks) =>
					(goalPort = options.goalRun!(
						createGoalRunSinks({
							runtime,
							sessions,
							resolveModel: (provider, id) => faces.resolveModel(provider, id),
							emit: deliver,
							isDisposed: () => ctx.runtimes.get(runtime.clientId) !== runtime,
							getLang: () => ctx.langOf(runtime.clientId),
							...(hooks?.setPlan ? { setPlan: hooks.setPlan } : {}),
						}),
					))
			: undefined,
		getLang: () => ctx.langOf(runtime.clientId),
		resolveToolApproval: (id, decision, editedParams, reason) =>
			approvalWaiter.resolve(id, decision, editedParams, reason),
		resolveQuestion: (id, answers, cancelled, cancelReason) => askWaiter.answer(id, answers, cancelled, cancelReason),
		answerQuestion: async (id, answers, cancelled, cancelReason) => {
			askWaiter.answer(id, answers, cancelled, cancelReason);
		},
		persistSessionTitle: (sessionFile, title) => renameSessionFile({ sessionFile, title }),
		settingsFrame: () => faces.settingsFrame,
		slashCommands: () => faces.slashCommands,
		attachments: () => faces.attachments,
		files: () => faces.files,
		nativeCli: () => faces.nativeCli,
		bots: () => faces.bots,
		chatMode: () => faces.chatMode,
		presets,
		chatModes,
		presetTranscript: () => faces.presetTranscript,
		nativeCliState: cliConversations,
		toolInfo: () => faces.toolInfo,
		quickAskConversation: () => faces.quickAsk,
		uiBridge: () => faces.uiBridge,
		enginePermissionMode: () => faces.enginePermissionMode,
		plugins: () => faces.plugins,
		background: () => faces.background,
		bashKills,
		scmCommitMessage: () => faces.scmCommitMessage,
		sandbox: () => faces.sandbox,
		stateStore: () => stateStore,

		hasExternalSubagentChild: (() => {
			let cache = { at: 0, set: new Set<string>() };
			return (id: string) => {
				const now = Date.now();
				if (now - cache.at > 4000) {
					let set = new Set<string>();
					try {
						set = subagents?.externalParentIds?.() ?? set;
					} catch {}
					cache = { at: now, set };
				}
				return cache.set.has(id);
			};
		})(),

		plans: () => planStore,
		workspaceHost: () => faces.workspaceHost,
		worktree: () => options.worktree?.(),
		commandCwd: () => runtime.registry.activeConv()?.meta.cwd ?? cwd,
		commandsPathOf: options.commandsPathOf,
		releasePendingApprovals: (reason) => approvalWaiter.settleAll("approve", reason),
		modelAdmin: ctx.modelAdminPort(),
		modelMemory: createModelMemory(stateStore),
		resolveModel: (provider, id) => faces.resolveModel(provider, id),
		onCwdChanged: (nextCwd, roots) => {
			ctx.onClientCwdChanged?.(nextCwd, [...roots]);
			void checkHeldSessionNotice(
				ctx.runtimes,
				ctx.sockets,
				options.agentDir ?? nextCwd,
				nextCwd,
				runtime.clientId,
			).then((heldNotice) => {
				if (heldNotice) ctx.deliverTo(runtime.clientId, heldNotice);
			});
		},
		onConversationChanged: () => ctx.onConversationChanged?.(),
		onSessionModelChanged: (conversationId) => {
			const sess = sessions.get(conversationId)?.session;
			if (sess) faces.settingsFrame?.applyCompactionOverrides?.(sess);
			options.onSessionModelChanged?.(clientId, conversationId);
			ctx.notifyPluginModelChange(clientId, conversationId);
		},
		terminalManagerFor: (conversationId) => terminalHost.managerFor(conversationId, cwd),
		isAllowedPath: (target) =>
			isInsideSessionsDir(options.agentDir ?? cwd, target, knownProjectCwdsForSessions(stateStore, clientId, runtime)),
		agentDir: options.agentDir ?? cwd,
		projectCwds: () => knownProjectCwdsForSessions(stateStore, clientId, runtime),
		hasQuestionOf: (cid) => askWaiter.pendingForSnapshot(cid).length > 0,
		elsewhere: () => ctx.listExternalRunning(runtime.clientId),
		getQueuedQuestions: () => collectQueuedQuestions(ctx.runtimes, ctx.askWaiters, runtime.clientId),
		findRuntime: (cid) => ctx.runtimes.get(cid),
		...(ctx.retainEvidence ? { retainEvidence: (conv) => ctx.retainEvidence!(runtime.clientId, conv) } : {}),

		...(options.cancelDiscardedSchedules
			? { cancelDiscardedSchedules: (input) => options.cancelDiscardedSchedules!(input) }
			: {}),
		findSessionOwner: (target) => ctx.findSessionOwner?.(target, runtime.clientId),
		...(ctx.attachSharedConversation
			? { attachSharedConversation: (owner) => ctx.attachSharedConversation!(clientId, owner) }
			: {}),
		checkParallelWork: (conv) => ctx.checkParallelWork?.(runtime.clientId, conv),
		viewOf: (conv) => {
			const actionSuggestions = markerPort?.actionsOf?.(conv.id);
			return {
				...conversationViewFromSession(conv, sessions.get(conv.id)?.session),

				...(actionSuggestions?.length ? { actionSuggestions } : {}),
				planMode: chatModes.planModeOf(conv.id),
				delegateMode: chatModes.delegateModeOf(conv.id),
				delegateConvId: chatModes.delegateConvIdOf(conv.id),
				...conversationPresetViewOf({
					conversationId: conv.id,
					queued: conv.queues.total(),
					session: sessions.get(conv.id)?.session,
					settings: stateStore.getSettingsSnapshot(runtime.clientId),
					presets,
					chatModes,
					lang: ctx.langOf(runtime.clientId),
				}),
				pendingApprovals: approvalWaiter.pendingForSnapshot(conv.id),
				pendingQuestion: askWaiter.pendingForSnapshot(conv.id)[0]
					? {
							id: askWaiter.pendingForSnapshot(conv.id)[0].id,
							questions: askWaiter.pendingForSnapshot(conv.id)[0].questions,
							conversationId: conv.id,
							conversationTitle: conv.meta.title,
						}
					: null,
				bot: conv.meta.botId ? { id: conv.meta.botId, name: conv.meta.botName ?? conv.meta.botId } : null,
			};
		},
		env: () => ({
			settingsVersion: stateStore.getSettingsVersion(),
			piConfigured: faces.uiBridge?.probe().piConfigured ?? false,
			piAgentInstalled: faces.uiBridge?.probe().piAgentInstalled ?? false,
			capabilities: DEFAULT_PI_CAPABILITIES,
		}),
	});

	faces = createHostFaces({
		settingsFrame: options.settingsFrame,
		slashCommands: options.slashCommands,

		attachments: options.attachments,
		files: options.files,
		plugins: options.plugins,
		background: options.background,
		sandbox: options.sandbox,
		workspaceHost: options.workspaceHost,
		nativeCli: options.nativeCli,
		terminalBash: options.terminalBash,
		bots: options.bots,
		chatMode: options.chatMode,

		presetTranscript: options.presetTranscript,

		scmCommitMessage: options.scmCommitMessage,
		toolInfo: options.toolInfo,
		quickAsk: options.quickAsk,
		uiBridge: options.uiBridge,
		enginePermissionMode: options.enginePermissionMode,
		subagentsRegistry: ctx.subagentsRegistry,
		...(options.externalSubagents ? { externalSubagents: options.externalSubagents } : {}),
		communication,
		getRuntimes: () => ctx.runtimes.values(),
		findRuntime: (cid: string) => ctx.runtimes.get(cid),
		clientId,
		cwd,
		agentDir: options.agentDir ?? cwd,
		transport,
		runtime,
		sessions,
		terminalHost,
		stateStore,
		projectSource: ctx.projectSource,
		langOf: () => ctx.langOf(runtime.clientId),
		setLang: (next) => ctx.setLang(runtime.clientId, next),
		isDisposed: () => ctx.runtimes.get(runtime.clientId) !== runtime,
		applyChatMode: (kind, enabled, conversationId) => {
			chatModes.setMode(kind, enabled, conversationId);

			if (conversationId) sessions.replayToolGating(conversationId);
		},
		notifyMobile: (event) => void ctx.onNotificationEvent?.(event),
		...(ctx.pluginCommandsProvider ? { pluginCommands: () => ctx.pluginCommandsProvider?.() ?? [] } : {}),
		...(ctx.pluginBgTasksProvider ? { pluginTasks: () => ctx.pluginBgTasksProvider?.() ?? [] } : {}),
		...(ctx.pluginStopBgTask ? { stopBgTask: (taskId: string) => ctx.pluginStopBgTask?.(taskId) ?? false } : {}),
	});
	subagents = faces.subagents;

	return { runtime, faces, sessions, deliver };
}

/** 会话安全边界与按 id 查找共用的项目 cwd 集合（当前项目 + 已知项目列表 + 运行中对话所属项目）。 */
function knownProjectCwdsForSessions(
	stateStore: SettingsStorePort,
	clientId: string,
	runtime: ClientRuntime,
): string[] {
	const out = new Set<string>();
	if (runtime.cwd) out.add(runtime.cwd);
	try {
		for (const p of stateStore.get(clientId).projects ?? []) if (p.path) out.add(p.path);
	} catch {}
	for (const conv of runtime.registry.list()) if (conv.meta.cwd) out.add(conv.meta.cwd);
	return [...out];
}
