import type { DispatchSession, EngineService } from "../engine-service.js";
import {
	SharedViewerRegistry,
	dispatchBackgroundPageCall,
	disposeAllCoreResources,
	findScheduledConversationFile,
	releaseScheduledConversation,
} from "./shared-conversation.js";
import type { ElsewhereRunning, ServerMessage } from "../../../../shared/protocol.js";
import { toServiceInfo, launchOrigin } from "../launch-origin.js";
import type { ModelAdminPort } from "../contracts/model-admin.js";
import type { SessionTrashOpsPort } from "../contracts/session-trash.js";
import { aggregateSessionTrashPorts } from "./session-trash-port-aggregate.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import { QuiesceRejectedError } from "../contracts/quiesce.js";
import type { PluginAgentToolFilter } from "../adapters/tools/plugin-agent-tools.js";
import { PluginToolsBinder } from "./plugin-tools-binder.js";
import { createProjectSource } from "../adapters/state/index.js";
import {
	chatFromPlugin,
	mcpProjectCwds,
	newChatFromPlugin,
	notifyPluginModelChange,
	pickPluginClient,
	readConversationForPlugins,
	refreshMcpProject,
} from "./plugin-engine-hooks.js";
import type {
	PluginChatRequest,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginNewChatRequest,
	PluginRunEvent,
	PluginToolEvent,
} from "../contracts/plugin.js";
import type { AskUserWaiter, createApprovalWaiter } from "../domains/interactions/index.js";
type ApprovalWaiter = ReturnType<typeof createApprovalWaiter>;
import { DEFAULT_PI_CAPABILITIES } from "../engine-capabilities.js";
import type { AgentEngineCapabilities } from "../../../../shared/protocol.js";
import type { MobileNotificationEvent } from "../mobile-notification-events.js";
import { SubagentRegistry } from "../domains/subagents/registry.js";
import { ClientRuntime } from "./client-runtime.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import { resolvePiEngineAttach } from "./engine-mode.js";
import { executeDismissConversation } from "./engine-dismiss.js";
import { resolveServerLang, type ServerLang } from "../i18n.js";
import { saveInterruptedRuns } from "./interrupted-runs.js";
import { activeConversationsOf, pendingMessagesOf, registeredProviderIdsOf, serviceStatusOf } from "./engine-status.js";
import { initializeConnection } from "./connection-init.js";
import {
	applyPluginAgentTools,
	applyPluginCommandCatalog,
	pluginToolFilter,
	refreshBackgroundServers,
	type PluginRefreshHost,
} from "./plugin-refresh.js";
import {
	buildCoordination,
	findSessionOwnerWithClaims,
	listParallelProjectPeers,
	notifyParallelWork,
	type CoordinationHost,
	type ParallelProjectPeer,
	chatFromScheduler,
	releaseSchedulerClient,
	wakeConversation,
	getConversationInfo,
	getConversationInfoBySessionFile,
} from "./engine-coordination.js";
import {
	armOfflineRowExpiry,
	checkHeldSessionNotice,
	clearOfflineRows,
	listExternalRunning,
	offlineRowsTtlMs,
} from "./engine-elsewhere.js";
import { bindSink, detachSink, type SocketLedger } from "./engine-socket-ledger.js";
import { adoptOrphanRuntime, findAdoptableOrphan } from "./engine-orphans.js";
import { TranscriptClaims } from "./transcript-claims.js";
import {
	peekElsewhereQuestion,
	navigateQuestion,
	answerElsewhereQuestion,
	resolveGlobalQuestion,
} from "./engine-takeover.js";
import { isOrphanAdoptionExcludedClientId, isUnattendedClientId } from "../client-id-utils.js";
import { findSessionFileBySessionId, isInsideSessionsDir, readCwdFromSessionHeader } from "../session-search.js";
import {
	broadcastGlobalInteractions,
	relayUnattendedInteractionFrame,
	resolveGlobalToolApproval,
	sendGlobalInteractionsTo,
	settleClientWaiters,
} from "./global-interactions.js";
import { assembleClient } from "./client-assembly.js";
import { dispatchSharedConversationMessage } from "./shared-conversation-dispatch.js";

