import { AsyncLocalStorage } from "node:async_hooks";
import { join, resolve } from "node:path";
import type {
	AgentToolTable,
	PluginBgTask,
	PluginChatRequest,
	PluginChatResult,
	PluginCommandDef,
	PluginConversationListItem,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginLoadScope,
	PluginNewChatRequest,
	PluginNewChatResult,
} from "./contracts.js";
import type { GateRecord, LoadedPlugin, PluginEffectStack, Sender } from "./contracts.js";
import type { MarkerTool } from "../markers/index.js";
import { LeftPanelRunningStore } from "../left-panel-running.js";
import type { PluginBusEvent, PluginModelInfo, PluginStats, UiPluginInfo, UiPluginUi } from "../../shared/protocol.js";
import { PluginGrantsStore } from "../plugin-grants.js";
import { PluginDomConsent } from "../plugin-dom.js";
import type { UiRuntimeUi } from "../plugin-manifest.js";
import type { PluginLogEntry } from "../plugin-logs.js";
import { cleanupRemovedPlugins } from "../plugin-removal.js";
import { PluginPermissionStore, type PermissionFamily } from "../plugin-permissions.js";
import { normalizeWorkspaceRoots } from "../client-state.js";
import type { PluginLlmRequest, PluginLlmResult } from "../plugin-llm.js";
import type { DecisionBatchItem, DecisionBatchResult, DecisionRequest, DecisionResult } from "../decision-service.js";
import type { McpProjectRuntimeRegistry } from "../mcp-project-runtime.js";
import {
	findPluginProxy,
	getPluginService,
	hasPluginService,
	listPluginServices,
	onPluginService,
	providePluginService,
	registerPluginProxy,
	unregisterPluginProxy,
	type PluginServiceRegistryHost,
} from "../plugin-service-registry.js";
import { PluginInbox } from "../plugin-inbox.js";
import type { PluginDeliveryEntry } from "./manager-delivery.js";
export class PluginManagerState {
	readonly loaded = new Map<string, LoadedPlugin>();

	staleCodeWarned = new Set<string>();
	attempted = new Set<string>();
	senders = new Set<Sender>();

