import { resolve } from "node:path";
import type { ElsewhereRunning, ServerMessage } from "../../../../shared/protocol.js";
import type { ClientRuntime } from "./client-runtime.js";
import type { FrameSender } from "./core-engine.js";
import { isOrphanAdoptionExcludedClientId, isPseudoClientId, isUnattendedClientId } from "../client-id-utils.js";
import { isDefaultConversationTitle, sessionKeyOf } from "../../../../shared/session.js";
import { isRunKind } from "../kernel/conversation/index.js";
import { piSessionIdFromFile } from "./session-rows.js";
import { conversationHasContent } from "./conversation-content.js";
import { findMostRecentSessionFileFast } from "../session-parser.js";
import { piHistoryScanPlanFor } from "../pi-session-dir.js";

export interface ElsewhereDeps {
	runtimes: ReadonlyMap<string, ClientRuntime>;
	sockets: ReadonlyMap<string, Set<FrameSender>>;
	offlineSince: ReadonlyMap<string, number>;
	hasQuestionOf?: (clientId: string, conversationId: string) => boolean;
	questionTitleOf?: (clientId: string, conversationId: string) => string | undefined;
}

export function listExternalRunning(
	deps: ElsewhereDeps,
	excludeClientId: string,
	offlineTtlMs: number,
): ElsewhereRunning[] {
	const currentRuntime = deps.runtimes.get(excludeClientId);
	const localFiles = new Set<string>();
	const localCwdTitles = new Set<string>();
	if (currentRuntime) {
		for (const conv of currentRuntime.registry.list()) {
			if (conv.meta.sessionFile) {
				try {
					localFiles.add(resolve(conv.meta.sessionFile));
				} catch {}
			} else {
				localCwdTitles.add(`${conv.meta.cwd}\0${conv.meta.title}`);
			}
		}
	}

	const dedupMap = new Map<string, ElsewhereRunning>();
	const now = Date.now();

	for (const [clientId, runtime] of deps.runtimes) {
		if (clientId === excludeClientId) continue;
		const isPseudo = isPseudoClientId(clientId);
		const offline = !isPseudo && (deps.sockets.get(clientId)?.size ?? 0) === 0;
		if (offline && offlineTtlMs <= 0) continue;
		const offlineTs = offline ? (deps.offlineSince.get(clientId) ?? 0) : 0;
		const exposeSubagents = isUnattendedClientId(clientId);

		const list = runtime.registry.list();
		const parentIds = new Set(list.filter((c) => c.meta.parentId || !isRunKind(c.meta.kind)).map((c) => c.id));
		// 与历史行使用同一会话 ID，避免定时任务等非 UUID 父项退化为持有方局部句柄。
		const idByConvId = new Map(
			list.map((c) => [
				c.id,
				piSessionIdFromFile(c.meta.sessionFile) ?? c.meta.sessionFile?.match(/([0-9a-fA-F-]{36})\.jsonl$/)?.[1] ?? c.id,
			]),
		);

		for (const conv of list) {
			const isSubagent = isRunKind(conv.meta.kind);
			const hasLinkedParent = Boolean(conv.meta.parentId && parentIds.has(conv.meta.parentId));
			// 持久化子代理 (kind="child") 在侧栏同样挂在父下；临时子代理维持原有暴露规则。
			const exposeAsSubagentRow = conv.meta.kind === "subagent" || (isSubagent && hasLinkedParent);
			const streaming = conv.phase === "running";
			if (conv.meta.kind === "subagent" && !exposeSubagents && !streaming) continue;
			if (isSubagent && !hasLinkedParent) continue;

			const hasQ = deps.hasQuestionOf ? deps.hasQuestionOf(clientId, conv.id) : false;

			if (
				!streaming &&
				!hasQ &&
				isDefaultConversationTitle(conv.meta.title) &&
				!conversationHasContent(runtime.sessions, conv)
			) {
				continue;
			}

			const activity = conv.meta.lastActiveAt || 0;
			if (offline && !streaming) {
				const latest = Math.max(offlineTs, activity);
				if (latest > 0 && now - latest >= offlineTtlMs) continue;
			}

			let normFile: string | undefined;
			if (conv.meta.sessionFile) {
				try {
					normFile = resolve(conv.meta.sessionFile);
				} catch {}
			}
			if (normFile) {
				if (localFiles.has(normFile)) continue;
			} else if (localCwdTitles.has(`${conv.meta.cwd}\0${conv.meta.title}`)) {
				continue;
			}

			const qTitle = hasQ && deps.questionTitleOf ? deps.questionTitleOf(clientId, conv.id) : undefined;
			const entry: ElsewhereRunning = {
				engine: "pi",
				...(conv.meta.channel ? { channel: conv.meta.channel } : {}),
				title: conv.meta.title,
				cwd: conv.meta.cwd,
				isStreaming: streaming,
				owner: clientId,
				convId: conv.id,
				sessionId: idByConvId.get(conv.id) ?? conv.id,
				independent: true,
				...(exposeAsSubagentRow && conv.meta.parentId
					? {
							isSubagent: true,
							parentId: conv.meta.parentId,
							parentSessionKey: sessionKeyOf("pi", idByConvId.get(conv.meta.parentId) ?? conv.meta.parentId),
						}
					: {}),
				...(normFile ? { sessionFile: normFile } : {}),
				...(isPseudo ? { pseudo: true as const } : {}),
				...(offline ? { ownerOffline: true as const } : {}),
				...(hasQ ? { hasQuestion: true as const } : {}),
				...(qTitle ? { questionTitle: qTitle } : {}),
			};

			const dedupKey = normFile ? `file:${normFile}` : `title:${conv.meta.cwd}\0${conv.meta.title}`;
			const existing = dedupMap.get(dedupKey);
			if (existing) {
				const preferNew =
					(!existing.isStreaming && entry.isStreaming) ||
					(!existing.hasQuestion && entry.hasQuestion) ||
					(Boolean(existing.ownerOffline) && !entry.ownerOffline);
				if (preferNew) {
					dedupMap.set(dedupKey, entry);
				}
				continue;
			}
			dedupMap.set(dedupKey, entry);
		}
	}

	return [...dedupMap.values()];
}

