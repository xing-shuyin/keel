import { unlink } from "node:fs/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isInsideKnownPiSessionRoots } from "../../pi-session-dir.js";
import type { ConversationId } from "../../contracts/ids.js";
import {
	type Conversation,
	type ConversationRegistry,
	isTerminal,
	normalizeTitle,
} from "../../kernel/conversation/index.js";
import { hasRunningSubagentDescendant, subagentDescendantsOf } from "./lookup.js";

export interface SessionAdminDeps {
	registry: ConversationRegistry<Conversation>;

	removeFile?: (path: string) => Promise<boolean>;
	now: () => number;

	isAllowedPath?: (path: string) => boolean;
}

export type SessionFileDeletionReason = "not-allowed" | "missing";

export interface SessionFileDeletion {
	deleted: boolean;
	reason?: SessionFileDeletionReason;
}

export interface RenameConversationInput {
	registry: ConversationRegistry<Conversation>;
	conversationId: ConversationId;
	title: string;
	now: number;
}

export interface RenameConversationResult {
	renamed: boolean;
	title?: string;
}

export interface DismissConversationInput extends SessionAdminDeps {
	conversationId: ConversationId;
	withFinishedSubagents?: boolean;

	closeAllSubagents?: boolean;
	closeSession?: (id: string) => void;
	sessionIdOf?: (conversationId: string) => string | undefined;
	onSubagentDismissed?(conversation: Conversation): void;
}

export interface DismissConversationResult {
	dismissed: boolean;
	closedSubagents: string[];
}

function defaultIsAllowedPath(path: string): boolean {
	return isInsideKnownPiSessionRoots(getAgentDir(), path);
}

export function canDeleteSessionPath(path: string, isAllowedPath?: (path: string) => boolean): boolean {
	return (isAllowedPath ?? defaultIsAllowedPath)(path);
}

async function removeFileFromDisk(path: string): Promise<boolean> {
	try {
		await unlink(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export async function deleteSessionFile(
	input: SessionAdminDeps & { sessionFile: string },
): Promise<SessionFileDeletion> {
	const allowed = input.isAllowedPath ?? defaultIsAllowedPath;
	if (!allowed(input.sessionFile)) return { deleted: false, reason: "not-allowed" };
	const removed = await (input.removeFile ?? removeFileFromDisk)(input.sessionFile);
	if (!removed) return { deleted: false, reason: "missing" };
	// 修复转录时留下的 `<转录>.bak` 也要一起带走：会话删了却把内容留在会话目录里
	// 既占地方也不算真删（它是同一次修复的副产物，没有任何地方读它）。
	await (input.removeFile ?? removeFileFromDisk)(`${input.sessionFile}.bak`).catch(() => false);
	const holder = input.registry.bySessionFile(input.sessionFile);
	if (holder) input.registry.unbindSessionFile(holder.id);
	return { deleted: true };
}

export function renameSession(name: { sessionFile: string; title: string }): { title: string } {
	return { title: normalizeTitle(name.title) };
}

export function renameConversation(input: RenameConversationInput): RenameConversationResult {
	const conversation = input.registry.get(input.conversationId);
	if (!conversation) return { renamed: false };
	conversation.rename(input.title);
	return { renamed: true, title: conversation.meta.title };
}

function retireConversation(conversation: Conversation): void {
	if (isTerminal(conversation.phase)) return;
	conversation.retire();
	conversation.finishRetire();
}

function finishedSubagentsOf(input: DismissConversationInput): Conversation[] {
	const descendants = subagentDescendantsOf(input.registry, input.conversationId, input.sessionIdOf);
	return descendants.filter(
		(conversation) =>
			conversation.phase !== "running" &&
			!hasRunningSubagentDescendant(descendants, conversation.id, input.sessionIdOf),
	);
}

function allSubagentsOf(input: DismissConversationInput): Conversation[] {
	return subagentDescendantsOf(input.registry, input.conversationId, input.sessionIdOf);
}

export async function dismissConversation(input: DismissConversationInput): Promise<DismissConversationResult> {
	const conversation = input.registry.get(input.conversationId);
	if (!conversation || isTerminal(conversation.phase)) return { dismissed: false, closedSubagents: [] };
	const closeSession = input.closeSession ?? (() => {});
	const closedSubagents: string[] = [];
	const subagents = input.closeAllSubagents
		? allSubagentsOf(input)
		: input.withFinishedSubagents
			? finishedSubagentsOf(input)
			: [];
	for (const subagent of subagents) {
		input.onSubagentDismissed?.(subagent);
		retireConversation(subagent);
		input.registry.remove(subagent.id);
		closeSession(subagent.id);
		closedSubagents.push(subagent.id);
	}
	retireConversation(conversation);
	input.registry.remove(conversation.id);
	closeSession(conversation.id);
	return { dismissed: true, closedSubagents };
}
