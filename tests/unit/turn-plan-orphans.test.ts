/**
 * 收尾时的孤儿工具调用与「还在跑的原生子代理合成卡」的交叉口。
 *
 * 为什么单独一份：`closeOrphanToolCalls` 的 `skipToolCallIds` 是「连接还在、结果稍后到」的唯一
 * 表达，写错不会报错，只会让用户看见一张「已中断」的卡片。守卫只管这一条判据。
 */
import { describe, expect, it } from "vitest";
import { closeOrphanToolCalls, makeToolCallBlock } from "../../server/universal/turn-plan.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

function conversationWith(callIds: Array<[string, string]>): UniversalConversation {
	return {
		id: "conv-1",
		cwd: "/work",
		title: "t",
		createdAt: 0,
		updatedAt: 0,
		messages: [
			{
				id: "a-1",
				role: "assistant",
				timestamp: 1,
				content: callIds.map(([callId, name]) => makeToolCallBlock(callId, name, {})),
			},
		],
	} as unknown as UniversalConversation;
}

describe("closeOrphanToolCalls · 跳过还在跑的原生子代理卡", () => {
	it("被跳过的调用不写 interrupted，其余照常收口", () => {
		const conv = conversationWith([
			["sa-child-live", "conversation"],
			["call-bash", "bash"],
		]);
		expect(closeOrphanToolCalls(conv, "a-1", new Set(["sa-child-live"]))).toBe(1);

		const results = conv.messages.filter((m) => m.role === "toolResult");
		expect(results.map((m) => m.toolCallId)).toEqual(["call-bash"]);
		expect(results[0].isError).toBe(true);
	});

	it("不传跳过集合时两个都收口（默认行为没被新参数改掉）", () => {
		const conv = conversationWith([
			["sa-child-live", "conversation"],
			["call-bash", "bash"],
		]);
		expect(closeOrphanToolCalls(conv, "a-1")).toBe(2);
	});
});
