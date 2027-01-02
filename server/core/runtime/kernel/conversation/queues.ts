import {
	createQueuedEntry,
	reconcileQueuedEntries,
	removeQueuedEntry,
	toQueuedPromptItems,
	type QueuedMessageEntry,
} from "../../../../../shared/queue-utils.js";
import type { QueuedPromptItem } from "../../../../../shared/protocol.js";

export type QueueKind = "steer" | "followUp";

export interface ConversationQueueView {
	steering: string[];
	followUp: string[];
	entries: {
		steering: QueuedPromptItem[];
		followUp: QueuedPromptItem[];
	};
}

export interface QueueEntryOptions {
	id?: string;
	clientId?: string;
	images?: QueuedMessageEntry["images"];
	attachments?: QueuedMessageEntry["attachments"];
	createdAt?: number;
}

export interface PendingQueueToken {
	readonly kind: QueueKind;
	readonly text: string;
	readonly opts?: QueueEntryOptions;
	matchedEntryId?: string;
	disposed?: boolean;
}

export class ConversationQueues {
	private readonly lists: Record<QueueKind, QueuedMessageEntry[]> = { steer: [], followUp: [] };
	private readonly reconciledIds = new Set<string>();
	private readonly pendingPayloads: Record<QueueKind, PendingQueueToken[]> = { steer: [], followUp: [] };
	private rewriteDepth = 0;
	private applyingRewrite = false;
	private deferred: Partial<Record<QueueKind, readonly string[]>> = {};

	private readonly delivered: QueuedMessageEntry[] = [];

	enqueue(kind: QueueKind, text: string, opts?: QueueEntryOptions): QueuedMessageEntry {
		const entry = createQueuedEntry(text, opts);
		this.lists[kind] = [...this.lists[kind], entry];
		return entry;
	}

	registerPending(kind: QueueKind, text: string, opts?: QueueEntryOptions): PendingQueueToken {
		const token: PendingQueueToken = { kind, text, opts };
		this.pendingPayloads[kind].push(token);
		return token;
	}

	discardPending(token: PendingQueueToken): void {
		token.disposed = true;
		const list = this.pendingPayloads[token.kind];
		const idx = list.indexOf(token);
		if (idx >= 0) list.splice(idx, 1);
	}

	confirmQueued(
		kind: QueueKind,
		text: string,
		opts?: QueueEntryOptions,
		token?: PendingQueueToken,
	): QueuedMessageEntry {
		if (token) {
			this.discardPending(token);
			if (token.matchedEntryId) {
				const existing = this.lists[kind].find((entry) => entry.id === token.matchedEntryId);
				if (existing) return existing;
			}
			return this.enqueue(kind, text, opts);
		}
		const list = this.lists[kind];
		const matchIndex = list.findIndex((entry) => this.reconciledIds.has(entry.id) && entry.text === text);
		if (matchIndex < 0) return this.enqueue(kind, text, opts);
		const existing = list[matchIndex]!;
		this.reconciledIds.delete(existing.id);
		const hydrated = createQueuedEntry(text, {
			...opts,
			id: existing.id,
			createdAt: existing.createdAt,
		});
		this.lists[kind] = [...list.slice(0, matchIndex), hydrated, ...list.slice(matchIndex + 1)];
		return hydrated;
	}

	sync(kind: QueueKind, texts: readonly string[]): void {
		const pool = [...this.lists[kind]];
		this.lists[kind] = texts.map((text) => {
			const at = pool.findIndex((entry) => entry.text === text);
			if (at >= 0) return pool.splice(at, 1)[0]!;
			return createQueuedEntry(text);
		});
	}

	remove(kind: QueueKind, query: { id?: string; text?: string; index?: number }): QueuedMessageEntry | undefined {
		const before = this.lists[kind];
		const after = removeQueuedEntry(before, query);
		if (after.length === before.length) return undefined;
		this.lists[kind] = after;
		const removed = before.find((entry) => !after.includes(entry));
		if (removed) this.reconciledIds.delete(removed.id);
		return removed;
	}

	take(kind: QueueKind): QueuedMessageEntry[] {
		const taken = this.lists[kind];
		for (const entry of taken) this.reconciledIds.delete(entry.id);
		this.lists[kind] = [];
		return taken;
	}

