/**
 * 统一打开决策器（§2.3）：本地切 / 共享附着 / 过户三分支，只返回回执不发帧。
 */
import type { OpenSessionCommand, SessionCommandErrorCode, SessionKey } from "../../../../shared/session.js";
import type { OpenPorts, OpenSessionOutcome, ResolvedOpenTarget } from "./types.js";

export type { OpenPorts, ResolvedOpenTarget, OpenSessionOutcome } from "./types.js";

function failure(
	cmd: OpenSessionCommand,
	key: SessionKey,
	code: SessionCommandErrorCode,
	error: string,
	mode?: "local" | "shared" | "takeover",
) {
	return {
		result: {
			type: "session_command_result" as const,
			requestId: cmd.requestId,
			ok: false,
			key,
			...(mode ? { mode } : {}),
			code,
			error,
		},
	};
}

/** openShared 失败是否允许回退 openLocal：仅当目标本端可直接切，且非明确权限/能力错误。 */
function canFallbackToLocal(target: ResolvedOpenTarget, code?: SessionCommandErrorCode): boolean {
	if (code === "forbidden_channel" || code === "engine_unsupported" || code === "session_not_found") return false;
	return target.ownedHere || target.ownedByCurrentClient;
}

export function createSessionOpener(ports: OpenPorts) {
	async function runLocal(cmd: OpenSessionCommand, target: ResolvedOpenTarget, mode: "local" | "takeover") {
		await ports.closeShared();
		if (ports.isClosed()) return failure(cmd, target.key, "busy", "client_closed", mode);
		const local = await ports.openLocal(target);
		if (ports.isClosed()) return failure(cmd, target.key, "busy", "client_closed", mode);
		if (!local.ok)
			return failure(cmd, local.key ?? target.key, local.code ?? "error", local.error ?? "open_failed", mode);
		return {
			result: {
				type: "session_command_result" as const,
				requestId: cmd.requestId,
				ok: true,
				key: local.key ?? target.key,
				mode,
			},
		};
	}

	async function runShared(cmd: OpenSessionCommand, target: ResolvedOpenTarget) {
		await ports.closeShared(target.key);
		if (ports.isClosed()) return failure(cmd, target.key, "busy", "client_closed", "shared");
		const shared = await ports.openShared(target, cmd.readOnly);
		if (ports.isClosed()) return failure(cmd, target.key, "busy", "client_closed", "shared");
		if (shared.ok) {
			return {
				result: {
					type: "session_command_result" as const,
					requestId: cmd.requestId,
					ok: true,
					key: target.key,
					mode: "shared" as const,
				},
			};
		}
		if (canFallbackToLocal(target, shared.code)) {
			return runLocal(cmd, target, "local");
		}
		return failure(cmd, target.key, shared.code ?? "error", shared.error ?? "open_shared_failed", "shared");
	}

	async function runTakeover(cmd: OpenSessionCommand, target: ResolvedOpenTarget) {
		if (target.channelBound) {
			return failure(cmd, target.key, "forbidden_channel", "channel_session_cannot_takeover", "takeover");
		}
		if (target.ownedByCurrentClient) {
			return runLocal(cmd, target, "takeover");
		}
		if (target.supportsTakeover === false) {
			return failure(cmd, target.key, "engine_unsupported", "takeover_not_supported", "takeover");
		}
		const taken = await ports.takeover(target);
		if (ports.isClosed()) return failure(cmd, target.key, "busy", "client_closed", "takeover");
		if (!taken.ok) {
			return failure(cmd, target.key, taken.code ?? "error", taken.error ?? "takeover_failed", "takeover");
		}
		if (taken.alreadyOpen) {
			await ports.closeShared();
			return {
				result: {
					type: "session_command_result" as const,
					requestId: cmd.requestId,
					ok: true,
					key: target.key,
					mode: "takeover" as const,
				},
			};
		}
		return runLocal(cmd, target, "takeover");
	}

	return {
		async open(cmd: OpenSessionCommand): Promise<OpenSessionOutcome> {
			if (ports.isClosed()) return failure(cmd, cmd.key, "busy", "client_closed");
			const target = await ports.resolveTarget(cmd);
			if (!target) return failure(cmd, cmd.key, "session_not_found", "session_not_found");
			if (ports.isClosed()) return failure(cmd, target.key, "busy", "client_closed");

			const mode = cmd.mode ?? "auto";
			if (mode === "takeover") return runTakeover(cmd, target);
			if (mode === "shared") return runShared(cmd, target);

			// auto：自己持有优先本地（不被 elsewhere 误导）
			if (target.ownedByCurrentClient) {
				return runLocal(cmd, target, "local");
			}
			if (target.elsewhere) {
				if (target.supportsShared === false) {
					return failure(cmd, target.key, "engine_unsupported", "shared_not_supported", "shared");
				}
				return runShared(cmd, target);
			}
			return runLocal(cmd, target, "local");
		},
	};
}
