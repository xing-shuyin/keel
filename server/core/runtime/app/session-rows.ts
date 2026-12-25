/**
 * pi 引擎的会话行投影（`session_rows` 的唯一出帧口）。
 *
 * 盘上条目给目录身份与分页，内存事实（`ConversationFrameFact`）是**同一批会话的实时真相**：
 * 标题、条数、编辑时间、驻留句柄、临时草稿标记与运行态都以事实覆盖盘上缓存——
 * 否则自动标题 / 首轮状态只能等下一次扫盘，侧栏会出现「不点开不更新」与未落盘就显示临时对话。
 */
import type { TransportPort } from "../contracts/ports.js";
import type { ElsewhereRunning } from "../../../../shared/protocol.js";
import { type SessionKey, sessionKeyOf } from "../../../../shared/session.js";
import { ResidencyRegistry } from "../../../residency.js";
import { emitSessionFrame } from "../../../session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "../../../session-index.js";
import type { ConversationFrameFact } from "../domains/history/frame.js";
import type { HistoryEntry } from "../domains/history/list.js";

const UUID_FILE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** 转录文件名 → 会话 uuid（`<ts>_<uuid>.jsonl`；不是这个形状就 `undefined`）。 */
export function piSessionIdFromFile(file: string | undefined): string | undefined {
	if (!file) return undefined;
	return file.match(UUID_FILE)?.[1]?.toLowerCase();
}

/** 内存对话 → 会话 id：有 `sessionId` 用它，有转录路径就取文件名里的 uuid，否则退回对话 id。 */
export function piSessionIdOfFact(fact: Pick<ConversationFrameFact, "id" | "sessionId" | "sessionFile">): string {
	if (fact.sessionId) return fact.sessionId;
	return piSessionIdFromFile(fact.sessionFile) ?? fact.id;
}

export interface PiShadowSessionRowsInput {
	transport: TransportPort;
	/** 这一帧属于哪个项目（`cwd`）。 */
	cwd: string;
	/** 这一轮扫到的历史条目（盘上）。 */
	entries: readonly HistoryEntry[];
	/** 本进程的对话事实（内存）。 */
	facts: readonly ConversationFrameFact[];
	isPinned?: (cwd: string, sessionFile: string) => boolean;
	/** 还有没发出来的历史行（被扫描 `limit` 截过；与旧 `sessions` 帧的 `hasMore` 同源）。 */
	hasMore?: boolean;
	/** 跨端运行列表（别的客户端 / 离线席位正在跑的对话）。 */
	elsewhere?: readonly ElsewhereRunning[];
	/** `list_sessions.requestId` 回执透传。 */
	requestId?: string;
}

function entryParent(entry: HistoryEntry): string | undefined {
	return entry.subagentParentSessionId ?? piSessionIdFromFile(entry.subagentParentSessionFile);
}

