import { describe, expect, it } from "vitest";
import { SnapshotPublisher } from "./publisher.js";
import { buildSnapshotProduct } from "./channel.js";
import type { SnapshotProduct } from "../../contracts/snapshot-view.js";
import type { TransportPort, ClockPort } from "../../contracts/ports.js";
import type { ServerMessage, UiState } from "../../../../../shared/protocol.js";

function productOf(conversationId: string, rev: number, text = "x"): SnapshotProduct {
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
			...(text ? { errorMessage: text } : {}),
		} as any,
		[],
	);
}

function setup() {
	const sent: ServerMessage[] = [];
	let timer: (() => void) | null = null;
	let provider: "a" | "b" = "a";
	let text = "one";
	const transport = {
		send: (msg: ServerMessage) => {
			sent.push(msg);
		},
		isClosed: () => false,
		publishSnapshot: (product: SnapshotProduct) => {
			sent.push({ type: "snapshot", state: { ...product.light, messages: product.messages } } as ServerMessage);
		},
	} as unknown as TransportPort;
	const clock: ClockPort = {
		now: () => 0,
		after: (_ms, fn) => {
			timer = fn;
			return () => {
				timer = null;
			};
		},
	};
	const publisher = new SnapshotPublisher({
		transport,
		clock,
		build: { product: ({ rev }) => productOf(provider, rev, text) },
	});
	return {
		publisher,
		sent,
		switchTo: (id: "a" | "b", nextText = text) => {
			provider = id;
			text = nextText;
		},
		runTimer: () => {
			const fn = timer;
			timer = null;
			fn?.();
		},
	};
}

describe("SnapshotPublisher · 切对话同步", () => {
	it("switchConversation 后的下一次 request 立即全量出帧，不等合帧窗口", () => {
		const ctx = setup();
		ctx.publisher.flush({ forceFull: true });
		ctx.sent.length = 0;
		ctx.switchTo("b");
		ctx.publisher.switchConversation("b");
		expect(ctx.publisher.request()).toBe(true);
		expect(ctx.sent).toHaveLength(1);
		const frame = ctx.sent[0] as Extract<ServerMessage, { type: "snapshot" }>;
		expect(frame.type).toBe("snapshot");
		expect(frame.state.conversationId).toBe("b");
	});

	it("即使调用方没调 switchConversation，目标身份变化也强制全量并自愈", () => {
		const ctx = setup();
		ctx.publisher.flush({ forceFull: true });
		ctx.sent.length = 0;
		ctx.switchTo("b");
		ctx.publisher.request();
		ctx.runTimer();
		expect(ctx.sent).toHaveLength(1);
		const frame = ctx.sent[0] as Extract<ServerMessage, { type: "snapshot" }>;
		expect(frame.type).toBe("snapshot");
		expect(frame.state.conversationId).toBe("b");
		expect(ctx.publisher.conversationId).toBe("b");
	});
});

describe("SnapshotPublisher · 后台状态发布", () => {
	it("分配正常 rev 并发 cache-only 帧，不改变活动会话目标", () => {
		const sent: ServerMessage[] = [];
		const transport: TransportPort = {
			send: (msg) => sent.push(msg),
			isClosed: () => false,
		};
		const publisher = new SnapshotPublisher({
			transport,
			clock: { now: () => 0, after: () => () => {} },
			build: {
				product: () => {
					throw new Error("active builder must not run");
				},
			},
		});
		const state = {
			conversationId: "background",
			sessionId: "background",
			rev: 0,
			version: 1,
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "m1" }] }],
			streamingMessage: null,
			isStreaming: false,
			queue: { steering: [], followUp: [] },
		} as unknown as UiState;

		expect(publisher.publishState(state, { cacheOnly: true })).toEqual({ rev: 1 });
		expect(sent[0]).toMatchObject({
			type: "snapshot",
			cacheOnly: true,
			state: { conversationId: "background", rev: 1 },
		});
		expect(publisher.conversationId).toBe("");
	});
});
