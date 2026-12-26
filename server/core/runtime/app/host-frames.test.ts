import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ElsewhereRunning, ServerMessage, SessionRow } from "../../../../shared/protocol.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { ConversationFrameFact } from "../domains/history/frame.js";
import { buildClientFrames } from "./host-frames.js";
import type { ClientRuntime } from "./client-runtime.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const UUID_A = "11111111-1111-4111-8111-111111111111";

function writePiTranscript(file: string, id: string, cwd: string, text: string, ts = 1_700_000_000_000): void {
	const header = { type: "session", id, cwd, version: 2, timestamp: new Date(ts).toISOString() };
	const message = {
		type: "message",
		id: `m-${id}`,
		parentId: header.id,
		timestamp: new Date(ts + 1).toISOString(),
		message: { role: "user", content: [{ type: "text", text }], timestamp: ts + 1 },
	};
	writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, "utf8");
}

function frameOf(sent: ServerMessage[], type: "session_rows"): Extract<ServerMessage, { type: "session_rows" }> {
	const frame = [...sent].reverse().find((m) => m.type === type);
	if (!frame || frame.type !== type) throw new Error(`没有 ${type} 帧`);
	return frame;
}

function setup() {
	const root = makeTempDir("keel-host-frames-");
	const project = join(root, "proj");
	const sessions = join(root, "sessions");
	mkdirSync(project, { recursive: true });
	mkdirSync(sessions, { recursive: true });
	const sent: ServerMessage[] = [];
	const pinned = new Set<string>();
	let facts: ConversationFrameFact[] = [];
	let elsewhere: ElsewhereRunning[] = [];
	let activeId = "";
	let scanGen = 0;
	const runtime = {
		cwd: project,
		sessionLimits: new Map<string, number>(),
		sessionListRequestIds: new Map<string, string>(),
		options: { elsewhere: () => elsewhere },
		noteSessionsRequested: () => {},
		historyScanFor: () => ({ root: sessions }),
		beginSessionScan: () => ++scanGen,
		shouldDeliverSessionFrame: () => true,
		noteSessionFrameDelivered: () => {},
		historyState: () => new Map(),
		surface: () => ({
			conversations: () => ({ facts: () => facts }),
		}),
		activeConversationId: () => activeId || undefined,
	} as unknown as ClientRuntime;
	const stateStore = {
		isSessionPinned: (_cwd: string, file: string) => pinned.has(file),
	} as unknown as SettingsStorePort;
	const frames = buildClientFrames({
		transport: { send: (msg) => void sent.push(msg), isClosed: () => false },
		stateStore,
		clientId: "client-1",
		runtime,
		projectSource: {} as never,
		modelPusher: { push: async () => {} } as never,
	});
	return {
		project,
		sessions,
		sent,
		frames,
		pinned,
		setFacts: (next: ConversationFrameFact[]) => {
			facts = next;
		},
		setElsewhere: (next: ElsewhereRunning[]) => {
			elsewhere = next;
		},
		setActiveId: (next: string) => {
			activeId = next;
		},
	};
}

