import { describe, expect, it, vi } from "vitest";
import type { Action } from "../types";
import type { ServerMessage } from "../../../types";
import type { SessionKey } from "../../../../../shared/session";
import { NavigationOps } from "./ops";

const keyA: SessionKey = { engine: "pi", id: "sess-10" };
const keyPrefix: SessionKey = { engine: "pi", id: "sess-1" };

function snapshotWith(sessionKey?: SessionKey): ServerMessage {
	return { type: "snapshot", state: { sessionKey } } as unknown as ServerMessage;
}

function setup() {
	const dispatched: Action[] = [];
	const ops = new NavigationOps({ dispatch: (a) => dispatched.push(a) });
	const start = (requestId = "req-1", targetKey: SessionKey = keyA) => {
		const retry = vi.fn();
		ops.start({ kind: "open_session", targetKey, requestId, baseline: {}, retry });
		return retry;
	};
	return { ops, dispatched, start };
}

describe("NavigationOps open_session", () => {
	it("snapshot 先到但 result 未到时 settle 不触发 done；收到 ok:true result 后立即 done", () => {
		const { ops, dispatched, start } = setup();
		start();
		ops.noteFrame(snapshotWith(keyA));
		expect(ops.active !== null).toBe(true);
		expect(ops.lastOutcome).toBeNull();

		ops.noteFrame({
			type: "session_command_result",
			requestId: "req-1",
			ok: true,
			key: keyA,
		} as unknown as ServerMessage);
		expect(ops.active !== null).toBe(false);
		expect(ops.lastOutcome?.outcome).toBe("done");
		expect(dispatched.at(-1)).toEqual({ type: "transition_clear" });
	});

	it("先收到 ok:true result 后收到目标 key 的 snapshot → settle done", () => {
		const { ops, start } = setup();
		start();
		ops.noteFrame({
			type: "session_command_result",
			requestId: "req-1",
			ok: true,
			key: keyA,
		} as unknown as ServerMessage);
		expect(ops.active !== null).toBe(true);
		expect(ops.lastOutcome).toBeNull();

		ops.noteFrame(snapshotWith(keyA));
		expect(ops.active !== null).toBe(false);
		expect(ops.lastOutcome?.outcome).toBe("done");
	});

	it("ok:false result 立即 failed（透传 error），随后迟到的 snapshot 不再改动终态", () => {
		const { ops, start } = setup();
		start();
		ops.noteFrame({
			type: "session_command_result",
			requestId: "req-1",
			ok: false,
			key: keyA,
			error: "session busy",
		} as unknown as ServerMessage);
		expect(ops.active !== null).toBe(false);
		expect(ops.lastOutcome?.outcome).toBe("failed");
		expect(ops.lastOutcome?.error).toBe("session busy");
		ops.noteFrame(snapshotWith(keyA));
		expect(ops.lastOutcome?.outcome).toBe("failed");
	});

	it("其他 requestId 的 result、其他 SessionKey（前缀子串 sess-1 vs sess-10）的 snapshot 均不触发 settle", () => {
		const { ops, start } = setup();
		start("req-10", keyA);
		ops.noteFrame({
			type: "session_command_result",
			requestId: "req-1",
			ok: false,
			key: keyA,
		} as unknown as ServerMessage);
		ops.noteFrame({
			type: "session_command_result",
			requestId: "req-100",
			ok: true,
			key: keyA,
		} as unknown as ServerMessage);
		expect(ops.active !== null).toBe(true);

		ops.noteFrame(snapshotWith(keyPrefix));
		ops.noteFrame(snapshotWith({ engine: "pi", id: "sess-100" }));
		ops.noteFrame(snapshotWith({ engine: "claude", id: "sess-10" }));
		expect(ops.active !== null).toBe(true);

		// 收到本 op 的 ok:true 后，子串前缀 snapshot 依然不能误收口
		ops.noteFrame({
			type: "session_command_result",
			requestId: "req-10",
			ok: true,
			key: keyA,
		} as unknown as ServerMessage);
		ops.noteFrame(snapshotWith(keyPrefix));
		expect(ops.active !== null).toBe(true);

		ops.noteFrame(snapshotWith(keyA));
		expect(ops.lastOutcome?.outcome).toBe("done");
	});

	it("同槽互斥：新 open_session 顶掉旧 op（superseded）", () => {
		const { ops, start } = setup();
		start("req-a", keyA);
		start("req-b", keyA);
		expect(ops.lastOutcome?.outcome).toBe("superseded");
		expect(ops.active !== null).toBe(true);
	});
});
