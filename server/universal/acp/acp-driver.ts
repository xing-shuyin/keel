import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentEngineCapabilities, PromptAttachment, SlashCommandInfo } from "../../../shared/protocol.js";
import {
	extractPlanStepsFromMarkdown,
	normalizeSolPlanToPlanSteps,
} from "../../core/runtime/adapters/tools/plan-update.js";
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
import {
	AcpConnection,
	AcpRequestTimeoutError,
	AcpRpcError,
	DEFAULT_CLIENT_CAPABILITIES,
	isAcpInitializeTimeout,
} from "./connection.js";
import { AcpSessionSlot, type AcpSessionOrigin, type AcpSessionReleaseReason } from "./acp-session-slot.js";
import {
	acpCancelMeta,
	acpCompactionSummaryText,
	acpElicitationCancelReason,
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
	supportsSessionSystemPrompt,
	toAcpMcpServers,
	withSessionSystemPrompt,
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

const ACP_STEER_METHOD = "_session/steering";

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
	slot: AcpSessionSlot;

	gen?: AcpGeneration;
	done: Promise<void>;
	cancelled: boolean;
	stopped?: Promise<void>;
}

interface AcpGeneration {
	slot: AcpSessionSlot;
	initResult?: AcpInitializeResult;
	sessionResult?: Record<string, any>;

	readonly pendingApprovals: Map<string, PendingApprovalEntry>;

	readonly rootChildOwner: Map<string, AgentEventSink>;
	active: AcpTurnBinding | null;
	last: AcpTurnBinding | null;

	viaSessionSystemPrompt: boolean;
	/** 打开会话时下发给适配器的 MCP 配置指纹（#1303）：复用连接时对不上就要重载会话。 */
	mcpFingerprint?: string;
	/** 复用连接重载会话期间为 true：适配器回放的历史不进 sink。 */
	reloadReplay?: boolean;
	released: boolean;
	releasePromise?: Promise<void>;
	closeNotified: boolean;
}

interface AcpTurnBinding {
	sink: AgentEventSink;
	dispatch(params: Record<string, any>): void;
	handleRequest(request: AcpServerRequest): Promise<unknown>;
}

/**
 * MCP 配置指纹（#1303）：只要下发给适配器的服务器列表（名字、传输、URL、鉴权头）变了，
 * 复用连接上的适配器就还在用旧配置——必须重载会话或换连接。
 */
function acpMcpFingerprint(servers: readonly AcpMcpServer[]): string {
	try {
		return JSON.stringify(
			servers
				.map((s) => {
					const raw = s as unknown as Record<string, unknown>;
					const headers = raw.headers as Record<string, unknown> | undefined;
					return {
						name: raw.name ?? "",
						type: raw.type ?? "",
						url: raw.url ?? "",
						command: raw.command ?? "",
						args: raw.args ?? [],
						headers: headers
							? Object.fromEntries(Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
							: null,
					};
				})
				.sort((a, b) => (String(a.name) < String(b.name) ? -1 : String(a.name) > String(b.name) ? 1 : 0)),
		);
	} catch {
		return "";
	}
}

function acpIdleReapMs(): number {
	const raw = process.env.KEEL_ACP_IDLE_REAP_MS?.trim();
	if (!raw) return 10 * 60_000;
	if (/^(off|false|no)$/i.test(raw)) return 0;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0) return 10 * 60_000;
	return Math.min(value, 6 * 60 * 60_000);
}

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

		...(next.costUSD !== undefined
			? { costUSD: next.costUSD, ...(next.costBasis ? { costBasis: next.costBasis } : {}) }
			: prev.costUSD !== undefined
				? { costUSD: prev.costUSD, ...(prev.costBasis ? { costBasis: prev.costBasis } : {}) }
				: {}),
	};
}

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

interface AcpUpdateRouting {
	readonly sink: AgentEventSink;

	rootSessionId(): string;

	replaying(): boolean;

	promptIssued(): boolean;

	readonly tools: AcpToolCallRouter;

