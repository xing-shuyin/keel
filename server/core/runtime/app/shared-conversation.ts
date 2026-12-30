import type { DispatchSession } from "../engine-service.js";
import type { PageCallRequest, PageCallResult } from "../contracts/page.js";
import type { ServerMessage } from "../../../../shared/protocol.js";
import { buildSnapshotProduct, SnapshotChannel, type SnapshotProduct } from "../domains/snapshots/index.js";
import type { ClientRuntime } from "./client-runtime.js";
import { isUnattendedClientId } from "../client-id-utils.js";

type FrameSender = (msg: ServerMessage) => void | boolean;

export interface SharedViewerEntry {
	ownerId: string;
	conversationId: string;
	readOnly: boolean;
	send: FrameSender;

	rev: number;
}

function sharedOf(viewer: Pick<SharedViewerEntry, "ownerId" | "conversationId" | "readOnly">, controller?: string) {
	return {
		owner: viewer.ownerId,
		conversationId: viewer.conversationId,
		readOnly: viewer.readOnly,
		...(controller ? { controller } : {}),
	};
}

export class SharedViewerRegistry {
	private readonly viewers = new Map<string, SharedViewerEntry>();

	private readonly channels = new WeakMap<FrameSender, SnapshotChannel>();

	get size(): number {
		return this.viewers.size;
	}

	entry(viewerId: string): SharedViewerEntry | undefined {
		return this.viewers.get(viewerId);
	}

	open(
		viewerId: string,
		ownerId: string,
		convId: string,
		send: FrameSender,
		runtimes: ReadonlyMap<string, ClientRuntime>,
		options?: { readOnly?: boolean },
	): boolean {
		const ownerRt = runtimes.get(ownerId);

		const conv =
			ownerRt?.registry.get(convId) ??
			(ownerRt && !/^c-\d+$/.test(convId)
				? ownerRt.registry.list().find((item) => item.meta.sessionFile?.includes(convId))
				: undefined);
		if (!ownerRt || !conv) return false;

		const readOnly = options?.readOnly === true;
		const resolvedConvId = conv.id;
		const prev = this.viewers.get(viewerId);
		if (prev && prev.send !== send) this.channels.delete(prev.send);
		const entry: SharedViewerEntry = {
			ownerId,
			conversationId: resolvedConvId,
			readOnly,
			send,
			rev: prev && prev.ownerId === ownerId && prev.conversationId === convId ? prev.rev : 0,
		};
		this.viewers.set(viewerId, entry);

		this.pushEntry(entry, ownerRt, { force: true });
		return true;
	}

	remapOwner(fromOwnerId: string, toOwnerId: string): void {
		if (fromOwnerId === toOwnerId) return;
		for (const entry of this.viewers.values()) {
			if (entry.ownerId === fromOwnerId) entry.ownerId = toOwnerId;
		}
	}

	close(viewerId: string, runtimes: ReadonlyMap<string, ClientRuntime>): void {
		const entry = this.viewers.get(viewerId);
		if (!this.viewers.delete(viewerId)) return;

		if (entry) this.channels.delete(entry.send);
		runtimes.get(viewerId)?.publisher.flush({ forceFull: true });
	}

	cleanupClient(clientId: string, runtimes: ReadonlyMap<string, ClientRuntime>): void {
		const own = this.viewers.get(clientId);
		if (own) this.channels.delete(own.send);
		this.viewers.delete(clientId);
		for (const [viewerId, viewer] of [...this.viewers.entries()]) {
			if (viewer.ownerId === clientId) {
				this.close(viewerId, runtimes);
			}
		}
	}

	target(
		viewerId: string,
		runtimes: ReadonlyMap<string, ClientRuntime>,
	): { conversationId: string; owner: DispatchSession; ownerClientId: string } | undefined {
		const viewer = this.viewers.get(viewerId);
		if (!viewer) return undefined;
		const ownerRt = runtimes.get(viewer.ownerId);
		if (!ownerRt) {
			this.viewers.delete(viewerId);
			return undefined;
		}
		return {
			conversationId: viewer.conversationId,
			owner: ownerRt.handlers(),
			ownerClientId: viewer.ownerId,
		};
	}

