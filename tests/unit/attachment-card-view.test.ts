import { describe, expect, it } from "vitest";
import {
	attachmentCardView,
	attachmentKind,
	attachmentKindOfAttachment,
	attachmentLabel,
	openablePath,
} from "../../web/src/attachment-card.js";
import { en } from "../../web/src/i18n.js";

/**
 * 附件卡表现表：`details` / 附件字段 → 图标 / 徽标 / 路径形态 / 正文 / refnote。
 * 这里是「新增 mode 只改一张表」的判据，也是 `details.path` 不是文件路径的唯一出口。
 */

const t = ((key: keyof typeof en, vars?: Record<string, string | number>) => {
	const text = String(en[key] ?? key);
	return vars ? text.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`)) : text;
}) as never;

describe("attachmentKind / openablePath", () => {
	it("目录、上传、行附件都可能是 mode: reference，按更具体的字段分辨", () => {
		expect(attachmentKind({ mode: "reference", path: "src", type: "folder" })).toBe("folder");
		expect(attachmentKind({ mode: "reference", path: "/u/a.md", upload: true })).toBe("upload");
		expect(attachmentKind({ mode: "lines", path: "a.ts" })).toBe("lines");
		expect(attachmentKind({ mode: "inline", path: "a.ts" })).toBe("inline");
		expect(attachmentKind({ mode: "reference", path: "a.ts" })).toBe("file");
	});

	it("只有真文件路径能按路径打开：画布 / 对话 / 网页 / 终端一律 null", () => {
		expect(openablePath({ mode: "reference", path: "a.ts" })).toBe("a.ts");
		expect(openablePath({ mode: "canvas", path: "g-1" })).toBeNull();
		expect(openablePath({ mode: "conversation", path: "c-1" })).toBeNull();
		expect(openablePath({ mode: "page", path: "https://a.example" })).toBeNull();
		expect(openablePath({ mode: "terminal", path: "" })).toBeNull();
		expect(openablePath({ mode: "canvas", path: "g-1", upload: true })).toBeNull();
	});
});

describe("attachmentCardView 表", () => {
	it("引用类卡片没有正文，也没有「展开/收起」语义", () => {
		const view = attachmentCardView({ mode: "terminal", path: "", name: "dev", terminalId: "t" }, { hasImage: false });
		expect(view).toMatchObject({ kind: "terminal", badge: { key: "terminal" }, path: "none", expandable: false });
		expect(view.cardClass).toBe("attachcard reference");
		expect(view.badgeClass).toBe("ref");
	});

	it("旧版 reference + 内嵌图当图片卡（#1144）", () => {
		const view = attachmentCardView({ mode: "reference", name: "a.png" }, { hasImage: true });
		expect(view.kind).toBe("image");
		expect(view.badge).toEqual({ key: "image" });
		expect(view.expandable).toBe(true);
		expect(view.refnote).toBe("none");
	});

	it("文件引用带 size 才追加尺寸，且没有正文", () => {
		expect(attachmentCardView({ mode: "reference", path: "a.ts", size: 2048 }, { hasImage: false })).toMatchObject({
			kind: "file",
			badge: { key: "refOnlyShort", withSize: true },
			path: "preview",
			expandable: false,
			refnote: "file",
		});
	});

	it("目录卡只有 refnote，没有预览", () => {
		const view = attachmentCardView({ mode: "reference", path: "src", type: "folder" }, { hasImage: false });
		expect(view).toMatchObject({ kind: "folder", path: "text", refnote: "folder", expandable: false });
	});
});

describe("attachmentKindOfAttachment / attachmentLabel", () => {
	it("按字节判断图片，按上传字段判断上传文件", () => {
		expect(attachmentKindOfAttachment({ path: "", imageData: "AAAA" })).toBe("image");
		expect(attachmentKindOfAttachment({ path: "", mimeType: "image/png" })).toBe("image");
		expect(attachmentKindOfAttachment({ path: "", uploadPath: "/u/a.md" })).toBe("upload");
		expect(attachmentKindOfAttachment({ path: "a.ts", mode: "reference" })).toBe("file");
		expect(attachmentKindOfAttachment({ path: "", mode: "terminal", terminalId: "t" })).toBe("terminal");
	});

	it("同一类附件在输入框和编辑重问里文案一致", () => {
		expect(attachmentLabel("terminal", { name: "dev" }, t)).toBe(
			"Terminal reference: dev (the AI reads its live output with the terminal tool)",
		);
		expect(attachmentLabel("image", { name: "a.png" }, t)).toBe("Image: a.png");
		expect(attachmentLabel("upload", { name: "a.md" }, t)).toBe("File: a.md");
		expect(attachmentLabel("file", { path: "src/a.ts" }, t)).toBe("Reference only: a.ts");
		expect(attachmentLabel("canvas", { name: "流程" }, t)).toBe("Canvas · 流程");
	});
});
