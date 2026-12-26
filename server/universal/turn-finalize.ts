/**
 * 回合收尾：撤掉回合、结算原生子代理与用量、关孤儿工具调用、落盘并接续排队输入。
 * 从 universal-session.ts 拆出；会话字段与副作用仍归 UniversalSession（端口 TurnFinalizeHost）。
 */
import type { AgentTurnMeta } from "./driver-base.js";
import {
	acpSubagentCardId,
	noteAcpSubagentTurnEnd,
	settleAcpSubagentsAtTurnEnd,
	type AcpSubagentRuntimeHost,
} from "./acp-subagent-runtime.js";
import { finishTurnTiming } from "../turn-timing.js";
import { lastAssistantOutcome, lastAssistantText } from "../core/runtime/plugin-run-timing.js";
import { closeOrphanToolCalls, type ActiveUniversalTurn } from "./turn-plan.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";

export interface TurnFinalizeHost {
	activeTurn(conversationId: string): ActiveUniversalTurn | undefined;
	activeTurnCount(): number;
	deleteActiveTurn(conversationId: string): void;
	isDisposed(): boolean;
	snapshotTimer(): NodeJS.Timeout | null;
	setSnapshotTimer(timer: NodeJS.Timeout | null): void;
	cancelQuestions(conversationId: string, reason: string): void;
	onRunEvent(event: {
		type: "run_end";
		conversationId: string;
		clientId: string;
		sessionId?: string;
		runId: string;
		at: number;
		/** 这一轮的结局（失败/中止/正常），插件只凭它区分「真的完成但无正文」与「失败」。 */
		stopReason?: string;
		errorMessage?: string;
		isError?: boolean;
		/** 本轮最终 assistant 正文（通用投递据此收口 result 信封）。 */
		text?: string;
	}): void;
	clientId(): string;
	acpHost(): AcpSubagentRuntimeHost;
	flushAssistantStretch(turn: ActiveUniversalTurn): void;
	ensureStats(conv: UniversalConversation): UniversalConversationStats;
	settleTurnCost(conv: UniversalConversation, driver: ActiveUniversalTurn["driver"], meta: AgentTurnMeta): number;
	applyContextUsage(conv: UniversalConversation, tokens: number | null, contextWindow: number | undefined): void;
	pushSlashCommands(): Promise<void> | void;
	queueWrite(cwd: string, conv: UniversalConversation): void;
	rememberMarkerOrigin(id: string, origin: { conv: UniversalConversation; cwd: string }): void;
	handleAssistantText(conversationId: string, text: string): Promise<void> | void;
	/** 某条会话收尾：活动会话走正常出帧，后台会话只刷新客户端缓存。 */
	flushSnapshotForConversation(conversationId: string): void;
	refreshSessions(): Promise<void> | void;
	prompt(
		text: string,
		attachments?: unknown,
		queued?: unknown,
		conv?: UniversalConversation,
		mode?: string,
		clientId?: string,
		controllerId?: string,
	): Promise<void> | void;
}

