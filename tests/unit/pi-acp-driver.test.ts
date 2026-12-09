import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, launchMock, adapterMock, adapterAsyncMock, hasAdapterMock, cliLaunchMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	launchMock: vi.fn(),
	adapterMock: vi.fn(),
	adapterAsyncMock: vi.fn(),
	hasAdapterMock: vi.fn(),
	cliLaunchMock: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: spawnMock,
}));
vi.mock("../../server/universal/acp/launch.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../server/universal/acp/launch.js")>()),
	resolveAcpAdapterLaunch: adapterMock,
	ensureAcpAdapterLaunch: adapterAsyncMock,
	hasAcpAdapterAvailable: hasAdapterMock,
}));
vi.mock("../../server/engine-cli.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../server/engine-cli.js")>()),
	resolveEngineCliLaunch: cliLaunchMock,
}));

import { PiAcpDriver, parsePiListModelsOutput, probePiAcp } from "../../server/universal/drivers/pi-acp-driver.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { ENGINE_CATALOG, isBuiltinEngineId, isNativeCliEngineId } from "../../packages/keel/src/engine-catalog.js";
import { ENGINE_PACKAGES } from "../../server/engine-probe.js";

function makeSink() {
	return {
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolUpdate: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn(),
		onUsageUpdate: vi.fn(),
		onPlanUpdate: vi.fn(),
		onError: vi.fn(),
		onAskUserQuestions: vi.fn(),
		onSessionStarted: vi.fn(),
	};
}

function makeChild(respond: (message: any) => unknown) {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
		messages: [] as any[],
		stop: vi.fn(async () => {}),
		emitUpdate(update: Record<string, unknown>) {
			child.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "pi-acp-1", update } })}\n`,
			);
		},
	});
	child.stdin.on("data", (chunk) => {
		for (const line of chunk.toString().trim().split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			child.messages.push(message);
			if (message.id !== undefined && message.method !== undefined) {
				child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: respond(message) })}\n`);
			}
		}
	});
	return child;
}

function setup(options: { agentDir?: string } = {}) {
	const children: Array<ReturnType<typeof makeChild>> = [];
	const driver = new PiAcpDriver(process.cwd(), {
		acpExecutablePath: "/opt/pi-acp/index.js",
		...(options.agentDir ? { agentDir: options.agentDir } : {}),
	});
	/** 每一轮 ACP 会话一份子进程（连接在 `sendPrompt` 收尾就 stop）。 */
	const turn = async () => {
		let child!: ReturnType<typeof makeChild>;
		child = makeChild((message) => {
			if (message.method === "initialize") {
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true, mcpCapabilities: { http: false, sse: false } },
				};
			}
			if (message.method === "session/new") return { sessionId: "pi-acp-1" };
			if (message.method === "session/load") return { sessionId: "pi-acp-1" };
			if (message.method === "session/prompt") {
				child.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
				return { stopReason: "end_turn" };
			}
			return {};
		});
		children.push(child);
		spawnMock.mockReturnValueOnce(child);
		const sink = makeSink();
		const done = driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(sink.onTurnComplete).toHaveBeenCalledOnce());
		await done;
		return { child, sink };
	};
	return { children, driver, turn };
}

beforeEach(() => {
	spawnMock.mockReset();
	adapterMock.mockReset().mockReturnValue({ file: "node", args: ["/opt/pi-acp/index.js"] });
	adapterAsyncMock.mockReset().mockResolvedValue({ file: "node", args: ["/opt/pi-acp/index.js"] });
	hasAdapterMock.mockReset().mockReturnValue(true);
	cliLaunchMock.mockReset().mockReturnValue({ file: "node", args: ["/opt/pi/bin.js"] });
});

