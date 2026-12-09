import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { dispatchFrame, handledFrameCount } from "../../web/src/state/chat/frames/index.js";
import type { FrameContext } from "../../web/src/state/chat/frames/types.js";
import { makeTerminalBridge } from "../../web/src/terminal-bridge.js";
import type { ServerMessage } from "../../web/src/types.js";

/** 一个只够用的 ctx：发送面都是 spy，ref 都是空壳。 */
function stubCtx(): { ctx: FrameContext; dispatch: ReturnType<typeof vi.fn> } {
	const noop = vi.fn();
	const dispatch = vi.fn();
	const ref = (value: unknown) => ({ current: value });
	const ctx: FrameContext = {
		ws: { send: noop } as unknown as WebSocket,
		wsRef: ref(null) as never,
		bridgeRef: ref(makeTerminalBridge()) as never,
		chatApi: ref({ chat: { activeConversationId: "", state: null } }) as never,
		dispatch: dispatch as never,
		send: vi.fn(() => true),
		t: ((key: string) => key) as never,
		noticeId: ref(0) as never,
		pendingCwdRef: ref(null) as never,
		pendingNewChatPromoteRef: ref(null) as never,
		answeredQuestionsRef: ref(new Set<string>()) as never,
		questionSourceRef: ref("live") as never,
		serverRunIdRef: ref(null) as never,
		retryRef: ref(0) as never,
		lastDeltaSeqRef: ref(new Map<string, number>()) as never,
		requestState: noop,
		scheduleResync: noop,
		noteDeltaSeq: noop,
		syncPendingQuestion: noop,
		reconnect: noop,
		handshakeLatencyMs: () => null,
		syncActiveId: () => undefined,
		setSyncActiveId: noop,
		setLastReactActiveId: noop,
		currentActiveId: () => undefined,
	};
	return { ctx, dispatch };
}

const frame = (msg: Record<string, unknown>) => msg as unknown as ServerMessage;

describe("帧路由（frames/index）", () => {
	it("每个域的代表帧都能被认领", () => {
		const cases: Array<[string, Record<string, unknown>]> = [
			["session", { type: "heartbeat" }],
			["lists", { type: "sessions", sessions: [], cwd: "/w" }],
			["models", { type: "default_model", modelId: "m" }],
			["interactions", { type: "notice", level: "error", text: "x" }],
			["plugins", { type: "plugins", plugins: [] }],
			["terminal", { type: "terminal_list", conversationId: "c", terminals: [] }],
		];
		for (const [domain, msg] of cases) {
			const { ctx } = stubCtx();
			expect(dispatchFrame(ctx, frame(msg)), `${domain}:${msg.type}`).toBe(true);
		}
	});

	it("notice 仍然落到通知栈（搬迁没改语义）", () => {
		const { ctx, dispatch } = stubCtx();
		dispatchFrame(ctx, frame({ type: "notice", level: "error", text: "切不过去" }));
		expect(dispatch).toHaveBeenCalledWith(
			expect.objectContaining({ type: "notice", notice: expect.objectContaining({ level: "error" }) }),
		);
	});

	it("没登记的帧返回 false（由连接层记 debug，不静默吞）", () => {
		const { ctx } = stubCtx();
		expect(dispatchFrame(ctx, frame({ type: "__not_a_frame__" }))).toBe(false);
	});

	it("接管数量是棘轮：新增一种帧要么接、要么明确不进路由", () => {
		// 现在 = 119（与拆分前的 switch 完全一致）。改协议后这里会变，逼你想清楚：
		// 「漏接了」还是「故意不接」——后者请把这个数字一起改，并在 PR 里说明。
		expect(handledFrameCount()).toBe(119);
	});
});

describe("连接层不再是巨型 switch（结构守卫）", () => {
	const source = readFileSync(new URL("../../web/src/state/chat/connection.ts", import.meta.url), "utf8");

	it("connection.ts 里没有 `switch (msg.type)`：派发只有一个入口", () => {
		expect(source).not.toContain("switch (msg.type)");
		expect(source).toContain("dispatchFrame(frameCtx, msg)");
	});

	it("connection.ts 回到连接职责（连接 / 心跳 / 重连），不再塞帧处理", () => {
		expect(source.split("\n").length).toBeLessThan(320);
	});
});
