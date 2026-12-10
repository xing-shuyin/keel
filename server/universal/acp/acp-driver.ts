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
	type AgentSubagentInfo,
	type AgentSubagentMessage,
	type AgentSubagentSink,
	type AgentTurnUsage,
	type InternalMcpEndpoint,
	type SteerOutcome,
} from "../driver-base.js";
import { spawnChildPiped } from "../../spawn-child.js";
import { collectEnabledMcpServers, withInternalMcpServer } from "../engine-mcp.js";
import { AcpConnection, AcpRpcError } from "./connection.js";
import { AcpSessionSlot, type AcpSessionReleaseReason } from "./acp-session-slot.js";
import {
	acpCompactionSummaryText,
	acpElicitationContent,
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
	/** The prompt returned while native children still run: the connection stays open. */
	draining: boolean;
	stopped?: Promise<void>;
}

/**
 * One live ACP connection. It can outlive a prompt when the engine still runs native
 * children; `active` is the turn that currently owns root traffic, `last` is the most
 * recent one and keeps receiving late background traffic while the slot drains.
 */
interface AcpGeneration {
	slot: AcpSessionSlot;
	connection: AcpConnection;
	initResult?: AcpInitializeResult;
	sessionResult?: Record<string, any>;
	/** Shared across turns on this connection: a background child's approval outlives its turn. */
	readonly pendingApprovals: Map<string, PendingApprovalEntry>;
	/** Which turn announced each root-level child; its card lives in that turn's transcript. */
	readonly rootChildOwner: Map<string, AcpTurnBinding>;
	active: AcpTurnBinding | null;
	last: AcpTurnBinding | null;
	idleTimer: NodeJS.Timeout | null;
	released: boolean;
	releasePromise?: Promise<void>;
	closeNotified: boolean;
}

/**
 * Everything one `session/prompt` turn needs that is **not** connection state: the host
 * sink for root traffic, the tool-call lifecycle, and the per-turn usage/elicitation
 * bookkeeping. The connection dispatcher reads the generation's current binding at frame
 * time, so the next prompt can reuse the same process instead of spawning a new one.
 */
interface AcpTurnBinding {
	gen: AcpGeneration;
	sink: AgentEventSink;
	run: ActiveAcpRun;
	tools: AcpToolCallRouter;
	replaying: boolean;
	settled: boolean;
	promptInFlight: boolean;
	usage?: AgentTurnUsage;
	contextWindow?: number;
	contextUsed?: number;
	cost?: { amount?: number; currency?: string };
	pendingAsyncElicitations: Set<Promise<{ replyText: string | null }>>;
	bridgedTaskCalls: Map<string, BridgedTaskCall>;
	finishTurn(error?: Error): void;
	dispatch(params: Record<string, any>): void;
	handleRequest(request: AcpServerRequest): Promise<unknown>;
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

/** Host-owned slash commands that must always be handled by pi-web-ui rather than forwarded to ACP. */
const HOST_OWNED_SLASH = new Set([
	"new",
	"name",
	"model",
	"cwd",
	"thinking",
	"resume",
	"reload",
	"help",
	"copy",
	"subagent",
	"pi-web-ui:quit",
]);

const acpSlashCache = new Map<string, AcpAvailableCommand[]>();

/**
 * How long a connection with no live children stays open after the last child settles.
 *
 * This is **idle reaping only**: a running child has no deadline at all (it may run for
 * days), and a new prompt during the grace reuses the process. 30s is the initial value;
 * lower it once real last-frame persistence latency is measured.
 */
const DEFAULT_ACP_SUBAGENT_IDLE_GRACE_MS = 30_000;

function acpSubagentIdleGraceMs(): number {
	const raw = process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS?.trim();
	if (!raw) return DEFAULT_ACP_SUBAGENT_IDLE_GRACE_MS;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : DEFAULT_ACP_SUBAGENT_IDLE_GRACE_MS;
}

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
	protected sessionId = "";
	protected systemPromptAppendix = "";
	protected internalMcp: InternalMcpEndpoint | null = null;
	protected disposed = false;

	private active?: ActiveAcpRun;
	/** Connection/session/child ownership for the current (and next) ACP connection. */
	private readonly slot = new AcpSessionSlot();
	/** The live connection generation, including its drain timer; null while closed. */
	private gen: AcpGeneration | null = null;
	private nativeSlashCommands: AcpAvailableCommand[] = [];
	private slashCommandsChanged = false;
	/** `initialize` advertisement of `session/load`, memoized so a replay never spawns a CLI twice for nothing. */
	private replayLoadSupported: boolean | undefined;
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

