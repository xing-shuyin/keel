import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountPluginClientPorts } from "./modules/plugin-client-ports/index.js";
import { CoreEngine } from "./core/runtime/app/core-engine.js";
import { aggregateSessionTrashPorts } from "./core/runtime/app/session-trash-port-aggregate.js";
import { purgeTrashedSession, restoreSession, trashSession } from "./core/runtime/app/session-trash-ops.js";
import { getSessionTrash, resetSessionTrashForTests } from "./core/runtime/session-trash.js";
import { Conversation, ConversationRegistry } from "./core/runtime/kernel/conversation/index.js";
import type { ConversationId } from "./core/runtime/contracts/ids.js";
import type { SessionTrashOpsPort } from "./core/runtime/contracts/session-trash.js";
import type { ServerMessage } from "../shared/protocol.js";

/**
 * #1297 接线回归：插件宿主的 `manager.sessionTrashOps` 必须真的被装上。
 *
 * 上一版只有「用假端口测 plugin-host」的用例——它能绿，但真正的装配链
 * （`mountPluginClientPorts` → `createPluginSessionTrashOps` → 引擎的 `pluginSessionTrashOps()`）
 * 断掉也照样绿。这里直接调装配入口，钉住三件事：
 * 1. `sessionTrashOps` 确实挂在管理器上；
 * 2. 同一个引擎下多个客户端运行时的端口会聚合（守卫/在跑取并集，写操作交给持有者）；
 * 3. `onChanged` 真的广播 `trashed_sessions` 并刷新会话行。
 */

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

