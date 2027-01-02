import { describe, expect, it } from "vitest";
import { detectFreshCompactionId, isPrependedUpdate } from "./compaction-freshness";

const msg = (id: string, role = "assistant") => ({ id, role });

describe("compaction-freshness (#1306)", () => {
	it("尾部新出现的压缩摘要是刚发生的压缩", () => {
		const messages = [msg("m1"), msg("m2", "user"), msg("c1", "compactionSummary"), msg("m3")];
		expect(detectFreshCompactionId({ seen: new Set(["m1", "m2"]), messages, prepended: false })).toBe("c1");
	});

	it("往前补历史带来的旧压缩摘要不跳转", () => {
		// 旧摘要插到了最前面：既不是尾部，也标记成 prepended
		const messages = [msg("c0", "compactionSummary"), msg("m1"), msg("m2"), msg("m3")];
		expect(detectFreshCompactionId({ seen: new Set(["m1"]), messages, prepended: true })).toBeNull();
		// 即使没标记 prepended，位置在尾部窗口之外也不算新压缩
		expect(detectFreshCompactionId({ seen: new Set(["m1"]), messages, prepended: false })).toBeNull();
	});

	it("已经见过的压缩摘要不会再触发", () => {
		const messages = [msg("m1"), msg("c1", "compactionSummary")];
		expect(detectFreshCompactionId({ seen: new Set(["m1", "c1"]), messages, prepended: false })).toBeNull();
	});

	it("首条消息 id 变了才算补了历史", () => {
		expect(isPrependedUpdate("m5", [msg("m1"), msg("m5")])).toBe(true);
		expect(isPrependedUpdate("m5", [msg("m5"), msg("m6")])).toBe(false);
		expect(isPrependedUpdate(undefined, [msg("m1")])).toBe(false);
	});
});
