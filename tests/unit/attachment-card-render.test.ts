import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider, en } from "../../web/src/i18n.js";
import { AttachmentCard } from "../../web/src/features/messages/blocks/AuxCards.js";
import type { UiMessage } from "../../web/src/types.js";

/**
 * 卡片表现只由 `attachmentCardView()` 决定（`web/src/attachment-card.ts`）。
 *
 * 这里守 #1150 那类回归的**结果**，而不是某个布尔量：
 * - 非文件引用（画布 / 终端 / 对话）不得出现「打开预览」入口；
 * - 没有正文的卡头不得是 `role="button"` + `aria-expanded`（点了没反应的假披露）；
 * - 没有 size 的引用卡不得渲染成「仅引用 · 」这种空括号。
 */

function card(details: Record<string, unknown>, content: UiMessage["content"][number][] = []): UiMessage {
	return {
		id: "u-att-1-abcdef",
		role: "custom",
		customType: "file",
		timestamp: 1,
		content,
		details: details as UiMessage["details"],
	} as UiMessage;
}

function render(message: UiMessage, forceOpen = false) {
	return renderToStaticMarkup(
		createElement(LanguageProvider, null, createElement(AttachmentCard, { message, forceOpen })),
	);
}

describe("附件卡表现表", () => {
	it("终端引用：只显示「终端」徽标，没有路径/预览/正文/假披露", () => {
		const html = render(
			card({ mode: "terminal", path: "", name: "dev", terminalId: "t1" }, [
				{ type: "text", text: '<terminal-ref id="t1" title="dev" />' },
			]),
			true,
		);
		expect(html).toContain(en.terminal);
		expect(html).not.toContain("attachcard-path");
		expect(html).not.toContain("attachcard-ref-open");
		expect(html).not.toContain("attachcard-refnote");
		expect(html).not.toContain("attachcard-content");
		expect(html).not.toContain('role="button"');
		expect(html).not.toContain("chead-toggle");
	});

	it("画布引用：graph id 只当文本，不给文件预览入口", () => {
		const html = render(
			card({ mode: "canvas", path: "g-1", name: "流程", title: "流程" }, [
				{ type: "text", text: '<canvas-ref id="g-1" title="流程" />' },
			]),
		);
		expect(html).toContain(en.canvasTab);
		expect(html).toContain("g-1");
		expect(html).not.toContain("attachcard-path-clickable");
		expect(html).not.toContain("attachcard-ref-open");
		expect(html).not.toContain('role="button"');
	});

	it("对话引用：不展开模型侧伪 XML", () => {
		const html = render(
			card({ mode: "conversation", path: "c1", name: "旧对话", conversationId: "c1" }, [
				{ type: "text", text: '<conversation-ref id="c1" title="旧对话" />' },
			]),
			true,
		);
		expect(html).toContain(en.attachConversationShort);
		expect(html).not.toContain("attachcard-content");
		expect(html).not.toContain("conversation-ref");
		expect(html).not.toContain('role="button"');
	});

	it("文件引用：保留 refnote 与打开预览，但卡头不再假装可展开", () => {
		const html = render(card({ mode: "reference", path: "notes.txt", name: "notes.txt", size: 12 }));
		expect(html).toContain(en.refOnlyShort);
		expect(html).toContain("12 B");
		expect(html).not.toContain(" · </span>");
		expect(html).toContain("attachcard-refnote");
		expect(html).toContain("attachcard-ref-open");
		expect(html).toContain("attachcard-path-clickable");
		expect(html).not.toContain('role="button"');
	});

	it("没有 size 的引用卡不会渲染成「仅引用 · 」", () => {
		const html = render(card({ mode: "reference", path: "notes.txt", name: "notes.txt" }));
		const badge = /<span class="attachcard-mode ref">([^<]*)<\/span>/.exec(html)?.[1] ?? "";
		expect(badge).toBe(en.refOnlyShort);
	});

	it("行附件：徽标是行范围，正文与预览都保留", () => {
		const html = render(
			card({ mode: "lines", path: "notes.txt", name: "notes.txt", startLine: 2, endLine: 3, lines: 2 }, [
				{ type: "text", text: "second\nthird" },
			]),
			true,
		);
		expect(html).toContain("2-3");
		expect(html).toContain("attachcard-content");
		expect(html).toContain("attachcard-path-clickable");
	});

	it("目录引用：refnote 是「文件夹」，不给打开预览", () => {
		const html = render(card({ mode: "reference", type: "folder", path: "src", name: "src" }));
		expect(html).toContain(en.folderRefShort);
		expect(html).toContain("attachcard-refnote");
		expect(html).not.toContain("attachcard-ref-open");
		expect(html).not.toContain("attachcard-path-clickable");
	});

	it("旧版 reference + 内嵌图仍然是可展开的图片卡（#1144）", () => {
		const html = render(
			card({ mode: "reference", name: "shot.png" }, [{ type: "image", dataUrl: "data:image/png;base64,AAAA" }]),
			true,
		);
		expect(html).toContain("<img");
		expect(html).toContain("chead-toggle");
		expect(html).not.toContain("attachcard-refnote");
	});
});
