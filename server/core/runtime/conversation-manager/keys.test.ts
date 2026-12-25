import { describe, expect, it } from "vitest";
import { AliasIndex, keyStringOf, normalizeAlias } from "./keys.js";
import type { SessionKey } from "../../../../shared/session.js";

const pi = (id: string): SessionKey => ({ engine: "pi", id });

describe("AliasIndex", () => {
	it("keyStringOf 区分 engine 与 id 大小写", () => {
		expect(keyStringOf(pi("A"))).toBe("pi:A");
		expect(keyStringOf({ engine: "claude", id: "A" })).toBe("claude:A");
	});

	it("normalizeAlias 归一路径斜杠与大小写，非路径 id 保持大小写", () => {
		expect(normalizeAlias("  C:\\Foo\\a.jsonl\\  ")).toBe(normalizeAlias("c:/foo/a.jsonl"));
		expect(normalizeAlias("sess-10")).toBe("sess-10");
		expect(normalizeAlias("Sess-10")).toBe("Sess-10");
	});

	it("路径大小写与斜杠归一后可互查，反斜杠尾斜杠幂等", () => {
		const idx = new AliasIndex();
		const k = pi("uuid-1");
		idx.register(k, ["C:\\a\\b.jsonl"]);
		expect(idx.resolve({ alias: "c:/a/b.jsonl" })).toEqual(k);
		expect(idx.resolve({ alias: "C:\\A\\B.JSONL\\" })).toEqual(k);
	});

	it("非路径 id 大小写敏感，sess-10 与 sess-100 绝不子串误匹配", () => {
		const idx = new AliasIndex();
		idx.register(pi("sess-10"), ["c-10"]);
		idx.register(pi("sess-100"), ["c-100"]);
		expect(idx.resolve({ alias: "sess-10" })).toEqual(pi("sess-10"));
		expect(idx.resolve({ alias: "sess-100" })).toEqual(pi("sess-100"));
		expect(idx.resolve({ alias: "sess-1" })).toBeUndefined();
		expect(idx.resolve({ alias: "c-1" })).toBeUndefined();
		expect(idx.resolve({ alias: "sess" })).toBeUndefined();
		expect(idx.resolve({ alias: "SESS-10" })).toBeUndefined();
	});

	it("同一 alias 重复注册幂等，绑定到不同 key 时最新覆盖", () => {
		const idx = new AliasIndex();
		const k1 = pi("k1");
		const k2 = pi("k2");
		idx.register(k1, ["c-1", "c-1"]);
		expect(idx.resolve({ alias: "c-1" })).toEqual(k1);
		idx.register(k2, ["c-1"]);
		expect(idx.resolve({ alias: "c-1" })).toEqual(k2);
		// 覆盖后注销旧 key 不应误删新 key 的别名
		idx.unregisterKey(k1);
		expect(idx.resolve({ alias: "c-1" })).toEqual(k2);
	});

	it("unregisterKey 清理 key.id 与全部别名", () => {
		const idx = new AliasIndex();
		const k: SessionKey = { engine: "claude", id: "conv-1" };
		idx.register(k, ["c-7", "driver-sess-99", undefined]);
		expect(idx.resolve({ alias: "driver-sess-99" })).toEqual(k);
		idx.unregisterKey(k);
		expect(idx.resolve({ alias: "driver-sess-99" })).toBeUndefined();
		expect(idx.resolve({ alias: "c-7" })).toBeUndefined();
		expect(idx.resolve({ alias: "conv-1" })).toBeUndefined();
	});

	it("resolve(key) 优先返回已注册 canonical，首次见到的合法 key 原样返回", () => {
		const idx = new AliasIndex();
		idx.register(pi("uuid-real"), ["c-3"]);
		expect(idx.resolve({ key: pi("uuid-real") })).toEqual(pi("uuid-real"));
		expect(idx.resolve({ key: { engine: "pi", id: "c-3" } })).toEqual(pi("uuid-real"));
		const fresh = pi("never-seen");
		expect(idx.resolve({ key: fresh })).toEqual(fresh);
		expect(idx.resolve({})).toBeUndefined();
	});
});
