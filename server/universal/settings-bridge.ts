/**
 * 通用引擎会话的设置投影：把状态仓库里的设置规范化成一帧 `settings_state`，
 * 以及把设置补丁提交回仓库。
 *
 * 为什么单列一个邻居文件：这里只是「设置 → 帧」的投影与提交，
 * 不碰对话或轮次的运行态；设置来源与出帧端由 `SettingsBridgeHost` 提供。
 */
import type {
	ServerMessage,
	ToolBridgeEngineId,
	ToolBridgeTransport,
	UiSettingsState,
	UiVisionBridgeModel,
} from "../../shared/protocol.js";
import { DEFAULT_PROMPT_DISABLED, DEFAULT_PROMPT_TEMPLATE } from "../../shared/prompt-template.js";
import { normalizeBotDraftSettings } from "../bot-draft-settings.js";
import type { ClientStateStore } from "../client-state.js";
import { normalizeUiLayout, settingsPresetToUi } from "../client-state.js";
import { normalizeComposerCompleteSettings } from "../composer-complete-settings.js";
import type { AskUserWaiter } from "../core/runtime/domains/interactions/index.js";
import { currentCorePluginsHandle } from "../core-plugins-handle.js";
import type { MarkerService } from "../marker-service.js";
import { normalizeQuickAskSettings } from "../quick-ask-settings.js";
import { commitSettingsPatch, type SettingsCommitInput } from "../settings-commit.js";
import type { DiscoveredSkill } from "../skill-discovery.js";
import { DEFAULT_TEMPLATES, type SubagentTemplatesStore } from "../subagent-templates.js";
import { toolBridgeInventory, type ToolBridgeCandidate } from "../tool-bridge-inventory.js";
import { resolveToolBridgeConfig } from "../tool-bridge-settings.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { ModelEntry } from "./model-ops.js";

export interface SettingsBridgeHost {
	stateStore(): ClientStateStore | undefined;
	clientId(): string;
	engine(): ToolBridgeEngineId;
	cwd(): string;
	driver(): BaseAgentDriver;
	markerService(): MarkerService;
	askWaiter(): AskUserWaiter;
	skillsCache(): DiscoveredSkill[];
	subagentTemplates(): SubagentTemplatesStore;
	modelsMap(): Map<string, ModelEntry>;
	toolBridgeCandidates(): ToolBridgeCandidate[];
	hasInternalMcpUrl(): boolean;
	send(message: ServerMessage): void;
}

