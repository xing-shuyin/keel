/**
 * ACP 原生子代理的**运行态**：从 `universal-session.ts` 搬出来的那一簇「子会话行 + 卡片 + 重放」。
 *
 * 为什么单列一个邻居文件：原生子代理（Claude/Codex 的 ACP 会话）在宿主这边是一条**临时对话行**
 * 加一张合成卡片，另有一层「什么时候该从 `session/load` 重放」的节流与幂等。它有自己的三个不变量
 * （子行只活在内存、卡片是合成的、重放每个 driver session 只试一次），却和会话主体的 5000 行混在一起，
 * 改一处要读半个文件。
 *
 * 分家口径：**状态仍归 `UniversalSession`**（`conversations` / 重放状态 / 当前对话），这里只拿一个
 * 端口 `AcpSubagentRuntimeHost` 读写；判定、事件回流、卡片结算全在这份文件里，因此它是真实现而不是
 * 转发层。
 */
import { randomUUID } from "node:crypto";
import type { AgentEventSink, AgentSubagentInfo, AgentSubagentSink, BaseAgentDriver } from "./driver-base.js";
import type { UiContentBlock, UiMessage, UiTextBlock } from "../protocol.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import { CONVERSATION_TOOL_NAME, type SubagentState } from "../subagents.js";
import { pick } from "../i18n.js";
import { applyToolCallArgs, argumentsField, makeToolCallBlock } from "./turn-plan.js";

/** `session/load` 重放的运行态：在途 / 已试过 / 供 prompt 等待的 promise / 抖动定时器与待办 id。 */
export interface AcpReplayState {
	inFlight: Set<string>;
	attempts: Set<string>;
	promises: Map<string, Promise<unknown>>;
	timer: NodeJS.Timeout | null;
	pending: string | null;
}

export function createAcpReplayState(): AcpReplayState {
	return { inFlight: new Set(), attempts: new Set(), promises: new Map(), timer: null, pending: null };
}

/**
 * 这一簇需要宿主提供的东西：状态表直接给（同一张 Map），其余按读时求值给函数
 * （`cwd` / `lang` / 当前对话都会在工作区切换时变，闭包捕获值会拿到旧世界）。
 */
export interface AcpSubagentRuntimeHost {
	/** 全部对话（含临时 ACP 子行）。 */
	conversations: Map<string, UniversalConversation>;
	/** 重放运行态（宿主持有，本文件只推它）。 */
	acpReplay: AcpReplayState;
	getActiveConvId(): string;
	setActiveConvId(id: string): void;
	cwd(): string;
	lang(): string;
	currentModel(): string;
	isDisposed(): boolean;
	defaultDriver(): BaseAgentDriver;
	conversationDriverOf(convId: string): BaseAgentDriver | undefined;
	conversationDriver(conv: UniversalConversation): BaseAgentDriver;
	hasActiveTurn(convId: string): boolean;
	emptyStats(): UniversalConversationStats;
	emitConversations(): void;
	flushSnapshot(): void;
	scheduleThrottledSnapshot(forceFull?: boolean): void;
	releaseUiBridge(convId: string): void;
	/** Wake `wait_all` when a native child settles (it may settle after its parent turn). */
	notifySubagentWaitListeners?(): void;
}

export function acpSubagentConversationId(sessionId: string): string {
	return `acp-sa-${sessionId}`;
}

/**
 * 合成卡片在父转录里的 toolCall id。收尾时「哪些卡还在跑、不能写成 interrupted」用的也是这个
 * 函数——两处各拼一遍字符串，改一处就会静默对不上。
 */
export function acpSubagentCardId(sessionId: string): string {
	return `sa-${sessionId}`;
}

/** Text of the ACP `session_message` content blocks the transcript can render today. */
export function subagentContentText(content: unknown[]): string {
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as Record<string, unknown>;
		if (item.type === "text" && typeof item.text === "string" && item.text.trim()) parts.push(item.text);
	}
	return parts.join("\n").trim();
}

