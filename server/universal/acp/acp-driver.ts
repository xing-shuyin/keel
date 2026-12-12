import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentEngineCapabilities, PromptAttachment, SlashCommandInfo } from "../../protocol.js";
import {
	extractPlanStepsFromMarkdown,
	normalizeSolPlanToPlanSteps,
} from "../../../packages/keel/src/adapters/tools/plan-update.js";
import {
	BaseAgentDriver,
	type AgentEventSink,
	type AgentSessionReplayOutcome,
	type AgentSubagentInfo,
	type AgentSubagentMessage,
	type AgentSubagentSink,
	type AgentTurnUsage,
	type InternalMcpEndpoint,
	type SteerOutcome,
} from "../driver-base.js";
import { spawnChildPiped } from "../../spawn-child.js";
import { collectEnabledMcpServers, withInternalMcpServer } from "../engine-mcp.js";
import { isHostOwnedSlashCommand } from "../host-slash-commands.js";
import { AcpConnection, AcpRpcError, DEFAULT_CLIENT_CAPABILITIES } from "./connection.js";
import { AcpSessionSlot, type AcpSessionOrigin, type AcpSessionReleaseReason } from "./acp-session-slot.js";
import {
	acpCompactionSummaryText,
	acpElicitationContent,
	acpUserNote,
	askAcpElicitationQuestions,
	buildAcpPromptContent,
	extractAcpToolArgs,
	extractAcpToolName,
	extractAcpToolOutput,
	formatAcpPermissionResponse,
	formatAcpQuestionAnswersText,
	handleAcpElicitationRequest,
	isAcpExitCodeOnlyOutput,
	parseAcpUsage,
	toAcpMcpServers,
} from "./protocol-helpers.js";
import type {
	AcpAvailableCommand,
	AcpCancelMode,
	AcpClientCapabilities,
	AcpContentBlock,
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpMcpServer,
	AcpPermissionRequestParams,
	AcpPromptResult,
	AcpServerRequest,
} from "./types.js";

export interface AcpLaunchSpec {
	file: string;
	args: string[];
	env?: Record<string, string | undefined>;
}

/**
 * ACP steering extension (v1). Advertised by the agent through
 * `initialize._meta.steering.supported`; the request injects the prompt into the
 * running turn instead of queuing a new `session/prompt`.
 */
const ACP_STEER_METHOD = "_session/steering";

/**
 * `session/load` 的超时。引擎要把历史逐条重放一遍，长会话用默认 30s 会假失败；
 * 实时回合与历史重放必须用同一个值，否则同一操作在不同入口一个能过、一个过不了。
 */
const SESSION_LOAD_TIMEOUT_MS = 120_000;

export interface AcpUpdateContext {
	readonly sessionId: string;
	readonly replaying: boolean;
	readonly sink: AgentEventSink;
}

export interface AcpRequestContext {
	readonly connection: AcpConnection;
	readonly sessionId: string;
	readonly sink: AgentEventSink;
}

interface PendingApprovalEntry {
	params: AcpPermissionRequestParams;
	resolve: (decision: "approve" | "edit" | "deny" | "cancel") => void;
}

interface ActiveAcpRun {
	/** Connection/session/child ownership lives in the slot, not in this per-turn handle. */
	slot: AcpSessionSlot;
	/** The connection generation this run belongs to (null for a one-shot history replay). */
	gen?: AcpGeneration;
	done: Promise<void>;
	cancelled: boolean;
	stopped?: Promise<void>;
}

/**
 * One live ACP connection. It outlives its prompts: the conversation owns it, and the next
 * turn reuses the same process instead of spawning another one. `active` is the turn that
 * currently owns root traffic, `last` is the most recent one and keeps receiving late
 * background traffic while no prompt runs.
 *
 * 这里**不**再持一份 connection：连接与槽状态只归 `AcpSessionSlot`（`slot.connection`）。
 * `released` 是唯一属于**这一代**而非槽的事实：槽跨代复用，关掉一代的同时下一代可能已经开好，
 * 所以「本代已开始关闭」不能从 `slot.state` 读出来。
 */
interface AcpGeneration {
	slot: AcpSessionSlot;
	initResult?: AcpInitializeResult;
	sessionResult?: Record<string, any>;
	/** Shared across turns on this connection: a background child's approval outlives its turn. */
	readonly pendingApprovals: Map<string, PendingApprovalEntry>;
	/**
	 * The sink of the turn that announced each root-level child. Its card lives in that turn's
	 * transcript, so a later turn's dispatcher must not swallow the child's late messages.
	 * 存 sink 而不是整个绑定：路由只需要这一个出口，少钉住一份回合句柄。
	 */
	readonly rootChildOwner: Map<string, AgentEventSink>;
	active: AcpTurnBinding | null;
	last: AcpTurnBinding | null;
	released: boolean;
	releasePromise?: Promise<void>;
	closeNotified: boolean;
}

/**
 * Where one generation routes the frames of one turn: the host sink plus the tool-call
 * lifecycle. The connection dispatcher reads the generation's current binding at frame
 * time, so the next prompt can reuse the same process instead of spawning a new one.
 * 回合句柄（`ActiveAcpRun`）与这里无关：帧路由不需要它，混进来只会变成第二份真相。
 */
interface AcpTurnBinding {
	sink: AgentEventSink;
	dispatch(params: Record<string, any>): void;
	handleRequest(request: AcpServerRequest): Promise<unknown>;
}

/**
 * 空闲回收的默认值（10 分钟）：回合结束后连接留着给下一轮复用，但不能留到天荒地老——
 * adapter 进程（以及 codex 的回环模型代理）是按**对话**常驻的，开 N 个对话就是 N 个进程。
 * 门槛只有一条：`slot.liveChildSessions()` 为空（后台子代理还在跑就不收，那是保活的本意）。
 * `0` / `off` / `false` / `no` 关闭；上限 6 小时（防 env 写出超长定时器）。
 */
function acpIdleReapMs(): number {
	const raw = process.env.KEEL_ACP_IDLE_REAP_MS?.trim();
	if (!raw) return 10 * 60_000;
	if (/^(off|false|no)$/i.test(raw)) return 0;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0) return 10 * 60_000;
	return Math.min(value, 6 * 60 * 60_000);
}

/** 宿主能收到关闭通知的 reason：空闲回收不该有活子行，重放本来就不通知。 */
function notifiableCloseReason(
	reason: AcpSessionReleaseReason,
): "abort" | "dispose" | "connection-lost" | "superseded" | null {
	if (reason === "replay-end" || reason === "idle-reap") return null;
	return reason;
}

interface BridgedTaskCall {
	subagentSessionId: string;
	childSink: AgentSubagentSink;
	info: AgentSubagentInfo;
	promptSent: boolean;
	lastOutput: string;
}

export interface AcpDriverBaseOptions {
	agentDir?: string;
	dataDir?: string;
}

const acpSlashCache = new Map<string, AcpAvailableCommand[]>();

function mergeAcpUsage(prev: AgentTurnUsage | undefined, next: AgentTurnUsage | undefined): AgentTurnUsage | undefined {
	if (!next) return prev;
	if (!prev) return next;
	return {
		inputTokens: (prev.inputTokens ?? 0) + (next.inputTokens ?? 0),
		cacheReadTokens: (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0),
		...(prev.cacheWriteTokens || next.cacheWriteTokens
			? { cacheWriteTokens: (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0) }
			: {}),
		outputTokens: (prev.outputTokens ?? 0) + (next.outputTokens ?? 0),
		...(next.contextTokens !== undefined
			? { contextTokens: next.contextTokens }
			: prev.contextTokens !== undefined
				? { contextTokens: prev.contextTokens }
				: {}),
		...(next.contextWindow !== undefined
			? { contextWindow: next.contextWindow }
			: prev.contextWindow !== undefined
				? { contextWindow: prev.contextWindow }
				: {}),
		// 成本读数是会话累计值（不是每轮增量）：取最后一条，不能相加。
		...(next.costUSD !== undefined
			? { costUSD: next.costUSD, ...(next.costBasis ? { costBasis: next.costBasis } : {}) }
			: prev.costUSD !== undefined
				? { costUSD: prev.costUSD, ...(prev.costBasis ? { costBasis: prev.costBasis } : {}) }
				: {}),
	};
}

/**
 * Merge one `subagent_update` patch into the labels/state the host already has.
 * Omitted fields preserve the previous value (ACP's patch rules); a `null` clears it.
 */
function mergeSubagentInfo(
	prev: AgentSubagentInfo | undefined,
	update: Record<string, any>,
	parentSessionId: string,
	replaying: boolean,
): AgentSubagentInfo {
	const next: AgentSubagentInfo = {
		sessionId: String(update.sessionId),
		parentSessionId,
		replaying,
	};
	if ("title" in update) next.title = typeof update.title === "string" ? update.title : undefined;
	else if (prev?.title !== undefined) next.title = prev.title;
	if ("description" in update)
		next.description = typeof update.description === "string" ? update.description : undefined;
	else if (prev?.description !== undefined) next.description = prev.description;
	if ("cwd" in update) next.cwd = typeof update.cwd === "string" ? update.cwd : null;
	else if (prev && "cwd" in prev) next.cwd = prev.cwd;
	if (update.state && typeof update.state === "object") next.state = update.state;
	else if (prev?.state) next.state = prev.state;
	// `capabilities` is replaced as a whole (never merged); omitted keeps the previous value.
	if ("capabilities" in update) {
		const caps = update.capabilities;
		const cancel = caps && typeof caps === "object" ? (caps as Record<string, unknown>).cancel : undefined;
		next.capabilities = { cancel: Boolean(cancel) };
	} else if (prev?.capabilities) {
		next.capabilities = prev.capabilities;
	}
	return next;
}

function subagentMessageFromUpdate(update: Record<string, any>, replaying: boolean): AgentSubagentMessage {
	const message: AgentSubagentMessage = {
		content: Array.isArray(update.content) ? update.content : [],
		replaying,
	};
	if (typeof update.messageId === "string") message.messageId = update.messageId;
	if (typeof update.senderSessionId === "string") message.senderSessionId = update.senderSessionId;
	if (typeof update.recipientSessionId === "string") message.recipientSessionId = update.recipientSessionId;
	if (typeof update.senderMessageId === "string") message.senderMessageId = update.senderMessageId;
	if (typeof update.recipientMessageId === "string") message.recipientMessageId = update.recipientMessageId;
	return message;
}

