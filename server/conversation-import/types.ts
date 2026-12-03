import type { UiMessage } from "../protocol.js";

/**
 * 可导入的外部引擎对话：只收「本机另有一份 transcript 存储」的引擎。
 * `pi` 与 `durable` 不在其中——它们的会话本来就落在 keel 自己的目录里，导入等于复制自己。
 */
export const IMPORT_ENGINES = ["claude", "codex", "agy", "opencode", "dsh"] as const;

export type ImportEngineId = (typeof IMPORT_ENGINES)[number];

export function isImportEngineId(value: unknown): value is ImportEngineId {
	return typeof value === "string" && (IMPORT_ENGINES as readonly string[]).includes(value);
}

/**
 * 扫描出的会话元数据（只做轻量 peek：读头几行 + stat，不整份解析）。
 * `externalId` 是该引擎自己的会话 ID，导入后原样写进 `driverSessionId`，
 * 这样在 keel 里接着聊仍然能走引擎原生的 resume。
 */
export interface ImportSessionMeta {
	engine: ImportEngineId;
	externalId: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	/** 只有引擎侧存储能廉价给出条数时才填。 */
	messageCount?: number;
	preview: string;
	sourcePath: string;
	model?: string;
}

export interface ImportSource {
	readonly engine: ImportEngineId;
	/** 本机是否存在可读的 transcript 存储（没装 / 没用过 → false）。 */
	available(): boolean;
	/** 列候选（按更新时间倒序，最多 `limit` 条）。 */
	list(limit: number): Promise<ImportSessionMeta[]>;
	/** 按元数据完整解析出一条会话的 UI 消息；解析不出内容时返回空数组。 */
	read(meta: ImportSessionMeta): Promise<UiMessage[]>;
}
