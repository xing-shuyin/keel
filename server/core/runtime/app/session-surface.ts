import type { ClientId, ConversationId, SessionFile } from "../contracts/ids.js";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import type { ForkEvidencePort } from "../contracts/fork.js";
import type { MessageEditSession } from "../contracts/turns.js";
import type { WorkspacePort } from "../contracts/files.js";
import type { SandboxPort } from "../contracts/sandbox.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { WorkspaceHostPort } from "../contracts/workspace.js";
import type { Conversation, ConversationKind, ConversationRegistry } from "../kernel/conversation/index.js";
import { isDraftEphemeral } from "../kernel/conversation/index.js";
import { createSessionEditor, type EditSessionHost } from "../adapters/sdk/session-edits.js";
import { isUnattendedClientId } from "../client-id-utils.js";
import { createBranchFile } from "../adapters/sdk/session-opener.js";
import type { ConversationFrameFact } from "../domains/history/frame.js";
import type { ServerMessage } from "../../../../shared/protocol.js";
import {
	ConversationPinIndex,
	createSessionEntityHandlers,
	type DisplaceRetainFacts,
	createSessionForks,
	createSessionPins,
	createSessionRollbacks,
	createSessionTreeHandlers,
	mergePinState,
	type SessionEntityHandlers,
	type SessionForkHandlers,
	type SessionPinsHandlers,
	type SessionRollbackHandlers,
	type SessionTreeHandlers,
} from "../domains/sessions/index.js";
import { displacePrevious, rebindSession, type RebindFrames } from "../domains/sessions/rebind.js";
import { createRetainOnDisplace } from "../domains/sessions/retain.js";
import { createWorkspaceSwitcher } from "../domains/sessions/workspace.js";
import { findMostRecentSessionFileFast } from "../session-parser.js";
import { resolveWorkspaceSessionDir } from "../remote-workspace.js";
import { findSessionFileBySessionId, isInsideSessionsDir } from "../session-search.js";
import { piDefaultSessionDirForCwd, resolvePiSessionDir } from "../pi-session-dir.js";
import { findTurnBaseEntryId, resolveEntry, undeletedContextEntries } from "../domains/turns/entries.js";
import { createSandboxHandlers, type SandboxHandlers } from "../domains/sandbox/index.js";
import type { SessionRegistry } from "./session-registry.js";
import { openedMessageCount } from "./conversation-content.js";

export interface SessionSurfaceSessions {
	ensure(conversation: Conversation, options?: { cwd?: string }): Promise<unknown>;
	close(conversationId: ConversationId): void;
	sessionIdOf?(conversationId: ConversationId): string | undefined;
}

export interface SessionSurfaceOptions {
	clientId: ClientId;
	registry: ConversationRegistry<Conversation>;

	sessions?: SessionRegistry;

	store?: () => SettingsStorePort | undefined;

	workspaceHost?: () => WorkspaceHostPort | undefined;

	sandbox?: () => SandboxPort | undefined;

	evidence?: () => ForkEvidencePort | undefined;

	cwd(): string;
	roots(): readonly string[];
	setWorkspace(cwd: string, roots: readonly string[]): void;
	createConversation(
		init: Partial<{
			cwd: string;
			sessionFile: SessionFile;
			kind: ConversationKind;
			parentId: ConversationId;
			title: string;
		}>,
	): Conversation;

	frames: RebindFrames & { refreshSessionsFor?(cwd: string): Promise<void> };

	onActivated(conversationId: ConversationId): void;

	noteSessionFile?(file: string | undefined, cwd?: string): void;

	nativeCliOf?(
		conversationId: ConversationId,
	): import("../../../../shared/protocol.js").NativeCliConversation | undefined;

	restoreNativeCli?(conversation: Conversation, sessionFile: string): Promise<boolean>;

	isAllowedPath?(path: string): boolean;

	agentDir?: string;
	projectCwds?(): Iterable<string>;
	notice(level: "info" | "warning" | "error", text: string, textEn: string): void;

	emit?(msg: ServerMessage): void;

	findSessionOwner?: (
		sessionFile: string,
	) => { title: string; isStreaming: boolean; clientId: string; conversationId: string } | undefined;

	attachSharedConversation?(owner: {
		clientId: string;
		conversationId: string;
		title: string;
		isStreaming: boolean;
	}): Promise<boolean>;
	progress?(
		kind: "cwd" | "session",
		target: string,
		phase: "done" | "error",
		text: string,
		textEn: string,
		code?: string,
	): void;

	refreshFiles?(): void | Promise<void>;

	hasQuestionOf?(conversationId: ConversationId): boolean;

