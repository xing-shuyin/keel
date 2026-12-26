/**
 * 跨引擎会话目录（`SessionDirectory`）：服务端唯一的「跨引擎、盘上有哪些会话」读取入口。
 *
 * 设计稿 §2.9 / §5 P3（第二份真相清理）：取代 `UnifiedSessionIndex` 与它落盘的
 * `unified-sessions/index.json` ——
 * - **不维护第二份持久索引**：冷启动直接从各引擎存储列目录（通用引擎 `UniversalSessionStore`
 *   的 mtime 缓存 + pi 转录扫描）；删 / 改名 / 置顶只写会话存储，下一次读自然看到新事实；
 * - **合并归 `SessionIndex`**：`SessionKey` 自带 engine，按 key 唯一、按用户创作时间排序；
 * - **运行态只放内存**：按引擎记最近一帧 `session_rows`（正在跑的对话），供「强制删除先中止」
 *   等判定，不再落盘；
 * - **跨引擎路由**：一个路径 / 会话 id 属于哪个引擎，也从这里回答。
 *
 * 会话行（`session_rows`）仍由各引擎自己的席位投影发帧（那里有内存草稿 / 运行态），
 * 这里只负责跨引擎的盘上目录。
 */
import { existsSync, readdirSync, type Dirent } from "node:fs";
import { promises as fsPromises } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import type {
	ConversationSummary,
	EngineId,
	ProjectSummary,
	SessionRow,
	SessionSearchResult,
	SessionSummary,
} from "../shared/protocol.js";
import { isDefaultConversationTitle, sessionKeyId, sessionKeyOf } from "../shared/session.js";
import { HistoryRoots } from "./core/runtime/app/history-roots.js";
import { scanHistory, type HistoryEntry } from "./core/runtime/domains/history/list.js";
import { SESSION_LIST_DEFAULT } from "./core/runtime/domains/history/limit.js";
import { normalizePathKey } from "./core/runtime/projects-schema.js";
import { piSessionIdFromFile } from "./core/runtime/app/session-rows.js";
import { scanSessionListInfo } from "./core/runtime/session-list-scan.js";
import { isInsideSessionsDir, piSessionsRoot } from "./core/runtime/session-search.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "./session-index.js";
import { LineageIndex } from "./lineage.js";
import {
	crossProjectSubagentConversations,
	hasUniversalHistoryRow,
	universalConversationRecord,
} from "./universal/session-rows.js";
import { UniversalSessionStore } from "./universal/session-store.js";
import type { UniversalConversation } from "./universal/universal-types.js";

/** 走 `UniversalSessionStore` 的引擎（除 pi 之外的全部引擎；与 `engine-catalog` 的引擎清单一致）。 */
export const UNIVERSAL_SESSION_ENGINES: readonly EngineId[] = [
	"keel",
	"claude",
	"codex",
	"agy",
	"opencode",
	"dsh",
	"pi-acp",
	"durable",
];

/** pi 转录检索最多看最新的多少个文件（元数据扫描，不读全文）。 */
const PI_SEARCH_SCAN_MAX = 120;

/** 项目 → pi 转录根 的解析面（`HistoryRoots` 结构满足它；测试可注入假实现）。 */
export interface HistoryRootResolver {
	resolveFor(cwd: string): { root?: string; matchCwd?: string };
}

export interface SessionDirectoryOptions {
	dataDir: string;
	agentDir?: string;
	/** pi 的钉住查询（钉子在 client-state，按归属 cwd + 转录路径记账）；缺省 = 不查钉住。 */
	isSessionPinned?: (cwd: string, sessionFile: string) => boolean;
	/** 通用引擎清单（测试可缩小）。 */
	engines?: readonly EngineId[];
	/** pi 转录根解析（缺省 `HistoryRoots`：按 dataDir / cwd 推导）。 */
	historyRoots?: HistoryRootResolver;
}

function clipDisplayName(text: string): string {
	const oneLine = text.trim().replace(/\s+/g, " ");
	return oneLine.length > 30 ? `${oneLine.slice(0, 30)}…` : oneLine;
}

