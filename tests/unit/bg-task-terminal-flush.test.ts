import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * 日志流把「落盘」拖慢 50ms：真实 `WriteStream` 的 open/write 本来就是异步的，只是通常快到看不出来。
 * 快任务（`echo bg-ok`）上真的会出现「状态已经终态、日志还在写缓冲里」的窗口——此前
 * `bg-tasks-registry` 的单测就偶发读到 `bytesWritten=0` / 空尾部。这里把窗口拉到必现，
 * 用来钉住不变量：**终态 ⇒ 日志已落盘**。
 */
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		createWriteStream: (path: Parameters<typeof actual.createWriteStream>[0], opts?: { flags?: string }) => {
			const real = actual.createWriteStream(path, opts);
			const queue: string[] = [];
			const fake = {
				writableEnded: false,
				destroyed: false,
				on: () => fake,
				once: () => fake,
				write: (text: string) => {
					queue.push(text);
					return true;
				},
				end: (callback?: () => void) => {
					fake.writableEnded = true;
					setTimeout(() => {
						for (const text of queue) real.write(text);
						real.end(() => callback?.());
					}, 50);
					return fake;
				},
			};
			return fake as unknown as ReturnType<typeof actual.createWriteStream>;
		},
	};
});

const { BgTaskRegistry } = await import("../../server/bg-tasks/registry.js");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitTerminal(registry: InstanceType<typeof BgTaskRegistry>, id: string): Promise<void> {
	const deadline = Date.now() + 20000;
	// 只等「状态」变终态，不额外等落盘：不变量要求这一刻日志就已经在盘上了。
	while (registry.get(id)?.status === "running" && Date.now() < deadline) await sleep(1);
}

describe("后台任务终态与日志落盘（issue #1104）", () => {
	it("状态变终态的那一刻，bytesWritten 与尾部输出已经是全量", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bg-flush-"));
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: "echo bg-ok", cwd: dir });
			await waitTerminal(registry, started.id);
			const snapshot = registry.get(started.id)!;
			expect(snapshot.status).toBe("completed");
			// 落盘前读文件只能读到 0 / 半截：终态快照里的字节数必须等于此刻盘上的真实大小。
			expect(snapshot.bytesWritten).toBe(statSync(snapshot.outputPath).size);
			expect(readFileSync(snapshot.outputPath, "utf8")).toContain("[bg-task] completed");
			expect(registry.tail(started.id)).toContain("bg-ok");
		} finally {
			await registry.dispose();
		}
	});

	it("onTerminal 拿到的尾部输出不是空的（通知卡片靠它）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bg-flush-"));
		const tails: string[] = [];
		const registry = new BgTaskRegistry({
			dir: () => dir,
			onTerminal: (_task, tail) => void tails.push(tail),
		});
		try {
			const started = registry.start({ command: "echo bg-ok", cwd: dir });
			await waitTerminal(registry, started.id);
			const deadline = Date.now() + 20000;
			while (tails.length === 0 && Date.now() < deadline) await sleep(1);
			expect(tails).toHaveLength(1);
			expect(tails[0]).toContain("bg-ok");
		} finally {
			await registry.dispose();
		}
	});
});
