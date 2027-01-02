import { promises as fsPromises, closeSync, openSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import { noteStorageIssue } from "./versioned-doc.js";

const SLICE_MS = 8;

const HEADER_PROBE_BYTES = 256 * 1024;

export class UnsupportedTranscriptVersionError extends Error {
	readonly code = "TRANSCRIPT_VERSION_UNSUPPORTED";
	readonly version: unknown;
	constructor(file: string, version: unknown) {
		super(
			`该会话记录的格式版本（${String(version)}）比当前内核支持的版本（1..${CURRENT_SESSION_VERSION}）新，已拒绝打开以免写坏原文件。请更新 pi-web-ui 后再打开：${file}`,
		);
		this.name = "UnsupportedTranscriptVersionError";
		this.version = version;
	}
}

export function assertSupportedTranscriptHeader(header: unknown, filePath: string): void {
	const record = header as { type?: unknown; version?: unknown } | null | undefined;
	if (!record || record.type !== "session") return;

	const version = record.version ?? 1;
	if (typeof version === "number" && Number.isInteger(version) && version >= 1 && version <= CURRENT_SESSION_VERSION)
		return;
	noteStorageIssue({
		file: filePath,
		label: "session-transcript",
		state: "foreign",
		reason: `转录版本不认识（读到 ${String(version)}，支持 1..${CURRENT_SESSION_VERSION}）；已拒绝打开与追加`,
		foundVersion: version,
	});
	throw new UnsupportedTranscriptVersionError(filePath, version);
}

export function assertSupportedTranscriptVersion(filePath: string): void {
	let fd: number | null = null;
	try {
		fd = openSync(filePath, "r");
		const buffer = Buffer.alloc(HEADER_PROBE_BYTES);
		const read = readSync(fd, buffer, 0, buffer.length, 0);
		const firstLine = buffer.subarray(0, read).toString("utf8").split("\n", 1)[0] ?? "";
		if (!firstLine.trim()) return;
		let header: unknown;
		try {
			header = JSON.parse(firstLine);
		} catch {
			return;
		}
		assertSupportedTranscriptHeader(header, filePath);
	} catch (error) {
		if (error instanceof UnsupportedTranscriptVersionError) throw error;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

export interface ParsedJsonl {
	entries: Record<string, unknown>[];
	tail: string;
}

export async function parseJsonlSliced(raw: string, sliceMs = SLICE_MS): Promise<ParsedJsonl> {
	const entries: Record<string, unknown>[] = [];
	let start = 0;
	let sliceStart = performance.now();
	const take = (line: string) => {
		if (!line.trim()) return;
		try {
			const v = JSON.parse(line) as unknown;
			if (v) entries.push(v as Record<string, unknown>);
		} catch {}
	};
	for (;;) {
		const nl = raw.indexOf("\n", start);
		if (nl === -1) break;
		take(raw.slice(start, nl));
		start = nl + 1;
		if (performance.now() - sliceStart >= sliceMs) {
			await setImmediate();
			sliceStart = performance.now();
		}
	}
	const tail = raw.slice(start);
	take(tail);
	return { entries, tail };
}

type SessionManagerCtor = new (
	cwd: string,
	sessionDir: string,
	sessionFile: string,
	persist: boolean,
	newSessionOptions: undefined,
	preloadedFileEntries: unknown[],
) => SessionManager;

export async function openSessionManagerAsync(path: string, customSessionDir?: string): Promise<SessionManager> {
	const resolvedPath = resolve(path);
	assertSupportedTranscriptVersion(resolvedPath);
	const targetSessionDir = customSessionDir ?? dirname(resolvedPath);
	if (process.env.KEEL_ASYNC_SESSION_OPEN === "0") return SessionManager.open(resolvedPath, targetSessionDir);
	let raw: string;
	try {
		raw = await fsPromises.readFile(resolvedPath, "utf8");
	} catch {
		return SessionManager.open(resolvedPath, targetSessionDir);
	}
	const { entries, tail } = await parseJsonlSliced(raw);
	const header = entries[0];
	assertSupportedTranscriptHeader(header, resolvedPath);
	if (!header || header.type !== "session" || typeof header.id !== "string") {
		return SessionManager.open(resolvedPath, targetSessionDir);
	}
	try {
		if (tail) {
			let unchanged = false;
			try {
				const st = await fsPromises.stat(resolvedPath);
				unchanged = st.size === Buffer.byteLength(raw);
			} catch {
				unchanged = false;
			}
			if (!unchanged) return SessionManager.open(resolvedPath, targetSessionDir);
			await fsPromises.appendFile(resolvedPath, "\n");
		}
		const cwd = typeof header.cwd === "string" ? header.cwd : process.cwd();
		const Ctor = SessionManager as unknown as SessionManagerCtor;
		const manager = new Ctor(cwd, targetSessionDir, resolvedPath, true, undefined, entries);
		const file = manager.getSessionFile();
		const ok =
			typeof file === "string" &&
			resolve(file) === resolvedPath &&
			manager.getSessionId() === header.id &&
			manager.getEntries().length === entries.length - 1;
		if (!ok) return SessionManager.open(resolvedPath, targetSessionDir);
		return manager;
	} catch {
		return SessionManager.open(resolvedPath, targetSessionDir);
	}
}
