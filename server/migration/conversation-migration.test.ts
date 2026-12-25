import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateLegacyConversations, type UniversalSessionStoreLike } from "./conversation-migration.js";
import { UniversalSessionStore } from "../universal/session-store.js";
import type { UniversalConversation } from "../universal/universal-types.js";

function makeConv(id: string, cwd: string, title: string): UniversalConversation {
	return { id, cwd, title, createdAt: 1, updatedAt: 1, messages: [] } as UniversalConversation;
}

function createStore(initial: UniversalConversation[], legacy = { imported: 0, pending: 0 }) {
	const map = new Map<string, UniversalConversation>(initial.map((c) => [c.id, { ...c }]));
	const saveConversation = vi.fn(async (_cwd: string, conv: UniversalConversation) => {
		map.set(conv.id, { ...conv });
	});
	const importAllLegacyConversations = vi.fn(() => legacy);
	const store: UniversalSessionStoreLike = {
		listAllConversations: () => Array.from(map.values()),
		saveConversation,
		importAllLegacyConversations,
	};
	return { store, map, saveConversation, importAllLegacyConversations };
}

const dirs: string[] = [];
function tempDir(): string {
	const d = mkdtempSync(join(tmpdir(), "conv-mig-"));
	dirs.push(d);
	return d;
}

afterEach(() => {
	while (dirs.length) {
		const d = dirs.pop()!;
		try {
			rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// ignore
		}
	}
});

function writeClientState(dir: string, sessionTitles: unknown): string {
	const file = join(dir, "client-state.json");
	writeFileSync(file, JSON.stringify({ __global__: { sessionTitles } }), "utf8");
	return file;
}

