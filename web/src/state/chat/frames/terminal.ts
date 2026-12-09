/**
 * 终端与外壳类帧：终端 / TUI 覆盖层 / 状态栏与 widget / 命令目录 / 工具提示词。
 *
 * 逻辑从 `connection.ts` 的巨型 switch **逐行搬来**（行为等价），只把连接期闭包状态改成
 * `FrameContext` 的读写方法。新增一种帧 = 在 `frames/index.ts` 的合并表里出现一行，
 * 不再改连接层那一千行。
 */
import type { FrameHandlerMap } from "./types";
import type { ServerMessage } from "../../../types";
import { resolveNativeCliControlResult } from "../../../native-cli-events";
import { receiveToolInfo } from "../../../tool-info-state";
import { receiveToolPrompt } from "../../../tool-prompt-state";
import { emitTuiOverlayRender, resetTuiOverlayRender } from "../../../tui-overlay-bridge";
export const terminalFrames: FrameHandlerMap = {
	tool_info: (ctx, msg) => {
		receiveToolInfo(msg);
	},
	tool_prompt: (ctx, msg) => {
		receiveToolPrompt(msg);
	},
	widgets: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "widgets", widgets: msg.widgets });
	},
	statuses: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "statuses", statuses: msg.statuses });
	},
	tui_overlay_open: (ctx, msg) => {
		const { dispatch } = ctx;
		resetTuiOverlayRender(msg.id);
		dispatch({
			type: "tui_overlay",
			overlay: {
				id: msg.id,
				title: msg.title,
				cols: msg.cols,
				rows: msg.rows,
				initialAnsi: msg.initialAnsi,
			},
		});
	},
	tui_overlay_render: (ctx, msg) => {
		emitTuiOverlayRender(msg.id, msg.ansi);
	},
	tui_overlay_close: (ctx, msg) => {
		const { dispatch } = ctx;
		resetTuiOverlayRender();
		dispatch({ type: "tui_overlay", overlay: null });
	},
	terminal_cli_control_result: (ctx, msg) => {
		resolveNativeCliControlResult(msg);
	},
	terminal_cli_paste_result: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "terminal_cli_paste_result", result: msg });
	},
	terminal_output: (ctx, msg) => {
		const { bridgeRef } = ctx;
		bridgeRef.current.write(msg.conversationId ?? "", msg.terminalId, msg.data, msg.reset, msg.ownerKind ?? "client");
	},
	terminal_exit: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "terminal_exit",
			conversationId: msg.conversationId,
			ownerKind: msg.ownerKind,
			terminalId: msg.terminalId,
			exitCode: msg.exitCode,
		});
	},
	terminal_list: (ctx, msg) => {
		const { bridgeRef, chatApi, dispatch } = ctx;
		bridgeRef.current.reconcile(
			msg.conversationId ?? chatApi.current.chat.activeConversationId,
			msg.terminals,
			msg.scope,
		);
		dispatch({
			type: "terminal_list",
			conversationId: msg.conversationId,
			scope: msg.scope,
			terminals: msg.terminals,
		});
	},
	commands: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "commands",
			commands: msg.commands,
			path: msg.path,
		});
	},
	slash_commands: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "slash_commands", commands: msg.commands });
	},
	bg_servers: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "bg_servers", servers: msg.servers });
	},
};
