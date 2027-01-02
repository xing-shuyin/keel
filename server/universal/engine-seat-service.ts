import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { PlanStore } from "../core/runtime/domains/goals/plan-store.js";
import type { DispatchSession, EngineService } from "../engine-service.js";
import type { TurnSubmitVerdict } from "../core/runtime/contracts/session.js";
import type {
	AgentEngineCapabilities,
	ClientMessage,
	ElsewhereRunning,
	QuestionAnswer,
	ServerMessage,
	ToolBridgeEngineId,
	UiMessage,
	UiServiceInfo,
} from "../../shared/protocol.js";
import { normalizePathKey, type ClientStateStore } from "../client-state.js";
import type {
	PluginCommandDef,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginRunEvent,
} from "../plugins.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import type { ClaimStore } from "../claim-store.js";
import { getAppVersion } from "../pkg-info.js";
import { UniversalSessionStore } from "./session-store.js";
import { isSeatHeldByOther, listSeatElsewhere } from "./seat-takeover.js";
import { SharedSeatViews } from "./shared-seat-view.js";
import { UniversalSession } from "./universal-session.js";
import type { BaseAgentDriver } from "./driver-base.js";
import { pick } from "../i18n.js";

export type DriverFactory = (cwd: string) => BaseAgentDriver;

export interface EngineSeatServiceOptions {
	cwd: string;
	dataDir: string;
	agentDir?: string;
	stateStore?: ClientStateStore;
	backgroundTasks?: BackgroundTaskService;
	internalMcpUrl?: () => string | null;

	engine: ToolBridgeEngineId;

	createDriver: DriverFactory;

	capabilities: AgentEngineCapabilities;

	crossEngineDeliver?: (parentId: string, text: string) => Promise<boolean> | boolean;
}

export abstract class EngineSeatService implements EngineService {
	protected readonly cwd: string;
	protected readonly dataDir: string;
	protected readonly agentDir?: string;
	protected readonly stateStore?: ClientStateStore;
	protected readonly backgroundTasks?: BackgroundTaskService;
	protected readonly internalMcpUrl?: () => string | null;
	protected readonly engine: ToolBridgeEngineId;
	protected readonly driverFactory: DriverFactory;
	protected readonly store: UniversalSessionStore;
	protected readonly planStore: PlanStore;
	protected readonly fallbackCapabilities: AgentEngineCapabilities;
	protected readonly sessions = new Map<string, UniversalSession>();
	private readonly sharedViews: SharedSeatViews;
	private readonly sharedCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private peersRepublishing = false;

	private quiesced = false;
	private quiescedSince?: number;
	private socketCount = 0;

	pluginToolsProvider?: (cwd?: string) => unknown[];
	pluginCommandsProvider?: () => PluginCommandDef[];

	schedulerStore?: SchedulerStore;

	claimStore?: ClaimStore;

	parallelPeersProvider?: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	onQuit?: () => boolean;
	onRunEvent?: (event: PluginRunEvent) => void;
	onConversationChanged?: () => void;

	crossEngineDeliver?: (parentId: string, text: string) => Promise<boolean> | boolean;

	constructor(opts: EngineSeatServiceOptions) {
		this.cwd = opts.cwd;
		this.dataDir = opts.dataDir;
		this.agentDir = opts.agentDir;
		this.stateStore = opts.stateStore;
		this.backgroundTasks = opts.backgroundTasks;
		this.internalMcpUrl = opts.internalMcpUrl;
		this.engine = opts.engine;
		this.driverFactory = opts.createDriver;
		this.store = new UniversalSessionStore(opts.dataDir, opts.engine);
		this.planStore = new PlanStore({ file: join(opts.dataDir, `plans-${opts.engine}.json`) });
		this.fallbackCapabilities = opts.capabilities;
		this.crossEngineDeliver = opts.crossEngineDeliver;
		this.sharedViews = new SharedSeatViews({ sessions: () => this.sessions });
	}

