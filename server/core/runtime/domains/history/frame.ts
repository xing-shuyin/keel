import type { SessionListScanState } from "../../session-list-scan.js";
import type { SessionSummary } from "../../../../../shared/protocol.js";
import type { ConversationKind } from "../../kernel/conversation/index.js";
import type { NativeCliConversation } from "../../../../../shared/protocol.js";
import type { TransportPort } from "../../contracts/ports.js";
import { scanHistoryPlan, type HistoryEntry } from "./list.js";

export interface RefreshSessionsInput {
	root: string;

	matchCwd?: string;
	cwd: string;
	transport: TransportPort;

	state?: ReadonlyMap<string, SessionListScanState>;
	limit?: number;

	scanOverscan?: number;

	hiddenFiles?: ReadonlySet<string>;
	extraRoots?: readonly string[];

	isCurrent?(): boolean;
}

export interface RefreshSessionsResult {
	entries: HistoryEntry[];

	states: ReadonlyMap<string, SessionListScanState>;

	skipped: boolean;

	sent: boolean;

	hasMore: boolean;
}

export function sessionSummaryOf(
	entry: HistoryEntry,
	isPinned?: (cwd: string, sessionFile: string) => boolean,
): SessionSummary {
	return {
		path: entry.sessionFile,
		name: entry.title,
		displayName: entry.title,
		firstMessage: entry.title,
		messageCount: entry.messageCount,
		modified: entry.updatedAt,

		...(entry.editedAt ? { editedAt: entry.editedAt } : {}),
		cwd: entry.cwd,

		...(entry.nativeCli ? { nativeCli: entry.nativeCli } : {}),
		...(entry.channel ? { channel: entry.channel } : {}),

		...(entry.subagentParentSessionFile ? { subagentParentSessionFile: entry.subagentParentSessionFile } : {}),
		...(entry.subagentParentSessionId ? { subagentParentSessionId: entry.subagentParentSessionId } : {}),
		...(typeof entry.subagentDepth === "number" ? { subagentDepth: entry.subagentDepth } : {}),
		...(isPinned?.(entry.cwd, entry.sessionFile) ? { pinned: true } : {}),
	};
}

export async function refreshSessions(input: RefreshSessionsInput): Promise<RefreshSessionsResult> {
	const scanned = await scanHistoryPlan(
		{ root: input.root, ...(input.matchCwd ? { matchCwd: input.matchCwd } : {}), extraRoots: input.extraRoots },

		{
			state: input.state,
			limit: input.limit,
			...(input.scanOverscan !== undefined ? { scanOverscan: input.scanOverscan } : {}),
			...(input.matchCwd ? { matchCwd: input.matchCwd } : {}),
			...(input.hiddenFiles ? { hiddenFiles: input.hiddenFiles } : {}),
		},
	);

	const sent = !scanned.skipped && !input.transport.isClosed() && (input.isCurrent?.() ?? true);

	const hasMore = scanned.entries.length < scanned.total;
	return { entries: scanned.entries, states: scanned.states, skipped: scanned.skipped, sent, hasMore };
}

export interface ConversationFrameFact {
	id: string;
	title: string;
	cwd: string;
	kind: ConversationKind;
	parentId?: string;
	sessionId?: string;
	sessionFile?: string;
	messageCount: number;
	isStreaming: boolean;
	completionPending?: boolean;
	hasQuestion?: boolean;
	thinkingLevel?: string;
	updatedAt?: number;

	isEphemeral?: boolean;

	subagentChild?: boolean;

	externalSubagentParent?: boolean;

	nativeCli?: NativeCliConversation;
	channel?: string;
	botId?: string;
	botName?: string;
}
