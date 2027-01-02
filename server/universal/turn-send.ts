import { claimBriefingText, refreshClaimsForTurn, type ParallelPeerView } from "../claim-files-tool.js";
import type { ClaimStore } from "../claim-store.js";
import type { ClientSettings } from "../client-state.js";
import { extractTouches } from "../conversation-touches.js";
import type { TurnContextNote } from "../core/runtime/contracts/turn-context.js";
import { resolveToolBridgeConfig } from "../tool-bridge-settings.js";
import type { PromptAttachment, ToolBridgeEngineId } from "../../shared/protocol.js";
import type { AgentEventSink, BaseAgentDriver } from "./driver-base.js";
import type { TurnSubmitVerdict } from "../core/runtime/contracts/session.js";
import { internalMcpRegistry, type InternalMcpToolDef } from "./internal-mcp.js";
import type { ActiveUniversalTurn } from "./turn-plan.js";
import type { UniversalConversation } from "./universal-types.js";

export interface UniversalTurnSendHost {
	clientId: string;
	isDisposed(): boolean;
	engine: ToolBridgeEngineId;
	activeTurns: Map<string, ActiveUniversalTurn>;
	guardSink(sink: AgentEventSink, isCurrent: () => boolean, isReachable: () => boolean): AgentEventSink;
	buildGuidance(): string;
	internalMcpUrl(): string | null | undefined;
	getSettingsSnapshot(): ClientSettings | undefined;
	getSettings(): ClientSettings | undefined;
	buildInternalMcpTools(conversationId: string): InternalMcpToolDef[];
	parallelPeers(
		cwd: string,
		conversationId: string,
		clientId: string,
	): Array<ParallelPeerView & { sameClient?: boolean }>;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	turnContextNoteFor(conversationId: string, text: string | undefined): TurnContextNote | undefined;
	claimStore(): ClaimStore | undefined;
	commitTurnContext(conversationId: string, note: TurnContextNote | undefined): void;
	finalizeTurn(turn: ActiveUniversalTurn): void;
}

/** ACP 适配器 initialize 握手超时（#1299）：只认错误类型/方法名，不做文案匹配。 */
function isAcpInitTimeout(error: unknown): boolean {
	const e = error as { code?: unknown; method?: unknown } | null;
	return Boolean(e && e.code === "acp_request_timeout" && e.method === "initialize");
}

export interface TurnSendInput {
	conv: UniversalConversation;
	turn: ActiveUniversalTurn;
	driver: BaseAgentDriver;
	sink: AgentEventSink;
	isCurrent: () => boolean;
	isReachable: () => boolean;

	finalPrompt: string;
	effectiveAttachments: PromptAttachment[];
	effectiveRebuiltContext: string;
}

export async function sendTurnPrompt(host: UniversalTurnSendHost, input: TurnSendInput): Promise<TurnSubmitVerdict> {
	const { conv, turn, driver, sink, isCurrent, isReachable } = input;
	let internalMcpToken: string | null = null;
	// #1303：内置 MCP 凭证按「客户端 + 会话」稳定发放 —— ACP 适配器只在 session/new·load 读一次
	// mcpServers，每轮换 token 会让复用连接从第二轮起全部 401。回合结束只把授权置为失效。
	const internalMcpKey = `${host.clientId}:${conv.id}`;
	let releaseInternalTools: (() => void) | null = null;
	try {
		const guardedSink = host.guardSink(sink, isCurrent, isReachable);
		driver.setSystemPromptAppendix?.(host.buildGuidance().trim());
		const mcpUrl = host.internalMcpUrl();
		const bridgeConfig = resolveToolBridgeConfig(host.getSettingsSnapshot(), host.engine);

		if (driver.capabilities?.inProcessTools) {
			if (bridgeConfig.enabled) {
				driver.setInternalTools?.(host.buildInternalMcpTools(conv.id));
				releaseInternalTools = () => driver.setInternalTools?.(null);
			} else {
				driver.setInternalTools?.(null);
			}
		} else if (bridgeConfig.enabled && mcpUrl && driver.capabilities.mcpTransport === "http") {
			internalMcpToken = internalMcpRegistry.registerStable(internalMcpKey, {
				clientId: host.clientId,
				conversationId: conv.id,
				cwd: turn.cwd,
				listTools: () => host.buildInternalMcpTools(conv.id),
				signal: turn.abortController.signal,
			});
			driver.setInternalMcp?.({ url: mcpUrl, token: internalMcpToken });
		} else {
			driver.setInternalMcp?.(null);
		}
		const parallelOn = host.getSettings()?.parallelReminderEnabled !== false;
		const peers = parallelOn ? host.parallelPeers(turn.cwd, conv.id, host.clientId) : [];
		if (parallelOn && peers.length > 0) {
			const shown = peers
				.map((o) =>
					o.sameClient
						? o.isSubagent
							? `本窗口子代理「${o.title}」`
							: `本窗口「${o.title}」`
						: `另一处「${o.title}」`,
				)
				.slice(0, 3)
				.join("、");
			const more = peers.length > 3 ? `等 ${peers.length} 处` : "";
			host.emitNotice(
				"info",
				`同项目并行提醒：${shown}${more}正在同一项目运行。你可以继续（适合改不同文件），改动同一文件前请先确认；拿不准就等它跑完。`,
				`Parallel-work notice: ${shown}${more ? " and more" : ""} running in the same project. You may continue (fine for different files); confirm before touching the same files, or wait for it to finish when unsure.`,
			);
		}

		const claimBriefing = host.turnContextNoteFor(
			conv.id,
			claimBriefingText({
				cwd: turn.cwd,
				self: { convId: conv.id, title: conv.title },
				claims: refreshClaimsForTurn(host.claimStore(), turn.cwd, conv.id),
				peers,
				touches: () => extractTouches(conv.messages as never),
			}),
		);
		const basePrompt = input.effectiveRebuiltContext
			? `${input.effectiveRebuiltContext}\n\n${input.finalPrompt}`
			: input.finalPrompt;
		await driver.sendPrompt(
			claimBriefing ? `${basePrompt}\n\n${claimBriefing.text}` : basePrompt,
			input.effectiveAttachments,
			guardedSink,
		);

		host.commitTurnContext(conv.id, claimBriefing);
		return { ok: true };
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		if (!isCurrent()) return { ok: false, error: `本轮被接管或停止（未起轮）：${msg}` };
		if (isAcpInitTimeout(err)) {
			// #1299：连接握手超时且重试后仍失败 —— 消息确定没发出去，明确告诉用户可以手动重试
			host.emitNotice(
				"error",
				`初始化失败，消息尚未发送（适配器握手超时）。可直接重新发送这条消息。`,
				`Initialization failed — the message was not sent (adapter handshake timed out). Send it again to retry.`,
			);
			host.finalizeTurn(turn);
			return { ok: false, error: msg };
		}
		host.emitNotice("error", `驱动执行异常: ${msg}`, `Driver execution error: ${msg}`);
		host.finalizeTurn(turn);
		return { ok: false, error: msg };
	} finally {
		if (internalMcpToken) {
			internalMcpRegistry.deactivate(internalMcpKey);
			const active = host.activeTurns.get(conv.id);
			if (!host.isDisposed() && (!active || active === turn)) {
				driver.setInternalMcp?.(null);
			}
		}
		if (releaseInternalTools) {
			const active = host.activeTurns.get(conv.id);
			if (!host.isDisposed() && (!active || active === turn)) releaseInternalTools();
		}
	}
}