function summaryOfRecord(record: SessionRecord): SessionSummary {
	const title = (record.title ?? "").trim();
	const firstMessage = (record.firstMessage ?? "").trim();
	const fallback = record.key.engine === "pi" ? title || record.key.id : "新对话";
	const displayName = !isDefaultConversationTitle(title)
		? clipDisplayName(title)
		: firstMessage && !isDefaultConversationTitle(firstMessage)
			? clipDisplayName(firstMessage)
			: title || fallback;
	const badges = record.badges;
	return {
		engine: record.key.engine,
		path: record.address ?? record.key.id,
		sessionId: record.key.id,
		cwd: record.project,
		name: title || firstMessage || record.key.id,
		displayName,
		firstMessage: firstMessage || title || record.key.id,
		messageCount: record.messageCount,
		modified: record.modified,
		...(record.editedAt !== undefined ? { editedAt: record.editedAt } : {}),
		pinned: Boolean(record.pinned),
		...(badges?.nativeCli ? { nativeCli: badges.nativeCli } : {}),
		...(badges?.channel ? { channel: badges.channel } : {}),
		...(record.parent ? { subagentParentSessionId: record.parent.id } : {}),
		...(typeof record.depth === "number" ? { subagentDepth: record.depth } : {}),
	};
}

/** pi 历史条目 → 目录条目（`keel/subagent-link` 的父指针是血缘唯一源，见 P3 记录）。 */
export function piHistoryRecord(
	entry: HistoryEntry,
	isPinned?: (cwd: string, sessionFile: string) => boolean,
): SessionRecord {
	const parentId = entry.subagentParentSessionId ?? piSessionIdFromFile(entry.subagentParentSessionFile);
	const pinned = isPinned?.(entry.cwd, entry.sessionFile) === true;
	const badges = {
		...(entry.nativeCli ? { nativeCli: entry.nativeCli } : {}),
		...(entry.channel ? { channel: entry.channel } : {}),
	};
	return {
		key: sessionKeyOf("pi", entry.id),
		project: entry.cwd,
		title: entry.title,
		firstMessage: entry.title,
		messageCount: entry.messageCount,
		modified: entry.updatedAt,
		...(entry.editedAt ? { editedAt: entry.editedAt } : {}),
		pinned,
		...(parentId ? { parent: sessionKeyOf("pi", parentId), depth: entry.subagentDepth ?? 1 } : {}),
		...(Object.keys(badges).length > 0 ? { badges } : {}),
		address: entry.sessionFile,
		persisted: true,
	};
}

async function listPiTranscriptFiles(
	roots: readonly string[],
	cap: number,
): Promise<Array<{ file: string; mtimeMs: number }>> {
	const out: Array<{ file: string; mtimeMs: number }> = [];
	const walk = async (dir: string, depth: number): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await fsPromises.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		const subdirs: string[] = [];
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				try {
					const st = await fsPromises.stat(full);
					out.push({ file: full, mtimeMs: st.mtimeMs });
				} catch {}
			} else if (entry.isDirectory() && depth > 0) {
				subdirs.push(full);
			}
		}
		for (const sub of subdirs) await walk(sub, depth - 1);
	};
	for (const root of roots) await walk(root, 2);
	out.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return out.slice(0, Math.max(1, cap));
}

export class SessionDirectory {
	private readonly dataDir: string;
	private readonly agentDir?: string;
	private readonly isSessionPinned?: (cwd: string, sessionFile: string) => boolean;
	private readonly engines: readonly EngineId[];
	private readonly historyRoots: HistoryRootResolver;
	private readonly stores = new Map<string, UniversalSessionStore>();
	/** 最近一帧 `session_rows` 的运行态账（按引擎）：行 id / 地址 ↔ cwd/title/isStreaming，只放内存。 */
	private readonly runningRowsByEngine = new Map<EngineId, Map<string, ConversationSummary>>();

	constructor(options: SessionDirectoryOptions) {
		this.dataDir = options.dataDir;
		this.agentDir = options.agentDir;
		this.isSessionPinned = options.isSessionPinned;
		this.engines = options.engines ?? UNIVERSAL_SESSION_ENGINES;
		this.historyRoots =
			options.historyRoots ??
			new HistoryRoots(
				() => this.dataDir,
				() => "",
			);
	}

