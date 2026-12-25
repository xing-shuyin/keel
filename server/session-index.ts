/**
 * 会话目录（`SessionIndex`）：**一个项目有哪些会话**的唯一来源。
 *
 * 设计稿 §2.4 / §2.9：
 * - 把「盘上条目」与「内存草稿」合成一份目录，按 `SessionKey` 唯一 —— 不再有两条帧、
 *   不再有 `sentHistory` 记账、不再有 `hasHistoryRow` / `claimed` 去重；
 * - 引擎差异压进 `SessionSource` 适配器（只回答「盘上有哪些会话、元数据」），上层看到同一份记录；
 * - 目录指纹（mtime / 文件数）不变就**不重新扫**（P0 验收：mtime 未变时解析 0 份）。
 *
 * 纯内存 + 注入 source，无 IO：谁读盘、怎么解析都在 `SessionSource` 里。
 */
import type { EngineId } from "../shared/protocol.js";
import { type SessionBadges, type SessionKey, sessionKeyId } from "../shared/session.js";
import { normalizePathKey } from "./core/runtime/projects-schema.js";
import { LineageIndex } from "./lineage.js";

/** 一条会话的目录条目（盘上元数据；草稿也用它，`persisted: false`）。 */
export interface SessionRecord {
	key: SessionKey;
	project: string;
	title: string;
	firstMessage?: string;
	messageCount: number;
	/** 最近活动时间（展示「多久没动静」）。 */
	modified: number;
	/** 用户创作时间（排序唯一键）；缺省回落 `modified`。 */
	editedAt?: number;
	pinned?: boolean;
	/** 父子边：子会话自己的 `parent`（写进 `LineageIndex` 的唯一来源）。 */
	parent?: SessionKey;
	depth?: number;
	badges?: SessionBadges;
	/** 引擎存储里的地址（pi = 转录文件路径）；**不是**身份，只给要真地址的 UI 用。 */
	address?: string;
	/** `false` = 纯内存草稿（空白对话 / 一次性子代理），盘上没有。 */
	persisted: boolean;
	/** 用户显式创建的临时草稿（不落盘）；普通空白新对话不是临时对话。 */
	ephemeral?: boolean;
}

/** 引擎适配器：只回答「盘上有哪些会话」。 */
export interface SessionSource {
	readonly engine: EngineId;
	/** 目录指纹（mtime / 文件数…）：相同就不重新 `list`。缺省 = 每次都 list。 */
	fingerprint?(project: string): string | undefined;
	list(project: string): SessionRecord[];
}

export interface SessionIndexOptions {
	sources: readonly SessionSource[];
}

interface ProjectCache {
	fingerprint: string;
	records: SessionRecord[];
}

/** 排序：用户创作时间降序（缺省回落最近活动），再按 key 稳定。 */
export function compareSessionRecords(a: SessionRecord, b: SessionRecord): number {
	const ta = a.editedAt ?? a.modified;
	const tb = b.editedAt ?? b.modified;
	if (ta !== tb) return tb - ta;
	return sessionKeyId(a.key).localeCompare(sessionKeyId(b.key));
}

export class SessionIndex {
	private readonly sources: readonly SessionSource[];
	private readonly cache = new Map<string, ProjectCache>();
	/** 最近一次扫描到的目录条目（指纹缓存不开的源也能记住）：血缘边表从它反查。 */
	private readonly lastRecords = new Map<string, SessionRecord[]>();
	private readonly drafts = new Map<string, SessionRecord>();

	constructor(options: SessionIndexOptions) {
		this.sources = options.sources;
	}

	/** 唯一读入口：盘上条目 ∪ 内存草稿，按 `SessionKey` 唯一。 */
	list(project: string): SessionRecord[] {
		const key = normalizePathKey(project);
		const byId = new Map<string, SessionRecord>();
		for (const record of this.diskRecords(project, key)) byId.set(sessionKeyId(record.key), record);
		// 草稿覆盖同 key 的盘上条目：内存里那条更新（也可能还没落盘）。
		for (const draft of this.drafts.values()) {
			if (normalizePathKey(draft.project) !== key) continue;
			byId.set(sessionKeyId(draft.key), draft);
		}
		return Array.from(byId.values()).sort(compareSessionRecords);
	}

	/** 单条：给了 `project` 就先确保这个项目已扫；不给则搜草稿与已缓存项目。 */
	one(key: SessionKey, project?: string): SessionRecord | undefined {
		const id = sessionKeyId(key);
		const draft = this.drafts.get(id);
		if (draft) return draft;
		if (project !== undefined) return this.list(project).find((r) => sessionKeyId(r.key) === id);
		for (const cached of this.cache.values()) {
			const hit = cached.records.find((r) => sessionKeyId(r.key) === id);
			if (hit) return hit;
		}
		return undefined;
	}

	/** 内存草稿（空白对话 / 一次性子代理）：`persisted` 强制为 `false`。 */
	upsertDraft(record: SessionRecord): void {
		this.drafts.set(sessionKeyId(record.key), { ...record, persisted: false });
	}

	dropDraft(key: SessionKey): boolean {
		return this.drafts.delete(sessionKeyId(key));
	}

	/** 当前已知的全部目录条目（最近扫过的项目 + 内存草稿），按 `SessionKey` 去重。 */
	records(): SessionRecord[] {
		const byId = new Map<string, SessionRecord>();
		for (const list of this.lastRecords.values()) {
			for (const record of list) byId.set(sessionKeyId(record.key), record);
		}
		for (const [id, draft] of this.drafts) byId.set(id, draft);
		return Array.from(byId.values());
	}

	/**
	 * 血缘边表：只认目录条目的 `parent`（子会话文件里的父指针）这一个写入源，
	 * `childCount` / `depth` 由这张表反查算好——适配器不再各自 `setEdge`。
	 */
	lineage(): LineageIndex {
		const index = new LineageIndex();
		for (const record of this.records()) {
			if (record.parent) index.setEdge(record.key, record.parent, record.depth ?? 1);
		}
		return index;
	}

	/** 目录变了（写入 / 删除 / 改名后）：下一次 `list` 重新问 source。 */
	invalidate(project?: string): void {
		if (project === undefined) {
			this.cache.clear();
			return;
		}
		this.cache.delete(normalizePathKey(project));
	}

	private diskRecords(project: string, key: string): SessionRecord[] {
		const fingerprint = this.fingerprintOf(project);
		if (fingerprint !== undefined) {
			const hit = this.cache.get(key);
			if (hit && hit.fingerprint === fingerprint) {
				this.lastRecords.set(key, hit.records);
				return hit.records;
			}
		}
		const records = this.scan(project);
		this.lastRecords.set(key, records);
		if (fingerprint !== undefined) this.cache.set(key, { fingerprint, records });
		return records;
	}

	/** 所有 source 都给指纹才算得出指纹；任一 source 不给指纹 → 每次都重新扫（宁可多扫，不吃陈旧目录）。 */
	private fingerprintOf(project: string): string | undefined {
		const parts: string[] = [];
		for (const source of this.sources) {
			if (!source.fingerprint) return undefined;
			parts.push(`${source.engine}=${source.fingerprint(project) ?? ""}`);
		}
		return parts.join("|");
	}

	private scan(project: string): SessionRecord[] {
		const out: SessionRecord[] = [];
		for (const source of this.sources) {
			for (const record of source.list(project)) {
				out.push({ ...record, project: record.project || project, persisted: true });
			}
		}
		return out.sort(compareSessionRecords);
	}
}