export { CoreEngineNotReadyError };
import type { CoreEngineOptions } from "./core-engine-options.js";
import type { FrameSender } from "./snapshot-host.js";
export type * from "./core-engine-options.js";

export type { FrameSender } from "./snapshot-host.js";

export class CoreEngine implements EngineService {
	onQuit?: () => boolean;
	onToolEvent?: ((ev: PluginToolEvent) => void) | undefined;
	onRunEvent?: ((ev: PluginRunEvent) => void) | undefined;
	onConversationChanged?: (() => void) | undefined;
	onClientModelChanged?: ((snap: PluginConversationSnapshot) => void) | undefined;
	onClientCwdChanged?: ((cwd: string, roots: string[]) => void) | undefined;
	private readonly pluginModelKeys = new Map<string, string>();

	onNotificationEvent?: (event: MobileNotificationEvent) => void | Promise<void>;

	toolGuard?: EngineService["toolGuard"];
	pluginToolsProvider?: EngineService["pluginToolsProvider"];
	pluginCommandsProvider?: EngineService["pluginCommandsProvider"];
	pluginBgTasksProvider?: EngineService["pluginBgTasksProvider"];
	pluginStopBgTask?: EngineService["pluginStopBgTask"];
	private readonly runtimes = new Map<string, ClientRuntime>();
	private readonly claims = new TranscriptClaims();
	private readonly offlineSince = new Map<string, number>();
	private readonly offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly sharedViewers = new SharedViewerRegistry();

	private readonly sharedSenders = new Map<string, FrameSender>();
	private readonly askWaiters = new Map<string, AskUserWaiter>();
	private readonly approvalWaiters = new Map<string, ApprovalWaiter>();
	private readonly subagentsRegistry = new SubagentRegistry({ now: () => Date.now() });

	private readonly langs = new Map<string, ServerLang>();
	private socketCount = 0;
	private quiescedSince: number | undefined;

	private readonly stateStore: SettingsStorePort;
	private readonly projectSource: ReturnType<typeof createProjectSource>;

	private modelAdmin: ModelAdminPort | undefined;

	private readonly senders = new Map<string, FrameSender>();

	private readonly sockets = new Map<string, Set<FrameSender>>();

	private readonly connectFrames = new Map<string, () => void>();

	private readonly pluginTools = new PluginToolsBinder(() => this.options.pluginToolSync?.());

	constructor(
		private readonly cwd: string,
		private readonly options: CoreEngineOptions,
	) {
		this.stateStore = options.stateStore;
		this.projectSource = createProjectSource({
			store: options.stateStore,
			...(options.agentDir ? { agentDir: options.agentDir } : {}),
		});
	}

	private modelAdminPort(): ModelAdminPort | undefined {
		if (!this.options.modelAdmin) return undefined;
		this.modelAdmin ??= this.options.modelAdmin({
			emit: (msg) => {
				for (const send of this.senders.values()) send(msg);
			},
			flushSnapshot: () => {
				for (const runtime of this.runtimes.values()) runtime.handlers().flushSnapshot();
			},
			isDisposed: () => this.runtimes.size === 0,
			pushModels: async () => {
				for (const runtime of this.runtimes.values()) runtime.handlers().listModels();
			},
		});
		return this.modelAdmin;
	}

