import type { AttachmentsPort } from "../contracts/attachments.js";
import type { TurnInput, TurnPromptDisposition, TurnSubmitVerdict } from "../contracts/session.js";
import type { TransportPort } from "../contracts/ports.js";
import type { Conversation, ConversationRegistry, QueueKind } from "../kernel/conversation/index.js";
import type { TurnRunner } from "../domains/turns/index.js";
import type { QueuedMessageEntry } from "../../../../shared/queue-utils.js";
import { PromptIdempotencyGate } from "../../../../shared/prompt-idempotency.js";
import { splitQuotedPrompt } from "../../../../shared/text-quote.js";
import { applyPromptAutoTitle } from "./host-frames.js";
import { isCompactionRejection, PromptParking, type ParkedDeliveryPolicy } from "./prompt-parking.js";
import { noteCompactionExternalInput } from "./session-compaction.js";
import { TurnGatedError, turnGateOf } from "../domains/turns/index.js";
import type { SessionRegistry } from "./session-registry.js";

interface QueueDispositionRecorder {
	onDisposition(disposition: TurnPromptDisposition): void;
	clearPending(): void;
}

function createQueueDispositionRecorder(
	conv: Conversation,
	kind: QueueKind,
	turn: TurnInput,
	changed: () => void,
): QueueDispositionRecorder {
	const entryOpts = {
		...(turn.clientId ? { clientId: turn.clientId } : {}),
		...(turn.queuedImages?.length ? { images: turn.queuedImages } : {}),
		...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
	};
	const pendingToken = conv.queues.registerPending(kind, turn.text, entryOpts);
	let queued: { id: string } | undefined;
	const clearPending = (): void => {
		conv.queues.discardPending(pendingToken);
		if (!queued) return;
		conv.queues.remove(kind, { id: queued.id });
		queued = undefined;
	};
	return {
		onDisposition(disposition) {
			if (disposition === "queued") {
				queued = conv.queues.confirmQueued(kind, turn.text, entryOpts, pendingToken);
			} else {
				clearPending();
			}
			changed();
		},
		clearPending,
	};
}

export interface TurnSubmissionOptions {
	registry: ConversationRegistry<Conversation>;
	sessions?: SessionRegistry;
	turns: TurnRunner;
	publisher: { request(): void };
	transport: TransportPort;
	attachments?: () => AttachmentsPort | undefined;
	turnInFlight: Set<string>;
	isDisposed(): boolean;
	pushConversations(): void;
	createConversation(): Conversation;
	flushConversation(conv: Conversation): void;
	onTurnError?(conversationId: string, error: unknown): void;
	/** 所有打开会话的暂存状态发生变化时通知（例如批量清理暂存后刷新其他运行时）。 */
	requestPublish?: (conv: Conversation) => void;
}

export class TurnSubmission {
	private readonly parking = new PromptParking();
	private readonly interrupting = new Set<string>();
	private readonly idempotency = new PromptIdempotencyGate();
	private readonly draining = new Map<string, Promise<boolean>>();
	/** 暂存项正在回投到 SDK 的在途标记（parked.id → 完成 Promise），撤回在途项时先取消再确认未交付。 */
	private readonly inFlightParked = new Map<string, { cancelled: boolean; done: Promise<void> }>();
	private readonly rewriteTails = new Map<string, Promise<void>>();
	/** 正在重建队列期间收到的新排队项：重建结束后再统一排空，不丢也不重。 */
	private readonly rewriteParkingHold = new Set<string>();
	private readonly deferredRemovals = new Map<string, { kind: QueueKind; text: string; id?: string }[]>();

	constructor(private readonly options: TurnSubmissionOptions) {}

	private syncParkedView(conv: Conversation): void {
		this.parking.syncToConversation(conv.id, (items) => conv.setParkedQueueEntries(items));
		this.options.publisher.request();
	}

	/** 确保某会话的暂存变更会同步到它的快照队列投影（外部按 conv.id 调用时也能直接看到）。 */
	bindParkingView(conv: Conversation): void {
		this.syncParkedView(conv);
		this.parking.setChangeListener(conv.id, () => this.syncParkedView(conv));
	}

