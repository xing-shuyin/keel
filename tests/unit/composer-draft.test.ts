import { describe, expect, it } from "vitest";
import {
	appendDraftAttachments,
	draftAttachmentRef,
	applyTemplateFill,
	mergeRecalledDraft,
	selectDraftToRestore,
	shouldCarryOverDraft,
	shouldPreserveDraftOnSwitch,
	shouldConfirmTemplateFill,
	toDraftAttachments,
	type DraftAttachment,
} from "../../web/src/composer-draft.js";

it("keeps canvas references distinct from same-path files when restoring drafts", () => {
	const canvas: DraftAttachment = { mode: "canvas", path: "graph-1", name: "Build" };
	const file: DraftAttachment = { mode: "reference", path: "graph-1", name: "graph-1" };
	expect(appendDraftAttachments([canvas], [canvas, file])).toEqual([canvas, file]);
});

describe("mergeRecalledDraft", () => {
	it("输入框为空 → 直接填入", () => {
		expect(mergeRecalledDraft("", "撤回的内容")).toBe("撤回的内容");
	});

	it("输入框只有空白 → 视为空，直接填入（不留空行）", () => {
		expect(mergeRecalledDraft("   \n\t ", "撤回的内容")).toBe("撤回的内容");
	});

	it("输入框非空 → 追加到末尾，保留用户正在打的内容", () => {
		expect(mergeRecalledDraft("正在打的字", "撤回的内容")).toBe("正在打的字\n撤回的内容");
	});

	it("追加前清掉输入框末尾的换行/空格（不产生空行）", () => {
		expect(mergeRecalledDraft("第一行\n\n", "第二段")).toBe("第一行\n第二段");
		expect(mergeRecalledDraft("尾随空格  ", "x")).toBe("尾随空格\nx");
	});

	it("撤回内容为空 → 不动输入框", () => {
		expect(mergeRecalledDraft("keep", "")).toBe("keep");
		expect(mergeRecalledDraft("", "")).toBe("");
	});

	it("多行撤回内容原样保留（含内部换行与 markdown）", () => {
		const recalled = "第一行\n\n```js\nconst a = 1;\n```";
		expect(mergeRecalledDraft("", recalled)).toBe(recalled);
		expect(mergeRecalledDraft("abc", recalled)).toBe(`abc\n${recalled}`);
	});

	it("不修改入参（纯函数）", () => {
		const current = "abc";
		mergeRecalledDraft(current, "x");
		expect(current).toBe("abc");
	});

	it("连续撤回两条 → 按序追加两段（队列语义，第一条不丢）", () => {
		const texts = ["第一条", "第二条"];
		expect(texts.reduce((acc, d) => mergeRecalledDraft(acc, d), "")).toBe("第一条\n第二条");
		expect(texts.reduce((acc, d) => mergeRecalledDraft(acc, d), "正在打的字")).toBe("正在打的字\n第一条\n第二条");
	});
});

const file = (path: string, mode: DraftAttachment["mode"] = "reference", lines?: { start: number; end: number }) =>
	({ path, name: path.split("/").pop() ?? path, mode, ...(lines ? { lines } : {}) }) as DraftAttachment;
const shot = (key: string) =>
	({ path: "", name: "shot.png", mode: "inline", imageData: "AAA", key }) as DraftAttachment;