	isClosed(): boolean;

	retainEvidence?(conversation: Conversation): Partial<DisplaceRetainFacts>;

	turnInFlight?(conversationId: ConversationId): boolean;

	hasExternalSubagentChild?(id: string): boolean;
}

export interface SessionSurface {
	workspace(): WorkspacePort;

	entity(): SessionEntityHandlers;

	pins(): SessionPinsHandlers;

	forks(): SessionForkHandlers;

	rollbacks(): SessionRollbackHandlers;

	trees(): SessionTreeHandlers;

	conversations(): SessionConversations;

	sandbox(): SandboxHandlers;

	followActiveProject(): void;
}

export interface SessionConversations {
	push(): void;

	markPrompted(id: string): void;

	facts(): ConversationFrameFact[];

	isPinned(id: ConversationId): boolean;
}

export function createSessionSurface(options: SessionSurfaceOptions): SessionSurface {
	const registry = options.registry;

	const pinIndex = new ConversationPinIndex();

	const evidenceOf = (conv: Conversation): Partial<DisplaceRetainFacts> => {
		try {
			return options.retainEvidence?.(conv) ?? {};
		} catch {
			return {};
		}
	};
	const shouldRetainPrevious = createRetainOnDisplace(registry, {
		nativeCli: (conv) => options.nativeCliOf?.(conv.id) !== undefined,
		hasActiveSubagentRun: (conv) => evidenceOf(conv).hasActiveSubagentRun,
		hasPendingWake: (conv) => evidenceOf(conv).hasPendingWake,
		hasRunningBackgroundTask: (conv) => evidenceOf(conv).hasRunningBackgroundTask,
		openTerminals: (conv) => evidenceOf(conv).openTerminals,
		reviewing: (conv) => evidenceOf(conv).reviewing,
		wizardRunning: (conv) => evidenceOf(conv).wizardRunning,
		promptInFlight: (conv) => evidenceOf(conv).promptInFlight ?? options.turnInFlight?.(conv.id),
		streaming: (conv) => evidenceOf(conv).streaming,
		started: (conv) =>
			pinIndex.stateOf(conv.id)?.prompted === true ||
			(options.sessions?.get(conv.id)?.session.messages?.length ?? 0) > 0,
		keepsFinished: () => options.store?.()?.getSettingsSnapshot(options.clientId).retainFinishedConversations === true,
		pinned: (conv) => pinIndex.isPinned(conv.id),

		promptedSinceActive: (conv) => pinIndex.stateOf(conv.id)?.prompted === true,
	});
	const markPrompted = (id: ConversationId): void => pinIndex.markPrompted(id);

	const inFlightOf = (conv: Conversation): boolean =>
		evidenceOf(conv).promptInFlight ?? options.turnInFlight?.(conv.id) === true;

	const editorOf = (conversationId: ConversationId): MessageEditSession | undefined => {
		const opened = options.sessions?.get(conversationId);
		return opened ? createSessionEditor(opened.session as unknown as EditSessionHost) : undefined;
	};
	const entryIdOf = (editor: MessageEditSession, messageId: string): string | undefined =>
		resolveEntry(undeletedContextEntries(editor.contextEntries()), editor.uiIds(), messageId)?.id;
	const baseEntryIdOf = (editor: MessageEditSession, entryId: string): string | null =>
		findTurnBaseEntryId((id) => editor.entry(id), entryId);

	const facts = (list: readonly Conversation[]): ConversationFrameFact[] =>
		list.map((conv) => {
			const opened = options.sessions?.get(conv.id);
			const session = opened?.session;
			const thinkingLevel = typeof session?.thinkingLevel === "string" ? session.thinkingLevel : undefined;

			const nativeCli = options.nativeCliOf?.(conv.id);
			const messageCount = openedMessageCount(options.sessions, conv.id);
			return {
				id: conv.id,
				title: conv.meta.title,
				cwd: conv.meta.cwd,
				kind: conv.meta.kind,
				messageCount,
				isStreaming: session?.isStreaming === true || conv.phase === "running",

				updatedAt: conv.meta.lastEditedAt,
				...(options.hasQuestionOf?.(conv.id) ? { hasQuestion: true } : {}),

				...(isDraftEphemeral(conv.meta.kind, conv.ephemeral) || (conv.meta.kind === "subagent" && conv.ephemeral)
					? { isEphemeral: true }
					: {}),
				...(nativeCli ? { nativeCli } : {}),
				...(conv.meta.channel ? { channel: conv.meta.channel } : {}),
				...(conv.meta.parentId ? { parentId: conv.meta.parentId } : {}),

				...(conv.meta.kind === "child" && conv.meta.parentId ? { subagentChild: true } : {}),

				...(options.hasExternalSubagentChild?.(conv.id) ? { externalSubagentParent: true } : {}),
				...(opened?.sessionId ? { sessionId: opened.sessionId } : {}),
				...(conv.meta.sessionFile ? { sessionFile: conv.meta.sessionFile } : {}),
				...(conv.meta.botId ? { botId: conv.meta.botId } : {}),
				...(conv.meta.botName ? { botName: conv.meta.botName } : {}),
				...(thinkingLevel ? { thinkingLevel } : {}),
			};
		});

	const stateOf = (conversationId: string): ReturnType<typeof mergePinState> => {
		const conv = registry.get(conversationId);
		const store = options.store?.();
		const file = conv?.meta.sessionFile;
		const stored = store && conv && file ? store.isSessionPinned(conv.meta.cwd, file) : false;
		return mergePinState(pinIndex.stateOf(conversationId), stored);
	};

	const pushConversations = (): void => {
		const list = registry.list();

		pinIndex.retain(new Set(list.map((conv) => conv.id)));

		if (options.isClosed()) return;
		options.frames.resendSessionRows?.();
	};
	const sessionsOf = (): SessionSurfaceSessions => {
		const sessions = options.sessions;
		if (!sessions) throw new CoreEngineNotReadyError("sessions");
		return {
			ensure: (conversation, init) => sessions.ensure(conversation, init),
			close: (id) => sessions.close(id),
			sessionIdOf: (id) => sessions.get(id)?.sessionId,
		};
	};
	const rebindCtx = () => ({
		registry,
		sessions: sessionsOf(),
		frames: options.frames,
		createConversation: (init: { cwd: string; sessionFile?: SessionFile }) => options.createConversation(init),
		onActivated: options.onActivated,
		shouldRetainPrevious,
		markPrompted,
		notice: options.notice,
		inFlight: inFlightOf,
		...(options.restoreNativeCli ? { restoreNativeCli: options.restoreNativeCli } : {}),
	});
	const rebind = async (request: Parameters<typeof rebindSession>[1]) => {
		const store = options.store?.();
		const baseCtx = rebindCtx();
		return rebindSession(
			{
				...baseCtx,
				onActivated: (id) => {
					options.setWorkspace(
						request.cwd,
						store ? store.getWorkspaceRoots(options.clientId, request.cwd) : options.roots(),
					);
					if (request.sessionFile) options.noteSessionFile?.(request.sessionFile, request.cwd);
					baseCtx.onActivated(id);
				},
			},
			request,
		);
	};

	let workspace: WorkspacePort | undefined;
	let entity: SessionEntityHandlers | undefined;
	let pins: SessionPinsHandlers | undefined;
	let forks: SessionForkHandlers | undefined;
	let rollbacks: SessionRollbackHandlers | undefined;
	let trees: SessionTreeHandlers | undefined;
	let sandbox: SandboxHandlers | undefined;

	const switcher = (): WorkspacePort => {
		if (workspace) return workspace;
		const store = options.store?.();

		if (!store || !options.sessions) throw new CoreEngineNotReadyError("workspace");
		const host = options.workspaceHost?.();
		workspace = createWorkspaceSwitcher({
			registry,
			sessions: sessionsOf(),
			frames: options.frames,
			createConversation: (init) => options.createConversation(init),
			onActivated: options.onActivated,
			cwd: options.cwd,
			roots: options.roots,
			setWorkspace: options.setWorkspace,
			store: {
				getRoots: (cwd) => store.getWorkspaceRoots(options.clientId, cwd),
				saveRoots: (cwd, roots) => {
					store.saveWorkspaceRoots(options.clientId, cwd, [...(roots ?? [])]);
					return store.getWorkspaceRoots(options.clientId, cwd);
				},
			},
			...(host ? { host } : {}),
			shouldRetainPrevious,
			markPrompted,

			openRecentSession: () =>
				!isUnattendedClientId(options.clientId) &&
				store.getSettingsSnapshot(options.clientId).openRecentSessionOnProjectSwitch === true,

			mostRecentSession: (cwd) => {
				const target = cwd || options.cwd();
				if (target.startsWith("ssh://")) {
					return findMostRecentSessionFileFast(resolveWorkspaceSessionDir(store.dataDir, target), target);
				}
				const dir = resolvePiSessionDir(target) ?? piDefaultSessionDirForCwd(target, options.agentDir || undefined);
				return findMostRecentSessionFileFast(dir, target);
			},
			...(options.findSessionOwner ? { sessionOwner: options.findSessionOwner } : {}),
			notice: options.notice,
			...(options.progress ? { progress: options.progress } : {}),
			...(options.refreshFiles ? { refreshFiles: options.refreshFiles } : {}),
		});
		return workspace;
	};

	const followActiveProjectNow = (): void => {
		const conv = registry.activeConv();
		const next = conv?.meta.cwd;
		if (!next || next === options.cwd()) return;
		const store = options.store?.();
		const roots = store ? store.getWorkspaceRoots(options.clientId, next) : options.roots();
		options.setWorkspace(next, roots);
		void Promise.resolve(options.workspaceHost?.()?.onChanged?.(next, roots)).catch(() => undefined);
		void options.frames.pushProjects?.();
		void options.frames.refreshSessionsFor?.(next);
		void options.refreshFiles?.();
	};

	return {
		workspace: () => switcher(),

		entity: () =>
			(entity ??= createSessionEntityHandlers({
				registry,
				rebind,
				followActiveProject: followActiveProjectNow,
				markPrompted,
				displace: (conversation) =>
					void displacePrevious(
						{
							registry,
							sessions: sessionsOf(),
							shouldRetainPrevious,
							notice: options.notice,
							inFlight: inFlightOf,
						},
						conversation,
					),
				frames: options.frames,
				...(options.isAllowedPath ? { isAllowedPath: options.isAllowedPath } : {}),
				resolveSessionPathById: async (sessionId) => {
					const agentDir = options.agentDir || options.cwd();
					const cwds = options.projectCwds?.() ?? [];
					const file = await findSessionFileBySessionId(sessionId, agentDir, cwds);
					if (!file || !isInsideSessionsDir(agentDir, file, cwds)) return undefined;
					if (options.isAllowedPath && !options.isAllowedPath(file)) return undefined;
					return file;
				},
				openSessionIdOf: (conversationId) => options.sessions?.get(conversationId)?.sessionId,
				...(options.noteSessionFile ? { noteSessionFile: options.noteSessionFile } : {}),
				notice: options.notice,
				...(options.findSessionOwner ? { findSessionOwner: options.findSessionOwner } : {}),
				...(options.attachSharedConversation ? { attachSharedConversation: options.attachSharedConversation } : {}),
				syncWorkspaceTo: (targetCwd: string) => {
					if (targetCwd && targetCwd !== options.cwd() && workspace) {
						void workspace.setCwd(targetCwd).catch(() => undefined);
					}
				},
				...(options.progress ? { progress: options.progress } : {}),
			})),

		pins: () =>
			(pins ??= createSessionPins({
				registry,
				store: options.store,
				frames: options.frames,
				cwd: options.cwd,
				notice: options.notice,
				pins: pinIndex,
				pushConversations,
				refreshSessionsFor: (cwd) => (options.isClosed() ? undefined : options.frames.refreshSessionsFor?.(cwd)),
			})),

		forks: () =>
			(forks ??= createSessionForks({
				registry,
				rebind,
				...(options.sessions ? { editorOf } : {}),
				entryIdOf,
				baseEntryIdOf,

				createBranchFile,
				...(options.evidence ? { evidence: options.evidence } : {}),
				flushSnapshot: () => options.frames.flush(false),
				notice: options.notice,
			})),

		rollbacks: () =>
			(rollbacks ??= createSessionRollbacks({
				registry,
				...(options.sessions ? { editorOf } : {}),
				entryIdOf,

				afterReload: pushConversations,
				flushSnapshot: () => options.frames.flush(false),
				notice: options.notice,
			})),

		trees: () =>
			(trees ??= createSessionTreeHandlers({
				registry,
				...(options.sessions ? { editorOf } : {}),
				notice: options.notice,

				emit: (msg) => options.emit?.(msg),
				sessionsChanged: pushConversations,
				flushSnapshot: () => options.frames.flush(false),
			})),

		conversations: () => ({
			push: pushConversations,
			markPrompted,
			facts: () => facts(registry.list()),
			isPinned: (id) => stateOf(id).pinned,
		}),

		followActiveProject: followActiveProjectNow,

		sandbox: () =>
			(sandbox ??= createSandboxHandlers({
				sandbox: options.sandbox,
				workspace: () => switcher(),
				owners: () => ({
					facts: () => registry.list().map((conv) => ({ conversationId: conv.id, cwd: conv.meta.cwd })),
					activeId: () => registry.activeId() || undefined,
					move: async (conversationId, to) => {
						if (!registry.has(conversationId)) return;

						registry.activate(conversationId);
						await switcher().setCwd(to);
					},
				}),
				cwd: () => registry.activeConv()?.meta.cwd ?? options.cwd(),
			})),
	};
}
