import type { PromptAttachment, QueuedPromptItem, UiContentBlock, UiMessage, UiState } from "./types";
import { hasSendableContent } from "./composer-gate";
import { removeQueuedByIndexOrText } from "../../shared/queue-utils.js";
import { formatStreamingPrompt, readTextQuote, splitQuotedPrompt } from "../../shared/text-quote.js";

export const OPTIMISTIC_ECHO_TTL_MS = 15_000;

export const OPTIMISTIC_ECHO_QUEUED_TTL_MS = 10 * 60_000;
export const OPTIMISTIC_ECHO_ID_PREFIX = "echo-";

export function makeEchoMessageId(seq: number): string {
	return `${OPTIMISTIC_ECHO_ID_PREFIX}${seq}`;
}

export function isEchoMessageId(id: string | undefined): boolean {
	return typeof id === "string" && id.startsWith(OPTIMISTIC_ECHO_ID_PREFIX);
}

export interface PendingQueueAdd {
	conversationId: string;
	kind: "steer" | "followUp";

	clientId: string;
	rawText: string;
	formattedText: string;

	baselineUserMsgMatches: number;
	createdAt: number;

	confirmedAt?: number;
	item: QueuedPromptItem;
}

export interface PendingQueueRemove {
	conversationId: string;
	kind: "steer" | "followUp";

	id?: string;
	clientId?: string;
	text: string;
	createdAt: number;
}

export interface PendingPromptEcho {
	conversationId: string;

	clientId?: string;
	rawText: string;
	messageId: string;
	baselineUserMsgMatches: number;
	createdAt: number;

	queuedAt?: number;
}

export interface OptimisticQueueTracker {
	adds: PendingQueueAdd[];
	removes: PendingQueueRemove[];
	echoes: PendingPromptEcho[];

	bridges?: PendingQueueAdd[];
}

export function createOptimisticQueueTracker(): OptimisticQueueTracker {
	return { adds: [], removes: [], echoes: [], bridges: [] };
}

function bridgesOf(tracker: OptimisticQueueTracker): PendingQueueAdd[] {
	return tracker.bridges ?? [];
}

type QueueEntries = NonNullable<UiState["queue"]["entries"]>;

function queueEntriesOf(queue: UiState["queue"]): QueueEntries {
	return {
		steering: queue.entries?.steering ?? queue.steering.map((text, index) => ({ id: `legacy-steer-${index}`, text })),
		followUp: queue.entries?.followUp ?? queue.followUp.map((text, index) => ({ id: `legacy-follow-${index}`, text })),
	};
}

function removeQueueEntry(
	items: readonly QueuedPromptItem[],
	text: string,
	index?: number,
	id?: string,
): QueuedPromptItem[] {
	const byId = id ? items.findIndex((item) => item.id === id) : -1;
	if (byId >= 0) return [...items.slice(0, byId), ...items.slice(byId + 1)];
	if (typeof index === "number" && index >= 0 && index < items.length && isSameQueuedPrompt(items[index]!.text, text)) {
		return [...items.slice(0, index), ...items.slice(index + 1)];
	}
	const byText = items.findIndex((item) => isSameQueuedPrompt(item.text, text));
	return byText < 0 ? [...items] : [...items.slice(0, byText), ...items.slice(byText + 1)];
}

