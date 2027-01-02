import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../atomic-file.js";
import type { CliDiscoveryDiagnostics } from "../../shared/protocol-models.js";
export type { CliDiscoveryDiagnostics };

export type ContextWindowSource = "discovered" | "override" | "unknown";
export type DiscoverySource = "discovered" | "override" | "cache" | "builtin";
export type DiscoveryStatus = "ok" | "stale" | "error" | "empty";

export interface DiscoveredCliModel {
	id: string;
	name: string;
	provider?: string;
	reasoning?: boolean;
	vision?: boolean;
	input?: string[];
	supportedThinkingLevels?: string[];
	defaultThinkingLevel?: string;
	contextWindow?: number;
	contextWindowSource?: ContextWindowSource;
	discoverySource?: DiscoverySource;

	thinkingVariants?: Record<string, string>;
}

export interface CliModelOverride {
	name?: string;
	input?: string[];
	supportedThinkingLevels?: string[];
	defaultThinkingLevel?: string;
	contextWindow?: number;
}

export interface CliEngineDiscoveryState {
	engine: string;
	status: DiscoveryStatus;
	updatedAt: number;
	error?: string;
	diagnostics?: CliDiscoveryDiagnostics;
	models: DiscoveredCliModel[];
	overrides: Record<string, CliModelOverride>;
}

interface DiscoveryStoreFile {
	version: 1;
	engines: Record<string, CliEngineDiscoveryState>;
}

const STORE_FILENAME = "cli-model-discovery.json";

function emptyEngineState(engine: string): CliEngineDiscoveryState {
	return {
		engine,
		status: "empty",
		updatedAt: 0,
		models: [],
		overrides: {},
	};
}

function storePathFor(dir: string): string {
	return join(dir, STORE_FILENAME);
}

const memStores = new Map<string, DiscoveryStoreFile>();
const writeChains = new Map<string, Promise<void>>();

function readStoreFile(dir: string): DiscoveryStoreFile {
	const cached = memStores.get(dir);
	if (cached) return cached;
	const file = storePathFor(dir);
	if (!existsSync(file)) return { version: 1, engines: {} };
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DiscoveryStoreFile>;
		if (raw && typeof raw === "object" && raw.engines && typeof raw.engines === "object") {
			const parsed: DiscoveryStoreFile = { version: 1, engines: raw.engines };
			memStores.set(dir, parsed);
			return parsed;
		}
	} catch {}
	return { version: 1, engines: {} };
}

function writeStoreFile(dir: string, data: DiscoveryStoreFile): void {
	const snapshot = structuredClone(data);
	memStores.set(dir, snapshot);
	const prev = writeChains.get(dir) ?? Promise.resolve();
	const next = prev.then(() => writeJsonAtomic(storePathFor(dir), snapshot)).catch(() => {});
	writeChains.set(dir, next);
}

function cloneModel(m: DiscoveredCliModel): DiscoveredCliModel {
	return {
		...m,
		...(m.input ? { input: [...m.input] } : {}),
		...(m.supportedThinkingLevels ? { supportedThinkingLevels: [...m.supportedThinkingLevels] } : {}),
		...(m.thinkingVariants ? { thinkingVariants: { ...m.thinkingVariants } } : {}),
	};
}

export function mergeDiscoveryWithOverrides(
	models: readonly DiscoveredCliModel[],
	overrides: Record<string, CliModelOverride>,
): DiscoveredCliModel[] {
	return models.map((raw) => {
		const m = cloneModel(raw);
		const ov = overrides[m.id];
		if (!ov) {
			if (!m.contextWindowSource) {
				m.contextWindowSource = typeof m.contextWindow === "number" && m.contextWindow > 0 ? "discovered" : "unknown";
			}
			if (!m.discoverySource) m.discoverySource = "discovered";
			return m;
		}
		if (typeof ov.name === "string" && ov.name.trim()) m.name = ov.name.trim();
		if (Array.isArray(ov.input) && ov.input.length > 0) {
			m.input = [...ov.input];
			m.vision = m.input.includes("image");
		}
		if (Array.isArray(ov.supportedThinkingLevels) && ov.supportedThinkingLevels.length > 0) {
			m.supportedThinkingLevels = [...ov.supportedThinkingLevels];
			m.reasoning = m.supportedThinkingLevels.some((l) => l !== "off");
		}
		if (typeof ov.defaultThinkingLevel === "string" && ov.defaultThinkingLevel.trim()) {
			m.defaultThinkingLevel = ov.defaultThinkingLevel.trim();
		}
		if (typeof ov.contextWindow === "number" && ov.contextWindow > 0) {
			m.contextWindow = ov.contextWindow;
			m.contextWindowSource = "override";
		} else if (!m.contextWindowSource) {
			m.contextWindowSource = typeof m.contextWindow === "number" && m.contextWindow > 0 ? "discovered" : "unknown";
		}
		m.discoverySource = "override";
		return m;
	});
}

