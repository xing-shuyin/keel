import { mergeEarlierPage } from "../../../history-window";
import { reconcileOptimisticPromptEchoes, reconcileOptimisticQueue } from "../../../optimistic-queue";
import { PROTOCOL_VERSION } from "../../../protocol-version";
import type { UiState } from "../../../types";
import type { Action, ChatState } from "../types";
import { pruneLiveOutputs, pruneToolStatuses } from "./helpers";

const MAX_CACHED_STATES = 8;

function normNav(value: string | undefined): string {
	return (value ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function sameNavIdentity(target: string, candidate: string | undefined): boolean {
	if (!target || !candidate) return false;
	return target === candidate || candidate.includes(target) || target.includes(candidate);
}

/**
 * 正在切会话时，只允许目标对话的快照落地：服务端队列里旧切换的完成帧可以迟到，
 * 但它不能把用户刚选的新目标盖回去（只回填缓存，等目标帧）。
 */
function snapshotMatchesPendingNav(
	transition: ChatState["transition"],
	incoming: UiState,
	currentId: string | undefined,
): boolean {
	if (!transition || (transition.kind !== "session" && transition.kind !== "conversation")) return true;
	const incomingId = normNav(incoming.conversationId);
	// 当前对话自己的刷新帧仍然落地（切换失败时不能把原对话冻住）；只拦其它非目标对话的旧帧。
	if (currentId && incomingId === normNav(currentId)) return true;
	const target = normNav(transition.target);
	if (!target) return true;
	if (transition.kind === "conversation") return incomingId === target;
	return [incoming.sessionId, incoming.sessionFile, incoming.conversationId].some((value) =>
		sameNavIdentity(target, normNav(value)),
	);
}

function upsertCachedState(
	prevCache: Record<string, UiState> | undefined,
	prevOrder: string[] | undefined,
	ui: UiState | null | undefined,
): { cachedStates: Record<string, UiState>; cachedStateOrder: string[] } {
	const nextCache: Record<string, UiState> = prevCache ? { ...prevCache } : {};
	const nextOrder = (prevOrder ?? []).filter((id) => id in nextCache);
	if (!ui?.conversationId) {
		return { cachedStates: nextCache, cachedStateOrder: nextOrder };
	}
	const id = ui.conversationId;
	nextCache[id] = ui;
	const idx = nextOrder.indexOf(id);
	if (idx >= 0) nextOrder.splice(idx, 1);
	nextOrder.push(id);
	while (nextOrder.length > MAX_CACHED_STATES) {
		const oldest = nextOrder.shift();
		if (oldest && oldest !== id) delete nextCache[oldest];
	}
	return { cachedStates: nextCache, cachedStateOrder: nextOrder };
}

function mergePreservedEarlierWindow(cached: UiState | undefined, incoming: UiState): UiState {
	if (!cached || cached.conversationId !== incoming.conversationId) return incoming;
	const incStart = incoming.historyStart ?? 0;
	const cachedStart = cached.historyStart ?? 0;
	if (incStart <= 0 || cachedStart >= incStart) return incoming;
	if (
		incoming.historyGeneration &&
		cached.historyGeneration &&
		incoming.historyGeneration !== cached.historyGeneration
	) {
		return incoming;
	}
	const incFirstId = incoming.messages[0]?.id;
	if (!incFirstId) return incoming;
	const joinIdx = cached.messages.findIndex((m) => m.id === incFirstId);
	if (joinIdx <= 0) return incoming;
	const prefix = cached.messages.slice(0, joinIdx);
	return {
		...incoming,
		messages: [...prefix, ...incoming.messages],
		historyStart: cachedStart,
		historyTotal: Math.max(incoming.historyTotal ?? 0, prefix.length + incoming.messages.length),
	};
}

function nextReaskConversationId(prev: string | null, next: UiState): string | null {
	if (!prev) return null;
	if (next.conversationId !== prev) return null;
	if (next.messages.length > 0 || Boolean(next.streamingMessage) || next.isStreaming) return null;
	return prev;
}

export function reduceSnapshots(state: ChatState, action: Action): ChatState | undefined {
	switch (action.type) {
		case "status":
			return {
				...state,
				status: action.status,
				ready: action.status === "open" ? state.ready : false,
				terminals: action.status === "closed" ? [] : state.terminals,
				hostMetrics: action.status === "closed" ? null : state.hostMetrics,
				latencyMs: action.status === "open" ? state.latencyMs : null,
			};
		case "host_metrics":
			return {
				...state,
				...(action.metrics !== undefined ? { hostMetrics: action.metrics } : {}),
				...(action.latencyMs !== undefined ? { latencyMs: action.latencyMs } : {}),
			};
		case "ready": {
			const engineChanged = Boolean(state.engine && action.engine && state.engine !== action.engine);
			return {
				...state,
				// 每次握手 +1：重连后侧栏要能认出「这次是新的连接」（#1041）。
				connectionEpoch: (state.connectionEpoch ?? 0) + 1,
				serverVersion: action.serverVersion,
				engine: action.engine,
				appVersion: action.appVersion,
				managed: action.managed === true,
				tabs: action.tabs,
				ready: true,
				...(action.engines ? { engines: action.engines } : {}),
				...(engineChanged
					? ({
							models: [],
							defaultModel: null,
							dshPresets: null,
							dshPermission: null,
							claudePermission: null,
						} satisfies Partial<ChatState>)
					: {}),
				...(typeof action.latencyMs === "number" && state.latencyMs == null ? { latencyMs: action.latencyMs } : {}),
				protocolMismatch: action.protocolVersion !== undefined && action.protocolVersion !== PROTOCOL_VERSION,
			};
		}
		case "engines_status":
			return { ...state, engines: action.engines };
		case "snapshot": {
			const incoming = action.state;
			// 后台完成帧只更新已存在的缓存，不改变当前对话，也不刷新 LRU 顺序。
			if (action.cacheOnly && state.state?.conversationId !== incoming.conversationId) {
				const cached = state.cachedStates?.[incoming.conversationId];
				if (!cached || incoming.rev < cached.rev) return state;
				const merged = mergePreservedEarlierWindow(cached, incoming);
				return {
					...state,
					cachedStates: { ...state.cachedStates, [incoming.conversationId]: merged },
				};
			}
			// `transition.target` 若为目标 sessionKey.id，则允许其快照落地（即使它与 conversationId 不同）。
			const targetMatchesKey = Boolean(
				state.transition?.target &&
				incoming.sessionKey &&
				normNav(state.transition.target) === normNav(incoming.sessionKey.id),
			);
			if (
				!targetMatchesKey &&
				!snapshotMatchesPendingNav(state.transition, incoming, state.state?.conversationId)
			) {
				const cached = upsertCachedState(state.cachedStates, state.cachedStateOrder, incoming);
				return { ...state, ...cached };
			}
			const prevConvId = state.state?.conversationId;
			const normPath = (s?: string) => (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			let nextTransition = state.transition;
			if (nextTransition) {
				const normTarget = normPath(nextTransition.target);
				const normSessionFile = normPath(action.state.sessionFile);
				const normConvId = normPath(action.state.conversationId);
				const normSessionId = normPath(action.state.sessionId);

				if (nextTransition.phase === "done" || nextTransition.phase === "error") {
					nextTransition = null;
				} else if (nextTransition.kind === "cwd" && normPath(action.state.cwd) === normTarget) {
					nextTransition = null;
				} else if (
					nextTransition.kind === "session" &&
					(normSessionFile === normTarget ||
						normSessionId === normTarget ||
						normConvId === normTarget ||
						(normSessionId && (normSessionId.includes(normTarget) || normTarget.includes(normSessionId))) ||
						(normSessionFile &&
							(normSessionFile.includes(normTarget) ||
								normSessionFile.endsWith("/" + normTarget) ||
								normTarget.endsWith("/" + normSessionFile))))
				) {
					nextTransition = null;
				} else if (nextTransition.kind === "conversation" && normConvId === normTarget) {
					nextTransition = null;
				} else if (
					nextTransition.kind === "new_chat" &&
					(!prevConvId || action.state.conversationId !== prevConvId || action.state.messages.length === 0)
				) {
					nextTransition = null;
				}
			}
			const withPrevSaved =
				state.state && state.state.conversationId !== action.state.conversationId
					? upsertCachedState(state.cachedStates, state.cachedStateOrder, state.state)
					: { cachedStates: state.cachedStates, cachedStateOrder: state.cachedStateOrder };
			const windowMerged = mergePreservedEarlierWindow(
				withPrevSaved.cachedStates?.[action.state.conversationId],
				action.state,
			);
			const echoReconciled = reconcileOptimisticPromptEchoes(state.optimisticQueue, windowMerged);
			const reconciled = reconcileOptimisticQueue(echoReconciled.tracker, echoReconciled.state);
			const nextCache = upsertCachedState(withPrevSaved.cachedStates, withPrevSaved.cachedStateOrder, reconciled.state);
			return {
				...state,
				ready: true,
				state: reconciled.state,
				...(reconciled.state.sessionKey ? { activeSessionKey: reconciled.state.sessionKey } : {}),
				stateFromCache: false,
				...nextCache,
				optimisticQueue: reconciled.tracker,
				transition: nextTransition,
				reaskConversationId: nextReaskConversationId(state.reaskConversationId, reconciled.state),
				approval: reconciled.state.pendingApproval ?? null,
				approvals:
					reconciled.state.pendingApprovals ??
					(reconciled.state.pendingApproval ? [reconciled.state.pendingApproval] : []),
				activeConversationId: reconciled.state.conversationId,
				liveOutputs: pruneLiveOutputs(state.liveOutputs, reconciled.state),
				toolStatuses: pruneToolStatuses(state.toolStatuses, reconciled.state),
			};
		}
		case "earlier_messages": {
			const ui = state.state;
			const d = action.msg;
			if (!ui || ui.conversationId !== d.conversationId) return state;
			const merged = mergeEarlierPage(ui, d);
			if (!merged) return state;
			return {
				...state,
				state: merged,
				...upsertCachedState(state.cachedStates, state.cachedStateOrder, merged),
			};
		}
		case "switch_cached_state": {
			const saved = upsertCachedState(state.cachedStates, state.cachedStateOrder, state.state);
			const hit = saved.cachedStates[action.conversationId];
			if (!hit) return state;
			const nextCache = upsertCachedState(saved.cachedStates, saved.cachedStateOrder, hit);
			return {
				...state,
				state: hit,
				stateFromCache: true,
				...nextCache,
				transition: null,
				reaskConversationId: nextReaskConversationId(state.reaskConversationId, hit),
				approval: hit.pendingApproval ?? null,
				approvals: hit.pendingApprovals ?? (hit.pendingApproval ? [hit.pendingApproval] : []),
				activeConversationId: hit.conversationId,
				liveOutputs: pruneLiveOutputs(state.liveOutputs, hit),
				toolStatuses: pruneToolStatuses(state.toolStatuses, hit),
			};
		}
		case "snapshot_delta": {
			const ui = state.state;
			const d = action.msg;
			// 后台完成帧接着缓存基线追加；当前会话已经切过去时走下面的正常路径。
			if (action.cacheOnly && ui?.conversationId !== d.conversationId) {
				const cached = state.cachedStates?.[d.conversationId];
				if (!cached || cached.rev !== d.baseRev) return state;
				const merged: UiState = {
					...cached,
					...d.state,
					messages: d.appended.length > 0 ? [...cached.messages, ...d.appended] : cached.messages,
				};
				return {
					...state,
					cachedStates: { ...state.cachedStates, [d.conversationId]: merged },
				};
			}
			if (!ui || ui.conversationId !== d.conversationId || ui.rev !== d.baseRev) return state;
			const rawMerged: UiState = {
				...ui,
				...d.state,
				messages: d.appended.length > 0 ? [...ui.messages, ...d.appended] : ui.messages,
			};
			const echoReconciled = reconcileOptimisticPromptEchoes(state.optimisticQueue, rawMerged);
			const reconciled = reconcileOptimisticQueue(echoReconciled.tracker, echoReconciled.state);
			const merged = reconciled.state;
			return {
				...state,
				ready: true,
				state: merged,
				...(merged.sessionKey ? { activeSessionKey: merged.sessionKey } : {}),
				stateFromCache: false,
				...upsertCachedState(state.cachedStates, state.cachedStateOrder, merged),
				reaskConversationId: nextReaskConversationId(state.reaskConversationId, merged),
				optimisticQueue: reconciled.tracker,
				approval: merged.pendingApproval !== undefined ? (merged.pendingApproval ?? null) : state.approval,
				approvals: merged.pendingApprovals ?? state.approvals,
				// 共享视图下侧栏行以稳定 sessionId（key.id）标识，激活态对齐到当前正在看的会话，避免高亮丢在本地空白草稿上。
				activeConversationId: merged.sharedConversation
					? merged.sessionId || merged.conversationId
					: merged.conversationId,
				liveOutputs: pruneLiveOutputs(state.liveOutputs, merged),
				toolStatuses: pruneToolStatuses(state.toolStatuses, merged),
			};
		}
		default:
			return undefined;
	}
}
