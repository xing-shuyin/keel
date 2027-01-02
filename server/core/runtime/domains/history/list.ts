import { promises as fsPromises } from "node:fs";
import { join } from "node:path";
import type { NativeCliConfig } from "../../../../../shared/protocol.js";
import { mapSessionsConcurrent } from "../../session-scan.js";
import { scanSessionListInfo, type SessionListInfo, type SessionListScanState } from "../../session-list-scan.js";
import { compareText } from "./order.js";
import { normalizePathKey } from "../../projects-schema.js";

export interface HistoryEntry {
	id: string;
	title: string;
	cwd: string;
	updatedAt: number;

	editedAt?: number;
	sessionFile: string;

	messageCount: number;

	nativeCli?: NativeCliConfig;

	channel?: string;

	subagentParentSessionFile?: string;
	subagentParentSessionId?: string;
	subagentDepth?: number;
}

export interface ScanHistoryInput {
	root: string;

	state?: ReadonlyMap<string, SessionListScanState>;

	limit?: number;

	scanOverscan?: number;

	matchCwd?: string;

	/** Normalized path keys (`normalizePathKey`) of trashed/hidden session files to exclude before limit/total/family calculations. */
	hiddenFiles?: ReadonlySet<string>;
}

export interface ScanHistoryResult {
	entries: HistoryEntry[];

	states: Map<string, SessionListScanState>;

	total: number;

	skipped: boolean;
}

interface ScannedFile {
	entry: HistoryEntry;
	state: SessionListScanState;
}

function entryOf(info: SessionListInfo): HistoryEntry {
	return {
		id: info.id,
		title: info.name?.trim() || info.firstMessage.trim() || info.id,
		cwd: info.cwd,
		updatedAt: info.modified.getTime(),
		...(info.editedAt ? { editedAt: info.editedAt } : {}),
		sessionFile: info.path,

		messageCount: info.messageCount ?? 0,
		...(info.nativeCli ? { nativeCli: info.nativeCli } : {}),
		...(info.channel ? { channel: info.channel } : {}),

		...(info.subagentParentSessionFile ? { subagentParentSessionFile: info.subagentParentSessionFile } : {}),
		...(info.subagentParentSessionId ? { subagentParentSessionId: info.subagentParentSessionId } : {}),
		...(typeof info.subagentDepth === "number" ? { subagentDepth: info.subagentDepth } : {}),
	};
}

async function scanFile(file: string, prev?: SessionListScanState): Promise<ScannedFile | null> {
	let mtime: number;
	try {
		mtime = (await fsPromises.stat(file)).mtimeMs;
	} catch {
		return null;
	}
	const scanned = await scanSessionListInfo(file, mtime, prev);
	if (!scanned?.info) return null;
	return { entry: entryOf(scanned.info), state: scanned.state };
}

const HEADER_CWD_CACHE_MAX = 8192;
const headerCwdCache = new Map<string, { stamp: string; cwdKey: string }>();

async function readHeaderCwdKey(file: string, size: number, mtime: number): Promise<string> {
	const stamp = `${size}:${mtime}`;
	const cached = headerCwdCache.get(file);
	if (cached && cached.stamp === stamp) return cached.cwdKey;
	let cwdKey = "";
	let handle: fsPromises.FileHandle | undefined;
	try {
		handle = await fsPromises.open(file, "r");
		const len = Math.min(size, 64 * 1024);
		const buf = Buffer.alloc(len);
		const { bytesRead } = await handle.read(buf, 0, len, 0);
		const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
		const line = buf.subarray(0, nl >= 0 ? nl : bytesRead).toString("utf8");
		const parsed: unknown = JSON.parse(line);
		const cwd =
			parsed && typeof parsed === "object" && typeof (parsed as { cwd?: unknown }).cwd === "string"
				? (parsed as { cwd: string }).cwd
				: "";
		if (cwd) cwdKey = normalizePathKey(cwd);
	} catch {
		cwdKey = "";
	} finally {
		await handle?.close().catch(() => {});
	}
	if (headerCwdCache.size >= HEADER_CWD_CACHE_MAX) headerCwdCache.clear();
	headerCwdCache.set(file, { stamp, cwdKey });
	return cwdKey;
}

