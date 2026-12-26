/**
 * 宿主 → Web 的服务端消息协议（ServerMessage 联合）。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */
import type { SessionCommandResult, ViewChangedFrame } from "./session.js";
import type {
	AgentEngineCapabilities,
	BgServer,
	CanvasCustomCard,
	CanvasGraph,
	CanvasGraphSummary,
	CanvasMessage,
	CanvasNodeLogEntry,
	CanvasTriggerView,
	CommandDef,
	DshPermissionOption,
	EngineStatus,
	FileEntry,
	FileSearchResult,
	GoalStatus,
	ModelInfo,
	PlanState,
	PluginPanelGroup,
	PptxSlidePayload,
	ProjectSummary,
	ProviderKeyInfo,
	ProviderOAuthEventPayload,
	ProviderOAuthFlowState,
	ProviderOAuthPromptPayload,
	ProviderStatus,
	RemoteMcpServer,
	RemoteSkillSummary,
	RemoteSshDirItem,
	RemoteSshHostTrustOffer,
	RemoteSshProfileSummary,
	RemoteSshSystemInfo,
	RemoteSshToolsInfo,
	SandboxDiffView,
	SchedulerTaskView,
	ScmBranchEntry,
	ScmCommitEntry,
	ScmFileEntry,
	SessionRow,
	SessionSearchResult,
	SlashCommandInfo,
	TerminalInfo,
	UiAgentPreset,
	UiApprovalCategory,
	UiApprovalHit,
	UiEnrichResult,
	UiExtensionInventoryEntry,
	UiHostMetrics,
	UiMcpServer,
	UiMessage,
	UiModelConfigEntry,
	UiPendingQuestion,
	UiPluginCatalogEntry,
	UiPluginInfo,
	UiPluginUpdateInfo,
	UiPresetCatalogEntry,
	UiPresetImportPreview,
	UiProviderConfig,
	UiQuestion,
	UiQueuedQuestion,
	UiServiceInfo,
	UiSettingsState,
	UiState,
	UiToolApproval,
	UiToolPromptOverride,
	UpdateItemKind,
} from "./protocol.js";
import type { SessionTreeNavigateResult, SessionTreeView } from "./protocol-session-tree.js";

