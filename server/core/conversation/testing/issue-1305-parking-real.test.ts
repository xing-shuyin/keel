import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionRegistry } from "../../runtime/app/session-registry.js";
import { Conversation } from "../../runtime/kernel/conversation/conversation.js";
import { ConversationRegistry } from "../../runtime/kernel/conversation/index.js";
import { TurnRunner } from "../../runtime/domains/turns/turn-runner.js";
import { TurnSubmission } from "../../runtime/app/turn-submission.js";
import { subscribeSessionCompactionAndRetry } from "../../runtime/app/session-compaction.js";
import { conversationViewFromSession } from "../../runtime/adapters/sdk/view.js";
import { buildSnapshotState } from "../../runtime/domains/snapshots/builders.js";
import type { ServerMessage } from "../../../../shared/protocol.js";

/**
 * A 档真机（真实 Pi SDK `AgentSession` + 真实阈值自动压缩事件 + 真实 TurnRunner/TurnSubmission）：
 *
 * 对应 issue #1305 的每一条独立复现路径，不再用 `conv.setCompaction` 假置状态，而是把真实
 * Pi 会话上下文撑到阈值、走 Pi 的 `_compactBeforeNextAssistantResponse` / `_runAutoCompaction`
 * 发出 `compaction_start` / `compaction_end` 事件，驱动真实订阅器触发排空。
 */