	private parkInput(conv: Conversation, turn: TurnInput, policy: ParkedDeliveryPolicy): ParkedEntryOrNull {
		this.bindParkingView(conv);
		noteCompactionExternalInput(conv);
		const parked = this.parking.park(conv.id, turn, this.options.transport, policy);
		return parked ?? null;
	}

	async submit(input: string | TurnInput, queue?: boolean, target?: Conversation): Promise<TurnSubmitVerdict> {
		return this.submitWithPolicy(input, queue === true ? "queue" : "direct", target);
	}

	private async submitWithPolicy(
		input: string | TurnInput,
		policy: ParkedDeliveryPolicy,
		target?: Conversation,
	): Promise<TurnSubmitVerdict> {
		const queue = policy === "queue";
		if (this.options.isDisposed()) return { ok: false, error: "core: client runtime is disposed" };
		const turn = typeof input === "string" ? { text: input, visibleText: input } : input;
		const conv = target ?? this.options.registry.activeConv() ?? this.options.createConversation();
		this.bindParkingView(conv);
		if (turnGateOf(conv) === "compacting" || this.rewriteParkingHold.has(conv.id)) {
			// 压缩期间（或普通队列重建尚未完成时）收到的输入压后再投：它已经算「接管了方向」，
			// 收尾时不再自动续接旧 checkpoint。
			return this.parkInput(conv, turn, policy)
				? { ok: true }
				: { ok: false, error: "prompt parking capacity exceeded" };
		}
		if (policy !== "notice" && !this.idempotency.claim(conv.id, turn.clientId)) {
			// 幂等键已被占用：只有该 clientId 确实已经交付（在 SDK 队列 / 已落消息）时才当成功；
			// 若它其实还在暂存层里（上一轮失败放回暂存但键没释放，防御分支），先保证它会被排空。
			if (this.parking.has(conv.id)) void this.drainParked(conv.id);
			return { ok: true };
		}
		this.options.turnInFlight.add(conv.id);
		applyPromptAutoTitle(conv, turn.visibleText ?? turn.text);
		this.options.pushConversations();
		const kind: QueueKind = queue ? "followUp" : "steer";
		let recorder: QueueDispositionRecorder | undefined;
		try {
			const sessions = this.options.sessions;
			if (!sessions) throw new Error("core: session registry is not wired");
			const opened = await sessions.ensure(conv);
			if (turnGateOf(conv) === "compacting") throw new TurnGatedError(conv.id, conv.compaction?.reason ?? "manual");
			const shouldHybridAbort =
				policy === "direct" &&
				conv.phase === "running" &&
				conv.queues.total() === 0 &&
				!this.options.turns.hasActiveTool(conv.id) &&
				!this.interrupting.has(conv.id) &&
				typeof opened.session.abort === "function";
			if (shouldHybridAbort) {
				this.interrupting.add(conv.id);
				try {
					await opened.session.abort!();
					await this.options.turns.whenIdle(conv.id);
				} finally {
					this.interrupting.delete(conv.id);
				}
			}
			if (turnGateOf(conv) === "compacting") throw new TurnGatedError(conv.id, conv.compaction?.reason ?? "manual");
			recorder = createQueueDispositionRecorder(conv, kind, turn, () => {
				this.options.pushConversations();
				this.request();
			});
			await this.options.turns.start(conv, opened.session, turn, {
				deliverAs: kind,
				onDisposition: recorder.onDisposition,
			});
			return { ok: true };
		} catch (error) {
			recorder?.clearPending();
			if (isCompactionRejection(error) || error instanceof TurnGatedError) {
				// 门内拒收：放回暂存并释放幂等键，后续压缩结束仍能凭同一 clientId 回投（#1305）。
				this.idempotency.release(conv.id, turn.clientId);
				const parkedOk = this.parkInput(conv, turn, policy);
				return parkedOk ? { ok: true } : { ok: false, error: "prompt parking capacity exceeded" };
			}
			// 普通失败（ensure 失败 / 引擎拒收等）：这条输入**没有交付**，必须释放幂等键，
			// 否则重试同一 clientId 会直接走「重复占位」返回 ok:true 而静默丢单（#1305）。
			this.idempotency.release(conv.id, turn.clientId);
			if (this.options.onTurnError) this.options.onTurnError(conv.id, error);
			else console.error("[core] turn failed:", error);
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		} finally {
			this.options.turnInFlight.delete(conv.id);
			this.options.flushConversation(conv);
		}
	}

