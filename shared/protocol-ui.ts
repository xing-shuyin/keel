/**
 * Web UI 的对话内容块 / 宿主状态 / 引擎状态协议。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */
import type { SessionKey } from "./session.js";
import type {
	ContextCategoryUsage,
	NativeCliConversation,
	PlanState,
	QueuedPromptItem,
	SandboxInfo,
	UiActionSuggestion,
	UiPendingQuestion,
	UiToolApproval,
	WorktreeInfo,
} from "./protocol.js";
import type { ComposerDraftValue } from "./composer-draft.js";
import type { ModelErrorReport } from "./model-error-types.js";

export interface UiTextBlock {
	type: "text";
	text: string;
	truncated?: boolean;
}

export interface UiThinkingBlock {
	type: "thinking";
	thinking: string;
}

export interface UiToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	argumentsText?: string;
	argumentsTruncated?: boolean;
}

export interface UiImageBlock {
	type: "image";
	dataUrl?: string;
	mimeType?: string;
}

export interface UiBashBlock {
	type: "bash";
	command: string;
	output: string;
	exitCode?: number;
	cancelled?: boolean;
	truncated?: boolean;
}

export type UiContentBlock =
	UiTextBlock | UiThinkingBlock | UiToolCallBlock | UiImageBlock | UiBashBlock | { type: string; [k: string]: unknown };

export interface UiMessage {
	id: string;
	/**
	 * 生成这条 user 消息的提示词幂等键（客户端生成、服务端回显）。前端据此精确收口乐观回显与
	 * 「已交付但转录未落账」的桥接气泡；历史消息没有这个字段。
	 */
	clientId?: string;
	role: string;
	content: UiContentBlock[];
	timestamp?: number;
	durationMs?: number;
	model?: string;
	provider?: string;
	usageCost?: number;
	stopReason?: string;
	errorMessage?: string;
	/**
	 * 模型错误的分类结果（判据只由 `server/model-error.ts` 的 `classifyModelError` 产出，
	 * 见 issue #978）。`errorMessage` 保持原文不动，UI 优先显示 `errorInfo.summary`，
	 * 原文放在「查看原始响应」里；`retries` 是本轮收尾时固定下来的自动重试次数。
	 */
	errorInfo?: ModelErrorReport;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	customType?: string;
	details?: unknown;
	tokensBefore?: number;
	/**
	 * `compactionSummary` only: whether the card can fetch the folded messages
	 * behind it. Absent/true for the pi engine; false for external engines whose
	 * folded history lives in the engine transcript, not in the host's store.
	 */
	historyAvailable?: boolean;
}

export interface UiModelInfo {
	id: string;
	name: string;
	provider: string;
	vision: boolean;
}

export type ServiceSupervisor = "launchd" | "systemd" | "windows-watchdog";

export interface UiServiceInfo {
	name: string;
	supervisor: ServiceSupervisor;
}

/**
 * 内核（唯一的 pi-web-ui 服务进程）的安装形态。客户端据此判断"我连的这份是哪来的、
 * 关掉桌面壳之后还在不在"，推导只在 `server/kernel-identity.ts`（见 docs/archive/architecture-kernel.md）。
 */
export type KernelInstallKind = "global-npm" | "packaged" | "source";

/**
 * `/api/health` 携带的公开快照。刻意不含 pid / 数据目录 / node 路径：
 * health 是免鉴权端点（page-picker 扩展靠它探测身份），公网绑定场景不该泄露本机路径。
 */
export interface KernelPublicInfo {
	mode: "service" | "standalone";
	supervisor: ServiceSupervisor | null;
	serviceName: string | null;
	version: string;
	installKind: KernelInstallKind;
	startedAt: number;
	uptimeMs: number;
	/** 内核自己的协议版本（`shared/protocol-version.ts`）：壳与之不等时提示升级对应一侧。 */
	protocol: number;
	/** 内核要求的最低壳能力版本：高过客户端自己的 SHELL_CAPABILITY_VERSION 就先更新壳。 */
	minShell: number;
	/** `disabled` = 显式关掉了数据目录单实例锁（KEEL_ALLOW_MULTI_INSTANCE=1）。 */
	lock: "held" | "disabled";
}

