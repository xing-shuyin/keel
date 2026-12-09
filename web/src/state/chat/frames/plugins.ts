/**
 * 插件与集成类帧：插件面板与目录 / 授权与放行 / 作业 / MCP 与 Skill / 预设分享 / 远程 SSH。
 *
 * 逻辑从 `connection.ts` 的巨型 switch **逐行搬来**（行为等价），只把连接期闭包状态改成
 * `FrameContext` 的读写方法。新增一种帧 = 在 `frames/index.ts` 的合并表里出现一行，
 * 不再改连接层那一千行。
 */
import type { FrameHandlerMap, FrameContext } from "./types";
import type { ServerMessage } from "../../../types";
import { resolveCatalogSyncResult } from "../../../plugin-host";
import { emitPluginData } from "../../../plugin-loader";
import { ingestPluginLogsData } from "../../../plugin-logs";
import { dispatchRemoteSshMessage } from "../../../remote-ssh-client";
import type { ClientMessage } from "../../../types";
import { getClientId } from ".././client-id";
import type { PresetImportState } from ".././types";
const remote_ssh_probe_resultHandler = (
	ctx: FrameContext,
	msg: Extract<
		ServerMessage,
		{
			type:
				| "remote_ssh_probe_result"
				| "remote_ssh_list_dir_result"
				| "remote_ssh_install_result"
				| "remote_ssh_profiles_result";
		}
	>,
) => {
	dispatchRemoteSshMessage(msg);
};

