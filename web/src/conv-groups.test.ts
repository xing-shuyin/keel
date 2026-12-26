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