interface AcpToolCallTarget {
	onToolStart(callId: string, toolName: string, args: Record<string, unknown>): void;
	onToolArgs?(callId: string, args: Record<string, unknown>): void;
	onToolUpdate?(callId: string, outputDelta: string): void;
	onToolEnd(callId: string, result: { output?: string; error?: string }): void;
}

/**
 * One `session/update` stream's destination: who listens, which session is the root, and whether
 * this frame belongs to a live turn or to a `session/load` replay. **The routing itself is one
 * implementation** (`routeSessionUpdate`) — these flags are the only sanctioned differences.
 */
interface AcpUpdateRouting {
	readonly sink: AgentEventSink;
	/** Root session id; set before `session/new|load` resolves (replayed frames need it to find the root). */
	rootSessionId(): string;
	/** `session/load` replay in flight: the root transcript/tool cards are already in the host store. */
	replaying(): boolean;
	/** This run issued `session/prompt` yet; text before that is the engine's own startup banner. */
	promptIssued(): boolean;
	/** Tool-call lifecycle for this run (live turn or replay — replays rebuild children's streamed output too). */
	readonly tools: AcpToolCallRouter;
	/** Turn usage accumulated by `usage_update`, settled when `session/prompt` returns. */
	readonly usage: {
		contextWindow?: number;
		contextUsed?: number;
		cost?: { amount?: number; currency?: string };
	};
	/**
	 * A root-level native child was announced while this turn was the dispatcher target.
	 * The card lives in that turn's transcript, so remember the owner: a later turn on the
	 * same connection must not swallow the child's prompt/reply messages.
	 */
	readonly onRootChild?: (childSessionId: string) => void;
}

/** Root-only readings of a tool call: a Task call may stand in for a native child, TodoWrite carries the plan. */
interface AcpToolCallHooks {
	bridgeTaskTool?(callId: string, toolName: string, update: Record<string, any>): boolean;
	bridgeSteps?(key: string, toolName: string, update: Record<string, any>): void;
}

/**
 * One ACP tool-call stream → one tool card, whoever is watching.
 *
 * A root turn, a native child's traffic and a `session/load` replay all see the same shapes
 * (`tool_call` → growing `tool_call_update` → `completed`/`failed`), so they share one lifecycle:
 * start on the first frame that names the call, forward only genuinely new arguments, accumulate
 * streamed output (Codex `_meta.terminal_output_delta` is a delta, and the final frame may carry
 * nothing but an exit code), settle exactly once. `trackLifecycle` is off for child traffic and for
 * root history being replayed — there the transcript is rebuilt, not followed live.
 *
 * 单源：重放不要另写一份「够用就行」的卡形态，否则源里补的每一条输出语义都得在副本里再补一次。
 */
class AcpToolCallRouter {
	private readonly started = new Set<string>();
	private readonly ended = new Set<string>();
	/** Last forwarded argument snapshot per call — ACP keeps resending the growing `rawInput`. */
	private readonly argsText = new Map<string, string>();
	private readonly names = new Map<string, string>();
	/** Accumulated streaming output, or the initial `tool_call.content` (Codex FileChangeReporter diffs). */
	private readonly outputChunks = new Map<string, string>();

	constructor(
		private readonly label: string,
		private readonly hooks: AcpToolCallHooks = {},
	) {}

	/** Tool name as the first frames declared it; later frames often omit it. */
	nameOf(key: string, update: Record<string, any>): string {
		const rawName = extractAcpToolName(update);
		if (rawName !== "tool") this.names.set(key, rawName);
		return this.names.get(key) ?? rawName;
	}

	/** Root replay drops the card but keeps the plan board fed: it reads the tool name, not the output. */
	observeName(sessionKey: string, callId: string, update: Record<string, any>): void {
		const key = `${sessionKey}:${callId}`;
		this.hooks.bridgeSteps?.(key, this.nameOf(key, update), update);
	}

	handle(
		sessionKey: string,
		kind: "tool_call" | "tool_call_update",
		update: Record<string, any>,
		targetSink: AcpToolCallTarget,
		trackLifecycle: boolean,
	): void {
		const id = String(update.toolCallId ?? "");
		if (!id) return;
		const key = `${sessionKey}:${id}`;
		const rawName = this.nameOf(key, update);
		if (trackLifecycle && this.hooks.bridgeTaskTool?.(id, rawName, update)) return;
		if (trackLifecycle) this.hooks.bridgeSteps?.(key, rawName, update);
		if (kind === "tool_call") {
			if (!trackLifecycle || !this.started.has(id)) {
				if (trackLifecycle) this.started.add(id);
				targetSink.onToolStart(id, rawName, extractAcpToolArgs(update));
			}
			const initial = extractAcpToolOutput(update, this.label);
			if (initial.output) this.outputChunks.set(key, initial.output);
			if (update.status === "completed" || update.status === "failed") {
				if (!trackLifecycle || !this.ended.has(id)) {
					if (trackLifecycle) this.ended.add(id);
					this.outputChunks.delete(key);
					this.argsText.delete(key);
					this.names.delete(key);
					targetSink.onToolEnd(id, initial);
				}
			}
			return;
		}
		if (trackLifecycle && !this.started.has(id)) {
			this.started.add(id);
			targetSink.onToolStart(id, rawName, extractAcpToolArgs(update));
		} else {
			this.forwardArgs(key, id, update, targetSink);
		}
		if (update.status === "completed" || update.status === "failed") {
			if (trackLifecycle && this.ended.has(id)) return;
			if (trackLifecycle) this.ended.add(id);
			const finalOut = extractAcpToolOutput(update, this.label);
			const accumulated = this.outputChunks.get(key);
			this.outputChunks.delete(key);
			this.argsText.delete(key);
			this.names.delete(key);
			let mergedOutput = finalOut.output;
			if (accumulated) {
				if (!mergedOutput || isAcpExitCodeOnlyOutput(update)) {
					mergedOutput = accumulated;
				} else if (update._meta?.terminal_output_delta || update._meta?.mcp_output_delta) {
					mergedOutput = accumulated + mergedOutput;
				}
			}
			targetSink.onToolEnd(id, {
				...(mergedOutput !== undefined ? { output: mergedOutput } : {}),
				...(finalOut.error !== undefined ? { error: finalOut.error } : {}),
			});
			return;
		}
		if (trackLifecycle && this.ended.has(id)) return;
		const partial = extractAcpToolOutput(update, this.label);
		if (partial.output) {
			if (update._meta?.terminal_output_delta || update._meta?.mcp_output_delta) {
				this.outputChunks.set(key, (this.outputChunks.get(key) ?? "") + partial.output);
			} else {
				this.outputChunks.set(key, partial.output);
			}
			if (typeof targetSink.onToolUpdate === "function") {
				targetSink.onToolUpdate(id, partial.output);
			}
		} else if (!trackLifecycle && typeof targetSink.onToolUpdate !== "function") {
			// Cards are created on the first frame that says anything: an update-only sink would
			// otherwise never grow a card for a call the engine only ever announces mid-stream.
			targetSink.onToolStart(id, extractAcpToolName(update), extractAcpToolArgs(update));
		}
	}

	private forwardArgs(key: string, id: string, update: Record<string, any>, targetSink: AcpToolCallTarget): void {
		if (typeof targetSink.onToolArgs !== "function") return;
		const args = extractAcpToolArgs(update);
		const text = Object.keys(args).length > 0 ? JSON.stringify(args) : "";
		if (text && this.argsText.get(key) !== text) {
			this.argsText.set(key, text);
			targetSink.onToolArgs(id, args);
		}
	}
}

/**
 * Reusable base driver for any Agent Client Protocol (ACP) compliant agent over stdio.
 * Subclasses only need to supply `id`, `name`, `capabilities`, `resolveLaunch`, and any
 * engine-specific model/thinking/extension hooks.
 */
export abstract class AcpAgentDriver extends BaseAgentDriver {
	/**
	 * 内联图片上限：`session/prompt` 的 `image` 块就是 base64 直塞 JSON-RPC 行，再交给适配器
	 * 递给模型 API。超过引擎自己的单图上限的图只能落盘给路径（`materializeUploads` 已做），
	 * 否则就是一行几十 MB 的 JSON 加一个注定被 API 拒的请求。取驱动引擎里最紧的那个口径
	 * （Claude 单图 5MB）。
	 */
	readonly maxInlineImageBytes = 5 * 1024 * 1024;

	protected sessionId = "";
	protected systemPromptAppendix = "";
	protected internalMcp: InternalMcpEndpoint | null = null;
	protected disposed = false;

	private active?: ActiveAcpRun;
	/** A `sendPrompt` that has started but has not registered its run yet (the stop window). */
	private starting = false;
	/** 空闲回收计时器：回合结束、连接仍开且没有活子代理时武装；下一轮/停止/关闭时解除。 */
	private idleReapTimer: NodeJS.Timeout | null = null;
	/** Connection/session/child ownership for the current (and next) ACP connection. */
	private readonly slot = new AcpSessionSlot();
	/** The live connection generation; null while closed. The conversation owns it. */
	private gen: AcpGeneration | null = null;
	private nativeSlashCommands: AcpAvailableCommand[] = [];
	private slashCommandsChanged = false;
	/**
	 * `session/load` 支持性：`undefined` 未知 / `true` 可用 / `false` 已证明不可用。
	 *
	 * 单向（与 steering 同一口径）：广告缺失、运行期 `-32601`、或任何一次 load 失败都可以把它降为
	 * `false`，但没有任何路径能把它升回来。实时回合与历史重放读同一份，别各推一遍。
	 */
	private loadSupported: boolean | undefined;
	/**
	 * 停止请求落在「本代还没登记 run」的窗口里（等上一轮连接关闭、解析/自动安装适配器）时的落点。
	 *
	 * 入口清零、每个 await 之后重新检查；最后一次检查到 `this.active = run` 之间没有 await，
	 * 所以那一小段不需要再防一次。没有它，用户点了停止之后引擎照样会起进程把工具跑完。
	 */
	private abortRequested = false;
	private approvalSeq = 0;
	/**
	 * 单源三态：`unknown`（还没协商）/ `supported` / `unsupported`。
	 *
	 * 判定优先级只有一条：`initialize._meta.steering.supported` 是权威广告；运行期
	 * `-32601` 可以把它降为 `unsupported`（老适配器），但**没有任何路径**能把它升回来——
	 * 升回来只会让用户反复点到一个已知不存在的通道。
	 */
	private steeringState: "unknown" | "supported" | "unsupported" = "unknown";

