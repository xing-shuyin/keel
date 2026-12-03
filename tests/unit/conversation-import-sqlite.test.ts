import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyConversationImport, scanImportCandidates } from "../../server/conversation-import/index.js";
import { agyImportSource } from "../../server/conversation-import/engines/agy.js";
import { opencodeImportSource } from "../../server/conversation-import/engines/opencode.js";

/**
 * agy / opencode 的会话索引存在 SQLite 里，扫描只能走 `node:sqlite`（Node ≥22.13 免 flag）。
 * 运行时没有这个模块时整组跳过——不是「测试失败」，而是这台机器确实读不到这种存储。
 */
const sqlite = await import("node:sqlite").catch(() => null);

const AGY_SESSION = "66666666-6666-4666-8666-666666666666";
const OC_SESSION = "ses_demo0000000000000000000";
const PROJECT = "/proj/demo";

let root: string;
let dataDir: string;

function sqliteFile(file: string, statements: string[]): void {
	mkdirSync(join(file, ".."), { recursive: true });
	const db = new (sqlite as typeof import("node:sqlite")).DatabaseSync(file);
	try {
		for (const statement of statements) db.exec(statement);
	} finally {
		db.close();
	}
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "keel-import-sqlite-"));
	dataDir = join(root, "data");
	mkdirSync(dataDir, { recursive: true });
	process.env.ANTIGRAVITY_CLI_HOME = join(root, "agy");
	process.env.XDG_DATA_HOME = join(root, "xdg");
});

afterEach(() => {
	delete process.env.ANTIGRAVITY_CLI_HOME;
	delete process.env.XDG_DATA_HOME;
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {}
});

describe.skipIf(!sqlite)("conversation-import · Antigravity (SQLite 索引 + transcript_full.jsonl)", () => {
	beforeEach(() => {
		const home = join(root, "agy");
		sqliteFile(join(home, "conversation_summaries.db"), [
			`create table conversation_summaries (
				conversation_id text primary key,
				title text not null default '',
				step_count integer not null default 0,
				last_modified_time datetime not null,
				workspace_uris text not null,
				parent_conversation_id text not null default ''
			)`,
			`insert into conversation_summaries values
				('${AGY_SESSION}', '示例会话', 2, '2026-05-01 10:00:06.123456+00:00', '["file://${PROJECT}"]', '')`,
			`insert into conversation_summaries values
				('nested-session', '子会话', 1, '2026-05-01 09:00:00+00:00', '["file://${PROJECT}"]', '${AGY_SESSION}')`,
		]);
		const transcript = join(home, "brain", AGY_SESSION, ".system_generated", "logs", "transcript_full.jsonl");
		mkdirSync(join(transcript, ".."), { recursive: true });
		writeFileSync(
			transcript,
			[
				{
					step_index: 0,
					type: "USER_INPUT",
					created_at: "2026-05-01T10:00:00Z",
					content: "<USER_REQUEST>\n你好呀\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n时间\n</ADDITIONAL_METADATA>",
				},
				{
					step_index: 1,
					type: "PLANNER_RESPONSE",
					created_at: "2026-05-01T10:00:02Z",
					thinking: "想一想",
					content: "你好！",
					model: "gemini-x",
				},
				{ step_index: 2, type: "GENERIC", created_at: "2026-05-01T10:00:03Z", content: "工具输出" },
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
		);
	});

	it("从 workspace_uris 取 cwd，剥掉 <USER_REQUEST> 信封，跳过子会话", async () => {
		const scanned = await scanImportCandidates({ dataDir, engine: "agy" });
		expect(scanned.candidates).toHaveLength(1);
		expect(scanned.candidates[0]).toMatchObject({
			engine: "agy",
			externalId: AGY_SESSION,
			cwd: PROJECT,
			title: "示例会话",
			preview: "你好呀",
		});
		const messages = await agyImportSource.read(scanned.candidates[0]!);
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
		expect(messages[0]!.content).toEqual([{ type: "text", text: "你好呀" }]);
		expect(messages[1]!.content.map((b) => b.type)).toEqual(["thinking", "text"]);
	});

	it("导入后落进 keel 的 agy 会话存储", async () => {
		const result = await applyConversationImport({ dataDir, engine: "agy", externalIds: [AGY_SESSION] });
		expect(result.applied[0]).toMatchObject({ externalId: AGY_SESSION, cwd: PROJECT, messages: 2 });
	});
});

describe.skipIf(!sqlite)("conversation-import · OpenCode (SQLite session/message/part)", () => {
	beforeEach(() => {
		const dbFile = join(root, "xdg", "opencode", "opencode.db");
		sqliteFile(dbFile, [
			"create table session (id text primary key, parent_id text, directory text not null, title text not null, time_created integer, time_updated integer)",
			"create table message (id text primary key, session_id text, time_created integer, data text)",
			"create table part (id text primary key, message_id text, session_id text, time_created integer, data text)",
			`insert into session values ('${OC_SESSION}', null, '${PROJECT}', '问候', 1778000000000, 1778000005000)`,
			`insert into message values ('msg-1', '${OC_SESSION}', 1778000000000, '{"role":"user"}')`,
			`insert into message values ('msg-2', '${OC_SESSION}', 1778000001000, '{"role":"assistant","model":{"modelID":"big-pickle"}}')`,
			`insert into part values ('p1', 'msg-1', '${OC_SESSION}', 1778000000001, '{"type":"text","text":"你好"}')`,
			`insert into part values ('p2', 'msg-2', '${OC_SESSION}', 1778000001001, '{"type":"reasoning","text":"想一下"}')`,
			`insert into part values ('p3', 'msg-2', '${OC_SESSION}', 1778000001002, '{"type":"text","text":"你好呀"}')`,
			`insert into part values ('p4', 'msg-2', '${OC_SESSION}', 1778000001003, '{"type":"tool","tool":"bash","callID":"c-1","state":{"status":"completed","input":{"command":"ls"},"output":"a.ts"}}')`,
		]);
	});

	it("扫描父会话并把 part 映射成 keel 消息", async () => {
		const scanned = await scanImportCandidates({ dataDir, engine: "opencode" });
		expect(scanned.candidates).toHaveLength(1);
		expect(scanned.candidates[0]).toMatchObject({ externalId: OC_SESSION, cwd: PROJECT, title: "问候" });
		const messages = await opencodeImportSource.read(scanned.candidates[0]!);
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(messages[1]!.content.map((b) => b.type)).toEqual(["thinking", "text", "toolCall"]);
		expect(messages[1]!.model).toBe("big-pickle");
		expect(messages[2]).toMatchObject({ toolCallId: "c-1", role: "toolResult" });
	});
});
