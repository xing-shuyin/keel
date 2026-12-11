import { describe, expect, it } from "vitest";
import { bareModelId, canonicalModelKey } from "../../web/src/model-key.js";

describe("model key normalization", () => {
	it("accepts bare model ids", () => {
		expect(canonicalModelKey("StepPlan", "step-5")).toBe("StepPlan/step-5");
		expect(bareModelId("step-5")).toBe("step-5");
	});

	it("does not duplicate an existing provider prefix", () => {
		expect(canonicalModelKey("StepPlan", "StepPlan/step-5")).toBe("StepPlan/step-5");
		expect(bareModelId("StepPlan/step-5")).toBe("step-5");
	});

	it("preserves slashes that belong to the model id", () => {
		expect(canonicalModelKey("openrouter", "openrouter/vendor/model")).toBe("openrouter/vendor/model");
		expect(bareModelId("openrouter/vendor/model", "openrouter")).toBe("vendor/model");
	});
});
