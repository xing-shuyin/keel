import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpAgentDriver, type AcpLaunchSpec } from "./acp/acp-driver.js";
import type { AgentCapabilities } from "./driver-base.js";
import { startRealSeat, type RealSeat } from "../testing/real-env/index.js";

/**
 * #1299 真机回归（A 档）：ACP 适配器 initialize 握手偶发超时。
 *
 * 真 `UniversalAgentService` + 真 `AcpAgentDriver` + 受控 ACP 适配器（`testing/fake-flaky-init-acp.mjs`）：
 * 第一次握手故意不回，验证「只在 initialize 超时且消息尚未发出时自动重建连接重试一次」，
 * 并且这一轮的用户消息只提交一次；连续两次超时则如实失败、提示消息尚未发送、不重发。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(HERE, "testing", "fake-flaky-init-acp.mjs");

class FlakyInitAcpDriver extends AcpAgentDriver {
	readonly id = "claude";
	readonly name = "FlakyInit ACP";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: false,
		supportsThinkingLevels: false,
		supportsAskUser: false,
		nativeAskUser: false,
		supportsSubagents: false,
		mcpTransport: "none",
	};
	protected override get acpLabel(): string {
		return "FlakyInit ACP";
	}
	protected override getInitializeTimeoutMs(): number {
		return 700;
	}
	protected override resolveLaunch(): AcpLaunchSpec {
		return { file: process.execPath, args: [FAKE_ACP] };
	}
}

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length) {
		try {
			cleanups.pop()!();
		} catch {}
	}
	delete process.env.FAKE_ACP_HANG_MODE;
	delete process.env.FAKE_ACP_HANG_STATE;
	delete process.env.FAKE_ACP_LOG;
});

function readLog(file: string): string[] {
	try {
		return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
	} catch {
		return [];
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (block && typeof block === "object" ? String((block as { text?: unknown }).text ?? "") : ""))
		.join("");
}

function transcript(seat: RealSeat): string {
	return (seat.state()?.messages ?? []).map((m) => textOf(m.content)).join("\n");
}

function stage(mode: "first" | "always"): { logFile: string; stateFile: string } {
	const dir = mkdtempSync(join(tmpdir(), "keel-flaky-acp-"));
	cleanups.push(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});
	const logFile = join(dir, "acp.log");
	const stateFile = join(dir, "hung-once.flag");
	process.env.FAKE_ACP_LOG = logFile;
	process.env.FAKE_ACP_HANG_MODE = mode;
	process.env.FAKE_ACP_HANG_STATE = stateFile;
	return { logFile, stateFile };
}

describe("#1299 ACP initialize 超时自动重试一次", () => {
	it("首次握手超时后重建连接重试成功，用户消息只提交一次", async () => {
		const { logFile } = stage("first");
		const seat = await startRealSeat({
			engine: "claude",
			driverFactory: (cwd) => new FlakyInitAcpDriver(cwd),
		});
		cleanups.push(() => void seat.dispose());

		await seat.session.prompt("HELLO_FLAKY_INIT");
		// 适配器会把收到的 prompt 原样回吐（前面带上系统提示附录），所以只匹配前缀
		await seat.waitFor(() => transcript(seat).includes("TURN_OK:"), {
			timeoutMs: 20_000,
			label: "重试后本轮完成",
		});

		const log = readLog(logFile);
		// 两次握手：第一个进程卡住、第二个进程成功
		expect(log.filter((l) => l.includes("initialize HANG")).length).toBe(1);
		expect(log.filter((l) => /^\d+ initialize id=/.test(l) && !l.includes("HANG")).length).toBeGreaterThanOrEqual(2);
		// 关键：session/prompt 只发出一次，不会重复执行
		expect(log.filter((l) => l.includes("prompt received")).length).toBe(1);
	}, 60_000);

	it("连续两次握手超时：不无限重试，提示「初始化失败，消息尚未发送」，且没有提交过消息", async () => {
		const { logFile } = stage("always");
		const seat = await startRealSeat({
			engine: "claude",
			driverFactory: (cwd) => new FlakyInitAcpDriver(cwd),
		});
		cleanups.push(() => void seat.dispose());

		await seat.session.prompt("NEVER_SENT");
		await seat.waitFor(() => seat.notices().some((t) => t.includes("初始化失败，消息尚未发送")), {
			timeoutMs: 20_000,
			label: "初始化失败提示",
		});

		const log = readLog(logFile);
		// 最多两个进程（首次 + 重试一次）
		expect(log.filter((l) => l.includes("initialize HANG")).length).toBe(2);
		expect(log.filter((l) => l.includes("prompt received")).length).toBe(0);
		expect(transcript(seat)).not.toContain("TURN_OK:");
	}, 60_000);
});
