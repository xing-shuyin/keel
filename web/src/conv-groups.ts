import { normalizeSessionPathKey } from "./path-key";
import type { SessionRow } from "./types";
import { rowFamilyId, rowId, rowParentFamilyId } from "./features/sidebar/session-row-view";

interface ConvGroup {
	cwd: string;
	isCurrent: boolean;
	convs: SessionRow[];
}

export function groupConversations(list: SessionRow[], currentCwd: string, activeConversationId: string): ConvGroup[] {
	const byFamilyId = new Map(list.map((c) => [rowFamilyId(c), c]));
	const resolvedCwds = new Map<string, string>();
	const groupCwdOf = (c: SessionRow): string => {
		const path: SessionRow[] = [];
		const positions = new Map<string, number>();
		let current = c;
		let groupCwd: string;
		for (;;) {
			const familyId = rowFamilyId(current);
			const cached = resolvedCwds.get(familyId);
			if (cached !== undefined) {
				groupCwd = cached;
				break;
			}
			const cycleStart = positions.get(familyId);
			if (cycleStart !== undefined) {
				const cycle = path.slice(cycleStart);
				const anchor = cycle.reduce((a, b) => (rowFamilyId(a) < rowFamilyId(b) ? a : b));
				groupCwd = anchor.project;
				break;
			}
			positions.set(familyId, path.length);
			path.push(current);
			const parentFamilyId = rowParentFamilyId(current);
			const parent = parentFamilyId ? byFamilyId.get(parentFamilyId) : undefined;
			if (!parent) {
				groupCwd = current.project;
				break;
			}
			current = parent;
		}
		for (const ancestor of path) resolvedCwds.set(rowFamilyId(ancestor), groupCwd);
		return groupCwd;
	};
	const activeConv = list.find((c) => rowId(c) === activeConversationId);
	const effectiveCwd = activeConv ? groupCwdOf(activeConv) : currentCwd;
	const effectiveKey = normalizeSessionPathKey(effectiveCwd);

	const byCwd = new Map<string, { cwd: string; convs: SessionRow[] }>();
	for (const c of list) {
		const groupCwd = groupCwdOf(c);
		const key = normalizeSessionPathKey(groupCwd) || groupCwd;
		const existing = byCwd.get(key);
		if (existing) existing.convs.push(c);
		else byCwd.set(key, { cwd: groupCwd, convs: [c] });
	}
	const groups: ConvGroup[] = [...byCwd.entries()].map(([key, { cwd, convs }]) => ({
		cwd,
		isCurrent: effectiveKey ? key === effectiveKey : cwd === effectiveCwd,
		convs,
	}));
	groups.sort((a, b) => (a.isCurrent ? -1 : b.isCurrent ? 1 : a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0));
	return groups;
}

export interface ConvRowItem {
	c: SessionRow;
	depth: number;
	/**
	 * 同一份转录的历史行带来的两个事实（`buildProjectTreeModel` 用项目身份索引一次性填好）：
	 * `matchedModified` 让行时间取运行/历史两边最新，`parentSessionPath` 是「从哪条会话分叉出来」。
	 * 放在这里而不是让行自己去 `sessions` 里 `find()`：那是 O(n·m)，而且会另写一套身份比较。
	 */
	matchedModified?: number;
	parentSessionPath?: string;
	hasKids: boolean;
	isCollapsed: boolean;
	descendantCount: number;
	hasStreaming: boolean;
	hasError: boolean;
	hasQuestion: boolean;
}

export function buildConversationRows(convs: SessionRow[], collapsedParentIds: Set<string> = new Set()): ConvRowItem[] {
	const byFamilyId = new Map(convs.map((x) => [rowFamilyId(x), x]));
	const kids = new Map<string, SessionRow[]>();
	const roots: SessionRow[] = [];

	for (const x of convs) {
		const parentFamilyId = rowParentFamilyId(x);
		if (parentFamilyId && byFamilyId.has(parentFamilyId)) {
			const arr = kids.get(parentFamilyId) ?? [];
			arr.push(x);
			kids.set(parentFamilyId, arr);
		} else {
			roots.push(x);
		}
	}

	const getDescendants = (id: string): SessionRow[] => {
		const res: SessionRow[] = [];
		const queue = [...(kids.get(id) ?? [])];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const item = queue.shift()!;
			const familyId = rowFamilyId(item);
			if (visited.has(familyId)) continue;
			visited.add(familyId);
			res.push(item);
			const sub = kids.get(familyId);
			if (sub) queue.push(...sub);
		}
		return res;
	};

	const rows: ConvRowItem[] = [];
	const seen = new Set<string>();
	const hidden = new Set<string>();

	const append = (c: SessionRow, depth: number) => {
		const familyId = rowFamilyId(c);
		if (seen.has(familyId) || hidden.has(familyId)) return;
		seen.add(familyId);

		const myKids = kids.get(familyId) ?? [];
		const serverChildCount = c.lineage?.childCount ?? 0;
		const hasKids = myKids.length > 0 || serverChildCount > 0;
		const isCollapsed =
			hasKids &&
			(collapsedParentIds.has(familyId) || collapsedParentIds.has(rowId(c)) || collapsedParentIds.has(c.key.id));

		let descendantCount = 0;
		let hasStreaming = false;
		let hasError = false;
		let hasQuestion = false;

		if (hasKids) {
			const descendants = getDescendants(familyId);
			descendantCount = Math.max(descendants.length, serverChildCount);
			hasStreaming = descendants.some((d) => d.activity.streaming === true);
			hasError = descendants.some((d) => Boolean(d.badges?.error));
			hasQuestion = descendants.some((d) => d.activity.question !== undefined);

			if (isCollapsed) {
				for (const d of descendants) hidden.add(rowFamilyId(d));
			}
		}

		rows.push({
			c,
			depth,
			hasKids,
			isCollapsed,
			descendantCount,
			hasStreaming,
			hasError,
			hasQuestion,
		});

		if (!isCollapsed) {
			for (const child of myKids) append(child, depth + 1);
		}
	};

	for (const root of roots) append(root, 0);
	for (const orphan of convs) append(orphan, 0);

	return rows;
}
