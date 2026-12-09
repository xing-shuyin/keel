/**
 * 交互类帧：notice / 问卷 / 审批 / 对话框 / 通知中心 / 浏览器与手机桥接。
 *
 * 逻辑从 `connection.ts` 的巨型 switch **逐行搬来**（行为等价），只把连接期闭包状态改成
 * `FrameContext` 的读写方法。新增一种帧 = 在 `frames/index.ts` 的合并表里出现一行，
 * 不再改连接层那一千行。
 */
import type { FrameHandlerMap } from "./types";
import type { ServerMessage } from "../../../types";
import { applyNotificationsPush } from "../../../notification-state";
import type { NotificationItem } from "../../../notification-state";
import { phoneHost } from "../../../phone-control";
import { confirmQuestionAnswer } from "../../../question-answer-relay";
export const interactionsFrames: FrameHandlerMap = {
	notice: (ctx, msg) => {
		const { dispatch, noticeId } = ctx;
		const id = ++noticeId.current;
		dispatch({
			type: "notice",
			notice: { id, level: msg.level, text: msg.text, textEn: msg.textEn },
		});
	},
	dialog: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "dialog",
			dialog: {
				id: msg.id,
				kind: msg.kind,
				title: msg.title,
				args: msg.args,
				code: msg.code,
			},
		});
	},
	dialog_closed: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "dialog", dialog: null });
	},
	global_interactions: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch(msg);
	},
	question_pending: (ctx, msg) => {
		const { dispatch, questionSourceRef } = ctx;
		if (msg.global) {
			dispatch({ type: "global_question", id: msg.id, owner: msg.owner, question: msg });
			return;
		}
		questionSourceRef.current = "live";
		dispatch({
			type: "question",
			question: {
				id: msg.id,
				...(msg.deadline !== undefined ? { deadline: msg.deadline } : {}),
				questions: msg.questions,
				...(msg.conversationId !== undefined ? { conversationId: msg.conversationId } : {}),
				...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
			},
		});
	},
	tool_approval_pending: (ctx, msg) => {
		const { dispatch } = ctx;
		if (msg.global) {
			dispatch({ type: "global_approval", id: msg.id, owner: msg.owner, approval: msg });
			return;
		}
		dispatch({
			type: "tool_approval",
			approval: {
				id: msg.id,
				toolCallId: msg.toolCallId,
				toolName: msg.toolName,
				params: msg.params,
				reason: msg.reason,
				reasonEn: msg.reasonEn,
				...(msg.category ? { category: msg.category } : {}),
				...(msg.hits ? { hits: msg.hits } : {}),
				...(msg.parentTool ? { parentTool: msg.parentTool } : {}),
				...(msg.conversationId !== undefined ? { conversationId: msg.conversationId } : {}),
				...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
				...(msg.scopeless ? { scopeless: true } : {}),
			},
		});
	},
	tool_approval_resolved: (ctx, msg) => {
		const { dispatch } = ctx;
		if (msg.global) {
			dispatch({ type: "global_approval", id: msg.id, owner: msg.owner });
			return;
		}
		dispatch({ type: "tool_approval", approval: null, resolvedId: msg.id });
	},
	question_retracted: (ctx, msg) => {
		const { answeredQuestionsRef, chatApi, dispatch, questionSourceRef } = ctx;
		confirmQuestionAnswer(msg.id, msg.owner);
		dispatch({ type: "question_queue_answered", id: msg.id, owner: msg.owner });
		if (msg.global) {
			dispatch({ type: "global_question", id: msg.id, owner: msg.owner });
			return;
		}
		if (chatApi.current.chat.remoteQuestion?.id === msg.id) {
			dispatch({ type: "remote_question", question: null });
		}
		const cur = chatApi.current.chat.question;
		if (cur && cur.id === msg.id) {
			answeredQuestionsRef.current.add(msg.id);
			if (answeredQuestionsRef.current.size > 64) {
				const oldest = answeredQuestionsRef.current.values().next().value;
				if (oldest !== undefined) answeredQuestionsRef.current.delete(oldest);
			}
			questionSourceRef.current = "live";
			dispatch({ type: "question", question: null });
		}
	},
	question_queue: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "question_queue", questions: msg.questions });
	},
	elsewhere_question: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({
			type: "remote_question",
			question: {
				owner: msg.owner,
				convId: msg.convId,
				id: msg.id,
				questions: msg.questions,
				...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
			},
		});
	},
	page_request: (ctx, msg) => {
		const { send, t } = ctx;
		void (async () => {
			const host = (
				window as unknown as {
					__piWebUiHost?: {
						pageCall?: (opts: {
							op: string;
							args?: Record<string, unknown>;
							target?: string;
							timeoutMs?: number;
						}) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
					};
				}
			).__piWebUiHost;
			let res: { ok: boolean; result?: unknown; error?: string };
			if (!host?.pageCall) {
				res = { ok: false, error: t("pageBridgeUnavailable") };
			} else {
				try {
					res = await host.pageCall({
						op: msg.op,
						...(msg.args === undefined ? {} : { args: msg.args }),
						...(msg.target ? { target: msg.target } : {}),
						timeoutMs: msg.timeoutMs,
					});
				} catch (err) {
					res = { ok: false, error: err instanceof Error ? err.message : String(err) };
				}
			}
			send({
				type: "page_response",
				id: msg.id,
				ok: res.ok === true,
				...(res.ok === true
					? res.result === undefined
						? {}
						: { result: res.result }
					: { error: res.error ?? t("pageActionFailed") }),
			});
		})();
	},
	phone_request: (ctx, msg) => {
		const { send, t } = ctx;
		void (async () => {
			const call = phoneHost();
			let res: { ok: boolean; result?: unknown; error?: string };
			if (!call) {
				res = { ok: false, error: t("phoneBridgeUnavailable") };
			} else {
				try {
					res = await call({
						op: msg.op,
						...(msg.args === undefined ? {} : { args: msg.args }),
						timeoutMs: msg.timeoutMs,
					});
				} catch (err) {
					res = { ok: false, error: err instanceof Error ? err.message : String(err) };
				}
			}
			send({
				type: "phone_response",
				id: msg.id,
				ok: res.ok === true,
				...(res.ok === true
					? res.result === undefined
						? {}
						: { result: res.result }
					: { error: res.error ?? t("phoneActionFailed") }),
			});
		})();
	},
	notifications: (ctx, msg) => {
		applyNotificationsPush(
			(msg as { items?: NotificationItem[] }).items ?? [],
			(msg as { unreadCount?: number }).unreadCount,
		);
	},
};
