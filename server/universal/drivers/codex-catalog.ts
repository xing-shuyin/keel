import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import { firstLine, runProcess } from "../../run-process.js";
import { isModelProtocolSupportedByEngine, listCustomModelsFromConfig } from "../../model-resolver.js";
import { CliModelDiscoveryStore, type DiscoveredCliModel } from "../cli-model-discovery.js";
import type { DriverModelInfo } from "../driver-base.js";

export interface CodexCatalogOptions {
	executablePath?: string;
	agentDir?: string;
	dataDir?: string;
}

export async function probeCodex(
	executablePath?: string,
	refresh = false,
): Promise<{ available: boolean; version?: string; error?: string }> {
	const result = await probeEngineCliVersion("codex", executablePath, refresh);
	return result.available && result.version
		? { ...result, version: result.version.replace(/^codex(?:-cli)?\s+/i, "") }
		: result;
}

interface CodexModelsCacheEntry {
	mtimeMs: number;
	size: number;
	models: DiscoveredCliModel[];
}

const codexModelsCache = new Map<string, CodexModelsCacheEntry>();
const DEFAULT_CODEX_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];

function normalizeEffortList(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const levels: string[] = [];
	for (const item of raw) {
		if (typeof item === "string" && item.trim()) {
			levels.push(item.trim());
		} else if (item && typeof item === "object") {
			const rec = item as Record<string, unknown>;
			const effort = rec.effort ?? rec.reasoningEffort ?? rec.level ?? rec.id;
			if (typeof effort === "string" && effort.trim()) {
				levels.push(effort.trim());
			}
		}
	}
	return levels.length > 0 ? Array.from(new Set(levels)) : undefined;
}

export function parseCodexModelsCache(rawText: string): DiscoveredCliModel[] {
	const cache = JSON.parse(rawText) as {
		models?: Array<Record<string, unknown>>;
	};
	const models: DiscoveredCliModel[] = [];
	const seen = new Set<string>(["default"]);
	for (const model of cache.models ?? []) {
		const slug = typeof model.slug === "string" ? model.slug : typeof model.id === "string" ? model.id : "";
		if (!slug || seen.has(slug)) continue;
		seen.add(slug);
		const displayName =
			typeof model.display_name === "string" && model.display_name
				? model.display_name
				: typeof model.displayName === "string" && model.displayName
					? model.displayName
					: slug;
		const supportedThinkingLevels = normalizeEffortList(
			model.supported_reasoning_levels ?? model.supportedReasoningEfforts ?? model.reasoning_efforts,
		);
		const defaultThinkingLevelRaw =
			model.default_reasoning_level ?? model.defaultReasoningEffort ?? model.default_reasoning_effort;
		const defaultThinkingLevel =
			typeof defaultThinkingLevelRaw === "string" && defaultThinkingLevelRaw.trim()
				? defaultThinkingLevelRaw.trim()
				: undefined;
		const rawInput = model.input_modalities ?? model.inputModalities ?? model.input;
		const input = Array.isArray(rawInput)
			? rawInput.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
			: undefined;
		const rawCtx = model.context_window ?? model.contextWindow ?? model.context_length ?? model.max_context_tokens;
		const contextWindow = typeof rawCtx === "number" && rawCtx > 0 ? rawCtx : undefined;
		const reasoning =
			supportedThinkingLevels !== undefined ? supportedThinkingLevels.some((l) => l !== "off") : undefined;
		models.push({
			id: slug,
			name: displayName,
			provider: "codex",
			...(reasoning !== undefined ? { reasoning } : {}),
			...(input ? { input, vision: input.includes("image") } : {}),
			...(supportedThinkingLevels ? { supportedThinkingLevels } : {}),
			...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
			...(contextWindow
				? { contextWindow, contextWindowSource: "discovered" as const }
				: { contextWindowSource: "unknown" as const }),
			discoverySource: "discovered",
		});
	}
	return models;
}

