import { describe, expect, it, vi } from "vitest";
import { createSessionOpener } from "./open.js";
import type { OpenPorts, ResolvedOpenTarget } from "./types.js";
import type { OpenSessionCommand, SessionKey } from "../../../../shared/session.js";

const K: SessionKey = { engine: "pi", id: "s-1" };

function baseTarget(over: Partial<ResolvedOpenTarget> = {}): ResolvedOpenTarget {
	return { key: K, cwd: "D:/p", ownedHere: true, ownedByCurrentClient: false, ...over };
}

function makePorts(target: ResolvedOpenTarget | undefined, over: Partial<OpenPorts> = {}) {
	const ports: OpenPorts = {
		resolveTarget: vi.fn(async () => target),
		closeShared: vi.fn(async () => {}),
		openLocal: vi.fn(async (t: ResolvedOpenTarget) => ({ ok: true, key: t.key })),
		openShared: vi.fn(async () => ({ ok: true })),
		takeover: vi.fn(async () => ({ ok: true })),
		isClosed: () => false,
		...over,
	};
	return ports;
}

const cmd = (over: Record<string, unknown> = {}): OpenSessionCommand => ({
	type: "open_session_command" as const,
	key: K,
	requestId: "req-1",
	...over,
});

describe("createSessionOpener", () => {
	it("目标不存在返回 session_not_found", async () => {
		const opener = createSessionOpener(makePorts(undefined));
		const out = await opener.open(cmd());
		expect(out.result).toMatchObject({ ok: false, code: "session_not_found", requestId: "req-1", key: K });
	});

	it("auto：自己正持有 → 关共享后本地切（即使带 elsewhere）", async () => {
		const ports = makePorts(
			baseTarget({
				ownedByCurrentClient: true,
				elsewhere: { owner: "other", conversationId: "x" },
			}),
		);
		const out = await createSessionOpener(ports).open(cmd());
		expect(out.result).toMatchObject({ ok: true, mode: "local", key: K });
		expect(ports.closeShared).toHaveBeenCalledTimes(1);
		expect(ports.openLocal).toHaveBeenCalledTimes(1);
		expect(ports.openShared).not.toHaveBeenCalled();
	});

	it("auto：被别处持有 → closeShared(exceptKey) 后共享附着（默认非只读）", async () => {
		const ports = makePorts(
			baseTarget({
				ownedHere: false,
				ownedByCurrentClient: false,
				elsewhere: { owner: "device-b", conversationId: "conv-9" },
			}),
		);
		const out = await createSessionOpener(ports).open(cmd());
		expect(out.result).toMatchObject({ ok: true, mode: "shared" });
		expect(ports.closeShared).toHaveBeenCalledWith(K);
		expect(ports.openShared).toHaveBeenCalledWith(expect.objectContaining({ key: K }), undefined);
		expect(ports.openLocal).not.toHaveBeenCalled();
	});

	it("auto：被别处持有但 supportsShared=false → engine_unsupported", async () => {
		const ports = makePorts(
			baseTarget({
				elsewhere: { owner: "device-b", conversationId: "conv-9" },
				supportsShared: false,
			}),
		);
		const out = await createSessionOpener(ports).open(cmd());
		expect(out.result).toMatchObject({ ok: false, code: "engine_unsupported" });
		expect(ports.openShared).not.toHaveBeenCalled();
	});

	it("auto：无 elsewhere → closeShared 后本地切", async () => {
		const ports = makePorts(baseTarget());
		const out = await createSessionOpener(ports).open(cmd());
		expect(out.result).toMatchObject({ ok: true, mode: "local" });
		expect(ports.closeShared).toHaveBeenCalledTimes(1);
		expect(ports.openLocal).toHaveBeenCalledTimes(1);
	});

	it("显式 shared：openShared 失败且目标本端可切时回退一次 openLocal", async () => {
		const ports = makePorts(baseTarget({ ownedHere: true }), {
			openShared: vi.fn(async () => ({ ok: false, code: "busy" as const, error: "lease_held" })),
		});
		const out = await createSessionOpener(ports).open(cmd({ mode: "shared", readOnly: true }));
		expect(out.result).toMatchObject({ ok: true, mode: "local" });
		expect(ports.openLocal).toHaveBeenCalledTimes(1);
	});

	it("显式 shared：明确权限/能力错误不回退，直接透传失败", async () => {
		const ports = makePorts(baseTarget({ ownedHere: true }), {
			openShared: vi.fn(async () => ({ ok: false, code: "forbidden_channel" as const, error: "no" })),
		});
		const out = await createSessionOpener(ports).open(cmd({ mode: "shared" }));
		expect(out.result).toMatchObject({ ok: false, code: "forbidden_channel", mode: "shared" });
		expect(ports.openLocal).not.toHaveBeenCalled();
	});

	it("takeover：渠道会话直接 forbidden_channel，不调 takeover", async () => {
		const ports = makePorts(baseTarget({ channelBound: true }));
		const out = await createSessionOpener(ports).open(cmd({ mode: "takeover" }));
		expect(out.result).toMatchObject({ ok: false, code: "forbidden_channel" });
		expect(ports.takeover).not.toHaveBeenCalled();
	});

	it("takeover：非本端持有 → takeover 成功后 openLocal，mode=takeover", async () => {
		const ports = makePorts(baseTarget());
		const out = await createSessionOpener(ports).open(cmd({ mode: "takeover" }));
		expect(out.result).toMatchObject({ ok: true, mode: "takeover" });
		expect(ports.takeover).toHaveBeenCalledTimes(1);
		expect(ports.openLocal).toHaveBeenCalledTimes(1);
	});

	it("takeover：alreadyOpen 或本端已持有时不重复 takeover", async () => {
		const already = makePorts(baseTarget(), {
			takeover: vi.fn(async () => ({ ok: true, alreadyOpen: true })),
		});
		expect((await createSessionOpener(already).open(cmd({ mode: "takeover" }))).result.mode).toBe("takeover");
		expect(already.openLocal).not.toHaveBeenCalled();

		const mine = makePorts(baseTarget({ ownedByCurrentClient: true }));
		await createSessionOpener(mine).open(cmd({ mode: "takeover" }));
		expect(mine.takeover).not.toHaveBeenCalled();
		expect(mine.openLocal).toHaveBeenCalledTimes(1);
	});

	it("本地切失败透传 code 与 error", async () => {
		const ports = makePorts(baseTarget(), {
			openLocal: vi.fn(async (t: ResolvedOpenTarget) => ({
				ok: false,
				key: t.key,
				code: "session_not_found" as const,
				error: "missing_file",
			})),
		});
		const out = await createSessionOpener(ports).open(cmd());
		expect(out.result).toMatchObject({ ok: false, code: "session_not_found", error: "missing_file" });
	});

	it("isClosed 为 true 时任何路径返回 busy client_closed", async () => {
		const ports = makePorts(baseTarget(), { isClosed: () => true });
		const out = await createSessionOpener(ports).open(cmd({ mode: "takeover" }));
		expect(out.result).toMatchObject({ ok: false, code: "busy", error: "client_closed" });
		expect(ports.takeover).not.toHaveBeenCalled();
	});
});
