import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { TerminalManager } from "../../server/terminals.js";
import type { ServerMessage } from "../../server/protocol.js";

/**
 * 终端的清理面必须是**一条路**（issue: 终端即 scope）。
 *
 * 现状（改之前）：`exit()` / `retireTaskEntry()` / `killAll()` 各自手写一遍「要收掉什么」，
 * 三份清单已经漂了——`killAll()` 不唤醒 `waitForOutput` 的等待者、`exit()` 同样不唤醒、
 * 两条路都没退订 pty 的 `onData`/`onExit`。这里把「一条终端死掉之后不许留任何东西」写成断言：
 * 定时器为 0、watch 收到终态、等待者被唤醒、pty 订阅已退订、重复 kill 幂等。
 */

interface FakePty {
	write: ReturnType<typeof vi.fn>;
	kill: ReturnType<typeof vi.fn>;
	resize: ReturnType<typeof vi.fn>;
	onData: (cb: (data: string) => void) => { dispose: () => void };
	onExit: (cb: (e: { exitCode: number }) => void) => { dispose: () => void };
}

function fakePty(): { pty: FakePty; state: { disposed: number }; emitData: (d: string) => void } {
	const state = {
		disposed: 0,
		data: null as null | ((d: string) => void),
		exit: null as null | ((e: { exitCode: number }) => void),
	};
	const pty: FakePty = {
		write: vi.fn(),
		kill: vi.fn(),
		resize: vi.fn(),
		onData: (cb) => {
			state.data = cb;
			return {
				dispose: () => {
					state.data = null;
					state.disposed += 1;
				},
			};
		},
		onExit: (cb) => {
			state.exit = cb;
			return {
				dispose: () => {
					state.exit = null;
					state.disposed += 1;
				},
			};
		},
	};
	return { pty, state, emitData: (d) => state.data?.(d) };
}

function makeManager() {
	const messages: ServerMessage[] = [];
	const mgr = new TerminalManager((m) => messages.push(m), tmpdir());
	const fake = fakePty();
	// 直接走真实的注册路径（pty 订阅、定时器、watch 都在这里挂上去）。
	(mgr as any).registerPty("t1", fake.pty, tmpdir(), 80, 24, "t1");
	return { mgr, messages, ...fake };
}

describe("终端拆解只有一条路", () => {
	it("kill 之后：定时器归零、watch 收到终态、等待者被唤醒、pty 订阅退订", async () => {
		vi.useFakeTimers();
		try {
			const { mgr, pty, state, emitData } = makeManager();
			// 制造「有待冲洗的输出」+「有 watch」+「有等待者」+「有 idle 计时器」的真实状态。
			emitData("hello");
			const watched = vi.fn();
			mgr.watchOutput("t1", /bye/, watched);
			const waiting = mgr.waitForOutput("t1", 0, 120_000);
			mgr.noteAgentActivity("t1");
			expect(vi.getTimerCount()).toBeGreaterThan(0);

			mgr.kill("t1");

			expect(mgr.list()).toEqual([]);
			expect(vi.getTimerCount()).toBe(0);
			expect(watched).toHaveBeenCalledExactlyOnceWith(null);
			await expect(waiting).resolves.toBeUndefined();
			expect(pty.kill).toHaveBeenCalledTimes(1);
			expect(state.disposed).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("killAll({shutdown}) 之后同样零残留（这条以前会漏唤等待者）", async () => {
		vi.useFakeTimers();
		try {
			const { mgr, state } = makeManager();
			const watched = vi.fn();
			mgr.watchOutput("t1", /bye/, watched);
			const waiting = mgr.waitForOutput("t1", 0, 120_000);

			mgr.killAll({ shutdown: true });

			expect(mgr.list()).toEqual([]);
			expect(vi.getTimerCount()).toBe(0);
			expect(watched).toHaveBeenCalledExactlyOnceWith(null);
			await expect(waiting).resolves.toBeUndefined();
			expect(state.disposed).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("重复 kill 幂等：不会二次杀进程、不会二次发 terminal_exit", async () => {
		vi.useFakeTimers();
		try {
			const { mgr, messages, pty } = makeManager();
			mgr.kill("t1");
			mgr.kill("t1");
			expect(pty.kill).toHaveBeenCalledTimes(1);
			expect(messages.filter((m) => m.type === "terminal_exit")).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

/**
 * 源码级守卫：拆解逻辑不许再长出第二份。
 *
 * 行为守卫只能覆盖「测到的那几条路」；这条盯的是形状——`exit` / `retireTaskEntry` / `killAll`
 * 三个收尾入口**不许**自己再去碰进程、native-cli 清理、idle 表这些资源，资源只能由
 * `scopeFor()` 登记的那份清单回收。以后有人想在收尾里补一句 `entry.pty.kill()`，这里会红。
 */
describe("终端拆解的形状", () => {
	const src = readFileSync(new URL("../../server/terminals.ts", import.meta.url), "utf8");

	function methodBody(signature: string): string {
		const start = src.indexOf(signature);
		expect(start, `找不到方法：${signature}`).toBeGreaterThan(-1);
		const end = src.indexOf("\n\t}\n", start);
		return src.slice(start, end);
	}

	it("scope.dispose 在全文只有一个调用点（就是 teardownEntry）", () => {
		const calls = src
			.split("\n")
			.map((line) => line.trim())
			// 只盯「作用域的收尾」，pty/session 自己的 dispose 不算（它们各有归属）。
			.filter((line) => /(\.scope[!?]?\.dispose\(|scopeFor\([^)]*\)\.dispose\()/.test(line) && !/^[*\/]/.test(line));
		expect(calls).toEqual(["this.scopeFor(entry).dispose(reason);"]);
	});

	it("三个收尾入口都不自己碰资源（只调 teardownEntry / 记账）", () => {
		// `flushPending` 例外：exit() 要先冲干净缓冲再写退出标记，这是输出顺序，不是清理清单。
		for (const signature of ["private exit(", "private retireTaskEntry(", "\tkillAll("]) {
			const body = methodBody(signature);
			for (const forbidden of [
				"this.killNative(entry",
				"this.cleanupNativeCli(entry",
				"disarmIdleWatch(entry",
				"pty.kill(",
				"nativeCliLifetime?.abort()",
			]) {
				expect(body, `${signature} 里不许出现 ${forbidden}`).not.toContain(forbidden);
			}
		}
	});
});
