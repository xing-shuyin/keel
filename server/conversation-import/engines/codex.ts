import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UiMessage } from "../../protocol.js";
import { ImportedMessages, argumentsText, cleanImportedUserText } from "../messages.js";
import { asArray, asRecord, asString, pathKind, readJsonl, summarize, toMillis } from "../jsonl.js";
import type { ImportSessionMeta, ImportSource } from "../types.js";

/** Codex 的会话根目录（`CODEX_HOME` 与 native CLI 探测口径一致）。 */
export function codexHome(): string {
	return process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

async function walkRollouts(dir: string, depth = 0): Promise<{ file: string; mtime: number }[]> {
	if (depth > 6) return [];
	let entries: import("node:fs").Dirent[] = [];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: { file: string; mtime: number }[] = [];
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...(await walkRollouts(full, depth + 1)));
			continue;
		}
		if (!entry.name.startsWith("rollout-") || !entry.name.endsWith(".jsonl")) continue;
		try {
			const info = await stat(full);
			if (info.size > 0) out.push({ file: full, mtime: info.mtimeMs });
		} catch {}
	}
	return out;
}

interface CodexMeta {
	externalId: string;
	cwd: string;
	timestamp: number;
}

/** 只读首行 `session_meta`：Codex 把 id / cwd / 起始时间都放在第一行。 */
async function peekMeta(file: string): Promise<CodexMeta | undefined> {
	let meta: CodexMeta | undefined;
	await readJsonl(
		file,
		(entry) => {
			if (entry.type !== "session_meta") return undefined;
			const payload = asRecord(entry.payload);
			if (!payload) return undefined;
			const externalId = asString(payload.id) || asString(payload.session_id);
			const cwd = asString(payload.cwd);
			if (!externalId) return undefined;
			meta = { externalId, cwd, timestamp: toMillis(payload.timestamp ?? entry.timestamp) };
			return false;
		},
		{ maxBytes: 1024 * 1024 },
	);
	return meta;
}

/** Codex 的转录里没有标题：取第一条真人用户消息当标题。 */
async function peekFirstUserText(file: string): Promise<string> {
	let text = "";
	await readJsonl(
		file,
		(entry) => {
			if (entry.type !== "response_item") return undefined;
			const payload = asRecord(entry.payload);
			if (!payload || payload.type !== "message" || payload.role !== "user") return undefined;
			const candidate = asArray(payload.content)
				.map((block) => {
					const item = asRecord(block);
					return item && typeof item.text === "string" ? item.text : "";
				})
				.join("\n")
				.trim();
			const cleaned = cleanImportedUserText(candidate);
			if (!cleaned) return undefined;
			text = cleaned;
			return false;
		},
		{ maxBytes: 4 * 1024 * 1024 },
	);
	return text;
}

function outputText(value: unknown): string {
	if (typeof value === "string") return value;
	const record = asRecord(value);
	if (!record) return value === undefined ? "" : argumentsText(value);
	if (typeof record.content === "string") return record.content;
	return argumentsText(record);
}

export const codexImportSource: ImportSource = {
	engine: "codex",

	available(): boolean {
		const home = codexHome();
		return pathKind(join(home, "sessions")) === "dir" || pathKind(join(home, "archived_sessions")) === "dir";
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const home = codexHome();
		const files = [
			...(await walkRollouts(join(home, "sessions"))),
			...(await walkRollouts(join(home, "archived_sessions"))),
		].sort((a, b) => b.mtime - a.mtime);
		const out: ImportSessionMeta[] = [];
		for (const { file, mtime } of files) {
			if (out.length >= limit) break;
			const meta = await peekMeta(file);
			if (!meta?.cwd) continue;
			const firstText = await peekFirstUserText(file);
			if (!firstText) continue;
			out.push({
				engine: "codex",
				externalId: meta.externalId,
				title: summarize(firstText, 80),
				cwd: meta.cwd,
				createdAt: meta.timestamp || mtime,
				updatedAt: mtime,
				preview: summarize(firstText),
				sourcePath: file,
			});
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const messages = new ImportedMessages(`imp-codex-${meta.externalId}`);
		await readJsonl(meta.sourcePath, (entry) => {
			if (entry.type !== "response_item") return;
			const payload = asRecord(entry.payload);
			if (!payload) return;
			const timestamp = toMillis(entry.timestamp);
			const type = asString(payload.type);
			if (type === "message") {
				const role = asString(payload.role);
				if (role !== "user" && role !== "assistant") return;
				const parts: string[] = [];
				for (const block of asArray(payload.content)) {
					const item = asRecord(block);
					if (!item) continue;
					if (typeof item.text !== "string") continue;
					if (!item.text.trim()) continue;
					parts.push(item.text);
				}
				if (role === "user") {
					messages.userText(parts, timestamp);
					return;
				}
				const text = parts.join("\n").trim();
				if (text) messages.push("assistant", [{ type: "text", text }], timestamp);
				return;
			}
			if (type === "function_call" || type === "custom_tool_call") {
				const callId = asString(payload.call_id) || asString(payload.id);
				const args = payload.arguments ?? payload.input;
				messages.push(
					"assistant",
					[
						{
							type: "toolCall",
							id: callId,
							name: asString(payload.name) || "tool",
							argumentsText: argumentsText(args),
						},
					],
					timestamp,
				);
				return;
			}
			if (type === "function_call_output" || type === "custom_tool_call_output") {
				messages.toolResult(asString(payload.call_id), outputText(payload.output), false, timestamp);
			}
		});
		return messages.toArray();
	},
};