export function pushUniversalSettings(host: SettingsBridgeHost): void {
	const s = host.stateStore()?.getSettings(host.clientId());
	const isKeelNative = host.engine() === "keel";
	if (isKeelNative && s) {
		host.driver().applySettingsSnapshot?.(s as unknown as Record<string, unknown>);
	}
	const mcpInv = isKeelNative ? currentCorePluginsHandle()?.listMcpServers(host.cwd()) : undefined;
	const bridgeConfig = resolveToolBridgeConfig(s, host.engine());
	const bridgeTransport: ToolBridgeTransport =
		host.engine() === "durable" || isKeelNative
			? "in-process"
			: host.driver().capabilities.mcpTransport === "http"
				? "http-mcp"
				: "none";
	const settings: UiSettingsState = {
		...normalizeQuickAskSettings(s ?? {}),
		...normalizeComposerCompleteSettings(s ?? {}),
		...normalizeBotDraftSettings(s ?? {}),
		steeringMode: s?.steeringMode ?? "all",
		followUpMode: s?.followUpMode ?? "all",
		promptMode: s?.promptMode ?? "append",
		customSystemPrompt: s?.customSystemPrompt ?? "",
		disabledSkills: s?.disabledSkills ?? [],
		disabledExtensions: s?.disabledExtensions ?? [],
		disabledAgentTools: isKeelNative ? [...(s?.disabledAgentTools ?? [])] : [...bridgeConfig.disabledHostTools],
		toolOnDemandTools: isKeelNative ? [...(s?.toolOnDemandTools ?? [])] : [],
		disabledPluginTools: isKeelNative ? [...(s?.disabledPluginTools ?? [])] : [...bridgeConfig.disabledPluginTools],
		nativeCliInheritModel: { ...s?.nativeCliInheritModel },
		terminalToolsEnabled: s?.terminalToolsEnabled ?? true,
		terminalBash: s?.terminalBash ?? true,
		terminalBashIdleMs: s?.terminalBashIdleMs ?? 3000,
		terminalBashMaxForegroundMs: s?.terminalBashMaxForegroundMs ?? 15000,
		toolWatchdogTimeoutMs: s?.toolWatchdogTimeoutMs ?? 1200000,
		readDirEnabled: true,
		bgAutoCleanupMin: s?.bgAutoCleanupMin ?? 0,
		toolLazyLoading: isKeelNative ? Boolean(s?.toolLazyLoading) : false,
		internalMcpEnabled: bridgeConfig.enabled,
		codemodeMode: isKeelNative ? (s?.codemodeMode ?? "on") : "on",
		codemodeInlineBudget: isKeelNative ? (s?.codemodeInlineBudget ?? 3000) : 3000,
		retryMaxAttempts: isKeelNative ? (s?.retryMaxAttempts ?? 0) : 0,
		softCapTokens: isKeelNative ? (s?.softCapTokens ?? 0) : 0,
		softCapByModel: isKeelNative ? { ...(s?.softCapByModel ?? {}) } : {},
		autoCompactionInstructions: isKeelNative ? (s?.autoCompactionInstructions ?? "") : "",
		questionnaireEnabled: s?.questionnaireEnabled ?? true,
		questionPresentation: s?.questionPresentation ?? "queue",
		questionTimeoutSeconds: s?.questionTimeoutSeconds ?? 0,
		toolApprovalEnabled: isKeelNative ? (s?.toolApprovalEnabled ?? true) : true,
		approvalPolicy: { allowAll: false, categories: [] },
		approvalRules: [],
		goalModeEnabled: isKeelNative ? Boolean(s?.goalModeEnabled) : false,
		parallelReminderEnabled: isKeelNative ? Boolean(s?.parallelReminderEnabled) : false,
		thinkingWrap: s?.thinkingWrap ?? false,
		toolsWrap: s?.toolsWrap ?? false,
		toolImagesEnabled: s?.toolImagesEnabled ?? true,
		keepRecentMessages: s?.keepRecentMessages ?? 0,
		compactionPreviewTurns: s?.compactionPreviewTurns ?? 0,
		showForkedParentSessions: isKeelNative ? (s?.showForkedParentSessions ?? true) : true,
		retainFinishedConversations: isKeelNative ? Boolean(s?.retainFinishedConversations) : false,
		bgTaskWakeMode: isKeelNative ? (s?.bgTaskWakeMode ?? "failures") : "failures",
		openRecentSessionOnProjectSwitch: isKeelNative ? (s?.openRecentSessionOnProjectSwitch ?? true) : true,
		skillsFullText: isKeelNative ? [...(s?.skillsFullText ?? [])] : [],
		skillsCatalogMaxDesc: isKeelNative ? (s?.skillsCatalogMaxDesc ?? 250) : 250,
		skillsCatalogShowLocation: isKeelNative ? Boolean(s?.skillsCatalogShowLocation) : false,
		skillsCatalogBudget: isKeelNative ? (s?.skillsCatalogBudget ?? 20000) : 20000,
		skillsMaxFileBytes: isKeelNative ? (s?.skillsMaxFileBytes ?? 8192) : 8192,
		skillsFullTextMaxBytes: isKeelNative ? (s?.skillsFullTextMaxBytes ?? 32768) : 32768,
		chatUploadMaxMb: s?.chatUploadMaxMb ?? 20,
		workspaceUploadMaxMb: s?.workspaceUploadMaxMb ?? 100,
		folderUploadMaxMb: s?.folderUploadMaxMb ?? 32,
		visionBridgeEnabled: isKeelNative ? Boolean(s?.visionBridgeEnabled) : false,
		visionBridgeModel: isKeelNative ? (s?.visionBridgeModel ?? null) : null,
		visionBridgePromptMode: isKeelNative && s?.visionBridgePromptMode === "replace" ? "replace" : "append",
		visionBridgePrompt: isKeelNative ? (s?.visionBridgePrompt ?? "") : "",
		scmCommitMsgPromptMode: s?.scmCommitMsgPromptMode === "replace" ? "replace" : "append",
		scmCommitMsgPrompt: s?.scmCommitMsgPrompt ?? "",
		planModePromptMode: isKeelNative && s?.planModePromptMode === "replace" ? "replace" : "append",
		planModePrompt: isKeelNative ? (s?.planModePrompt ?? "") : "",
		planModeDefaultPrompt: "",
		botDraftDefaultPrompt: "",
		reviewPrompt: isKeelNative ? (s?.reviewPrompt ?? "") : "",
		reviewDisabledSkills: isKeelNative ? [...(s?.reviewDisabledSkills ?? [])] : [],
		...(mcpInv ? { mcpServers: mcpInv.servers } : {}),
		disabledPlugins: s?.disabledPlugins ?? [],
		uiLayout: normalizeUiLayout(s?.uiLayout),
		promptTemplate: s?.promptTemplate || (isKeelNative ? DEFAULT_PROMPT_TEMPLATE : ""),
		promptOverrides: s?.promptOverrides ?? {},
		promptDisabled:
			s?.promptDisabled !== undefined ? [...s.promptDisabled] : isKeelNative ? [...DEFAULT_PROMPT_DISABLED] : [],
		toolPromptOverrides: s?.toolPromptOverrides ?? {},
		toolBridge: {
			engine: host.engine(),
			...bridgeConfig,
			tools: toolBridgeInventory(host.toolBridgeCandidates()),
			supported: bridgeTransport !== "none" && host.hasInternalMcpUrl(),
			transport: bridgeTransport,
		},
		...(() => {
			const preview = host.driver().getPromptPreview?.();
			return {
				effectiveSystemPrompt: preview?.effectiveSystemPrompt ?? "",
				promptSourceDefaults: preview?.promptSourceDefaults ?? {},
				toolsSchema: preview?.toolsSchema ?? "",
			};
		})(),
		visionBridgeDefaultPrompt: "",
		scmCommitMsgDefaultPrompt: "",
		visionModels: [],
		skills: host.skillsCache().map((sk) => ({
			name: sk.name,
			description: sk.description,
			enabled: !(s?.disabledSkills ?? []).includes(sk.name),
		})),
		reviewSkills: [],
		extensions: [],
		presets: (host.stateStore()?.getPresets(host.clientId()) ?? []).map(settingsPresetToUi),
		disabledMarkers: [...host.markerService().current.disabledMarkers],
		markers: host.markerService().listForUi(),
		subagentTemplates: host.subagentTemplates().list(),
		subagentDefaultTemplates: DEFAULT_TEMPLATES.map((t) => t.name),
		subagentDefaultModel: s?.subagentDefaultModel ?? null,
		subagentModels: collectUniversalSubagentModels(host.modelsMap()),
		quickPhrases: s?.quickPhrases ?? [],
		quickPhrasesEnabled: s?.quickPhrasesEnabled ?? true,
		minimalNewChat: s?.minimalNewChat ?? false,
		preserveDraftAcrossConversations: s?.preserveDraftAcrossConversations ?? false,
		quickPhrasesSeeded: host.stateStore()?.getQuickPhrasesSeeded() ?? true,
	};
	host.send({ type: "settings_state", settings });
}