	/** 取走本次压缩期攒下的输入并重投；返回是否真的排空了一条（调用方据此决定要不要自动续接）。 */
	async drainParked(conversationId: string): Promise<boolean> {
		const inflight = this.draining.get(conversationId);
		if (inflight) {
			// 合并到进行中的排空，并标记「结束后还要再扫一遍」：在第一次排空取批期间新 park 的消息
			// 不能因为撞上同一个 inflight promise 而永远留在暂存里（#1305 重叠滞留）。
			this.drainAgain.add(conversationId);
			return inflight;
		}
		const running = this.drainParkedLoop(conversationId);
		this.draining.set(conversationId, running);
		try {
			return await running;
		} finally {
			if (this.draining.get(conversationId) === running) this.draining.delete(conversationId);
		}
	}

	private readonly drainAgain = new Set<string>();

	private async drainParkedLoop(conversationId: string): Promise<boolean> {
		let anyDelivered = false;
		do {
			this.drainAgain.delete(conversationId);
			await this.applyDeferredRemovals(conversationId);
			const delivered = await this.drainParkedOnce(conversationId);
			anyDelivered = anyDelivered || delivered;
			// 若排空途中门又关了（新一轮压缩），或没有在途交付，停止自旋等下一次 drain 事件。
		} while (this.drainAgain.has(conversationId) && this.parking.has(conversationId));
		return anyDelivered;
	}

	private async applyDeferredRemovals(conversationId: string): Promise<void> {
		const pending = this.deferredRemovals.get(conversationId);
		if (!pending?.length) return;
		this.deferredRemovals.delete(conversationId);
		const conv = this.options.registry.get(conversationId);
		if (!conv || turnGateOf(conv) !== "open") {
			this.deferredRemovals.set(conversationId, pending);
			return;
		}
		for (const item of pending) {
			try {
				await this.removeQueued(item.kind, item.text, undefined, item.id, conversationId);
			} catch {}
		}
	}

	private async drainParkedOnce(conversationId: string): Promise<boolean> {
		const conv = this.options.registry.get(conversationId);
		if (!conv) return false;
		this.bindParkingView(conv);
		if (turnGateOf(conv) !== "open" || this.options.isDisposed()) return false;
		const batch = this.parking.drainBatch(conversationId);
		if (batch.length === 0) return false;
		let delivered = false;
		for (let i = 0; i < batch.length; i++) {
			const parked = batch[i]!;
			const flight: { cancelled: boolean; done: Promise<void> } = { cancelled: false, done: Promise.resolve() };
			let settleFlight!: () => void;
			flight.done = new Promise<void>((resolve) => (settleFlight = resolve));
			this.inFlightParked.set(parked.id, flight);
			try {
				if (
					flight.cancelled ||
					turnGateOf(conv) !== "open" ||
					this.options.isDisposed() ||
					this.rewriteParkingHold.has(conversationId)
				) {
					if (!flight.cancelled) this.parking.requeueFront(conversationId, batch.slice(i));
					else this.parking.requeueFront(conversationId, batch.slice(i + 1));
					break;
				}
				const verdict = await this.submitWithPolicy(parked.input, parked.policy, conv);
				// 回投期间被用户撤回：若尚未交付则撤回成立；若已经交付（极短窗口），如实提示无法撤回。
				if (flight.cancelled) {
					this.parking.remove(conversationId, { id: parked.id });
					if (!verdict.ok) {
						// 未交付成功又遭撤回：不留在暂存，直接丢弃并释放幂等键。
						this.idempotency.release(conversationId, parked.input.clientId);
					}
					continue;
				}
				if (!verdict.ok) {
					// 未交付：把本条和剩余批次放回暂存并释放幂等键，允许后续重试（不静默丢单）。
					this.idempotency.release(conversationId, parked.input.clientId);
					this.parking.requeueFront(conversationId, batch.slice(i));
					break;
				}
				delivered = true;
			} finally {
				this.inFlightParked.delete(parked.id);
				settleFlight();
			}
		}
		return delivered;
	}