export interface UiHostMetrics {
	cpuPercent: number | null;
	memoryPercent: number;
}

import type { AgentEngineCapabilities, DshPermissionOption, UiAgentPreset } from "./protocol-contracts.js";
export type { AgentEngineCapabilities, DshPermissionOption, UiAgentPreset };

export type EngineId = import("./engine-catalog.js").NativeCliEngineId;

export interface EngineStatus {
	id: string;
	installed: boolean;
	packageName?: string;
	version?: string;
	latestVersion?: string | null;
	hasUpdate?: boolean;
	updating?: boolean;
	uninstalling?: boolean;
}

export interface UiState {
	/** 当前会话的稳定行身份（与行列表 SessionRow.key 同口径；未就绪时可缺省）。 */
	sessionKey?: SessionKey;
	nativeCli?: NativeCliConversation;
	sharedConversation?: {
		owner: string;
		conversationId: string;
		readOnly?: boolean;
		/** 当前这一轮的输入控制端（运行中才有；空闲时不带键）。 */
		controller?: string;
	} | null;
	/** The active conversation itself is view only (native subagent transcript). */
	readOnly?: boolean;
	clientId: string;
	cwd: string;
	sessionId: string;
	sessionFile?: string;
	engineCapabilities?: AgentEngineCapabilities;
	workspaceRoots?: string[];
	homeDir?: string;
	desktopDir?: string;
	conversationId: string;
	isEphemeral?: boolean;
	sandbox?: SandboxInfo | null;
	worktree?: WorktreeInfo | null;
	rev: number;
	messages: UiMessage[];
	historyStart?: number;
	historyTotal?: number;
	historyGeneration?: string;
	streamingMessage: UiMessage | null;
	isStreaming: boolean;
	completionPending?: boolean;
	turnTiming?: { startedAt: number; finishedAt?: number } | null;
	model: UiModelInfo | null;
	thinkingLevel: string;
	agentPreset?: { id: string; name: string; locked: boolean } | null;
	/** 当前会话绑定的 Bot（私聊）：UI 据此显示身份并去掉房间语义。 */
	bot?: { id: string; name: string } | null;
	permission?: string | null;
	availableThinkingLevels: string[];
	queue: {
		steering: string[];
		followUp: string[];
		entries?: {
			steering: QueuedPromptItem[];
			followUp: QueuedPromptItem[];
		};
	};
	errorMessage?: string;
	retry?: {
		attempt: number;
		maxAttempts: number;
		delayMs: number;
		errorMessage: string;
	} | null;
	compaction?: {
		reason: string;
		startedAt: number;
	} | null;
	pendingQuestion?: UiPendingQuestion | null;
	actionSuggestions?: UiActionSuggestion[] | null;
	pendingApproval?: UiToolApproval | null;
	pendingApprovals?: UiToolApproval[];
	subagentHandoffs?: Array<{ fromRunId: string; toRunId: string; timestamp: number }>;
	plan?: PlanState | null;
	planMode?: boolean;
	delegateMode?: boolean;
	delegateConvId?: string | null;
	/** 输入框草稿：文字与附件引用是同一条记录（`composer-drafts` 是唯一落盘口）。 */
	draft?: ComposerDraftValue | null;
	tools: string[];
	version: number;
	piConfigured: boolean;
	piAgentInstalled: boolean;
	stats: {
		totalMessages: number;
		tokens: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			total: number;
		};
		cost: number;
		contextUsage: {
			tokens: number | null;
			contextWindow: number;
			percent: number | null;
			estimated?: boolean;
			softCap?: number | null;
			contextWindowSource?: "discovered" | "override" | "unknown";
			categories?: ContextCategoryUsage[];
		};
	};
	modelDiscovery?: { status: "ok" | "stale" | "error" | "empty"; updatedAt?: number; error?: string };
}
