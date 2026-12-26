import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../../shared/protocol.js";
import { normalizePathKey } from "../client-state.js";
import { emitUniversalShadowSessionRows } from "./session-rows.js";
import type { SessionListHost } from "./session-list.js";
import type { UniversalConversation } from "./universal-types.js";

const PROJECT = "/proj/alpha";

function conv(id: string, over: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id,
		title: `conv-${id}`,
		updatedAt: 1_000,
		createdAt: 900,
		messages: [],
		...over,
	};
}

interface HostOptions {
	disk?: UniversalConversation[];
	memory?: UniversalConversation[];
	crossProject?: UniversalConversation[];
	streaming?: string[];
	pending?: string[];
	elsewhere?: Array<{ owner: string; convId?: string }>;
	activeId?: string;
	questions?: Array<{ conversationId: string; id: string; questions: Array<{ question?: string }> }>;
}

function hostOf(options: HostOptions): { host: SessionListHost; sent: ServerMessage[]; limits: Map<string, number> } {
	const sent: ServerMessage[] = [];
	const limits = new Map<string, number>();
	const memory = new Map((options.memory ?? []).map((c) => [c.id, c]));
	const host = {
		cwd: () => PROJECT,
		listConversations: () => options.disk ?? [],
		conversations: () => memory,
		questions: () => options.questions ?? [],
		isStreaming: (c: UniversalConversation) => (options.streaming ?? []).includes(c.id),
		isPending: (c: UniversalConversation) => (options.pending ?? []).includes(c.id),
		lang: () => "zh",
		sessionListLimits: () => limits,
		listSubagentConversationsAcrossProjects: () => options.crossProject ?? [],
		elsewhere: () => options.elsewhere ?? [],
		activeConversationId: () => options.activeId ?? "",
		send: (m: ServerMessage) => {
			sent.push(m);
		},
	} as unknown as SessionListHost;
	return { host, sent, limits };
}

function rowsOf(sent: ServerMessage[]) {
	const frame = sent.find((m) => m.type === "session_rows");
	if (!frame || frame.type !== "session_rows") throw new Error("没发 session_rows 帧");
	return frame;
}

describe("通用引擎影子会话行（P1b-1 常发）", () => {
	it("盘上条目 → 一行一条；内存里的同一条只出现一次且 resident=true", () => {
		const { host, sent } = hostOf({
			disk: [conv("a"), conv("b", { updatedAt: 500 })],
			memory: [conv("a")],
		});
		emitUniversalShadowSessionRows(host, "codex");
		const frame = rowsOf(sent);
		expect(frame.project).toBe(PROJECT);
		expect(frame.rows.map((r) => r.key.id)).toEqual(["a", "b"]);
		expect(frame.rows.every((r) => r.key.engine === "codex")).toBe(true);
		expect(frame.rows.find((r) => r.key.id === "a")!.resident).toBe(true);
		expect(frame.rows.find((r) => r.key.id === "b")!.resident).toBe(false);
	});

	it("内存独有（空白草稿 / 一次性子代理）→ 草稿行 persisted=false", () => {
		const { host, sent } = hostOf({ disk: [], memory: [conv("draft", { messages: [] })] });
		emitUniversalShadowSessionRows(host, "codex");
		const row = rowsOf(sent).rows[0];
		expect(row.key.id).toBe("draft");
		expect(row.persisted).toBe(false);
		expect(row.resident).toBe(true);
	});

	it("父子边与 childCount 来自 subagentParentId", () => {
		const { host, sent } = hostOf({
			disk: [conv("uconv-parent"), conv("child", { subagentParentId: "uconv-parent" })],
			memory: [],
		});
		emitUniversalShadowSessionRows(host, "codex");
		const rows = rowsOf(sent).rows;
		const parent = rows.find((r) => r.key.id === "uconv-parent")!;
		const child = rows.find((r) => r.key.id === "child")!;
		expect(child.lineage?.parent).toEqual({ engine: "codex", id: "uconv-parent" });
		expect(parent.lineage?.childCount).toBe(1);
	});

	it("显式临时草稿带 ephemeral；普通未落盘草稿不带；pending 进 activity；内存覆盖盘上旧标题", () => {
		const { host, sent } = hostOf({
			disk: [conv("a", { title: "旧标题", updatedAt: 100 })],
			memory: [
				conv("a", { title: "新标题", updatedAt: 500, messages: [{ role: "user", content: [] } as any] }),
				conv("normal", { messages: [] }),
				conv("eph", { messages: [], isEphemeral: true }),
			],
			pending: ["a"],
		});
		emitUniversalShadowSessionRows(host, "codex");
		const rows = rowsOf(sent).rows;
		const a = rows.find((r) => r.key.id === "a")!;
		expect(a.title).toBe("新标题");
		expect(a.persisted).toBe(true);
		expect(a.ephemeral).toBeUndefined();
		expect(a.activity).toEqual({ pending: true });
		const normal = rows.find((r) => r.key.id === "normal")!;
		expect(normal.persisted).toBe(false);
		expect(normal.ephemeral).toBeUndefined();
		expect(rows.find((r) => r.key.id === "eph")?.ephemeral).toBe(true);
	});

	it("跨引擎子代理（父是 pi 会话）也带进本项目，不消失", () => {
		const { host, sent } = hostOf({
			disk: [conv("a")],
			crossProject: [conv("subconv-x", { isSubagent: true, subagentParentId: "c-12", cwd: "/other/proj" })],
		});
		emitUniversalShadowSessionRows(host, "codex");
		const rows = rowsOf(sent).rows;
		const extra = rows.find((r) => r.key.id === "subconv-x")!;
		expect(extra).toBeDefined();
		expect(extra.project).toBe(PROJECT);
		expect(extra.lineage?.parent).toEqual({ engine: "pi", id: "c-12" });
	});

	it("原生子会话（父是 uconv-/subconv-）不重复带进本项目", () => {
		const { host, sent } = hostOf({
			disk: [],
			crossProject: [conv("subconv-native", { isSubagent: true, subagentParentId: "uconv-1" })],
		});
		emitUniversalShadowSessionRows(host, "codex");
		expect(rowsOf(sent).rows.map((r) => r.key.id)).not.toContain("subconv-native");
	});

	it("子代理徽标：agentPreset（subagentType）/ error（subagentError）/ readOnly", () => {
		const { host, sent } = hostOf({
			disk: [
				conv("sub", {
					isSubagent: true,
					subagentParentId: "parent",
					subagentType: "reviewer",
					subagentError: "boom",
					subagentReadOnly: true,
				}),
			],
			memory: [],
		});
		emitUniversalShadowSessionRows(host, "codex");
		expect(rowsOf(sent).rows[0].badges).toEqual({ agentPreset: "reviewer", error: "boom", readOnly: true });
	});

	it("一帧的行数按会话列表条数截断（与旧 sessions 帧同一分页口径）", () => {
		const { host, sent, limits } = hostOf({
			disk: [conv("a", { updatedAt: 300 }), conv("b", { updatedAt: 200 }), conv("c", { updatedAt: 100 })],
		});
		limits.set(normalizePathKey(PROJECT), 2);
		emitUniversalShadowSessionRows(host, "codex");
		expect(rowsOf(sent).rows.map((r) => r.key.id)).toEqual(["a", "b"]);
	});

	it("轻量子代理元数据仍保留摘要、消息数和排序时间", () => {
		const { host, sent } = hostOf({
			disk: [
				conv("subconv-meta", {
					messages: [],
					messageCount: 3,
					firstMessage: "轻量摘要",
					editedAt: 123,
					isSubagent: true,
					subagentParentId: "c-1",
				}),
			],
		});
		emitUniversalShadowSessionRows(host, "codex");
		const row = rowsOf(sent).rows[0];
		expect(row.messageCount).toBe(3);
		expect(row.firstMessage).toBe("轻量摘要");
		expect(row.editedAt).toBe(123);
		expect(row.lineage?.parent).toEqual({ engine: "pi", id: "c-1" });
	});

	it("activity：streaming 与提问", () => {
		const { host, sent } = hostOf({
			disk: [conv("a")],
			memory: [conv("a")],
			streaming: ["a"],
			questions: [{ conversationId: "a", id: "q1", questions: [{ question: "要继续吗？" }] }],
		});
		emitUniversalShadowSessionRows(host, "codex");
		expect(rowsOf(sent).rows[0].activity).toEqual({ streaming: true, question: "要继续吗？", questionId: "q1" });
	});
});

