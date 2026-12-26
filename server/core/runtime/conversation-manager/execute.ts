/**
 * 统一会话命令的宿主执行桥：把纯决策器（`createSessionOpener` / `createSessionManager`）接到单个引擎的
 * `DispatchSession` 与 `EngineService` 上。只依赖窄接口，由 `multi-engine.ts` 选好目标引擎后调用。
 */
import type {
	OpenSessionCommand,
	SessionCommand,
	SessionCommandErrorCode,
	SessionCommandResult,
	SessionKey,
} from "../../../../shared/session.js";
import { sessionKeyOf } from "../../../../shared/session.js";
import type { ServerMessage } from "../../../../shared/protocol.js";
import type { DispatchSession, EngineService } from "../engine-service.js";
import type { SessionDirectory } from "../../../session-directory.js";
import { AliasIndex } from "./keys.js";
import { createSessionManager } from "./manage.js";
import { createSessionOpener, type ResolvedOpenTarget } from "./open.js";

export interface ConversationBridgePorts {
	/** 目标引擎池：pi 或 universal（由 MultiEngineBroker 选定）。 */
	engineId: string;
	clientId: string;
	cs: DispatchSession;
	service: EngineService;
	send(message: ServerMessage): void;
	sessionDirectory?: SessionDirectory;
	/** 查询当前跨端运行（别处持有）列表。 */
	listExternalRunning(): readonly {
		convId: string;
		sessionId?: string;
		sessionFile?: string;
		owner: string;
		ownerClientId?: string;
	}[];
	/** 按 sessionId 精确查找转录文件路径。 */
	findSessionFileById(sessionId: string): string | undefined;
	/** 常驻注册表按 id/句柄查驻留会话 meta（无则 undefined）。 */
	findLocalSession(key: SessionKey): { convId?: string; sessionFile?: string; cwd?: string } | undefined;
}

