import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { UiContentBlock, UiMessage } from "../../protocol.js";
import { ImportedMessages, argumentsText, cleanImportedUserText } from "../messages.js";
import { asArray, asRecord, asString, pathKind, readJsonl, summarize, toMillis } from "../jsonl.js";
import type { ImportSessionMeta, ImportSource } from "../types.js";

/** Claude Code 的转录根目录（`CLAUDE_CONFIG_DIR` 与 native CLI 探测口径一致）。 */
export function claudeProjectsRoot(): string {
	const home = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
	return join(home, "projects");
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of asArray(content)) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n");
}

interface Peeked {
	cwd: string;
	firstUserText: string;
	timestamp: number;
}

/** 只读到「拿到 cwd + 首条用户文本」就停：列表扫描不能把几百份 transcript 全解析一遍。 */
async function peekSession(file: string): Promise<Peeked> {
	let cwd = "";
	let firstUserText = "";
	let timestamp = 0;
	await readJsonl(
		file,
		(entry) => {
			const at = toMillis(entry.timestamp);
			if (at) timestamp = at;
			if (!cwd && typeof entry.cwd === "string") cwd = entry.cwd;
			if (!firstUserText && entry.type === "user" && entry.isSidechain !== true && entry.isMeta !== true) {
				const message = asRecord(entry.message);
				firstUserText = cleanImportedUserText(textFromContent(message?.content));
			}
			return !(cwd && firstUserText);
		},
		{ maxBytes: 4 * 1024 * 1024 },
	);
	return { cwd, firstUserText, timestamp };
}

async function listClaudeFiles(): Promise<{ file: string; mtime: number }[]> {
	const root = claudeProjectsRoot();
	let dirs: string[] = [];
	try {
		dirs = await readdir(root);
	} catch {
		return [];
	}
	const files: { file: string; mtime: number }[] = [];
	for (const dir of dirs) {
		let names: string[] = [];
		try {
			names = await readdir(join(root, dir));
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(root, dir, name);
			try {
				const info = await stat(file);
				if (!info.isFile() || info.size === 0) continue;
				files.push({ file, mtime: info.mtimeMs });
			} catch {}
		}
	}
	return files.sort((a, b) => b.mtime - a.mtime);
}

export const claudeImportSource: ImportSource = {
	engine: "claude",

	available(): boolean {
		return pathKind(claudeProjectsRoot()) === "dir";
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const files = await listClaudeFiles();
		const out: ImportSessionMeta[] = [];
		// 逐份 peek，凑够 limit 就停：排序在前的不合格（空会话）不影响后面的候选。
		for (const { file, mtime } of files) {
			if (out.length >= limit) break;
			const peek = await peekSession(file);
			if (!peek.cwd) continue;
			if (!peek.firstUserText) continue;
			const externalId = basename(file, ".jsonl");
			out.push({
				engine: "claude",
				externalId,
				title: summarize(peek.firstUserText, 80),
				cwd: peek.cwd,
				createdAt: peek.timestamp || mtime,
				updatedAt: mtime,
				preview: summarize(peek.firstUserText),
				sourcePath: file,
			});
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const messages = new ImportedMessages(`imp-claude-${meta.externalId}`);
		await readJsonl(meta.sourcePath, (entry) => {
			if (entry.isSidechain === true || entry.isMeta === true) return;
			const type = entry.type;
			if (type !== "user" && type !== "assistant") return;
			const message = asRecord(entry.message);
			if (!message) return;
			const timestamp = toMillis(entry.timestamp);
			const model = asString(message.model);
			const blocks = asArray(message.content);
			if (typeof message.content === "string") {
				messages.text(type === "user" ? "user" : "assistant", message.content, timestamp, { model });
				return;
			}
			const content: UiContentBlock[] = [];
			const userTextParts: string[] = [];
			for (const block of blocks) {
				const item = asRecord(block);
				if (!item) continue;
				if (item.type === "text" && typeof item.text === "string") {
					if (type === "user") {
						if (item.text.trim()) userTextParts.push(item.text);
					} else {
						const text = item.text.trim();
						if (text) content.push({ type: "text", text });
					}
				} else if (item.type === "thinking" && typeof item.thinking === "string") {
					const thinking = item.thinking.trim();
					if (thinking) content.push({ type: "thinking", thinking });
				} else if (item.type === "tool_use") {
					content.push({
						type: "toolCall",
						id: asString(item.id),
						name: asString(item.name) || "tool",
						argumentsText: argumentsText(item.input),
					});
				} else if (item.type === "tool_result") {
					const callId = asString(item.tool_use_id);
					const output = textFromContent(item.content) || (item.is_error === true ? "error" : "");
					messages.toolResult(callId, output, item.is_error === true, timestamp);
				}
			}
			if (type === "user") {
				if (userTextParts.length > 0) messages.userText(userTextParts, timestamp);
				return;
			}
			if (content.length > 0) messages.push("assistant", content, timestamp, model ? { model } : undefined);
		});
		return messages.toArray();
	},
};