	private storeOf(engine: EngineId): UniversalSessionStore {
		let store = this.stores.get(engine);
		if (!store) {
			store = new UniversalSessionStore(this.dataDir, engine);
			this.stores.set(engine, store);
		}
		return store;
	}

	/**
	 * 一个项目在全部引擎里的历史会话（冷启动直接读存储，不依赖落盘索引）。
	 * 合并 / 去重 / 排序交给 `SessionIndex`；对外排序沿用旧 `mergeSessionsList`：
	 * 置顶优先，其次最近活动降序。
	 */
	async listSessions(cwd: string, limit?: number): Promise<{ sessions: SessionSummary[]; hasMore: boolean }> {
		if (!cwd) return { sessions: [], hasMore: false };
		const cap =
			typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : SESSION_LIST_DEFAULT;

		const universalByEngine = new Map<EngineId, SessionRecord[]>();
		for (const engine of this.engines) {
			const store = this.storeOf(engine);
			const records: SessionRecord[] = [];
			try {
				const main = store.listConversations(cwd);
				for (const conv of main) {
					if (hasUniversalHistoryRow(conv)) records.push(universalConversationRecord(engine, cwd, conv, true));
				}
				const extras = crossProjectSubagentConversations(
					cwd,
					() => main,
					() => store.listSubagentConversationsAcrossProjects(),
				);
				for (const conv of extras) {
					if (hasUniversalHistoryRow(conv)) {
						records.push(universalConversationRecord(engine, cwd, conv, true, cwd, "pi"));
					}
				}
			} catch {}
			universalByEngine.set(engine, records);
		}

		let piRecords: SessionRecord[] = [];
		let piHasMore = false;
		try {
			const pi = await this.piRecordsForProject(cwd, cap);
			piRecords = pi.records;
			piHasMore = pi.hasMore;
		} catch {}

		const sources: SessionSource[] = [
			{ engine: "pi", list: () => piRecords },
			...this.engines.map((engine) => ({
				engine,
				list: () => universalByEngine.get(engine) ?? [],
			})),
		];
		const index = new SessionIndex({ sources });
		const merged = index.list(cwd).slice();
		merged.sort((a, b) => {
			if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
			return (b.modified ?? 0) - (a.modified ?? 0);
		});
		const hasMore = piHasMore || merged.length > cap;
		return { sessions: merged.slice(0, cap).map(summaryOfRecord), hasMore };
	}

	/** 跨引擎元数据检索（无引擎挂载时的兜底）：通用引擎存储全量 + pi 最近转录元数据。 */
	async searchSessions(query: string, limit = 50): Promise<SessionSearchResult[]> {
		const q = query.trim().toLowerCase();
		if (!q) return [];
		const hits: SessionSearchResult[] = [];
		const push = (summary: SessionSummary) => {
			const hay = `${summary.displayName ?? ""}\n${summary.name ?? ""}\n${summary.firstMessage ?? ""}`.toLowerCase();
			if (hay.includes(q)) hits.push({ ...summary, anchors: [] });
		};
		for (const engine of this.engines) {
			let conversations: UniversalConversation[] = [];
			try {
				conversations = this.storeOf(engine).listAllConversations();
			} catch {}
			for (const conv of conversations) {
				if (conv.isEphemeral || !hasUniversalHistoryRow(conv)) continue;
				const record = universalConversationRecord(engine, conv.cwd ?? "", conv, true);
				push(summaryOfRecord(record));
			}
		}
		try {
			const roots: string[] = [];
			if (this.agentDir) {
				for (const dir of ["sessions", "bot-sessions"]) {
					const abs = resolvePath(join(this.agentDir, dir));
					if (existsSync(abs)) roots.push(abs);
				}
			}
			const flat = piSessionsRoot();
			if (flat && existsSync(flat) && !roots.includes(resolvePath(flat))) roots.push(resolvePath(flat));
			const files = await listPiTranscriptFiles(roots, PI_SEARCH_SCAN_MAX);
			for (const { file, mtimeMs } of files) {
				let info;
				try {
					info = (await scanSessionListInfo(file, mtimeMs))?.info;
				} catch {
					info = undefined;
				}
				if (!info || !info.id) continue;
				const title = info.name?.trim() || info.firstMessage.trim() || info.id;
				const pinned = this.isSessionPinned?.(info.cwd, info.path) === true;
				push({
					engine: "pi",
					path: info.path,
					sessionId: info.id,
					cwd: info.cwd,
					name: title,
					displayName: title,
					firstMessage: info.firstMessage,
					messageCount: info.messageCount ?? 0,
					modified: info.modified.getTime(),
					...(info.editedAt ? { editedAt: info.editedAt } : {}),
					pinned,
				});
			}
		} catch {}
		hits.sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
		return hits.slice(0, Math.max(1, Math.floor(limit)));
	}