	async attach(clientId: string, send: FrameSender, sendShared?: FrameSender): Promise<DispatchSession> {
		if (!(this.options.attach ?? resolvePiEngineAttach())) throw new CoreEngineNotReadyError("attach");
		this.clearOffline(clientId);
		if (sendShared) this.sharedSenders.set(clientId, sendShared);
		const existing = this.runtimes.get(clientId);
		if (existing) {
			this.bindSender(clientId, send);
			this.connectFrames.get(clientId)?.();
			existing.publisher.flush();

			if (sendShared) this.sharedViewers.rebindSender(clientId, sendShared, this.runtimes);
			this.notifyExternalRunning(clientId);
			sendGlobalInteractionsTo(this.globalInteractionsDeps(), clientId);
			existing.startResidentSweep();
			return existing.handlers();
		}
		const orphan = isOrphanAdoptionExcludedClientId(clientId)
			? null
			: findAdoptableOrphan(this.runtimes, this.sockets, clientId);
		if (orphan) {
			const onAdopted = this.options.onClientAdopted ? { onClientAdopted: this.options.onClientAdopted } : {};
			const clearOffline = (id: string) => this.clearOffline(id);
			const bindSender = (id: string, s: FrameSender) => this.bindSender(id, s);
			adoptOrphanRuntime({
				orphan,
				clientId,
				send,
				runtimes: this.runtimes,
				askWaiters: this.askWaiters,
				approvalWaiters: this.approvalWaiters,
				connectFrames: this.connectFrames,
				clearOffline,
				bindSender,
				...onAdopted,
			});

			this.sharedViewers.remapOwner(orphan.oldId, clientId);
			const orphanSender = this.sharedSenders.get(orphan.oldId);
			if (orphanSender) {
				this.sharedSenders.delete(orphan.oldId);
				if (sendShared) this.sharedSenders.set(clientId, sendShared);
				else this.sharedSenders.set(clientId, orphanSender);
			}
			this.notifyExternalRunning();
			sendGlobalInteractionsTo(this.globalInteractionsDeps(), clientId);
			orphan.runtime.startResidentSweep();
			return orphan.runtime.handlers();
		}

		if (this.isQuiesced()) throw new QuiesceRejectedError("新连接被拒绝，请等服务器恢复后重试");
		this.bindSender(clientId, send);
		const heldNotice = this.cwd
			? await checkHeldSessionNotice(this.runtimes, this.sockets, this.options.agentDir ?? this.cwd, this.cwd, clientId)
			: undefined;
		const { runtime, faces, sessions, deliver } = assembleClient({
			clientId,
			cwd: this.cwd,
			options: this.options,
			stateStore: this.stateStore,
			projectSource: this.projectSource,
			pluginTools: this.pluginTools,
			deliverTo: (cid, msg) => this.deliverTo(cid, msg),

			forwardSharedSnapshot: (cid, _product, options) => this.sharedViewers.refreshOwner(cid, this.runtimes, options),
			sharedViewerEntryOf: (viewerId) => {
				const e = this.sharedViewers.entry(viewerId);
				return e ? { ownerId: e.ownerId, conversationId: e.conversationId, readOnly: e.readOnly } : undefined;
			},
			runtimes: this.runtimes,
			sockets: this.sockets,
			claims: this.claims,
			askWaiters: this.askWaiters,
			approvalWaiters: this.approvalWaiters,
			modelAdminPort: () => this.modelAdminPort(),
			langOf: (cid) => this.langOf(cid),
			setLang: (cid, next) => this.langs.set(cid, next),
			listExternalRunning: (cid) => this.listExternalRunning(cid),
			notifyExternalRunning: (cid) => this.notifyExternalRunning(cid),
			toolGuard: this.toolGuard,
			...(this.options.retainEvidence
				? { retainEvidence: (cid, conv) => this.options.retainEvidence!(cid, conv) }
				: {}),
			pluginToolFilter: (cid, conv) => this.pluginToolFilter(cid, conv),
			onToolEvent: this.onToolEvent,
			onRunEvent: this.onRunEvent,
			onClientCwdChanged: this.onClientCwdChanged,
			onTurnSettledOffline: (cid, rt) => {
				armOfflineRowExpiry(cid, rt, this.offlineSince, this.offlineTimers, () => this.notifyExternalRunning());
				this.notifyExternalRunning();
			},
			onConversationChanged: this.onConversationChanged,
			onNotificationEvent: this.onNotificationEvent,
			pluginCommandsProvider: this.pluginCommandsProvider,
			pluginBgTasksProvider: this.pluginBgTasksProvider,
			pluginStopBgTask: this.pluginStopBgTask,
			notifyPluginModelChange: (cid, convId) => this.notifyPluginModelChange(cid, convId),
			subagentsRegistry: this.subagentsRegistry,
			findSessionOwner: (target, excludeClientId) => this.findSessionOwner(target, excludeClientId),

			attachSharedConversation: (targetClientId, owner) =>
				Promise.resolve(
					this.attachSharedConversation(targetClientId, {
						clientId: owner.clientId,
						conversationId: owner.conversationId,
					}),
				),
			checkParallelWork: (clientId, conv) => notifyParallelWork(this.coordinationHost, clientId, conv),
			fallbackPageCall: (req, signal) => this.dispatchBackgroundPageCall(req, signal),
		});
		this.runtimes.set(clientId, runtime);

		this.connectFrames.set(
			clientId,
			await initializeConnection({
				runtime,
				faces,
				sessions,
				modelAdmin: this.modelAdmin,
				stateStore: this.stateStore,
				clientId,
				emit: deliver,
				isQuiesced: () => this.isQuiesced(),
			}),
		);

		runtime.publisher.flush();
		if (heldNotice) deliver(heldNotice);
		this.notifyExternalRunning(clientId);
		sendGlobalInteractionsTo(this.globalInteractionsDeps(), clientId);
		this.onClientCwdChanged?.(runtime.cwd, [...runtime.roots]);
		this.onConversationChanged?.();

		runtime.startResidentSweep();
		return runtime.handlers();
	}

