import { describe, expect, it } from "vitest";
import type { UiProviderConfig } from "../../types";
import { emptyDraft, QUICK_PRESETS, toDraft, uniqueProviderId } from "./model-config-presets";

describe("uniqueProviderId", () => {
	it("空闲时原样返回，被占用时按 -2 / -3 递增后缀避开覆盖", () => {
		expect(uniqueProviderId("magpie", [])).toBe("magpie");
		expect(uniqueProviderId("magpie", ["magpie"])).toBe("magpie-2");
		expect(uniqueProviderId("magpie", ["magpie", "magpie-2"])).toBe("magpie-3");
	});
});

describe("Draft 身份", () => {
	const saved: UiProviderConfig = {
		providerId: "magpie",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:3425/v1",
		hasApiKey: true,
		models: [{ id: "m1" }],
	};

	it("新建草稿没有原 ID（可自由改 ID），从已保存服务商载入的草稿带原 ID（身份锁定）", () => {
		expect(emptyDraft().originalProviderId).toBe("");
		expect(toDraft(saved).originalProviderId).toBe("magpie");
	});
});

describe("QUICK_PRESETS", () => {
	it("Atlas Cloud 预设走 OpenAI 兼容 chat completions，归入聚合类", () => {
		const atlas = QUICK_PRESETS.find((p) => p.id === "atlascloud");
		expect(atlas).toMatchObject({
			name: "Atlas Cloud",
			api: "openai-completions",
			baseUrl: "https://api.atlascloud.ai/v1",
			authHeader: true,
			tag: "聚合",
		});
	});

	it("MartLLM 预设走 OpenAI 兼容 chat completions，归入聚合类", () => {
		const martllm = QUICK_PRESETS.find((p) => p.id === "martllm");
		expect(martllm).toMatchObject({
			name: "MartLLM",
			api: "openai-completions",
			baseUrl: "https://api.martllm.com/v1",
			authHeader: true,
			tag: "聚合",
		});
	});

	it("AI API (aiapi.network) 预设走 OpenAI 兼容 chat completions，归入聚合类", () => {
		const aiapi = QUICK_PRESETS.find((p) => p.id === "aiapi-network");
		expect(aiapi).toMatchObject({
			name: "AI API (aiapi.network)",
			api: "openai-completions",
			baseUrl: "https://api.aiapi.network/v1",
			authHeader: true,
			tag: "聚合",
		});
	});

	it("QuickSilver Pro 预设走 OpenAI 兼容 chat completions，归入聚合类", () => {
		const quicksilver = QUICK_PRESETS.find((p) => p.id === "quicksilverpro");
		expect(quicksilver).toMatchObject({
			name: "QuickSilver Pro",
			api: "openai-completions",
			baseUrl: "https://api.quicksilverpro.io/v1",
			authHeader: true,
			tag: "聚合",
		});
	});

	it("预设 ID 互不重复", () => {
		const ids = QUICK_PRESETS.map((p) => p.id);
		expect(new Set(ids).size).toBe(ids.length);
	});
});
