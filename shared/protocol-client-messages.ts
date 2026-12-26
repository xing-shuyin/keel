/**
 * Web → 宿主 的客户端消息协议（ClientMessage 联合）。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */
import type { NativeCliInheritModel } from "./engine-catalog.js";
import type { QueuedPromptAttachment } from "./protocol-attachments.js";
import type { SchedulerTaskInput } from "./protocol-scheduler.js";
import type { SessionTreeFilter } from "./protocol-session-tree.js";
import type { RemoteSshProbeParams } from "./protocol-remote.js";
import type { OpenSessionCommand, SessionCommand } from "./session.js";
import type {
	CanvasGraph,
	CanvasTriggerDraft,
	CommandDef,
	EngineId,
	MaterialBlob,
	McpScope,
	NativeCliConfig,
	PlanStep,
	PromptAttachment,
	QuestionAnswer,
	QueueMode,
	QuickAskTranslateStyle,
	QuickAskTranslateTarget,
	SamplingOverrides,
	ThinkingLevel,
	ToolBridgeSettingsPatch,
	UiApprovalRule,
	UiLayoutPrefs,
	UiMcpServer,
	UiModelConfigEntry,
	UiPresetPluginDependency,
	UiProviderConfig,
	UiSubagentTemplate,
	UiToolPromptOverride,
} from "./protocol.js";

