/**
 * 列表、文件与工作区帧：历史会话 / 运行列表 / 项目 / 文件与搜索 / SCM / 沙盒差异。
 *
 * 逻辑从 `connection.ts` 的巨型 switch **逐行搬来**（行为等价），只把连接期闭包状态改成
 * `FrameContext` 的读写方法。新增一种帧 = 在 `frames/index.ts` 的合并表里出现一行，
 * 不再改连接层那一千行。
 */
import type { FrameHandlerMap } from "./types";
import type { ServerMessage } from "../../../types";
import { CANVAS_LIST_EVENT } from "../../../canvas-mentions";
import { reconcileRemovedProjects } from ".././project-removal";
export const listsFrames: FrameHandlerMap = {
	sessions: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "sessions",
			sessions: msg.sessions,
			cwd: msg.cwd,
			hasMore: msg.hasMore,
			...(msg.partial ? { partial: true } : {}),
		});
	},
	session_patched: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "session_patched",
			cwd: msg.cwd,
			path: msg.path,
			...(msg.name !== undefined ? { name: msg.name } : {}),
			...(msg.pinned !== undefined ? { pinned: msg.pinned } : {}),
			...(msg.session !== undefined ? { session: msg.session } : {}),
		});
	},
	conversations: (ctx, msg) => {
		const { dispatch } = ctx;
		if (msg.activeId) ctx.setSyncActiveId(msg.activeId);
		dispatch({
			type: "conversations",
			conversations: msg.conversations,
			activeId: msg.activeId,
			elsewhere: msg.elsewhere,
		});
	},
	projects: (ctx, msg) => {
		const { dispatch } = ctx;
		reconcileRemovedProjects(msg.projects);
		dispatch({ type: "projects", projects: msg.projects });
	},
	sandbox_diff: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "sandbox_diff", diff: msg.diff });
	},
	files: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "files", files: msg });
	},
	canvas_list_result: (ctx, msg) => {
		window.dispatchEvent(new CustomEvent(CANVAS_LIST_EVENT, { detail: msg }));
	},
	file_upload_result: (ctx, msg) => {
		window.dispatchEvent(new CustomEvent("pi:file-upload-result", { detail: msg }));
	},
	file_write_result: (ctx, msg) => {
		window.dispatchEvent(new CustomEvent("pi:file-write-result", { detail: msg }));
	},
	file_changed: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "file_changed", path: msg.path });
	},
	file_content: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "file_content", content: msg });
	},
	scm_data: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "scm_data", data: msg });
	},
	search_files_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "file_search_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				results: msg.results,
				truncated: msg.truncated,
			},
		});
	},
	session_search_results: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "session_search_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				results: msg.results,
			},
		});
	},
	scm_changed: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "scm_changed" });
	},
	path_completions: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "path_completions", completions: msg.completions });
	},
	project_scripts: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "project_scripts",
			cwd: msg.cwd,
			scripts: msg.scripts,
			...(msg.packageManager ? { packageManager: msg.packageManager } : {}),
			...(msg.extraCommands ? { extraCommands: msg.extraCommands } : {}),
		});
	},
	scheduler_tasks: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "scheduler_tasks", tasks: msg.tasks });
	},
};
