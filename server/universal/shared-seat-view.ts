import type { ClientMessage, QuestionAnswer, ServerMessage, UiState } from "../../shared/protocol.js";
import type { DispatchSession } from "../engine-service.js";
import { buildSnapshotProduct, SnapshotChannel } from "../snapshot-channel.js";
import { parseSlash } from "../slash-commands.js";
import type { UniversalSession } from "./universal-session.js";

type FrameSender = (msg: ServerMessage) => boolean | void;

export interface SharedSeatView {
	ownerId: string;
	conversationId: string;
	readOnly: boolean;
	send: FrameSender;

	rev: number;
	channel: SnapshotChannel;
}

export interface SharedSeatViewsDeps {
	sessions: () => ReadonlyMap<string, UniversalSession>;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "");
}

export class SharedSeatViews {
	private readonly viewers = new Map<string, SharedSeatView>();

	private readonly senders = new Map<string, FrameSender>();

	constructor(private readonly deps: SharedSeatViewsDeps) {}

	bindSender(clientId: string, send: FrameSender): void {
		if (!clientId) return;
		this.senders.set(clientId, send);
		const entry = this.viewers.get(clientId);
		if (!entry) return;
		if (entry.send !== send) {
			entry.channel = new SnapshotChannel();
			entry.send = send;
		}
		this.pushEntry(entry, { force: true });
	}

	entry(viewerId: string): SharedSeatView | undefined {
		return this.viewers.get(viewerId);
	}

	/**
	 * 该对话是否有**在线且可写**的共享视图查看端（#1298）。
	 * 有的话：持有端窗口断了也不能把问卷/审批按「无人在线」判掉——查看端就是用户的窗口。
	 */
	hasWritableViewer(ownerId: string, conversationId: string): boolean {
		for (const entry of this.viewers.values()) {
			if (entry.ownerId !== ownerId) continue;
			if (entry.readOnly) continue;
			if (entry.conversationId !== conversationId) continue;
			return true;
		}
		return false;
	}

	open(
		viewerId: string,
		ownerId: string,
		convId: string,
		send: FrameSender,
		options?: { readOnly?: boolean },
	): boolean {
		const owner = this.deps.sessions().get(ownerId);
		const conv = owner?.heldConversations().find((item) => item.id === convId);
		if (!owner || !conv) return false;
		const readOnly = options?.readOnly === true || conv.subagentReadOnly === true;
		const prev = this.viewers.get(viewerId);
		const sameTarget = Boolean(prev && prev.ownerId === ownerId && prev.conversationId === convId);
		const entry: SharedSeatView = {
			ownerId,
			conversationId: convId,
			readOnly,
			send,
			rev: sameTarget ? prev!.rev : 0,
			channel: sameTarget && prev!.send === send ? prev!.channel : new SnapshotChannel(),
		};
		this.viewers.set(viewerId, entry);
		this.pushEntry(entry, { force: true });
		return true;
	}

	attach(viewerId: string, ownerId: string, convId: string, options?: { readOnly?: boolean }): boolean {
		const send = this.viewers.get(viewerId)?.send ?? this.senders.get(viewerId);
		if (!send) return false;
		return this.open(viewerId, ownerId, convId, send, options);
	}

	close(viewerId: string): boolean {
		return this.viewers.delete(viewerId);
	}

	cleanupClient(clientId: string): void {
		this.cleanupViewer(clientId);
		for (const [viewerId, entry] of [...this.viewers]) {
			if (entry.ownerId === clientId) this.viewers.delete(viewerId);
		}
	}

	cleanupViewer(clientId: string): void {
		this.viewers.delete(clientId);
		this.senders.delete(clientId);
	}

	dispose(): void {
		this.viewers.clear();
		this.senders.clear();
	}

	target(viewerId: string): { conversationId: string; owner: DispatchSession; ownerClientId: string } | undefined {
		const entry = this.viewers.get(viewerId);
		if (!entry) return undefined;
		const owner = this.deps.sessions().get(entry.ownerId);
		if (!owner || !owner.hasConversation(entry.conversationId)) {
			this.viewers.delete(viewerId);
			return undefined;
		}
		return { conversationId: entry.conversationId, owner, ownerClientId: entry.ownerId };
	}

