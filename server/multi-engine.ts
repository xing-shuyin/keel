import { isNativeCliEngineId } from "./engine-catalog.js";
import { buildEngineHandoffPrompt, extractHandoffSource } from "./engine-handoff.js";
import type { DispatchSession, EngineService } from "./engine-service.js";
import { deleteSessionWithLifecycle } from "./session-lifecycle.js";
import { SessionFrameView, type SessionDirectory, mergeSessionSearchResults } from "./session-directory.js";
import type { ClientMessage, EngineId, ServerMessage, SessionRow, SessionSearchResult } from "../shared/protocol.js";

const CLI_OVERLAY_FRAME_TYPES = new Set<ServerMessage["type"]>([
	"snapshot",
	"snapshot_delta",
	"earlier_messages",
	"tool_delta",
	"message_delta",
	"terminal_output",
	"terminal_list",
	"terminal_exit",
	"native_cli_event",
	"native_cli_prompt_submitted",
	"terminal_cli_paste_result",
	"new_chat_result",
]);

function normalizePathKey(p: string | undefined): string {
	if (!p) return "";
	return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

interface AttachedEngine {
	engine: EngineId;
	service: EngineService;
	cs?: DispatchSession;
	readyPromise: Promise<DispatchSession>;
	sink: (msg: ServerMessage) => void;
}

interface PendingSearch {
	reqId: number;
	query: string;
	expected: Set<EngineId>;
	received: Set<EngineId>;
	results: SessionSearchResult[];
	anyOk: boolean;
	timer: ReturnType<typeof setTimeout>;
}

export interface MultiEngineBrokerOptions {
	clientId: string;
	initialEngine: EngineId;
	allEngines: readonly EngineId[];
	ensureEngine: (engine: EngineId) => EngineService;
	probeEngine: (engine: EngineId, force?: boolean) => Promise<{ installed: boolean; packageName?: string }>;
	send: (msg: ServerMessage) => boolean | void;
	sendShared: (msg: ServerMessage) => void;
	buildReady: (engine: EngineId) => ServerMessage;
	onEngineChanged: (engine: EngineId) => void;
	onAfterActiveAttach?: (engine: EngineId, cs: DispatchSession) => void;
	sessionDirectory?: SessionDirectory;
}

/**
 * 连接级多引擎聚合路由器：
 * - 让所有已安装引擎的运行中对话与历史会话合并展示在同一个列表中（各自标注 `engine`）；
 * - 只有当前活动引擎输出主聊天区帧（`snapshot` / `models` / `settings` 等）；
 * - 新建、切换、删除对话/历史时自动路由到对应引擎，无需用户手动切全局引擎。
 */
export class MultiEngineBroker {
	private activeEngine: EngineId;
	private cliOverlayActive = false;
	private disposed = false;
	private switchSeq = 0;
	private bgMountPromise: Promise<void> | null = null;
	private readonly attached = new Map<EngineId, AttachedEngine>();
	/** 会话帧的按引擎聚合与合并投影全在 `SessionFrameView`（broker 只管路由与生命周期，不缓存整份帧）。 */
	private readonly frames: SessionFrameView;
	private readonly convEngineMap = new Map<string, EngineId>();
	private readonly sessionEngineMap = new Map<string, EngineId>();
	private readonly needsFullSnapshot = new Set<EngineId>();
	private readonly nativeCliConvIds = new Set<string>();
	private readonly nativeCliSessionKeys = new Set<string>();
	/** native CLI 路由条目的归属范围（`engine:projectKey`），按帧更新时只剔除同范围旧条目。 */
	private readonly nativeCliConvOwners = new Map<string, string>();
	private readonly nativeCliSessionOwners = new Map<string, string>();
	private readonly requestedProjectPaths = new Set<string>();
	private readonly pendingSearches = new Map<number, PendingSearch>();
	private readonly pendingHandoffs = new Map<EngineId, string>();
	private routeTail: Promise<void> = Promise.resolve();

	constructor(private readonly options: MultiEngineBrokerOptions) {
		this.activeEngine = options.initialEngine;
		this.frames = new SessionFrameView(options.allEngines);
	}

	getActiveEngine(): EngineId {
		return this.activeEngine;
	}

	isCliOverlayActive(): boolean {
		return this.cliOverlayActive;
	}

	private foregroundEngine(): EngineId {
		return this.cliOverlayActive ? "pi" : this.activeEngine;
	}

	getActiveSession(): DispatchSession | undefined {
		return this.attached.get(this.foregroundEngine())?.cs;
	}

	async attachInitial(): Promise<DispatchSession> {
		const cs = await this.ensureAttached(this.activeEngine);
		this.bgMountPromise = this.mountBackgroundEngines();
		return cs;
	}

	/** 安装新引擎后即时挂载到当前连接，无需重启服务。 */
	async refreshInstalledEngines(): Promise<void> {
		const p = this.mountBackgroundEngines();
		this.bgMountPromise = p;
		await p;
	}

	private async mountBackgroundEngines(): Promise<void> {
		// 让出宏任务，避免与首屏渲染和初始活动引擎争夺 CPU/IO
		await new Promise<void>((r) => setTimeout(r, 0));
		if (this.disposed) return;
		const activeCwd = this.getActiveSession()?.cwd;
		const others = this.options.allEngines.filter((e) => e !== this.activeEngine);
		const mountOne = async (engine: EngineId): Promise<void> => {
			if (this.disposed || this.attached.has(engine)) return;
			try {
				if (engine !== "pi") {
					const probe = await this.options.probeEngine(engine);
					if (!probe.installed) return;
				}
				if (this.disposed || this.attached.has(engine)) return;
				const cs = await this.ensureAttached(engine);
				if (this.disposed) return;
				void cs.pushProjects();
				void cs.refreshSessions();
				const seenCwdKeys = new Set<string>();
				const csCwdKey = normalizePathKey(cs.cwd);
				if (csCwdKey) seenCwdKeys.add(csCwdKey);
				const pushCwdOnce = (cwd: string | undefined) => {
					const key = normalizePathKey(cwd);
					if (!key || seenCwdKeys.has(key)) return;
					seenCwdKeys.add(key);
					void cs.pushSessionsForCwd?.(cwd!);
				};
				pushCwdOnce(activeCwd);
				for (const reqPath of this.requestedProjectPaths) {
					pushCwdOnce(reqPath);
				}
			} catch {}
		};
		const BG_CONCURRENCY = 2;
		for (let i = 0; i < others.length; i += BG_CONCURRENCY) {
			if (this.disposed) return;
			await Promise.all(others.slice(i, i + BG_CONCURRENCY).map(mountOne));
		}
	}

	ensureAttached(engine: EngineId): Promise<DispatchSession> {
		const existing = this.attached.get(engine);
		if (existing) return existing.readyPromise;
		const service = this.options.ensureEngine(engine);
		const sink = (msg: ServerMessage) => this.handleEngineFrame(engine, msg);
		const entry: AttachedEngine = {
			engine,
			service,
			sink,
			readyPromise: service.attach(this.options.clientId, sink, this.options.sendShared).then((cs) => {
				if (this.disposed) {
					try {
						service.detach(this.options.clientId, sink);
					} catch {}
					return cs;
				}
				entry.cs = cs;
				cs.setEngineActive?.(engine === this.activeEngine);
				return cs;
			}),
		};
		this.attached.set(engine, entry);
		return entry.readyPromise;
	}

	private handleEngineFrame(engine: EngineId, msg: ServerMessage): void {
		if (this.disposed) return;
		if (msg.type === "projects") {
			const fg = this.foregroundEngine();
			if (engine !== fg && msg.projects.length === 0 && !this.frames.hasProjects(engine)) {
				return;
			}
			this.frames.recordProjects(engine, msg.projects);
			if (engine !== fg && !this.frames.hasProjects(fg)) {
				return;
			}
			this.emitMergedProjects();
			return;
		}
		if (msg.type === "session_rows") {
			this.frames.recordSessionRows(engine, msg.project, msg.rows, msg.hasMore);
			this.recordSessionRowsRouting(engine, msg.project, msg.rows);
			this.options.sessionDirectory?.noteSessionRows(engine, msg.rows);
			this.emitMergedSessionRows(msg.project, msg.requestId);
			return;
		}
		if (msg.type === "session_search_results") {
			const pending = this.pendingSearches.get(msg.reqId);
			if (pending) {
				pending.received.add(engine);
				if (msg.ok) pending.anyOk = true;
				for (const item of msg.results) {
					pending.results.push({ ...item, engine });
				}
				if (pending.received.size >= pending.expected.size) {
					void this.flushPendingSearch(msg.reqId);
				}
				return;
			}
		}
		if (this.cliOverlayActive && CLI_OVERLAY_FRAME_TYPES.has(msg.type)) {
			if (engine === "pi") this.sendForegroundFrame(engine, msg);
			return;
		}
		if (engine === this.activeEngine) {
			this.sendForegroundFrame(engine, msg);
		} else if (
			msg.type === "global_interactions" ||
			("global" in msg &&
				msg.global === true &&
				(msg.type === "question_pending" ||
					msg.type === "question_retracted" ||
					msg.type === "tool_approval_pending" ||
					msg.type === "tool_approval_resolved"))
		) {
			this.options.send(msg);
		} else if (msg.type === "notice" && msg.level === "error") {
			this.options.send(msg);
		}
	}

	/** 把某项目的跨引擎会话行合并后发给客户端（历史列表的唯一出帧口）。 */
	private emitMergedSessionRows(project: string, requestId?: string): void {
		const merged = this.frames.mergedSessionRows(project);
		if (!merged) return;
		// 保留触发本次扫描的 requestId：前端「显示更多」只认带同一 requestId 的会话行回执结账。
		this.options.send({ type: "session_rows", ...merged, ...(requestId ? { requestId } : {}) });
	}

	private sendForegroundFrame(engine: EngineId, msg: ServerMessage): void {
		if (msg.type === "snapshot") {
			this.needsFullSnapshot.delete(engine);
		} else if (msg.type === "snapshot_delta" && this.needsFullSnapshot.has(engine)) {
			this.needsFullSnapshot.delete(engine);
			const cs = this.attached.get(engine)?.cs;
			if (cs?.flushSnapshot) {
				cs.flushSnapshot(true);
				return;
			}
		}
		this.options.send(msg);
	}

	/** 引擎切换 / CLI overlay 切换：按已知项目重发会话行帧。 */
	private emitAllMergedSessionRows(): void {
		for (const project of this.frames.projectKeys()) this.emitMergedSessionRows(project);
	}

	/**
	 * `session_rows` 是 broker 引擎归属路由的新来源：
	 * - `convEngineMap`：`key.id` → 引擎；
	 * - `sessionEngineMap`：转录地址归一化路径与 `key.id` → 引擎；
	 * - `nativeCliConvIds` / `nativeCliSessionKeys`：带 `badges.nativeCliLive` / `nativeCli` 的行进入，
	 *   同范围（引擎 + 项目）帧更新时剔除旧条目。
	 */
	private recordSessionRowsRouting(engine: EngineId, project: string, rows: readonly SessionRow[]): void {
		const scope = `${engine}:${normalizePathKey(project)}`;
		const liveConvIds = new Set<string>();
		const cliSessionKeys = new Set<string>();
		for (const row of rows) {
			const owner = row.key.engine || engine;
			const rowId = row.key.id;
			this.convEngineMap.set(rowId, owner);
			const addressKey = normalizePathKey(row.address);
			if (addressKey) this.sessionEngineMap.set(addressKey, owner);
			this.sessionEngineMap.set(rowId, owner);
			const live = Boolean(row.badges?.nativeCliLive);
			const cli = live || Boolean(row.badges?.nativeCli);
			if (live) {
				liveConvIds.add(rowId);
			}
			if (cli) {
				if (addressKey) cliSessionKeys.add(addressKey);
				if (rowId) cliSessionKeys.add(rowId);
			}
		}
		for (const [id, owner] of this.nativeCliConvOwners) {
			if (owner === scope && !liveConvIds.has(id)) {
				this.nativeCliConvIds.delete(id);
				this.nativeCliConvOwners.delete(id);
			}
		}
		for (const [key, owner] of this.nativeCliSessionOwners) {
			if (owner === scope && !cliSessionKeys.has(key)) {
				this.nativeCliSessionKeys.delete(key);
				this.nativeCliSessionOwners.delete(key);
			}
		}
		for (const id of liveConvIds) {
			this.nativeCliConvIds.add(id);
			this.nativeCliConvOwners.set(id, scope);
		}
		for (const key of cliSessionKeys) {
			this.nativeCliSessionKeys.add(key);
			this.nativeCliSessionOwners.set(key, scope);
		}
	}

	private emitMergedProjects(): void {
		this.options.send({ type: "projects", projects: this.frames.mergedProjects() });
	}

	private async flushPendingSearch(reqId: number): Promise<void> {
		const pending = this.pendingSearches.get(reqId);
		if (!pending) return;
		this.pendingSearches.delete(reqId);
		clearTimeout(pending.timer);

		const indexed = this.options.sessionDirectory
			? await this.options.sessionDirectory.searchSessions(pending.query)
			: [];
		const merged = mergeSessionSearchResults(pending.results, indexed, this.activeEngine);
		for (const item of merged) {
			if (!item.engine) continue;
			const pathKey = normalizePathKey(item.path);
			if (pathKey) this.sessionEngineMap.set(pathKey, item.engine);
			if (item.sessionId) this.sessionEngineMap.set(item.sessionId, item.engine);
		}
		this.options.send({
			type: "session_search_results",
			reqId,
			query: pending.query,
			ok: pending.anyOk || merged.length > 0,
			results: merged,
		});
	}

	async switchActiveEngine(
		targetEngine: EngineId,
		opts?: { skipSnapshot?: boolean; handoff?: boolean },
	): Promise<DispatchSession | null> {
		if (this.disposed) return null;
		const wasCliOverlay = this.cliOverlayActive;
		if (targetEngine === this.activeEngine) {
			this.cliOverlayActive = false;
			const cs = await this.ensureAttached(targetEngine);
			if (wasCliOverlay) {
				this.needsFullSnapshot.add(targetEngine);
				if (!opts?.skipSnapshot) {
					this.options.onAfterActiveAttach?.(targetEngine, cs);
				}
				this.emitAllMergedSessionRows();
			}
			return cs;
		}
		if (targetEngine !== "pi" && !this.attached.has(targetEngine)) {
			let probe = await this.options.probeEngine(targetEngine, false);
			if (!probe.installed) {
				probe = await this.options.probeEngine(targetEngine, true);
			}
			if (!probe.installed) {
				this.options.send({
					type: "notice",
					level: "warning",
					text: `引擎 ${targetEngine.toUpperCase()} 尚未安装（${probe.packageName ?? targetEngine}），请先安装后再使用`,
					textEn: `Engine ${targetEngine.toUpperCase()} (${probe.packageName ?? targetEngine}) is not installed; please install it first`,
				});
				return null;
			}
		}
		this.cliOverlayActive = false;
		const seq = ++this.switchSeq;
		const prevEngine = this.activeEngine;
		const handoffSource = opts?.handoff ? extractHandoffSource(this.attached.get(prevEngine)?.cs) : null;
		const handoffPrompt = handoffSource ? buildEngineHandoffPrompt(handoffSource.messages, prevEngine) : undefined;
		this.activeEngine = targetEngine;
		this.attached.get(prevEngine)?.cs?.setEngineActive?.(false);
		this.needsFullSnapshot.add(targetEngine);
		this.options.onEngineChanged(targetEngine);
		const cs = await this.ensureAttached(targetEngine);
		if (this.disposed || seq !== this.switchSeq) return null;
		cs.setEngineActive?.(true);
		if (handoffSource && handoffPrompt) {
			if (normalizePathKey(cs.cwd) !== normalizePathKey(handoffSource.cwd)) {
				await cs.setCwd(handoffSource.cwd);
			}
			await cs.newChat();
			if (this.disposed || seq !== this.switchSeq) return null;
			this.pendingHandoffs.set(targetEngine, handoffPrompt);
			this.options.send({
				type: "notice",
				level: "info",
				text: `已携带原对话上下文切换至 ${targetEngine.toUpperCase()}，下一条消息将自动续接`,
				textEn: `Switched to ${targetEngine.toUpperCase()} with conversation context; your next message will continue seamlessly`,
			});
		}
		this.options.send(this.options.buildReady(targetEngine));
		if (!opts?.skipSnapshot) {
			this.options.onAfterActiveAttach?.(targetEngine, cs);
		} else {
			cs.pushSettings?.();
			cs.pushDefaultModel?.();
			void cs.listModels?.();
			void cs.pushSlashCommands?.();
		}
		this.emitAllMergedSessionRows();
		return cs;
	}

	resolveSessionEngine(path: string, sessionId?: string, explicit?: unknown): EngineId | undefined {
		if (isNativeCliEngineId(explicit)) return explicit;
		const byPath = this.sessionEngineMap.get(normalizePathKey(path));
		if (byPath) return byPath;
		if (sessionId) {
			const byId = this.sessionEngineMap.get(sessionId);
			if (byId) return byId;
		}
		const indexed = this.options.sessionDirectory?.resolveEngine(path, sessionId);
		if (indexed) return indexed;
		// 索引（`SessionDirectory`）只记得冷启动能读到的盘上转录：定时任务后台跑出、还没被扫到的新转录，索引里就没有它。
		// 只问索引会把这份转录路由给页面当前停留的引擎（keel 找不着 →「未能找到目标会话」），
		// 所以最后问一句引擎自己：这份转录是不是你写下的（与各自 `switch_session` 同一条判据）。
		return this.ownerBySelfDeclaration(path);
	}

	/** 未进索引的转录：只有一台引擎认它才算数（多台都认 = 无法判定，交回调用方按原口径处理）。 */
	private ownerBySelfDeclaration(path: string): EngineId | undefined {
		const key = normalizePathKey(path);
		if (!key) return undefined;
		let found: EngineId | undefined;
		for (const [engine, entry] of this.attached) {
			let owns = false;
			try {
				owns = entry.service.ownsSessionFile?.(path) === true;
			} catch {
				owns = false;
			}
			if (!owns) continue;
			if (found) return undefined;
			found = engine;
		}
		return found;
	}

	resolveConversationEngine(id: string, explicit?: unknown): EngineId | undefined {
		if (isNativeCliEngineId(explicit)) return explicit;
		return this.convEngineMap.get(id);
	}

	private enqueueRoute<T>(run: () => Promise<T>): Promise<T> {
		const next = this.routeTail.then(run, run);
		this.routeTail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/**
	 * 拦截并路由与跨引擎相关联的客户端消息：
	 * - 返回 `handled: true` 表示已在此完成全部处理；
	 * - 返回 `handled: false, targetCs` 表示需要继续走标准的 `dispatchClientMessage(msg, targetCs)`。
	 */
	async routeMessage(msg: ClientMessage): Promise<{
		handled: boolean;
		targetCs?: DispatchSession;
		targetService?: EngineService;
		rewrittenMsg?: ClientMessage;
	}> {
		if (msg.type === "list_sessions" || msg.type === "search_sessions") {
			return this.routeMessageInner(msg);
		}
		return this.enqueueRoute(() => this.routeMessageInner(msg));
	}

	private async routeMessageInner(msg: ClientMessage): Promise<{
		handled: boolean;
		targetCs?: DispatchSession;
		targetService?: EngineService;
		rewrittenMsg?: ClientMessage;
	}> {
		if (this.disposed) return { handled: true };
		const withService = (engine: EngineId, cs: DispatchSession, rewrittenMsg?: ClientMessage) => ({
			handled: false,
			targetCs: cs,
			targetService: this.attached.get(engine)?.service,
			...(rewrittenMsg ? { rewrittenMsg } : {}),
		});
		let effectiveEngine: EngineId = this.cliOverlayActive ? "pi" : this.activeEngine;
		if ((msg.type === "open_session_command" || msg.type === "session_command") && msg.key.engine !== "pi") {
			effectiveEngine = msg.key.engine;
		}
		if (msg.type === "prompt") {
			const cs = await this.ensureAttached(effectiveEngine);
			const handoff = !this.cliOverlayActive ? this.pendingHandoffs.get(this.activeEngine) : undefined;
			if (handoff) {
				this.pendingHandoffs.delete(this.activeEngine);
				return withService(effectiveEngine, cs, {
					...msg,
					text: `${handoff}\n\n${msg.text}`,
				});
			}
			return withService(effectiveEngine, cs);
		}
		if (
			msg.type === "new_chat" ||
			msg.type === "new_cli_chat" ||
			msg.type === "switch_conversation" ||
			msg.type === "switch_session"
		) {
			this.pendingHandoffs.delete(this.activeEngine);
		}
		if (msg.type === "new_chat") {
			const targetEngine = isNativeCliEngineId(msg.engine) ? msg.engine : this.activeEngine;
			const cs = await this.switchActiveEngine(targetEngine, { skipSnapshot: true });
			return cs ? withService(targetEngine, cs) : { handled: true };
		}
		if (msg.type === "new_cli_chat") {
			this.cliOverlayActive = true;
			const cs = await this.ensureAttached("pi");
			this.emitAllMergedSessionRows();
			return withService("pi", cs);
		}
		if (msg.type === "switch_conversation") {
			if (this.nativeCliConvIds.has(msg.id)) {
				this.cliOverlayActive = true;
				const cs = await this.ensureAttached("pi");
				this.emitAllMergedSessionRows();
				return withService("pi", cs);
			}
			const targetEngine = this.resolveConversationEngine(msg.id, msg.engine);
			if (targetEngine && targetEngine !== this.activeEngine) {
				const cs = await this.switchActiveEngine(targetEngine, { skipSnapshot: true });
				return cs ? withService(targetEngine, cs) : { handled: true };
			}
			const wasCliOverlay = this.cliOverlayActive;
			this.cliOverlayActive = false;
			const cs = await this.ensureAttached(this.activeEngine);
			if (wasCliOverlay) this.emitAllMergedSessionRows();
			return withService(this.activeEngine, cs);
		}
		if (msg.type === "switch_session") {
			const pathKey = normalizePathKey(msg.path);
			const isCliSession =
				(pathKey && this.nativeCliSessionKeys.has(pathKey)) ||
				Boolean(msg.sessionId && this.nativeCliSessionKeys.has(msg.sessionId));
			if (isCliSession) {
				this.cliOverlayActive = true;
				const cs = await this.ensureAttached("pi");
				this.emitAllMergedSessionRows();
				return withService("pi", cs);
			}
			const targetEngine = this.resolveSessionEngine(msg.path, msg.sessionId, msg.engine);
			if (targetEngine && targetEngine !== this.activeEngine) {
				const cs = await this.switchActiveEngine(targetEngine, { skipSnapshot: true });
				return cs ? withService(targetEngine, cs) : { handled: true };
			}
			const wasCliOverlay = this.cliOverlayActive;
			this.cliOverlayActive = false;
			const cs = await this.ensureAttached(this.activeEngine);
			if (wasCliOverlay) this.emitAllMergedSessionRows();
			return withService(this.activeEngine, cs);
		}
		if (
			msg.type === "dismiss_conversation" ||
			msg.type === "rename_conversation" ||
			msg.type === "pin_conversation" ||
			msg.type === "stop_subagent"
		) {
			const owner = this.convEngineMap.get(msg.id);
			if (owner && owner !== this.activeEngine) {
				const cs = await this.ensureAttached(owner);
				return withService(owner, cs);
			}
		}
		if (msg.type === "detach_subagent") {
			const owner = msg.id
				? (this.convEngineMap.get(msg.id) ?? (typeof msg.engine === "string" && msg.engine ? msg.engine : undefined))
				: msg.path
					? this.resolveSessionEngine(msg.path, undefined, msg.engine)
					: undefined;
			if (owner && owner !== this.activeEngine) {
				const cs = await this.ensureAttached(owner);
				return withService(owner, cs);
			}
		}
		if (msg.type === "delete_session" || msg.type === "rename_session" || msg.type === "pin_session") {
			const explicitEngine = msg.type === "delete_session" ? msg.engine : undefined;
			const owner = this.resolveSessionEngine(msg.path, undefined, explicitEngine);
			if (msg.type === "delete_session") {
				const pruneSessionsCache = () => {
					for (const projectKey of this.frames.pruneSessionRows(msg.path, owner)) {
						this.emitMergedSessionRows(projectKey);
					}
				};
				if (msg.force) {
					const targetEngine = owner ?? this.activeEngine;
					const cs = await this.ensureAttached(targetEngine);
					await deleteSessionWithLifecycle({
						path: msg.path,
						engine: targetEngine,
						force: true,
						cs,
						sessionDirectory: this.options.sessionDirectory,
					});
					pruneSessionsCache();
					return { handled: true };
				}
				const running = this.options.sessionDirectory?.findRunningConversation(msg.path, owner);
				if (!running?.conv.isStreaming) {
					pruneSessionsCache();
				}
			}
			if (owner && owner !== this.activeEngine) {
				const cs = await this.ensureAttached(owner);
				return withService(owner, cs);
			}
		}
		if (msg.type === "list_sessions") {
			if (msg.path) this.requestedProjectPaths.add(msg.path);
			const activeCs = await this.ensureAttached(this.activeEngine);
			// 不再等后台引擎全部挂载：每个引擎挂好后会按 requestedProjectPaths 自己补推行帧，
			// 历史列表不能拿别的引擎的探测 / 开会话耗时当首屏门槛。
			const targets = Array.from(this.attached.entries())
				.map(([engine, entry]) => ({ engine, cs: entry.cs }))
				.filter((target): target is { engine: EngineId; cs: DispatchSession } => Boolean(target.cs));
			// 每个引擎各自兜底：一个引擎扫盘抛错不能拖住其他引擎的历史，也不能让整个请求没有答案
			// （客户端那边是「20s 超时 = 失败」，一条都不回就是把整批引擎都判成失败）。
			await Promise.all(
				targets.map(async ({ engine, cs }) => {
					try {
						if (typeof msg.limit === "number") cs.setSessionListLimit?.(msg.path ?? cs.cwd, msg.limit);
						if (msg.path && normalizePathKey(msg.path) !== normalizePathKey(cs.cwd)) {
							await cs.pushSessionsForCwd?.(msg.path);
						} else {
							await cs.refreshSessions();
						}
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						this.options.send({
							type: "notice",
							level: "error",
							text: `引擎 ${engine.toUpperCase()} 的历史会话读取失败：${detail}`,
							textEn: `Failed to read session history for engine ${engine.toUpperCase()}: ${detail}`,
						});
					}
				}),
			);
			if (targets.length === 0) await activeCs.refreshSessions();
			return { handled: true };
		}
		if (msg.type === "search_sessions") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			await this.ensureAttached(this.activeEngine);
			const searchable = Array.from(this.attached.values()).filter((entry) => entry.cs?.searchSessions);
			if (searchable.length === 0) {
				const fallback = (await this.options.sessionDirectory?.searchSessions(msg.query)) ?? [];
				this.options.send({
					type: "session_search_results",
					reqId: msg.reqId,
					query: msg.query,
					ok: true,
					results: fallback,
				});
				return { handled: true };
			}
			const prev = this.pendingSearches.get(msg.reqId);
			if (prev) clearTimeout(prev.timer);
			const timer = setTimeout(() => void this.flushPendingSearch(msg.reqId), 3000);
			this.pendingSearches.set(msg.reqId, {
				reqId: msg.reqId,
				query: msg.query,
				expected: new Set(searchable.map((e) => e.engine)),
				received: new Set(),
				results: [],
				anyOk: false,
				timer,
			});
			for (const entry of searchable) {
				void entry.cs!.searchSessions(msg.query, msg.reqId).catch(() => {
					const pending = this.pendingSearches.get(msg.reqId);
					if (!pending) return;
					pending.received.add(entry.engine);
					if (pending.received.size >= pending.expected.size) {
						void this.flushPendingSearch(msg.reqId);
					}
				});
			}
			return { handled: true };
		}
		if (msg.type === "set_cwd") {
			const activeCs = await this.ensureAttached(effectiveEngine);
			return withService(effectiveEngine, activeCs);
		}
		if (msg.type === "remove_project") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			const targetKey = normalizePathKey(msg.path);
			this.frames.removeProject(targetKey);
			const activeCs = await this.ensureAttached(this.activeEngine);
			for (const entry of this.attached.values()) {
				if (entry.engine !== this.activeEngine && entry.cs) {
					void entry.cs.removeProject(msg.path).catch(() => {});
				}
			}
			return { handled: false, targetCs: activeCs };
		}
		if (msg.type === "delete_project_sessions") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			const knownEngines = (await this.options.sessionDirectory?.knownEnginesForProject(msg.path)) ?? [];
			this.frames.clearProjectSessionRows(msg.path);
			this.options.send({ type: "session_rows", project: msg.path, rows: [] });
			for (const eng of knownEngines) {
				if (!this.attached.has(eng) && eng !== this.activeEngine) {
					try {
						const probe = eng === "pi" ? { installed: true } : await this.options.probeEngine(eng);
						if (probe.installed) await this.ensureAttached(eng);
					} catch {}
				}
			}
			const activeCs = await this.ensureAttached(this.activeEngine);
			for (const entry of this.attached.values()) {
				if (entry.engine !== this.activeEngine && entry.cs?.deleteProjectSessions) {
					void entry.cs.deleteProjectSessions(msg.path).catch(() => {});
				}
			}
			return { handled: false, targetCs: activeCs };
		}
		if (msg.type === "rename_project") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			const targetKey = normalizePathKey(msg.path);
			const trimmedName = msg.name.trim();
			this.frames.renameProject(targetKey, trimmedName);
			const activeCs = await this.ensureAttached(effectiveEngine);
			for (const entry of this.attached.values()) {
				if (entry.engine !== effectiveEngine && entry.cs?.renameProject) {
					void entry.cs.renameProject(msg.path, msg.name).catch(() => {});
				}
			}
			return withService(effectiveEngine, activeCs);
		}
		return withService(effectiveEngine, await this.ensureAttached(effectiveEngine));
	}

	dispose(): void {
		this.disposed = true;
		for (const entry of this.attached.values()) {
			try {
				entry.service.detach(this.options.clientId, entry.sink);
			} catch {}
		}
		this.attached.clear();
		this.frames.clear();
		this.convEngineMap.clear();
		this.sessionEngineMap.clear();
		this.nativeCliConvIds.clear();
		this.nativeCliSessionKeys.clear();
		this.nativeCliConvOwners.clear();
		this.nativeCliSessionOwners.clear();
		this.requestedProjectPaths.clear();
		for (const pending of this.pendingSearches.values()) {
			clearTimeout(pending.timer);
		}
		this.pendingSearches.clear();
		this.pendingHandoffs.clear();
	}
}
