import { describe, expect, it } from "vitest";
import {
	baseNameOf,
	changedFilesOf,
	countActivitySteps,
	currentOperationOf,
	formatChangedFilesSummary,
	formatFileDelta,
	summarizeTurn,
	turnElapsedSeconds,
	unresolvedErrorsOf,
} from "./turn-activity";
import type { UiMessage } from "./types";

function msg(partial: Partial<UiMessage> & { id: string }): UiMessage {
	return { role: "assistant", content: [], ...partial } as UiMessage;
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
	return { type: "toolCall", id, name, argumentsText: JSON.stringify(args) };
}

describe("turn-activity (#1302)", () => {
	it("用时：从用户提问到最后一条回答", () => {
		const messages = [
			msg({ id: "u1", role: "user", timestamp: 1_000, content: [{ type: "text", text: "改一下文案" }] }),
			msg({
				id: "a1",
				timestamp: 5_000,
				content: [toolCall("t1", "edit", { path: "src/zh.json", oldText: "搜索", newText: "搜索会话" })],
			}),
			msg({ id: "a2", timestamp: 28_000, content: [{ type: "text", text: "改好了" }] }),
		] as unknown as UiMessage[];
		expect(turnElapsedSeconds(messages)).toBe(27);
	});

	it("改动的文件与增删行数按路径聚合", () => {
		const messages = [
			msg({
				id: "a1",
				content: [
					toolCall("t1", "edit", { path: "src/zh.json", oldText: "搜索", newText: "搜索会话" }),
					toolCall("t2", "edit", { path: "src/en.json", oldText: "Search", newText: "Search conversations" }),
					toolCall("t3", "edit", { path: "src/zh.json", oldText: "a", newText: "b" }),
					toolCall("t4", "read", { path: "src/other.json" }),
				],
			}),
		] as unknown as UiMessage[];
		const files = changedFilesOf(messages);
		expect(files).toEqual([
			{ path: "src/zh.json", additions: 2, deletions: 2 },
			{ path: "src/en.json", additions: 1, deletions: 1 },
		]);
		expect(formatChangedFilesSummary(files)).toBe("2 个文件已更改 +3 −3");
		expect(formatFileDelta(files[0]!)).toBe("+2 −2");
	});

	it("write 工具按新内容计新增行", () => {
		const messages = [
			msg({ id: "a1", content: [toolCall("t1", "write", { path: "docs/new.md", content: "一\n二\n三\n" })] }),
		] as unknown as UiMessage[];
		expect(changedFilesOf(messages)).toEqual([{ path: "docs/new.md", additions: 3, deletions: 0 }]);
	});

	it("折叠步数 = 工具调用 + 思考块", () => {
		const messages = [
			msg({
				id: "a1",
				content: [
					{ type: "thinking", thinking: "先看看" },
					toolCall("t1", "read", { path: "a" }),
					{ type: "text", text: "答复" },
				],
			}),
		] as unknown as UiMessage[];
		expect(countActivitySteps(messages)).toBe(2);
	});

	it("未解决的错误被提出来", () => {
		const messages = [
			msg({ id: "a1", content: [{ type: "text", text: "写入失败" }], errorMessage: "en.json 写入失败 · 权限不足" }),
		] as unknown as UiMessage[];
		expect(unresolvedErrorsOf(messages)).toEqual(["en.json 写入失败 · 权限不足"]);
	});

	it("执行中的当前操作：工具名 + 操作对象", () => {
		const messages = [
			msg({ id: "a1", content: [toolCall("t1", "edit", { path: "src/locales/zh.json", oldText: "a", newText: "b" })] }),
		] as unknown as UiMessage[];
		expect(currentOperationOf(messages)).toBe("edit · zh.json");
		expect(currentOperationOf(messages, "搜索代码")).toBe("搜索代码");
		expect(baseNameOf("C:\\proj\\src\\en.json")).toBe("en.json");
	});

	it("summarizeTurn 一次给全", () => {
		const messages = [
			msg({ id: "u1", role: "user", timestamp: 0, content: [{ type: "text", text: "hi" }] }),
			msg({
				id: "a1",
				timestamp: 3_000,
				content: [toolCall("t1", "edit", { path: "a.txt", oldText: "x", newText: "y" })],
			}),
		] as unknown as UiMessage[];
		const s = summarizeTurn(messages);
		expect(s.seconds).toBe(3);
		expect(s.files).toHaveLength(1);
		expect(s.steps).toBe(1);
		expect(s.errors).toEqual([]);
	});
});
