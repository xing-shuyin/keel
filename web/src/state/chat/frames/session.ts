import type { FrameHandlerMap } from "./types";
import type { ServerMessage } from "../../../types";
import { setAppGlobals } from "../../../app-globals";
import { receiveCompactedMessages } from "../../../compacted-history-state";
import { loadConversationOrderFromServer, recordUserPrompt } from "../../../conversation-order";
import { rowId } from "../../../features/sidebar/session-row-view";
import {
	conversationOrderTargets,
	findSessionRow,
	findSessionRowBySessionId,
} from "../../../features/sidebar/session-rows-split";
import { earlierPageNeedsResync } from "../../../history-window";
import { handleNativeCliEvent } from "../../../native-cli-events";
import { resolveNewChatResult } from "../../../new-chat-request";
import { receiveSessionTree } from "../../../features/session-tree/session-tree-store";
import { settleIntent } from "../../../pending-workspace";
import { resendUnconfirmedAnswers, resetUnconfirmedAnswers } from "../../../question-answer-relay";
import { requestSessionCwdPrompt } from "../../../session-cwd-prompt";
import type { ClientMessage } from "../../../types";
export const sessionFrames: FrameHandlerMap = {
	ready: (ctx, msg) => {
		const {
			answeredQuestionsRef,
			bridgeRef,
			chatApi,
			dispatch,
			handshakeLatencyMs,
			requestState,
			retryRef,
			send,
			serverRunIdRef,
			ws,
		} = ctx;
		ctx.setSyncActiveId(undefined);
		ctx.setLastReactActiveId(chatApi.current.chat.activeConversationId || chatApi.current.chat.state?.conversationId);
		retryRef.current = 0;
		const mine = typeof __BUILD_ID__ !== "undefined" ? __BUILD_ID__ : "";
		const autoReload = chatApi.current.chat.settings?.autoReload ?? true;
		// 服务端换了构建就刷一次（桌面 + 手机都刷）：只在页面可见且没在跑轮次时刷，一个构建一次
		// （sessionStorage 记账）。不刷的话手机上会一直跑旧的 JS —— 「改了没生效」多半就是这个。
		const pageVisible = typeof document === "undefined" || document.visibilityState !== "hidden";
		const busy = chatApi.current.chat.state?.isStreaming === true;
		if (autoReload && pageVisible && !busy && msg.buildId && mine && msg.buildId !== mine) {
			const key = `pi-web-ui-reloaded-${msg.buildId}`;
			try {
				if (!sessionStorage.getItem(key)) {
					sessionStorage.setItem(key, "1");
					location.reload();
					return;
				}
			} catch {}
		}
		const prevEngine = chatApi.current.chat.engine;
		if (prevEngine && msg.engine && prevEngine !== msg.engine) {
			bridgeRef.current.clear("conversation");
		}
		setAppGlobals({
			engine: msg.engine ?? "pi",
			managed: !!msg.managed,
			tabs: msg.tabs,
			appVersion: msg.appVersion,
			serverVersion: msg.serverVersion,
			service: msg.service,
			...(msg.engineCapabilities ? { engineCapabilities: msg.engineCapabilities } : {}),
			...(msg.engines ? { engines: msg.engines } : {}),
		});
		const initialLatencyMs = ctx.handshakeLatencyMs();
		dispatch({
			type: "ready",
			serverVersion: msg.serverVersion,
			protocolVersion: msg.protocolVersion,
			engine: msg.engine,
			appVersion: msg.appVersion,
			managed: msg.managed,
			tabs: msg.tabs,
			service: msg.service,
			latencyMs: initialLatencyMs,
			engines: msg.engines,
		});
		const runChanged = msg.runId !== undefined && msg.runId !== serverRunIdRef.current;
		if (runChanged || msg.runId === undefined) {
			serverRunIdRef.current = msg.runId ?? null;
			answeredQuestionsRef.current.clear();
			resetUnconfirmedAnswers();
			dispatch({ type: "question", question: null });
		} else {
			dispatch({ type: "question", question: null });
			resendUnconfirmedAnswers();
		}
		requestState(ws);
		void loadConversationOrderFromServer();
		ws.send(JSON.stringify({ type: "list_files" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "list_models" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "list_commands" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "get_commands" } satisfies ClientMessage));
		if (!msg.managed) {
			ws.send(JSON.stringify({ type: "check_update" } satisfies ClientMessage));
			ws.send(JSON.stringify({ type: "check_updates_all" } satisfies ClientMessage));
		}
	},
	snapshot: (ctx, msg) => {
		const { chatApi, dispatch, lastDeltaSeqRef, pendingCwdRef, pendingNewChatPromoteRef, syncPendingQuestion } = ctx;
		if (msg.cacheOnly) {
			dispatch({ type: "snapshot", state: msg.state, cacheOnly: true });
			return;
		}
		ctx.setSyncActiveId(msg.state.conversationId);

		lastDeltaSeqRef.current.delete(msg.state.conversationId);
		pendingCwdRef.current = settleIntent(pendingCwdRef.current, {
			kind: "snapshot",
			cwd: msg.state.cwd,
		});
		dispatch({ type: "snapshot", state: msg.state });
		const pendingNew = pendingNewChatPromoteRef.current;
		if (pendingNew && msg.state.messages.length === 0) {
			pendingNewChatPromoteRef.current = null;
			const current = chatApi.current.chat;
			recordUserPrompt(
				{ ...msg.state, engine: current.engine },
				conversationOrderTargets(current.sessionRows),
				`new-chat:${msg.state.conversationId}`,
			);
		}
		syncPendingQuestion(msg.state.pendingQuestion, msg.state.conversationId);
	},
	snapshot_delta: (ctx, msg) => {
		const { chatApi, currentActiveId, dispatch, requestState, scheduleResync, syncPendingQuestion, wsRef } = ctx;
		if (msg.cacheOnly) {
			dispatch({ type: "snapshot_delta", msg, cacheOnly: true });
			return;
		}
		const cur = chatApi.current.chat.state;
		if (!cur) requestState(wsRef.current);
		else if (cur.conversationId !== msg.conversationId || cur.rev !== msg.baseRev) {
			scheduleResync();
		}
		const activeId = ctx.currentActiveId();
		if (activeId && msg.conversationId !== activeId) {
			return;
		}
		dispatch({ type: "snapshot_delta", msg });
		syncPendingQuestion(msg.state.pendingQuestion, activeId || msg.conversationId);
	},
	earlier_messages: (ctx, msg) => {
		const { chatApi, dispatch, scheduleResync } = ctx;
		const ui = chatApi.current.chat.state;
		if (ui?.conversationId !== msg.conversationId) return;
		if (earlierPageNeedsResync(ui, msg)) {
			scheduleResync();
			return;
		}
		dispatch({ type: "earlier_messages", msg });
	},
	tool_delta: (ctx, msg) => {
		const { dispatch, noteDeltaSeq } = ctx;
		noteDeltaSeq(msg.conversationId, msg.seq);
		dispatch({
			type: "tool_delta",
			toolCallId: msg.toolCallId,
			toolName: msg.toolName,
			delta: msg.delta,
			...(msg.mode ? { mode: msg.mode } : {}),
		});
	},
	tool_status: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "tool_status", status: msg });
	},
	message_delta: (ctx, msg) => {
		const { dispatch, noteDeltaSeq } = ctx;
		noteDeltaSeq(msg.conversationId, msg.seq);
		dispatch({ type: "message_delta", msg });
	},
	subagent_handoff: (ctx, msg) => {},
	prompt_queued: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "prompt_queued",
			conversationId: msg.conversationId,
			text: msg.text,
			...(msg.clientId ? { clientId: msg.clientId } : {}),
		});
	},
	queue_remove_failed: (ctx, msg) => {
		ctx.dispatch({
			type: "queue_remove_failed",
			...(msg.id ? { id: msg.id } : {}),
			kind: msg.kind,
			text: msg.text,
		});
	},
	prompt_rejected: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "prompt_rejected",
			...(msg.promptId ? { promptId: msg.promptId } : {}),
			reason: msg.reason,
			...(msg.reasonEn ? { reasonEn: msg.reasonEn } : {}),
		});
	},
	transition_progress: (ctx, msg) => {
		const { pendingCwdRef } = ctx;
		pendingCwdRef.current = settleIntent(pendingCwdRef.current, {
			kind: "transition",
			transitionKind: msg.kind,
			phase: msg.phase,
			target: msg.target,
		});

		if (msg.phase === "error" && msg.code === "session_cwd_unknown") {
			requestSessionCwdPrompt({ path: msg.target });
		}
	},
	native_cli_prompt_submitted: (ctx, msg) => {
		const { chatApi } = ctx;
		const current = chatApi.current.chat;
		const row =
			findSessionRow(current.sessionRows, msg.conversationId) ??
			findSessionRowBySessionId(current.sessionRows, msg.sessionId);
		if (row) {
			recordUserPrompt(
				{
					engine: current.engine,
					cwd: row.project,
					conversationId: rowId(row),
					sessionId: msg.sessionId,
					...(row.address ? { sessionFile: row.address } : {}),
				},
				conversationOrderTargets(current.sessionRows),
				msg.eventId,
			);
		}
	},
	compacted_messages_result: (ctx, msg) => {
		receiveCompactedMessages(msg);
	},

	session_tree: (_ctx, msg) => {
		receiveSessionTree(msg);
	},
	heartbeat: (ctx, msg) => {
		const { dispatch } = ctx;
		if (msg.hostMetrics || typeof msg.latencyMs === "number") {
			dispatch({
				type: "host_metrics",
				metrics: msg.hostMetrics,
				latencyMs: typeof msg.latencyMs === "number" ? msg.latencyMs : undefined,
			});
		}
	},
	native_cli_event: (ctx, msg) => {
		handleNativeCliEvent(msg);
	},
	goal_status: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "goal_status", status: msg.status });
	},
	plan_updated: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plan_updated", conversationId: msg.conversationId, plan: msg.plan });
	},
	new_chat_result: (ctx, msg) => {
		resolveNewChatResult(msg);
	},
};
