import { mkdtempSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UniversalSession, UniversalSessionStore, MockAgentDriver } from "../../server/universal/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { ConversationSummary, ServerMessage } from "../../server/protocol.js";
import { diffStreamingCues } from "../../web/src/streaming-cues.js";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function controlledDriver(cwd: string) {
	const driver = new MockAgentDriver(cwd);
	const started = deferred();
	const done = deferred();
	let sink!: AgentEventSink;
	const abort = vi.spyOn(driver, "abort").mockImplementation(async () => {
		done.resolve();
	});
	vi.spyOn(driver, "sendPrompt").mockImplementation(async (_prompt, _attachments, events) => {
		sink = events;
		started.resolve();
		await done.promise;
	});
	return {
		driver,
		abort,
		started: started.promise,
		sink: () => sink,
		finish: () => {
			sink.onTurnComplete();
			done.resolve();
		},
	};
}

function latestConversations(frames: ServerMessage[]): ConversationSummary[] {
	const frame = [...frames]
		.reverse()
		.find((item): item is Extract<ServerMessage, { type: "conversations" }> => item.type === "conversations");
	return frame?.conversations ?? [];
}

describe("UniversalSession concurrent conversations", () => {
	let dir: string;
	let sessions: UniversalSession[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "universal-concurrent-"));
		sessions = [];
	});

	afterEach(async () => {
		for (const session of sessions) session.dispose();
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	function makeSession(cwd: string, driver: MockAgentDriver, driverFactory?: (cwd: string) => MockAgentDriver) {
		const frames: ServerMessage[] = [];
		const session = new UniversalSession({
			clientId: "concurrent-test",
			cwd,
			dataDir: dir,
			agentDir: dir,
			store: new UniversalSessionStore(dir),
			driver,
			driverFactory,
			send: (frame) => frames.push(structuredClone(frame)),
		});
		sessions.push(session);
		return { session, frames };
	}

	it("keeps the old conversation running and does not emit a completion cue when switching away", async () => {
		const first = controlledDriver(dir);
		const second = controlledDriver(dir);
		const { session, frames } = makeSession(dir, first.driver, () => second.driver);
		const firstPrompt = session.prompt("first task");
		await first.started;
		const firstId = session.activeConversationId();
		const before = latestConversations(frames);
		const previousMap = new Map(before.map((conv) => [conv.id, !!conv.isStreaming]));

		await session.newChat();
		const secondId = session.activeConversationId();
		const afterSwitch = latestConversations(frames);
		expect(afterSwitch.find((conv) => conv.id === firstId)?.isStreaming).toBe(true);
		expect(Boolean(afterSwitch.find((conv) => conv.id === secondId)?.isStreaming)).toBe(false);
		expect(diffStreamingCues(previousMap, secondId, false, afterSwitch, firstId).finishedConvs).toEqual([]);
		expect(first.abort).not.toHaveBeenCalled();

		const secondPrompt = session.prompt("second task");
		await second.started;
		expect(latestConversations(frames).find((conv) => conv.id === firstId)?.isStreaming).toBe(true);
		expect(latestConversations(frames).find((conv) => conv.id === secondId)?.isStreaming).toBe(true);
		expect(first.abort).not.toHaveBeenCalled();

		first.sink().onTextDelta("first answer");
		second.sink().onTextDelta("second answer");
		first.sink().onTextDelta(" first continuation");
		const deltas = frames.filter(
			(frame): frame is Extract<ServerMessage, { type: "message_delta" }> => frame.type === "message_delta",
		);
		expect(deltas.filter((frame) => frame.conversationId === firstId).map((frame) => frame.seq)).toEqual([1, 2]);
		expect(deltas.filter((frame) => frame.conversationId === secondId).map((frame) => frame.seq)).toEqual([1]);
		second.finish();
		await secondPrompt;
		expect(latestConversations(frames).find((conv) => conv.id === firstId)?.isStreaming).toBe(true);
		expect(latestConversations(frames).find((conv) => conv.id === secondId)?.isStreaming).toBe(false);
		expect(first.abort).not.toHaveBeenCalled();

		await session.switchConversation(firstId);
		expect(session.isStreaming).toBe(true);
		first.finish();
		await firstPrompt;
		expect(session.isStreaming).toBe(false);
	});

	it("does not interrupt a running conversation when switching projects", async () => {
		const otherDir = join(dir, "other-project");
		mkdirSync(otherDir);
		const first = controlledDriver(dir);
		const second = controlledDriver(otherDir);
		const { session } = makeSession(dir, first.driver, () => second.driver);
		const firstPrompt = session.prompt("long task");
		await first.started;

		await session.setCwd(otherDir);
		expect(first.abort).not.toHaveBeenCalled();
		expect((first.driver as any).cwd).toBe(dir);
		expect((second.driver as any).cwd).toBe(otherDir);
		expect(session.activeConversations()).toBe(1);
		const secondPrompt = session.prompt("other project task");
		await second.started;
		expect(session.activeConversations()).toBe(2);
		expect(first.abort).not.toHaveBeenCalled();

		second.finish();
		await secondPrompt;
		expect(session.activeConversations()).toBe(1);
		first.finish();
		await firstPrompt;
	});

	it("stopping the active conversation leaves background generation running", async () => {
		const first = controlledDriver(dir);
		const second = controlledDriver(dir);
		const { session } = makeSession(dir, first.driver, () => second.driver);
		const firstPrompt = session.prompt("background task");
		await first.started;
		const firstId = session.activeConversationId();
		await session.newChat();
		const secondPrompt = session.prompt("active task");
		await second.started;

		await session.abort();
		await secondPrompt;
		expect(second.abort).toHaveBeenCalledTimes(1);
		expect(first.abort).not.toHaveBeenCalled();
		expect(session.activeConversations()).toBe(1);

		await session.switchConversation(firstId);
		expect(session.isStreaming).toBe(true);
		first.finish();
		await firstPrompt;
	});

	it("switching to a finished conversation while another is running routes new prompts to the finished conversation", async () => {
		const store = new UniversalSessionStore(dir);
		const first = controlledDriver(dir);
		const second = controlledDriver(dir);
		const secondResume = vi.spyOn(second.driver, "resumeSession");
		const firstPromptSpy = first.driver.sendPrompt as ReturnType<typeof vi.fn>;
		const secondPromptSpy = second.driver.sendPrompt as ReturnType<typeof vi.fn>;

		const frames: ServerMessage[] = [];
		const session = new UniversalSession({
			clientId: "concurrent-test",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			store,
			driver: first.driver,
			driverFactory: () => second.driver,
			send: (frame) => frames.push(structuredClone(frame)),
		});
		sessions.push(session);

		const finishedId = "uconv-finished-b";
		await store.saveConversation(dir, {
			id: finishedId,
			cwd: dir,
			engine: "claude",
			title: "Finished B",
			driverSessionId: "sid-finished-b",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [
				{ id: "u-old", role: "user", content: [{ type: "text", text: "old question" }], timestamp: 1000 },
				{ id: "a-old", role: "assistant", content: [{ type: "text", text: "old answer" }], timestamp: 1001 },
			],
		});

		const runningId = session.activeConversationId();
		const runningTurn = session.prompt("task on A");
		await first.started;

		await session.switchSession(finishedId);
		expect(session.activeConversationId()).toBe(finishedId);
		expect(session.isStreaming).toBe(false);
		expect(first.abort).not.toHaveBeenCalled();

		const bTurn = session.prompt("follow-up on B");
		await second.started;

		expect(session.activeConversations()).toBe(2);
		expect(secondResume).toHaveBeenCalledWith("sid-finished-b");
		expect(secondPromptSpy).toHaveBeenCalledWith("follow-up on B", expect.anything(), expect.anything());
		expect(firstPromptSpy).toHaveBeenCalledTimes(1);
		expect(firstPromptSpy).not.toHaveBeenCalledWith("follow-up on B", expect.anything(), expect.anything());
		expect(session.getMessagesOfConversation(runningId)?.map((m) => m.content)).not.toContainEqual([
			{ type: "text", text: "follow-up on B" },
		]);
		expect(
			session
				.getMessagesOfConversation(finishedId)
				?.some((m) => m.content.some((b) => b.type === "text" && b.text === "follow-up on B")),
		).toBe(true);

		second.finish();
		await bTurn;
		first.finish();
		await runningTurn;
	});

	it("工具执行期插队支持完整附件、clientId、撤回/删除，且回合结束后优先出队", async () => {
		const drv = controlledDriver(dir);
		const sendSpy = vi.mocked(drv.driver.sendPrompt);
		const { session, frames } = makeSession(dir, drv.driver);

		const firstTurn = session.submitPrompt({ text: "run tool" });
		await drv.started;
		drv.sink().onToolStart("tc-1", "bash", { command: "ls" });

		const att1 = { path: "a.ts", name: "a.ts", mode: "reference" as const };
		const att2 = { path: "b.ts", name: "b.ts", mode: "reference" as const };
		await session.submitPrompt({ text: "steer-one", attachments: [att1], clientId: "cli-u-1" });
		await session.submitPrompt({ text: "steer-two", attachments: [att2], clientId: "cli-u-2" });

		// 工具执行期不触发 abort，两条插队进入 steering 队列并带 clientId 与附件
		expect(drv.abort).not.toHaveBeenCalled();
		const latestQueue = () => {
			for (let i = frames.length - 1; i >= 0; i -= 1) {
				const f = frames[i];
				if (f?.type === "snapshot") return f.state.queue;
				if (f?.type === "snapshot_delta" && f.state.queue) return f.state.queue;
			}
			return undefined;
		};
		const queueState = latestQueue();
		expect(queueState?.steering).toEqual(["steer-one", "steer-two"]);
		expect(queueState?.entries?.steering).toHaveLength(2);
		expect(queueState?.entries?.steering[0]).toMatchObject({
			clientId: "cli-u-1",
			text: "steer-one",
		});
		expect(queueState?.entries?.steering[0]?.attachments?.[0]?.name).toBe("a.ts");

		// 撤回/删除第一条插队消息
		const firstSteerId = queueState?.entries?.steering[0]?.id;
		session.removeQueued("steer", "steer-one", 0, firstSteerId);
		expect(latestQueue()?.steering).toEqual(["steer-two"]);

		// 工具结束并完成第一轮，幸存的 steer-two 带附件自动出队发送。
		// 出队是收尾里的 `void this.prompt(...)`（不 await），所以只能等**可观测结果**：
		// 固定 `setTimeout(10)` 在高负载 CI 下不够，是这条用例偶发失败的根因。
		drv.sink().onToolEnd("tc-1", { output: "ok" });
		drv.finish();
		await firstTurn;
		await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));
		expect(sendSpy.mock.calls[1]?.[0]).toContain("steer-two");
		expect(sendSpy.mock.calls[1]?.[1]).toEqual(expect.arrayContaining([expect.objectContaining({ name: "b.ts" })]));
	});

	it("纯流式吐字期插队触发智能混合打断并立即开启新轮", async () => {
		const drv = controlledDriver(dir);
		const sendSpy = vi.mocked(drv.driver.sendPrompt);
		const { session } = makeSession(dir, drv.driver);

		const firstTurn = session.submitPrompt({ text: "long streaming" });
		await drv.started;
		// pendingToolCalls === 0（纯流式吐字期），插队直接 abort 并发送新问题
		const secondTurn = session.submitPrompt({ text: "interrupt now", clientId: "cli-u-int" });
		await firstTurn;
		// abort 之后新的一轮要 await 技能扫描、附件落盘才发出：等可观测结果，
		// 不能靠固定 `setTimeout(10)`（高负载 CI 下就是这条用例偶发失败的根因）。
		await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));

		expect(drv.abort).toHaveBeenCalledTimes(1);
		expect(sendSpy.mock.calls[1]?.[0]).toBe("interrupt now");
		drv.finish();
		await secondTurn;
	});
});