	constructor(
		cwd: string,
		protected readonly baseOptions: AcpDriverBaseOptions = {},
	) {
		super(cwd);
	}

	/** Subclass must return the command & argv to spawn the ACP stdio server. */
	protected abstract resolveLaunch(cwd: string): AcpLaunchSpec;

	/** Optional async variant used by `sendPrompt`/`forkSession` when a subclass supports auto-installing missing adapters. */
	protected resolveLaunchAsync?(cwd: string): Promise<AcpLaunchSpec>;

	/** Human-readable label used in connection error messages. Defaults to `${this.name} ACP`. */
	protected get acpLabel(): string {
		return `${this.name} ACP`;
	}

	/**
	 * `session/cancel` 的发送形态。ACP 规定它是 **notification**（`@agentclientprotocol/sdk` 的
	 * v1 bindings 里就是 `notificationSpec`）：发成 request 时适配器按请求查表查不到，直接回
	 * `-32601` —— 子会话取消实际上什么都没发出去，停止也只能靠 SIGTERM 兜。
	 * `"request"` 只留给不按规范、只认 request 的手写适配器覆盖。
	 */
	protected get cancelMode(): AcpCancelMode {
		return "notification";
	}

	/**
	 * `usage_update.size` 对当前模型是否可信。
	 *
	 * 适配器认识这个模型时 `size` 是真值；不认识时只能报兜底猜测值（claude 适配器对未知 id
	 * 一律报 1M）。不可信时不把 `size` 当窗口：底栏宁可显示「未知」，也不要一个假的分母。
	 */
	protected get contextWindowTrusted(): boolean {
		return true;
	}

	/**
	 * 适配器报的 `inputTokens` 是否已包含缓存计数（默认 true，见 `parseAcpUsage`）。
	 * 已包含的需要减一次才是不含缓存的净输入；已减过的再减就会少算。
	 */
	protected get acpUsageInputIncludesCache(): boolean {
		return true;
	}

	/**
	 * 客户端能力的**唯一**组装点。
	 *
	 * 声明在 `capabilities` 里的事实自动进 `initialize`（目前是 ACP 原生子会话 RFD）。同一件事
	 * 不许「在 capabilities 里声明一遍、在 getInitializeOptions 里再手写一遍」：漏一处不会报错，
	 * 只会让适配器悄悄退回 legacy 形态（子代理没有子会话行、审批/问卷通道缺席），从现象很难倒推。
	 */
	protected getClientCapabilities(): AcpClientCapabilities {
		return {
			...DEFAULT_CLIENT_CAPABILITIES,
			...(this.capabilities.supportsSubagents ? { subagents: {} } : {}),
		};
	}

	/** Override to customize ACP `initialize` (extra client capabilities, client info, timeout). */
	protected getInitializeOptions(): AcpInitializeOptions {
		return { clientCapabilities: this.getClientCapabilities() };
	}

	/** Override to customize the model id reported in `onTurnComplete`. */
	protected getCurrentModel(): string | undefined {
		return undefined;
	}

	/** Override to customize MCP server list sent to `session/new` / `session/load`. */
	protected getMcpServers(cwd: string): AcpMcpServer[] {
		const servers = withInternalMcpServer(
			collectEnabledMcpServers({
				cwd,
				agentDir: this.baseOptions.agentDir,
				dataDir: this.baseOptions.dataDir,
			}),
			this.internalMcp,
		);
		return toAcpMcpServers(servers);
	}

	/**
	 * 丢弃适配器明确广告「不支持」的传输形态的 MCP 服务器。
	 *
	 * ACP 的 `agentCapabilities.mcpCapabilities` 是**唯一**的运行时事实：广告双 `false` 的适配器会把
	 * `mcpServers` 整份丢掉（`pi-acp` 就是这样），那我们的内部工具桥就是「看起来配好了、其实不存在」。
	 * 广告缺省不算拒绝 —— 多数适配器今天根本不报这一项，按原样传。
	 */
	protected mcpServersForAgent(servers: AcpMcpServer[], initResult: AcpInitializeResult): AcpMcpServer[] {
		const caps = initResult.agentCapabilities?.mcpCapabilities;
		if (!caps) return servers;
		const httpOk = caps.http === true;
		const sseOk = caps.sse === true;
		if (httpOk || sseOk) return servers;
		return [];
	}

	/** Override to attach extra fields (e.g. `_meta`) to `session/new` / `session/load` params. */
	protected getSessionParams(cwd: string, mcpServers: AcpMcpServer[]): Record<string, unknown> {
		return { cwd, mcpServers };
	}

	/** Hook called after `initialize` and before `session/new`, `session/load`, or `session/fork`. */
	protected async beforeSessionOpen(_connection: AcpConnection, _initResult: AcpInitializeResult): Promise<void> {}

	/** Hook called after `initialize` and `session/new` or `session/load` succeed. */
	protected onSessionInitialized(_initResult: AcpInitializeResult, _sessionResult: Record<string, any>): void {}

	/**
	 * Async hook called after `session/new` or `session/load` and before `session/prompt`.
	 * Subclasses can apply session-level model/mode/config options via `trySetSessionModel`,
	 * `trySetSessionMode`, or `trySetConfigOption`.
	 */
	protected async configureSession(
		_connection: AcpConnection,
		_sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {}

	/** Best-effort `session/set_model`; ignores unsupported method (-32601) or unknown model (-32602). */
	protected async trySetSessionModel(connection: AcpConnection, sessionId: string, modelId: string): Promise<void> {
		if (!sessionId || !modelId || modelId === "default") return;
		try {
			await connection.request("session/set_model", { sessionId, modelId }, 10_000);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw error;
		}
	}

	/** Best-effort `session/set_mode`; ignores unsupported method (-32601) or unknown mode (-32602). */
	protected async trySetSessionMode(connection: AcpConnection, sessionId: string, modeId: string): Promise<void> {
		if (!sessionId || !modeId) return;
		try {
			await connection.request("session/set_mode", { sessionId, modeId }, 10_000);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw error;
		}
	}

	/** Best-effort `session/set_config_option`; ignores unsupported method (-32601) or unknown option (-32602). */
	protected async trySetConfigOption(
		connection: AcpConnection,
		sessionId: string,
		configId: string,
		value: unknown,
	): Promise<void> {
		if (!sessionId || !configId || value === undefined) return;
		try {
			await connection.request("session/set_config_option", { sessionId, configId, value }, 10_000);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw error;
		}
	}

	/**
	 * Optional hook for engines (such as OpenCode ACP) that report subagent delegations
	 * as `task` `tool_call` / `tool_call_update` frames rather than ACP `subagent_update`.
	 */
	protected get bridgeTaskToolToSubagent(): boolean {
		return false;
	}

	/** Optional hook for engine-specific `session/update` variants. */
	protected onCustomUpdate(_update: Record<string, any>, _ctx: AcpUpdateContext): void {}

	/**
	 * Optional hook for engine text that arrives **before** this run's first `session/prompt`.
	 *
	 * ACP 里「agent 说的话」只能是本报文引起的回答，开题前就到的 `agent_message_chunk` 是适配器
	 * 自带的启动信息（`pi-acp` 的 `pi vX / ## Context / ## Skills` 横幅就是这样发的，那是给 Zed 的
	 * 欢迎语）。它不进 transcript（否则会粘在第一条回复前面），需要展示就覆写这里自己接。
	 */
	protected onPreludeText(_text: string): void {}

	/**
	 * Optional hook for non-standard server->client JSON-RPC requests (e.g. `fs/*`, `terminal/*`).
	 * Return `{ handled: true, result }` if handled, or `{ handled: false }` to reject as unsupported.
	 */
	protected async onCustomRequest(
		_request: AcpServerRequest,
		_ctx: AcpRequestContext,
	): Promise<{ handled: true; result: unknown } | { handled: false }> {
		return { handled: false };
	}

	async createSession(): Promise<string> {
		// A live connection belongs to an existing engine session; a new session means the
		// old generation (and anything still running on it) is superseded.
		await this.releaseIfLive("superseded");
		this.sessionId = "";
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		// Same engine session: keep the live connection (that is the point of keepalive).
		if (this.gen && !this.gen.released && this.gen.slot.sessionId && this.gen.slot.sessionId !== sessionId) {
			await this.releaseIfLive("superseded");
		}
		this.sessionId = sessionId;
	}

	/**
	 * Forks an existing ACP session via `session/fork` when the agent advertises
	 * `agentCapabilities.sessionCapabilities.fork`. Returns `""` when unsupported so the
	 * universal session layer can fall back to context-rebuilt branching.
	 */
	override async forkSession(sessionId: string): Promise<string> {
		// 回合在跑、或对话还持有一条活连接时都不做引擎侧分叉：那会在同一个会话文件上并行起
		// 第二个适配器进程。返回 "" 就会回落到宿主侧的上下文重建分叉，结果一样而不会两边抢写。
		if (!sessionId || this.disposed || this.active || this.hasOpenGeneration()) return "";
		const cwd = this.cwd;
		let launch: AcpLaunchSpec;
		try {
			launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		} catch {
			return "";
		}
		const spawned = spawnChildPiped({
			cmd: launch.file,
			args: launch.args,
			cwd,
			...(launch.env ? { env: launch.env } : {}),
		});
		const connection = new AcpConnection(
			spawned.child,
			spawned,
			this.acpLabel,
			() => {},
			async (request) => {
				throw new AcpRpcError(`Unsupported ${this.acpLabel} request during fork: ${request.method}`, -32601);
			},
		);
		try {
			const initResult = await connection.initialize(this.getInitializeOptions());
			await this.beforeSessionOpen(connection, initResult);
			const caps = initResult.agentCapabilities;
			const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
			if (!sessionCaps?.fork) return "";
			const mcpServers = this.mcpServersForAgent(this.getMcpServers(cwd), initResult);
			const sessionParams = this.getSessionParams(cwd, mcpServers);
			const forked = await connection.request<{ sessionId?: string }>(
				"session/fork",
				{ ...sessionParams, sessionId },
				15_000,
			);
			return typeof forked?.sessionId === "string" ? forked.sessionId : "";
		} catch {
			return "";
		} finally {
			await connection.stop();
		}
	}

	getActiveSessionId(): string {
		return this.sessionId;
	}

	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = appendix.trim();
	}

