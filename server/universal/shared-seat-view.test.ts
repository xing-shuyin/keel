import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerMessage, UiState } from "../../shared/protocol.js";
import { MockAgentDriver } from "./drivers/mock-driver.js";
import { UniversalAgentService } from "./universal-service.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-shared-seat-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("condition not met before timeout");
}

function snapshotsOf(frames: readonly ServerMessage[]): UiState[] {
	const states: UiState[] = [];
	for (const frame of frames) {
		if (frame.type === "snapshot") states.push(frame.state);
		else if (frame.type === "snapshot_delta") states.push({ ...frame.state, messages: frame.appended } as UiState);
	}
	return states;
}

function messagesUserTexts(messages: readonly { id: string; role: string; content: unknown[] }[]): string[] {
	return messages
		.filter((message) => message.role === "user")
		.map((message) =>
			message.content
				.filter((block): block is { type: "text"; text: string } => {
					const candidate = block as { type?: string; text?: unknown };
					return candidate.type === "text" && typeof candidate.text === "string";
				})
				.map((block) => block.text)
				.join(""),
		);
}

function viewerFramesContainUserText(frames: readonly ServerMessage[], text: string): boolean {
	for (const frame of frames) {
		if (frame.type !== "snapshot" && frame.type !== "snapshot_delta") continue;
		const messages = frame.type === "snapshot" ? frame.state.messages : ((frame.appended ?? []) as UiState["messages"]);
		if (messagesUserTexts(messages).includes(text)) return true;
	}
	return false;
}

function userTexts(state: UiState | undefined): string[] {
	if (!state) return [];
	return state.messages
		.filter((message) => message.role === "user")
		.map((message) =>
			message.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
				.map((block) => block.text)
				.join(""),
		);
}

async function makeService(cwd: string, dataDir: string, driverFactory?: (cwd: string) => MockAgentDriver) {
	const service = new UniversalAgentService({
		cwd,
		dataDir,
		engine: "claude",
		...(driverFactory ? { driverFactory } : {}),
	});
	const ownerFrames: ServerMessage[] = [];
	const viewerFrames: ServerMessage[] = [];
	const viewerSharedFrames: ServerMessage[] = [];
	const owner = await service.attach("owner", (msg) => void ownerFrames.push(msg));
	const viewer = await service.attach(
		"viewer",
		(msg) => void viewerFrames.push(msg),
		(msg) => void viewerSharedFrames.push(msg),
	);
	return { service, owner, viewer, ownerFrames, viewerFrames, viewerSharedFrames };
}

