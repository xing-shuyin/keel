import * as fsPromises from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { basename, join, resolve } from "node:path";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import type { MessageAnchor } from "../../../shared/protocol.js";
import { sessionLines, mapSessionsConcurrent } from "./session-scan.js";
import { isVisibleOnBranch, selectSessionBranch } from "./session-projection.js";
import { restoreWorkspaceUriFromSessionDir } from "./remote-workspace.js";
import { isValidSessionIdShape } from "./session-id-shape.js";
import { collectKnownPiSessionRoots, isInsideKnownPiSessionRoots } from "./pi-session-dir.js";
export { mapSessionsConcurrent } from "./session-scan.js";

export const MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024;

export const MAX_SEARCH_TEXT_CHARS = 256 * 1024;

export function sessionMatchesMetadata(q: string, s: SessionInfo): boolean {
	if (s.name && s.name.toLowerCase().includes(q)) return true;
	if (basename(s.path).toLowerCase().includes(q)) return true;
	if (s.firstMessage.toLowerCase().includes(q)) return true;
	return false;
}

export function messageSearchText(m: { content?: unknown }): string {
	const c = m.content;
	if (typeof c === "string") return c;
	if (!Array.isArray(c)) return "";
	const parts: string[] = [];
	for (const b of c) {
		if (!b || typeof b !== "object") continue;
		const blk = b as { type?: unknown; text?: unknown };
		if (blk.type === "text" && typeof blk.text === "string") parts.push(blk.text);
	}
	return parts.join("\n");
}

export interface SessionSearchMatch {
	matched: boolean;
	anchors: MessageAnchor[];
}

interface ScanEntry {
	[key: string]: unknown;
	id?: string;
	parentId?: string | null;
	type?: string;
	customType?: string;
	timestamp?: string;

	targetId?: string;
	replacement?: unknown;
	role?: "user" | "assistant";
	messageTimestamp?: number;
}

export async function scanSessionForSearch(
	filePath: string,
	query: string,
	cap = 10,
	signal?: AbortSignal,
): Promise<SessionSearchMatch> {
	signal?.throwIfAborted();
	const result: SessionSearchMatch = { matched: false, anchors: [] };
	const q = query.trim().toLowerCase();
	if (!q) return result;
	const limit = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 10;
	const scanned: ScanEntry[] = [];
	try {
		for await (const line of sessionLines(filePath, signal)) {
			let entry: {
				type?: unknown;
				id?: unknown;
				parentId?: unknown;
				customType?: unknown;
				timestamp?: unknown;
				message?: { role?: unknown; content?: unknown; timestamp?: unknown };
			};
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (!entry || typeof entry !== "object") continue;

			const record: ScanEntry = {};
			if (typeof entry.id === "string") record.id = entry.id;
			if (typeof entry.parentId === "string" || entry.parentId === null) record.parentId = entry.parentId;
			if (typeof entry.type === "string") record.type = entry.type;
			if (typeof entry.customType === "string") record.customType = entry.customType;
			if (typeof entry.timestamp === "string") record.timestamp = entry.timestamp;
			if (entry.type === "context_edit") {
				const edit = entry as { targetId?: unknown; replacement?: unknown };
				if (typeof edit.targetId === "string") record.targetId = edit.targetId;
				record.replacement = edit.replacement === null ? null : {};
			}
			if (entry.type === "message") {
				const message = entry.message;
				if (message?.role === "user" || message?.role === "assistant") {
					if (messageSearchText(message).toLowerCase().includes(q)) {
						record.role = message.role;
						if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
							record.messageTimestamp = message.timestamp;
						}
					}
				}
			}
			scanned.push(record);
		}
	} catch {
		signal?.throwIfAborted();
	}
	signal?.throwIfAborted();
	const branch = selectSessionBranch(scanned);
	for (const record of scanned) {
		if (!record.role) continue;
		if (!isVisibleOnBranch(branch, record.id)) continue;
		result.matched = true;
		if (typeof record.messageTimestamp === "number" && result.anchors.length < limit) {
			result.anchors.push({ role: record.role, timestamp: record.messageTimestamp });
		}
		if (result.anchors.length >= limit) break;
	}
	return result;
}

export async function collectSessionAnchors(
	filePath: string,
	q: string,
	cap = 10,
	signal?: AbortSignal,
): Promise<MessageAnchor[]> {
	return (await scanSessionForSearch(filePath, q, cap, signal)).anchors;
}

export async function searchSessions(
	sessions: readonly SessionInfo[],
	query: string,
	options: { concurrency?: number; anchorCap?: number; signal?: AbortSignal } = {},
): Promise<Array<{ session: SessionInfo; anchors: MessageAnchor[] }>> {
	const q = query.trim().toLowerCase();
	const results = await mapSessionsConcurrent(
		sessions,
		async (session) => {
			const scan = q
				? await scanSessionForSearch(session.path, q, options.anchorCap, options.signal)
				: { matched: true, anchors: [] };
			return scan.matched || sessionMatchesMetadata(q, session) ? { session, anchors: scan.anchors } : null;
		},
		options.concurrency ?? 4,
		options.signal,
	);
	return results.filter((result): result is NonNullable<typeof result> => result !== null);
}