	/** 一个路径 / 会话 id 属于哪个引擎（跨引擎路由兜底）：找不到就是 `undefined`。 */
	resolveEngine(pathOrId: string, sessionId?: string): EngineId | undefined {
		const raw = (pathOrId ?? "").trim();
		const id = (sessionId ?? "").trim() || raw;
		if (raw && (raw.endsWith(".jsonl") || raw.includes("/") || raw.includes("\\"))) {
			if (this.isPiTranscript(raw)) return "pi";
		}
		if (id) {
			for (const engine of this.engines) {
				try {
					if (this.storeOf(engine).findConversationById(id)) return engine;
				} catch {}
			}
			if (this.findPiSessionFile(id)) return "pi";
		}
		return undefined;
	}

	/** 哪些引擎在这个项目下有历史会话（删整个项目会话时要连带探活 / 挂载哪些引擎）。 */
	async knownEnginesForProject(cwd: string): Promise<EngineId[]> {
		if (!cwd) return [];
		const out: EngineId[] = [];
		const resolved = this.historyRoots.resolveFor(cwd);
		if (resolved.root && existsSync(resolved.root)) {
			if (resolved.matchCwd) {
				try {
					const scan = await scanHistory({ root: resolved.root, matchCwd: resolved.matchCwd, limit: 20 });
					if (scan.entries.length > 0) out.push("pi");
				} catch {}
			} else {
				try {
					if (readdirSync(resolved.root).some((name) => name.endsWith(".jsonl"))) out.push("pi");
				} catch {}
			}
		}
		for (const engine of this.engines) {
			try {
				if (this.storeOf(engine).listConversations(cwd).some(hasUniversalHistoryRow)) out.push(engine);
			} catch {}
		}
		return out;
	}

	/**
	 * 记一帧某引擎的 `session_rows`（运行态只放内存，不落盘）：旧 `sessions` / `conversations` 帧退场后，
	 * broker 用它喂运行态账；会话行 id / 转录地址都能被 `findRunningConversation` 命中。
	 */
	noteSessionRows(engine: EngineId, rows: readonly SessionRow[]): void {
		let map = this.runningRowsByEngine.get(engine);
		if (!map) {
			map = new Map();
			this.runningRowsByEngine.set(engine, map);
		}
		for (const row of rows) {
			const conv: ConversationSummary = {
				id: row.key.id,
				title: row.title,
				cwd: row.project,
				messageCount: row.messageCount,
				isStreaming: row.activity?.streaming === true,
				isSubagent: Boolean(row.lineage?.parent),
				sessionId: row.key.id,
				...(row.address ? { sessionFile: row.address } : {}),
			};
			map.set(row.key.id, conv);
		}
	}

	/** 按路径 / 会话 id 找正在跑的对话（强制删除前先中止；非强制删除据此判「还在流式就别动」）。 */
	findRunningConversation(
		pathOrId: string,
		engine?: EngineId,
	): { engine: EngineId; conv: ConversationSummary } | undefined {
		const normPath = normalizePathKey(pathOrId);
		const normId = (pathOrId ?? "").trim().toLowerCase();
		for (const [eng, map] of this.runningRowsByEngine) {
			if (engine && eng !== engine) continue;
			for (const conv of map.values()) {
				const matchPath = conv.sessionFile ? normalizePathKey(conv.sessionFile) === normPath : false;
				const matchId =
					conv.id.trim().toLowerCase() === normId ||
					(conv.sessionId ? conv.sessionId.trim().toLowerCase() === normId : false);
				if (matchPath || matchId) return { engine: eng, conv };
			}
		}
		return undefined;
	}

