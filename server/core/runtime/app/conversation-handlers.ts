import { resolve } from "node:path";
import type { TransportPort } from "../contracts/ports.js";
import type { SnapshotConversationView } from "../contracts/snapshot-view.js";
import type { Conversation, ConversationRegistry } from "../kernel/conversation/index.js";
import { dismissConversation, renameConversation, renameSession } from "../domains/sessions/index.js";
import { resolveConversationByRowId, subagentDescendantsOf } from "../domains/sessions/lookup.js";
import { buildProjectScriptsFrame } from "../project-scripts.js";
import { ownerCwdOf } from "../session-search.js";

export interface ConversationDispatchOptions {
	registry: ConversationRegistry<Conversation>;
	transport: TransportPort;

	cwd(): string;

	viewOf?(conversation: Conversation): SnapshotConversationView | undefined;

	persistSessionTitle?(
		sessionFile: string,
		title: string,
	): Promise<{ title: string } | void> | { title: string } | void;

	refreshSessionsFor?(cwd: string): Promise<void> | void;

	requestSnapshot(): void;

	pushConversations?(): void;

	vacateActive?(id: string): Promise<boolean>;

	displacePrevious?(conversation: Conversation): void;
	onActivated?(id: string): void;
	now(): number;
	isAllowedPath?(path: string): boolean;
	closeSession?(conversationId: string): void;
	onSubagentDismissed?(conversation: Conversation): void;

	sessionIdOf?(conversationId: string): string | undefined;
	terminalManagerFor?(conversationId: string | undefined): unknown;

	abortActive?(): Promise<void>;

	followActiveProject?(): void;
}

export interface ConversationDispatchHandlers {
	switchConversation(id: string): Promise<void>;
	getTerminalManager(conversationId?: string): unknown;
	getTerminalCwd(conversationId?: string): string;
	findTerminalManager(terminalId: string, conversationId?: string): unknown;
	listProjectScripts(cwd?: string): void;
	activeConversations(): number;
	pendingMessages(): number;
	getMessagesOfConversation(convId: string): unknown[] | undefined;
	renameSession(path: string, name: string): Promise<void>;
	renameConversation(id: string, name: string): Promise<void>;
	dismissConversation(id: string, withFinishedSubagents?: boolean): Promise<void>;
	abort(): Promise<void>;
}

export function emptyView(conv: Conversation): SnapshotConversationView {
	const queue = conv.queues.view(conv.parkedQueueItems());
	return {
		conversationId: conv.id,
		sessionId: conv.meta.sessionFile ?? conv.id,
		...(conv.meta.sessionFile ? { sessionFile: conv.meta.sessionFile } : {}),
		messages: [],
		streamingMessage: null,
		isStreaming: conv.phase === "running",
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		bot: conv.meta.botId ? { id: conv.meta.botId, name: conv.meta.botName ?? conv.meta.botId } : null,
		tools: [],
		steering: queue.steering,
		followUp: queue.followUp,
		queueEntries: queue.entries,
	};
}

