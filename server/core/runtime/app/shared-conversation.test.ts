import { describe, expect, it, vi } from "vitest";
import { initializeConnection } from "./connection-init.js";
import { SharedViewerRegistry } from "./shared-conversation.js";
import { dispatchSharedConversationMessage } from "./shared-conversation-dispatch.js";

function makeHarness(options: { readOnly?: boolean; phase?: "idle" | "running" } = {}) {
	let messages = [{ id: "m-1", role: "user", content: [{ type: "text", text: "hello" }] }];
	const abort = vi.fn(async () => {});
	const whenIdle = vi.fn(async () => {});
	const submitPromptToConversation = vi.fn(async () => {});
	const setModel = vi.fn(async () => {});
	const setThinking = vi.fn();
	const conv: any = {
		id: "c-1",
		meta: {
			id: "c-1",
			clientId: "plugin:qq:acct",
			title: "QQ 群",
			cwd: "/w",
			sessionFile: "/tmp/11111111-2222-3333-4444-555555555555.jsonl",
		},
		phase: options.phase ?? "idle",
		controller: null as { holder: string } | null,
		claimControl(holder: string) {
			this.controller = { holder };
		},
	};
	const dismissFinishedSubagents = vi.fn(async () => {});
	const handlers = {
		dismissFinishedSubagents,
		submitPromptToConversation,
		setModel,
		setThinking,
		flushSnapshot: vi.fn(),
	};
	const ownerRuntime: any = {
		clientId: "plugin:qq:acct",
		registry: {
			get: (id: string) => (id === conv.id ? conv : undefined),
			list: () => [conv],
			bySessionFile: (file: string) => (file === conv.meta.sessionFile ? conv : undefined),
		},
		snapshotStateFor: (id: string) =>
			id !== conv.id
				? undefined
				: {
						clientId: "plugin:qq:acct",
						cwd: "/w",
						conversationId: conv.id,
						rev: 0,
						messages,
						isStreaming: conv.phase === "running",
						model: null,
						thinkingLevel: "off",
					},
		handlers: () => handlers,
		options: {
			sessions: {
				get: (id: string) =>
					id === conv.id ? { sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", session: { abort } } : undefined,
			},
		},
		publisher: { request: vi.fn(), flush: vi.fn() },
		turns: { whenIdle },
		removeQueuedFor: vi.fn(async () => {}),
	};
	const runtimes = new Map<string, any>([[ownerRuntime.clientId, ownerRuntime]]);
	const viewerFrames: any[] = [];
	const secondFrames: any[] = [];
	const registry = new SharedViewerRegistry();
	const openViewer = (viewerId = "browser-1", frames = viewerFrames, readOnly = options.readOnly ?? false) =>
		registry.open(
			viewerId,
			ownerRuntime.clientId,
			conv.id,
			(msg) => {
				frames.push(msg);
				return true;
			},
			runtimes,
			{ readOnly },
		);
	return {
		conv,
		ownerRuntime,
		dismissFinishedSubagents,
		runtimes,
		registry,
		viewerFrames,
		secondFrames,
		openViewer,
		handlers,
		abort,
		whenIdle,
		setMessages: (next: typeof messages) => {
			messages = next;
		},
	};
}

describe("SharedViewerRegistry：多端共享会话", () => {
	it("附着是可写视图而不是迁移：对话留在宿主 runtime，元数据不变", () => {
		const h = makeHarness();
		expect(h.openViewer()).toBe(true);
		const first = h.viewerFrames[0];
		expect(first.type).toBe("snapshot");
		expect(first.state.conversationId).toBe("c-1");
		expect(first.state.sharedConversation).toMatchObject({
			owner: "plugin:qq:acct",
			conversationId: "c-1",
			readOnly: false,
		});
		expect(h.conv.meta.clientId).toBe("plugin:qq:acct");
		expect(h.ownerRuntime.registry.get("c-1")).toBe(h.conv);
		expect(h.runtimes.has("plugin:qq:acct")).toBe(true);
	});

	it("宿主状态变化时所有观众各自按自己的 rev 收到更新（不要求共享对话是宿主活动对话）", () => {
		const h = makeHarness();
		h.openViewer("browser-1", h.viewerFrames);
		h.openViewer("browser-2", h.secondFrames);
		h.viewerFrames.length = 0;
		h.secondFrames.length = 0;

		h.setMessages([
			{ id: "m-1", role: "user", content: [{ type: "text", text: "hello" }] },
			{ id: "m-2", role: "assistant", content: [{ type: "text", text: "world" }] },
		]);
		h.registry.refreshOwner("plugin:qq:acct", h.runtimes);
		for (const frames of [h.viewerFrames, h.secondFrames]) {
			expect(frames.length).toBeGreaterThan(0);
			const last = frames.at(-1);
			expect(last.type).toBe("snapshot_delta");
			expect(last.conversationId).toBe("c-1");
			expect(last.appended.map((m: any) => m.id)).toEqual(["m-2"]);
			expect(last.rev).toBeGreaterThan(1);
		}
	});

	it("控制权交接：可写升级 + 抢占当前轮，对话所有权不动", async () => {
		const h = makeHarness({ phase: "running" });
		h.openViewer("browser-1", h.viewerFrames, true);
		h.viewerFrames.length = 0;
		h.conv.controller = { holder: "plugin:qq:acct" };
		const ok = await h.registry.handoff("browser-1", "plugin:qq:acct", "c-1", h.runtimes, { preempt: true });
		expect(ok).toBe(true);
		expect(h.abort).toHaveBeenCalledTimes(1);
		expect(h.whenIdle).toHaveBeenCalledWith("c-1");
		expect(h.registry.entry("browser-1")?.readOnly).toBe(false);
		expect(h.conv.meta.clientId).toBe("plugin:qq:acct");
		expect(h.viewerFrames.at(-1)?.state.sharedConversation.readOnly).toBe(false);
	});

	it("同端重复接管自己控制的当前轮：幂等返回 true，不触发 abort（#1264）", async () => {
		const h = makeHarness({ phase: "running" });
		h.openViewer("browser-1", h.viewerFrames, false);
		h.conv.controller = { holder: "browser-1" };
		const ok = await h.registry.handoff("browser-1", "plugin:qq:acct", "c-1", h.runtimes, { preempt: true });
		expect(ok).toBe(true);
		expect(h.abort).not.toHaveBeenCalled();
		expect(h.whenIdle).not.toHaveBeenCalled();
		expect(h.registry.entry("browser-1")?.readOnly).toBe(false);
	});
});

describe("dispatchSharedConversationMessage：观众输入路由回宿主对话", () => {
	it("prompt 走目标对话的提交口：不切宿主活动对话，输入控制权归观众，queue 原样透传", () => {
		const h = makeHarness();
		h.openViewer("browser-1");
		const handled = dispatchSharedConversationMessage(
			{ sharedViewers: h.registry, runtimes: h.runtimes },
			"browser-1",
			{ type: "prompt", text: "继续聊", queue: true, clientId: "p-1", targetConversationId: "c-1" },
		);
		expect(handled).toBe(true);
		expect(h.handlers.submitPromptToConversation).toHaveBeenCalledWith("c-1", {
			text: "继续聊",
			queue: true,
			clientId: "p-1",
			controllerId: "browser-1",
		});
	});

	it("只读观众发送被拒绝并收到提示，不触发宿主提交", () => {
		const h = makeHarness({ readOnly: true });
		h.openViewer("browser-1", h.viewerFrames, true);
		h.viewerFrames.length = 0;
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "prompt",
			text: "nope",
		});
		expect(h.handlers.submitPromptToConversation).not.toHaveBeenCalled();
		expect(h.viewerFrames.at(-1)).toMatchObject({ type: "notice", level: "warning" });
	});

	it("共享视图里的斜杠命令同样交给持有方会话执行（过户只作表面提示）", () => {
		const h = makeHarness();
		h.openViewer("browser-1");
		h.viewerFrames.length = 0;
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "prompt",
			text: "/help",
		});
		expect(h.handlers.submitPromptToConversation).toHaveBeenCalledTimes(1);
		expect(h.viewerFrames.some((frame) => frame.type === "notice")).toBe(false);
	});

	it("共享视图发送 /reload 携带 shared 与 emit 回调，使重载与通知落在目标会话和查看端（#1283）", () => {
		const h = makeHarness();
		h.openViewer("browser-1");
		h.viewerFrames.length = 0;
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "prompt",
			text: "/reload",
		});
		expect(h.handlers.submitPromptToConversation).toHaveBeenCalledTimes(1);
		const [, req] = h.handlers.submitPromptToConversation.mock.calls[0] as unknown as [
			string,
			{ text: string; shared?: boolean; emit?: (f: unknown) => void },
		];
		expect(req.text).toBe("/reload");
		expect(req.shared).toBe(true);
		expect(typeof req.emit).toBe("function");
		req.emit?.({ type: "notice", level: "info", text: "已重新加载" });
		expect(h.viewerFrames.at(-1)).toMatchObject({ type: "notice", level: "info", text: "已重新加载" });
	});

	it("共享视图发送 plan_step_delete 等任务看板操作时路由到宿主共享会话并回推 plan_updated（#1284）", () => {
		const h = makeHarness();
		const deletePlanStep = vi.fn();
		const updatePlanStep = vi.fn();
		(h.handlers as any).deletePlanStep = deletePlanStep;
		(h.handlers as any).updatePlanStep = updatePlanStep;
		h.openViewer("browser-1");
		h.viewerFrames.length = 0;

		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "plan_step_delete",
			stepId: "last",
			conversationId: "c-1",
		});
		expect(deletePlanStep).toHaveBeenCalledWith("last", "c-1");
		expect(
			h.viewerFrames.some(
				(f) => f.type === "plan_updated" && (f as { conversationId?: string }).conversationId === "c-1",
			),
		).toBe(true);

		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "plan_step_update",
			stepId: "one",
			patch: { status: "done" },
			conversationId: "other-conv",
		});
		expect(updatePlanStep).not.toHaveBeenCalled();
		expect(h.viewerFrames.at(-1)).toMatchObject({ type: "notice", level: "warning" });
	});

	it("set_model / set_thinking 改成目标对话级（不写宿主项目记忆）", () => {
		const h = makeHarness();
		h.openViewer("browser-1");
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "set_model",
			modelId: "openai/gpt-5",
		});
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "set_thinking",
			level: "high",
		});
		expect(h.handlers.setModel).toHaveBeenCalledWith("openai/gpt-5", {
			conversationId: "c-1",
			remember: false,
		});
		expect(h.handlers.setThinking).toHaveBeenCalledWith("high", "c-1");
	});

	it("abort 直接中止宿主对话的活跃会话；queue_remove 走目标对话队列", () => {
		const h = makeHarness({ phase: "running" });
		h.openViewer("browser-1");
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "abort",
		});
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "queue_remove",
			kind: "followUp",
			text: "排队消息",
			id: "q-1",
		});
		expect(h.abort).toHaveBeenCalledTimes(1);
		expect(h.ownerRuntime.removeQueuedFor).toHaveBeenCalledWith("c-1", "followUp", "排队消息", undefined, "q-1");
	});
});

