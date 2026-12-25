import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../../../../shared/protocol.js";
import type { TransportPort } from "../contracts/ports.js";
import type { ConversationFrameFact } from "../domains/history/frame.js";
import type { HistoryEntry } from "../domains/history/list.js";
import { emitPiShadowSessionRows, piSessionIdFromFile, piSessionIdOfFact } from "./session-rows.js";

const PROJECT = "/proj/alpha";
const UUID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const UUID_B = "bbbbbbbb-2222-4222-8222-222222222222";

function entry(id: string, over: Partial<HistoryEntry> = {}): HistoryEntry {
	return {
		id,
		title: `title-${id.slice(0, 8)}`,
		cwd: PROJECT,
		updatedAt: 1_000,
		sessionFile: `/sessions/2026-12-20_${id}.jsonl`,
		messageCount: 3,
		...over,
	};
}

function fact(id: string, over: Partial<ConversationFrameFact> = {}): ConversationFrameFact {
	return {
		id,
		title: `conv-${id}`,
		cwd: PROJECT,
		kind: "user",
		messageCount: 2,
		isStreaming: false,
		...over,
	};
}

function transportOf(closed = false): { transport: TransportPort; sent: ServerMessage[] } {
	const sent: ServerMessage[] = [];
	return {
		sent,
		transport: {
			send: (msg) => {
				sent.push(msg);
			},
			isClosed: () => closed,
		},
	};
}

function rowsOf(sent: ServerMessage[]) {
	const frame = sent.find((m) => m.type === "session_rows");
	if (!frame || frame.type !== "session_rows") throw new Error("没发 session_rows 帧");
	return frame;
}

