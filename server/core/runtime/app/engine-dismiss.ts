import { isPseudoClientId } from "../client-id-utils.js";
import { normalizePathKey } from "../projects-schema.js";

import type { ServerMessage } from "../../../../shared/protocol.js";
import type { ClientRuntime } from "./client-runtime.js";

export interface DismissDeps {
	runtimes: Map<string, ClientRuntime>;
	sockets: Map<string, Set<unknown>>;
	deliverTo(clientId: string, msg: ServerMessage): void;
	cleanupOfflineRuntime(ownerId: string, ownerRuntime: ClientRuntime): void;
	notifyExternalRunning(ownerId: string): void;
}

/** 入参可能是驻留句柄 id，也可能是会话行带来的转录文件路径 / 会话 id；统一解析成驻留句柄。 */
function resolveResidentHandle(rt: ClientRuntime, rawId: string): string | undefined {
	if (rt.registry.has(rawId)) return rawId;
	const want = normalizePathKey(rawId);
	const hit =
		(typeof rt.registry.bySessionFile === "function" ? rt.registry.bySessionFile(rawId) : undefined) ??
		rt.registry.list().find((c) => c.meta.sessionFile && normalizePathKey(c.meta.sessionFile) === want);
	return hit ? (hit.id as string) : undefined;
}

export async function executeDismissConversation(
	deps: DismissDeps,
	clientId: string,
	msg: { id: string; withFinishedSubagents?: boolean; force?: boolean; owner?: string },
): Promise<boolean> {
	const requester = deps.runtimes.get(clientId);
	const requesterHandle = requester ? resolveResidentHandle(requester, msg.id) : undefined;
	if (requester && requesterHandle) {
		await requester.handlers().dismissConversation(requesterHandle, msg.withFinishedSubagents);
		return true;
	}
	let ownerId: string | undefined;
	let ownerRuntime: ClientRuntime | undefined;
	let resolvedId: string | undefined;
	if (msg.owner) {
		const candidate = deps.runtimes.get(msg.owner);
		const h = candidate ? resolveResidentHandle(candidate, msg.id) : undefined;
		if (candidate && h) {
			ownerId = msg.owner;
			ownerRuntime = candidate;
			resolvedId = h;
		}
	}
	if (!ownerRuntime) {
		for (const [cid, rt] of deps.runtimes) {
			const h = resolveResidentHandle(rt, msg.id);
			if (h) {
				ownerId = cid;
				ownerRuntime = rt;
				resolvedId = h;
				break;
			}
		}
	}
	if (!ownerId || !ownerRuntime || !resolvedId) {
		deps.deliverTo(clientId, {
			type: "notice",
			level: "warning",
			text: "该对话不存在或已关闭",
			textEn: "This conversation does not exist or is already closed",
		});
		return false;
	}
	const isOffline = !isPseudoClientId(ownerId) && (deps.sockets.get(ownerId)?.size ?? 0) === 0;
	if (isOffline && ownerRuntime.registry.list().length <= 1) {
		deps.cleanupOfflineRuntime(ownerId, ownerRuntime);
	} else {
		await ownerRuntime.handlers().dismissConversation(resolvedId, msg.withFinishedSubagents);
	}
	deps.notifyExternalRunning(ownerId);
	return true;
}
