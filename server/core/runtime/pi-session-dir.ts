import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isInsideRoots } from "./path-boundary.js";
import { normalizePathKey } from "./projects-schema.js";

export const PI_SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

export interface ResolvePiSessionDirOptions {
	env?: NodeJS.ProcessEnv;
	agentDir?: string;
	homeDir?: string;
}

function normalizePiPathInput(raw: string, homeDir: string): string {
	const trimmed = raw.trim();
	if (trimmed === "~") return homeDir;
	if (trimmed.startsWith("~/") || (process.platform === "win32" && trimmed.startsWith("~\\"))) {
		return join(homeDir, trimmed.slice(2));
	}
	if (/^file:\/\//i.test(trimmed)) {
		try {
			return fileURLToPath(trimmed);
		} catch {
			return trimmed;
		}
	}
	return trimmed;
}

function resolveInBase(raw: string, baseDir: string, homeDir: string): string | undefined {
	const normalized = normalizePiPathInput(raw, homeDir);
	if (!normalized || normalized.includes("\0")) return undefined;
	try {
		return isAbsolute(normalized) ? resolve(normalized) : resolve(baseDir, normalized);
	} catch {
		return undefined;
	}
}

function readSettingsSessionDir(settingsFile: string): string | undefined {
	try {
		const raw: unknown = JSON.parse(readFileSync(settingsFile, "utf8"));
		if (!raw || typeof raw !== "object") return undefined;
		const dir = (raw as { sessionDir?: unknown }).sessionDir;
		return typeof dir === "string" && dir.trim() ? dir.trim() : undefined;
	} catch {
		return undefined;
	}
}

