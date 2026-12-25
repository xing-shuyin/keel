import { describe, expect, it } from "vitest";
import type { ChatState } from "../types";
import { reduceSnapshots } from "./snapshots";
import { reduceSessions } from "./sessions";
import { reducer } from "../reducer";
import type { SessionKey } from "../../../../../shared/session";
import type { SessionRow } from "../../../types";

import { createOptimisticQueueTracker } from "../../../optimistic-queue";
const baseState = {
	activeSessionKey: undefined,
	cachedStates: {},
	cachedStateOrder: [],
	liveOutputs: new Map(),
	toolStatuses: new Map(),
	optimisticQueue: createOptimisticQueueTracker(),
} as unknown as ChatState;
const key: SessionKey = { engine: "pi", id: "row-1" };

describe("activeSessionKey reducer", () => {
	it("snapshot 带 sessionKey 时写入 activeSessionKey", () => {
		const next = reduceSnapshots(
			{ ...baseState, ready: true, state: null } as ChatState,
			{
				type: "snapshot",
				state: { sessionKey: key, activeConversationId: "c1", conversationId: "c1", messages: [] },
			} as never,
		)!;
		expect(next?.activeSessionKey).toEqual(key);
	});

	it("view_changed 更新 / 清空 activeSessionKey（共享视图不误清）", () => {
		const withKey = { ...baseState, activeSessionKey: key } as ChatState;
		const updated = reduceSessions(withKey, {
			type: "view_changed",
			activeKey: { engine: "pi", id: "row-2" },
		});
		expect(updated?.activeSessionKey).toEqual({ engine: "pi", id: "row-2" });

		const cleared = reduceSessions(updated!, { type: "view_changed" });
		expect(cleared?.activeSessionKey).toBeUndefined();

		const shared = reduceSessions(
			{ ...withKey, state: { ...(withKey.state ?? {}), sharedConversation: { conversationId: "g1" } } as never },
			{ type: "view_changed" },
		);
		expect(shared?.activeSessionKey).toEqual(key);

		// 经统一 reducer 路由（不改动 reducer.ts）
		expect(reducer(withKey, { type: "view_changed", activeKey: key }).activeSessionKey).toEqual(key);
	});

	it("session_rows 的 requestId 透传不破坏现有 sessionRows 更新", () => {
		const row = { id: "row-1" } as unknown as SessionRow;
		const next = reduceSessions({ ...baseState, sessionRows: {} } as ChatState, {
			type: "session_rows",
			project: "/proj",
			rows: [row],
			requestId: "req-1",
		})!;
		expect(next.sessionRows?.["/proj"]).toEqual({ rows: [row], requestId: "req-1" });
	});
});