export function piSessionsRoot(): string | undefined {
	return process.env.PI_CODING_AGENT_SESSION_DIR || undefined;
}

export function isInsideSessionsDir(agentDir: string, targetPath: string, extraCwds: Iterable<string> = []): boolean {
	return isInsideKnownPiSessionRoots(agentDir, targetPath, extraCwds);
}

export async function findSessionFileBySessionId(
	sessionId: string,
	agentDir: string,
	cwds: Iterable<string> = [],
): Promise<string | undefined> {
	const raw = String(sessionId ?? "").trim();
	if (!isValidSessionIdShape(raw)) return undefined;
	const suffix = `_${raw.toLowerCase()}.jsonl`;
	const roots = collectKnownPiSessionRoots(agentDir, cwds);
	const pickNewest = async (paths: string[]): Promise<string | undefined> => {
		let best: { path: string; mtimeMs: number } | undefined;
		for (const p of paths) {
			const st = await fsPromises.stat(p).catch(() => undefined);
			if (!st || !st.isFile()) continue;
			if (!best || st.mtimeMs >= best.mtimeMs) best = { path: p, mtimeMs: st.mtimeMs };
		}
		return best?.path;
	};
	for (const root of roots) {
		const entries = await fsPromises.readdir(root, { withFileTypes: true }).catch(() => []);
		const candidates: string[] = [];
		for (const entry of entries) {
			const dirPath = join(root, String(entry.name));
			if (entry.isFile()) {
				if (String(entry.name).toLowerCase().endsWith(suffix)) candidates.push(dirPath);
				continue;
			}
			if (!entry.isDirectory()) continue;
			const files = await fsPromises.readdir(dirPath).catch(() => []);
			for (const name of files) {
				if (name.toLowerCase().endsWith(suffix)) candidates.push(join(dirPath, name));
			}
		}
		const found = await pickNewest(candidates);
		if (found) return found;
	}
	return undefined;
}

export async function findSessionFileInRoot(sessionId: string, root: string | undefined): Promise<string | undefined> {
	if (!root || !isValidSessionIdShape(sessionId)) return undefined;
	const suffix = `_${sessionId.toLowerCase()}.jsonl`;
	const entries = await fsPromises.readdir(root, { withFileTypes: true }).catch(() => []);
	const candidates: string[] = [];
	for (const entry of entries) {
		const full = join(root, String(entry.name));
		if (entry.isFile() && String(entry.name).toLowerCase().endsWith(suffix)) candidates.push(full);
		else if (entry.isDirectory()) {
			const files = await fsPromises.readdir(full).catch(() => []);
			for (const name of files) {
				if (name.toLowerCase().endsWith(suffix)) candidates.push(join(full, name));
			}
		}
	}
	let best: { path: string; mtimeMs: number } | undefined;
	for (const p of candidates) {
		const st = await fsPromises.stat(p).catch(() => undefined);
		if (!st || !st.isFile()) continue;
		if (!best || st.mtimeMs >= best.mtimeMs) best = { path: p, mtimeMs: st.mtimeMs };
	}
	return best?.path;
}

export const MAX_SESSION_HEADER_BYTES = 64 * 1024;

export async function readCwdFromSessionHeader(filePath: string): Promise<string | null> {
	let handle: fsPromises.FileHandle | undefined;
	try {
		handle = await fsPromises.open(filePath, "r");
		const decoder = new StringDecoder("utf8");
		const chunk = Buffer.alloc(8 * 1024);
		let offset = 0;
		let pending = "";
		let bomChecked = false;
		while (offset < MAX_SESSION_HEADER_BYTES) {
			const want = Math.min(chunk.length, MAX_SESSION_HEADER_BYTES - offset);
			const { bytesRead } = await handle.read(chunk, 0, want, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
			let text = decoder.write(chunk.subarray(0, bytesRead));
			if (!bomChecked && text.length > 0) {
				bomChecked = true;
				if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
			}
			pending += text;
			let nl = pending.indexOf("\n");
			while (nl !== -1) {
				const line = pending.slice(0, nl).trim();
				pending = pending.slice(nl + 1);
				if (line) return parseSessionHeaderCwd(line);
				nl = pending.indexOf("\n");
			}
		}

		const tail = (pending + decoder.end()).trim();
		return tail ? parseSessionHeaderCwd(tail) : null;
	} catch {
		return null;
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
}

function parseSessionHeaderCwd(line: string): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;
	const header = parsed as { type?: unknown; cwd?: unknown };
	if (header.type !== "session") return null;
	return typeof header.cwd === "string" && header.cwd.trim() ? header.cwd : null;
}

export async function ownerCwdOf(sessionFile: string): Promise<string | null> {
	const raw = await readCwdFromSessionHeader(resolve(sessionFile));
	if (!raw) return null;
	return restoreWorkspaceUriFromSessionDir(raw) || raw;
}
