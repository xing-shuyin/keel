import { resolve } from "node:path";
import type { ServerMessage } from "../../../../shared/protocol.js";
import type { TransportPort } from "../contracts/ports.js";
import type { Conversation, ConversationRegistry } from "../kernel/conversation/index.js";
import { isRunKind } from "../kernel/conversation/index.js";
import { scanHistory, scanHistoryPlan } from "../domains/history/index.js";
import { canDeleteSessionPath, deleteSessionFile, dismissConversation } from "../domains/sessions/index.js";
import { readCwdFromSessionHeader } from "../session-search.js";
import { normalizePathKey } from "../projects-schema.js";
import { getSessionTrash } from "../session-trash.js";

export interface DeleteSessionDeps {
	registry: ConversationRegistry<Conversation>;
	transport(): TransportPort;

	historyScanFor(targetCwd?: string): { root?: string; matchCwd?: string };
	historyExtraRootsFor?(targetCwd?: string): readonly string[];

	historyState(): Parameters<typeof scanHistory>[0]["state"];

	switchSessionTo(path: string): Promise<void>;

	createBlankConversation(): void;

	closeSession?(conversationId: string): void;

	isAllowedPath?(path: string): boolean;
	now(): number;

	refreshSessions(targetCwd?: string): void | Promise<void>;

	pruneSessionCache?(target: string): void;
	/** 转录文件删掉之后，把它在磁盘健康索引里的签名一起摘掉。 */
	forgetTranscriptHealth?(path: string): void;
	isBackgroundActive?(conv: Conversation): boolean;
	clearPinnedSession?(path: string): void;
	dataDir?: string;
	hiddenFiles?(): ReadonlySet<string>;
	clearTrashedSession?(path: string): void | Promise<void>;
}

function samefile(a: string, b: string): boolean {
	return normalizePathKey(a) === normalizePathKey(b);
}

async function nextSessionAfterDeleting(deps: DeleteSessionDeps, deleted: string): Promise<string | undefined> {
	const { root, matchCwd } = deps.historyScanFor();
	if (!root) return undefined;
	try {
		if (deps.dataDir)
			await getSessionTrash(deps.dataDir)
				.ready()
				.catch(() => {});
		const hidden = deps.hiddenFiles?.() ?? (deps.dataDir ? getSessionTrash(deps.dataDir).hiddenFileKeys() : undefined);
		const extraRoots = deps.historyExtraRootsFor?.() ?? [];
		const scanned = await scanHistoryPlan(
			{ root, ...(matchCwd ? { matchCwd } : {}), extraRoots },
			{
				state: deps.historyState(),
				...(hidden?.size ? { hiddenFiles: hidden } : {}),
			},
		);
		return scanned.entries
			.filter((entry) => !samefile(entry.sessionFile, deleted))
			.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.sessionFile;
	} catch {
		return undefined;
	}
}

export async function deleteSession(deps: DeleteSessionDeps, path: string): Promise<void> {
	const notice = (message: ServerMessage): void => {
		if (!deps.transport().isClosed()) deps.transport().send(message);
	};

	if (!canDeleteSessionPath(path, deps.isAllowedPath)) {
		notice({
			type: "notice",
			level: "error",
			text: "只能删除会话目录中的对话记录",
			textEn: "Only transcripts inside the session directory can be deleted",
		});
		await deps.refreshSessions();
		return;
	}
	const abs = (() => {
		try {
			return resolve(path);
		} catch {
			return path;
		}
	})();
	const holder = deps.registry.list().find((conv) => {
		const file = conv.meta.sessionFile;
		return file !== undefined && samefile(file, abs);
	});
	const activeId = deps.registry.activeId();
	const targetCwd = holder?.meta.cwd ?? (await readCwdFromSessionHeader(abs)) ?? undefined;

	const isRunningHolder = (conv: Conversation): boolean =>
		conv.phase === "running" ||
		Boolean(deps.isBackgroundActive?.(conv)) ||
		deps.registry
			.list()
			.some((sub) => isRunKind(sub.meta.kind) && sub.meta.parentId === conv.id && sub.phase === "running");

	if (holder && holder.id !== activeId) {
		if (isRunningHolder(holder)) {
			notice({
				type: "notice",
				level: "warning",
				text: "该对话正在后台运行，请先停止或关闭该对话再删除",
				textEn: "This conversation is still running — stop or close it before deleting",
			});
			await deps.refreshSessions(targetCwd);
			return;
		}
		deps.pruneSessionCache?.(path);

		if (deps.registry.has(holder.id)) {
			await dismissConversation({
				registry: deps.registry,
				conversationId: holder.id,
				now: deps.now,
				...(deps.closeSession ? { closeSession: deps.closeSession } : {}),
			});
		}
	} else if (holder) {
		if (isRunningHolder(holder)) {
			notice({
				type: "notice",
				level: "warning",
				text: "该对话正在运行中，请先停止或关闭该对话再删除",
				textEn: "This conversation is still running — stop or close it before deleting",
			});
			await deps.refreshSessions(targetCwd);
			return;
		}
		deps.pruneSessionCache?.(path);
		const next = await nextSessionAfterDeleting(deps, abs);
		if (next) await deps.switchSessionTo(next);
		else deps.createBlankConversation();

		if (deps.registry.has(holder.id)) {
			await dismissConversation({
				registry: deps.registry,
				conversationId: holder.id,
				now: deps.now,
				...(deps.closeSession ? { closeSession: deps.closeSession } : {}),
			});
		}
	} else {
		deps.pruneSessionCache?.(path);
	}

	const result = await deleteSessionFile({
		registry: deps.registry,
		sessionFile: path,
		now: deps.now,
		...(deps.isAllowedPath ? { isAllowedPath: deps.isAllowedPath } : {}),
	});
	if (!result.deleted) {
		const notAllowed = result.reason === "not-allowed";
		if (!notAllowed) {
			deps.clearPinnedSession?.(path);
		}
		await deps.refreshSessions(targetCwd);
		notice({
			type: "notice",
			level: "error",
			text: notAllowed ? "只能删除会话目录中的对话记录" : "该对话记录已不存在（可能已被删除）",
			textEn: notAllowed
				? "Only transcripts inside the session directory can be deleted"
				: "That transcript no longer exists (it may have been deleted already)",
		});
		return;
	}

	deps.clearPinnedSession?.(path);
	deps.forgetTranscriptHealth?.(path);
	if (deps.dataDir) {
		await getSessionTrash(deps.dataDir).clear(path);
	}
	await deps.clearTrashedSession?.(path);

	await deps.refreshSessions(targetCwd);
}