export class CliModelDiscoveryStore {
	constructor(private readonly dir: string) {}

	getState(engine: string): CliEngineDiscoveryState {
		const store = readStoreFile(this.dir);
		const raw = store.engines[engine] ?? emptyEngineState(engine);
		return {
			...raw,
			models: mergeDiscoveryWithOverrides(raw.models ?? [], raw.overrides ?? {}),
			overrides: { ...(raw.overrides ?? {}) },
		};
	}

	recordSuccess(engine: string, discovered: DiscoveredCliModel[]): CliEngineDiscoveryState {
		const store = readStoreFile(this.dir);
		const prev = store.engines[engine] ?? emptyEngineState(engine);
		const next: CliEngineDiscoveryState = {
			engine,
			status: discovered.length > 0 ? "ok" : "empty",
			updatedAt: Date.now(),
			diagnostics: { source: "cli-cache" },
			models: discovered.map((m) => ({
				...cloneModel(m),
				contextWindowSource: typeof m.contextWindow === "number" && m.contextWindow > 0 ? "discovered" : "unknown",
				discoverySource: "discovered",
			})),
			overrides: prev.overrides ?? {},
		};
		store.engines[engine] = next;
		try {
			writeStoreFile(this.dir, store);
		} catch {}
		return this.getState(engine);
	}

	/**
	 * 记录一次失败的发现（#1300）。
	 *
	 * - 已有有效记录：保留上次结果与用户覆盖，模型标成 `cache`（界面上明确标注来源与最近成功时间）；
	 * - 首次使用且没有有效记录：可以传入 `models`（CLI 内置目录兜底）——它们标成 `builtin`，
	 *   状态仍是 `stale`（**不是**在线刷新成功），error 里写明来源。
	 */
	recordFailure(
		engine: string,
		error: string,
		opts?: { models?: DiscoveredCliModel[]; diagnostics?: CliDiscoveryDiagnostics },
	): CliEngineDiscoveryState {
		const store = readStoreFile(this.dir);
		const prev = store.engines[engine] ?? emptyEngineState(engine);
		const hasCache = Array.isArray(prev.models) && prev.models.length > 0;
		const fallback = !hasCache && Array.isArray(opts?.models) && opts.models.length > 0 ? opts.models : [];
		const next: CliEngineDiscoveryState = {
			engine,
			status: hasCache || fallback.length > 0 ? "stale" : "error",
			updatedAt: hasCache ? prev.updatedAt || Date.now() : Date.now(),
			error,
			...(opts?.diagnostics ? { diagnostics: { ...opts.diagnostics } } : {}),
			models: hasCache
				? prev.models.map((m) => ({
						...cloneModel(m),
						discoverySource: "cache",
					}))
				: fallback.map((m) => ({
						...cloneModel(m),
						discoverySource: "builtin",
						contextWindowSource: typeof m.contextWindow === "number" && m.contextWindow > 0 ? "discovered" : "unknown",
					})),
			overrides: prev.overrides ?? {},
		};
		store.engines[engine] = next;
		try {
			writeStoreFile(this.dir, store);
		} catch {}
		return this.getState(engine);
	}

	setOverride(engine: string, modelId: string, override: CliModelOverride | null): CliEngineDiscoveryState {
		const store = readStoreFile(this.dir);
		const prev = store.engines[engine] ?? emptyEngineState(engine);
		const overrides = { ...(prev.overrides ?? {}) };
		if (!override) {
			delete overrides[modelId];
		} else {
			overrides[modelId] = { ...override };
		}
		store.engines[engine] = {
			...prev,
			overrides,
		};
		try {
			writeStoreFile(this.dir, store);
		} catch {}
		return this.getState(engine);
	}
}