describe("appendDraftAttachments", () => {
	it("同一来源与原文的引用去重，不同片段可以并存", () => {
		const quote = { text: "第一段", messageId: "a1", role: "assistant" as const, sessionId: "s1" };
		const first: DraftAttachment = { path: "", name: "pi", mode: "quote", quote };
		const second: DraftAttachment = { ...first, quote: { ...quote, text: "第二段" } };
		const otherSession: DraftAttachment = { ...first, quote: { ...quote, sessionId: "s2" } };
		const result = appendDraftAttachments([first], [{ ...first }, second, otherSession]);
		expect(result).toEqual([first, second, otherSession]);
	});
	it("空数组 → 原样返回（同一引用，不制造新数组）", () => {
		const current = [file("/a.ts")];
		expect(appendDraftAttachments(current, [])).toBe(current);
	});

	it("已有附件原样保留，新附件追加到末尾（顺序不变）", () => {
		const out = appendDraftAttachments([file("/a.ts")], [file("/b.ts"), file("/c.ts")]);
		expect(out.map((a) => a.path)).toEqual(["/a.ts", "/b.ts", "/c.ts"]);
	});

	it("同一文件可分别以 inline / lines 两种方式共存（判重口径与手动 attach 一致）", () => {
		const out = appendDraftAttachments([file("/a.ts", "inline")], [file("/a.ts", "lines", { start: 3, end: 9 })]);
		expect(out).toHaveLength(2);
	});

	it("同一文件同一模式 + 同一行区间 → 去重", () => {
		const out = appendDraftAttachments(
			[file("/a.ts", "lines", { start: 3, end: 9 })],
			[file("/a.ts", "lines", { start: 3, end: 9 })],
		);
		expect(out).toHaveLength(1);
	});

	it("同文件但行区间不同 → 不去重", () => {
		const out = appendDraftAttachments(
			[file("/a.ts", "lines", { start: 1, end: 2 })],
			[file("/a.ts", "lines", { start: 3, end: 9 })],
		);
		expect(out).toHaveLength(2);
	});

	it("终端对象引用按 terminalId 判重（同一个 tab 反复右键只留一条）", () => {
		const term = (terminalId: string, name = "终端 1") =>
			({ path: "", name, mode: "terminal", terminalId }) as DraftAttachment;
		expect(appendDraftAttachments([term("t1")], [term("t1", "改过名的终端 1")])).toHaveLength(1);
		expect(appendDraftAttachments([term("t1")], [term("t2")]).map((a) => a.terminalId)).toEqual(["t1", "t2"]);
	});

	it("带 key 的截图按 key 判重", () => {
		const out = appendDraftAttachments([shot("pick-1")], [shot("pick-1"), shot("pick-2")]);
		expect(out.map((a) => a.key)).toEqual(["pick-1", "pick-2"]);
	});

	it("无 key 无路径的裸数据没有可比身份 → 一律追加，绝不把刚注入的图悄悄吃掉", () => {
		const bare = { path: "", name: "x", mode: "inline", imageData: "AAA" } as DraftAttachment;
		const out = appendDraftAttachments([bare], [bare]);
		expect(out).toHaveLength(2);
	});

	it("不修改入参（两边都是）", () => {
		const current = [file("/a.ts")];
		const incoming = [shot("k")];
		const out = appendDraftAttachments(current, incoming);
		expect(current).toHaveLength(1);
		expect(incoming).toHaveLength(1);
		expect(out).not.toBe(current);
	});
});