function escapeXmlAttr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatOptimisticQueuedPrompt(text: string, attachments?: readonly PromptAttachment[]): string {
	const quotes = (attachments ?? [])
		.filter((a) => a.mode === "quote")
		.map((a) => readTextQuote(a.quote))
		.filter((q) => q !== null);
	const imageNames: string[] = [];
	const textAsides: string[] = [];

	for (const att of attachments ?? []) {
		if (att.mode === "quote") continue;
		if (att.imageData) {
			imageNames.push(att.name || "image.png");
			continue;
		}
		if (att.fileData) {
			const name = att.name || "file";
			textAsides.push(`<file path="${escapeXmlAttr(name)}" />`);
			continue;
		}
		if (att.mode === "page") {
			const url = att.path || "";
			const title = att.name || url;
			textAsides.push(`<browser-page url="${escapeXmlAttr(url)}" title="${escapeXmlAttr(title)}"></browser-page>`);
			continue;
		}
		if (att.mode === "canvas") {
			textAsides.push(
				`<canvas-ref id="${escapeXmlAttr(att.path)}" title="${escapeXmlAttr(att.name || att.path)}"></canvas-ref>`,
			);
			continue;
		}
		if (att.mode === "conversation") {
			const title = att.name || att.conversationId || att.sessionPath || "conversation";
			textAsides.push(`<conversation-ref title="${escapeXmlAttr(title)}"></conversation-ref>`);
			continue;
		}
		if (att.mode === "terminal") {
			textAsides.push(`<terminal-ref title="${escapeXmlAttr(att.name || att.terminalId || "terminal")}" />`);
			continue;
		}
		if (att.path) {
			const linesAttr = att.lines ? ` lines="${att.lines.start}-${att.lines.end}"` : "";
			textAsides.push(`<file path="${escapeXmlAttr(att.path)}"${linesAttr} />`);
		}
	}

	return formatStreamingPrompt(text, textAsides, quotes, imageNames);
}

export function normalizeQueuedPromptKey(value: string): string {
	const parsed = splitQuotedPrompt(value);
	const body = parsed.text.trim();
	const quoteSig = parsed.quotes.map((q) => `${q.role}:${q.messageId}:${q.text.trim()}`).join("|");
	return `${body}\u0000${quoteSig}`;
}

export function isSameQueuedPrompt(a: string, b: string): boolean {
	if (a === b) return true;
	return normalizeQueuedPromptKey(a) === normalizeQueuedPromptKey(b);
}

export function countMatchingUserMessages(messages: readonly UiMessage[], rawText: string): number {
	const norm = rawText.trim();
	let count = 0;
	for (const msg of messages) {
		if (msg.role !== "user") continue;
		if (isEchoMessageId(msg.id)) continue;
		const textBlock = msg.content.find((b) => b.type === "text") as { type: "text"; text: string } | undefined;
		const msgText = (textBlock?.text ?? "").trim();
		if (msgText === norm) count += 1;
	}
	return count;
}

export function shouldOptimisticallyQueuePrompt(opts: {
	state: UiState | null;
	text: string;
	attachments?: readonly PromptAttachment[];
	queue?: boolean;
	goalReviewing?: boolean;
}): boolean {
	const { state, text, attachments, queue = false, goalReviewing = false } = opts;
	if (!state || !state.isStreaming) return false;
	if (state.delegateMode === true) return false;
	const trimmed = (text ?? "").trim();
	if (!hasSendableContent(trimmed, attachments)) return false;
	if (trimmed.startsWith("/")) return false;
	if (goalReviewing && !queue) return false;
	return true;
}

export function shouldOptimisticallyEchoPrompt(opts: {
	state: UiState | null;
	text: string;
	attachments?: readonly PromptAttachment[];
}): boolean {
	const { state, text, attachments } = opts;
	if (!state || state.isStreaming) return false;
	if (state.delegateMode === true) return false;
	const trimmed = (text ?? "").trim();
	if (!hasSendableContent(trimmed, attachments)) return false;
	if (trimmed.startsWith("/")) return false;
	return true;
}

export function recordOptimisticPromptEcho(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		text: string;
		attachments?: readonly PromptAttachment[];
		clientId?: string;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	const now = opts.now ?? Date.now();
	if (!state || !shouldOptimisticallyEchoPrompt({ state, text: opts.text, attachments: opts.attachments })) {
		return { tracker, state };
	}

	const rawText = (opts.text ?? "").trim();
	const seq = nextEchoSeq(tracker);
	const entry: PendingPromptEcho = {
		conversationId: state.conversationId,
		...(opts.clientId ? { clientId: opts.clientId } : {}),
		rawText,
		messageId: makeEchoId(seq),
		baselineUserMsgMatches: countMatchingUserMessages(state.messages, rawText),
		createdAt: now,
	};
	const echoMessage = buildEchoMessage(entry, now);

	return {
		tracker: { ...tracker, echoes: [...echoesOf(tracker), entry] },
		state: { ...state, messages: [...state.messages, echoMessage] },
	};
}

function echoesOf(tracker: OptimisticQueueTracker): PendingPromptEcho[] {
	return tracker.echoes ?? [];
}