	async attach(
		clientId: string,
		send: (msg: ServerMessage) => void,
		sendShared?: (msg: ServerMessage) => void,
	): Promise<DispatchSession> {
		let session = this.sessions.get(clientId);
		if (!session) {
			const effectiveCwd = this.attachCwd(clientId);
			session = new UniversalSession({
				clientId,
				cwd: effectiveCwd,
				dataDir: this.dataDir,
				agentDir: this.agentDir,
				send,
				store: this.store,
				planStore: this.planStore,
				stateStore: this.stateStore,
				driver: this.driverFactory(effectiveCwd),
				driverFactory: this.driverFactory,
				engine: this.engine,
				backgroundTasks: this.backgroundTasks,
				internalMcpUrl: this.internalMcpUrl,
				pluginToolsProvider: (cwd) => this.pluginToolsProvider?.(cwd) ?? [],
				pluginCommandsProvider: () => this.pluginCommandsProvider?.() ?? [],
				onQuit: () => this.onQuit?.() ?? false,
				onRunEvent: (event) => this.onRunEvent?.(event),
				onConversationChanged: () => this.onConversationChanged?.(),
				crossEngineDeliver: this.crossEngineDeliver,
				elsewhere: () => listSeatElsewhere(this.sessions, clientId),
				isHeldElsewhere: (convId) => isSeatHeldByOther(this.sessions, clientId, convId),
				hasWritableViewer: (convId) => this.sharedViews.hasWritableViewer(clientId, convId),
				schedulerStore: () => this.schedulerStore,
				claimStore: () => this.claimStore,
				parallelPeersProvider: () => this.parallelPeersProvider,
			});
			session.observe((msg) => {
				this.sharedViews.onOwnerSignal(clientId, msg);

				if (msg?.type !== "session_rows" || this.peersRepublishing) return;
				this.peersRepublishing = true;
				try {
					for (const [cid, other] of this.sessions) {
						if (cid !== clientId) other.republishConversations();
					}
				} finally {
					this.peersRepublishing = false;
				}
			});
			this.sessions.set(clientId, session);
		}
		this.sharedViews.bindSender(clientId, sendShared ?? send);
		this.clearSharedCleanup(clientId);
		session.attachSink(send);
		return session;
	}

	private attachCwd(clientId: string): string {
		let effectiveCwd = this.cwd;
		const saved = this.stateStore?.get(clientId);
		if (saved?.lastCwd && saved.lastCwd !== this.cwd) {
			try {
				if (existsSync(saved.lastCwd)) effectiveCwd = saved.lastCwd;
			} catch {}
		}
		if (typeof this.stateStore?.remember === "function") {
			this.stateStore.remember(clientId, effectiveCwd, { promote: false, clearTombstone: false });
		}
		return effectiveCwd;
	}

	detach(clientId: string, send?: (msg: ServerMessage) => void): void {
		const session = this.sessions.get(clientId);
		if (!session) {
			if (!send) {
				this.clearSharedCleanup(clientId);
				this.sharedViews.cleanupClient(clientId);
			}
			return;
		}
		if (send) {
			session.detachSink(send);
			if (session.sinkCount() === 0) this.armSharedCleanup(clientId);
			return;
		}
		this.clearSharedCleanup(clientId);
		this.sharedViews.cleanupClient(clientId);
		session.dispose();
		this.sessions.delete(clientId);
	}

	private clearSharedCleanup(clientId: string): void {
		const timer = this.sharedCleanupTimers.get(clientId);
		if (!timer) return;
		clearTimeout(timer);
		this.sharedCleanupTimers.delete(clientId);
	}

	private armSharedCleanup(clientId: string): void {
		if (this.sharedCleanupTimers.has(clientId)) return;
		const timer = setTimeout(() => {
			this.sharedCleanupTimers.delete(clientId);
			if ((this.sessions.get(clientId)?.sinkCount() ?? 0) === 0) this.sharedViews.cleanupViewer(clientId);
		}, 60_000);
		timer.unref?.();
		this.sharedCleanupTimers.set(clientId, timer);
	}