describe("initializeConnection 的排空包装", () => {
	it.each([false, true])(
		"共享视图的编辑 / 重试带着目标对话 id 到达持有方，排空中拒绝（#1309，quiesced=%s）",
		async (quiesced) => {
			const h = makeHarness();
			const noop = () => {};
			const editMessage = vi.fn(async () => {});
			const retryLast = vi.fn(async () => {});
			Object.assign(h.handlers, { editMessage, retryLast, prompt: noop, newChat: noop, pushSettings: noop });
			h.ownerRuntime.registry.activeConv = () => ({ id: "other" });
			Object.assign(h.ownerRuntime, { optionalFrames: noop, pushConversations: noop, pushQuestionQueue: noop });
			await initializeConnection({
				runtime: h.ownerRuntime,
				stateStore: { getGoalPrefs: noop, getSettingsSnapshot: () => ({}) },
				faces: {},
				emit: noop,
				isQuiesced: () => quiesced,
			} as never);
			h.openViewer("browser-1");
			const deps = { sharedViewers: h.registry, runtimes: h.runtimes };
			dispatchSharedConversationMessage(deps, "browser-1", { type: "edit_message", messageId: "m-1", text: "改" });
			dispatchSharedConversationMessage(deps, "browser-1", { type: "retry_last" });
			expect(editMessage.mock.calls).toEqual(quiesced ? [] : [["m-1", "改", undefined, "c-1"]]);
			expect(retryLast.mock.calls).toEqual(quiesced ? [] : [["c-1"]]);
		},
	);
});