	private async piRecordsForProject(
		cwd: string,
		limit: number,
	): Promise<{ records: SessionRecord[]; hasMore: boolean }> {
		const resolved = this.historyRoots.resolveFor(cwd);
		if (!resolved.root) return { records: [], hasMore: false };
		const scanned = await scanHistory({
			root: resolved.root,
			limit,
			scanOverscan: 4,
			...(resolved.matchCwd ? { matchCwd: resolved.matchCwd } : {}),
		});
		if (scanned.skipped) return { records: [], hasMore: false };
		return {
			records: scanned.entries.map((entry) => piHistoryRecord(entry, this.isSessionPinned)),
			hasMore: scanned.entries.length < scanned.total,
		};
	}

	private isPiTranscript(path: string): boolean {
		const abs = resolvePath(path);
		if (this.agentDir && isInsideSessionsDir(this.agentDir, abs)) return true;
		const flat = piSessionsRoot();
		if (flat) {
			const root = resolvePath(flat);
			if (abs.startsWith(`${root}/`) || abs.startsWith(`${root}\\`)) return true;
		}
		return false;
	}

	/** pi 会话 uuid → 转录文件路径（按文件名 `<ts>_<uuid>.jsonl` 找，不解析内容）。 */
	findSessionFileById(id: string): string | undefined {
		const clean = id.replace(/\.jsonl$/i, "").trim();
		if (!clean) return undefined;
		const needle = `_${clean.toLowerCase()}.jsonl`;
		const roots: string[] = [];
		if (this.agentDir) {
			for (const dir of ["sessions", "bot-sessions"]) {
				const abs = resolvePath(join(this.agentDir, dir));
				if (existsSync(abs)) roots.push(abs);
			}
		}
		const flat = piSessionsRoot();
		if (flat && existsSync(flat)) roots.push(resolvePath(flat));
		const find = (dir: string, depth: number): string | undefined => {
			let entries: Dirent[];
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				return undefined;
			}
			const subdirs: string[] = [];
			for (const entry of entries) {
				if (entry.isFile() && entry.name.toLowerCase().endsWith(needle)) return join(dir, entry.name);
				if (entry.isDirectory() && depth > 0) subdirs.push(join(dir, entry.name));
			}
			for (const sub of subdirs) {
				const hit = find(sub, depth - 1);
				if (hit) return hit;
			}
			return undefined;
		};
		for (const root of roots) {
			const hit = find(root, 2);
			if (hit) return hit;
		}
		return undefined;
	}

	/** pi 会话 uuid → 是否存在对应转录。 */
	private findPiSessionFile(id: string): boolean {
		return this.findSessionFileById(id) !== undefined;
	}
}

/**
 * 一个连接的会话帧聚合（原 `multi-engine-merge.ts` 的四个 `merge*` + broker 的帧缓存）：
 * 按引擎记最近一帧 `projects` / `session_rows`，合并投影由这里算好，
 * `MultiEngineBroker` 只管路由与生命周期，不再自己持有整份帧。
 */
interface StoredSessionRows {
	engine: EngineId;
	project: string;
	rows: SessionRow[];
	hasMore?: boolean;
}

export class SessionFrameView {
	private readonly allEngines: readonly EngineId[];
	private readonly projectsByEngine = new Map<EngineId, ProjectSummary[]>();
	/** 会话行（`session_rows`，新行帧）：按项目归一化键 → 每引擎最近一帧，跨引擎合并后再下发。 */
	private readonly sessionRowsByProject = new Map<string, Map<EngineId, StoredSessionRows>>();
	/** 行帧同时带的跨端运行列表 / 活动对话 id：同样按引擎记最近一帧。 */

	constructor(allEngines: readonly EngineId[]) {
		this.allEngines = allEngines;
	}

