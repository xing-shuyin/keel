import { rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
	NativeCliLaunch,
	NativeCliLaunched,
	NativeCliRestore,
	NativeCliRestored,
	NativeCliTarget,
} from "./core/runtime/contracts/native-cli.js";
import { defaultNativeCliTitle } from "./core/runtime/domains/native-cli/title.js";
import { openSessionManagerAsync } from "./core/runtime/session-open.js";
import { customSessionDirForSessionFile, resolvePiSessionDir } from "./core/runtime/pi-session-dir.js";
import {
	isDefaultNativeCliTitle,
	persistNativeCliConfig,
	readNativeCliConfig,
	validateNativeCliConfig,
} from "./native-cli.js";
import {
	assignNativeCliProcessId,
	cleanupNativeCliStagingFiles,
	mergeNativeCliStatus,
	observerErrorStatus,
	planNativeCliEvent,
	prepareNativeCliRuntimeSession,
	resolveNativeCliBinding,
	retainNativeCliStagingPaths,
	type NativeCliTerminalsHandle,
} from "./native-cli-binding.js";
import type { NativeCliSessionEvent } from "./native-cli-runtime.js";
import type { NativeCliRuntimeHooks } from "./native-cli-runtime.js";
import { persistNativeCliBinding, type NativeCliBinding } from "./native-cli-state.js";
import { nativeCliTitleFromSessionFile, nativeCliTitleFromTerminalOutput } from "./native-cli-title.js";
import {
	formatRemoteWorkspaceUri,
	isRemoteWorkspaceUri,
	parseRemoteWorkspaceUri,
	resolveWorkspaceSessionDir,
	type RemoteSshService,
} from "./remote-ssh-service.js";
import type { NativeCliConfig, NativeCliStatus, ServerMessage, TerminalInfo } from "../shared/protocol.js";

export interface NativeCliHostTerminals extends NativeCliTerminalsHandle {
	createNativeCli(
		id: string,
		cwd: string,
		cols: number,
		rows: number,
		fallbackCwd: string,
		title: string,
		opts: { nativeCli: NativeCliConfig },
	): Promise<TerminalInfo | null>;

	getNativeCliTerminal(id: string): TerminalInfo | undefined;

	getRawOutput?(id: string): string | undefined;

	nativeCliRuntime?: NativeCliRuntimeHooks;
}

export interface NativeCliHostOptions {
	dataDir: string;

	terminalsOf(conversationId: string, cwd?: string): NativeCliHostTerminals | undefined;

	emit(msg: ServerMessage): void;

	publish(): void;

	refreshSessions(): void;

	renameConversation?(conversationId: string, title: string): void;

	remoteService(): RemoteSshService | null;

	inheritModel?(preset: NativeCliConfig["preset"]): NativeCliConfig["model"] | undefined;

	notify?(input: {
		kind: "approval" | "done" | "error" | "question";
		eventId: string;
		sessionId: string;
		conversationId: string;
		occurredAt: number;
	}): void;
	now?(): number;
}

interface CliEntry {
	conversationId: string;
	config: NativeCliConfig;
	cwd: string;
	title: string;
	terminalId: string;

	manager: SessionManager;
	binding: NativeCliBinding;
	status?: NativeCliStatus;
}

const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/;

async function resolveLaunchCwd(
	requested: string | undefined,
	service: RemoteSshService | null,
): Promise<{ cwd: string; remote: boolean }> {
	if (requested !== undefined) {
		if (typeof requested !== "string" || !requested || requested.length > 4096 || CONTROL_CHARACTERS.test(requested))
			throw new Error("Invalid CLI working directory");
	}
	const raw = requested ?? "";
	if (!isRemoteWorkspaceUri(raw)) {
		const cwd = resolve(raw || ".");
		let isDirectory = false;
		try {
			isDirectory = statSync(cwd).isDirectory();
		} catch {
			isDirectory = false;
		}
		if (!isDirectory) throw new Error("CLI working directory is not a directory");
		return { cwd, remote: false };
	}
	const parsed = parseRemoteWorkspaceUri(raw);
	if (!parsed || parsed.port < 1 || parsed.port > 65535) throw new Error("Invalid SSH workspace URI");
	const cwd = formatRemoteWorkspaceUri(parsed.username, parsed.host, parsed.port, parsed.remotePath);
	if (!service) throw new Error("SSH service is unavailable");
	if (!(await service.sftpStat(cwd, parsed.remotePath)).isDirectory)
		throw new Error("CLI working directory is not a remote directory");
	return { cwd, remote: true };
}