/** 把 pi 的一批会话投影成行并发出去。 */
export function emitPiShadowSessionRows(input: PiShadowSessionRowsInput): void {
	if (input.transport.isClosed()) return;
	const engine = "pi" as const;
	const keyOf = (id: string): SessionKey => sessionKeyOf(engine, id);
	const project = input.cwd;
	const normId = (id: string): string => id.trim().toLowerCase();

	const factBySessionId = new Map<string, ConversationFrameFact>();
	for (const fact of input.facts) factBySessionId.set(normId(piSessionIdOfFact(fact)), fact);
	// 对话 id → 会话 id（父对话可能是内存里的 `c-N`，父子边要落在会话 id 上）。
	const sessionIdByConvId = new Map<string, string>();
	for (const fact of input.facts) sessionIdByConvId.set(fact.id, piSessionIdOfFact(fact));
	const factParentOf = (fact: ConversationFrameFact | undefined): SessionKey | undefined =>
		fact?.parentId ? keyOf(sessionIdByConvId.get(fact.parentId) ?? fact.parentId) : undefined;

	const factBadgesOf = (fact: ConversationFrameFact | undefined) => ({
		...(fact?.botId ? { botId: fact.botId } : {}),
		...(fact?.botName ? { botName: fact.botName } : {}),
		...(fact?.nativeCli ? { nativeCliLive: fact.nativeCli } : {}),
	});

	const records: SessionRecord[] = input.entries.map((entry) => {
		const fact = factBySessionId.get(normId(entry.id));
		// 父指针单一源：子会话转录里的 `keel/subagent-link`；对话事实只做内存镜像。
		const entryParentId = entryParent(entry);
		const parent = entryParentId ? keyOf(entryParentId) : factParentOf(fact);
		const factBadges = factBadgesOf(fact);
		const badges = {
			...(entry.channel ? { channel: entry.channel } : {}),
			...(entry.nativeCli ? { nativeCli: entry.nativeCli } : {}),
			...factBadges,
		};
		// 事实在场就以事实为准：盘上缓存只保证身份 / 地址 / 分页，不拿旧标题与旧条数盖住内存里的实时状态。
		const factTitle = fact?.title?.trim();
		const edited = Math.max(entry.editedAt ?? 0, fact?.updatedAt ?? 0);
		const messageCount = fact && (fact.sessionId || fact.messageCount > 0) ? fact.messageCount : entry.messageCount;
		return {
			key: keyOf(entry.id),
			project: entry.cwd || project,
			title: factTitle || entry.title,
			messageCount,
			modified: Math.max(entry.updatedAt, fact?.updatedAt ?? 0),
			...(edited > 0 ? { editedAt: edited } : {}),
			...(input.isPinned?.(entry.cwd, entry.sessionFile) ? { pinned: true } : {}),
			...(parent ? { parent, depth: entryParentId ? (entry.subagentDepth ?? 1) : 1 } : {}),
			...(Object.keys(badges).length > 0 ? { badges } : {}),
			address: entry.sessionFile,
			persisted: true,
		};
	});

	const source: SessionSource = { engine, list: () => records };
	const index = new SessionIndex({ sources: [source] });
	const residency = new ResidencyRegistry();

	const diskIds = new Set(input.entries.map((entry) => normId(entry.id)));

	for (const fact of input.facts) {
		const id = piSessionIdOfFact(fact);
		const key = keyOf(id);
		residency.open(key);
		if (!diskIds.has(normId(id))) {
			// 内存里有、盘上还没有（空白草稿 / 一次性子代理）→ 草稿行，`persisted: false`。
			// `ephemeral` 只认用户显式开的临时对话，不能拿「还没落盘」代替。
			const parent = factParentOf(fact);
			const badges = factBadgesOf(fact);
			index.upsertDraft({
				key,
				project: fact.cwd || project,
				title: fact.title,
				messageCount: fact.messageCount,
				modified: fact.updatedAt ?? 0,
				...(fact.updatedAt ? { editedAt: fact.updatedAt } : {}),
				...(parent ? { parent, depth: 1 } : {}),
				...(fact.sessionFile ? { address: fact.sessionFile } : {}),
				...(Object.keys(badges).length > 0 ? { badges } : {}),
				persisted: false,
				...(fact.isEphemeral ? { ephemeral: true } : {}),
			});
		}
	}

	const factById = new Map<string, ConversationFrameFact>();
	for (const fact of input.facts) factById.set(normId(piSessionIdOfFact(fact)), fact);

	emitSessionFrame(
		{
			send: (message) => {
				if (!input.transport.isClosed()) input.transport.send(message);
			},
		},
		{
			project,
			engine,
			index,
			residency,
			...(input.hasMore ? { hasMore: true } : {}),
			...(input.elsewhere !== undefined ? { elsewhere: [...input.elsewhere] } : {}),
			...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
			activity: (key) => {
				const fact = factById.get(normId(key.id));
				if (!fact) return {};
				return {
					...(fact.isStreaming ? { streaming: true } : {}),
					...(fact.completionPending ? { pending: true } : {}),
					// pi 的会话帧只知道「有没有提问」，不带题目原文 → 给空串占位（不是「没提问」）。
					...(fact.hasQuestion ? { question: "" } : {}),
				};
			},
		},
	);
}
