/**
 * 管理命令分派（§2.3）：close / delete / rename / pin / unpin / persist / detach / dismiss_finished。
 */
import type { SessionCommand, SessionCommandResult } from "../../../../shared/session.js";
import type { ManageOpOutcome, ManagePorts } from "./types.js";

export type { ManagePorts, ManageOpOutcome } from "./types.js";

function normalizeOutcome(outcome: ManageOpOutcome): {
	ok: boolean;
	code?: SessionCommandResult["code"];
	error?: string;
} {
	if (outcome === undefined) return { ok: true };
	if (outcome.ok === false) return { ok: false, code: outcome.code ?? "error", error: outcome.error ?? "op_failed" };
	return { ok: true };
}

export function createSessionManager(ports: ManagePorts) {
	return {
		async execute(cmd: SessionCommand): Promise<SessionCommandResult | null> {
			const key = ports.resolveAlias?.(cmd.key) ?? cmd.key;
			const reply = (ok: boolean, code?: SessionCommandResult["code"], error?: string): SessionCommandResult | null => {
				if (!cmd.requestId) return null;
				return {
					type: "session_command_result",
					requestId: cmd.requestId,
					ok,
					key,
					...(code ? { code } : {}),
					...(error !== undefined ? { error } : {}),
				};
			};

			if (cmd.op === "rename") {
				const name = cmd.name?.trim() ?? "";
				if (!name) return reply(false, "error", "name_required");
				if (!ports.rename) return reply(false, "engine_unsupported", cmd.op);
				const out = normalizeOutcome(await ports.rename(key, name));
				return reply(out.ok, out.code, out.error);
			}

			if (cmd.op === "pin" || cmd.op === "unpin") {
				if (!ports.pin) return reply(false, "engine_unsupported", cmd.op);
				const pinned = cmd.pinned ?? cmd.op === "pin";
				const out = normalizeOutcome(await ports.pin(key, pinned));
				return reply(out.ok, out.code, out.error);
			}

			const handler =
				cmd.op === "close"
					? ports.close
					: cmd.op === "delete"
						? ports.delete
						: cmd.op === "persist"
							? ports.persist
							: cmd.op === "detach"
								? ports.detach
								: ports.dismissFinished;
			if (!handler) return reply(false, "engine_unsupported", cmd.op);

			if (cmd.op === "dismiss_finished") {
				const out = normalizeOutcome(await (handler as ManagePorts["dismissFinished"])!(key));
				return reply(out.ok, out.code, out.error);
			}
			const out = normalizeOutcome(
				await (handler as (k: typeof key) => Promise<ManageOpOutcome> | ManageOpOutcome)(key),
			);
			return reply(out.ok, out.code, out.error);
		},
	};
}
