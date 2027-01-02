import type { TransportPort } from "../contracts/ports.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { ProjectSource } from "../adapters/state/index.js";
import { pushProjects } from "../domains/projects/index.js";
import { refreshSessions, sessionListLimitOf, type HistoryEntry } from "../domains/history/index.js";
import type { ModelPusher } from "../domains/models/index.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { DEFAULT_CONV_TITLE } from "../agent-formatters.js";
import type { ServerMessage } from "../../../../shared/protocol.js";
import type { NativeCliPort } from "../contracts/native-cli.js";
import type { MobileNotificationEvent } from "../mobile-notification-events.js";
import type { TerminalHost } from "../domains/terminals/index.js";
import type { ClientFrames, ClientRuntime } from "./client-runtime.js";
import { emitPiShadowSessionRows } from "./session-rows.js";
import { normalizePathKey } from "../projects-schema.js";
import { getSubagentLedger } from "../subagent-ledger.js";
import { getSessionTrash } from "../session-trash.js";
import { sessionIdFromSessionFile } from "../subagent-link.js";

export function buildClientFrames(opts: {
	transport: TransportPort;
	stateStore: SettingsStorePort;
	clientId: string;
	runtime: ClientRuntime;
	projectSource: ProjectSource;
	modelPusher: ModelPusher;
}): ClientFrames {
	const { transport, stateStore, clientId, runtime, projectSource, modelPusher } = opts;
	let settingsFramePush: (() => void) | undefined;

	const cachedScans = new Map<string, { cwd: string; entries: HistoryEntry[]; hasMore: boolean }>();

	const scanJobs = new Map<string, { limit: number; promise: Promise<void> }>();
	const isPinned = (owner: string, file: string) => stateStore.isSessionPinned(owner, file);

	const liveFacts = () => {
		const facts = runtime.surface().conversations().facts();
		const registry = (runtime as unknown as { registry?: { get(id: string): Conversation | undefined } }).registry;
		if (!registry) return facts;
		return facts.map((fact) => {
			const conv = registry.get(fact.id);
			if (!conv) return fact;
			const pending = fact.completionPending ?? conv.queues.total() > 0;
			return pending === fact.completionPending ? fact : { ...fact, completionPending: pending };
		});
	};
	const dismissedSubagentFilter = (
		entries: readonly HistoryEntry[],
		facts: readonly ReturnType<typeof liveFacts>[number][],
	): readonly HistoryEntry[] => {
		const dataDir = stateStore.dataDir;
		if (!dataDir) return entries;
		const ledger = getSubagentLedger(dataDir);
		const dismissedIds = new Set<string>();
		const dismissedFiles = new Set<string>();
		for (const rec of ledger.list()) {
			if (rec.state !== "dismissed") continue;
			dismissedIds.add(rec.runId.trim().toLowerCase());
			if (rec.sessionFile) {
				dismissedFiles.add(normalizePathKey(rec.sessionFile));
				const sid = sessionIdFromSessionFile(rec.sessionFile);
				if (sid) dismissedIds.add(sid.trim().toLowerCase());
			}
		}
		if (dismissedIds.size === 0 && dismissedFiles.size === 0) return entries;
		const liveIds = new Set(facts.map((f) => f.id.trim().toLowerCase()));
		const liveFiles = new Set(facts.map((f) => (f.sessionFile ? normalizePathKey(f.sessionFile) : "")).filter(Boolean));
		return entries.filter((entry) => {
			const eid = entry.id.trim().toLowerCase();
			const efile = normalizePathKey(entry.sessionFile);
			if (liveIds.has(eid) || (efile && liveFiles.has(efile))) return true;
			return !dismissedIds.has(eid) && !(efile && dismissedFiles.has(efile));
		});
	};
	const trashedKeysExceptActive = (): Set<string> => {
		const dataDir = stateStore.dataDir;
		if (!dataDir) return new Set();
		const keys = new Set(getSessionTrash(dataDir).hiddenFileKeys());
		if (keys.size === 0) return keys;
		const registry = (runtime as unknown as { registry?: { activeConv?(): Conversation | undefined } }).registry;
		const activeFile = registry?.activeConv?.()?.meta.sessionFile;
		if (activeFile) keys.delete(normalizePathKey(activeFile));
		return keys;
	};
	const emitSessionRows = (scan: {
		cwd: string;
		entries: readonly HistoryEntry[];
		hasMore: boolean;
		requestId?: string;
	}): void => {
		const allFacts = liveFacts();
		const hiddenKeys = trashedKeysExceptActive();
		let facts = allFacts;
		let entries = scan.entries;
		let elsewhere = runtime.options.elsewhere?.() ?? [];
		if (hiddenKeys.size > 0) {
			const hiddenParentIds = new Set<string>();
			for (const fact of allFacts) {
				if (fact.sessionFile && hiddenKeys.has(normalizePathKey(fact.sessionFile))) {
					hiddenParentIds.add(fact.id);
					if (fact.sessionId) hiddenParentIds.add(fact.sessionId.trim().toLowerCase());
				}
			}
			facts = allFacts.filter((fact) => {
				if (fact.sessionFile && hiddenKeys.has(normalizePathKey(fact.sessionFile))) return false;
				if (fact.parentId && hiddenParentIds.has(fact.parentId)) return false;
				return true;
			});
			entries = entries.filter((entry) => {
				if (hiddenKeys.has(normalizePathKey(entry.sessionFile))) return false;
				if (entry.subagentParentSessionFile && hiddenKeys.has(normalizePathKey(entry.subagentParentSessionFile))) {
					return false;
				}
				if (entry.subagentParentSessionId && hiddenParentIds.has(entry.subagentParentSessionId.trim().toLowerCase())) {
					return false;
				}
				return true;
			});
			elsewhere = elsewhere.filter((item) => {
				const file = (item as { sessionFile?: string }).sessionFile;
				return !(file && hiddenKeys.has(normalizePathKey(file)));
			});
		}
		emitPiShadowSessionRows({
			transport,
			cwd: scan.cwd,
			entries: dismissedSubagentFilter(entries, facts),
			facts,
			isPinned,
			...(scan.hasMore ? { hasMore: true } : {}),
			elsewhere,
			...(scan.requestId ? { requestId: scan.requestId } : {}),
		});
	};
	const runScan = async (targetCwd: string, limit: number): Promise<void> => {
		const { root, matchCwd } = runtime.historyScanFor(targetCwd);
		if (!root) return;
		if (stateStore.dataDir) {
			await Promise.all([
				getSubagentLedger(stateStore.dataDir)
					.ready()
					.catch(() => {}),
				getSessionTrash(stateStore.dataDir)
					.ready()
					.catch(() => {}),
			]);
		}

		const generation = runtime.beginSessionScan(targetCwd);
		const hiddenFiles = trashedKeysExceptActive();
		const extraRoots = runtime.historyExtraRootsFor?.(targetCwd) ?? [];
		const result = await refreshSessions({
			root,
			...(matchCwd ? { matchCwd } : {}),
			...(extraRoots.length > 0 ? { extraRoots } : {}),
			cwd: targetCwd,
			transport,
			state: runtime.historyState(),
			limit,
			...(hiddenFiles.size > 0 ? { hiddenFiles } : {}),

			scanOverscan: 4,
			isCurrent: () => runtime.shouldDeliverSessionFrame(targetCwd, generation),
		});
		const scanState = runtime.historyState();
		for (const [file, state] of result.states) scanState.set(file, state);

		if (!result.sent) return;
		runtime.noteSessionFrameDelivered(targetCwd, generation);

		const reqKey = normalizePathKey(targetCwd);
		const requestId = runtime.sessionListRequestIds?.get(reqKey);
		if (requestId) runtime.sessionListRequestIds.delete(reqKey);
		const scan = {
			cwd: targetCwd,
			entries: result.entries,
			hasMore: result.hasMore,
			...(requestId ? { requestId } : {}),
		};
		cachedScans.set(reqKey, scan);
		emitSessionRows(scan);
	};
	const pushSessionsFor = async (targetCwd: string, requestId?: string): Promise<void> => {
		if (requestId) runtime.sessionListRequestIds?.set(normalizePathKey(targetCwd), requestId);

		runtime.noteSessionsRequested(targetCwd);

		const limit = sessionListLimitOf(runtime.sessionLimits, targetCwd);
		const key = normalizePathKey(targetCwd);
		const existing = scanJobs.get(key);
		if (existing && existing.limit === limit) {
			await existing.promise;
			if (requestId && runtime.sessionListRequestIds?.has(key)) {
				const cached = cachedScans.get(key);
				if (cached) {
					runtime.sessionListRequestIds.delete(key);
					emitSessionRows({ ...cached, requestId });
					return;
				}
			}
			return;
		}
		const promise = runScan(targetCwd, limit).finally(() => {
			if (scanJobs.get(key)?.promise === promise) scanJobs.delete(key);
		});
		scanJobs.set(key, { limit, promise });
		return promise;
	};
	const frames: ClientFrames = {
		pushSettings: () => settingsFramePush?.(),
		pushDefaultModel: () => {
			const modelId = stateStore.getDefaultModel("pi") ?? null;
			if (!transport.isClosed()) transport.send({ type: "default_model", modelId });
		},
		pushProjects: async () => {
			await pushProjects({ transport, clientId, cwd: runtime.cwd, source: projectSource });
		},
		refreshSessions: async (requestId?: string) => {
			if (!runtime.cwd) return;
			await pushSessionsFor(runtime.cwd, requestId);
		},

		refreshSessionsFor: async (targetCwd: string, requestId?: string) => {
			await pushSessionsFor(targetCwd, requestId);
		},

		resendSessionRows: () => {
			if (transport.isClosed()) return;
			const currentCwd = runtime.cwd;
			const currentKey = normalizePathKey(currentCwd);
			if (currentCwd && currentKey && !cachedScans.has(currentKey)) {
				void pushSessionsFor(currentCwd).catch(() => {});
			}
			for (const scan of cachedScans.values()) emitSessionRows(scan);
		},
		pruneSessionCache: (target: string) => {
			const norm = normalizePathKey(target);
			if (!norm) return;
			if (cachedScans.has(norm)) {
				cachedScans.delete(norm);
				scanJobs.delete(norm);
			}
			for (const [key, scan] of cachedScans) {
				const filtered = scan.entries.filter((entry) => normalizePathKey(entry.sessionFile) !== norm);
				if (filtered.length !== scan.entries.length) {
					cachedScans.set(key, { ...scan, entries: filtered });
					scanJobs.delete(key);
				}
			}
		},
		listModels: () => {
			void modelPusher.push();
		},
	};
	return Object.assign(frames, {
		bindSettingsPush: (push: (() => void) | undefined) => {
			settingsFramePush = push;
		},
	});
}