export type ClientMessage =
	| SessionCommand
	| OpenSessionCommand
	| { type: "hello"; clientId: string; protocolVersion?: number; locale?: string }
	| { type: "canvas_list" }
	| { type: "canvas_load"; id: string; requestId?: string }
	| { type: "canvas_save"; graph: CanvasGraph; baseRev?: number; requestId?: string }
	| { type: "canvas_delete"; id: string }
	| { type: "canvas_run_all"; graphId: string; initialPrompt?: string; cwd?: string; materials?: string[] }
	| { type: "canvas_run_node"; graphId: string; nodeId: string; prompt?: string; materials?: string[] }
	| { type: "canvas_stop_node"; graphId: string; nodeId: string }
	| { type: "canvas_stop_all"; graphId: string }
	| { type: "canvas_steer_node"; graphId: string; nodeId: string; message: string }
	| { type: "canvas_review_node"; graphId: string; nodeId: string; decision: "approve" | "reject"; comment?: string }
	| { type: "canvas_reset_status"; graphId: string }
	| { type: "canvas_cards" }
	| { type: "canvas_card_delete"; id: string }
	| { type: "canvas_get_log"; graphId: string; nodeId: string }
	| { type: "canvas_clear_log"; graphId: string; nodeId: string }
	| { type: "canvas_trigger_list"; requestId: string; graphId?: string }
	| { type: "canvas_trigger_save"; requestId: string; trigger: CanvasTriggerDraft }
	| { type: "canvas_trigger_toggle"; requestId: string; id: string; enabled: boolean }
	| { type: "canvas_trigger_delete"; requestId: string; id: string }
	| { type: "canvas_trigger_regenerate_token"; requestId: string; id: string }
	| { type: "canvas_trigger_run"; requestId: string; id: string }
	| { type: "set_locale"; locale: string }
	| { type: "get_commands" }
	| {
			type: "prompt";
			text: string;
			clientId?: string;
			samplingOverrides?: SamplingOverrides;
			targetConversationId?: string;
			queue?: boolean;
			steer?: boolean;
			attachments?: PromptAttachment[];
	  }
	| {
			type: "queue_remove";
			kind: "steer" | "followUp";
			text: string;
			index?: number;
			id?: string;
	  }
	| {
			type: "draft_update";
			sessionId: string;
			text: string;
			ts: number;
			/** 未发送的附件：与 text 一起存、一起恢复（只允许引用，内联字节在服务端被丢弃）。 */
			attachments?: QueuedPromptAttachment[];
	  }
	| {
			type: "terminal_create";
			terminalId: string;
			ownerKind?: "client" | "conversation";
			nativeCli?: NativeCliConfig;
			title?: string;
			locale?: string;
			cwd: string;
			cols: number;
			rows: number;
			conversationId?: string;
			agentBash?: boolean;
	  }
	| {
			type: "terminal_cli_paste";
			requestId: string;
			terminalId: string;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
			data: string;
			attachments?: PromptAttachment[];
	  }
	| {
			type: "terminal_cli_control";
			requestId: string;
			terminalId: string;
			conversationId: string;
			ownerKind: "conversation";
			action: "detach" | "reconnect" | "stop";
	  }
	| {
			type: "terminal_attach";
			terminalId: string;
			cols: number;
			rows: number;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
	  }
	| {
			type: "terminal_input";
			terminalId: string;
			data: string;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
	  }
	| {
			type: "terminal_resize";
			terminalId: string;
			cols: number;
			rows: number;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
	  }
	| { type: "terminal_kill"; terminalId: string; conversationId?: string; ownerKind?: "client" | "conversation" }
	| {
			type: "rename_terminal";
			terminalId: string;
			title: string;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
	  }
	| {
			type: "run_command";
			terminalId: string;
			command: CommandDef;
			cols: number;
			rows: number;
			conversationId?: string;
	  }
	| { type: "extensions_reload" }
	| { type: "extension_inventory"; reqId: number }
	| { type: "list_commands" }
	| { type: "save_commands"; commands: CommandDef[] }
	| { type: "abort" }
	| { type: "abort_bash"; conversationId?: string }
	| { type: "retry_last" }
	| { type: "kill_background_server"; taskId?: string }
	/**
	 * 清掉一条**已结束**的后台任务记录（面板上的「清除」）：不杀进程（早就没了），只是不再回看。
	 * 运行中的行走 `kill_background_server` —— 两件事语义不同，别合并成一个消息。
	 */
	| { type: "forget_bg_job"; taskId: string }
	| { type: "kill_background_servers" }
	| { type: "list_bg_servers" }
	| { type: "project_scripts"; cwd?: string }
	| { type: "start_bg_script"; script: string; cwd?: string }
	| { type: "restart_bg_job"; taskId: string }
	| { type: "clean_bg_leftovers"; minutes?: number }
	| { type: "search_files"; reqId: number; query: string; scope?: string }
	| { type: "search_sessions"; reqId: number; query: string }
	| {
			type: "load_earlier_messages";
			count?: number;
			all?: boolean;
			conversationId?: string;
			beforeId?: string;
			before?: number;
			historyGeneration?: string;
	  }
	| { type: "scm_status"; reqId: number }
	| { type: "scm_history"; reqId: number }
	| { type: "scm_filediff"; reqId: number; path: string }
	| { type: "scm_commit"; reqId: number; hash: string }
	| { type: "scm_commitmsg"; reqId: number }
	| {
			type: "new_chat";
			preset?: string;
			ephemeral?: boolean;
			requestId?: string;
			independent?: boolean;
			/** 指定新建对话使用的引擎；缺省沿用当前活动引擎。 */
			engine?: EngineId;
			/** 目标工作目录：服务端先切到该目录并核验，再建会话；切不过去就不建（`ok:false`）。 */
			cwd?: string;
			/** 私聊：把会话绑定到本机这个 Bot（普通对话 + Bot 身份；群聊仍走房间与 @ 路由）。 */
			botId?: string;
	  }
	| {
			type: "new_cli_chat";
			config: NativeCliConfig;
			cwd?: string;
			requestId?: string;
			title?: string;
	  }
	| {
			/**
			 * 私聊入口（左栏「智能体」点一行）：默认回到这个 Bot 的**同一个**对话。
			 * 默认依次找到内存里开着的私聊 → 磁盘上它最近一次的转录 → 都没有才新建；
			 * `fresh: true` = 开一条新的（用户按住想要「清空对话」），旧转录保留。
			 */
			type: "open_bot_chat";
			botId: string;
			fresh?: boolean;
	  }
	| { type: "open_shared_conversation"; owner: string; id: string; readOnly?: boolean }
	/**
	 * 打开某次定时任务运行的对话：先按「活会话」只读共享打开（持有方还在、能看实时状态），
	 * 否则按 sessionFile 打开历史会话（服务重启后仍然可看）。
	 */
	| {
			type: "open_scheduled_conversation";
			taskId: string;
			conversationId?: string;
			sessionFile?: string;
	  }
	| { type: "delete_message"; messageId: string; conversationId?: string }
	| {
			type: "edit_message";
			messageId: string;
			text: string;
			attachments?: PromptAttachment[];
	  }
	| {
			type: "fork_session";
			messageId: string;
			position?: "before" | "at";
			conversationId?: string;
	  }
	| {
			type: "rollback_session";
			messageId: string;
			conversationId?: string;
			restoreWorkspace?: boolean;
	  }
	/** 会话树（`/tree`）：读树是只读现算；回复恒为一帧 `session_tree`。 */
	| { type: "get_session_tree"; conversationId?: string; filter?: SessionTreeFilter }
	/** 会话树跳转：回复 `session_tree` 且带 `result`（`ok` 决定界面关不关面板）。 */
	| {
			type: "navigate_session_tree";
			entryId: string;
			conversationId?: string;
			summarize?: boolean;
			/** 分支总结的自定义提示词（追加在默认总结提示词后，与 pi 的 `navigateTree({ customInstructions })` 同口径）。 */
			customInstructions?: string;
			label?: string;
			/** 回执里那份视图的过滤口径（不传 = `default`）；客户端不必再发一次读树。 */
			filter?: SessionTreeFilter;
	  }
	/** `rev`：客户端手上那份快照的 rev。对得上就只补增量，对不上才重发全量（issue #965）。 */
	| { type: "get_state"; rev?: number }
	| { type: "get_tool_info"; name: string }
	| { type: "get_tool_prompt"; name: string }
	| { type: "list_sessions"; path?: string; limit?: number; requestId?: string }
	| { type: "switch_session"; path: string; sessionId?: string; independent?: boolean; engine?: EngineId }
	| { type: "switch_conversation"; id: string; engine?: EngineId }
	| { type: "take_over_conversation"; owner: string; id: string }
	| { type: "peek_elsewhere_question"; owner: string; id: string }
	| { type: "navigate_question"; id: string; owner?: string }
	| { type: "list_projects" }
	| { type: "list_files"; path?: string }
	| { type: "read_file"; path: string }
	| { type: "write_file"; path: string; text: string }
	| { type: "upload_file"; dirPath: string; name: string; data: string; uploadId?: string }
	| { type: "file_create"; dir: string; name: string; kind: "file" | "dir" }
	| { type: "file_rename"; path: string; newName: string }
	| { type: "file_delete"; path: string }
	| { type: "file_copy"; src: string; destDir: string; move?: boolean }
	| { type: "file_reveal"; path: string }
	| { type: "file_open_default"; path: string }
	| { type: "list_models"; refresh?: boolean }
	| { type: "set_model"; modelId: string }
	| { type: "set_default_model"; modelId: string }
	| { type: "clear_default_model" }
	| { type: "set_thinking"; level: string }
	| { type: "set_cwd"; path: string; name?: string }
	| { type: "complete_path"; path: string }
	| { type: "make_dir"; path: string; setAsCwd?: boolean; name?: string }
	| { type: "dialog_response"; id: number; value: string | boolean | null }
	| { type: "tui_overlay_input"; id: number; data: string }
	| { type: "tui_overlay_resize"; id: number; cols: number; rows: number }
	| { type: "tui_overlay_cancel"; id: number }
	| { type: "check_update" }
	| { type: "check_updates_all"; force?: true }
	| { type: "check_plugin_updates"; /** 只查这一个插件（缺省 = 全部插件） */ id?: string }
	| { type: "restart_service" }
	| { type: "switch_engine"; engine: EngineId; handoff?: boolean }
	| { type: "check_engines"; force?: boolean }
	| { type: "update_engine"; engineId: string }
	| { type: "uninstall_engine"; engineId: string }
	| { type: "install_pi_agent" }
	| { type: "set_provider_api_key"; provider: string; apiKey: string }
	| { type: "provider_oauth_start"; provider: string }
	| { type: "provider_oauth_reply"; flowId: string; promptId: string; value: string }
	| { type: "provider_oauth_cancel"; flowId: string }
	| { type: "list_provider_oauth_flows" }
	| { type: "provider_oauth_logout"; provider: string }
	| { type: "clear_provider_api_key"; provider: string }
	| { type: "list_provider_keys" }
	| { type: "add_provider_key"; provider: string; apiKey: string; name?: string }
	| { type: "activate_provider_key"; provider: string; keyName: string }
	| { type: "remove_provider_key"; provider: string; keyName: string }
	| { type: "list_models_config" }
	| { type: "reload_models_config" }
	| { type: "save_model_config"; providerId: string; config: UiProviderConfig }
	| { type: "delete_model_config"; providerId: string }
	| { type: "list_providers" }
	| {
			type: "fetch_models";
			reqId: number;
			baseUrl: string;
			apiKey?: string;
			authHeader?: boolean;
			api?: string;
			providerId?: string;
	  }
	| {
			type: "test_model_connection";
			reqId: number;
			baseUrl: string;
			apiKey?: string;
			authHeader?: boolean;
			api?: string;
			providerId?: string;
	  }
	| { type: "refresh_provider_models"; providerId: string; reqId: number }
	| { type: "refresh_builtin_models"; reqId: number }
	| { type: "append_builtin_model"; providerId: string; model: UiModelConfigEntry; reqId: number }
	| { type: "clone_provider"; provider: string; reqId: number }
	| {
			type: "enrich_models";
			reqId: number;
			ids: string[];
			hints?: Record<string, string>;
	  }
	| {
			type: "abort_enrich_models";
			reqId?: number;
	  }
	| {
			type: "set_goal";
			goal: string;
			reviewModel?: string;
			maxRounds: number;
			locked: boolean;
			execModel?: string;
			/** 材料指针（工作区相对路径 / 绝对路径 / URI）；见 design/2026-11-23-material-spec-contract.md */
			materials?: string[];
			/** 粘贴图等无路径材料：服务端落盘后再并入 materials（契约 R1 的唯一出口） */
			materialBlobs?: MaterialBlob[];
	  }
	| { type: "clear_goal" }
	| {
			type: "start_goal_wizard";
			text: string;
			wizardModel?: string;
			maxRounds?: number;
			locked?: boolean;
			materials?: string[];
			materialBlobs?: MaterialBlob[];
	  }
	| {
			type: "set_goal_prefs";
			reviewModel?: string;
			maxRounds?: number;
			locked?: boolean;
			execModel?: string;
	  }
	| { type: "get_settings" }
	| {
			type: "set_settings";
			promptMode?: "append" | "replace";
			customSystemPrompt?: string;
			promptTemplate?: string;
			promptOverrides?: Record<string, string>;
			promptDisabled?: string[];
			toolPromptOverrides?: Record<string, UiToolPromptOverride>;
			toolBridge?: ToolBridgeSettingsPatch;
			disabledSkills?: string[];
			disabledExtensions?: string[];
			disabledAgentTools?: string[];
			toolOnDemandTools?: string[];
			disabledPluginTools?: string[];
			disabledPlugins?: string[];
			nativeCliInheritModel?: NativeCliInheritModel;
			terminalToolsEnabled?: boolean;
			terminalBash?: boolean;
			terminalBashIdleMs?: number;
			terminalBashMaxForegroundMs?: number;
			toolWatchdogTimeoutMs?: number;
			readDirEnabled?: boolean;
			bgAutoCleanupMin?: number;
			toolLazyLoading?: boolean;
			internalMcpEnabled?: boolean;
			codemodeMode?: "on" | "only";
			codemodeInlineBudget?: number;
			questionnaireEnabled?: boolean;
			questionPresentation?: "queue" | "all" | "manual";
			toolApprovalPresentation?: "queue" | "all" | "manual";
			questionTimeoutSeconds?: number;
			toolApprovalEnabled?: boolean;
			parallelReminderEnabled?: boolean;
			goalModeEnabled?: boolean;
			thinkingWrap?: boolean;
			toolsWrap?: boolean;
			toolImagesEnabled?: boolean;
			keepRecentMessages?: number;
			compactionPreviewTurns?: number;
			reversePagination?: boolean;
			showForkedParentSessions?: boolean;
			retainFinishedConversations?: boolean;
			bgTaskWakeMode?: "failures" | "batch" | "never";
			openRecentSessionOnProjectSwitch?: boolean;
			skillsFullText?: string[];
			skillsCatalogMaxDesc?: number;
			skillsCatalogShowLocation?: boolean;
			skillsCatalogBudget?: number;
			skillsMaxFileBytes?: number;
			skillsFullTextMaxBytes?: number;
			subagentDefaultModel?: string | null;
			subagentMaxDepth?: number;
			subagentAutoWakeMaxTurns?: number;
			chatUploadMaxMb?: number;
			workspaceUploadMaxMb?: number;
			folderUploadMaxMb?: number;
			visionBridgeEnabled?: boolean;
			visionBridgeModel?: string | null;
			decisionProvider?: "builtin" | "jev" | "openai-json";
			decisionModel?: string | null;
			decisionEndpoint?: string;
			decisionApiKey?: string;
			visionBridgePromptMode?: "append" | "replace";
			visionBridgePrompt?: string;
			scmCommitMsgPromptMode?: "append" | "replace";
			scmCommitMsgPrompt?: string;
			quickAskEnabled?: boolean;
			quickAskModel?: string | null;
			quickAskTranslateModel?: string | null;
			quickAskThinking?: ThinkingLevel;
			botDraftModel?: string | null;
			botDraftThinking?: ThinkingLevel;
			botDraftPrompt?: string;
			quickAskSystemPrompt?: string;
			quickAskExplainPrompt?: string;
			quickAskTranslateEnabled?: boolean;
			quickAskTranslateTarget?: QuickAskTranslateTarget;
			quickAskTranslateStyle?: QuickAskTranslateStyle;
			quickAskTranslatePrompt?: string;
			quickAskReferenceMenus?: boolean;
			composerCompleteEnabled?: boolean;
			composerCompleteModel?: string | null;
			composerCompleteMinChars?: number;
			composerCompleteAutoContinue?: boolean;
			composerCompletePrompt?: string;
			composerCompleteReference?: string;
			composerCompleteContextScope?: "off" | "recent" | "last_assistant";
			composerCompleteWorkspaceContext?: boolean;
			quickAskConversationScope?: "recent" | "full";
			quickAskFolderScope?: "listing" | "content";
			planModePromptMode?: "append" | "replace";
			planModePrompt?: string;
			reviewPrompt?: string;
			reviewDisabledSkills?: string[];
			steeringMode?: QueueMode;
			followUpMode?: QueueMode;
			retryMaxAttempts?: number;
			softCapTokens?: number;
			softCapByModel?: Record<string, number>;
			autoCompactionInstructions?: string;
			disabledMarkers?: string[];
			uiLayout?: UiLayoutPrefs;
			quickPhrases?: string[];
			quickPhrasesEnabled?: boolean;
			minimalNewChat?: boolean;
			preserveDraftAcrossConversations?: boolean;
			quickPhrasesSeeded?: boolean;
	  }
	| { type: "plugin_message"; pluginId: string; payload: unknown }
	| { type: "plugins_reload" }
	| { type: "plugin_dom_consent"; pluginId: string; granted: boolean }
	| { type: "plugin_dom_consent_response"; id: string; ok: boolean }
	| { type: "save_preset"; name: string; groups?: string[] }
	| { type: "save_subagent_template"; template: UiSubagentTemplate }
	| { type: "delete_subagent_template"; name: string }
	| { type: "save_approval_rule"; rule: UiApprovalRule }
	| { type: "save_approval_rules"; rules: UiApprovalRule[] }
	| { type: "delete_approval_rule"; id: string }
	| { type: "reset_builtin_approval_rule"; id: string }
	| {
			type: "save_mcp_server";
			server: UiMcpServer;
			prevName?: string;
			prevScope?: McpScope;
	  }
	| { type: "delete_mcp_server"; name: string; scope: McpScope }
	| { type: "toggle_mcp_server"; name: string; scope: McpScope; enabled: boolean }
	| { type: "reload_mcp" }
	| { type: "mcp_oauth_start"; reqId: string; name: string; scope: McpScope }
	| { type: "mcp_oauth_finish"; reqId: string; id: string; redirectUrl: string }
	| { type: "mcp_oauth_status"; reqId: string; id: string }
	| { type: "mcp_oauth_cancel"; reqId: string }
	| {
			type: "install_skill";
			name: string;
			scope: "global" | "project";
			content: string;
	  }
	| {
			type: "uninstall_skill";
			name: string;
			scope: "global" | "project";
	  }
	| {
			type: "fetch_mcp_market";
			source?: string;
			query?: string;
			page?: number;
			refresh?: boolean;
	  }
	| {
			type: "fetch_skill_market";
			repo?: string;
			refresh?: boolean;
	  }
	| {
			type: "fetch_skill_content";
			repo: string;
			skillId: string;
	  }
	| { type: "plugin_settings"; pluginId: string; values: Record<string, unknown> }
	| {
			type: "plugin_catalog_add";
			entry: { source: string; id?: string; name?: string; description?: string; icon?: string };
	  }
	| { type: "plugin_catalog_remove"; id: string }
	| {
			type: "plugin_job";
			jobId: string;
			action: "install" | "update" | "uninstall";
			id: string;
			source?: string;
			build?: boolean;
			noBuild?: boolean;
	  }
	| { type: "plugin_job_cancel"; jobId: string }
	| { type: "plugin_install_inspect"; requestId: string; source: string; explicitId?: string; force?: boolean }
	| { type: "plugin_path_response"; id: string; ok: boolean; remember?: boolean }
	| { type: "plugin_path_revoke"; pluginId?: string; path?: string }
	| { type: "plugin_permission_response"; id: string; ok: boolean; remember?: boolean }
	| { type: "plugin_permission_revoke"; pluginId?: string; family?: "net" | "llm"; host?: string; model?: string }
	| { type: "set_workspace_roots"; roots?: string[] }
	| {
			type: "plugin_catalog_sync";
			requestId: string;
			source: string;
			install?: boolean;
			replace?: boolean;
	  }
	| { type: "dsh_preset_list" }
	| { type: "dsh_preset_select"; preset: string }
	| { type: "dsh_preset_default"; preset: string }
	| { type: "dsh_permission_set"; preset: string }
	| { type: "dsh_permission_default"; preset: string }
	| { type: "claude_permission_mode"; mode: string }
	| {
			type: "question_answer";
			global?: boolean;
			id: string;
			answers: QuestionAnswer[];
			cancelled?: boolean;
			cancelReason?: string;
			owner?: string;
	  }
	| {
			type: "tool_approval_response";
			owner?: string;
			global?: boolean;
			id: string;
			decision: "approve" | "deny" | "edit";
			editedParams?: Record<string, unknown> | unknown;
			reason?: string;
			scope?: "once" | "category" | "all";
	  }
	| {
			type: "set_approval_policy";
			conversationId?: string;
			allowAll?: boolean;
			categories?: string[];
	  }
	| {
			type: "plan_update";
			conversationId?: string;
			steps: PlanStep[];
			activeStepId?: string | null;
	  }
	| {
			type: "plan_step_update";
			conversationId?: string;
			stepId: string;
			patch: Partial<PlanStep>;
	  }
	| {
			type: "plan_step_delete";
			conversationId?: string;
			stepId: string;
	  }
	| {
			type: "plan_step_add";
			conversationId?: string;
			step: PlanStep;
			afterStepId?: string;
	  }
	| {
			type: "plan_clean_handoff";
			steps: PlanStep[];
			prompt: string;
	  }
	| { type: "set_plan_mode"; enabled: boolean; conversationId?: string }
	| { type: "set_delegate_mode"; enabled: boolean; conversationId?: string }
	| { type: "handoff_conversation"; id: string; engine: string; detailed?: boolean }
	| {
			type: "page_response";
			id: string;
			ok: boolean;
			result?: unknown;
			error?: string;
	  }
	| {
			type: "phone_response";
			id: string;
			ok: boolean;
			result?: unknown;
			error?: string;
	  }
	| { type: "apply_preset"; name: string }
	| { type: "delete_preset"; name: string }
	| {
			type: "preset_export";
			plugins?: UiPresetPluginDependency[];
			source?: "preset" | "current";
			name?: string;
			description?: string;
			author?: string;
			tags?: string[];
			requestId?: string;
	  }
	| {
			type: "preset_import";
			json: string;
			dryRun?: boolean;
			name?: string;
			apply?: boolean;
			fields?: string[];
			requestId?: string;
	  }
	| {
			type: "preset_import_url";
			url: string;
			dryRun?: boolean;
			name?: string;
			apply?: boolean;
			fields?: string[];
			requestId?: string;
	  }
	| { type: "preset_catalog"; refresh?: boolean; requestId?: string }
	| {
			type: "preset_share";
			plugins?: UiPresetPluginDependency[];
			source?: "preset" | "current";
			name?: string;
			description?: string;
			author?: string;
			tags?: string[];
			requestId?: string;
	  }
	| { type: "remove_project"; path: string }
	| { type: "rename_project"; path: string; name: string }
	| { type: "create_sandbox"; name?: string; sourcePath?: string; ephemeral?: boolean }
	| { type: "reset_sandbox"; path?: string }
	| { type: "persist_sandbox"; path?: string }
	| { type: "promote_sandbox"; path?: string; targetPath: string; switchToTarget?: boolean }
	| { type: "diff_sandbox"; path?: string; requestId?: string }
	| { type: "apply_sandbox_to_source"; path?: string; expectedRevision: string }
	| { type: "destroy_sandbox"; path: string }
	| { type: "refresh_worktrees" }
	| { type: "switch_worktree"; path: string }
	| { type: "remove_worktree"; path: string; force?: boolean }
	| { type: "delete_session"; path: string; engine?: EngineId; force?: boolean }
	| { type: "delete_project_sessions"; path: string }
	| { type: "rename_session"; path: string; name: string }
	| { type: "rename_conversation"; id: string; name: string }
	| { type: "dismiss_conversation"; id: string; withFinishedSubagents?: boolean; force?: boolean; owner?: string }
	| { type: "persist_conversation"; id: string }
	| { type: "pin_conversation"; id: string; pinned: boolean }
	| { type: "pin_session"; path: string; pinned: boolean }
	| { type: "dismiss_finished_subagents"; parentId?: string }
	| { type: "detach_subagent"; id?: string; path?: string; engine?: EngineId }
	| { type: "stop_subagent"; id: string }
	| { type: "schedule_list" }
	| { type: "schedule_save"; task: SchedulerTaskInput }
	| { type: "schedule_delete"; id: string }
	| { type: "schedule_run"; id: string }
	| { type: "schedule_toggle"; id: string; enabled: boolean }
	/**
	 * 用户显式改绑：把报告改投到「此刻打开的这条对话」。
	 * `sessionFile` 必填（寻址只认持久身份）；`conversationId` 只在运行时还知道时带上。
	 */
	| { type: "schedule_rebind"; id: string; conversationId?: string; sessionFile: string }
	| { type: "get_compacted_messages"; compactionMessageId: string; conversationId?: string }
	| {
			type: "remote_ssh_probe";
			reqId?: string;
			params: RemoteSshProbeParams;
	  }
	| {
			type: "remote_ssh_trust_host";
			reqId?: string;
			host: string;
			port: number;
			fingerprint: string;
			replace?: boolean;
	  }
	| {
			type: "remote_ssh_trust_host_result";
			reqId?: string;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "remote_ssh_list_dir";
			reqId?: string;
			connectionId: string;
			path?: string;
	  }
	| {
			type: "remote_ssh_install_tools";
			reqId?: string;
			connectionId: string;
			tools: string[];
	  }
	| {
			type: "remote_ssh_list_profiles";
			reqId?: string;
	  }
	| {
			type: "remote_ssh_delete_profile";
			name: string;
	  };