export function findSessionOwner(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	sessionFilePath: string,
	excludeClientId: string,
): { ownerId: string; conversationId: string; title: string; isStreaming: boolean; connected: boolean } | null {
	let targetNorm = "";
	try {
		targetNorm = resolve(sessionFilePath);
	} catch {
		return null;
	}
	for (const [id, runtime] of runtimes) {
		if (id === excludeClientId) continue;
		for (const conv of runtime.registry.list()) {
			if (!conv.meta.sessionFile) continue;
			try {
				if (resolve(conv.meta.sessionFile) === targetNorm) {
					const connected = (sockets.get(id)?.size ?? 0) > 0;
					const isStreaming = conv.phase === "running";
					return { ownerId: id, conversationId: conv.id, title: conv.meta.title, isStreaming, connected };
				}
			} catch {}
		}
	}
	return null;
}

export function offlineRowsTtlMs(): number {
	const raw = String(process.env.KEEL_OFFLINE_ROWS_TTL_MS ?? "")
		.trim()
		.toLowerCase();
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no") return 0;
	const v = Number(raw);
	const ms = Number.isFinite(v) && v > 0 ? v : 30 * 60_000;
	return Math.min(ms, 6 * 60 * 60_000);
}

export function armOfflineRowExpiry(
	clientId: string,
	runtime: ClientRuntime,
	offlineSince: ReadonlyMap<string, number>,
	offlineTimers: Map<string, ReturnType<typeof setTimeout>>,
	onExpire: () => void,
): void {
	const ttl = offlineRowsTtlMs();
	if (ttl <= 0) return;
	const prev = offlineTimers.get(clientId);
	if (prev) clearTimeout(prev);
	let activity = 0;
	for (const conv of runtime.registry.list()) {
		activity = Math.max(activity, conv.meta.lastActiveAt || 0);
	}
	const since = Math.max(offlineSince.get(clientId) ?? 0, activity || 0);

	const delay = Math.max(100, since + ttl - Date.now() + 50);
	const timer = setTimeout(() => {
		offlineTimers.delete(clientId);
		onExpire();
	}, delay);
	timer.unref?.();
	offlineTimers.set(clientId, timer);
}

export function clearOfflineRows(
	clientId: string,
	offlineSince: Map<string, number>,
	offlineTimers: Map<string, ReturnType<typeof setTimeout>>,
): void {
	offlineSince.delete(clientId);
	const timer = offlineTimers.get(clientId);
	if (timer) {
		clearTimeout(timer);
		offlineTimers.delete(clientId);
	}
}

export async function checkHeldSessionNotice(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	agentDir: string,
	cwd: string,
	clientId: string,
): Promise<ServerMessage | undefined> {
	if (runtimes.size === 0 || isOrphanAdoptionExcludedClientId(clientId)) return undefined;
	try {
		if (cwd.startsWith("ssh://")) return undefined;
		const sessionDir = piHistoryScanPlanFor(cwd, { agentDir }).root;
		if (!sessionDir) return undefined;
		const recentPath = await findMostRecentSessionFileFast(sessionDir, cwd);
		const recent = recentPath ? resolve(recentPath) : undefined;
		const owner = recent ? findSessionOwner(runtimes, sockets, recent, clientId) : null;
		if (!owner || (!owner.connected && !owner.isStreaming)) return undefined;
		return owner.isStreaming
			? {
					type: "notice",
					level: "info",
					text: `该项目最近的对话「${owner.title}」正在另一处运行，为你停在了新对话 —— 可在左栏直接点开它（共享视图：看实时进度、排队或接管控制），不会新开写者。`,
					textEn: `The most recent conversation ("${owner.title}") is running in another window, so you landed on a new chat instead — open it from the sidebar as a shared view (live progress, queue or take control) without creating a second writer.`,
				}
			: {
					type: "notice",
					level: "info",
					text: `该项目最近的对话「${owner.title}」在另一处开着（当前空闲），为你停在了空白新对话 —— 可在左栏直接点开它（多端共享，可直接继续聊），或从历史对话里打开。`,
					textEn: `The most recent conversation ("${owner.title}") is still open in another window (currently idle), so you landed on a blank chat instead — open it from Running chats as a shared conversation and keep chatting, or reopen it from History.`,
				};
	} catch {
		return undefined;
	}
}

export function handleClientDetach(
	clientId: string,
	runtime: ClientRuntime,
	offlineSince: Map<string, number>,
	offlineTimers: Map<string, ReturnType<typeof setTimeout>>,
	onExpire: () => void,
): boolean {
	if (clientId.startsWith("canvas:") || clientId.startsWith("canvas-") || clientId.startsWith("device-task-")) {
		return true;
	}
	if (!isPseudoClientId(clientId)) {
		offlineSince.set(clientId, Date.now());
		armOfflineRowExpiry(clientId, runtime, offlineSince, offlineTimers, onExpire);
	}
	return false;
}
