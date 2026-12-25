import type { ElsewhereRunning } from "../../../../../shared/protocol-conversations.js";
import type { SessionRow } from "../../../../../shared/session.js";
import { writeCachedProjects } from "../project-removal";
import { normalizeSessionPathKey } from "../session-cache";
import type { Action, ChatState } from "../types";

export function reduceSessions(state: ChatState, action: Action): ChatState | undefined {
	switch (action.type) {
		case "view_changed": {
			if (action.activeKey) {
				return { ...state, activeSessionKey: action.activeKey };
			}
			// 共享视图没有 activeKey 时保留共享身份；其余情况清空旧 activeSessionKey。
			if (!action.shared && !state.state?.sharedConversation) {
				return { ...state, activeSessionKey: undefined };
			}
			return state;
		}
		// 会话行（一条会话一行）：按项目归一化键存（行 + 分页下界），侧栏唯一行数据源。
		// 当前活动对话只认快照的 `sessionKey`，跨端运行信息就在各行的 `activity.elsewhere` 里。
		case "session_rows": {
			const projectKey = normalizeSessionPathKey(action.project) || action.project;
			return {
				...state,
				sessionRows: {
					...state.sessionRows,
					[projectKey]: {
						rows: action.rows,
						...(action.hasMore ? { hasMore: true } : {}),
						...(action.requestId ? { requestId: action.requestId } : {}),
					},
				},
				elsewhere: elsewhereFromRows(action.rows),
			};
		}
		case "optimistic_delete_session": {
			const target = normalizeSessionPathKey(action.path);
			if (!target) return state;
			// 行帧同步摘掉这一行（按转录地址或会话 id 命中）：删除后不用等服务器重发整帧。
			let nextSessionRows = state.sessionRows;
			if (state.sessionRows) {
				let changed = false;
				const updated: NonNullable<ChatState["sessionRows"]> = {};
				for (const [projKey, frame] of Object.entries(state.sessionRows)) {
					const rows = frame.rows.filter(
						(row) =>
							normalizeSessionPathKey(row.address ?? "") !== target && row.key.id.trim().toLowerCase() !== target,
					);
					if (rows.length !== frame.rows.length) {
						changed = true;
						updated[projKey] = { ...frame, rows };
					} else {
						updated[projKey] = frame;
					}
				}
				if (changed) nextSessionRows = updated;
			}
			return state.sessionRows && nextSessionRows !== state.sessionRows
				? { ...state, sessionRows: nextSessionRows }
				: state;
		}
		case "optimistic_delete_project_sessions": {
			const normTarget = normalizeSessionPathKey(action.cwd);
			if (!normTarget) return state;
			return state.sessionRows
				? { ...state, sessionRows: { ...state.sessionRows, [normTarget]: { rows: [] } } }
				: state;
		}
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

/** 行里的跨端运行事实（`activity.elsewhere`）→ 旧 `elsewhere` 列表形态，供侧栏/菜单继续复用。 */
function elsewhereFromRows(rows: readonly SessionRow[]): ElsewhereRunning[] {
	const out: ElsewhereRunning[] = [];
	for (const row of rows) {
		const activity = row.activity ?? {};
		const owner = activity.elsewhere;
		if (!owner) continue;
		out.push({
			engine: row.key.engine,
			...(row.badges?.channel ? { channel: row.badges.channel } : {}),
			title: row.displayName || row.title || "",
			cwd: row.project ?? "",
			isStreaming: Boolean(activity.streaming),
			...(row.address ? { sessionFile: row.address } : {}),
			owner,
			convId: row.key.id,
			sessionId: row.key.id,
			...(activity.question !== undefined
				? { hasQuestion: true, ...(activity.question ? { questionTitle: activity.question } : {}) }
				: {}),
			...(activity.elsewhereOffline ? { ownerOffline: true } : {}),
			...((row.lineage?.depth ?? 0) > 0 ? { isSubagent: true } : {}),
			...(row.lineage?.parent?.id ? { parentId: row.lineage.parent.id } : {}),
			...(row.lineage?.parent ? { parentSessionKey: row.lineage.parent } : {}),
		});
	}
	return out;
}
