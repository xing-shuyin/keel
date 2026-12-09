import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { transitionConfirmed } from "../../web/src/transition-confirm.js";

/**
 * #1153：点「+」新建对话，进度条卡在 26% 等 20 秒。
 * 根因不是会话建不出来，而是过渡条的收尾判据拿**路径**（发出前的 cwd）去比会话身份：
 * 在自己项目里点「+」没有工作区切换，服务端不会发 `transition_progress … done`，所以永远不成立。
 */
describe("过渡条收尾判据（transition-confirm）", () => {
	const before = { conversationId: "c-1", sessionId: "s-1", sessionFile: "/p/a.jsonl" };

	it("new_chat：活动对话换了身份 = 到位（同项目点「+」也一样）", () => {
		expect(transitionConfirmed({ kind: "new_chat", target: "c-1", state: { ...before, conversationId: "c-2" } })).toBe(
			true,
		);
	});

	it("new_chat：还是原来那条对话时不判（复用空白对话由结果帧 / 兜底计时收尾）", () => {
		expect(transitionConfirmed({ kind: "new_chat", target: "c-1", state: before })).toBe(false);
	});

	it("new_chat：target 是路径（老写法）时立刻收尾，而不是挂住", () => {
		// 老实现把 `curState.cwd` 塞进 target，与 sessionId/sessionFile/conversationId 永不相交——
		// 进度条只能停在 26% 等 20 秒兜底。新判据宁可当场收尾（fail-open），也不把过渡条挂成僵尸。
		expect(transitionConfirmed({ kind: "new_chat", target: "/work/alpha", state: before })).toBe(true);
	});

	it("new_chat：还没有会话态时不判", () => {
		expect(transitionConfirmed({ kind: "new_chat", target: "c-1", state: null })).toBe(false);
	});

	it("session / conversation：按会话身份比对（含互为子串）", () => {
		expect(transitionConfirmed({ kind: "session", target: "/p/a.jsonl", state: before })).toBe(true);
		expect(transitionConfirmed({ kind: "session", target: "/P/A.jsonl", state: before })).toBe(true);
		expect(transitionConfirmed({ kind: "conversation", target: "c-1", state: before })).toBe(true);
		expect(transitionConfirmed({ kind: "session", target: "s-1", state: before })).toBe(true);
		expect(transitionConfirmed({ kind: "session", target: "s-2", state: before })).toBe(false);
	});

	it("cwd：工作区切换只认服务端的 transition_progress", () => {
		expect(transitionConfirmed({ kind: "cwd", target: "c-1", state: before })).toBe(false);
	});
});

describe("过渡条接线（只有一个判据出口）", () => {
	const read = (rel: string) => readFileSync(new URL(`../../web/src/${rel}`, import.meta.url), "utf8");

	it("send.ts 的 new_chat 过渡把「发出前的对话 id」记进 target，不是 cwd", () => {
		const source = read("state/chat/actions/send.ts");
		const start = source.indexOf('msg.type === "new_chat" || msg.type === "new_cli_chat"');
		const end = source.indexOf('} else if (msg.type === "switch_conversation"', start);
		const branch = source.slice(start, end);
		expect(branch).toContain('kind: "new_chat"');
		expect(branch).toContain("target: curState.conversationId");
		expect(branch).not.toContain("target: curState.cwd");
	});

	it("use-chat.ts 的收尾判定只走 transitionConfirmed", () => {
		const source = read("features/chat/use-chat.ts");
		expect(source).toContain("transitionConfirmed(");
		// `normSid` 只属于旧的内联判据（拿 target 去比会话身份），不许再长回来；
		// `normTarget` 在缓存键归一里另有一处，不能当哨兵。
		expect(source).not.toContain("normSid");
	});
});