	/** How `session/cancel` is sent on abort. Defaults to `"request"` for broad compatibility. */
	protected get cancelMode(): AcpCancelMode {
		return "request";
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

	/** Override to customize ACP `initialize` capabilities or client info. */
	protected getInitializeOptions(): AcpInitializeOptions {
		return {};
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
		this.sessionId = "";
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		this.sessionId = sessionId;
	}

	/**
	 * Forks an existing ACP session via `session/fork` when the agent advertises
	 * `agentCapabilities.sessionCapabilities.fork`. Returns `""` when unsupported so the
	 * universal session layer can fall back to context-rebuilt branching.
	 */
	override async forkSession(sessionId: string): Promise<string> {
		if (!sessionId || this.disposed) return "";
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
			const mcpServers = this.getMcpServers(cwd);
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
			.filter((cmd) => !HOST_OWNED_SLASH.has(cmd.name.replace(/^\//, "")))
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
		if (HOST_OWNED_SLASH.has(bare)) return false;
		return this.resolveNativeSlashCommands().some((cmd) => cmd.name.replace(/^\//, "") === bare);
	}

	consumeSlashCommandsChanged(): boolean {
		const changed = this.slashCommandsChanged;
		this.slashCommandsChanged = false;
		return changed;
	}

	override async respondApproval(requestId: string, decision: "approve" | "edit" | "deny"): Promise<boolean> {
		// Approvals live on the connection generation: a background child's prompt must stay
		// answerable after its parent turn ended (drain), and the next turn shares the same map.
		const pending = this.gen?.pendingApprovals;
		const entry = pending?.get(requestId);
		if (!entry || !pending) return false;
		pending.delete(requestId);
		entry.resolve(decision);
		return true;
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) throw new Error(`${this.name} driver disposed`);
		if (this.active) throw new Error(`${this.name} is already running`);

		const cwd = this.cwd;
		const content = buildAcpPromptContent(prompt, attachments, {
			systemPromptAppendix: this.systemPromptAppendix,
			hasExistingSession: Boolean(this.sessionId),
			driverLabel: this.name,
		});

		let gen = this.reusableGeneration();
		const reuse = Boolean(gen);
		if (gen) {
			// A new prompt arrived while children ran (or during the idle grace): cancel the
			// reaper and keep the same process, so background children survive.
			this.cancelIdleGrace(gen);
		} else {
			// The previous turn may still be closing (the host starts queued prompts from
			// `onTurnComplete`, before that turn's `finally`). Wait for the slot instead of
			// racing `beginOpen()`. No barrier = closed, and the spawn below stays synchronous.
			const closeBarrier = this.slot.closeBarrier();
			if (closeBarrier) await closeBarrier;
			if (this.disposed) throw new Error(`${this.name} driver disposed`);

			const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
			const spawned = spawnChildPiped({
				cmd: launch.file,
				args: launch.args,
				cwd,
				...(launch.env ? { env: launch.env } : {}),
			});
			this.slot.beginOpen("fresh");
			gen = this.createGeneration(spawned);
			this.gen = gen;
			this.slot.attachConnection(gen.connection);
		}

		const generation = gen!;
		const binding = this.createTurnBinding(generation, sink);
		generation.active = binding;
		generation.last = binding;
		this.active = binding.run;
		const slot = generation.slot;
		slot.sessionId ||= this.sessionId;

		try {
			if (!reuse) {
				const connection = generation.connection;
				const initResult = await connection.initialize(this.getInitializeOptions());
				generation.initResult = initResult;
				this.noteSteeringSupport(initResult);
				await this.beforeSessionOpen(connection, initResult);
				const mcpServers = this.getMcpServers(cwd);
				const sessionParams = this.getSessionParams(cwd, mcpServers);
				const caps = initResult.agentCapabilities;
				const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
				const canLoadSession = caps?.loadSession === true || (caps?.loadSession !== false && !sessionCaps?.resume);
				const canResumeSession = Boolean(sessionCaps?.resume);
				slot.origin = this.sessionId ? (canLoadSession ? "replayed" : canResumeSession ? "reused" : "fresh") : "fresh";
				// A new engine session or a load both discard the host-side child state: the load
				// replays children parent-first, and a new session has none.
				sink.onSubagentReset?.();
				let sessionResult: Record<string, any>;
				if (this.sessionId && canLoadSession) {
					binding.replaying = true;
					try {
						sessionResult = (await connection.request("session/load", {
							...sessionParams,
							sessionId: this.sessionId,
						})) ?? { sessionId: this.sessionId };
					} catch (err) {
						if (err instanceof AcpRpcError && err.code === -32601) {
							binding.replaying = false;
							slot.origin = canResumeSession ? "reused" : "fresh";
							sessionResult = canResumeSession
								? ((await connection.request("session/resume", {
										...sessionParams,
										sessionId: this.sessionId,
									})) ?? { sessionId: this.sessionId })
								: ((await connection.request("session/new", sessionParams)) ?? {});
						} else {
							throw err;
						}
					} finally {
						binding.replaying = false;
					}
				} else if (this.sessionId && canResumeSession) {
					slot.origin = "reused";
					sessionResult = (await connection.request("session/resume", {
						...sessionParams,
						sessionId: this.sessionId,
					})) ?? { sessionId: this.sessionId };
				} else {
					slot.origin = "fresh";
					sessionResult = (await connection.request("session/new", sessionParams)) ?? {};
				}
				generation.sessionResult = sessionResult;
				slot.sessionId = String(sessionResult.sessionId ?? slot.sessionId);
				this.noteBindingSession(binding, slot.sessionId);
				slot.opened(slot.sessionId);
				this.onSessionInitialized(initResult, sessionResult);
				await this.configureSession(connection, slot.sessionId, initResult, sessionResult);
			} else if (generation.initResult && generation.sessionResult) {
				// Reused process: apply the current model/mode/thinking before prompting.
				await this.configureSession(
					generation.connection,
					slot.sessionId,
					generation.initResult,
					generation.sessionResult,
				);
			}

			slot.beginPrompt();
			await this.runPromptLoop(binding, content);
		} catch (error) {
			binding.finishTurn(error instanceof Error ? error : new Error(String(error)));
		} finally {
			await this.stopRun(binding.run);
		}
	}

	/** The live connection a prompt may reuse; only a draining generation qualifies. */
	private reusableGeneration(): AcpGeneration | null {
		const gen = this.gen;
		if (!gen || gen.released || !gen.connection) return null;
		if (gen.slot.state !== "draining") return null;
		return gen;
	}

	private createGeneration(spawned: ReturnType<typeof spawnChildPiped>): AcpGeneration {
		const gen: AcpGeneration = {
			slot: this.slot,
			connection: null as unknown as AcpConnection,
			pendingApprovals: new Map(),
			rootChildOwner: new Map(),
			active: null,
			last: null,
			idleTimer: null,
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
		gen.connection = connection;
		void connection.closedPromise.then(() => {
			// A prompt in flight sees its request reject and owns the close path; a drain
			// generation has nobody to notice, so release it here (children become unknown).
			if (gen.released || gen.active) return;
			void this.releaseGeneration(gen, "connection-lost");
		});
		return gen;
	}

	private createTurnBinding(gen: AcpGeneration, sink: AgentEventSink): AcpTurnBinding {
		let finish!: () => void;
		const run: ActiveAcpRun = {
			slot: gen.slot,
			gen,
			cancelled: false,
			draining: false,
			done: new Promise<void>((resolve) => {
				finish = resolve;
			}),
		};
		let binding!: AcpTurnBinding;
		binding = {
			gen,
			sink,
			run,
			tools: new AcpToolCallRouter(this.name, {
				bridgeTaskTool: (id, toolName, update) => this.bridgeTaskTool(binding, id, toolName, update),
				bridgeSteps: (key, toolName, update) => this.bridgeSteps(binding, key, toolName, update),
			}),
			replaying: false,
			settled: false,
			promptInFlight: false,
			pendingAsyncElicitations: new Set(),
			bridgedTaskCalls: new Map(),
			finishTurn: (error) => this.finishBindingTurn(binding, finish, error),
			dispatch: (params) => this.dispatchUpdate(binding, params),
			handleRequest: (request) => this.handleAcpRequest(binding, request),
		};
		return binding;
	}

	private finishBindingTurn(binding: AcpTurnBinding, resolveDone: () => void, error?: Error): void {
		if (binding.settled) return;
		binding.settled = true;
		const { run, gen } = binding;
		const slot = gen.slot;
		const live = slot.liveChildSessions();
		slot.endPrompt();
		if (gen.active === binding) gen.active = null;
		gen.last = binding;
		if (run.cancelled) {
			// Explicit stop takes the whole process down; children become unknown.
			run.draining = false;
			slot.seal();
		} else if (live.length > 0 && !gen.connection.isClosed) {
			// The turn is over for the user (success or a turn-level error); the engine still
			// owns live children. No deadline: a background child may run for days. Idle grace
			// starts only once all settle. A dead connection cannot drain — it falls through.
			slot.beginDrain();
			run.draining = true;
		} else {
			slot.seal();
		}
		if (this.active === run) this.active = undefined;
		const model = this.getCurrentModel();
		if (run.cancelled) {
			// The host already finalized the turn.
		} else if (error) {
			binding.sink.onError(error);
		} else {
			binding.sink.onTurnComplete({
				...(binding.usage ? { usage: binding.usage } : {}),
				...(model !== undefined ? { model } : {}),
			});
		}
		resolveDone();
	}

	private noteBindingSession(binding: AcpTurnBinding, sessionId: unknown): void {
		if (typeof sessionId !== "string" || !sessionId || this.sessionId === sessionId) return;
		this.sessionId = sessionId;
		binding.gen.slot.sessionId = sessionId;
		binding.sink.onSessionStarted?.(sessionId);
	}

	private async runPromptLoop(binding: AcpTurnBinding, content: AcpContentBlock[]): Promise<void> {
		const { run, gen } = binding;
		const slot = gen.slot;
		let nextPromptContent: AcpContentBlock[] | null = content;
		let lastStopReason: string | undefined;
		while (nextPromptContent && !run.cancelled && !binding.settled) {
			binding.promptInFlight = true;
			let promptResult: AcpPromptResult;
			try {
				promptResult =
					(await gen.connection.request<AcpPromptResult>(
						"session/prompt",
						{ sessionId: slot.sessionId, prompt: nextPromptContent },
						0,
					)) ?? {};
			} finally {
				binding.promptInFlight = false;
			}
			lastStopReason = promptResult.stopReason;
			binding.usage = mergeAcpUsage(
				binding.usage,
				parseAcpUsage(promptResult.usage, {
					contextWindow: binding.contextWindow,
					contextUsed: binding.contextUsed,
					cost: binding.cost,
					inputIncludesCache: this.acpUsageInputIncludesCache,
				}),
			);
			nextPromptContent = null;
			if (run.cancelled || promptResult.stopReason === "cancelled") break;
			if (binding.pendingAsyncElicitations.size > 0) {
				const outcomes = await Promise.all(Array.from(binding.pendingAsyncElicitations));
				const replies = outcomes.map((entry) => entry.replyText).filter((text): text is string => Boolean(text));
				if (replies.length > 0 && !run.cancelled) {
					nextPromptContent = [{ type: "text", text: replies.join("\n\n") }];
				}
			}
		}
		if (lastStopReason === "cancelled" && !run.cancelled) {
			binding.finishTurn(new Error(`${this.name} turn cancelled`));
		} else {
			binding.finishTurn();
		}
	}

	private dispatchUpdate(binding: AcpTurnBinding, params: Record<string, any>): void {
		const { gen } = binding;
		if (gen.released) return;
		// After a turn settles only a draining generation may still receive frames: those are
		// the background children's updates and root hand-backs. A closing generation drops.
		if (binding.settled && gen.slot.state !== "draining") return;
		const update = params.update ?? {};
		const kind = update.sessionUpdate;
		const outerSessionId =
			typeof params.sessionId === "string" && params.sessionId ? params.sessionId : gen.slot.sessionId;
		const isRootSession = outerSessionId === gen.slot.sessionId;

		if (kind === "subagent_update") {
			this.handleSubagentUpdate(binding, update, outerSessionId);
			return;
		}

		// Traffic of a native child session goes to that child's transcript. The RFD
		// forbids guessing a parent, so an unannounced child is dropped.
		if (!isRootSession) {
			const childSink = gen.slot.subagentSinks.get(outerSessionId);
			if (!childSink) return;
			if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
				childSink.onTextDelta(update.content.text);
			} else if (kind === "agent_thought_chunk" && typeof update.content?.text === "string") {
				childSink.onThinkingDelta(update.content.text);
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				binding.tools.handle(outerSessionId, kind, update, childSink, false);
			} else if (kind === "session_message") {
				childSink.onMessage?.(subagentMessageFromUpdate(update, binding.replaying));
			}
			return;
		}

		const sink = binding.sink;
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

		if (binding.replaying) {
			// The root transcript is already in the host's own message store; only native
			// child history is rebuilt from this replay (handled above by session id).
			if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
				this.updateNativeSlashCommands(update.availableCommands);
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				// 根历史整段丢弃，但计划板仍要读这些帧里的工具名。
				const id = String(update.toolCallId ?? "");
				if (id) binding.tools.observeName(outerSessionId, id, update);
			} else if ((kind === "plan_update" || kind === "plan_removed") && handlePlanSessionUpdate(kind, update)) {
				// Replay plan_update/plan_removed on session/load while ignoring legacy `plan` replays.
			} else if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
				// 根对话的压缩卡已经随 keel 自己的消息存储落盘；重放再插一次会重复。
			} else {
				this.onCustomUpdate(update, { sessionId: outerSessionId, replaying: true, sink });
			}
			return;
		}

		if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
			sink.onTextDelta(update.content.text);
		} else if (kind === "agent_thought_chunk" && typeof update.content?.text === "string") {
			sink.onThinkingDelta(update.content.text);
		} else if (kind === "tool_call" || kind === "tool_call_update") {
			binding.tools.handle(outerSessionId, kind, update, sink, true);
		} else if (kind === "usage_update") {
			// ACP `UsageUpdate` = { used, size, cost? }：size 是模型的上下文窗口，
			// used 是当前占用。窗口给底栏的分母，占用给分子（两者都只有引擎知道）。
			if (
				this.contextWindowTrusted &&
				typeof update.size === "number" &&
				Number.isFinite(update.size) &&
				update.size > 0
			) {
				binding.contextWindow = update.size;
			}
			if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
				binding.contextUsed = update.used;
			}
			if (update.cost && typeof update.cost === "object") binding.cost = update.cost as typeof binding.cost;
			// 回合进行中就推一次：`session/prompt` 要等到回合结束才返回，
			// 手动 `/compact` 之后的回落值不能拖到那时才上屏（issue #1082）。
			if (binding.contextUsed !== undefined) {
				sink.onUsageUpdate?.(
					binding.contextWindow !== undefined
						? { contextTokens: binding.contextUsed, contextWindow: binding.contextWindow }
						: { contextTokens: binding.contextUsed },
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
			const message = subagentMessageFromUpdate(update, false);
			const childId =
				message.senderSessionId === gen.slot.sessionId ? message.recipientSessionId : message.senderSessionId;
			const owner = childId ? gen.rootChildOwner.get(childId) : undefined;
			(owner ?? binding).sink.onSubagentMessage?.(message);
		} else {
			this.onCustomUpdate(update, { sessionId: outerSessionId, replaying: false, sink });
		}
	}

	private bridgeSteps(binding: AcpTurnBinding, key: string, name: string, update: Record<string, any>): void {
		const isUpdateStepsTool = /(?:^|[:/_])update_steps$/i.test(name);
		const isTodoWriteTool = /(?:^|[:/_])todo_?write$/i.test(name);
		if (isUpdateStepsTool) {
			const args = extractAcpToolArgs(update);
			if (Array.isArray(args.steps)) {
				binding.sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(args.steps).steps);
			}
			return;
		}
		if (isTodoWriteTool) {
			const args = extractAcpToolArgs(update);
			if (Array.isArray(args.todos)) {
				binding.sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(args.todos).steps);
			}
		}
	}

	private bridgeTaskTool(binding: AcpTurnBinding, id: string, rawName: string, update: Record<string, any>): boolean {
		if (!this.bridgeTaskToolToSubagent) return false;
		const isTaskTool = /(?:^|[:/_])task$/i.test(rawName);
		const bridgedTaskCalls = binding.bridgedTaskCalls;
		if (!bridgedTaskCalls.has(id) && !isTaskTool) return false;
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
				parentSessionId: binding.gen.slot.sessionId,
				title: desc ?? (role ? `Subagent (${role})` : "Subagent"),
				...(role ? { description: role } : {}),
				state: { state: "running" },
				replaying: binding.replaying,
			};
			const childSink = binding.sink.onSubagentSpawned?.(info);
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
				senderSessionId: binding.gen.slot.sessionId,
				recipientSessionId: entry.subagentSessionId,
				content: [{ type: "text", text: promptText }],
				replaying: binding.replaying,
			};
			binding.sink.onSubagentMessage?.(promptMsg);
			entry.childSink.onMessage?.({
				senderSessionId: binding.gen.slot.sessionId,
				recipientSessionId: entry.subagentSessionId,
				content: [{ type: "text", text: promptText }],
				replaying: binding.replaying,
			});
		}
		const out = extractAcpToolOutput(update, this.name);
		if (out.output && out.output !== entry.lastOutput) {
			const delta = out.output.startsWith(entry.lastOutput) ? out.output.slice(entry.lastOutput.length) : out.output;
			entry.lastOutput = out.output;
			if (delta && !binding.replaying) entry.childSink.onTextDelta(delta);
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
				binding.sink.onSubagentMessage?.({
					senderSessionId: entry.subagentSessionId,
					recipientSessionId: binding.gen.slot.sessionId,
					content: [{ type: "text", text: summary }],
					replaying: binding.replaying,
				});
			}
			bridgedTaskCalls.delete(id);
		}
		return true;
	}

	/**
	 * ACP `subagent_update`: the first one announces a child session on `parentSessionId`;
	 * later ones patch its labels/state. The host returns the sink that owns that child's
	 * transcript; nested announcements recurse through the child sink.
	 */
	private handleSubagentUpdate(binding: AcpTurnBinding, update: Record<string, any>, parentSessionId: string): void {
		const slot = binding.gen.slot;
		const childSessionId = typeof update.sessionId === "string" ? update.sessionId : "";
		if (!childSessionId) return;
		const merged = mergeSubagentInfo(slot.subagentInfo.get(childSessionId), update, parentSessionId, binding.replaying);
		slot.subagentInfo.set(childSessionId, merged);
		if (merged.capabilities?.cancel) slot.subagentCancel.add(childSessionId);
		else slot.subagentCancel.delete(childSessionId);
		let childSink = slot.subagentSinks.get(childSessionId);
		if (!childSink) {
			const parentSink = parentSessionId === slot.sessionId ? binding.sink : slot.subagentSinks.get(parentSessionId);
			childSink = parentSink?.onSubagentSpawned?.(merged);
			if (!childSink) return;
			slot.subagentSinks.set(childSessionId, childSink);
			// The card for a root-level child lives in the transcript of the turn that
			// announced it. Keep that owner so a later turn on the same connection does not
			// swallow the child's prompt/reply messages.
			if (parentSessionId === slot.sessionId) binding.gen.rootChildOwner.set(childSessionId, binding);
		}
		childSink.onState(merged);
		this.noteChildState(binding.gen);
	}

	private async handlePermissionRequest(binding: AcpTurnBinding, params: AcpPermissionRequestParams): Promise<unknown> {
		const { sink, gen } = binding;
		const slot = gen.slot;
		if (!sink.supportsApproval || typeof sink.onApprovalRequest !== "function") {
			return formatAcpPermissionResponse(params, "cancel");
		}
		const controller = gen.connection.createQuestionController();
		if (controller.signal.aborted) {
			gen.connection.finishQuestionController(controller);
			return formatAcpPermissionResponse(params, "cancel");
		}
		const requestId = `acp-perm-${++this.approvalSeq}`;
		const toolCall = params.toolCall ?? {};
		const toolName = extractAcpToolName(toolCall);
		const toolArgs = extractAcpToolArgs(toolCall);
		const childSessionId =
			typeof params.sessionId === "string" && params.sessionId !== slot.sessionId ? params.sessionId : undefined;
		const childInfo = childSessionId ? slot.subagentInfo.get(childSessionId) : undefined;
		const decision = await new Promise<"approve" | "edit" | "deny" | "cancel">((resolve) => {
			const done = (value: "approve" | "edit" | "deny" | "cancel") => {
				controller.signal.removeEventListener("abort", onAbort);
				gen.pendingApprovals.delete(requestId);
				resolve(value);
			};
			const onAbort = () => done("cancel");
			controller.signal.addEventListener("abort", onAbort, { once: true });
			gen.pendingApprovals.set(requestId, { params, resolve: done });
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
		gen.connection.finishQuestionController(controller);
		return formatAcpPermissionResponse(params, decision);
	}

	private async handleAcpRequest(binding: AcpTurnBinding, request: AcpServerRequest): Promise<unknown> {
		const { sink, gen } = binding;
		if (request.method === "elicitation/create") {
			const isAsync = request.params?._meta?.codex?.delivery === "async";
			const controller = gen.connection.createQuestionController();
			if (!isAsync) {
				try {
					return await handleAcpElicitationRequest(request.params, sink, controller);
				} finally {
					gen.connection.finishQuestionController(controller);
				}
			}
			let resolveOutcome!: (outcome: { replyText: string | null }) => void;
			const pending = new Promise<{ replyText: string | null }>((resolve) => {
				resolveOutcome = resolve;
			});
			binding.pendingAsyncElicitations.add(pending);
			try {
				const { questions, schema, result } = await askAcpElicitationQuestions(request.params, sink, controller);
				if (result === null || (typeof result === "object" && !Array.isArray(result))) {
					resolveOutcome({ replyText: null });
					return { action: "cancel" };
				}
				if (binding.promptInFlight) {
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
				binding.pendingAsyncElicitations.delete(pending);
				gen.connection.finishQuestionController(controller);
			}
		}
		if (request.method === "session/request_permission") {
			return this.handlePermissionRequest(binding, request.params as AcpPermissionRequestParams);
		}
		const custom = await this.onCustomRequest(request, {
			connection: gen.connection,
			sessionId: gen.slot.sessionId,
			sink,
		});
		if (custom.handled) return custom.result;
		throw new AcpRpcError(`Unsupported ${this.acpLabel} request: ${request.method}`, -32601);
	}

	private cancelIdleGrace(gen: AcpGeneration): void {
		if (!gen.idleTimer) return;
		clearTimeout(gen.idleTimer);
		gen.idleTimer = null;
	}

	private noteChildState(gen: AcpGeneration): void {
		if (gen.released || gen.active || gen.slot.state !== "draining") return;
		if (gen.slot.liveChildSessions().length > 0) {
			this.cancelIdleGrace(gen);
			return;
		}
		this.armIdleGrace(gen);
	}

	private armIdleGrace(gen: AcpGeneration): void {
		if (gen.idleTimer || gen.released) return;
		const ms = acpSubagentIdleGraceMs();
		if (ms <= 0) {
			void this.releaseGeneration(gen, "idle-end");
			return;
		}
		gen.idleTimer = setTimeout(() => {
			gen.idleTimer = null;
			void this.releaseGeneration(gen, "idle-end");
		}, ms);
		gen.idleTimer.unref?.();
	}

	/**
	 * Close a generation. Idempotent; `slot.release()` is still the single close point.
	 * Forced closes with live children notify the host so the rows become `unknown`.
	 */
	private releaseGeneration(gen: AcpGeneration, reason: AcpSessionReleaseReason): Promise<void> {
		if (gen.releasePromise) return gen.releasePromise;
		gen.released = true;
		this.cancelIdleGrace(gen);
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
				// Same lifetime as the connection: codex's loopback model proxy is closed here,
				// not per prompt, so background children keep working during a drain.
				await this.afterRunCleanup().catch(() => undefined);
			})
			.then(() => {
				if (this.gen === gen) this.gen = null;
				const closeReason =
					reason === "turn-end" ||
					reason === "idle-end" ||
					reason === "abort" ||
					reason === "dispose" ||
					reason === "connection-lost" ||
					reason === "superseded"
						? reason
						: null;
				if (!gen.closeNotified && closeReason && (hadLive || reason === "idle-end")) {
					gen.closeNotified = true;
					sink?.onSubagentClosed?.(closeReason);
				}
			});
		return gen.releasePromise;
	}
	/** Optional cleanup hook invoked after each `sendPrompt` run settles. */
	protected async afterRunCleanup(): Promise<void> {}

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

	private stopRun(run: ActiveAcpRun): Promise<void> {
		if (run.stopped) return run.stopped;
		// Draining: the prompt is over but the connection must stay alive for its children.
		if (run.draining) return Promise.resolve();
		const gen = run.gen;
		if (!gen) {
			// A one-shot replay owns no generation.
			run.stopped = run.slot.release(run.cancelled ? "abort" : "replay-end", async () => {
				await run.slot.connection?.stop();
				await run.done;
			});
			return run.stopped;
		}
		run.stopped = this.releaseGeneration(gen, run.cancelled ? "abort" : "turn-end").then(() => run.done);
		return run.stopped;
	}

	/** True while native children on the current connection still run (ACP drain). */
	override hasLiveSubagents(): boolean {
		return this.slot.liveChildSessions().length > 0;
	}

	/**
	 * Cancel one native child session on the live connection (ACP `session/cancel` with the
	 * child's `sessionId`). The protocol only permits this while the child advertised
	 * `capabilities.cancel`; the parent turn and siblings keep running. It also works
	 * during a drain, when no host turn is active.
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
	override async replaySession(sessionId: string, sink: AgentEventSink): Promise<boolean> {
		if (this.disposed || this.active || !sessionId) return false;
		const closeBarrier = this.slot.closeBarrier();
		if (closeBarrier) await closeBarrier;
		if (this.disposed || this.slot.state !== "closed") return false;
		// The advertisement is a property of the agent binary: once it says "no load", stop paying
		// for a process spawn on every conversation switch.
		if (this.replayLoadSupported === false) return false;
		const cwd = this.cwd;
		const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		const spawned = spawnChildPiped({
			cmd: launch.file,
			args: launch.args,
			cwd,
			...(launch.env ? { env: launch.env } : {}),
		});

		let finish!: () => void;
		this.slot.beginOpen("replayed");
		this.slot.sessionId = sessionId;
		const run: ActiveAcpRun = {
			slot: this.slot,
			cancelled: false,
			draining: false,
			done: new Promise<void>((resolve) => {
				finish = resolve;
			}),
		};
		this.active = run;

		let settled = false;
		// 与真回合同一个工具卡生命周期：重放出来的子会话转录必须和活着时一模一样，流式输出也算。
		const tools = new AcpToolCallRouter(this.name);
		const slot = this.slot;

		const handleSubagentUpdate = (update: Record<string, any>, parentSessionId: string) => {
			const childSessionId = typeof update.sessionId === "string" ? update.sessionId : "";
			if (!childSessionId) return;
			const merged = mergeSubagentInfo(slot.subagentInfo.get(childSessionId), update, parentSessionId, true);
			slot.subagentInfo.set(childSessionId, merged);
			if (merged.capabilities?.cancel) run.slot.subagentCancel.add(childSessionId);
			let childSink = slot.subagentSinks.get(childSessionId);
			if (!childSink) {
				const parentSink = parentSessionId === sessionId ? sink : slot.subagentSinks.get(parentSessionId);
				childSink = parentSink?.onSubagentSpawned?.(merged);
				if (!childSink) return;
				slot.subagentSinks.set(childSessionId, childSink);
			}
			childSink.onState(merged);
		};

		const connection = new AcpConnection(
			spawned.child,
			spawned,
			this.acpLabel,
			({ method, params }) => {
				if (settled || method !== "session/update") return;
				const update = params.update ?? {};
				const kind = update.sessionUpdate;
				const outerSessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : sessionId;
				if (kind === "subagent_update") {
					handleSubagentUpdate(update, outerSessionId);
					return;
				}
				if (outerSessionId !== sessionId) {
					const childSink = slot.subagentSinks.get(outerSessionId);
					if (!childSink) return;
					if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
						childSink.onTextDelta(update.content.text);
					} else if (kind === "agent_thought_chunk" && typeof update.content?.text === "string") {
						childSink.onThinkingDelta(update.content.text);
					} else if (kind === "tool_call" || kind === "tool_call_update") {
						tools.handle(outerSessionId, kind, update, childSink, false);
					} else if (kind === "session_message") {
						childSink.onMessage?.(subagentMessageFromUpdate(update, true));
					}
					return;
				}
				// Root history already lives in keel's store. Keep commands fresh, drop the rest.
				if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
					this.updateNativeSlashCommands(update.availableCommands);
				} else if (kind === "session_message") {
					sink.onSubagentMessage?.(subagentMessageFromUpdate(update, true));
				}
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
			await this.beforeSessionOpen(connection, initResult);
			const caps = initResult.agentCapabilities;
			const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
			const canLoadSession = caps?.loadSession === true || (caps?.loadSession !== false && !sessionCaps?.resume);
			this.replayLoadSupported = canLoadSession;
			if (!canLoadSession) return false;
			sink.onSubagentReset?.();
			await connection.request(
				"session/load",
				{
					...this.getSessionParams(cwd, this.getMcpServers(cwd)),
					sessionId,
				},
				120_000,
			);
			return true;
		} catch {
			// A load that failed midway may have announced a subset of the children; the host
			// clears them when this returns false (UniversalSession drops the partial rows).
			return false;
		} finally {
			settled = true;
			if (this.active === run) this.active = undefined;
			await slot.release("replay-end", async () => {
				await connection.stop();
				// Same per-run cleanup a live turn runs (codex's model-rewrite proxy listens on a loopback
				// port and is only closed here), so a replay cannot outlive its own run state.
				await this.afterRunCleanup().catch(() => undefined);
			});
			finish();
		}
	}

	async abort(): Promise<void> {
		if (this.active?.gen) {
			this.active.cancelled = true;
			await this.stopRun(this.active);
			return;
		}
		const gen = this.gen;
		if (gen && !gen.released) {
			// Explicit stop with no host turn (a drain): take the whole connection down.
			await this.releaseGeneration(gen, "abort");
			return;
		}
		if (this.active) {
			// One-shot replay.
			await this.slot.release("abort", async () => {
				await this.slot.connection?.stop();
			});
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		if (this.active) this.active.cancelled = true;
		const gen = this.gen;
		if (gen) {
			await this.releaseGeneration(gen, "dispose");
			return;
		}
		// A connection can outlive `active` only if a previous close failed; make dispose final.
		await this.slot.release("dispose", async () => {
			await this.slot.connection?.stop();
		});
	}
}
