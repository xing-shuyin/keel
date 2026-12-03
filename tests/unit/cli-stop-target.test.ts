import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../../bin/keel.mjs", import.meta.url), "utf8");

function functionSource(name: string): string {
	const start = source.indexOf(`function ${name}(`);
	const end = source.indexOf("\n}", start);
	if (start < 0 || end < 0) throw new Error(`Missing CLI function: ${name}`);
	return source.slice(start, end + 2);
}

interface Deps {
	status?: unknown;
	stopAck?: unknown;
	pids?: number[];
	health?: unknown;
	diesAfterStop?: boolean;
	/** 每次 waitUntilStopped 的结果（缺省用 diesAfterStop） */
	waitPlan?: boolean[];
}

function harness({
	status = null,
	stopAck = { ok: true },
	pids = [],
	health = null,
	diesAfterStop = true,
	waitPlan,
}: Deps = {}) {
	const waits = [...(waitPlan ?? [])];
	const nextWait = () => (waits.length ? (waits.shift() as boolean) : diesAfterStop);
	const log = vi.fn();
	const error = vi.fn();
	const killLocalPid = vi.fn();
	const controlCommand = vi.fn(async (_opts: unknown, cmd: string) => (cmd === "status" ? status : stopAck));
	const sandbox = {
		ZH: false,
		process: { pid: 999_999, exitCode: 0 },
		console: { log, error },
		controlCommand,
		killLocalPid,
		resolvedServicePort: () => "8787",
		listeningPidsOnPort: vi.fn(() => pids),
		probeKeelHealth: vi.fn(async () => health),
		waitUntilStopped: vi.fn(async () => nextWait()),
		Number,
	};
	const api = runInNewContext(
		`async ${functionSource("stopRunningInstance")}\n${functionSource("reportStopResult")}\n` +
			`({ stopRunningInstance, reportStopResult })`,
		sandbox,
	) as {
		stopRunningInstance: (opts: unknown) => Promise<{ how: string; pid?: number; pids?: number[] }>;
		reportStopResult: (
			name: string,
			res: { how: string; pid?: number; pids?: number[] },
			options?: { quietNone?: boolean },
		) => boolean;
	};
	return { ...api, log, error, killLocalPid, controlCommand, sandbox };
}

describe("keel stop target", () => {
	it("stops a foreground instance through the control socket, without touching ports", async () => {
		const h = harness({ status: { ok: true, pid: 4242 } });
		const res = await h.stopRunningInstance({});
		expect(res).toMatchObject({ how: "instance", pid: 4242 });
		expect(h.controlCommand).toHaveBeenCalledWith({}, "stop");
		expect(h.sandbox.listeningPidsOnPort).not.toHaveBeenCalled();
	});

	it("falls back to the port holder once /api/health proves it is a keel server", async () => {
		const h = harness({ pids: [777], health: { ok: true, piVersion: "0.129.0" } });
		const res = await h.stopRunningInstance({});
		expect(res).toMatchObject({ how: "port", pid: 777 });
		expect(h.killLocalPid).toHaveBeenCalledWith(777);
	});

	it("never kills a process that does not answer as a keel server", async () => {
		const h = harness({ pids: [777], health: null });
		const res = await h.stopRunningInstance({});
		expect(res.how).toBe("foreign");
		expect(h.killLocalPid).not.toHaveBeenCalled();
		expect(h.reportStopResult("pi-web-ui", res)).toBe(false);
		expect(h.error).not.toHaveBeenCalled();
	});

	it("reports honestly when nothing is running instead of claiming it stopped", async () => {
		const h = harness();
		const res = await h.stopRunningInstance({});
		expect(res.how).toBe("none");
		expect(h.reportStopResult("pi-web-ui", res)).toBe(false);
		const printed = h.log.mock.calls.map((c) => String(c[0])).join("\n");
		expect(printed).toContain("No running pi-web-ui instance");
		expect(printed).not.toContain("Stopped");
	});

	it("reports a failed stop and asks for a non-zero exit code", async () => {
		const h = harness({ pids: [777], health: { ok: true }, diesAfterStop: false });
		const res = await h.stopRunningInstance({});
		expect(res).toMatchObject({ how: "failed", pids: [777] });
		expect(h.reportStopResult("pi-web-ui", res)).toBe(false);
		expect(h.error).toHaveBeenCalled();
	});

	it("stays quiet about a free port when the service itself was already stopped", async () => {
		const h = harness();
		const res = await h.stopRunningInstance({});
		expect(h.reportStopResult("pi-web-ui", res, { quietNone: true })).toBe(false);
		expect(h.log).not.toHaveBeenCalled();
	});

	it("does not wait long on kernels that do not understand stop", async () => {
		const h = harness({
			status: { ok: true, pid: 4242 },
			stopAck: { ok: false },
			pids: [777],
			health: { ok: true },
			waitPlan: [false, true],
		});
		const res = await h.stopRunningInstance({});
		expect(res).toMatchObject({ how: "port", pid: 777 });
		const waits = h.sandbox.waitUntilStopped.mock.calls.map((c: unknown[]) => c[2]);
		expect(waits[0]).toBe(2000);
	});

	it("never reports a successful stop while the instance still answers", async () => {
		// 控制 socket 应答但 15s 内没退出 → 必须继续走端口兜底，而不是直接说「已停止」
		const h = harness({ status: { ok: true, pid: 4242 }, pids: [], health: { ok: true }, diesAfterStop: false });
		const res = await h.stopRunningInstance({});
		expect(res.how).toBe("unresolvable");
		expect(h.reportStopResult("pi-web-ui", res)).toBe(false);
	});
});
