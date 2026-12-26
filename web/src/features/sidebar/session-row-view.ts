/**
 * `SessionRow` 的读取辅助（单源）：侧栏到处要的「行 id / 地址 / 父子边 / 运行态」都从这里取。
 *
 * 为什么不直接写 `row.key.id` / `row.lineage?.parent?.id`：这些读法各有**约定**（地址缺省回落到
 * key.id、临时对话只认 `ephemeral` 而不是 `!persisted`…），散在 8 个文件里改一次就会漏一处。
 */
import { sessionKeyId, type SessionKey } from "../../../../shared/session";
import type { SessionRow } from "../../types";

/** 行 id：会话 key 的 id（`handleId` 旁路已删，会话身份只有 `key`）。 */
export function rowId(row: SessionRow): string {
	return row.key.id;
}

/** 行的存储地址：pi = 转录文件路径；其余引擎 = 会话 key（也是 `switch_session` 的 path）。 */
export function rowAddress(row: SessionRow): string {
	return row.address ?? row.key.id;
}

/** `session-identity` 的探测形状（`id` / `sessionId` / `sessionFile` / `path` 都认）。 */
export function rowProbeOf(row: SessionRow): { id?: string; sessionId?: string; sessionFile?: string; path?: string } {
	return { id: rowId(row), sessionId: row.key.id, sessionFile: rowAddress(row), path: rowAddress(row) };
}

/** 父行的会话 key.id（`lineage.parent`）；没有父子边就是 `undefined`。 */
export function rowParentId(row: SessionRow): string | undefined {
	return row.lineage?.parent?.id;
}

/** 同时索引 key.id / 句柄 id / 地址：lineage.parent 用 key.id，跨端与旧命令可能带句柄或地址。 */
export function rowLookupByIds(rows: readonly SessionRow[]): Map<string, SessionRow> {
	const map = new Map<string, SessionRow>();
	for (const row of rows) {
		for (const id of [row.key.id, rowId(row), row.address]) {
			if (id && !map.has(id)) map.set(id, row);
		}
	}
	return map;
}

export function rowDepth(row: SessionRow): number {
	return row.lineage?.depth ?? 0;
}

export function rowChildCount(row: SessionRow): number {
	return row.lineage?.childCount ?? 0;
}

/** 稳定家族身份：永远用完整 `SessionKey`，不随驻留句柄或地址变化。 */
export function rowFamilyId(row: SessionRow): string {
	return sessionKeyId(row.key);
}

export function rowParentKey(row: SessionRow): SessionKey | undefined {
	return row.lineage?.parent;
}

export function rowParentFamilyId(row: SessionRow): string | undefined {
	const parent = rowParentKey(row);
	return parent ? sessionKeyId(parent) : undefined;
}

/** 用户显式开的临时对话（不落盘）；普通新对话尚未落盘时不是临时对话。 */
export function rowIsEphemeral(row: SessionRow): boolean {
	return row.ephemeral === true;
}

/** 一次性子代理（不落盘 + 有父）。 */
export function rowIsEphemeralSubagent(row: SessionRow): boolean {
	return rowIsEphemeral(row) && Boolean(row.lineage?.parent);
}

/** 子代理是否进侧栏，只看父子边，不看它是否已经加载。 */
export function rowIsSubagent(row: SessionRow): boolean {
	return Boolean(row.lineage?.parent);
}

/** 持久子会话（落盘 + 有父）。 */
export function rowIsSubagentChild(row: SessionRow): boolean {
	return row.persisted && Boolean(row.lineage?.parent);
}

/**
 * 一行的完整只读视图：把 `SessionRow` 的嵌套字段摊平成命名事实（`isStreaming` / `parentId` / `error`…）。
 *
 * 为什么要有它：行组件读的是「事实」（在跑吗？有父吗？出错了吗？），不是协议的形状。
 * 所有「从哪取」的约定只在这里写一次；组件只说 `v.isStreaming`，不关心它来自 `activity` 还是 `badges`。
 */
/** 徽标的原始类型（`SessionRow.badges` 一定有形状，只是可能缺省）。 */
type Badges = NonNullable<SessionRow["badges"]>;

export interface SessionRowView {
	id: string;
	familyId: string;
	sessionId: string;
	address: string;
	project: string;
	engine: SessionRow["key"]["engine"];
	title: string;
	displayName: string;
	firstMessage: string;
	messageCount: number;
	modified: number;
	editedAt?: number;
	pinned: boolean;
	persisted: boolean;
	resident: boolean;
	isStreaming: boolean;
	completionPending: boolean;
	hasQuestion: boolean;
	question?: string;
	unread: boolean;
	elsewhereOwner?: string;
	elsewhereOffline?: boolean;
	isSubagent: boolean;
	isEphemeral: boolean;
	subagentChild: boolean;
	parentId?: string;
	parentFamilyId?: string;
	depth: number;
	childCount: number;
	error?: string;
	agentPreset?: string;
	nativeCli?: Badges["nativeCliLive"];
	nativeCliConfig?: Badges["nativeCli"];
	botId?: string;
	botName?: string;
	channel?: string;
	readOnly: boolean;
	forkFrom?: Badges["forkFrom"];
	handoffFrom?: Badges["handoffFrom"];
	subagentVerdict?: Badges["subagentVerdict"];
}

export function rowView(row: SessionRow): SessionRowView {
	const badges = row.badges;
	return {
		id: rowId(row),
		familyId: rowFamilyId(row),
		sessionId: row.key.id,
		address: rowAddress(row),
		project: row.project,
		engine: row.key.engine,
		title: row.title,
		displayName: row.displayName,
		firstMessage: row.firstMessage,
		messageCount: row.messageCount,
		modified: row.modified,
		...(row.editedAt !== undefined ? { editedAt: row.editedAt } : {}),
		pinned: row.pinned,
		persisted: row.persisted,
		resident: row.resident,
		isStreaming: row.activity.streaming === true,
		completionPending: row.activity.pending === true,
		hasQuestion: row.activity.question !== undefined,
		...(row.activity.question !== undefined ? { question: row.activity.question } : {}),
		unread: row.activity.unread === true,
		...(row.activity.elsewhere !== undefined ? { elsewhereOwner: row.activity.elsewhere } : {}),
		...(row.activity.elsewhereOffline !== undefined ? { elsewhereOffline: row.activity.elsewhereOffline } : {}),
		isSubagent: rowIsSubagent(row),
		isEphemeral: rowIsEphemeral(row),
		subagentChild: rowIsSubagentChild(row),
		...(rowParentId(row) ? { parentId: rowParentId(row) } : {}),
		...(rowParentFamilyId(row) ? { parentFamilyId: rowParentFamilyId(row) } : {}),
		depth: rowDepth(row),
		childCount: rowChildCount(row),
		...(badges?.error ? { error: badges.error } : {}),
		...(badges?.agentPreset ? { agentPreset: badges.agentPreset } : {}),
		...(badges?.nativeCliLive ? { nativeCli: badges.nativeCliLive } : {}),
		...(badges?.nativeCli ? { nativeCliConfig: badges.nativeCli } : {}),
		...(badges?.botId ? { botId: badges.botId } : {}),
		...(badges?.botName ? { botName: badges.botName } : {}),
		...(badges?.channel ? { channel: badges.channel } : {}),
		readOnly: badges?.readOnly === true,
		...(badges?.forkFrom ? { forkFrom: badges.forkFrom } : {}),
		...(badges?.handoffFrom ? { handoffFrom: badges.handoffFrom } : {}),
	};
}
