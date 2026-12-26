/**
 * 会话行出帧（`SessionFrame`）：把 (目录条目 × 驻留 × 血缘 × 运行态) 合成 `SessionRow[]`，一帧发出。
 *
 * 设计稿 §2.4：这是**唯一**出帧点。P0 阶段以**影子帧**（`session_rows` + `shadow: true`）与旧的
 * `conversations` + `sessions` 并行发出，前端不消费，只用于新旧投影比对（`session-frame-shadow.test.ts`）。
 */
import type { ElsewhereRunning, EngineId, ServerMessage } from "../shared/protocol.js";
import type { SessionActivity, SessionKey, SessionLineage, SessionRow } from "../shared/session.js";
import { sameSessionKey, sessionKeyId, sessionKeyOf } from "../shared/session.js";
import { normalizePathKey } from "./client-state.js";
import type { LineageIndex } from "./lineage.js";
import type { ResidencyRegistry } from "./residency.js";
import type { SessionIndex, SessionRecord } from "./session-index.js";

const UUID_FILE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export interface SessionFrameInput {
	project: string;
	/** 本帧所属引擎：用于只把同一引擎的 `elsewhere` 条目合进本帧，避免多引擎重复。 */
	engine?: EngineId;
	index: SessionIndex;
	residency: ResidencyRegistry;
	/** 血缘边表；缺省 = 用 `index.lineage()`（目录条目 `parent` 反查，单一推导点）。 */
	lineage?: LineageIndex;
	/** 运行态叠加（引擎提供）；缺省 = 空闲。 */
	activity?: (key: SessionKey) => SessionActivity | undefined;
	/** 显示名解析（与既有 `resolveUniversalSessionDisplayName` 同口径）；缺省回落 `title`。 */
	displayName?: (record: SessionRecord) => string | undefined;
	/** 一帧最多带多少条顶层非活动历史行（活动行与子代理家族豁免截断）；缺省 = 不截断。 */
	limit?: number;
	/** 还有没发出来的行（被 `limit` 截过）：与旧 `sessions` 帧的 `hasMore` 同一口径。 */
	hasMore?: boolean;
	/** 跨端运行列表（别的客户端 / 离线席位正在跑的对话）。 */
	elsewhere?: readonly ElsewhereRunning[];
	/** 触发本次扫描的 `list_sessions.requestId`（仅扫描回执帧带，自动补推不带）。 */
	requestId?: string;
}

const DEFAULT_DISPLAY_NAME = "新对话";

function lineageOf(lineage: LineageIndex | undefined, key: SessionKey): SessionLineage | undefined {
	if (!lineage) return undefined;
	const parent = lineage.parentOf(key);
	const childCount = lineage.childCount(key);
	if (!parent && childCount === 0) return undefined;
	return {
		...(parent ? { parent } : {}),
		depth: lineage.depthOf(key),
		childCount,
	};
}

/** 正在运行 / 跨端持有 / 有待处理事项的行：limit 只截非活动历史行，不截活动行。 */
function isActiveSessionRow(row: SessionRow): boolean {
	return (
		row.activity.elsewhere !== undefined ||
		Boolean(row.activity.streaming || row.activity.pending || row.activity.question !== undefined)
	);
}