/** ACP child work state -> the host's conversation flags. */
export function subagentStateFlags(info: AgentSubagentInfo): {
	streaming: boolean;
	state: SubagentState;
	error?: string;
	unknown?: boolean;
} {
	const state = info.state;
	if (!state?.state || state.state === "running" || state.state === "requires_action") {
		return { streaming: true, state: "running" };
	}
	if (state.state === "unknown") return { streaming: false, state: "unknown", unknown: true };
	if (state.state === "idle") {
		if (state.stopReason === "cancelled") return { streaming: false, state: "canceled" };
		if (state.stopReason === "error") {
			return { streaming: false, state: "done", error: state.error?.message ?? "Subagent failed" };
		}
		return { streaming: false, state: "done" };
	}
	return { streaming: false, state: "done" };
}

export interface AcpSubagentCardHost {
	append(block: UiContentBlock): void;
	pushResult(message: UiMessage): void;
	touch(): void;
}

/** The parent transcript's card for one native subagent (the Task call the adapter hides). */
export interface AcpSubagentCard {
	replied: boolean;
	setPrompt(text: string): void;
	reply(text: string): void;
	finish(output?: string, error?: string): void;
	/** The connection ended while the child still ran: settle the card without claiming success. */
	finishUnknown(reason?: string): void;
}

/**
 * Synthesize the card the engine no longer sends: with native subagent sessions the adapter
 * replaces the Agent/Task tool call with `session_message`s. The card keeps the delegation
 * visible in the parent transcript and its `convId` is what the existing subagent inspector
 * uses for its "switch conversation" action.
 */
export function makeAcpSubagentCard(
	host: AcpSubagentCardHost,
	childConvId: string,
	info: AgentSubagentInfo,
): AcpSubagentCard {
	const cardId = acpSubagentCardId(info.sessionId);
	const args: Record<string, unknown> = {
		action: "spawn",
		prompt: "",
		type: info.description?.trim() || "general",
		convId: childConvId,
	};
	const block: UiContentBlock = {
		type: "toolCall",
		id: cardId,
		name: CONVERSATION_TOOL_NAME,
		...argumentsField(args),
	};
	host.append(block);
	let finished = false;
	let result: UiMessage | null = null;
	const card: AcpSubagentCard = {
		replied: false,
		setPrompt(text) {
			const prompt = text.trim();
			if (!prompt) return;
			args.prompt = prompt;
			const next = argumentsField(args);
			if (next.argumentsText === undefined) delete block.argumentsText;
			else block.argumentsText = next.argumentsText;
			host.touch();
		},
		reply(text) {
			card.replied = true;
			// 子代理的最终答复可能晚于 idle 到达（hand-back / launch result）；优先用它覆盖
			// 已经按子代理最后一段文本结算过的卡片输出。
			if (result) {
				const body = text.trim();
				result.content = body ? [{ type: "text", text: body }] : [];
				result.isError = false;
				host.touch();
				return;
			}
			card.finish(text);
		},
		finish(output, error) {
			if (finished) return;
			finished = true;
			const text = (output ?? error ?? "").trim();
			result = {
				id: `t-${cardId}`,
				role: "toolResult",
				toolCallId: cardId,
				content: text ? [{ type: "text", text }] : [],
				isError: Boolean(error),
				timestamp: Date.now(),
			};
			host.pushResult(result);
			host.touch();
		},
		finishUnknown(reason) {
			if (finished || card.replied) return;
			finished = true;
			// 结果未知要给用户一个原因：空结果卡片只会让人以为子代理什么都没做。
			const text = reason?.trim() ?? "";
			host.pushResult({
				id: `t-${cardId}`,
				role: "toolResult",
				toolCallId: cardId,
				content: text ? [{ type: "text", text }] : [],
				isError: false,
				timestamp: Date.now(),
			});
			host.touch();
		},
	};
	return card;
}

export function getLiveSubagentsCount(session: AcpSubagentRuntimeHost): number {
	let count = 0;
	for (const conv of session.conversations.values()) {
		if (conv.isSubagent && conv.subagentStreaming) {
			count++;
		}
	}
	return count;
}

/** 父回合结束时仍在自己跑的 ACP 原生子会话，按宿主最后看到的状态记一份。 */
export interface AcpSubagentTurnCensus {
	live: number;
	children: Array<{
		depth: number;
		ageMs: number;
		idleMs: number;
		state: SubagentState;
		cancelable: boolean;
	}>;
}

