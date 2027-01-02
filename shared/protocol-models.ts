export interface ModelInfo {
	id: string;
	name: string;
	provider: string;
	reasoning: boolean;
	vision: boolean;
	enabled?: boolean;
	input?: string[];
	supportedThinkingLevels?: string[];
	defaultThinkingLevel?: string;
	contextWindow?: number;
	contextWindowSource?: "discovered" | "override" | "unknown";
	discoverySource?: "discovered" | "override" | "cache" | "builtin";
}

export interface GoalRoleRef {
	convId: string;
	spawned: boolean;
	streaming?: boolean;
	activity?: string;
	activityEn?: string;
}

export interface GoalHistoryEntry {
	goal: string;
	verdict: "pass" | "fail" | "blocked";
	rounds: number;
	feedback: string;
	finishedAt: number;
}

export interface GoalStatus {
	conversationId: string | null;
	goal: string | null;
	reviewModel: string | null;
	maxRounds: number;
	locked: boolean;
	reviewing: boolean;
	round: number;
	status: string;
	statusEn?: string;
	verdict: "pending" | "pass" | "fail" | "blocked";
	feedback?: string;
	wizard: WizardStatus;
	phase?: "idle" | "executing" | "reviewing" | "blocked";
	usage?: { inputTokens: number; outputTokens: number };
	history?: GoalHistoryEntry[];
	execModel?: string | null;
	roles?: { executor?: GoalRoleRef };
}

export interface WizardStatus {
	active: boolean;
	draft: string;
	model: string | null;
	step: number;
	maxSteps: number;
	status: string;
	statusEn?: string;
}

export interface UiEnrichResult {
	id: string;
	status: "matched" | "suggested" | "unmatched";
	contextWindow?: number;
	maxTokens?: number;
	input?: string[];
	reasoning?: boolean;
	thinkingLevelMap?: UiThinkingLevelMap;
	reasoningType?: "budget" | "effort" | "fixed";
	name?: string;
	source?: string;
	matchType?: "exact" | "normalized" | "family" | "hint" | "hint-url";
	suggestions?: string[];
	note?: string;
}
export type UiThinkingLevelMap = Partial<
	Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | number | null>
>;
export interface UiModelConfigEntry {
	id: string;
	name?: string;
	reasoning?: boolean;
	input?: string[];
	contextWindow?: number;
	maxTokens?: number;
	thinkingLevelMap?: UiThinkingLevelMap;
	compat?: Record<string, unknown>;
	samplingParams?: Record<string, unknown>;
	customExtraBody?: string;
	api?: string;
	baseUrl?: string;
}

export interface UiProviderConfig {
	providerId: string;
	name?: string;
	api?: string;
	baseUrl?: string;
	apiKey?: string;
	hasApiKey?: boolean;
	authHeader?: boolean;
	models: UiModelConfigEntry[];
}

export type * from "./protocol-plugins.js";

export interface ProviderStatus {
	id: string;
	name: string;
	configured: boolean;
	source?: string;
	supportsApiKey: boolean;
	supportsOAuth: boolean;
	oauthName?: string;
	usingOAuth: boolean;
}

export type ProviderOAuthPromptPayload =
	| { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
	| {
			type: "select";
			message: string;
			options: { id: string; label: string; description?: string }[];
	  };

export type ProviderOAuthEventPayload =
	| { type: "info"; message: string; links?: { url: string; label?: string }[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| {
			type: "device_code";
			userCode: string;
			verificationUri: string;
			intervalSeconds?: number;
			expiresInSeconds?: number;
	  }
	| { type: "progress"; message: string };

export interface ProviderOAuthFlowState {
	flowId: string;
	provider: string;
	promptId?: string;
	prompt?: ProviderOAuthPromptPayload;
	event?: ProviderOAuthEventPayload;
}

export interface ProviderKeyInfo {
	name: string;
	active: boolean;
}

export type CliContextWindowSource = "discovered" | "override" | "unknown";
export type CliDiscoverySource = "discovered" | "override" | "cache" | "builtin";
export type CliDiscoveryStatus = "ok" | "stale" | "error" | "empty";

export interface CliDiscoveredModel {
	id: string;
	name: string;
	provider?: string;
	reasoning?: boolean;
	vision?: boolean;
	input?: string[];
	supportedThinkingLevels?: string[];
	defaultThinkingLevel?: string;
	contextWindow?: number;
	contextWindowSource?: CliContextWindowSource;
	discoverySource?: CliDiscoverySource;
	thinkingVariants?: Record<string, string>;
}

export interface CliModelOverride {
	name?: string;
	input?: string[];
	supportedThinkingLevels?: string[];
	defaultThinkingLevel?: string;
	contextWindow?: number;
}

/** 发现失败时的诊断详情（#1300）：技术路径与原始错误，界面默认折叠。 */
export interface CliDiscoveryDiagnostics {
	cachePath?: string;
	cacheError?: string;
	cacheFailureKind?: "missing" | "permission" | "corrupt" | "unreadable";
	source?: "cli-cache" | "cli-bundled";
}

export interface CliEngineDiscoveryState {
	engine: string;
	status: CliDiscoveryStatus;
	updatedAt: number;
	error?: string;
	diagnostics?: CliDiscoveryDiagnostics;
	models: CliDiscoveredModel[];
	overrides: Record<string, CliModelOverride>;
}
