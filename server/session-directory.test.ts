import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	mergeSessionSearchResults,
	SessionDirectory,
	SessionFrameView,
	type HistoryRootResolver,
} from "./session-directory.js";
import type { ProjectSummary, SessionRow, SessionSearchResult } from "../shared/protocol.js";
import { normalizePathKey } from "./core/runtime/projects-schema.js";
import { UniversalSessionStore } from "./universal/session-store.js";
import type { UniversalConversation } from "./universal/universal-types.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function conv(id: string, over: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		engine: "claude",
		cwd: "/repo/app",
		id,
		title: `会话 ${id}`,
		createdAt: 1_000,
		updatedAt: 2_000,
		messages: [{ id: `m-${id}`, role: "user", content: [{ type: "text", text: "你好" }] }],
		...over,
	};
}

/** 写一份 pi 转录（`.jsonl`）：header + 一条 user 消息。 */
function writePiTranscript(file: string, id: string, cwd: string, text: string, ts = 1_700_000_000_000): void {
	const header = {
		type: "session",
		id,
		cwd,
		version: 2,
		timestamp: new Date(ts).toISOString(),
	};
	const message = {
		type: "message",
		id: `m-${id}`,
		parentId: header.id,
		timestamp: new Date(ts + 1).toISOString(),
		message: { role: "user", content: [{ type: "text", text }], timestamp: ts + 1 },
	};
	writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, "utf8");
}

