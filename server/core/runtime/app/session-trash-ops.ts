import { resolve } from "node:path";
import type { ServerMessage, TrashedSessionItem } from "../../../../shared/protocol.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { isRunKind } from "../kernel/conversation/index.js";
import { canDeleteSessionPath } from "../domains/sessions/index.js";
import { readCwdFromSessionHeader } from "../session-search.js";
import { normalizePathKey } from "../projects-schema.js";
import { getSessionTrash } from "../session-trash.js";
import { deleteSession, type DeleteSessionDeps } from "./session-delete.js";

function samefile(a: string, b: string): boolean {
	return normalizePathKey(a) === normalizePathKey(b);
}

export function isRunningSessionHolder(
	deps: Pick<DeleteSessionDeps, "registry" | "isBackgroundActive">,
	conv: Conversation,
): boolean {
	return (
		conv.phase === "running" ||
		Boolean(deps.isBackgroundActive?.(conv)) ||
		deps.registry
			.list()
			.some((sub) => isRunKind(sub.meta.kind) && sub.meta.parentId === conv.id && sub.phase === "running")
	);
}

export async function listTrashedSessions(dataDir: string | undefined): Promise<TrashedSessionItem[]> {
	if (!dataDir) return [];
	const store = getSessionTrash(dataDir);
	await store.ready();
	return store.list().map((rec) => ({
		path: rec.sessionFile,
		title: rec.title || rec.sessionFile.split(/[\\/]/).pop() || rec.sessionFile,
		cwd: rec.cwd || "",
		trashedAt: rec.trashedAt,
		...(rec.provenance ? { provenance: rec.provenance } : {}),
	}));
}

export async function pushTrashedSessions(
	transport: () => DeleteSessionDeps["transport"] extends () => infer T ? T : never,
	dataDir: string | undefined,
): Promise<void> {
	const t = transport();
	if (t.isClosed()) return;
	const items = await listTrashedSessions(dataDir);
	t.send({ type: "trashed_sessions", items });
}

export async function trashSession(
	deps: Omit<DeleteSessionDeps, "switchSessionTo"> & { dataDir?: string },
	path: string,
	opts?: { title?: string; cwd?: string; provenance?: string; silent?: boolean },
): Promise<{ ok: boolean; error?: string }> {
	const notice = (message: ServerMessage): void => {
		if (!opts?.silent && !deps.transport().isClosed()) deps.transport().send(message);
	};

	if (!canDeleteSessionPath(path, deps.isAllowedPath)) {
		notice({
			type: "notice",
			level: "error",
			text: "只能将会话目录中的对话移入回收站",
			textEn: "Only transcripts inside the session directory can be moved to trash",
		});
		return { ok: false, error: "not-allowed" };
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
	const targetCwd = opts?.cwd ?? holder?.meta.cwd ?? (await readCwdFromSessionHeader(abs)) ?? undefined;

	if (holder && isRunningSessionHolder(deps, holder)) {
		notice({
			type: "notice",
			level: "warning",
			text: "该对话正在运行中，请先停止后再移入回收站",
			textEn: "This conversation is still running — stop it before moving to trash",
		});
		await deps.refreshSessions(targetCwd);
		return { ok: false, error: "running" };
	}

	if (!deps.dataDir) {
		return { ok: false, error: "no-data-dir" };
	}

	const store = getSessionTrash(deps.dataDir);
	await store.trash({
		sessionFile: abs,
		...(opts?.title || holder?.meta.title ? { title: opts?.title || holder?.meta.title } : {}),
		...(targetCwd ? { cwd: targetCwd } : {}),
		...(opts?.provenance ? { provenance: opts.provenance } : {}),
	});

	await deps.refreshSessions(targetCwd);
	await pushTrashedSessions(deps.transport, deps.dataDir);
	return { ok: true };
}

export async function restoreSession(
	deps: Pick<DeleteSessionDeps, "transport" | "refreshSessions"> & { dataDir?: string },
	path: string,
): Promise<{ ok: boolean }> {
	if (!deps.dataDir) return { ok: false };
	const store = getSessionTrash(deps.dataDir);
	await store.ready();
	const rec = store.get(path);
	const restored = await store.restore(path);
	const targetCwd = rec?.cwd ?? (await readCwdFromSessionHeader(path).catch(() => undefined)) ?? undefined;
	await deps.refreshSessions(targetCwd);
	await pushTrashedSessions(deps.transport, deps.dataDir);
	return { ok: restored };
}

export async function purgeTrashedSession(deps: DeleteSessionDeps, path: string): Promise<void> {
	await deleteSession(deps, path);
	if (deps.dataDir) {
		await getSessionTrash(deps.dataDir).clear(path);
		await pushTrashedSessions(deps.transport, deps.dataDir);
	}
}