	readonly usage: {
		contextWindow?: number;
		contextUsed?: number;
		cost?: { amount?: number; currency?: string };
	};

	readonly onRootChild?: (childSessionId: string) => void;
}

interface AcpToolCallHooks {
	bridgeTaskTool?(callId: string, toolName: string, update: Record<string, any>): boolean;
	bridgeSteps?(key: string, toolName: string, update: Record<string, any>): void;
}

class AcpToolCallRouter {
	private readonly started = new Set<string>();
	private readonly ended = new Set<string>();

	private readonly argsText = new Map<string, string>();
	private readonly names = new Map<string, string>();

	private readonly outputChunks = new Map<string, string>();

	constructor(
		private readonly label: string,
		private readonly hooks: AcpToolCallHooks = {},
	) {}

	nameOf(key: string, update: Record<string, any>): string {
		const rawName = extractAcpToolName(update);
		if (rawName !== "tool") this.names.set(key, rawName);
		return this.names.get(key) ?? rawName;
	}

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

export abstract class AcpAgentDriver extends BaseAgentDriver {
	readonly maxInlineImageBytes = 5 * 1024 * 1024;

	protected sessionId = "";
	protected systemPromptAppendix = "";
	protected internalMcp: InternalMcpEndpoint | null = null;
	protected disposed = false;

	private active?: ActiveAcpRun;

	private starting = false;

	private idleReapTimer: NodeJS.Timeout | null = null;

	private readonly slot = new AcpSessionSlot();

	private gen: AcpGeneration | null = null;
	private nativeSlashCommands: AcpAvailableCommand[] = [];
	private slashCommandsChanged = false;

	private loadSupported: boolean | undefined;

	private abortRequested = false;
	private approvalSeq = 0;

	private steeringState: "unknown" | "supported" | "unsupported" = "unknown";

	constructor(
		cwd: string,
		protected readonly baseOptions: AcpDriverBaseOptions = {},
	) {
		super(cwd);
	}

	protected abstract resolveLaunch(cwd: string): AcpLaunchSpec;

	protected resolveLaunchAsync?(cwd: string): Promise<AcpLaunchSpec>;

	protected get acpLabel(): string {
		return `${this.name} ACP`;
	}

	protected get cancelMode(): AcpCancelMode {
		return "notification";
	}

	protected get contextWindowTrusted(): boolean {
		return true;
	}

	protected get acpUsageInputIncludesCache(): boolean {
		return true;
	}

	protected getClientCapabilities(): AcpClientCapabilities {
		return {
			...DEFAULT_CLIENT_CAPABILITIES,
			...(this.capabilities.supportsSubagents ? { subagents: {} } : {}),
		};
	}

	/** initialize 握手超时（毫秒）。默认 30s；真机用例把它压到亚秒级验证自动重试（#1299）。 */
	protected getInitializeTimeoutMs(): number {
		const raw = process.env.KEEL_ACP_INIT_TIMEOUT_MS?.trim();
		const envValue = raw ? Number(raw) : NaN;
		return Number.isFinite(envValue) && envValue > 0 ? envValue : 30_000;
	}

	protected getInitializeOptions(): AcpInitializeOptions {
		return { clientCapabilities: this.getClientCapabilities() };
	}

	protected getCurrentModel(): string | undefined {
		return undefined;
	}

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

	protected mcpServersForAgent(servers: AcpMcpServer[], initResult: AcpInitializeResult): AcpMcpServer[] {
		const caps = initResult.agentCapabilities?.mcpCapabilities;
		if (!caps) return servers;
		const httpOk = caps.http === true;
		const sseOk = caps.sse === true;
		if (httpOk || sseOk) return servers;
		return [];
	}

	protected getSessionParams(cwd: string, mcpServers: AcpMcpServer[]): Record<string, unknown> {
		return { cwd, mcpServers };
	}

	protected async beforeSessionOpen(_connection: AcpConnection, _initResult: AcpInitializeResult): Promise<void> {}