	refreshOwner(ownerId: string, runtimes: ReadonlyMap<string, ClientRuntime>, options: { force?: boolean } = {}): void {
		if (this.viewers.size === 0) return;
		const ownerRt = runtimes.get(ownerId);
		// 仅在本次同步刷新中复用宿主投影；权限、rev 和增量基线仍按观众分别处理。
		const states = new Map<string, ReturnType<ClientRuntime["snapshotStateFor"]>>();
		for (const [viewerId, entry] of [...this.viewers.entries()]) {
			if (entry.ownerId !== ownerId) continue;
			if (!ownerRt || !ownerRt.registry.get(entry.conversationId)) {
				this.viewers.delete(viewerId);
				this.channels.delete(entry.send);
				continue;
			}
			const id = entry.conversationId;
			if (!states.has(id)) states.set(id, ownerRt.snapshotStateFor(id));
			const state = states.get(id);
			if (state) this.pushEntry(entry, ownerRt, options, state);
		}
	}

	rebindSender(viewerId: string, send: FrameSender, runtimes: ReadonlyMap<string, ClientRuntime>): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		if (entry.send !== send) {
			this.channels.delete(entry.send);
			entry.send = send;
		}
		return this.refreshViewer(viewerId, runtimes, { force: true });
	}

	refreshViewer(
		viewerId: string,
		runtimes: ReadonlyMap<string, ClientRuntime>,
		options: { force?: boolean } = {},
	): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		const ownerRt = runtimes.get(entry.ownerId);
		if (!ownerRt || !ownerRt.registry.get(entry.conversationId)) return false;
		this.pushEntry(entry, ownerRt, options);
		return true;
	}

	broadcastToOwnerViewers(ownerId: string, msg: ServerMessage, exceptViewerId?: string): void {
		for (const [viewerId, entry] of this.viewers) {
			if (entry.ownerId !== ownerId || viewerId === exceptViewerId) continue;
			this.deliverTo(entry, msg);
		}
	}

	relayOwnerInteraction(ownerId: string, msg: ServerMessage): void {
		if (
			msg.type !== "tool_approval_pending" &&
			msg.type !== "question_pending" &&
			msg.type !== "tool_approval_resolved" &&
			msg.type !== "question_retracted"
		)
			return;
		const convId = "conversationId" in msg ? (msg.conversationId as string | undefined) : undefined;
		for (const entry of this.viewers.values()) {
			if (entry.ownerId !== ownerId) continue;
			if (convId && entry.conversationId !== convId) continue;
			this.deliverTo(entry, { ...msg, owner: ownerId, global: true });
		}
	}

	sendFrame(viewerId: string, msg: ServerMessage): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		try {
			return entry.send(msg) !== false;
		} catch {
			return false;
		}
	}

	async handoff(
		viewerId: string,
		ownerId: string,
		convId: string,
		runtimes: ReadonlyMap<string, ClientRuntime>,
		options: { preempt?: boolean } = {},
	): Promise<boolean> {
		const entry = this.viewers.get(viewerId);
		if (!entry || entry.ownerId !== ownerId || entry.conversationId !== convId) return false;
		entry.readOnly = false;
		const ownerRt = runtimes.get(ownerId);
		const conv = ownerRt?.registry.get(convId);
		if (!ownerRt || !conv) return false;
		if (options.preempt !== false && conv.phase === "running" && conv.controller?.holder !== viewerId) {
			const opened = ownerRt.options.sessions?.get(convId);
			try {
				await opened?.session.abort?.();
			} catch {}

			await Promise.race([
				ownerRt.turns.whenIdle(convId),
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 3_000);
					timer.unref?.();
				}),
			]);
			ownerRt.publisher.flush({ forceFull: false });
		}
		this.refreshViewer(viewerId, runtimes, { force: true });
		return true;
	}

	private pushEntry(
		entry: SharedViewerEntry,
		ownerRt: ClientRuntime,
		options: { force?: boolean } = {},
		state = ownerRt.snapshotStateFor(entry.conversationId),
	): void {
		if (!state) return;
		const conv = ownerRt.registry.get(entry.conversationId);
		const controller = conv?.controller?.holder;
		entry.rev += 1;
		const { messages, ...light } = state;
		const product: SnapshotProduct = buildSnapshotProduct(
			{ ...light, rev: entry.rev, sharedConversation: sharedOf(entry, controller) },
			messages,
		);
		this.channelFor(entry.send).push(product, (message) => this.deliverTo(entry, message), options);
	}

	private channelFor(send: FrameSender): SnapshotChannel {
		let channel = this.channels.get(send);
		if (!channel) {
			channel = new SnapshotChannel();
			this.channels.set(send, channel);
		}
		return channel;
	}

	private deliverTo(viewer: SharedViewerEntry, message: ServerMessage): boolean {
		try {
			return viewer.send(message) !== false;
		} catch {
			return false;
		}
	}
}