export interface AcpSubagentCensusStats {
	turns: number;
	turnsWithLive: number;
	liveTotal: number;
	maxLive: number;
	last: AcpSubagentTurnCensus | null;
}

const censusBySession = new WeakMap<AcpSubagentRuntimeHost, AcpSubagentCensusStats>();

function censusStatsOf(session: AcpSubagentRuntimeHost): AcpSubagentCensusStats {
	let stats = censusBySession.get(session);
	if (!stats) {
		stats = { turns: 0, turnsWithLive: 0, liveTotal: 0, maxLive: 0, last: null };
		censusBySession.set(session, stats);
	}
	return stats;
}

/** Read-only view for diagnostics/tests; no titles or prompts, only numeric liveness. */
export function acpSubagentCensusStats(session: AcpSubagentRuntimeHost): AcpSubagentCensusStats {
	return { ...censusStatsOf(session) };
}

/**
 * 数一遍「父回合结束时仍活着的 ACP 原生子会话」。
 *
 * 只能回答**有多少活在切断的瞬间**：连接一关，adapter 不再发任何子会话事件，
 * 宿主无从知道它们之后还会跑多久。要回答「再给多久能跑完」，得先让连接跨回合保住
 * （#1149 的 H1 / `AcpSessionSlot`）。这里先量频率与规模，供后面的 drain 预算取值。
 */
export function censusLiveAcpSubagents(
	session: AcpSubagentRuntimeHost,
	rootConvId: string,
	now = Date.now(),
): AcpSubagentTurnCensus {
	const depth = new Map<string, number>([[rootConvId, 0]]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const conv of session.conversations.values()) {
			if (!conv.subagentParentId || depth.has(conv.id)) continue;
			const parentDepth = depth.get(conv.subagentParentId);
			if (parentDepth === undefined) continue;
			depth.set(conv.id, parentDepth + 1);
			grew = true;
		}
	}
	const children: AcpSubagentTurnCensus["children"] = [];
	for (const [id, d] of depth) {
		if (id === rootConvId) continue;
		const conv = session.conversations.get(id);
		// 只认带 engine session id 的原生子行：pi 引擎的子代理是独立 driver，寿命归它自己。
		if (!conv?.subagentAcpSessionId || !conv.subagentStreaming) continue;
		children.push({
			depth: d,
			ageMs: Math.max(0, now - conv.createdAt),
			idleMs: Math.max(0, now - conv.updatedAt),
			state: conv.subagentState ?? "running",
			cancelable: Boolean(conv.subagentCancelable),
		});
	}
	return { live: children.length, children };
}