export function buildSessionRows(input: SessionFrameInput): SessionRow[] {
	// 先在完整目录上合并 elsewhere 与本地行、挂父子，再应用 limit；先 slice 会让 limit 外的活动会话被误造合成行。
	const records = input.index.list(input.project);
	const lineageIndex = input.lineage ?? input.index.lineage();
	const rows: SessionRow[] = records.map((record) => {
		const activity = input.activity?.(record.key) ?? {};
		const lineage = lineageOf(lineageIndex, record.key);
		const badges = record.badges;
		return {
			key: record.key,
			project: record.project || input.project,
			title: record.title,
			displayName: input.displayName?.(record) ?? (record.title.trim() || DEFAULT_DISPLAY_NAME),
			firstMessage: record.firstMessage ?? "",
			messageCount: record.messageCount,
			modified: record.modified,
			...(record.editedAt !== undefined ? { editedAt: record.editedAt } : {}),
			pinned: Boolean(record.pinned),
			...(record.address ? { address: record.address } : {}),
			persisted: record.persisted,
			...(record.ephemeral ? { ephemeral: true } : {}),
			resident: input.residency.has(record.key),
			activity: { ...activity },
			...(lineage ? { lineage } : {}),
			...(badges ? { badges } : {}),
		};
	});

	if (input.elsewhere && input.elsewhere.length > 0) {
		mergeElsewhere(input, rows);
	}

	if (input.limit === undefined || input.limit < 0) return rows;
	if (input.limit === 0) return [];
	const windowed: SessionRow[] = [];
	let kept = 0;
	for (const row of rows) {
		// 分页只截顶层非活动会话：活动行与子代理家族不参与分页配额。
		if (isActiveSessionRow(row) || row.lineage?.parent) {
			windowed.push(row);
		} else if (kept < input.limit) {
			windowed.push(row);
			kept++;
		}
	}
	return windowed;
}