/** 与 dispatch-handlers 里的 pluginSessionTrashOps() 同构。 */
function makePort(input: {
	registry: ConversationRegistry<Conversation>;
	dataDir: string;
	root: string;
	refreshed?: () => void;
}): SessionTrashOpsPort {
	const base = {
		registry: input.registry,
		transport: () => ({ send: () => {}, isClosed: () => false }),
		historyScanFor: () => ({ root: input.root }),
		historyState: () => new Map(),
		switchSessionTo: async () => {},
		createBlankConversation: () => {},
		isAllowedPath: (p: string) => p.startsWith(input.root),
		now: () => Date.now(),
		refreshSessions: () => {
			input.refreshed?.();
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

describe("#1297 插件回收站接线", () => {
	it("mountPluginClientPorts 真的把 sessionTrashOps 装到管理器上，并广播变更", async () => {
		const dataDir = await makeTempDir("keel-wire-data-");
		const root = await makeTempDir("keel-wire-root-");
		const file = join(root, "proj", "s.jsonl");
		await writeTranscript(file, { id: "s", cwd: "/proj", title: "Wired" });

		const registry = new ConversationRegistry<Conversation>();
		const refresh = vi.fn();
		const port = makePort({ registry, dataDir, root, refreshed: refresh });
		const delivered: ServerMessage[] = [];

		// 假的引擎服务：只提供插件回收站要用的两个成员
		const engine = {
			pluginSessionTrashOps: () => port,
			refreshSessions: async () => {
				refresh();
			},
		} as never;

		// 假的管理器：`managerHost()` 是 PluginManager 上的私有方法，运行时确实存在（同文件其它端口也这么用）
		const host = {
			senders: new Set([{ send: (m: ServerMessage) => void delivered.push(m), cid: () => "c1" }]),
		};
		const pm: Record<string, unknown> = {
			managerHost: () => host,
			pushToAll: async () => {},
			provideService: () => {},
			notifyAll: () => {},
			broadcast: () => {},
		};

		mountPluginClientPorts({
			pluginMgr: pm as never,
			getPiServiceInstance: () => engine,
			activeEngines: () => [engine],
			ensureEngine: () => engine,
			acpEnginePool: { entries: () => [] } as never,
			resolveClientEngine: () => "pi",
			getService: () => engine,
			deviceCenter: { workItems: async () => ({}) } as never,
			stateStore: { getPresets: () => [], getSettings: () => ({}), dataDir } as never,
			skillCatalogFor: () => [],
		});

		const ops = pm.sessionTrashOps as {
			allows(path: string): boolean;
			isRunning(path: string): boolean;
			trash(path: string, opts?: { title?: string }): Promise<{ ok: boolean; error?: string }>;
			restore(path: string): Promise<{ ok: boolean }>;
			purge(path: string): Promise<void>;
			onChanged(): void;
		};
		expect(ops).toBeTruthy();
		expect(ops.allows(file)).toBe(true);
		expect(ops.allows("/etc/passwd")).toBe(false);

		await expect(ops.trash(file, { title: "Wired" })).resolves.toEqual({ ok: true });
		expect(getSessionTrash(dataDir).isTrashed(file)).toBe(true);

		ops.onChanged();
		await vi.waitFor(() => expect(delivered.some((m) => m.type === "trashed_sessions")).toBe(true));
		expect(refresh).toHaveBeenCalled();

		await expect(ops.restore(file)).resolves.toEqual({ ok: true });
		await expect(ops.trash(file)).resolves.toEqual({ ok: true });
		await ops.purge(file);
		expect(existsSync(file)).toBe(false);
		expect(getSessionTrash(dataDir).isTrashed(file)).toBe(false);
	});

	it("同一引擎下多个客户端运行时聚合：守卫/在跑取并集，写操作交给持有者", async () => {
		const dataDir = await makeTempDir("keel-wire-agg-");
		const root = await makeTempDir("keel-wire-agg-root-");
		const file = join(root, "s.jsonl");
		await writeTranscript(file, { id: "s", cwd: "/proj", title: "Held elsewhere" });

		const empty = new ConversationRegistry<Conversation>();
		const holding = new ConversationRegistry<Conversation>();
		const conv = makeConv("c-hold", { cwd: "/proj", title: "Held elsewhere", sessionFile: file });
		holding.add(conv);
		conv.beginTurn(Date.now());

		const a = makePort({ registry: empty, dataDir, root });
		const b = makePort({ registry: holding, dataDir, root });
		const merged = aggregateSessionTrashPorts([a, b])!;

		expect(merged.holds(file)).toBe(true);
		// 在 A 里没人持有这个会话、B 里它正在跑 —— 并集之后必须判成「在跑」
		expect(a.isRunning(file)).toBe(false);
		expect(merged.isRunning(file)).toBe(true);
		// 写操作交给持有者（B）：A 没有这个会话，交给它只会空转
		await expect(merged.trash(file)).resolves.toMatchObject({ ok: false, error: "running" });
	});

	it("没有任何运行时端口时（只读 ACP 引擎部署）守卫仍按会话目录判定，而不是恒拒", async () => {
		const dataDir = await makeTempDir("keel-wire-noport-");
		const sessionsRoot = await makeTempDir("keel-wire-noport-sess-");
		const file = join(sessionsRoot, "proj", "s.jsonl");
		await writeTranscript(file, { id: "s", cwd: "/proj", title: "No port" });
		const prev = process.env.PI_CODING_AGENT_SESSION_DIR;
		process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRoot;
		try {
			const pm: Record<string, unknown> = {
				managerHost: () => ({ senders: new Set() }),
				pushToAll: async () => {},
				provideService: () => {},
				notifyAll: () => {},
				broadcast: () => {},
			};
			const engine = { pluginSessionTrashOps: () => undefined } as never;
			mountPluginClientPorts({
				pluginMgr: pm as never,
				getPiServiceInstance: () => engine,
				activeEngines: () => [engine],
				ensureEngine: () => engine,
				acpEnginePool: { entries: () => [] } as never,
				resolveClientEngine: () => "pi",
				getService: () => engine,
				deviceCenter: { workItems: async () => ({}) } as never,
				stateStore: { getPresets: () => [], getSettings: () => ({}), dataDir } as never,
				skillCatalogFor: () => [],
			});
			const ops = pm.sessionTrashOps as { allows(path: string): boolean; isRunning(path: string): boolean };
			expect(ops.allows(file)).toBe(true);
			expect(ops.allows("/etc/passwd")).toBe(false);
			expect(ops.isRunning(file)).toBe(false);
		} finally {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
			else process.env.PI_CODING_AGENT_SESSION_DIR = prev;
		}
	});

	it("没有端口时不报错（未接线的降级路径仍由 plugin-host 兜底）", () => {
		expect(aggregateSessionTrashPorts([])).toBeUndefined();
	});

	it("真 CoreEngine 自己就把本引擎的多个运行时聚合出来，并刷新所有客户端会话行", async () => {
		const dataDir = await makeTempDir("keel-wire-core-");
		const root = await makeTempDir("keel-wire-core-root-");
		const file = join(root, "s.jsonl");
		await writeTranscript(file, { id: "s", cwd: "/proj", title: "Core" });

		const engine = new CoreEngine(join(root, "work"), {
			version: "test",
			stateStore: {
				dataDir,
				agentDir: root,
				getWorkspaceRoots: () => [],
				get: () => undefined,
				remember: () => {},
				saveProjectModel: () => {},
				getSettingsSnapshot: () => ({}),
				recentProjects: () => [],
				removedProjects: () => [],
				mergeDiscoveredProjects: () => {},
			} as never,
		} as never);

		const emptyRegistry = new ConversationRegistry<Conversation>();
		const holdingRegistry = new ConversationRegistry<Conversation>();
		const conv = makeConv("c-core", { cwd: "/proj", title: "Core", sessionFile: file });
		holdingRegistry.add(conv);
		conv.beginTurn(Date.now());

		const refreshedA = vi.fn();
		const refreshedB = vi.fn();
		const handlersA = {
			pluginSessionTrashOps: () => makePort({ registry: emptyRegistry, dataDir, root }),
			refreshSessions: async () => {
				refreshedA();
			},
		};
		const handlersB = {
			pluginSessionTrashOps: () => makePort({ registry: holdingRegistry, dataDir, root }),
			refreshSessions: async () => {
				refreshedB();
			},
		};
		// 直接塞两个客户端运行时（attach 会拉起整条装配链，这里只验聚合本身）
		(engine as unknown as { runtimes: Map<string, unknown> }).runtimes = new Map([
			["client-a", { handlers: () => handlersA }],
			["client-b", { handlers: () => handlersB }],
		]);

		const ops = engine.pluginSessionTrashOps?.();
		expect(ops).toBeTruthy();
		// 会话只在 client-b 的运行时里、且正在跑 —— 引擎级聚合必须看得见
		expect(ops!.holds(file)).toBe(true);
		expect(ops!.isRunning(file)).toBe(true);
		expect(ops!.allows(file)).toBe(true);

		await engine.refreshSessions?.();
		expect(refreshedA).toHaveBeenCalledTimes(1);
		expect(refreshedB).toHaveBeenCalledTimes(1);
	});
});