function echoExpired(echo: PendingPromptEcho, now: number): boolean {
	if (echo.queuedAt === undefined) return now - echo.createdAt >= OPTIMISTIC_ECHO_TTL_MS;
	return now - echo.queuedAt >= OPTIMISTIC_ECHO_QUEUED_TTL_MS;
}

export function markOptimisticPromptEchoQueued(
	tracker: OptimisticQueueTracker,
	conversationId: string,
	clientId: string,
	now = Date.now(),
): OptimisticQueueTracker {
	if (!clientId) return tracker;
	let changed = false;
	const echoes = echoesOf(tracker).map((echo) => {
		if (changed || echo.queuedAt !== undefined) return echo;
		if (echo.conversationId !== conversationId || echo.clientId !== clientId) return echo;
		changed = true;
		return { ...echo, queuedAt: now };
	});
	return changed ? { ...tracker, echoes } : tracker;
}

function nextEchoSeq(tracker: OptimisticQueueTracker): number {
	let max = 0;
	for (const e of echoesOf(tracker)) {
		const n = Number.parseInt(e.messageId.slice(OPTIMISTIC_ECHO_ID_PREFIX.length), 10);
		if (Number.isFinite(n) && n > max) max = n;
	}
	return max + 1;
}

function makeEchoId(seq: number): string {
	return makeEchoMessageId(seq);
}

function buildEchoMessage(entry: PendingPromptEcho, createdAt: number): UiMessage {
	const content: UiContentBlock[] = [];
	if (entry.rawText) content.push({ type: "text", text: entry.rawText });
	return {
		id: entry.messageId,
		role: "user",
		content,
		timestamp: createdAt,
	};
}

export function recordOptimisticQueueAdd(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		text: string;
		attachments?: readonly PromptAttachment[];
		queue?: boolean;
		interrupt?: boolean;
		clientId?: string;
		goalReviewing?: boolean;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	const now = opts.now ?? Date.now();
	if (
		(opts.interrupt === true && opts.queue !== true) ||
		!shouldOptimisticallyQueuePrompt({
			state,
			text: opts.text,
			attachments: opts.attachments,
			queue: opts.queue,
			goalReviewing: opts.goalReviewing,
		}) ||
		!state ||
		!opts.clientId
	) {
		return { tracker, state };
	}

	const steerSupported = state?.engineCapabilities?.steer !== false;
	const kind: "steer" | "followUp" = opts.queue || !steerSupported ? "followUp" : "steer";
	const formattedText = formatOptimisticQueuedPrompt(opts.text, opts.attachments);
	const rawText = splitQuotedPrompt(formattedText).text.trim();

	const item: QueuedPromptItem = {
		id: `optimistic-${opts.clientId}`,
		clientId: opts.clientId,
		text: formattedText,
		...(opts.attachments?.length ? { attachments: [...opts.attachments] } : {}),
		createdAt: now,
	};
	const addEntry: PendingQueueAdd = {
		conversationId: state.conversationId,
		kind,
		clientId: opts.clientId,
		rawText,
		formattedText,
		baselineUserMsgMatches: countMatchingUserMessages(state.messages, rawText),
		createdAt: now,
		item,
	};
	const entries = queueEntriesOf(state.queue);
	const nextQueue =
		kind === "steer"
			? {
					...state.queue,
					steering: [...state.queue.steering, formattedText],
					entries: { ...entries, steering: [...entries.steering, item] },
				}
			: {
					...state.queue,
					followUp: [...state.queue.followUp, formattedText],
					entries: { ...entries, followUp: [...entries.followUp, item] },
				};

	return {
		tracker: {
			adds: [...tracker.adds, addEntry],
			removes: tracker.removes,
			echoes: echoesOf(tracker),
			bridges: bridgesOf(tracker),
		},
		state: {
			...state,
			queue: nextQueue,
		},
	};
}

