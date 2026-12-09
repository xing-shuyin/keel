import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notifySessionSwitch, registerSessionSwitchSink, resetComposerSinks } from "../../web/src/composer-bridge";

const source = readFileSync(new URL("../../web/src/state/chat/actions/send.ts", import.meta.url), "utf8");
const begin = source.search(/if\s*\(\s*msg\.type === "new_chat" \|\|/);
const end = source.indexOf('\tif (msg.type === "remove_project"', begin);
const navigation = source.slice(begin, end);

const transitionBegin = source.indexOf('if (msg.type === "set_cwd" && msg.path)');
const transitionEnd = source.indexOf("\tif (isWsOpen(ws)) {", transitionBegin);
const transitionLogic = source
	.slice(transitionBegin, transitionEnd)
	.replace(/^\}\s*else\s+/, "")
	.replace(/\(s\?:\s*string\)/g, "(s)");

afterEach(resetComposerSinks);

describe("conversation navigation from group view", () => {
	it.each([
		{ type: "open_shared_conversation", owner: "bot-client", id: "c1" },
		{ type: "take_over_conversation", owner: "bot-client", id: "c1" },
		{ type: "switch_conversation", id: "c1" },
		{ type: "switch_session", sessionId: "session-1" },
		{ type: "switch_session", path: "/project/session.jsonl" },
		{ type: "new_chat" },
		// 左栏「智能体」点一行 = 打开（或回到）这个 Bot 的私聊：也是一次导航。
		{ type: "open_bot_chat", botId: "bot-1" },
	])("leaves the group when sending $type", (msg) => {
		let activeGroupId: string | null = "group-1";
		const leaveGroup = vi.fn(() => {
			activeGroupId = null;
		});
		registerSessionSwitchSink(leaveGroup);
		runInNewContext(navigation, { msg, curState: null, notifySessionSwitch, dispatch: vi.fn() });
		expect(activeGroupId).toBeNull();
		expect(leaveGroup).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ type: "get_state" },
		{ type: "peek_elsewhere_question", owner: "bot-client", id: "question-1" },
		{ type: "switch_conversation", id: "" },
		{ type: "switch_session" },
		{ type: "open_bot_chat", botId: "" },
	])("keeps the group for $type without a navigation target", (msg) => {
		const leaveGroup = vi.fn();
		registerSessionSwitchSink(leaveGroup);
		runInNewContext(navigation, { msg, curState: null, notifySessionSwitch, dispatch: vi.fn() });
		expect(leaveGroup).not.toHaveBeenCalled();
	});

	it("suppresses ops.start when target session matches currently active session (exact or substring)", () => {
		const dispatch = vi.fn();
		const ops = { start: vi.fn() };
		const baselineOf = vi.fn(() => ({ conversationId: "c1", sessionId: "s1" }));
		const curState = {
			sessionId: "0191a07a-32d0-7208-b133-cf7870ab850e",
			sessionFile: "E:/pi-web-ui/.sessions/--E--pi-web-ui--/2026-04-18_0191a07a-32d0-7208-b133-cf7870ab850e.jsonl",
			conversationId: "c1",
		};

		const currentChat = { cachedStates: {} };
		const run = (msg: Record<string, unknown>) => {
			ops.start.mockClear();
			runInNewContext(transitionLogic, { msg, curState, currentChat, dispatch, ops, baselineOf });
		};

		run({ type: "switch_session", sessionId: "0191a07a-32d0-7208-b133-cf7870ab850e" });
		expect(ops.start).not.toHaveBeenCalled();

		run({ type: "switch_session", sessionId: "1a07a-32d0-7208-b133-cf7870ab850e" });
		expect(ops.start).not.toHaveBeenCalled();

		run({ type: "switch_session", sessionId: "other-session-uuid" });
		expect(ops.start).toHaveBeenCalledWith(expect.objectContaining({ kind: "session", target: "other-session-uuid" }));
	});

	it("new_chat 的 op 只带基线身份，不带 cwd 当目标（#1153）", () => {
		const dispatch = vi.fn();
		const ops = { start: vi.fn() };
		const baselineOf = vi.fn(() => ({ conversationId: "c1", cwd: "/work/alpha" }));
		const curState = { conversationId: "c1", cwd: "/work/alpha", messages: [{ id: "m1" }], isStreaming: false };

		runInNewContext(transitionLogic, {
			msg: { type: "new_chat" },
			curState,
			currentChat: { cachedStates: {} },
			dispatch,
			ops,
			baselineOf,
			pendingNewChatPromoteRef: { current: null },
			unmarkProjectRemoved: vi.fn(),
		});

		expect(ops.start).toHaveBeenCalledWith(
			expect.objectContaining({ kind: "new_chat", target: "", baseline: { conversationId: "c1", cwd: "/work/alpha" } }),
		);
	});
});