export async function scanHistory(input: ScanHistoryInput): Promise<ScanHistoryResult> {
	const states = new Map<string, SessionListScanState>();
	let names: string[];
	try {
		names = await fsPromises.readdir(input.root);
	} catch {
		return { entries: [], states, total: 0, skipped: true };
	}
	const files = names
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(input.root, name))
		.sort();

	const metas = await Promise.all(
		files.map(async (file) => {
			try {
				const st = await fsPromises.stat(file);
				return { file, mtime: st.mtimeMs, size: st.size };
			} catch {
				return null;
			}
		}),
	);
	const hidden = input.hiddenFiles;
	const matchKey = input.matchCwd ? normalizePathKey(input.matchCwd) : "";
	const baseListed = metas.filter(
		(m): m is { file: string; mtime: number; size: number } =>
			m !== null && !(hidden?.size && hidden.has(normalizePathKey(m.file))),
	);
	const matchCwds = matchKey
		? await mapSessionsConcurrent(baseListed, (m) => readHeaderCwdKey(m.file, m.size, m.mtime), 32)
		: [];
	const listed = matchKey ? baseListed.filter((_, i) => matchCwds[i] === matchKey) : baseListed;
	listed.sort((a, b) => b.mtime - a.mtime);
	const wanted =
		input.limit === undefined
			? listed.length
			: Math.max(0, Math.floor(input.limit)) + Math.max(0, input.scanOverscan ?? 4);
	const picked = listed.filter((m, i) => i < wanted || input.state?.get(m.file));
	const scanned = await mapSessionsConcurrent(
		picked.map((m) => m.file),
		(file) => scanFile(file, input.state?.get(file)),
		16,
	);
	const entries: HistoryEntry[] = [];
	for (const item of scanned) {
		if (!item) continue;
		entries.push(item.entry);

		states.set(item.entry.sessionFile, item.state);
	}

	const visibleEntries = hidden?.size
		? entries.filter(
				(entry) => !(entry.subagentParentSessionFile && hidden.has(normalizePathKey(entry.subagentParentSessionFile))),
			)
		: entries;
	const owned = matchKey
		? visibleEntries.filter((entry) => Boolean(entry.cwd) && normalizePathKey(entry.cwd) === matchKey)
		: visibleEntries;
	owned.sort((a, b) =>
		a.updatedAt === b.updatedAt ? compareText(a.sessionFile, b.sessionFile) : b.updatedAt - a.updatedAt,
	);
	const cap = input.limit === undefined ? owned.length : Math.max(0, Math.floor(input.limit));

	const unscanned = Math.max(0, listed.length - picked.length);
	const total = owned.length + unscanned;
	const byRank = (a: HistoryEntry, b: HistoryEntry) =>
		a.updatedAt === b.updatedAt ? compareText(a.sessionFile, b.sessionFile) : b.updatedAt - a.updatedAt;
	let finalEntries = owned.slice(0, cap);

	if (input.limit !== undefined) {
		try {
			const norm = (x: unknown) => (typeof x === "string" ? x.toLowerCase().replace(/\\/g, "/").trim() : "");
			const baseOf = (x: string) => norm(x).split("/").pop() ?? "";
			const listedByFile = new Map<string, { file: string }>();
			const listedByBase = new Map<string, { file: string }>();
			for (const m of listed) {
				listedByFile.set(norm(m.file), m);
				listedByBase.set(baseOf(m.file), m);
			}
			const have = new Set(finalEntries.map((e) => e.sessionFile));
			const pf = new Set<string>();
			const ids = new Set<string>();
			const take = (entry: HistoryEntry) => {
				pf.add(norm(entry.sessionFile));
				if (entry.id) ids.add(String(entry.id).toLowerCase());
				have.add(entry.sessionFile);
			};
			finalEntries.forEach(take);
			const stateOf = async (file: string): Promise<SessionListScanState | undefined> => {
				const hit = states.get(file) ?? input.state?.get(file);
				if (hit) return hit;
				const item = await scanFile(file, input.state?.get(file));
				if (!item) return undefined;
				states.set(item.entry.sessionFile, item.state);
				return item.state;
			};
			const childFilesOf = (st: SessionListScanState | undefined): string[] => {
				const out: string[] = [];
				for (const child of Array.isArray(st?.subagentChildren) ? st.subagentChildren : []) {
					if (!child || typeof child !== "object") continue;
					if (typeof child.childSessionFile === "string" && child.childSessionFile) {
						const hit =
							listedByFile.get(norm(child.childSessionFile)) ?? listedByBase.get(baseOf(child.childSessionFile));
						if (hit) out.push(hit.file);
					} else if (typeof child.childSessionId === "string" && child.childSessionId) {
						const needle = `_${child.childSessionId.toLowerCase()}.jsonl`;
						for (const [base, m] of listedByBase) if (base.endsWith(needle)) out.push(m.file);
					}
				}
				return out;
			};

			const queue = [...finalEntries];
			const queued = new Set(queue.map((e) => e.sessionFile));
			while (queue.length > 0) {
				const parent = queue.shift()!;
				const st = await stateOf(parent.sessionFile);
				if (!st) continue;
				for (const file of childFilesOf(st)) {
					if (queued.has(file)) continue;
					queued.add(file);
					if (have.has(file)) continue;
					let entry = owned.find((e) => e.sessionFile === file);
					if (!entry) {
						const item = await scanFile(file, input.state?.get(file));
						if (!item) continue;
						entry = item.entry;
						states.set(entry.sessionFile, item.state);
					}
					if (matchKey && normalizePathKey(entry.cwd || "") !== matchKey) continue;
					take(entry);
					finalEntries.push(entry);
					queue.push(entry);
				}
			}
			let changed = true;
			while (changed) {
				changed = false;
				for (const [file, st] of states) {
					if (have.has(file)) continue;
					const L = st?.subagentLink;
					if (!L) continue;
					const lp = norm(L.parentSessionFile);
					const li = typeof L.parentSessionId === "string" ? L.parentSessionId.toLowerCase() : "";
					if (!((lp && pf.has(lp)) || (li && ids.has(li)))) continue;
					const m = listedByFile.get(norm(file));
					if (!m || have.has(m.file)) continue;
					let entry = owned.find((e) => e.sessionFile === m.file) ?? finalEntries.find((e) => e.sessionFile === m.file);
					if (!entry) {
						const item = await scanFile(m.file, input.state?.get(m.file));
						if (!item) continue;
						entry = item.entry;
						states.set(entry.sessionFile, item.state);
					}
					if (matchKey && normalizePathKey(entry.cwd || "") !== matchKey) continue;
					take(entry);
					finalEntries.push(entry);
					changed = true;
				}
			}
			if (finalEntries.length > cap) finalEntries = finalEntries.slice().sort(byRank);
		} catch {}
	}
	return { entries: finalEntries, states, total, skipped: false };
}