export function recordOptimisticQueueRemove(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		kind: "steer" | "followUp";
		text: string;
		index?: number;
		id?: string;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	if (!state) return { tracker, state };
	const now = opts.now ?? Date.now();
	const { kind, text, index, id } = opts;
	const currentList = kind === "steer" ? state.queue.steering : state.queue.followUp;
	const nextList = removeQueuedByIndexOrText(currentList, text, index);
	const currentEntries = queueEntriesOf(state.queue);
	const entriesOfKind = kind === "steer" ? currentEntries.steering : currentEntries.followUp;

	const targetEntry =
		(id ? entriesOfKind.find((e) => e.id === id) : undefined) ??
		(typeof index === "number" ? entriesOfKind[index] : undefined) ??
		entriesOfKind.find((e) => isSameQueuedPrompt(e.text, text));
	const nextEntries =
		kind === "steer"
			? { ...currentEntries, steering: removeQueueEntry(currentEntries.steering, text, index, id) }
			: { ...currentEntries, followUp: removeQueueEntry(currentEntries.followUp, text, index, id) };

	const matchesTarget = (a: PendingQueueAdd): boolean =>
		a.conversationId === state.conversationId &&
		a.kind === kind &&
		(targetEntry?.clientId ? a.clientId === targetEntry.clientId : isSameQueuedPrompt(a.formattedText, text));

	const nextAdds = tracker.adds.filter((a) => !matchesTarget(a));
	const nextBridges = bridgesOf(tracker).filter((a) => !matchesTarget(a));

	const targetId = targetEntry?.id ?? id;
	const removeEntry: PendingQueueRemove = {
		conversationId: state.conversationId,
		kind,
		...(targetId ? { id: targetId } : {}),
		...(targetEntry?.clientId ? { clientId: targetEntry.clientId } : {}),
		text,
		createdAt: now,
	};

	const nextQueue =
		kind === "steer"
			? { ...state.queue, steering: nextList, entries: nextEntries }
			: { ...state.queue, followUp: nextList, entries: nextEntries };

	return {
		tracker: {
			adds: nextAdds,
			removes: [...tracker.removes, removeEntry],
			echoes: echoesOf(tracker),
			bridges: nextBridges,
		},
		state: {
			...state,
			queue: nextQueue,
		},
	};
}