export function applyPromptAutoTitle(conv: Conversation, text: string): void {
	if ((conv.meta.title === "新对话" || conv.meta.title === "New Chat") && text.trim()) {
		const first = text.trim().split("\n")[0].trim();
		const clean = first.length > 30 ? `${first.slice(0, 30)}…` : first;
		if (clean) conv.rename(clean);
	}
}

export function restoreTranscriptTitle(conv: Conversation, transcriptTitle: string | undefined): boolean {
	if (!conv.meta.sessionFile || conv.meta.title !== DEFAULT_CONV_TITLE) return false;
	if (!transcriptTitle || transcriptTitle === DEFAULT_CONV_TITLE) return false;
	conv.rename(transcriptTitle);
	return true;
}

export function flushConversationAndPeer(
	runtime: ClientRuntime,
	conv: Conversation,
	findRuntime?: (clientId: string) => ClientRuntime | undefined,
): void {
	runtime.publisher.flush({ forceFull: true });
	runtime.pushConversations();
	const currentClientId = conv.meta.clientId;
	if (currentClientId && currentClientId !== runtime.clientId) {
		const target = findRuntime?.(currentClientId);
		if (target) {
			target.publisher.flush({ forceFull: true });
			target.pushConversations();
		}
	}
}

export interface CoreNativeCliSinks {
	terminalOf(conversationId: string, cwd?: string): unknown;

