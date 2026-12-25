import { describe, expect, it, vi } from "vitest";
import { createSessionManager } from "./manage.js";
import type { ManagePorts } from "./types.js";
import type { SessionCommand, SessionKey } from "../../../../shared/session.js";

const K: SessionKey = { engine: "pi", id: "k1" };

const cmd = (over: Record<string, unknown> = {}): SessionCommand => ({
	type: "session_command" as const,
	key: K,
	op: "close" as const,
	requestId: "r1",
	...over,
});

describe("createSessionManager", () => {
	it("分派全部 op 并回标准回执", async () => {
		const ports: ManagePorts = {
			close: vi.fn(),
			delete: vi.fn(),
			rename: vi.fn(),
			pin: vi.fn(),
			persist: vi.fn(),
			detach: vi.fn(),
			dismissFinished: vi.fn(),
		};
		const mgr = createSessionManager(ports);
		for (const op of ["close", "delete", "persist", "detach", "dismiss_finished"] as const) {
			expect(await mgr.execute(cmd({ op }))).toEqual({
				type: "session_command_result",
				requestId: "r1",
				ok: true,
				key: K,
			});
		}
		await mgr.execute(cmd({ op: "rename", name: "  新名字  " }));
		expect(ports.rename).toHaveBeenCalledWith(K, "新名字");
		await mgr.execute(cmd({ op: "pin" }));
		expect(ports.pin).toHaveBeenCalledWith(K, true);
		await mgr.execute(cmd({ op: "unpin" }));
		expect(ports.pin).toHaveBeenLastCalledWith(K, false);
		await mgr.execute(cmd({ op: "pin", pinned: false }));
		expect(ports.pin).toHaveBeenLastCalledWith(K, false);
	});

	it("rename 空名拒绝且不调用端口", async () => {
		const ports: ManagePorts = { rename: vi.fn() };
		const out = await createSessionManager(ports).execute(cmd({ op: "rename", name: "   " }));
		expect(out).toMatchObject({ ok: false, requestId: "r1", key: K });
		expect(ports.rename).not.toHaveBeenCalled();
	});

	it("未实现的 op 返回 engine_unsupported", async () => {
		const out = await createSessionManager({}).execute(cmd({ op: "delete" }));
		expect(out).toMatchObject({ ok: false, code: "engine_unsupported" });
	});

	it("失败透传 code，无 requestId 返回 null", async () => {
		const mgr = createSessionManager({
			close: () => ({ ok: false, code: "session_not_found", error: "gone" }),
		});
		expect(await mgr.execute(cmd())).toMatchObject({ ok: false, code: "session_not_found", error: "gone" });
		expect(await mgr.execute(cmd({ requestId: undefined }))).toBeNull();
	});

	it("resolveAlias 解析后传给执行端口与回执", async () => {
		const canonical: SessionKey = { engine: "pi", id: "uuid-1" };
		const close = vi.fn();
		const out = await createSessionManager({
			close,
			resolveAlias: (k) => (k.id === "c-5" ? canonical : k),
		}).execute(cmd({ key: { engine: "pi", id: "c-5" } }));
		expect(close).toHaveBeenCalledWith(canonical);
		expect(out?.key).toEqual(canonical);
	});
});