export function reconcileOptimisticQueue(
	tracker: OptimisticQueueTracker,
	incomingState: UiState,
	now = Date.now(),
): { tracker: OptimisticQueueTracker; state: UiState } {
	if (tracker.adds.length === 0 && tracker.removes.length === 0 && bridgesOf(tracker).length === 0) {
		return { tracker, state: incomingState };
	}

	const convId = incomingState.conversationId;

	const keptAdds = tracker.adds.filter((a) => a.conversationId === convId);
	const keptRemoves = tracker.removes.filter((r) => r.conversationId === convId);
	const keptBridges = bridgesOf(tracker).filter((a) => a.conversationId === convId);
	const foreignDropped =
		keptAdds.length !== tracker.adds.length ||
		keptRemoves.length !== tracker.removes.length ||
		keptBridges.length !== bridgesOf(tracker).length;

	const steering = [...incomingState.queue.steering];
	const followUp = [...incomingState.queue.followUp];
	const incomingEntries = queueEntriesOf(incomingState.queue);
	const steeringEntries = [...incomingEntries.steering];
	const followUpEntries = [...incomingEntries.followUp];
	let queueMutated = false;

	const listOf = (kind: "steer" | "followUp"): string[] => (kind === "steer" ? steering : followUp);
	const entriesOf = (kind: "steer" | "followUp"): QueuedPromptItem[] =>
		kind === "steer" ? steeringEntries : followUpEntries;

	const nextRemoves: PendingQueueRemove[] = [];
	for (const rem of keptRemoves) {
		const entries = entriesOf(rem.kind);
		const at = entries.findIndex(
			(e) =>
				(rem.id !== undefined && e.id === rem.id) ||
				(rem.id === undefined && rem.clientId !== undefined && e.clientId === rem.clientId),
		);
		if (at >= 0) {
			const [entry] = entries.splice(at, 1);
			const textAt = entry ? listOf(rem.kind).indexOf(entry.text) : -1;
			if (textAt >= 0) listOf(rem.kind).splice(textAt, 1);
			queueMutated = true;
			nextRemoves.push(rem);
			continue;
		}

		const list = listOf(rem.kind);
		const textAt = list.findIndex((t) => isSameQueuedPrompt(t, rem.text));
		if (textAt >= 0) {
			list.splice(textAt, 1);
			const entryAt = entries.findIndex((e) => isSameQueuedPrompt(e.text, rem.text));
			if (entryAt >= 0) entries.splice(entryAt, 1);
			queueMutated = true;
			nextRemoves.push(rem);
		}
	}

	const nextAdds: PendingQueueAdd[] = [];
	const nextBridges: PendingQueueAdd[] = [];

	const isLandedInMessages = (add: PendingQueueAdd): boolean => {
		if (incomingState.messages.some((m) => m.role === "user" && m.clientId === add.clientId)) return true;
		const canFallback = !incomingState.messages.some((m) => m.role === "user" && m.clientId);
		return canFallback && countMatchingUserMessages(incomingState.messages, add.rawText) > add.baselineUserMsgMatches;
	};

	const reconcileEntry = (add: PendingQueueAdd): void => {
		// 服务端可能把它放进任一队列（前端按能力位乐观写 steer，后端在无注入通道 / 工具在飞时落 followUp）：
		// 按 clientId 跨两个队列认领，认领到哪个就以哪个为展示源，否则同一 clientId 会画两条（#1268）。
		const landedKind = (["steer", "followUp"] as const).find((kind) =>
			entriesOf(kind).some((entry) => entry.clientId === add.clientId),
		);
		if (landedKind) {
			const landed = landedKind === add.kind ? add : { ...add, kind: landedKind };
			nextBridges.push(landed.confirmedAt === undefined ? { ...landed, confirmedAt: now } : landed);
			return;
		}

		if (isLandedInMessages(add)) return;
		if (add.confirmedAt !== undefined) {
			if (!incomingState.isStreaming && !incomingState.compaction) return;
		} else if (!incomingState.isStreaming && !incomingState.compaction) {
			return;
		}
		const list = listOf(add.kind);
		list.push(add.formattedText);
		entriesOf(add.kind).push(add.item);
		queueMutated = true;
		if (add.confirmedAt !== undefined) nextBridges.push(add);
		else nextAdds.push(add);
	};

	for (const bridge of keptBridges) reconcileEntry(bridge);
	for (const add of keptAdds) reconcileEntry(add);

	const bridgesChanged =
		keptBridges.length !== nextBridges.length || nextBridges.some((entry, index) => keptBridges[index] !== entry);
	const trackerChanged =
		foreignDropped ||
		nextAdds.length !== keptAdds.length ||
		nextRemoves.length !== keptRemoves.length ||
		bridgesChanged;
	const nextTracker = trackerChanged
		? { ...tracker, adds: nextAdds, removes: nextRemoves, bridges: nextBridges }
		: tracker;

	if (!queueMutated) {
		return { tracker: nextTracker, state: incomingState };
	}

	return {
		tracker: nextTracker,
		state: {
			...incomingState,
			queue: {
				steering,
				followUp,
				entries: { steering: steeringEntries, followUp: followUpEntries },
			},
		},
	};
}

export function rollbackUnconfirmedOptimisticAdds(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	if (!state) return { tracker, state };
	const convId = state.conversationId;
	const toRollback = [...tracker.adds, ...bridgesOf(tracker)].filter((a) => a.conversationId === convId);
	const echoesToRollback = echoesOf(tracker).filter((e) => e.conversationId === convId);
	if (toRollback.length === 0 && echoesToRollback.length === 0) return { tracker, state };

	let steering = [...state.queue.steering];
	let followUp = [...state.queue.followUp];
	const currentEntries = queueEntriesOf(state.queue);
	let steeringEntries = [...currentEntries.steering];
	let followUpEntries = [...currentEntries.followUp];
	for (const item of toRollback) {
		if (item.kind === "steer") {
			steering = removeQueuedByIndexOrText(steering, item.formattedText);
			steeringEntries = removeQueueEntry(steeringEntries, item.formattedText, undefined, item.item.id);
		} else {
			followUp = removeQueuedByIndexOrText(followUp, item.formattedText);
			followUpEntries = removeQueueEntry(followUpEntries, item.formattedText, undefined, item.item.id);
		}
	}

	const echoIds = new Set(echoesToRollback.map((e) => e.messageId));
	const nextMessages = echoIds.size > 0 ? state.messages.filter((m) => !echoIds.has(m.id)) : state.messages;

	return {
		tracker: {
			adds: tracker.adds.filter((a) => a.conversationId !== convId),
			removes: tracker.removes,
			echoes: echoesOf(tracker).filter((e) => e.conversationId !== convId),
			bridges: bridgesOf(tracker).filter((a) => a.conversationId !== convId),
		},
		state: {
			...state,
			queue: {
				steering,
				followUp,
				entries: { steering: steeringEntries, followUp: followUpEntries },
			},
			messages: nextMessages,
		},
	};
}

