// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { _chatReducerForTest as reducer, type ChatState } from "../../web/src/use-chat";

/**
 * #1041：断线重连后左栏项目显示「暂无历史会话」（F5 才恢复）。
 * 修法：每次成功握手把 `connectionEpoch` +1，侧栏据此清掉「已请求过」的记忆并重发一次。
 * 这里守住 reducer 的那一半（epoch 单调 + 跨断线状态保留）。
 */

const base = {
	status: "open",
	ready: true,
	sessions: [],
	conversations: [],
	projectSessions: {},
	notices: [],
	liveOutputs: new Map(),
	toolStatuses: new Map(),
	activeConversationId: "",
	projects: [],
	terminals: [],
} as unknown as ChatState;

const readyAction = { type: "ready" as const, serverVersion: "1.0.0", engine: "pi" };

describe("#1041 · 握手世代（connectionEpoch）", () => {
	it("每次 ready 都 +1（重连 = 新一代）", () => {
		const first = reducer(base, readyAction);
		expect(first.connectionEpoch).toBe(1);
		const second = reducer(first, { ...readyAction, serverVersion: "1.0.1" });
		expect(second.connectionEpoch).toBe(2);
	});

	it("断线（status 变化）不重置世代，只有握手推进它", () => {
		const one = reducer(base, readyAction);
		const closed = reducer(one, { type: "status", status: "closed" });
		expect(closed.connectionEpoch).toBe(1);
		expect(closed.ready).toBe(false);
		const again = reducer(closed, { type: "status", status: "open" });
		expect(again.connectionEpoch).toBe(1);
		const reconnected = reducer(again, readyAction);
		expect(reconnected.connectionEpoch).toBe(2);
	});
});

describe("#1132 · 预热帧（sessions.partial）只填空，不当答复", () => {
	const summary = (id: string) => ({
		path: `/s/${id}.jsonl`,
		name: id,
		displayName: id,
		firstMessage: id,
		modified: 1,
		messageCount: 1,
	});
	const withCwd = (state: ChatState, cwd: string) =>
		({ ...state, state: { ...(state.state as object), cwd } }) as ChatState;

	it("空列表时用预热帧填空，并记下「这份不是答案」", () => {
		const next = reducer(withCwd(base, "/p/x"), {
			type: "sessions",
			cwd: "/p/x",
			partial: true,
			sessions: [summary("a")],
		});
		expect(next.sessions.map((s) => s.name)).toEqual(["a"]);
		expect(next.projectSessionsPartial?.["/p/x"]).toBe(true);
	});

	it("已经有列表时预热帧不动它：预热帧不能把已渲染的行改小", () => {
		const full = reducer(withCwd(base, "/p/x"), {
			type: "sessions",
			cwd: "/p/x",
			sessions: [summary("a"), summary("b"), summary("c")],
		});
		const partial = reducer(full, { type: "sessions", cwd: "/p/x", partial: true, sessions: [summary("a")] });
		expect(partial.sessions.map((s) => s.name)).toEqual(["a", "b", "c"]);
		expect(partial.projectSessionsPartial?.["/p/x"]).toBeUndefined();
	});

	it("真扫描帧到了才算答复：清掉预热标记并按它算 hasMore", () => {
		const partial = reducer(withCwd(base, "/p/x"), {
			type: "sessions",
			cwd: "/p/x",
			partial: true,
			sessions: [summary("a")],
		});
		const full = reducer(partial, { type: "sessions", cwd: "/p/x", sessions: [summary("a"), summary("b")] });
		expect(full.projectSessionsPartial?.["/p/x"]).toBeUndefined();
		expect(full.sessions.map((s) => s.name)).toEqual(["a", "b"]);
	});
});
