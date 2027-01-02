import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { INTERNAL_MCP_SERVER_NAME } from "./engine-mcp.js";

export interface InternalMcpToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ output?: string; error?: string }>;
}

export interface InternalMcpContext {
	clientId: string;
	conversationId: string;
	cwd: string;
	listTools: () => InternalMcpToolDef[];
	signal?: AbortSignal;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

const MCP_PROTOCOL_VERSION = "2024-11-05";

export const INTERNAL_MCP_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"write",
	"edit",
	"bash",
	"compact_context",
	"load_tools",
	"tool_search",
	"codemode",
	"communicate",
	"mcp_manage",
]);

export function isInternalMcpToolEligible(name: string): boolean {
	if (!name || INTERNAL_MCP_EXCLUDED_TOOLS.has(name)) return false;

	if (name.startsWith("mcp__")) return false;
	return true;
}

export function unwrapInternalMcpToolName(toolName: string): string {
	const claudePrefix = `mcp__${INTERNAL_MCP_SERVER_NAME}__`;
	if (toolName.startsWith(claudePrefix)) return toolName.slice(claudePrefix.length);
	const slashPrefix = `${INTERNAL_MCP_SERVER_NAME}/`;
	if (toolName.startsWith(slashPrefix)) return toolName.slice(slashPrefix.length);
	return toolName;
}

interface InternalMcpEntry {
	ctx: InternalMcpContext;
	/** 授权是否有效：回合结束后置 false —— 凭证字符串仍在，但请求一律 401（#1303）。 */
	active: boolean;
	/** 稳定凭证的键（同一会话跨轮复用同一 token）；一次性凭证没有键。 */
	key?: string;
	/** 最后一次失效时刻，用于惰性清理。 */
	idleSince?: number;
}

/** 失效凭证保留时长：够覆盖空闲回收（默认 10 分钟）与迟到请求，同时不让表无限增长。 */
const STALE_TOKEN_TTL_MS = 6 * 60 * 60_000;
const MAX_ENTRIES = 4096;

export class InternalMcpRegistry {
	private readonly entries = new Map<string, InternalMcpEntry>();
	private readonly tokenByKey = new Map<string, string>();

	/** 一次性凭证（每轮注册一次，用完注销）。 */
	register(ctx: InternalMcpContext): string {
		this.prune();
		const token = randomBytes(24).toString("hex");
		this.entries.set(token, { ctx, active: true });
		return token;
	}

	/**
	 * 按 key 稳定发放凭证（#1303）。
	 *
	 * ACP 适配器只在 `session/new` / `session/load` 时读一次 `mcpServers`，之后一直用缓存里的
	 * `url + token`。每轮换 token 会让复用连接从第二轮起全部 401。所以同一会话跨轮复用同一
	 * token：回合开始时把上下文（listTools / cwd / signal）换成本轮的并置为有效，回合结束时
	 * 只把授权置为失效（`deactivate`）——token 字符串不变，凭证在回合外一律 401。
	 */
	registerStable(key: string, ctx: InternalMcpContext): string {
		this.prune();
		let token = this.tokenByKey.get(key);
		const existing = token ? this.entries.get(token) : undefined;
		if (!token || !existing) {
			token = randomBytes(24).toString("hex");
			this.tokenByKey.set(key, token);
		}
		this.entries.set(token, { ctx, active: true, key });
		return token;
	}

	/** 回合结束：凭证作废但保留 token 字符串，供复用连接继续引用（请求 401，直到下一轮激活）。 */
	deactivate(key: string): void {
		const token = this.tokenByKey.get(key);
		if (!token) return;
		const entry = this.entries.get(token);
		if (!entry) return;
		entry.active = false;
		entry.idleSince = Date.now();
		// 释放本轮闭包（listTools / signal 可能持有大对象）
		entry.ctx = { ...entry.ctx, listTools: () => [] };
	}

	unregister(token: string | null | undefined): void {
		if (!token) return;
		const entry = this.entries.get(token);
		if (entry?.key && this.tokenByKey.get(entry.key) === token) this.tokenByKey.delete(entry.key);
		this.entries.delete(token);
	}

	/** 按 key 作废并删除凭证（会话销毁时用）。 */
	releaseKey(key: string): void {
		const token = this.tokenByKey.get(key);
		if (!token) return;
		this.tokenByKey.delete(key);
		this.entries.delete(token);
	}