	/** 已知项目键（归一化）：引擎切换 / CLI overlay 切换时按这些项目重发会话行帧。 */
	projectKeys(): string[] {
		return Array.from(this.sessionRowsByProject.keys());
	}

	hasProjects(engine: EngineId): boolean {
		return this.projectsByEngine.has(engine);
	}

	recordProjects(engine: EngineId, projects: ProjectSummary[]): void {
		this.projectsByEngine.set(engine, projects);
	}

	/** 合并各引擎的项目列表：同路径取最近 `lastUsed` 与已有的名称 / 沙盒元数据。 */
	mergedProjects(): ProjectSummary[] {
		const byPath = new Map<string, ProjectSummary>();
		for (const list of this.projectsByEngine.values()) {
			for (const p of list) {
				const key = normalizePathKey(p.path);
				if (!key) continue;
				const prev = byPath.get(key);
				if (!prev) {
					byPath.set(key, p);
				} else {
					byPath.set(key, {
						path: prev.path || p.path,
						lastUsed: Math.max(prev.lastUsed ?? 0, p.lastUsed ?? 0),
						...(prev.name || p.name ? { name: prev.name ?? p.name } : {}),
						...(prev.sandbox || p.sandbox ? { sandbox: prev.sandbox ?? p.sandbox } : {}),
					});
				}
			}
		}
		return Array.from(byPath.values()).sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
	}

	/** 改名：按项目路径改各引擎缓存里的名称（空 = 去掉名称回退路径展示）。 */
	renameProject(cwd: string, name: string): void {
		const key = normalizePathKey(cwd);
		for (const [eng, list] of this.projectsByEngine) {
			this.projectsByEngine.set(
				eng,
				list.map((p) => {
					if (normalizePathKey(p.path) !== key) return p;
					if (name) return { ...p, name };
					const { name: _removed, ...rest } = p;
					return rest;
				}),
			);
		}
	}

	removeProject(cwd: string): void {
		const key = normalizePathKey(cwd);
		for (const [eng, list] of this.projectsByEngine) {
			this.projectsByEngine.set(
				eng,
				list.filter((p) => normalizePathKey(p.path) !== key),
			);
		}
	}

	/** 记某引擎某项目最近一帧 `session_rows`（一条会话一行；key 自带 engine，跨引擎不会撞）。 */
	recordSessionRows(engine: EngineId, project: string, rows: SessionRow[], hasMore?: boolean): void {
		const projectKey = normalizePathKey(project);
		if (!projectKey) return;
		let byEngine = this.sessionRowsByProject.get(projectKey);
		if (!byEngine) {
			byEngine = new Map();
			this.sessionRowsByProject.set(projectKey, byEngine);
		}
		byEngine.set(engine, { engine, project, rows, ...(hasMore ? { hasMore: true } : {}) });
	}

