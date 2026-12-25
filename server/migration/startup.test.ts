import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiSessionTitles, runConversationMigration } from "./startup.js";
import type { UniversalConversation } from "../universal/universal-types.js";

const dirs: string[] = [];
function tempDir(prefix = "conv-mig-startup-"): string {
	const d = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(d);
	return d;
}

afterEach(() => {
	while (dirs.length) {
		const d = dirs.pop()!;
		try {
			rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Windows 临时目录偶发占用，忽略清理失败
		}
	}
});

describe("runConversationMigration 宿主装配", () => {
	it("干净的数据目录直接 skipped（no_legacy_data），不抛错", async () => {
		const dataDir = tempDir();
		const agentDir = tempDir();
		const report = await runConversationMigration({ dataDir, agentDir });
		expect(report?.skipped).toBe(true);
		expect(report?.reason).toBe("no_legacy_data");
	});

	it("真实数据目录：老布局会话全量搬进通用引擎库并恢复旧标题", async () => {
		const dataDir = tempDir();
		const agentDir = tempDir();
		const convId = "abc123def456";
		const cwd = process.platform === "win32" ? "D:\\work\\legacy-proj" : "/work/legacy-proj";
		const bucket = join(dataDir, "universal-sessions", "oldbucket");
		mkdirSync(bucket, { recursive: true });
		const legacy: UniversalConversation = {
			id: convId,
			cwd,
			title: "",
			createdAt: 1,
			updatedAt: 1,
			messages: [],
		} as UniversalConversation;
		writeFileSync(join(bucket, `${convId}.json`), JSON.stringify(legacy), "utf8");
		writeFileSync(
			join(dataDir, "client-state.json"),
			JSON.stringify({ __global__: { sessionTitles: { [cwd]: { [convId]: "旧标题恢复" } } } }),
			"utf8",
		);

		const report = await runConversationMigration({ dataDir, agentDir });
		expect(report?.skipped).toBe(false);
		expect(report?.legacySessionsImported).toBe(1);
		expect(report?.legacyTitlesFound).toBe(1);
		expect(report?.universalTitlesRestored).toBe(1);

		// 第二次启动：marker 幂等
		const again = await runConversationMigration({ dataDir, agentDir });
		expect(again?.skipped).toBe(true);
		expect(again?.reason).toBe("already_migrated");
	});
});

describe("createPiSessionTitles", () => {
	it("按路径（正反斜杠）或会话 uuid 定位 pi 转录文件", () => {
		const agentDir = tempDir();
		const dir = join(agentDir, "sessions", "proj");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "2026-12-22T10-00-00_11111111-2222-4333-8444-555555555555.jsonl");
		writeFileSync(file, "{}\n", "utf8");

		const titles = createPiSessionTitles(agentDir);
		expect(titles.findFileByPathOrId(file)).toBe(file);
		expect(titles.findFileByPathOrId(file.replace(/\\/g, "/"))).toBe(file);
		expect(titles.findFileByPathOrId("11111111-2222-4333-8444-555555555555")).toBe(file);
		expect(titles.findFileByPathOrId("no-such-session")).toBeUndefined();
	});
});
