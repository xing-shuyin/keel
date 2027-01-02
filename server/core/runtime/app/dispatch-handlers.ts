import { createSessionEditor, type EditSessionHost } from "../adapters/sdk/session-edits.js";
import { isPersistedSession, persistSessionFile } from "../adapters/sdk/session-persist.js";
import { sessionMessageSeqOf } from "../adapters/sdk/view.js";
import { resolveWorkspaceSessionDir } from "../remote-workspace.js";
import { applyConversationApprovalPolicy, createBlankChatOp, isConvBackgroundActive } from "./dispatch-blank-chat.js";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { PromptAttachment, ServerMessage, SessionTreeFilter } from "../../../../shared/protocol.js";
import { createProviderHandlers } from "../domains/providers/index.js";
import { createSettingsHandlers } from "../domains/settings/index.js";
import { createCommandHandlers } from "../domains/commands/index.js";
import { createFilesHandlers } from "../domains/files/index.js";
import { createWorktreeHandlers } from "../domains/worktree/index.js";
import {
	createCompactedMessagesHandlers,
	createConversationStateHandlers,
	createPersistConversationHandlers,
	type SessionManagerLike,
} from "../domains/sessions/index.js";
import { createBackgroundHandlers } from "../domains/background/index.js";
import { createScmHandlers } from "../domains/scm/index.js";
import { createPluginsHandlers } from "../domains/plugins/index.js";
import { bindProjectKeyPins, createModelSwitchers } from "../domains/models/index.js";
import { createTurnsEditHandlers, TurnRejectedError, type CancelDiscardedInput } from "../domains/turns/index.js";
import { createTerminalHandlers } from "../domains/terminals/index.js";
import { createGoalHandlersFor } from "./goal-handlers.js";
import { createNativeCliHandlersFor } from "./native-cli-handlers.js";
import { createBotChatHandlersFor } from "./bot-chat-handlers.js";
import { createConversationDispatchHandlers } from "./conversation-handlers.js";
import { deleteProjectSessions, deleteSession } from "./session-delete.js";
import { getSessionTrash } from "../session-trash.js";
import {
	isRunningSessionHolder,
	purgeTrashedSession,
	pushTrashedSessions,
	restoreSession,
	trashSession,
} from "./session-trash-ops.js";
import { canDeleteSessionPath } from "../domains/sessions/index.js";
import type { SessionTrashOpsPort } from "../contracts/session-trash.js";
import { detachSubagent, type DetachSubagentInput } from "./subagent-detach.js";
import { createExtraHandlers } from "./extra-handlers.js";
import { createToolInfoHandlersFor } from "./tool-info-handlers.js";
import { createPresetHandlers } from "./preset-handlers.js";
import { createQuickAskHandlersFor } from "./quick-ask-handlers.js";
import { createEngineExtrasHandlersFor } from "./engine-extras-handlers.js";
import { createUiBridgeHandlersFor } from "./ui-bridge-handlers.js";
import type { ClientFrames, DispatchAssembly, DispatchRuntime } from "./client-runtime-types.js";
export type { DispatchAssembly, DispatchRuntime } from "./client-runtime-types.js";
import type { DispatchHandlers } from "../adapters/wire/index.js";
import type { DispatchSession } from "../engine-service.js";
import { normalizePathKey } from "../projects-schema.js";
import { TranscriptHealthStore } from "../transcript-health-store.js";
import { getSubagentLedger } from "../subagent-ledger.js";
import { queueSessionOf } from "../adapters/sdk/queue-requeue.js";
import { createPromptEntry } from "./prompt-entry.js";
import { dispatchToDelegate } from "./delegate-dispatch.js";

