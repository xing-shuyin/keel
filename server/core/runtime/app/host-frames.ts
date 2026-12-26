import type { TransportPort } from "../contracts/ports.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { ProjectSource } from "../adapters/state/index.js";
import { pushProjects } from "../domains/projects/index.js";
import { refreshSessions, sessionListLimitOf, type HistoryEntry } from "../domains/history/index.js";
import type { ModelPusher } from "../domains/models/index.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { DEFAULT_CONV_TITLE } from "../agent-formatters.js";
import type { ServerMessage } from "../../../../shared/protocol.js";
import type { NativeCliPort } from "../contracts/native-cli.js";
import type { MobileNotificationEvent } from "../mobile-notification-events.js";
import type { TerminalHost } from "../domains/terminals/index.js";
import type { ClientFrames, ClientRuntime } from "./client-runtime.js";
import { emitPiShadowSessionRows } from "./session-rows.js";
import { normalizePathKey } from "../projects-schema.js";

/** Build the `ClientFrames` push surface for a connected `ClientRuntime`. */
export function buildClientFrames(opts: {
	transport: TransportPort;
	stateStore: SettingsStorePort;
	clientId: string;
	runtime: ClientRuntime;
	projectSource: ProjectSource;
	modelPusher: ModelPusher;
}): ClientFrames {
	const { transport, stateStore, clientId, runtime, projectSource, modelPusher } = opts;
	let settingsFramePush: (() => void) | undefined;
	/**
	 * 最近一次成功扫盘的条目（按项目归一化键缓存）：运行态刷新只重发 `session_rows`，不重扫磁盘；
	 * 首次未扫过的项目不拿空占位帧充当完整答案（那会把历史行清空并让列表请求误判已答）。
	 */
	const cachedScans = new Map<string, { cwd: string; entries: HistoryEntry[]; hasMore: boolean }>();
	/** 同项目同条数的扫盘合并成一次：连接首推、`list_sessions` 与回合补推不重复读盘。 */
	const scanJobs = new Map<string, { limit: number; promise: Promise<void> }>();
	const isPinned = (owner: string, file: string) => stateStore.isSessionPinned(owner, file);
	/** 行投影的输入事实：以注册表里的实时队列补上 pending（旧 conversations 帧退场后它不能再丢）。 */
	const liveFacts = () => {
		const facts = runtime.surface().conversations().facts();
		const registry = (runtime as unknown as { registry?: { get(id: string): Conversation | undefined } }).registry;
		if (!registry) return facts;
		return facts.map((fact) => {
			const conv = registry.get(fact.id);
			if (!conv) return fact;
			const pending = fact.completionPending ?? conv.queues.total() > 0;
			return pending === fact.completionPending ? fact : { ...fact, completionPending: pending };
		});
	};
	const emitSessionRows = (scan: {
		cwd: string;
		entries: readonly HistoryEntry[];
		hasMore: boolean;
		requestId?: string;
	}): void => {
		emitPiShadowSessionRows({
			transport,
			cwd: scan.cwd,
			entries: scan.entries,
			facts: liveFacts(),
			isPinned,
			...(scan.hasMore ? { hasMore: true } : {}),
			elsewhere: runtime.options.elsewhere?.() ?? [],
			...(scan.requestId ? { requestId: scan.requestId } : {}),
		});
	};
	const runScan = async (targetCwd: string, limit: number): Promise<void> => {
		// 「解析不出会话目录」= 这次没有答案，不是「这个项目没有历史」（#1132）：
		// 空帧是**权威答案**，客户端收到就会把已渲染的历史行清掉。真没有历史的项目走的是
		// `scanHistory` 的空目录分支（`entries: []`），两种语义不能共用一条出口。
		const { root, matchCwd } = runtime.historyScanFor(targetCwd);
		if (!root) return;
		// 同一项目可能同时有两轮扫盘（回合收尾的补推 + 用户展开触发的 list_sessions）：
		// 取一个代次，出帧前由帧层自己判「还有没有更新的答案已经发出去了」。
		const generation = runtime.beginSessionScan(targetCwd);
		const result = await refreshSessions({
			root,
			...(matchCwd ? { matchCwd } : {}),
			cwd: targetCwd,
			transport,
			state: runtime.historyState(),
			limit,
			// 按 mtime 看前 N 条之外多看几条：前 N 条里 cwd 对不上的条目才不会被当成「就是这些了」。
			scanOverscan: 4,
			isCurrent: () => runtime.shouldDeliverSessionFrame(targetCwd, generation),
		});
		const scanState = runtime.historyState();
		for (const [file, state] of result.states) scanState.set(file, state);
		// `skipped` = 读不到目录；`!sent` = 通道关了 / 被更新的扫描顶掉。两种都没帧。
		if (!result.sent) return;
		runtime.noteSessionFrameDelivered(targetCwd, generation);
		// 会话行（设计稿 §5）：停发旧 `sessions` 帧后，这是历史列表与运行列表的唯一帧。
		const reqKey = normalizePathKey(targetCwd);
		const requestId = runtime.sessionListRequestIds?.get(reqKey);
		if (requestId) runtime.sessionListRequestIds.delete(reqKey);
		const scan = {
			cwd: targetCwd,
			entries: result.entries,
			hasMore: result.hasMore,
			...(requestId ? { requestId } : {}),
		};
		cachedScans.set(reqKey, scan);
		emitSessionRows(scan);
	};
	const pushSessionsFor = async (targetCwd: string, requestId?: string): Promise<void> => {
		if (requestId) runtime.sessionListRequestIds?.set(normalizePathKey(targetCwd), requestId);
		// 客户端请求过这个项目后，回合收尾才知道该自动补推哪一份历史列表。
		runtime.noteSessionsRequested(targetCwd);
		// 条数是前端 `list_sessions.limit` 按项目设的（`setSessionListLimit`）：帧出口只按它截断，`hasMore` 跟着算。
		const limit = sessionListLimitOf(runtime.sessionLimits, targetCwd);
		const key = normalizePathKey(targetCwd);
		const existing = scanJobs.get(key);
		if (existing && existing.limit === limit) {
			await existing.promise;
			if (requestId && runtime.sessionListRequestIds?.has(key)) {
				// 复用的扫描已经出过帧，没被它消费：立即用缓存行重发一次带 requestId 的会话行帧。
				const cached = cachedScans.get(key);
				if (cached) {
					runtime.sessionListRequestIds.delete(key);
					emitSessionRows({ ...cached, requestId });
					return;
				}
			}
			return;
		}
		const promise = runScan(targetCwd, limit).finally(() => {
			if (scanJobs.get(key)?.promise === promise) scanJobs.delete(key);
		});
		scanJobs.set(key, { limit, promise });
		return promise;
	};
	const frames: ClientFrames = {
		pushSettings: () => settingsFramePush?.(),
		pushDefaultModel: () => {
			const modelId = stateStore.getDefaultModel("pi") ?? null;
			if (!transport.isClosed()) transport.send({ type: "default_model", modelId });
		},
		pushProjects: async () => {
			await pushProjects({ transport, clientId, cwd: runtime.cwd, source: projectSource });
		},
		refreshSessions: async (requestId?: string) => {
			if (!runtime.cwd) return;
			await pushSessionsFor(runtime.cwd, requestId);
		},
		// 侧栏展开非当前项目或钉子落在目标项目时，按 targetCwd 扫对应的会话目录并推帧。
		refreshSessionsFor: async (targetCwd: string, requestId?: string) => {
			// 两个分支的根与归属过滤都由 `historyScanFor(targetCwd)` 定：不再分「当前项目走 historyRoot、
			// 其他项目走 historyRootFor」（两份解析就有两套口径）。
			await pushSessionsFor(targetCwd, requestId);
		},
		// 运行态 / 激活对话 / elsewhere 变化：用缓存条目 + 当前事实重发 `session_rows`（不重扫磁盘）。
		resendSessionRows: () => {
			if (transport.isClosed()) return;
			const currentCwd = runtime.cwd;
			const currentKey = normalizePathKey(currentCwd);
			if (currentCwd && currentKey && !cachedScans.has(currentKey)) {
				// 首次未扫盘：只触发扫描（同条数合并），不拿空 entries 拼“完整行帧”去顶掉客户端已有历史。
				void pushSessionsFor(currentCwd).catch(() => {});
			}
			for (const scan of cachedScans.values()) emitSessionRows(scan);
		},
		listModels: () => {
			void modelPusher.push();
		},
	};
	return Object.assign(frames, {
		bindSettingsPush: (push: (() => void) | undefined) => {
			settingsFramePush = push;
		},
	});
}