function mergeElsewhere(input: SessionFrameInput, rows: SessionRow[]): void {
	const targetProjectKey = normalizePathKey(input.project);
	const byAddress = new Map<string, SessionRow>();
	const byId = new Map<string, SessionRow>();
	for (const row of rows) {
		byId.set(row.key.id.toLowerCase(), row);
		if (row.address) byAddress.set(normalizePathKey(row.address), row);
	}
	// 跨端句柄索引：engine + owner + convId → 行，供跨端子代理父行解析用。
	const localHandleIndex = new Map<string, SessionRow>();

	const elsewheres = input.elsewhere ?? [];
	const rowByElsewhere = new Map<ElsewhereRunning, SessionRow>();
	const dedupElsewhere = new Map<string, SessionRow>();

	for (const w of elsewheres) {
		if (!w.cwd || normalizePathKey(w.cwd) !== targetProjectKey) continue;
		const wEngine = w.engine ?? "pi";
		if (input.engine && wEngine !== input.engine) continue;

		const fileKey = w.sessionFile ? normalizePathKey(w.sessionFile) : undefined;
		const fileSid = w.sessionFile ? w.sessionFile.match(UUID_FILE)?.[1]?.toLowerCase() : undefined;
		// 合并只认精确身份：归一化 sessionFile/address 相同，或 sessionId（及文件 uuid）等于本地 key.id；
		// 通用引擎（convId 全局唯一）可再按 convId 命中。禁止按标题合并 elsewhere 与本地不同会话，
		// 也禁止把 pi 的持有方局部句柄（c-N）当身份跨端匹配。
		const matched =
			(fileKey ? byAddress.get(fileKey) : undefined) ??
			(fileSid ? byId.get(fileSid) : undefined) ??
			(w.sessionId ? byId.get(w.sessionId.toLowerCase()) : undefined) ??
			(w.convId && (w.independent || wEngine !== "pi") ? byId.get(w.convId.toLowerCase()) : undefined);

		if (matched) {
			matched.activity = {
				...matched.activity,
				...(w.isStreaming ? { streaming: true } : {}),
				...(w.hasQuestion ? { question: matched.activity.question ?? w.questionTitle ?? "" } : {}),
				...(w.owner ? { elsewhere: w.owner } : {}),
				...(w.ownerOffline ? { elsewhereOffline: true } : {}),
			};
			if (w.channel && !matched.badges?.channel) {
				matched.badges = { ...matched.badges, channel: w.channel };
			}
			if (w.convId) {
				localHandleIndex.set(`${wEngine}\0${w.owner ?? ""}\0${w.convId}`.toLowerCase(), matched);
			}
			rowByElsewhere.set(w, matched);
			continue;
		}

		// 纯跨端行之间只按精确句柄（owner, convId）或 sessionId 去重，绝不与本地行按标题合并。
		const dedupKey = w.sessionId
			? `sid:${w.sessionId.toLowerCase()}`
			: w.convId
				? `conv:${wEngine}:${w.owner ?? ""}:${w.convId}`
				: fileKey
					? `file:${fileKey}`
					: undefined;
		const prior = dedupKey ? dedupElsewhere.get(dedupKey) : undefined;
		if (prior) {
			rowByElsewhere.set(w, prior);
			continue;
		}

		const stableId =
			w.sessionId ||
			(fileKey ? fileKey : undefined) ||
			(w.owner && w.convId
				? `elsewhere:${w.owner}:${w.convId}`
				: `elsewhere:${targetProjectKey}:${w.title}:${w.isSubagent ? (w.parentSessionKey?.id ?? w.parentId ?? "") : ""}`);

		const row: SessionRow = {
			key: sessionKeyOf(wEngine, stableId),
			project: w.cwd,
			title: w.title,
			displayName: w.title.trim() || DEFAULT_DISPLAY_NAME,
			firstMessage: "",
			messageCount: 0,
			modified: 0,
			pinned: false,
			persisted: Boolean(w.sessionFile),
			resident: false,
			activity: {
				...(w.isStreaming ? { streaming: true } : {}),
				...(w.hasQuestion ? { question: w.questionTitle ?? "" } : {}),
				...(w.owner ? { elsewhere: w.owner } : {}),
				...(w.ownerOffline ? { elsewhereOffline: true } : {}),
			},
			...(w.sessionFile ? { address: w.sessionFile } : {}),
			...(w.channel ? { badges: { channel: w.channel } } : {}),
		};
		if (dedupKey) dedupElsewhere.set(dedupKey, row);
		if (w.convId) {
			localHandleIndex.set(`${wEngine}\0${w.owner ?? ""}\0${w.convId}`.toLowerCase(), row);
		}
		rows.push(row);
		rowByElsewhere.set(w, row);
	}

	// 统一解析跨端子代理父行：优先 parentSessionKey（按行 key 比较），再回落同持有方局部 parentId。
	const childCounts = new Map<string, number>();
	for (const [w, row] of rowByElsewhere) {
		if (!w.parentSessionKey && !w.parentId) continue;
		let parentRow: SessionRow | undefined;
		if (w.parentSessionKey) {
			parentRow = rows.find((r) => sameSessionKey(r.key, w.parentSessionKey));
		}
		if (!parentRow && w.parentId) {
			parentRow = localHandleIndex.get(`${w.engine ?? "pi"}\0${w.owner ?? ""}\0${w.parentId}`.toLowerCase());
			if (!parentRow) parentRow = byId.get(w.parentId.toLowerCase());
		}
		if (parentRow && parentRow !== row) {
			row.lineage = {
				parent: parentRow.key,
				depth: 1 + (parentRow.lineage?.depth ?? 0),
				childCount: row.lineage?.childCount ?? 0,
			};
		} else if (row.lineage?.parent && !rows.some((r) => sameSessionKey(r.key, row.lineage?.parent))) {
			// 父 key 不在当前结果集：降级为顶层行，保留子行，绝不因 presentKeys 不含父 key 丢行。
			const { parent: _unreachable, ...rest } = row.lineage;
			row.lineage = { ...rest, depth: 0 };
		}
	}
	for (const r of rows) {
		const pid = r.lineage?.parent?.id;
		if (pid && rows.some((p) => p.key.id === pid)) childCounts.set(pid, (childCounts.get(pid) ?? 0) + 1);
	}
	for (const r of rows) {
		const extra = childCounts.get(r.key.id) ?? 0;
		if (extra > (r.lineage?.childCount ?? 0)) {
			r.lineage = { ...(r.lineage ?? { depth: 0 }), childCount: extra };
		}
	}
}

/** 出一帧 `session_rows`。 */
export function emitSessionFrame(host: { send(message: ServerMessage): void }, input: SessionFrameInput): SessionRow[] {
	const rows = buildSessionRows(input);
	host.send({
		type: "session_rows",
		project: input.project,
		rows,
		...(input.hasMore ? { hasMore: true } : {}),
		...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
	});
	return rows;
}
