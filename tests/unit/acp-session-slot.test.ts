import { describe, expect, it, vi } from "vitest";
import { AcpSessionSlot, isLiveAcpSubagent } from "../../server/universal/acp/acp-session-slot.js";
import type { AgentSubagentInfo } from "../../server/universal/driver-base.js";
import type { AcpConnection } from "../../server/universal/acp/connection.js";

function info(sessionId: string, state?: string): AgentSubagentInfo {
	return {
		sessionId,
		parentSessionId: "root",
		...(state ? { state: { state } } : {}),
	};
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

	it("活性只认 running / requires_action / 未报状态的孩子", () => {
		expect(isLiveAcpSubagent(info("a"))).toBe(true);
		expect(isLiveAcpSubagent(info("b", "running"))).toBe(true);
		expect(isLiveAcpSubagent(info("c", "requires_action"))).toBe(true);
		expect(isLiveAcpSubagent(info("d", "idle"))).toBe(false);
		expect(isLiveAcpSubagent(info("e", "unknown"))).toBe(false);
		// `session/load` 里的 running 是历史状态：不算活，否则历史子会话会把连接永久保活。
		expect(isLiveAcpSubagent({ ...info("f", "running"), replaying: true })).toBe(false);

		const slot = new AcpSessionSlot();
		slot.beginOpen("fresh");
		slot.attachConnection(fakeConnection);
		slot.opened("root");
		for (const child of [info("a"), info("b", "running"), info("c", "idle")]) {
			slot.subagentInfo.set(child.sessionId, child);
			slot.subagentCancel.add(child.sessionId);
			slot.subagentSinks.set(child.sessionId, {} as never);
		}
		expect(slot.liveChildSessions().map((c) => c.sessionId)).toEqual(["a", "b"]);
		slot.beginDrain();
		expect(slot.state).toBe("draining");
		slot.clearChildren();
		expect([slot.subagentInfo.size, slot.subagentSinks.size, slot.subagentCancel.size]).toEqual([0, 0, 0]);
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

		const a = slot.release("turn-end", close);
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

		const closing = slot.release("turn-end", () => gate);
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
			slot.release("turn-end", async () => {
				throw new Error("stop failed");
			}),
		).rejects.toThrow("stop failed");
		expect(slot).toMatchObject({ state: "closed", connection: null, sessionId: "" });
	});
});