/** Auto-title a newly created conversation from the first user prompt line. */
export function applyPromptAutoTitle(conv: Conversation, text: string): void {
	if ((conv.meta.title === "新对话" || conv.meta.title === "New Chat") && text.trim()) {
		const first = text.trim().split("\n")[0].trim();
		const clean = first.length > 30 ? `${first.slice(0, 30)}…` : first;
		if (clean) conv.rename(clean);
	}
}

/** 从磁盘转录恢复标题：属于打开时的元数据还原，不能算用户编辑（绝不传 `now` 推高 `lastEditedAt`）。 */
export function restoreTranscriptTitle(conv: Conversation, transcriptTitle: string | undefined): boolean {
	if (conv.meta.kind !== "user" || !conv.meta.sessionFile || conv.meta.title !== DEFAULT_CONV_TITLE) return false;
	if (!transcriptTitle || transcriptTitle === DEFAULT_CONV_TITLE) return false;
	conv.rename(transcriptTitle);
	return true;
}

/** Flush the owning runtime and any cross-client peer holding the conversation. */
export function flushConversationAndPeer(
	runtime: ClientRuntime,
	conv: Conversation,
	findRuntime?: (clientId: string) => ClientRuntime | undefined,
): void {
	runtime.publisher.flush({ forceFull: true });
	runtime.pushConversations();
	const currentClientId = conv.meta.clientId;
	if (currentClientId && currentClientId !== runtime.clientId) {
		const target = findRuntime?.(currentClientId);
		if (target) {
			target.publisher.flush({ forceFull: true });
			target.pushConversations();
		}
	}
}