describe("pi 会话行帧（旧 conversations 帧退场）", () => {
	it("首次扫盘与 refreshSessionsFor 只发 session_rows（不发 conversations）", async () => {
		const ctx = setup();
		const file = join(ctx.sessions, `2026-12-22_${UUID_A}.jsonl`);
		writePiTranscript(file, UUID_A, ctx.project, "帮我修登录");
		await ctx.frames.refreshSessionsFor!(ctx.project);
		expect((ctx.sent as { type: string }[]).some((m) => m.type === "conversations")).toBe(false);
		const frame = frameOf(ctx.sent, "session_rows");
		expect(frame.project).toBe(ctx.project);
		expect(frame.rows.map((r) => r.key.id)).toEqual([UUID_A]);
	});

	it("resendSessionRows：用缓存条目 + 当前 facts/elsewhere/activeId 重发（不重扫磁盘）", async () => {
		const ctx = setup();
		const file = join(ctx.sessions, `2026-12-22_${UUID_A}.jsonl`);
		writePiTranscript(file, UUID_A, ctx.project, "帮我修登录");
		await ctx.frames.refreshSessionsFor!(ctx.project);
		ctx.sent.length = 0;

		// 删掉转录文件：证明重发只用缓存 entries（没有重新扫盘）
		unlinkSync(file);
		ctx.setFacts([
			{
				id: "c-1",
				title: "帮我修登录",
				cwd: ctx.project,
				kind: "user",
				sessionId: UUID_A,
				sessionFile: file,
				messageCount: 1,
				isStreaming: true,
				completionPending: true,
				hasQuestion: true,
			},
			{
				id: "c-2",
				title: "新对话",
				cwd: ctx.project,
				kind: "user",
				messageCount: 0,
				isStreaming: false,
			},
		]);
		ctx.setElsewhere([
			{ owner: "other", convId: "c-9", title: "别处", cwd: ctx.project, isStreaming: true, engine: "pi" },
		]);
		ctx.setActiveId("c-1");
		ctx.frames.resendSessionRows!();

		expect((ctx.sent as { type: string }[]).some((m) => m.type === "conversations")).toBe(false);
		const frame = frameOf(ctx.sent, "session_rows");
		// 行帧不再带 activeId / elsewhere 旁路：跨端运行信息并入各行 activity.elsewhere。
		expect(frame).not.toHaveProperty("activeId");
		expect(frame).not.toHaveProperty("elsewhere");
		const elsewhereRow = frame.rows.find((r) => r.activity.elsewhere === "other");
		expect(elsewhereRow?.title).toBe("别处");
		expect(elsewhereRow?.project).toBe(ctx.project);
		const persisted = frame.rows.find((r) => r.key.id === UUID_A)!;
		expect(persisted.title).toBe("帮我修登录");
		expect(persisted.resident).toBe(true);
		expect(persisted.activity).toEqual({ streaming: true, pending: true, question: "" });
		const draft = frame.rows.find((r) => r.key.id === "c-2") as SessionRow;
		expect(draft.persisted).toBe(false);
	});

	it("改名 / 钉住 / 删除后刷新行帧：新标题、置顶与消失的行都能看到", async () => {
		const ctx = setup();
		const file = join(ctx.sessions, `2026-12-22_${UUID_A}.jsonl`);
		writePiTranscript(file, UUID_A, ctx.project, "旧标题");

		// 改名：append-only session_info（与真实 renameSessionFile 同口径）
		writeFileSync(file, `${JSON.stringify({ type: "session_info", name: "新标题" })}\n`, { flag: "a" });
		await ctx.frames.refreshSessionsFor!(ctx.project);
		expect(frameOf(ctx.sent, "session_rows").rows.find((r) => r.key.id === UUID_A)?.title).toBe("新标题");

		// 钉住：设置存储更新后重扫，行帧带 pinned
		ctx.sent.length = 0;
		ctx.pinned.add(file);
		await ctx.frames.refreshSessionsFor!(ctx.project);
		expect(frameOf(ctx.sent, "session_rows").rows.find((r) => r.key.id === UUID_A)?.pinned).toBe(true);

		// 删除：文件消失后重扫，行帧不再带这一行
		ctx.sent.length = 0;
		unlinkSync(file);
		await ctx.frames.refreshSessionsFor!(ctx.project);
		expect(frameOf(ctx.sent, "session_rows").rows.some((r) => r.key.id === UUID_A)).toBe(false);
	});

	it("resendSessionRows：只有事实变化也立刻带新标题 / 运行态，不等磁盘重扫", async () => {
		const ctx = setup();
		const file = join(ctx.sessions, `2026-12-22_${UUID_A}.jsonl`);
		writePiTranscript(file, UUID_A, ctx.project, "旧标题");
		await ctx.frames.refreshSessionsFor!(ctx.project);
		ctx.sent.length = 0;
		ctx.setFacts([
			{
				id: "c-1",
				title: "刚发的首条提示词",
				cwd: ctx.project,
				kind: "user",
				sessionId: UUID_A,
				sessionFile: file,
				messageCount: 3,
				isStreaming: true,
				completionPending: true,
			},
		]);
		ctx.frames.resendSessionRows!();
		const row = frameOf(ctx.sent, "session_rows").rows.find((r) => r.key.id === UUID_A)!;
		expect(row.title).toBe("刚发的首条提示词");
		expect(row.messageCount).toBe(3);
		expect(row.persisted).toBe(true);
		expect(row.ephemeral).toBeUndefined();
		expect(row.activity).toEqual({ streaming: true, pending: true });
	});

	it("盘上会话同时在 elsewhere 里时，服务端直接合并成单行并带 activity.elsewhere（不重复出第二行）", async () => {
		const ctx = setup();
		const file = join(ctx.sessions, `2026-12-22_${UUID_A}.jsonl`);
		writePiTranscript(file, UUID_A, ctx.project, "帮我修登录");
		ctx.pinned.add(file);
		ctx.setElsewhere([
			{
				owner: "desktop-1",
				convId: "c-9",
				title: "帮我修登录",
				cwd: ctx.project,
				sessionFile: file,
				isStreaming: false,
				hasQuestion: true,
				questionTitle: "请选择方案",
				engine: "pi",
			},
		]);
		await ctx.frames.refreshSessionsFor!(ctx.project);
		const frame = frameOf(ctx.sent, "session_rows");
		expect(frame.rows).toHaveLength(1);
		expect(frame.rows[0]?.key.id).toBe(UUID_A);
		expect(frame.rows[0]?.pinned).toBe(true);
		// 行身份只有 key：不把对方席位的局部句柄（c-9）写进行里，避免跨端串号。
		expect(frame.rows[0]?.key.id).toBe(UUID_A);
		expect(frame.rows[0]?.activity.elsewhere).toBe("desktop-1");
		expect(frame.rows[0]?.activity.question).toBe("请选择方案");
	});
});

describe("buildClientFrames · list_sessions requestId 回执", () => {
	it("refreshSessions(requestId) 写入并在会话行帧上回填、消费后不再重复携带", async () => {
		const { project, sessions, sent, frames } = setup();
		writePiTranscript(join(sessions, "s1.jsonl"), UUID_A, project, "第一条会话");
		const reqMap = new Map<string, string>();
		const rt = frames as unknown as { transport: unknown };
		void rt;
		// runtime 是闭包内对象：通过 frames.refreshSessions 传参触发写入，验证出帧带 requestId
		await frames.refreshSessions("req-list-1");
		const first = frameOf(sent, "session_rows");
		expect(first.requestId).toBe("req-list-1");
		sent.length = 0;
		await frames.refreshSessions();
		const second = frameOf(sent, "session_rows");
		expect(second.requestId).toBeUndefined();
	});
});
