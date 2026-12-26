/**
 * 通用引擎的**会话行**（P0/P3）：用 `SessionIndex` / `ResidencyRegistry` / `SessionFrame`
 * 把同一批会话投影成 `SessionRow[]`，作为 `session_rows` 帧发出。
 *
 * 目录条目的映射函数（`universalConversationRecord` / `crossProjectSubagentConversations`）
 * 同时给跨引擎的 `SessionDirectory` 复用：盘上→目录条目只有这一份口径。
 */
import type { EngineId } from "../../shared/protocol.js";
import { normalizePathKey } from "../client-state.js";
import { type SessionKey, isDefaultConversationTitle, sessionKeyOf } from "../../shared/session.js";
import { lastUserMessageAt } from "../core/runtime/domains/history/edited-at.js";
import { ResidencyRegistry } from "../residency.js";
import { emitSessionFrame } from "../session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "../session-index.js";
import { setUniversalSessionListLimit, type SessionListHost } from "./session-list.js";
import type { UniversalConversation } from "./universal-types.js";

function firstUserText(conv: UniversalConversation): string {
	for (const message of conv.messages) {
		if (message.role !== "user") continue;
		for (const block of message.content) {
			if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
				return (block as { text: string }).text;
			}
		}
	}
	return "";
}

/** 通用引擎对话是否还有排队输入（侧栏行的「运行」脉冲单源判据）。 */
export function isPendingUniversalTurn(turn?: {
	steeringQueue?: readonly unknown[];
	followUpQueue?: readonly unknown[];
}): boolean {
	return Boolean(turn && ((turn.steeringQueue?.length ?? 0) > 0 || (turn.followUpQueue?.length ?? 0) > 0));
}

/** 盘上通用引擎会话是否值得进历史列表（有消息 / 置顶 / 已命名，且非一次性子代理）；空白「新对话」不落历史。 */
export function hasUniversalHistoryRow(conv: UniversalConversation): boolean {
	if (conv.isSubagent && conv.isEphemeral) return false;
	const messageCount = conv.messageCount ?? conv.messages.length;
	return messageCount > 0 || Boolean(conv.pinned) || !isDefaultConversationTitle(conv.title);
}

/** 一条通用引擎会话 → 目录条目（会话行与跨引擎目录共用这一份映射）。 */
export function universalConversationRecord(
	engine: EngineId,
	project: string,
	conv: UniversalConversation,
	persisted: boolean,
	projectOverride?: string,
	parentEngine?: EngineId,
): SessionRecord {
	const keyOf = (id: string): SessionKey => sessionKeyOf(engine, id);
	const editedAt = conv.editedAt ?? lastUserMessageAt(conv.messages);
	const parentId = conv.subagentParentId;
	const resolvedParentEngine =
		parentEngine ?? (/^(uconv-|subconv-)/i.test(parentId ?? "") ? engine : ("pi" as EngineId));
	return {
		key: keyOf(conv.id),
		project: projectOverride ?? conv.cwd ?? project,
		title: conv.title,
		firstMessage: conv.firstMessage || firstUserText(conv) || conv.title,
		messageCount: conv.messageCount ?? conv.messages.length,
		modified: conv.updatedAt,
		...(editedAt ? { editedAt } : {}),
		pinned: Boolean(conv.pinned),
		...(parentId ? { parent: sessionKeyOf(resolvedParentEngine, parentId), depth: 1 } : {}),
		...(conv.subagentType || conv.subagentError || conv.subagentReadOnly
			? {
					badges: {
						...(conv.subagentType ? { agentPreset: conv.subagentType } : {}),
						...(conv.subagentError ? { error: conv.subagentError } : {}),
						...(conv.subagentReadOnly ? { readOnly: true } : {}),
					},
				}
			: {}),
		persisted,
		// 临时标记只描述「用户显式开的临时草稿」，与「还没落盘」不是同一件事。
		...(!persisted && conv.isEphemeral && !conv.isSubagent ? { ephemeral: true } : {}),
	};
}

/**
 * 跨引擎子代理（父是 pi 会话、cwd 在别的项目）：不在本席位当前 cwd 的列表里，也要带进本项目
 * （行归到父行所在项目），否则左栏整条消失。只捞「父不在通用引擎里」的（跨引擎）；
 * 通用引擎原生子会话归它自己项目管。
 */
