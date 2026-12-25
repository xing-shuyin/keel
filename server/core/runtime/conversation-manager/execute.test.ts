import { describe, expect, it, vi } from "vitest";
import type { OpenSessionCommand, SessionKey } from "../../../../shared/session.js";
import { createConversationBridge, type ConversationBridgePorts } from "./execute.js";

function makePorts(overrides: Partial<ConversationBridgePorts> = {}) {
	const cs = {
		switchConversation: vi.fn(),
		switchSession: vi.fn(),
		renameConversation: vi.fn(),
		dismissConversation: vi.fn(),
		deleteSession: vi.fn(),
		pinSession: vi.fn(),
	} as unknown as ConversationBridgePorts["cs"];
	const service = {
		openSharedConversation: vi.fn().mockResolvedValue(true),
		closeSharedConversation: vi.fn(),
		takeOverConversation: vi.fn().mockResolvedValue(true),
	} as unknown as ConversationBridgePorts["service"];
	const ports: ConversationBridgePorts = {
		engineId: "pi",
		clientId: "me",
		cs,
		service,
		send: vi.fn(),
		listExternalRunning: () => [
			{
				convId: "c-2",
				sessionId: "uuid-ext-1",
				owner: "holder-client",
				sessionFile: "/data/2026-ext.jsonl",
			},
		],
		findSessionFileById: (sid) => (sid === "uuid-local" ? "/data/local-uuid.jsonl" : undefined),
		findLocalSession: (key: SessionKey) =>
			key.id === "uuid-local"
				? { convId: "c-9", sessionFile: "/data/local-uuid.jsonl" }
				: key.id === "uuid-ext-1"
					? {}
					: undefined,
		...overrides,
	};
	return ports;
}

describe("createConversationBridge（宿主执行桥）", () => {
	it("open_session_command 对本地会话按驻留句柄打开并回 ok", async () => {
		const ports = makePorts();
		const bridge = createConversationBridge(ports);
		const res = await bridge.open({
			type: "open_session_command",
			key: { engine: "pi", id: "uuid-local" },
			requestId: "r1",
		});
		expect(res).toMatchObject({ type: "session_command_result", requestId: "r1", ok: true, mode: "local" });
		expect(ports.cs.switchConversation).toHaveBeenCalledWith("c-9");
	});

	it("elsewhere 行以 sessionId(UUID) 为 key.id 点击时，用持有方局部句柄 c-2 打开共享（P1-1 回归）", async () => {
		const ports = makePorts();
		const bridge = createConversationBridge(ports);
		const res = await bridge.open({
			type: "open_session_command",
			key: { engine: "pi", id: "uuid-ext-1" },
			requestId: "r2",
			hint: { owner: "holder-client", address: "/data/2026-ext.jsonl", conversationId: "uuid-ext-1" },
		});
		expect(res).toMatchObject({ ok: true, mode: "shared", requestId: "r2" });
		expect(ports.service.openSharedConversation).toHaveBeenCalledTimes(1);
		const call = (ports.service.openSharedConversation as ReturnType<typeof vi.fn>).mock.calls[0];
		expect(call[0]).toBe("me");
		expect(call[1]).toBe("holder-client");
		// 传给持有方打开的是其内部会话句柄，而不是本端侧栏行的 UUID key.id
		expect(typeof call[2]).toBe("string");
		expect(call[2]).toBe("c-2");
	});

	it("本地打开命令在打开前关闭其他共享视图附着，shared auto 同样退订旧共享", async () => {
		const ports = makePorts();
		const bridge = createConversationBridge(ports);
		await bridge.open({ type: "open_session_command", key: { engine: "pi", id: "uuid-local" }, requestId: "r3" });
		expect(ports.service.closeSharedConversation).toHaveBeenCalledWith("me");
	});

	it("manage rename 按别名/句柄精确执行，空名拒绝", async () => {
		const ports = makePorts();
		const bridge = createConversationBridge(ports);
		const ok = await bridge.manage({
			type: "session_command",
			key: { engine: "pi", id: "uuid-local" },
			op: "rename",
			name: "  新名字  ",
			requestId: "m1",
		});
		expect(ok).toMatchObject({ ok: true, requestId: "m1" });
		expect(ports.cs.renameConversation).toHaveBeenCalledWith("c-9", "新名字");

		const bad = await bridge.manage({
			type: "session_command",
			key: { engine: "pi", id: "uuid-local" },
			op: "rename",
			name: "   ",
			requestId: "m2",
		});
		expect(bad?.ok).toBe(false);
	});

	it("同名/前缀不同的 SessionKey 不子串误匹配（sess-10 不命中 sess-100）", async () => {
		const ports = makePorts({
			findLocalSession: (key) => (key.id === "sess-100" ? { convId: "c-100" } : undefined),
		});
		const bridge = createConversationBridge(ports);
		const miss: OpenSessionCommand = {
			type: "open_session_command",
			key: { engine: "pi", id: "sess-10" },
			requestId: "r4",
		};
		const res = await bridge.open(miss);
		expect(res.ok).toBe(false);
		expect(ports.cs.switchConversation).not.toHaveBeenCalled();
	});
});
