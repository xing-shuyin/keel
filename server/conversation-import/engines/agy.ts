import { homedir } from "node:os";
import { join } from "node:path";
import type { UiContentBlock, UiMessage } from "../../protocol.js";
import { ImportedMessages, cleanImportedUserText } from "../messages.js";
import { asString, pathKind, readJsonl, summarize, toMillis } from "../jsonl.js";
import { queryReadonly, sqlNumber, sqlString } from "../sqlite.js";
import type { ImportSessionMeta, ImportSource } from "../types.js";

/** Antigravity CLI 的本地数据根（issue #1053 的参考实现读的也是这一份）。 */
export function agyHome(): string {
	return process.env.ANTIGRAVITY_CLI_HOME?.trim() || join(homedir(), ".gemini", "antigravity-cli");
}

/** 会话正文：`brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`。 */
export function agyTranscriptPath(conversationId: string): string {
	return join(agyHome(), "brain", conversationId, ".system_generated", "logs", "transcript_full.jsonl");
}

/** `workspace_uris` 是 JSON 数组字符串：`["file:///Volumes/P/project/x"]`。 */
function cwdFromWorkspaceUris(raw: string): string {
	if (!raw.trim()) return "";
	try {
		const parsed = JSON.parse(raw) as unknown;
		const list = Array.isArray(parsed) ? parsed : [parsed];
		for (const item of list) {
			if (typeof item !== "string") continue;
			const path = item.startsWith("file://") ? item.slice("file://".length) : item;
			if (!path) continue;
			try {
				return decodeURIComponent(path);
			} catch {
				return path;
			}
		}
	} catch {}
	return "";
}

/**
 * agy 把用户输入包在 `<USER_REQUEST>…</USER_REQUEST>` 里，并追加
 * `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>` 两段运行期噪声。
 * 导入要的是「人说的话」，所以只取信封内的正文。
 */
export function stripAgyUserEnvelope(content: string): string {
	const trimmed = content.trim();
	const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(trimmed);
	if (match) return match[1].trim();
	return trimmed
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
		.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
		.trim();
}

interface AgyRow {
	id: string;
	title: string;
	cwd: string;
	updatedAt: number;
	messageCount: number;
}

async function listRows(limit: number): Promise<AgyRow[]> {
	const dbFile = join(agyHome(), "conversation_summaries.db");
	const rows = await queryReadonly(
		dbFile,
		`select conversation_id, title, workspace_uris, last_modified_time, step_count, parent_conversation_id
		 from conversation_summaries order by last_modified_time desc limit ?`,
		[Math.max(1, Math.min(limit * 2, 500))],
	);
	if (!rows) return [];
	const out: AgyRow[] = [];
	for (const row of rows) {
		const id = sqlString(row, "conversation_id");
		if (!id) continue;
		// 子对话（battle / 嵌套 agent）不是用户在终端里开的那个会话，不导成顶层对话。
		if (sqlString(row, "parent_conversation_id")) continue;
		const cwd = cwdFromWorkspaceUris(sqlString(row, "workspace_uris"));
		if (!cwd) continue;
		if (pathKind(agyTranscriptPath(id)) !== "file") continue;
		out.push({
			id,
			title: sqlString(row, "title"),
			cwd,
			updatedAt: toMillis(sqlString(row, "last_modified_time")),
			messageCount: sqlNumber(row, "step_count"),
		});
	}
	return out;
}

/** 只读到第一条 USER_INPUT 就停（列表预览/标题用）。 */
async function peekFirstUserText(file: string): Promise<string> {
	let text = "";
	await readJsonl(
		file,
		(entry) => {
			if (asString(entry.type) !== "USER_INPUT") return undefined;
			const candidate = cleanImportedUserText(stripAgyUserEnvelope(asString(entry.content)));
			if (!candidate) return undefined;
			text = candidate;
			return false;
		},
		{ maxBytes: 2 * 1024 * 1024 },
	);
	return text;
}

export const agyImportSource: ImportSource = {
	engine: "agy",

	available(): boolean {
		return pathKind(join(agyHome(), "conversation_summaries.db")) === "file";
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const rows = await listRows(limit);
		const out: ImportSessionMeta[] = [];
		for (const row of rows) {
			const text = await peekFirstUserText(agyTranscriptPath(row.id));
			if (!text) continue;
			out.push({
				engine: "agy",
				externalId: row.id,
				title: summarize(row.title || text, 80),
				cwd: row.cwd,
				createdAt: row.updatedAt,
				updatedAt: row.updatedAt,
				messageCount: row.messageCount || undefined,
				preview: summarize(text),
				sourcePath: agyTranscriptPath(row.id),
			});
			if (out.length >= limit) break;
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const messages = new ImportedMessages(`imp-agy-${meta.externalId}`);
		await readJsonl(meta.sourcePath, (entry) => {
			const type = asString(entry.type);
			const timestamp = toMillis(entry.created_at);
			if (type === "USER_INPUT") {
				messages.userText([stripAgyUserEnvelope(asString(entry.content))], timestamp);
				return;
			}
			if (type === "PLANNER_RESPONSE") {
				const thinking = asString(entry.thinking).trim();
				const text = asString(entry.content).trim();
				const content: UiContentBlock[] = [];
				if (thinking) content.push({ type: "thinking", thinking });
				if (text) content.push({ type: "text", text });
				const model = asString(entry.model);
				if (content.length > 0) messages.push("assistant", content, timestamp, model ? { model } : undefined);
			}
		});
		return messages.toArray();
	},
};