	/**
	 * 合并指定项目下所有引擎的会话行（置顶优先，其次用户创作时间降序；`hasMore` 取或）。
	 * 当前活动对话由快照的 `sessionKey` 表达、跨端运行信息已并入各行 `activity`，行帧里不再重复旁路字段。
	 */
	mergedSessionRows(project: string): { project: string; rows: SessionRow[]; hasMore?: boolean } | undefined {
		const byEngine = this.sessionRowsByProject.get(normalizePathKey(project));
		if (!byEngine) return undefined;
		const byId = new Map<string, SessionRow>();
		let hasMore = false;
		let resolvedProject = project;
		for (const stored of byEngine.values()) {
			if (stored.hasMore) hasMore = true;
			if (stored.project) resolvedProject = stored.project;
			for (const row of stored.rows) byId.set(sessionKeyId(row.key), row);
		}
		const merged = Array.from(byId.values());
		// 子代理行只归父行所在项目：通用引擎席位给每个项目出帧时会把跨引擎子代理全量塞进来。
		// 父行暂不在本页时，按行自身项目兜底，避免误杀本项目自己的子代理。
		const present = new Set<string>();
		const requestedKey = normalizePathKey(project);
		for (const r of merged) {
			present.add(r.key.id.trim().toLowerCase());
		}
		const kept = merged.filter((row) => {
			const parentId = row.lineage?.parent?.id;
			if (!parentId || present.has(parentId.trim().toLowerCase())) return true;
			if (row.project) return normalizePathKey(row.project) === requestedKey;
			return true;
		});
		// 跨引擎子代理计数：各引擎自己的 lineage 只数本引擎子行，这里按父 id 重算（取较大值）。
		const childCounts = new Map<string, number>();
		for (const row of kept) {
			const parentId = row.lineage?.parent?.id;
			if (!parentId) continue;
			const key = parentId.trim().toLowerCase();
			childCounts.set(key, (childCounts.get(key) ?? 0) + 1);
		}
		const rows = kept
			.map((r) => {
				const extra = childCounts.get(r.key.id.trim().toLowerCase()) ?? 0;
				const have = r.lineage?.childCount ?? 0;
				if (extra <= have) return r;
				return { ...r, lineage: { ...(r.lineage ?? { depth: 0, childCount: 0 }), childCount: extra } };
			})
			.sort((a, b) => {
				if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
				const ta = a.editedAt ?? a.modified;
				const tb = b.editedAt ?? b.modified;
				if (ta !== tb) return tb - ta;
				return sessionKeyId(a.key).localeCompare(sessionKeyId(b.key));
			});
		// 保留稳定父子边与深度；计数不降低引擎或上面合并得到的值。
		const lineage = new LineageIndex();
		for (const row of rows) {
			if (row.lineage?.parent) lineage.setEdge(row.key, row.lineage.parent, row.lineage.depth);
		}
		for (const row of rows) {
			const parent = lineage.parentOf(row.key);
			const childCount = Math.max(row.lineage?.childCount ?? 0, lineage.childCount(row.key));
			if (parent || childCount > 0) {
				row.lineage = {
					...(parent ? { parent } : {}),
					depth: lineage.depthOf(row.key),
					childCount,
				};
			} else {
				delete row.lineage;
			}
		}
		return { project: resolvedProject, rows, ...(hasMore ? { hasMore: true } : {}) };
	}

	/** 删掉一条会话：行帧缓存里同步摘掉（按转录地址或会话 id 命中），返回受影响的项目键。 */
	pruneSessionRows(path: string, engine?: EngineId): string[] {
		const pathKey = normalizePathKey(path);
		const idKey = path.trim().toLowerCase();
		if (!pathKey && !idKey) return [];
		const touched: string[] = [];
		for (const [projectKey, byEngine] of this.sessionRowsByProject) {
			let changed = false;
			for (const [eng, stored] of byEngine) {
				if (engine && eng !== engine) continue;
				const rows = stored.rows.filter(
					(row) => normalizePathKey(row.address ?? "") !== pathKey && row.key.id.trim().toLowerCase() !== idKey,
				);
				if (rows.length !== stored.rows.length) {
					byEngine.set(eng, { ...stored, rows });
					changed = true;
				}
			}
			if (changed) touched.push(projectKey);
		}
		return touched;
	}

	clearProjectSessionRows(project: string): void {
		this.sessionRowsByProject.delete(normalizePathKey(project));
	}

	clear(): void {
		this.projectsByEngine.clear();
		this.sessionRowsByProject.clear();
	}
}

/** 合并实时搜索结果与跨引擎目录检索结果：去重并保留带锚点的结果。 */
export function mergeSessionSearchResults(
	liveResults: readonly SessionSearchResult[],
	indexedResults: readonly SessionSearchResult[],
	fallbackEngine: EngineId,
): SessionSearchResult[] {
	const deduped = new Map<string, SessionSearchResult>();
	const pushResult = (item: SessionSearchResult) => {
		const eng = item.engine ?? fallbackEngine;
		const key = `${eng}:${normalizePathKey(item.path) || item.sessionId || item.path}`;
		const prev = deduped.get(key);
		if (!prev || (item.anchors.length > 0 && prev.anchors.length === 0)) {
			deduped.set(key, { ...item, engine: eng });
		}
	};
	for (const r of liveResults) pushResult(r);
	for (const r of indexedResults) pushResult(r);
	return Array.from(deduped.values()).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
}
