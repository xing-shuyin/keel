/**
 * 设置面板 / 预设 / 技能 / MCP / 标记 / 工具桥的跨端协议类型（含 UiSettingsState）。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */
import type { NativeCliInheritModel } from "./engine-catalog.js";
import type {
	EngineId,
	QueueMode,
	ThinkingLevel,
	UiApprovalPolicyState,
	UiApprovalRule,
	UiExtensionInfo,
	UiLayoutPrefs,
	UiSkillInfo,
} from "./protocol.js";

export interface UiSettingsPreset {
	name: string;
	/** 预设字段组范围："prompt" = 只捕获提示词组（设置面板按模板展示）；缺省 = 全量快照 */
	scope?: "prompt";
	plugins?: UiPresetPluginDependency[];
	promptMode: "append" | "replace";
	customSystemPrompt: string;
	promptTemplate: string;
	promptOverrides: Record<string, string>;
	promptDisabled: string[];
	disabledSkills: string[];
	disabledExtensions: string[];
	reviewPrompt: string;
	reviewDisabledSkills: string[];
}

export interface UiPresetCatalogEntry {
	id: string;
	name: string;
	description: string;
	author: string;
	tags: string[];
	url: string;
	issueUrl: string;
	updatedAt: string;
	summary?: {
		promptMode: string;
		skills: number;
		agentTools: number;
		hasTemplate: boolean;
		hasReviewPrompt: boolean;
	};
}

export interface UiPresetPluginDependency {
	id: string;
	name?: string;
	source?: string;
	version?: string;
}

export interface UiPresetImportPreview {
	plugins?: UiPresetPluginDependency[];
	name: string;
	description: string;
	author: string;
	tags: string[];
	format: string;
	version: number;
	fields: string[];
	ignored: string[];
	rejected: string[];
	replaces: boolean;
	summary: NonNullable<UiPresetCatalogEntry["summary"]>;
	settings?: Record<string, unknown>;
	customSystemPrompt: string;
	promptTemplate: string;
	reviewPrompt: string;
	disabledSkills: string[];
	disabledExtensions: string[];
	promptDisabled: string[];
}

/**
 * 子代理权限模式（协议单源，服务端闸门与设置页共用）：
 * `normal` 不加限制；`readonly` 只放行只读工具与只读 bash 命令；`verify` 在只读之上再放行测试套件。
 */
export type SubagentSecurityMode = "normal" | "readonly" | "verify";

export interface UiSubagentTemplate {
	name: string;
	description: string;
	descriptionEn?: string;
	promptMode: "append" | "replace";
	systemPrompt: string;
	systemPromptEn?: string;
	enabledSkills: string[];
	enabledExtensions: string[];
	model: string;
	thinkingLevel: string;
	enabled: boolean;
	/**
	 * 权限模式。设置快照下发的**永远是生效值**（服务端已按模板名算过启发式），
	 * 页面保存时原样回传 → 从此该模板显式固定，不再受名称关键字推断影响。
	 */
	securityMode?: SubagentSecurityMode;
}

export interface UiVisionBridgeModel {
	provider: string;
	id: string;
	label: string;
}

export type McpScope = "global" | "project";

/**
 * MCP 工具暴露方式，与 pi 的 `McpExposure` 同口径：
 * `direct` 内联声明进上下文，`codemode` / `deferred` 不内联（分别走 codemode / tool_search），`hidden` 不可达。
 * 定义在这里保持 `server/protocol.ts` 不依赖 node 类型（前端也直接消费它）。
 */
export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

export interface UiMcpToolInfo {
	name: string;
	description?: string;
}

export interface UiMcpServer {
	name: string;
	scope: McpScope;
	command?: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	type?: "stdio" | "http" | "streamable-http";
	timeout?: number;
	protocolVersion?: string;
	enabled?: boolean;
	description?: string;
	/**
	 * 服务器默认的工具暴露方式。`undefined` = 请求里没带（保存时保留文件里的原值），
	 * `null` = 明确回到缺省（保存时删掉该字段，即 pi 的 `codemode`）。
	 */
	exposure?: McpExposure | null;
	/** 单个工具的暴露方式；`null` 同上表示删掉该字段。 */
	toolExposure?: Record<string, McpExposure> | null;
	status?: "running" | "stopped" | "error";
	overriddenBy?: McpScope;
	usingPreviousConfig?: boolean;
	error?: string;
	tools?: UiMcpToolInfo[];
}

