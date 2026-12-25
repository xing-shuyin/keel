/**
 * 启动期旧对话迁移的宿主装配（纯模块，可单测）。
 *
 * 把 `server/migration/conversation-migration.ts` 需要的依赖接成真实实现：
 * - `sessionStores`：每个通用引擎一个 `UniversalSessionStore`（老布局全量搬迁 + 标题恢复）；
 * - `piSessions`：pi 转录的标题读写（`session_info` 记录），按路径或会话 uuid 定位文件。
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { renameSessionFile, readSessionName } from "../core/runtime/adapters/sdk/session-info.js";
import { piSessionIdFromFile } from "../core/runtime/app/session-rows.js";
import { normalizePathKey } from "../core/runtime/projects-schema.js";
import { piSessionsRoot } from "../core/runtime/session-search.js";
import { UNIVERSAL_SESSION_ENGINES } from "../session-directory.js";
import { UniversalSessionStore } from "../universal/session-store.js";
import {
	migrateLegacyConversations,
	type ConversationMigrationDeps,
	type ConversationMigrationReport,
	type PiSessionTitlesLike,
} from "./conversation-migration.js";

/** 扫 pi 转录目录（agentDir/sessions、agentDir/bot-sessions、$PI_CODING_AGENT_SESSION_DIR）。 */
function scanPiSessionFiles(agentDir: string): string[] {
	const roots = [join(agentDir, "sessions"), join(agentDir, "bot-sessions")];
	const extra = piSessionsRoot();
	if (extra) roots.push(extra);
	const out: string[] = [];
	const walk = (dir: string, depth: number): void => {
		if (depth > 3) return;
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const full = join(dir, name);
			let isDir = false;
			try {
				isDir = statSync(full).isDirectory();
			} catch {
				continue;
			}
			if (isDir) walk(full, depth + 1);
			else if (name.toLowerCase().endsWith(".jsonl")) out.push(full);
		}
	};
	for (const root of roots) walk(root, 0);
	return out;
}

/** 用真实 pi 转录实现 `PiSessionTitlesLike`（路径键按归一化路径命中，uuid 键按会话 id 命中）。 */
export function createPiSessionTitles(agentDir: string): PiSessionTitlesLike {
	const files = scanPiSessionFiles(agentDir);
	const byPath = new Map<string, string>();
	const byId = new Map<string, string>();
	for (const file of files) {
		byPath.set(normalizePathKey(resolve(file)), file);
		const id = piSessionIdFromFile(file)?.toLowerCase();
		if (id) byId.set(id, file);
	}
	return {
		findFileByPathOrId(key: string): string | undefined {
			const norm = normalizePathKey(resolve(key));
			const direct = byPath.get(norm);
			if (direct) return direct;
			if (existsSync(key)) return key;
			const id = key
				.trim()
				.replace(/\\/g, "/")
				.split("/")
				.pop()
				?.replace(/\.jsonl$/i, "")
				.toLowerCase();
			return id ? byId.get(id) : undefined;
		},
		readTitle: (file: string) => readSessionName(file),
		writeTitle: async (file: string, title: string): Promise<void> => {
			await renameSessionFile({ sessionFile: file, title });
		},
	};
}

/** 装配启动期迁移依赖（每个通用引擎一个会话库 + pi 标题读写）。 */
export function createConversationMigrationDeps(opts: {
	dataDir: string;
	agentDir: string;
	logger?: (msg: string) => void;
}): ConversationMigrationDeps {
	const stores = UNIVERSAL_SESSION_ENGINES.map((engine) => {
		const store = new UniversalSessionStore(opts.dataDir, engine);
		const knownEngines = UNIVERSAL_SESSION_ENGINES.filter((e) => e !== engine);
		return {
			listAllConversations: () => store.listAllConversations(),
			saveConversation: (cwd: string, conv: Parameters<UniversalSessionStore["saveConversation"]>[1]) =>
				store.saveConversation(cwd, conv),
			importAllLegacyConversations: () => store.importAllLegacyConversations(knownEngines, "claude"),
		};
	});
	return {
		stateDir: opts.dataDir,
		clientStateFile: join(opts.dataDir, "client-state.json"),
		sessionStores: stores,
		piSessions: createPiSessionTitles(opts.agentDir),
		...(opts.logger ? { logger: opts.logger } : {}),
	};
}

/** 启动入口：跑一次旧对话迁移（幂等，失败只记日志，绝不让服务起不来）。 */
export async function runConversationMigration(opts: {
	dataDir: string;
	agentDir: string;
	logger?: (msg: string) => void;
}): Promise<ConversationMigrationReport | undefined> {
	try {
		const deps = createConversationMigrationDeps(opts);
		const report = await migrateLegacyConversations(deps);
		if (!report.skipped) {
			opts.logger?.(
				`[conversation-migration] 已迁移旧对话：通用会话 ${report.legacySessionsImported} 条` +
					`（待补 cwd ${report.legacySessionsPending} 条），通用标题 ${report.universalTitlesRestored} 条，` +
					`pi 标题 ${report.piTitlesRestored} 条`,
			);
		}
		return report;
	} catch (err) {
		opts.logger?.(`[conversation-migration] 迁移失败（不影响启动）：${String(err)}`);
		return undefined;
	}
}
