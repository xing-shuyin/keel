/**
 * `session.reload()` 会丢掉会话级的 settings 覆盖：SDK 的 reload() 先 settingsManager.reload()
 * 从磁盘重建设置，内存里 applyOverrides 注入的 compaction.reserveTokens（软上限折算，见
 * applyCompactionOverrides）随之消失——不重放就静默回落到默认 reserve（1M 窗口 400k 软上限 →
 * 触发线从 400k 退回 ~90 万）。/reload、编辑重问、回滚、插件 reloadSession 全都走
 * session.reload()：在会话打开处包一层，reload 完成后调一次 `reapply`（幂等，只包一次）。
 */
export function wrapSessionReloadCompactionOverride(session: unknown, reapply: () => void): void {
	try {
		const target = session as {
			reload?: (this: unknown, ...args: unknown[]) => unknown;
			__keelCompactionReloadWrap?: boolean;
		};
		if (!target || typeof target.reload !== "function" || target.__keelCompactionReloadWrap) return;
		const original = target.reload;
		target.reload = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
			try {
				return await original.apply(this, args);
			} finally {
				try {
					reapply();
				} catch {}
			}
		};
		target.__keelCompactionReloadWrap = true;
	} catch {}
}