	protected onSessionInitialized(_initResult: AcpInitializeResult, _sessionResult: Record<string, any>): void {}

	protected async configureSession(
		_connection: AcpConnection,
		_sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {}

	protected async trySetSessionModel(connection: AcpConnection, sessionId: string, modelId: string): Promise<void> {
		if (!sessionId || !modelId || modelId === "default") return;
		try {
			await connection.request("session/set_model", { sessionId, modelId }, 10_000);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw error;
		}
	}

	protected async trySetSessionMode(connection: AcpConnection, sessionId: string, modeId: string): Promise<void> {
		if (!sessionId || !modeId) return;
		try {
			await connection.request("session/set_mode", { sessionId, modeId }, 10_000);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw error;
		}
	}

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

	protected get bridgeTaskToolToSubagent(): boolean {
		return false;
	}

	protected onCustomUpdate(_update: Record<string, any>, _ctx: AcpUpdateContext): void {}

	protected onPreludeText(_text: string): void {}

	protected async onCustomRequest(
		_request: AcpServerRequest,
		_ctx: AcpRequestContext,
	): Promise<{ handled: true; result: unknown } | { handled: false }> {
		return { handled: false };
	}

	async createSession(): Promise<string> {
		await this.releaseIfLive("superseded");
		this.sessionId = "";
		return "";
	}

	private strictResume = false;

	async resumeSession(sessionId: string, opts?: { strict?: boolean }): Promise<void> {
		if (this.gen && !this.gen.released && this.gen.slot.sessionId && this.gen.slot.sessionId !== sessionId) {
			await this.releaseIfLive("superseded");
		}
		this.sessionId = sessionId;
		if (opts && typeof opts === "object" && opts.strict === true) this.strictResume = true;
	}

	override async forkSession(sessionId: string): Promise<string> {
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

		this.abortRequested = false;

		this.clearIdleReap();

		this.starting = true;
		let prepared: { gen: AcpGeneration; reuse: boolean } | null;
		try {
			prepared = await this.prepareGeneration(sink);
			// #1303：复用连接时适配器缓存的是打开会话那一刻的 mcpServers（含内置 MCP 的 token）。
			// 本轮 MCP 配置对不上就地在原连接重载会话；重载不成（适配器不支持 / 有活跃子代理）
			// 就丢掉这条连接重新起，宁可多一次握手也不要让工具整轮 401。
			if (prepared?.reuse && !(await this.refreshReusedMcp(prepared.gen))) {
				await this.releaseGeneration(prepared.gen, "superseded");
				prepared = await this.prepareGeneration(sink);
			}
			// #1299：新连接的 initialize 握手偶发超时（此时 session/prompt 一定还没发出去）。
			// 确认旧连接已回收后自动重建连接重试一次；第二次仍超时就如实失败，不重发消息。
			if (prepared && !prepared.reuse) prepared = await this.handshakeFresh(prepared, sink);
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

		let promptIssued = false;
		let usage: AgentTurnUsage | undefined;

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

			if (run.cancelled || connection.isClosed) {
				void this.releaseGeneration(generation_, run.cancelled ? "abort" : "connection-lost");
			} else if (slot.state !== "idle") {
				void this.releaseGeneration(generation_, "superseded");
			} else {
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

					if (!acpUserNote(result) && (result === null || (typeof result === "object" && !Array.isArray(result)))) {
						resolveOutcome({ replyText: null });
						// #1298：系统侧取消（没人可答 / 超时 / 问卷关闭）带上原因，别让 Agent 当成用户取消
						return { action: "cancel", ...acpCancelMeta(acpElicitationCancelReason(result)) };
					}
					if (promptInFlight) {
						resolveOutcome({ replyText: null });
						return { action: "accept", content: acpElicitationContent(questions, schema, result) };
					}
					const replyText = formatAcpQuestionAnswersText(questions, result).trim();
					resolveOutcome({ replyText: replyText || null });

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

		binding = {
			sink,
			dispatch: (params) => {
				if (run.cancelled) return;
				const update = params.update ?? {};
				const outerSessionId =
					typeof params.sessionId === "string" && params.sessionId ? params.sessionId : run.slot.sessionId;

				if (update.sessionUpdate === "session_message" && outerSessionId === run.slot.sessionId) {
					const message = subagentMessageFromUpdate(update, replaying);
					const childId =
						message.senderSessionId === run.slot.sessionId ? message.recipientSessionId : message.senderSessionId;
					const owner = childId ? generation_.rootChildOwner.get(childId) : undefined;
					(owner ?? sink).onSubagentMessage?.(message);

					if (childId && owner && !slot.liveChildSessions().includes(childId)) {
						generation_.rootChildOwner.delete(childId);
					}
					return;
				}
				this.routeSessionUpdate(params, {
					sink,
					rootSessionId: () => run.slot.sessionId,
					replaying: () => replaying || generation_.reloadReplay === true,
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
				if (generation_.initResult && generation_.sessionResult) {
					await this.configureSession(connection, slot.sessionId, generation_.initResult, generation_.sessionResult);
				}
			} else {
				const initResult =
					generation_.initResult ??
					(await connection.initialize({
						...this.getInitializeOptions(),
						timeoutMs: this.getInitializeTimeoutMs(),
					}));
				generation_.initResult = initResult;
				this.noteSteeringSupport(initResult);
				await this.beforeSessionOpen(connection, initResult);
				const mcpServers = this.mcpServersForAgent(this.getMcpServers(cwd), initResult);
				generation_.mcpFingerprint = acpMcpFingerprint(mcpServers);

				const viaSessionSystemPrompt =
					Boolean(this.systemPromptAppendix.trim()) && supportsSessionSystemPrompt(initResult);
				generation_.viaSessionSystemPrompt = viaSessionSystemPrompt;
				const sessionParams = withSessionSystemPrompt(
					this.getSessionParams(cwd, mcpServers),
					viaSessionSystemPrompt ? this.systemPromptAppendix : "",
				);
				const caps = initResult.agentCapabilities;
				const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
				const canLoadSession =
					this.loadSupported === false
						? false
						: caps?.loadSession === true || (caps?.loadSession !== false && !sessionCaps?.resume);
				const canResumeSession = Boolean(sessionCaps?.resume);

				sink.onSubagentReset?.();
				let sessionResult: Record<string, any> | undefined;
				let openExistingError: unknown;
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
						openExistingError = err;

						if (err instanceof AcpRpcError && err.code === -32601) this.loadSupported = false;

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
					} catch (err) {
						openExistingError = err;

						sessionResult = undefined;
					}
				}
				if (!sessionResult && this.strictResume && this.sessionId) {
					const why =
						openExistingError instanceof Error
							? openExistingError.message
							: String(openExistingError ?? "该引擎未广告任何恢复能力");
					throw new Error(`${this.acpLabel} 无法恢复引擎会话 ${this.sessionId}：${why}（严格模式下不会自动新建会话）`);
				}
				if (!sessionResult) {
					slot.origin = "fresh";
					const created = (await connection.request<Record<string, any>>("session/new", sessionParams)) ?? {};

					if (typeof created.sessionId !== "string" || !created.sessionId) {
						throw new Error(`${this.acpLabel} session/new returned no sessionId`);
					}
					sessionResult = created;
				}
				generation_.sessionResult = sessionResult;
				run.slot.sessionId = String(sessionResult.sessionId ?? run.slot.sessionId);
				noteSession(run.slot.sessionId);
				slot.opened(run.slot.sessionId);
				this.onSessionInitialized(initResult, sessionResult);
				await this.configureSession(connection, run.slot.sessionId, initResult, sessionResult);
			}

			let nextPromptContent: AcpContentBlock[] | null = buildAcpPromptContent(prompt, attachments, {
				systemPromptAppendix: generation_.viaSessionSystemPrompt ? "" : this.systemPromptAppendix,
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

	protected async afterRunCleanup(): Promise<void> {}

	private async prepareGeneration(sink: AgentEventSink): Promise<{ gen: AcpGeneration; reuse: boolean } | null> {
		const reusable = this.reusableGeneration();
		if (reusable) return this.stoppedBeforeStart(sink) ? null : { gen: reusable, reuse: true };

		const closeBarrier = this.slot.closeBarrier();
		if (closeBarrier) await closeBarrier;

		if (this.stoppedBeforeStart(sink)) return null;
		const cwd = this.cwd;

		const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		if (this.stoppedBeforeStart(sink)) return null;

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

	private openGeneration(spawned: ReturnType<typeof spawnChildPiped>): AcpGeneration {
		const gen: AcpGeneration = {
			slot: this.slot,
			pendingApprovals: new Map(),
			rootChildOwner: new Map(),
			active: null,
			last: null,
			viaSessionSystemPrompt: false,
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
			if (gen.released || gen.active) return;
			void this.releaseGeneration(gen, "connection-lost");
		});
		return gen;
	}

	private hasOpenGeneration(): boolean {
		const gen = this.gen;
		if (!gen || gen.released || !this.slot.connection || this.slot.connection.isClosed) return false;
		return true;
	}

	/**
	 * 新连接的 initialize 握手（#1299）。
	 *
	 * 第一次超时后：先解除旧连接、确认子进程已回收（`slot.state === "closed"` 且不再持有连接），
	 * 再重建连接握手一次。仍然超时就把带类型的超时错误抛出去——这一轮的消息、附件、上下文与
	 * 会话标识都还在，只是没发出去，由上层给出「初始化失败，消息尚未发送」的手动重试入口。
	 * 已经发出 `session/prompt` 或用户已经停止时，一律不重试（避免重复执行文件修改等操作）。
	 */
	private async handshakeFresh(
		prepared: { gen: AcpGeneration; reuse: boolean },
		sink: AgentEventSink,
	): Promise<{ gen: AcpGeneration; reuse: boolean } | null> {
		let current = prepared;
		for (let attempt = 1; attempt <= 2; attempt += 1) {
			const gen = current.gen;
			const connection = this.slot.connection;
			if (!connection) throw new Error(`${this.name} has no ACP connection`);
			const startedAt = Date.now();
			try {
				const initResult = await connection.initialize({
					...this.getInitializeOptions(),
					timeoutMs: this.getInitializeTimeoutMs(),
				});
				gen.initResult = initResult;
				this.noteSteeringSupport(initResult);
				if (attempt > 1) {
					this.logAcpInit("initialize recovered after retry", {
						attempt,
						pid: connection.child?.pid,
						elapsedMs: Date.now() - startedAt,
					});
				}
				return current;
			} catch (error) {
				const timeout = isAcpInitializeTimeout(error);
				this.logAcpInit("initialize failed", {
					attempt,
					pid: connection.child?.pid,
					elapsedMs: Date.now() - startedAt,
					timeout: timeout
						? {
								method: (error as AcpRequestTimeoutError).method,
								elapsedMs: (error as AcpRequestTimeoutError).elapsedMs,
								timeoutMs: (error as AcpRequestTimeoutError).timeoutMs,
							}
						: undefined,
					error: this.redactInitError(error),
				});
				const canRetry =
					timeout &&
					attempt < 2 &&
					!this.disposed &&
					!this.abortRequested &&
					!this.stoppedBeforeStart(sink) &&
					this.slot.liveChildSessions().length === 0;
				if (!canRetry) throw error;
				await this.releaseGeneration(gen, "superseded");
				// 无法确认旧连接与子进程已回收时不再重试（否则会留下两条适配器进程）
				if (this.slot.connection || this.slot.state !== "closed") throw error;
				const next = await this.prepareGeneration(sink);
				if (!next || next.reuse) return next;
				current = next;
			}
		}
		return current;
	}

	private logAcpInit(event: string, detail: Record<string, unknown>): void {
		try {
			const line = JSON.stringify({ event, engine: this.id, ...detail });
			console.warn(`[acp-init] ${line}`);
		} catch {}
	}

	/** 日志里只留脱敏后的短摘要：不带用户消息、环境变量或完整启动参数。 */
	private redactInitError(error: unknown): string {
		const raw = error instanceof Error ? error.message : String(error ?? "");
		return raw.replace(/(?:Bearer|token|secret|key)=\S+/gi, "$&=***").slice(0, 240);
	}

	/**
	 * 复用连接前核对 MCP 配置（#1303）。指纹一致 = 什么都不做（绝大多数情况，零额外 RPC）。
	 * 不一致 = 就地重载会话（`session/load`，不支持则 `session/resume`）把本轮 mcpServers 交给
	 * 适配器；回放期间 reloadReplay=true，历史不会重复进 sink。重载不成返回 false，由调用方换连接。
	 */
	private async refreshReusedMcp(gen: AcpGeneration): Promise<boolean> {
		const connection = this.slot.connection;
		const initResult = gen.initResult;
		const sessionId = this.slot.sessionId;
		if (!connection || !initResult || !sessionId) return false;
		const mcpServers = this.mcpServersForAgent(this.getMcpServers(this.cwd), initResult);
		const fingerprint = acpMcpFingerprint(mcpServers);
		if (gen.mcpFingerprint === fingerprint) return true;
		// 有活跃子代理时不重载会话（重载会把它们的会话状态一起洗掉），直接换连接。
		if (this.slot.liveChildSessions().length > 0) return false;
		const caps = initResult.agentCapabilities;
		const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
		const canLoad =
			this.loadSupported === false
				? false
				: caps?.loadSession === true || (caps?.loadSession !== false && !sessionCaps?.resume);
		const canResume = Boolean(sessionCaps?.resume);
		const params = withSessionSystemPrompt(
			this.getSessionParams(this.cwd, mcpServers),
			gen.viaSessionSystemPrompt ? this.systemPromptAppendix : "",
		);
		gen.reloadReplay = true;
		try {
			if (canLoad) {
				await connection.request("session/load", { ...params, sessionId }, SESSION_LOAD_TIMEOUT_MS);
				gen.mcpFingerprint = fingerprint;
				return true;
			}
			if (canResume) {
				await connection.request("session/resume", { ...params, sessionId }, SESSION_LOAD_TIMEOUT_MS);
				gen.mcpFingerprint = fingerprint;
				return true;
			}
			return false;
		} catch {
			return false;
		} finally {
			gen.reloadReplay = false;
		}
	}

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

	private releaseIfLive(reason: AcpSessionReleaseReason): Promise<void> {
		const gen = this.gen;
		if (!gen || gen.released) return Promise.resolve();
		return this.releaseGeneration(gen, reason);
	}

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

				gen.rootChildOwner.clear();

				const notifyReason = notifiableCloseReason(reason);
				if (!gen.closeNotified && hadLive && notifyReason) {
					gen.closeNotified = true;
					sink?.onSubagentClosed?.(notifyReason);
				}
			});
		return gen.releasePromise;
	}

	override get steerPreempts(): boolean {
		return true;
	}

	override async steer(prompt: string, attachments?: PromptAttachment[]): Promise<SteerOutcome> {
		const run = this.active;
		if (!run || !run.slot.sessionId) return "idle";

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
				this.steeringState = "unsupported";
				return "unsupported";
			}
			return "idle";
		}
	}

	private noteSteeringSupport(initResult: AcpInitializeResult): void {
		if (this.steeringState === "unsupported") return;
		this.steeringState = initResult._meta?.steering?.supported === true ? "supported" : "unsupported";
	}

	override getEngineCapabilities(): AgentEngineCapabilities {
		const base = super.getEngineCapabilities();
		return this.steeringState === "supported" ? { ...base, steer: true } : { ...base, steer: false };
	}

	private stoppedBeforeStart(sink: AgentEventSink): boolean {
		if (!this.abortRequested && !this.disposed) return false;
		this.abortRequested = false;
		try {
			sink.onError(new Error(`${this.name} stopped before the turn started`));
		} catch {}
		return true;
	}

	private claimGeneration(origin: AcpSessionOrigin): boolean {
		try {
			this.slot.beginOpen(origin);
			return true;
		} catch {
			return false;
		}
	}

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
			if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
				this.updateNativeSlashCommands(update.availableCommands);
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				const id = String(update.toolCallId ?? "");
				if (id) routing.tools.observeName(outerSessionId, id, update);
			} else if ((kind === "plan_update" || kind === "plan_removed") && handlePlanSessionUpdate(kind, update)) {
			} else if (kind === "session_message") {
				sink.onSubagentMessage?.(subagentMessageFromUpdate(update, true));
			} else if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
			} else {
				this.onCustomUpdate(update, { sessionId: outerSessionId, replaying, sink });
			}
			return;
		}

