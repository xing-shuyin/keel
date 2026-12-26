import { createHash } from "node:crypto";
import { normalizePathKey } from "../client-state.js";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UniversalSessionStore } from "./session-store.js";
import { normalizePathKey } from "../client-state.js";
import type { UniversalConversation } from "./universal-types.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-session-store-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function conv(id: string, overrides: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		engine: "claude",
		cwd: "/repo/app",
		id,
		title: `会话 ${id}`,
		createdAt: 1000,
		updatedAt: 2000,
		messages: [{ id: `m-${id}`, role: "user", content: [{ type: "text", text: "你好" }] }],
		...overrides,
	};
}

/** 把会话直接写进某个 cwd 桶（绕过 saveConversation，用来模拟外部改动）。 */
function bucketDirOf(dir: string, cwd: string, engine = "claude"): string {
	const hash = createHash("sha256").update(normalizePathKey(cwd)).digest("hex").slice(0, 16);
	return join(dir, "universal-sessions", engine, hash);
}

describe("UniversalSessionStore 读盘单入口（mtime 缓存）", () => {
	it("listConversations 按 updatedAt 降序返回，并过滤别的引擎/坏文件", async () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-old", { updatedAt: 100 }));
		await store.saveConversation("/repo/app", conv("uconv-new", { updatedAt: 300 }));
		// 别的引擎写进来的文件：同一个桶里也不会被当成本引擎的会话。
		const other = new UniversalSessionStore(dir, "codex");
		await other.saveConversation("/repo/app", conv("uconv-other", { engine: "codex", updatedAt: 500 }));

		const list = store.listConversations("/repo/app");
		expect(list.map((c) => c.id)).toEqual(["uconv-new", "uconv-old"]);
	});

	it("mtime 与 size 都没变时不重新解析（解析文件数 = 0）", async () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-a"));
		await store.saveConversation("/repo/app", conv("uconv-b"));
		store.listConversations("/repo/app"); // 预热（save 已写入缓存也不影响口径）

		const parse = vi.spyOn(JSON, "parse");
		store.listConversations("/repo/app");
		expect(parse).not.toHaveBeenCalled();
	});

	it("文件变了（mtime/size 变化）才重新解析并看到新内容", async () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-a", { title: "旧标题" }));
		expect(store.listConversations("/repo/app")[0]?.title).toBe("旧标题");

		const bucket = bucketDirOf(dir, "/repo/app");
		const file = join(bucket, "uconv-a.json");
		writeFileSync(file, JSON.stringify(conv("uconv-a", { title: "改过的更长的标题" })), "utf8");
		const future = new Date(Date.now() + 5_000);
		utimesSync(file, future, future);

		expect(store.listConversations("/repo/app")[0]?.title).toBe("改过的更长的标题");
	});

	it("返回的是外壳拷贝：调用方改标题不会污染缓存", async () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-a", { title: "原题" }));
		const first = store.listConversations("/repo/app")[0]!;
		first.title = "被调用方改过";
		expect(store.listConversations("/repo/app")[0]?.title).toBe("原题");
	});

	it("loadConversation 返回独立一份（可安全进内存并被改写），保存后马上可见", async () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-a"));
		const loaded = store.loadConversation("/repo/app", "uconv-a")!;
		loaded.messages.push({ id: "m-2", role: "assistant", content: [{ type: "text", text: "回复" }] });
		loaded.title = "内存里改的";
		// 没保存：缓存里还是原样。
		expect(store.loadConversation("/repo/app", "uconv-a")?.messages).toHaveLength(1);
		expect(store.loadConversation("/repo/app", "uconv-a")?.title).toBe("会话 uconv-a");

		await store.saveConversation("/repo/app", loaded);
		const again = store.loadConversation("/repo/app", "uconv-a")!;
		expect(again.title).toBe("内存里改的");
		expect(again.messages).toHaveLength(2);
	});

	it("deleteConversation 从列表里消失；rename / pin 走同一条读写路径", async () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "claude");
		await store.saveConversation("/repo/app", conv("uconv-a"));
		await store.saveConversation("/repo/app", conv("uconv-b"));
		await store.renameConversation("/repo/app", "uconv-a", "新名字");
		await store.pinConversation("/repo/app", "uconv-b", true);
		const list = store.listConversations("/repo/app");
		expect(list.find((c) => c.id === "uconv-a")?.title).toBe("新名字");
		expect(list.find((c) => c.id === "uconv-b")?.pinned).toBe(true);

		await store.deleteConversation("/repo/app", "uconv-a");
		expect(store.listConversations("/repo/app").map((c) => c.id)).toEqual(["uconv-b"]);
	});

	it("findConversationById 跨项目桶查到；子代理跨项目扫描也能命中", async () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "claude");
		await store.saveConversation("/repo/a", conv("uconv-x", { cwd: "/repo/a" }));
		await store.saveConversation(
			"/repo/b",
			conv("subconv-1", {
				cwd: "/repo/b",
				isSubagent: true,
				subagentParentId: "uconv-x",
				subagentType: "explore",
			}),
		);
		expect(store.findConversationById("uconv-x")?.cwd).toBe("/repo/a");
		expect(
			store
				.listAllConversations()
				.map((c) => c.id)
				.sort(),
		).toEqual(["subconv-1", "uconv-x"]);
		const subs = store.listSubagentConversationsAcrossProjects();
		expect(subs.map((s) => s.id)).toEqual(["subconv-1"]);
	});

	it("跨项目子代理只缓存元数据，并按 id 去重保留最新版", () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "codex");
		const write = (cwd: string, id: string, updatedAt: number, over: Partial<UniversalConversation> = {}) => {
			const bucket = bucketDirOf(dir, cwd, "codex");
			mkdirSync(bucket, { recursive: true });
			writeFileSync(join(bucket, `${id}.json`), JSON.stringify(conv(id, { cwd, updatedAt, ...over })));
		};
		write("/repo/a", "uconv-normal", 300);
		write("/repo/a", "subconv-agent-123", 100, { isSubagent: true, subagentParentId: "c-1" });
		write("/repo/b", "subconv-agent-123", 200, { isSubagent: true, subagentParentId: "c-1" });

		const subs = store.listSubagentConversationsAcrossProjects();
		expect(subs).toHaveLength(1);
		expect(subs[0].cwd).toBe("/repo/b");
		expect(subs[0].messageCount).toBe(1);
		expect(subs[0].firstMessage).toBe("你好");
		expect(subs[0].messages).toEqual([]);
		const internals = store as unknown as {
			fileCache: Map<string, unknown>;
			metadataCache: Map<string, unknown>;
		};
		expect(internals.fileCache.size).toBe(0);
		expect(internals.metadataCache.size).toBe(2);
	});

	it("遗留目录里的会话一次性导入，导入后列表可见", async () => {
		const dir = makeTempDir();
		const store = new UniversalSessionStore(dir, "claude");
		// 老布局：<dataDir>/universal-sessions/<hash>/<id>.json（没有 engine 子目录）。
		const hash = createHash("sha256").update(normalizePathKey("/repo/app")).digest("hex").slice(0, 16);
		const legacyDir = join(dir, "universal-sessions", hash);
		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(join(legacyDir, "uconv-legacy.json"), JSON.stringify(conv("uconv-legacy", { engine: undefined })));

		expect(store.listConversations("/repo/app").map((c) => c.id)).toEqual(["uconv-legacy"]);
	});
});