export function createConversationBridge(ports: ConversationBridgePorts) {
	const aliasIndex = new AliasIndex();

	const findExternal = (key: SessionKey) =>
		ports.listExternalRunning().find((w) => {
			const wKey = sessionKeyOf(key.engine, w.sessionId ?? w.convId);
			return w.sessionId === key.id || wKey.id === key.id || w.convId === key.id;
		});

	const resolveLocalKey = (key: SessionKey): { convId?: string; sessionFile?: string; cwd?: string } => {
		const canonical = aliasIndex.resolve({ key }) ?? key;
		const known = ports.findLocalSession(canonical);
		if (known) return known;
		if (ports.engineId !== "pi") return { convId: canonical.id };
		const running = ports.sessionDirectory?.findRunningConversation(canonical.id);
		if (running) {
			// pi 的行账 id 就是 session id，不是驻留句柄；只取转录路径。
			const sessionFile = running.conv.sessionFile ?? ports.findLocalSession(canonical)?.sessionFile;
			if (sessionFile) {
				aliasIndex.register(canonical, [running.conv.id, sessionFile].filter(Boolean) as string[]);
				return { sessionFile };
			}
		}
		const fromFile = ports.findSessionFileById(canonical.id);
		return fromFile ? { sessionFile: fromFile } : {};
	};

	const openLocalTarget = async (
		target: ResolvedOpenTarget,
	): Promise<{ ok: boolean; code?: SessionCommandErrorCode; error?: string; key: SessionKey }> => {
		const resolved = resolveLocalKey(target.key);
		if (resolved.convId) {
			try {
				await ports.cs.switchConversation(resolved.convId);
				return { ok: true, key: target.key };
			} catch {
				// 句柄已失效则继续按文件/会话 id 重开
			}
		}
		if (ports.engineId !== "pi") {
			const path = resolved.sessionFile || resolved.convId || target.key.id;
			await ports.cs.switchSession(path);
			return { ok: true, key: target.key };
		}
		// pi：按转录文件开（switchConversation 对未驻留会话是静默 no-op，不能当作打开成功）。
		const path = resolved.sessionFile || ports.findSessionFileById(target.key.id);
		if (!path) return { ok: false, code: "session_not_found", error: "会话不存在或已删除", key: target.key };
		try {
			await ports.cs.switchSession(path, target.key.id);
			return { ok: true, key: target.key };
		} catch (err) {
			return {
				ok: false,
				code: "session_not_found",
				error: err instanceof Error ? err.message : String(err),
				key: target.key,
			};
		}
	};

	const buildTarget = (
		key: SessionKey,
		local: { convId?: string; sessionFile?: string; cwd?: string },
		ext?: { owner: string; convId: string },
	): ResolvedOpenTarget => {
		const ownedByOther = Boolean(ext && ext.owner !== ports.clientId);
		return {
			key,
			...(local.convId ? { conversationId: local.convId } : {}),
			...(local.sessionFile ? { sessionFile: local.sessionFile } : {}),
			...(local.cwd ? { cwd: local.cwd } : {}),
			ownedHere: Boolean(local.convId || local.sessionFile) && !ownedByOther,
			ownedByCurrentClient: Boolean(local.convId) && !ownedByOther,
			...(ownedByOther && ext
				? {
						elsewhere: { owner: ext.owner, conversationId: ext.convId },
						supportsShared: !ext.owner.startsWith("plugin:"),
						supportsTakeover: true,
					}
				: {}),
		};
	};

	const opener = createSessionOpener({
		resolveTarget: async (cmd) => {
			const key = aliasIndex.resolve({ key: cmd.key }) ?? cmd.key;
			if (cmd.hint?.address) aliasIndex.register(key, [cmd.hint.address]);
			if (cmd.hint?.conversationId) aliasIndex.register(key, [cmd.hint.conversationId]);
			const ext = findExternal(key);
			const local = resolveLocalKey(key);
			if (cmd.hint?.owner && cmd.hint.owner !== ports.clientId) {
				return buildTarget(key, local, {
					owner: cmd.hint.owner,
					convId: ext && ext.owner === cmd.hint.owner ? ext.convId : cmd.hint.conversationId || local.convId || key.id,
				});
			}
			if (!ext && !local.convId && !local.sessionFile) return undefined;
			return buildTarget(key, local, ext ? { owner: ext.owner, convId: ext.convId } : undefined);
		},
		closeShared: () => {
			ports.service.closeSharedConversation?.(ports.clientId);
		},
		openLocal: openLocalTarget,
		openShared: async (target, readOnly) => {
			if (!ports.service.openSharedConversation) {
				return { ok: false, code: "engine_unsupported", error: "当前引擎不支持共享视图" };
			}
			const ext = target.elsewhere ?? findExternal(target.key);
			const ownerId = ext ? ext.owner : undefined;
			const fallbackExt = findExternal(target.key);
			const ownerConvId =
				target.conversationId ||
				(target.elsewhere ? target.elsewhere.conversationId : undefined) ||
				resolveLocalKey(target.key).convId ||
				fallbackExt?.convId ||
				target.key.id;
			if (!ownerId || ownerId === ports.clientId) {
				return openLocalTarget(target);
			}
			ports.service.closeSharedConversation?.(ports.clientId);
			const ok = await ports.service.openSharedConversation(
				ports.clientId,
				ownerId,
				ownerConvId,
				(msg: ServerMessage) => ports.send(msg),
				{ readOnly: readOnly === true },
			);
			return ok ? { ok: true, conversationId: ownerConvId } : { ok: false, code: "error", error: "无法附着到共享会话" };
		},
		takeover: async (target) => {
			if (ports.engineId !== "pi") {
				return { ok: false, code: "engine_unsupported", error: "该引擎不支持过户" };
			}
			if (!ports.service.takeOverConversation) {
				return { ok: false, code: "engine_unsupported", error: "不支持过户" };
			}
			const ext = target.elsewhere ?? findExternal(target.key);
			const ownerId = ext ? ext.owner : undefined;
			if (!ownerId) return { ok: true, alreadyOpen: true };
			const fallbackExt = findExternal(target.key);
			const ownerConvId =
				target.conversationId ||
				(target.elsewhere ? target.elsewhere.conversationId : undefined) ||
				resolveLocalKey(target.key).convId ||
				fallbackExt?.convId ||
				target.key.id;
			const ok = await ports.service.takeOverConversation(ports.clientId, ownerId, ownerConvId);
			if (!ok) return { ok: false, code: "error", error: "过户失败" };
			// takeOverConversation 成功后宿主已把会话切到本端；不再重复 openLocal（避免二次 resume 打断）。
			return { ok: true, alreadyOpen: true };
		},
		isClosed: () => false,
	});

	const manager = createSessionManager({
		resolveAlias: (key) => aliasIndex.resolve({ key }) ?? key,
		close: (key) => {
			const local = resolveLocalKey(key);
			// pi 的会话行 id 是 session id；没有驻留句柄时传转录路径，由 dismissConversation 按 sessionFile 解析。
			const target = local.convId || local.sessionFile || key.id;
			return Promise.resolve(ports.cs.dismissConversation(target, true, false));
		},
		delete: async (key) => {
			if (ports.engineId === "pi") {
				const local = resolveLocalKey(key);
				const file = local.sessionFile || ports.findSessionFileById(key.id);
				if (!file) throw new Error("会话文件不存在");
				await ports.cs.deleteSession(file);
				return;
			}
			await ports.cs.dismissConversation(resolveLocalKey(key).convId || key.id, true, true);
		},
		rename: async (key, name) => {
			const trimmed = name.trim();
			if (ports.engineId === "pi") {
				const local = resolveLocalKey(key);
				const file = local.sessionFile || ports.findSessionFileById(key.id);
				if (file && ports.cs.renameSession) {
					await ports.cs.renameSession(file, trimmed);
					return;
				}
			}
			await Promise.resolve(ports.cs.renameConversation?.(resolveLocalKey(key).convId || key.id, trimmed));
		},
		pin: async (key, pinned) => {
			const value = pinned ?? true;
			const local = resolveLocalKey(key);
			if (ports.engineId !== "pi") {
				if (ports.cs.setConversationPinned) {
					await ports.cs.setConversationPinned(local.convId || key.id, value);
					return;
				}
			}
			const file = local.sessionFile || ports.findSessionFileById(key.id);
			if (file) {
				await ports.cs.pinSession?.(file, value);
				return;
			}
			await ports.cs.pinSession?.(local.convId || key.id, value);
		},
		persist: async (key) => {
			await ports.cs.persistConversation?.(resolveLocalKey(key).convId || key.id);
		},
		detach: async (key) => {
			await ports.cs.detachSubagent?.({ id: resolveLocalKey(key).convId || key.id });
		},
		dismissFinished: async (key) => {
			await ports.cs.dismissFinishedSubagents(key ? resolveLocalKey(key).convId || key.id : undefined);
		},
	});

	return {
		aliasIndex,
		async open(cmd: OpenSessionCommand): Promise<SessionCommandResult> {
			return (await opener.open(cmd)).result;
		},
		async manage(cmd: SessionCommand): Promise<SessionCommandResult | null> {
			return manager.execute(cmd);
		},
	};
}
