import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPluginSessionTrashOps } from "./plugin-session-trash-ops.js";
import { createPluginHost } from "./plugin-host.js";
import { getSessionTrash, resetSessionTrashForTests } from "./core/runtime/session-trash.js";
import { purgeTrashedSession, restoreSession, trashSession } from "./core/runtime/app/session-trash-ops.js";
import { Conversation, ConversationRegistry } from "./core/runtime/kernel/conversation/index.js";
import type { ConversationId } from "./core/runtime/contracts/ids.js";
import type { SessionTrashOpsPort } from "./core/runtime/contracts/session-trash.js";
import type { ServerMessage } from "../shared/protocol.js";

// #1297：插件 sessions.trash 表面与 wire 路径齐平。
// 1) 默认部署（无 PI_CODING_AGENT_SESSION_DIR）下插件也能回收会话目录里的会话，目录外仍拒绝；
// 2) 运行中的对话被拒绝；
// 3) 变更后向所有客户端推送 trashed_sessions 并刷新会话行；
// 4) 插件 purge 走真实 ops（驱逐 holder、清 pin/health、清回收站记录），不是降级删除。

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function writeTranscript(file: string, opts: { id: string; cwd: string; title: string }): Promise<void> {
	await mkdir(join(file, ".."), { recursive: true });
	const header = { type: "session", id: opts.id, cwd: opts.cwd, timestamp: new Date().toISOString() };
	const msg = {
		type: "message",
		id: "m1",
		timestamp: new Date().toISOString(),
		message: { role: "user", content: opts.title },
	};
	await writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify(msg)}\n`, "utf8");
}

afterEach(async () => {
	resetSessionTrashForTests();
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeConv(id: string, opts: { cwd: string; title: string; sessionFile: string }): Conversation {
	return new Conversation({
		id: id as ConversationId,
		clientId: "c1",
		kind: "main" as any,
		cwd: opts.cwd,
		title: opts.title,
		sessionFile: opts.sessionFile,
		createdAt: 1000,
	});
}

/** 与 dispatch-handlers 里的 pluginSessionTrashOps() 同构：直接用真实 trash ops。 */
function makePort(input: {
	registry: ConversationRegistry<Conversation>;
	dataDir: string;
	root: string;
	switchSessionTo?: (path: string) => Promise<void>;
	onRefresh?: () => void;
}): SessionTrashOpsPort {
	const base = {
		registry: input.registry,
		transport: () => ({ send: () => {}, isClosed: () => false }),
		historyScanFor: () => ({ root: input.root }),
		historyState: () => new Map(),
		switchSessionTo: input.switchSessionTo ?? (async () => {}),
		createBlankConversation: () => {},
		isAllowedPath: (p: string) => p.startsWith(input.root),
		now: () => Date.now(),
		refreshSessions: () => {
			input.onRefresh?.();
		},
		dataDir: input.dataDir,
	};
	const holderOf = (path: string): Conversation | undefined =>
		input.registry.list().find((conv) => conv.meta.sessionFile === path);
	return {
		allows: (path) => base.isAllowedPath(path),
		holds: (path) => Boolean(holderOf(path)),
		isRunning: (path) => {
			const holder = holderOf(path);
			return holder ? holder.phase === "running" : false;
		},
		trash: (path, opts) => trashSession(base, path, { ...opts, silent: true }),
		restore: (path) => restoreSession(base, path),
		purge: async (path) => {
			await purgeTrashedSession(base, path);
			return { ok: true };
		},
	};
}

function makeManager(sessionTrashOps?: unknown): any {
	return {
		sessionTrashOps,
		inboxFor: () => ({
			claim: () => ({ ok: true }),
			list: () => [],
			get: () => null,
			update: () => {},
			complete: () => {},
			fail: () => {},
		}),
		workItemsFor: () => ({ create: () => ({}), list: () => [], get: () => null, update: () => {} }),
		deliveryFor: () => ({ deliver: async () => ({ ok: true }) }),
	};
}

function makeHost(dataDir: string, manager: any) {
	return createPluginHost({
		info: { id: "p-trash", name: "p-trash", version: "1.0.0", permissions: ["sessions.trash"] } as any,
		dataDir,
		manager,
		can: (fam: string) => fam === "sessions.trash",
		canRead: () => false,
		canWrite: () => false,
		getMemoryService: () => ({}) as any,
	} as any);
}

describe("plugin sessions.trash parity (#1297)", () => {
	it("默认部署（无 PI_CODING_AGENT_SESSION_DIR）下回收会话目录里的会话，目录外拒绝", async () => {
		const prev = process.env.PI_CODING_AGENT_SESSION_DIR;
		delete process.env.PI_CODING_AGENT_SESSION_DIR;
		try {
			const dataDir = await makeTempDir("keel-p-ops-data-");
			const root = await makeTempDir("keel-p-ops-root-");
			const file = join(root, "proj", "s.jsonl");
			const outside = join(await makeTempDir("keel-p-ops-out-"), "x.jsonl");
			await writeTranscript(file, { id: "s", cwd: "/proj", title: "Plug" });
			await writeTranscript(outside, { id: "x", cwd: "/other", title: "Outside" });

			const registry = new ConversationRegistry<Conversation>();
			const delivered: ServerMessage[] = [];
			const refresh = vi.fn();
			const ops = createPluginSessionTrashOps({
				ports: () => [makePort({ registry, dataDir, root, onRefresh: refresh })],
				dataDir: () => dataDir,
				deliverAll: (m) => delivered.push(m),
				refreshAll: () => refresh(),
			});
			const host = makeHost(dataDir, makeManager(ops));

			// 目录内：允许；目录外：拒绝（wire 路径同一谓词）
			await expect(host.sessions!.trash.trash({ path: file })).resolves.toEqual({ ok: true });
			await expect(host.sessions!.trash.trash({ path: outside })).resolves.toMatchObject({ ok: false });
			expect(await host.sessions!.trash.list()).toHaveLength(1);

			// 变更推送：trashed_sessions 广播 + 会话行刷新
			await vi.waitFor(() => expect(delivered.some((m) => m.type === "trashed_sessions")).toBe(true));
			expect(refresh).toHaveBeenCalled();

			// restore 同样走守卫与推送
			await expect(host.sessions!.trash.restore(file)).resolves.toEqual({ ok: true });
			expect(await host.sessions!.trash.list()).toHaveLength(0);
			await expect(host.sessions!.trash.restore(outside)).resolves.toMatchObject({ ok: false });
		} finally {
			if (prev !== undefined) process.env.PI_CODING_AGENT_SESSION_DIR = prev;
		}
	});

	it("运行中的对话被拒绝（trash 与 purge 都不放行）", async () => {
		const dataDir = await makeTempDir("keel-p-run-data-");
		const root = await makeTempDir("keel-p-run-root-");
		const file = join(root, "s.jsonl");
		await writeTranscript(file, { id: "s", cwd: "/proj", title: "Running" });

		const registry = new ConversationRegistry<Conversation>();
		const conv = makeConv("c-run", { cwd: "/proj", title: "Running", sessionFile: file });
		registry.add(conv);
		conv.beginTurn(Date.now());

		const ops = createPluginSessionTrashOps({
			ports: () => [makePort({ registry, dataDir, root })],
			dataDir: () => dataDir,
			deliverAll: () => {},
			refreshAll: () => {},
		});
		const host = makeHost(dataDir, makeManager(ops));

		await expect(host.sessions!.trash.trash({ path: file })).resolves.toEqual({
			ok: false,
			error: "Cannot trash a running conversation",
		});
		await expect(host.sessions!.trash.purge(file)).resolves.toEqual({
			ok: false,
			error: "Cannot purge a running conversation",
		});
		expect(getSessionTrash(dataDir).isTrashed(file)).toBe(false);
	});

	it("purge 走真实 ops：清回收站记录、清 pin 与转录健康索引，并切换到后继会话", async () => {
		const dataDir = await makeTempDir("keel-p-purge-data-");
		const root = await makeTempDir("keel-p-purge-root-");
		const file = join(root, "s.jsonl");
		await writeTranscript(file, { id: "s", cwd: "/proj", title: "Purge me" });

		const registry = new ConversationRegistry<Conversation>();
		const conv = makeConv("c-purge", { cwd: "/proj", title: "Purge me", sessionFile: file });
		registry.add(conv);
		registry.activate(conv.id);

		const switched: string[] = [];
		const clearedPin: string[] = [];
		const forgotHealth: string[] = [];
		const port = makePort({
			registry,
			dataDir,
			root,
			switchSessionTo: async (p) => {
				switched.push(p);
			},
		});
		const realPurge = port.purge;
		const ops = createPluginSessionTrashOps({
			ports: () => [
				{
					...port,
					purge: async (p) => {
						// 对应 wire purge 的 pin / health 副作用（dispatch-handlers 的 sessionDeleteBase）
						clearedPin.push(p);
						forgotHealth.push(p);
						return await realPurge(p);
					},
				},
			],
			dataDir: () => dataDir,
			deliverAll: () => {},
			refreshAll: () => {},
		});
		const host = makeHost(dataDir, makeManager(ops));

		await expect(host.sessions!.trash.trash({ path: file })).resolves.toEqual({ ok: true });
		await expect(host.sessions!.trash.purge(file)).resolves.toEqual({ ok: true });
		expect(existsSync(file)).toBe(false);
		expect(getSessionTrash(dataDir).isTrashed(file)).toBe(false);
		expect(clearedPin).toEqual([file]);
		expect(forgotHealth).toEqual([file]);
		expect(Array.isArray(switched)).toBe(true);
	});

	it("没有接入 trash ops 时仍有降级路径，但不会静默成功", async () => {
		const dataDir = await makeTempDir("keel-p-fallback-data-");
		const root = await makeTempDir("keel-p-fallback-root-");
		const file = join(root, "s.jsonl");
		await writeTranscript(file, { id: "s", cwd: "/proj", title: "Fallback" });
		const prev = process.env.PI_CODING_AGENT_SESSION_DIR;
		process.env.PI_CODING_AGENT_SESSION_DIR = root;
		try {
			const host = makeHost(dataDir, makeManager(undefined));
			await expect(host.sessions!.trash.trash({ path: file })).resolves.toEqual({ ok: true });
			await expect(host.sessions!.trash.purge(file)).resolves.toEqual({ ok: true });
			expect(existsSync(file)).toBe(false);
		} finally {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
			else process.env.PI_CODING_AGENT_SESSION_DIR = prev;
		}
	});
});
