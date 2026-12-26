import { describe, expect, it } from "vitest";
import { sessionKeyId, sessionKeyOf } from "../../shared/session";
import { buildConversationRows, groupConversations } from "./conv-groups";
import type { SessionRow } from "./types";

function row(engine: "pi" | "codex", id: string, over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: sessionKeyOf(engine, id),
		project: "/proj/alpha",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1_000,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	};
}

describe("buildConversationRows（子代理徽标）", () => {
	it("子行不在行集里时按 lineage.childCount 出 hasKids / descendantCount", () => {
		const parent = row("pi", "p", { lineage: { depth: 0, childCount: 3 } });
		const rows = buildConversationRows([parent]);
		expect(rows).toHaveLength(1);
		expect(rows[0].hasKids).toBe(true);
		expect(rows[0].descendantCount).toBe(3);
	});

	it("子行在行集里时取两者较大值（跨引擎子行可能没计入 lineage）", () => {
		const parent = row("pi", "p", { lineage: { depth: 0, childCount: 1 } });
		const kid1 = row("codex", "k1", {
			lineage: { parent: sessionKeyOf("pi", "p"), depth: 1, childCount: 0 },
		});
		const kid2 = row("codex", "k2", {
			lineage: { parent: sessionKeyOf("pi", "p"), depth: 1, childCount: 0 },
		});
		const rows = buildConversationRows([parent, kid1, kid2]);
		expect(rows[0].hasKids).toBe(true);
		expect(rows[0].descendantCount).toBe(2);
	});

	it("折叠集合用稳定家族键：折叠后子行被隐藏", () => {
		const parent = row("pi", "p", { lineage: { depth: 0, childCount: 1 } });
		const kid = row("codex", "k", {
			lineage: { parent: sessionKeyOf("pi", "p"), depth: 1, childCount: 0 },
		});
		const open = buildConversationRows([parent, kid], new Set());
		expect(open.map((r) => r.c.key.id)).toEqual(["p", "k"]);
		const collapsed = buildConversationRows([parent, kid], new Set([sessionKeyId(parent.key)]));
		expect(collapsed.map((r) => r.c.key.id)).toEqual(["p"]);
		expect(collapsed[0].isCollapsed).toBe(true);
	});

	it("没有子行也没有 childCount 时不出徽标", () => {
		const rows = buildConversationRows([row("pi", "solo")]);
		expect(rows[0].hasKids).toBe(false);
		expect(rows[0].descendantCount).toBe(0);
	});
});

it("驻留父行按 key.id 父子边嵌套、同组归项目并按 key.id 折叠", () => {
	const PU = "aaaaaaaa-1111-4111-8111-111111111111";
	const parent = row(PU, { resident: true, lineage: { depth: 0, childCount: 1 } });
	const child = row("sa-child", {
		project: "/proj/alpha-worktree",
		persisted: false,
		lineage: { parent: sessionKeyOf("pi", PU), depth: 1, childCount: 0 },
	});
	const groups = groupConversations([parent, child], "/proj/alpha", PU);
	expect(groups).toHaveLength(1);
	expect(groups[0].cwd).toBe("/proj/alpha");
	const open = buildConversationRows(groups[0].convs, new Set());
	expect(open.map((r) => [r.c.key.id, r.depth])).toEqual([
		[PU, 0],
		["sa-child", 1],
	]);
	const collapsed = buildConversationRows(groups[0].convs, new Set([PU]));
	expect(collapsed.map((r) => r.c.key.id)).toEqual([PU]);
});

describe("子代理稳定家族身份", () => {
	it("跨引擎子代理按完整父 SessionKey 归到父项目，不认驻留 handleId", () => {
		const parent = row("pi", "parent-uuid", { handleId: "c-1", project: "/proj/parent" });
		const child = row("codex", "subconv-x", {
			project: "/proj/child",
			lineage: { parent: sessionKeyOf("pi", "parent-uuid"), depth: 1, childCount: 0 },
		});
		const groups = groupConversations([child, parent], "/proj/child", "c-1");
		expect(groups).toHaveLength(1);
		expect(groups[0].cwd).toBe("/proj/parent");
		expect(groups[0].convs.map((r) => r.key.id)).toEqual(["subconv-x", "parent-uuid"]);
	});

	it("驻留父行合并服务端子代理总数，不只统计已打开子代理", () => {
		const parent = row("pi", "parent-uuid", {
			resident: true,
			handleId: "c-1",
			lineage: { depth: 0, childCount: 5 },
		});
		const openedChild = row("codex", "subconv-open", {
			resident: true,
			lineage: { parent: parent.key, depth: 1, childCount: 0 },
		});
		const rows = buildConversationRows([parent, openedChild]);
		const parentItem = rows.find((item) => item.c.key.id === "parent-uuid")!;
		expect(parentItem.hasKids).toBe(true);
		expect(parentItem.descendantCount).toBe(5);
	});

	it("父行从历史 UUID 切到驻留 handleId 后，折叠键仍保持稳定", () => {
		const parent = row("pi", "parent-uuid", { handleId: "c-1", resident: true });
		const child = row("codex", "subconv-x", {
			lineage: { parent: sessionKeyOf("pi", "parent-uuid"), depth: 1, childCount: 0 },
		});
		const collapsed = new Set([sessionKeyId(parent.key)]);
		expect(buildConversationRows([parent, child], collapsed).map((item) => item.c.key.id)).toEqual(["parent-uuid"]);
		expect(
			buildConversationRows([{ ...parent, handleId: undefined }, child], collapsed).map((item) => item.c.key.id),
		).toEqual(["parent-uuid"]);
	});
});
