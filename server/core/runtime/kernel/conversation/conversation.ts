import { DEFAULT_CONV_TITLE } from "../../agent-formatters.js";
import { normalizeConversationAgentProfile } from "../../agent-profile.js";
import type { ClientId, ConversationId, SessionFile } from "../../contracts/ids.js";
import type { ConversationAgentProfile } from "../../contracts/agent-profile.js";
import type { UiApprovalPolicyState } from "../../../../../shared/protocol.js";
import { isApprovalPolicyEmpty, type ApprovalPolicy } from "../../tool-approval.js";
import { acceptsTurns, transition } from "./phase.js";
import { isRunKind } from "./kind.js";
import { ConversationQueues } from "./queues.js";
import type { ConversationKind, ConversationMeta, ConversationPhase } from "./types.js";

export interface ConversationInit {
	id: ConversationId;
	clientId: ClientId;
	cwd: string;
	kind: ConversationKind;
	createdAt: number;
	title?: string;
	parentId?: ConversationId;
	sessionFile?: SessionFile;

	sessionDir?: string;

	ephemeral?: boolean;
	botId?: string;
	botName?: string;

	agentProfile?: ConversationAgentProfile;
	readOnly?: boolean;
}

export interface ConversationControl {
	holder: string;
	since: number;
}

export interface ConversationCompaction {
	reason: string;
	startedAt: number;

	phase: "queued" | "running";
}

import type { ConversationRetry } from "../../contracts/snapshot-view.js";

export type { ConversationRetry };

export class Conversation {
	readonly meta: ConversationMeta;
	readonly queues = new ConversationQueues();
	/** 压缩暂存层挂在会话上的队列投影（由 PromptParking 同步写入，快照与撤回共用一份事实，#1305）。 */
	private parkedQueueState: {
		kind: import("./queues.js").QueueKind;
		entry: import("../../../../../shared/queue-utils.js").QueuedMessageEntry;
	}[] = [];
	private phaseState: ConversationPhase = "idle";

	private compactionState: ConversationCompaction | null = null;

	private retryState: ConversationRetry | null = null;

	private turnTimingState: { startedAt: number; finishedAt?: number } | null = null;

	private approvalPolicyState: ApprovalPolicy | undefined;

	private controlState: ConversationControl | null = null;

	private readonly promptClientIds = new Map<string, string>();

	private promptBaseline: Set<string> | null = null;

	constructor(init: ConversationInit) {
		const normalizedAgentProfile = normalizeConversationAgentProfile(init.agentProfile);
		this.meta = {
			id: init.id,
			clientId: init.clientId,
			cwd: init.cwd,
			title: normalizeTitle(init.title),
			kind: init.kind,
			createdAt: init.createdAt,
			lastActiveAt: init.createdAt,
			parentId: init.parentId,
			sessionFile: init.sessionFile,
			sessionDir: init.sessionDir,
			ephemeral: init.ephemeral === true,
			botId: init.botId,
			botName: init.botName,
			...(normalizedAgentProfile ? { agentProfile: normalizedAgentProfile } : {}),
			readOnly: init.readOnly === true ? true : undefined,
		};
	}

	get id(): ConversationId {
		return this.meta.id;
	}

	get phase(): ConversationPhase {
		return this.phaseState;
	}

	get acceptsTurns(): boolean {
		return acceptsTurns(this.phaseState);
	}

	get turnTiming(): { startedAt: number; finishedAt?: number } | null {
		return this.turnTimingState;
	}

	get controller(): ConversationControl | null {
		return this.controlState;
	}

	claimControl(holder: string, now = Date.now()): void {
		const id = String(holder ?? "").trim();
		if (!id) return;
		if (this.controlState?.holder === id) return;
		this.controlState = { holder: id, since: now };
	}

	releaseControl(holder?: string): void {
		if (!this.controlState) return;
		if (holder && this.controlState.holder !== holder) return;
		this.controlState = null;
	}

	beginTurn(now: number): void {
		if (!acceptsTurns(this.phaseState)) throw new ConversationPhaseError(this);
		this.phaseState = transition(this.phaseState, "running");
		this.turnTimingState = { startedAt: now };
		this.touch(now);
	}

	endTurn(now: number): void {
		this.phaseState = transition(this.phaseState, "idle");
		if (this.turnTimingState && this.turnTimingState.finishedAt === undefined) {
			this.turnTimingState = { ...this.turnTimingState, finishedAt: Math.max(now, this.turnTimingState.startedAt) };
		}

		this.meta.lastActiveAt = now;

		this.controlState = null;
	}

	retire(): void {
		this.phaseState = transition(this.phaseState, "retiring");
		this.queues.clear();
		this.parkedQueueState = [];
	}

	finishRetire(): void {
		this.phaseState = transition(this.phaseState, "retired");
	}

	rename(title: string): void {
		this.meta.title = normalizeTitle(title);
	}

	touch(now: number): void {
		this.meta.lastActiveAt = now;
		this.meta.lastEditedAt = Math.max(this.meta.lastEditedAt ?? now, now);
	}