describe("PiAcpDriver · 独立 ACP 引擎（id: pi-acp）", () => {
	it("声明与适配器一致的形态：MCP 不走 ACP、无 fork/历史编辑、思考档位等于 pi-acp 的 modes", () => {
		const driver = new PiAcpDriver(process.cwd(), {});
		expect(driver.id).toBe("pi-acp");
		// pi-acp 的 initialize 里 mcpCapabilities 都是 false，MCP 由 pi 自己读 mcp.json。
		expect(driver.capabilities.mcpTransport).toBe("none");
		expect(driver.capabilities.supportsTreeFork).toBe(false);
		expect(driver.capabilities.supportsHistoryEdit).toBe(false);
		expect(driver.capabilities.supportsModelSwitch).toBe(true);
		expect(driver.getSupportedThinkingLevels()).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"]);
	});

	it("把宿主 agentDir 传给适配器进程，且不往 session/new 里塞 mcpServers", async () => {
		const { turn } = setup({ agentDir: "/tmp/agent-dir" });
		const { child, sink } = await turn();

		// 缺省走 `resolveLaunchAsync`（适配器缺失时能自动装），参数口径与同步版一致。
		expect(adapterAsyncMock).toHaveBeenCalledWith(
			expect.objectContaining({ label: "Pi ACP", packageNames: ["pi-acp"], installPackage: "pi-acp" }),
		);
		expect(spawnMock).toHaveBeenCalledWith(
			"node",
			["/opt/pi-acp/index.js"],
			expect.objectContaining({ env: expect.objectContaining({ PI_CODING_AGENT_DIR: "/tmp/agent-dir" }) }),
		);
		const sessionNew = child.messages.find((m) => m.method === "session/new");
		expect(sessionNew?.params?.mcpServers).toEqual([]);
		expect(sink.onTextDelta).toHaveBeenCalledWith("done");
	});

	it("模型与思考档位在下一轮开会话时落到 session/set_model 与 session/set_mode", async () => {
		const { driver, turn } = setup();
		await turn();

		// ACP 连接每轮一份：空闲时只记意图，落点是下一轮的 configureSession。
		await driver.setModel("pi-acp/magpie/auto/seaglass-alpha-free");
		driver.setThinkingLevel("high");
		const { child } = await turn();
		expect(child.messages.find((m) => m.method === "session/set_model")?.params?.modelId).toBe(
			"magpie/auto/seaglass-alpha-free",
		);
		expect(child.messages.find((m) => m.method === "session/set_mode")?.params?.modeId).toBe("high");

		// 越界档位不往外发，回落到默认（pi-acp 的 modes 里没有 off）。
		driver.setThinkingLevel("off");
		expect(driver.getSupportedThinkingLevels()).not.toContain("off");
		const after = await turn();
		expect(after.child.messages.find((m) => m.method === "session/set_mode")?.params?.modeId).toBe("medium");
	});
});

describe("pi-acp 注册面", () => {
	it("目录里是「可 npm 装的 ACP 适配器」，不是原生 CLI 预设", () => {
		expect(isNativeCliEngineId("pi-acp")).toBe(true);
		expect(isBuiltinEngineId("pi-acp")).toBe(true);
		const entry = ENGINE_CATALOG["pi-acp"];
		expect(entry.acpPackageName).toBe("pi-acp");
		expect(entry.packageName).toBe("pi-acp");
		// 不给用户再开一个「原生 CLI」入口：pi 自己已经在预设里。
		expect(entry.cliCommand).toBeNull();
		expect(ENGINE_PACKAGES["pi-acp"]?.packageName).toBe("pi-acp");
	});
});

describe("PiAcpDriver · 模型与探测", () => {
	it("解析 pi --list-models 的表：id 是 <provider>/<model>，thinking/images 读成能力位", () => {
		const stdout = [
			"provider         model                                    context  max-out  thinking  images",
			"magpie           auto/seaglass-alpha-free                 1M       131.1K   yes       yes",
			"deepseek-magpie  opencode-go/deepseek-v4.1-flash          1M       384K     no        no",
			"",
		].join("\n");
		const models = parsePiListModelsOutput(stdout);
		expect(models.map((m) => m.id)).toEqual([
			"magpie/auto/seaglass-alpha-free",
			"deepseek-magpie/opencode-go/deepseek-v4.1-flash",
		]);
		expect(models[0]).toMatchObject({ provider: "magpie", reasoning: true, vision: true });
		expect(models[1]).toMatchObject({ reasoning: false, vision: false });
	});

	it("适配器缺失时 probe 如实报「装什么」，不谎报可用", async () => {
		hasAdapterMock.mockReturnValue(false);
		await expect(probePiAcp({})).resolves.toEqual({
			available: false,
			error: "pi-acp not found (install: npm i -g pi-acp)",
		});
	});

	it("适配器在时用 pi --version 报版本", async () => {
		hasAdapterMock.mockReturnValue(true);
		const execMock = vi.fn((_file: string, _args: string[], _opts: unknown, cb?: (e: unknown, v: unknown) => void) =>
			cb?.(null, { stdout: "1.8.0\n" }),
		);
		vi.doMock("node:child_process", async (importOriginal) => ({
			...(await importOriginal<typeof import("node:child_process")>()),
			execFile: execMock,
		}));
		vi.resetModules();
		const mod = await import("../../server/universal/drivers/pi-acp-driver.js");
		await expect(mod.probePiAcp({})).resolves.toEqual({ available: true, version: "1.8.0" });
		vi.doUnmock("node:child_process");
		vi.resetModules();
	});
});