	deliverTo(clientId: string, msg: ServerMessage): void {
		const sockets = this.sockets.get(clientId);
		if (sockets) {
			for (const send of sockets) send(msg);
		}

		if (msg.type === "notice") this.sharedViewers.broadcastToOwnerViewers(clientId, msg);

		if (!isUnattendedClientId(clientId)) this.sharedViewers.relayOwnerInteraction(clientId, msg);
		if (isUnattendedClientId(clientId)) {
			relayUnattendedInteractionFrame(this.globalInteractionsDeps(), clientId, msg);
		}
	}

	private bindSender = (clientId: string, send: FrameSender): void => bindSink(this.socketLedger, clientId, send);

	private get socketLedger(): SocketLedger {
		return {
			sockets: this.sockets,
			senders: this.senders,
			runtimes: this.runtimes,
			connectFrames: this.connectFrames,
			offlineSince: this.offlineSince,
			offlineTimers: this.offlineTimers,
			cleanupRuntime: (id, runtime) => this.cleanupClientRuntime(id, runtime),
			notifyExternalRunning: (id) => this.notifyExternalRunning(id),
		};
	}

	detach = (clientId: string, send: FrameSender): void => detachSink(this.socketLedger, clientId, send);

	private cleanupClientRuntime(clientId: string, runtime: ClientRuntime): void {
		this.sharedViewers.cleanupClient(clientId, this.runtimes);
		this.sharedSenders.delete(clientId);
		const askWaiter = this.askWaiters.get(clientId);
		const approvalWaiter = this.approvalWaiters.get(clientId);
		this.runtimes.delete(clientId);
		this.connectFrames.delete(clientId);
		this.askWaiters.delete(clientId);
		this.approvalWaiters.delete(clientId);
		this.clearOffline(clientId);
		runtime.dispose();
		settleClientWaiters(askWaiter, approvalWaiter);
		if (isUnattendedClientId(clientId)) broadcastGlobalInteractions(this.globalInteractionsDeps(), clientId);
	}

	get = (clientId: string): DispatchSession | undefined => this.runtimes.get(clientId)?.handlers();
	holdsConversation = (clientId: string, convId: string): boolean =>
		Boolean(this.runtimes.get(clientId)?.registry.has(convId));