describe("通用引擎会话行 · 目标项目 / hasMore（旧 sessions 帧退场）", () => {
	it("行帧不再带 elsewhere / activeId 旁路字段（跨端运行信息并入行）", () => {
		const { host, sent } = hostOf({
			disk: [conv("a")],
			elsewhere: [{ owner: "other-client", convId: "a" }],
			activeId: "a",
		});
		emitUniversalShadowSessionRows(host, "codex");
		const frame = rowsOf(sent);
		expect(frame).not.toHaveProperty("activeId");
		expect(frame).not.toHaveProperty("elsewhere");
		expect(frame.rows.map((r) => r.key.id)).toEqual(["a"]);
	});

	it("按目标项目出帧：只认该项目的内存对话，hasMore 透传", () => {
		const other = "/proj/beta";
		const { host, sent } = hostOf({
			disk: [conv("a", { cwd: other })],
			memory: [conv("a", { cwd: other }), conv("cur", { cwd: PROJECT })],
		});
		emitUniversalShadowSessionRows(host, "codex", { project: other, hasMore: true });
		const frame = rowsOf(sent);
		expect(frame.project).toBe(other);
		expect(frame.hasMore).toBe(true);
		expect(frame.rows.map((r) => r.key.id)).toEqual(["a"]);
		expect(frame.rows[0]?.resident).toBe(true);
	});

	it("盘上遗留的空白「新对话」（零消息、未置顶、默认标题）不出历史行", () => {
		const { host, sent } = hostOf({
			disk: [
				conv("empty-1", { title: "新对话", messages: [] }),
				conv("empty-pinned", { title: "新对话", messages: [], pinned: true }),
				conv("named", { title: "自定义标题", messages: [] }),
			],
		});
		emitUniversalShadowSessionRows(host, "opencode");
		expect(rowsOf(sent).rows.map((r) => r.key.id)).toEqual(["empty-pinned", "named"]);
	});

	it("盘上会话同时在 elsewhere 里（非本端驻留）时，合并进同一条 SessionRow 并带 activity.elsewhere", () => {
		const { host, sent } = hostOf({
			disk: [conv("a")],
			elsewhere: [
				{
					owner: "other-client",
					convId: "a",
					cwd: PROJECT,
					title: "conv-a",
					isStreaming: true,
					engine: "codex",
				} as any,
			],
		});
		emitUniversalShadowSessionRows(host, "codex");
		const frame = rowsOf(sent);
		expect(frame.rows).toHaveLength(1);
		// 匹配本地行时行身份只有 key：绝不把对方席位的局部 convId 写进行里。
		expect(frame.rows[0]?.key.id).toBe("a");
		expect(frame.rows[0]?.activity.elsewhere).toBe("other-client");
		expect(frame.rows[0]?.activity.streaming).toBe(true);
	});
});
