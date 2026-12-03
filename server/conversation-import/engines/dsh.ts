import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createZstdDecompress } from "node:zlib";
import type { Readable } from "node:stream";
import type { UiContentBlock, UiMessage } from "../../protocol.js";
import { ImportedMessages, argumentsText, cleanImportedUserText } from "../messages.js";
import { asArray, asRecord, asString, pathKind, summarize, toMillis } from "../jsonl.js";
import type { ImportSessionMeta, ImportSource } from "../types.js";

/** DSH 的会话根：`~/.dsh/sessions/<项目 slug>/<sessionId>/session.v4.jsonl[.zstd]`。 */
export function dshHome(): string {
	return process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
}

function dshSessionsRoot(): string {
	return join(dshHome(), "sessions");
}

const SESSION_FILE_RE = /^session\.v\d+\.jsonl(?:\.zstd)?$/;

/** 会话正文按行读取：`.zstd` 先解压，未压缩的直读。 */
async function readDshLines(file: string, onValue: (value: Record<string, unknown>) => boolean | void): Promise<void> {
	const raw = createReadStream(file);
	let source: Readable = raw;
	if (file.endsWith(".zstd")) {
		const inflate = createZstdDecompress();
		raw.on("error", () => inflate.destroy());
		source = raw.pipe(inflate);
	}
	const rl = createInterface({ input: source, crlfDelay: Infinity });
	try {
		for await (const line of rl) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				continue;
			}
			const record = asRecord(parsed);
			if (!record) continue;
			if (onValue(record) === false) break;
		}
	} finally {
		rl.close();
		source.destroy();
		raw.destroy();
	}
}

interface DshMeta {
	id: string;
	cwd: string;
	timestamp: number;
	title: string;
}

async function peekSession(file: string): Promise<DshMeta | undefined> {
	let id = "";
	let cwd = "";
	let timestamp = 0;
	let title = "";
	await readDshLines(file, (entry) => {
		const type = asString(entry.type);
		const data = asRecord(entry.data);
		if (type === "session") {
			id = asString(entry.id);
			cwd = asString(entry.cwd);
			timestamp = toMillis(entry.createdAt);
			return;
		}
		if (type === "session/title" && data && !title) {
			title = asString(data.title);
			return;
		}
		if (id && cwd && title) return false;
	});
	return id && cwd ? { id, cwd, timestamp, title } : undefined;
}

async function listFiles(): Promise<{ file: string; mtime: number; sessionId: string }[]> {
	const root = dshSessionsRoot();
	let projects: string[] = [];
	try {
		projects = await readdir(root);
	} catch {
		return [];
	}
	const out: { file: string; mtime: number; sessionId: string }[] = [];
	for (const project of projects) {
		const projectDir = join(root, project);
		let sessions: string[] = [];
		try {
			sessions = await readdir(projectDir);
		} catch {
			continue;
		}
		for (const sessionId of sessions) {
			const sessionDir = join(projectDir, sessionId);
			let files: string[] = [];
			try {
				files = await readdir(sessionDir);
			} catch {
				continue;
			}
			for (const name of files) {
				if (!SESSION_FILE_RE.test(name)) continue;
				const file = join(sessionDir, name);
				try {
					const info = await stat(file);
					if (info.size > 0) out.push({ file, mtime: info.mtimeMs, sessionId });
				} catch {}
			}
		}
	}
	return out.sort((a, b) => b.mtime - a.mtime);
}

export const dshImportSource: ImportSource = {
	engine: "dsh",

	available(): boolean {
		return pathKind(dshSessionsRoot()) === "dir";
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const files = await listFiles();
		const out: ImportSessionMeta[] = [];
		for (const { file, mtime } of files) {
			if (out.length >= limit) break;
			let meta: DshMeta | undefined;
			try {
				meta = await peekSession(file);
			} catch {
				continue;
			}
			if (!meta) continue;
			const preview = await peekFirstUserText(file);
			if (!preview) continue;
			out.push({
				engine: "dsh",
				externalId: meta.id,
				title: summarize(meta.title || preview, 80),
				cwd: meta.cwd,
				createdAt: meta.timestamp || mtime,
				updatedAt: mtime,
				preview: summarize(preview),
				sourcePath: file,
			});
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const messages = new ImportedMessages(`imp-dsh-${meta.externalId}`);
		await readDshLines(meta.sourcePath, (entry) => {
			const type = asString(entry.type);
			const data = asRecord(entry.data);
			if (!data) return;
			const timestamp = toMillis(data.time ?? entry.time);
			if (type === "user/message") {
				const parts: string[] = [];
				for (const block of asArray(data.content)) {
					const item = asRecord(block);
					if (item && item.type === "text" && typeof item.text === "string" && item.text.trim()) {
						parts.push(item.text);
					}
				}
				if (parts.length > 0) messages.userText(parts, timestamp);
				return;
			}
			if (type === "assistant/message") {
				const message = asRecord(data.message);
				const content: UiContentBlock[] = [];
				for (const block of asArray(message?.content)) {
					const item = asRecord(block);
					if (!item) continue;
					if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
						content.push({ type: "text", text: item.text.trim() });
					} else if (item.type === "reasoning" && typeof item.text === "string" && item.text.trim()) {
						content.push({ type: "thinking", thinking: item.text.trim() });
					}
				}
				if (content.length > 0) messages.push("assistant", content, timestamp);
				return;
			}
			if (type === "tool/call") {
				const callId = asString(data.callId);
				messages.push(
					"assistant",
					[
						{
							type: "toolCall",
							id: callId,
							name: asString(data.name) || "tool",
							argumentsText: argumentsText(data.arguments),
						},
					],
					timestamp,
				);
				return;
			}
			if (type === "tool/result") {
				const message = asRecord(data.message);
				const callId = asString(data.toolCallId) || asString(message?.toolCallId);
				const output = asArray(message?.content)
					.map((block) => {
						const item = asRecord(block);
						return item && typeof item.text === "string" ? item.text : "";
					})
					.join("\n");
				messages.toolResult(callId, output, message?.isError === true, timestamp);
			}
		});
		return messages.toArray();
	},
};

async function peekFirstUserText(file: string): Promise<string> {
	let text = "";
	await readDshLines(file, (entry) => {
		if (asString(entry.type) !== "user/message") return;
		const data = asRecord(entry.data);
		if (!data) return;
		const joined = asArray(data.content)
			.map((block) => {
				const item = asRecord(block);
				return item && item.type === "text" && typeof item.text === "string" ? item.text : "";
			})
			.join("\n");
		const cleaned = cleanImportedUserText(joined);
		if (!cleaned) return undefined;
		text = cleaned;
		return false;
	});
	return text;
}