	park(conversationId: string, input: string | TurnInput, policy: ParkedDeliveryPolicy = "notice"): boolean {
		if (this.options.isDisposed()) return false;
		const conv = this.options.registry.get(conversationId);
		if (!conv || turnGateOf(conv) === "closed") return false;
		const turn = typeof input === "string" ? { text: input, visibleText: input } : input;
		return this.parkInput(conv, turn, policy) !== null;
	}

	async removeQueued(
		kind: QueueKind,
		text: string,
		index?: number,
		id?: string,
		conversationId?: string,
	): Promise<void> {
		const conv = conversationId ? this.options.registry.get(conversationId) : this.options.registry.activeConv();
		if (!conv) throw new Error("Queue conversation is no longer available");
		this.bindParkingView(conv);
		// 用「合并后的完整队列视图」定位目标条目（与前端展示的下标空间完全一致），
		// 再用条目 id 精确撤对应的暂存或 SDK 队列 —— 绝不拿视图下标直接索引暂存内部数组（#1305）。
		const viewEntries =
			kind === "steer"
				? conv.queues.view(conv.parkedQueueItems()).entries.steering
				: conv.queues.view(conv.parkedQueueItems()).entries.followUp;
		const list = conv.queues.entries(kind);
		const target =
			(id ? viewEntries.find((e) => e.id === id) : undefined) ??
			(typeof index === "number" &&
			Number.isInteger(index) &&
			index >= 0 &&
			index < viewEntries.length &&
			viewEntries[index]!.text === text
				? viewEntries[index]!
				: undefined) ??
			viewEntries.find((e) => e.text === text);
		if (!target) {
			this.options.transport.send({
				type: "notice",
				level: "info",
				text: "这条消息已经发出，无法撤回。",
				textEn: "This message has already been delivered and can no longer be withdrawn.",
			});
			this.request();
			return;
		}
		// 非暂存项且压缩门还关着：现在 clearQueue/重建必被 SDK 门拒，若直接动 conv.queues 会造成
		// 「界面没了 A、SDK 还留着 A、B 也丢了」。改为登记延迟撤回，等压缩结束、门开后先撤 A 再排空（#1305）。
		if (turnGateOf(conv) !== "open" && !target.parked) {
			const list = this.deferredRemovals.get(conv.id) ?? [];
			list.push({ kind, text: target.text, id: target.id });
			this.deferredRemovals.set(conv.id, list);
			this.options.transport.send({
				type: "notice",
				level: "info",
				text: "压缩进行中：这条排队消息将在压缩结束后撤回，不会发送。",
				textEn:
					"Compaction in progress: this queued message will be withdrawn when compaction finishes and will not be sent.",
			});
			this.request();
			return;
		}
		const parkedHit = this.parking.remove(conv.id, { id: target.id });
		if (parkedHit) {
			const flight = this.inFlightParked.get(parkedHit.id);
			if (flight) {
				flight.cancelled = true;
				await flight.done;
			}
			this.idempotency.release(conv.id, parkedHit.input.clientId);
			this.syncParkedView(conv);
			this.request();
			this.options.flushConversation(conv);
			return;
		}
		void list;
		const prev = this.rewriteTails.get(conv.id) ?? Promise.resolve();
		let releaseTail!: () => void;
		const tail = prev.then(() => new Promise<void>((resolve) => (releaseTail = resolve)));
		this.rewriteTails.set(conv.id, tail);
		await prev;
		try {
			const freshTarget = conv.queues.remove(kind, { id: target.id });
			if (!freshTarget) {
				this.request();
				return;
			}
			this.options.pushConversations();
			const opened = this.options.sessions?.get(conv.id);
			if (opened?.session.clearQueue) {
				await this.rewrite(opened.session, conv);
			}
			this.request();
		} finally {
			releaseTail();
			if (this.rewriteTails.get(conv.id) === tail) this.rewriteTails.delete(conv.id);
			if (turnGateOf(conv) === "open" && this.parking.has(conv.id)) void this.drainParked(conv.id);
		}
	}

	private request(): void {
		if (!this.options.isDisposed()) this.options.publisher.request();
	}