describe("selectDraftToRestore", () => {
	it("两边都空 → 不恢复", () => {
		expect(selectDraftToRestore(null, null, 0)).toBeNull();
		expect(selectDraftToRestore(undefined, null, 0)).toBeNull();
		expect(selectDraftToRestore({ text: "", ts: 5 }, null, 0)).toBeNull();
		expect(selectDraftToRestore({ text: "x", ts: 0 }, null, 0)).toBeNull();
	});

	it("新的赢：本地新用本地，服务端新用服务端", () => {
		expect(selectDraftToRestore({ text: "server", ts: 100 }, { text: "local", ts: 200 }, 0)).toEqual({
			text: "local",
			attachments: [],
			ts: 200,
		});
		expect(selectDraftToRestore({ text: "server", ts: 300 }, { text: "local", ts: 200 }, 0)).toEqual({
			text: "server",
			attachments: [],
			ts: 300,
		});
	});

	it("只有附件没有文字也是一条草稿（引用和文字同等看待，issue #1129）", () => {
		const shot = { path: "", name: "pasted-shot.png", attachmentHash: "a".repeat(64), mimeType: "image/png" };
		expect(selectDraftToRestore({ text: "", attachments: [shot], ts: 10 }, null, 0)).toEqual({
			text: "",
			attachments: [shot],
			ts: 10,
		});
		expect(selectDraftToRestore(null, { text: "", attachments: [shot], ts: 10 }, 0)).toEqual({
			text: "",
			attachments: [shot],
			ts: 10,
		});
	});

	it("迟到的重复快照（ts <= 已应用水位）→ 不恢复", () => {
		expect(selectDraftToRestore({ text: "old", ts: 100 }, null, 100)).toBeNull();
		expect(selectDraftToRestore({ text: "old", ts: 90 }, { text: "older", ts: 80 }, 100)).toBeNull();
	});

	it("提交前的旧草稿（ts <= 提交时刻水位）→ 不恢复", () => {
		const submitTs = 1_000_000;
		expect(selectDraftToRestore({ text: "刚发出去的话", ts: 999_000 }, null, 0)).not.toBeNull();
		expect(selectDraftToRestore({ text: "刚发出去的话", ts: 999_000 }, null, submitTs)).toBeNull();
		expect(
			selectDraftToRestore({ text: "刚发出去的话", ts: 999_000 }, { text: "更旧的本地", ts: 998_000 }, submitTs),
		).toBeNull();
	});

	it("提交后新打的字（ts > 提交时刻水位）→ 照常恢复", () => {
		const submitTs = 1_000_000;
		expect(selectDraftToRestore(null, { text: "新打的字", ts: 1_000_500 }, submitTs)).toEqual({
			text: "新打的字",
			attachments: [],
			ts: 1_000_500,
		});
	});
});

describe("shouldCarryOverDraft", () => {
	it("全新空白对话且无既有草稿 → 承接正在输入的文本", () => {
		expect(shouldCarryOverDraft("/skill:do-task-workflow RJC-204", 0, false)).toBe(true);
	});

	it("待结转文本为空或仅空白 → 不承接", () => {
		expect(shouldCarryOverDraft("", 0, false)).toBe(false);
		expect(shouldCarryOverDraft("   ", 0, false)).toBe(false);
		expect(shouldCarryOverDraft(null, 0, false)).toBe(false);
		expect(shouldCarryOverDraft(undefined, 0, false)).toBe(false);
	});

	it("目标对话已有历史消息（已有对话） → 不承接，避免污染旧对话", () => {
		expect(shouldCarryOverDraft("some text", 5, false)).toBe(false);
	});

	it("目标对话自身已有草稿 → 不承接，优先显示目标对话的草稿", () => {
		expect(shouldCarryOverDraft("some text", 0, true)).toBe(false);
	});
});

describe("shouldPreserveDraftOnSwitch (可开关跨对话保留)", () => {
	it("开的时候（preserveDraftAcrossConversations=true） → 输入文字切换别的会话不清空", () => {
		expect(shouldPreserveDraftOnSwitch("跨会话草稿内容", false, 5, false, true)).toBe(true);
		expect(shouldPreserveDraftOnSwitch("跨会话草稿内容", false, 5, true, true)).toBe(true);
		expect(shouldPreserveDraftOnSwitch("跨会话草稿内容", false, 0, false, true)).toBe(true);
	});

	it("关的时候（preserveDraftAcrossConversations=false） → 只保留当前会话文字，切别的会话不清空旧草稿到新会话", () => {
		expect(shouldPreserveDraftOnSwitch("旧会话草稿", false, 5, false, false)).toBe(false);
		expect(shouldPreserveDraftOnSwitch("旧会话草稿", false, 0, true, false)).toBe(false);
		expect(shouldPreserveDraftOnSwitch("旧会话草稿", false, 0, false, false)).toBe(false);
	});

	it("用户在发起切换/新建后主动输入了内容（userEditedAfterSwitch=true） → 无论开关状态均保留当前积极输入", () => {
		expect(shouldPreserveDraftOnSwitch("切换中打的字", true, 10, false, false)).toBe(true);
		expect(shouldPreserveDraftOnSwitch("切换中打的字", true, 10, false, true)).toBe(true);
	});

	it("待结转/保留的文本为空或空白时 → 无论开关状态均不保留", () => {
		expect(shouldPreserveDraftOnSwitch("", false, 5, false, true)).toBe(false);
		expect(shouldPreserveDraftOnSwitch("   ", false, 5, false, true)).toBe(false);
		expect(shouldPreserveDraftOnSwitch(null, false, 5, false, true)).toBe(false);
		expect(shouldPreserveDraftOnSwitch(undefined, false, 5, false, true)).toBe(false);
		expect(shouldPreserveDraftOnSwitch("", true, 5, false, false)).toBe(false);
	});
});

