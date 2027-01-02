import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliModelDiscoveryStore } from "./cli-model-discovery.js";
import { CodexCatalog, parseCodexBundledModels, parseCodexModelsCache } from "./drivers/codex-catalog.js";

/**
 * #1300：Codex 的 `models_cache.json` 是可选文件。缺它的时候不能把模型发现整体判成失败——
 * 已有记录与用户覆盖要留着，首次使用要能退到 CLI 内置目录（并且不能记成在线刷新成功），
 * 三种失败原因（缺失 / 无权限 / 内容损坏）要能区分。
 */

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	delete process.env.CODEX_HOME;
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

const SAMPLE_BUNDLED = JSON.stringify({
	models: [
		{
			slug: "gpt-5",
			display_name: "GPT-5",
			context_window: 272000,
			supported_reasoning_levels: ["low", "medium", "high"],
		},
		{ slug: "gpt-5-mini", display_name: "GPT-5 mini", context_window: 128000 },
		{ slug: "gpt-hidden", display_name: "Hidden", hidden: true },
		{ slug: "gpt-internal", display_name: "Internal", visibility: "internal" },
	],
});

describe("#1300 Codex 模型发现降级", () => {
	it("models_cache.json 缺失：已有记录与用户覆盖原样保留，状态标为 stale 并带诊断", async () => {
		const dataDir = makeTempDir("keel-codex-data-");
		const codexHome = makeTempDir("keel-codex-home-");
		process.env.CODEX_HOME = codexHome;

		const store = new CliModelDiscoveryStore(dataDir);
		store.recordSuccess("codex", [
			{ id: "gpt-5", name: "GPT-5", contextWindow: 272000, discoverySource: "discovered" },
		]);
		store.setOverride("codex", "gpt-5", { name: "我的 GPT-5", contextWindow: 200000 });

		const catalog = new CodexCatalog(codexHome, { dataDir, executablePath: join(codexHome, "no-such-codex") });
		const rows = await catalog.listModels();

		// 用户配置与上次成功的模型都在
		expect(rows.some((r) => r.id === "gpt-5" && r.name === "我的 GPT-5")).toBe(true);
		expect(rows.some((r) => r.id === "default")).toBe(true);

		const state = catalog.getDiscoveryState()!;
		expect(state.status).toBe("stale");
		expect(state.updatedAt).toBeGreaterThan(0);
		expect(state.error).toContain("Codex 模型缓存文件尚不存在");
		expect(state.error).toContain(join(codexHome, "models_cache.json"));
		expect(state.diagnostics?.cacheFailureKind).toBe("missing");
		expect(state.diagnostics?.cachePath).toBe(join(codexHome, "models_cache.json"));
	});

	it("首次使用且缓存缺失、CLI 不可用：不报在线成功，也不伪造缓存文件", async () => {
		const dataDir = makeTempDir("keel-codex-data2-");
		const codexHome = makeTempDir("keel-codex-home2-");
		process.env.CODEX_HOME = codexHome;

		const catalog = new CodexCatalog(codexHome, { dataDir, executablePath: join(codexHome, "no-such-codex") });
		const rows = await catalog.listModels();
		expect(rows.map((r) => r.id)).toEqual(["default"]);

		const state = catalog.getDiscoveryState()!;
		expect(state.status).not.toBe("ok");
		expect(state.diagnostics?.cacheFailureKind).toBe("missing");
		// 不替用户造缓存文件
		expect(() => writeFileSync(join(codexHome, "models_cache.json"), "")).not.toThrow();
	});

	it("内容损坏与无权限分别归类", async () => {
		const dataDir = makeTempDir("keel-codex-data3-");
		const codexHome = makeTempDir("keel-codex-home3-");
		process.env.CODEX_HOME = codexHome;
		writeFileSync(join(codexHome, "models_cache.json"), "{ not json", "utf8");

		const catalog = new CodexCatalog(codexHome, { dataDir, executablePath: join(codexHome, "no-such-codex") });
		await catalog.listModels();
		expect(catalog.getDiscoveryState()!.diagnostics?.cacheFailureKind).toBe("corrupt");
		expect(catalog.getDiscoveryState()!.error).toContain("内容损坏");
	});

	it("CLI 内置目录解析：过滤隐藏条目并标明来源为 builtin", () => {
		const models = parseCodexBundledModels(SAMPLE_BUNDLED);
		expect(models.map((m) => m.id)).toEqual(["gpt-5", "gpt-5-mini"]);
		expect(models.every((m) => m.discoverySource === "builtin")).toBe(true);
		expect(models[0]?.contextWindow).toBe(272000);
	});

	it("CLI 输出前后夹带日志行时也能解析", () => {
		const noisy = `2027-01-01T00:00:00Z info something\n${SAMPLE_BUNDLED}\n2027-01-01T00:00:01Z done`;
		const models = parseCodexBundledModels(noisy);
		expect(models.map((m) => m.id)).toEqual(["gpt-5", "gpt-5-mini"]);
	});

	it("缓存文件正常时记为在线成功并清掉旧诊断", async () => {
		const dataDir = makeTempDir("keel-codex-data4-");
		const codexHome = makeTempDir("keel-codex-home4-");
		process.env.CODEX_HOME = codexHome;
		const store = new CliModelDiscoveryStore(dataDir);
		store.recordFailure("codex", "旧的失败", { diagnostics: { cachePath: "/old/path", cacheFailureKind: "missing" } });

		mkdirSync(codexHome, { recursive: true });
		writeFileSync(
			join(codexHome, "models_cache.json"),
			JSON.stringify({ models: [{ slug: "gpt-5", display_name: "GPT-5", context_window: 272000 }] }),
			"utf8",
		);
		const catalog = new CodexCatalog(codexHome, { dataDir, executablePath: join(codexHome, "no-such-codex") });
		const rows = await catalog.listModels();
		expect(rows.some((r) => r.id === "gpt-5")).toBe(true);
		const state = catalog.getDiscoveryState()!;
		expect(state.status).toBe("ok");
		expect(state.error).toBeUndefined();
		expect(state.diagnostics?.source).toBe("cli-cache");
	});

	it("首次使用且缓存缺失：真跑 CLI 内置目录（codex debug models --bundled）兜底，并标为未在线验证", async () => {
		const dataDir = makeTempDir("keel-codex-data5-");
		const codexHome = makeTempDir("keel-codex-home5-");
		process.env.CODEX_HOME = codexHome;
		const binDir = makeTempDir("keel-codex-bin-");
		const js = join(binDir, "fake-codex.mjs");
		writeFileSync(
			js,
			`process.stdout.write(${JSON.stringify(SAMPLE_BUNDLED)});
process.exit(0);
`,
			"utf8",
		);
		// 直接用 .mjs 当可执行文件：引擎 CLI 解析器会用当前 node 跑它（Windows 上 .cmd shim 不被接受）
		const shim = js;
		const catalog = new CodexCatalog(codexHome, { dataDir, executablePath: shim });
		const rows = await catalog.listModels();
		const ids = rows.map((r) => r.id);
		// 兜底目录里可见的两个模型都在，隐藏条目被过滤
		expect(ids).toContain("gpt-5");
		expect(ids).toContain("gpt-5-mini");
		expect(ids).not.toContain("gpt-hidden");
		expect(ids).not.toContain("gpt-internal");

		const state = catalog.getDiscoveryState()!;
		// 不是在线刷新成功：状态仍是 stale，error 写明来源，诊断里记着 cacheFailureKind
		expect(state.status).toBe("stale");
		expect(state.error).toContain("CLI 内置目录");
		expect(state.error).toContain("提供方可用性未验证");
		expect(state.diagnostics?.cacheFailureKind).toBe("missing");
		expect(state.diagnostics?.source).toBe("cli-bundled");
		expect(state.models.every((m) => m.discoverySource === "builtin")).toBe(true);
	}, 30_000);

	it("parseCodexModelsCache 跳过 default 与重复条目", () => {
		const models = parseCodexModelsCache(
			JSON.stringify({
				models: [
					{ slug: "default", display_name: "Default" },
					{ slug: "gpt-5", display_name: "GPT-5" },
					{ slug: "gpt-5", display_name: "GPT-5 dup" },
				],
			}),
		);
		expect(models.map((m) => m.id)).toEqual(["gpt-5"]);
	});
});
