import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAgentDriver, UniversalSession, UniversalSessionStore } from "../../server/universal/index.js";
import type { ServerMessage } from "../../server/protocol.js";

/**
 * 派给「本引擎没有的模型」必须失败得明明白白（issue #1079）。
 *
 * 以前 `spawnSubagent` 里是 `try { await subDriver.setModel(model) } catch {}`：
 * 模型设不上也照样起回合，卡片上写着模型 A，底下跑的是引擎默认模型 ——
 * 用户以为已经派给内网模型了。子代理只跑在同一引擎上，所以只能如实拒绝，
 * 并且不能把半成品子代理留在列表里。
 */
class PickyModelDriver extends MockAgentDriver {
	override async setModel(id: string): Promise<void> {
		if (id !== "ok/model") throw new Error(`unknown model: ${id}`);
	}
}

describe("子代理换模型失败要出声（#1079）", () => {
	let dataDir: string;
	let session: UniversalSession;
	let outbox: ServerMessage[];

	beforeEach(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "pi-subagent-model-"));
		const store = new UniversalSessionStore(dataDir);
		outbox = [];
		session = new UniversalSession({
			clientId: "model-err-client",
			cwd: dataDir,
			dataDir,
			agentDir: dataDir,
			send: (msg) => outbox.push(msg),
			store,
			driver: new PickyModelDriver(dataDir),
			driverFactory: (cwd) => new PickyModelDriver(cwd),
			lang: "zh",
		});
		await session.newChat();
		outbox.length = 0;
	});

	afterEach(() => {
		session.dispose();
		if (existsSync(dataDir)) {
			try {
				rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {}
		}
	});

	it("引擎目录里没有的模型：拒绝派发，并指出「同引擎」与可用出路", async () => {
		await expect(
			session.spawnSubagent("调研一下仓库结构", "general", dataDir, undefined, "liteLLM/H200ds"),
		).rejects.toThrow(/同.*引擎/);
		await expect(
			session.spawnSubagent("调研一下仓库结构", "general", dataDir, undefined, "liteLLM/H200ds"),
		).rejects.toThrow(/liteLLM\/H200ds/);
		// 半成品不能留在运行列表里（否则用户看到一条永远「运行中」的子代理）。
		expect(session.listSubagents("all")).toHaveLength(0);
	});

	it("引擎认得的模型照常派发", async () => {
		const { convId } = await session.spawnSubagent("调研一下仓库结构", "general", dataDir, undefined, "ok/model");
		expect(convId).toMatch(/^subconv-/);
	});
});
