import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../shared/protocol.js";
import { sessionKeyOf } from "../shared/session.js";
import { LineageIndex } from "./lineage.js";
import { ResidencyRegistry } from "./residency.js";
import { buildSessionRows, emitSessionFrame } from "./session-frame.js";
import { SessionIndex, type SessionRecord, type SessionSource } from "./session-index.js";

const PROJECT = "/proj/alpha";
const A = sessionKeyOf("codex", "conv-a");
const B = sessionKeyOf("codex", "conv-b");

function rec(id: string, over: Partial<SessionRecord> = {}): SessionRecord {
	return {
		key: sessionKeyOf("codex", id),
		project: PROJECT,
		title: id,
		messageCount: 3,
		modified: 1_000,
		persisted: true,
		...over,
	};
}

function indexOf(records: SessionRecord[]): SessionIndex {
	const source: SessionSource = { engine: "codex", list: () => records };
	return new SessionIndex({ sources: [source] });
}

describe("SessionFrame（合成 SessionRow）", () => {
	it("resident 来自 ResidencyRegistry；lineage 来自 LineageIndex", () => {
		const index = indexOf([rec("conv-a"), rec("conv-b", { parent: A, depth: 1 })]);
		const residency = new ResidencyRegistry();
		residency.open(A);
		const lineage = new LineageIndex();
		lineage.setEdge(B, A, 1);

		const rows = buildSessionRows({ project: PROJECT, index, residency, lineage });
		const a = rows.find((r) => r.key.id === "conv-a")!;
		const b = rows.find((r) => r.key.id === "conv-b")!;
		expect(a.resident).toBe(true);
		expect(b.resident).toBe(false);
		expect(a.lineage).toEqual({ depth: 0, childCount: 1 });
		expect(b.lineage).toEqual({ parent: A, depth: 1, childCount: 0 });
	});

	it("没有父子关系时不出 lineage 字段", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("conv-a")]),
			residency: new ResidencyRegistry(),
			lineage: new LineageIndex(),
		});
		expect(rows[0].lineage).toBeUndefined();
	});

	it("activity 由引擎回调给；缺省是空对象", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("conv-a"), rec("conv-b")]),
			residency: new ResidencyRegistry(),
			activity: (key) => (key.id === "conv-a" ? { streaming: true } : undefined),
		});
		expect(rows.find((r) => r.key.id === "conv-a")!.activity).toEqual({ streaming: true });
		expect(rows.find((r) => r.key.id === "conv-b")!.activity).toEqual({});
	});

	it("displayName 缺省回落 title；空白 title 用默认名", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("conv-a", { title: "修登录" }), rec("conv-b", { title: "  " })]),
			residency: new ResidencyRegistry(),
		});
		expect(rows.find((r) => r.key.id === "conv-a")!.displayName).toBe("修登录");
		expect(rows.find((r) => r.key.id === "conv-b")!.displayName).toBe("新对话");
	});

	it("草稿行（persisted:false）也在行列表里，且按 key 唯一", () => {
		const index = indexOf([rec("conv-a")]);
		index.upsertDraft(rec("conv-a", { title: "内存里那条" }));
		index.upsertDraft(rec("draft-1", { persisted: false, messageCount: 0 }));
		const rows = buildSessionRows({ project: PROJECT, index, residency: new ResidencyRegistry() });
		expect(rows.map((r) => r.key.id)).toEqual(["conv-a", "draft-1"]);
		expect(rows[0].title).toBe("内存里那条");
		expect(rows[0].persisted).toBe(false);
		expect(rows[1].persisted).toBe(false);
	});

	it("分页截断时仍带齐已入帧父行的整族子代理", () => {
		const child = rec("child", { parent: A, depth: 1, modified: 900 });
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("conv-a"), rec("other", { modified: 950 }), child]),
			residency: new ResidencyRegistry(),
			limit: 1,
		});
		expect(rows.map((r) => r.key.id)).toEqual(["conv-a", "child"]);
	});

	it("父行尚未入帧时，子代理也不会被分页配额切掉", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("other", { modified: 1_100 }), rec("child", { parent: A, depth: 1, modified: 900 })]),
			residency: new ResidencyRegistry(),
			limit: 1,
		});
		expect(rows.map((r) => r.key.id)).toEqual(["other", "child"]);
	});

	it("limit=0 仍返回空帧", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			index: indexOf([rec("child", { parent: A, depth: 1 })]),
			residency: new ResidencyRegistry(),
			limit: 0,
		});
		expect(rows).toEqual([]);
	});

	it("emitSessionFrame 发 session_rows", () => {
		const sent: ServerMessage[] = [];
		emitSessionFrame(
			{ send: (m) => sent.push(m) },
			{ project: PROJECT, index: indexOf([rec("conv-a")]), residency: new ResidencyRegistry() },
		);
		expect(sent).toHaveLength(1);
		const frame = sent[0];
		expect(frame.type).toBe("session_rows");
		if (frame.type !== "session_rows") throw new Error("unreachable");
		expect(frame.project).toBe(PROJECT);
		expect(frame.rows).toHaveLength(1);
	});
});

