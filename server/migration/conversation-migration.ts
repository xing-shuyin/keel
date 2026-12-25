/**
 * 旧对话一次性迁移（升级后自动跑，幂等）。
 *
 * 覆盖两类「升级后默认读不到」的老数据：
 * 1. **老布局的通用引擎会话**：`<stateDir>/universal-sessions/<hash>/*.json`（没有引擎层）。
 *    新布局是 `universal-sessions/<engine>/<hash>/*.json`，原来只在用户点开那个项目时懒迁移
 *    （`UniversalSessionStore.importLegacy`）。这里一次性全量搬完，用户升级后不必逐个打开项目。
 * 2. **`client-state.json` 里的 `__global__.sessionTitles`**：老版本把会话标题存在这里
 *    （`{ [normCwd]: { [sessionKey]: title } }`），现在标题已改存会话自身（通用引擎 `conv.title`、
 *    pi 转录里的 `session_info`）。不恢复的话升级后标题全丢。
 *
 * 安全约束：先做原子备份再写、绝不删原数据（`sessionTitles` 保留在 client-state 里）、
 * 只补空/默认/与首条消息一致的标题（除非 `overwriteExisting`）、逐条隔离失败、marker 幂等。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDefaultConversationTitle } from "../../shared/session.js";
import { normalizePathKey } from "../core/runtime/projects-schema.js";
import type { UniversalConversation } from "../universal/universal-types.js";

/** `UniversalSessionStore` 中迁移需要的最小面（测试可注入假实现）。 */
export interface UniversalSessionStoreLike {
	listAllConversations(): UniversalConversation[];
	saveConversation(cwd: string, conv: UniversalConversation): Promise<void>;
	/** 全量搬迁老布局会话（不等用户打开项目）；返回搬进与未能定位 cwd 的条数。 */
	importAllLegacyConversations(): { imported: number; pending: number };
}

export interface PiSessionTitlesLike {
	findFileByPathOrId(key: string): string | undefined;
	readTitle(file: string): Promise<string | undefined> | string | undefined;
	writeTitle(file: string, title: string): Promise<void>;
}

export interface ConversationMigrationDeps {
	stateDir: string;
	/** 默认 `<stateDir>/client-state.json`。 */
	clientStateFile?: string;
	/** 各通用引擎的会话库（每个引擎一个 store）。 */
	sessionStores?: UniversalSessionStoreLike[];
	/** pi 转录标题读写（缺省则不恢复 pi 标题）。 */
	piSessions?: PiSessionTitlesLike;
	logger?: (msg: string) => void;
}

export interface ConversationMigrationReport {
	skipped: boolean;
	reason?: string;
	legacyTitlesFound: number;
	universalTitlesRestored: number;
	piTitlesRestored: number;
	legacySessionsImported: number;
	legacySessionsPending: number;
	backupFile?: string;
	migratedAt?: string;
}

interface MigrationMarker {
	version: 1;
	completedAt: string;
	stats: Omit<ConversationMigrationReport, "skipped" | "reason" | "migratedAt">;
}

interface LegacyTitleEntry {
	convKey: string;
	normCwd: string;
	title: string;
}

export function migrationMarkerPath(stateDir: string): string {
	return join(stateDir, "conversation-migration-v1.json");
}

function atomicWriteJson(filePath: string, data: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
	renameSync(tmp, filePath);
}

function log(deps: ConversationMigrationDeps, msg: string): void {
	try {
		deps.logger?.(`[conversation-migration] ${msg}`);
	} catch {
		// 日志回调异常不影响迁移
	}
}

function firstUserText(conv: UniversalConversation): string {
	const msgs = Array.isArray(conv.messages) ? conv.messages : [];
	for (const m of msgs) {
		const msg = m as { role?: unknown; content?: unknown };
		if (msg.role !== "user") continue;
		if (typeof msg.content === "string") {
			const text = msg.content.trim();
			if (text) return text;
			continue;
		}
		if (Array.isArray(msg.content)) {
			const text = msg.content
				.map((part) =>
					part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
						? (part as { text: string }).text
						: "",
				)
				.join(" ")
				.trim();
			if (text) return text;
		}
	}
	return "";
}

/** 标题是否「可以补」：空 / 默认标题 / 与首条用户消息截断一致（说明是自动生成的）。 */
function isOverridableTitle(current: string | undefined, conv?: UniversalConversation): boolean {
	const t = (current ?? "").trim();
	if (isDefaultConversationTitle(t)) return true;
	if (conv) {
		const first = firstUserText(conv);
		if (first && (first.slice(0, 20) === t || first.slice(0, 30) === t || first.slice(0, 40) === t)) return true;
	}
	return false;
}

