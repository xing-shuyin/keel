import type { UiMessage } from "./types";

/**
 * 判断「新出现的压缩摘要」是不是**刚发生的**压缩（#1306）。
 *
 * 以前只比对「这个摘要 id 之前见过没有」：往前翻历史时补进来的**旧**压缩摘要也被当成
 * 新压缩，于是自动 `scrollIntoView({ block: "start" })` 跳到它，用户正在读的位置直接丢掉
 * （实测跳了 10,222 px，scrollTop 归零）。这里把「补历史」和「新压缩」分开。
 */
export interface CompactionSeenState {
	conversationId: string;
	ids: Set<string>;
	firstId?: string;
}

export interface FreshCompactionInput {
	seen: ReadonlySet<string>;
	messages: readonly Pick<UiMessage, "id" | "role">[];
	/** 这次消息变化是不是「往前补了历史」（首条消息 id 变了）。 */
	prepended: boolean;
}

/** 尾部多少条之内出现的压缩摘要才算「刚发生」。 */
const FRESH_TAIL_WINDOW = 3;

export function detectFreshCompactionId(input: FreshCompactionInput): string | null {
	const { seen, messages, prepended } = input;
	const fresh: number[] = [];
	for (let i = 0; i < messages.length; i += 1) {
		const m = messages[i]!;
		if (m.role === "compactionSummary" && !seen.has(m.id)) fresh.push(i);
	}
	if (fresh.length === 0) return null;
	// 往前补历史带来的旧摘要：只登记、不跳转
	if (prepended) return null;
	const last = fresh[fresh.length - 1]!;
	// 新压缩只会出现在尾部；老摘要被历史补齐插到前面时不能当新压缩
	if (last < messages.length - FRESH_TAIL_WINDOW) return null;
	return messages[last]!.id;
}

/** 首条消息 id 变了 = 往前补了历史。 */
export function isPrependedUpdate(prevFirstId: string | undefined, messages: readonly { id: string }[]): boolean {
	if (prevFirstId === undefined) return false;
	const first = messages[0]?.id;
	return first !== undefined && first !== prevFirstId;
}