	async disposeAll(): Promise<void> {
		disposeAllCoreResources({
			recordInterruptedRuns: () => this.recordInterruptedRuns(),
			offlineTimers: this.offlineTimers,
			offlineSince: this.offlineSince,
			askWaiters: this.askWaiters,
			approvalWaiters: this.approvalWaiters,
			runtimes: this.runtimes,
			claims: this.claims,
			senders: this.senders,
			sockets: this.sockets,
			connectFrames: this.connectFrames,
			projectSource: this.projectSource,
		});
		this.socketCount = 0;
		this.quiescedSince = undefined;
	}

	recordInterruptedRuns = (): void => saveInterruptedRuns(this.stateStore, this.runtimes);
	noteSocketOpen = (): void => {
		this.socketCount += 1;
	};
	noteSocketClose = (): void => {
		this.socketCount = Math.max(0, this.socketCount - 1);
	};
	isQuiesced = (): boolean => this.quiescedSince !== undefined;
	quiesce = (): void => {
		this.quiescedSince ??= Date.now();
	};
	unquiesce = (): void => {
		this.quiescedSince = undefined;
	};
	quiesceInfo(): { quiesced: boolean; quiescedSince?: number } {
		const at = this.quiescedSince;
		return at === undefined ? { quiesced: false } : { quiesced: true, quiescedSince: at };
	}
	serviceStatus(): ReturnType<EngineService["serviceStatus"]> {
		return serviceStatusOf({
			version: this.options.version,
			cwd: this.cwd,
			quiesce: this.quiesceInfo(),
			connectedClients: this.socketCount,
			runtimes: this.runtimes,
			service: toServiceInfo(launchOrigin()),
		});
	}
	activeConversations(): number {
		return activeConversationsOf(this.runtimes);
	}
	pendingMessages(): number {
		return pendingMessagesOf(this.runtimes);
	}

	private get pluginHost(): PluginRefreshHost {
		return {
			runtimes: this.runtimes,
			pluginTools: this.pluginTools,
			...(this.pluginToolsProvider ? { pluginToolsProvider: this.pluginToolsProvider } : {}),
			stateStore: this.stateStore,
		};
	}

	applyPluginAgentTools = (): void => applyPluginAgentTools(this.pluginHost);
	applyPluginCommandCatalog = (): void => applyPluginCommandCatalog(this.pluginHost);
	refreshBackgroundServers = (): void => refreshBackgroundServers(this.pluginHost);
	private pluginToolFilter = (clientId: string, conv: Conversation): PluginAgentToolFilter =>
		pluginToolFilter(this.pluginHost, clientId, conv);

	async setLocale(clientId: string, locale: string): Promise<void> {
		const code = locale.trim().slice(0, 16);
		if (!code) return;
		await this.runtimes.get(clientId)?.handlers().setLocale(code);
	}

	private langOf(clientId: string): ServerLang {
		return this.langs.get(clientId) ?? resolveServerLang(this.stateStore.get(clientId).locale);
	}

	readConversationForPlugins(opts?: PluginConversationQuery): PluginConversationSnapshot | null {
		return readConversationForPlugins(this.runtimes, opts);
	}
	newChatFromPlugin(pluginId: string, req: PluginNewChatRequest) {
		return newChatFromPlugin(
			{
				runtimes: this.runtimes,
				attach: (id, send) => this.attach(id, send),
				isQuiesced: () => this.isQuiesced(),
				notifyExternalRunning: (excludeClientId) => this.notifyExternalRunning(excludeClientId),
			},
			pluginId,
			req,
		);
	}
	pluginClient(): DispatchSession | undefined {
		return pickPluginClient(this.runtimes);
	}

