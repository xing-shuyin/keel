import type { UiMessage } from "./types";

export const COMPACTION_PREVIEW_TURNS_DEFAULT = 0;
export const COMPACTION_PREVIEW_TURNS_MAX = 100;

/** 与设置面板一致的宽松归一化：空值/非法值回落 0，整数截断并限制在 0–100。 */
export function normalizeCompactionPreviewTurns(value: unknown): number {
	if (value === null || value === undefined || value === "") return COMPACTION_PREVIEW_TURNS_DEFAULT;
	const n = Math.floor(Number(value));
	if (!Number.isFinite(n)) return COMPACTION_PREVIEW_TURNS_DEFAULT;
	return Math.min(COMPACTION_PREVIEW_TURNS_MAX, Math.max(0, n));
}

/**
 * 取折叠历史里最近 N 个完整用户轮次。
 * 一轮从 user 消息开始，包含其后所有 assistant/toolResult/custom 消息，直到下一个 user。
 */
export function selectCompactionPreviewMessages(
	messages: readonly UiMessage[],
	turns: number,
	excludedIds: ReadonlySet<string> = new Set(),
): UiMessage[] {
	const count = normalizeCompactionPreviewTurns(turns);
	if (count === 0) return [];

	const userIndices: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		if (messages[i].role === "user") userIndices.push(i);
	}
	if (userIndices.length === 0) return [];

	const start = userIndices[Math.max(0, userIndices.length - count)];
	return messages.slice(start).filter((message) => !excludedIds.has(message.id));
}

/**
 * 把只读预览插到压缩卡片正下方；卡片不在当前可见窗口时不插入，避免预览脱离上下文。
 */
export function insertCompactionPreviewMessages(
	visibleMessages: readonly UiMessage[],
	previewMessages: readonly UiMessage[],
	compactionId: string,
): readonly UiMessage[] {
	if (previewMessages.length === 0) return visibleMessages;
	const compactionIndex = visibleMessages.findIndex((message) => message.id === compactionId);
	if (compactionIndex < 0) return visibleMessages;

	return [
		...visibleMessages.slice(0, compactionIndex + 1),
		...previewMessages,
		...visibleMessages.slice(compactionIndex + 1),
	];
}