	/**
	 * 原子重建普通队列（#1305）：
	 * - 门已关闭（压缩中）：**完全不动** `conv.queues` 与 SDK 队列，只保留 survivors 等下次重试，绝不清空保留项；
	 * - 门开时：快照 `conv.queues` + pending 计数；clearQueue 后逐条 start；
	 *   若中途抛 `TurnGatedError` / 压缩拒收，立刻把剩余未投递的 survivors 合并回 `conv.queues` 并放回暂存，
	 *   保证「保留项」在内存队列 / 快照 / 暂存三处至少有一份，绝不蒸发。
	 */
	private async rewrite(session: Parameters<TurnRunner["start"]>[1], conv: Conversation): Promise<void> {
		const clearQueue = session.clearQueue;
		if (!clearQueue) return;
		if (turnGateOf(conv) !== "open") {
			// 门已关上：SDK 拒绝新入队，此时 clearQueue 会把保留项永久抹掉 —— 直接跳过重建。
			return;
		}
		const survivors: Record<QueueKind, QueuedMessageEntry[]> = {
			steer: [...conv.queues.entries("steer")],
			followUp: [...conv.queues.entries("followUp")],
		};
		const restored = new Set<string>();
		let sdkCleared = false;
		this.rewriteParkingHold.add(conv.id);
		conv.queues.beginRewrite();
		try {
			clearQueue.call(session);
			sdkCleared = true;
			conv.queues.replace("steer", survivors.steer);
			conv.queues.replace("followUp", survivors.followUp);
			for (const kind of ["steer", "followUp"] as const) {
				for (const entry of survivors[kind]) {
					if (turnGateOf(conv) !== "open") throw new TurnGatedError(conv.id, "compaction");
					const input: TurnInput = {
						text: entry.text,
						visibleText: splitQuotedPrompt(entry.text).text.trim(),
						...(entry.images?.length ? { queuedImages: [...entry.images] } : {}),
						...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
					};
					const images = entry.images?.length
						? await this.options.attachments?.()?.hydrateImages(entry.images, (level, text, textEn) => {
								if (!this.options.transport.isClosed())
									this.options.transport.send({ type: "notice", level, text, textEn });
							})
						: undefined;
					if (images?.length) input.images = images;
					await this.options.turns.start(conv, session, input, { deliverAs: kind });
					restored.add(entry.id);
				}
			}
		} catch (error) {
			// 重建被门拒或中途异常：把尚未确认重建成功的保留项收回来，放到暂存里等门开后重投，
			// 绝不把 clearQueue 之前的保留项丢掉。
			const remaining: { kind: QueueKind; entry: QueuedMessageEntry }[] = [];
			for (const kind of ["steer", "followUp"] as const) {
				for (const entry of survivors[kind]) {
					if (restored.has(entry.id)) continue;
					remaining.push({ kind, entry });
				}
			}
			if (remaining.length > 0) {
				conv.queues.replace(
					"steer",
					conv.queues.entries("steer").filter((e) => !remaining.some((r) => r.entry.id === e.id)),
				);
				conv.queues.replace(
					"followUp",
					conv.queues.entries("followUp").filter((e) => !remaining.some((r) => r.entry.id === e.id)),
				);
				const items = remaining.map(({ kind, entry }) => ({
					input: {
						text: entry.text,
						visibleText: entry.text,
						...(entry.images?.length ? { queuedImages: entry.images } : {}),
						...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
						...(entry.clientId ? { clientId: entry.clientId } : {}),
					},
					policy: (kind === "followUp" ? "queue" : "direct") as ParkedDeliveryPolicy,
					id: entry.id,
					entry: { ...entry, parked: true as const },
					kind: kind as QueueKind,
				}));
				this.parking.requeueFront(conv.id, items);
				this.bindParkingView(conv);
				this.syncParkedView(conv);
			}
			if (!sdkCleared || (!isCompactionRejection(error) && !(error instanceof TurnGatedError))) {
				console.error("[core] queue rewrite failed:", error);
			}
		} finally {
			conv.queues.endRewrite();
			this.rewriteParkingHold.delete(conv.id);
			// 重建结束后，暂存里若还有剩余项且门开着，确保有排空者接手。
			if (turnGateOf(conv) === "open" && this.parking.has(conv.id)) void this.drainParked(conv.id);
		}
	}
}

type ParkedEntryOrNull = ReturnType<PromptParking["park"]> | null;
