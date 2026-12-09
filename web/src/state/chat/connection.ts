import type { Dispatch, MutableRefObject } from "react";
import { setAppGlobals, type AppSendContext } from "../../app-globals";
import { CANVAS_LIST_EVENT } from "../../canvas-mentions";
import { receiveCompactedMessages } from "../../compacted-history-state";
import { syncKnownInlineMarkers } from "../../components/Message";
import { loadConversationOrderFromServer, recordUserPrompt } from "../../conversation-order";
import { earlierPageNeedsResync } from "../../history-window";
import type { MessageKey } from "../../i18n/catalog";
import { isMobileRuntime } from "../../mobile-runtime";
import { handleNativeCliEvent, resolveNativeCliControlResult } from "../../native-cli-events";
import { resolveNewChatResult } from "../../new-chat-request";
import { applyNotificationsPush, type NotificationItem } from "../../notification-state";
import type { QuestionSource } from "../../pending-question";
import { settleIntent, type PendingCwd } from "../../pending-workspace";
import { phoneHost } from "../../phone-control";
import { resolveCatalogSyncResult } from "../../plugin-host";
import { emitPluginData } from "../../plugin-loader";
import { ingestPluginLogsData } from "../../plugin-logs";
import { confirmQuestionAnswer, resendUnconfirmedAnswers, resetUnconfirmedAnswers } from "../../question-answer-relay";
import { dispatchRemoteSshMessage } from "../../remote-ssh-client";
import { isClientTerminalStream, makeTerminalBridge } from "../../terminal-bridge";
import { receiveToolInfo } from "../../tool-info-state";
import { receiveToolPrompt } from "../../tool-prompt-state";
import { emitTuiOverlayRender, resetTuiOverlayRender } from "../../tui-overlay-bridge";
import type { ClientMessage, ServerMessage, UiPendingQuestion, UiProviderConfig } from "../../types";
import { currentUiLocale } from "../../ui-locale.js";
import { getClientId, logUnknownServerMessage } from "./client-id";
import { dispatchFrame } from "./frames";
import type { FrameContext } from "./frames/types";
import { reconcileRemovedProjects } from "./project-removal";
import { wsUrl } from "./session-cache";
import type { Action, ChatState, PresetImportState } from "./types";

export const WS_CLOSING = typeof WebSocket !== "undefined" && WebSocket.CLOSING !== undefined ? WebSocket.CLOSING : 2;
export const WS_CLOSED = typeof WebSocket !== "undefined" && WebSocket.CLOSED !== undefined ? WebSocket.CLOSED : 3;

const SESSION_STREAM_MESSAGE_TYPES = new Set([
	"snapshot_delta",
	"message_delta",
	"tool_delta",
	"earlier_messages",
	"terminal_output",
	"terminal_exit",
	"terminal_list",
]);

export interface ConnectionDeps {
	t: (key: MessageKey) => string;
	wsRef: MutableRefObject<WebSocket | null>;
	bridgeRef: MutableRefObject<ReturnType<typeof makeTerminalBridge>>;
	retryRef: MutableRefObject<number>;
	timerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
	aliveRef: MutableRefObject<boolean>;
	lastBeatRef: MutableRefObject<number>;
	noticeId: MutableRefObject<number>;
	lastDeltaSeqRef: MutableRefObject<Map<string, number>>;
	pendingCwdRef: MutableRefObject<PendingCwd>;
	pendingNewChatPromoteRef: MutableRefObject<{ prevConvId?: string } | null>;
	answeredQuestionsRef: MutableRefObject<Set<string>>;
	questionSourceRef: MutableRefObject<QuestionSource>;
	serverRunIdRef: MutableRefObject<string | null>;
	chatApi: MutableRefObject<{ chat: ChatState }>;
	/** 导航 op 的唯一拥有者：帧在这里过一遍，收尾全由它判定。 */
	ops: import("./navigation-ops/ops").NavigationOps;
	dispatch: Dispatch<Action>;
	send: (msg: ClientMessage, context?: AppSendContext) => boolean;
	requestState: (ws: WebSocket | null) => void;
	scheduleResync: () => void;
	noteDeltaSeq: (conversationId: string, seq: number) => void;
	syncPendingQuestion: (p: UiPendingQuestion | null | undefined, activeConversationId: string) => void;
	reconnect: () => void;
}

