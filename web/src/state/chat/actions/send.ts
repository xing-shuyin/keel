import type { Dispatch, MutableRefObject } from "react";
import type { AppSendContext } from "../../../app-globals";
import { notifySessionSwitch } from "../../../composer-bridge";
import { recordUserPrompt } from "../../../conversation-order";
import type { QuestionSource } from "../../../pending-question";
import { attachIntentCwd, noteSent, type PendingCwd } from "../../../pending-workspace";
import { clearConversationUnread } from "../../../unread-conversations";
import { normalizeSessionPathKey } from "../session-cache";
import { rowAddress, rowId } from "../../../features/sidebar/session-row-view";
import { conversationOrderTargets, findSessionRow } from "../../../features/sidebar/session-rows-split";
import type { ClientMessage } from "../../../types";
import type { NavigationOps } from "../navigation-ops/ops";
import { markProjectRemoved, unmarkProjectRemoved } from "../project-removal";
import type { Action, ChatState } from "../types";

const WS_OPEN = typeof WebSocket !== "undefined" && WebSocket.OPEN !== undefined ? WebSocket.OPEN : 1;
export const isWsOpen = (ws?: WebSocket | null): ws is WebSocket => Boolean(ws && ws.readyState === WS_OPEN);

export interface SendMessageDeps {
	wsRef: MutableRefObject<WebSocket | null>;
	chatApi: MutableRefObject<{ chat: ChatState }>;
	pendingCwdRef: MutableRefObject<PendingCwd>;
	pendingNewChatPromoteRef: MutableRefObject<{ prevConvId?: string } | null>;
	answeredQuestionsRef: MutableRefObject<Set<string>>;
	questionSourceRef: MutableRefObject<QuestionSource>;
	/** 导航 op 的唯一拥有者：这里只负责「起一个 op」，收尾与兜底全在它手里。 */
	ops: NavigationOps;
	dispatch: Dispatch<Action>;
}

/** 当前对话的身份基线：只用来判「换没换」，不参与别的判断。 */
function baselineOf(state: ChatState["state"]): {
	conversationId?: string;
	sessionId?: string;
	sessionFile?: string;
	cwd?: string;
} {
	return {
		...(state?.conversationId ? { conversationId: state.conversationId } : {}),
		...(state?.sessionId ? { sessionId: state.sessionId } : {}),
		...(state?.sessionFile ? { sessionFile: state.sessionFile } : {}),
		...(state?.cwd ? { cwd: state.cwd } : {}),
	};
}

