import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { claudeImportSource } from "../../server/conversation-import/engines/claude.js";
import { codexImportSource } from "../../server/conversation-import/engines/codex.js";
import { dshImportSource } from "../../server/conversation-import/engines/dsh.js";
import { agyImportSource } from "../../server/conversation-import/engines/agy.js";
import { cleanImportedUserText, stripPromptPreamble } from "../../server/conversation-import/messages.js";
import { applyConversationImport, scanImportCandidates } from "../../server/conversation-import/index.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";

const PROJECT = "/proj/demo";
const MARKER_PROMPT = [
	"────────── Inline Markers ──────────",
	"Use inline markers in reply text for status actions.",
	"",
	"- Rename conversation: [[conv:rename:<title>]]",
	"──────────",
	"",
	"真实用户请求",
].join("\n");

let root: string;
let dataDir: string;

function lines(...entries: unknown[]): string {
	return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

function write(file: string, content: string | Buffer): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, content);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "keel-import-"));
	dataDir = join(root, "data");
	mkdirSync(dataDir, { recursive: true });
	// 每个引擎的存储根都指向临时目录：import 逻辑只认这些环境变量，不碰真实 HOME。
	process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
	process.env.CODEX_HOME = join(root, "codex");
	process.env.ANTIGRAVITY_CLI_HOME = join(root, "agy");
	process.env.XDG_DATA_HOME = join(root, "xdg");
	process.env.DSH_HOME = join(root, "dsh");
});

afterEach(() => {
	for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "ANTIGRAVITY_CLI_HOME", "XDG_DATA_HOME", "DSH_HOME"]) {
		delete process.env[key];
	}
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {}
});

describe("conversation-import · 用户正文清洗", () => {
	it("去掉 Inline Markers 前导横幅，保留真实请求", () => {
		expect(stripPromptPreamble(MARKER_PROMPT)).toBe("真实用户请求");
		expect(cleanImportedUserText(MARKER_PROMPT)).toBe("真实用户请求");
	});

	it("丢掉引擎注入的伪用户消息（AGENTS.md / system-reminder）", () => {
		expect(cleanImportedUserText("# AGENTS.md instructions for /proj\n…")).toBe("");
		expect(cleanImportedUserText("<system-reminder>you are …</system-reminder>")).toBe("");
		expect(cleanImportedUserText("正常消息")).toBe("正常消息");
	});
});

describe("conversation-import · Claude", () => {
	const sessionId = "11111111-1111-4111-8111-111111111111";

	beforeEach(() => {
		write(
			join(root, "claude", "projects", "-proj-demo", `${sessionId}.jsonl`),
			lines(
				{ type: "queue-operation", operation: "enqueue", sessionId },
				{
					type: "user",
					cwd: PROJECT,
					sessionId,
					timestamp: "2026-05-01T10:00:00.000Z",
					message: { role: "user", content: MARKER_PROMPT },
				},
				{
					type: "assistant",
					cwd: PROJECT,
					sessionId,
					timestamp: "2026-05-01T10:00:05.000Z",
					message: {
						role: "assistant",
						model: "claude-x",
						content: [
							{ type: "thinking", thinking: "先看文件" },
							{ type: "text", text: "读一下" },
							{ type: "tool_use", id: "tool-1", name: "Read", input: { file: "a.ts" } },
						],
					},
				},
				{
					type: "user",
					cwd: PROJECT,
					sessionId,
					timestamp: "2026-05-01T10:00:06.000Z",
					message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }] },
				},
				{
					type: "assistant",
					cwd: PROJECT,
					sessionId,
					isSidechain: true,
					timestamp: "2026-05-01T10:00:07.000Z",
					message: { role: "assistant", content: [{ type: "text", text: "子代理输出" }] },
				},
			),
		);
	});

	it("扫描出 cwd / 清洗后的标题", async () => {
		const scanned = await scanImportCandidates({ dataDir, engine: "claude" });
		expect(scanned.available).toBe(true);
		expect(scanned.candidates).toHaveLength(1);
		expect(scanned.candidates[0]).toMatchObject({
			engine: "claude",
			externalId: sessionId,
			cwd: PROJECT,
			title: "真实用户请求",
			status: "new",
		});
	});

	it("按 keel 口径映射 text / thinking / toolCall / toolResult，并跳过 sidechain", async () => {
		const [meta] = (await scanImportCandidates({ dataDir, engine: "claude" })).candidates;
		const messages = await claudeImportSource.read(meta!);
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(messages[0]!.content[0]).toEqual({ type: "text", text: "真实用户请求" });
		expect(messages[1]!.content.map((b) => b.type)).toEqual(["thinking", "text", "toolCall"]);
		expect(messages[1]!.model).toBe("claude-x");
		expect(messages[2]).toMatchObject({ role: "toolResult", toolCallId: "tool-1" });
	});
});