describe("SessionFrame · 跨端 elsewhere 子代理血缘", () => {
	const PU = "aaaaaaaa-1111-4111-8111-111111111111";
	const parentFile = `/sessions/2026-12-25_${PU}.jsonl`;

	it("w.parentId 是持有方局部 convId 时也解析到父行 key.id（子在前父在后同样保留并挂父）", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			engine: "pi",
			index: indexOf([]),
			residency: new ResidencyRegistry(),
			elsewhere: [
				{
					engine: "pi",
					title: "子任务",
					cwd: PROJECT,
					isStreaming: true,
					owner: "owner-1",
					convId: "sa-child1",
					sessionId: "sa-child1",
					isSubagent: true,
					parentId: "c-1",
				},
				{
					engine: "pi",
					title: "父对话",
					cwd: PROJECT,
					isStreaming: false,
					owner: "owner-1",
					convId: "c-1",
					sessionId: PU,
					sessionFile: parentFile,
				},
			],
		});
		const parent = rows.find((r) => r.title === "父对话")!;
		const child = rows.find((r) => r.title === "子任务")!;
		expect(child).toBeDefined();
		expect(child.persisted).toBe(false);
		expect(child.lineage?.parent).toEqual({ engine: "pi", id: parent.key.id });
		expect(parent.lineage?.childCount).toBe(1);
	});

	it("父行已在本端行集里（合并 elsewhere）时子行挂到本端父行 key.id，不造重复父行", () => {
		const localKey = sessionKeyOf("pi", PU);
		const rows = buildSessionRows({
			project: PROJECT,
			engine: "pi",
			index: indexOf([rec(PU, { key: localKey, title: "父对话", address: parentFile })]),
			residency: new ResidencyRegistry(),
			elsewhere: [
				{
					engine: "pi",
					title: "子任务",
					cwd: PROJECT,
					isStreaming: true,
					owner: "owner-1",
					convId: "sa-child1",
					isSubagent: true,
					parentId: "c-1",
				},
				{
					engine: "pi",
					title: "父对话",
					cwd: PROJECT,
					isStreaming: true,
					owner: "owner-1",
					convId: "c-1",
					sessionId: PU,
					sessionFile: parentFile,
				},
			],
		});
		const parent = rows.find((r) => r.key.id === PU)!;
		expect(parent.activity.elsewhere).toBe("owner-1");
		const child = rows.find((r) => r.title === "子任务")!;
		expect(child.lineage?.parent?.id).toBe(parent.key.id);
	});
});

describe("SessionFrame · hasMore", () => {
	it("emitSessionFrame 把 hasMore 带进 session_rows 帧（缺省不带）", () => {
		const sent: ServerMessage[] = [];
		const index = indexOf([rec("conv-a")]);
		emitSessionFrame(
			{ send: (m) => sent.push(m) },
			{ project: PROJECT, index, residency: new ResidencyRegistry(), hasMore: true },
		);
		emitSessionFrame({ send: (m) => sent.push(m) }, { project: PROJECT, index, residency: new ResidencyRegistry() });
		const frames = sent.filter((m) => m.type === "session_rows");
		expect(frames[0]?.hasMore).toBe(true);
		expect(frames[1] && "hasMore" in frames[1] ? frames[1].hasMore : undefined).toBeUndefined();
	});
});