describe("shouldConfirmTemplateFill & applyTemplateFill (issue #586)", () => {
	it("输入框为空或仅空白 → 不弹确认，直接填入", () => {
		expect(shouldConfirmTemplateFill("", "模板内容")).toBe(false);
		expect(shouldConfirmTemplateFill("   \n\t ", "模板内容")).toBe(false);
	});

	it("模板内容为空或与当前草稿一致 → 不弹确认", () => {
		expect(shouldConfirmTemplateFill("已有草稿", "")).toBe(false);
		expect(shouldConfirmTemplateFill("已有草稿", "   ")).toBe(false);
		expect(shouldConfirmTemplateFill("相同内容", "  相同内容\n")).toBe(false);
	});

	it("输入框已有不同草稿文本 → 需要弹确认（cancel / append / overwrite）", () => {
		expect(shouldConfirmTemplateFill("正在写的半截提示词", "模板提示词")).toBe(true);
	});

	it("applyTemplateFill 正确处理 cancel / append / overwrite 三种选择", () => {
		expect(applyTemplateFill("当前草稿", "模板内容", "cancel")).toBeNull();
		expect(applyTemplateFill("当前草稿  \n", "模板内容", "append")).toBe("当前草稿\n模板内容");
		expect(applyTemplateFill("当前草稿", "模板内容", "overwrite")).toBe("模板内容");
	});
});

describe("draftAttachmentRef / toDraftAttachments（草稿只存引用）", () => {
	it("粘贴图带 hash → 只留引用，内联 base64 不进草稿", () => {
		const ref = draftAttachmentRef({
			path: "",
			name: "shot.png",
			imageData: "A".repeat(1000),
			mimeType: "image/png",
			attachmentHash: "b".repeat(64),
			attachmentUrl: `/api/attachment/${"b".repeat(64)}`,
			size: 1200,
			key: "paste-1",
		});
		expect(ref).toEqual({
			path: "",
			name: "shot.png",
			mode: undefined,
			attachmentHash: "b".repeat(64),
			attachmentUrl: `/api/attachment/${"b".repeat(64)}`,
			mimeType: "image/png",
			size: 1200,
			key: "paste-1",
		});
		expect(JSON.stringify(ref)).not.toContain("imageData");
	});

	it("还没换到 hash 的内联附件 → 存不进草稿（返回 null）", () => {
		expect(draftAttachmentRef({ path: "", name: "shot.png", imageData: "AAA" })).toBeNull();
		expect(draftAttachmentRef({ path: "", name: "a.txt", fileData: "AAA" })).toBeNull();
		expect(toDraftAttachments([{ path: "", name: "shot.png", imageData: "AAA" }])).toEqual([]);
	});

	it("路径引用 / 引用卡片 / 终端 / 对话引用照旧可存", () => {
		expect(toDraftAttachments([{ path: "src/a.ts", name: "a.ts", mode: "reference", isDir: false }])).toEqual([
			{ path: "src/a.ts", name: "a.ts", mode: "reference", isDir: false, key: undefined },
		]);
		const quote = { text: "原文", messageId: "m1", role: "assistant" };
		expect(draftAttachmentRef({ path: "", name: "", mode: "quote", quote })).toEqual({
			path: "",
			name: "",
			mode: "quote",
			quote,
			key: undefined,
		});
		expect(draftAttachmentRef({ path: "/x", name: "zsh", mode: "terminal", terminalId: "t1" })?.terminalId).toBe("t1");
		expect(
			draftAttachmentRef({ path: "", name: "对话A", mode: "conversation", conversationId: "c1" })?.conversationId,
		).toBe("c1");
	});
});
