import type { ClientId, ConversationId } from "../contracts/ids.js";
import type { ModelAdminPort, ModelMemoryPort } from "../contracts/model-admin.js";
import type { SettingsFramePort } from "../contracts/settings.js";
import type { SlashCommandsPort } from "../contracts/commands.js";
import type { FilesPort } from "../contracts/files.js";
import type { SandboxPort } from "../contracts/sandbox.js";
import type { WorkspaceHostPort } from "../contracts/workspace.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { WorktreePort } from "../contracts/worktree.js";
import type { BackgroundPort } from "../contracts/background.js";
import type { PluginsPort } from "../contracts/plugins.js";
import type { SessionSurface } from "./session-surface.js";
import type { GoalHostPorts } from "./goal-handlers.js";
import type { ClockPort, TransportPort } from "../contracts/ports.js";
import type { SnapshotConversationView, SnapshotEnvView } from "../contracts/snapshot-view.js";
import type { PresetTranscriptPort } from "../contracts/presets.js";
import type { ChatModeState, PresetState } from "../domains/tools/index.js";
import type { DispatchHandlers } from "../adapters/wire/index.js";
import type { DispatchSession } from "../engine-service.js";
import type { WorktreeInfo } from "../../../../shared/protocol.js";
import type { TurnInput, TurnSubmitVerdict } from "../contracts/session.js";
import type { ComposerDraftsStore } from "../composer-drafts.js";
import type { Conversation, ConversationInit, ConversationRegistry } from "../kernel/conversation/index.js";
import type { SnapshotProductBuilder, SnapshotPublisher } from "../domains/snapshots/index.js";
import type { TurnRunner, TurnRunnerDeps } from "../domains/turns/index.js";
import type { SessionListScanState } from "../session-list-scan.js";
import type { SessionRegistry } from "./session-registry.js";
import type { BashKills } from "../domains/background/index.js";
import type { ScmCommitMessagePort } from "../contracts/scm.js";
import type { NoteStructured } from "./note-delivery.js";
import type { ClientRuntime } from "./client-runtime.js";

export type ClientEnvView = Omit<SnapshotEnvView, "clientId" | "cwd" | "workspaceRoots">;

export type SessionTitleResult = { title: string } | void;

export interface ClientFrames {
	pushSettings(): void;
	refreshSessions(requestId?: string): Promise<void>;

	refreshSessionsFor?(targetCwd: string, requestId?: string): Promise<void>;

	resendSessionRows?(): void;

	pruneSessionCache?(target: string): void;
	pushProjects(): Promise<void>;
	listModels(): void;

	pushDefaultModel(): void;
}

export interface ClientRuntimeOptions extends GoalHostPorts {
	clientId: ClientId;
	cwd: string;
	workspaceRoots?: readonly string[];
	sharedFileScope?: () => { cwd: string; readOnly: boolean } | undefined;
	onCwdChanged?: (cwd: string, roots: readonly string[]) => void;
	onConversationChanged?: () => void;

	env: () => ClientEnvView;
	clock: ClockPort;
	transport: TransportPort;

	viewOf?: (conversation: Conversation) => SnapshotConversationView;

	presets?: PresetState;

	chatModes?: ChatModeState;

	presetTranscript?: () => PresetTranscriptPort | undefined;
	isAllowedPath?(path: string): boolean;
	projectCwds?(): Iterable<string>;
	agentDir?: string;

	persistSessionTitle?(sessionFile: string, title: string): Promise<SessionTitleResult> | SessionTitleResult;
	terminalManagerFor?(conversationId: string): unknown;
	getLang?(): string;

	resolveToolApproval?(
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		scope?: "once" | "category" | "all",
	): boolean;

