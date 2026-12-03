import type { DatabaseSync } from "node:sqlite";
import { pathKind } from "./jsonl.js";

/**
 * 只读打开外部引擎的 SQLite 存储（agy / opencode 都用它存会话索引）。
 *
 * 两个约束：
 * 1. `node:sqlite` 在 Node 22.13 之前需要 flag，桌面壳里可能没有 —— 动态 import + 失败返回 `null`，
 *    让「这个引擎扫不了」退化成一条可读的 unavailable，而不是把整个服务打挂；
 * 2. 引擎进程可能正持有写锁（WAL），读不到就当作没有候选，绝不写对方的库。
 */
async function openReadonly(file: string): Promise<DatabaseSync | null> {
	if (pathKind(file) !== "file") return null;
	try {
		const module = await import("node:sqlite");
		return new module.DatabaseSync(file, { readOnly: true });
	} catch {
		return null;
	}
}

export type SqlRow = Record<string, unknown>;

export async function queryReadonly(
	file: string,
	sql: string,
	params: readonly (string | number)[] = [],
): Promise<SqlRow[] | null> {
	const db = await openReadonly(file);
	if (!db) return null;
	try {
		const statement = db.prepare(sql);
		const rows = statement.all(...params) as SqlRow[];
		return Array.isArray(rows) ? rows : [];
	} catch {
		return null;
	} finally {
		try {
			db.close();
		} catch {}
	}
}

export function sqlString(row: SqlRow, key: string): string {
	const value = row[key];
	return typeof value === "string" ? value : "";
}

export function sqlNumber(row: SqlRow, key: string): number {
	const value = row[key];
	return typeof value === "number" && Number.isFinite(value) ? value : Number(value) || 0;
}
