import type { ServerMessage } from "../shared/protocol.js";
import type { PluginSessionTrashOps, SessionTrashOpsPort } from "./core/runtime/contracts/session-trash.js";
import { listTrashedSessions } from "./core/runtime/app/session-trash-ops.js";
import { canDeleteSessionPath } from "./core/runtime/domains/sessions/index.js";

/**
 * 把多个在线客户端运行时的回收站运维面（`SessionTrashOpsPort`）聚合成插件管理器要的那一份
 * （#1297）。插件操作是全局的，所以：
 *
 * - `allows`：任一运行时认这条路径就算合法（通常都来自同一个 `agentDir`）；
 * - `isRunning`：任一运行时判定在跑就拒绝；
 * - `trash` / `restore` / `purge`：优先交给**持有该会话**的运行时（holder 驱逐、客户端切换、
 *   pin/health 清理只在那份 registry 里生效），没有持有者就交给第一个可用运行时；
 * - `onChanged`：把 `trashed_sessions` 广播给所有已连接客户端，并让每个引擎刷新会话行。
 *
 * **适用范围**：`sessions.trash` 面向「文件型会话」（pi 引擎写在 agent 会话目录里的 `.jsonl`）。
 * ACP 引擎（Codex / Claude / …）的对话由各自 CLI 自己的会话库持有，不在这个回收站里，
 * 因此它们不提供端口——此时守卫走 `fallbackAllows`（与 wire 路径同一个 `isInsideSessionsDir`
 * 谓词），`isRunning` 恒为 false（没有 pi 运行时持有该会话）。
 */
export interface PluginSessionTrashOpsDeps {
	ports: () => SessionTrashOpsPort[];
	dataDir: () => string | undefined;
	deliverAll: (msg: ServerMessage) => void;
	refreshAll: () => void;
	/**
	 * 没有任何运行时端口时的守卫兜底（#1297）。默认只认 `PI_CODING_AGENT_SESSION_DIR`——
	 * 那是旧行为，默认部署下恒为 false，插件永远回收不了。真实部署里传
	 * `(p) => isInsideSessionsDir(agentDir, p)`，与 wire 路径同一个谓词（只读 ACP 引擎、
	 * 没有 pi 运行时的部署也能正常回收）。
	 */
	fallbackAllows?: (path: string) => boolean;
}

export function createPluginSessionTrashOps(deps: PluginSessionTrashOpsDeps): PluginSessionTrashOps {
	const pick = (path: string): SessionTrashOpsPort | undefined => {
		const ports = deps.ports();
		return ports.find((p) => p.holds(path)) ?? ports[0];
	};
	return {
		allows: (path: string) => {
			const ports = deps.ports();
			if (ports.length > 0) return ports.some((p) => p.allows(path));
			if (deps.fallbackAllows) return deps.fallbackAllows(path);
			return canDeleteSessionPath(path);
		},
		isRunning: (path: string) => deps.ports().some((p) => p.isRunning(path)),
		trash: async (path, opts) => {
			const port = pick(path);
			if (!port) return { ok: false, error: "no-runtime" };
			return await port.trash(path, opts);
		},
		restore: async (path) => {
			const port = pick(path);
			if (!port) return { ok: false };
			return await port.restore(path);
		},
		purge: async (path) => {
			const port = pick(path);
			if (!port) throw new Error("no-runtime");
			const res = await port.purge(path);
			if (!res.ok) throw new Error(res.error ?? "purge failed");
		},
		onChanged: () => {
			void listTrashedSessions(deps.dataDir())
				.then((items) => deps.deliverAll({ type: "trashed_sessions", items }))
				.catch(() => {});
			try {
				deps.refreshAll();
			} catch {}
		},
	};
}
