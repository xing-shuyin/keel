import type { SessionTrashOpsPort } from "../contracts/session-trash.js";

/**
 * 把同一个引擎下多个客户端运行时的回收站运维面聚合成一份（#1297）。
 *
 * 插件发起的回收站操作是**全局**的，而 pi 引擎里每个客户端运行时各有一份 registry / transport：
 * 只挑一份会看不到别的客户端正在跑的对话，purge 也驱逐不到真正持有该会话的那个运行时。
 * 所以：守卫与「是否在跑」取并集，写操作交给持有该会话的那一份。
 */
export function aggregateSessionTrashPorts(ports: readonly SessionTrashOpsPort[]): SessionTrashOpsPort | undefined {
	if (ports.length === 0) return undefined;
	if (ports.length === 1) return ports[0];
	const pick = (path: string): SessionTrashOpsPort => ports.find((p) => p.holds(path)) ?? ports[0]!;
	return {
		allows: (path) => ports.some((p) => p.allows(path)),
		holds: (path) => ports.some((p) => p.holds(path)),
		isRunning: (path) => ports.some((p) => p.isRunning(path)),
		trash: (path, opts) => pick(path).trash(path, opts),
		restore: (path) => pick(path).restore(path),
		purge: (path) => pick(path).purge(path),
	};
}