	override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
		this.internalMcp = endpoint;
	}

	protected getDefaultNativeSlashCommands(): AcpAvailableCommand[] {
		return [];
	}

	private slashCacheKey(): string | null {
		return this.baseOptions.dataDir ? `${this.baseOptions.dataDir}::${this.id}` : null;
	}

	private slashCacheFile(): string | null {
		return this.baseOptions.dataDir ? join(this.baseOptions.dataDir, `acp-commands-${this.id}.json`) : null;
	}

	private resolveNativeSlashCommands(): AcpAvailableCommand[] {
		if (this.nativeSlashCommands.length > 0) return this.nativeSlashCommands;
		const key = this.slashCacheKey();
		if (key) {
			const mem = acpSlashCache.get(key);
			if (mem && mem.length > 0) return mem;
			const file = this.slashCacheFile();
			if (file) {
				try {
					const parsed = JSON.parse(readFileSync(file, "utf8"));
					if (Array.isArray(parsed) && parsed.length > 0) {
						const valid = parsed.filter(
							(c: any): c is AcpAvailableCommand => c && typeof c.name === "string" && c.name.trim().length > 0,
						);
						if (valid.length > 0) {
							acpSlashCache.set(key, valid);
							return valid;
						}
					}
				} catch {}
			}
		}
		return this.getDefaultNativeSlashCommands();
	}

	private updateNativeSlashCommands(rawCommands: unknown[]): void {
		const next: AcpAvailableCommand[] = rawCommands
			.filter((command: any) => typeof command?.name === "string" && command.name.trim())
			.map((command: any) => ({
				name: String(command.name),
				...(typeof command.description === "string" ? { description: command.description } : {}),
				...(command.input && typeof command.input === "object" ? { input: command.input } : {}),
			}));
		this.nativeSlashCommands = next;
		this.slashCommandsChanged = true;
		const key = this.slashCacheKey();
		const file = this.slashCacheFile();
		if (key && file) {
			acpSlashCache.set(key, next);
			try {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, JSON.stringify(next), "utf8");
			} catch {}
		}
	}

	async getSlashCommands(): Promise<SlashCommandInfo[]> {
		return this.resolveNativeSlashCommands()
			.filter((cmd) => !isHostOwnedSlashCommand(cmd.name))
			.map((cmd) => {
				const bare = cmd.name.replace(/^\//, "");
				const hint = typeof cmd.input?.hint === "string" ? cmd.input.hint.trim() : "";
				return {
					name: bare,
					description: cmd.description || bare,
					...(hint ? { argumentHint: hint } : {}),
					source: "builtin" as const,
				};
			});
	}

	handlesNativeSlashCommand(name: string): boolean {
		const bare = name.replace(/^\//, "");
		if (isHostOwnedSlashCommand(bare)) return false;
		return this.resolveNativeSlashCommands().some((cmd) => cmd.name.replace(/^\//, "") === bare);
	}

	consumeSlashCommandsChanged(): boolean {
		const changed = this.slashCommandsChanged;
		this.slashCommandsChanged = false;
		return changed;
	}

	override async respondApproval(requestId: string, decision: "approve" | "edit" | "deny"): Promise<boolean> {
		// Approvals live on the connection generation: a background child's prompt must stay
		// answerable after its parent turn ended, and the next turn shares the same map.
		const pending = this.gen?.pendingApprovals;
		const entry = pending?.get(requestId);
		if (!pending || !entry) return false;
		pending.delete(requestId);
		entry.resolve(decision);
		return true;
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) throw new Error(`${this.name} driver disposed`);
		if (this.active) throw new Error(`${this.name} is already running`);
		// 新的一次呈报：上一代遗留的停止请求只属于它自己，不能连坐这一代。
		this.abortRequested = false;
		// 这一轮要用连接：先把空闲计时的枪口抬起来，否则回收会和回合开跑抢同一条连接。
		this.clearIdleReap();

		// 「回合已开始但还没登记 run」的窗口：`abort()` 在这里只置停止标记、不碰连接（这一轮马上要
		// 复用的就是它，收掉等于把这一轮打回去重起进程）。
		this.starting = true;
		let prepared: { gen: AcpGeneration; reuse: boolean } | null;
		try {
			prepared = await this.prepareGeneration(sink);
		} finally {
			this.starting = false;
		}
		if (!prepared) return;
		const { gen: generation_, reuse } = prepared;
		const connection = this.slot.connection;
		if (!connection) throw new Error(`${this.name} has no ACP connection`);

		const cwd = this.cwd;
		let finish!: () => void;
		const run: ActiveAcpRun = {
			slot: this.slot,
			gen: generation_,
			cancelled: false,
			done: new Promise<void>((resolve) => {
				finish = resolve;
			}),
		};
		this.active = run;

		let settled = false;
		let replaying = false;
		let promptInFlight = false;
		/** 本 run 发出过 `session/prompt` 没有：在此之前到达的 agent 文本都是引擎的启动信息。 */
		let promptIssued = false;
		let usage: AgentTurnUsage | undefined;
		/**
		 * `usage_update` 填、`session/prompt` 返回时结算的累积量：
		 * `used` = 最近一次 API 调用的 prompt+output（真实上下文占用），`cost` = 会话累计成本读数（宿主取差分）。
		 *
		 * 路由（`routeSessionUpdate`）与结算共用这一份，别在两边各留一套变量。
		 */
		const usageAccumulator: AcpUpdateRouting["usage"] = {};
		const bridgedTaskCalls = new Map<string, BridgedTaskCall>();
		const isTaskTool = (name: string): boolean => /(?:^|[:/_])task$/i.test(name);
		const maybeBridgeTaskTool = (id: string, rawName: string, update: Record<string, any>): boolean => {
			if (!this.bridgeTaskToolToSubagent) return false;
			if (!bridgedTaskCalls.has(id) && !isTaskTool(rawName)) return false;
			const args = extractAcpToolArgs(update);
			const desc =
				typeof args.description === "string" && args.description.trim()
					? args.description.trim()
					: typeof update.title === "string" && update.title.trim() && update.title.trim() !== "task"
						? update.title.trim()
						: undefined;
			const role =
				typeof args.subagent_type === "string" && args.subagent_type.trim() ? args.subagent_type.trim() : undefined;
			const promptText = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : undefined;
			let entry = bridgedTaskCalls.get(id);
			if (!entry) {
				const subagentSessionId = `task:${id}`;
				const info: AgentSubagentInfo = {
					sessionId: subagentSessionId,
					parentSessionId: run.slot.sessionId,
					title: desc ?? (role ? `Subagent (${role})` : "Subagent"),
					...(role ? { description: role } : {}),
					state: { state: "running" },
					replaying,
				};
				const childSink = sink.onSubagentSpawned?.(info);
				if (!childSink) return false;
				entry = { subagentSessionId, childSink, info, promptSent: false, lastOutput: "" };
				bridgedTaskCalls.set(id, entry);
				childSink.onState(info);
			} else {
				const nextTitle = desc ?? entry.info.title;
				const nextDesc = role ?? entry.info.description;
				if (nextTitle !== entry.info.title || nextDesc !== entry.info.description) {
					entry.info = {
						...entry.info,
						title: nextTitle,
						...(nextDesc ? { description: nextDesc } : {}),
					};
					entry.childSink.onState(entry.info);
				}
			}
			if (promptText && !entry.promptSent) {
				entry.promptSent = true;
				const promptMsg: AgentSubagentMessage = {
					senderSessionId: run.slot.sessionId,
					recipientSessionId: entry.subagentSessionId,
					content: [{ type: "text", text: promptText }],
					replaying,
				};
				sink.onSubagentMessage?.(promptMsg);
				entry.childSink.onMessage?.({
					senderSessionId: run.slot.sessionId,
					recipientSessionId: entry.subagentSessionId,
					content: [{ type: "text", text: promptText }],
					replaying,
				});
			}
			const out = extractAcpToolOutput(update, this.name);
			if (out.output && out.output !== entry.lastOutput) {
				const delta = out.output.startsWith(entry.lastOutput) ? out.output.slice(entry.lastOutput.length) : out.output;
				entry.lastOutput = out.output;
				if (delta && !replaying) entry.childSink.onTextDelta(delta);
			}
			if (update.status === "completed" || update.status === "failed") {
				const terminalState = update.status === "failed" ? "failed" : "completed";
				entry.info = {
					...entry.info,
					state: {
						state: terminalState,
						...(out.error ? { error: { message: out.error } } : {}),
					},
				};
				entry.childSink.onState(entry.info);
				const summary = out.error ?? out.output ?? "";
				if (summary) {
					sink.onSubagentMessage?.({
						senderSessionId: entry.subagentSessionId,
						recipientSessionId: run.slot.sessionId,
						content: [{ type: "text", text: summary }],
						replaying,
					});
				}
				bridgedTaskCalls.delete(id);
			}
			return true;
		};
		const isUpdateStepsTool = (name: string): boolean => /(?:^|[:/_])update_steps$/i.test(name);
		const isTodoWriteTool = (name: string): boolean => /(?:^|[:/_])todo_?write$/i.test(name);
		const bridgeSteps = (key: string, name: string, update: Record<string, any>) => {
			if (isUpdateStepsTool(name)) {
				const args = extractAcpToolArgs(update);
				if (Array.isArray(args.steps)) {
					sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(args.steps).steps);
				}
				return;
			}
			if (isTodoWriteTool(name)) {
				const args = extractAcpToolArgs(update);
				if (Array.isArray(args.todos)) {
					sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(args.todos).steps);
				}
			}
		};
		// 根回合、子会话流量、历史重放共用同一条工具卡生命周期（AcpToolCallRouter）。
		const tools = new AcpToolCallRouter(this.name, {
			bridgeTaskTool: (id, toolName, update) => maybeBridgeTaskTool(id, toolName, update),
			bridgeSteps,
		});

		const pendingAsyncElicitations = new Set<Promise<{ replyText: string | null }>>();
		const slot = this.slot;
		slot.sessionId ||= this.sessionId;

		const noteSession = (sessionId: unknown) => {
			if (typeof sessionId !== "string" || !sessionId || this.sessionId === sessionId) return;
			this.sessionId = sessionId;
			slot.sessionId = sessionId;
			sink.onSessionStarted?.(sessionId);
		};

		let binding!: AcpTurnBinding;
		const finishTurn = (error?: Error) => {
			if (settled) return;
			settled = true;
			slot.endPrompt();
			if (generation_.active === binding) generation_.active = null;
			generation_.last = binding;
			if (this.active === run) this.active = undefined;
			// **连接寿命 = 对话寿命**：正常回合结束（成功或回合级错误）不关连接，下一个回合
			// 复用同一进程；原生子代理也能在回合结束后继续跑。只有显式停止、连接已死、或
			// 连接没走到 `idle`（开会话阶段就失败）才在这里收掉，且仍走 `releaseGeneration`。
			if (run.cancelled || connection.isClosed) {
				void this.releaseGeneration(generation_, run.cancelled ? "abort" : "connection-lost");
			} else if (slot.state !== "idle") {
				void this.releaseGeneration(generation_, "superseded");
			} else {
				// 连接留着：从现在开始算空闲，到期且没有活子代理才收（保活 ≠ 永久驻留）。
				this.armIdleReap();
			}
			try {
				if (run.cancelled) return;
				if (error) {
					sink.onError(error);
					return;
				}
				const model = this.getCurrentModel();
				sink.onTurnComplete({ ...(usage ? { usage } : {}), ...(model !== undefined ? { model } : {}) });
			} finally {
				// 收场只能在这里保证：宿主 sink（finalizeTurn 里的落盘 / 快照 / onRunEvent）抛错时
				// `run.done` 仍必须 resolve。否则 `stopRun` 永远等不到它。
				finish();
			}
		};

		const handlePermissionRequest = async (params: AcpPermissionRequestParams): Promise<unknown> => {
			if (!sink.supportsApproval || typeof sink.onApprovalRequest !== "function") {
				return formatAcpPermissionResponse(params, "cancel");
			}
			const controller = connection.createQuestionController();
			if (controller.signal.aborted) {
				connection.finishQuestionController(controller);
				return formatAcpPermissionResponse(params, "cancel");
			}
			const requestId = `acp-perm-${++this.approvalSeq}`;
			const toolCall = params.toolCall ?? {};
			const toolName = extractAcpToolName(toolCall);
			const toolArgs = extractAcpToolArgs(toolCall);
			const childSessionId =
				typeof params.sessionId === "string" && params.sessionId !== run.slot.sessionId ? params.sessionId : undefined;
			const childInfo = childSessionId ? slot.subagentInfo.get(childSessionId) : undefined;
			const decision = await new Promise<"approve" | "edit" | "deny" | "cancel">((resolve) => {
				const done = (value: "approve" | "edit" | "deny" | "cancel") => {
					controller.signal.removeEventListener("abort", onAbort);
					generation_.pendingApprovals.delete(requestId);
					resolve(value);
				};
				const onAbort = () => done("cancel");
				controller.signal.addEventListener("abort", onAbort, { once: true });
				generation_.pendingApprovals.set(requestId, { params, resolve: done });
				sink.onApprovalRequest!(requestId, toolName, toolArgs, {
					...(Array.isArray(params.options) ? { suggestions: params.options } : {}),
					...(childSessionId
						? {
								subagentSessionId: childSessionId,
								...(childInfo?.title || childInfo?.description
									? { subagentTitle: childInfo.title ?? childInfo.description }
									: {}),
							}
						: {}),
				});
			});
			connection.finishQuestionController(controller);
			return formatAcpPermissionResponse(params, decision);
		};

		const handleRequest = async (request: AcpServerRequest): Promise<unknown> => {
			if (request.method === "elicitation/create") {
				const isAsync = request.params?._meta?.codex?.delivery === "async";
				const controller = connection.createQuestionController();
				if (!isAsync) {
					try {
						return await handleAcpElicitationRequest(request.params, sink, controller);
					} finally {
						connection.finishQuestionController(controller);
					}
				}
				let resolveOutcome!: (outcome: { replyText: string | null }) => void;
				const pending = new Promise<{ replyText: string | null }>((resolve) => {
					resolveOutcome = resolve;
				});
				pendingAsyncElicitations.add(pending);
				try {
					const { questions, schema, result } = await askAcpElicitationQuestions(request.params, sink, controller);
					// 带附言的驳回不是「取消」：ACP 只在 accept 上读 content，走 cancel 就等于把附言丢掉。
					// 无附言的取消 / 超时 / abort 保持原样。
					if (!acpUserNote(result) && (result === null || (typeof result === "object" && !Array.isArray(result)))) {
						resolveOutcome({ replyText: null });
						return { action: "cancel" };
					}
					if (promptInFlight) {
						resolveOutcome({ replyText: null });
						return { action: "accept", content: acpElicitationContent(questions, schema, result) };
					}
					const replyText = formatAcpQuestionAnswersText(questions, result).trim();
					resolveOutcome({ replyText: replyText || null });
					// The original `session/prompt` already returned; cancel the async elicitation so the
					// adapter does not launch an untracked background steering turn, and let our prompt loop
					// send the follow-up `session/prompt` on this connection instead.
					return { action: "cancel" };
				} finally {
					pendingAsyncElicitations.delete(pending);
					connection.finishQuestionController(controller);
				}
			}
			if (request.method === "session/request_permission") {
				return handlePermissionRequest(request.params as AcpPermissionRequestParams);
			}
			const custom = await this.onCustomRequest(request, {
				connection: connection,
				sessionId: run.slot.sessionId,
				sink,
			});
			if (custom.handled) return custom.result;
			throw new AcpRpcError(`Unsupported ${this.acpLabel} request: ${request.method}`, -32601);
		};

		// Bind this turn as the generation's current dispatcher target. The connection itself
		// was created once (`openGeneration`) and reads `active ?? last` at frame time, so
		// the next prompt reuses the same process with a fresh sink.
		binding = {
			sink,
			dispatch: (params) => {
				// A settled turn still receives background child traffic: the connection
				// outlives it. Only an explicit cancel drops frames.
				if (run.cancelled) return;
				const update = params.update ?? {};
				const outerSessionId =
					typeof params.sessionId === "string" && params.sessionId ? params.sessionId : run.slot.sessionId;
				// A root-level child message belongs to the turn that announced it: with a
				// connection reused across turns, the current turn may not own that card.
				if (update.sessionUpdate === "session_message" && outerSessionId === run.slot.sessionId) {
					const message = subagentMessageFromUpdate(update, replaying);
					const childId =
						message.senderSessionId === run.slot.sessionId ? message.recipientSessionId : message.senderSessionId;
					const owner = childId ? generation_.rootChildOwner.get(childId) : undefined;
					(owner ?? sink).onSubagentMessage?.(message);
					// 子代理最后的交回可能晚于 idle 到达：只有「已不在跑 + 这一条已经送到」时才放开
					// 它钉住的那份 sink，否则卡片归属表会活到连接关闭为止。
					if (childId && owner && !slot.liveChildSessions().includes(childId)) {
						generation_.rootChildOwner.delete(childId);
					}
					return;
				}
				this.routeSessionUpdate(params, {
					sink,
					rootSessionId: () => run.slot.sessionId,
					replaying: () => replaying,
					promptIssued: () => promptIssued,
					tools,
					usage: usageAccumulator,
					onRootChild: (childSessionId) => generation_.rootChildOwner.set(childSessionId, sink),
				});
			},
			handleRequest: (request) => handleRequest(request),
		};
		generation_.active = binding;
		generation_.last = binding;

		try {
			if (reuse) {
				// Same process/session: only re-apply the model/mode/thinking this turn asked for.
				// No initialize, no session/new|load, no `onSubagentReset` — the child rows stay.
				if (generation_.initResult && generation_.sessionResult) {
					await this.configureSession(connection, slot.sessionId, generation_.initResult, generation_.sessionResult);
				}
			} else {
				const initResult = await connection.initialize(this.getInitializeOptions());
				generation_.initResult = initResult;
				this.noteSteeringSupport(initResult);
				await this.beforeSessionOpen(connection, initResult);
				const mcpServers = this.mcpServersForAgent(this.getMcpServers(cwd), initResult);
				const sessionParams = this.getSessionParams(cwd, mcpServers);
				const caps = initResult.agentCapabilities;
				const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
				const canLoadSession =
					this.loadSupported === false
						? false
						: caps?.loadSession === true || (caps?.loadSession !== false && !sessionCaps?.resume);
				const canResumeSession = Boolean(sessionCaps?.resume);
				// A new engine session or a load both discard the host-side child state: the load
				// replays children parent-first, and a new session has none.
				sink.onSubagentReset?.();
				let sessionResult: Record<string, any> | undefined;
				if (this.sessionId && canLoadSession) {
					slot.origin = "replayed";
					replaying = true;
					try {
						sessionResult = (await connection.request(
							"session/load",
							{ ...sessionParams, sessionId: this.sessionId },
							SESSION_LOAD_TIMEOUT_MS,
						)) ?? { sessionId: this.sessionId };
					} catch (err) {
						// 任何失败都回落，不是只有 `-32601`：适配器升级、会话文件被清、换机恢复都会让存量
						// `sessionId` 失效，一次失败就让这个对话永久不可用是不能接受的。
						// 只有「方法不存在」是二进制级事实，记下来供后续回合与重放复用（单向）。
						if (err instanceof AcpRpcError && err.code === -32601) this.loadSupported = false;
						// 失败的 load 可能已经重放过一部分子行；降级到新建前先把宿主侧清干净。
						sink.onSubagentReset?.();
					} finally {
						replaying = false;
					}
				}
				if (!sessionResult && this.sessionId && canResumeSession) {
					slot.origin = "reused";
					try {
						sessionResult = (await connection.request("session/resume", {
							...sessionParams,
							sessionId: this.sessionId,
						})) ?? { sessionId: this.sessionId };
					} catch {
						// resume 也失效：降到 session/new，绝不让一轮卡在「引擎会话已经不存在」。
						sessionResult = undefined;
					}
				}
				if (!sessionResult) {
					slot.origin = "fresh";
					sessionResult = (await connection.request("session/new", sessionParams)) ?? {};
				}
				generation_.sessionResult = sessionResult;
				run.slot.sessionId = String(sessionResult.sessionId ?? run.slot.sessionId);
				noteSession(run.slot.sessionId);
				slot.opened(run.slot.sessionId);
				this.onSessionInitialized(initResult, sessionResult);
				await this.configureSession(connection, run.slot.sessionId, initResult, sessionResult);
			}

			// 附录只在引擎会话**没有历史**时才有意义，而「这一轮到底是新会话还是接续」到刚刚才确定
			// （load / resume 都可能失败回落 session/new）。复用的连接一定已有历史。
			// 提前按 this.sessionId 猜的话，一次失败的 load 就会让宿主提示词整段丢掉——并且此后每一轮都丢。
			let nextPromptContent: AcpContentBlock[] | null = buildAcpPromptContent(prompt, attachments, {
				systemPromptAppendix: this.systemPromptAppendix,
				hasExistingSession: reuse || slot.origin !== "fresh",
				driverLabel: this.name,
			});
			let lastStopReason: string | undefined;
			slot.beginPrompt();
			while (nextPromptContent && !run.cancelled && !settled) {
				promptInFlight = true;
				promptIssued = true;
				let promptResult: AcpPromptResult;
				try {
					promptResult =
						(await connection.request<AcpPromptResult>(
							"session/prompt",
							{ sessionId: run.slot.sessionId, prompt: nextPromptContent },
							0,
						)) ?? {};
				} finally {
					promptInFlight = false;
				}
				lastStopReason = promptResult.stopReason;
				usage = mergeAcpUsage(
					usage,
					parseAcpUsage(promptResult.usage, {
						contextWindow: usageAccumulator.contextWindow,
						contextUsed: usageAccumulator.contextUsed,
						cost: usageAccumulator.cost,
						inputIncludesCache: this.acpUsageInputIncludesCache,
					}),
				);
				nextPromptContent = null;
				if (run.cancelled || promptResult.stopReason === "cancelled") break;
				if (pendingAsyncElicitations.size > 0) {
					const outcomes = await Promise.all(Array.from(pendingAsyncElicitations));
					const replies = outcomes.map((entry) => entry.replyText).filter((text): text is string => Boolean(text));
					if (replies.length > 0 && !run.cancelled) {
						nextPromptContent = [{ type: "text", text: replies.join("\n\n") }];
					}
				}
			}
			if (lastStopReason === "cancelled" && !run.cancelled) {
				finishTurn(new Error(`${this.name} turn cancelled`));
			} else {
				finishTurn();
			}
		} catch (error) {
			finishTurn(error instanceof Error ? error : new Error(String(error)));
		} finally {
			await this.stopRun(run);
		}
	}

	/** Optional cleanup hook invoked after each `sendPrompt` run settles. */
	protected async afterRunCleanup(): Promise<void> {}

	/**
	 * 起进程之前的路（`sendPrompt` 的准备段）：先复用活连接，否则等上一次关闭、解析启动命令、
	 * 占槽、spawn。返回 `null` 表示这一轮在起进程前就被停止了。
	 * 抽出来是因为这段有两个 await 窗口（关闭屏障 / 首次 `npm i -g` 可长达 180s），
	 * 而「停止在这两个窗口里也要生效」的判据只能和它们待在同一处。
	 */
	private async prepareGeneration(sink: AgentEventSink): Promise<{ gen: AcpGeneration; reuse: boolean } | null> {
		// 对话仍持有一条打开的连接（上一回合正常结束后它就是 `idle`）：复用同一个进程。
		// 解析启动命令、占槽、spawn、initialize、session/new 全部跳过，只重跑 configureSession。
		const reusable = this.reusableGeneration();
		if (reusable) return this.stoppedBeforeStart(sink) ? null : { gen: reusable, reuse: true };
		// A previous generation may still be closing (abort/dispose/connection lost). The slot
		// owns the close waiting; no barrier means it is already closed and the spawn stays synchronous.
		const closeBarrier = this.slot.closeBarrier();
		if (closeBarrier) await closeBarrier;
		// 等上一轮收场可能要几秒（连接 stop 有 grace）。等待期间来的停止请求必须在**起进程之前**生效，
		// 否则这一代会拿着已被丢弃的 prompt 一路跑到工具执行完。
		if (this.stoppedBeforeStart(sink)) return null;
		const cwd = this.cwd;
		// 首次缺适配器时这里是 `npm i -g`（最长 180s），同样要能被停止。
		const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		if (this.stoppedBeforeStart(sink)) return null;
		// 先占住这一代再起进程：反过来的话，等适配器解析/安装的窗口里历史重放把槽拿走时，
		// `beginOpen()` 会在 `spawn` 之后抛错，刚起的子进程没人收（stdin 不关，永不退出）。
		if (!this.claimGeneration("fresh")) throw new Error(`${this.name} is already running`);
		let spawned: ReturnType<typeof spawnChildPiped>;
		try {
			spawned = spawnChildPiped({
				cmd: launch.file,
				args: launch.args,
				cwd,
				...(launch.env ? { env: launch.env } : {}),
			});
		} catch (error) {
			await this.slot.release("superseded", async () => {});
			throw error;
		}
		const gen = this.openGeneration(spawned);
		this.gen = gen;
		return { gen, reuse: false };
	}

	/**
	 * One live connection generation. Created once per process; the dispatcher reads
	 * `active ?? last` at frame time so the next turn reuses the same connection.
	 * 连接只存在槽里（`slot.connection`）：这一代与槽是 1:1 的，不必再持一份。
	 */
	private openGeneration(spawned: ReturnType<typeof spawnChildPiped>): AcpGeneration {
		const gen: AcpGeneration = {
			slot: this.slot,
			pendingApprovals: new Map(),
			rootChildOwner: new Map(),
			active: null,
			last: null,
			released: false,
			closeNotified: false,
		};
		const connection = new AcpConnection(
			spawned.child,
			spawned,
			this.acpLabel,
			(notification) => {
				if (notification.method !== "session/update" || gen.released) return;
				(gen.active ?? gen.last)?.dispatch(notification.params ?? {});
			},
			(request) => {
				const turn = gen.active ?? gen.last;
				if (!turn) throw new AcpRpcError(`Unsupported ${this.acpLabel} request: ${request.method}`, -32601);
				return turn.handleRequest(request);
			},
		);
		this.slot.attachConnection(connection);
		void connection.closedPromise.then(() => {
			// A prompt in flight sees its request reject and owns the close path; an idle
			// generation has nobody to notice, so release it here (live children become unknown).
			if (gen.released || gen.active) return;
			void this.releaseGeneration(gen, "connection-lost");
		});
		return gen;
	}

	/** This generation still owns an open process (whether or not it can take a prompt). */
	private hasOpenGeneration(): boolean {
		const gen = this.gen;
		if (!gen || gen.released || !this.slot.connection || this.slot.connection.isClosed) return false;
		return true;
	}

	/** The open connection a prompt may reuse: between turns, with an established session. */
	private reusableGeneration(): AcpGeneration | null {
		const gen = this.gen;
		if (!gen || !this.hasOpenGeneration()) return null;
		if (!gen.initResult || !gen.sessionResult) return null;
		if (gen.slot.state !== "idle" || !gen.slot.sessionId) return null;
		return gen;
	}

	private clearIdleReap(): void {
		if (!this.idleReapTimer) return;
		clearTimeout(this.idleReapTimer);
		this.idleReapTimer = null;
	}

	private armIdleReap(): void {
		this.clearIdleReap();
		const ms = acpIdleReapMs();
		if (ms <= 0 || this.disposed) return;
		this.idleReapTimer = setTimeout(() => {
			this.idleReapTimer = null;
			this.reapIdleGeneration();
		}, ms);
		this.idleReapTimer.unref?.();
	}

	/**
	 * 到期再看一眼：`setTimeout` 只是提醒，真正要不要收由**当下**的状态决定——
	 * 回合在跑/在起、连接不在 idle 就不收（也不重新计时：下一轮收尾会再武装）；
	 * 只有「还有活子代理」才续一轮计时，那正是保活的本意。
	 */
	private reapIdleGeneration(): void {
		const gen = this.gen;
		if (this.disposed || this.active || this.starting) return;
		if (!gen || gen.released || gen.slot.state !== "idle") return;
		if (gen.slot.liveChildSessions().length > 0) {
			this.armIdleReap();
			return;
		}
		void this.releaseGeneration(gen, "idle-reap");
	}

	/** Close the live generation, if any (new engine session / changed resume target). */
	private releaseIfLive(reason: AcpSessionReleaseReason): Promise<void> {
		const gen = this.gen;
		if (!gen || gen.released) return Promise.resolve();
		return this.releaseGeneration(gen, reason);
	}

	/**
	 * Close a generation. Idempotent; `slot.release()` is still the single close point.
	 * `afterRunCleanup` has connection lifetime (codex's loopback model proxy), so background
	 * children keep working while the conversation stays open. Forced closes with live
	 * children notify the host so their rows become `unknown`.
	 */
	private releaseGeneration(gen: AcpGeneration, reason: AcpSessionReleaseReason): Promise<void> {
		if (gen.releasePromise) return gen.releasePromise;
		gen.released = true;
		this.clearIdleReap();
		const slot = gen.slot;
		const hadLive = slot.liveChildSessions().length > 0;
		const sink = gen.active?.sink ?? gen.last?.sink;
		slot.seal();
		gen.releasePromise = slot
			.release(reason, async () => {
				const connection = slot.connection;
				for (const entry of gen.pendingApprovals.values()) entry.resolve("cancel");
				gen.pendingApprovals.clear();
				if ((reason === "abort" || reason === "dispose") && connection && slot.sessionId) {
					await connection.settleRequests();
					await connection.cancel(slot.sessionId, this.cancelMode);
				}
				if (connection) await connection.stop();
				await this.afterRunCleanup().catch(() => undefined);
			})
			.then(() => {
				if (this.gen === gen) this.gen = null;
				// 卡片归属表是这张连接的运行态：连接没了就没有「回合里的卡片」可找回。
				gen.rootChildOwner.clear();
				// Only a forced close can leave rows that were live: tell the host why.
				const notifyReason = notifiableCloseReason(reason);
				if (!gen.closeNotified && hadLive && notifyReason) {
					gen.closeNotified = true;
					sink?.onSubagentClosed?.(notifyReason);
				}
			});
		return gen.releasePromise;
	}

	/**
	 * Inject a follow-up into the turn that is currently running through the ACP
	 * steering extension. The request answers as soon as the agent accepts the
	 * content; its output streams through the same `session/update` channel as the
	 * original prompt. `promptRequired` (the turn already settled) and transport
	 * failures return `idle` so the caller can fall back to a normal prompt.
	 */
	override get steerPreempts(): boolean {
		// `_session/steering` 接收内容即中止当前生成周期（扩展契约如此），与具体适配器无关。
		return true;
	}

	override async steer(prompt: string, attachments?: PromptAttachment[]): Promise<SteerOutcome> {
		const run = this.active;
		if (!run || !run.slot.sessionId) return "idle";
		// 广告缺席也算没有通道：只有适配器明说 `supported` 才发这次 RPC，
		// 免得每个 ACP 引擎的第一次「插队」都白等一次 -32601。
		if (this.steeringState !== "supported") {
			if (this.steeringState === "unknown") this.steeringState = "unsupported";
			return "unsupported";
		}
		let content: AcpContentBlock[];
		try {
			content = buildAcpPromptContent(prompt, attachments, {
				hasExistingSession: true,
				systemPromptAppendix: this.systemPromptAppendix,
				driverLabel: this.name,
			});
		} catch {
			// e.g. an image format this engine cannot take: let the normal prompt path
			// surface its own error instead of losing the message here.
			return "idle";
		}
		try {
			const result = await run.slot.connection!.request<{ outcome?: string }>(
				ACP_STEER_METHOD,
				{
					sessionId: run.slot.sessionId,
					prompt: content,
					_meta: { steering: { idleBehavior: "promptRequired" } },
				},
				30_000,
			);
			return result?.outcome === "injected" ? "injected" : "idle";
		} catch (error) {
			if (error instanceof AcpRpcError && error.code === -32601) {
				// Method not found: this adapter predates the steering extension. 单向：不再尝试。
				this.steeringState = "unsupported";
				return "unsupported";
			}
			return "idle";
		}
	}

	/**
	 * Read the steering advertisement from the ACP `initialize` response.
	 *
	 * 广告缺省时保持 `unknown`（= 没有通道）：适配器自己才是权威，驱动不替它猜。
	 */
	private noteSteeringSupport(initResult: AcpInitializeResult): void {
		// 单向：`unsupported` 不会再被任何后来的广告翻回 `supported`。
		if (this.steeringState === "unsupported") return;
		this.steeringState = initResult._meta?.steering?.supported === true ? "supported" : "unsupported";
	}

	/**
	 * 能力位的唯一推导：**适配器广告为真才有**。
	 *
	 * 子类不再需要声明 `supportsSteering` —— 那会让「静态猜一次 + 运行期再校正」变成两个真相，
	 * 而广告本来就在第一轮之前就拿到了。
	 */
	override getEngineCapabilities(): AgentEngineCapabilities {
		const base = super.getEngineCapabilities();
		return this.steeringState === "supported" ? { ...base, steer: true } : { ...base, steer: false };
	}

	/**
	 * 启动窗口里的停止/销毁：本代不起了，并且**必须给一个终态**。
	 *
	 * 还没登记 run 就被停掉时这一代不会产生任何事件；只等收场回调的调用方（如 SCM 提交信息推断
	 * 里那个 `completed`）拿不到终态，就会一直等一个永远不会来的 `onTurnComplete`。
	 * 主对话路径的 sink 此时已被 `guardSink` 的 isCurrent 丢掉，所以报一次 `onError` 对界面无副作用。
	 *
	 * 消费掉 `abortRequested`（它只属于它被设置时的那一代），`disposed` 是终态、不需清。
	 */
	private stoppedBeforeStart(sink: AgentEventSink): boolean {
		if (!this.abortRequested && !this.disposed) return false;
		this.abortRequested = false;
		try {
			sink.onError(new Error(`${this.name} stopped before the turn started`));
		} catch {
			// 调用方的回调抛错不能反过来影响驱动的收场。
		}
		return true;
	}

	/**
	 * 起进程之前先占住这一代连接；抢不到就说明别的入口（历史重放 / 上一轮收场）正在用这条槽。
	 *
	 * 为什么不是"起完再 `beginOpen()`"：`resolveLaunchAsync` 里可能是最长 180s 的 `npm i -g`，
	 * 窗口内对端把槽拿走之后 `beginOpen` 会抛错，而那时子进程已经起了、没有任何人收它。
	 */
	private claimGeneration(origin: AcpSessionOrigin): boolean {
		try {
			this.slot.beginOpen(origin);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * `session/update` 的**唯一**路由：实时回合与历史重放共用这一份实现。
	 *
	 * 从前它有第二份（`replaySession` 里各写一遍），于是每加一种帧都要改两处，而且已经分叉：
	 * 压缩生命周期、`usage_update`、计划板只在实时路径存在。差别只由 `AcpUpdateRouting` 表达。
	 */
	private routeSessionUpdate(params: Record<string, any>, routing: AcpUpdateRouting): void {
		const update = params.update ?? {};
		const kind = update.sessionUpdate;
		const rootSessionId = routing.rootSessionId();
		const outerSessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : rootSessionId;
		const replaying = routing.replaying();
		const sink = routing.sink;

		if (kind === "subagent_update") {
			this.handleSubagentAnnouncement(update, outerSessionId, replaying, routing);
			return;
		}

		// Traffic of a native child session goes to that child's transcript. The RFD forbids
		// guessing a parent, so an unannounced child is dropped.
		if (outerSessionId !== rootSessionId) {
			const childSink = this.slot.subagentSinks.get(outerSessionId);
			if (!childSink) return;
			if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
				childSink.onTextDelta(update.content.text);
			} else if (kind === "agent_thought_chunk" && typeof update.content?.text === "string") {
				childSink.onThinkingDelta(update.content.text);
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				routing.tools.handle(outerSessionId, kind, update, childSink, false);
			} else if (kind === "session_message") {
				childSink.onMessage?.(subagentMessageFromUpdate(update, replaying));
			}
			return;
		}

		const handlePlanSessionUpdate = (updateKind: unknown, payload: Record<string, any>): boolean => {
			if (updateKind === "plan" && Array.isArray(payload.entries)) {
				sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(payload.entries).steps);
				return true;
			}
			if (updateKind === "plan_update" && payload.plan && typeof payload.plan === "object") {
				const plan = payload.plan as Record<string, unknown>;
				const planId = typeof plan.planId === "string" ? plan.planId : "";
				// Subagent TodoWrite checklists carry `plan:<parentToolUseId>`; keep them off the root board.
				if (planId.startsWith("plan:")) return true;
				if (plan.type === "items" && Array.isArray(plan.entries)) {
					sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(plan.entries).steps);
				} else if (plan.type === "markdown" && typeof plan.content === "string") {
					const trimmed = plan.content.trim();
					if (trimmed) {
						const extracted = extractPlanStepsFromMarkdown(trimmed);
						if (extracted.length > 0) sink.onPlanUpdate?.(extracted);
						sink.onPlanMarkdownUpdate?.(trimmed);
					} else {
						sink.onPlanMarkdownUpdate?.(null);
					}
				}
				return true;
			}
			if (updateKind === "plan_removed") {
				const planId = typeof payload.planId === "string" ? payload.planId : "";
				if (planId.startsWith("plan:")) return true;
				if (planId === "plan-mode") {
					sink.onPlanMarkdownUpdate?.(null);
				} else if (planId === "plan") {
					sink.onPlanUpdate?.([]);
				} else {
					sink.onPlanUpdate?.([]);
					sink.onPlanMarkdownUpdate?.(null);
				}
				return true;
			}
			return false;
		};

		if (replaying) {
			// 根转录已经在宿主自己的消息存储里，重放只还原「引擎侧事实」：命令表与计划板。
			// 压缩卡同理（随 keel 的存储落盘），重放再插一次就是重复。
			if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
				this.updateNativeSlashCommands(update.availableCommands);
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				// 根历史整段丢弃，但计划板仍要读这些帧里的工具名。
				const id = String(update.toolCallId ?? "");
				if (id) routing.tools.observeName(outerSessionId, id, update);
			} else if ((kind === "plan_update" || kind === "plan_removed") && handlePlanSessionUpdate(kind, update)) {
				// Replay plan_update/plan_removed on session/load while ignoring legacy `plan` replays.
			} else if (kind === "session_message") {
				// 重放出来的根会话消息宿主会丢掉（`replaying: true`），走同一条通道即可。
				sink.onSubagentMessage?.(subagentMessageFromUpdate(update, true));
			} else if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
				// 已在宿主存储里。
			} else {
				this.onCustomUpdate(update, { sessionId: outerSessionId, replaying, sink });
			}
			return;
		}

		if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
			// 本 run 还没发过 `session/prompt`：这段文本只能是引擎自己的启动信息（`pi-acp` 会把
			// `pi vX / ## Context / ## Skills` 横幅当 agent_message_chunk 发出来，那是给 Zed 的欢迎语）。
			// 它不是回答，不落进 transcript —— 否则它会粘在第一条回复前面。
			if (!routing.promptIssued()) {
				this.onPreludeText(update.content.text);
				return;
			}
			sink.onTextDelta(update.content.text);
		} else if (kind === "agent_thought_chunk" && typeof update.content?.text === "string") {
			if (!routing.promptIssued()) {
				this.onPreludeText(update.content.text);
				return;
			}
			sink.onThinkingDelta(update.content.text);
		} else if (kind === "tool_call" || kind === "tool_call_update") {
			routing.tools.handle(outerSessionId, kind, update, sink, true);
		} else if (kind === "usage_update") {
			// ACP `UsageUpdate` = { used, size, cost? }：size 是模型的上下文窗口，
			// used 是当前占用。窗口给底栏的分母，占用给分子（两者都只有引擎知道）。
			if (
				this.contextWindowTrusted &&
				typeof update.size === "number" &&
				Number.isFinite(update.size) &&
				update.size > 0
			) {
				routing.usage.contextWindow = update.size;
			}
			if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
				routing.usage.contextUsed = update.used;
			}
			if (update.cost && typeof update.cost === "object") routing.usage.cost = update.cost as typeof routing.usage.cost;
			// 回合进行中就推一次：`session/prompt` 要等到回合结束才返回，
			// 手动 `/compact` 之后的回落值不能拖到那时才上屏（issue #1082）。
			if (routing.usage.contextUsed !== undefined) {
				sink.onUsageUpdate?.(
					routing.usage.contextWindow !== undefined
						? { contextTokens: routing.usage.contextUsed, contextWindow: routing.usage.contextWindow }
						: { contextTokens: routing.usage.contextUsed },
				);
			}
		} else if (kind === "compaction_update") {
			// ACP 的压缩生命周期（`session.compaction` 协商后才发）。宿主用它与
			// `compaction_summary_chunk` 画横幅/落摘要卡；未知 kind 仍走 onCustomUpdate。
			const compactionId = typeof update.compactionId === "string" ? update.compactionId : "";
			if (compactionId) {
				const summary = acpCompactionSummaryText(update.summary);
				const error = typeof update.error === "string" && update.error.trim() ? update.error.trim() : "";
				sink.onCompactionUpdate?.({
					compactionId,
					status: typeof update.status === "string" ? update.status : "in_progress",
					...(summary ? { summary } : {}),
					...(error ? { error } : {}),
				});
			}
		} else if (kind === "compaction_summary_chunk") {
			const compactionId = typeof update.compactionId === "string" ? update.compactionId : "";
			const text = acpCompactionSummaryText([update.content]);
			if (compactionId && text) sink.onCompactionSummaryChunk?.({ compactionId, text });
		} else if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
			this.updateNativeSlashCommands(update.availableCommands);
		} else if (handlePlanSessionUpdate(kind, update)) {
			// handled above
		} else if (kind === "session_message") {
			sink.onSubagentMessage?.(subagentMessageFromUpdate(update, false));
		} else {
			this.onCustomUpdate(update, { sessionId: outerSessionId, replaying, sink });
		}
	}

	/**
	 * ACP `subagent_update`: the first one announces a child session on `parentSessionId`;
	 * later ones patch its labels/state. The host returns the sink that owns that child's
	 * transcript; nested announcements recurse through the child sink.
	 */
	private handleSubagentAnnouncement(
		update: Record<string, any>,
		parentSessionId: string,
		replaying: boolean,
		routing: AcpUpdateRouting,
	): void {
		const childSessionId = typeof update.sessionId === "string" ? update.sessionId : "";
		if (!childSessionId) return;
		const slot = this.slot;
		const merged = mergeSubagentInfo(slot.subagentInfo.get(childSessionId), update, parentSessionId, replaying);
		slot.noteChild(childSessionId, merged);
		let childSink = slot.subagentSinks.get(childSessionId);
		if (!childSink) {
			const parentSink =
				parentSessionId === routing.rootSessionId() ? routing.sink : slot.subagentSinks.get(parentSessionId);
			childSink = parentSink?.onSubagentSpawned?.(merged);
			if (!childSink) return;
			slot.subagentSinks.set(childSessionId, childSink);
			// The card for a root-level child lives in the transcript of the turn that
			// announced it. Keep that owner so a later turn on the same connection does not
			// swallow the child's prompt/reply messages.
			if (parentSessionId === routing.rootSessionId()) routing.onRootChild?.(childSessionId);
		}
		childSink.onState(merged);
	}

	/** Native children the live connection still runs; the slot is the single source for liveness. */
	override liveSubagentSessionIds(): string[] {
		return this.gen ? this.gen.slot.liveChildSessions() : [];
	}

	private stopRun(run: ActiveAcpRun): Promise<void> {
		if (run.stopped) return run.stopped;
		const gen = run.gen;
		if (!gen) {
			// A one-shot replay owns no generation; its own `finally` closes the slot.
			run.stopped = run.slot.release(run.cancelled ? "abort" : "replay-end", async () => {
				await run.slot.connection?.stop();
				await run.done;
			});
			return run.stopped;
		}
		// Keepalive: a normal turn leaves the conversation's connection open (the next turn
		// reuses it, and background children keep running). Only an explicit stop takes the
		// process down. A close already started by `finishTurn` (dead connection) is awaited.
		run.stopped = run.cancelled
			? this.releaseGeneration(gen, "abort").then(() => run.done)
			: (gen.releasePromise ?? run.done).then(() => run.done);
		return run.stopped;
	}

	/**
	 * Cancel one native child session on the live connection (ACP `session/cancel` with the
	 * child's `sessionId`). The protocol only permits this while the child advertised
	 * `capabilities.cancel`; the parent turn and siblings keep running. It also works
	 * between turns, while the connection is kept alive for background children.
	 */
	override async cancelSubagent(sessionId: string): Promise<boolean> {
		const gen = this.gen;
		if (this.disposed || !sessionId || !gen || gen.released || !gen.slot.connection) return false;
		if (!gen.slot.subagentCancel.has(sessionId)) return false;
		// The protocol requires pending permission requests of the cancelled session to be
		// answered with the `cancelled` outcome; resolve them before the engine drops them.
		for (const [requestId, entry] of gen.pendingApprovals) {
			if (entry.params.sessionId === sessionId) {
				gen.pendingApprovals.delete(requestId);
				entry.resolve("cancel");
			}
		}
		await gen.slot.connection.cancel(sessionId, this.cancelMode);
		return true;
	}

	/**
	 * Replay a persisted session with `session/load`, rebuilding only the native child
	 * conversations. The host already owns the root transcript, so root text/tool updates
	 * are ignored; the load replays children parent-first and the sinks are exactly the
	 * ones a live turn uses. The connection is closed as soon as the replay finishes.
	 */
	override async replaySession(sessionId: string, sink: AgentEventSink): Promise<AgentSessionReplayOutcome> {
		// A live generation already owns the engine session; replay would spawn a second
		// adapter process. Rows are still live, so there is nothing to rebuild — and the host
		// must not touch them (that is the difference between "skipped" and "failed").
		if (this.disposed || this.active || this.hasOpenGeneration() || !sessionId) return "skipped";
		const closeBarrier = this.slot.closeBarrier();
		if (closeBarrier) await closeBarrier;
		if (this.disposed) return "skipped";
		// The advertisement is a property of the agent binary: once it says "no load", stop paying
		// for a process spawn on every conversation switch.
		if (this.loadSupported === false) return "skipped";
		const cwd = this.cwd;
		const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		if (this.disposed) return "skipped";
		// 同 `sendPrompt`：先占住这一代再起进程，抢不到就不起（别让子进程没人收）。
		if (!this.claimGeneration("replayed")) return "skipped";
		let spawned: ReturnType<typeof spawnChildPiped>;
		try {
			spawned = spawnChildPiped({
				cmd: launch.file,
				args: launch.args,
				cwd,
				...(launch.env ? { env: launch.env } : {}),
			});
		} catch {
			await this.slot.release("superseded", async () => {});
			return "failed";
		}

		let finish!: () => void;
		this.slot.sessionId = sessionId;
		const run: ActiveAcpRun = {
			slot: this.slot,
			cancelled: false,
			done: new Promise<void>((resolve) => {
				finish = resolve;
			}),
		};
		this.active = run;

		let settled = false;
		// 与真回合同一个工具卡生命周期：重放出来的子会话转录必须和活着时一模一样，流式输出也算。
		const tools = new AcpToolCallRouter(this.name);
		const slot = this.slot;

		const connection = new AcpConnection(
			spawned.child,
			spawned,
			this.acpLabel,
			({ method, params }) => {
				if (settled || method !== "session/update") return;
				this.routeSessionUpdate(params, {
					sink,
					rootSessionId: () => sessionId,
					replaying: () => true,
					promptIssued: () => false,
					tools,
					usage: {},
				});
			},
			async (request) => {
				// History replay must not prompt the user; permissions belong to a live turn.
				if (request.method === "session/request_permission") {
					return formatAcpPermissionResponse(request.params as AcpPermissionRequestParams, "cancel");
				}
				throw new AcpRpcError(`Unsupported ${this.acpLabel} request during replay: ${request.method}`, -32601);
			},
		);
		run.slot.attachConnection(connection);
		run.slot.opened(sessionId);

		try {
			const initResult = await connection.initialize(this.getInitializeOptions());
			// 广告也是重放入口的事实：不记的话，一次历史恢复之后 steering 又变回"未知"，
			// 同一份广告两个入口只写了一个（loadSupported 记了，steering 没记）。
			this.noteSteeringSupport(initResult);
			await this.beforeSessionOpen(connection, initResult);
			const caps = initResult.agentCapabilities;
			const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
			// 这份记忆是单向的，且由上面那次早退兑现：运行期证明过「不支持」之后，广告再好也不再见一次
			// （与 steering 同一口径）。
			const canLoadSession = caps?.loadSession === true || (caps?.loadSession !== false && !sessionCaps?.resume);
			this.loadSupported = canLoadSession;
			if (!canLoadSession) return "skipped";
			sink.onSubagentReset?.();
			await connection.request(
				"session/load",
				{
					...this.getSessionParams(cwd, this.mcpServersForAgent(this.getMcpServers(cwd), initResult)),
					sessionId,
				},
				SESSION_LOAD_TIMEOUT_MS,
			);
			return "replayed";
		} catch {
			// A load that failed midway may have announced a subset of the children; the host
			// clears them on "failed" (UniversalSession drops the partial rows).
			return "failed";
		} finally {
			settled = true;
			if (this.active === run) this.active = undefined;
			// 先 resolve `run.done` 再 release：abort()/dispose() 可能已经用 `stopRun` 开了同一次 release，
			// 而那个关闭回调在 `await run.done`。把它放到 release 之后，两边就互相等死了。
			finish();
			await slot.release("replay-end", async () => {
				await connection.stop();
				// Same per-run cleanup a live turn runs (codex's model-rewrite proxy listens on a loopback
				// port and is only closed here), so a replay cannot outlive its own run state.
				await this.afterRunCleanup().catch(() => undefined);
			});
		}
	}

	/**
	 * 停止。三种窗口的行为**各不一样**，别把它们合成一个副作用：
	 *
	 * - 有回合在跑：取消它，并收掉这条连接——`session/cancel` 本来就是会话级，
	 *   该连接上全部原生子会话会一起被取消，留着也没有活工作可保。
	 * - 回合在起但还没登记 run（等关闭屏障 / 解析或自动安装适配器）：只置停止标记，
	 *   让这次呈报在下一个 await 之后自己收场；**不碰连接**，它正是这一轮要复用的那条。
	 * - 什么都没在跑：显式停止就是对现存连接说的，收掉它（后台子代理行由宿主标 unknown）；
	 *   没有连接时它什么也不做。
	 */
	async abort(): Promise<void> {
		this.clearIdleReap();
		const run = this.active;
		if (run) {
			run.cancelled = true;
			await this.stopRun(run);
			return;
		}
		if (this.starting) {
			this.abortRequested = true;
			return;
		}
		// 没有宿主回合、但对话仍持有一条保活连接（后台子代理在跑）：显式停止把整条连接收掉，
		// 子行标成 unknown 并带原因。正常回收依然只发生在 dismiss / dispose。
		await this.releaseIfLive("abort");
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.clearIdleReap();
		await this.abort();
		// A generation can outlive `abort()` (no run, nothing starting): make dispose final.
		await this.releaseIfLive("dispose");
		// 历史重放这类一次性连接不属于任何代，也要在这里彻底收干净。
		await this.slot.release("dispose", async () => {
			await this.slot.connection?.stop();
		});
	}
}