	onOwnerSignal(ownerId: string, msg: ServerMessage | null): void {
		if (this.viewers.size === 0) return;
		if (msg === null || msg.type === "snapshot" || msg.type === "snapshot_delta") {
			this.refreshOwner(ownerId);
			return;
		}
		if (msg.type === "notice") {
			for (const entry of this.viewers.values()) {
				if (entry.ownerId === ownerId) this.deliver(entry, msg);
			}
			return;
		}
		if (
			msg.type === "question_pending" ||
			msg.type === "question_retracted" ||
			msg.type === "tool_approval_pending" ||
			msg.type === "tool_approval_resolved"
		) {
			this.relayInteraction(ownerId, msg);
			this.refreshOwner(ownerId);
			return;
		}
		if (msg.type === "message_delta" || msg.type === "plan_updated") {
			const convId = msg.conversationId;
			for (const entry of this.viewers.values()) {
				if (entry.ownerId === ownerId && entry.conversationId === convId) this.deliver(entry, msg);
			}
		}
	}

	refreshOwner(ownerId: string, options: { force?: boolean } = {}): void {
		if (this.viewers.size === 0) return;
		for (const [viewerId, entry] of [...this.viewers]) {
			if (entry.ownerId !== ownerId) continue;
			if (!this.pushEntry(entry, options)) this.viewers.delete(viewerId);
		}
	}