export function finalizeUniversalTurn(host: TurnFinalizeHost, turn: ActiveUniversalTurn, meta?: AgentTurnMeta): void {
	if (host.activeTurn(turn.conv.id) !== turn) return;
	if (turn.checkpointTimer) {
		clearTimeout(turn.checkpointTimer);
		turn.checkpointTimer = null;
	}
	host.cancelQuestions(turn.conv.id, "Turn ended");
	turn.turnTimer.end();
	turn.turnTimer.clear();
	host.onRunEvent({
		type: "run_end",
		conversationId: turn.conv.id,
		clientId: host.clientId(),
		sessionId: turn.conv.driverSessionId,
		runId: turn.runId,
		at: Date.now(),
		text: lastAssistantText(turn.conv.messages),
		// 结局只从本会话的最后一条 assistant 消息取（错误气泡带 stopReason/errorMessage），
		// 中止则看本轮的 abort 信号：消息里可能没有任何痕迹。
		...lastAssistantOutcome(turn.conv.messages, { aborted: turn.abortController?.signal?.aborted === true }),
	});
	host.deleteActiveTurn(turn.conv.id);
	// 在 settle 之前数：settle 会把仍 streaming 的原生子行标成 unknown。
	noteAcpSubagentTurnEnd(host.acpHost(), turn.conv.id);
	// The ACP connection stays open after this turn. If native children are still live,
	// the turn ended for the user but not for them: keep their rows/cards live and settle
	// them only when they finish (or when a forced close arrives).
	// 原生子代理的活性只有一个来源（驱动 → 槽），回合收尾、孤儿收口、保活结算都用这一份，
	// 不再另外走会话表再算一遍「谁还在跑」。
	const liveNativeChildren = turn.driver.liveSubagentSessionIds?.() ?? [];
	// 还有活子代理就把结算推迟，否则当场结算（规则本体在 `acp-subagent-runtime.ts`）。
	settleAcpSubagentsAtTurnEnd(host.acpHost(), turn.conv.id, liveNativeChildren, turn.settleSubagents);
	// A terminal frame that never arrived must not leave a banner (or a compaction
	// gate) behind; the turn is over either way.
	turn.compaction = undefined;
	if (host.activeTurnCount() === 0 && host.snapshotTimer()) {
		clearTimeout(host.snapshotTimer()!);
		host.setSnapshotTimer(null);
	}

	const conv = turn.conv;
	host.flushAssistantStretch(turn);
	// 从**本回合第一段** assistant 消息往后扫（只收本回合，不重扫历史）。
	// 插队会把回合切成多段，用最后一段当起点会漏掉前面几段里的孤儿调用（#1113 的老形态）。
	// 仍在跑的原生子代理卡不算孤儿：连接还会给它结果，不能提前写 `interrupted`。
	closeOrphanToolCalls(conv, turn.stretchStartId, new Set(liveNativeChildren.map(acpSubagentCardId)));

	const stats = host.ensureStats(conv);

	if (meta?.usage) {
		const u = meta.usage;
		stats.tokens.input += u.inputTokens ?? 0;
		stats.tokens.output += u.outputTokens ?? 0;
		stats.tokens.cacheRead += u.cacheReadTokens ?? 0;
		stats.tokens.cacheWrite += u.cacheWriteTokens ?? 0;
		stats.tokens.total = stats.tokens.input + stats.tokens.output;

		stats.cost += host.settleTurnCost(conv, turn.driver, meta);
		const reportedWin = meta.contextWindow ?? u.contextWindow;
		const promptTokens = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
		const turnOutput = u.outputTokens ?? 0;
		const totalCtx = meta.contextTokens ?? u.contextTokens ?? (promptTokens > 0 ? promptTokens + turnOutput : null);
		// 回合结束以最终值为准：回合中途的 `onUsageUpdate` 先上屏，这里覆盖一次。
		host.applyContextUsage(conv, totalCtx, reportedWin);
	}

	if (typeof (turn.driver as any).getActiveSessionId === "function") {
		const activeSid = (turn.driver as any).getActiveSessionId();
		if (activeSid && conv.driverSessionId !== activeSid) {
			conv.driverSessionId = activeSid;
		}
	}
	if (turn.driver.consumeSlashCommandsChanged?.()) void host.pushSlashCommands();

	finishTurnTiming(conv);
	conv.updatedAt = Date.now();
	if (!conv.isEphemeral) {
		host.queueWrite(turn.cwd, conv);
	}
	const finalText = turn.markerText;
	if (finalText && finalText.includes("[[")) {
		host.rememberMarkerOrigin(conv.id, { conv, cwd: turn.cwd });
		void host.handleAssistantText(conv.id, finalText);
	}
	host.flushSnapshotForConversation(conv.id);
	void host.refreshSessions();

	const next =
		turn.steeringQueue.length > 0
			? turn.steeringQueue.shift()!
			: turn.followUpQueue.length > 0
				? turn.followUpQueue.shift()!
				: undefined;
	if (!host.isDisposed() && next) {
		host.flushSnapshotForConversation(conv.id);
		void host.prompt(
			next.text,
			next.payloadAttachments ?? next.attachments,
			undefined,
			conv,
			"",
			next.clientId,
			next.controllerId,
		);
	}
}