	/**
	 * #1297：插件宿主用的回收站运维面。pi 引擎下每个客户端运行时各有一份 registry / transport，
	 * 这里先把本引擎的运行时聚合起来（守卫与「是否在跑」取并集、写操作交给持有该会话的那一份），
	 * 跨引擎的再聚合由 `plugin-client-ports` 的 `createPluginSessionTrashOps` 负责。
	 */
	pluginSessionTrashOps(): SessionTrashOpsPort | undefined {
		const ports: SessionTrashOpsPort[] = [];
		for (const runtime of this.runtimes.values()) {
			try {
				const port = runtime.handlers().pluginSessionTrashOps?.();
				if (port) ports.push(port);
			} catch {}
		}
		return aggregateSessionTrashPorts(ports);
	}

	/** #1297：插件发起的全局变更（回收站）之后，刷新**所有**在线客户端的会话行。 */
	async refreshSessions(): Promise<void> {
		for (const runtime of this.runtimes.values()) {
			try {
				await runtime.handlers().refreshSessions();
			} catch {}
		}
	}
	chatFromPlugin(pluginId: string, req: PluginChatRequest) {
		return chatFromPlugin(
			{
				runtimes: this.runtimes,
				attach: (id, send) => this.attach(id, send),
				isQuiesced: () => this.isQuiesced(),
				...(this.options.conversationDelivery ? { delivery: this.options.conversationDelivery } : {}),
				notifyExternalRunning: (excludeClientId) => this.notifyExternalRunning(excludeClientId),
			},
			pluginId,
			req,
		);
	}
	private notifyPluginModelChange(clientId: string, conversationId: string): void {
		notifyPluginModelChange(this, this.pluginModelKeys, this.runtimes, clientId, conversationId);
	}
	mcpProjectCwds(): string[] {
		return mcpProjectCwds(this.runtimes);
	}
	refreshMcpProject(cwd: string): void {
		refreshMcpProject(this.runtimes, cwd);
	}

	registeredProviderIds(): string[] {
		return registeredProviderIdsOf(this.runtimes);
	}
	private get elsewhereDeps() {
		return {
			runtimes: this.runtimes,
			sockets: this.sockets,
			offlineSince: this.offlineSince,
			hasQuestionOf: (cid: string, convId: string) =>
				Boolean(this.askWaiters.get(cid)?.pendingForSnapshot(convId).length),
		};
	}
	private get takeoverDeps() {
		return {
			runtimes: this.runtimes,
			sendNotice: (id: string, notice: ServerMessage) => this.runtimes.get(id)?.options.transport.send(notice),
			askWaiters: this.askWaiters,
			attachShared: (targetId: string, ownerId: string, convId: string) =>
				this.attachSharedConversation(targetId, { clientId: ownerId, conversationId: convId }),
		};
	}
	listExternalRunning(excludeClientId: string): ElsewhereRunning[] {
		return listExternalRunning(this.elsewhereDeps, excludeClientId, offlineRowsTtlMs());
	}
	private notifyExternalRunning(excludeClientId?: string): void {
		for (const [id, r] of this.runtimes) {
			if (id !== excludeClientId) {
				try {
					r.pushConversations();
				} catch {}
			}
		}
	}
	private clearOffline(clientId: string): void {
		clearOfflineRows(clientId, this.offlineSince, this.offlineTimers);
	}

	private attachSharedConversation(
		viewerId: string,
		owner: { clientId: string; conversationId: string },
		options?: { readOnly?: boolean },
	): boolean {
		const existing = this.sharedViewers.entry(viewerId);
		const send =
			existing?.send ?? this.sharedSenders.get(viewerId) ?? ((msg: ServerMessage) => this.deliverTo(viewerId, msg));
		return this.sharedViewers.open(viewerId, owner.clientId, owner.conversationId, send, this.runtimes, {
			readOnly: options?.readOnly === true,
		});
	}