function censusLogEnabled(): boolean {
	const raw = process.env.KEEL_ACP_SUBAGENT_CENSUS?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

/**
 * 记录一次父回合收尾。必须在 `settleSubagents` 之前调用：那一步会把仍 streaming 的子行
 * 标成 unknown，之后就数不到「被切断时还活着」的数量了。
 */
export function noteAcpSubagentTurnEnd(session: AcpSubagentRuntimeHost, rootConvId: string): AcpSubagentTurnCensus {
	const census = censusLiveAcpSubagents(session, rootConvId);
	const stats = censusStatsOf(session);
	stats.turns++;
	stats.last = census;
	if (census.live > 0) {
		stats.turnsWithLive++;
		stats.liveTotal += census.live;
		stats.maxLive = Math.max(stats.maxLive, census.live);
	}
	if (censusLogEnabled()) {
		// 一行一个 JSON：便于把正式使用中的日志直接聚合出频率与规模。
		console.info(
			`[acp-subagent] turn-end ${JSON.stringify({
				live: census.live,
				turns: stats.turns,
				turnsWithLive: stats.turnsWithLive,
				liveTotal: stats.liveTotal,
				maxLive: stats.maxLive,
				children: census.children,
			})}`,
		);
	}
	return census;
}

/** Create (or reuse) the host conversation for one ACP native child session. */
export function ensureAcpSubagentConversation(
	session: AcpSubagentRuntimeHost,
	parentConv: UniversalConversation,
	info: AgentSubagentInfo,
): UniversalConversation {
	const id = acpSubagentConversationId(info.sessionId);
	const existing = session.conversations.get(id);
	if (existing) {
		let changed = false;
		const title = info.title?.trim();
		if (title && existing.title !== title) {
			existing.title = title;
			changed = true;
		}
		if (existing.subagentParentId !== parentConv.id) {
			existing.subagentParentId = parentConv.id;
			changed = true;
		}
		if (existing.subagentAcpSessionId !== info.sessionId) {
			existing.subagentAcpSessionId = info.sessionId;
			changed = true;
		}
		if (info.capabilities) {
			const cancelable = Boolean(info.capabilities.cancel);
			if (existing.subagentCancelable !== cancelable) {
				existing.subagentCancelable = cancelable;
				changed = true;
			}
		}
		if (changed) session.emitConversations();
		return existing;
	}
	const now = Date.now();
	const conv: UniversalConversation = {
		id,
		// 子代理可以在 worktree 里跑，但点开它的只读转录不能把用户的工作区切走。
		cwd: parentConv.cwd ?? session.cwd(),
		title: info.title?.trim() || info.description?.trim() || pick(session.lang(), "子代理", "Subagent"),
		createdAt: now,
		updatedAt: now,
		messages: [],
		isEphemeral: true,
		isSubagent: true,
		subagentType: info.description?.trim() || "general",
		subagentPrompt: "",
		subagentParentId: parentConv.id,
		subagentState: info.replaying ? "unknown" : "running",
		subagentStreaming: !info.replaying,
		subagentReadOnly: true,
		subagentAcpSessionId: info.sessionId,
		subagentCancelable: Boolean(info.capabilities?.cancel),
		subagentUnknown: Boolean(info.replaying),
		stats: session.emptyStats(),
	};
	session.conversations.set(id, conv);
	session.emitConversations();
	return conv;
}

/**
 * The event sink for one native child conversation. It owns the child's transcript and
 * creates a nested card/sink for each subagent the child itself launches.
 */
export function createAcpSubagentSink(
	session: AcpSubagentRuntimeHost,
	childConv: UniversalConversation,
	info: AgentSubagentInfo,
	isCurrent: () => boolean,
	card: AcpSubagentCard | null,
): AgentSubagentSink {
	let assistantMsg: UiMessage | null = null;
	let lastText = "";
	const startedTools = new Set<string>();
	const endedTools = new Set<string>();
	const childCards = new Map<string, AcpSubagentCard>();
	const touch = () => {
		childConv.updatedAt = Date.now();
		if (session.getActiveConvId() === childConv.id) session.scheduleThrottledSnapshot(true);
	};
	const ensureAssistant = (): UiMessage => {
		if (!assistantMsg) {
			assistantMsg = {
				id: `a-${Date.now()}-${randomUUID().slice(0, 6)}`,
				role: "assistant",
				content: [],
				timestamp: Date.now(),
				model: session.currentModel(),
			};
			childConv.messages.push(assistantMsg);
		}
		return assistantMsg;
	};
	const host: AcpSubagentCardHost = {
		append: (block) => {
			ensureAssistant().content.push(block);
		},
		pushResult: (message) => {
			childConv.messages.push(message);
		},
		touch,
	};

	return {
		onState: (next) => {
			if (!isCurrent()) return;
			const flags = subagentStateFlags(next);
			if (next.replaying || flags.unknown) {
				childConv.subagentStreaming = false;
				childConv.subagentState = "unknown";
				childConv.subagentUnknown = true;
			} else {
				childConv.subagentStreaming = flags.streaming;
				childConv.subagentState = flags.state;
				childConv.subagentUnknown = false;
				if (flags.error) childConv.subagentError = flags.error;
				if (flags.state === "canceled") childConv.subagentCanceled = true;
			}
			if (next.title?.trim()) childConv.title = next.title.trim();
			if (next.capabilities) childConv.subagentCancelable = Boolean(next.capabilities.cancel);
			childConv.updatedAt = Date.now();
			session.emitConversations();
			if (session.getActiveConvId() === childConv.id) session.flushSnapshot();
			// 重放里的 idle 是历史状态，不能据此结算卡片；真正的当前状态在 load 响应之后。
			if (!flags.streaming && !next.replaying) {
				if (card && !card.replied) card.finish(lastText || undefined, flags.error);
				assistantMsg = null;
				lastText = "";
				// A background child may settle after its parent turn ended; wake any waiter.
				session.notifySubagentWaitListeners?.();
			}
		},
		onTextDelta: (delta) => {
			if (!isCurrent() || !delta) return;
			lastText += delta;
			const message = ensureAssistant();
			const last = message.content.at(-1);
			if (last?.type === "text") (last as UiTextBlock).text += delta;
			else message.content.push({ type: "text", text: delta });
			touch();
		},
		onThinkingDelta: (delta) => {
			if (!isCurrent() || !delta) return;
			const message = ensureAssistant();
			const last = message.content.at(-1);
			if (last?.type === "thinking") (last as { thinking: string }).thinking += delta;
			else message.content.push({ type: "thinking", thinking: delta });
			touch();
		},
		onToolStart: (callId, toolName, args) => {
			if (!isCurrent() || !callId || startedTools.has(callId)) return;
			startedTools.add(callId);
			ensureAssistant().content.push(makeToolCallBlock(callId, toolName, args));
			touch();
		},
		onToolArgs: (callId, args) => {
			if (!isCurrent() || !callId) return;
			if (applyToolCallArgs(assistantMsg?.content, callId, args)) touch();
		},
		// 子会话目前只保留最终输出；声明该方法避免驱动把每个 partial update 当成新的
		// tool_call（那会重复调用 onToolStart）。
		onToolUpdate: () => {},
		onToolEnd: (callId, result) => {
			if (!isCurrent() || !callId || endedTools.has(callId)) return;
			endedTools.add(callId);
			if (!startedTools.has(callId)) {
				startedTools.add(callId);
				ensureAssistant().content.push(makeToolCallBlock(callId, "tool", undefined));
			}
			const text = result.output ?? result.error ?? "";
			childConv.messages.push({
				id: `t-${callId}`,
				role: "toolResult",
				toolCallId: callId,
				content: text ? [{ type: "text", text }] : [],
				isError: Boolean(result.error),
				timestamp: Date.now(),
			});
			touch();
		},
		onMessage: (message) => {
			if (!isCurrent()) return;
			const text = subagentContentText(message.content);
			const mySession = info.sessionId;
			const sender = message.senderSessionId;
			const recipient = message.recipientSessionId;
			if (recipient === mySession && sender !== mySession) {
				// 这是父会话发来的委派 prompt（或 steer），在子转录里开一个新回合。
				if (!text) return;
				childConv.messages.push({
					id: `u-${Date.now()}-${randomUUID().slice(0, 6)}`,
					role: "user",
					content: [{ type: "text", text }],
					timestamp: Date.now(),
				});
				if (!childConv.subagentPrompt) childConv.subagentPrompt = text;
				assistantMsg = null;
				lastText = "";
				touch();
				return;
			}
			if (sender === mySession && recipient) {
				childCards.get(recipient)?.setPrompt(text);
				return;
			}
			if (recipient === mySession && sender) {
				childCards.get(sender)?.reply(text);
			}
		},
		onSubagentSpawned: (next) => {
			if (!isCurrent()) return undefined;
			const grandConv = ensureAcpSubagentConversation(session, childConv, next);
			// 子会话在重放前已被清空并重建，所以重放时补卡片不会重复；主会话则由上方
			// 的 root 分支跳过，因为它的历史已经在 keel 自己的转录里。
			const grandCard = makeAcpSubagentCard(host, grandConv.id, next);
			childCards.set(next.sessionId, grandCard);
			return createAcpSubagentSink(session, grandConv, next, isCurrent, grandCard);
		},
	};
}

/** Native child conversation ids the saved root transcript's synthesized cards point at. */
export function expectedAcpChildConvIds(conv: UniversalConversation): Set<string> {
	const ids = new Set<string>();
	for (const message of conv.messages) {
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== CONVERSATION_TOOL_NAME) continue;
			const text = block.argumentsText;
			if (typeof text !== "string" || !text.includes("acp-sa-")) continue;
			try {
				const args = JSON.parse(text) as { convId?: unknown };
				if (typeof args.convId === "string" && args.convId.startsWith("acp-sa-")) ids.add(args.convId);
			} catch {}
		}
	}
	return ids;
}