	getContext(token: string | null | undefined): InternalMcpContext | undefined {
		if (!token) return undefined;
		const entry = this.entries.get(token);
		if (!entry || !entry.active) return undefined;
		return entry.ctx;
	}

	/** 惰性清理：过期的失效凭证与超量的表。 */
	private prune(now = Date.now()): void {
		if (this.entries.size <= MAX_ENTRIES) {
			for (const [token, entry] of this.entries) {
				if (entry.active) continue;
				if (now - (entry.idleSince ?? 0) < STALE_TOKEN_TTL_MS) continue;
				if (entry.key && this.tokenByKey.get(entry.key) === token) this.tokenByKey.delete(entry.key);
				this.entries.delete(token);
			}
			return;
		}
		const stale: Array<[string, InternalMcpEntry]> = [];
		for (const [token, entry] of this.entries) if (!entry.active) stale.push([token, entry]);
		stale.sort((a, b) => (a[1].idleSince ?? 0) - (b[1].idleSince ?? 0));
		for (const [token, entry] of stale.slice(0, Math.max(1, stale.length - MAX_ENTRIES + 1))) {
			if (entry.key && this.tokenByKey.get(entry.key) === token) this.tokenByKey.delete(entry.key);
			this.entries.delete(token);
		}
	}

	/** 测试/诊断用：当前条目数与有效条目数。 */
	stats(): { entries: number; active: number } {
		let active = 0;
		for (const entry of this.entries.values()) if (entry.active) active += 1;
		return { entries: this.entries.size, active };
	}

	/** 测试用：清空。 */
	reset(): void {
		this.entries.clear();
		this.tokenByKey.clear();
	}

	async handleJsonRpc(
		token: string | null | undefined,
		payload: unknown,
	): Promise<{ status: number; body?: JsonRpcResponse }> {
		const ctx = this.getContext(token);
		if (!ctx) {
			return { status: 401 };
		}
		if (!payload || typeof payload !== "object") {
			return {
				status: 400,
				body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
			};
		}

		const req = payload as { id?: string | number | null; method?: unknown; params?: Record<string, unknown> };
		const hasId = req.id !== undefined && req.id !== null;
		const id = req.id ?? null;
		const method = typeof req.method === "string" ? req.method : "";

		if (!hasId) {
			return { status: 202 };
		}

		if (method === "initialize") {
			return {
				status: 200,
				body: {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: MCP_PROTOCOL_VERSION,
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: INTERNAL_MCP_SERVER_NAME, version: "1.0.0" },
					},
				},
			};
		}

		if (method === "ping") {
			return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
		}

		if (method === "tools/list") {
			const tools = ctx.listTools().map((t) => ({
				name: t.name,
				description: t.description,
				inputSchema: t.inputSchema,
			}));
			return { status: 200, body: { jsonrpc: "2.0", id, result: { tools } } };
		}

		if (method === "tools/call") {
			const params = req.params ?? {};
			const name = typeof params.name === "string" ? params.name : "";
			const args =
				params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
					? (params.arguments as Record<string, unknown>)
					: {};
			const tool = ctx.listTools().find((t) => t.name === name);
			if (!tool) {
				return {
					status: 200,
					body: {
						jsonrpc: "2.0",
						id,
						error: { code: -32602, message: `Unknown tool: ${name}` },
					},
				};
			}
			try {
				const res = await tool.execute(args, ctx.signal);
				return {
					status: 200,
					body: {
						jsonrpc: "2.0",
						id,
						result: {
							content: [{ type: "text", text: res.error ?? res.output ?? "" }],
							isError: Boolean(res.error),
						},
					},
				};
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					status: 200,
					body: {
						jsonrpc: "2.0",
						id,
						result: {
							content: [{ type: "text", text: msg }],
							isError: true,
						},
					},
				};
			}
		}

		return {
			status: 200,
			body: {
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Method not found: ${method}` },
			},
		};
	}

	async handleHttp(req: Request, res: Response): Promise<void> {
		const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
		const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
		const outcome = await this.handleJsonRpc(token, req.body);
		if (outcome.body) {
			res.status(outcome.status).json(outcome.body);
		} else {
			res.status(outcome.status).end();
		}
	}
}

export const internalMcpRegistry = new InternalMcpRegistry();
