import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import type { ClientId } from "../contracts/ids.js";
import type { TransportPort } from "../contracts/ports.js";
import type { SandboxPort } from "../contracts/sandbox.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { ServerMessage, SessionSearchResult } from "../../../../shared/protocol.js";
import type { SessionListScanState } from "../session-list-scan.js";
import { searchSessions } from "../session-search.js";
import { PI_AGENT_PRESETS, PI_PERMISSION_OPTIONS } from "../../../../shared/tool-catalog.js";
import { DEFAULT_PERMISSION_PRESET } from "../domains/tools/index.js";
import {
	applySessionListLimit,
	scanHistoryPlan,
	sessionSummaryOf,
	type HistoryEntry,
	type SessionListLimits,
} from "../domains/history/index.js";

const MAX_SEARCH_RESULTS = 50;

export interface ExtraHandlerRuntime {
	readonly clientId: ClientId;

	readonly options: {
		readonly transport: TransportPort;
		readonly stateStore?: () => SettingsStorePort | undefined;
		readonly sandbox?: () => SandboxPort | undefined;
	};

	readonly cwd: string;

	historyScanFor(targetCwd?: string): { root?: string; matchCwd?: string };
	historyExtraRootsFor?(targetCwd?: string): readonly string[];

	historyState(): ReadonlyMap<string, SessionListScanState>;

	readonly sessionLimits: SessionListLimits;

	readonly publisher: { request(): void };
}

export interface ExtraFrames {
	pushProjects(): Promise<void>;
	pushSettings(): void;
}

export interface ExtraHandlers {
	setSessionListLimit(cwd: string, limit?: number): number;
	removeProject(path: string): Promise<void>;
	renameProject(path: string, name: string): Promise<void>;
	searchSessions(query: string, reqId: number): Promise<void>;
	refreshAgentPresets(): Promise<void>;
	setDefaultAgentPreset(preset: string): Promise<void>;
	setDefaultPermissionPreset(preset: string): Promise<void>;
}

function searchableOf(entry: HistoryEntry): {
	path: string;
	id: string;
	cwd: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
} {
	const modified = new Date(entry.updatedAt);
	return {
		path: entry.sessionFile,
		id: entry.id,
		cwd: entry.cwd,
		created: modified,
		modified,
		messageCount: entry.messageCount,
		firstMessage: entry.title,
		allMessagesText: "",
	};
}

export function permissionFrame(defaultPreset?: string): ServerMessage {
	return {
		type: "dsh_permission",
		options: PI_PERMISSION_OPTIONS,
		defaultPreset: defaultPreset || DEFAULT_PERMISSION_PRESET,
	};
}

