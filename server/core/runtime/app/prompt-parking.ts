import type { TransportPort } from "../contracts/ports.js";
import type { TurnInput } from "../contracts/session.js";
import { createQueuedEntry, type QueuedMessageEntry } from "../../../../shared/queue-utils.js";
import type { QueueKind } from "../kernel/conversation/index.js";

const MAX_PARKED = 64;

/**
 * 压缩暂存时的原始投递策略：
 * - notice：系统/子代理通知等旁述，回投用 steer 送达，绝不触发主动打断（abort）；
 * - queue：用户显式排队（followUp），回投绝不转 steer、绝不 abort；
 * - direct：用户立即发送，回投保留原有立即发送语义（含主动打断判断）。
 */
export type ParkedDeliveryPolicy = "notice" | "queue" | "direct";

export interface ParkedPrompt {
	input: TurnInput;
	policy: ParkedDeliveryPolicy;
	/** 在快照队列里稳定展示/撤回的条目 id（带 parked 标记，交付或撤回后移除）。 */
	id: string;
	/** 关联的会话队列投影条目（policy === "notice" 不展示到用户队列）。 */
	entry?: QueuedMessageEntry;
	kind?: QueueKind;
}

export class PromptParking {
	private readonly queues = new Map<string, ParkedPrompt[]>();
	/** 会话 id → 当前挂载了队列投影的 Conversation（由 TurnSubmission 在绑定会话时注入同步回调）。 */
	private readonly onChanged = new Map<string, () => void>();

	setChangeListener(conversationId: string, listener: (() => void) | undefined): void {
		if (listener) this.onChanged.set(conversationId, listener);
		else this.onChanged.delete(conversationId);
	}

	private emitChanged(conversationId: string): void {
		this.onChanged.get(conversationId)?.();
	}

	/** 同步到 `Conversation` 的暂存队列投影（所有读者无需知道 PromptParking 就能在快照里看到暂存项）。 */
	syncToConversation(
		conversationId: string,
		apply: (items: { kind: QueueKind; entry: QueuedMessageEntry }[]) => void,
	): void {
		const items = (this.queues.get(conversationId) ?? [])
			.filter((item) => item.entry && item.kind)
			.map((item) => ({ kind: item.kind!, entry: item.entry! }));
		apply(items);
	}

	park(
		conversationId: string,
		input: TurnInput,
		transport: TransportPort,
		policy: ParkedDeliveryPolicy = "notice",
	): ParkedPrompt | undefined {
		const queue = this.queues.get(conversationId) ?? [];
		// 同一 clientId 已经在暂存里：幂等去重，只重发回执，不再排第二条（#1305）。
		if (input.clientId) {
			const existing = queue.find((item) => item.input.clientId === input.clientId);
			if (existing) {
				transport.send({
					type: "prompt_queued",
					conversationId,
					text: input.visibleText ?? input.text,
					clientId: input.clientId,
				});
				return existing;
			}
		}
		if (queue.length >= MAX_PARKED) {
			transport.send({
				type: "notice",
				level: "warning",
				text: "对话待发消息积压过多，这条没有排队。",
				textEn: "Too many pending messages for this conversation; this one was not queued.",
			});
			return undefined;
		}
		const text = input.visibleText ?? input.text;
		const kind: QueueKind = policy === "direct" ? "steer" : "followUp";
		const entry =
			policy === "notice"
				? undefined
				: {
						...createQueuedEntry(text, {
							...(input.clientId ? { clientId: input.clientId } : {}),
							...(input.queuedImages?.length ? { images: input.queuedImages } : {}),
							...(input.attachments?.length ? { attachments: input.attachments } : {}),
						}),
						parked: true as const,
					};
		const parked: ParkedPrompt = {
			input: {
				...input,
				...(input.images?.length ? { images: [...input.images] } : {}),
				...(input.queuedImages?.length ? { queuedImages: [...input.queuedImages] } : {}),
				...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
			},
			policy,
			id: entry?.id ?? `pk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
			...(entry ? { entry } : {}),
			...(policy === "notice" ? {} : { kind }),
		};
		this.queues.set(conversationId, [...queue, parked]);
		this.emitChanged(conversationId);

		transport.send({
			type: "prompt_queued",
			conversationId,
			text: input.visibleText ?? input.text,
			...(input.clientId ? { clientId: input.clientId } : {}),
		});
		transport.send({
			type: "notice",
			level: "info",
			text: "上下文压缩进行中：消息已排队，压缩结束后会自动发送。",
			textEn: "Context compaction in progress: message queued and will be sent when it finishes.",
		});
		return parked;
	}

	/** 无损撤回暂存项：只删目标那一条（不影响其他暂存项，也不触发 SDK 队列重建）。 */
	remove(conversationId: string, query: { id?: string; clientId?: string }): ParkedPrompt | undefined {
		const queue = this.queues.get(conversationId) ?? [];
		if (queue.length === 0) return undefined;
		const index = query.id
			? queue.findIndex((item) => item.id === query.id || item.entry?.id === query.id)
			: query.clientId
				? queue.findIndex((item) => item.input.clientId === query.clientId)
				: -1;
		if (index < 0) return undefined;
		const [removed] = queue.splice(index, 1);
		if (queue.length === 0) this.queues.delete(conversationId);
		this.emitChanged(conversationId);
		return removed;
	}

	/** 按 FIFO 顺序每次取一条（保留各自投递策略），不跨策略合并文本与 clientId。 */
	takeNext(conversationId: string): ParkedPrompt | undefined {
		const queue = this.queues.get(conversationId);
		if (!queue?.length) return undefined;
		const head = queue.shift()!;
		if (queue.length === 0) this.queues.delete(conversationId);
		else this.queues.set(conversationId, queue);
		this.emitChanged(conversationId);
		return head;
	}

	drainBatch(conversationId: string): ParkedPrompt[] {
		const queue = this.queues.get(conversationId) ?? [];
		this.queues.delete(conversationId);
		this.emitChanged(conversationId);
		return queue;
	}

	requeueFront(conversationId: string, items: readonly ParkedPrompt[]): void {
		if (items.length === 0) return;
		this.queues.set(conversationId, [...items, ...(this.queues.get(conversationId) ?? [])]);
		this.emitChanged(conversationId);
	}

	has(conversationId: string): boolean {
		return (this.queues.get(conversationId)?.length ?? 0) > 0;
	}

	/** 尚在暂存中的条目 id 集合（从暂存到 SDK 受理之间在途投递的不算，避免重投重复执行）。 */
	contains(conversationId: string, id: string): boolean {
		return (this.queues.get(conversationId) ?? []).some((item) => item.id === id);
	}
}

export { isCompactionRejection } from "../domains/turns/gate.js";
