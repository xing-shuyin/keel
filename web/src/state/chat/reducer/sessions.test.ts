import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../../../../../shared/session";
import type { SessionRow } from "../../../types";
import { reduceSessions } from "./sessions";
import type { ChatState } from "../types";

function stateOf(partial: Partial<ChatState> = {}): ChatState {
	return { sessionRows: {}, elsewhere: [], activeConversationId: "", ...partial } as unknown as ChatState;
}

function row(id: string): SessionRow {
	return {
		key: sessionKeyOf("codex", id),
		project: "/proj/alpha",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
	};
}

describe("reduceSessions · session_rows（一条会话一行）", () => {
	it("行帧落行列表并从行的 activity.elsewhere 派生 elsewhere；不改 activeConversationId", () => {
		const next = reduceSessions(stateOf(), {
			type: "session_rows",
			project: "/proj/a",
			rows: [{ ...row("a"), activity: { streaming: true, elsewhere: "o1" } }],
		})!;
		expect(next.elsewhere).toEqual([
			expect.objectContaining({
				owner: "o1",
				convId: "a",
				sessionId: "a",
				cwd: "/proj/alpha",
				isStreaming: true,
				engine: "codex",
			}),
		]);
		expect(next.activeConversationId).toBe("");
		// 没有跨端运行的行帧把 elsewhere 清空
		const second = reduceSessions(next, { type: "session_rows", project: "/proj/a", rows: [row("a")] })!;
		expect(second.elsewhere).toEqual([]);
	});

	it("按项目归一化键存行列表 + 分页下界", () => {
		const next = reduceSessions(stateOf(), {
			type: "session_rows",
			project: "/Proj/Alpha/",
			rows: [row("a"), row("b")],
			hasMore: true,
		})!;
		expect(Object.keys(next.sessionRows ?? {})).toHaveLength(1);
		const [key] = Object.keys(next.sessionRows ?? {});
		expect(key.toLowerCase()).toContain("proj/alpha");
		expect(next.sessionRows![key].rows.map((r) => r.key.id)).toEqual(["a", "b"]);
		expect(next.sessionRows![key].hasMore).toBe(true);
	});

	it("行帧不覆盖当前活动对话（活动对话只认快照 sessionKey / view_changed）", () => {
		const viewing = { ...stateOf(), activeConversationId: "uuid-alpha" };
		const next = reduceSessions(viewing, {
			type: "session_rows",
			project: "/proj/a",
			rows: [row("uuid-alpha"), row("other")],
		})!;
		expect(next.activeConversationId).toBe("uuid-alpha");
	});

	it("新项目帧不覆盖别的项目", () => {
		const first = reduceSessions(stateOf(), { type: "session_rows", project: "/proj/a", rows: [row("a")] })!;
		const second = reduceSessions(first, { type: "session_rows", project: "/proj/b", rows: [row("b")] })!;
		expect(Object.keys(second.sessionRows ?? {})).toHaveLength(2);
	});

	it("同一项目的新帧整片替换旧帧", () => {
		const first = reduceSessions(stateOf(), { type: "session_rows", project: "/proj/a", rows: [row("old")] })!;
		const second = reduceSessions(first, { type: "session_rows", project: "/proj/a", rows: [row("new")] })!;
		const key = Object.keys(second.sessionRows ?? {})[0];
		expect(second.sessionRows![key].rows.map((r) => r.key.id)).toEqual(["new"]);
		expect(second.sessionRows![key].hasMore).toBeUndefined();
	});

	it("缓存乐观切换期间，迟到的行帧不会把活动对话回退", () => {
		const cached = {
			...stateOf(),
			stateFromCache: true,
			activeConversationId: "b",
			state: { conversationId: "b" } as any,
		};
		const stale = reduceSessions(cached, {
			type: "session_rows",
			project: "/proj/a",
			rows: [row("a"), row("b")],
		})!;
		expect(stale.activeConversationId).toBe("b");
	});

	it("乐观删会话 / 删项目同步摘掉行帧里的行，不留幽灵行", () => {
		const withRows = reduceSessions(stateOf(), {
			type: "session_rows",
			project: "/proj/a",
			rows: [{ ...row("a"), address: "/sessions/a.jsonl" }, row("b")],
			hasMore: true,
		})!;
		const afterDelete = reduceSessions(withRows, { type: "optimistic_delete_session", path: "/Sessions/A.jsonl" })!;
		const key = Object.keys(afterDelete.sessionRows ?? {})[0];
		expect(afterDelete.sessionRows![key].rows.map((r) => r.key.id)).toEqual(["b"]);
		expect(afterDelete.sessionRows![key].hasMore).toBe(true);

		const afterProject = reduceSessions(withRows, { type: "optimistic_delete_project_sessions", cwd: "/proj/a" })!;
		const projectKey = Object.keys(afterProject.sessionRows ?? {})[0];
		expect(afterProject.sessionRows![projectKey].rows).toEqual([]);
		expect(afterProject.sessionRows![projectKey].hasMore).toBeUndefined();
	});

	it("乐观删会话不制造旧 sessions / projectSessions 字段", () => {
		const afterDelete = reduceSessions(stateOf(), {
			type: "optimistic_delete_session",
			path: "/sessions/a.jsonl",
		})!;
		expect("sessions" in afterDelete).toBe(false);
		expect("projectSessions" in afterDelete).toBe(false);
	});
});