/** models_cache.json 不可用时的分类（#1300）：可选缓存缺失 / 无权限 / 内容损坏 三种，文案与处置都不同。 */
export type CodexCacheFailureKind = "missing" | "permission" | "corrupt" | "unreadable";

export interface CodexCacheFailure {
	kind: CodexCacheFailureKind;
	path: string;
	/** 给用户看的短句（技术路径放到诊断详情里）。 */
	message: string;
	/** 原始错误摘要，只进诊断详情。 */
	detail: string;
}

function classifyCacheError(err: unknown, cachePath: string): CodexCacheFailure {
	const e = err as NodeJS.ErrnoException;
	const code = typeof e?.code === "string" ? e.code : "";
	const detail = err instanceof Error ? err.message : String(err);
	if (code === "ENOENT") {
		return {
			kind: "missing",
			path: cachePath,
			message: "Codex 模型缓存文件尚不存在（可选文件，不影响对话）",
			detail,
		};
	}
	if (code === "EACCES" || code === "EPERM") {
		return { kind: "permission", path: cachePath, message: "没有读取 Codex 模型缓存文件的权限", detail };
	}
	if (err instanceof SyntaxError || /JSON/i.test(detail)) {
		return { kind: "corrupt", path: cachePath, message: "Codex 模型缓存文件内容损坏（无法解析）", detail };
	}
	return { kind: "unreadable", path: cachePath, message: "无法读取 Codex 模型缓存文件", detail };
}

/**
 * `codex debug models --bundled`：CLI 内置目录（只读 CLI 自带清单，不代表自定义提供方支持其中所有模型）。
 * 输出可能超过 1MB，读取时不截断；隐藏条目会被过滤掉。
 */
export async function probeCodexBundledModels(
	executablePath?: string,
): Promise<{ models: DiscoveredCliModel[]; error?: string }> {
	// 同一个可执行文件的兜底结果缓存 5 分钟：模型列表会被反复刷新，不能每次都拉起一个 CLI 子进程
	// （没装 codex 的机器上每次都要等到 spawn 失败）。成功与失败都缓存。
	const memoKey = executablePath ?? "";
	const hit = bundledProbeMemo.get(memoKey);
	if (hit && Date.now() - hit.at < BUNDLED_PROBE_TTL_MS) return hit.result;
	const result = await probeCodexBundledModelsUncached(executablePath);
	bundledProbeMemo.set(memoKey, { at: Date.now(), result });
	return result;
}

const BUNDLED_PROBE_TTL_MS = 5 * 60_000;
const bundledProbeMemo = new Map<string, { at: number; result: { models: DiscoveredCliModel[]; error?: string } }>();

async function probeCodexBundledModelsUncached(
	executablePath?: string,
): Promise<{ models: DiscoveredCliModel[]; error?: string }> {
	try {
		const launch = resolveEngineCliLaunch("codex", { executablePath, args: ["debug", "models", "--bundled"] });
		const result = await runProcess({
			cmd: launch.file,
			args: launch.args,
			timeoutMs: 20_000,
			maxBytes: 16 * 1024 * 1024,
			overflow: "kill",
		});
		if (result.spawnError) return { models: [], error: result.spawnError };
		if (result.timedOut) return { models: [], error: "codex debug models timed out" };
		if (result.code !== 0) {
			return { models: [], error: firstLine(result.stderr) || `codex debug models exited ${result.code}` };
		}
		return { models: parseCodexBundledModels(result.stdout) };
	} catch (error) {
		return { models: [], error: error instanceof Error ? error.message : String(error) };
	}
}