export function scheduleAcpReplay(session: AcpSubagentRuntimeHost, convId: string): void {
	if (session.isDisposed()) return;
	if (session.acpReplay.timer) clearTimeout(session.acpReplay.timer);
	session.acpReplay.pending = convId;
	session.acpReplay.timer = setTimeout(() => {
		session.acpReplay.timer = null;
		const id = session.acpReplay.pending;
		session.acpReplay.pending = null;
		if (id) maybeReplayAcpSubagents(session, id);
	}, 250);
	session.acpReplay.timer.unref?.();
}

/**
 * A historical root conversation references native child rows that no longer exist in
 * memory (children are ephemeral). Rebuild them once from `session/load` replay, without
 * starting a prompt turn. Skipped while the conversation runs, when the rows are still
 * live, when the engine is not ACP, and after one successful/failed attempt per session.
 */
export function maybeReplayAcpSubagents(session: AcpSubagentRuntimeHost, convId: string): void {
	if (session.isDisposed()) return;
	const conv = session.conversations.get(convId);
	if (!conv || conv.isSubagent || !conv.driverSessionId) return;
	if (session.hasActiveTurn(conv.id)) return;
	const expected = expectedAcpChildConvIds(conv);
	if (expected.size === 0) return;
	for (const id of expected) {
		if (session.conversations.has(id)) return; // rows are still live: nothing to rebuild
	}
	const key = `${conv.id}:${conv.driverSessionId}`;
	if (session.acpReplay.inFlight.has(key) || session.acpReplay.attempts.has(key)) return;
	const known = session.conversationDriverOf(conv.id) ?? session.defaultDriver();
	if (known.capabilities.supportsSubagents !== true) return;
	const driver = session.conversationDriver(conv);
	if (driver.capabilities.supportsSubagents !== true) return;
	const isCurrent = () => !session.isDisposed() && session.conversations.has(conv.id);
	const sink: AgentEventSink = {
		onTextDelta: () => {},
		onThinkingDelta: () => {},
		onToolStart: () => {},
		onToolUpdate: () => {},
		onToolEnd: () => {},
		onTurnComplete: () => {},
		onError: () => {},
		supportsApproval: false,
		onSubagentReset: () => {
			if (isCurrent()) removeAcpSubagentConversations(session, conv.id);
		},
		onSubagentSpawned: (info) => {
			if (!isCurrent()) return undefined;
			const childConv = ensureAcpSubagentConversation(session, conv, info);
			return createAcpSubagentSink(session, childConv, info, isCurrent, null);
		},
		// The root transcript is keel's own store; replay views must not duplicate it.
		onSubagentMessage: () => {},
	};
	const replay = driver.replaySession?.(conv.driverSessionId, sink);
	if (!replay) return;
	session.acpReplay.attempts.add(key);
	session.acpReplay.inFlight.add(key);
	const tracked = replay
		.then((outcome) => {
			session.acpReplay.inFlight.delete(key);
			if (outcome === "replayed") {
				session.emitConversations();
				session.flushSnapshot();
				return;
			}
			session.acpReplay.attempts.delete(key);
			// `skipped` = 活连接/活子行已经是事实源，现有行不能动；只有 `failed`（重放半途失败）
			// 才是「行是半成品，删掉重来」。两者混成一个 false 就会把活着的子行删掉。
			if (outcome === "failed") removeAcpSubagentConversations(session, conv.id);
		})
		.catch(() => {
			session.acpReplay.inFlight.delete(key);
			session.acpReplay.attempts.delete(key);
			removeAcpSubagentConversations(session, conv.id);
		})
		.finally(() => {
			if (session.acpReplay.promises.get(conv.id) === tracked) session.acpReplay.promises.delete(conv.id);
		});
	session.acpReplay.promises.set(conv.id, tracked);
}