export function collectUniversalSubagentModels(modelsMap: Map<string, ModelEntry>): UiVisionBridgeModel[] {
	const seen = new Set<string>();
	const out: UiVisionBridgeModel[] = [];
	for (const m of modelsMap.values()) {
		const key = `${m.provider}/${m.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			provider: m.provider,
			id: m.id,
			label: `${m.name ?? m.id} (${m.provider})`,
		});
	}
	return out.sort((a, b) =>
		a.provider === b.provider ? a.label.localeCompare(b.label) : a.provider.localeCompare(b.provider),
	);
}

export async function setUniversalSettings(host: SettingsBridgeHost, partial: Record<string, unknown>): Promise<void> {
	if (Array.isArray(partial.disabledMarkers)) {
		host.markerService().setDisabledMarkers(partial.disabledMarkers.filter((x): x is string => typeof x === "string"));
	}
	const stateStore = host.stateStore();
	if (stateStore) {
		const commitPartial: Record<string, unknown> = { ...partial };
		const rawBridgePatch = partial.toolBridge;
		if (rawBridgePatch !== undefined) {
			if (!rawBridgePatch || typeof rawBridgePatch !== "object" || Array.isArray(rawBridgePatch)) {
				throw new Error("Invalid tool bridge settings");
			}
			if ((rawBridgePatch as { engine?: unknown }).engine !== host.engine()) {
				throw new Error("Tool bridge engine mismatch");
			}
		}
		const bridgePatch = rawBridgePatch as { engine?: unknown } | undefined;
		if (bridgePatch === undefined && host.engine() !== "keel") {
			const hasLegacyBridgePatch =
				partial.internalMcpEnabled !== undefined ||
				partial.disabledAgentTools !== undefined ||
				partial.disabledPluginTools !== undefined;
			if (hasLegacyBridgePatch) {
				commitPartial.toolBridge = {
					engine: host.engine(),
					...(partial.internalMcpEnabled !== undefined ? { enabled: partial.internalMcpEnabled } : {}),
					...(partial.disabledAgentTools !== undefined ? { disabledHostTools: partial.disabledAgentTools } : {}),
					...(partial.disabledPluginTools !== undefined ? { disabledPluginTools: partial.disabledPluginTools } : {}),
				};
				delete commitPartial.internalMcpEnabled;
				delete commitPartial.disabledAgentTools;
				delete commitPartial.disabledPluginTools;
			}
		}
		commitSettingsPatch(stateStore, host.clientId(), commitPartial as SettingsCommitInput, {
			engine: host.engine(),
		});
	}
	if (partial.questionnaireEnabled === false) {
		for (const item of host.askWaiter().list()) {
			host.askWaiter().cancelConversation(item.conversationId, "Questionnaire disabled");
		}
	}
	pushUniversalSettings(host);
}