describe("pi 影子会话行（P0/P1a）", () => {
	it("盘上条目 → 一行一条会话，带 pinned / editedAt / 渠道徽标", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [entry(UUID_A, { editedAt: 900, channel: "qq" }), entry(UUID_B, { updatedAt: 500 })],
			facts: [],
			isPinned: (_cwd, file) => file.includes(UUID_A),
		});
		const frame = rowsOf(sent);
		expect(frame.project).toBe(PROJECT);
		const a = frame.rows.find((r) => r.key.id === UUID_A)!;
		const b = frame.rows.find((r) => r.key.id === UUID_B)!;
		expect(a.pinned).toBe(true);
		expect(a.editedAt).toBe(900);
		expect(a.badges).toEqual({ channel: "qq" });
		expect(a.persisted).toBe(true);
		expect(a.resident).toBe(false);
		// 地址是转录文件（不是身份）：给「在文件夹中显示 / 复制路径」这类 UI 用
		expect(a.address).toBe(`/sessions/2026-12-20_${UUID_A}.jsonl`);
		expect(b.pinned).toBe(false);
		// 排序：editedAt 优先（a=900 > b=1000? b 无 editedAt 回落 modified=500）→ a 在前
		expect(frame.rows.map((r) => r.key.id)).toEqual([UUID_A, UUID_B]);
	});

	it("内存里的对话与盘上同一条 → 只出一行，且 resident=true", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [entry(UUID_A)],
			facts: [
				fact("c-1", {
					sessionId: UUID_A,
					sessionFile: `/sessions/2026-12-20_${UUID_A}.jsonl`,
				}),
			],
		});
		const frame = rowsOf(sent);
		expect(frame.rows).toHaveLength(1);
		expect(frame.rows[0].key.id).toBe(UUID_A);
		expect(frame.rows[0].resident).toBe(true);
		expect(frame.rows[0].persisted).toBe(true);
		// 行身份只有 key（句柄旁路已删）：盘上那一行就是会话 id 那一行。
		expect(frame.rows[0].key.id).toBe(UUID_A);
	});

	it("内存里有、盘上还没有（空白草稿 / 一次性子代理）→ 草稿行 persisted=false", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [],
			facts: [fact("c-9", { title: "新对话", messageCount: 0 })],
		});
		const frame = rowsOf(sent);
		expect(frame.rows).toHaveLength(1);
		expect(frame.rows[0].key.id).toBe("c-9");
		expect(frame.rows[0].persisted).toBe(false);
		expect(frame.rows[0].resident).toBe(true);
	});

	it("父子边：条目的 subagentParentSessionId 与内存 fact.parentId（对话 id）都落到会话 id 上", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [entry(UUID_A), entry(UUID_B, { subagentParentSessionId: UUID_A, subagentDepth: 1 })],
			facts: [fact("c-1", { sessionId: UUID_A })],
		});
		const frame = rowsOf(sent);
		const a = frame.rows.find((r) => r.key.id === UUID_A)!;
		const b = frame.rows.find((r) => r.key.id === UUID_B)!;
		expect(b.lineage).toEqual({ parent: { engine: "pi", id: UUID_A }, depth: 1, childCount: 0 });
		expect(a.lineage).toEqual({ depth: 0, childCount: 1 });
	});

	it("父子边：内存 fact 的 parentId 是对话 id（c-N）时按同一批 fact 映射成会话 id", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [],
			facts: [fact("c-1", { sessionId: UUID_A }), fact("c-2", { sessionId: UUID_B, parentId: "c-1" })],
		});
		const frame = rowsOf(sent);
		const b = frame.rows.find((r) => r.key.id === UUID_B)!;
		expect(b.lineage?.parent).toEqual({ engine: "pi", id: UUID_A });
	});

	it("activity：streaming / pending / 有提问（空串占位）", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [entry(UUID_A)],
			facts: [
				fact("c-1", {
					sessionId: UUID_A,
					isStreaming: true,
					completionPending: true,
					hasQuestion: true,
				}),
			],
		});
		const row = rowsOf(sent).rows[0];
		expect(row.activity).toEqual({ streaming: true, pending: true, question: "" });
	});

	it("原生 CLI 会话带整份 nativeCli 配置（不是布尔）", () => {
		const { transport, sent } = transportOf();
		const nativeCli = { preset: "claude" } as unknown as HistoryEntry["nativeCli"];
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [entry(UUID_A, { nativeCli })],
			facts: [],
		});
		expect(rowsOf(sent).rows[0].badges).toEqual({ nativeCli });
	});

	it("私聊 Bot 会话带 botId / botName 徽标（草稿行与盘上条目都要）", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [entry(UUID_A)],
			facts: [
				fact("c-1", { sessionId: UUID_A, botId: "bot-1", botName: "小助手" }),
				fact("c-9", { title: "新对话", messageCount: 0, botId: "bot-2", botName: "另一个" }),
			],
		});
		const rows = rowsOf(sent).rows;
		expect(rows.find((r) => r.key.id === UUID_A)!.badges).toEqual({ botId: "bot-1", botName: "小助手" });
		expect(rows.find((r) => r.key.id === "c-9")!.badges).toEqual({ botId: "bot-2", botName: "另一个" });
	});

	it("驻留 CLI 会话带实时相位（badges.nativeCliLive）", () => {
		const { transport, sent } = transportOf();
		const live = {
			config: { preset: "claude" },
			terminalId: "term-1",
			status: "running",
		} as unknown as ConversationFrameFact["nativeCli"];
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [entry(UUID_A)],
			facts: [fact("c-1", { sessionId: UUID_A, nativeCli: live })],
		});
		expect(rowsOf(sent).rows[0].badges?.nativeCliLive).toEqual(live);
	});

	it("通道已关 → 一帧都不发", () => {
		const { transport, sent } = transportOf(true);
		emitPiShadowSessionRows({ transport, cwd: PROJECT, entries: [entry(UUID_A)], facts: [] });
		expect(sent).toHaveLength(0);
	});

	it("盘上缓存被内存事实实时覆盖：标题 / 条数 / 编辑时间立刻更新，不靠重扫盘", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [entry(UUID_A, { title: "旧标题", messageCount: 1, updatedAt: 100, editedAt: 100 })],
			facts: [
				fact("c-1", {
					sessionId: UUID_A,
					title: "刚发的首条提示词",
					messageCount: 5,
					updatedAt: 500,
					isStreaming: true,
					completionPending: true,
				}),
			],
		});
		const row = rowsOf(sent).rows[0];
		expect(row.title).toBe("刚发的首条提示词");
		expect(row.messageCount).toBe(5);
		expect(row.modified).toBe(500);
		expect(row.editedAt).toBe(500);
		expect(row.persisted).toBe(true);
		expect(row.ephemeral).toBeUndefined();
		expect(row.activity).toEqual({ streaming: true, pending: true });
	});

	it("临时对话只认显式 ephemeral，普通未落盘草稿不显示临时标记", () => {
		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [],
			facts: [
				fact("c-normal", { title: "新对话", messageCount: 0 }),
				fact("c-eph", { title: "新对话", messageCount: 0, isEphemeral: true }),
			],
		});
		const rows = rowsOf(sent).rows;
		expect(rows.find((r) => r.key.id === "c-normal")?.persisted).toBe(false);
		expect(rows.find((r) => r.key.id === "c-normal")?.ephemeral).toBeUndefined();
		expect(rows.find((r) => r.key.id === "c-eph")?.ephemeral).toBe(true);
	});

	it("身份解析：文件名 → uuid；没有 sessionId 时从转录路径取 uuid，否则退回对话 id", () => {
		expect(piSessionIdFromFile(`/x/2026-12-20_${UUID_A}.jsonl`)).toBe(UUID_A);
		expect(piSessionIdFromFile("/x/events.jsonl")).toBeUndefined();
		expect(piSessionIdOfFact(fact("c-1", { sessionId: UUID_A }))).toBe(UUID_A);
		expect(piSessionIdOfFact(fact("c-2", { sessionFile: `/x/2026-12-20_${UUID_B}.jsonl` }))).toBe(UUID_B);
		expect(piSessionIdOfFact(fact("c-3"))).toBe("c-3");
	});
});

describe("pi 草稿行 key 稳定性", () => {
	it("未落盘草稿优先用 fact.sessionId 作 key.id（不退化成 c-N），有 sessionFile 无 sessionId 取文件 uuid，全无才退回 fact.id", () => {
		const draftId = "bbbbbbbb-2222-4222-8222-222222222222";
		expect(piSessionIdOfFact(fact("c-10", { sessionId: draftId, sessionFile: "" }))).toBe(draftId);

		const { transport, sent } = transportOf();
		emitPiShadowSessionRows({
			transport,
			cwd: PROJECT,
			entries: [],
			facts: [
				fact("c-10", { sessionId: draftId, sessionFile: "", title: "草稿", messageCount: 0 }),
				fact("c-11", { title: "无 uuid 草稿", messageCount: 0 }),
			],
		});
		const rows = rowsOf(sent).rows;
		const byTitle = (t: string) => rows.find((r) => r.title === t);
		expect(byTitle("草稿")?.key.id).toBe(draftId);
		// 既无 sessionId 也无 sessionFile 时退回 fact.id 并在此钉住。
		expect(byTitle("无 uuid 草稿")?.key.id).toBe("c-11");
	});
});