function looksLikePathKey(key: string): boolean {
	return /\.jsonl$/i.test(key) || /^[a-zA-Z]:[\\/]/.test(key) || key.startsWith("/") || key.startsWith("\\\\");
}

function resolvePiFile(key: string, pi: PiSessionTitlesLike): string | undefined {
	const candidates = [key];
	if (key.includes("/") || key.includes("\\")) {
		candidates.push(key.replace(/\//g, "\\"), key.replace(/\\/g, "/"));
	}
	for (const candidate of candidates) {
		try {
			const found = pi.findFileByPathOrId(candidate);
			if (found) return found;
		} catch {
			// 单个候选失败不影响其他候选
		}
	}
	return undefined;
}

/** 读老 `sessionTitles`：`{ [normCwd]: { [sessionKey]: title } }`。读不到一律当空，不抛。 */
function readLegacyTitles(
	clientStateFile: string,
	deps: ConversationMigrationDeps,
): { entries: LegacyTitleEntry[]; raw: Record<string, Record<string, string>> } {
	const raw: Record<string, Record<string, string>> = {};
	const entries: LegacyTitleEntry[] = [];
	if (!existsSync(clientStateFile)) return { entries, raw };
	try {
		const parsed = JSON.parse(readFileSync(clientStateFile, "utf8")) as Record<string, unknown>;
		const globalEntry = (parsed?.__global__ ?? {}) as Record<string, unknown>;
		const st = globalEntry.sessionTitles;
		if (!st || typeof st !== "object" || Array.isArray(st)) return { entries, raw };
		for (const [cwdKey, map] of Object.entries(st as Record<string, unknown>)) {
			if (!map || typeof map !== "object" || Array.isArray(map)) continue;
			const cleaned: Record<string, string> = {};
			for (const [convKey, title] of Object.entries(map as Record<string, unknown>)) {
				if (typeof title !== "string") continue;
				const trimmed = title.trim();
				if (!trimmed) continue;
				cleaned[convKey] = trimmed;
				entries.push({ convKey, normCwd: cwdKey, title: trimmed });
			}
			if (Object.keys(cleaned).length > 0) raw[cwdKey] = cleaned;
		}
	} catch (err) {
		log(deps, `client-state unreadable, treating sessionTitles as empty: ${String(err)}`);
		return { entries: [], raw: {} };
	}
	return { entries, raw };
}

function collectConversations(stores: readonly UniversalSessionStoreLike[], deps: ConversationMigrationDeps) {
	const out: Array<{ store: UniversalSessionStoreLike; conv: UniversalConversation }> = [];
	for (const store of stores) {
		let list: UniversalConversation[] = [];
		try {
			list = store.listAllConversations();
		} catch (err) {
			log(deps, `listAllConversations failed: ${String(err)}`);
			continue;
		}
		if (!Array.isArray(list)) continue;
		for (const conv of list) {
			if (conv && typeof conv.id === "string") out.push({ store, conv });
		}
	}
	return out;
}

export async function migrateLegacyConversations(
	deps: ConversationMigrationDeps,
	opts?: { force?: boolean; overwriteExisting?: boolean },
): Promise<ConversationMigrationReport> {
	const stateDir = deps.stateDir;
	const clientStateFile = deps.clientStateFile || join(stateDir, "client-state.json");
	const markerFile = migrationMarkerPath(stateDir);
	const backupFile = `${clientStateFile}.pre-conv-migration-v1.bak`;
	const titlesBackupFile = join(stateDir, "session-titles-legacy-backup.json");

	const emptyReport = (over: Partial<ConversationMigrationReport> = {}): ConversationMigrationReport => ({
		skipped: false,
		legacyTitlesFound: 0,
		universalTitlesRestored: 0,
		piTitlesRestored: 0,
		legacySessionsImported: 0,
		legacySessionsPending: 0,
		...over,
	});

	if (!opts?.force && existsSync(markerFile)) {
		try {
			const marker = JSON.parse(readFileSync(markerFile, "utf8")) as Partial<MigrationMarker>;
			if (marker && marker.version === 1) {
				return emptyReport({ skipped: true, reason: "already_migrated", migratedAt: marker.completedAt });
			}
		} catch (err) {
			log(deps, `marker unreadable, re-running migration: ${String(err)}`);
		}
	}

	const stores = deps.sessionStores ?? [];
	const { entries: legacyEntries, raw: rawTitles } = readLegacyTitles(clientStateFile, deps);

	// 1. 全量搬迁老布局的通用引擎会话（不等用户点开项目）
	let sessionsImported = 0;
	let sessionsPending = 0;
	for (const store of stores) {
		try {
			const res = store.importAllLegacyConversations();
			sessionsImported += res?.imported ?? 0;
			sessionsPending += res?.pending ?? 0;
		} catch (err) {
			log(deps, `importAllLegacyConversations failed: ${String(err)}`);
		}
	}

	if (legacyEntries.length === 0 && sessionsImported === 0 && sessionsPending === 0) {
		return emptyReport({ skipped: true, reason: "no_legacy_data", migratedAt: new Date().toISOString() });
	}

	// 2. 首次需要迁移时做原子备份（已存在不覆盖，保留最初快照）
	try {
		mkdirSync(stateDir, { recursive: true });
		if (existsSync(clientStateFile) && !existsSync(backupFile)) {
			const tmpBak = `${backupFile}.${process.pid}.tmp`;
			copyFileSync(clientStateFile, tmpBak);
			renameSync(tmpBak, backupFile);
		}
		if (!existsSync(titlesBackupFile)) atomicWriteJson(titlesBackupFile, rawTitles);
	} catch (err) {
		log(deps, `backup warning: ${String(err)}`);
	}

	const report = emptyReport({
		legacyTitlesFound: legacyEntries.length,
		legacySessionsImported: sessionsImported,
		legacySessionsPending: sessionsPending,
		backupFile: existsSync(backupFile) ? backupFile : undefined,
	});
	const overwrite = opts?.overwriteExisting === true;

	// 3. 通用引擎标题：按 convKey 命中会话（同 id 多条时用 cwd 消歧）
	const conversations = collectConversations(stores, deps);
	const byId = new Map<string, Array<{ store: UniversalSessionStoreLike; conv: UniversalConversation }>>();
	for (const item of conversations) {
		const arr = byId.get(item.conv.id) ?? [];
		arr.push(item);
		byId.set(item.conv.id, arr);
	}
	const pendingWrites = new Map<UniversalConversation, { store: UniversalSessionStoreLike; title: string }>();
	for (const entry of legacyEntries) {
		if (looksLikePathKey(entry.convKey)) continue;
		const hits = byId.get(entry.convKey) ?? [];
		const targets =
			hits.length <= 1
				? hits
				: hits.filter((h) => normalizePathKey(h.conv.cwd || "") === normalizePathKey(entry.normCwd));
		for (const { store, conv } of targets) {
			if (pendingWrites.has(conv)) continue;
			if (!overwrite && !isOverridableTitle(conv.title, conv)) continue;
			pendingWrites.set(conv, { store, title: entry.title });
		}
	}
	for (const [conv, { store, title }] of pendingWrites) {
		try {
			await store.saveConversation(conv.cwd || "", { ...conv, title });
			report.universalTitlesRestored++;
		} catch (err) {
			log(deps, `saveConversation failed for ${conv.id}: ${String(err)}`);
		}
	}

	// 4. pi 标题：老键是转录路径（含正反斜杠两种写法）
	if (deps.piSessions) {
		for (const entry of legacyEntries) {
			if (!looksLikePathKey(entry.convKey)) continue;
			try {
				const file = resolvePiFile(entry.convKey, deps.piSessions);
				if (!file || !existsSync(file)) continue;
				const currentTitle = await deps.piSessions.readTitle(file);
				if (!overwrite && !isOverridableTitle(currentTitle)) continue;
				await deps.piSessions.writeTitle(file, entry.title);
				report.piTitlesRestored++;
			} catch (err) {
				log(deps, `pi title restore failed for ${entry.convKey}: ${String(err)}`);
			}
		}
	}

	const migratedAt = new Date().toISOString();
	report.migratedAt = migratedAt;
	const marker: MigrationMarker = {
		version: 1,
		completedAt: migratedAt,
		stats: {
			legacyTitlesFound: report.legacyTitlesFound,
			universalTitlesRestored: report.universalTitlesRestored,
			piTitlesRestored: report.piTitlesRestored,
			legacySessionsImported: report.legacySessionsImported,
			legacySessionsPending: report.legacySessionsPending,
			...(report.backupFile ? { backupFile: report.backupFile } : {}),
		},
	};
	try {
		atomicWriteJson(markerFile, marker);
	} catch (err) {
		log(deps, `failed to write migration marker: ${String(err)}`);
		throw err;
	}

	return report;
}