function cwdEncodedName(cwd: string): string {
	return `--${resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
}

/**
 * 与 pi CLI/TUI 同一优先级解析会话目录（issue #1307）：
 * `PI_CODING_AGENT_SESSION_DIR`（相对路径按 home 目录解析，与 pi 启动 cwd 一致）>
 * 项目 `<cwd>/<CONFIG_DIR>/settings.json`（相对路径按项目 `cwd` 解析）>
 * 全局 `<agentDir>/settings.json`（相对路径按 home 目录解析）。
 * 返回绝对路径，不创建目录；未配置时返回 undefined（由 SDK 回落到 `<agentDir>/sessions/--cwd--`）。
 */
export function resolvePiSessionDir(cwd: string, opts: ResolvePiSessionDirOptions = {}): string | undefined {
	if (!cwd || cwd.startsWith("ssh://")) return undefined;
	const env = opts.env ?? process.env;
	const homeDir = opts.homeDir ?? homedir();
	const agentDir = resolve(opts.agentDir?.trim() || getAgentDir());
	const envRaw = env[PI_SESSION_DIR_ENV]?.trim();
	if (envRaw) return resolveInBase(envRaw, homeDir, homeDir);

	const baseCwd = resolve(cwd);
	const projectRaw = readSettingsSessionDir(join(baseCwd, CONFIG_DIR_NAME, "settings.json"));
	if (projectRaw) return resolveInBase(projectRaw, baseCwd, homeDir);
	const globalRaw = readSettingsSessionDir(join(agentDir, "settings.json"));
	if (globalRaw) return resolveInBase(globalRaw, homeDir, homeDir);
	return undefined;
}

/**
 * 项目的默认（未配置 sessionDir 时）会话目录：`<getAgentDir()>/sessions/--<encoded-cwd>--`（不建目录）。
 * 直接取 SDK `SessionManager.create(cwd).getSessionDir()`，与 SDK 的默认路径公式、`PI_CODING_AGENT_DIR` 环境变量完全一致。
 */
export function piDefaultSessionDirForCwd(cwd: string, agentDir?: string): string {
	const root = resolve(agentDir?.trim() || getAgentDir(), "sessions");
	if (!cwd || cwd.startsWith("ssh://")) return root;
	return join(root, cwdEncodedName(cwd));
}

function samePath(a: string, b: string): boolean {
	return normalizePathKey(a) === normalizePathKey(b);
}

/** 会话文件打开时传给 SessionManager.open 的 customSessionDir：非默认目录时固定目录，保证 /new、/fork 留在原地。 */
export function customSessionDirForSessionFile(
	sessionDir: string,
	sessionCwd: string,
	agentDir?: string,
): string | undefined {
	if (!sessionDir) return undefined;
	const dir = resolve(sessionDir);
	return samePath(dir, piDefaultSessionDirForCwd(sessionCwd, agentDir)) ? undefined : dir;
}

export interface PiHistoryScanPlan {
	root?: string;
	matchCwd?: string;
	extraRoots: string[];
}

/**
 * 计算项目的 Pi 历史扫描计划。
 * 自定义 sessionDir 是扁平目录，所有项目共用，必须带 `matchCwd` 按 header.cwd 过滤。
 */
export function piHistoryScanPlanFor(cwd: string, opts: ResolvePiSessionDirOptions = {}): PiHistoryScanPlan {
	if (!cwd || cwd.startsWith("ssh://")) return { extraRoots: [] };
	const agentDir = opts.agentDir?.trim() || getAgentDir();
	const custom = resolvePiSessionDir(cwd, { ...opts, agentDir });
	const defaultDir = piDefaultSessionDirForCwd(cwd, agentDir);
	if (custom && !samePath(custom, defaultDir)) {
		// 兼容旧的 per-project 子目录布局（若存在则沿用原行为，不按扁平目录过滤）。
		const legacySub = join(custom, cwdEncodedName(cwd));
		if (isDir(legacySub)) return { root: legacySub, extraRoots: [] };
		// 开启自定义 sessionDir 之前写在默认目录里的旧历史仍一并列出（按 cwd 过滤），避免侧栏“历史凭空消失”。
		const extraRoots = isDir(defaultDir) ? [defaultDir] : [];
		return { root: custom, matchCwd: cwd, extraRoots };
	}
	return { root: defaultDir, extraRoots: [] };
}

function isDir(p: string): boolean {
	try {
		return existsSync(p) && statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/**
 * 已知会话根集合（安全边界 `isInsideSessionsDir`、全局搜索与按 id 查找共用）。
 * - `<agentDir>/sessions`、`<agentDir>/bot-sessions`
 * - 环境变量 `PI_CODING_AGENT_SESSION_DIR`（若设置）
 * - 给定项目 `cwds` 在 settings.json / env 下解析出的自定义 sessionDir
 */
export function collectKnownPiSessionRoots(
	agentDir: string,
	cwds: Iterable<string> = [],
	env: NodeJS.ProcessEnv = process.env,
	homeDir: string = homedir(),
): string[] {
	const roots: string[] = [];
	const add = (dir: string | undefined) => {
		if (!dir) return;
		const abs = resolve(dir);
		if (!roots.some((r) => samePath(r, abs))) roots.push(abs);
	};
	add(join(resolve(agentDir), "sessions"));
	add(join(resolve(agentDir), "bot-sessions"));
	const envDir = env[PI_SESSION_DIR_ENV]?.trim();
	if (envDir) add(resolveInBase(envDir, homeDir, homeDir));
	for (const cwd of cwds) {
		if (!cwd || cwd.startsWith("ssh://")) continue;
		add(resolvePiSessionDir(cwd, { env, agentDir, homeDir }));
	}
	return roots;
}

/** 会话文件是否落在允许的会话根内（realpath 安全边界，防 symlink 越界）。 */
export function isInsideKnownPiSessionRoots(
	agentDir: string,
	targetPath: string,
	cwds: Iterable<string> = [],
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const known = collectKnownPiSessionRoots(agentDir, cwds, env);
	if (isInsideRoots(targetPath, known)) return true;
	return isInsideRoots(targetPath, piSessionRootsCoveringTarget(agentDir, targetPath, cwds, env));
}

const targetHeaderCwdCache = new Map<string, string | undefined>();
const TARGET_CWD_CACHE_MAX = 2048;

function readHeaderCwdSync(filePath: string): string | undefined {
	let stamp: string;
	try {
		const st = statSync(filePath);
		if (!st.isFile()) return undefined;
		stamp = `${st.size}:${st.mtimeMs}`;
	} catch {
		return undefined;
	}
	const cached = targetHeaderCwdCache.get(filePath);
	if (cached !== undefined && cached.startsWith(`${stamp}|`)) {
		const cwd = cached.slice(stamp.length + 1);
		return cwd || undefined;
	}
	const result = readHeaderCwdSyncUncached(filePath);
	if (targetHeaderCwdCache.size >= TARGET_CWD_CACHE_MAX) targetHeaderCwdCache.clear();
	targetHeaderCwdCache.set(filePath, `${stamp}|${result ?? ""}`);
	return result;
}

function readHeaderCwdSyncUncached(filePath: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.alloc(64 * 1024);
		const n = readSync(fd, buf, 0, buf.length, 0);
		const line = buf.subarray(0, n).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
		const parsed: unknown = JSON.parse(line);
		if (parsed && typeof parsed === "object") {
			const cwd = (parsed as { cwd?: unknown }).cwd;
			if (typeof cwd === "string" && cwd.trim() && !cwd.startsWith("ssh://")) return cwd.trim();
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

/**
 * 目标路径允许落在哪些会话根下：已知根（agentDir/env/已知项目 cwd）加上「目标转录头部 cwd 所配置的 sessionDir」。
 * 这样即使项目尚未进入最近项目列表，用户在侧栏/文件里打开的会话也归属其项目自己的自定义 sessionDir。
 */
export function piSessionRootsCoveringTarget(
	agentDir: string,
	targetPath: string,
	cwds: Iterable<string> = [],
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const roots = collectKnownPiSessionRoots(agentDir, cwds, env);
	if (isInsideRoots(targetPath, roots)) return roots;
	const abs = resolve(targetPath);
	const headerCwd = readHeaderCwdSync(abs);
	if (headerCwd) {
		const custom = resolvePiSessionDir(headerCwd, { env, agentDir });
		if (custom && !roots.some((r) => samePath(r, custom))) roots.push(custom);
	}
	return roots;
}