export function createConversationDispatchHandlers(options: ConversationDispatchOptions): ConversationDispatchHandlers {
	const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
		if (options.transport.isClosed()) return;
		options.transport.send({ type: "notice", level, text, textEn });
	};

	const persistTitle = async (sessionFile: string, title: string): Promise<string | null> => {
		if (!options.persistSessionTitle) return title;
		try {
			const persisted = await options.persistSessionTitle(sessionFile, title);
			return persisted?.title || title;
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			notice("error", `重命名未保存：${reason}`, `Could not save the new conversation name: ${reason}`);
			return null;
		}
	};

	const refreshCwdSessions = async (targetCwd: string, warnOnFail: boolean): Promise<void> => {
		if (!targetCwd || !options.refreshSessionsFor) return;
		try {
			await options.refreshSessionsFor(targetCwd);
		} catch (error) {
			if (!warnOnFail) return;
			const reason = error instanceof Error ? error.message : String(error);
			notice(
				"warning",
				`标题已保存，但历史列表刷新失败：${reason}`,
				`The new name was saved, but refreshing the session list failed: ${reason}`,
			);
		}
	};

	const resolveSessionCwd = async (sessionFile: string, holder?: Conversation): Promise<string> => {
		if (holder?.meta.cwd) return holder.meta.cwd;

		return (await ownerCwdOf(sessionFile)) ?? options.cwd();
	};

	const transitionError = (target: string, text: string, textEn: string): void => {
		if (options.transport.isClosed()) return;
		options.transport.send({
			type: "transition_progress",
			kind: "conversation",
			target,
			phase: "error",
			progress: 100,
			text,
			textEn,
		});
	};
	return {
		async switchConversation(id: string): Promise<void> {
			if (!options.registry.has(id) && id && !/^c-\d+$/.test(id)) {
				const match = options.registry.list().find((conv) => conv.meta.sessionFile?.includes(id));
				if (match) id = match.id;
			}
			if (!options.registry.has(id)) {
				notice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
				transitionError(id, "该对话不存在或已关闭", "This conversation does not exist or is already closed");
				return;
			}

			const previous = options.registry.activeConv();
			if (previous && previous.id !== id) options.displacePrevious?.(previous);
			options.registry.activate(id);
			options.onActivated?.(id);

			options.followActiveProject?.();

			options.pushConversations?.();
			options.requestSnapshot();
		},

		getTerminalManager: (conversationId?: string) =>
			options.terminalManagerFor?.(conversationId ?? options.registry.activeId()),

		getTerminalCwd: (conversationId?: string) => {
			const conv = conversationId ? options.registry.get(conversationId) : options.registry.activeConv();
			return conv?.meta.cwd ?? options.cwd();
		},

		findTerminalManager: (terminalId: string, conversationId?: string) => {
			const manager = options.terminalManagerFor?.(conversationId ?? options.registry.activeId());

			return manager && (manager as { has?: (id: string) => boolean }).has?.(terminalId) ? manager : undefined;
		},

		listProjectScripts(cwd?: string): void {
			const base = (typeof cwd === "string" && cwd.trim()) || options.registry.activeConv()?.meta.cwd || options.cwd();
			try {
				options.transport.send(buildProjectScriptsFrame(base));
			} catch (error) {
				options.transport.send({
					type: "project_scripts",
					cwd: base,
					scripts: {},
					error: error instanceof Error ? error.message : String(error),
				});
			}
		},

		activeConversations: () => options.registry.list().filter((conv) => conv.phase === "running").length,
		pendingMessages: () => options.registry.list().reduce((n, conv) => n + conv.queues.total(), 0),

		getMessagesOfConversation: (convId: string) => {
			const conv = options.registry.get(convId);
			if (!conv) return undefined;
			const view = options.viewOf?.(conv) ?? emptyView(conv);
			return [...view.messages];
		},

		async renameSession(path: string, name: string): Promise<void> {
			const normalized = renameSession({ sessionFile: path, title: name });
			const title = await persistTitle(path, normalized.title);
			if (title === null) return;
			const holder = options.registry.bySessionFile(path) ?? options.registry.bySessionFile(resolve(path));
			if (holder) {
				const res = renameConversation({
					registry: options.registry,
					conversationId: holder.id,
					title,
					now: options.now(),
				});
				if (res.renamed) {
					options.pushConversations?.();
					options.requestSnapshot();
				}
			}
			const targetCwd = await resolveSessionCwd(path, holder);
			await refreshCwdSessions(targetCwd, true);
		},

		async renameConversation(id: string, name: string): Promise<void> {
			const conversation = options.registry.get(id);
			if (!conversation) return;
			const sessionFile = conversation.meta.sessionFile;
			const normalized = renameSession({ sessionFile: sessionFile ?? "", title: name });
			let title = normalized.title;
			if (sessionFile) {
				const persisted = await persistTitle(sessionFile, title);
				if (persisted === null) return;
				title = persisted;
			}
			const res = renameConversation({
				registry: options.registry,
				conversationId: id,
				title,
				now: options.now(),
			});
			if (!res.renamed) return;
			options.pushConversations?.();
			options.requestSnapshot();
			if (sessionFile) {
				await refreshCwdSessions(conversation.meta.cwd, true);
			}
		},

		async dismissConversation(id: string, withFinishedSubagents?: boolean, force?: boolean): Promise<void> {
			const conversation = resolveConversationByRowId(options.registry, id, options.sessionIdOf);
			if (!conversation) {
				notice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
				return;
			}
			const handleId = conversation.id;

			const activeId = options.registry.activeId();
			const activeWillClose =
				activeId === handleId ||
				(force === true &&
					Boolean(activeId) &&
					subagentDescendantsOf(options.registry, handleId, options.sessionIdOf).some((c) => c.id === activeId));
			if (activeWillClose) {
				const vacated = (await options.vacateActive?.(activeId)) ?? false;
				if (!vacated) {
					notice(
						"warning",
						`当前对话「${conversation.meta.title}」暂时无法移出（无法创建接替对话）`,
						`Cannot dismiss the active conversation "${conversation.meta.title}" right now (no replacement chat available)`,
					);
					options.pushConversations?.();
					options.requestSnapshot();
					return;
				}
			}
			const targetCwd = conversation.meta.cwd;
			const sessionFile = conversation.meta.sessionFile;
			const res = await dismissConversation({
				registry: options.registry,
				conversationId: handleId,
				withFinishedSubagents,
				closeAllSubagents: force === true,
				now: () => options.now(),
				...(options.isAllowedPath ? { isAllowedPath: options.isAllowedPath } : {}),
				closeSession: (convId) => options.closeSession?.(convId),
				sessionIdOf: options.sessionIdOf,
				onSubagentDismissed: options.onSubagentDismissed,
			});

			if (res.dismissed && sessionFile && targetCwd) {
				await refreshCwdSessions(targetCwd, false);
			}

			options.pushConversations?.();
			options.requestSnapshot();
		},

		async abort(): Promise<void> {
			await options.abortActive?.();
		},
	};
}