describe("SharedSeatViews：通用引擎共享会话", () => {
	it("附着到宿主非活动对话：不迁移所有权、不切宿主活动对话，快照带 sharedConversation", async () => {
		const root = makeTempDir();
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const { service, owner, viewer, viewerSharedFrames } = await makeService(cwd, join(root, "data"));
		try {
			await owner.prompt("hello owner");
			const targetConvId = owner.activeConversationId!()!;
			await owner.newChat();
			const activeBefore = owner.activeConversationId!();
			expect(activeBefore).not.toBe(targetConvId);

			const sendShared = (msg: ServerMessage) => void viewerSharedFrames.push(msg);
			expect(service.openSharedConversation("viewer", "owner", targetConvId, sendShared, { readOnly: false })).toBe(
				true,
			);

			const states = snapshotsOf(viewerSharedFrames);
			const initial = states.at(-1);
			expect(initial?.conversationId).toBe(targetConvId);
			expect(initial?.sharedConversation).toMatchObject({
				owner: "owner",
				conversationId: targetConvId,
				readOnly: false,
			});
			expect(userTexts(initial)).toContain("hello owner");

			expect(service.holdsConversation("owner", targetConvId)).toBe(true);
			expect(owner.activeConversationId!()).toBe(activeBefore);
			expect(viewer.activeConversationId!()).not.toBe(targetConvId);
			expect(service.sharedConversationTarget("viewer")).toMatchObject({
				conversationId: targetConvId,
				ownerClientId: "owner",
			});

			expect(service.openSharedConversation("viewer", "owner", "uconv-missing", sendShared)).toBe(false);
			expect(service.openSharedConversation("viewer", "nobody", targetConvId, sendShared)).toBe(false);
		} finally {
			await service.disposeAll();
		}
	});

	it("观众输入路由回宿主目标对话：不切宿主活动对话，快照随之后续刷新", async () => {
		const root = makeTempDir();
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const { service, owner, viewerSharedFrames } = await makeService(cwd, join(root, "data"));
		try {
			await owner.prompt("first");
			const targetConvId = owner.activeConversationId!()!;
			await owner.newChat();
			const activeBefore = owner.activeConversationId!();
			const sendShared = (msg: ServerMessage) => void viewerSharedFrames.push(msg);
			service.openSharedConversation("viewer", "owner", targetConvId, sendShared, { readOnly: false });

			expect(service.dispatchSharedConversationMessage("viewer", { type: "prompt", text: "from viewer" })).toBe(true);
			await waitFor(() =>
				(owner.getMessagesOfConversation?.(targetConvId) ?? []).some((m) => JSON.stringify(m).includes("from viewer")),
			);
			expect(owner.activeConversationId!()).toBe(activeBefore);

			await waitFor(() => viewerFramesContainUserText(viewerSharedFrames, "from viewer"));
		} finally {
			await service.disposeAll();
		}
	});

	it("宿主问卷转给共享观众（owner/global），观众作答路由回宿主等待方", async () => {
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
				sink.onThinkingDelta("thinking");
				sink.onTextDelta(`answered:${JSON.stringify(result)}`);
				sink.onTurnComplete({});
			}
		}
		const root = makeTempDir();
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const { service, owner, viewerSharedFrames } = await makeService(cwd, join(root, "data"), (dir) => {
			const driver = new AskDriver(dir);
			return driver;
		});
		try {
			const targetConvId = owner.activeConversationId!()!;
			const sendShared = (msg: ServerMessage) => void viewerSharedFrames.push(msg);
			service.openSharedConversation("viewer", "owner", targetConvId, sendShared, { readOnly: false });
			viewerSharedFrames.length = 0;
			expect(
				service.dispatchSharedConversationMessage("viewer", {
					type: "prompt",
					text: "ask me",
					clientId: "prompt-1",
				}),
			).toBe(true);
			await waitFor(() => viewerSharedFrames.some((frame) => frame.type === "question_pending"));
			const question = viewerSharedFrames.find(
				(frame): frame is Extract<ServerMessage, { type: "question_pending" }> => frame.type === "question_pending",
			)!;
			expect(question.owner).toBe("owner");
			expect(question.global).toBe(true);
			expect(question.questions[0]?.question).toBe("Pick one");
			expect(snapshotsOf(viewerSharedFrames).some((s) => s.sharedConversation?.controller === "viewer")).toBe(true);

			expect(service.resolveSharedQuestion("viewer", question.id, [{ id: "q1", selected: ["A"] }])).toBe(true);
			await waitFor(() => viewerSharedFrames.some((frame) => frame.type === "question_retracted"));
			await waitFor(() =>
				(owner.getMessagesOfConversation?.(targetConvId) ?? []).some((m) => JSON.stringify(m).includes("answered")),
			);
			expect(viewerSharedFrames.some((frame) => frame.type === "question_retracted" && frame.global === true)).toBe(
				true,
			);
		} finally {
			await service.disposeAll();
		}
	});

	it("#1301 原持有端离线后，共享视图里直接切思考档位（还有别的窗口在线时才提示去原端）", async () => {
		const root = makeTempDir();
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const service = new UniversalAgentService({ cwd, dataDir: join(root, "data"), engine: "claude" });
		const ownerFrames: ServerMessage[] = [];
		const ownerSend = (msg: ServerMessage) => void ownerFrames.push(msg);
		const owner = await service.attach("owner", ownerSend);
		const viewerSharedFrames: ServerMessage[] = [];
		const viewerSend = (msg: ServerMessage) => void viewerSharedFrames.push(msg);
		await service.attach("viewer", () => {}, viewerSend);
		try {
			await owner.prompt("seed");
			const targetConvId = owner.activeConversationId!()!;
			expect(service.openSharedConversation("viewer", "owner", targetConvId, viewerSend, { readOnly: false })).toBe(
				true,
			);

			// 原持有端还有窗口在线：提示去原端切换，不在这一页乱改
			viewerSharedFrames.length = 0;
			expect(service.dispatchSharedConversationMessage("viewer", { type: "set_thinking", level: "high" })).toBe(true);
			await waitFor(() => viewerSharedFrames.some((f) => f.type === "notice" && /原持有端/.test(String(f.text))));
			expect(snapshotsOf(viewerSharedFrames).at(-1)?.thinkingLevel).not.toBe("high");

			// 原持有端窗口断开（离线）：当前页面就是用户的窗口 —— 直接生效
			service.detach("owner", ownerSend);
			viewerSharedFrames.length = 0;
			expect(service.dispatchSharedConversationMessage("viewer", { type: "set_thinking", level: "high" })).toBe(true);
			try {
				await waitFor(() => snapshotsOf(viewerSharedFrames).at(-1)?.thinkingLevel === "high");
			} catch (err) {
				throw new Error(
					`${(err as Error).message} frames=${JSON.stringify(viewerSharedFrames.slice(-4))} last=${JSON.stringify(snapshotsOf(viewerSharedFrames).at(-1)?.thinkingLevel)}`,
				);
			}
			expect(viewerSharedFrames.some((f) => f.type === "notice" && /原持有端/.test(String(f.text)))).toBe(false);
		} finally {
			await service.disposeAll();
		}
	}, 30_000);

	it("只读拒绝写；斜杠命令不进模型；takeOverConversation 只附着不搬家", async () => {
		const root = makeTempDir();
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const { service, owner, viewerSharedFrames, viewerFrames } = await makeService(cwd, join(root, "data"));
		try {
			await owner.prompt("seed");
			const targetConvId = owner.activeConversationId!()!;
			const sendShared = (msg: ServerMessage) => void viewerSharedFrames.push(msg);
			service.openSharedConversation("viewer", "owner", targetConvId, sendShared, { readOnly: true });

			const before = (owner.getMessagesOfConversation?.(targetConvId) ?? []).length;
			expect(service.dispatchSharedConversationMessage("viewer", { type: "prompt", text: "nope" })).toBe(true);
			expect(viewerSharedFrames.at(-1)).toMatchObject({ type: "notice", level: "warning" });
			expect((owner.getMessagesOfConversation?.(targetConvId) ?? []).length).toBe(before);

			service.openSharedConversation("viewer", "owner", targetConvId, sendShared, { readOnly: false });
			viewerSharedFrames.length = 0;
			expect(service.dispatchSharedConversationMessage("viewer", { type: "prompt", text: "/help" })).toBe(true);
			expect(viewerSharedFrames.at(-1)).toMatchObject({ type: "notice", level: "warning" });
			expect((owner.getMessagesOfConversation?.(targetConvId) ?? []).length).toBe(before);

			const ownerActive = owner.activeConversationId!();
			expect(await service.takeOverConversation("viewer", "owner", targetConvId)).toBe(true);
			expect(service.sharedConversationTarget("viewer")?.conversationId).toBe(targetConvId);
			expect(service.holdsConversation("owner", targetConvId)).toBe(true);
			expect(owner.activeConversationId!()).toBe(ownerActive);
			expect(viewerSharedFrames.at(-1)).toMatchObject({ type: "notice", level: "info" });

			service.closeSharedConversation("viewer");
			expect(service.sharedConversationTarget("viewer")).toBeUndefined();
			const lastLocal = viewerFrames.filter((m) => m.type === "snapshot").at(-1);
			expect(lastLocal).toBeTruthy();
			if (lastLocal?.type === "snapshot") expect(lastLocal.state.sharedConversation).toBeUndefined();
		} finally {
			await service.disposeAll();
		}
	});
});