	get ephemeral(): boolean {
		return this.meta.ephemeral === true;
	}

	get isRun(): boolean {
		return isRunKind(this.meta.kind);
	}

	promoteToConversation(): void {
		delete this.meta.ephemeral;
		if (this.meta.kind === "subagent") this.meta.kind = "child";
	}

	markAsCli(): void {
		this.meta.kind = "cli";
	}

	setSessionFile(file: SessionFile | undefined): void {
		if (file) this.meta.sessionFile = file;
		else delete this.meta.sessionFile;
	}

	setBot(botId: string, botName?: string): void {
		this.meta.botId = botId;
		if (botName) this.meta.botName = botName;
	}

	setAgentProfile(profile?: ConversationAgentProfile): void {
		const normalized = normalizeConversationAgentProfile(profile);
		if (normalized) this.meta.agentProfile = normalized;
		else delete this.meta.agentProfile;
	}

	setReadOnly(readOnly: boolean): void {
		if (readOnly) this.meta.readOnly = true;
		else delete this.meta.readOnly;
	}

	get approvalPolicy(): ApprovalPolicy | undefined {
		return this.approvalPolicyState;
	}
	set approvalPolicy(next: ApprovalPolicy | undefined) {
		this.approvalPolicyState = isApprovalPolicyEmpty(next) ? undefined : next;
	}

	setApprovalPolicy(partial: { allowAll?: boolean; categories?: readonly string[] }): void {
		const current = this.approvalPolicyState;
		const next: ApprovalPolicy = {
			allowAll: partial.allowAll ?? current?.allowAll ?? false,
			categories: new Map(current?.categories ?? []),
		};
		if (partial.categories) {
			const keep = new Set(partial.categories);
			// eslint-disable-next-line unicorn/no-useless-spread -- 快照：循环里会从 map 删项（迭代中改集合）
			for (const key of [...next.categories.keys()]) if (!keep.has(key)) next.categories.delete(key);
		}
		this.approvalPolicy = next;
	}

	approvalPolicyView(): UiApprovalPolicyState | undefined {
		const policy = this.approvalPolicyState;
		if (!policy) return undefined;
		return { conversationId: this.id, allowAll: policy.allowAll, categories: [...policy.categories.values()] };
	}

	get compaction(): ConversationCompaction | null {
		return this.compactionState;
	}

	setParkedQueueEntries(
		entries: readonly {
			kind: import("./queues.js").QueueKind;
			entry: import("../../../../../shared/queue-utils.js").QueuedMessageEntry;
		}[],
	): void {
		this.parkedQueueState = [...entries];
	}

	parkedQueueEntries(): readonly import("../../../../../shared/queue-utils.js").QueuedMessageEntry[] {
		return this.parkedQueueState.map((p) => p.entry);
	}

	parkedQueueItems(): readonly {
		kind: import("./queues.js").QueueKind;
		entry: import("../../../../../shared/queue-utils.js").QueuedMessageEntry;
	}[] {
		return this.parkedQueueState;
	}

	setCompaction(next: ConversationCompaction | null): boolean {
		const before = this.compactionState;
		const same =
			before === null || next === null
				? before === next
				: before.reason === next.reason && before.startedAt === next.startedAt && before.phase === next.phase;
		if (same) return false;
		this.compactionState = next;
		return true;
	}

	compactionView(): { reason: string; startedAt: number } | null {
		const gate = this.compactionState;
		return gate?.phase === "running" ? { reason: gate.reason, startedAt: gate.startedAt } : null;
	}

	beginPromptProjection(userMessageIds: readonly string[]): void {
		if (this.promptBaseline === null) this.promptBaseline = new Set(userMessageIds);
		if (this.promptClientIds.size === 0) return;
		const alive = new Set(userMessageIds);
		for (const id of this.promptClientIds.keys()) if (!alive.has(id)) this.promptClientIds.delete(id);
	}

	claimPromptClientId(messageId: string): string | undefined {
		const known = this.promptClientIds.get(messageId);
		if (known) return known;
		if (this.promptBaseline?.has(messageId)) return undefined;
		const next = this.queues.takeDelivery();
		if (!next?.clientId) return undefined;
		this.promptClientIds.set(messageId, next.clientId);
		return next.clientId;
	}

	get retry(): ConversationRetry | null {
		return this.retryState;
	}

	setRetry(next: ConversationRetry | null): boolean {
		const before = this.retryState;
		const same =
			before === null || next === null
				? before === next
				: before.attempt === next.attempt &&
					before.maxAttempts === next.maxAttempts &&
					before.delayMs === next.delayMs &&
					before.errorMessage === next.errorMessage;
		if (same) return false;
		this.retryState = next;
		return true;
	}
}

class ConversationPhaseError extends Error {
	constructor(conv: Conversation) {
		super(`conversation ${conv.meta.id} cannot start a turn in phase ${conv.phase}`);
		this.name = "ConversationPhaseError";
	}
}

export function normalizeTitle(title: string | undefined): string {
	const text = (title ?? "").trim();
	return text || DEFAULT_CONV_TITLE;
}