export interface CoreNativeCliSinks {
	/** 每对话一支的终端管理器（宿主 `TerminalManager`）；`cwd` 只用于懒建时定工作区根。 */
	terminalOf(conversationId: string, cwd?: string): unknown;
	/** 出帧（宿主事件驱动的帧：`native_cli_event` / `native_cli_prompt_submitted`）。 */
	emit(msg: ServerMessage): void;
	/** 状态/归属变了：刷快照 + 推 `session_rows` 帧。 */
	publish(): void;
	/** 历史列表重扫（标题写回 / 新转录落盘之后）。 */
	refreshSessions(): void;
	renameConversation?(conversationId: string, title: string): void;
	/** 「继承当前对话模型」开关：客户端设置里的开关 + 当前对话的模型，两者都只有宿主知道。 */
	inheritModel(preset: string): { provider: string; id: string } | undefined;
	/** 手机通知（手机不在浏览器里，只能由引擎级回调送出去）；缺省 = 不推手机。 */
	notifyMobile?(event: Omit<MobileNotificationEvent, "clientId">): void;
}

/** Build the optional `nativeCli` host port for a `ClientRuntime`. */
export function buildNativeCliPort(opts: {
	factory:
		| ((deps: {
				terminalOf: (conversationId: string, cliCwd?: string) => ReturnType<TerminalHost["managerFor"]>;
				emit: (msg: any) => void;
				publish: () => void;
				refreshSessions: () => void;
				renameConversation: (conversationId: string, title: string) => void;
				inheritModel: (preset: string) => { provider: string; id: string } | undefined;
				notifyMobile?: (event: Omit<MobileNotificationEvent, "clientId">) => void;
		  }) => NativeCliPort)
		| undefined;
	terminalHost: TerminalHost;
	cwd: string;
	transport: TransportPort;
	runtime: ClientRuntime;
	frames: ClientFrames;
	stateStore: SettingsStorePort;
	clientId: string;
	activeSessionModel: () => { provider: string; id: string } | undefined;
	notifyMobile?: (event: MobileNotificationEvent) => void;
}): NativeCliPort | undefined {
	const {
		factory,
		terminalHost,
		cwd,
		transport,
		runtime,
		frames,
		stateStore,
		clientId,
		activeSessionModel,
		notifyMobile,
	} = opts;
	return factory?.({
		terminalOf: (conversationId, cliCwd) => terminalHost.managerFor(conversationId, cliCwd ?? cwd),
		emit: (msg) => {
			if (!transport.isClosed()) transport.send(msg);
		},
		publish: () => {
			if (runtime.isDisposed()) return;
			runtime.publisher.request();
			runtime.pushConversations();
		},
		refreshSessions: () => void frames.refreshSessions(),
		renameConversation: (conversationId, title) => runtime.registry.get(conversationId)?.rename(title),
		inheritModel: (preset) => {
			const inherit = stateStore.getSettingsSnapshot(clientId).nativeCliInheritModel as
				Record<string, boolean | undefined> | undefined;
			if (!inherit?.[preset]) return undefined;
			return activeSessionModel();
		},
		...(notifyMobile
			? {
					notifyMobile: (event) => notifyMobile({ ...event, clientId }),
				}
			: {}),
	});
}