	takeOverConversation = async (targetId: string, ownerId: string, convId: string): Promise<boolean> => {
		if (!this.attachSharedConversation(targetId, { clientId: ownerId, conversationId: convId }, { readOnly: false })) {
			this.runtimes.get(targetId)?.options.transport.send({
				type: "notice",
				level: "warning",
				text: "这条对话已不存在（原持有方已关闭）",
				textEn: "That conversation is gone (its owner closed it).",
			});
			return false;
		}
		const ok = await this.sharedViewers.handoff(targetId, ownerId, convId, this.runtimes, { preempt: true });
		if (ok) {
			this.sharedViewers.sendFrame(targetId, {
				type: "notice",
				level: "info",
				text: "已接管控制权：对话仍由原持有方托管，可直接继续发送。",
				textEn: "Control handed over: the conversation stays hosted by its owner; keep chatting here.",
			});
			this.notifyExternalRunning();
		}
		return ok;
	};
	dispatchSharedConversationMessage = (
		viewerId: string,
		msg: Parameters<typeof dispatchSharedConversationMessage>[2],
	): boolean =>
		dispatchSharedConversationMessage({ sharedViewers: this.sharedViewers, runtimes: this.runtimes }, viewerId, msg);
	async dismissConversation(clientId: string, msg: Parameters<typeof executeDismissConversation>[2]): Promise<boolean> {
		return executeDismissConversation(
			{
				runtimes: this.runtimes,
				sockets: this.sockets,
				deliverTo: (id, p) => this.deliverTo(id, p),
				cleanupOfflineRuntime: (oid, ort) => this.cleanupClientRuntime(oid, ort),
				notifyExternalRunning: (oid) => this.notifyExternalRunning(oid),
			},
			clientId,
			msg,
		);
	}
	async peekElsewhereQuestion(targetId: string, ownerId: string, convId: string): Promise<void> {
		peekElsewhereQuestion(this.takeoverDeps, targetId, ownerId, convId);
	}
	async navigateQuestion(targetId: string, id: string): Promise<void> {
		await navigateQuestion(this.takeoverDeps, targetId, id);
	}
	answerElsewhereQuestion = (
		...args: [string, string, string, Parameters<typeof answerElsewhereQuestion>[4], boolean?, string?]
	) => Promise.resolve(answerElsewhereQuestion(this.takeoverDeps, ...args));
	private globalInteractionsDeps() {
		return {
			runtimes: this.runtimes,
			askWaiters: this.askWaiters,
			approvalWaiters: this.approvalWaiters,
			deliverTo: (cid: string, msg: ServerMessage) => this.deliverTo(cid, msg),
		};
	}
	resolveGlobalQuestion = (
		...args: [string, Parameters<typeof resolveGlobalQuestion>[2], boolean?, string?, string?]
	): boolean => resolveGlobalQuestion(this.askWaiters, ...args);
	resolveGlobalToolApproval = (
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		_scope?: "once" | "category" | "all",
		owner?: string,
	): boolean => resolveGlobalToolApproval(this.approvalWaiters, id, decision, editedParams, reason, owner);
	getCapabilities(): AgentEngineCapabilities {
		return DEFAULT_PI_CAPABILITIES;
	}
	findSessionOwner(sessionFile: string, excludeClientId?: string) {
		return findSessionOwnerWithClaims(this.runtimes, this.sockets, this.claims, sessionFile, excludeClientId);
	}
	listParallelProjectPeers(cwd: string, excludeConvId?: string, excludeClientId?: string): ParallelProjectPeer[] {
		return listParallelProjectPeers(this.runtimes, this.sockets, cwd, excludeConvId, excludeClientId);
	}

	private get coordinationHost(): CoordinationHost {
		return {
			isQuiesced: () => this.isQuiesced(),
			attach: (clientId, send) => this.attach(clientId, send),
			runtimes: this.runtimes,
			sockets: this.sockets,
			deliverTo: (clientId, msg) => this.deliverTo(clientId, msg),
			clearOffline: (clientId) => this.clearOffline(clientId),
			cleanupRuntime: (clientId, runtime) => this.cleanupClientRuntime(clientId, runtime),
			notifyExternalRunning: (clientId) => this.notifyExternalRunning(clientId),
			parallelReminderEnabled: (clientId) => this.stateStore.getSettings(clientId)?.parallelReminderEnabled !== false,
			externalParallelPeers: (cwd, convId, clientId) => this.options.externalParallelPeers?.(cwd, convId, clientId),
			ownsSessionFile: this.ownsSessionFile,
		};
	}
	chatFromScheduler = (task: Parameters<typeof chatFromScheduler>[1], opts?: Parameters<typeof chatFromScheduler>[2]) =>
		chatFromScheduler(buildCoordination(this.coordinationHost), task, opts);