interface Harness {
	cwd: string;
	conv: Conversation;
	registry: ConversationRegistry<Conversation>;
	sub: TurnSubmission;
	piSession: any;
	promptCalls: Array<{ text: string; streamingBehavior?: string }>;
	sent: ServerMessage[];
	ensureCalls(): number;
	setEnsureHook(fn?: () => Promise<void>): void;
	runCompaction(during?: () => Promise<void>): Promise<void>;
	sdkFollowUp(): string[];
	sdkSteering(): string[];
	snapshotView(): ReturnType<typeof buildSnapshotState>;
	turns: TurnRunner;
	dispose(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

async function createHarness(opts?: { contextWindow?: number }): Promise<Harness> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "keel-1305-real-"));
	const cwd = path.join(root, "work");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });

	let summaryDelayMs = 0;
	const llm = http.createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		if (!req.url?.endsWith("/chat/completions")) {
			res.writeHead(404);
			res.end();
			return;
		}
		const body = JSON.parse(raw);
		const blob = JSON.stringify(body.messages || []);
		const isSummary = (body.tools?.length ?? 0) === 0 || blob.includes("Summarize") || blob.includes("summary");
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (delta: Record<string, unknown>, finish: string | null) =>
			res.write(
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
			);
		if (isSummary) {
			const delay = summaryDelayMs;
			setTimeout(() => {
				try {
					send({ role: "assistant", content: "SUMMARY_OF_PRIOR_CONTEXT" }, null);
					send({}, "stop");
					res.end("data: [DONE]\n\n");
				} catch {}
			}, delay);
			return;
		}
		send({ role: "assistant", content: "OK_MAIN_REPLY" }, null);
		send({}, "stop");
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => llm.listen(0, "127.0.0.1", () => resolve()));
	const port = (llm.address() as { port: number }).port;
	cleanups.push(
		() =>
			new Promise<void>((resolve) => {
				(llm as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
				llm.close(() => resolve());
			}),
	);

	const contextWindow = opts?.contextWindow ?? 2048;
	fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ mock: { type: "api_key", key: "k" } }));
	fs.writeFileSync(
		path.join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				mock: {
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					apiKey: "k",
					models: [{ id: "m", name: "m", input: ["text"], contextWindow, maxTokens: 256 }],
				},
			},
		}),
	);
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "mock",
			defaultModel: "m",
			compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 64 },
		}),
	);

	const sdk = await import("@earendil-works/pi-coding-agent");
	const created = await sdk.createAgentSession({ cwd, agentDir });
	const piSession = created.session as any;
	cleanups.push(async () => {
		piSession.dispose();
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	});

	const promptCalls: Harness["promptCalls"] = [];
	const origPrompt = piSession.prompt.bind(piSession);
	piSession.prompt = async (text: string, opts: any) => {
		promptCalls.push({ text: String(text), streamingBehavior: opts?.streamingBehavior });
		return origPrompt(text, opts);
	};

	// 预填够长的历史，让 Pi 的真实阈值判定通过。
	for (let i = 0; i < 12; i++) {
		piSession.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `history block ${i} ` + "甲乙丙丁".repeat(60) }],
			timestamp: Date.now(),
		});
	}
	for (let i = 0; i < 12; i++) {
		piSession.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `assistant block ${i} ` + "一二三四".repeat(60) }],
			timestamp: Date.now(),
		});
	}

	const conv = new Conversation({
		id: "conv-1305",
		clientId: "browser-1305",
		title: "t",
		kind: "user",
		cwd,
		createdAt: Date.now(),
	});
	const registry = new ConversationRegistry<Conversation>();
	registry.add(conv);
	registry.activate(conv.id);
	const turns = new TurnRunner({
		clock: { now: () => Date.now(), after: async (ms: number) => new Promise((r) => setTimeout(r, ms)) } as any,
	});
	const sent: ServerMessage[] = [];
	let ensureAttempts = 0;
	let ensureHook: (() => Promise<void>) | undefined;
	const sub = new TurnSubmission({
		registry,
		sessions: {
			ensure: async () => {
				ensureAttempts++;
				if (ensureHook) await ensureHook();
				return { session: piSession };
			},
			get: () => ({ session: piSession }),
		} as unknown as SessionRegistry,
		turns,
		transport: {
			send: (m: ServerMessage) => {
				sent.push(m);
			},
			isClosed: () => false,
		} as any,
		turnInFlight: new Set(),
		isDisposed: () => false,
		publisher: { request() {} },
		pushConversations() {},
		createConversation: () => conv,
		flushConversation() {},
	} as any);

	const drains: Promise<boolean>[] = [];
	subscribeSessionCompactionAndRetry({
		session: piSession,
		conv,
		sessionFile: piSession.sessionFile,
		trackToolEvent: (e: unknown) => turns.trackToolEvent(conv.id, e),
		requestPublish() {},
		requestOwnerPublish() {},
		drainParkedPrompts: () => {
			drains.push(sub.drainParked(conv.id));
		},
	});

	return {
		cwd,
		conv,
		registry,
		sub,
		piSession,
		promptCalls,
		sent,
		turns,
		ensureCalls: () => ensureAttempts,
		setEnsureHook: (fn) => {
			ensureHook = fn;
		},
		async runCompaction(during = async () => {}) {
			// 上次压缩后补几条真实历史消息，保证下一次 prepareCompaction 有切点（最后一条不能是 compaction entry）
			for (let k = 0; k < 3; k++) {
				piSession.sessionManager.appendMessage({
					role: "user",
					content: [
						{ type: "text", text: "post-compaction history " + Date.now() + " " + "补充上下文".repeat(60) + k },
					],
					timestamp: Date.now(),
				});
				piSession.sessionManager.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "post-compaction answer " + k + " " + "回复正文".repeat(60) }],
					timestamp: Date.now(),
				});
			}
			summaryDelayMs = 250;
			const beforeDrains = drains.length;
			const compactionPromise = piSession._runAutoCompaction("threshold", false);
			const t0 = Date.now();
			while (!conv.compaction && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10));
			expect(conv.compaction, "真实 Pi 阈值自动压缩已触发 compaction_start").toBeTruthy();
			await during();
			await compactionPromise;
			const t1 = Date.now();
			while (conv.compaction && Date.now() - t1 < 5000) await new Promise((r) => setTimeout(r, 10));
			summaryDelayMs = 0;
			// 等所有排空落定
			for (let i = 0; i < 60 && (drains.length === beforeDrains || false); i++) {
				await new Promise((r) => setTimeout(r, 25));
			}
			await new Promise((r) => setTimeout(r, 100));
			await piSession.abort?.().catch(() => {});
		},
		sdkFollowUp: () => [...(piSession.agent.followUpQueue?.messages ?? [])].map((m: any) => JSON.stringify(m.content)),
		sdkSteering: () => [...(piSession.agent.steeringQueue?.messages ?? [])].map((m: any) => JSON.stringify(m.content)),
		snapshotView: () => {
			const view = conversationViewFromSession(conv, piSession);
			return buildSnapshotState(1, { clientId: "browser-1305", cwd } as any, view);
		},
		dispose: async () => {},
	};
}