describe("Conversation 输入控制权租约", () => {
	it("beginTurn 后 claimControl 生效，endTurn 自动释放（同一时刻只有一个输入控制端）", async () => {
		const { Conversation } = await import("../kernel/conversation/conversation.js");
		const conv = new Conversation({
			id: "c-1",
			clientId: "plugin:qq:acct",
			cwd: "/w",
			kind: "user",
			createdAt: 1,
		});
		conv.beginTurn(100);
		conv.claimControl("browser-1", 101);
		expect(conv.controller).toEqual({ holder: "browser-1", since: 101 });
		conv.claimControl("plugin:qq:acct", 102);
		expect(conv.controller?.holder).toBe("plugin:qq:acct");
		conv.endTurn(200);
		expect(conv.controller).toBeNull();
	});
});

describe("dispatchSharedConversationMessage：dismiss_finished_subagents 范围与权限", () => {
	it("可写共享查看者传 sessionId / 文件 UUID 都解析到当前共享 conv 并交给持有方清理（不要求 controller.holder）", () => {
		const h = makeHarness();
		h.openViewer("browser-1", h.viewerFrames, false);
		expect(h.conv.controller).toBe(null);
		for (const parentId of ["c-1", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "11111111-2222-3333-4444-555555555555"]) {
			dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
				type: "dismiss_finished_subagents",
				parentId,
			});
		}
		expect(h.dismissFinishedSubagents).toHaveBeenCalledTimes(3);
		expect(h.dismissFinishedSubagents).toHaveBeenLastCalledWith("c-1");
	});

	it("parentId 不匹配当前共享会话时拒绝且不执行清理（绝不全局回退）", () => {
		const h = makeHarness();
		h.openViewer("browser-1", h.viewerFrames, false);
		h.viewerFrames.length = 0;
		for (const parentId of ["other-conv", "99999999-2222-3333-4444-555555555555", ""]) {
			dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
				type: "dismiss_finished_subagents",
				parentId,
			});
		}
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "dismiss_finished_subagents",
		});
		expect(h.dismissFinishedSubagents).not.toHaveBeenCalled();
		expect(h.viewerFrames.filter((f) => f.type === "notice" && f.level === "warning")).toHaveLength(4);
	});

	it("只读共享查看者传正确 parentId 也被拒绝", () => {
		const h = makeHarness({ readOnly: true });
		h.openViewer("browser-1", h.viewerFrames, true);
		h.viewerFrames.length = 0;
		dispatchSharedConversationMessage({ sharedViewers: h.registry, runtimes: h.runtimes }, "browser-1", {
			type: "dismiss_finished_subagents",
			parentId: "c-1",
		});
		expect(h.dismissFinishedSubagents).not.toHaveBeenCalled();
		expect(h.viewerFrames.at(-1)).toMatchObject({
			type: "notice",
			level: "warning",
			text: expect.stringContaining("只读"),
		});
	});
});