export const pluginsFrames: FrameHandlerMap = {
	extension_inventory_changed: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "extension_inventory_changed" });
	},
	install_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "install_result", result: msg });
	},
	mcp_servers: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "mcp_servers",
			servers: msg.servers,
			globalConfigPath: msg.globalConfigPath,
			projectConfigPath: msg.projectConfigPath,
		});
	},
	mcp_oauth_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "mcp_oauth_result", result: msg });
	},
	mcp_market_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "mcp_market_result", result: msg });
	},
	skill_market_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "skill_market_result", result: msg });
	},
	skill_content_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "skill_content_result", result: msg });
	},
	plugin_panel_items: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plugin_panel_items", groups: msg.groups });
	},
	plugins: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plugins", plugins: msg.plugins, epoch: msg.epoch });
	},
	extension_inventory_data: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "extension_inventory", entries: msg.entries ?? [] });
	},
	plugin_updates: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plugin_updates", updates: msg.updates });
	},
	plugin_catalog: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plugin_catalog", entries: msg.entries, epoch: msg.epoch });
	},
	plugin_grants: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plugin_grants", grants: msg.grants });
	},
	plugin_permissions: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plugin_permissions", grants: msg.grants });
	},
	plugin_permission_request: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "plugin_permission_request",
			req: {
				id: msg.id,
				pluginId: msg.pluginId,
				family: msg.family,
				...(msg.hosts ? { hosts: msg.hosts } : {}),
				...(msg.models ? { models: msg.models } : {}),
				...(msg.reason ? { reason: msg.reason } : {}),
			},
		});
	},
	plugin_permission_resolved: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plugin_permission_resolved", id: msg.id });
	},
	plugin_path_request: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "plugin_path_request",
			req: {
				id: msg.id,
				pluginId: msg.pluginId,
				path: msg.path,
				...(msg.reason ? { reason: msg.reason } : {}),
			},
		});
	},
	plugin_dom_consent_request: (ctx, msg) => {
		const { send, ws } = ctx;
		if (msg.from === getClientId()) {
			ws.send(
				JSON.stringify({
					type: "plugin_dom_consent_response",
					id: msg.id,
					ok: true,
				} satisfies ClientMessage),
			);
		}
	},
	plugin_job: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "plugin_job",
			job: {
				jobId: msg.jobId,
				action: msg.action,
				pluginId: msg.pluginId,
				phase: msg.phase,
				...(msg.ok === undefined ? {} : { ok: msg.ok }),
				...(msg.error ? { error: msg.error } : {}),
				...(msg.output ? { output: msg.output } : {}),
			},
			...(msg.line ? { line: msg.line } : {}),
		});
	},
	plugin_install_inspect_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "plugin_install_inspect_result",
			result: {
				requestId: String(msg.requestId ?? ""),
				source: String(msg.source ?? ""),
				kind: msg.kind,
				suggestedId: String(msg.suggestedId ?? ""),
				installed: msg.installed === true,
				...(msg.problem ? { problem: msg.problem } : {}),
				...(msg.detail ? { detail: msg.detail } : {}),
				...(msg.manifest ? { manifest: msg.manifest } : {}),
			},
		});
	},
	plugin_catalog_sync_result: (ctx, msg) => {
		const { dispatch } = ctx;
		resolveCatalogSyncResult(msg);
		dispatch({
			type: "plugin_catalog_sync_result",
			result: {
				requestId: String(msg.requestId ?? ""),
				ok: msg.ok === true,
				...(msg.error ? { error: msg.error } : {}),
				...(msg.entries ? { entryCount: msg.entries.length } : {}),
				...(msg.installed ? { installed: msg.installed } : {}),
			},
		});
	},
	preset_export_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "preset_export_result",
			result: {
				...(msg.requestId ? { requestId: msg.requestId } : {}),
				ok: msg.ok === true,
				...(msg.name ? { name: msg.name } : {}),
				...(msg.fileName ? { fileName: msg.fileName } : {}),
				...(msg.json ? { json: msg.json } : {}),
				...(msg.error ? { error: msg.error } : {}),
			},
		});
	},
	preset_import_result: (ctx, msg) => {
		const { dispatch } = ctx;
		const id = String(msg.requestId ?? "");
		const source: PresetImportState["source"] = id.startsWith("url:")
			? "url"
			: id.startsWith("file:")
				? "file"
				: "paste";
		dispatch({
			type: "preset_import_result",
			source,
			result: {
				...(msg.requestId ? { requestId: msg.requestId } : {}),
				ok: msg.ok === true,
				dryRun: msg.dryRun === true,
				...(msg.preview ? { preview: msg.preview } : {}),
				...(msg.applied !== undefined ? { applied: msg.applied } : {}),
				...(msg.applyError ? { applyError: msg.applyError } : {}),
				...(msg.applyDeferred ? { applyDeferred: true } : {}),
				...(msg.error ? { error: msg.error } : {}),
			},
		});
	},
	preset_catalog_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "preset_catalog_result",
			result: {
				...(msg.requestId ? { requestId: msg.requestId } : {}),
				ok: msg.ok === true,
				entries: msg.entries ?? [],
				source: msg.source ?? "",
				cached: msg.cached === true,
				fetchedAt: msg.fetchedAt ?? 0,
				...(msg.error ? { error: msg.error } : {}),
			},
		});
	},
	preset_share_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "preset_share_result",
			result: {
				...(msg.requestId ? { requestId: msg.requestId } : {}),
				ok: msg.ok === true,
				...(msg.method ? { method: msg.method } : {}),
				...(msg.url ? { url: msg.url } : {}),
				...(msg.name ? { name: msg.name } : {}),
				...(msg.json ? { json: msg.json } : {}),
				...(msg.error ? { error: msg.error } : {}),
			},
		});
	},
	plugin_data: (ctx, msg) => {
		if (!ingestPluginLogsData(msg.pluginId, msg.payload)) emitPluginData(msg.pluginId, msg.payload);
	},
	remote_ssh_probe_result: (ctx, msg) => remote_ssh_probe_resultHandler(ctx, msg),
	remote_ssh_list_dir_result: (ctx, msg) => remote_ssh_probe_resultHandler(ctx, msg),
	remote_ssh_install_result: (ctx, msg) => remote_ssh_probe_resultHandler(ctx, msg),
	remote_ssh_profiles_result: (ctx, msg) => remote_ssh_probe_resultHandler(ctx, msg),
};