	get(clientId: string): DispatchSession | undefined {
		return this.sessions.get(clientId);
	}

	holdsConversation(clientId: string, convId: string): boolean {
		return Boolean(
			this.sessions
				.get(clientId)
				?.heldConversations()
				.some((c) => c.id === convId),
		);
	}

	listParallelProjectPeers(
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
	): Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }> {
		if (!cwd) return [];
		const targetKey = normalizePathKey(cwd);
		const peers: Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }> = [];
		for (const [cid, session] of this.sessions) {
			const sameClient = excludeClientId !== undefined && cid === excludeClientId;
			for (const conv of session.heldConversations()) {
				if (conv.id === excludeConvId) continue;
				if (normalizePathKey(conv.cwd ?? this.cwd) !== targetKey) continue;
				if (!session.heldConversationStreaming(conv.id)) continue;
				peers.push({
					title: conv.title,
					isSubagent: Boolean(conv.isSubagent),
					sameClient,
				});
			}
		}
		return peers;
	}

	getConversation(id: string): { cwd?: string } | undefined {
		for (const session of this.sessions.values()) {
			const conv = session.heldConversations().find((c) => c.id === id);
			if (conv) return { cwd: conv.cwd ?? this.cwd };
		}
		return undefined;
	}

	async chatFromScheduler(
		task: {
			id: string;
			name?: string;
			cwd: string;
			prompt: string;
			model?: string;
			thinkingLevel?: string;
		},

		opts: { signal?: AbortSignal; lang?: string } = {},
	): Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }> {
		const L = opts.lang ?? "zh";
		const text = String(task.prompt ?? "");
		if (!text.trim()) return { ok: false, error: pick(L, "触发指令为空", "Prompt is empty") };
		if (this.quiesced)
			return {
				ok: false,
				error: pick(L, "服务器正忙（quiesced），请稍后重试", "Server busy (quiesced); try again shortly"),
			};
		const cwd = String(task.cwd ?? "").trim();
		try {
			if (!cwd || !statSync(cwd).isDirectory()) throw new Error("not-a-dir");
		} catch {
			return {
				ok: false,
				error: pick(
					L,
					`目标项目不存在或不是目录：${cwd || "（空）"}`,
					`Target project does not exist or is not a directory: ${cwd || "(empty)"}`,
				),
			};
		}
		const safe = String(task.id ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
		const clientId = `scheduler:${safe}`;
		try {
			const cs = await this.attach(clientId, () => {});
			if (cs.cwd !== cwd) await cs.setCwd(cwd);
			const model = String(task.model ?? "").trim();
			if (model) {
				try {
					await cs.setModel(model);
				} catch (err) {
					return {
						ok: false,
						error: pick(
							L,
							`切换模型失败（${model}）：${(err as Error).message}`,
							`Failed to switch model (${model}): ${(err as Error).message}`,
						),
					};
				}
			}
			const thinking = String(task.thinkingLevel ?? "").trim();
			if (thinking) {
				try {
					cs.setThinking(thinking);
				} catch (err) {
					return {
						ok: false,
						error: pick(
							L,
							`切换思考强度失败（${thinking}）：${(err as Error).message}`,
							`Failed to set thinking level (${thinking}): ${(err as Error).message}`,
						),
					};
				}
			}

			await cs.newChat(undefined, false);
			const conversationId = this.sessions.get(clientId)?.activeConversationId() ?? "";
			const turn = cs.prompt(text);
			const signal = opts.signal;
			let verdict: void | TurnSubmitVerdict | undefined;
			if (!signal) {
				verdict = await turn;
			} else {
				const stopTurn = (): void => {
					void Promise.resolve(cs.abort?.()).catch(() => {});
				};
				if (signal.aborted) stopTurn();
				else signal.addEventListener("abort", stopTurn, { once: true });
				try {
					verdict = await turn;
				} finally {
					signal.removeEventListener("abort", stopTurn);
				}
			}
			// 提交面把「这一轮没进去」变成了通知，结论只有它自己知道；不取回来回执会把没起轮记成已完成（#1270）。
			if (verdict && verdict.ok === false) {
				return {
					ok: false,
					error: verdict.error || pick(L, "起轮失败（这一轮没有开始）", "The turn did not start (failed to begin)"),
				};
			}
			return { ok: true, conversationId, sessionFile: conversationId };
		} catch (error) {
			if (opts.signal?.aborted)
				return {
					ok: false,
					error: pick(L, "本轮已被停止（超时 / 停机）", "This run was stopped (timed out / server stopping)"),
				};
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	async wakeConversation(
		conversationId: string,
		text: string,
		opts?: { sessionFile?: string; cwd?: string; taskId?: string; lang?: string; signal?: AbortSignal },
	): Promise<{ ok: boolean; conversationId?: string; cancelled?: boolean; error?: string } | undefined> {
		const L = opts?.lang ?? "zh";
		if (!text.trim()) return { ok: false, error: pick(L, "触发指令为空", "Prompt is empty") };
		if (opts?.signal?.aborted)
			return {
				ok: false,
				cancelled: true,
				error: pick(L, "唤醒已取消：本次未投递", "Wake cancelled: nothing was delivered"),
			};
		if (this.quiesced)
			return {
				ok: false,
				error: pick(L, "服务器正忙（quiesced），请稍后重试", "Server busy (quiesced); try again shortly"),
			};
		const persistent = String(opts?.sessionFile ?? "").trim();
		if (persistent && persistent !== conversationId) {
			return {
				ok: false,
				error: pick(
					L,
					`转录地址与对话 id 不一致，拒绝投递（防串台）：${persistent}`,
					`Transcript address does not match the conversation id; delivery refused (cross-talk guard): ${persistent}`,
				),
			};
		}
		const holders = [...this.sessions.values()].filter((session) =>
			session.heldConversations().some((c) => c.id === conversationId),
		);
		if (holders.length > 1) {
			return {
				ok: false,
				error: pick(
					L,
					`对话 id「${conversationId}」在本引擎的 ${holders.length} 个席位里都存在，无法确定是哪一条（防串台）`,
					`Conversation id "${conversationId}" exists in ${holders.length} seats of this engine; cannot tell which one (cross-talk guard)`,
				),
			};
		}
		for (const session of holders) {
			try {
				await session.wakeConversation(conversationId, text);
				return { ok: true, conversationId };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		}

		const cwd = String(opts?.cwd ?? "").trim();
		if (cwd) {
			const safe = String(opts?.taskId ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
			const clientId = `scheduler:wake-${safe}`;
			try {
				const cs = await this.attach(clientId, () => {});
				if (cs.cwd !== cwd) await cs.setCwd(cwd);
				const session = this.sessions.get(clientId);
				if (session?.heldConversations().some((c) => c.id === conversationId)) {
					await session.wakeConversation(conversationId, text);
					return { ok: true, conversationId };
				}
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		}
		return undefined;
	}

	readConversationForPlugins(opts?: PluginConversationQuery): PluginConversationSnapshot | null {
		const targetId = opts?.clientId;
		if (targetId) return this.sessions.get(targetId)?.readConversationForPlugins({ clientId: targetId }) ?? null;
		let latest: PluginConversationSnapshot | null = null;
		for (const session of this.sessions.values()) {
			const snap = session.readConversationForPlugins();
			if (snap && !snap.isSubagent && (!latest || snap.at > latest.at)) latest = snap;
		}
		return latest;
	}

	async disposeAll(): Promise<void> {
		for (const timer of this.sharedCleanupTimers.values()) clearTimeout(timer);
		this.sharedCleanupTimers.clear();
		for (const session of this.sessions.values()) session.dispose();
		this.sessions.clear();
		this.sharedViews.dispose();
		await this.store.flush();
	}

	recordInterruptedRuns(): void {}

	listExternalRunning(excludeClientId: string): ElsewhereRunning[] {
		return listSeatElsewhere(this.sessions, excludeClientId).map((row) => ({
			...row,
			engine: this.engine as ElsewhereRunning["engine"],
		}));
	}

	async takeOverConversation(targetId: string, ownerId: string, convId: string): Promise<boolean> {
		if (!this.sharedViews.attach(targetId, ownerId, convId, { readOnly: false })) {
			this.sharedViews.sendClient(targetId, {
				type: "notice",
				level: "warning",
				text: "这条对话已不存在（原持有方已关闭）",
				textEn: "That conversation is gone (its owner closed it).",
			});
			return false;
		}
		const owner = this.sessions.get(ownerId);
		if (owner?.heldConversationStreaming(convId)) {
			await Promise.race([
				owner.abort(convId).catch(() => {}),
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 3_000);
					timer.unref?.();
				}),
			]);
			this.sharedViews.refreshOwner(ownerId, { force: false });
		}
		this.sharedViews.sendClient(targetId, {
			type: "notice",
			level: "info",
			text: "已接管控制权：对话仍由原持有方托管，可直接继续发送。",
			textEn: "Control handed over: the conversation stays hosted by its owner; keep chatting here.",
		});
		return true;
	}

	openSharedConversation(
		viewerId: string,
		ownerId: string,
		convId: string,
		send: (msg: ServerMessage) => void,
		options?: { readOnly?: boolean },
	): boolean {
		return this.sharedViews.open(viewerId, ownerId, convId, send, options);
	}

	closeSharedConversation(viewerId: string): void {
		if (!this.sharedViews.close(viewerId)) return;
		this.sessions.get(viewerId)?.flushSnapshot(true);
	}

	sharedConversationTarget(viewerId: string) {
		return this.sharedViews.target(viewerId);
	}

	dispatchSharedConversationMessage(viewerId: string, msg: ClientMessage): boolean {
		return this.sharedViews.dispatch(viewerId, msg);
	}

	resolveSharedQuestion(
		viewerId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean {
		return this.sharedViews.resolveQuestion(viewerId, id, answers, cancelled, cancelReason);
	}

	resolveSharedToolApproval(
		viewerId: string,
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		scope?: "once" | "category" | "all",
	): boolean {
		return this.sharedViews.resolveToolApproval(viewerId, id, decision, editedParams, reason, scope);
	}

	resolveGlobalQuestion(
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
		owner?: string,
	): boolean {
		const ownerSession = owner ? this.sessions.get(owner) : undefined;
		if (ownerSession?.resolveQuestion(id, answers, cancelled, cancelReason)) return true;
		if (owner) return false;
		for (const session of this.sessions.values()) {
			if (session.resolveQuestion(id, answers, cancelled, cancelReason)) return true;
		}
		return false;
	}

	resolveGlobalToolApproval(
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		scope?: "once" | "category" | "all",
		owner?: string,
	): boolean {
		const params = editedParams as Record<string, unknown> | undefined;
		const ownerSession = owner ? this.sessions.get(owner) : undefined;
		if (ownerSession?.resolveToolApproval(id, decision, params, reason, scope)) return true;
		if (owner) return false;
		for (const session of this.sessions.values()) {
			if (session.resolveToolApproval(id, decision, params, reason, scope)) return true;
		}
		return false;
	}

	async peekElsewhereQuestion(targetId: string, ownerId: string, convId: string): Promise<void> {
		const owner = this.sessions.get(ownerId);
		const conv = owner?.heldConversations().find((item) => item.id === convId);
		const question = owner?.pendingQuestions().find((item) => item.conversationId === convId);
		if (!owner || !conv || !question) {
			this.sharedViews.sendClient(targetId, {
				type: "notice",
				level: "warning",
				text: "那张问卷已不在（对方刚回答/取消或对话已结束）",
				textEn: "That question is gone (just answered/cancelled there, or the run ended).",
			});
			return;
		}
		this.sharedViews.sendClient(targetId, {
			type: "elsewhere_question",
			owner: ownerId,
			convId,
			id: question.id,
			questions: question.questions,
			...(conv.title ? { conversationTitle: conv.title } : {}),
		});
	}

	async navigateQuestion(targetId: string, id: string, ownerId?: string): Promise<void> {
		const candidates = ownerId ? [ownerId] : [...this.sessions.keys()];
		for (const oid of candidates) {
			if (oid === targetId) continue;
			const owner = this.sessions.get(oid);
			const question = owner?.pendingQuestions().find((item) => item.id === id);
			if (!question?.conversationId) continue;
			if (this.sharedViews.attach(targetId, oid, question.conversationId, { readOnly: false })) {
				this.sharedViews.sendClient(targetId, {
					type: "notice",
					level: "info",
					text: "已打开对话共享视图（对话仍在原持有方，可直接继续聊）。",
					textEn: "Opened the shared conversation view (the conversation stays with its owner; keep chatting here).",
				});
				return;
			}
		}
		this.sharedViews.sendClient(targetId, {
			type: "notice",
			level: "warning",
			text: "问卷已结束，无法定位来源",
			textEn: "The question has ended; its source is no longer available.",
		});
	}

	noteSocketOpen(): void {
		this.socketCount++;
	}

	noteSocketClose(): void {
		this.socketCount = Math.max(0, this.socketCount - 1);
	}

	isQuiesced(): boolean {
		return this.quiesced;
	}

	quiesce(): void {
		this.quiesced = true;
		this.quiescedSince = Date.now();
	}

	unquiesce(): void {
		this.quiesced = false;
		this.quiescedSince = undefined;
	}

	quiesceInfo(): { quiesced: boolean; quiescedSince?: number } {
		return { quiesced: this.quiesced, quiescedSince: this.quiescedSince };
	}

	serviceStatus(): {
		pid: number;
		version: string;
		cwd: string;
		quiesced: boolean;
		quiescedSince?: number;
		connectedClients: number;
		activeConversations: number;
		pendingMessages: number;
		service: UiServiceInfo | null;
	} {
		return {
			pid: process.pid,
			version: getAppVersion(),
			cwd: this.cwd,
			quiesced: this.quiesced,
			quiescedSince: this.quiescedSince,
			connectedClients: this.socketCount,
			activeConversations: this.activeConversations(),
			pendingMessages: this.pendingMessages(),
			service: null,
		};
	}

	activeConversations(): number {
		let count = 0;
		for (const session of this.sessions.values()) count += session.activeConversations();
		return count;
	}

	pendingMessages(): number {
		return 0;
	}

	applyPluginAgentTools(): void {
		for (const session of this.sessions.values()) session.pushSettings();
	}

	applyPluginCommandCatalog(): void {}

	applyPluginMarkers(): void {
		for (const session of this.sessions.values()) session.pushSettings();
	}

	refreshBackgroundServers(): void {
		for (const session of this.sessions.values()) void session.listBgServers();
	}

	async setLocale(clientId: string, locale: string): Promise<void> {
		const session = this.sessions.get(clientId);
		if (session) await session.setLocale(locale);
	}

	getCapabilities(): AgentEngineCapabilities {
		const first = this.sessions.values().next().value;
		return first ? first.getCapabilities() : this.fallbackCapabilities;
	}

	ownsSessionFile(pathOrId: string): boolean {
		const id = pathOrId.trim();
		if (!id || id.includes("/") || id.includes("\\")) return false;
		for (const session of this.sessions.values()) {
			if (session.hasConversation(id)) return true;
		}
		return this.store.findConversationById(id) !== null;
	}

	getMessagesOfConversation(convId: string): UiMessage[] | undefined {
		if (!convId) return undefined;
		for (const session of this.sessions.values()) {
			const messages = session.getMessagesOfConversation(convId);
			if (messages !== undefined) return messages;
		}
		const conv = this.store.loadConversation(this.cwd, convId);
		return conv ? [...conv.messages] : undefined;
	}
}