/** 解析 `codex debug models --bundled` 的输出（与 models_cache.json 同构，隐藏条目过滤掉）。 */
export function parseCodexBundledModels(rawText: string): DiscoveredCliModel[] {
	const trimmed = rawText.trim();
	if (!trimmed) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		// 允许输出前后夹带日志行：抓第一个 '{' 到最后一个 '}' 再试一次
		const start = trimmed.indexOf("{");
		const end = trimmed.lastIndexOf("}");
		if (start < 0 || end <= start) return [];
		try {
			parsed = JSON.parse(trimmed.slice(start, end + 1));
		} catch {
			return [];
		}
	}
	const container = parsed as { models?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
	const list = Array.isArray(container) ? container : (container?.models ?? []);
	const visible = list.filter((entry) => {
		if (!entry || typeof entry !== "object") return false;
		const rec = entry as Record<string, unknown>;
		if (rec.hidden === true || rec.is_hidden === true) return false;
		if (rec.visibility === "hidden" || rec.visibility === "internal") return false;
		return true;
	});
	const models = parseCodexModelsCache(JSON.stringify({ models: visible }));
	// CLI 内置目录：标注来源，提供方可用性未验证
	return models.map((m) => ({ ...m, discoverySource: "builtin" as const }));
}

function readCodexModelsCache(cachePath: string): {
	models: DiscoveredCliModel[];
	error?: string;
	failure?: CodexCacheFailure;
} {
	let mtimeMs: number;
	let size: number;
	try {
		const st = statSync(cachePath);
		mtimeMs = st.mtimeMs;
		size = st.size;
	} catch (err) {
		codexModelsCache.delete(cachePath);
		return {
			models: [],
			error: err instanceof Error ? err.message : String(err),
			failure: classifyCacheError(err, cachePath),
		};
	}

	const cached = codexModelsCache.get(cachePath);
	if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
		return { models: cached.models };
	}

	try {
		const models = parseCodexModelsCache(readFileSync(cachePath, "utf8"));
		codexModelsCache.set(cachePath, { mtimeMs, size, models });
		return { models };
	} catch (err) {
		codexModelsCache.delete(cachePath);
		return {
			models: [],
			error: err instanceof Error ? err.message : String(err),
			failure: classifyCacheError(err, cachePath),
		};
	}
}

export class CodexCatalog {
	private model = "default";
	private effort = "medium";
	private readonly discoveredModelsMap = new Map<string, DiscoveredCliModel>();
	private readonly discoveryStore?: CliModelDiscoveryStore;

	constructor(
		readonly cwd: string,
		private readonly options: CodexCatalogOptions = {},
	) {
		const storeDir = options.dataDir || options.agentDir;
		if (storeDir) this.discoveryStore = new CliModelDiscoveryStore(storeDir);
	}

	get currentModel(): string {
		return this.model;
	}

	get currentEffort(): string {
		return this.effort;
	}

	async setModel(modelId: string): Promise<void> {
		this.model = modelId.startsWith("codex/") ? modelId.slice("codex/".length) : modelId;
		const supported = this.getSupportedThinkingLevels(this.model);
		if (supported.length > 0 && !supported.includes(this.effort)) {
			this.effort = this.getDefaultThinkingLevel(this.model);
		}
	}

	setThinkingLevel(level: string): void {
		const supported = this.getSupportedThinkingLevels(this.model);
		this.effort = supported.includes(level) ? level : this.getDefaultThinkingLevel(this.model);
	}