describe("SessionDirectory（跨引擎冷启动目录，无落盘 index.json）", () => {
	function setup() {
		const dataDir = makeTempDir("keel-dir-data-");
		const agentDir = makeTempDir("keel-dir-agent-");
		const piDirA = join(agentDir, "sessions", "proj-a");
		const piDirB = join(agentDir, "sessions", "proj-b");
		mkdirSync(piDirA, { recursive: true });
		mkdirSync(piDirB, { recursive: true });
		const roots: HistoryRootResolver = {
			resolveFor: (cwd) => {
				const key = cwd.toLowerCase();
				if (key === "/repo/app") return { root: piDirA };
				if (key === "/repo/other") return { root: piDirB };
				return {};
			},
		};
		const directory = new SessionDirectory({
			dataDir,
			agentDir,
			engines: ["claude"],
			historyRoots: roots,
		});
		return { dataDir, agentDir, piDirA, piDirB, directory };
	}

	it("冷启动同时列出通用引擎与 pi 的磁盘会话（不依赖 index.json）", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-1", { updatedAt: 5_000 }));
		await store.saveConversation("/repo/other", conv("uconv-other", { cwd: "/repo/other" }));
		const piId = "11111111-1111-4111-8111-111111111111";
		writePiTranscript(join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`), piId, "/repo/app", "帮我修登录");

		const { sessions, hasMore } = await directory.listSessions("/repo/app");
		expect(hasMore).toBe(false);
		expect(sessions.map((s) => `${s.engine}:${s.sessionId}`).sort()).toEqual([`claude:uconv-1`, `pi:${piId}`].sort());
		// 别的项目的会话不会串进来
		expect(sessions.some((s) => s.sessionId === "uconv-other")).toBe(false);
	});

	it("置顶优先、其次最近活动；limit 截断时 hasMore 为真", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-old", { updatedAt: 1_000 }));
		await store.saveConversation("/repo/app", conv("uconv-new", { updatedAt: 3_000 }));
		await store.saveConversation("/repo/app", conv("uconv-pin", { updatedAt: 500, pinned: true }));
		const piId = "22222222-2222-4222-8222-222222222222";
		writePiTranscript(
			join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`),
			piId,
			"/repo/app",
			"pi 会话",
			1_700_000_000_000,
		);

		const all = await directory.listSessions("/repo/app");
		expect(all.sessions[0]?.sessionId).toBe("uconv-pin");
		const limited = await directory.listSessions("/repo/app", 2);
		expect(limited.sessions).toHaveLength(2);
		expect(limited.hasMore).toBe(true);
	});

	it("跨引擎检索：通用引擎与 pi 的元数据命中都返回", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-1", { title: "修复登录页" }));
		const piId = "33333333-3333-4333-8333-333333333333";
		writePiTranscript(join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`), piId, "/repo/app", "修复登录页的问题");

		const hits = await directory.searchSessions("登录页");
		expect(hits.map((h) => h.engine).sort()).toEqual(["claude", "pi"]);
	});

	it("resolveEngine：通用引擎会话 id 与 pi 转录路径/uuid 都能定位引擎", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-1"));
		const piId = "44444444-4444-4444-8444-444444444444";
		const piFile = join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`);
		writePiTranscript(piFile, piId, "/repo/app", "你好");

		expect(directory.resolveEngine("uconv-1")).toBe("claude");
		expect(directory.resolveEngine(piFile)).toBe("pi");
		expect(directory.resolveEngine("", piId)).toBe("pi");
		expect(directory.resolveEngine("uconv-missing")).toBeUndefined();
	});

	it("knownEnginesForProject：哪些引擎在这个项目下有历史会话", async () => {
		const { dataDir, piDirA, directory } = setup();
		const store = new UniversalSessionStore(dataDir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-1"));
		writePiTranscript(
			join(piDirA, "2026-12-22T00-00-00_55555555-5555-4555-8555-555555555555.jsonl"),
			"55555555-5555-4555-8555-555555555555",
			"/repo/app",
			"你好",
		);
		const engines = await directory.knownEnginesForProject("/repo/app");
		expect(engines.sort()).toEqual(["claude", "pi"]);
		expect(await directory.knownEnginesForProject("/repo/none")).toEqual([]);
	});

	it("findSessionFileById：按稳定 session id 找到盘上 pi 转录文件，找不到回 undefined", () => {
		const { piDirA, directory } = setup();
		const piId = "66666666-6666-4666-8666-666666666666";
		const piFile = join(piDirA, `2026-12-22T00-00-00_${piId}.jsonl`);
		writePiTranscript(piFile, piId, "/repo/app", "你好");

		expect(directory.findSessionFileById(piId)).toBe(piFile);
		expect(directory.findSessionFileById(piId.toUpperCase())).toBe(piFile);
		expect(directory.findSessionFileById(`${piId}.jsonl`)).toBe(piFile);
		expect(directory.findSessionFileById("77777777-7777-4777-8777-777777777777")).toBeUndefined();
		expect(directory.findSessionFileById("")).toBeUndefined();
	});

	it("noteSessionRows：会话行也能被 findRunningConversation 命中（转录地址 / 行 id / handleId）", () => {
		const { directory } = setup();
		directory.noteSessionRows("pi", [
			{
				key: { engine: "pi", id: "Sess-UUID" },
				project: "/repo/app",
				title: "历史行",
				displayName: "历史行",
				firstMessage: "历史行",
				messageCount: 2,
				modified: 1_000,
				pinned: false,
				persisted: true,
				resident: true,
				activity: { streaming: true },
				address: "/agent/sessions/proj/2026-12-22_abc.jsonl",
			},
		]);
		expect(directory.findRunningConversation("/agent/sessions/proj/2026-12-22_abc.jsonl", "pi")?.conv.isStreaming).toBe(
			true,
		);
		expect(directory.findRunningConversation("sess-uuid", "pi")?.conv.title).toBe("历史行");
		expect(directory.findRunningConversation("sess-uuid", "claude")).toBeUndefined();
	});
});