	refreshViewer(viewerId: string, options: { force?: boolean } = {}): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		if (this.pushEntry(entry, options)) return true;
		this.viewers.delete(viewerId);
		return false;
	}

	sendFrame(viewerId: string, msg: ServerMessage): boolean {
		const entry = this.viewers.get(viewerId);
		return entry ? this.deliver(entry, msg) : false;
	}

	sendClient(clientId: string, msg: ServerMessage): boolean {
		const entry = this.viewers.get(clientId);
		if (entry) return this.deliver(entry, msg);
		const send = this.senders.get(clientId);
		if (!send) return false;
		try {
			return send(msg) !== false;
		} catch {
			return false;
		}
	}

	dispatch(viewerId: string, msg: ClientMessage): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		const owner = this.deps.sessions().get(entry.ownerId);
		const conv = owner?.heldConversations().find((item) => item.id === entry.conversationId);
		if (!owner || !conv) {
			this.viewers.delete(viewerId);
			return false;
		}
		const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
			this.sendFrame(viewerId, { type: "notice", level, text, textEn });
		};
		const rejectReadOnly = (): true => {
			notice(
				"warning",
				"只在只读查看这条对话，不能进行该操作",
				"This is a read-only shared view; that action is not allowed.",
			);
			return true;
		};
		switch (msg.type) {
			case "get_state":
				this.refreshViewer(viewerId, { force: msg.rev === undefined });
				return true;
			case "prompt": {
				if (entry.readOnly) return rejectReadOnly();
				const text = String(msg.text ?? "");
				if (!text.trim() && !(msg.attachments && msg.attachments.length > 0)) return true;
				if (parseSlash(text)) {
					notice(
						"warning",
						"共享视图暂不支持斜杠命令——请在原持有端执行",
						"Slash commands are not supported in a shared view yet — run them on the original endpoint.",
					);
					return true;
				}
				void owner
					.prompt(
						text,
						msg.attachments,
						msg.queue === true,
						conv,
						"",
						msg.clientId,
						viewerId,
						false,
						msg.interrupt === true,
					)
					.catch((error) => {
						notice("error", `发送失败：${errorText(error)}`, `Failed to send: ${errorText(error)}`);
					});
				return true;
			}
			case "queue_remove":
				if (entry.readOnly) return rejectReadOnly();
				owner.removeQueued(msg.kind, msg.text, msg.index, msg.id, conv.id);
				return true;
			case "abort":
				if (entry.readOnly) return rejectReadOnly();
				void owner.abort(conv.id).catch(() => {});
				return true;
			case "retry_last":
				if (entry.readOnly) return rejectReadOnly();
				void owner.retryLast(conv.id).catch((error) => {
					notice("error", `重试失败：${errorText(error)}`, `Retry failed: ${errorText(error)}`);
				});
				return true;
			case "edit_message":
				if (entry.readOnly) return rejectReadOnly();
				void owner.editMessage(msg.messageId, msg.text, msg.attachments, conv.id).catch((error) => {
					notice("error", `编辑消息失败：${errorText(error)}`, `Failed to edit message: ${errorText(error)}`);
				});
				return true;
			case "reask_from_tool":
				if (entry.readOnly) return rejectReadOnly();
				if (!owner.reaskFromTool) {
					notice("error", "当前引擎不支持从问卷重新提问", "Re-ask from questionnaire is not supported");
					return true;
				}
				void owner.reaskFromTool(msg.toolCallId, msg.text, msg.attachments, conv.id).catch((error) => {
					notice("error", `重新提问失败：${errorText(error)}`, `Failed to re-ask: ${errorText(error)}`);
				});
				return true;
			case "delete_message":
				if (entry.readOnly) return rejectReadOnly();
				void owner.deleteMessage(msg.messageId, conv.id).catch((error) => {
					notice("error", `删除消息失败：${errorText(error)}`, `Failed to delete message: ${errorText(error)}`);
				});
				return true;
			case "set_model":
			case "set_thinking": {
				if (entry.readOnly) return rejectReadOnly();
				// #1301：原持有端窗口已经离线（没人连着）时，用户就在这一页 —— 直接在这里生效，
				// 不再让他去找一个已经不存在的「原持有端」。还有别的窗口在线时才提示去原端切换，
				// 避免两个在线窗口互相打架。
				const ownerOnline = owner.sinkCount() > 0;
				if (!ownerOnline) {
					const fail = (error: unknown): void =>
						notice("error", `切换失败：${errorText(error)}`, `Failed to switch: ${errorText(error)}`);
					try {
						const run = msg.type === "set_model" ? owner.setModel(msg.modelId) : owner.setThinking(msg.level);
						void Promise.resolve(run).then(() => this.refreshViewer(viewerId, { force: true }), fail);
					} catch (error) {
						fail(error);
					}
					return true;
				}
				// 原持有端还有窗口在线：说明原因，并给出**当前页面**就能用的下一步（#1301）
				notice(
					"info",
					"该引擎的模型 / 思考档位按席位共享，请在原持有端切换；也可以点「接管控制权」把这一页变成原端",
					"Model / thinking settings on this engine are shared per seat — switch them on the original endpoint, or use “Take over control” to make this page the original endpoint.",
				);
				return true;
			}
			case "set_plan_mode":
				if (entry.readOnly) return rejectReadOnly();
				void owner.setPlanMode(msg.enabled, conv.id).catch(() => {});
				return true;
			case "set_delegate_mode":
				if (entry.readOnly) return rejectReadOnly();
				void owner.setDelegateMode(msg.enabled, conv.id).catch(() => {});
				return true;
			case "set_approval_policy":
				if (entry.readOnly) return rejectReadOnly();
				notice(
					"info",
					"当前引擎不支持在共享视图里修改审批策略",
					"This engine does not support changing the approval policy from a shared view.",
				);
				return true;
			case "rollback_session":
				if (entry.readOnly) return rejectReadOnly();
				void owner.rollbackSession(msg.messageId, conv.id, msg.restoreWorkspace).catch((error) => {
					notice("error", `回滚失败：${errorText(error)}`, `Rollback failed: ${errorText(error)}`);
				});
				return true;
			case "fork_session":
				if (entry.readOnly) return rejectReadOnly();
				notice(
					"info",
					"共享视图暂不支持分叉会话——请在原端操作",
					"Forking is not supported from a shared view yet — do it on the original endpoint.",
				);
				return true;
			default:
				return false;
		}
	}

	resolveQuestion(
		viewerId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		return this.deps.sessions().get(entry.ownerId)?.resolveQuestion(id, answers, cancelled, cancelReason) ?? false;
	}

	resolveToolApproval(
		viewerId: string,
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		scope?: "once" | "category" | "all",
	): boolean {
		const entry = this.viewers.get(viewerId);
		if (!entry) return false;
		return (
			this.deps
				.sessions()
				.get(entry.ownerId)
				?.resolveToolApproval(id, decision, editedParams as Record<string, unknown> | undefined, reason, scope) ?? false
		);
	}

	private relayInteraction(ownerId: string, msg: ServerMessage): void {
		const convId = "conversationId" in msg ? (msg.conversationId as string | undefined) : undefined;
		for (const entry of this.viewers.values()) {
			if (entry.ownerId !== ownerId) continue;
			if (convId && entry.conversationId !== convId) continue;
			this.deliver(entry, { ...msg, owner: ownerId, global: true } as ServerMessage);
		}
	}

	private pushEntry(entry: SharedSeatView, options: { force?: boolean }): boolean {
		const owner = this.deps.sessions().get(entry.ownerId);
		if (!owner) return false;
		const rev = entry.rev + 1;
		const state: UiState | null = owner.sharedSnapshotState(entry.conversationId, rev, {
			owner: entry.ownerId,
			conversationId: entry.conversationId,
			readOnly: entry.readOnly,
		});
		if (!state) return false;
		entry.rev = rev;
		const { messages, ...light } = state;
		const product = buildSnapshotProduct({ ...light, rev }, messages);
		entry.channel.push(product, (message) => this.deliver(entry, message), options);
		return true;
	}

	private deliver(entry: SharedSeatView, message: ServerMessage): boolean {
		try {
			return entry.send(message) !== false;
		} catch {
			return false;
		}
	}
}
