/**
 * 模型、供应商与引擎配置帧：模型目录 / OAuth 流程 / 数据源刷新 / 引擎与更新状态 / 全局设置。
 *
 * 逻辑从 `connection.ts` 的巨型 switch **逐行搬来**（行为等价），只把连接期闭包状态改成
 * `FrameContext` 的读写方法。新增一种帧 = 在 `frames/index.ts` 的合并表里出现一行，
 * 不再改连接层那一千行。
 */
import type { FrameHandlerMap, FrameContext } from "./types";
import type { ServerMessage } from "../../../types";
import { setAppGlobals } from "../../../app-globals";
import { syncKnownInlineMarkers } from "../../../components/Message";
import type { UiProviderConfig } from "../../../types";
const provider_oauth_startedHandler = (
	ctx: FrameContext,
	msg: Extract<
		ServerMessage,
		{
			type:
				| "provider_oauth_started"
				| "provider_oauth_flows"
				| "provider_oauth_prompt"
				| "provider_oauth_event"
				| "provider_oauth_result"
				| "provider_oauth_logout_result";
		}
	>,
) => {
	const { dispatch } = ctx;
	dispatch({ type: "provider_oauth", message: msg });
};

export const modelsFrames: FrameHandlerMap = {
	engines_status: (ctx, msg) => {
		const { dispatch } = ctx;
		setAppGlobals({ engines: msg.engines });
		dispatch({ type: "engines_status", engines: msg.engines });
	},
	models: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "models", models: msg.models, loading: false });
	},
	models_config: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "models_config", providers: msg.providers });
	},
	providers_status: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "providers_status", providers: msg.providers });
	},
	provider_keys: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "provider_keys", keys: msg.keys });
	},
	default_model: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "default_model", modelId: msg.modelId });
	},
	provider_oauth_started: (ctx, msg) => provider_oauth_startedHandler(ctx, msg),
	provider_oauth_flows: (ctx, msg) => provider_oauth_startedHandler(ctx, msg),
	provider_oauth_prompt: (ctx, msg) => provider_oauth_startedHandler(ctx, msg),
	provider_oauth_event: (ctx, msg) => provider_oauth_startedHandler(ctx, msg),
	provider_oauth_result: (ctx, msg) => provider_oauth_startedHandler(ctx, msg),
	provider_oauth_logout_result: (ctx, msg) => provider_oauth_startedHandler(ctx, msg),
	fetch_models_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "fetch_models_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				models: msg.models,
				error: msg.error,
			},
		});
	},
	test_model_connection_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "test_model_connection_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				latencyMs: msg.latencyMs,
				error: msg.error,
			},
		});
	},
	enrich_models_progress: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "enrich_models_progress",
			progress: {
				reqId: msg.reqId,
				phase: msg.phase,
				current: msg.current,
				total: msg.total,
				message: msg.message,
			},
		});
	},
	enrich_models_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "enrich_models_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				results: msg.results,
				error: msg.error,
			},
		});
	},
	refresh_provider_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "refresh_provider_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				added: msg.added,
				total: msg.total,
				error: msg.error,
			},
		});
	},
	refresh_builtin_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "refresh_builtin_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				error: msg.error,
			},
		});
	},
	append_builtin_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "append_builtin_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				error: msg.error,
			},
		});
	},
	clone_provider_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "clone_provider_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				config: msg.config,
				configs: (msg as { configs?: UiProviderConfig[] }).configs,
				error: msg.error,
			},
		});
	},
	update_status: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "update_status", status: msg });
	},
	update_status_all: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "update_status_all", items: msg.items, piSdk: msg.piSdk });
	},
	settings_state: (ctx, msg) => {
		const { dispatch } = ctx;
		if (msg.settings?.markers) {
			syncKnownInlineMarkers(msg.settings.markers.map((m) => m.name));
		}
		dispatch({ type: "settings", settings: msg.settings });
	},
	dsh_presets: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "dsh_presets", presets: msg.presets, defaultPreset: msg.defaultPreset });
	},
	dsh_permission: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "dsh_permission", options: msg.options, defaultPreset: msg.defaultPreset });
	},
	claude_permission: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "claude_permission", modes: msg.modes, current: msg.current });
	},
};