export function reconcileOptimisticPromptEchoes(
	tracker: OptimisticQueueTracker,
	incomingState: UiState,
	now = Date.now(),
): { tracker: OptimisticQueueTracker; state: UiState } {
	if (echoesOf(tracker).length === 0) return { tracker, state: incomingState };
	if (incomingState.isStreaming) {
		const staleIds = new Set<string>();
		const kept: PendingPromptEcho[] = [];
		for (const e of echoesOf(tracker)) {
			if (echoExpired(e, now)) {
				if (e.conversationId === incomingState.conversationId) staleIds.add(e.messageId);
				continue;
			}
			if (e.conversationId === incomingState.conversationId) staleIds.add(e.messageId);
			else kept.push(e);
		}
		const nextTracker = kept.length === echoesOf(tracker).length ? tracker : { ...tracker, echoes: kept };
		if (staleIds.size === 0) return { tracker: nextTracker, state: incomingState };
		return {
			tracker: nextTracker,
			state: { ...incomingState, messages: incomingState.messages.filter((m) => !staleIds.has(m.id)) },
		};
	}

	const convId = incomingState.conversationId;
	const keptEchoes: PendingPromptEcho[] = [];
	const staleEchoIds = new Set<string>();
	const appendEchoes: UiMessage[] = [];

	for (const echo of echoesOf(tracker)) {
		if (echoExpired(echo, now)) {
			if (echo.conversationId === convId) staleEchoIds.add(echo.messageId);
			continue;
		}
		if (echo.conversationId !== convId) {
			keptEchoes.push(echo);
			continue;
		}
		if (echo.clientId && incomingState.messages.some((m) => m.role === "user" && m.clientId === echo.clientId)) {
			staleEchoIds.add(echo.messageId);
			continue;
		}

		const canFallback = !echo.clientId || !incomingState.messages.some((m) => m.role === "user" && m.clientId);
		const serverMatches = countMatchingUserMessages(incomingState.messages, echo.rawText);
		if (canFallback && serverMatches > echo.baselineUserMsgMatches) {
			staleEchoIds.add(echo.messageId);
			continue;
		}
		keptEchoes.push(echo);
		if (!incomingState.messages.some((m) => m.id === echo.messageId)) {
			appendEchoes.push(buildEchoMessage(echo, echo.createdAt));
		}
	}

	const nextTracker =
		keptEchoes.length === echoesOf(tracker).length
			? tracker
			: { adds: tracker.adds, removes: tracker.removes, echoes: keptEchoes, bridges: bridgesOf(tracker) };
	if (staleEchoIds.size === 0 && appendEchoes.length === 0) {
		return { tracker: nextTracker, state: incomingState };
	}

	const messages =
		staleEchoIds.size > 0 ? incomingState.messages.filter((m) => !staleEchoIds.has(m.id)) : [...incomingState.messages];
	const nextState: UiState = {
		...incomingState,
		messages: appendEchoes.length > 0 ? [...messages, ...appendEchoes] : messages,
	};
	return { tracker: nextTracker, state: nextState };
}

/**
 * #1304：发送被服务端明确拒绝（prompt_rejected）时，只回滚**这一条** clientId 对应的
 * 乐观占位（队列项、桥接项、回显气泡），绝不像 rollbackUnconfirmedOptimisticAdds 那样
 * 把整个会话未确认的输入一锅端（并发连发两条时，另一条可能已被服务端收下）。
 */
