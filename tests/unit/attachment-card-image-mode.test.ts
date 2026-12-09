import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AttachmentCard } from "../../web/src/features/messages/blocks/AuxCards.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { UiMessage } from "../../web/src/types.js";

const DATA_URL = "data:image/png;base64,AAAA";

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

function render(message: UiMessage) {
	return renderToStaticMarkup(
		createElement(LanguageProvider, null, createElement(AttachmentCard, { message, forceOpen: true })),
	);
}

describe("attachment card image truth", () => {
	it("renders an image card written by the current universal engine (mode image)", () => {
		const html = render(card({ name: "shot.png", mode: "image", size: 3 }, [{ type: "image", dataUrl: DATA_URL }]));
		expect(html).toContain(`src="${DATA_URL}"`);
		expect(html).toContain("attachcard-image");
		expect(html).not.toContain("attachcard-refnote");
	});

	it("keeps showing the image on legacy cards that still say mode: reference (#1144)", () => {
		const html = render(card({ name: "shot.png", mode: "reference" }, [{ type: "image", dataUrl: DATA_URL }]));
		expect(html).toContain(`src="${DATA_URL}"`);
		expect(html).toContain("attachcard-image-clickable");
		expect(html).not.toContain("attachcard-refnote");
		// 不再是「仅引用」死卡片：卡头要带展开键
		expect(html).toContain("chead-toggle");
	});

	it("still renders a plain file reference card without inline content", () => {
		const html = render(card({ name: "notes.txt", path: "notes.txt", mode: "reference", size: 12 }));
		expect(html).toContain("attachcard-refnote");
		expect(html).not.toContain("attachcard-image");
	});

	it("falls back to the reference card when the image block carries no dataUrl", () => {
		const html = render(card({ name: "big.png", mode: "reference" }, [{ type: "image", dataUrl: undefined } as never]));
		expect(html).toContain("attachcard-refnote");
		expect(html).not.toContain("<img");
	});
});