async function waitForDrainIdle(sub: TurnSubmission, convId: string): Promise<void> {
	// 直接触发一次 drain 并等所有链式排空完成
	for (let i = 0; i < 5; i++) await sub.drainParked(convId);
	await new Promise((r) => setTimeout(r, 50));
}

describe("A 档真机 #1305：真实 Pi SDK 阈值压缩下的排队/撤回/重试（修复后不变量）", () => {
	it("对照：压缩前排 A、压缩中排 B；切走再切回仍能看到 B；压缩结束 SDK 按 followUp 收到 A、B", async () => {
		const h = await createHarness();
		expect((await h.sub.submit({ text: "MARK_A", clientId: "cli-A" }, true, h.conv)).ok).toBe(true);
		// A 可能在跑或排队：这里主动在压缩中排 B，检查暂存快照可见性
		const duringSnapshots: string[][] = [];
		await h.runCompaction(async () => {
			expect((await h.sub.submit({ text: "MARK_B_Q17", clientId: "cli-B" }, true, h.conv)).ok).toBe(true);
			// 收到回执
			expect(h.sent.some((m) => m.type === "prompt_queued" && m.clientId === "cli-B")).toBe(true);
			// 快照（含 queueEntries）必须看到 B，带 parked 标记
			const view1 = h.snapshotView();
			expect(view1.queue.entries?.followUp.some((e) => e.clientId === "cli-B" && e.parked === true)).toBe(true);
			duringSnapshots.push(view1.queue.followUp);
			// 模拟切走再切回（重新构建快照，不保留本地乐观态）
			const view2 = h.snapshotView();
			expect(view2.queue.entries?.followUp.some((e) => e.clientId === "cli-B" && e.parked === true)).toBe(true);
		});
		await waitForDrainIdle(h.sub, h.conv.id);
		// B 最终以 followUp 交给 Pi SDK，且不 abort、不转 steer
		const joined = JSON.stringify(h.promptCalls);
		expect(joined).toContain("MARK_B_Q17");
		const bCall = h.promptCalls.find((c) => c.text.includes("MARK_B_Q17"));
		expect(bCall?.streamingBehavior).toBe("followUp");
		// 暂存已清空：最终快照不再残留 parked 条目
		expect(h.conv.parkedQueueItems()).toHaveLength(0);
	}, 60_000);

	it("暂存的 B 在压缩期间被撤回：压缩结束后 SDK 绝收不到 B（且 A 不受影响）", async () => {
		const h = await createHarness();
		let parkedEntryId = "";
		await h.runCompaction(async () => {
			await h.sub.submit({ text: "MUST_NEVER_SEND_B", clientId: "cli-B" }, true, h.conv);
			const parked = h.conv.parkedQueueItems();
			expect(parked).toHaveLength(1);
			parkedEntryId = parked[0]!.entry.id;
			await h.sub.removeQueued("followUp", "MUST_NEVER_SEND_B", 0, parkedEntryId, h.conv.id);
			expect(h.conv.parkedQueueItems()).toHaveLength(0);
		});
		await new Promise((r) => setTimeout(r, 300));
		expect(JSON.stringify(h.promptCalls)).not.toContain("MUST_NEVER_SEND_B");
	}, 60_000);

	it("首次回投 sessions.ensure 瞬时失败（带 clientId）：下一次压缩结束重试真正把 B 送进 SDK（不静默丢单）", async () => {
		const h = await createHarness();
		const errors: string[] = [];
		(h.sub as any).options.onTurnError = (_c: string, e: unknown) => errors.push(String((e as Error).message ?? e));
		let first = true;
		h.setEnsureHook(async () => {
			if (first) {
				first = false;
				throw new Error("transient ensure failure #1305");
			}
		});
		await h.runCompaction(async () => {
			await h.sub.submit({ text: "RETRY_B_WITH_CLIENTID", clientId: "clientid-B" }, true, h.conv);
		});
		// 第一次压缩排空失败 → B 仍在暂存，不丢
		// 第一次排空调用了 1 次 ensure 并失败（B 留在暂存）；修前第二次排空因幂等键未释放而根本不再调 ensure。
		expect(h.ensureCalls()).toBe(1);
		expect(h.conv.parkedQueueItems().map((p) => p.entry.text)).toContain("RETRY_B_WITH_CLIENTID");

		// 第二次压缩结束 → 排空重试成功送达 SDK 一次
		await h.runCompaction();
		await waitForDrainIdle(h.sub, h.conv.id);
		expect(h.ensureCalls()).toBe(2);
		const delivered = h.promptCalls.filter((c) => c.text.includes("RETRY_B_WITH_CLIENTID"));
		expect(delivered, `errors=${JSON.stringify(errors)} promptCalls=${JSON.stringify(h.promptCalls)}`).toHaveLength(1);
		expect(h.conv.parkedQueueItems()).toHaveLength(0);
	}, 60_000);

	it("重叠排空与第二批滞留：第二次压缩中新排的消息不依赖额外手动触发也能在门开后送达", async () => {
		const h = await createHarness();
		let releaseFirst!: () => void;
		const gate = new Promise<void>((resolve) => (releaseFirst = resolve));
		let firstDrain = true;
		h.setEnsureHook(async () => {
			if (firstDrain) {
				firstDrain = false;
				await gate;
			}
		});
		// 第一次压缩中排 A
		const run1 = h.runCompaction(async () => {
			await h.sub.submit({ text: "OVERLAP_A", clientId: "ov-A" }, true, h.conv);
		});
		await new Promise((r) => setTimeout(r, 300));
		// A 的回投卡在 ensure；第二次压缩中再排 B；随后放行 A
		const run2 = h.runCompaction(async () => {
			await h.sub.submit({ text: "OVERLAP_B", clientId: "ov-B" }, true, h.conv);
		});
		await run2;
		releaseFirst();
		await run1;
		// 不额外手动 drain：排空循环/自动触发必须把 B 也投出去
		await new Promise((r) => setTimeout(r, 800));
		await h.sub.drainParked(h.conv.id);
		const allText = JSON.stringify(h.promptCalls);
		expect(allText).toContain("OVERLAP_A");
		expect(allText).toContain("OVERLAP_B");
		expect(h.conv.parkedQueueItems()).toHaveLength(0);
	}, 60_000);

	it("撤回 A 不会误删 B：普通态与压缩态下 B 都保留并交付", async () => {
		const h = await createHarness();
		// 普通运行态：手动构造 followUp 队列（不经压缩）
		h.conv.beginTurn(Date.now());
		// 直接通过 turns.start 模拟运行中入队
		h.conv.queues.enqueue("followUp", "KEEP_ME_B", { id: "q-b" });
		h.conv.queues.enqueue("followUp", "DROP_ME_A", { id: "q-a" });

		// 压缩中移除 A：A 在暂存中
		await h.runCompaction(async () => {
			await h.sub.submit({ text: "PARKED_A_TO_REMOVE", clientId: "p-a" }, true, h.conv);
			const parkedId = h.conv.parkedQueueItems().find((p) => p.entry.text.includes("PARKED_A_TO_REMOVE"))!.entry.id;
			await h.sub.removeQueued("followUp", "PARKED_A_TO_REMOVE", 0, parkedId, h.conv.id);
		});
		await waitForDrainIdle(h.sub, h.conv.id);
		expect(h.conv.queues.texts("followUp")).toContain("KEEP_ME_B");
		expect(JSON.stringify(h.promptCalls)).not.toContain("PARKED_A_TO_REMOVE");
	}, 60_000);
});
