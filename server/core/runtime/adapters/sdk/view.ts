import type { AgentSession } from "@earendil-works/pi-coding-agent";

type AgentMessage = AgentSession["messages"][number];
import type { UiMessage, UiModelInfo } from "../../../../../shared/protocol.js";
import { serializeMessage, serializeStreamingMessage, uiMessageId } from "../../serialize.js";
import type { Conversation } from "../../kernel/conversation/index.js";
import type { SnapshotConversationView } from "../../contracts/snapshot-view.js";
import type { TurnCapableSession } from "../../contracts/session.js";

export function toWireModel(model: unknown): UiModelInfo | null {
	if (!model || typeof model !== "object") return null;
	const m = model as { id?: unknown; name?: unknown; provider?: unknown; input?: unknown };
	if (typeof m.id !== "string" || m.id === "") return null;
	return {
		id: m.id,
		name: typeof m.name === "string" && m.name !== "" ? m.name : m.id,
		provider: typeof m.provider === "string" ? m.provider : "",
		vision: Array.isArray(m.input) && m.input.includes("image"),
	};
}

export function projectSessionMessages(session: TurnCapableSession | undefined, conv?: Conversation): UiMessage[] {
	const raw = session?.messages ?? [];
	if (conv) {
		const userIds: string[] = [];
		for (let i = 0; i < raw.length; i++) {
			if ((raw[i] as { role?: string }).role === "user") userIds.push(uiMessageId(raw[i] as AgentMessage, i));
		}
		conv.beginPromptProjection(userIds);
	}
	const out: UiMessage[] = [];
	for (let i = 0; i < raw.length; i++) {
		const serialized = serializeMessage(raw[i] as AgentMessage, i);
		if (!serialized) continue;
		if (conv && serialized.role === "user") {
			const clientId = conv.claimPromptClientId(serialized.id);
			if (clientId) serialized.clientId = clientId;
		}
		out.push(serialized);
	}
	return out;
}

export function projectStreamingMessage(session: TurnCapableSession | undefined): UiMessage | null {
	if (!session?.isStreaming) return null;
	const streaming = (session as { agent?: { state?: { streamingMessage?: AgentMessage } } })?.agent?.state
		?.streamingMessage;
	return streaming ? serializeStreamingMessage(streaming) : null;
}

function activeToolNamesOf(session: TurnCapableSession | undefined): string[] {
	const surface = session as { getActiveToolNames?(): readonly string[] } | undefined;
	try {
		return [...(surface?.getActiveToolNames?.() ?? [])];
	} catch {
		return [];
	}
}

export function conversationViewFromSession(
	conv: Conversation,
	session: TurnCapableSession | undefined,
	tools?: readonly string[],
): SnapshotConversationView {
	const queue = conv.queues.view(conv.parkedQueueItems());
	return {
		conversationId: conv.id,
		sessionId: session?.sessionId ?? conv.meta.sessionFile ?? conv.id,
		...((session?.sessionFile ?? conv.meta.sessionFile)
			? { sessionFile: session?.sessionFile ?? conv.meta.sessionFile }
			: {}),
		messages: projectSessionMessages(session, conv),
		streamingMessage: projectStreamingMessage(session),
		isStreaming: session?.isStreaming ?? conv.phase === "running",
		model: toWireModel(session?.model),
		thinkingLevel: session?.thinkingLevel ?? "off",
		availableThinkingLevels: session?.getAvailableThinkingLevels?.() ?? [],
		bot: conv.meta.botId ? { id: conv.meta.botId, name: conv.meta.botName ?? conv.meta.botId } : null,
		tools: [...(tools ?? activeToolNamesOf(session))],
		steering: queue.steering,
		followUp: queue.followUp,
		queueEntries: queue.entries,

		compaction: conv.compactionView(),

		turnTiming: conv.turnTiming,
	};
}

export function subscribeSession(session: TurnCapableSession | undefined, onChange: () => void): () => void {
	if (!session?.subscribe) return () => {};
	return session.subscribe(() => onChange());
}

export function sessionMessageSeqOf(session: TurnCapableSession | undefined): (message: unknown) => number {
	const index = new Map<unknown, number>();
	(session?.messages ?? []).forEach((message, i) => {
		if (!index.has(message)) index.set(message, i);
	});
	return (message: unknown): number => index.get(message) ?? 1;
}
