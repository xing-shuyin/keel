import type { ServerMessage, UiToolApproval } from "../../shared/protocol.js";
import { unattendedApprovalTimeoutMs } from "../tool-approval.js";
import type { BaseAgentDriver } from "./driver-base.js";

export interface ApprovalQueueHost {
	clientId: () => string;
	sinkCount: () => number;
	canWaitForDetachedClient: (conversationId?: string) => boolean;
	defaultDriver: () => BaseAgentDriver;
	send: (msg: ServerMessage) => void;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
}

export interface PendingApprovalEntry {
	requestId: string;
	toolName: string;
	driver?: BaseAgentDriver;
	conversationId?: string;

	frame: Extract<ServerMessage, { type: "tool_approval_pending" }>;
}

export class ApprovalQueue {
	private readonly pending = new Map<string, PendingApprovalEntry>();

	private readonly timers = new Map<string, NodeJS.Timeout>();

	constructor(private readonly host: ApprovalQueueHost) {}

	request(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts?: {
			idPrefix?: string;
			reason?: string;
			reasonEn?: string;
			conversationTitle?: string;
			suggestions?: unknown[];
			conversationId?: string;
		},
	): void {
		const id = `${opts?.idPrefix ?? ""}${requestId}`;
		const convId = opts?.conversationId;
		const frame: Extract<ServerMessage, { type: "tool_approval_pending" }> = {
			type: "tool_approval_pending",
			id,
			toolCallId: `tc-${requestId}`,
			toolName,
			params,
			reason: opts?.reason ?? "",
			reasonEn: opts?.reasonEn ?? "",
			scopeless: true,
			argsEditable: driver.supportsApprovalEdit === true,
			...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
			...(convId ? { conversationId: convId } : {}),
			...(opts?.suggestions ? { suggestions: opts.suggestions } : {}),
		};
		if (this.host.sinkCount() === 0 && !this.host.canWaitForDetachedClient(convId)) {
			void driver.respondApproval(requestId, "deny", undefined, "no attached client");
			this.host.emitNotice(
				"warning",
				`无人可答的审批（该会话没有已连接的界面）：已拒绝工具 ${toolName}。`,
				`Approval nobody can answer (no attached client): tool ${toolName} was denied.`,
			);
			return;
		}
		this.pending.set(id, {
			requestId,
			toolName,
			driver,
			conversationId: opts?.conversationId,
			frame,
		});
		const timeoutMs = unattendedApprovalTimeoutMs(this.host.clientId());
		if (timeoutMs !== null) {
			const timer = setTimeout(() => {
				this.timers.delete(id);
				const entry = this.pending.get(id);
				if (!entry) return;
				this.pending.delete(id);
				void (entry.driver ?? driver).respondApproval(entry.requestId, "deny", undefined, "unattended timeout");
				this.host.send({ type: "tool_approval_resolved", id });
				this.host.emitNotice(
					"warning",
					`无人值守审批超时（${Math.round(timeoutMs / 1000)}s）：已拒绝工具 ${toolName}。`,
					`Unattended approval timed out after ${Math.round(timeoutMs / 1000)}s: tool ${toolName} was denied.`,
				);
			}, timeoutMs);
			timer.unref?.();
			this.timers.set(id, timer);
		}
		this.host.send(frame);
	}

	resolve(
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	): boolean {
		const entry = this.pending.get(id);
		if (!entry) return false;
		this.pending.delete(id);
		this.clearTimer(id);

		void (entry.driver ?? this.host.defaultDriver()).respondApproval(entry.requestId, decision, editedParams, reason);
		this.host.send({ type: "tool_approval_resolved", id });
		return true;
	}

	private clearTimer(id: string): void {
		const timer = this.timers.get(id);
		if (!timer) return;
		clearTimeout(timer);
		this.timers.delete(id);
	}

	denyPending(reason: string, conversationId?: string): void {
		if (this.pending.size === 0) return;
		for (const [id, entry] of this.pending) {
			if (conversationId && entry.conversationId !== conversationId) continue;
			this.clearTimer(id);
			void (entry.driver ?? this.host.defaultDriver()).respondApproval(entry.requestId, "deny", undefined, reason);
			this.host.send({ type: "tool_approval_resolved", id });
			this.pending.delete(id);
		}
	}

	/** 待批项涉及的对话 id 列表（断开宽限到期时按对话判断是否还有在线可作答端）。 */
	pendingConversationIds(): string[] {
		const out = new Set<string>();
		for (const entry of this.pending.values()) {
			if (entry.conversationId) out.add(entry.conversationId);
		}
		return [...out];
	}

	pendingForSnapshot(conversationId: string): UiToolApproval[] {
		const out: UiToolApproval[] = [];
		for (const entry of this.pending.values()) {
			if (entry.conversationId && entry.conversationId !== conversationId) continue;
			const frame = entry.frame;
			out.push({
				id: frame.id,
				toolCallId: frame.toolCallId,
				toolName: frame.toolName,
				params: frame.params,
				reason: frame.reason,
				reasonEn: frame.reasonEn,
				...(frame.conversationId ? { conversationId: frame.conversationId } : {}),
				...(frame.conversationTitle ? { conversationTitle: frame.conversationTitle } : {}),
				...(frame.scopeless ? { scopeless: true } : {}),
				...(frame.argsEditable ? { argsEditable: true } : {}),
			});
		}
		return out;
	}
}