	emit(msg: ServerMessage): void;

	publish(): void;

	refreshSessions(): void;
	renameConversation?(conversationId: string, title: string): void;

	inheritModel(preset: string): { provider: string; id: string } | undefined;

	notifyMobile?(event: Omit<MobileNotificationEvent, "clientId">): void;
}

export function buildNativeCliPort(opts: {
	factory:
		| ((deps: {
				terminalOf: (conversationId: string, cliCwd?: string) => ReturnType<TerminalHost["managerFor"]>;
				emit: (msg: any) => void;
				publish: () => void;
				refreshSessions: () => void;
				renameConversation: (conversationId: string, title: string) => void;
				inheritModel: (preset: string) => { provider: string; id: string } | undefined;
				notifyMobile?: (event: Omit<MobileNotificationEvent, "clientId">) => void;
		  }) => NativeCliPort)
		| undefined;
	terminalHost: TerminalHost;
	cwd: string;
	transport: TransportPort;
	runtime: ClientRuntime;
	frames: ClientFrames;
	stateStore: SettingsStorePort;
	clientId: string;
	activeSessionModel: () => { provider: string; id: string } | undefined;
	notifyMobile?: (event: MobileNotificationEvent) => void;
}): NativeCliPort | undefined {
	const {
		factory,
		terminalHost,
		cwd,
		transport,
		runtime,
		frames,
		stateStore,
		clientId,
		activeSessionModel,
		notifyMobile,
	} = opts;
	return factory?.({
		terminalOf: (conversationId, cliCwd) => terminalHost.managerFor(conversationId, cliCwd ?? cwd),
		emit: (msg) => {
			if (!transport.isClosed()) transport.send(msg);
		},
		publish: () => {
			if (runtime.isDisposed()) return;
			runtime.publisher.request();
			runtime.pushConversations();
		},
		refreshSessions: () => void frames.refreshSessions(),
		renameConversation: (conversationId, title) => runtime.registry.get(conversationId)?.rename(title),
		inheritModel: (preset) => {
			const inherit = stateStore.getSettingsSnapshot(clientId).nativeCliInheritModel as
				Record<string, boolean | undefined> | undefined;
			if (!inherit?.[preset]) return undefined;
			return activeSessionModel();
		},
		...(notifyMobile
			? {
					notifyMobile: (event) => notifyMobile({ ...event, clientId }),
				}
			: {}),
	});
}
