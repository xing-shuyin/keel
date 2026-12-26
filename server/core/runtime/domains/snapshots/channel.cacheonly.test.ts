import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../../../../../shared/protocol.js";
import { buildSnapshotProduct, SnapshotChannel } from "./channel.js";

function productOf(conversationId: string, rev: number) {
	return buildSnapshotProduct(
		{
			clientId: "c",
			cwd: "/w",
			sessionId: conversationId,
			conversationId,
			rev,
			streamingMessage: null,
			isStreaming: false,
			model: null,
			thinkingLevel: "off",
			availableThinkingLevels: [],
			queue: { steering: [], followUp: [] },
			tools: [],
			version: 1,
			piConfigured: true,
			piAgentInstalled: true,
			stats: {
				totalMessages: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
				contextUsage: { tokens: null, contextWindow: 0, percent: null },
			},
			pendingQuestion: null,
			bot: null,
		} as any,
		[],
	);
}

describe("SnapshotChannel · cache-only", () => {
	it("后台会话发全量缓存帧，不污染当前活动基线", () => {
		const channel = new SnapshotChannel();
		const sent: ServerMessage[] = [];
		const deliver = (message: ServerMessage) => {
			sent.push(message);
			return true;
		};
		channel.push(productOf("active", 1), deliver);
		channel.push(productOf("background", 1), deliver, { cacheOnly: true });
		expect(sent[1]).toMatchObject({ type: "snapshot", cacheOnly: true, state: { conversationId: "background" } });
		expect(channel.current).toEqual({ conversationId: "active", rev: 1 });
	});
});