/** 扫描自定义 sessionDir（可能带 legacy 子目录补充根）并合并去重，统一按 updatedAt 排序。 */
export async function scanHistoryPlan(
	plan: { root?: string; matchCwd?: string; extraRoots?: readonly string[] },
	base: Omit<ScanHistoryInput, "root" | "matchCwd"> & { matchCwd?: string },
): Promise<ScanHistoryResult> {
	const rootList: Array<{ root: string; matchCwd?: string }> = [];
	if (plan.root) rootList.push({ root: plan.root, ...(plan.matchCwd ? { matchCwd: plan.matchCwd } : {}) });
	for (const extra of plan.extraRoots ?? []) {
		if (!extra) continue;
		const matchCwd = base.matchCwd ?? plan.matchCwd;
		rootList.push({ root: extra, ...(matchCwd ? { matchCwd } : {}) });
	}
	if (rootList.length === 0) return { entries: [], states: new Map(), total: 0, skipped: true };
	if (rootList.length === 1) {
		const single = rootList[0]!;
		const { matchCwd: baseMatch, ...rest } = base;
		const matchCwd = single.matchCwd ?? baseMatch;
		return scanHistory({ ...rest, root: single.root, ...(matchCwd ? { matchCwd } : {}) });
	}
	const byFile = new Map<string, HistoryEntry>();
	const states = new Map<string, SessionListScanState>();
	let total = 0;
	let anyOk = false;
	for (const item of rootList) {
		const { matchCwd: baseMatch, ...rest } = base;
		const matchCwd = item.matchCwd ?? baseMatch;
		const res = await scanHistory({
			...rest,
			root: item.root,
			...(matchCwd ? { matchCwd } : {}),
		});
		if (!res.skipped) anyOk = true;
		total += res.total;
		for (const e of res.entries) byFile.set(normalizePathKey(e.sessionFile), e);
		for (const [k, v] of res.states) states.set(k, v);
	}
	const entries = [...byFile.values()].sort((a, b) =>
		a.updatedAt === b.updatedAt ? compareText(a.sessionFile, b.sessionFile) : b.updatedAt - a.updatedAt,
	);
	const capped = base.limit === undefined ? entries : entries.slice(0, Math.max(0, Math.floor(base.limit)));
	return { entries: capped, states, total: Math.max(total, entries.length), skipped: !anyOk };
}