export interface RemoteMcpServer {
	id: string;
	name: string;
	displayName?: string;
	description: string;
	homepage?: string;
	package?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	transport: "stdio" | "http";
	source: string;
	downloads?: number;
	verified?: boolean;
	iconUrl?: string;
}

export interface RemoteSkillSummary {
	id: string;
	name: string;
	description: string;
	repo: string;
	url?: string;
}

export interface UiMarkerInfo {
	name: string;
	enabled: boolean;
	guidance: string[];
	label?: string;
	pluginId?: string;
}

export interface UiToolPromptOverride {
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
}

export interface UiBridgedToolInfo {
	name: string;
	label?: string;
	description?: string;
	source: "host" | "plugin" | "engine";
	pluginId?: string;
}

export type ToolBridgeEngineId = Exclude<EngineId, "pi">;
export type ToolBridgeTransport = "http-mcp" | "in-process" | "none";

export interface UiToolBridgeConfig {
	enabled: boolean;
	disabledHostTools: string[];
	disabledPluginTools: string[];
}

export interface UiToolBridgeState extends UiToolBridgeConfig {
	engine: ToolBridgeEngineId;
	tools: UiBridgedToolInfo[];
	supported: boolean;
	transport: ToolBridgeTransport;
	blockedReason?: string;
}

export interface ToolBridgeSettingsPatch {
	engine: ToolBridgeEngineId;
	enabled?: boolean;
	disabledHostTools?: string[];
	disabledPluginTools?: string[];
}

export interface QuickAskAttachment {
	id: string;
	kind: "file" | "directory" | "conversation";
	name: string;
	content: string;
	path?: string;
	image?: { data: string; mimeType: string };
}

export interface QuickAskMessage {
	role: "user" | "assistant";
	content: string;
	attachments?: QuickAskAttachment[];
}

export type QuickAskTranslateTarget =
	"auto" | "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | "de" | "fr" | "es" | "ru" | "pt" | "it" | "tr";
export type QuickAskTranslateStyle = "natural" | "literal" | "technical";
export type QuickAskContextSource =
	| { kind: "file" | "directory"; path: string; cwd?: string }
	| { kind: "conversation"; conversationId?: string; sessionFile?: string; owner?: string }
	| { kind: "upload"; name: string; data: string; mimeType?: string };
export interface QuickAskContextRequest {
	source: QuickAskContextSource;
	scope?: "recent" | "full" | "listing" | "content";
	clientId?: string;
}

export type QuickAskStreamEvent =
	| { type: "start"; model: string }
	| { type: "delta"; text: string }
	| { type: "done"; text: string; model: string }
	| { type: "error"; error: string };

