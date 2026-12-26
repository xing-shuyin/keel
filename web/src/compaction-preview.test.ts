import { describe, expect, it } from "vitest";
import type { UiMessage } from "./types";
import {
	insertCompactionPreviewMessages,
	normalizeCompactionPreviewTurns,
	selectCompactionPreviewMessages,
} from "./compaction-preview";

function message(id: string, role: string): UiMessage {
	return { id, role, content: [] };
}

describe("normalizeCompactionPreviewTurns", () => {
	it("defaults to 0 and clamps to 0–100", () => {
		expect(normalizeCompactionPreviewTurns(undefined)).toBe(0);
		expect(normalizeCompactionPreviewTurns(null)).toBe(0);
		expect(normalizeCompactionPreviewTurns("")).toBe(0);
		expect(normalizeCompactionPreviewTurns("abc")).toBe(0);
		expect(normalizeCompactionPreviewTurns(-3)).toBe(0);
		expect(normalizeCompactionPreviewTurns(2.9)).toBe(2);
		expect(normalizeCompactionPreviewTurns(999)).toBe(100);
	});
});

describe("selectCompactionPreviewMessages", () => {
	const history = [
		message("u1", "user"),
		message("a1", "assistant"),
		message("u2", "user"),
		message("t2", "toolResult"),
		message("a2", "assistant"),
		message("u3", "user"),
		message("a3", "assistant"),
	];

	it("selects the last N complete user turns", () => {
		expect(selectCompactionPreviewMessages(history, 1).map((m) => m.id)).toEqual(["u3", "a3"]);
		expect(selectCompactionPreviewMessages(history, 2).map((m) => m.id)).toEqual(["u2", "t2", "a2", "u3", "a3"]);
		expect(selectCompactionPreviewMessages(history, 99).map((m) => m.id)).toEqual(history.map((m) => m.id));
	});

	it("returns nothing for 0 or history without a user boundary", () => {
		expect(selectCompactionPreviewMessages(history, 0)).toEqual([]);
		expect(selectCompactionPreviewMessages([message("a1", "assistant")], 3)).toEqual([]);
	});

	it("filters messages already present in the real list", () => {
		expect(selectCompactionPreviewMessages(history, 2, new Set(["u2"])).map((m) => m.id)).toEqual([
			"t2",
			"a2",
			"u3",
			"a3",
		]);
	});
});

describe("insertCompactionPreviewMessages", () => {
	it("inserts preview directly below the compaction card without a label", () => {
		const visible = [message("old", "user"), message("cs", "compactionSummary"), message("current", "user")];
		const preview = [message("u1", "user"), message("a1", "assistant")];
		const result = insertCompactionPreviewMessages(visible, preview, "cs");
		expect(result.map((m) => m.id)).toEqual(["old", "cs", "u1", "a1", "current"]);
	});

	it("does not detach preview when the compaction card is outside the visible window", () => {
		const visible = [message("current", "user")];
		expect(insertCompactionPreviewMessages(visible, [message("u1", "user")], "cs")).toBe(visible);
	});
});
