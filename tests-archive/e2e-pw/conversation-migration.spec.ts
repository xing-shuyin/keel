import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { expect, test } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const SERVER_ENTRY = join(REPO_ROOT, "dist", "server", "index.js");

function pickFreePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const srv = net.createServer();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			srv.close(() => resolvePort(typeof addr === "object" && addr ? addr.port : 0));
		});
	});
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("真实独立服务启动：旧 universal 会话搬迁与 pi 会话标题恢复，写 marker 后二次启动幂等跳过", async () => {
	test.setTimeout(90_000);
	const root = mkdtempSync(join(tmpdir(), "keel-mig-e2e-"));
	const dataDir = join(root, "data");
	const agentDir = join(root, "agent");
	const workDir = join(root, "proj");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	// 1. 预置 pi 历史转录（文件名含 uuid，首行 session header）与 legacy sessionTitles
	const piId = "11111111-2222-3333-4444-555555555555";
	const piDir = join(agentDir, "sessions", "--pi-proj--");
	mkdirSync(piDir, { recursive: true });
	const piFile = join(piDir, `2026-12-20T00-00-00_${piId}.jsonl`);
	writeFileSync(
		piFile,
		`${JSON.stringify({ type: "session", version: 3, id: piId, timestamp: "2026-12-20T00:00:00.000Z", cwd: workDir })}\n` +
			`${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-20T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "老会话首句" }] } })}\n`,
	);
	const normCwd = workDir.toLowerCase();
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(
		join(dataDir, "client-state.json"),
		JSON.stringify({
			__global__: {
				sessionTitles: {
					[normCwd]: {
						[piFile]: "迁移后我的旧 pi 会话标题",
						"legacy-universal-conv-001": "迁移后我的旧通用会话标题",
					},
				},
			},
		}),
	);

	// 2. 预置 legacy 通用会话桶：universal-sessions/<bucket>/conv-legacy.json（无 engine → 归默认引擎 claude）
	const legacyBucket = join(dataDir, "universal-sessions", "legacy-bucket-abc123");
	mkdirSync(legacyBucket, { recursive: true });
	writeFileSync(
		join(legacyBucket, "conv-legacy.json"),
		JSON.stringify({
			id: "legacy-universal-conv-001",
			cwd: workDir,
			title: "新对话",
			messages: [{ id: "u1", role: "user", text: "legacy hello", ts: Date.now() }],
			createdAt: Date.now(),
			updatedAt: Date.now(),
		}),
	);

	const runOnce = async (port: number): Promise<{ log: string; child: ChildProcess }> => {
		const token = "mig-e2e-token";
		const child = spawn(process.execPath, [SERVER_ENTRY, "--cwd", workDir], {
			cwd: REPO_ROOT,
			env: {
				...process.env,
				KEEL_PORT: String(port),
				KEEL_HOST: "127.0.0.1",
				KEEL_DATA_DIR: dataDir,
				PI_CODING_AGENT_DIR: agentDir,
				KEEL_TOKEN: token,
				KEEL_PLUGIN_CATALOG_URL: "off",
				KEEL_SDK: "bundled",
				KEEL_LOCALE: "zh",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let log = "";
		child.stdout?.on("data", (c) => (log += String(c)));
		child.stderr?.on("data", (c) => (log += String(c)));
		// 等 marker 落盘或就绪
		for (let i = 0; i < 80; i++) {
			if (existsSync(join(dataDir, "conversation-migration-v1.json"))) break;
			await sleep(250);
		}
		await sleep(1000);
		return { log, child };
	};

	const killTree = (child: ChildProcess) =>
		new Promise<void>((resolveDone) => {
			if (child.pid && process.platform === "win32") {
				spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("exit", () => resolveDone());
			} else {
				child.once("exit", () => resolveDone());
				child.kill("SIGKILL");
			}
		});

	try {
		const port = await pickFreePort();
		const first = await runOnce(port);
		await killTree(first.child);

		// marker 存在
		const markerPath = join(dataDir, "conversation-migration-v1.json");
		expect(existsSync(markerPath), first.log.slice(-2000)).toBe(true);
		const marker = JSON.parse(readFileSync(markerPath, "utf8"));
		expect(marker.stats.piTitlesRestored).toBeGreaterThanOrEqual(1);

		// pi jsonl 尾部含写入的 session_info 标题
		const piText = readFileSync(piFile, "utf8");
		expect(piText).toContain("迁移后我的旧 pi 会话标题");

		// 通用会话已搬进 universal-sessions/claude/<hash>/ 且标题恢复
		// cwd 规范化分隔符可能不同，扫描整个 claude 目录确认搬迁后的落盘
		const { readdirSync } = await import("node:fs");
		const allClaudeFiles: string[] = [];
		const walk = (d: string) => {
			if (!existsSync(d)) return;
			for (const e of readdirSync(d, { withFileTypes: true })) {
				const f = join(d, e.name);
				if (e.isDirectory()) walk(f);
				else if (e.name.endsWith(".json")) allClaudeFiles.push(f);
			}
		};
		walk(join(dataDir, "universal-sessions", "claude"));
		expect(allClaudeFiles.length).toBeGreaterThan(0);
		const convJson = JSON.parse(readFileSync(allClaudeFiles[0], "utf8"));
		expect(convJson.id).toBe("legacy-universal-conv-001");
		expect(convJson.title).toBe("迁移后我的旧通用会话标题");

		// 二次启动：marker 幂等跳过（把 pi jsonl 内容做一次快照比对，确保不会重复追加）
		const beforeSecond = readFileSync(piFile, "utf8");
		const second = await runOnce(port);
		await killTree(second.child);
		expect(readFileSync(piFile, "utf8")).toBe(beforeSecond);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});
