import type { ClientId } from "../../contracts/ids.js";
import type { Conversation } from "../../kernel/conversation/index.js";
import type { ConversationRegistry } from "../../kernel/conversation/index.js";
import type { TransportPort } from "../../contracts/ports.js";
import { removeQueuedByIndexOrText } from "../../../../../shared/queue-utils.js";
import { ComposerDraftsStore } from "../../composer-drafts.js";
import type { QueuedPromptAttachment } from "../../../../../shared/protocol-attachments.js";
import { hasRunningSubagentDescendant, resolveConversationByRowId, subagentDescendantsOf } from "./lookup.js";

interface QueueSession {
	clearQueue(): { steering: string[]; followUp: string[] };
	steer(text: string): Promise<void>;
	followUp(text: string): Promise<void>;
}

export interface ConversationStateOptions {
	clientId: ClientId;
	registry: ConversationRegistry<Conversation>;
	transport: TransportPort;

	drafts: ComposerDraftsStore;

	flushSnapshot(): void;

	removeQueued?(
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
		conversationId?: string,
	): Promise<void>;

	resendSessionRows?(): void;
	closeSession?(conversationId: string): void;
	onSubagentDismissed?(conversation: Conversation): void;

	sessionOf?(conversationId: string): QueueSession | undefined;

	sessionIdOf?(conversationId: string): string | undefined;
}

export interface ConversationStateHandlers {
	removeQueued(
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
		conversationId?: string,
	): Promise<void>;
	saveDraft(sessionId: string, text: string, ts: number, attachments?: QueuedPromptAttachment[]): Promise<void>;
	dismissFinishedSubagents(parentId?: string): Promise<void>;
}

export function createConversationStateHandlers(options: ConversationStateOptions): ConversationStateHandlers {
	const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
		if (options.transport.isClosed()) return;
		options.transport.send({ type: "notice", level, text, textEn });
	};
	return {
		async removeQueued(kind, text, index, id, conversationId): Promise<void> {
			if (options.removeQueued) {
				await options.removeQueued(kind, text, index, id, conversationId);
				options.flushSnapshot();
				return;
			}
			const conv = options.registry.activeConv();
			if (!conv) throw new Error("Queue conversation is no longer available");
			const session = options.sessionOf?.(conv.id);
			if (!session) {
				conv.queues.remove(kind, { id, text, index });
				options.flushSnapshot();
				return;
			}

			const cleared = session.clearQueue();
			const steering = [...cleared.steering];
			const followUp = [...cleared.followUp];
			const target = kind === "steer" ? steering : followUp;
			const kept = removeQueuedByIndexOrText(target, text, index);
			const removed = kept.length !== target.length;
			const keptSteering = kind === "steer" ? kept : steering;
			const keptFollowUp = kind === "followUp" ? kept : followUp;
			try {
				for (const entry of keptSteering) await session.steer(entry);
				for (const entry of keptFollowUp) await session.followUp(entry);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notice("error", `重新入队插队消息失败：${message}`, `Failed to re-queue steering messages: ${message}`);
			}
			if (!removed) {
				notice(
					"info",
					"这条消息已经发出，无法撤回。",
					"This message has already been delivered and can no longer be withdrawn.",
				);
			}
			options.flushSnapshot();
		},

		async saveDraft(sessionId, text, ts, attachments): Promise<void> {
			if (!sessionId) return;
			try {
				await options.drafts.save(sessionId, text, ts, attachments);
			} catch {
				notice(
					"error",
					"草稿保存失败，请保留输入内容并检查磁盘空间和文件权限。",
					"Draft could not be saved. Keep your input and check disk space and file permissions.",
				);
			}
		},

		async dismissFinishedSubagents(parentId?: string): Promise<void> {
			const raw = parentId?.trim();
			if (!raw) {
				notice(
					"warning",
					"请指定要清理子代理的父对话",
					"Specify a parent conversation to dismiss its finished subagents",
				);
				return;
			}
			const parent = resolveConversationByRowId(options.registry, raw, options.sessionIdOf);
			if (!parent) {
				notice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
				return;
			}
			const descendants = subagentDescendantsOf(options.registry, parent.id, options.sessionIdOf);
			const closedIds = new Set<string>();
			for (const conv of descendants) {
				if (conv.phase === "running") continue;
				// 若某已结束后代下面还有正在运行的子代理，保留该祖先容器，避免运行中子行失去父链。
				if (hasRunningSubagentDescendant(descendants, conv.id, options.sessionIdOf)) continue;
				closedIds.add(conv.id);
			}
			for (const conv of [...options.registry.list()]) {
				if (!closedIds.has(conv.id)) continue;
				options.onSubagentDismissed?.(conv);
				conv.retire();
				conv.finishRetire();
				options.registry.remove(conv.id);
				options.closeSession?.(conv.id);
			}
			options.resendSessionRows?.();
			options.flushSnapshot();
		},
	};
}
