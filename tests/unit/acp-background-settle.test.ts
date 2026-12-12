/**
 * 「回合结束但子代理还活着」时的结算推迟：谁决定推迟、谁负责补上、什么时候清表。
 *
 * 为什么单独一份：这三条规则原来挂在宿主的一个私有字段上，只在 `finalizeTurn` 与
 * `onSubagentClosed` 两处被间接验证；写错的后果是子行永久转圈或卡片被写两次，只靠集成用例
 * 抓不住边界（重复调用、重置后再关闭、旧回调跨连接残留）。
 */
import { describe, expect, it, vi } from "vitest";
import {
	dropDeferredAcpSettles,
	runDeferredAcpSettles,
	settleAcpSubagentsAtTurnEnd,
	type AcpSubagentRuntimeHost,
} from "../../server/universal/acp-subagent-runtime.js";

/** 结算簿记只用宿主持有者当 WeakMap 键，不读它的任何成员。 */
function host(): AcpSubagentRuntimeHost {
	return {} as AcpSubagentRuntimeHost;
}

describe("ACP 原生子代理的推迟结算", () => {
	it("还有活子代理时不当场结算；连接强制关闭时带原因补上，且只补一次", () => {
		const session = host();
		const settle = vi.fn();

		settleAcpSubagentsAtTurnEnd(session, "root", ["child-1"], settle);
		expect(settle).not.toHaveBeenCalled();

		runDeferredAcpSettles(session, "root", "引擎连接中断");
		expect(settle).toHaveBeenCalledTimes(1);
		expect(settle).toHaveBeenCalledWith("引擎连接中断");

		// 表已清：再来一次关闭不会把同一张卡片写第二遍。
		runDeferredAcpSettles(session, "root", "dispose");
		expect(settle).toHaveBeenCalledTimes(1);
	});

	it("没有活子代理就是普通回合结束：当场结算，并丢掉旧回调", () => {
		const session = host();
		const stale = vi.fn();
		const current = vi.fn();

		settleAcpSubagentsAtTurnEnd(session, "root", ["child-1"], stale);
		settleAcpSubagentsAtTurnEnd(session, "root", [], current);
		expect(current).toHaveBeenCalledTimes(1);

		// 旧连接的回调等的子代理已经没了，不该在下次关闭时被叫醒。
		runDeferredAcpSettles(session, "root", "abort");
		expect(stale).not.toHaveBeenCalled();
	});

	it("重置只清不跑：重放会重建子行，旧回调不能再往旧卡片里写", () => {
		const session = host();
		const settle = vi.fn();

		settleAcpSubagentsAtTurnEnd(session, "root", ["child-1"], settle);
		dropDeferredAcpSettles(session, "root");
		runDeferredAcpSettles(session, "root", "abort");
		expect(settle).not.toHaveBeenCalled();
	});

	it("每个对话各记各的：收一个对话不等于收另一个", () => {
		const session = host();
		const a = vi.fn();
		const b = vi.fn();

		settleAcpSubagentsAtTurnEnd(session, "root-a", ["child-a"], a);
		settleAcpSubagentsAtTurnEnd(session, "root-b", ["child-b"], b);
		runDeferredAcpSettles(session, "root-a", "abort");

		expect(a).toHaveBeenCalledTimes(1);
		expect(b).not.toHaveBeenCalled();
	});
});