export function rollbackOptimisticPromptByClientId(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	clientId: string | undefined,
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	const matchesAdd = (a: PendingQueueAdd): boolean => (clientId ? a.clientId === clientId : false);
	const matchesEcho = (e: PendingPromptEcho): boolean => Boolean(clientId && e.clientId === clientId);
	const removeAdd = (list: readonly PendingQueueAdd[]): PendingQueueAdd[] => list.filter((a) => !matchesAdd(a));
	const removeEcho = (list: readonly PendingPromptEcho[]): PendingPromptEcho[] => list.filter((e) => !matchesEcho(e));

	const nextAdds = removeAdd(tracker.adds);
	const nextBridges = removeAdd(bridgesOf(tracker));
	const nextEchoes = removeEcho(tracker.echoes);
	const nextTracker: OptimisticQueueTracker = {
		...tracker,
		adds: nextAdds,
		bridges: nextBridges,
		echoes: nextEchoes,
	};
	if (!state) return { tracker: nextTracker, state };

	const removedAdds = [...tracker.adds, ...bridgesOf(tracker)].filter(
		(a) => matchesAdd(a) && a.conversationId === state.conversationId,
	);
	const removedEchoIds = new Set(
		tracker.echoes.filter((e) => matchesEcho(e) && e.conversationId === state.conversationId).map((e) => e.messageId),
	);
	if (removedAdds.length === 0 && removedEchoIds.size === 0) return { tracker: nextTracker, state };

	let steering = [...state.queue.steering];
	let followUp = [...state.queue.followUp];
	const currentEntries = queueEntriesOf(state.queue);
	let steeringEntries = [...currentEntries.steering];
	let followUpEntries = [...currentEntries.followUp];
	for (const item of removedAdds) {
		// 如果同 clientId 已经被权威快照落地（entries 里有同 clientId 的项），不回滚权威条目：
		// 这种情况下 prompt_rejected 只是迟到/重复帧，消息其实已经送达。
		const authoritative =
			state.queue.entries &&
			((state.queue.entries.steering ?? []).some((e) => e.clientId === clientId) ||
				(state.queue.entries.followUp ?? []).some((e) => e.clientId === clientId));
		if (authoritative) continue;
		if (item.kind === "steer") {
			steering = removeQueuedByIndexOrText(steering, item.formattedText);
			steeringEntries = removeQueueEntry(steeringEntries, item.formattedText, undefined, item.item.id);
		} else {
			followUp = removeQueuedByIndexOrText(followUp, item.formattedText);
			followUpEntries = removeQueueEntry(followUpEntries, item.formattedText, undefined, item.item.id);
		}
	}

	const nextMessages =
		removedEchoIds.size > 0 ? state.messages.filter((m) => !removedEchoIds.has(m.id)) : state.messages;
	return {
		tracker: nextTracker,
		state: {
			...state,
			queue: {
				steering,
				followUp,
				entries: { steering: steeringEntries, followUp: followUpEntries },
			},
			messages: nextMessages,
		},
	};
}

/** #1305：撤回请求失败时把服务端队列里的条目加回乐观 tracker 让界面恢复显示。 */
export function restoreOptimisticQueueItem(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	item: { kind: "steer" | "followUp"; text: string; id?: string },
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	const nextRemoves = tracker.removes.filter(
		(r) => !(item.id ? r.id === item.id : r.kind === item.kind && r.text === item.text),
	);
	const nextTracker = { ...tracker, removes: nextRemoves };
	if (!state) return { tracker: nextTracker, state };
	const entries = queueEntriesOf(state.queue);
	const list = item.kind === "steer" ? [...state.queue.steering] : [...state.queue.followUp];
	const listEntries = item.kind === "steer" ? [...entries.steering] : [...entries.followUp];
	if (listEntries.some((e) => (item.id ? e.id === item.id : isSameQueuedPrompt(e.text, item.text)))) {
		return { tracker: nextTracker, state };
	}
	const entry: QueuedPromptItem = { id: item.id ?? `restore-${Date.now()}`, text: item.text };
	list.push(item.text);
	listEntries.push(entry);
	return {
		tracker: nextTracker,
		state: {
			...state,
			queue:
				item.kind === "steer"
					? { ...state.queue, steering: list, entries: { ...entries, steering: listEntries } }
					: { ...state.queue, followUp: list, entries: { ...entries, followUp: listEntries } },
		},
	};
}