describe("SessionFrame · 收敛修复（同名 / limit / 精确身份 / 父缺失）", () => {
	const PI = "pi" as const;
	const SA = sessionKeyOf(PI, "sess-a");
	const SB = sessionKeyOf(PI, "sess-b");

	it("同名不同会话不合并：elsewhere 不按标题抢本地会话", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			engine: PI,
			index: indexOf([
				rec("sess-a", { key: SA, title: "修登录", address: "/s/a.jsonl" }),
				rec("sess-b", { key: SB, title: "修登录", address: "/s/b.jsonl" }),
			]),
			residency: new ResidencyRegistry(),
			elsewhere: [
				{
					engine: PI,
					title: "修登录",
					cwd: PROJECT,
					isStreaming: true,
					owner: "other",
					convId: "c-1",
					sessionFile: "/s/other.jsonl",
				},
			],
		});
		expect(rows).toHaveLength(3);
		expect(rows.find((r) => r.key.id === "sess-a")?.activity.elsewhere).toBeUndefined();
		expect(rows.find((r) => r.key.id === "sess-b")?.activity.elsewhere).toBeUndefined();
		const ext = rows.find((r) => r.activity.elsewhere === "other")!;
		expect(ext.title).toBe("修登录");
	});

	it("无 sessionFile 的同名 elsewhere 也不与本地草稿合并；仅 sessionId 精确匹配才合并", () => {
		const draft = rec("draft-uuid", { key: sessionKeyOf(PI, "draft-uuid"), title: "新对话", persisted: false });
		const rows = buildSessionRows({
			project: PROJECT,
			engine: PI,
			index: indexOf([draft]),
			residency: new ResidencyRegistry(),
			elsewhere: [
				{ engine: PI, title: "新对话", cwd: PROJECT, isStreaming: true, owner: "other", convId: "c-1" },
				{ engine: PI, title: "别的标题", cwd: PROJECT, isStreaming: false, owner: "other", sessionId: "draft-uuid" },
			],
		});
		expect(rows.filter((r) => r.key.id === "draft-uuid")).toHaveLength(1);
		expect(rows.find((r) => r.key.id === "draft-uuid")?.activity.elsewhere).toBe("other");
		expect(rows).toHaveLength(2);
	});

	it("limit=1：第 2 条本地会话在 elsewhere 运行时不产生双行，活动行豁免截断", () => {
		const index = indexOf([
			rec("sess-a", { key: SA, title: "第一条", modified: 200, address: "/s/a.jsonl" }),
			rec("sess-b", { key: SB, title: "第二条", modified: 100, address: "/s/b.jsonl" }),
		]);
		const rows = buildSessionRows({
			project: PROJECT,
			engine: PI,
			index,
			residency: new ResidencyRegistry(),
			limit: 1,
			elsewhere: [
				{ engine: PI, title: "第二条", cwd: PROJECT, isStreaming: true, owner: "other", sessionFile: "/s/b.jsonl" },
			],
		});
		expect(rows.filter((r) => r.key.id === "sess-b")).toHaveLength(1);
		expect(rows).toHaveLength(2);
		expect(rows.find((r) => r.key.id === "sess-b")?.activity).toMatchObject({ elsewhere: "other", streaming: true });
	});

	it("匹配到 limit 之外的本地行（无 elsewhere 合成行重复）；活动行不挤占非活动 limit 名额", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			engine: PI,
			index: indexOf([
				rec("a", { key: sessionKeyOf(PI, "a") }),
				rec("b", { key: sessionKeyOf(PI, "b") }),
				rec("c", { key: sessionKeyOf(PI, "c") }),
			]),
			residency: new ResidencyRegistry(),
			limit: 1,
			elsewhere: [
				{ engine: PI, title: "b", cwd: PROJECT, isStreaming: false, owner: "o", convId: "c-9", sessionId: "b" },
			],
		});
		// b 因 elsewhere 成为活动行保留；a 占满 limit=1；c 被截掉。
		expect(rows.map((r) => r.key.id).sort()).toEqual(["a", "b"]);
		expect(rows.filter((r) => r.key.id.startsWith("elsewhere:"))).toHaveLength(0);
	});

	it("w.parentSessionKey 优先于局部 parentId 按行 key 匹配父行", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			engine: PI,
			index: indexOf([
				rec("parent-real", { key: sessionKeyOf(PI, "parent-real"), address: "/s/p.jsonl" }),
				rec("parent-other", { key: sessionKeyOf(PI, "parent-other") }),
			]),
			residency: new ResidencyRegistry(),
			elsewhere: [
				{
					engine: PI,
					title: "子",
					cwd: PROJECT,
					isStreaming: true,
					owner: "o",
					convId: "child-1",
					isSubagent: true,
					parentId: "c-2",
					parentSessionKey: sessionKeyOf(PI, "parent-real"),
				},
			],
		});
		const child = rows.find((r) => r.title === "子")!;
		expect(child.lineage?.parent).toEqual({ engine: PI, id: "parent-real" });
		expect(rows.find((r) => r.key.id === "parent-real")?.lineage?.childCount).toBe(1);
	});

	it("父行不在结果集时子行保留且不设不可达 lineage.parent", () => {
		const rows = buildSessionRows({
			project: PROJECT,
			engine: PI,
			index: indexOf([rec("local", { key: SA })]),
			residency: new ResidencyRegistry(),
			limit: 1,
			elsewhere: [
				{
					engine: PI,
					title: "孤儿子",
					cwd: PROJECT,
					isStreaming: true,
					owner: "o",
					convId: "orphan",
					isSubagent: true,
					parentId: "missing-parent",
				},
			],
		});
		const orphan = rows.find((r) => r.title === "孤儿子");
		expect(orphan).toBeDefined();
		expect(orphan?.lineage?.parent).toBeUndefined();
	});
});