describe("conversation-import · Codex", () => {
	const sessionId = "22222222-2222-4222-8222-222222222222";

	beforeEach(() => {
		write(
			join(root, "codex", "sessions", "2026", "05", "01", `rollout-2026-05-01T10-00-00-${sessionId}.jsonl`),
			lines(
				{
					timestamp: "2026-05-01T10:00:00.000Z",
					type: "session_meta",
					payload: { id: sessionId, cwd: PROJECT, timestamp: "2026-05-01T10:00:00.000Z" },
				},
				{
					timestamp: "2026-05-01T10:00:01.000Z",
					type: "response_item",
					payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "系统提示" }] },
				},
				{
					timestamp: "2026-05-01T10:00:02.000Z",
					type: "response_item",
					payload: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "# AGENTS.md instructions for /proj/demo" }],
					},
				},
				{
					timestamp: "2026-05-01T10:00:03.000Z",
					type: "response_item",
					payload: { type: "message", role: "user", content: [{ type: "input_text", text: MARKER_PROMPT }] },
				},
				{
					timestamp: "2026-05-01T10:00:04.000Z",
					type: "response_item",
					payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "好的" }] },
				},
				{
					timestamp: "2026-05-01T10:00:05.000Z",
					type: "response_item",
					payload: { type: "function_call", name: "bash", arguments: '{"cmd":"ls"}', call_id: "call-1" },
				},
				{
					timestamp: "2026-05-01T10:00:06.000Z",
					type: "response_item",
					payload: { type: "function_call_output", call_id: "call-1", output: "a.ts" },
				},
			),
		);
	});

	it("扫描出 cwd 与清洗后的标题", async () => {
		const [candidate] = (await scanImportCandidates({ dataDir, engine: "codex" })).candidates;
		expect(candidate).toMatchObject({ externalId: sessionId, cwd: PROJECT, title: "真实用户请求" });
	});

	it("只保留真人消息 + 工具调用/结果", async () => {
		const [meta] = (await scanImportCandidates({ dataDir, engine: "codex" })).candidates;
		const messages = await codexImportSource.read(meta!);
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant", "toolResult"]);
		expect(messages[0]!.content).toEqual([{ type: "text", text: "真实用户请求" }]);
		expect(messages[2]!.content[0]).toMatchObject({ type: "toolCall", id: "call-1", name: "bash" });
		expect(messages[3]).toMatchObject({ role: "toolResult", toolCallId: "call-1" });
	});
});

describe("conversation-import · DSH", () => {
	const sessionId = "33333333-3333-4333-8333-333333333333";

	beforeEach(() => {
		const body = lines(
			{ type: "session", version: 4, id: sessionId, createdAt: 1_778_000_000_000, cwd: PROJECT },
			{ type: "session/title", seq: 1, data: { title: "示例会话" } },
			{
				type: "system/message",
				seq: 2,
				data: { message: { role: "system", content: [{ type: "text", text: "系统" }] } },
			},
			{ type: "user/message", seq: 3, data: { content: [{ type: "text", text: MARKER_PROMPT }] } },
			{
				type: "user/message",
				seq: 4,
				data: { content: [{ type: "text", text: "<system-reminder>注入</system-reminder>" }] },
			},
			{
				type: "assistant/message",
				seq: 5,
				data: {
					time: 1_778_000_001_000,
					message: {
						role: "assistant",
						content: [
							{ type: "reasoning", text: "想一下" },
							{ type: "text", text: "答复" },
						],
					},
				},
			},
			{ type: "tool/call", seq: 6, data: { callId: "c-1", name: "bash", arguments: '{"cmd":"ls"}' } },
			{
				type: "tool/result",
				seq: 7,
				data: {
					toolCallId: "c-1",
					message: { toolCallId: "c-1", isError: false, content: [{ type: "text", text: "a.ts" }] },
				},
			},
		);
		write(
			join(root, "dsh", "sessions", "--proj-demo--", sessionId, "session.v4.jsonl.zstd"),
			zstdCompressSync(Buffer.from(body)),
		);
	});

	it("读 .zstd 转录并跳过注入消息", async () => {
		const [candidate] = (await scanImportCandidates({ dataDir, engine: "dsh" })).candidates;
		expect(candidate).toMatchObject({ externalId: sessionId, cwd: PROJECT, title: "示例会话" });
		const messages = await dshImportSource.read(candidate!);
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant", "toolResult"]);
		expect(messages[0]!.content).toEqual([{ type: "text", text: "真实用户请求" }]);
		expect(messages[1]!.content.map((b) => b.type)).toEqual(["thinking", "text"]);
	});
});