/**
 * 「回合已经结束，但连接还养着原生子代理」时被推迟的结算回调。
 *
 * 为什么和卡片放在一起：它们是同一件事的三段——谁还活着（`liveChildSessions`）、谁在等结算、
 * 结果落在哪张卡上。这份簿记原来挂在宿主的字段里，于是「什么时候把子行标成 unknown」有两个
 * 记忆点；挪到这里之后，规则只有这一个文件在回答。
 *
 * 与 `censusBySession` 同一套：用 WeakMap 挂在宿主持有者上，宿主没了它就没了。
 */
type AcpDeferredSettle = (reason?: string) => void;

const deferredSettlesBySession = new WeakMap<AcpSubagentRuntimeHost, Map<string, Set<AcpDeferredSettle>>>();

function deferredSettlesOf(session: AcpSubagentRuntimeHost): Map<string, Set<AcpDeferredSettle>> {
	let map = deferredSettlesBySession.get(session);
	if (!map) {
		map = new Map();
		deferredSettlesBySession.set(session, map);
	}
	return map;
}

/**
 * 回合收尾：连接保活时还有活子代理，就别当场结算——它们的结果还会回来。
 * 没有活子代理就是普通回合结束：当场结算，并把之前攒下的旧回调一起丢掉（它们等的连接已经换了）。
 */
