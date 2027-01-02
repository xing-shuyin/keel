import express from "express";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mountInternalMcpRoute, internalMcpUrl } from "../modules/internal-mcp/index.js";
import { internalMcpRegistry } from "./internal-mcp.js";
import { AcpAgentDriver, type AcpLaunchSpec } from "./acp/acp-driver.js";
import type { AgentCapabilities } from "./driver-base.js";
import { startRealSeat, type RealSeat } from "../testing/real-env/index.js";

/**
 * #1303 真机回归（A 档，默认 `npm test` 就跑）：
 * Codex 等 ACP 引擎只在 `session/new` / `session/load` 读一次 `mcpServers`，之后一直用缓存的
 * `url + token`。以前内置 MCP 的凭证每轮换一次，复用连接的第二轮起 `pi_host.*` 全部 401。
 *
 * 这里跑的是真 `UniversalAgentService` + 真 `AcpAgentDriver` + 真内置 MCP HTTP 路由，
 * 只把外部模型换成受控 ACP 适配器（`testing/fake-mcp-acp.mjs`，行为与 codex-acp 一致：
 * 缓存 mcpServers，不再回读）。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(HERE, "testing", "fake-mcp-acp.mjs");

/** 只测 ACP 传输层的 MCP 凭证：其余能力取最小集。 */
class McpProbeAcpDriver extends AcpAgentDriver {
	readonly id = "claude";
	readonly name = "McpProbe ACP";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: false,
		supportsThinkingLevels: false,
		supportsAskUser: false,
		nativeAskUser: false,
		supportsSubagents: false,
		mcpTransport: "http",
	};

	protected override get acpLabel(): string {
		return "McpProbe ACP";
	}

	protected override resolveLaunch(): AcpLaunchSpec {
		return { file: process.execPath, args: [FAKE_ACP] };
	}
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length) {
		const fn = cleanups.pop()!;
		try {
			await fn();
		} catch {}
	}
	internalMcpRegistry.reset();
	delete process.env.KEEL_ACP_IDLE_REAP_MS;
});

async function startInternalMcpRoute(): Promise<{ url: string }> {
	const app = express();
	mountInternalMcpRoute(app);
	const server = await new Promise<import("node:http").Server>((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	cleanups.push(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	);
	const url = internalMcpUrl(server, (server.address() as AddressInfo).port);
	if (!url) throw new Error("internal MCP url unavailable");
	return { url };
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (block && typeof block === "object" ? String((block as { text?: unknown }).text ?? "") : ""))
		.join("");
}

function assistantText(seat: RealSeat): string {
	const msgs = seat.state()?.messages ?? [];
	return msgs
		.filter((m) => m.role === "assistant")
		.map((m) => textOf(m.content))
		.join("\n");
}

async function runTurn(seat: RealSeat, text: string): Promise<string> {
	const before = assistantText(seat);
	await seat.session.prompt(text);
	try {
		await seat.waitFor(
			() => {
				const now = assistantText(seat);
				return now.length > before.length && /MCP_STATUS:/.test(now.slice(before.length));
			},
			{ timeoutMs: 30_000, label: `turn ${text}` },
		);
	} catch (err) {
		throw new Error(
			`${(err as Error).message}
notices=${JSON.stringify(seat.notices())}
messages=${JSON.stringify(seat.state()?.messages)}`,
		);
	}
	return assistantText(seat).slice(before.length);
}

function readAdapterLog(file: string): string[] {
	try {
		return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
	} catch {
		return [];
	}
}

describe("#1303 复用 ACP 连接时内置 MCP 凭证不失效", () => {
	it("首轮 / 复用轮 / 空闲回收后重新连接，pi_host 工具都是 200", async () => {
		const logDir = mkdtempSync(join(tmpdir(), "keel-fake-acp-log-"));
		const logFile = join(logDir, "acp.log");
		process.env.FAKE_MCP_ACP_LOG = logFile;
		cleanups.push(() => {
			delete process.env.FAKE_MCP_ACP_LOG;
			try {
				rmSync(logDir, { recursive: true, force: true });
			} catch {}
		});
		const { url } = await startInternalMcpRoute();
		const seat = await startRealSeat({
			engine: "claude",
			driverFactory: (cwd) => new McpProbeAcpDriver(cwd),
			internalMcpUrl: () => url,
		});
		cleanups.push(() => seat.dispose());

		// 1) 首轮：连接新建，适配器拿到本轮凭证
		expect(await runTurn(seat, "FIRST_TURN")).toContain("MCP_STATUS:200");
		const pid1 = /PID:(\d+)/.exec(assistantText(seat))?.[1];

		// 2) 立即追问：复用同一条 ACP 连接（同一进程），凭证必须仍然有效
		expect(await runTurn(seat, "SECOND_TURN")).toContain("MCP_STATUS:200");
		expect(/PID:(\d+)/.exec(assistantText(seat))?.[1]).toBe(pid1);
		// 复用轮不该有额外握手/重载：稳定凭证让适配器缓存的 mcpServers 一直有效
		const logAfterTwo = readAdapterLog(logFile);
		expect(logAfterTwo.filter((l) => l.includes("session/new mcpServers="))).toHaveLength(1);
		expect(logAfterTwo.filter((l) => /session\/(load|resume) mcpServers=/.test(l))).toHaveLength(0);

		// 3) 空闲回收后重新起连接：新会话、新凭证，仍然 200
		process.env.KEEL_ACP_IDLE_REAP_MS = "80";
		await new Promise((r) => setTimeout(r, 400));
		expect(await runTurn(seat, "AFTER_REAP")).toContain("MCP_STATUS:200");
	}, 90_000);

	it("凭证在回合外一律 401（授权清理没有被放弃）", async () => {
		const { url } = await startInternalMcpRoute();
		const seat = await startRealSeat({
			engine: "claude",
			driverFactory: (cwd) => new McpProbeAcpDriver(cwd),
			internalMcpUrl: () => url,
		});
		cleanups.push(() => seat.dispose());

		expect(await runTurn(seat, "FIRST_TURN")).toContain("MCP_STATUS:200");
		// 回合已结束：表里还有凭证条目，但已失效 —— 直接打内置 MCP 应该 401
		const stats = internalMcpRegistry.stats();
		expect(stats.entries).toBeGreaterThan(0);
		expect(stats.active).toBe(0);
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		expect(res.status).toBe(401);
	}, 60_000);
});
