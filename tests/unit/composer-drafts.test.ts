import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	ComposerDraftsStore,
	DRAFT_TEXT_MAX,
	normalizeDraftText,
	sessionIdFromTranscriptPath,
} from "../../server/composer-drafts.js";

describe("sessionIdFromTranscriptPath", () => {
	it("标准转录文件名取首个 _ 之后", async () => {
		expect(sessionIdFromTranscriptPath("/s/2026-09-15T15-55-19-123Z_0199abcd-uuid.jsonl")).toBe("0199abcd-uuid");
	});
	it("形状对不上返回 undefined（不剪枝、不崩）", async () => {
		expect(sessionIdFromTranscriptPath("/s/nope.txt")).toBeUndefined();
		expect(sessionIdFromTranscriptPath("/s/nounderscore.jsonl")).toBeUndefined();
		expect(sessionIdFromTranscriptPath("/s/.jsonl")).toBeUndefined();
	});
});

describe("normalizeDraftText", () => {
	it("纯空白 → undefined（按删除处理）", async () => {
		expect(normalizeDraftText("   \n\t ")).toBeUndefined();
		expect(normalizeDraftText("")).toBeUndefined();
	});
	it("超长截断到上限", async () => {
		expect(normalizeDraftText("x".repeat(DRAFT_TEXT_MAX + 100))?.length).toBe(DRAFT_TEXT_MAX);
	});
});

describe("ComposerDraftsStore", () => {
	const fresh = () => new ComposerDraftsStore(join(mkdtempSync(join(tmpdir(), "drafts-")), "composer-drafts.json"));

	it("存取 round-trip；空文本删 key", async () => {
		const s = fresh();
		expect(await s.get("abc")).toBeUndefined();
		await s.save("abc", "hello", 100);
		expect(await s.get("abc")).toEqual({ text: "hello", attachments: [], ts: 100 });
		await s.save("abc", "   ", 101);
		expect(await s.get("abc")).toBeUndefined();
	});

	it("last-write-wins：旧 ts 不覆盖新内容", async () => {
		const s = fresh();
		await s.save("abc", "new", 200);
		await s.save("abc", "stale", 100);
		expect(await s.get("abc")).toEqual({ text: "new", attachments: [], ts: 200 });
	});

	it("clear / pruneSessionFile 只动目标 key", async () => {
		const s = fresh();
		await s.save("aaa", "x", 1);
		await s.save("bbb", "y", 1);
		await s.pruneSessionFile("/s/2026-09-15T00-00-00-000Z_aaa.jsonl");
		expect(await s.get("aaa")).toBeUndefined();
		expect(await s.get("bbb")).toEqual({ text: "y", attachments: [], ts: 1 });
		await s.clear("bbb");
		expect(await s.get("bbb")).toBeUndefined();
	});

	it("clear 水位：旧 ts 的迟到 save 不复活（reload-resurrect）", async () => {
		const s = fresh();
		await s.save("s", "typed", 1000);
		await s.clear("s");
		expect(await s.get("s")).toBeUndefined();
		await s.save("s", "stale", 1000);
		expect(await s.get("s")).toBeUndefined();
		await s.save("s", "older", 999);
		expect(await s.get("s")).toBeUndefined();
		await s.save("s", "new", Date.now() + 60_000);
		expect((await s.get("s"))?.text).toBe("new");
	});

	it("clear 水位跨实例共享：他 tab 的陈旧写同样丢弃", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "drafts-")), "composer-drafts.json");
		const a = new ComposerDraftsStore(file);
		const b = new ComposerDraftsStore(file);
		await a.save("s", "typed", 1000);
		await a.clear("s");
		await b.save("s", "stale-from-other-tab", 1000);
		expect(await a.get("s")).toBeUndefined();
		expect(await b.get("s")).toBeUndefined();
	});

	it("文件损坏/脏条目不崩，读到即清扫", async () => {
		const dir = mkdtempSync(join(tmpdir(), "drafts-"));
		const file = join(dir, "composer-drafts.json");
		writeFileSync(
			file,
			JSON.stringify({
				ok: { text: "v", ts: 1, updatedAt: Date.now() },
				junk: 42,
				old: { text: "o", ts: 1, updatedAt: 1 },
			}),
		);
		const s2 = new ComposerDraftsStore(file);
		expect(await s2.get("ok")).toEqual({ text: "v", attachments: [], ts: expect.any(Number) });
		expect(await s2.get("junk" as string)).toBeUndefined();
		expect(await s2.get("old")).toBeUndefined();
	});

	it("解析失败的坏文件改名留存（.corrupt-<ts>），不被空表覆盖", async () => {
		const dir = mkdtempSync(join(tmpdir(), "drafts-"));
		const file = join(dir, "composer-drafts.json");
		writeFileSync(file, "{not-valid-json");
		const store = new ComposerDraftsStore(file);
		expect(await store.get("any")).toBeUndefined();
		const leftovers = readdirSync(dir).filter((f) => f.startsWith("composer-drafts.json.corrupt-"));
		expect(leftovers.length).toBe(1);
		expect(existsSync(file)).toBe(false);
		await store.save("new", "fresh", Date.now());
		expect((await store.get("new"))?.text).toBe("fresh");
	});
});

