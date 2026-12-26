import { describe, expect, it } from "vitest";
import type { SessionRow } from "../../types";
import { sessionKeyId, sessionKeyOf } from "../../../../shared/session";
import { buildProjectBlocks, filterProjectTreeViews } from "./project-tree";
import type { ConvRowItem } from "../../conv-groups";

const SCOPE = "all:/proj/alpha";

function row(id: string, over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: sessionKeyOf("pi", id),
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

function item(r: SessionRow, depth = 0): ConvRowItem {
	return {
		c: r,
		depth,
		hasKids: false,
		isCollapsed: false,
		descendantCount: 0,
		hasStreaming: false,
		hasError: false,
		hasQuestion: false,
	};
}

describe("buildProjectBlocks（一条会话一行）", () => {
	it("同一会话不会出两块（打开行与历史行互斥）", () => {
		const blocks = buildProjectBlocks([item(row("a", { resident: true }))], [row("b")], SCOPE);
		const ids = blocks.map((b) => (b.kind === "conversation" ? b.target.key.id : b.target.key.id));
		expect(ids).toEqual(["a", "b"]);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("pinned 优先（族内按排序单源）", () => {
		const blocks = buildProjectBlocks(
			[],
			[row("older-pinned", { pinned: true, modified: 100 }), row("newer", { modified: 900 })],
			SCOPE,
		);
		expect(blocks.map((b) => b.target.key.id)).toEqual(["older-pinned", "newer"]);
	});

	it("新空白对话恒置顶（排在置顶与最近历史之前）", () => {
		const blank = row("new-blank", {
			title: "新对话",
			displayName: "新对话",
			firstMessage: "",
			messageCount: 0,
			persisted: false,
			resident: true,
			modified: 0,
		});
		const blocks = buildProjectBlocks(
			[item(blank)],
			[row("pinned-hist", { pinned: true, editedAt: 5_000 }), row("recent-hist", { editedAt: 9_000 })],
			SCOPE,
		);
		expect(blocks.map((b) => b.target.key.id)).toEqual(["new-blank", "pinned-hist", "recent-hist"]);
	});

	it("血缘嵌套：子块挂在父块后面，并按父的 depth 推子行 depth", () => {
		const parent = row("parent", { resident: true });
		const child = row("child", { lineage: { parent: parent.key, depth: 1, childCount: 0 } });
		const blocks = buildProjectBlocks([item(parent), item(child, 0)], [], SCOPE);
		expect(blocks.map((b) => b.target.key.id)).toEqual(["parent", "child"]);
	});

	it("父块折叠时整族隐藏", () => {
		const parent = row("parent", { resident: true });
		const child = row("child", { lineage: { parent: parent.key, depth: 1, childCount: 0 } });
		const blocks = buildProjectBlocks([item(parent), item(child)], [], SCOPE, new Set([sessionKeyId(parent.key)]));
		expect(blocks.map((b) => b.target.key.id)).toEqual(["parent"]);
	});

	it("驻留父行接入历史子代理块后恢复折叠徽标和完整计数", () => {
		const parent = row("parent", {
			resident: true,
			lineage: { depth: 0, childCount: 2 },
		});
		const children = [
			row("child-a", { lineage: { parent: parent.key, depth: 1, childCount: 0 } }),
			row("child-b", { lineage: { parent: parent.key, depth: 1, childCount: 0 } }),
		];
		const blocks = buildProjectBlocks([item(parent)], children, SCOPE);
		expect(blocks.map((b) => b.target.key.id)).toEqual(["parent", "child-a", "child-b"]);
		const parentBlock = blocks[0];
		if (parentBlock.kind !== "conversation") throw new Error("parent block missing");
		expect(parentBlock.rows[0].hasKids).toBe(true);
		expect(parentBlock.rows[0].descendantCount).toBe(2);

		const collapsed = buildProjectBlocks([item(parent)], children, SCOPE, new Set([sessionKeyId(parent.key)]));
		expect(collapsed.map((b) => b.target.key.id)).toEqual(["parent"]);
	});

	it("父帧未到时孤儿子代理不单独出现在会话列表", () => {
		const orphan = row("subconv-x", {
			key: sessionKeyOf("codex", "subconv-x"),
			lineage: { parent: sessionKeyOf("pi", "parent-not-loaded"), depth: 1, childCount: 0 },
		});
		const blocks = buildProjectBlocks([item(orphan)], [], SCOPE);
		expect(blocks).toEqual([]);
	});

	it("跨引擎子帧先到也会重新挂到后到的稳定父键下", () => {
		const parent = row("parent-uuid", { key: sessionKeyOf("pi", "parent-uuid"), resident: true });
		const child = row("subconv-x", {
			key: sessionKeyOf("codex", "subconv-x"),
			lineage: { parent: sessionKeyOf("pi", "parent-uuid"), depth: 1, childCount: 0 },
		});
		const blocks = buildProjectBlocks([item(child, 0), item(parent)], [], SCOPE);
		expect(blocks.map((b) => b.target.key.id)).toEqual(["parent-uuid", "subconv-x"]);
	});

	it("驻留子代理会拉起被历史分页裁掉的父块，整族一起显示", () => {
		const parent = row("parent", {
			editedAt: 100,
			lineage: { depth: 0, childCount: 2 },
		});
		const runningChild = row("running-child", {
			resident: true,
			editedAt: 900,
			lineage: { parent: parent.key, depth: 1, childCount: 0 },
		});
		const historyChild = row("history-child", {
			editedAt: 50,
			lineage: { parent: parent.key, depth: 1, childCount: 0 },
		});
		const idle = [
			...["h1", "h2", "h3", "h4", "h5"].map((id, i) => row(id, { editedAt: 5_000 - i * 100 })),
			parent,
			historyChild,
		];
		const orderedBlocks = buildProjectBlocks([item(runningChild)], idle, SCOPE);
		const views = filterProjectTreeViews({
			projectTreeModel: [
				{
					serverHasMore: false,
					p: { path: "/proj/alpha", name: "alpha" } as any,
					pNorm: "/proj/alpha",
					active: true,
					isCollapsed: false,
					isLoadingSessions: false,
					pRunningRows: [item(runningChild)],
					idleSessions: idle,
					orderedBlocks,
					maxVisible: 5,
					idleQuota: 4,
					hasMore: true,
					actuallyRunningCount: 0,
					unreadCount: 0,
				},
			],
			envFilter: "all",
			filterText: "",
			parseProjectEnv: (_path, name) => ({ isRemote: false, label: name }),
			projectDisplayName: (p) => p.name ?? "",
			renameOverrides: {},
			displayName: (s) => s.displayName,
		});
		const ids = views[0]?.orderedBlocks.map((b) => b.target.key.id) ?? [];
		expect(ids).toContain("running-child");
		expect(ids).toContain("parent");
		expect(ids).toContain("history-child");
		expect(ids).not.toContain("h5");
		expect(ids.indexOf("parent")).toBeLessThan(ids.indexOf("running-child"));
	});
});
