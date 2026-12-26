import { useLayoutEffect, useRef, type RefObject } from "react";

/** 历史会话提升为运行中对话时，执行 FLIP 位移动画以保持视觉连续性。 */
export function useScrollFlip(projectScrollRef: RefObject<HTMLDivElement | null>, ready = true) {
	const sessionPositionsRef = useRef<Map<string, { top: number; isRunning: boolean }>>(new Map());
	const hydratedRef = useRef(false);
	const scrollTopRef = useRef(0);

	useLayoutEffect(() => {
		const container = projectScrollRef.current;
		if (!container) return;
		const onScroll = () => {
			scrollTopRef.current = container.scrollTop;
		};
		const rememberScrollBeforeAction = () => {
			scrollTopRef.current = container.scrollTop;
		};
		container.addEventListener("scroll", onScroll, { passive: true });
		container.addEventListener("click", rememberScrollBeforeAction, true);
		return () => {
			container.removeEventListener("scroll", onScroll);
			container.removeEventListener("click", rememberScrollBeforeAction, true);
		};
	});

	// 无依赖数组是故意的：这就是 FLIP 的「每帧量一次基线」。
	useLayoutEffect(() => {
		const container = projectScrollRef.current;
		if (!container) return;
		const preserveScroll = ready && hydratedRef.current;
		const previousScrollTop = scrollTopRef.current;

		const rows = container.querySelectorAll<HTMLElement>(".lp-row[data-session-key]");
		const currentPositions = new Map<string, { top: number; isRunning: boolean; el: HTMLElement }>();
		const prevPositions = sessionPositionsRef.current;
		// 坐标系必须是**容器内容坐标**：用视口坐标时，侧栏一旦滚一下，滚动量就会混进 deltaY
		// （行被错误平移 / 提升动画从错的位置开始）。
		const containerBox = container.getBoundingClientRect();
		const originTop = containerBox.top - container.scrollTop;

		rows.forEach((row) => {
			const key = row.getAttribute("data-session-key");
			if (!key) return;
			// 行类型由行自己声明的 `data-row-kind` 决定，不再用 DOM 祖先（`.lp-history-collapsible`）
			// 反推：那是布局实现，拿它当数据判据会让「行归属」多出第三个真相。
			const isRunning = row.getAttribute("data-row-kind") === "conversation";
			currentPositions.set(key, { top: row.getBoundingClientRect().top - originTop, isRunning, el: row });
		});

		// 首屏未就绪或刚从缓存水合到服务端首帧时跳过 FLIP，只记录基线位置
		if (!ready || !hydratedRef.current) {
			if (ready) hydratedRef.current = true;
			const nextMap = new Map<string, { top: number; isRunning: boolean }>();
			for (const [key, val] of currentPositions.entries()) {
				nextMap.set(key, { top: val.top, isRunning: val.isRunning });
			}
			sessionPositionsRef.current = nextMap;
			scrollTopRef.current = container.scrollTop;
			return;
		}

		let promotedKey: string | null = null;
		let promotedDeltaY = 0;

		for (const [key, curr] of currentPositions.entries()) {
			const prev = prevPositions.get(key);
			if (prev && !prev.isRunning && curr.isRunning) {
				const deltaY = prev.top - curr.top;
				if (deltaY > 4) {
					promotedKey = key;
					promotedDeltaY = deltaY;
					break;
				}
			}
		}

		if (promotedKey) {
			const target = currentPositions.get(promotedKey);
			if (target) {
				const el = target.el;
				el.style.transform = `translateY(${promotedDeltaY}px)`;
				el.style.transition = "none";
				el.style.zIndex = "10";
				el.style.willChange = "transform";
				el.classList.add("session-row-promoting");

				void el.offsetHeight;

				requestAnimationFrame(() => {
					el.style.transition = "transform 0.38s cubic-bezier(0.16, 1, 0.3, 1)";
					el.style.transform = "translateY(0)";

					const onEnd = () => {
						el.style.transform = "";
						el.style.transition = "";
						el.style.zIndex = "";
						el.style.willChange = "";
						el.classList.remove("session-row-promoting");
						el.removeEventListener("transitionend", onEnd);
					};
					el.addEventListener("transitionend", onEnd, { once: true });
					setTimeout(onEnd, 420);
				});
			}

			for (const [key, curr] of currentPositions.entries()) {
				if (key === promotedKey) continue;
				const prev = prevPositions.get(key);
				if (prev && !prev.isRunning && !curr.isRunning) {
					const deltaY = prev.top - curr.top;
					if (deltaY > 4 && deltaY < 80) {
						const el = curr.el;
						el.style.transform = `translateY(${deltaY}px)`;
						el.style.transition = "none";
						void el.offsetHeight;
						requestAnimationFrame(() => {
							el.style.transition = "transform 0.32s cubic-bezier(0.16, 1, 0.3, 1)";
							el.style.transform = "translateY(0)";
							const onEnd = () => {
								el.style.transform = "";
								el.style.transition = "";
							};
							el.addEventListener("transitionend", onEnd, { once: true });
							setTimeout(onEnd, 360);
						});
					}
				} else if (prev && prev.isRunning && curr.isRunning) {
					const deltaY = prev.top - curr.top;
					if (Math.abs(deltaY) > 4 && Math.abs(deltaY) < 120) {
						const el = curr.el;
						el.style.transform = `translateY(${deltaY}px)`;
						el.style.transition = "none";
						void el.offsetHeight;
						requestAnimationFrame(() => {
							el.style.transition = "transform 0.32s cubic-bezier(0.16, 1, 0.3, 1)";
							el.style.transform = "translateY(0)";
							const onEnd = () => {
								el.style.transform = "";
								el.style.transition = "";
							};
							el.addEventListener("transitionend", onEnd, { once: true });
							setTimeout(onEnd, 360);
						});
					}
				}
			}
		}

		if (preserveScroll) container.scrollTop = previousScrollTop;
		scrollTopRef.current = container.scrollTop;

		const nextMap = new Map<string, { top: number; isRunning: boolean }>();
		for (const [key, val] of currentPositions.entries()) {
			nextMap.set(key, { top: val.top, isRunning: val.isRunning });
		}
		sessionPositionsRef.current = nextMap;
	});
}