export function createDispatchHandlers(runtime: DispatchRuntime): DispatchAssembly {
	const frames = (): ClientFrames => runtime.requireFrames();
	const surface = runtime.surface();

	let switchTo: ((id: string) => Promise<void>) | undefined;
	let newBlankChat: (() => Promise<unknown>) | undefined;

	const providerHandlers = createProviderHandlers({
		modelAdmin: runtime.options.modelAdmin,

		projectKeys: bindProjectKeyPins({
			clientId: () => runtime.options.clientId,
			cwd: () => runtime.registry.activeConv()?.meta.cwd ?? runtime.cwd,
			memory: () => runtime.options.modelMemory,
			admin: () => runtime.options.modelAdmin,
		}),
		getLang: () => runtime.options.getLang?.() ?? "zh",
	});

	const settings = createSettingsHandlers({
		settings: () => runtime.options.settingsFrame?.(),
		transport: runtime.options.transport,
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.flush({ forceFull: false });
		},
		releasePendingApprovals: (reason) => runtime.options.releasePendingApprovals?.(reason) ?? 0,
	});

	const commands = createCommandHandlers({
		slash: () => runtime.options.slashCommands?.(),
		cwd: () => runtime.options.commandCwd?.() ?? runtime.options.cwd,
		transport: runtime.options.transport,
		commandsPathOf: (root) => runtime.options.commandsPathOf?.(root) ?? `${root}/.pi/commands.json`,
	});

	const background = createBackgroundHandlers({
		background: () => runtime.options.background?.(),
		...(runtime.options.bashKills ? { bashKills: runtime.options.bashKills } : {}),
		emit: (msg) => {
			if (!runtime.options.transport.isClosed()) runtime.options.transport.send(msg);
		},
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.request();
		},
		deliverNote: (conversationId, text, structured) => runtime.noteConversation(conversationId, text, structured),
		activeConversationId: () => runtime.activeConversationId(),
	});

	const scm = createScmHandlers({
		scm: () => runtime.options.scmCommitMessage?.(),
		transport: runtime.options.transport,
		cwd: () => runtime.registry.activeConv()?.meta.cwd ?? runtime.cwd,
	});

	const onSubagentDismissed = (conv: Conversation): void => {
		const dataDir = runtime.options.stateStore?.()?.dataDir;
		if (!dataDir) return;
		try {
			const now = runtime.options.clock.now();
			getSubagentLedger(dataDir).upsert({
				runId: conv.id,
				parentRunId: conv.meta.parentId ?? "",
				cwd: conv.meta.cwd,
				type: conv.meta.kind ?? "subagent",
				title: conv.meta.title,
				prompt: "",
				state: "dismissed",
				createdAt: conv.meta.createdAt,
				finishedAt: now,
				updatedAt: now,
				bootId: "",
				persisted: !conv.ephemeral,
				...(conv.meta.sessionFile ? { sessionFile: conv.meta.sessionFile } : {}),
			});
		} catch {}
	};

	const conversations = createConversationStateHandlers({
		clientId: runtime.options.clientId,
		registry: runtime.registry,
		transport: runtime.options.transport,
		drafts: runtime.drafts,
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.request();
		},

		resendSessionRows: () => {
			if (!runtime.isDisposed()) runtime.optionalFrames()?.resendSessionRows?.();
		},
		closeSession: (convId) => runtime.options.sessions?.close(convId),
		onSubagentDismissed,
		removeQueued: (kind, text, index, id, conversationId?: string) =>
			conversationId
				? runtime.removeQueued(kind, text, index, id, conversationId)
				: runtime.removeQueued(kind, text, index, id),
		sessionOf: (convId) => queueSessionOf(runtime.options.sessions?.get(convId)?.session),
		sessionIdOf: (convId) => runtime.options.sessions?.get(convId)?.sessionId,
	});

	const worktrees = createWorktreeHandlers({
		worktree: () => runtime.options.worktree?.(),

		workspace: () => surface.workspace(),
		cwd: () => runtime.registry.activeConv()?.meta.cwd ?? runtime.cwd,
		currentInfo: () => runtime.currentWorktreeInfo(),
		publish: (info) => {
			runtime.setWorktreeInfo(info);
			if (!runtime.isDisposed()) runtime.publisher.request();
		},
		transport: runtime.options.transport,
		getLang: () => runtime.options.getLang?.() ?? "zh",
	});

	const pluginHandlers = createPluginsHandlers({
		plugins: () => runtime.options.plugins?.(),
		pushSettings: () => {
			if (!runtime.isDisposed()) runtime.optionalFrames()?.pushSettings();
		},
	});

	const filesHandlers = createFilesHandlers({
		files: () => runtime.options.files?.(),
		workspace: () => surface.workspace(),
	});

	const displacePrevious = (conversation: Conversation): void => {
		if (runtime.options.sessions) surface.entity().displace(conversation);
	};

	async function vacateActive(id: string): Promise<boolean> {
		if (runtime.registry.activeId() !== id) return true;
		const sessions = runtime.options.sessions;

		const started = (conv: Conversation): boolean => {
			if (conv.phase === "running") return true;
			const messages = sessions?.get(conv.id)?.session.messages;
			return Array.isArray(messages) && messages.length > 0;
		};
		const targetCwd = runtime.registry.get(id)?.meta.cwd;
		const others = runtime.registry.list().filter((conv) => conv.id !== id);

		const other =
			others.find(started) ??
			others.find(
				(conv) =>
					(conv.meta.kind === "user" || conv.meta.kind === "bot") &&
					(!targetCwd || normalizePathKey(conv.meta.cwd) === normalizePathKey(targetCwd)),
			);
		if (other) await switchTo?.(other.id);
		else await newBlankChat?.();
		return runtime.registry.activeId() !== id;
	}

	const conversationDispatch = createConversationDispatchHandlers({
		registry: runtime.registry,
		transport: runtime.options.transport,
		persistSessionTitle: runtime.options.persistSessionTitle,
		refreshSessionsFor: (cwd) => runtime.optionalFrames()?.refreshSessionsFor?.(cwd),
		cwd: () => runtime.cwd,
		...(runtime.options.viewOf ? { viewOf: runtime.options.viewOf } : {}),
		onActivated: (id) => runtime.publisher.switchConversation(id),

		followActiveProject: () => surface.followActiveProject(),
		requestSnapshot: () => runtime.publisher.request(),
		pushConversations: () => runtime.pushConversations(),
		vacateActive,

		displacePrevious,
		now: () => runtime.options.clock.now(),
		...(runtime.options.isAllowedPath ? { isAllowedPath: runtime.options.isAllowedPath } : {}),
		closeSession: (id) => runtime.options.sessions?.close(id),
		onSubagentDismissed,
		sessionIdOf: (convId) => runtime.options.sessions?.get(convId)?.sessionId,
		terminalManagerFor: (id) => runtime.options.terminalManagerFor?.(id ?? runtime.registry.activeId()),
		abortActive: async () => {
			const conv = runtime.registry.activeConv();
			const opened = conv ? runtime.options.sessions?.get(conv.id) : undefined;
			await opened?.session.abort?.();
		},
	});

	switchTo = (id) => conversationDispatch.switchConversation(id);

	const models = createModelSwitchers({
		clientId: runtime.options.clientId,

		cwd: (conversationId?: string) =>
			(conversationId ? runtime.registry.get(conversationId)?.meta.cwd : runtime.registry.activeConv()?.meta.cwd) ??
			runtime.cwd,
		transport: runtime.options.transport,
		modelAdmin: runtime.options.modelAdmin,
		modelMemory: runtime.options.modelMemory,
		resolveModel: runtime.options.resolveModel,
		sessionOf: (conversationId?: string) => {
			const conv = conversationId ? runtime.registry.get(conversationId) : runtime.registry.activeConv();
			return conv ? runtime.options.sessions?.get(conv.id)?.session : undefined;
		},
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.flush({ forceFull: false });
		},
		pushDefaultModel: () => {
			if (!runtime.isDisposed()) runtime.optionalFrames()?.pushDefaultModel();
		},
		onSessionModelChanged: (conversationId?: string) => {
			const conv = conversationId ? runtime.registry.get(conversationId) : runtime.registry.activeConv();
			if (!conv) return;
			runtime.options.onSessionModelChanged?.(conv.id);
			if (conversationId) runtime.publisher.request();
		},
	});

	const turnEdits = createTurnsEditHandlers({
		registry: runtime.registry,
		transport: runtime.options.transport,
		clock: runtime.options.clock,

		editorOf: (id) => {
			const sessions = runtime.options.sessions;
			if (!sessions) throw new CoreEngineNotReadyError("turnEdits.editorOf");
			const opened = sessions.get(id);
			return opened ? createSessionEditor(opened.session as unknown as EditSessionHost) : undefined;
		},

		reask: async (conv, text, attachments) => {
			const opened = runtime.options.sessions?.get(conv.id);
			if (!opened) throw new CoreEngineNotReadyError("turnEdits.reask");
			const prepared = await promptEntry.prepareUserTurn(text, attachments, conv);

			const receipt = await runtime.turns.deliver(conv, opened.session, prepared, { park: runtime.parkTurn });
			if (receipt.state === "missed") throw new TurnRejectedError(conv.id, receipt.error ?? "resend rejected");
		},
		whenIdle: (id) => runtime.turns.whenIdle(id),
		flushSnapshot: () => void runtime.publisher.flush({ forceFull: false }),
		afterReload: () => runtime.rebindFrames().pushSessions(),
		sessionsChanged: () => runtime.rebindFrames().pushSessions(),
		restoreModel: async (id, model) => {
			const opened = runtime.options.sessions?.get(id);
			if (opened) await opened.session.setModel?.(model);
			runtime.options.onSessionModelChanged?.(id);
		},

		...(runtime.options.cancelDiscardedSchedules
			? {
					cancelDiscarded: (input: CancelDiscardedInput) => runtime.options.cancelDiscardedSchedules!(input),
				}
			: {}),
	});

	const goals = createGoalHandlersFor({
		options: runtime.options,
		registry: runtime.registry,
		openConversation: () => runtime.createConversation().id,
		feed: async (promptText) => {
			await runtime.feedTurn(promptText);
		},
		flushSnapshot: () => runtime.publisher.request(),
	});

	const promptEntry = createPromptEntry({
		clientId: runtime.options.clientId,
		currentCwd: () => runtime.cwd,
		registry: runtime.registry,
		isDisposed: () => runtime.isDisposed(),
		...(runtime.options.sessions ? { sessions: runtime.options.sessions } : {}),
		transport: runtime.options.transport,
		publisher: runtime.publisher,
		pushConversations: () => runtime.pushConversations(),
		markPrompted: (conversationId) => surface.conversations().markPrompted(conversationId),
		feedTurn: (text, queue, target) => runtime.feedTurn(text, queue, target),
		drainParked: (conversationId) => runtime.drainParkedPrompts(conversationId),
		createConversation: (init) => runtime.createConversation(init),
		workspace: () => surface.workspace(),
		setModel: (modelId) => models.setModel(modelId),
		setThinking: (level) => models.setThinking(level),
		setPlanMode: (enabled) => goals.setPlanMode(enabled),

		planModeOf: () => {
			const conv = runtime.registry.activeConv();
			return conv ? runtime.options.viewOf?.(conv)?.planMode === true : false;
		},
		refreshSessions: async () => {
			if (!runtime.isDisposed()) await runtime.optionalFrames()?.refreshSessions();
		},
		...(runtime.options.slashCommands ? { slash: () => runtime.options.slashCommands?.() } : {}),
		...(runtime.options.attachments ? { attachments: () => runtime.options.attachments?.() } : {}),

		clientSettings: () =>
			runtime.options.stateStore?.()?.getSettingsSnapshot(runtime.options.clientId) ?? ({} as never),
		getLang: () => runtime.options.getLang?.() ?? "zh",
		checkParallelWork: (conv) => runtime.options.checkParallelWork?.(conv),
		restoreTrashedSession: async (sessionFile: string) => {
			const dataDir = runtime.options.stateStore?.()?.dataDir;
			if (!dataDir) return;
			const store = getSessionTrash(dataDir);
			await store.ready();
			if (await store.restore(sessionFile)) {
				await frames().refreshSessions();
				await pushTrashedSessions(() => runtime.options.transport, dataDir);
			}
		},
		dispatchDelegate: (text) =>
			dispatchToDelegate(
				{
					registry: runtime.registry,
					sessions: runtime.options.sessions,
					turns: runtime.turns,
					chatModes: runtime.options.chatModes,
					publisher: runtime.publisher,
					transport: runtime.options.transport,
					getLang: () => runtime.options.getLang?.() ?? "zh",
					openChildConversation: (init) => runtime.openChildConversation(init),
				},
				text,
			),
	});

	const nativeCli = createNativeCliHandlersFor(runtime);

	const botChat = createBotChatHandlersFor(runtime);

	const toolInfo = createToolInfoHandlersFor(runtime);

	const presets = createPresetHandlers(runtime);

	const quickAsk = createQuickAskHandlersFor(runtime);

	const engineExtras = createEngineExtrasHandlersFor(runtime);

	const bridge = createUiBridgeHandlersFor(runtime);

	const compacted = createCompactedMessagesHandlers({
		registry: runtime.registry,
		managerOf: (id) => {
			const session = runtime.options.sessions?.get(id)?.session as { sessionManager?: SessionManagerLike } | undefined;
			return session?.sessionManager;
		},

		seqOf: (id) => sessionMessageSeqOf(runtime.options.sessions?.get(id)?.session),
		emit: (msg) => runtime.options.transport.send(msg),
	});

	const persist = createPersistConversationHandlers({
		registry: runtime.registry,
		sessionOf: (id) => runtime.options.sessions?.get(id)?.session,

		sessionBaseDirOf: (conv) => resolveWorkspaceSessionDir(runtime.options.stateStore?.()?.dataDir, conv.meta.cwd),
		sessionPersist: { isPersisted: isPersistedSession, persist: persistSessionFile },
		pushConversations: () => runtime.pushConversations(),
		pushProjects: () => runtime.rebindFrames().pushProjects(),
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.request();
		},
		notice: (level, text, textEn) => {
			if (runtime.options.transport.isClosed()) return;
			runtime.options.transport.send({ type: "notice", level, text, textEn });
		},
	});

	const sessionDeleteBase = {
		registry: runtime.registry,
		transport: () => runtime.options.transport,
		historyState: () => runtime.historyState(),

		historyScanFor: (cwd?: string) => runtime.historyScanFor(cwd),
		historyExtraRootsFor: (cwd?: string) => runtime.historyExtraRootsFor(cwd),
		createBlankConversation: () => {
			runtime.createConversation();
			runtime.pushConversations();
			runtime.publisher.flush({ forceFull: true });
		},
		now: () => runtime.options.clock.now(),
		...(runtime.options.sessions ? { closeSession: (id: string) => runtime.options.sessions?.close(id as never) } : {}),
		...(runtime.options.isAllowedPath ? { isAllowedPath: runtime.options.isAllowedPath } : {}),
		refreshSessions: async (cwd?: string) => {
			const f = runtime.optionalFrames();
			await (cwd && f?.refreshSessionsFor ? f.refreshSessionsFor(cwd) : f?.refreshSessions());
		},
		pruneSessionCache: (target: string) => {
			runtime.optionalFrames()?.pruneSessionCache?.(target);
		},
		forgetTranscriptHealth: (path: string) => {
			TranscriptHealthStore.open(runtime.options.stateStore?.()?.dataDir)?.forget(path);
		},
		isBackgroundActive: (conv: Conversation) => isConvBackgroundActive(runtime.options.retainEvidence, conv),
		...(runtime.options.stateStore
			? { clearPinnedSession: (t: string) => runtime.options.stateStore?.()?.clearPinnedSession?.(t) }
			: {}),
		dataDir: runtime.options.stateStore?.()?.dataDir,
	};
	const handlers: DispatchHandlers = {
		cwd: runtime.cwd,
		workspaceRoots: runtime.roots,
		activeConversationId: () => runtime.activeConversationId(),

		findLocalConversation: (key: { engine: string; id: string }) => {
			const facts = surface.conversations().facts();
			const hit = facts.find((f) => f.sessionId === key.id || f.id === key.id || f.sessionFile === key.id);
			if (!hit) return undefined;
			return {
				convId: hit.id,
				...(hit.sessionFile ? { sessionFile: hit.sessionFile } : {}),
				...(hit.cwd ? { cwd: hit.cwd } : {}),
			};
		},
		flushSnapshot: (forceFull?: boolean) => {
			if (runtime.isDisposed()) return;
			runtime.publisher.flush({ forceFull });
		},

		respondWithSnapshot: (send, options?: { since?: number; force?: boolean }) => {
			if (runtime.isDisposed()) return;

			runtime.publisher.flush({
				forceFull: options?.force ?? options?.since === undefined,
				...(options?.since !== undefined ? { since: options.since } : {}),
				sink: send,
			});
		},
		getLang: () => runtime.options.getLang?.() ?? "zh",
		emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => {
			if (runtime.isDisposed()) return;
			runtime.options.transport.send({ type: "notice", level, text, ...(textEn ? { textEn } : {}) });
		},
		newChat: async (...args: Parameters<DispatchSession["newChat"]>) => {
			if (runtime.isDisposed()) return false;
			if (!runtime.cwd) {
				runtime.options.transport.send({
					type: "notice",
					level: "error",
					text: "请先打开一个项目再新建对话。",
					textEn: "Please open a project before starting a new conversation.",
				});
				return false;
			}
			const [, ephemeral, onReady, , botId] = args;
			let botName: string | undefined;
			if (botId) {
				try {
					botName = (await runtime.options.bots?.()?.resolve(botId))?.name;
				} catch {}
			}

			const previous = runtime.registry.activeConv();
			const conv = promptEntry.startNewChat(botId, ephemeral !== true, botName);
			if (!conv) return false;
			if (previous && previous.id !== conv.id) displacePrevious(previous);

			if (runtime.options.sessions) {
				void runtime.options.sessions.ensure(conv).catch((err) => {
					console.error("[newChat session.ensure error]", err);
				});
			}
			promptEntry.publishNewChat(true);
			onReady?.(conv.id);
			return true;
		},
		prompt: (text: string, attachments?: PromptAttachment[], queue?: boolean) =>
			promptEntry.submit(text, attachments, queue),
		submitPrompt: (req: {
			text: string;
			attachments?: PromptAttachment[];
			queue?: boolean;
			interrupt?: boolean;
			clientId?: string;
			controllerId?: string;
		}) => promptEntry.submit(req.text, req.attachments, req.queue, req.clientId, req.controllerId),
		submitPromptToConversation: (
			conversationId: string,
			req: {
				text: string;
				attachments?: PromptAttachment[];
				queue?: boolean;
				interrupt?: boolean;
				clientId?: string;
				controllerId?: string;
				shared?: boolean;
				emit?: (msg: ServerMessage) => void;
			},
		) => {
			const conv = runtime.registry.get(conversationId);
			if (!conv) return Promise.reject(new Error(`未知对话：${conversationId}`));
			return promptEntry.submitTo(conv, req.text, req.attachments, req.queue, {
				...(req.clientId ? { clientId: req.clientId } : {}),
				...(req.controllerId ? { controllerId: req.controllerId } : {}),
				...(req.shared ? { shared: req.shared } : {}),
				...(req.emit ? { emit: req.emit } : {}),
			});
		},
		resolveToolApproval: (id, decision, editedParams, reason, scope) =>
			runtime.options.resolveToolApproval?.(id, decision, editedParams, reason, scope) ?? false,
		resolveQuestion: (id, answers, cancelled, cancelReason) =>
			runtime.options.resolveQuestion?.(id, answers, cancelled, cancelReason) ?? false,
		answerQuestion: async (id, answers, cancelled, cancelReason) => {
			await runtime.options.answerQuestion?.(id, answers, cancelled, cancelReason);
		},
		pushSettings: () => frames().pushSettings(),
		pushDefaultModel: () => frames().pushDefaultModel(),

		refreshSessions: (requestId?: string) => frames().refreshSessions(requestId),
		pushProjects: () => frames().pushProjects(),
		listModels: () => frames().listModels(),
		...providerHandlers,
		...settings,
		...commands,
		...filesHandlers,
		...worktrees,
		...surface.sandbox(),
		...conversations,
		...background,
		...scm,
		...pluginHandlers,
		...turnEdits,
		reaskFromTool: (toolCallId: string, text: string, attachments?: PromptAttachment[], conversationId?: string) =>
			turnEdits.reaskFromTool(toolCallId, text, attachments, conversationId),
		...goals,
		...nativeCli,
		...botChat,
		...toolInfo,
		...presets,
		...quickAsk,
		...engineExtras,
		resolveDialog: (id, value) => bridge.resolveDialog(id, value),
		handleTuiOverlayInput: (id, data) => bridge.handleTuiOverlayInput(id, data),
		handleTuiOverlayResize: (id, cols, rows) => bridge.handleTuiOverlayResize(id, cols, rows),
		handleTuiOverlayCancel: (id) => bridge.handleTuiOverlayCancel(id),
		installPiAgent: () => bridge.installPiAgent(),
		pageCall: (req, signal, conversationId) => bridge.pageCall(req, signal, conversationId),
		resolvePageCall: (id, ok, result, error) => bridge.resolvePageCall(id, ok, result, error),
		resolvePhoneCall: (id, ok, result, error) => bridge.resolvePhoneCall(id, ok, result, error),
		phoneCall: (req, signal, conversationId) => bridge.phoneCall(req, signal, conversationId),
		...compacted,
		...persist,
		...createExtraHandlers(runtime, frames),
		...createTerminalHandlers(),

		switchSession: (path: string, sessionId?: string, independent?: boolean, cwd?: string) =>
			surface.entity().switchSession(path, sessionId, independent, cwd),
		pinSession: (path: string, pinned: boolean) => surface.pins().pinSession(path, pinned),
		setConversationPinned: (id: string, pinned: boolean) => surface.pins().setConversationPinned(id, pinned),
		forkSession: (messageId: string, position?: "before" | "at", conversationId?: string) =>
			surface.forks().forkSession(messageId, position, conversationId),
		rollbackSession: (messageId: string, conversationId?: string) =>
			surface.rollbacks().rollbackSession(messageId, conversationId),

		getSessionTree: (conversationId?: string, filter?: SessionTreeFilter) =>
			surface.trees().getSessionTree(conversationId, filter),
		navigateSessionTree: (input: {
			entryId: string;
			conversationId?: string;
			summarize?: boolean;
			customInstructions?: string;
			label?: string;
			filter?: SessionTreeFilter;
		}) => surface.trees().navigateSessionTree(input),

		pushSessionsForCwd: (targetCwd: string, requestId?: string) =>
			frames().refreshSessionsFor?.(targetCwd, requestId) ?? Promise.resolve(),
		setModel: (modelId: string, options?: { remember?: boolean; conversationId?: string }) =>
			models.setModel(modelId, options),
		setDefaultModel: (modelId: string) => models.setDefaultModel(modelId),
		clearDefaultModel: () => models.clearDefaultModel(),
		setThinking: (level: string, conversationId?: string) => models.setThinking(level, conversationId),
		setApprovalPolicy: (partial: { conversationId?: string; allowAll?: boolean; categories?: string[] }) =>
			applyConversationApprovalPolicy(runtime, partial),
		deleteSession: (path: string) =>
			deleteSession(
				{
					...sessionDeleteBase,
					switchSessionTo: (t) => surface.entity().switchSession(t),
				},
				path,
			),
		trashSession: async (path: string, provenance?: string) => {
			await trashSession(sessionDeleteBase, path, provenance ? { provenance } : undefined);
		},
		restoreSession: async (path: string) => {
			await restoreSession(sessionDeleteBase, path);
		},
		purgeTrashedSession: (path: string) =>
			purgeTrashedSession(
				{
					...sessionDeleteBase,
					switchSessionTo: (t) => surface.entity().switchSession(t),
				},
				path,
			),
		// #1297：插件宿主（host.sessions.trash.*）与 wire 路径共用同一套副作用，见 SessionTrashOpsPort。
		pluginSessionTrashOps: (): SessionTrashOpsPort => {
			const holderOf = (path: string): Conversation | undefined => {
				const key = normalizePathKey(path);
				return runtime.registry.list().find((conv) => {
					const file = conv.meta.sessionFile;
					return file !== undefined && normalizePathKey(file) === key;
				});
			};
			return {
				allows: (path: string) => canDeleteSessionPath(path, sessionDeleteBase.isAllowedPath),
				holds: (path: string) => Boolean(holderOf(path)),
				isRunning: (path: string) => {
					const holder = holderOf(path);
					return holder ? isRunningSessionHolder(sessionDeleteBase, holder) : false;
				},
				trash: (path, opts) => trashSession(sessionDeleteBase, path, { ...opts, silent: true }),
				restore: (path) => restoreSession(sessionDeleteBase, path),
				purge: async (path) => {
					await purgeTrashedSession(
						{
							...sessionDeleteBase,
							switchSessionTo: (t) => surface.entity().switchSession(t),
						},
						path,
					);
					return { ok: true };
				},
			};
		},
		listTrashedSessions: () => pushTrashedSessions(() => runtime.options.transport, sessionDeleteBase.dataDir),
		deleteProjectSessions: (path: string) => deleteProjectSessions({ ...sessionDeleteBase }, path),
		detachSubagent: (input: DetachSubagentInput | string) =>
			detachSubagent(
				{
					registry: runtime.registry,
					...(runtime.options.sessions ? { sessions: runtime.options.sessions } : {}),
					transport: () => runtime.options.transport,
					dataDir: () => runtime.options.stateStore?.()?.dataDir,
					now: () => runtime.options.clock.now(),
					isBackgroundActive: (conv) => isConvBackgroundActive(runtime.options.retainEvidence, conv),
					flushSnapshot: () => {
						if (!runtime.isDisposed()) runtime.publisher.flush({ forceFull: false });
					},
					refreshSessions: async (cwd) => {
						const f = runtime.optionalFrames();
						await (cwd && f?.refreshSessionsFor ? f.refreshSessionsFor(cwd) : f?.refreshSessions());
					},
					pushConversations: () => {
						if (!runtime.isDisposed()) runtime.pushConversations();
					},
				},
				input,
			),

		...conversationDispatch,
	};

	newBlankChat = createBlankChatOp(runtime, promptEntry, displacePrevious);

	return {
		handlers,

		dispose: () => bridge.dispose(),
	};
}