	wakeConversation = (id: string, text: string, opts?: Parameters<typeof wakeConversation>[3]) =>
		wakeConversation(buildCoordination(this.coordinationHost), id, text, opts);

	deliverSubagentNotice = async (parentId: string, text: string): Promise<boolean> => {
		for (const runtime of this.runtimes.values()) {
			if (!runtime.registry.get(parentId)) continue;
			const receipt =
				typeof runtime.deliverNoteWhenIdle === "function"
					? await runtime.deliverNoteWhenIdle(parentId, text)
					: await runtime.deliverNote(parentId, text);
			return Boolean(receipt && receipt.ok);
		}
		const sessionFile = await findSessionFileBySessionId(
			parentId,
			this.options.agentDir ?? this.cwd,
			this.knownSessionProjectCwds(),
		);
		if (!sessionFile) return false;
		const cwd = (await readCwdFromSessionHeader(sessionFile)) ?? undefined;
		const receipt = await this.wakeConversation(parentId, text, {
			sessionFile,
			...(cwd ? { cwd } : {}),
			taskId: `subagent-notice-${String(parentId).slice(0, 8)}`,
		});
		if (!receipt.ok) console.warn(`[subagent-notice] wake ${parentId} failed: ${receipt.error ?? "unknown"}`);
		return Boolean(receipt.ok);
	};
	getConversation = (id: string) => getConversationInfo(this.runtimes, id);

	getConversationBySessionFile = (sessionFile: string) => getConversationInfoBySessionFile(this.runtimes, sessionFile);
	releaseSchedulerClient = (taskId: string): void =>
		releaseSchedulerClient(buildCoordination(this.coordinationHost), taskId);
	scheduledConversationFile = (ownerId: string, convId: string) =>
		findScheduledConversationFile(this.runtimes, ownerId, convId);

	ownsSessionFile = (file: string): boolean =>
		isInsideSessionsDir(this.options.agentDir ?? this.cwd, file, this.knownSessionProjectCwds());

	private knownSessionProjectCwds(): string[] {
		const out = new Set<string>();
		for (const runtime of this.runtimes.values()) {
			if (runtime.cwd) out.add(runtime.cwd);
			for (const conv of runtime.registry.list()) if (conv.meta.cwd) out.add(conv.meta.cwd);
		}
		for (const clientId of this.runtimes.keys()) {
			try {
				for (const p of this.stateStore.get(clientId).projects ?? []) {
					if (p.path) out.add(p.path);
				}
			} catch {}
		}
		return [...out];
	}
	private dispatchBackgroundPageCall = (
		req: import("../contracts/page.js").PageCallRequest,
		signal: { aborted?: boolean },
	) => dispatchBackgroundPageCall(this.runtimes, this.sockets, req, signal, this.options.headlessPageCall);
	openSharedConversation = (
		viewerId: string,
		ownerId: string,
		convId: string,
		send: FrameSender,
		options?: { readOnly?: boolean },
	) => this.sharedViewers.open(viewerId, ownerId, convId, send, this.runtimes, options);
	closeSharedConversation = (viewerId: string) => this.sharedViewers.close(viewerId, this.runtimes);
	sharedConversationTarget = (viewerId: string) => this.sharedViewers.target(viewerId, this.runtimes);
	releaseScheduledConversation = (sessionFile: string) =>
		releaseScheduledConversation(
			this.runtimes,
			this.findSessionOwner(sessionFile),
			(c, r) => this.cleanupClientRuntime(c, r),
			() => this.notifyExternalRunning(),
		);
}
