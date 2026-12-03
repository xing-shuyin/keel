import { createConnection, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { controlPath, startControlServer } from "../../server/control-socket.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
	for (const fn of cleanups.splice(0)) {
		try {
			fn();
		} catch {}
	}
});

function request(path: string, payload: unknown, timeoutMs = 3000): Promise<any> {
	return new Promise((resolve, reject) => {
		const sock: Socket = createConnection(path);
		let buf = "";
		const timer = setTimeout(() => {
			sock.destroy();
			reject(new Error("control socket timeout"));
		}, timeoutMs);
		sock.on("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			clearTimeout(timer);
			sock.destroy();
			resolve(JSON.parse(buf.slice(0, nl)));
		});
		sock.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});
}

async function bootControl(onStop?: () => void) {
	const dataDir = mkdtempSync(join(tmpdir(), "keel-control-"));
	cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
	const port = 40000 + Math.floor(Math.random() * 20000);
	const stop = startControlServer({
		service: {
			serviceStatus: () => ({
				pid: process.pid,
				version: "test",
				cwd: dataDir,
				quiesced: false,
				connectedClients: 0,
				activeConversations: 0,
				pendingMessages: 0,
				service: null,
			}),
			quiesce: () => {},
			unquiesce: () => {},
		},
		dataDir,
		port,
		onStop,
	});
	cleanups.push(stop);
	const path = controlPath(dataDir, port);
	// 等 socket 落盘可连（listen 是异步的）
	for (let i = 0; i < 100; i++) {
		try {
			const res = await request(path, { cmd: "status" });
			if (res?.ok) return { path, dataDir };
		} catch {}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("control socket did not come up");
}

describe("control socket stop", () => {
	it("acknowledges stop and then runs the shutdown hook", async () => {
		const onStop = vi.fn();
		const { path } = await bootControl(onStop);
		const res = await request(path, { cmd: "stop" });
		expect(res).toMatchObject({ ok: true, pid: process.pid });
		// 回包已出 = 客户端能读到「已受理」，收场动作随后异步执行
		await vi.waitFor(() => expect(onStop).toHaveBeenCalledOnce());
	});

	it("keeps answering status without a shutdown hook", async () => {
		const { path } = await bootControl();
		expect(await request(path, { cmd: "stop" })).toMatchObject({ ok: true });
		expect(await request(path, { cmd: "status" })).toMatchObject({ ok: true, version: "test" });
	});

	it("rejects unknown commands", async () => {
		const { path } = await bootControl();
		expect(await request(path, { cmd: "selfdestruct" })).toMatchObject({ ok: false });
	});
});