	lastPluginData = new WeakMap<Sender, Map<string, string>>();
	messageHandlers = new Map<string, Set<(payload: unknown, from?: string) => void>>();
	agentTools = new Map<string, AgentToolTable>();
	onAgentToolsChanged: (() => void) | undefined = undefined;
	pluginCommands = new Map<string, Map<string, PluginCommandDef>>();
	onCommandsChanged: (() => void) | undefined = undefined;
	pluginBgTasks = new Map<string, Map<string, PluginBgTask>>();
	onBgTasksChanged: (() => void) | undefined = undefined;
	pluginMarkers = new Map<string, Map<string, MarkerTool<unknown>>>();
	onMarkersChanged: (() => void) | undefined = undefined;
	readonly panelRunning = new LeftPanelRunningStore();
	panelPushTimer: ReturnType<typeof setTimeout> | null = null;
	panelSweepTimer: ReturnType<typeof setInterval> | null = null;
	epochCounter = 0;
	lifecycleGeneration = 0;
	loadingByScope = new Map<PluginLoadScope, Promise<UiPluginInfo[]>>();
	reloading: Promise<UiPluginInfo[]> | undefined;
	activatingEffects = new Set<PluginEffectStack>();
	catalogEpoch = 0;
	globalCwd!: string;
	readonly httpWorkspace = new AsyncLocalStorage<{ cwd: string; roots: string[] }>();
	get cwdValue(): string {
		return this.httpWorkspace.getStore()?.cwd ?? this.globalCwd;
	}
	set cwdValue(value: string) {
		this.globalCwd = value;
	}
	globalWorkspaceRoots: string[] = [];
	get workspaceRoots(): string[] {
		return this.httpWorkspace.getStore()?.roots ?? this.globalWorkspaceRoots;
	}
	set workspaceRoots(value: string[]) {
		this.globalWorkspaceRoots = value;
	}
	readonly grants: PluginGrantsStore;
	readonly domConsentStore: PluginDomConsent;
	readonly domWants = new Map<string, boolean>();
	pathAccessRequester: ((pluginId: string, dir: string, reason?: string) => Promise<boolean>) | undefined = undefined;
	onGrantsChanged: (() => void) | undefined = undefined;
	uiRuntime = new Map<string, UiRuntimeUi>();
	proxyRoutes = new Map<string, { pluginId: string; host: string; port: number }>();
	uiBase = new Map<string, UiPluginUi>();
	manifestDiags = new Map<string, string[]>();
	runtimeDiags = new Map<string, string[]>();
	pluginLogs = new Map<string, PluginLogEntry[]>();
	pluginServices = new Map<string, { pluginId: string; service: unknown }>();
	serviceListeners = new Map<string, Set<(service: unknown | undefined) => void>>();
	constructor(
		readonly dataDir: string,
		cwd: string,
		readonly builtinCatalogPath?: string,
	) {
		cleanupRemovedPlugins(dataDir);
		this.cwdValue = resolve(cwd);
		this.grants = new PluginGrantsStore(dataDir);
		this.permGrants = new PluginPermissionStore(dataDir);
		this.domConsentStore = new PluginDomConsent(dataDir);
	}
	get pluginsDir(): string {
		return join(this.dataDir, "plugins");
	}
	notifyCwd(next: string): void {
		const abs = resolve(next);
		if (abs === this.cwdValue) return;
		this.cwdValue = abs;
		for (const [id, p] of this.loaded) {
			for (const h of p.cwdHandlers) {
				try {
					h(abs);
				} catch (err) {
					console.error(`[plugin:${id}] cwd-change handler failed:`, err);
				}
			}
		}
	}
	notifyWorkspaceRoots(roots: string[] | undefined): void {
		const next = normalizeWorkspaceRoots(roots ?? []);
		if (next.length === this.workspaceRoots.length && next.every((p, i) => p === this.workspaceRoots[i])) return;
		this.workspaceRoots = next;
	}
	protected serviceRegistryHost(): PluginServiceRegistryHost {
		return {
			proxyRoutes: () => this.proxyRoutes,
			pluginServices: () => this.pluginServices,
			serviceListeners: () => this.serviceListeners,
		};
	}
	registerProxy(pluginId: string, prefix: string, target: unknown): string | null {
		return registerPluginProxy(this.serviceRegistryHost(), pluginId, prefix, target);
	}
	unregisterProxy(pluginId: string, prefix: string): boolean {
		return unregisterPluginProxy(this.serviceRegistryHost(), pluginId, prefix);
	}
	provideService(pluginId: string, name: string, service: unknown): () => void {
		return providePluginService(this.serviceRegistryHost(), pluginId, name, service);
	}
	getService<T>(name: string): T | undefined {
		return getPluginService<T>(this.serviceRegistryHost(), name);
	}
	hasService(name: string): boolean {
		return hasPluginService(this.serviceRegistryHost(), name);
	}
	listServices(): Array<{ name: string; pluginId: string }> {
		return listPluginServices(this.serviceRegistryHost());
	}
	onService<T>(name: string, handler: (service: T | undefined) => void): () => void {
		return onPluginService<T>(this.serviceRegistryHost(), name, handler);
	}
	findProxy(path: string): { prefix: string; pluginId: string; host: string; port: number } | undefined {
		return findPluginProxy(this.serviceRegistryHost(), path);
	}
	conversationProvider: ((options?: PluginConversationQuery) => PluginConversationSnapshot | null) | undefined =
		undefined;
	chatProvider: ((pluginId: string, req: PluginChatRequest) => Promise<PluginChatResult>) | undefined = undefined;
	newChatProvider: ((pluginId: string, req: PluginNewChatRequest) => Promise<PluginNewChatResult>) | undefined =
		undefined;
	workItemsProvider:
		| ((
				pluginId: string,
				method: keyof import("../../plugin-sdk/index.js").PluginWorkItems,
				args: Record<string, unknown>,
		  ) => Promise<unknown>)
		| undefined = undefined;
	llmProvider: ((pluginId: string, req: Partial<PluginLlmRequest>) => Promise<PluginLlmResult>) | undefined = undefined;
	decisionProvider:
		| {
				evaluate(pluginId: string, req: DecisionRequest): Promise<DecisionResult>;
				evaluateBatch(
					pluginId: string,
					items: readonly DecisionBatchItem[],
					opts?: { concurrency?: number },
				): Promise<DecisionBatchResult>;
		  }
		| undefined = undefined;
	conversationLister:
		(() => Array<PluginConversationListItem> | Promise<Array<PluginConversationListItem>>) | undefined = undefined;
	/** #1297：跨在线运行时聚合的回收站运维面（守卫 / 运行中拒绝 / purge / 变更推送）。 */
	sessionTrashOps?: import("../core/runtime/contracts/session-trash.js").PluginSessionTrashOps;
	conversationSearcher:
		| ((
				query: string,
				limit?: number,
		  ) => Array<{ id: string; title: string }> | Promise<Array<{ id: string; title: string }>>)
		| undefined = undefined;
	conversationWriter:
		| ((
				conversationId: string,
				text: string,
				attachments?: Array<{ path: string; mode?: string }>,
		  ) => Promise<{ ok: boolean; error?: string }>)
		| undefined = undefined;
	runSteerer: ((conversationId: string, text: string) => Promise<{ ok: boolean; error?: string }>) | undefined =
		undefined;
	runAborter: ((conversationId: string) => Promise<{ ok: boolean; error?: string }>) | undefined = undefined;
	modelLister: (() => PluginModelInfo[] | Promise<PluginModelInfo[]>) | undefined = undefined;
	mcpProjects: McpProjectRuntimeRegistry | undefined = undefined;
	readonly permGrants: PluginPermissionStore;
	readonly inboxes = new Map<string, PluginInbox>();

	readonly ledgers = new Map<string, PluginDeliveryEntry>();
	permissionRequester:
		| ((
				pluginId: string,
				req: {
					family: PermissionFamily;
					hosts?: string[];
					models?: string[];
					reason?: string;
					reasonEn?: string;
				},
		  ) => Promise<{ ok: boolean; remember: boolean }>)
		| undefined = undefined;
	onPermGrantsChanged: (() => void) | undefined = undefined;
	readonly statsHandlers = new Set<(s: PluginStats) => void>();
	readonly streamingHandlers = new Set<(ev: { conversationId?: string; delta: string }) => void>();
	readonly busHandlers = new Map<string, Set<(ev: PluginBusEvent) => void>>();
	chatWaiters: Array<{ conversationId: string; runId?: string; done: (ended: boolean) => void }> = [];
	activatingGates = new Map<string, GateRecord>();
}