/** 建立 WebSocket 连接并挂载消息分发、重连与心跳状态追踪。 */
export function openChatSocket(deps: ConnectionDeps): void {
	const {
		t,
		wsRef,
		bridgeRef,
		retryRef,
		timerRef,
		aliveRef,
		lastBeatRef,
		noticeId,
		lastDeltaSeqRef,
		pendingCwdRef,
		pendingNewChatPromoteRef,
		answeredQuestionsRef,
		questionSourceRef,
		serverRunIdRef,
		chatApi,
		dispatch,
		ops,
		send,
		requestState,
		scheduleResync,
		noteDeltaSeq,
		syncPendingQuestion,
		reconnect: connect,
	} = deps;

	if (!aliveRef.current) return;
	dispatch({ type: "status", status: "connecting" });
	const ws = new WebSocket(wsUrl());
	wsRef.current = ws;
	let helloSentAt = 0;
	let lastReactActiveId = chatApi.current.chat.activeConversationId || chatApi.current.chat.state?.conversationId;
	let syncActiveId = lastReactActiveId;
	const currentActiveId = (): string | undefined => {
		const reactActive = chatApi.current.chat.activeConversationId || chatApi.current.chat.state?.conversationId;
		if (reactActive !== lastReactActiveId) {
			lastReactActiveId = reactActive;
			syncActiveId = reactActive;
		}
		return syncActiveId;
	};

	/**
	 * 帧处理器的上下文：每个连接一份。连接期的闭包状态（`syncActiveId` / `lastReactActiveId`）用
	 * 读写方法暴露，`helloSentAt` 折算成握手延迟——各域拿到的永远是这一条连接的事实。
	 */
	const frameCtx: FrameContext = {
		ws,
		wsRef,
		bridgeRef,
		chatApi,
		dispatch,
		send,
		t,
		noticeId,
		pendingCwdRef,
		pendingNewChatPromoteRef,
		answeredQuestionsRef,
		questionSourceRef,
		serverRunIdRef,
		retryRef,
		lastDeltaSeqRef,
		requestState,
		scheduleResync,
		noteDeltaSeq,
		syncPendingQuestion,
		reconnect: connect,
		handshakeLatencyMs: () => (helloSentAt > 0 ? Math.max(0, Math.round(performance.now() - helloSentAt)) : null),
		syncActiveId: () => syncActiveId,
		setSyncActiveId: (id) => {
			syncActiveId = id;
		},
		setLastReactActiveId: (id) => {
			lastReactActiveId = id;
		},
		currentActiveId,
	};

	ws.onopen = () => {
		if (wsRef.current !== ws) return;
		dispatch({ type: "status", status: "open" });
		lastBeatRef.current = Date.now();
		helloSentAt = performance.now();
		ws.send(
			JSON.stringify({
				type: "hello",
				clientId: getClientId(),
				locale: currentUiLocale(),
			} satisfies ClientMessage),
		);
	};

	ws.onmessage = (ev) => {
		if (wsRef.current !== ws) return;
		lastBeatRef.current = Date.now();
		let msg: ServerMessage;
		try {
			msg = JSON.parse(ev.data as string) as ServerMessage;
		} catch {
			return;
		}
		// 导航 op 的唯一判据入口：在哪一帧算「到位」、哪一帧是终态、失败 notice 怎么收，
		// 全在 `navigation-ops`，这里只负责把帧递给它（以前这份判断散在本文件的 notice / transition_progress
		// / new_chat_result 三处）。
		ops.noteFrame(msg);
		if (
			"conversationId" in msg &&
			typeof msg.conversationId === "string" &&
			SESSION_STREAM_MESSAGE_TYPES.has(msg.type) &&
			!isClientTerminalStream(msg)
		) {
			const activeId = currentActiveId();
			if (activeId && msg.conversationId !== activeId) {
				return;
			}
		}
		// 帧派发只有这一个入口：每个域在自己的 `frames/*.ts` 里认领自己的帧类型。
		if (!dispatchFrame(frameCtx, msg)) {
			// 未处理的服务端消息：去抖 debug 一条，不再静默吞掉（issue #980）。
			logUnknownServerMessage(msg.type);
		}
	};

	ws.onclose = () => {
		if (wsRef.current !== ws) return;
		wsRef.current = null;
		bridgeRef.current.clear();
		// 连接没了 = 在飞 op 的父 scope 不再可信：当场收尾（以前靠 20 秒兜底，或干脆留着僵尸进度条）。
		ops.noteConnection(false);
		if (!aliveRef.current) return;
		dispatch({ type: "status", status: "closed" });
		const delay = Math.min(1000 * 2 ** retryRef.current, 10_000);
		retryRef.current += 1;
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			connect();
		}, delay);
	};

	ws.onerror = () => {};
}