describe("ComposerDraftsStore · 附件引用与文字同一条草稿（#1129）", () => {
	const fresh = () => new ComposerDraftsStore(join(mkdtempSync(join(tmpdir(), "drafts-")), "composer-drafts.json"));
	const shot = {
		path: "",
		name: "pasted-shot.png",
		mimeType: "image/png",
		size: 1200,
		attachmentHash: "c".repeat(64),
		attachmentUrl: `/api/attachment/${"c".repeat(64)}`,
	};

	it("文字 + 附件 round-trip（附件引用原样回来）", async () => {
		const s = fresh();
		await s.save("s1", "草稿图片跨会话测试-请勿发送", 100, [shot]);
		expect(await s.get("s1")).toEqual({
			text: "草稿图片跨会话测试-请勿发送",
			attachments: [shot],
			ts: 100,
		});
	});

	it("只有附件没有文字也存得住（老实现这里会当成空草稿删掉）", async () => {
		const s = fresh();
		await s.save("s1", "   ", 100, [shot]);
		expect(await s.get("s1")).toEqual({ text: "", attachments: [shot], ts: 100 });
	});

	it("文字与附件都空才算删除", async () => {
		const s = fresh();
		await s.save("s1", "x", 100, [shot]);
		await s.save("s1", "", 101, []);
		expect(await s.get("s1")).toBeUndefined();
	});

	it("内联 base64 不落库：写了也会被剥掉", async () => {
		const s = fresh();
		await s.save("s1", "带图", 100, [{ ...shot, imageData: "A".repeat(4096), fileData: "B".repeat(4096) }]);
		const got = await s.get("s1");
		expect(JSON.stringify(got)).not.toContain("imageData");
		expect(got?.attachments[0]).toEqual(shot);
	});

	it("指不到任何东西的引用被丢弃（恢复出来只会是空 chip）", async () => {
		const s = fresh();
		await s.save("s1", "x", 100, [{ path: "", name: "空" }, { name: "也只有名字" }, shot]);
		expect((await s.get("s1"))?.attachments).toEqual([shot]);
	});

	it("重开库（进程重启）附件引用还在", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "drafts-")), "composer-drafts.json");
		await new ComposerDraftsStore(file).save("s1", "文字", 100, [shot]);
		expect(await new ComposerDraftsStore(file).get("s1")).toEqual({
			text: "文字",
			attachments: [shot],
			ts: 100,
		});
	});

	it("peek 同步镜像也带附件（快照出帧用）", async () => {
		const s = fresh();
		await s.save("s1", "文字", 100, [shot]);
		expect(s.peek("s1")).toEqual({ text: "文字", attachments: [shot], ts: 100 });
	});
});