export function settleAcpSubagentsAtTurnEnd(
	session: AcpSubagentRuntimeHost,
	rootConvId: string,
	liveChildIds: readonly string[],
	settle: AcpDeferredSettle | undefined,
): void {
	if (!settle) return;
	if (liveChildIds.length === 0) {
		settle();
		deferredSettlesOf(session).delete(rootConvId);
		return;
	}
	const map = deferredSettlesOf(session);
	let settlers = map.get(rootConvId);
	if (!settlers) {
		settlers = new Set();
		map.set(rootConvId, settlers);
	}
	settlers.add(settle);
}

/** 连接被强制关闭：把所有推迟的结算跑掉（带原因），并清表。重复调用不会重放。 */
export function runDeferredAcpSettles(session: AcpSubagentRuntimeHost, rootConvId: string, reason?: string): void {
	const map = deferredSettlesOf(session);
	const settlers = map.get(rootConvId);
	if (!settlers) return;
	map.delete(rootConvId);
	for (const settle of settlers) settle(reason);
}

/** 只清不跑：重放 / 重置会重建子行，旧回调不该再往旧卡片里写。 */
export function dropDeferredAcpSettles(session: AcpSubagentRuntimeHost, rootConvId: string): void {
	deferredSettlesOf(session).delete(rootConvId);
}

/** Discard the in-memory children of a conversation before its history is replayed. */
export function removeAcpSubagentConversations(session: AcpSubagentRuntimeHost, rootConvId: string): void {
	const remove = new Set<string>();
	let changed = true;
	while (changed) {
		changed = false;
		for (const conv of session.conversations.values()) {
			if (!conv.subagentParentId || remove.has(conv.id)) continue;
			if (conv.subagentParentId === rootConvId || remove.has(conv.subagentParentId)) {
				remove.add(conv.id);
				changed = true;
			}
		}
	}
	if (remove.size === 0) return;
	for (const id of remove) {
		session.conversations.delete(id);
		session.releaseUiBridge(id);
	}
	// 不走 `activateConversation`：这里是重放/新回合开始前的清场，再排一次重放只会自己打自己。
	if (remove.has(session.getActiveConvId())) session.setActiveConvId(rootConvId);
	session.emitConversations();
	session.flushSnapshot();
}

/** The connection closed while a native child still streamed: do not present it as live. */
export function markAcpSubagentDescendantsUnknown(
	session: AcpSubagentRuntimeHost,
	rootConvId: string,
	reason?: string,
): void {
	const descendants = new Set<string>();
	let changed = true;
	while (changed) {
		changed = false;
		for (const conv of session.conversations.values()) {
			if (!conv.subagentParentId || descendants.has(conv.id)) continue;
			if (conv.subagentParentId === rootConvId || descendants.has(conv.subagentParentId)) {
				descendants.add(conv.id);
				changed = true;
			}
		}
	}
	let touched = false;
	for (const id of descendants) {
		const conv = session.conversations.get(id);
		// 只处理 ACP 原生子会话；pi 引擎的子代理是独立 driver，可能比父回合活得更久。
		if (!conv?.subagentStreaming || !conv.subagentReadOnly) continue;
		conv.subagentStreaming = false;
		conv.subagentState = "unknown";
		conv.subagentUnknown = true;
		if (reason) conv.subagentError = reason;
		conv.updatedAt = Date.now();
		touched = true;
	}
	if (touched) {
		session.emitConversations();
		session.flushSnapshot();
	}
}