export function createExtraHandlers(runtime: ExtraHandlerRuntime, frames: () => ExtraFrames): ExtraHandlers {
	const store = (what: string): SettingsStorePort => {
		const port = runtime.options.stateStore?.();
		if (!port) throw new CoreEngineNotReadyError(what);
		return port;
	};
	const sandbox = (): SandboxPort => {
		const port = runtime.options.sandbox?.();

		if (!port) throw new CoreEngineNotReadyError("removeProject");
		return port;
	};
	const send = (msg: ServerMessage): void => {
		if (runtime.options.transport.isClosed()) return;
		runtime.options.transport.send(msg);
	};
	const notice = (text: string, textEn: string): void => send({ type: "notice", level: "warning", text, textEn });
	const presetsFrame = (defaultPreset: string): ServerMessage => ({
		type: "dsh_presets",
		presets: PI_AGENT_PRESETS,
		defaultPreset,
	});

	const removeProject = async (
		ports: { store: SettingsStorePort; sandbox: SandboxPort },
		path: string,
	): Promise<void> => {
		const located = await ports.sandbox.locate(path);
		if (located) await ports.sandbox.destroy(located.path);
		ports.store.removeProject(runtime.clientId, located ? located.path : path);
		await frames().pushProjects();

		if (located) runtime.publisher.request();
	};

	let searching: AbortController | undefined;
	const search = async (ports: SettingsStorePort, query: string, reqId: number): Promise<void> => {
		searching?.abort();
		const controller = new AbortController();
		searching = controller;
		const cwd = runtime.cwd;
		const q = query.trim().toLowerCase();
		const reply = (ok: boolean, results: SessionSearchResult[]): void => {
			if (controller.signal.aborted || runtime.cwd !== cwd) return;
			send({ type: "session_search_results", reqId, query, ok, results });
		};
		try {
			const { root, matchCwd } = runtime.historyScanFor();
			if (!q || !root) {
				reply(true, []);
				return;
			}
			const extraRoots = runtime.historyExtraRootsFor?.() ?? [];
			const scanned = await scanHistoryPlan(
				{ root, ...(matchCwd ? { matchCwd } : {}), extraRoots },
				{ state: runtime.historyState() },
			);
			controller.signal.throwIfAborted();
			const matched = await searchSessions(scanned.entries.map(searchableOf), q, { signal: controller.signal });
			const byFile = new Map(scanned.entries.map((entry) => [entry.sessionFile, entry]));
			const results: SessionSearchResult[] = [];
			for (const { session, anchors } of matched) {
				const entry = byFile.get(session.path);

				if (entry)
					results.push({ ...sessionSummaryOf(entry, (owner, file) => ports.isSessionPinned(owner, file)), anchors });
			}
			results.sort((a, b) => b.modified - a.modified);
			reply(true, results.slice(0, MAX_SEARCH_RESULTS));
		} catch {
			reply(false, []);
		} finally {
			if (searching === controller) searching = undefined;
		}
	};

	const refreshAgentPresets = async (ports: SettingsStorePort): Promise<void> => {
		send(presetsFrame(ports.getSettings(runtime.clientId).defaultAgentPreset ?? "standard"));
	};

	const setDefaultAgentPreset = async (ports: SettingsStorePort, preset: string): Promise<void> => {
		const hit = PI_AGENT_PRESETS.find((p) => p.id === preset);
		if (!hit) {
			notice(`未知预设「${preset}」，默认预设未改`, `Unknown preset "${preset}"; default preset unchanged`);
			return;
		}
		const saved = ports.saveSettings(runtime.clientId, { defaultAgentPreset: hit.id });
		frames().pushSettings();
		send(presetsFrame(saved.defaultAgentPreset ?? hit.id));
		runtime.publisher.request();
	};

	const setDefaultPermissionPreset = async (ports: SettingsStorePort, preset: string): Promise<void> => {
		const hit = PI_PERMISSION_OPTIONS.find((p) => p.value === preset);
		if (!hit) {
			notice(`未知权限预设「${preset}」，默认未改`, `Unknown permission preset "${preset}"; default unchanged`);
			return;
		}
		const saved = ports.saveSettings(runtime.clientId, { defaultPermissionPreset: hit.value });
		send(permissionFrame(saved.defaultPermissionPreset ?? hit.value));
		runtime.publisher.request();
	};

	return {
		setSessionListLimit: (cwd, limit) => applySessionListLimit(runtime.sessionLimits, cwd, limit),
		removeProject: (path) => removeProject({ store: store("removeProject"), sandbox: sandbox() }, path),
		renameProject: async (path, name) => {
			store("renameProject").saveProjectName?.(path, name);
			await frames().pushProjects();
		},
		searchSessions: (query, reqId) => search(store("searchSessions"), query, reqId),
		refreshAgentPresets: () => refreshAgentPresets(store("refreshAgentPresets")),
		setDefaultAgentPreset: (preset) => setDefaultAgentPreset(store("setDefaultAgentPreset"), preset),
		setDefaultPermissionPreset: (preset) => setDefaultPermissionPreset(store("setDefaultPermissionPreset"), preset),
	};
}
