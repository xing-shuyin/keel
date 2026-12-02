import { useEffect, useState } from "react";
import { getDesktopPlatform, getDesktopWindowBridge, isDesktopShell } from "../desktop";
import { useT } from "../i18n";

export function WindowControls() {
	const t = useT();
	const [isMaximized, setIsMaximized] = useState(false);
	const [alwaysOnTop, setAlwaysOnTop] = useState(false);
	const [mounted, setMounted] = useState(() => typeof window !== "undefined");
	const [browserMode, setBrowserMode] = useState<string | null>(null);

	useEffect(() => {
		setMounted(true);
		const bridge = getDesktopWindowBridge();
		if (!bridge) return;

		void bridge.isMaximized().then(setIsMaximized);
		// 壳比前端旧时这两个方法不存在（壳与前端的更新节奏相互独立）：
		// 探测不到就不亮这颗按钮，也不要让整个界面跟着抛错。
		if (bridge.isAlwaysOnTop) void bridge.isAlwaysOnTop().then(setAlwaysOnTop);

		const cleanup = bridge.onMaximizedChange((max) => {
			setIsMaximized(max);
		});
		return () => cleanup();
	}, []);

	useEffect(() => {
		const b = (
			window as unknown as {
				piDesktop?: {
					browser?: {
						getState?: () => Promise<unknown>;
						onState?: (cb: (s: unknown) => void) => () => void;
					};
				};
			}
		).piDesktop?.browser;
		if (!b) return;
		void b.getState?.().then((s) => {
			if (s && typeof s === "object" && "mode" in s && typeof s.mode === "string") {
				setBrowserMode(s.mode);
			}
		});
		const unsub = b.onState?.((s) => {
			if (s && typeof s === "object" && "mode" in s && typeof s.mode === "string") {
				setBrowserMode(s.mode);
			}
		});
		return () => unsub?.();
	}, []);

	if (!mounted || !isDesktopShell() || browserMode === "split") return null;
	const platform = getDesktopPlatform();
	if (platform === "darwin") return null;

	const bridge = getDesktopWindowBridge();
	if (!bridge) return null;
	// 能力探测而不是版本判断：老壳没有置顶 IPC，就只是少一颗按钮，界面照常可用。
	const pinSupported = typeof bridge.toggleAlwaysOnTop === "function" && typeof bridge.isAlwaysOnTop === "function";

	return (
		<div className="window-controls" aria-label={t("windowControls")}>
			{pinSupported && (
				<button
					type="button"
					className={`win-ctrl-btn win-ctrl-pin${alwaysOnTop ? " is-on" : ""}`}
					onClick={() =>
						void bridge.toggleAlwaysOnTop?.().then((pinned) => {
							setAlwaysOnTop(pinned);
						})
					}
					title={alwaysOnTop ? t("windowUnpin") : t("windowPin")}
					aria-label={alwaysOnTop ? t("windowUnpin") : t("windowPin")}
					aria-pressed={alwaysOnTop}
				>
					<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
						<path
							d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
							stroke="currentColor"
							strokeWidth="2.5"
							strokeLinejoin="round"
							fill={alwaysOnTop ? "currentColor" : "none"}
						/>
						<path d="M12 17v5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
					</svg>
				</button>
			)}
			<button
				type="button"
				className="win-ctrl-btn"
				onClick={() => void bridge.minimize()}
				title={t("windowMinimize")}
				aria-label={t("windowMinimize")}
			>
				<svg width="11" height="11" viewBox="0 0 11 11" fill="none">
					<path d="M1.5 5.5H9.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
				</svg>
			</button>
			<button
				type="button"
				className="win-ctrl-btn"
				onClick={() => void bridge.toggleMaximize()}
				title={isMaximized ? t("windowRestore") : t("windowMaximize")}
				aria-label={isMaximized ? t("windowRestore") : t("windowMaximize")}
			>
				{isMaximized ? (
					<svg width="11" height="11" viewBox="0 0 11 11" fill="none">
						<path
							d="M3 3V1.5C3 1.22 3.22 1 3.5 1H9.5C9.78 1 10 1.22 10 1.5V7.5C10 7.78 9.78 8 9.5 8H8"
							stroke="currentColor"
							strokeWidth="1.1"
						/>
						<rect x="1" y="3" width="7" height="7" rx="0.5" stroke="currentColor" strokeWidth="1.1" />
					</svg>
				) : (
					<svg width="11" height="11" viewBox="0 0 11 11" fill="none">
						<rect x="1.5" y="1.5" width="8" height="8" rx="0.5" stroke="currentColor" strokeWidth="1.1" />
					</svg>
				)}
			</button>
			<button
				type="button"
				className="win-ctrl-btn win-ctrl-close"
				onClick={() => void bridge.close()}
				title={t("close")}
				aria-label={t("close")}
			>
				<svg width="11" height="11" viewBox="0 0 11 11" fill="none">
					<path d="M2 2L9 9M9 2L2 9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
				</svg>
			</button>
		</div>
	);
}
