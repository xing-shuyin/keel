import { describe, expect, it } from "vitest";
import {
	parseSubagentSlash,
	subagentSlashUsage,
	type SubagentSlashInvocation,
} from "../../server/universal/subagent-slash.js";

/**
 * `/subagent` 的旗标解析（issue #1079）。
 *
 * 以前这条命令只有 `/subagent[:type] <提示词>`，模型永远落到 `currentModel`；
 * 现在要能显式指定 `--model` / `--template` / `--persist`，且坏参数必须给出用法，
 * 不能静默忽略（静默忽略 = 用户以为派给了内网模型，实际还是原模型）。
 */
describe("/subagent 参数解析", () => {
	it("没有旗标时保持老行为：类型 general、整段就是提示词", () => {
		const parsed = parseSubagentSlash("subagent", "探索当前代码库", "zh") as SubagentSlashInvocation;
		expect(parsed).toEqual({ type: "general", prompt: "探索当前代码库", persist: false });
	});

	it("`/subagent:<type>` 取类型，提示词仍是纯文本", () => {
		const parsed = parseSubagentSlash("subagent:explore", "  看下鉴权  ", "zh") as SubagentSlashInvocation;
		expect(parsed.type).toBe("explore");
		expect(parsed.prompt).toBe("看下鉴权");
	});

	it("--model / --template / --persist 可混用，两种写法都认", () => {
		const spaced = parseSubagentSlash(
			"subagent",
			"--model liteLLM/H200ds --template reviewer --persist 审一下 PR",
			"zh",
		) as SubagentSlashInvocation;
		expect(spaced).toEqual({
			type: "general",
			prompt: "审一下 PR",
			model: "liteLLM/H200ds",
			template: "reviewer",
			persist: true,
		});

		const inline = parseSubagentSlash(
			"subagent:general",
			"--model=Qwen3.8-Flash-Next --template=reviewer 跑测试",
			"zh",
		) as SubagentSlashInvocation;
		expect(inline.model).toBe("Qwen3.8-Flash-Next");
		expect(inline.template).toBe("reviewer");
		expect(inline.prompt).toBe("跑测试");
	});

	it("只解析开头的旗标：提示词里的 -- 原样保留", () => {
		const parsed = parseSubagentSlash("subagent", "--model ok/model 解释一下 --flag 的含义", "zh");
		expect(parsed).toMatchObject({ model: "ok/model", prompt: "解释一下 --flag 的含义" });
	});

	it("缺提示词 / 缺旗标值 / 未知旗标都返回用法（含「同引擎」这句）", () => {
		for (const args of ["", "--model", "--model x", "--template", "--unknown x 干点啥", "--persist"]) {
			const parsed = parseSubagentSlash("subagent", args, "zh");
			expect(parsed, args).toHaveProperty("error");
			expect((parsed as { error: string }).error).toContain("同一引擎");
		}
	});

	it("英文环境下用法提示也是英文", () => {
		const parsed = parseSubagentSlash("subagent", "--model", "en");
		expect((parsed as { error: string }).error).toBe(subagentSlashUsage("en"));
		expect((parsed as { error: string }).error).toContain("SAME engine");
	});
});
