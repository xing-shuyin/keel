import { describe, expect, it } from "vitest";
import { sessionKeyOf } from "../../../../shared/session";
import type { SessionRow, SessionRowsFrame } from "../../types";
import {
	conversationOrderTargets,
	findSessionRow,
	findSessionRowBySessionId,
	sessionRowsHasMoreByProject,
	splitSessionRows,
} from "./session-rows-split";

function row(engine: "pi" | "codex", id: string, over: Partial<SessionRow> = {}): SessionRow {
	return {
		key: sessionKeyOf(engine, id),
		project: "/proj/a",
		title: id,
		displayName: id,
		firstMessage: id,
		messageCount: 1,
		modified: 1,
		pinned: false,
		persisted: true,
		resident: false,
		activity: {},
		...over,
	};
}

const norm = (path: string) => path.toLowerCase().replace(/\/+$/, "");

describe("splitSessionRows（会话行帧 → 运行行 / 历史行）", () => {
	it("按 resident 分族，一条会话只落一族一个项目（跨项目重复 key 只认自己的 project）", () => {
		const frames: Record<string, SessionRowsFrame> = {
			"/proj/a": {
				rows: [
					row("pi", "live", { resident: true, project: "/proj/a" }),
					row("codex", "hist", { project: "/proj/a" }),
					row("codex", "other", { project: "/proj/b" }),
				],
			},
			"/proj/b": { rows: [row("codex", "other", { project: "/proj/b" })] },
		};
		const split = splitSessionRows(frames, norm);
		expect(split.running.map((r) => r.key.id)).toEqual(["live"]);
		expect(split.idle[norm("/proj/a")]?.map((r) => r.key.id)).toEqual(["hist"]);
		expect(split.idle[norm("/proj/b")]?.map((r) => r.key.id)).toEqual(["other"]);
	});
});

describe("splitSessionRows · 空白草稿", () => {
	it("空闲席位的空白对话不出行；当前对话 / 在跑 / 子代理 / 有标题的草稿仍保留", () => {
		const blank = { resident: true, title: "新对话", messageCount: 0, persisted: false } as const;
		const frames: Record<string, SessionRowsFrame> = {
			"/proj/a": {
				rows: [
					row("codex", "blank-idle", blank),
					row("codex", "blank-active", blank),
					row("codex", "blank-stream", { ...blank, activity: { streaming: true } }),
					row("codex", "blank-child", {
						...blank,
						lineage: { parent: { engine: "codex", id: "p" }, depth: 1, childCount: 0 },
					}),
					row("codex", "named-draft", { ...blank, title: "草稿" }),
				],
			},
		};
		expect(splitSessionRows(frames, norm, "blank-active").running.map((r) => r.key.id)).toEqual([
			"blank-active",
			"blank-stream",
			"blank-child",
			"named-draft",
		]);
		// 没给当前对话时连它也不出行：空白行只有“正被看着”才有意义。
		expect(splitSessionRows(frames, norm).running.map((r) => r.key.id)).toEqual([
			"blank-stream",
			"blank-child",
			"named-draft",
		]);
	});
});

describe("sessionRowsHasMoreByProject（分页下界只认行帧）", () => {
	it("只收 hasMore=true 的项目，键按项目归一化", () => {
		const frames: Record<string, SessionRowsFrame> = {
			"/proj/a/": { rows: [], hasMore: true },
			"/proj/b": { rows: [] },
		};
		expect(sessionRowsHasMoreByProject(frames, norm)).toEqual({ [norm("/proj/a/")]: true });
		expect(sessionRowsHasMoreByProject(undefined, norm)).toEqual({});
	});
});

describe("conversationOrderTargets / findSessionRow（排序目标与行查找来自行帧）", () => {
	it("排序目标从行来：rowId 作对话 id、key.id 作 sessionId、pi 才有 sessionFile、父子边折算成父行 rowId", () => {
		const child = row("pi", "u-child", {
			project: "/proj/a",
			lineage: { parent: { engine: "pi", id: "u-parent" }, depth: 1, childCount: 0 },
			address: "/s/child.jsonl",
		});
		const resident = row("pi", "u-parent", { project: "/proj/a", resident: true, editedAt: 100 });
		const codex = row("codex", "conv-9", { project: "/proj/b" });
		const targets = conversationOrderTargets({
			"/proj/a": { rows: [resident, child] },
			"/proj/b": { rows: [codex] },
		});
		const byId = new Map(targets.map((t) => [`${t.id}`, t]));
		expect(byId.get("u-parent")).toMatchObject({ cwd: "/proj/a", sessionId: "u-parent", editedAt: 100 });
		expect(byId.get("u-parent")?.sessionFile).toBeUndefined();
		expect(byId.get("u-child")).toMatchObject({
			sessionId: "u-child",
			sessionFile: "/s/child.jsonl",
			parentId: "u-parent",
		});
		expect(byId.get("conv-9")).toMatchObject({ cwd: "/proj/b", sessionId: "conv-9" });
		expect(byId.get("conv-9")?.sessionFile).toBeUndefined();
	});

	it("findSessionRow / findSessionRowBySessionId 认 key.id（大小写不敏感），未知 id 返回 undefined", () => {
		const resident = row("pi", "ABC-uuid", { resident: true });
		const frames = { "/proj/a": { rows: [resident] } };
		expect(findSessionRow(frames, "ABC-uuid")?.key.id).toBe("ABC-uuid");
		expect(findSessionRow(frames, "abc-uuid")?.key.id).toBe("ABC-uuid");
		expect(findSessionRow(frames, "c-3")).toBeUndefined();
		expect(findSessionRowBySessionId(frames, "ABC-uuid")?.key.id).toBe("ABC-uuid");
		expect(findSessionRowBySessionId(frames, "c-3")).toBeUndefined();
		expect(findSessionRow(undefined, "x")).toBeUndefined();
	});
});
