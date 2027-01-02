/**
 * 会话回收站的「运行时运维」契约（#1297）。
 *
 * 插件宿主（`host.sessions.trash.*`）与 wire 路径（`trashSession` / `restoreSession` /
 * `purgeTrashedSession`）必须共用同一套副作用：会话目录守卫、运行中拒绝、清除 holder /
 * pin / 转录健康索引、变更推送。这些副作用只有客户端运行时手里有（registry、transport、
 * isAllowedPath、refreshSessions…），所以运行时把它做成一个对象交给插件管理器聚合。
 *
 * 单个客户端运行时实现这一份；`PluginManager.sessionTrashOps` 跨所有在线运行时聚合。
 */
export interface SessionTrashOpsPort {
	/** 会话目录守卫：与 wire 路径同一个谓词（`isAllowedPath`）。 */
	allows(path: string): boolean;
	/** 本运行时是否持有该会话（用于选出该由谁执行 purge）。 */
	holds(path: string): boolean;
	/** 该会话在本运行时是否正在运行（含后台执行与运行中的子代理）。 */
	isRunning(path: string): boolean;
	/** 与 wire `trashSession` 等价的移入回收站。 */
	trash(
		path: string,
		opts?: { title?: string; cwd?: string; provenance?: string },
	): Promise<{ ok: boolean; error?: string }>;
	/** 与 wire `restoreSession` 等价的恢复。 */
	restore(path: string): Promise<{ ok: boolean }>;
	/** 与 wire `purgeTrashedSession` 等价的彻底删除（含 holder 驱逐 / 切换 / pin / health 清理）。 */
	purge(path: string): Promise<{ ok: boolean; error?: string }>;
}

/** 插件管理器聚合后的回收站运维面（跨在线运行时）。 */
export interface PluginSessionTrashOps {
	allows(path: string): boolean;
	isRunning(path: string): boolean;
	purge(path: string): Promise<void>;
	trash?(
		path: string,
		opts?: { title?: string; cwd?: string; provenance?: string },
	): Promise<{ ok: boolean; error?: string }>;
	restore?(path: string): Promise<{ ok: boolean }>;
	onChanged(): void;
}