/** 发送客户端消息到服务端，并同步执行乐观更新、过渡态启动与群组导航退出。 */
export function sendClientMessage(deps: SendMessageDeps, msg: ClientMessage, context?: AppSendContext): boolean {
	const {
		wsRef,
		chatApi,
		pendingCwdRef,
		pendingNewChatPromoteRef,
		answeredQuestionsRef,
		questionSourceRef,
		ops,
		dispatch,
	} = deps;
	const ws = wsRef.current;
	if (!isWsOpen(ws)) {
		return false;
	}
	const currentChat = chatApi.current.chat;
	if (
		(msg.type === "terminal_input" ||
			msg.type === "terminal_resize" ||
			msg.type === "terminal_kill" ||
			msg.type === "rename_terminal" ||
			msg.type === "terminal_attach") &&
		!msg.ownerKind
	) {
		msg = { ...msg, ownerKind: "client" };
	}
	const curState = currentChat.state;
	pendingCwdRef.current = noteSent(pendingCwdRef.current, msg);
	msg = attachIntentCwd(msg, pendingCwdRef.current, curState?.cwd);
	if (
		msg.type === "load_earlier_messages" &&
		curState &&
		(!msg.conversationId || msg.conversationId === curState.conversationId)
	) {
		msg = {
			...msg,
			conversationId: curState.conversationId,
			historyGeneration: msg.historyGeneration ?? curState.historyGeneration,
			beforeId: msg.beforeId ?? curState.messages[0]?.id,
			before: msg.before ?? curState.historyStart,
		};
	}
	// 会换掉「当前这条对话」的命令一律算导航：群组视图（activeGroupId）必须跟着退出，
	// 否则点左栏某个智能体只是服务端切了会话，用户还停在群里，看起来「点不开」私聊。
	if (
		msg.type === "new_chat" ||
		msg.type === "new_cli_chat" ||
		(msg.type === "open_bot_chat" && msg.botId) ||
		(msg.type === "switch_session" && (msg.path || msg.sessionId)) ||
		((msg.type === "switch_conversation" ||
			msg.type === "open_shared_conversation" ||
			msg.type === "take_over_conversation") &&
			msg.id) ||
		msg.type === "open_scheduled_conversation" ||
		msg.type === "open_session_command"
	) {
		notifySessionSwitch();
	}
	if (msg.type === "delete_session" && msg.path) {
		// 删掉的会话不该再留未读（否则蓝点要等 7 天淘汰才消失）。
		clearConversationUnread(msg.path);
		dispatch({ type: "optimistic_delete_session", path: msg.path });
	}
	if (msg.type === "delete_project_sessions" && msg.path) {
		// 项目内所有会话的未读一起清：这些行删除后不会再出现，留着就是永久残留。
		// 行来源只认会话行帧（`session_rows`），不再读旧 `sessions` / `projectSessions`。
		const targetKey = normalizeSessionPathKey(msg.path);
		const cleared = new Set<string>();
		for (const frame of Object.values(currentChat.sessionRows ?? {})) {
			for (const row of frame.rows) {
				if (normalizeSessionPathKey(row.project) !== targetKey) continue;
				const key = rowAddress(row);
				if (cleared.has(key)) continue;
				cleared.add(key);
				clearConversationUnread(key);
			}
		}
		dispatch({ type: "optimistic_delete_project_sessions", cwd: msg.path });
	}
	if (msg.type === "session_command" && (msg.op === "close" || msg.op === "delete")) {
		if (msg.key.engine === "pi" || msg.key.id) {
			// 乐观移除行：仅对有 address 的匹配行立刻摘除；未命中时等服务端 session_rows 权威帧。
			dispatch({ type: "optimistic_delete_session", path: msg.key.id });
		}
	}
	if (msg.type === "open_session_command") {
		const inFlight = ops.active;
		const alreadyHeading =
			inFlight?.kind === "open_session" &&
			"requestId" in inFlight &&
			(inFlight as { targetKey?: unknown }).targetKey !== undefined &&
			JSON.stringify((inFlight as { targetKey?: unknown }).targetKey) === JSON.stringify(msg.key);
		if (!alreadyHeading) {
			ops.start({
				kind: "open_session",
				target: msg.key.id,
				requestId: msg.requestId,
				targetKey: msg.key,
				baseline: baselineOf(curState),
			});
		}
	}
	if (msg.type === "remove_project" || msg.type === "destroy_sandbox") {
		if ("path" in msg && typeof msg.path === "string" && msg.path) {
			markProjectRemoved(msg.path);
		}
	} else if (msg.type === "set_cwd" && msg.path) {
		unmarkProjectRemoved(msg.path);
		const cur = (curState?.cwd ?? "")
			.trim()
			.replace(/[\\/]+$/, "")
			.toLowerCase();
		const tgt = msg.path
			.trim()
			.replace(/[\\/]+$/, "")
			.toLowerCase();
		if (tgt && tgt !== cur) {
			ops.start({
				kind: "cwd",
				target: msg.path,
				baseline: baselineOf(curState),
				retry: () => void sendClientMessage(deps, msg),
			});
		}
	} else if (msg.type === "switch_session" && (msg.path || msg.sessionId)) {
		const norm = (s?: string) => (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
		const cur = norm(curState?.sessionFile);
		const curSid = norm(curState?.sessionId);
		const curCid = norm(curState?.conversationId);
		const tgt = norm(msg.path || msg.sessionId);
		const matchesCurrent =
			tgt === cur ||
			tgt === curSid ||
			tgt === curCid ||
			(curSid && (curSid.includes(tgt) || tgt.includes(curSid))) ||
			(cur && (cur.includes(tgt) || tgt.includes(cur)));
		// 在飞的导航 op 意味着「当前状态」不是我们要去的地方：`new_chat` 还没落地时 curState 仍是
		// 上一条会话，这时点回那条会话会被 matchesCurrent 当成「已经在这条上」而整个丢掉（点了没反应，
		// 随后 new_chat 落地，用户停在空对话）。目的地只认「当前状态」或「在飞 op 的目标」。
		const inFlight = ops.active;
		const headingThere = inFlight?.kind === "session" && norm(inFlight.target) === tgt;
		// 只有「会换掉当前对话」的在飞 op（新对话 / 换会话 / 换对话）才让 curState 变得不可信；
		// `cwd` 这类 op 不影响对话身份，不能因此多发一次切换。
		const stateIsStale =
			Boolean(inFlight) &&
			!headingThere &&
			(inFlight?.kind === "new_chat" || inFlight?.kind === "session" || inFlight?.kind === "conversation");
		if (tgt && !headingThere && (!matchesCurrent || stateIsStale)) {
			const cachedHit = Object.values(currentChat.cachedStates ?? {}).find((c) => {
				const f = norm(c.sessionFile);
				const sid = norm(c.sessionId);
				const cid = norm(c.conversationId);
				return (
					tgt === f ||
					tgt === sid ||
					tgt === cid ||
					(sid && (sid.includes(tgt) || tgt.includes(sid))) ||
					(f && (f.includes(tgt) || tgt.includes(f)))
				);
			});
			if (cachedHit) {
				dispatch({ type: "switch_cached_state", conversationId: cachedHit.conversationId });
			} else {
				ops.start({
					kind: "session",
					target: msg.path || msg.sessionId || "",
					baseline: baselineOf(curState),
					retry: () => void sendClientMessage(deps, msg),
				});
			}
		}
	} else if (msg.type === "new_chat" || msg.type === "new_cli_chat") {
		if (msg.cwd) unmarkProjectRemoved(msg.cwd);
		pendingNewChatPromoteRef.current = { prevConvId: curState?.conversationId };
		if (
			curState &&
			(msg.type === "new_cli_chat" || curState.nativeCli || curState.messages.length > 0 || curState.isStreaming)
		) {
			ops.start({
				kind: "new_chat",
				// 新建对话没有「目标身份」可等：确认信号是活动对话换了身份（发出前那条记在 baseline）。
				target: "",
				baseline: baselineOf(curState),
				retry: () => void sendClientMessage(deps, msg),
			});
		}
	} else if (msg.type === "switch_conversation" && msg.id) {
		// 同 switch_session：在飞的新对话还没落地时，curState 还是上一条对话，
		// 拿它当「已经在目标上」的判据会把这次点击丢掉。
		const inFlight = ops.active;
		const headingThere = inFlight?.kind === "conversation" && inFlight.target === msg.id;
		const stateIsStale =
			Boolean(inFlight) &&
			!headingThere &&
			(inFlight?.kind === "new_chat" || inFlight?.kind === "session" || inFlight?.kind === "conversation");
		if (curState && !headingThere && (msg.id !== curState.conversationId || stateIsStale)) {
			if (currentChat.cachedStates?.[msg.id]) {
				dispatch({ type: "switch_cached_state", conversationId: msg.id });
			} else {
				ops.start({
					kind: "conversation",
					target: msg.id,
					baseline: baselineOf(curState),
					retry: () => void sendClientMessage(deps, msg),
				});
			}
		}
	} else if (msg.type === "make_dir" && msg.setAsCwd && msg.path) {
		unmarkProjectRemoved(msg.path);
	}
	if (isWsOpen(ws)) {
		if (msg.type === "check_updates_all" && msg.force === true) {
			dispatch({ type: "updates_check_started" });
		}
		if (msg.type === "check_plugin_updates") {
			dispatch({ type: "plugin_updates_check_started" });
		}
		if (msg.type === "edit_message" && curState?.conversationId) {
			dispatch({ type: "reask_start", conversationId: curState.conversationId });
		}
		const promptClientId =
			msg.type === "prompt"
				? msg.clientId ||
					(typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
						? crypto.randomUUID()
						: `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
				: undefined;
		const wireMsg = msg.type === "prompt" && promptClientId ? { ...msg, clientId: promptClientId } : msg;
		ws.send(JSON.stringify(wireMsg));
		if (msg.type === "prompt") {
			if (context?.userInitiated && (msg.text.trim() || msg.attachments?.length)) {
				const targetId = msg.targetConversationId || curState?.conversationId;
				const orderTargets = conversationOrderTargets(currentChat.sessionRows);
				const target = findSessionRow(currentChat.sessionRows, targetId);
				if (target) {
					recordUserPrompt(
						{
							engine: currentChat.engine,
							cwd: target.project,
							conversationId: rowId(target),
							sessionId: target.key.id,
							...(target.address ? { sessionFile: target.address } : {}),
						},
						orderTargets,
					);
				} else if (curState && targetId === curState.conversationId) {
					recordUserPrompt({ ...curState, engine: currentChat.engine }, orderTargets);
				}
			}
			dispatch({
				type: "optimistic_queue_add",
				text: msg.text,
				attachments: msg.attachments,
				queue: msg.queue,
				clientId: promptClientId,
			});
			dispatch({
				type: "optimistic_prompt_echo",
				text: msg.text,
				attachments: msg.attachments,
				clientId: promptClientId,
			});
		} else if (msg.type === "terminal_cli_paste") {
			if (msg.data?.trim() || msg.attachments?.length) {
				const targetId = msg.conversationId || curState?.conversationId;
				const orderTargets = conversationOrderTargets(currentChat.sessionRows);
				const target = findSessionRow(currentChat.sessionRows, targetId);
				if (target) {
					recordUserPrompt(
						{
							engine: currentChat.engine,
							cwd: target.project,
							conversationId: rowId(target),
							sessionId: target.key.id,
							...(target.address ? { sessionFile: target.address } : {}),
						},
						orderTargets,
					);
				} else if (curState && targetId === curState.conversationId) {
					recordUserPrompt({ ...curState, engine: currentChat.engine }, orderTargets);
				}
			}
		} else if (msg.type === "queue_remove") {
			dispatch({
				type: "optimistic_queue_remove",
				kind: msg.kind,
				text: msg.text,
				index: msg.index,
				id: msg.id,
			});
		}
		if (msg.type === "tool_approval_response") {
			// 点击即收起对应审批：服务端可能已随停止 / 取消没有 pending（不会再回 resolved），
			// 不能等权威帧才关弹窗；后续快照仍会校正剩余项。
			if (msg.global && msg.owner) {
				dispatch({ type: "global_approval", id: msg.id, owner: msg.owner });
			} else {
				const currentApproval = chatApi.current.chat.approval;
				dispatch({
					type: "tool_approval",
					approval: currentApproval?.id === msg.id ? null : currentApproval,
					resolvedId: msg.id,
				});
			}
		}
		if (msg.type === "question_answer") {
			if (msg.global) {
				dispatch({ type: "global_question", id: msg.id, owner: msg.owner });
			}
			dispatch({ type: "question_queue_answered", id: msg.id, owner: msg.owner });
			answeredQuestionsRef.current.add(msg.id);
			if (answeredQuestionsRef.current.size > 64) {
				const oldest = answeredQuestionsRef.current.values().next().value;
				if (oldest !== undefined) answeredQuestionsRef.current.delete(oldest);
			}
			if (msg.owner) {
				if (chatApi.current.chat.question?.id === msg.id) {
					dispatch({ type: "question", question: null });
				}
				const cur = chatApi.current.chat.remoteQuestion;
				if (cur && cur.id === msg.id && cur.owner === msg.owner) dispatch({ type: "remote_question", question: null });
			} else {
				questionSourceRef.current = "live";
				dispatch({ type: "question", question: null });
			}
		}
		return true;
	}
	return false;
}