	getDefaultThinkingLevel(modelId?: string): string {
		const bare = (modelId ?? this.model).replace(/^codex\//, "");
		const meta = this.discoveredModelsMap.get(bare);
		if (meta?.defaultThinkingLevel) return meta.defaultThinkingLevel;
		const supported = this.getSupportedThinkingLevels(bare);
		if (supported.includes("medium")) return "medium";
		return supported[0] ?? "medium";
	}

	getSupportedThinkingLevels(modelId?: string): string[] {
		const bare = (modelId ?? this.model).replace(/^codex\//, "");
		const meta = this.discoveredModelsMap.get(bare);
		if (meta?.supportedThinkingLevels && meta.supportedThinkingLevels.length > 0) {
			return [...meta.supportedThinkingLevels];
		}
		return [...DEFAULT_CODEX_THINKING_LEVELS];
	}

	getDiscoveryState() {
		return this.discoveryStore?.getState("codex");
	}

	async listModels(): Promise<DriverModelInfo[]> {
		const rows: DriverModelInfo[] = [
			{
				id: "default",
				name: "Codex config default",
				provider: "codex",
				supportedThinkingLevels: [...DEFAULT_CODEX_THINKING_LEVELS],
				defaultThinkingLevel: "medium",
				contextWindowSource: "unknown",
				discoverySource: "builtin",
			},
		];
		const cachePath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
		const parsed = readCodexModelsCache(cachePath);
		let discovered: DiscoveredCliModel[] = parsed.models;
		if (discovered.length > 0 && this.discoveryStore) {
			discovered = this.discoveryStore.recordSuccess("codex", discovered).models;
		} else if (discovered.length === 0) {
			// #1300：缓存文件不可用时不再只是「刷新失败」——
			// 1) 已有有效记录 + 用户覆盖：原样保留（recordFailure 会把模型标成 cache）；
			// 2) 首次使用、没有有效记录：退到 `codex debug models --bundled`（CLI 内置目录，标明提供方未验证），
			//    并且**不记为在线刷新成功**（状态仍是 stale，error 里写清来源）。
			const failure = parsed.failure;
			const failureText = failure
				? `${failure.message}（${failure.path}）`
				: parsed.error
					? String(parsed.error)
					: "Codex 模型缓存不可用";
			let fallbackModels: DiscoveredCliModel[] = [];
			let fallbackNote = "";
			if (this.discoveryStore && this.discoveryStore.getState("codex").models.length === 0) {
				const bundled = await probeCodexBundledModels(this.options.executablePath);
				if (bundled.models.length > 0) {
					fallbackModels = bundled.models;
					fallbackNote = ` · 已改用 CLI 内置目录（${bundled.models.length} 个模型，提供方可用性未验证）`;
				} else if (bundled.error) {
					fallbackNote = ` · CLI 内置目录也不可用：${bundled.error}`;
				}
			}
			if (this.discoveryStore) {
				const state = this.discoveryStore.recordFailure("codex", `${failureText}${fallbackNote}`, {
					...(fallbackModels.length > 0 ? { models: fallbackModels } : {}),
					...(failure
						? {
								diagnostics: {
									cachePath: failure.path,
									cacheError: failure.detail,
									cacheFailureKind: failure.kind,
									...(fallbackModels.length > 0 ? { source: "cli-bundled" as const } : {}),
								},
							}
						: {}),
				});
				discovered = state.models;
			} else {
				discovered = fallbackModels;
			}
		}
		this.discoveredModelsMap.clear();
		for (const model of discovered) {
			this.discoveredModelsMap.set(model.id, model);
			rows.push({
				id: model.id,
				name: model.name,
				provider: model.provider ?? "codex",
				...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
				...(model.vision !== undefined ? { vision: model.vision } : {}),
				...(model.input ? { input: model.input } : {}),
				...(model.supportedThinkingLevels ? { supportedThinkingLevels: model.supportedThinkingLevels } : {}),
				...(model.defaultThinkingLevel ? { defaultThinkingLevel: model.defaultThinkingLevel } : {}),
				...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
				...(model.contextWindowSource ? { contextWindowSource: model.contextWindowSource } : {}),
				...(model.discoverySource ? { discoverySource: model.discoverySource } : {}),
			});
		}
		if (this.options.agentDir) {
			const custom = listCustomModelsFromConfig(this.options.agentDir, (entry) =>
				isModelProtocolSupportedByEngine("codex", entry, entry.baseUrl),
			);
			for (const c of custom) {
				const id = `${c.providerId}/${c.modelId}`;
				if (!rows.some((row) => row.id === id)) {
					rows.push({
						id,
						name: c.name,
						provider: c.providerId,
						discoverySource: "override",
					});
				}
			}
		}
		return rows;
	}
}
