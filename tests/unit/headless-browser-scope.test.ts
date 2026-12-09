import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
	HeadlessBrowserFallback,
	type HeadlessBrowserDeps,
	type HeadlessSocket,
} from "../../server/headless-browser.js";

/**
 * 无头浏览器兜底的生命周期（服务端 `HeadlessBrowserFallback`）。
 *
 * 两件事一起守：
 * 1. **空闲按活动续期**——以前只在启动时 arm 一次 5 分钟计时器，连续用一个超过 5 分钟的页面会被
 *    空闲关闭从中间掐掉；而且「在飞」的调用没有任何保护，同样会被掐。
 * 2. **收尾只有一条路**——进程、CDP 会话、临时 profile、计时器都挂在 `Scope` 上，`close()` =
 *    `scope.dispose()`，重复调用幂等且零残留；下一次调用再懒建一个新 scope（空闲关掉、下次自动拉起）。
 */

const DEVTOOLS_LINE = "DevTools listening on ws://127.0.0.1:9333/devtools/browser/fake\n";

interface Harness {
	bg: HeadlessBrowserFallback;
	stopCalls: number;
	closedSockets: number;
	userDataDir: () => string;
	hold: { release: (() => void) | null };
}

function harness(): Harness {
	const hold: { release: (() => void) | null } = { release: null };
	let stopCalls = 0;
	let closedSockets = 0;
	let stderrCb: ((chunk: Buffer) => void) | null = null;
	const deps: HeadlessBrowserDeps = {
		spawn: () => {
			const child = {
				killed: false,
				stderr: {
					on: (_ev: string, cb: (chunk: Buffer) => void) => {
						stderrCb = cb;
					},
					off: () => {
						stderrCb = null;
					},
				},
				once: () => {},
				off: () => {},
			};
			queueMicrotask(() => stderrCb?.(Buffer.from(DEVTOOLS_LINE)));
			return {
				child: child as never,
				spec: {} as never,
				stop: async () => {
					stopCalls += 1;
					return true;
				},
			};
		},
		http: async () => ({
			ok: true,
			json: async () => [
				{ id: "t1", type: "page", title: "t", url: "about:blank", webSocketDebuggerUrl: "ws://127.0.0.1:1/x" },
			],
		}),
		socket: (): HeadlessSocket => {
			const messages: ((ev: { data?: unknown }) => void)[] = [];
			return {
				addEventListener: (type, fn) => {
					if (type === "open") queueMicrotask(() => fn({}));
					if (type === "message") messages.push(fn);
				},
				send: (raw: string) => {
					const req = JSON.parse(raw) as { id: number };
					const reply = () => {
						for (const cb of messages) cb({ data: JSON.stringify({ id: req.id, result: { value: null } }) });
					};
					// 留一个「调用可以挂住」的闸门，用来验证在飞期间不会被空闲关闭掐掉。
					if (hold.release === null) hold.release = reply;
					else queueMicrotask(reply);
				},
				close: () => {
					closedSockets += 1;
				},
			};
		},
	};
	const bg = new HeadlessBrowserFallback(deps);
	return {
		bg,
		get stopCalls() {
			return stopCalls;
		},
		get closedSockets() {
			return closedSockets;
		},
		userDataDir: () => (bg as unknown as { userDataDir: string }).userDataDir,
		hold,
	};
}

describe("无头浏览器兜底的生命周期", () => {
	it("空闲按活动续期：用着就不关，停手 5 分钟后才关", async () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			expect((await h.bg.handle({ op: "status" } as never, {})).ok).toBe(true);

			// 4 分钟时再来一次调用：计时器必须续期，而不是沿用启动时刻。
			await vi.advanceTimersByTimeAsync(4 * 60_000);
			expect((await h.bg.handle({ op: "status" } as never, {})).ok).toBe(true);
			await vi.advanceTimersByTimeAsync(4 * 60_000);
			expect(h.stopCalls).toBe(0);

			// 再停手 5 分钟 → 空闲关闭。
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(h.stopCalls).toBe(1);
			expect(vi.getTimerCount()).toBe(0);
			await h.bg.close();
		} finally {
			vi.useRealTimers();
		}
	});

	it("在飞的调用不会被空闲关闭掐掉；结束后才重新开始计时", async () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			// CDP 自己的超时要放得比空闲窗口长，才测得到「在飞期间不关」。
			const pending = h.bg.handle({ op: "eval", args: { code: "1" }, timeoutMs: 20 * 60_000 } as never, {});
			// 让 launch + 建会话跑完，调用挂在 CDP 回包上。
			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(h.stopCalls).toBe(0);

			h.hold.release?.();
			await pending;
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(h.stopCalls).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("close 幂等、零残留，并且下一次调用会重新懒启动（带新 profile 目录）", async () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			await h.bg.handle({ op: "status" } as never, {});
			const firstDir = h.userDataDir();
			expect(firstDir).not.toBe("");

			await h.bg.close();
			await h.bg.close();
			expect(h.stopCalls).toBe(1);
			expect(vi.getTimerCount()).toBe(0);
			expect(h.userDataDir()).toBe("");
			expect(existsSync(firstDir)).toBe(false);

			// 空闲关闭不是「退休」：下一次调用照样按需拉起。
			expect((await h.bg.handle({ op: "status" } as never, {})).ok).toBe(true);
			expect(h.userDataDir()).not.toBe(firstDir);
			await h.bg.close();
		} finally {
			vi.useRealTimers();
		}
	});
});
