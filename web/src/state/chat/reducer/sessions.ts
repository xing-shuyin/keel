import type { SessionSummary } from "../../../types";
import { writeCachedProjects } from "../project-removal";
import {
	clearCachedSession,
	clearCachedSessionsForProject,
	normalizeSessionPathKey,
	writeCachedConversations,
	writeCachedSessions,
} from "../session-cache";
import type { Action, ChatState } from "../types";

export function reduceSessions(state: ChatState, action: Action): ChatState | undefined {
	switch (action.type) {
		case "sync_cached_sessions":
			return { ...state, sessions: action.sessions };
		case "optimistic_delete_session": {
			const target = normalizeSessionPathKey(action.path);
			if (!target) return state;
			clearCachedSession(action.path, state.state?.cwd, "all");
			const nextSessions = state.sessions.filter((s) => normalizeSessionPathKey(s.path) !== target);
			let nextProjectSessions = state.projectSessions;
			if (state.projectSessions) {
				let changed = false;
				const updated: Record<string, SessionSummary[]> = {};
				for (const [projKey, list] of Object.entries(state.projectSessions)) {
					const filtered = list.filter((s) => normalizeSessionPathKey(s.path) !== target);
					if (filtered.length !== list.length) {
						changed = true;
						clearCachedSession(action.path, projKey, "all");
					}
					updated[projKey] = filtered;
				}
				if (changed) nextProjectSessions = updated;
			}
			return {
				...state,
				sessions: nextSessions,
				projectSessions: nextProjectSessions,
			};
		}
		case "optimistic_delete_project_sessions": {
			const normTarget = normalizeSessionPathKey(action.cwd);
			if (!normTarget) return state;
			clearCachedSessionsForProject(action.cwd);
			const isCurrent = normalizeSessionPathKey(state.state?.cwd) === normTarget;
			return {
				...state,
				...(isCurrent ? { sessions: [] } : {}),
				projectSessions: {
					...state.projectSessions,
					[normTarget]: [],
				},
			};
		}
		case "session_patched": {
			const normTarget = normalizeSessionPathKey(action.cwd);
			const pathKey = normalizeSessionPathKey(action.path);
			if (!pathKey) return state;
			const applyPatch = (list: SessionSummary[]): SessionSummary[] => {
				let found = false;
				const next = list.map((s) => {
					if (normalizeSessionPathKey(s.path) !== pathKey) return s;
					found = true;
					return {
						...s,
						...(action.name !== undefined ? { name: action.name, displayName: action.name } : {}),
						...(action.pinned !== undefined ? { pinned: action.pinned } : {}),
					};
				});
				if (!found && action.session) {
					next.unshift(action.session);
				}
				return next;
			};
			const isCurrent = !normTarget || normalizeSessionPathKey(state.state?.cwd) === normTarget;
			const nextSessions = isCurrent ? applyPatch(state.sessions) : state.sessions;
			if (isCurrent) writeCachedSessions(state.state?.cwd, nextSessions, "all");
			let nextProjectSessions = state.projectSessions;
			if (normTarget) {
				const prevList = state.projectSessions?.[normTarget];
				if (prevList || action.session) {
					const patchedList = applyPatch(prevList ?? []);
					writeCachedSessions(action.cwd, patchedList, "all");
					nextProjectSessions = {
						...state.projectSessions,
						[normTarget]: patchedList,
					};
				}
			}
			return {
				...state,
				sessions: nextSessions,
				projectSessions: nextProjectSessions,
			};
		}
		case "sessions": {
			const targetCwd = action.cwd ?? (action as { targetCwd?: string }).targetCwd;
			const isCurrent = !targetCwd || normalizeSessionPathKey(targetCwd) === normalizeSessionPathKey(state.state?.cwd);
			if (action.partial) return applyPartialSessions(state, { isCurrent, targetCwd, sessions: action.sessions });
			const withHasMore = (key: string) => {
				const prev = state.projectSessionsHasMore ?? {};
				if (Boolean(prev[key]) === Boolean(action.hasMore)) return state.projectSessionsHasMore;
				const next = { ...prev };
				if (action.hasMore) next[key] = true;
				else delete next[key];
				return next;
			};
			const cleared = (key: string | undefined) =>
				key && state.projectSessionsPartial?.[key]
					? omitKey(state.projectSessionsPartial, key)
					: state.projectSessionsPartial;
			if (isCurrent) {
				writeCachedSessions(state.state?.cwd, action.sessions, "all");
				const normCurrent = normalizeSessionPathKey(state.state?.cwd);
				return {
					...state,
					sessions: action.sessions,
					projectSessions: normCurrent
						? {
								...state.projectSessions,
								[normCurrent]: action.sessions,
							}
						: state.projectSessions,
					projectSessionsHasMore: normCurrent ? withHasMore(normCurrent) : state.projectSessionsHasMore,
					projectSessionsPartial: cleared(normCurrent),
				};
			}
			writeCachedSessions(targetCwd, action.sessions, "all");
			const normTarget = normalizeSessionPathKey(targetCwd);
			return {
				...state,
				projectSessions: {
					...state.projectSessions,
					[normTarget]: action.sessions,
				},
				projectSessionsHasMore: withHasMore(normTarget),
				projectSessionsPartial: cleared(normTarget),
			};
		}
		case "conversations":
			writeCachedConversations({
				conversations: action.conversations,
				elsewhere: action.elsewhere ?? [],
				activeConversationId: action.activeId,
			});
			return {
				...state,
				conversations: action.conversations,
				elsewhere: action.elsewhere ?? [],
				activeConversationId: action.activeId,
			};
		case "projects": {
			writeCachedProjects(action.projects);
			return { ...state, projects: action.projects };
		}
		case "session_search_result":
			return { ...state, sessionSearch: action.result };
		default:
			return undefined;
	}
}

function omitKey(map: Record<string, boolean>, key: string): Record<string, boolean> {
	if (!(key in map)) return map;
	const next = { ...map };
	delete next[key];
	return next;
}

/**
 * 预热帧（`sessions.partial`，来自持久化索引）：**只填空，不当答复**。
 * - 已经有列表（权威结果或更早的缓存）就不动它——预热帧不能把已渲染的行改小；
 * - `hasMore` 也不据它来判（它只覆盖「跑过的引擎」，条数没有权威性）；
 * - 记一个 `projectSessionsPartial` 标记，让 `use-session-list-requests` 不把它当回执
 *   （否则一份不全的答案会终止等待与重试，正是 #1132 的那类问题）。
 */
function applyPartialSessions(
	state: ChatState,
	input: { isCurrent: boolean; targetCwd?: string; sessions: SessionSummary[] },
): ChatState {
	const normTarget = input.targetCwd
		? normalizeSessionPathKey(input.targetCwd)
		: normalizeSessionPathKey(state.state?.cwd);
	const currentList = input.isCurrent ? state.sessions : (state.projectSessions?.[normTarget] ?? []);
	if (currentList.length > 0) return state;
	if (input.sessions.length === 0) return state;
	const projectSessions = { ...state.projectSessions, [normTarget]: input.sessions };
	return {
		...state,
		...(input.isCurrent ? { sessions: input.sessions } : {}),
		projectSessions,
		projectSessionsPartial: { ...state.projectSessionsPartial, [normTarget]: true },
	};
}