describe("SessionFrameView（会话帧聚合：原 merge* + broker 帧缓存）", () => {
	it("projects：同路径合并且取最近 lastUsed 与已有名称/沙盒；rename / remove 同步各引擎", () => {
		const view = new SessionFrameView(["pi", "claude"]);
		const p = (path: string, over: Partial<ProjectSummary> = {}): ProjectSummary => ({
			path,
			lastUsed: 1_000,
			...over,
		});
		view.recordProjects("pi", [p("/repo/app", { lastUsed: 5_000, name: "应用" })]);
		view.recordProjects("claude", [
			p("/repo/app", {
				lastUsed: 9_000,
				sandbox: { id: "s", name: "s", path: "/tmp/s", ephemeral: false, createdAt: 0 },
			}),
			p("/repo/b", { lastUsed: 2_000 }),
		]);
		const merged = view.mergedProjects();
		expect(merged.map((x) => x.path)).toEqual(["/repo/app", "/repo/b"]);
		expect(merged[0]?.lastUsed).toBe(9_000);
		expect(merged[0]?.name).toBe("应用");
		expect(merged[0]?.sandbox?.id).toBe("s");

		view.renameProject("/repo/b", "B 项目");
		expect(view.mergedProjects().find((x) => x.path === "/repo/b")?.name).toBe("B 项目");
		view.removeProject("/repo/b");
		expect(view.mergedProjects().map((x) => x.path)).toEqual(["/repo/app"]);
	});

	it("mergeSessionSearchResults：按引擎+路径去重、带锚点的胜出、按最近活动降序", () => {
		const r = (path: string, over: Partial<SessionSearchResult> = {}): SessionSearchResult => ({
			path,
			sessionId: path,
			firstMessage: path,
			messageCount: 1,
			modified: 1_000,
			anchors: [],
			...over,
		});
		const merged = mergeSessionSearchResults(
			[
				r("/s/a.jsonl", { modified: 1_000, anchors: [{ role: "user", timestamp: 1 }] }),
				r("uconv-1", { engine: "claude" }),
			],
			[r("/s/a.jsonl", { modified: 1_000 }), r("uconv-2", { engine: "claude", modified: 5_000 })],
			"pi",
		);
		expect(merged.map((x) => x.path)).toEqual(["uconv-2", "/s/a.jsonl", "uconv-1"]);
		expect(merged.find((x) => x.path === "/s/a.jsonl")?.anchors).toHaveLength(1);
	});
});