describe("conversation-import · 写入 keel 存储", () => {
	const first = "44444444-4444-4444-8444-444444444444";

	function writeClaude(sessionId: string, answer: string): void {
		write(
			join(root, "claude", "projects", "-proj-demo", `${sessionId}.jsonl`),
			lines(
				{
					type: "user",
					cwd: PROJECT,
					sessionId,
					timestamp: "2026-05-01T10:00:00.000Z",
					message: { role: "user", content: "你好" },
				},
				{
					type: "assistant",
					cwd: PROJECT,
					sessionId,
					timestamp: "2026-05-01T10:00:01.000Z",
					message: { role: "assistant", content: [{ type: "text", text: answer }] },
				},
			),
		);
	}

	it("保留 driverSessionId 以便原生续接，并支持原地刷新", async () => {
		writeClaude(first, "第一次答复");
		const applied = await applyConversationImport({ dataDir, engine: "claude", externalIds: [first] });
		expect(applied.failed).toEqual([]);
		expect(applied.applied[0]).toMatchObject({ externalId: first, status: "new", messages: 2 });

		const store = new UniversalSessionStore(dataDir, "claude");
		const [stored] = store.listConversations(PROJECT);
		expect(stored).toMatchObject({ engine: "claude", cwd: PROJECT, driverSessionId: first, title: "你好" });

		// 已一致 → 状态 same，重复导入不产生新对话
		const rescan = await scanImportCandidates({ dataDir, engine: "claude" });
		expect(rescan.candidates[0]).toMatchObject({ status: "same", importedId: stored!.id });

		// 引擎侧继续聊过（文件更新更晚）→ behind，覆盖正文但沿用 id / 标题 / 置顶
		writeClaude(first, "第二次答复");
		const future = new Date(Date.now() + 60_000);
		utimesSync(join(root, "claude", "projects", "-proj-demo", `${first}.jsonl`), future, future);
		const behind = await scanImportCandidates({ dataDir, engine: "claude" });
		expect(behind.candidates[0]?.status).toBe("behind");

		const pinned = store.listConversations(PROJECT)[0]!;
		await store.saveConversation(PROJECT, { ...pinned, pinned: true, title: "我的标题" });
		const again = await applyConversationImport({ dataDir, engine: "claude", externalIds: [first] });
		expect(again.applied[0]).toMatchObject({ id: stored!.id, status: "behind" });
		const [refreshed] = store.listConversations(PROJECT);
		expect(store.listConversations(PROJECT)).toHaveLength(1);
		expect(refreshed).toMatchObject({ id: stored!.id, pinned: true, title: "我的标题" });
		expect(refreshed!.messages.at(-1)?.content[0]).toEqual({ type: "text", text: "第二次答复" });
	});

	it("只导入选中项，未知会话如实报告失败", async () => {
		writeClaude(first, "答复");
		const other = "55555555-5555-4555-8555-555555555555";
		writeClaude(other, "另一条");
		const result = await applyConversationImport({ dataDir, engine: "claude", externalIds: [first, "missing-id"] });
		expect(result.applied.map((item) => item.externalId)).toEqual([first]);
		expect(result.failed.map((item) => item.externalId)).toEqual(["missing-id"]);
	});
});

describe("conversation-import · 引擎不可用时如实降级", () => {
	it("没有本地存储 → available=false 且无候选", async () => {
		const scanned = await scanImportCandidates({ dataDir, engine: "agy" });
		expect(scanned).toMatchObject({ available: false, candidates: [] });
		expect(agyImportSource.available()).toBe(false);
	});
});