export async function dispatchBackgroundPageCall(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	req: PageCallRequest,
	signal: { aborted?: boolean },
	headlessPageCall?: (req: PageCallRequest, signal: { aborted?: boolean }) => Promise<PageCallResult>,
): Promise<PageCallResult> {
	for (const [cid, rt] of runtimes) {
		if (isUnattendedClientId(cid)) continue;
		if ((sockets.get(cid)?.size ?? 0) === 0) continue;
		const fn = rt.handlers().pageCall;
		if (!fn) continue;

		const probe = await fn(
			req.op === "status"
				? { ...req, timeoutMs: Math.min(req.timeoutMs ?? 1500, 1500) }
				: { op: "status", timeoutMs: 1500 },
			signal,
		);
		if (!probe.ok) continue;
		if (req.op === "status") return probe;
		return fn(req, signal);
	}
	if (headlessPageCall) {
		return headlessPageCall(req, signal);
	}
	return { ok: false, error: "No browser client connected" };
}

export function findScheduledConversationFile(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	ownerId: string,
	convId: string,
): string | undefined {
	const direct = runtimes.get(ownerId)?.registry.get(convId)?.meta.sessionFile;
	if (direct) return direct;
	if (ownerId.startsWith("scheduler:") && !ownerId.startsWith("scheduler:wake-")) {
		const wakeOwner = `scheduler:wake-${ownerId.slice("scheduler:".length)}`;
		return runtimes.get(wakeOwner)?.registry.get(convId)?.meta.sessionFile;
	}
	return undefined;
}

export interface ReleaseScheduledResult {
	status: "idle" | "released" | "running";
	title?: string;
	ownerId?: string;
	conversationId?: string;
}

export function releaseScheduledConversation(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	owner: { clientId: string; isStreaming: boolean; title?: string; conversationId?: string } | null | undefined,
	cleanupRuntime: (clientId: string, runtime: ClientRuntime) => void,
	notifyExternalRunning: () => void,
): ReleaseScheduledResult {
	if (!owner || !owner.clientId.startsWith("scheduler:")) {
		return { status: "idle" };
	}
	if (owner.isStreaming) {
		return {
			status: "running",
			title: owner.title,
			ownerId: owner.clientId,
			conversationId: owner.conversationId,
		};
	}
	const rt = runtimes.get(owner.clientId);
	if (rt) {
		cleanupRuntime(owner.clientId, rt);
		notifyExternalRunning();
	}
	return { status: "released", title: owner.title };
}

export function disposeAllCoreResources(state: {
	recordInterruptedRuns: () => void;
	offlineTimers: Map<string, ReturnType<typeof setTimeout>>;
	offlineSince: Map<string, number>;
	askWaiters: Map<string, unknown>;
	approvalWaiters: Map<string, unknown>;
	runtimes: Map<string, ClientRuntime>;
	claims: { clear: () => void };
	senders: Map<string, FrameSender>;
	sockets: Map<string, Set<FrameSender>>;
	connectFrames: Map<string, () => void>;
	projectSource: { close: () => void };
}): void {
	state.recordInterruptedRuns();
	for (const timer of state.offlineTimers.values()) clearTimeout(timer);
	state.offlineTimers.clear();
	state.offlineSince.clear();
	state.askWaiters.clear();
	state.approvalWaiters.clear();
	for (const runtime of state.runtimes.values()) runtime.dispose();
	state.runtimes.clear();
	state.claims.clear();
	state.senders.clear();
	state.sockets.clear();
	state.connectFrames.clear();
	state.projectSource.close();
}