	clear(kind?: QueueKind): void {
		this.delivered.length = 0;
		if (kind) {
			for (const entry of this.lists[kind]) this.reconciledIds.delete(entry.id);
			this.lists[kind] = [];
			this.pendingPayloads[kind] = [];
			return;
		}
		this.reconciledIds.clear();
		this.lists.steer = [];
		this.lists.followUp = [];
		this.pendingPayloads.steer = [];
		this.pendingPayloads.followUp = [];
	}

	replace(kind: QueueKind, entries: readonly QueuedMessageEntry[]): void {
		for (const entry of this.lists[kind]) this.reconciledIds.delete(entry.id);
		this.lists[kind] = [...entries];
	}

	entries(kind: QueueKind): readonly QueuedMessageEntry[] {
		return this.lists[kind];
	}

	noteDelivery(clientId: string | undefined): void {
		if (clientId) this.delivered.push({ id: "", clientId, text: "" });
	}

	takeDelivery(): QueuedMessageEntry | undefined {
		return this.delivered.shift();
	}

	clearDeliveries(): void {
		this.delivered.length = 0;
	}

	texts(kind: QueueKind): string[] {
		return this.lists[kind].map((entry) => entry.text);
	}

	beginRewrite(): void {
		this.rewriteDepth += 1;
	}

	endRewrite(): boolean {
		if (this.rewriteDepth === 0) throw new Error("queue rewrite is not active");
		this.rewriteDepth -= 1;
		if (this.rewriteDepth > 0) return false;
		const deferred = this.deferred;
		this.deferred = {};
		let changed = false;
		this.applyingRewrite = true;
		try {
			for (const kind of ["steer", "followUp"] as const) {
				const texts = deferred[kind];
				if (texts) changed = this.applyReconcile(kind, texts) || changed;
			}
		} finally {
			this.applyingRewrite = false;
		}
		return changed;
	}

	reconcile(kind: QueueKind, texts: readonly string[]): boolean {
		if (this.rewriteDepth > 0) {
			this.deferred[kind] = [...texts];
			return false;
		}
		return this.applyReconcile(kind, texts);
	}

	private applyReconcile(kind: QueueKind, texts: readonly string[]): boolean {
		const before = this.lists[kind];
		const after = reconcileQueuedEntries(before, texts);

		if (!this.applyingRewrite) {
			const afterIds = new Set(after.map((entry) => entry.id));
			for (const entry of before) if (!afterIds.has(entry.id)) this.noteDelivery(entry.clientId);
		}
		if (after.length === before.length && after.every((entry, index) => entry === before[index])) return false;
		const beforeIds = new Set(before.map((entry) => entry.id));
		const afterIds = new Set(after.map((entry) => entry.id));
		for (const entry of before) {
			if (!afterIds.has(entry.id)) this.reconciledIds.delete(entry.id);
		}
		const pending = this.pendingPayloads[kind];
		const boundAfter = after.map((entry) => {
			if (beforeIds.has(entry.id)) return entry;
			const tokenIdx = pending.findIndex((p) => !p.disposed && !p.matchedEntryId && p.text === entry.text);
			if (tokenIdx >= 0) {
				const token = pending.splice(tokenIdx, 1)[0]!;
				token.matchedEntryId = entry.id;
				if (token.opts) {
					return createQueuedEntry(entry.text, {
						...token.opts,
						id: entry.id,
						createdAt: entry.createdAt,
					});
				}
				return entry;
			}
			this.reconciledIds.add(entry.id);
			return entry;
		});
		this.lists[kind] = boundAfter;
		return true;
	}

	view(parked: readonly { kind: QueueKind; entry: QueuedMessageEntry }[] = []): ConversationQueueView {
		const parkedSteer = parked.filter((p) => p.kind === "steer").map((p) => p.entry);
		const parkedFollow = parked.filter((p) => p.kind !== "steer").map((p) => p.entry);
		return {
			steering: [...this.texts("steer"), ...parkedSteer.map((e) => e.text)],
			followUp: [...this.texts("followUp"), ...parkedFollow.map((e) => e.text)],
			entries: {
				steering: toQueuedPromptItems([...this.entries("steer"), ...parkedSteer]),
				followUp: toQueuedPromptItems([...this.entries("followUp"), ...parkedFollow]),
			},
		};
	}

	size(kind: QueueKind): number {
		return this.lists[kind].length;
	}

	total(): number {
		return this.lists.steer.length + this.lists.followUp.length;
	}
}
