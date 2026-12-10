import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: spawnMock,
}));

import {
	AcpAgentDriver,
	AcpConnection,
	AcpRpcError,
	acpElicitationContent,
	buildAcpPromptContent,
	extractAcpToolArgs,
	extractAcpToolName,
	extractAcpToolOutput,
	formatAcpPermissionResponse,
	parseAcpUsage,
	questionsFromAcpElicitation,
	toAcpMcpServers,
	type AcpLaunchSpec,
	type AcpRequestContext,
	type AcpServerRequest,
	type AcpUpdateContext,
} from "../../server/universal/acp/index.js";
import type { AgentCapabilities, AgentEventSink, AgentSubagentSink } from "../../server/universal/driver-base.js";

function makeFakeChild(
	onMessage?: (message: any, child: ReturnType<typeof makeFakeChild>) => unknown | Promise<unknown>,
) {
	// `session/update` carries the session id the adapter opened; track it like the real CLI does.
	let activeSessionId = "sess-1";
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
		messages: [] as any[],
		stop: vi.fn(async () => true),
		emitJson(payload: Record<string, unknown>) {
			child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
		},
		emitUpdate(update: Record<string, unknown>, sessionId = activeSessionId) {
			child.emitJson({ method: "session/update", params: { sessionId, update } });
		},
	});
	child.stdin.on("data", (chunk) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			child.messages.push(message);
			if (onMessage) {
				void Promise.resolve(onMessage(message, child)).then((result) => {
					if (result && typeof result === "object" && typeof (result as any).sessionId === "string") {
						activeSessionId = (result as any).sessionId;
					}
					if (result !== undefined && message.id !== undefined && message.method !== undefined) {
						if (result && typeof result === "object" && "__rpcError" in (result as any)) {
							child.emitJson({ id: message.id, error: (result as any).__rpcError });
						} else {
							child.emitJson({ id: message.id, result });
						}
					}
				});
			}
		}
	});
	return child;
}

function makeSink(overrides: Partial<AgentEventSink> = {}) {
	return {
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolUpdate: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn(),
		onError: vi.fn(),
		onAskUserQuestions: vi.fn(),
		onSessionStarted: vi.fn(),
		...overrides,
	};
}

function makeSubagentSink() {
	return {
		onState: vi.fn(),
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolUpdate: vi.fn(),
		onToolEnd: vi.fn(),
		onMessage: vi.fn(),
		onSubagentSpawned: vi.fn(),
	} satisfies AgentSubagentSink;
}

class TestAcpDriver extends AcpAgentDriver {
	readonly id = "test-acp";
	readonly name = "TestACP";
	readonly capabilities: AgentCapabilities = {
		supportsModelSwitch: false,
		supportsThinkingLevels: false,
		supportsAskUser: true,
		nativeAskUser: true,
		mcpTransport: "http",
		systemPromptChannel: "turn-prefix",
	};
	customUpdates: Array<{ update: Record<string, any>; replaying: boolean }> = [];
	customRequestHandler?: (
		req: AcpServerRequest,
		ctx: AcpRequestContext,
	) => Promise<{ handled: true; result: unknown } | { handled: false }>;
	cancelModeOverride: "request" | "notification" = "request";

	protected override get cancelMode() {
		return this.cancelModeOverride;
	}

	protected override resolveLaunch(_cwd: string): AcpLaunchSpec {
		return { file: "test-acp-bin", args: ["acp", "--stdio"] };
	}

	protected override onCustomUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void {
		this.customUpdates.push({ update, replaying: ctx.replaying });
	}

	protected override async onCustomRequest(request: AcpServerRequest, ctx: AcpRequestContext) {
		if (this.customRequestHandler) return this.customRequestHandler(request, ctx);
		return { handled: false as const };
	}
}

beforeEach(() => {
	spawnMock.mockReset();
});

describe("AcpConnection", () => {
	it("initializes, supports zero-timeout requests, and propagates AcpRpcError with code/data", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "demo" } };
			}
			if (msg.method === "slow/op") {
				return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 40));
			}
			if (msg.method === "fail/op") {
				return { __rpcError: { code: -32602, message: "Bad params", data: { field: "x" } } };
			}
			return undefined;
		});
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
			"Demo ACP",
			() => {},
			async () => ({}),
		);

		const init = await conn.initialize();
		expect(init.protocolVersion).toBe(1);
		expect(conn.initializeResult?.agentInfo?.name).toBe("demo");
		expect(child.messages.some((m) => m.method === "initialized" && m.id === undefined)).toBe(true);

		// timeoutMs = 0 must NOT immediately time out
		const slow = await conn.request("slow/op", {}, 0);
		expect(slow).toEqual({ ok: true });

		await expect(conn.request("fail/op", {})).rejects.toMatchObject({
			name: "AcpRpcError",
			message: "Bad params",
			code: -32602,
			data: { field: "x" },
		});

		await conn.stop();
		expect(conn.isClosed).toBe(true);
	});

	it("rejects mismatched protocolVersion on initialize", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 99 };
			return undefined;
		});
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		await expect(conn.initialize()).rejects.toThrow("Unsupported Demo ACP protocol version: 99");
		await conn.stop();
	});

	it("includes stderr in closeError when child exits unexpectedly", async () => {
		const child = makeFakeChild();
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		const pending = conn.request("session/new", {});
		child.stderr.write("fatal: auth token missing\n");
		child.emit("close", 1);
		await expect(pending).rejects.toThrow("Demo ACP exited before completion (1): fatal: auth token missing");
		expect(conn.closeError?.message).toContain("fatal: auth token missing");
	});

	it("supports notification mode for session/cancel without waiting for a response", async () => {
		const child = makeFakeChild();
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		await conn.cancel("sess-42", "notification");
		expect(child.messages).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-42" } }]);
		await conn.stop();
	});
});