export class NativeCliHost {
	private readonly byConversation = new Map<string, CliEntry>();
	private readonly options: NativeCliHostOptions;

	constructor(options: NativeCliHostOptions) {
		this.options = options;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	bindingKeyOf(conversationId: string): string | undefined {
		return this.byConversation.get(conversationId)?.binding.key;
	}

	statusOf(conversationId: string): NativeCliStatus | undefined {
		return this.byConversation.get(conversationId)?.status;
	}

	async launch(input: NativeCliLaunch): Promise<NativeCliLaunched> {
		const service = this.options.remoteService();
		const config = this.resolveConfig(input.config);
		const { cwd, remote } = await resolveLaunchCwd(input.cwd, service);
		if (config.keepAlive && !remote) throw new Error("CLI keep-alive requires an SSH workspace");
		const terminals = this.terminalsFor(input.conversationId, cwd);
		const terminalId = `cli-${input.conversationId}`;

		const baseDir = resolveWorkspaceSessionDir(this.options.dataDir, cwd);
		const manager = cwd.startsWith("ssh://")
			? SessionManager.create(baseDir)
			: SessionManager.create(baseDir, resolvePiSessionDir(baseDir));
		const binding = resolveNativeCliBinding({ config, cwd, session: manager });
		const entry: CliEntry = {
			conversationId: input.conversationId,
			config,
			cwd,
			title: input.title,
			terminalId,
			manager,
			binding,
		};
		this.byConversation.set(entry.conversationId, entry);
		try {
			if (config.keepAlive) persistNativeCliConfig(manager, config, entry.title);
			persistNativeCliBinding(manager, binding);
			this.installHooks(entry, terminals);
			const terminal = await terminals.createNativeCli(terminalId, cwd, 100, 30, cwd, entry.title, {
				nativeCli: config,
			});
			if (!terminal) throw new Error("Native CLI process could not be created");
			if (!config.keepAlive) persistNativeCliConfig(manager, config, entry.title);
			persistNativeCliBinding(manager, binding);
			const sessionFile = manager.getSessionFile();
			return { terminalId, cwd, ...(sessionFile ? { sessionFile } : {}) };
		} catch (error) {
			this.byConversation.delete(entry.conversationId);

			if (!config.keepAlive) this.discardTranscript(manager);
			throw error;
		}
	}

	async restore(input: NativeCliRestore): Promise<NativeCliRestored | undefined> {
		const manager = await openSessionManagerAsync(
			input.sessionFile,
			customSessionDirForSessionFile(dirname(input.sessionFile), input.cwd),
		);
		const rawConfig = readNativeCliConfig(manager);
		if (!rawConfig) return undefined;
		const config = validateNativeCliConfig(rawConfig);
		const service = this.options.remoteService();
		const { cwd, remote } = await resolveLaunchCwd(input.cwd, service);
		if (config.keepAlive && !remote) throw new Error("CLI keep-alive requires an SSH workspace");
		const terminals = this.terminalsFor(input.conversationId, cwd);
		const terminalId = `cli-${input.conversationId}`;
		const binding = resolveNativeCliBinding({ config, cwd, session: manager });
		const title = manager.getSessionName()?.trim() || defaultNativeCliTitle(config);
		const entry: CliEntry = {
			conversationId: input.conversationId,
			config,
			cwd,
			title,
			terminalId,
			manager,
			binding,
		};
		this.byConversation.set(entry.conversationId, entry);
		try {
			this.installHooks(entry, terminals);
			const terminal = await terminals.createNativeCli(terminalId, cwd, 100, 30, cwd, entry.title, {
				nativeCli: config,
			});
			if (!terminal) throw new Error("Native CLI process could not be created");
			persistNativeCliBinding(manager, binding);
			return { terminalId, cwd, config, title };
		} catch (error) {
			this.byConversation.delete(entry.conversationId);
			throw error;
		}
	}

	async reconnect(target: NativeCliTarget): Promise<void> {
		const entry = this.byConversation.get(target.conversationId);
		if (!entry) throw new Error("CLI conversation is not owned by this client");
		const terminals = this.terminalsFor(entry.conversationId, entry.cwd);
		this.installHooks(entry, terminals);

		entry.title = target.title || entry.title;
		const terminal = await terminals.createNativeCli(entry.terminalId, entry.cwd, 100, 30, entry.cwd, entry.title, {
			nativeCli: entry.config,
		});
		if (!terminal) throw new Error("Native CLI process could not be created");
	}

	applyTitle(target: NativeCliTarget): void {
		const entry = this.byConversation.get(target.conversationId);
		if (!entry) return;
		entry.title = target.title;
		try {
			entry.manager.appendSessionInfo(target.title);
		} catch {}
		this.options.refreshSessions();
	}

	private resolveConfig(input: NativeCliConfig): NativeCliConfig {
		const config: NativeCliConfig = { ...input };
		delete config.model;
		if (config.preset === "custom") return config;
		const inherited = this.options.inheritModel?.(config.preset);
		if (inherited) config.model = inherited;
		return config;
	}

	private terminalsFor(conversationId: string, cwd: string): NativeCliHostTerminals {
		const terminals = this.options.terminalsOf(conversationId, cwd);
		if (!terminals) throw new Error("CLI terminal manager is not available for this conversation");
		if (typeof terminals.createNativeCli !== "function")
			throw new Error("This terminal manager cannot start a native CLI");
		return terminals;
	}

	private installHooks(entry: CliEntry, terminals: NativeCliHostTerminals): void {
		const owned = (): boolean => this.byConversation.get(entry.conversationId) === entry;
		const persist = (binding: NativeCliBinding): void => persistNativeCliBinding(entry.manager, binding);
		const hooks: NativeCliRuntimeHooks = {
			reference: () => ({ key: entry.binding.key, nativeId: entry.binding.nativeId }),
			prepare: async (_id, config, cwd, signal, onEvent, observeOnly) => {
				if (!owned()) throw new Error("CLI conversation is no longer owned by this client");
				return prepareNativeCliRuntimeSession({
					config,
					binding: entry.binding,
					cwd,
					dataDir: this.options.dataDir,
					signal,
					...(observeOnly ? { observeOnly: true } : {}),
					onEvent,
					...(isRemoteWorkspaceUri(cwd) ? { service: this.options.remoteService() ?? undefined } : {}),
					persist,
				});
			},
			onEvent: (terminalId, event) => {
				if (entry.terminalId === terminalId) this.handleEvent(entry, event);
			},
			onStatus: (terminalId, status) => {
				if (entry.terminalId !== terminalId) return;
				this.setStatus(entry, status);
			},
			onRetainFiles: (terminalId, paths) => {
				if (entry.terminalId !== terminalId || !entry.config.keepAlive) return;
				retainNativeCliStagingPaths(entry.binding, paths);
				persist(entry.binding);
			},
			onProcess: (terminalId, created) => {
				if (entry.terminalId !== terminalId) return void 0;
				if (assignNativeCliProcessId(entry.binding, created)) {
					persist(entry.binding);

					if (created) void this.cleanupStaging(entry);
				}
				return entry.binding.processId;
			},
		};
		terminals.nativeCliRuntime = hooks;
	}

	private setStatus(entry: CliEntry, patch: Partial<NativeCliStatus>): void {
		entry.status = mergeNativeCliStatus(entry.status, patch, this.now());
		if (this.byConversation.get(entry.conversationId) !== entry) return;
		this.options.publish();
		if (patch.phase === "exited") void this.cleanupStaging(entry);
	}

	private handleEvent(entry: CliEntry, event: NativeCliSessionEvent): void {
		if (this.byConversation.get(entry.conversationId) !== entry) return;
		if (event.type === "error" && event.code === "event_observer") {
			const alive = Boolean(
				this.options.terminalsOf(entry.conversationId, entry.cwd)?.getNativeCliTerminal?.(entry.terminalId),
			);
			this.setStatus(entry, observerErrorStatus(entry.status, { message: event.message, terminalAlive: alive }));
			return;
		}

		const plan = planNativeCliEvent({
			event,
			binding: entry.binding,
			current: entry.status,
			titleIsDefault: isDefaultNativeCliTitle(entry.title, entry.config.preset, entry.config.executable),
			now: this.now(),
		});
		if (!plan) return;
		if (plan.persist) persistNativeCliBinding(entry.manager, entry.binding);
		if (plan.status) this.setStatus(entry, plan.status);
		if (plan.refreshTitle) this.refreshTitleFromTerminal(entry);
		const sessionId = entry.manager.getSessionId();
		if (plan.submitted) {
			this.options.emit({
				type: "native_cli_prompt_submitted",
				eventId: event.eventId,
				conversationId: entry.conversationId,
				sessionId,
				occurredAt: this.now(),
			});
			return;
		}
		if (!plan.kind) return;
		this.options.notify?.({
			kind: plan.kind,
			eventId: `${entry.binding.key}:${event.eventId}`,
			sessionId,
			conversationId: entry.conversationId,
			occurredAt: this.now(),
		});
		this.options.emit({
			type: "native_cli_event",
			eventId: `${sessionId}:${entry.binding.key}:${event.eventId}`,
			kind: plan.kind,
			conversationId: entry.conversationId,
			sessionId,
			occurredAt: this.now(),
		});
	}

	private refreshTitleFromTerminal(entry: CliEntry): void {
		const hint = {
			title: entry.title,
			preset: entry.config.preset,
			executable: entry.config.executable,
		};
		let title: string | undefined;
		const localPiSession = entry.config.preset === "pi" && !isRemoteWorkspaceUri(entry.cwd);
		if (localPiSession) {
			if (entry.binding.nativeId) title = nativeCliTitleFromSessionFile(entry.binding.nativeId, hint);

			const noSession = (entry.config.args ?? []).includes("--no-session");
			if (!title && !noSession) return;
		}
		if (!title) {
			const raw = this.options.terminalsOf(entry.conversationId, entry.cwd)?.getRawOutput?.(entry.terminalId);
			if (raw) title = nativeCliTitleFromTerminalOutput(raw, hint);
		}
		if (!title) return;
		this.applyTitle({
			conversationId: entry.conversationId,
			terminalId: entry.terminalId,
			config: entry.config,
			cwd: entry.cwd,
			title,
		});
		this.options.renameConversation?.(entry.conversationId, title);
		this.options.publish();
	}

	private async cleanupStaging(entry: CliEntry): Promise<void> {
		if (!isRemoteWorkspaceUri(entry.cwd) || !entry.binding.stagingPaths?.length) return;
		const removed = await cleanupNativeCliStagingFiles({
			binding: entry.binding,
			cwd: entry.cwd,
			service: this.options.remoteService(),
		});
		if (removed.length && this.byConversation.get(entry.conversationId) === entry)
			persistNativeCliBinding(entry.manager, entry.binding);
	}

	private discardTranscript(manager: SessionManager): void {
		const file = manager.getSessionFile();
		if (!file) return;
		try {
			rmSync(file, { force: true });
		} catch {}
	}
}