export type ServerMessage =
	| SessionCommandResult
	| ViewChangedFrame
	| { type: "new_chat_result"; requestId: string; conversationId?: string; ok: boolean }
	| {
			type: "canvas_list_result";
			graphs: CanvasGraphSummary[];
	  }
	| {
			type: "canvas_graph_state";
			graph: CanvasGraph;
			requestId?: string;
	  }
	| {
			type: "canvas_cards_state";
			cards: CanvasCustomCard[];
	  }
	| {
			type: "canvas_trigger_result";
			requestId: string;
			ok: boolean;
			triggers?: CanvasTriggerView[];
			trigger?: CanvasTriggerView;
			token?: string;
			runId?: string;
			queued?: boolean;
			duplicate?: boolean;
			error?: string;
			messageI18n?: CanvasMessage;
	  }
	| {
			type: "canvas_trigger_state";
			triggers: CanvasTriggerView[];
	  }
	| {
			type: "canvas_error";
			code: "rev_conflict" | "not_found" | "invalid_graph" | "execution_error" | "save_failed";
			message: string;
			messageI18n?: CanvasMessage;
			graphId?: string;
			graph?: CanvasGraph;
			requestId?: string;
	  }
	| {
			type: "canvas_node_event";
			graphId: string;
			nodeId: string;
			event: "started" | "progress" | "action" | "done" | "error" | "paused";
			currentAction?: string;
			currentActionMessage?: CanvasMessage;
			summary?: string;
			error?: string;
			errorMessage?: CanvasMessage;
	  }
	| {
			type: "canvas_node_log";
			graphId: string;
			nodeId: string;
			entry: CanvasNodeLogEntry;
	  }
	| {
			type: "canvas_node_log_state";
			graphId: string;
			nodeId: string;
			entries: CanvasNodeLogEntry[];
			messages: UiMessage[];
	  }
	| {
			type: "canvas_node_messages";
			graphId: string;
			nodeId: string;
			messages?: UiMessage[];
			appended?: UiMessage[];
			streaming?: boolean;
			error?: string;
	  }
	| {
			type: "subagent_handoff";
			fromRunId: string;
			toRunId: string;
			payload: string;
			timestamp: number;
	  }
	| {
			type: "mcp_servers";
			servers: UiMcpServer[];
			globalConfigPath?: string;
			projectConfigPath?: string;
	  }
	| {
			type: "mcp_oauth_result";
			reqId: string;
			status: "pending" | "complete" | "error" | "cancelled";
			id?: string;
			authorizationUrl?: string;
			redirectUrl?: string;
			error?: string;
	  }
	| {
			type: "mcp_market_result";
			ok: boolean;
			servers: RemoteMcpServer[];
			total?: number;
			source: string;
			error?: string;
	  }
	| {
			type: "skill_market_result";
			ok: boolean;
			skills: RemoteSkillSummary[];
			repo: string;
			error?: string;
	  }
	| {
			type: "skill_content_result";
			ok: boolean;
			skillId: string;
			content: string;
			error?: string;
	  }
	| {
			type: "ready";
			clientId: string;
			serverVersion: string;
			engine?: string;
			engineCapabilities?: AgentEngineCapabilities;
			protocolVersion?: number;
			appVersion?: string;
			buildId?: string;
			runId?: string;
			managed?: boolean;
			tabs?: string[];
			service?: UiServiceInfo;
			engines?: EngineStatus[];
	  }
	| {
			type: "engines_status";
			engines: EngineStatus[];
	  }
	| { type: "snapshot"; state: UiState; cacheOnly?: boolean }
	| {
			type: "snapshot_delta";
			conversationId: string;
			rev: number;
			baseRev: number;
			appended: UiMessage[];
			state: Omit<UiState, "messages" | "rev"> & { rev: number };
			/** 后台会话更新：只刷新前端缓存，不切活动对话。 */
			cacheOnly?: boolean;
	  }
	| {
			type: "tool_delta";
			conversationId: string;
			seq: number;
			toolCallId: string;
			toolName: string;
			delta: string;
			mode?: "append" | "replace";
	  }
	| {
			type: "message_delta";
			conversationId: string;
			seq: number;
			messageId: string;
			usage: { input: number; output: number; total: number } | null;
			assistantMessageEvent: { type: string; contentIndex?: number; delta?: string };
	  }
	| {
			type: "tool_status";
			toolCallId: string;
			toolName: string;
			isError: boolean;
			exitCode?: number;
			durationMs?: number;
	  }
	| {
			type: "terminal_output";
			conversationId?: string;
			ownerKind?: "client" | "conversation";
			terminalId: string;
			data: string;
			reset?: boolean;
	  }
	| {
			type: "terminal_exit";
			conversationId?: string;
			terminalId: string;
			exitCode: number | null;
			ownerKind?: "client" | "conversation";
	  }
	| { type: "terminal_list"; conversationId?: string; scope?: "client" | "conversation"; terminals: TerminalInfo[] }
	| { type: "terminal_cli_paste_result"; requestId: string; terminalId: string; ok: boolean; error?: string }
	| {
			type: "native_cli_prompt_submitted";
			eventId: string;
			conversationId: string;
			sessionId: string;
			occurredAt: number;
	  }
	| {
			type: "terminal_cli_control_result";
			requestId: string;
			terminalId: string;
			conversationId: string;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "native_cli_event";
			eventId: string;
			kind: "done" | "error" | "question" | "approval";
			conversationId: string;
			sessionId: string;
			occurredAt: number;
	  }
	| { type: "commands"; commands: CommandDef[]; path: string }
	| { type: "slash_commands"; commands: SlashCommandInfo[] }
	| { type: "notice"; level: "info" | "warning" | "error"; text: string; textEn?: string }
	/** 会话树（`/tree`）：`get_session_tree` 与 `navigate_session_tree` 的共用回复。
	 *  `result` 只在回复导航时出现；`ok:true` 才代表叶指针真的动了（界面据此关面板）。 */
	| { type: "session_tree"; view: SessionTreeView; result?: SessionTreeNavigateResult }
	/** 压缩期间用户发的文本已进投递队列（issues/929）：客户端据此让乐观回显气泡不再
	 *  按 TTL 过期，而是等真正的 user 消息进快照时才对账收掉。 */
	| { type: "prompt_queued"; conversationId: string; text: string; clientId?: string }
	| { type: "scm_changed" }
	| { type: "extension_inventory_changed" }
	| { type: "heartbeat"; hostMetrics?: UiHostMetrics; latencyMs?: number }
	/** 会话行（一条会话 = 一行 = 一个 `SessionRow`，设计稿 `design/2026-12-22-session-row-unification.md`）。
	 *  历史列表 / 活动对话 id / 跨端 `elsewhere` 的唯一行帧；旧 `sessions` 帧已删除。 */
	| {
			type: "session_rows";
			project: string;
			rows: SessionRow[];
			hasMore?: boolean;
			/** 跨端运行列表（别的客户端 / 离线席位正在跑的对话；行帧同时承担 `elsewhere` 的单源）。 */
			/** 触发本次扫描的 `list_sessions.requestId` 原样回传（自动补推不带）。 */
			requestId?: string;
	  }
	/** Filename matches for the global search panel (reqId echo). Always sent
	 *  in reply to a search_files request — ok:false means the walk failed. */
	| {
			type: "search_files_result";
			reqId: number;
			ok: boolean;
			results: FileSearchResult[];
			truncated?: boolean;
	  }
	/** Conversation-content matches for the global search panel (reqId echo).
	 *  ok:false means the transcript scan failed — treat as no results. */
	| {
			type: "session_search_results";
			reqId: number;
			query: string;
			ok: boolean;
			results: SessionSearchResult[];
	  }
	| { type: "projects"; projects: ProjectSummary[] }
	| {
			type: "files";
			path: string;
			parent: string | null;
			entries: FileEntry[];
			truncated: boolean;
			absolute?: boolean;
	  }
	| { type: "file_changed"; path: string }
	| { type: "file_upload_result"; uploadId: string; ok: boolean; error?: string }
	| { type: "file_write_result"; path: string; ok: boolean; error?: string }
	| {
			type: "file_content";
			path: string;
			name: string;
			kind: "image" | "video" | "audio" | "pdf" | "text" | "none";
			text: string;
			truncated: boolean;
			binary: boolean;
			lines: number;
			size: number;
			slides?: PptxSlidePayload[];
	  }
	| {
			type: "tool_info";
			name: string;
			found: boolean;
			unsupported?: boolean;
			label?: string;
			description?: string;
			promptSnippet?: string;
			promptGuidelines?: string[];
			parameters?: unknown;
			parametersDropped?: boolean;
			active?: boolean;
			source?: string;
			scope?: string;
	  }
	| {
			type: "tool_prompt";
			name: string;
			found: boolean;
			unsupported?: boolean;
			defaultDescription?: string;
			defaultPromptSnippet?: string;
			defaultPromptGuidelines?: string[];
			override?: UiToolPromptOverride;
	  }
	| { type: "models"; models: ModelInfo[] }
	| { type: "models_config"; providers: UiProviderConfig[] }
	| { type: "providers_status"; providers: ProviderStatus[] }
	| { type: "provider_oauth_started"; flowId: string; provider: string }
	| { type: "provider_oauth_flows"; flows: ProviderOAuthFlowState[] }
	| {
			type: "provider_oauth_prompt";
			flowId: string;
			provider: string;
			promptId: string;
			prompt: ProviderOAuthPromptPayload;
	  }
	| {
			type: "provider_oauth_event";
			flowId: string;
			provider: string;
			event: ProviderOAuthEventPayload;
	  }
	| {
			type: "provider_oauth_result";
			flowId: string;
			provider: string;
			ok: boolean;
			cancelled?: boolean;
			error?: string;
	  }
	| { type: "provider_oauth_logout_result"; provider: string; ok: boolean; error?: string }
	| { type: "provider_keys"; keys: Record<string, ProviderKeyInfo[]> }
	| { type: "default_model"; modelId: string | null }
	| {
			type: "fetch_models_result";
			reqId: number;
			ok: boolean;
			models?: UiModelConfigEntry[];
			error?: string;
	  }
	| {
			type: "test_model_connection_result";
			reqId: number;
			ok: boolean;
			latencyMs?: number;
			error?: string;
	  }
	| {
			type: "enrich_models_progress";
			reqId: number;
			phase: "catalog" | "page" | "matching" | "aborted";
			current?: number;
			total?: number;
			message?: string;
	  }
	| {
			type: "enrich_models_result";
			reqId: number;
			ok: boolean;
			results?: UiEnrichResult[];
			error?: string;
	  }
	| {
			type: "refresh_provider_result";
			reqId: number;
			ok: boolean;
			added?: number;
			total?: number;
			error?: string;
	  }
	| {
			type: "refresh_builtin_result";
			reqId: number;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "append_builtin_result";
			reqId: number;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "clone_provider_result";
			reqId: number;
			ok: boolean;
			config?: UiProviderConfig;
			configs?: UiProviderConfig[];
			error?: string;
	  }
	| { type: "install_result"; ok: boolean; detail: string }
	| {
			/** #885 T1：扩展统一清单只读查询结果（不改运行时）。 */
			type: "extension_inventory_data";
			reqId: number;
			ok: boolean;
			entries: UiExtensionInventoryEntry[];
			error?: string;
	  }
	| {
			type: "scm_data";
			reqId: number;
			kind: "status" | "history" | "filediff" | "commit" | "commitmsg";
			ok: boolean;
			error?: string;
			notRepo?: boolean;
			branch?: string;
			detached?: boolean;
			upstream?: string | null;
			ahead?: number;
			behind?: number;
			upstreamGone?: boolean;
			files?: ScmFileEntry[];
			branches?: ScmBranchEntry[];
			stats?: Record<string, [number, number]>;
			history?: ScmCommitEntry[];
			stagedText?: string;
			worktreeText?: string;
			untracked?: boolean;
			text?: string;
	  }
	| {
			type: "path_completions";
			completions: { name: string; path: string; type: "dir" | "file" }[];
	  }
	| { type: "widgets"; widgets: { key: string; lines: string[] }[] }
	| { type: "statuses"; statuses: { key: string; text: string | undefined }[] }
	| {
			type: "dialog";
			id: number;
			kind: "select" | "confirm" | "input";
			title: string;
			args: unknown[];
			code?: {
				content: string;
				language?: string;
				hasRisk?: boolean;
			};
	  }
	| { type: "dialog_closed"; id: number }
	| {
			type: "tui_overlay_open";
			id: number;
			title?: string;
			cols: number;
			rows: number;
			initialAnsi?: string;
	  }
	| { type: "tui_overlay_render"; id: number; ansi: string }
	| { type: "tui_overlay_close"; id: number }
	| {
			type: "update_status";
			current: string;
			latest: string | null;
			latestPublishedAt: string | null;
			upToDate: boolean;
			error?: string;
	  }
	| {
			type: "update_status_all";
			items: {
				name: string;
				kind: UpdateItemKind;
				current: string;
				latest: string | null;
				latestPublishedAt?: string | null;
				upToDate: boolean;
				error?: string;
				source?: string;
				pluginId?: string;
				builtin?: boolean;
			}[];
			piSdk?: { running: string; bundledInUse: boolean; newerInstalled: string | null };
	  }
	| { type: "goal_status"; status: GoalStatus }
	| { type: "settings_state"; settings: UiSettingsState }
	| {
			type: "preset_export_result";
			requestId?: string;
			ok: boolean;
			name?: string;
			fileName?: string;
			json?: string;
			error?: string;
	  }
	| {
			type: "preset_import_result";
			requestId?: string;
			ok: boolean;
			dryRun: boolean;
			preview?: UiPresetImportPreview;
			applied?: boolean;
			applyDeferred?: boolean;
			applyError?: string;
			error?: string;
	  }
	| {
			type: "preset_catalog_result";
			requestId?: string;
			ok: boolean;
			entries: UiPresetCatalogEntry[];
			source: string;
			cached: boolean;
			fetchedAt: number;
			error?: string;
	  }
	| {
			type: "preset_share_result";
			requestId?: string;
			ok: boolean;
			method?: "gh" | "api" | "browser";
			url?: string;
			name?: string;
			json?: string;
			error?: string;
	  }
	| { type: "plugins"; plugins: UiPluginInfo[]; epoch: number }
	| { type: "plugin_updates"; updates: UiPluginUpdateInfo[] }
	| { type: "plugin_catalog"; entries: UiPluginCatalogEntry[]; epoch: number }
	| { type: "plugin_data"; pluginId: string; payload: unknown }
	| { type: "plugin_panel_items"; groups: PluginPanelGroup[] }
	| {
			type: "plugin_job";
			jobId: string;
			action: "install" | "update" | "uninstall";
			pluginId: string;
			phase: "start" | "log" | "done";
			line?: string;
			ok?: boolean;
			error?: string;
			output?: string;
	  }
	| {
			type: "plugin_install_inspect_result";
			requestId: string;
			source: string;
			kind: "npm" | "github" | "url" | "path" | "invalid";
			suggestedId: string;
			installed: boolean;
			problem?:
				"invalid-spec" | "already-installed" | "not-found" | "not-a-package" | "not-a-bundle" | "network" | "unknown";
			detail?: string;
			manifest?: { id?: string; name?: string; version?: string; description?: string; permissions?: string[] };
	  }
	| { type: "plugin_path_request"; id: string; pluginId: string; path: string; reason?: string }
	| { type: "plugin_dom_consent_request"; id: string; pluginId: string; from: string }
	| { type: "plugin_grants"; grants: { pluginId: string; paths: string[] }[] }
	| {
			type: "plugin_permission_request";
			id: string;
			pluginId: string;
			family: "net" | "llm";
			hosts?: string[];
			models?: string[];
			reason?: string;
			reasonEn?: string;
	  }
	| {
			type: "plugin_permissions";
			grants: {
				pluginId: string;
				family: "net" | "llm";
				hosts?: string[];
				models?: string[];
				reason?: string;
				reasonEn?: string;
				grantedAt: number;
				session?: boolean;
			}[];
	  }
	| { type: "plugin_permission_resolved"; id: string }
	| {
			type: "plugin_catalog_sync_result";
			requestId: string;
			ok: boolean;
			error?: string;
			entries?: UiPluginCatalogEntry[];
			installed?: { id: string; ok: boolean; error?: string }[];
	  }
	| {
			type: "dsh_presets";
			presets: UiAgentPreset[];
			defaultPreset: string;
	  }
	| { type: "dsh_permission"; options: DshPermissionOption[]; defaultPreset: string }
	| { type: "claude_permission"; modes: string[]; current: string }
	| {
			type: "question_pending";
			owner?: string;
			global?: boolean;
			createdAt?: number;
			id: string;
			deadline?: number;
			questions: UiQuestion[];
			conversationId?: string;
			conversationTitle?: string;
	  }
	| {
			type: "tool_approval_pending";
			owner?: string;
			global?: boolean;
			createdAt?: number;
			id: string;
			toolCallId: string;
			toolName: string;
			params: Record<string, unknown> | unknown;
			reason?: string;
			reasonEn?: string;
			category?: UiApprovalCategory;
			hits?: UiApprovalHit[];
			parentTool?: string;
			conversationId?: string;
			conversationTitle?: string;
			scopeless?: boolean;
			/** 见 `UiToolApproval.argsEditable`：`true` 才给编辑入口，省略 = 引擎收不回改后的参数。 */
			argsEditable?: boolean;
	  }
	| { type: "tool_approval_resolved"; id: string; owner?: string; global?: boolean }
	| { type: "global_interactions"; questions: UiPendingQuestion[]; approvals: UiToolApproval[] }
	| {
			type: "plan_updated";
			conversationId?: string;
			plan: PlanState | null;
	  }
	| { type: "question_retracted"; id: string; owner?: string; global?: boolean }
	| { type: "question_queue"; questions: UiQueuedQuestion[] }
	| {
			type: "elsewhere_question";
			owner: string;
			convId: string;
			id: string;
			questions: UiQuestion[];
			conversationTitle?: string;
	  }
	| {
			type: "page_request";
			id: string;
			op: string;
			args?: Record<string, unknown>;
			target?: string;
			timeoutMs: number;
	  }
	| {
			type: "phone_request";
			id: string;
			op: string;
			args?: Record<string, unknown>;
			timeoutMs: number;
	  }
	| { type: "bg_servers"; servers: BgServer[] }
	| {
			type: "project_scripts";
			cwd: string;
			scripts: Record<string, string>;
			packageManager?: "npm" | "pnpm" | "yarn" | "bun";
			extraCommands?: Array<{ name: string; command: string; description?: string; source?: string }>;
			error?: string;
	  }
	| { type: "scheduler_tasks"; tasks: SchedulerTaskView[] }
	| { type: "notifications"; items: unknown[]; unreadCount: number }
	| {
			type: "compacted_messages_result";
			compactionMessageId: string;
			conversationId: string;
			messages: UiMessage[];
			error?: string;
	  }
	| {
			type: "earlier_messages";
			conversationId: string;
			messages: UiMessage[];
			historyStart: number;
			historyTotal: number;
			historyGeneration?: string;
			beforeId?: string;
			before?: number;
			resyncRequired?: boolean;
	  }
	| {
			type: "remote_ssh_probe_result";
			reqId?: string;
			ok: boolean;
			connectionId?: string;
			error?: string;
			/** 连上了但 profile 没落盘（存储文件版本不认识 / 写失败）时的原因；不影响本次连接。 */
			profileSaveError?: string;
			hostTrust?: RemoteSshHostTrustOffer;
			system?: RemoteSshSystemInfo;
			tools?: RemoteSshToolsInfo;
			packageManager?: string;
			suggestedInstall?: string[];
	  }
	| {
			type: "remote_ssh_trust_host_result";
			reqId?: string;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "remote_ssh_list_dir_result";
			reqId?: string;
			ok: boolean;
			connectionId: string;
			path: string;
			parentPath?: string | null;
			items: RemoteSshDirItem[];
			error?: string;
	  }
	| {
			type: "remote_ssh_install_result";
			reqId?: string;
			ok: boolean;
			connectionId: string;
			tool: string;
			output?: string;
			error?: string;
	  }
	| {
			type: "remote_ssh_profiles_result";
			reqId?: string;
			profiles: RemoteSshProfileSummary[];
			/** 本地 `~/.ssh` 自动检测到的可用私钥路径列表（按推荐优先级排序）。 */
			localKeys?: string[];
			/** 存储文件版本不认识 / 读不出时，列表是只读视图，这里说明原因。 */
			error?: string;
	  }
	| {
			type: "transition_progress";
			kind: "cwd" | "session" | "new_chat" | "conversation";
			target: string;
			phase: "fs" | "transcript" | "runtime" | "done" | "error";
			progress: number;
			text: string;
			textEn: string;
			totalMessages?: number;
			previewMessages?: UiMessage[];
			conversationId?: string;
			sessionFile?: string;
	  }
	| { type: "sandbox_diff"; diff: SandboxDiffView };
