import { describe, expect, it } from "vitest";
import {
	COMPACTION_PREVIEW_TURNS_MAX,
	COMPACTION_PREVIEW_TURNS_MIN,
	DEFAULT_COMPACTION_PREVIEW_TURNS,
	normalizeCompactionPreviewTurns,
} from "./settings-normalize.js";

describe("normalizeCompactionPreviewTurns", () => {
	it("uses 0 as the backwards-compatible default", () => {
		expect(DEFAULT_COMPACTION_PREVIEW_TURNS).toBe(0);
		expect(normalizeCompactionPreviewTurns(undefined)).toBe(0);
		expect(normalizeCompactionPreviewTurns(null)).toBe(0);
		expect(normalizeCompactionPreviewTurns("")).toBe(0);
		expect(normalizeCompactionPreviewTurns("abc")).toBe(0);
		expect(normalizeCompactionPreviewTurns(Number.NaN)).toBe(0);
		expect(normalizeCompactionPreviewTurns(Number.POSITIVE_INFINITY)).toBe(0);
	});

	it("floors numeric input and clamps to the supported range", () => {
		expect(normalizeCompactionPreviewTurns(3.9)).toBe(3);
		expect(normalizeCompactionPreviewTurns("12")).toBe(12);
		expect(normalizeCompactionPreviewTurns(-1)).toBe(COMPACTION_PREVIEW_TURNS_MIN);
		expect(normalizeCompactionPreviewTurns(999)).toBe(COMPACTION_PREVIEW_TURNS_MAX);
	});
});
