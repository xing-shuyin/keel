import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerMessage } from "../../shared/protocol.js";
import { MockAgentDriver } from "./drivers/mock-driver.js";
import { UniversalAgentService } from "./universal-service.js";

/**
 * #1298：持有端窗口断开超过宽限期后，**可写的共享视图**仍然是用户的窗口。
 *
 * 复现路径（与 issue 的服务端隔离实验一致）：持有端连接断开 → 等宽限期过期 → 另一个客户端以
 * 可写共享视图打开同一条会话 → Agent 发起提问。修复前问卷直接以「No attached client」取消，
 * 查看端根本收不到 `question_pending`。
 */

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-view-question-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	delete process.env.KEEL_DETACH_GRACE_MS;
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("condition not met before timeout");
}

/** 驱动：一轮里发一张问卷，然后把结果写进回复。 */
class AskDriver extends MockAgentDriver {
	override async sendPrompt(
		_prompt: string,
		_attachments: unknown,
		sink: Parameters<MockAgentDriver["sendPrompt"]>[2],
	): Promise<void> {
		const result = await sink.onAskUserQuestions?.(
			[{ id: "q1", question: "Pick one", options: [{ label: "A" }] }],
			new AbortController().signal,
		);
		sink.onTextDelta(`answered:${JSON.stringify(result)}`);
		sink.onTurnComplete({});
	}
}

async function setup() {
	const root = makeTempDir();
	const cwd = join(root, "proj");
	mkdirSync(cwd, { recursive: true });
	const service = new UniversalAgentService({
		cwd,
		dataDir: join(root, "data"),
		engine: "claude",
		driverFactory: (dir) => new AskDriver(dir),
	});
	const ownerFrames: ServerMessage[] = [];
	const ownerSend = (msg: ServerMessage) => void ownerFrames.push(msg);
	const owner = await service.attach("owner", ownerSend);
	const viewerShared: ServerMessage[] = [];
	const viewerSend = (msg: ServerMessage) => void viewerShared.push(msg);
	await service.attach("viewer", () => {}, viewerSend);
	return { service, owner, ownerSend, viewerShared, viewerSend };
}

describe("#1298 共享视图问卷投递", () => {
	it("持有端断开超过宽限期后，可写共享视图仍收到问卷并能作答", async () => {
		process.env.KEEL_DETACH_GRACE_MS = "40";
		const { service, owner, ownerSend, viewerShared, viewerSend } = await setup();
		try {
			const convId = owner.activeConversationId!()!;

			// 持有端窗口断开，宽限期过期
			service.detach("owner", ownerSend);
			await new Promise((r) => setTimeout(r, 150));

			// 另一个客户端以可写共享视图打开同一条会话
			expect(service.openSharedConversation("viewer", "owner", convId, viewerSend, { readOnly: false })).toBe(true);
			viewerShared.length = 0;

			// 查看端发起一轮 → Agent 提问
			expect(
				service.dispatchSharedConversationMessage("viewer", { type: "prompt", text: "ask me", clientId: "p1" }),
			).toBe(true);

			await waitFor(() => viewerShared.some((frame) => frame.type === "question_pending"));
			const question = viewerShared.find(
				(frame): frame is Extract<ServerMessage, { type: "question_pending" }> => frame.type === "question_pending",
			)!;
			expect(question.questions[0]?.question).toBe("Pick one");

			// 查看端作答 → 问卷回收，答案回到持有端会话
			expect(service.resolveSharedQuestion("viewer", question.id, [{ id: "q1", selected: ["A"] }])).toBe(true);
			await waitFor(() => viewerShared.some((frame) => frame.type === "question_retracted"));
			await waitFor(() =>
				(owner.getMessagesOfConversation?.(convId) ?? []).some((m) => JSON.stringify(m).includes("answered")),
			);
		} finally {
			await service.disposeAll();
		}
	}, 30_000);

	it("只有只读查看端时仍按「无人在线」取消（只读不能作答）", async () => {
		process.env.KEEL_DETACH_GRACE_MS = "40";
		const { service, owner, ownerSend, viewerShared, viewerSend } = await setup();
		try {
			const convId = owner.activeConversationId!()!;
			service.detach("owner", ownerSend);
			await new Promise((r) => setTimeout(r, 150));
			expect(service.openSharedConversation("viewer", "owner", convId, viewerSend, { readOnly: true })).toBe(true);
			viewerShared.length = 0;
			expect(
				service.dispatchSharedConversationMessage("viewer", { type: "prompt", text: "ask me", clientId: "p2" }),
			).toBe(true);
			// 只读端连消息都发不出去（先被写权限挡住）；这里只断言不会出现「可作答」的问卷
			await new Promise((r) => setTimeout(r, 300));
			expect(viewerShared.some((frame) => frame.type === "question_pending")).toBe(false);
		} finally {
			await service.disposeAll();
		}
	}, 30_000);
});
