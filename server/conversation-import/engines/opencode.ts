import { homedir } from "node:os";
import { join } from "node:path";
import type { UiContentBlock, UiMessage } from "../../protocol.js";
import { ImportedMessages, argumentsText, cleanImportedUserText } from "../messages.js";
import { asRecord, asString, pathKind, summarize } from "../jsonl.js";
import { queryReadonly, sqlNumber, sqlString } from "../sqlite.js";
import type { ImportSessionMeta, ImportSource } from "../types.js";

/** OpenCode 的数据根（XDG：`~/.local/share/opencode`），会话存在 `opencode.db` 里。 */
export function opencodeDbPath(): string {
	const dataHome = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
	return join(dataHome, "opencode", "opencode.db");
}

function jsonOf(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	try {
		return asRecord(JSON.parse(value));
	} catch {
		return undefined;
	}
}

interface OpencodeRow {
	id: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
}

async function listRows(limit: number): Promise<OpencodeRow[]> {
	const rows = await queryReadonly(
		opencodeDbPath(),
		// `parent_id is null`：子会话是 task 派生出来的，不属于「我在终端里开的对话」。
		`select id, title, directory, time_created, time_updated from session
		 where parent_id is null order by time_updated desc limit ?`,
		[Math.max(1, Math.min(limit, 500))],
	);
	if (!rows) return [];
	const out: OpencodeRow[] = [];
	for (const row of rows) {
		const id = sqlString(row, "id");
		const cwd = sqlString(row, "directory");
		if (!id || !cwd) continue;
		out.push({
			id,
			title: sqlString(row, "title"),
			cwd,
			createdAt: sqlNumber(row, "time_created"),
			updatedAt: sqlNumber(row, "time_updated"),
		});
	}
	return out;
}

/** 首条用户文本：列表预览用（只查一段，不整会话）。 */
async function peekFirstUserText(sessionId: string): Promise<string> {
	const rows = await queryReadonly(
		opencodeDbPath(),
		`select p.data from part p join message m on m.id = p.message_id
		 where p.session_id = ? and p.data like '%"type":"text"%' order by m.time_created, p.time_created limit 20`,
		[sessionId],
	);
	if (!rows) return "";
	for (const row of rows) {
		const data = jsonOf(row.data);
		if (!data || data.type !== "text") continue;
		const text = cleanImportedUserText(asString(data.text));
		if (text) return text;
	}
	return "";
}

export const opencodeImportSource: ImportSource = {
	engine: "opencode",

	available(): boolean {
		return pathKind(opencodeDbPath()) === "file";
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const rows = await listRows(limit);
		const out: ImportSessionMeta[] = [];
		for (const row of rows) {
			const text = await peekFirstUserText(row.id);
			if (!text) continue;
			out.push({
				engine: "opencode",
				externalId: row.id,
				title: summarize(row.title || text, 80),
				cwd: row.cwd,
				createdAt: row.createdAt || row.updatedAt,
				updatedAt: row.updatedAt || row.createdAt,
				preview: summarize(text),
				sourcePath: opencodeDbPath(),
			});
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const db = opencodeDbPath();
		const messageRows = await queryReadonly(
			db,
			"select id, data, time_created from message where session_id = ? order by time_created",
			[meta.externalId],
		);
		const partRows = await queryReadonly(
			db,
			"select message_id, data, time_created from part where session_id = ? order by time_created",
			[meta.externalId],
		);
		if (!messageRows || !partRows) return [];
		const partsByMessage = new Map<string, Record<string, unknown>[]>();
		for (const row of partRows) {
			const id = sqlString(row, "message_id");
			const data = jsonOf(row.data);
			if (!id || !data) continue;
			const list = partsByMessage.get(id) ?? [];
			list.push(data);
			partsByMessage.set(id, list);
		}
		const messages = new ImportedMessages(`imp-opencode-${meta.externalId}`);
		for (const row of messageRows) {
			const id = sqlString(row, "id");
			const data = jsonOf(row.data);
			if (!id || !data) continue;
			const role = asString(data.role);
			if (role !== "user" && role !== "assistant") continue;
			const timestamp = sqlNumber(row, "time_created");
			const model = asRecord(data.model) ? asString((data.model as Record<string, unknown>).modelID) : "";
			const content: UiContentBlock[] = [];
			const userParts: string[] = [];
			const toolResults: { callId: string; output: string; isError: boolean }[] = [];
			for (const part of partsByMessage.get(id) ?? []) {
				const type = asString(part.type);
				if (type === "text") {
					const text = asString(part.text).trim();
					if (!text) continue;
					if (role === "user") userParts.push(text);
					else content.push({ type: "text", text });
				} else if (type === "reasoning") {
					const thinking = asString(part.text).trim();
					if (thinking) content.push({ type: "thinking", thinking });
				} else if (type === "tool") {
					const state = asRecord(part.state) ?? {};
					const callId = asString(part.callID) || asString(part.callId);
					const name = asString(part.tool) || "tool";
					content.push({
						type: "toolCall",
						id: callId,
						name,
						argumentsText: argumentsText(state.input),
					});
					const status = asString(state.status);
					if (status === "completed" || status === "error") {
						const output = asString(state.output) || asString(state.error);
						toolResults.push({ callId, output, isError: status === "error" });
					}
				}
			}
			if (role === "user") {
				if (userParts.length > 0) messages.userText(userParts, timestamp);
				continue;
			}
			if (content.length > 0) messages.push(role, content, timestamp, model ? { model } : undefined);
			for (const result of toolResults) messages.toolResult(result.callId, result.output, result.isError, timestamp);
		}
		return messages.toArray();
	},
};