export interface DeleteProjectSessionsDeps extends Omit<DeleteSessionDeps, "switchSessionTo"> {}

export async function deleteProjectSessions(deps: DeleteProjectSessionsDeps, projectCwd: string): Promise<void> {
	const notice = (message: ServerMessage): void => {
		if (!deps.transport().isClosed()) deps.transport().send(message);
	};
	const activeId = deps.registry.activeId();
	const protectedFiles = new Set<string>();
	const idleToDismiss: Conversation[] = [];
	let activeInProject: Conversation | undefined;

	const isRunningConv = (conv: Conversation): boolean =>
		conv.phase === "running" ||
		deps.registry
			.list()
			.some((sub) => isRunKind(sub.meta.kind) && sub.meta.parentId === conv.id && sub.phase === "running");

	for (const conv of deps.registry.list()) {
		if (!samefile(conv.meta.cwd, projectCwd)) continue;
		if (isRunningConv(conv)) {
			if (conv.meta.sessionFile) protectedFiles.add(normalizePathKey(conv.meta.sessionFile));
		} else if (conv.id === activeId) {
			activeInProject = conv;
		} else {
			idleToDismiss.push(conv);
		}
	}

	for (const idleConv of idleToDismiss) {
		if (deps.registry.has(idleConv.id)) {
			await dismissConversation({
				registry: deps.registry,
				conversationId: idleConv.id,
				now: deps.now,
				...(deps.closeSession ? { closeSession: deps.closeSession } : {}),
			});
		}
	}

	if (activeInProject) {
		deps.createBlankConversation();
		if (deps.registry.has(activeInProject.id)) {
			await dismissConversation({
				registry: deps.registry,
				conversationId: activeInProject.id,
				now: deps.now,
				...(deps.closeSession ? { closeSession: deps.closeSession } : {}),
			});
		}
	}

	const { root, matchCwd } = deps.historyScanFor(projectCwd);
	let deletedCount = 0;
	if (root) {
		try {
			const extraRoots = deps.historyExtraRootsFor?.(projectCwd) ?? [];
			const scanned = await scanHistoryPlan(
				{ root, ...(matchCwd ? { matchCwd } : {}), extraRoots },
				{ state: deps.historyState() },
			);
			for (const entry of scanned.entries) {
				if (protectedFiles.has(normalizePathKey(entry.sessionFile))) continue;
				const result = await deleteSessionFile({
					registry: deps.registry,
					sessionFile: entry.sessionFile,
					now: deps.now,
					...(deps.isAllowedPath ? { isAllowedPath: deps.isAllowedPath } : {}),
				});
				if (result.deleted) {
					deps.clearPinnedSession?.(entry.sessionFile);
					deps.forgetTranscriptHealth?.(entry.sessionFile);
					if (deps.dataDir) {
						await getSessionTrash(deps.dataDir).clear(entry.sessionFile);
					}
					await deps.clearTrashedSession?.(entry.sessionFile);
					deletedCount++;
				}
			}
		} catch {}
	}

	deps.pruneSessionCache?.(projectCwd);
	await deps.refreshSessions(projectCwd);

	if (protectedFiles.size > 0) {
		notice({
			type: "notice",
			level: "warning",
			text: `已删除 ${deletedCount} 条对话记录，另有 ${protectedFiles.size} 条正在后台运行的对话未删除`,
			textEn: `Deleted ${deletedCount} transcript(s); ${protectedFiles.size} running in background were kept`,
		});
	} else if (deletedCount > 0) {
		notice({
			type: "notice",
			level: "info",
			text: `已删除 ${deletedCount} 条对话记录`,
			textEn: `Deleted ${deletedCount} transcript(s)`,
		});
	}
}
