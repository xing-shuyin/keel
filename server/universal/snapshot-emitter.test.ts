import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage, UiMessage, UiState } from "../../shared/protocol.js";
import { SNAPSHOT_INTERVAL_MS, SnapshotEmitter, type SnapshotEmitterHost } from "./snapshot-emitter.js";

function message(id: string): UiMessage {
	return { id, role: "user", content: id } as unknown as UiMessage;
}

function state(rev: number, messages: UiMessage[] = []): UiState {
	return { conversationId: "conv-1", rev, version: rev, messages } as unknown as UiState;
}

function setup(initial: UiState = state(1, [message("m1")])) {
	let current = initial;
	let disposed = false;
	const sinks: ((msg: ServerMessage) => void)[] = [];
	const received: ServerMessage[][] = [];
	const addSink = (impl?: (msg: ServerMessage) => void) => {
		const frames: ServerMessage[] = [];
		received.push(frames);
		sinks.push(impl ?? ((msg) => frames.push(msg)));
		return sinks.at(-1)!;
	};
	const host: SnapshotEmitterHost = {
		currentState: vi.fn(() => current),
		send: vi.fn(),
		sinks: () => sinks,
		isDisposed: () => disposed,
	};
	return {
		emitter: new SnapshotEmitter(host),
		host,
		received,
		addSink,
		setState: (next: UiState) => {
			current = next;
		},
		dispose: () => {
			disposed = true;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("SnapshotEmitter", () => {
	it("flushes one full frame to every sink in attach order", () => {
		const { emitter, host, received, addSink } = setup();
		addSink();
		addSink();

		emitter.flushSnapshot();

		expect(host.currentState).toHaveBeenCalledTimes(1);
		for (const frames of received) {
			expect(frames).toHaveLength(1);
			expect(frames[0]).toMatchObject({ type: "snapshot" });
		}
	});

	it("skips an unchanged frame but resends it when forced", () => {
		const { emitter, received, addSink } = setup();
		addSink();

		emitter.flushSnapshot();
		emitter.flushSnapshot();
		expect(received[0]).toHaveLength(1);

		emitter.flushSnapshot(true);
		expect(received[0]).toHaveLength(2);
		expect(received[0][1]).toMatchObject({ type: "snapshot" });
	});

	it("pushes background final states as cache-only full frames without touching active baseline", () => {
		const { emitter, host, received, addSink } = setup();
		addSink();
		emitter.flushSnapshot();
		const background = { ...state(2, [message("m2")]), conversationId: "conv-2" };
		emitter.flushCacheSnapshot(background);
		emitter.flushCacheSnapshot({ ...background, rev: 3, version: 3, messages: [message("m2"), message("m3")] });

		expect(host.currentState).toHaveBeenCalledTimes(1);
		expect(received[0][1]).toMatchObject({ type: "snapshot", cacheOnly: true, state: { conversationId: "conv-2" } });
		expect(received[0][2]).toMatchObject({
			type: "snapshot",
			cacheOnly: true,
			state: { conversationId: "conv-2", rev: 3 },
		});
	});

	it("answers only the requesting sink with a delta after its baseline", () => {
		const { emitter, received, addSink, setState } = setup();
		const requested = addSink();
		addSink();
		emitter.flushSnapshot();
		setState(state(2, [message("m1"), message("m2")]));

		emitter.respondWithSnapshot(requested, { since: 1 });

		const frames = received[0];
		expect(frames).toHaveLength(2);
		expect(frames[1]).toMatchObject({ type: "snapshot_delta", baseRev: 1 });
		expect(received[1]).toHaveLength(1);
	});

	it("treats a missing since as a request for a full frame", () => {
		const { emitter, received, addSink } = setup();
		const requested = addSink();
		emitter.flushSnapshot();

		emitter.respondWithSnapshot(requested);

		expect(received[0][1]).toMatchObject({ type: "snapshot" });
	});

	it("resends a full frame when the reported since does not match the sink baseline", () => {
		const { emitter, received, addSink, setState } = setup();
		const requested = addSink();
		emitter.flushSnapshot();
		setState(state(2, [message("m1"), message("m2")]));

		emitter.respondWithSnapshot(requested, { since: 0 });

		expect(received[0]).toHaveLength(2);
		expect(received[0][1]).toMatchObject({ type: "snapshot" });
	});

	it("falls back to fanning out when the sink is unknown", () => {
		const { emitter, received, addSink, setState } = setup();
		addSink();
		emitter.flushSnapshot();
		setState(state(2, [message("m1"), message("m2")]));

		emitter.respondWithSnapshot(() => {}, { since: 1 });

		expect(received[0]).toHaveLength(2);
		expect(received[0][1]).toMatchObject({ type: "snapshot_delta", baseRev: 1 });
	});

	it("keeps delivering when one sink throws", () => {
		const { emitter, received, addSink } = setup();
		addSink(() => {
			throw new Error("boom");
		});
		addSink();

		expect(() => emitter.flushSnapshot()).not.toThrow();
		expect(received[0]).toHaveLength(0);
		expect(received[1]).toHaveLength(1);
	});

	it("stops emitting once the host reports disposal", () => {
		const { emitter, host, received, addSink, dispose } = setup();
		addSink();
		dispose();

		emitter.flushSnapshot();

		expect(host.currentState).not.toHaveBeenCalled();
		expect(received[0]).toHaveLength(0);
	});

	it("merges calls inside the throttle window and upgrades them to a full frame", () => {
		vi.useFakeTimers();
		const { emitter, received, addSink } = setup();
		addSink();
		emitter.flushSnapshot();

		emitter.scheduleThrottledSnapshot();
		emitter.scheduleThrottledSnapshot(true);
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);

		expect(received[0]).toHaveLength(2);
		expect(received[0][1]).toMatchObject({ type: "snapshot" });
	});

	it("drops an unchanged throttled frame", () => {
		vi.useFakeTimers();
		const { emitter, received, addSink } = setup();
		addSink();
		emitter.flushSnapshot();

		emitter.scheduleThrottledSnapshot();
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);

		expect(received[0]).toHaveLength(1);
	});

	it("drops a pending throttled frame and its timer on dispose", () => {
		vi.useFakeTimers();
		const { emitter, received, addSink } = setup();
		addSink();

		emitter.scheduleThrottledSnapshot(true);
		emitter.dispose();
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);

		expect(emitter.snapshotTimer).toBeNull();
		expect(received[0]).toHaveLength(0);
	});

	it("shares the timer handle with the host port and clears it on dispose", () => {
		vi.useFakeTimers();
		const { emitter } = setup();

		emitter.scheduleThrottledSnapshot();
		expect(emitter.snapshotTimer).not.toBeNull();

		emitter.snapshotTimer = null;
		emitter.scheduleThrottledSnapshot();
		expect(emitter.snapshotTimer).not.toBeNull();

		emitter.dispose();
		expect(emitter.snapshotTimer).toBeNull();
	});
});