		if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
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

			if (routing.usage.contextUsed !== undefined) {
				sink.onUsageUpdate?.(
					routing.usage.contextWindow !== undefined
						? { contextTokens: routing.usage.contextUsed, contextWindow: routing.usage.contextWindow }
						: { contextTokens: routing.usage.contextUsed },
				);
			}
		} else if (kind === "compaction_update") {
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
		} else if (kind === "session_message") {
			sink.onSubagentMessage?.(subagentMessageFromUpdate(update, false));
		} else {
			this.onCustomUpdate(update, { sessionId: outerSessionId, replaying, sink });
		}
	}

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

			if (parentSessionId === routing.rootSessionId()) routing.onRootChild?.(childSessionId);
		}
		childSink.onState(merged);
	}

	override liveSubagentSessionIds(): string[] {
		return this.gen ? this.gen.slot.liveChildSessions() : [];
	}

	private stopRun(run: ActiveAcpRun): Promise<void> {
		if (run.stopped) return run.stopped;
		const gen = run.gen;
		if (!gen) {
			run.stopped = run.slot.release(run.cancelled ? "abort" : "replay-end", async () => {
				await run.slot.connection?.stop();
				await run.done;
			});
			return run.stopped;
		}

		run.stopped = run.cancelled
			? this.releaseGeneration(gen, "abort").then(() => run.done)
			: (gen.releasePromise ?? run.done).then(() => run.done);
		return run.stopped;
	}

	override async cancelSubagent(sessionId: string): Promise<boolean> {
		const gen = this.gen;
		if (this.disposed || !sessionId || !gen || gen.released || !gen.slot.connection) return false;
		if (!gen.slot.subagentCancel.has(sessionId)) return false;

		for (const [requestId, entry] of gen.pendingApprovals) {
			if (entry.params.sessionId === sessionId) {
				gen.pendingApprovals.delete(requestId);
				entry.resolve("cancel");
			}
		}
		await gen.slot.connection.cancel(sessionId, this.cancelMode);
		return true;
	}

	override async replaySession(sessionId: string, sink: AgentEventSink): Promise<AgentSessionReplayOutcome> {
		if (this.disposed || this.active || this.hasOpenGeneration() || !sessionId) return "skipped";
		const closeBarrier = this.slot.closeBarrier();
		if (closeBarrier) await closeBarrier;
		if (this.disposed) return "skipped";

		if (this.loadSupported === false) return "skipped";
		const cwd = this.cwd;
		const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		if (this.disposed) return "skipped";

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

			this.noteSteeringSupport(initResult);
			await this.beforeSessionOpen(connection, initResult);
			const caps = initResult.agentCapabilities;
			const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;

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
			return "failed";
		} finally {
			settled = true;
			if (this.active === run) this.active = undefined;

			finish();
			await slot.release("replay-end", async () => {
				await connection.stop();

				await this.afterRunCleanup().catch(() => undefined);
			});
		}
	}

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

		await this.releaseIfLive("abort");
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.clearIdleReap();
		await this.abort();

		await this.releaseIfLive("dispose");

		await this.slot.release("dispose", async () => {
			await this.slot.connection?.stop();
		});
	}
}