describe("SessionFrameView · 会话行（session_rows 跨引擎聚合）", () => {
	const row = (engine: "pi" | "codex", id: string, over: Partial<SessionRow> = {}): SessionRow => ({
		key: { engine, id },
		project: "/repo/app",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1_000,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	});

	it("按项目合并各引擎的行帧：去重、置顶优先、创作时间降序，hasMore 取或", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		view.recordSessionRows(
			"pi",
			"/repo/app",
			[row("pi", "p1", { editedAt: 5_000 }), row("pi", "p2", { pinned: true, editedAt: 1 })],
			false,
		);
		view.recordSessionRows("codex", "/repo/app", [row("codex", "c1", { editedAt: 7_000 }), row("codex", "p1")], true);
		const merged = view.mergedSessionRows("/repo/app/");
		expect(merged?.rows.map((r) => `${r.key.engine}:${r.key.id}`)).toEqual(["pi:p2", "codex:c1", "pi:p1", "codex:p1"]);
		expect(merged?.hasMore).toBe(true);
		// 再发一帧没有 hasMore 的 pi 帧：codex 的 hasMore 仍在
		view.recordSessionRows("pi", "/repo/app", [row("pi", "p1")], undefined);
		expect(view.mergedSessionRows("/repo/app")?.hasMore).toBe(true);
		view.recordSessionRows("codex", "/repo/app", [row("codex", "c1")], undefined);
		expect(view.mergedSessionRows("/repo/app")?.hasMore).toBeUndefined();
	});

	it("跨引擎合并后重建全局血缘：pi 父行能统计 codex 子代理", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		const parent = row("pi", "parent-uuid", { resident: true, handleId: "c-1" });
		const child = row("codex", "subconv-x", {
			lineage: { parent: { engine: "pi", id: "parent-uuid" }, depth: 1, childCount: 0 },
		});
		view.recordSessionRows("pi", "/repo/app", [parent]);
		view.recordSessionRows("codex", "/repo/app", [child]);
		const merged = view.mergedSessionRows("/repo/app");
		expect(merged?.rows.find((r) => r.key.engine === "pi" && r.key.id === "parent-uuid")?.lineage?.childCount).toBe(1);
		expect(merged?.rows.find((r) => r.key.engine === "codex")?.lineage?.parent).toEqual({
			engine: "pi",
			id: "parent-uuid",
		});
	});

	it("projectKeys：按归一化项目键返回已知项目（引擎切换 / CLI overlay 切换重发行帧用）", () => {
		const view = new SessionFrameView(["pi", "claude"]);
		view.recordSessionRows("pi", "/repo/app", [row("pi", "p1")]);
		view.recordSessionRows("codex", "/repo/other", [row("codex", "c1")]);
		expect(view.projectKeys().sort()).toEqual([normalizePathKey("/repo/app"), normalizePathKey("/repo/other")].sort());
	});

	it("pruneSessionRows 按转录地址 / 会话 id 摘行并返回受影响项目；clearProjectSessionRows 清空", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		view.recordSessionRows("pi", "/p1", [
			row("pi", "p1", { address: "/s/a.jsonl" }),
			row("pi", "p2", { address: "/s/b.jsonl" }),
		]);
		view.recordSessionRows("codex", "/p2", [row("codex", "conv-9")]);

		expect(view.pruneSessionRows("/s/a.jsonl", "pi")).toEqual([normalizePathKey("/p1")]);
		expect(view.mergedSessionRows("/p1")?.rows.map((r) => r.key.id)).toEqual(["p2"]);
		expect(view.pruneSessionRows("conv-9", "codex")).toEqual([normalizePathKey("/p2")]);
		expect(view.mergedSessionRows("/p2")?.rows).toEqual([]);

		view.clearProjectSessionRows("/p1");
		expect(view.mergedSessionRows("/p1")).toBeUndefined();
	});

	it("合并行帧只带各引擎的会话行（elsewhere / activeId 旁路已删）", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		view.recordSessionRows("pi", "/repo/app", [row("pi", "p1")]);
		view.recordSessionRows("codex", "/repo/app", [row("codex", "c1")]);
		const merged = view.mergedSessionRows("/repo/app")!;
		expect(merged.rows.map((r) => r.key.id).sort()).toEqual(["c1", "p1"]);
		expect(merged).not.toHaveProperty("activeId");
		expect(merged).not.toHaveProperty("elsewhere");
	});

	it("跨引擎子代理行按父行归属项目：父行不在本项目就丢掉，按父 id 重算子代理计数", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		const parentKey = { engine: "pi" as const, id: "01a2-parent" };
		const child = row("codex", "subconv-1", {
			lineage: { parent: parentKey, depth: 1, childCount: 0 },
		});
		// 父行在本项目：保留子行并计入父行 childCount
		view.recordSessionRows("pi", "/repo/app", [row("pi", "01a2-parent", { lineage: { depth: 0, childCount: 0 } })]);
		view.recordSessionRows("codex", "/repo/app", [child]);
		const merged = view.mergedSessionRows("/repo/app")!;
		expect(merged.rows.map((r) => r.key.id).sort()).toEqual(["01a2-parent", "subconv-1"]);
		expect(merged.rows.find((r) => r.key.id === "01a2-parent")?.lineage?.childCount).toBe(1);

		// 同一个子代理被别的项目帧塞进来（cwd 不属于那里、父行不在那里）：丢掉，不抢归属
		view.recordSessionRows("codex", "/repo/other", [child]);
		const other = view.mergedSessionRows("/repo/other")!;
		expect(other.rows).toEqual([]);

		// 分页只给了子代理行（父行尚未入本页帧）：cwd 属于本项目时不误杀
		const view2 = new SessionFrameView(["pi", "codex"]);
		view2.recordSessionRows("codex", "/repo/app", [child]);
		expect(view2.mergedSessionRows("/repo/app")?.rows.map((r) => r.key.id)).toEqual(["subconv-1"]);
	});

	it("lineage.childCount 已更大时不被重算值覆盖（引擎原生子行未全在本帧）", () => {
		const view = new SessionFrameView(["pi", "codex"]);
		view.recordSessionRows("pi", "/repo/app", [row("pi", "01a2-parent", { lineage: { depth: 0, childCount: 5 } })]);
		view.recordSessionRows("codex", "/repo/app", [
			row("codex", "subconv-1", { lineage: { parent: { engine: "pi", id: "01a2-parent" }, depth: 1, childCount: 0 } }),
		]);
		const merged = view.mergedSessionRows("/repo/app")!;
		expect(merged.rows.find((r) => r.key.id === "01a2-parent")?.lineage?.childCount).toBe(5);
	});

	it("clear 清掉行帧缓存", () => {
		const view = new SessionFrameView(["pi"]);
		view.recordSessionRows("pi", "/p1", [row("pi", "p1")]);
		view.clear();
		expect(view.mergedSessionRows("/p1")).toBeUndefined();
	});
});