	resolveQuestion?(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean;
	answerQuestion?(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<void>;
	builders?: SnapshotProductBuilder;
	sessions?: SessionRegistry;
	turnEvents?: TurnRunnerDeps["events"];
	onTurnError?: (conversationId: ConversationId, error: unknown) => void;

	onDispose?: () => void;

	modelAdmin?: ModelAdminPort;

	settingsFrame?: () => SettingsFramePort | undefined;
	releasePendingApprovals?(reason: string): number;

	drafts?: ComposerDraftsStore;

	commandsPathOf?: (workspaceRoot: string) => string;

	background?: () => BackgroundPort | undefined;

	bashKills?: BashKills;

	scmCommitMessage?: () => ScmCommitMessagePort | undefined;

	slashCommands?: () => SlashCommandsPort | undefined;

	turnContextFor?(conversationId: string): import("../contracts/host-tools.js").HostTurnContext | undefined;

	attachments?: () => import("../contracts/attachments.js").AttachmentsPort | undefined;

	files?: () => FilesPort | undefined;

	workspaceHost?: () => WorkspaceHostPort | undefined;

	sandbox?: () => SandboxPort | undefined;

	stateStore?: () => SettingsStorePort | undefined;

	worktree?: () => WorktreePort | undefined;

	plugins?: () => PluginsPort | undefined;

	nativeCli?: () => import("../contracts/native-cli.js").NativeCliPort | undefined;

	nativeCliState?: import("../domains/native-cli/index.js").NativeCliConversations;
	bots?: () => import("../contracts/bots.js").BotChatPort | undefined;

	toolInfo?: () => import("../contracts/session.js").ToolInfoPort | undefined;

	quickAskConversation?: () => import("../contracts/quick-ask.js").QuickAskConversationReadPort | undefined;

	uiBridge?: () => import("../contracts/ui-bridge.js").UiBridgePort | undefined;

	enginePermissionMode?: () => import("../contracts/engine-extras.js").EnginePermissionModePort | undefined;

	commandCwd?: () => string;

	modelMemory?: ModelMemoryPort;

	resolveModel?(provider: string, id: string): Promise<unknown | undefined>;

	onSessionModelChanged?(conversationId: ConversationId): void;

	getQueuedQuestions?: () => import("../../../../shared/protocol.js").UiQueuedQuestion[];
	hasQuestionOf?: (conversationId: ConversationId) => boolean;
	elsewhere?: () => readonly import("../../../../shared/protocol.js").ElsewhereRunning[];
	findSessionOwner?: (
		sessionFile: string,
	) =>
		{ title: string; isStreaming: boolean; connected?: boolean; clientId: string; conversationId: string } | undefined;

	retainEvidence?(conversation: Conversation): Partial<import("../domains/sessions/retain.js").DisplaceRetainFacts>;

	cancelDiscardedSchedules?(input: import("../domains/turns/index.js").CancelDiscardedInput): Promise<void>;

	attachSharedConversation?(owner: {
		clientId: string;
		conversationId: string;
		title: string;
		isStreaming: boolean;
	}): Promise<boolean>;
	findRuntime?: (clientId: string) => ClientRuntime | undefined;

	hasExternalSubagentChild?: (conversationId: string) => boolean;
	checkParallelWork?: (conv: Conversation | undefined) => void;
}

export interface DispatchRuntime {
	readonly clientId: ClientId;
	readonly options: ClientRuntimeOptions;
	readonly registry: ConversationRegistry<Conversation>;
	readonly publisher: SnapshotPublisher;
	readonly turns: TurnRunner;

	readonly drafts: ComposerDraftsStore;

	readonly sessionLimits: Map<string, number>;

	readonly cwd: string;
	readonly roots: readonly string[];

	isDisposed(): boolean;

	requireFrames(): ClientFrames;

	optionalFrames(): ClientFrames | undefined;

	surface(): SessionSurface;
	createConversation(init?: Partial<ConversationInit>): Conversation;

	openChildConversation(init: { parentId: string; title: string; cwd?: string; persist?: boolean }): Conversation;
	activeConversationId(): string | undefined;
	historyRoot(): string | undefined;
	historyRootFor(cwd: string): string | undefined;

	historyScanFor(targetCwd?: string): { root?: string; matchCwd?: string };
	historyExtraRootsFor(targetCwd?: string): readonly string[];
	historyState(): ReadonlyMap<string, SessionListScanState>;

	rebindFrames(): {
		flush(forceFull?: boolean): void;
		pushSessions(): void;
		pushProjects(): void;
		refreshSessionsFor(cwd: string): Promise<void>;
		resendSessionRows?(): void;
	};

	currentWorktreeInfo(): WorktreeInfo | null;
	setWorktreeInfo(info: WorktreeInfo | null): void;

	feedTurn(input: string | TurnInput, queue?: boolean, target?: Conversation): Promise<TurnSubmitVerdict>;
	removeQueued(
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
		conversationId?: string,
	): Promise<void>;

	drainParkedPrompts(conversationId: string): Promise<boolean>;

	parkTurn(conversationId: string, input: string | TurnInput, policy?: "notice" | "queue" | "direct"): boolean;

	noteConversation(conversationId: string, text: string, structured?: NoteStructured): Promise<void>;

	pushConversations(): void;

	handlers(): DispatchSession;

	pushSettings(): void;
}

export interface DispatchAssembly {
	handlers: DispatchHandlers;
	dispose(): void;
}
