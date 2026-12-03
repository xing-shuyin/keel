import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../../packages/keel/src/kernel/conversation/index.js";
import {
	isRemoteWorkspaceUri,
	resolveWorkspaceSessionDir,
	restoreWorkspaceUriFromSessionDir,
} from "../../packages/keel/src/remote-workspace.js";
import { createPromptRenderExtension } from "../../packages/keel/src/adapters/sdk/prompt-render.js";
import { ClientStateStore } from "../../server/client-state.js";
import { createCoreSettingsAdapter } from "../../server/core-settings-adapter.js";
import {
	createRemoteSdkOperations,
	setGlobalRemoteSshService,
	type RemoteSshService,
} from "../../server/remote-ssh-service.js";
import { createFakeSettingsStore } from "../helpers/fake-settings-store.js";

const openTurnSessionMock = vi.fn();

vi.mock("../../packages/keel/src/adapters/sdk/index.js", () => ({
	openTurnSession: (...args: unknown[]) => openTurnSessionMock(...args),
}));

const { SessionRegistry } = await import("../../packages/keel/src/app/session-registry.js");
const { CoreEngine } = await import("../../packages/keel/src/app/core-engine.js");

const REMOTE_URI = "ssh://dev@198.51.100.20:22/srv/project";

let root: string;
let engines: Array<InstanceType<typeof CoreEngine>> = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "keel-remote-wiring-"));
	engines = [];
	openTurnSessionMock.mockReset();
	openTurnSessionMock.mockImplementation(async () => ({
		session: {
			isStreaming: false,
			sessionFile: undefined,
			messages: [],
			model: { provider: "anthropic", id: "claude" },
			sendUserMessage: vi.fn(async () => {}),
			subscribe: () => () => {},
			dispose: () => {},
		},
		sessionId: "s-remote",
		dispose: () => {},
	}));
});