describe("共享快照投影", () => {
	it("同一次宿主刷新只投影一次，各端权限和版本独立，下次刷新重新投影", () => {
		const h = makeHarness();
		h.openViewer("a", h.viewerFrames, true);
		h.openViewer("b", h.secondFrames, false);
		h.registry.refreshViewer("a", h.runtimes, { force: true });
		const build = vi.spyOn(h.ownerRuntime, "snapshotStateFor");
		h.registry.refreshOwner(h.ownerRuntime.clientId, h.runtimes, { force: true });
		expect(build).toHaveBeenCalledTimes(1);
		expect(h.viewerFrames.at(-1).state).toMatchObject({ rev: 3, sharedConversation: { readOnly: true } });
		expect(h.secondFrames.at(-1).state).toMatchObject({ rev: 2, sharedConversation: { readOnly: false } });
		h.registry.refreshOwner(h.ownerRuntime.clientId, h.runtimes);
		expect(build).toHaveBeenCalledTimes(2);
	});
	it("非活动会话快照只构建目标视图，保留目标工作目录", async () => {
		const { ClientRuntime } = await import("./client-runtime.js");
		const h = makeHarness();
		const project = vi.fn(() => ({
			conversationId: h.conv.id,
			messages: [],
			availableThinkingLevels: [],
			steering: [],
			followUp: [],
			tools: [],
		}));
		const rt = Object.assign(Object.create(ClientRuntime.prototype), {
			options: { env: () => ({}), clientId: "owner" },
			registry: { get: h.ownerRuntime.registry.get, activeConv: () => ({ id: "other" }) },
			conversationView: project,
		});
		expect(rt.snapshotStateFor(h.conv.id)).toMatchObject({ cwd: h.conv.meta.cwd, conversationId: h.conv.id });
		expect(project).toHaveBeenCalledTimes(1);
		expect(project).toHaveBeenCalledWith(h.conv);
	});
});
