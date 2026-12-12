import { describe, expect, it, vi } from "vitest";
import { ACP_SUBAGENT_STALE_MS, AcpSessionSlot } from "../../server/universal/acp/acp-session-slot.js";
import type { AgentSubagentInfo } from "../../server/universal/driver-base.js";
import type { AcpConnection } from "../../server/universal/acp/connection.js";

function info(sessionId: string): AgentSubagentInfo {
	return { sessionId, parentSessionId: "root" };
}

const fakeConnection = { stop: vi.fn(async () => {}) } as unknown as AcpConnection;

describe("AcpSessionSlot", () => {
	it("走完 closed → opening → idle → prompting → idle", () => {
		const slot = new AcpSessionSlot();
		expect(slot.state).toBe("closed");
		// 新一代开始就丢掉上一代的子会话，别让 cancel 或路由看到过期 id。
		slot.subagentInfo.set("stale", info("stale"));
		slot.subagentSinks.set("stale", {} as never);
		slot.subagentCancel.add("stale");
		slot.beginOpen("fresh");
		expect([slot.subagentInfo.size, slot.subagentSinks.size, slot.subagentCancel.size]).toEqual([0, 0, 0]);
		expect(slot).toMatchObject({ state: "opening", origin: "fresh" });
		slot.attachConnection(fakeConnection);
		expect(slot.connection).toBe(fakeConnection);
		slot.opened("sess-1");
		expect(slot).toMatchObject({ state: "idle", sessionId: "sess-1" });
		slot.beginPrompt();
		expect(slot.state).toBe("prompting");
		slot.endPrompt();
		expect(slot.state).toBe("idle");
	});

	it("拒绝在未关闭的槽上开新连接、在非 opening 状态挂连接", () => {
		const slot = new AcpSessionSlot();
		slot.beginOpen("fresh");
		expect(() => slot.beginOpen("fresh")).toThrow(/not closed/);
		expect(() => slot.attachConnection(fakeConnection)).not.toThrow();
		expect(() => slot.attachConnection(fakeConnection)).toThrow(/cannot attach/);
		slot.opened("s1");
		expect(() => slot.attachConnection(fakeConnection)).toThrow(/cannot attach/);
	});

	it("release 是唯一关闭点：并发调用只关一次，关完清空并回到 closed", async () => {
		const slot = new AcpSessionSlot();
		slot.beginOpen("replayed");
		slot.attachConnection(fakeConnection);
		slot.opened("sess");
		slot.subagentInfo.set("child", info("child"));
		let releaseClose!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		const close = vi.fn(async () => {
			await gate;
		});

		const a = slot.release("superseded", close);
		const b = slot.release("abort", close);
		expect(close).toHaveBeenCalledTimes(1);
		expect(slot.lastReleaseReason).toBe("abort");
		expect(slot.state).not.toBe("closed"); // 槽只在 close 真正结束后才清空

		releaseClose();
		await Promise.all([a, b]);
		expect(close).toHaveBeenCalledTimes(1);
		expect(slot).toMatchObject({
			state: "closed",
			origin: "none",
			connection: null,
			sessionId: "",
			lastReleaseReason: "abort",
		});
		expect(slot.subagentInfo.size).toBe(0);

		// 关闭后再次 release 是空操作；新一代可以重新 beginOpen。
		await slot.release("dispose", close);
		expect(close).toHaveBeenCalledTimes(1);
		slot.beginOpen("fresh");
		expect(slot.state).toBe("opening");
	});

	it("回合封口后，closeBarrier 等到关闭完成才放行下一回合", async () => {
		const slot = new AcpSessionSlot();
		slot.beginOpen("fresh");
		slot.attachConnection(fakeConnection);
		slot.opened("sess");
		slot.beginPrompt();
		slot.endPrompt();
		slot.seal();

		let releaseClose!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		const barrier = slot.closeBarrier();
		expect(barrier).not.toBeNull();
		let nextOpened = false;
		const nextTurn = (async () => {
			await barrier;
			slot.beginOpen("fresh");
			nextOpened = true;
		})();

		await Promise.resolve();
		expect(nextOpened).toBe(false);
		// 关闭开始前也不能抢跑开新连接。
		expect(() => slot.beginOpen("fresh")).toThrow(/not closed/);

		const closing = slot.release("superseded", () => gate);
		await Promise.resolve();
		expect(nextOpened).toBe(false);
		releaseClose();
		await closing;
		await nextTurn;
		expect(nextOpened).toBe(true);
		expect(slot.state).toBe("opening");
		// 没有在关闭的一代时不该有 barrier：调用方保留同步 spawn 的快路径。
		slot.release("dispose", async () => {});
		await slot.release("dispose", async () => {});
		expect(slot.closeBarrier()).toBeNull();
	});

	it("close 抛错也必须把槽清回 closed", async () => {
		const slot = new AcpSessionSlot();
		slot.beginOpen("fresh");
		slot.attachConnection(fakeConnection);
		slot.opened("s");
		await expect(
			slot.release("superseded", async () => {
				throw new Error("stop failed");
			}),
		).rejects.toThrow("stop failed");
		expect(slot).toMatchObject({ state: "closed", connection: null, sessionId: "" });
	});

	it("活性判据只认真正在跑的子会话：running/requires_action 算活，重放/终态/久不更新不算", () => {
		const slot = new AcpSessionSlot();
		slot.beginOpen("fresh");
		slot.attachConnection(fakeConnection);
		slot.opened("root");
		slot.noteChild("running", { ...info("running"), state: { state: "running" } });
		slot.noteChild("waiting", { ...info("waiting"), state: { state: "requires_action" } });
		slot.noteChild("idle", { ...info("idle"), state: { state: "idle", stopReason: "end_turn" } });
		slot.noteChild("replayed", { ...info("replayed"), state: { state: "running" }, replaying: true });
		expect(slot.liveChildSessions().sort()).toEqual(["running", "waiting"]);

		slot.clearChildren();
		slot.noteChild("idle", { ...info("idle"), state: { state: "idle" } });
		expect(slot.liveChildSessions()).toEqual([]);
		// 没有 state 的公告按「还没报」算活（与 ACP patch 语义一致）……
		slot.noteChild("fresh", info("fresh"));
		expect(slot.liveChildSessions()).toEqual(["fresh"]);
		// ……但只在那条公告还新鲜时。幽灵子代理不能永远算活，否则回合收尾永远不 settle、
		// 孤儿调用永远不收、连接也永远等不到回收。
		const later = Date.now() + ACP_SUBAGENT_STALE_MS;
		expect(slot.liveChildSessions(later)).toEqual([]);
	});
});