afterEach(async () => {
	setGlobalRemoteSshService(null);
	for (const engine of engines.splice(0)) await engine.disposeAll();
	rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("远程 SSH 工作区 CoreEngine 接线（#1098）", () => {
	it("SessionRegistry 在远程工作区自动把 ssh:// 映射为本地镜像目录，不再把 raw URI 传给 openTurnSession", async () => {
		const dataDir = join(root, "keel-data");
		const registry = new SessionRegistry({ agentDir: join(root, "agent"), dataDir });
		const conv = new Conversation({
			id: "c-remote",
			clientId: "c-remote-client",
			cwd: REMOTE_URI,
			title: "remote",
			kind: "user",
			createdAt: Date.now(),
		});

		await registry.ensure(conv);

		expect(openTurnSessionMock).toHaveBeenCalledTimes(1);
		const passed = openTurnSessionMock.mock.calls[0]?.[0] as { cwd: string };
		const expectedDir = resolveWorkspaceSessionDir(dataDir, REMOTE_URI);
		expect(passed.cwd).toBe(expectedDir);
		expect(isRemoteWorkspaceUri(passed.cwd)).toBe(false);
		expect(existsSync(join(passed.cwd, ".pi-remote-uri"))).toBe(true);
		expect(restoreWorkspaceUriFromSessionDir(passed.cwd)).toBe(REMOTE_URI);
	});

	it("CoreEngine 打开远程会话时按 conv.meta.cwd 注入远程工具集并排除本地 powershell", async () => {
		const store = createFakeSettingsStore();
		const seenRemoteCwds: string[] = [];
		const engine = new CoreEngine(REMOTE_URI, {
			version: "test",
			attach: true,
			agentDir: join(root, "agent"),
			stateStore: store,
			remoteOpsOf: (cwd: string) => {
				seenRemoteCwds.push(cwd);
				return createRemoteSdkOperations(cwd) ?? undefined;
			},
		} as never);
		engines.push(engine);

		await engine.attach("c-remote-client", () => {});

		expect(openTurnSessionMock).toHaveBeenCalledTimes(1);
		const call = openTurnSessionMock.mock.calls[0]?.[0] as {
			cwd: string;
			tools?: string[];
			customTools?: { name: string }[];
		};
		const expectedSessionDir = resolveWorkspaceSessionDir(store.dataDir, REMOTE_URI);
		expect(call.cwd).toBe(expectedSessionDir);
		expect(seenRemoteCwds).toContain(expectedSessionDir);
		expect(call.tools).not.toContain("powershell");
		const customNames = new Set((call.customTools ?? []).map((t) => t.name));
		for (const required of ["bash", "write", "edit", "read", "ls", "find", "grep"]) {
			expect(customNames.has(required), `远程会话缺少 ${required} 覆盖`).toBe(true);
		}
	});

	it("createRemoteSdkOperations(sessionDir).bash.exec 将命令、超时与输出流转发给 execInWorkspace", async () => {
		const sessionDir = resolveWorkspaceSessionDir(join(root, "keel-data"), REMOTE_URI);
		const execInWorkspace = vi.fn(
			async (
				uri: string,
				command: string,
				opts?: { signal?: AbortSignal; timeoutMs?: number; onData?: (data: Buffer) => void },
			) => {
				opts?.onData?.(Buffer.from(`${uri}:${command}`));
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		);
		setGlobalRemoteSshService({ execInWorkspace } as unknown as RemoteSshService);

		const ops = createRemoteSdkOperations(sessionDir);
		expect(ops).not.toBeNull();
		const chunks: string[] = [];
		const ac = new AbortController();
		const res = await ops!.bash.exec("uname -a", sessionDir, {
			timeout: 30,
			signal: ac.signal,
			onData: (chunk) => chunks.push(chunk.toString("utf8")),
		});

		expect(res).toEqual({ exitCode: 0 });
		expect(execInWorkspace).toHaveBeenCalledWith(REMOTE_URI, "uname -a", {
			signal: ac.signal,
			timeoutMs: 30_000,
			onData: expect.any(Function),
		});
		expect(chunks.join("")).toBe(`${REMOTE_URI}:uname -a`);
	});

	it("非按需加载模式下，远程 SSH 工作区仍触发提示词渲染并注入 REMOTE SSH workspace 说明", () => {
		const dataDir = join(root, "keel-data");
		const store = new ClientStateStore(join(dataDir, "client-state.json"));
		store.saveSettings("c-remote-prompt", { toolLazyLoading: false });
		const sessionDir = resolveWorkspaceSessionDir(dataDir, REMOTE_URI);

		const fakeSession = {
			getActiveToolNames: () => ["bash", "read", "write", "edit"],
			getAllTools: () => [{ name: "bash" }, { name: "read" }, { name: "write" }, { name: "edit" }],
			getToolDefinition: () => undefined,
			resourceLoader: {
				getSkills: () => ({ skills: [] }),
				getAgentsFiles: () => ({ agentsFiles: [] }),
			},
			systemPrompt: "SDK_FALLBACK_PROMPT",
		};
		const frame = createCoreSettingsAdapter({
			clientId: "c-remote-prompt",
			cwd: sessionDir,
			stateStore: store,
			lang: { get: () => "zh", set: () => {} },
			emit: () => {},
			isClosed: () => false,
			getSession: () => fakeSession as never,
			getSessionOf: () => fakeSession as never,
		} as never);

		let handler: ((event: unknown, ctx: { cwd: string; sessionManager: unknown }) => unknown) | undefined;
		const ext = createPromptRenderExtension({
			port: frame.promptRender!,
			clientId: "c-remote-prompt",
			conversationId: "conv-1",
			catalog: () => undefined,
			settings: () => store.getSettings("c-remote-prompt"),
		});
		const factory = typeof ext === "function" ? ext : ext.factory;
		factory({
			on: (_name: string, fn: typeof handler) => {
				handler = fn;
			},
			getAllTools: () => [{ name: "bash" }, { name: "read" }],
			getActiveTools: () => ["bash", "read"],
		} as never);

		const out = handler?.({}, { cwd: sessionDir, sessionManager: {} }) as { systemPrompt?: string } | undefined;
		expect(out?.systemPrompt).toContain("You are operating inside a REMOTE SSH workspace");
		expect(out?.systemPrompt).toContain("/srv/project (remote SSH: ssh://dev@198.51.100.20:22/srv/project)");
	});
});