describe("ACP protocol helpers", () => {
	it("converts enabled MCP servers to ACP format", () => {
		const list = toAcpMcpServers({
			pi_host: { type: "http", url: "http://127.0.0.1:9999/mcp", headers: { Authorization: "Bearer tok" } },
			local_fs: { command: "npx", args: ["-y", "mcp-fs"], env: { ROOT: "/tmp" } },
		});
		expect(list).toEqual([
			{
				name: "pi_host",
				type: "http",
				url: "http://127.0.0.1:9999/mcp",
				headers: [{ name: "Authorization", value: "Bearer tok" }],
			},
			{
				name: "local_fs",
				command: "npx",
				args: ["-y", "mcp-fs"],
				env: [{ name: "ROOT", value: "/tmp" }],
			},
		]);
	});

	it("builds prompt content with first-turn appendix, inline image, and file reference", () => {
		const blocks = buildAcpPromptContent(
			"inspect this",
			[{ path: "", imageData: "data:image/png;base64,aGVsbG8=" }, { path: "src/app.ts" }],
			{ systemPromptAppendix: "System rules", hasExistingSession: false, driverLabel: "Test" },
		);
		expect(blocks).toEqual([
			{ type: "text", text: 'System rules\n\ninspect this\nFile reference: "src/app.ts"' },
			{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
		]);

		const resumed = buildAcpPromptContent("next", undefined, {
			systemPromptAppendix: "System rules",
			hasExistingSession: true,
		});
		expect(resumed).toEqual([{ type: "text", text: "next" }]);
	});

	it("maps enum, multi-select, and freeform elicitation schemas both ways", () => {
		const schema = {
			type: "object",
			properties: {
				mode: {
					type: "string",
					title: "Mode",
					description: "Pick one",
					enum: ["fast", "safe"],
					enumNames: ["Fast", "Safe"],
				},
				tags: {
					type: "array",
					title: "Tags",
					items: { type: "string", enum: ["a", "b"] },
				},
				note: {
					type: "string",
					title: "Extra note",
				},
			},
		};
		const questions = questionsFromAcpElicitation(schema);
		expect(questions).toEqual([
			{ id: "mode", question: "Mode", detail: "Pick one", options: [{ label: "Fast" }, { label: "Safe" }] },
			{ id: "tags", question: "Tags", options: [{ label: "a" }, { label: "b" }], multiSelect: true },
			{ id: "note", question: "Extra note", options: [] },
		]);

		const content = acpElicitationContent(questions, schema, [
			{ id: "mode", selected: ["Safe"] },
			{ id: "tags", selected: ["a", "b"] },
			{ id: "note", selected: [], custom: "ship it" },
		]);
		expect(content).toEqual({ mode: "safe", tags: ["a", "b"], note: "ship it" });
	});

	it("maps Codex user_note companion fields and synthetic None-of-the-above option", () => {
		const codexSchema = {
			type: "object",
			required: ["q0"],
			properties: {
				q0: {
					type: "string",
					title: "What should we work on?",
					description: "Task",
					_meta: { codex: { isOther: true, isSecret: false } },
					oneOf: [
						{ const: "Fix bug", title: "Fix bug", description: "Debug an issue" },
						{ const: "Add feature", title: "Add feature" },
						{
							const: "None of the above",
							title: "None of the above",
							description: "Provide a different answer in the note field.",
						},
					],
				},
				q0_note: {
					type: "string",
					title: "Additional answer or note",
					_meta: { codex: { questionId: "q0", role: "user_note", isSecret: false } },
				},
			},
		};
		const questions = questionsFromAcpElicitation(codexSchema);
		expect(questions).toEqual([
			{
				id: "q0",
				question: "What should we work on?",
				detail: "Task",
				options: [{ label: "Fix bug", description: "Debug an issue" }, { label: "Add feature" }],
			},
		]);

		// Selected option + custom note writes to q0 and q0_note
		expect(
			acpElicitationContent(questions, codexSchema, [{ id: "q0", selected: ["Fix bug"], custom: "in login" }]),
		).toEqual({
			q0: "Fix bug",
			q0_note: "in login",
		});

		// Freeform-only answer maps to synthetic "None of the above" + q0_note
		expect(acpElicitationContent(questions, codexSchema, [{ id: "q0", selected: [], custom: "Refactor CSS" }])).toEqual(
			{
				q0: "None of the above",
				q0_note: "Refactor CSS",
			},
		);
	});

	it("maps Claude AskUserQuestion single-question message, multi-select anyOf, preview metadata, and _custom companion fields", () => {
		const singleSchema = {
			type: "object",
			properties: {
				question_0: {
					type: "string",
					title: "Layout",
					oneOf: [
						{
							const: "Sidebar",
							title: "Sidebar",
							description: "Left nav",
							_meta: { "_claude/askUserQuestionOption": { preview: "[Nav] | [Body]" } },
						},
						{ const: "Tabs", title: "Tabs" },
					],
				},
				question_0_custom: { type: "string", title: "Other" },
			},
		};
		const singleQuestions = questionsFromAcpElicitation(singleSchema, "Which layout do you prefer?");
		expect(singleQuestions).toEqual([
			{
				id: "question_0",
				header: "Layout",
				question: "Which layout do you prefer?",
				options: [{ label: "Sidebar", description: "Left nav", preview: "[Nav] | [Body]" }, { label: "Tabs" }],
			},
		]);
		expect(
			acpElicitationContent(singleQuestions, singleSchema, [
				{ id: "question_0", selected: ["Sidebar"], custom: "collapsible" },
			]),
		).toEqual({
			question_0: "Sidebar",
			question_0_custom: "collapsible",
		});

		const multiSchema = {
			type: "object",
			properties: {
				question_0: {
					type: "array",
					title: "Features",
					description: "Select features to include",
					items: {
						anyOf: [
							{ const: "Auth", title: "Auth", description: "OAuth2" },
							{ const: "Search", title: "Search" },
						],
					},
				},
				question_0_custom: { type: "string", title: "Other" },
				question_1: {
					type: "string",
					title: "Runtime",
					description: "Pick target runtime",
					oneOf: [
						{ const: "Node", title: "Node" },
						{ const: "Bun", title: "Bun" },
					],
				},
				question_1_custom: { type: "string", title: "Other" },
			},
		};
		const multiQuestions = questionsFromAcpElicitation(multiSchema, "Please answer the following questions.");
		expect(multiQuestions).toEqual([
			{
				id: "question_0",
				header: "Features",
				question: "Select features to include",
				options: [{ label: "Auth", description: "OAuth2" }, { label: "Search" }],
				multiSelect: true,
			},
			{
				id: "question_1",
				header: "Runtime",
				question: "Pick target runtime",
				options: [{ label: "Node" }, { label: "Bun" }],
			},
		]);
		expect(
			acpElicitationContent(multiQuestions, multiSchema, [
				{ id: "question_0", selected: ["Auth", "Search"], custom: "Audit log" },
				{ id: "question_1", selected: [], custom: "Deno" },
			]),
		).toEqual({
			question_0: ["Auth", "Search"],
			question_0_custom: "Audit log",
			question_1_custom: "Deno",
		});
	});

	it("extracts tool metadata, diff content, usage, and permission outcomes", () => {
		expect(extractAcpToolName({ title: "Edit file" })).toBe("Edit file");
		expect(extractAcpToolArgs({ rawInput: { path: "a.ts" } })).toEqual({ path: "a.ts" });
		expect(
			extractAcpToolArgs({
				name: "exec_command",
				title: "Read file 'src/a.ts'",
				locations: [{ path: "src/a.ts" }],
			}),
		).toEqual({ path: "src/a.ts", title: "Read file 'src/a.ts'" });
		expect(
			extractAcpToolOutput({
				status: "completed",
				content: [{ type: "diff", path: "a.ts", newText: "+line" }],
			}),
		).toEqual({ output: "[diff a.ts]\n+line" });
		expect(
			extractAcpToolOutput({
				status: "in_progress",
				_meta: { terminal_output_delta: { data: "hello\n", terminal_id: "cmd-1" } },
			}),
		).toEqual({ output: "hello\n" });
		expect(
			parseAcpUsage(
				{ inputTokens: 100, cachedReadTokens: 30, outputTokens: 25, totalTokens: 125 },
				{ contextWindow: 64_000, contextUsed: 4_200 },
			),
		).toEqual({
			inputTokens: 70,
			cacheReadTokens: 30,
			outputTokens: 25,
			contextTokens: 4_200,
			contextWindow: 64_000,
		});
		// 适配器已自己扣过缓存的（claude / codex）不再重复减
		expect(
			parseAcpUsage({ inputTokens: 100, cachedReadTokens: 30, outputTokens: 25 }, { inputIncludesCache: false })
				?.inputTokens,
		).toBe(100);
		// 没有 usage_update.used 时退回回合累加值（旧行为，保底不丢数）
		expect(
			parseAcpUsage({ inputTokens: 100, cachedReadTokens: 30, outputTokens: 25, totalTokens: 125 })?.contextTokens,
		).toBe(125);
		const params = {
			options: [
				{ optionId: "allow-1", kind: "allow_once" },
				{ optionId: "deny-1", kind: "reject_once" },
			],
		};
		expect(formatAcpPermissionResponse(params, "approve")).toEqual({
			outcome: { outcome: "selected", optionId: "allow-1" },
		});
		expect(formatAcpPermissionResponse(params, "deny")).toEqual({
			outcome: { outcome: "selected", optionId: "deny-1" },
		});
		expect(formatAcpPermissionResponse(params, "cancel")).toEqual({
			outcome: { outcome: "cancelled" },
		});
	});
});

describe("AcpAgentDriver", () => {
	it("bridges session/request_permission to host approvals, streams tool updates, and exposes slash commands", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "acp-1" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate({
					sessionUpdate: "available_commands_update",
					availableCommands: [{ name: "compact", description: "Compact context" }],
				});
				child.emitUpdate({
					sessionUpdate: "tool_call",
					toolCallId: "t1",
					title: "bash",
					rawInput: { command: "ls" },
					status: "in_progress",
				});
				child.emitUpdate({
					sessionUpdate: "tool_call_update",
					toolCallId: "t1",
					status: "in_progress",
					content: [{ type: "text", text: "partial output" }],
				});
				child.emitJson({
					id: "perm-req-1",
					method: "session/request_permission",
					params: {
						sessionId: "acp-1",
						toolCall: { toolCallId: "t1", name: "bash", rawInput: { command: "rm -rf tmp" } },
						options: [
							{ optionId: "opt-allow", kind: "allow_once", name: "Allow once" },
							{ optionId: "opt-deny", kind: "reject_once", name: "Reject" },
						],
					},
				});
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		let approvalId = "";
		const sink = makeSink({
			supportsApproval: true,
			onApprovalRequest: vi.fn((reqId) => {
				approvalId = reqId;
			}),
		});
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);

		await vi.waitFor(() => expect(approvalId).not.toBe(""));
		expect(sink.onToolUpdate).toHaveBeenCalledWith("t1", "partial output");
		expect(await driver.respondApproval(approvalId, "approve")).toBe(true);

		await vi.waitFor(() =>
			expect(child.messages.find((m) => m.id === "perm-req-1")?.result).toEqual({
				outcome: { outcome: "selected", optionId: "opt-allow" },
			}),
		);

		child.emitUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			content: [{ type: "text", text: "final output" }],
		});
		child.emitUpdate({ sessionUpdate: "custom_vendor_event", payload: 123 });
		child.emitJson({
			id: pendingPromptId,
			result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
		});
		await done;

		expect(sink.onToolEnd).toHaveBeenCalledWith("t1", { output: "final output" });
		expect(driver.customUpdates).toEqual([
			{ update: { sessionUpdate: "custom_vendor_event", payload: 123 }, replaying: false },
		]);
		expect(driver.consumeSlashCommandsChanged()).toBe(true);
		expect(driver.consumeSlashCommandsChanged()).toBe(false);
		expect(driver.handlesNativeSlashCommand("/compact")).toBe(true);
		expect(await driver.getSlashCommands()).toEqual([
			{ name: "compact", description: "Compact context", source: "builtin" },
		]);
	});

	it("injects a steered prompt through _session/steering with attachment notes", async () => {
		let pendingPromptId: number | undefined;
		const steerParams: any[] = [];
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true },
					_meta: { steering: { supported: true } },
				};
			}
			if (msg.method === "session/new") return { sessionId: "acp-steer-1" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				return undefined;
			}
			if (msg.method === "_session/steering") {
				steerParams.push(msg.params);
				return { outcome: "injected" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		const sink = makeSink();
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(pendingPromptId).toBeDefined());

		expect(await driver.steer("more", [{ path: "src/app.ts" }])).toBe("injected");
		expect(steerParams).toHaveLength(1);
		expect(steerParams[0]).toMatchObject({
			sessionId: "acp-steer-1",
			_meta: { steering: { idleBehavior: "promptRequired" } },
		});
		expect(steerParams[0].prompt).toEqual([{ type: "text", text: 'more\nFile reference: "src/app.ts"' }]);

		child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
		await done;
	});

	it("maps steering outcomes and stops retrying when the adapter has no steering method", async () => {
		const makeChild = (outcome: Record<string, unknown> | undefined) =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") {
					// 适配器广告为真：只有广告了才会真的发这次 RPC（见上面的能力位用例）。
					return {
						protocolVersion: 1,
						agentCapabilities: { loadSession: true },
						_meta: { steering: { supported: true } },
					};
				}
				if (msg.method === "session/new") return { sessionId: "acp-steer-2" };
				if (msg.method === "session/prompt") return undefined;
				if (msg.method === "_session/steering") return outcome;
				return undefined;
			});

		const idleChild = makeChild({ outcome: "promptRequired" });
		spawnMock.mockReturnValueOnce(idleChild);
		const idleDriver = new TestAcpDriver(process.cwd());
		const idleDone = idleDriver.sendPrompt("run", undefined, makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(idleChild.messages.some((m) => m.method === "session/prompt")).toBe(true));
		expect(await idleDriver.steer("later")).toBe("idle");
		idleChild.emitJson({
			id: idleChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await idleDone;

		const missingChild = makeChild({ __rpcError: { code: -32601, message: "Method not found" } });
		spawnMock.mockReturnValueOnce(missingChild);
		const missingDriver = new TestAcpDriver(process.cwd());
		const missingDone = missingDriver.sendPrompt("run", undefined, makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(missingChild.messages.some((m) => m.method === "session/prompt")).toBe(true));
		expect(await missingDriver.steer("first")).toBe("unsupported");
		expect(await missingDriver.steer("second")).toBe("unsupported");
		expect(missingChild.messages.filter((m) => m.method === "_session/steering")).toHaveLength(1);
		missingChild.emitJson({
			id: missingChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await missingDone;
	});

	it("derives the steer capability from the advertisement, one-way", async () => {
		const makeChild = (advertise: boolean | undefined) =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") {
					return {
						protocolVersion: 1,
						agentCapabilities: { loadSession: true },
						_meta: advertise === undefined ? {} : { steering: { supported: advertise } },
					};
				}
				if (msg.method === "session/new") return { sessionId: "acp-cap-1" };
				if (msg.method === "session/prompt") return undefined;
				if (msg.method === "_session/steering") return { outcome: "injected" };
				return undefined;
			});

		const settle = async (driver: TestAcpDriver, child: ReturnType<typeof makeChild>) => {
			const done = driver.sendPrompt("run", undefined, makeSink() as unknown as AgentEventSink);
			await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));
			return { done };
		};

		// 广告为 false：能力位立刻关掉，输入框不再给「插队」。
		const deniedChild = makeChild(false);
		spawnMock.mockReturnValueOnce(deniedChild);
		const denied = new TestAcpDriver(process.cwd());
		const { done: deniedDone } = await settle(denied, deniedChild);
		expect(denied.getEngineCapabilities().steer).toBe(false);
		expect(await denied.steer("x")).toBe("unsupported");
		deniedChild.emitJson({
			id: deniedChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await deniedDone;

		// 广告为 true：能力位为真，注入可用。
		const grantedChild = makeChild(true);
		spawnMock.mockReturnValueOnce(grantedChild);
		const granted = new TestAcpDriver(process.cwd());
		const { done: grantedDone } = await settle(granted, grantedChild);
		expect(granted.getEngineCapabilities().steer).toBe(true);
		expect(await granted.steer("y")).toBe("injected");
		grantedChild.emitJson({
			id: grantedChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await grantedDone;

		// 广告缺省：适配器没说自己支持 ⇒ 没有通道。驱动不替它猜，也不发一次白等的 RPC。
		const silentChild = makeChild(undefined);
		spawnMock.mockReturnValueOnce(silentChild);
		const silent = new TestAcpDriver(process.cwd());
		const { done: silentDone } = await settle(silent, silentChild);
		expect(silent.getEngineCapabilities().steer).toBe(false);
		expect(await silent.steer("z")).toBe("unsupported");
		expect(silentChild.messages.filter((m) => m.method === "_session/steering")).toHaveLength(0);
		silentChild.emitJson({
			id: silentChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await silentDone;
	});

	it("never re-enables the steer capability after the adapter proves the method missing", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				// 先广告为真，再在真正调用时暴露 -32601（老适配器）。
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true },
					_meta: { steering: { supported: true } },
				};
			}
			if (msg.method === "session/new") return { sessionId: "acp-cap-2" };
			if (msg.method === "session/prompt") return undefined;
			if (msg.method === "_session/steering") return { __rpcError: { code: -32601, message: "Method not found" } };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));

		expect(driver.getEngineCapabilities().steer).toBe(true);
		expect(await driver.steer("first")).toBe("unsupported");
		expect(driver.getEngineCapabilities().steer).toBe(false);
		// 单向：第二次直接拒，不再发 RPC（否则每次点击都白等一次超时）。
		expect(await driver.steer("second")).toBe("unsupported");
		expect(child.messages.filter((m) => m.method === "_session/steering")).toHaveLength(1);
		child.emitJson({
			id: child.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await done;
	});

	it("returns idle when no turn is running", async () => {
		const driver = new TestAcpDriver(process.cwd());
		expect(await driver.steer("nobody home")).toBe("idle");
	});

	it("protects host-owned slash commands, preserves argumentHint, and caches commands in dataDir", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "acp-cmd-cache-"));
		try {
			let pendingPromptId: number | undefined;
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: false } };
				if (msg.method === "session/new") return { sessionId: "acp-cache-1" };
				if (msg.method === "session/prompt") {
					pendingPromptId = msg.id;
					child.emitUpdate({
						sessionUpdate: "available_commands_update",
						availableCommands: [
							{ name: "model", description: "ACP model" },
							{ name: "new", description: "ACP new" },
							{ name: "review", description: "Review changes", input: { hint: "[target]" } },
						],
					});
					return undefined;
				}
				return undefined;
			});
			spawnMock.mockReturnValueOnce(child);

			const driver1 = new TestAcpDriver(process.cwd(), { dataDir });
			const sink = makeSink();
			const done = driver1.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
			await vi.waitFor(() => expect(pendingPromptId).toBeDefined());
			child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
			await done;

			expect(driver1.handlesNativeSlashCommand("model")).toBe(false);
			expect(driver1.handlesNativeSlashCommand("new")).toBe(false);
			expect(driver1.handlesNativeSlashCommand("review")).toBe(true);
			expect(await driver1.getSlashCommands()).toEqual([
				{ name: "review", description: "Review changes", argumentHint: "[target]", source: "builtin" },
			]);

			const driver2 = new TestAcpDriver(process.cwd(), { dataDir });
			expect(driver2.handlesNativeSlashCommand("review")).toBe(true);
			expect(await driver2.getSlashCommands()).toEqual([
				{ name: "review", description: "Review changes", argumentHint: "[target]", source: "builtin" },
			]);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	it("falls back to session/new when agentCapabilities.loadSession is false and routes custom requests", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: false } };
			if (msg.method === "session/new") return { sessionId: "fresh-1" };
			if (msg.method === "session/prompt") {
				child.emitJson({ id: "custom-1", method: "fs/read_text_file", params: { path: "README.md" } });
				child.emitJson({ id: "unknown-1", method: "unknown/method", params: {} });
				return new Promise((resolve) =>
					setTimeout(() => resolve({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }), 30),
				);
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		driver.customRequestHandler = async (req) => {
			if (req.method === "fs/read_text_file") return { handled: true, result: { content: "hello" } };
			return { handled: false };
		};
		await driver.resumeSession("stale-session");
		const sink = makeSink();
		await driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);

		expect(child.messages.some((m) => m.method === "session/load")).toBe(false);
		expect(child.messages.some((m) => m.method === "session/new")).toBe(true);
		expect(child.messages.find((m) => m.id === "custom-1")?.result).toEqual({ content: "hello" });
		expect(child.messages.find((m) => m.id === "unknown-1")?.error).toMatchObject({ code: -32601 });
		expect(driver.getActiveSessionId()).toBe("fresh-1");
	});

	it("uses session/resume instead of session/load when agent advertises sessionCapabilities.resume without loadSession", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } };
			}
			if (msg.method === "session/resume") return { sessionId: msg.params.sessionId };
			if (msg.method === "session/prompt") {
				return new Promise((resolve) => setTimeout(() => resolve({ stopReason: "end_turn" }), 5));
			}
			return {};
		});

		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("dsh-sess-1");
		const sink = makeSink();
		await driver.sendPrompt("follow up", undefined, sink as unknown as AgentEventSink);

		expect(child.messages.some((m) => m.method === "session/load")).toBe(false);
		expect(child.messages.some((m) => m.method === "session/resume")).toBe(true);
		expect(driver.getActiveSessionId()).toBe("dsh-sess-1");
	});

	it("把 usage_update 的 used/size 当成上下文占用与窗口回给底座", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "acp-ctx" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate({ sessionUpdate: "usage_update", used: 41_000, size: 200_000 });
				child.emitUpdate({ sessionUpdate: "usage_update", used: 52_500, size: 200_000 });
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const sink = makeSink();
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(pendingPromptId).toBeDefined());
		// 回合累加值是各轮之和（1000+200），不能当占用：占用只能是最后一条 usage_update.used。
		child.emitJson({
			id: pendingPromptId,
			result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 } },
		});
		await done;

		const meta = (sink.onTurnComplete as ReturnType<typeof vi.fn>).mock.calls[0][0];
		expect(meta.usage.contextTokens).toBe(52_500);
		expect(meta.usage.contextWindow).toBe(200_000);
	});

	it("在 onTurnComplete 里立刻开下一回合时，等上一连接关闭后再开新连接", async () => {
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		spawnMock.mockImplementation(() => {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
				if (msg.method === "session/new") return { sessionId: `acp-next-${children.length}` };
				if (msg.method === "session/prompt") return { stopReason: "end_turn" };
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				return undefined;
			});
			children.push(child);
			return child;
		});

		const driver = new TestAcpDriver(process.cwd());
		const secondSink = makeSink();
		let second: Promise<void> | undefined;
		const firstSink = makeSink({
			onTurnComplete: () => {
				// 宿主就是这样把排队的问题顺延下去的：回调里就发下一回合。
				second = driver.sendPrompt("second", undefined, secondSink as unknown as AgentEventSink);
			},
		});
		await driver.sendPrompt("first", undefined, firstSink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(second).toBeDefined());
		await second;
		expect(firstSink.onError).not.toHaveBeenCalled();
		expect(secondSink.onError).not.toHaveBeenCalled();
		expect(secondSink.onTurnComplete).toHaveBeenCalledTimes(1);
		expect(children).toHaveLength(2);
	});

	it("把 ACP 压缩生命周期转给压缩回调，不再落到 onCustomUpdate", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "acp-compact" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate({ sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "in_progress" });
				child.emitUpdate({
					sessionUpdate: "compaction_summary_chunk",
					compactionId: "cmp-1",
					content: { type: "text", text: "part" },
				});
				child.emitUpdate({
					sessionUpdate: "compaction_update",
					compactionId: "cmp-1",
					status: "completed",
					summary: [{ type: "text", text: "full summary" }],
				});
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const sink = makeSink({
			onCompactionUpdate: vi.fn(),
			onCompactionSummaryChunk: vi.fn(),
		});
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(pendingPromptId).toBeDefined());
		child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
		await done;

		expect(sink.onCompactionUpdate).toHaveBeenNthCalledWith(1, { compactionId: "cmp-1", status: "in_progress" });
		expect(sink.onCompactionSummaryChunk).toHaveBeenCalledWith({ compactionId: "cmp-1", text: "part" });
		expect(sink.onCompactionUpdate).toHaveBeenNthCalledWith(2, {
			compactionId: "cmp-1",
			status: "completed",
			summary: "full summary",
		});
		expect(driver.customUpdates).toHaveLength(0);
	});

	it("forks natively when sessionCapabilities.fork is advertised and returns empty string otherwise", async () => {
		const supportedChild = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } };
			}
			if (msg.method === "session/fork") {
				return { sessionId: `${msg.params.sessionId}-forked` };
			}
			return undefined;
		});
		const unsupportedChild = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, load: {} } } };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(supportedChild).mockReturnValueOnce(unsupportedChild);

		const driver = new TestAcpDriver(process.cwd());
		expect(await driver.forkSession("sess-1")).toBe("sess-1-forked");
		expect(supportedChild.messages.some((m) => m.method === "session/fork")).toBe(true);

		expect(await driver.forkSession("sess-1")).toBe("");
		expect(unsupportedChild.messages.some((m) => m.method === "session/fork")).toBe(false);
	});

	it("routes native subagent traffic to the child sink, including a nested grandchild", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "root-1" };
			if (msg.method === "session/cancel") return {};
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "child-1",
						title: "Explore",
						description: "explore",
						capabilities: { cancel: {} },
						state: { state: "running" },
					},
					"root-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "session_message",
						messageId: "launch-1",
						senderSessionId: "root-1",
						recipientSessionId: "child-1",
						content: [{ type: "text", text: "do it" }],
					},
					"root-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "session_message",
						messageId: "launch-1",
						senderSessionId: "root-1",
						recipientSessionId: "child-1",
						content: [{ type: "text", text: "do it" }],
					},
					"child-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child text" } },
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "ct-1",
						title: "bash",
						rawInput: { command: "ls" },
						status: "in_progress",
					},
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "ct-1",
						status: "completed",
						content: [{ type: "text", text: "ok" }],
					},
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "grand-1",
						title: "Grand",
						description: "test",
						state: { state: "running" },
					},
					"child-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "grand text" } },
					"grand-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "child-1",
						state: { state: "idle", stopReason: "end_turn" },
					},
					"root-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "session_message",
						messageId: "reply-1",
						senderSessionId: "child-1",
						recipientSessionId: "root-1",
						content: [{ type: "text", text: "done" }],
					},
					"root-1",
				);
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const childSink = makeSubagentSink();
		const grandSink = makeSubagentSink();
		childSink.onSubagentSpawned.mockReturnValue(grandSink);
		const onSubagentSpawned = vi.fn().mockReturnValue(childSink);
		const onSubagentMessage = vi.fn();
		const onSubagentReset = vi.fn();
		const sink = makeSink({
			onSubagentSpawned,
			onSubagentMessage,
			onSubagentReset,
		} as Partial<AgentEventSink>);

		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(pendingPromptId).toBeDefined());
		await vi.waitFor(() => expect(onSubagentSpawned).toHaveBeenCalled());

		// Only a child that advertised `capabilities.cancel` may receive `session/cancel`;
		// the sibling/unadvertised grandchild is rejected locally.
		expect(await driver.cancelSubagent("grand-1")).toBe(false);
		expect(await driver.cancelSubagent("child-1")).toBe(true);
		expect(child.messages.filter((m) => m.method === "session/cancel").map((m) => m.params.sessionId)).toEqual([
			"child-1",
		]);

		child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
		await done;

		expect(onSubagentReset).toHaveBeenCalled();
		expect(onSubagentSpawned).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: "child-1",
				parentSessionId: "root-1",
				title: "Explore",
				capabilities: { cancel: true },
			}),
		);
		expect(childSink.onMessage).toHaveBeenCalledWith(
			expect.objectContaining({ senderSessionId: "root-1", recipientSessionId: "child-1" }),
		);
		expect(childSink.onTextDelta).toHaveBeenCalledWith("child text");
		expect(childSink.onToolStart).toHaveBeenCalledWith("ct-1", "bash", { command: "ls" });
		expect(childSink.onToolEnd).toHaveBeenCalledWith("ct-1", { output: "ok" });
		expect(childSink.onState).toHaveBeenCalledWith(
			expect.objectContaining({ state: { state: "idle", stopReason: "end_turn" } }),
		);
		expect(childSink.onSubagentSpawned).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: "grand-1", parentSessionId: "child-1" }),
		);
		expect(grandSink.onTextDelta).toHaveBeenCalledWith("grand text");
		// 子会话的文本/工具不能落到主会话；主会话只收到两条 session_message 视图。
		expect(sink.onTextDelta).not.toHaveBeenCalled();
		expect(sink.onToolStart).not.toHaveBeenCalled();
		expect(onSubagentMessage).toHaveBeenCalledTimes(2);
	});

	it("keeps the connection while a native child runs and reuses it for the next prompt", async () => {
		const promptIds: number[] = [];
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "root-1" };
			if (msg.method === "session/cancel") return {};
			if (msg.method === "session/prompt") {
				promptIds.push(msg.id);
				if (promptIds.length === 1) {
					child.emitUpdate(
						{
							sessionUpdate: "subagent_update",
							sessionId: "child-1",
							title: "Background",
							capabilities: { cancel: {} },
							state: { state: "running" },
						},
						"root-1",
					);
				}
				return { stopReason: "end_turn" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const childSink = makeSubagentSink();
		const firstMessage = vi.fn();
		const first = makeSink({
			onSubagentSpawned: vi.fn().mockReturnValue(childSink),
			onSubagentMessage: firstMessage,
		} as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());
		await driver.sendPrompt("first", undefined, first as unknown as AgentEventSink);

		expect(first.onTurnComplete).toHaveBeenCalledTimes(1);
		expect(driver.hasLiveSubagents()).toBe(true);
		expect(child.stop).not.toHaveBeenCalled();

		const secondMessage = vi.fn();
		const second = makeSink({
			onSubagentMessage: secondMessage,
			onSubagentClosed: vi.fn(),
		} as Partial<AgentEventSink>);
		await driver.sendPrompt("second", undefined, second as unknown as AgentEventSink);
		expect(spawnMock).toHaveBeenCalledTimes(1);
		const prompts = child.messages.filter((m) => m.method === "session/prompt");
		expect(prompts).toHaveLength(2);
		expect(prompts[1].params.sessionId).toBe("root-1");

		// The child keeps streaming after both parent turns and still reaches its sink.
		child.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } }, "child-1");
		expect(childSink.onTextDelta).toHaveBeenCalledWith("late");
		// A root-level card message belongs to the turn that announced the child, not to the
		// turn that happens to be running when it arrives.
		child.emitUpdate(
			{
				sessionUpdate: "session_message",
				senderSessionId: "child-1",
				recipientSessionId: "root-1",
				content: [{ type: "text", text: "background done" }],
			},
			"root-1",
		);
		expect(firstMessage).toHaveBeenCalled();
		expect(secondMessage).not.toHaveBeenCalled();
		expect(driver.hasLiveSubagents()).toBe(true);

		await driver.dispose();
		expect(driver.hasLiveSubagents()).toBe(false);
		expect(second.onSubagentClosed).toHaveBeenCalledWith("dispose");
	});

	it("closes a drained connection after the last child goes idle once the grace is over", async () => {
		const previous = process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS;
		process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS = "0";
		try {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") return { sessionId: "root-1" };
				if (msg.method === "session/prompt") {
					child.emitUpdate(
						{ sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "running" } },
						"root-1",
					);
					return { stopReason: "end_turn" };
				}
				return undefined;
			});
			spawnMock.mockReturnValueOnce(child);
			const sink = makeSink({
				onSubagentSpawned: vi.fn().mockReturnValue(makeSubagentSink()),
				onSubagentClosed: vi.fn(),
			} as Partial<AgentEventSink>);
			const driver = new TestAcpDriver(process.cwd());
			await driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
			expect(driver.hasLiveSubagents()).toBe(true);

			child.emitUpdate(
				{ sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "idle", stopReason: "end_turn" } },
				"root-1",
			);
			await vi.waitFor(() => expect(sink.onSubagentClosed).toHaveBeenCalledWith("idle-end"));
			expect(driver.hasLiveSubagents()).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS;
			else process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS = previous;
		}
	});

	it("allows cancelling a child during a drain and a new prompt cancels the idle grace", async () => {
		const previous = process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS;
		process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS = "60000";
		try {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") return { sessionId: "root-1" };
				if (msg.method === "session/cancel") return {};
				if (msg.method === "session/prompt") {
					child.emitUpdate(
						{
							sessionUpdate: "subagent_update",
							sessionId: "child-1",
							capabilities: { cancel: {} },
							state: { state: "running" },
						},
						"root-1",
					);
					return { stopReason: "end_turn" };
				}
				return undefined;
			});
			spawnMock.mockReturnValueOnce(child);
			const sink = makeSink({
				onSubagentSpawned: vi.fn().mockReturnValue(makeSubagentSink()),
			} as Partial<AgentEventSink>);
			const driver = new TestAcpDriver(process.cwd());
			await driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);

			expect(await driver.cancelSubagent("child-1")).toBe(true);
			expect(child.messages.filter((m) => m.method === "session/cancel").map((m) => m.params.sessionId)).toEqual([
				"child-1",
			]);

			// The child goes idle and the grace arms; a new prompt must reuse the process
			// rather than wait for the reaper or spawn a second one.
			child.emitUpdate(
				{ sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "idle", stopReason: "end_turn" } },
				"root-1",
			);
			const second = makeSink();
			await driver.sendPrompt("again", undefined, second as unknown as AgentEventSink);
			expect(spawnMock).toHaveBeenCalledTimes(1);
			expect(driver.hasLiveSubagents()).toBe(true);
			await driver.dispose();
		} finally {
			if (previous === undefined) delete process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS;
			else process.env.KEEL_ACP_SUBAGENT_IDLE_GRACE_MS = previous;
		}
	});

	it("rebuilds replayed child history without replaying the root transcript", async () => {
		const childSink = makeSubagentSink();
		const onSubagentSpawned = vi.fn().mockReturnValue(childSink);
		const onSubagentReset = vi.fn();
		const sink = makeSink({ onSubagentSpawned, onSubagentReset } as Partial<AgentEventSink>);
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "child-1",
						title: "Replayed",
						description: "explore",
						state: { state: "running" },
					},
					"root-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed root" } },
					"root-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed child" } },
					"child-1",
				);
				return { sessionId: "root-1" };
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("root-1");
		await driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);

		expect(onSubagentReset).toHaveBeenCalled();
		expect(childSink.onTextDelta).toHaveBeenCalledWith("replayed child");
		// 主会话自己的历史已经在 keel 自己的转录里，重放不能再来一遍。
		expect(sink.onTextDelta).not.toHaveBeenCalled();
		expect(driver.customUpdates.some((entry) => entry.replaying)).toBe(true);
	});

	it("replays only native child history through session/load, without sending a prompt", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "child-1",
						title: "Old child",
						description: "explore",
						capabilities: { cancel: {} },
						state: { state: "idle", stopReason: "end_turn" },
					},
					"root-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root replay" } },
					"root-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child replay" } },
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "ct-1",
						title: "bash",
						rawInput: { command: "ls" },
						status: "completed",
						content: [{ type: "text", text: "ok" }],
					},
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "session_message",
						messageId: "m-1",
						senderSessionId: "root-1",
						recipientSessionId: "child-1",
						content: [{ type: "text", text: "do it" }],
					},
					"child-1",
				);
				return { sessionId: "root-1" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const childSink = makeSubagentSink();
		const onSubagentSpawned = vi.fn().mockReturnValue(childSink);
		const onSubagentReset = vi.fn();
		const sink = makeSink({ onSubagentSpawned, onSubagentReset } as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(true);

		expect(onSubagentReset).toHaveBeenCalled();
		expect(onSubagentSpawned).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: "child-1",
				replaying: true,
				capabilities: { cancel: true },
			}),
		);
		expect(childSink.onTextDelta).toHaveBeenCalledWith("child replay");
		expect(childSink.onToolStart).toHaveBeenCalledWith("ct-1", "bash", { command: "ls" });
		expect(childSink.onToolEnd).toHaveBeenCalledWith("ct-1", { output: "ok" });
		expect(childSink.onMessage).toHaveBeenCalledWith(
			expect.objectContaining({ senderSessionId: "root-1", replaying: true }),
		);
		// 主会话历史已由宿主保存；重放只重建子会话。
		expect(sink.onTextDelta).not.toHaveBeenCalled();
		expect(child.messages.some((m) => m.method === "session/prompt")).toBe(false);
		// replay closes its transient connection instead of keeping the CLI alive.
		expect(child.stdin.writableEnded).toBe(true);
	});

	it("does not replay when the agent cannot load sessions", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize")
				return { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const onSubagentReset = vi.fn();
		const sink = makeSink({ onSubagentReset } as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(false);
		expect(onSubagentReset).not.toHaveBeenCalled();
		expect(child.messages.some((m) => m.method === "session/load")).toBe(false);
		expect(child.stdin.writableEnded).toBe(true);

		// 能力是二进制的属性：记住了就不再为每次切换会话白起一个进程。
		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(false);
		expect(spawnMock).toHaveBeenCalledTimes(1);
	});

	it("accumulates a replayed child's streamed tool output instead of trusting the last frame", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate({ sessionUpdate: "subagent_update", sessionId: "child-1", title: "Old child" }, "root-1");
				child.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "ct-9",
						title: "bash",
						rawInput: { command: "ls" },
						status: "in_progress",
					},
					"child-1",
				);
				for (const data of ["a\n", "b\n"]) {
					child.emitUpdate(
						{
							sessionUpdate: "tool_call_update",
							toolCallId: "ct-9",
							status: "in_progress",
							_meta: { terminal_output_delta: { data } },
						},
						"child-1",
					);
				}
				// 收尾帧只带退出码：真正的内容在增量里。
				child.emitUpdate(
					{ sessionUpdate: "tool_call_update", toolCallId: "ct-9", status: "completed", rawOutput: { exit_code: 0 } },
					"child-1",
				);
				return { sessionId: "root-1" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const childSink = makeSubagentSink();
		const sink = makeSink({ onSubagentSpawned: vi.fn().mockReturnValue(childSink) } as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(true);
		expect(childSink.onToolStart).toHaveBeenCalledWith("ct-9", "bash", { command: "ls" });
		expect(childSink.onToolEnd).toHaveBeenCalledWith("ct-9", { output: "a\nb\n" });
	});

	it("runs the same per-run cleanup a live turn runs after a replay", async () => {
		class CleanupAcpDriver extends TestAcpDriver {
			cleanups = 0;
			protected override async afterRunCleanup(): Promise<void> {
				this.cleanups += 1;
			}
		}
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") return { sessionId: "root-1" };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const sink = makeSink();
		const driver = new CleanupAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(true);
		// codex-acp 的模型改写代理只听在回环端口上，关它靠的正是这一钩子。
		expect(driver.cleanups).toBe(1);
	});

	it("maps ACP sessionUpdate=plan entries to normalized PlanStep[] and ignores replayed plan updates", async () => {
		const onPlanUpdate = vi.fn();
		const sink = makeSink({ onPlanUpdate });
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate({
					sessionUpdate: "plan",
					entries: [{ content: "stale replayed step", status: "pending" }],
				});
				return { sessionId: "sess-1" };
			}
			if (msg.method === "session/prompt") {
				child.emitUpdate({
					sessionUpdate: "plan",
					entries: [
						{ content: "Inspect codebase", priority: "high", status: "completed" },
						{ content: "Implement feature", priority: "medium", status: "in_progress" },
						{ content: "Run tests", priority: "low", status: "pending" },
					],
				});
				return { stopReason: "end_turn" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("sess-1");
		await driver.sendPrompt("plan this", undefined, sink as unknown as AgentEventSink);

		expect(onPlanUpdate).toHaveBeenCalledTimes(1);
		expect(onPlanUpdate).toHaveBeenCalledWith([
			{ id: "1", content: "Inspect codebase", status: "done" },
			{ id: "2", content: "Implement feature", status: "in_progress" },
			{ id: "3", content: "Run tests", status: "pending" },
		]);
	});
});