export interface UiSettingsState {
	promptMode: "append" | "replace";
	customSystemPrompt: string;
	promptTemplate: string;
	promptOverrides: Record<string, string>;
	promptDisabled: string[];
	toolPromptOverrides: Record<string, UiToolPromptOverride>;
	toolBridge?: UiToolBridgeState;
	disabledSkills: string[];
	disabledExtensions: string[];
	disabledAgentTools: string[];
	/** 按需列表：列内工具直接关闭（与 `disabledAgentTools` 取并集）。 */
	toolOnDemandTools: string[];
	disabledPluginTools: string[];
	/** @deprecated 遗留别名（由 disabledAgentTools 推导）：全开才算开。Off → terminal_*
	 *  tools are removed from the active set and the guidance prompt is not injected. */
	nativeCliInheritModel: NativeCliInheritModel;
	terminalToolsEnabled: boolean;
	terminalBash: boolean;
	terminalBashIdleMs: number;
	terminalBashMaxForegroundMs: number;
	toolWatchdogTimeoutMs: number;
	readDirEnabled: boolean;
	bgAutoCleanupMin: number;
	toolLazyLoading: boolean;
	internalMcpEnabled?: boolean;
	codemodeMode: "on" | "only";
	codemodeInlineBudget: number;
	questionnaireEnabled: boolean;
	questionPresentation?: "queue" | "all" | "manual";
	toolApprovalPresentation?: "queue" | "all" | "manual";
	questionTimeoutSeconds?: number;
	toolApprovalEnabled: boolean;
	approvalPolicy: UiApprovalPolicyState;
	approvalRules: UiApprovalRule[];
	parallelReminderEnabled: boolean;
	goalModeEnabled: boolean;
	thinkingWrap: boolean;
	devNoCache?: boolean;
	autoReload?: boolean;
	toolsWrap: boolean;
	toolImagesEnabled: boolean;
	keepRecentMessages: number;
	/** 压缩卡片下额外只读预览的轮数；0 关闭，不改变真实消息列表。 */
	compactionPreviewTurns: number;
	reversePagination?: boolean;
	showForkedParentSessions: boolean;
	retainFinishedConversations: boolean;
	bgTaskWakeMode: "failures" | "batch" | "never";
	openRecentSessionOnProjectSwitch: boolean;
	skillsFullText: string[];
	skillsCatalogMaxDesc: number;
	skillsCatalogShowLocation: boolean;
	skillsCatalogBudget: number;
	skillsMaxFileBytes: number;
	skillsFullTextMaxBytes: number;
	chatUploadMaxMb?: number;
	workspaceUploadMaxMb?: number;
	folderUploadMaxMb?: number;
	visionBridgeEnabled: boolean;
	visionBridgeModel: string | null;
	decisionProvider?: "builtin" | "jev" | "openai-json";
	decisionModel?: string | null;
	decisionEndpoint?: string;
	decisionApiKey?: string;
	visionBridgePromptMode: "append" | "replace";
	visionBridgePrompt: string;
	scmCommitMsgPromptMode: "append" | "replace";
	scmCommitMsgPrompt: string;
	quickAskEnabled: boolean;
	quickAskModel: string | null;
	quickAskThinking: ThinkingLevel;
	botDraftModel: string | null;
	botDraftThinking: ThinkingLevel;
	botDraftPrompt: string;
	quickAskSystemPrompt: string;
	quickAskExplainPrompt: string;
	quickAskTranslateModel: string | null;
	quickAskTranslateEnabled: boolean;
	quickAskTranslateTarget: QuickAskTranslateTarget;
	quickAskTranslateStyle: QuickAskTranslateStyle;
	quickAskTranslatePrompt: string;
	quickAskReferenceMenus: boolean;
	composerCompleteEnabled: boolean;
	composerCompleteModel: string | null;
	composerCompleteMinChars: number;
	composerCompleteAutoContinue: boolean;
	composerCompletePrompt: string;
	composerCompleteReference: string;
	composerCompleteContextScope: "off" | "recent" | "last_assistant";
	composerCompleteWorkspaceContext: boolean;
	quickAskConversationScope: "recent" | "full";
	quickAskFolderScope: "listing" | "content";
	planModePromptMode: "append" | "replace";
	planModePrompt: string;
	reviewPrompt: string;
	reviewDisabledSkills: string[];
	disabledPlugins: string[];
	uiLayout: UiLayoutPrefs;
	effectiveSystemPrompt: string;
	promptSourceDefaults: Record<string, string>;
	promptSections?: { name: string; text: string; chars: number }[];
	toolsSchema: string;
	visionBridgeDefaultPrompt: string;
	scmCommitMsgDefaultPrompt: string;
	planModeDefaultPrompt: string;
	botDraftDefaultPrompt: string;
	visionModels: UiVisionBridgeModel[];
	skills: UiSkillInfo[];
	reviewSkills: UiSkillInfo[];
	extensions: UiExtensionInfo[];
	presets: UiSettingsPreset[];
	disabledMarkers: string[];
	markers: UiMarkerInfo[];
	subagentTemplates: UiSubagentTemplate[];
	subagentDefaultModel: string | null;
	subagentMaxDepth?: number;
	subagentAutoWakeMaxTurns?: number;
	steeringMode: QueueMode;
	followUpMode: QueueMode;
	retryMaxAttempts: number;
	softCapTokens: number;
	softCapByModel: Record<string, number>;
	autoCompactionInstructions: string;
	quickPhrases: string[];
	quickPhrasesEnabled: boolean;
	minimalNewChat: boolean;
	preserveDraftAcrossConversations: boolean;
	quickPhrasesSeeded: boolean;
	subagentModels: UiVisionBridgeModel[];
	subagentDefaultTemplates: string[];
	mcpServers?: UiMcpServer[];
	mcpGlobalConfigPath?: string;
	mcpProjectConfigPath?: string;
}