describe("migrateLegacyConversations", () => {
	it("恢复 universal 丢失标题（新存储 title 为空）", async () => {
		const dir = tempDir();
		writeClientState(dir, { "D:/work/proj": { abc123def456: "我的旧标题" } });
		const { store, map, saveConversation } = createStore([makeConv("abc123def456", "D:\\work\\proj", "")]);

		const res = await migrateLegacyConversations({ stateDir: dir, sessionStores: [store] });
		expect(res.skipped).toBe(false);
		expect(res.legacyTitlesFound).toBe(1);
		expect(res.universalTitlesRestored).toBe(1);
		expect(map.get("abc123def456")?.title).toBe("我的旧标题");
		expect(saveConversation).toHaveBeenCalledTimes(1);
	});

	it("保守不覆盖非默认新标题，overwriteExisting: true 时覆盖", async () => {
		const dir = tempDir();
		writeClientState(dir, { "D:/work": { c1: "旧标题" } });
		const { store, map } = createStore([makeConv("c1", "D:/work", "用户刚改的新标题")]);

		const r1 = await migrateLegacyConversations({ stateDir: dir, sessionStores: [store] });
		expect(r1.universalTitlesRestored).toBe(0);
		expect(map.get("c1")?.title).toBe("用户刚改的新标题");

		const r2 = await migrateLegacyConversations(
			{ stateDir: dir, sessionStores: [store] },
			{ force: true, overwriteExisting: true },
		);
		expect(r2.universalTitlesRestored).toBe(1);
		expect(map.get("c1")?.title).toBe("旧标题");
	});

	it("老布局桶（universal-sessions/<hash>/ 无引擎层）全量搬进新布局，不等打开项目", async () => {
		const dir = tempDir();
		writeClientState(dir, {});
		const legacyBucket = join(dir, "universal-sessions", "oldbucket");
		mkdirSync(legacyBucket, { recursive: true });
		writeFileSync(
			join(legacyBucket, "conv-old.json"),
			JSON.stringify(makeConv("conv-old", "D:/work/legacy-proj", "老布局会话")),
			"utf8",
		);
		writeFileSync(
			join(legacyBucket, "conv-nocwd.json"),
			JSON.stringify(makeConv("conv-nocwd", "", "没有 cwd 的会话")),
			"utf8",
		);
		// 兄弟引擎目录里的 hash 子目录不是老桶，不能被当成老数据扫
		mkdirSync(join(dir, "universal-sessions", "codex", "somehash"), { recursive: true });

		const store = new UniversalSessionStore(dir, "claude");
		const res = await migrateLegacyConversations({ stateDir: dir, sessionStores: [store] });

		expect(res.skipped).toBe(false);
		expect(res.legacySessionsImported).toBe(1);
		expect(res.legacySessionsPending).toBe(1);
		const imported = store.findConversationById("conv-old");
		expect(imported?.conv.title).toBe("老布局会话");
		expect(imported?.cwd).toBe("D:/work/legacy-proj");
		// 幂等：再跑一次不会重复计数
		const again = await migrateLegacyConversations({ stateDir: dir, sessionStores: [store] }, { force: true });
		expect(again.legacySessionsImported).toBe(0);
	});

	it("pi .jsonl 路径键旧标题经 piSessions 恢复（正反斜杠归一）", async () => {
		const dir = tempDir();
		const piFile = join(dir, "session-uuid.jsonl");
		writeFileSync(piFile, "{}\n", "utf8");
		const winKey = piFile.replace(/\//g, "\\");
		writeClientState(dir, { "D:/proj": { [winKey.replace(/\\/g, "/")]: "Pi 旧名字" } });

		const titles = new Map<string, string>();
		const writeTitle = vi.fn(async (f: string, t: string) => {
			titles.set(f, t);
		});
		const piSessions = {
			findFileByPathOrId: vi.fn((key: string) =>
				key.replace(/\\/g, "/") === piFile.replace(/\\/g, "/") ? piFile : undefined,
			),
			readTitle: vi.fn(async (f: string) => titles.get(f)),
			writeTitle,
		};

		const res = await migrateLegacyConversations({ stateDir: dir, piSessions });
		expect(res.piTitlesRestored).toBe(1);
		expect(titles.get(piFile)).toBe("Pi 旧名字");
		expect(writeTitle).toHaveBeenCalledTimes(1);
	});

	it("幂等：第二次 skipped 且不调用写入；force 重跑不覆盖 .bak 原始备份", async () => {
		const dir = tempDir();
		const csFile = writeClientState(dir, { "D:/w": { conv1: "第一次的标题" } });
		const { store, map, saveConversation } = createStore([makeConv("conv1", "D:/w", "")]);

		const r1 = await migrateLegacyConversations({ stateDir: dir, sessionStores: [store] });
		expect(r1.skipped).toBe(false);
		const bakFile = `${csFile}.pre-conv-migration-v1.bak`;
		expect(existsSync(bakFile)).toBe(true);
		expect(existsSync(join(dir, "conversation-migration-v1.json"))).toBe(true);
		expect(saveConversation).toHaveBeenCalledTimes(1);

		const r2 = await migrateLegacyConversations({ stateDir: dir, sessionStores: [store] });
		expect(r2.skipped).toBe(true);
		expect(r2.reason).toBe("already_migrated");
		expect(saveConversation).toHaveBeenCalledTimes(1);

		// 改动 client-state.json 后用 force 重跑，原始 .bak 不被覆盖
		writeFileSync(csFile, JSON.stringify({ __global__: { sessionTitles: { "D:/w": { conv1: "篡改后" } } } }), "utf8");
		map.get("conv1")!.title = "新标题";
		const r3 = await migrateLegacyConversations({ stateDir: dir, sessionStores: [store] }, { force: true });
		expect(r3.skipped).toBe(false);
		const bakContent = readFileSync(bakFile, "utf8");
		expect(bakContent).toContain("第一次的标题");
		expect(map.get("conv1")?.title).toBe("新标题");
	});

	it("client-state.json 不存在或损坏时安全返回 legacyTitlesFound: 0 不抛错", async () => {
		const dir1 = tempDir();
		const r1 = await migrateLegacyConversations({ stateDir: dir1 });
		expect(r1.legacyTitlesFound).toBe(0);
		expect(r1.skipped).toBe(true);

		const dir2 = tempDir();
		writeFileSync(join(dir2, "client-state.json"), "{ broken json !!!", "utf8");
		const r2 = await migrateLegacyConversations({ stateDir: dir2 });
		expect(r2.legacyTitlesFound).toBe(0);
	});
});