export function crossProjectSubagentConversations(
	project: string,
	load: (cwd: string) => UniversalConversation[],
	listAcrossProjects?: () => UniversalConversation[],
): UniversalConversation[] {
	const out: UniversalConversation[] = [];
	try {
		const have = new Set(load(project).map((conv) => conv.id));
		for (const extra of listAcrossProjects?.() ?? []) {
			if (have.has(extra.id)) continue;
			if (!extra.isSubagent || !extra.subagentParentId) continue;
			if (/^(uconv-|subconv-)/.test(String(extra.subagentParentId))) continue;
			out.push(extra);
			have.add(extra.id);
		}
	} catch {}
	return out;
}

/**
 * 把通用引擎的一批会话投影成会话行并发出去。
 * `options.project` 缺省 = 当前工作区；侧栏展开别的项目时按目标项目出帧（与旧 `sessions` 帧同一个目标）。
 */
export function emitUniversalShadowSessionRows(
	host: SessionListHost,
	engine: EngineId,
	options: { project?: string; hasMore?: boolean } = {},
): void {
	const project = options.project ?? host.cwd();
	const projectKey = normalizePathKey(project);
	const keyOf = (id: string): SessionKey => sessionKeyOf(engine, id);
	const toRecord = (
		conv: UniversalConversation,
		persisted: boolean,
		projectOverride?: string,
		parentEngine?: EngineId,
	): SessionRecord => universalConversationRecord(engine, project, conv, persisted, projectOverride, parentEngine);

	// 一次扫描，两个用途（目录条目 + 血缘分母）：别为了会话行把项目目录读两遍。
	let snapshot: UniversalConversation[] | undefined;
	const memoryConvs = host.conversations();
	const load = (targetCwd: string): UniversalConversation[] => {
		const raw =
			normalizePathKey(targetCwd) === projectKey
				? (snapshot ??= host.listConversations(targetCwd))
				: host.listConversations(targetCwd);
		// 内存里的对话是同一批会话的实时真相：标题 / 条数 / 编辑时间 / 临时标记不能用盘上旧副本盖住。
		return raw.map((conv) => memoryConvs.get(conv.id) ?? conv).filter(hasUniversalHistoryRow);
	};

	const crossProjectExtras = crossProjectSubagentConversations(
		project,
		load,
		() => host.listSubagentConversationsAcrossProjects?.() ?? [],
	);

	const source: SessionSource = {
		engine,
		list: (targetCwd) =>
			normalizePathKey(targetCwd) === projectKey
				? [
						...load(targetCwd).map((conv) => toRecord(conv, true)),
						...crossProjectExtras.map((conv) => toRecord(conv, true, project, "pi")),
					]
				: load(targetCwd).map((conv) => toRecord(conv, true)),
	};
	const index = new SessionIndex({ sources: [source] });
	const residency = new ResidencyRegistry();

	const disk = load(project);
	const diskIds = new Set(disk.map((conv) => conv.id));
	for (const conv of host.conversations().values()) {
		// 通用引擎一个席位上可以同时开多个项目的会话：只认目标项目的那几条。
		if (normalizePathKey(conv.cwd ?? host.cwd()) !== projectKey) continue;
		residency.open(keyOf(conv.id));
		// 内存里有、盘上没有 → 草稿行（空白对话 / 一次性子代理），`persisted: false`。
		if (!diskIds.has(conv.id)) index.upsertDraft(toRecord(conv, false));
	}

	const questionByConversation = new Map(host.questions().map((question) => [question.conversationId, question]));
	const defaultTitle = host.lang() === "zh" ? "新对话" : "New chat";

	emitSessionFrame(host, {
		project,
		engine,
		index,
		residency,
		// 与旧 `sessions` 帧同一分页口径：一帧最多带列表条数（默认 200），别把上千行全推给客户端。
		limit: setUniversalSessionListLimit(host, project),
		...(options.hasMore ? { hasMore: true } : {}),
		elsewhere: host.elsewhere?.() ?? [],
		activity: (key) => {
			const conv = host.conversations().get(key.id);
			const question = questionByConversation.get(key.id);
			return {
				...(conv && host.isStreaming(conv) ? { streaming: true } : {}),
				...(conv && host.isPending?.(conv) ? { pending: true } : {}),
				...(question ? { question: question.questions[0]?.question ?? "", questionId: question.id } : {}),
			};
		},
		displayName: (record) => record.title.trim() || defaultTitle,
	});
}
