import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type React from "react";
import type { ToolStatus, UiMessage, UiState } from "../types";
import { isEchoMessageId } from "../optimistic-queue";
import {
	classifyQuestionAddedScroll,
	classifyScroll,
	shouldEscapeOnScroll,
	shouldFollowViewportShrink,
	shouldPinOnDomMutation,
	shouldPreloadEarlier,
	shouldScrollToBottomOnStreamChange,
} from "./scroll-classify";
import { registerTranscriptViewportSink } from "../transcript-viewport";

export const PROGRAMMATIC_SCROLL_GRACE_MS = 250;

/** How long a user-opened disclosure stops stick-to-bottom from pinning. */
export const DISCLOSURE_PIN_HOLD_MS = 900;

export const PRELOAD_EARLIER_THRESHOLD_PX = 400;

export interface UseChatScrollOptions {
	messages: UiMessage[];
	isStreaming?: boolean;
	liveOutputs?: ReadonlyMap<string, { toolName: string; text: string }> | Map<string, string>;
	toolStatuses?: ReadonlyMap<string, ToolStatus>;
	queue?: UiState["queue"];
	conversationId?: string | null;
	sessionFile?: string | null;
	questions: { id: string; text: string }[];
	jumpTarget?: unknown;
	urlJumpMessageId?: string | null;
	hasEarlier: boolean;
	loadEarlier: () => void;
	userPromptNonce?: number;
	scrollRef?: React.RefObject<HTMLDivElement | null>;
	stickRef?: React.MutableRefObject<boolean>;
	escapedRef?: React.MutableRefObject<boolean>;
	active?: boolean;
}

export interface UseChatScrollReturn {
	scrollRef: React.RefObject<HTMLDivElement | null>;
	railRef: React.RefObject<HTMLDivElement | null>;
	stickBottom: boolean;
	escapedRef: React.MutableRefObject<boolean>;
	stickRef: React.MutableRefObject<boolean>;
	scrollToBottom: () => void;
	pinToBottom: () => void;
	disengageStick: () => void;
	pauseForSelection: () => void;
	suppressAutoPin: (ms?: number) => void;
	handleWheel: (e: React.WheelEvent<HTMLDivElement>) => void;
	handleTouchStart: (e: React.TouchEvent<HTMLDivElement>) => void;
	handleTouchMove: (e: React.TouchEvent<HTMLDivElement>) => void;
	handleTouchEnd: () => void;
	handlePointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
	onScroll: () => void;
}

export function useChatScroll(opts: UseChatScrollOptions): UseChatScrollReturn {
	const {
		messages,
		isStreaming,
		liveOutputs,
		toolStatuses,
		queue,
		conversationId,
		sessionFile,
		questions,
		jumpTarget,
		urlJumpMessageId,
		hasEarlier,
		loadEarlier,
		userPromptNonce,
		active = true,
	} = opts;

	const activeRef = useRef(active);
	activeRef.current = active;
	const savedScrollTopRef = useRef(0);
	const wasActiveRef = useRef(active);

	const internalScrollRef = useRef<HTMLDivElement | null>(null);
	const scrollRef = opts.scrollRef ?? internalScrollRef;
	const railRef = useRef<HTMLDivElement | null>(null);

	const [stickBottom, setStickBottom] = useState(true);
	const internalStickRef = useRef(true);
	const stickRef = opts.stickRef ?? internalStickRef;
	const internalEscapedRef = useRef(false);
	const escapedRef = opts.escapedRef ?? internalEscapedRef;

	const prevStRef = useRef(0);
	const prevScrollHeightRef = useRef(0);
	const holdPinUntilRef = useRef(0);
	const progUntilRef = useRef(0);
	const userUpwardGestureTimeRef = useRef(0);
	const isPointerDownRef = useRef(false);
	const middleDownRef = useRef(false);
	const touchActiveRef = useRef(false);
	const lastTouchYRef = useRef(0);
	const lastTouchEndTimeRef = useRef(0);

	const scrollTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
	const clearScrollTimers = useCallback(() => {
		for (const t of scrollTimersRef.current) clearTimeout(t);
		scrollTimersRef.current = [];
	}, []);

	const pauseForSelection = useCallback(() => {
		clearScrollTimers();
		escapedRef.current = true;
		stickRef.current = false;
		setStickBottom(false);
	}, [clearScrollTimers]);

	/**
	 * A disclosure just opened/closes inside the transcript. Its extra height is
	 * user-driven, so the mutation observer must not treat it as new content and
	 * jump to the bottom; stick state stays untouched.
	 */
	const suppressAutoPin = useCallback((ms = DISCLOSURE_PIN_HOLD_MS) => {
		holdPinUntilRef.current = Math.max(holdPinUntilRef.current, Date.now() + Math.max(0, ms));
	}, []);

	const disengageStick = useCallback(() => {
		clearScrollTimers();
		userUpwardGestureTimeRef.current = Date.now();
		progUntilRef.current = 0;
		escapedRef.current = true;
		stickRef.current = false;
		setStickBottom(false);
	}, [clearScrollTimers]);

	const pinToBottom = useCallback(() => {
		const el = scrollRef.current;
		if (!el || !activeRef.current) return;
		if (escapedRef.current || !stickRef.current || Date.now() - userUpwardGestureTimeRef.current < 500) {
			return;
		}
		progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
		el.scrollTop = el.scrollHeight;
		prevStRef.current = el.scrollTop;
		savedScrollTopRef.current = el.scrollTop;
		prevScrollHeightRef.current = el.scrollHeight;
	}, [scrollRef]);

	const scrollToBottom = useCallback(() => {
		const el = scrollRef.current;
		if (!el || !activeRef.current) return;
		clearScrollTimers();
		userUpwardGestureTimeRef.current = 0;
		stickRef.current = true;
		escapedRef.current = false;
		setStickBottom(true);
		pinToBottom();
		// 只补一次布局帧；后续图片/工具块补高由 useLazyWindow 的高度入口持续贴底，
		// 不再按 120/300/600ms 多次跳滚，避免用户看到“闪几下”。
		requestAnimationFrame(() => requestAnimationFrame(pinToBottom));
	}, [pinToBottom, clearScrollTimers, scrollRef]);

	const hasEarlierRef = useRef(hasEarlier);
	hasEarlierRef.current = hasEarlier;
	const loadEarlierRef = useRef(loadEarlier);
	loadEarlierRef.current = loadEarlier;

	const maybePreloadEarlier = useCallback(
		(isMovingUp: boolean, metrics?: { scrollTop: number; scrollHeight: number; clientHeight: number }) => {
			if (!hasEarlierRef.current || !isMovingUp) return;
			const el = scrollRef.current;
			if (!el && !metrics) return;
			if (
				shouldPreloadEarlier({
					scrollTop: metrics ? metrics.scrollTop : el!.scrollTop,
					scrollHeight: metrics ? metrics.scrollHeight : el!.scrollHeight,
					clientHeight: metrics ? metrics.clientHeight : el!.clientHeight,
					hasEarlier: hasEarlierRef.current,
					isMovingUp,
				})
			) {
				loadEarlierRef.current();
			}
		},
		[scrollRef],
	);

	const handleWheel = useCallback(
		(e: React.WheelEvent<HTMLDivElement>) => {
			if (e.deltaY < 0) {
				const target = e.target instanceof Element ? e.target : null;
				const innerScroll = target?.closest<HTMLElement>(
					".toolcall-output pre, .toolcall-args pre, .codemode-code, .compaction-summary",
				);
				if (innerScroll && innerScroll.scrollHeight > innerScroll.clientHeight && innerScroll.scrollTop > 0) {
					return;
				}
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
				maybePreloadEarlier(true);
			} else if (e.deltaY > 0) {
				userUpwardGestureTimeRef.current = 0;
				const el = scrollRef.current;
				if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
					escapedRef.current = false;
					stickRef.current = true;
					setStickBottom(true);
				}
			}
		},
		[disengageStick, maybePreloadEarlier, scrollRef],
	);

	const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
		if (e.touches.length > 0) {
			touchActiveRef.current = true;
			lastTouchYRef.current = e.touches[0].clientY;
		}
	}, []);

	const handleTouchMove = useCallback(
		(e: React.TouchEvent<HTMLDivElement>) => {
			if (e.touches.length === 0) return;
			const y = e.touches[0].clientY;
			const deltaY = y - lastTouchYRef.current;
			lastTouchYRef.current = y;
			if (deltaY > 2) {
				// Finger moved down -> scrolling UP toward older messages.
				userUpwardGestureTimeRef.current = Date.now();
				if (stickRef.current || !escapedRef.current) {
					disengageStick();
				}
			} else if (deltaY < -4) {
				// Finger moved up -> scrolling DOWN toward bottom; let onScroll re-stick at nearBottom.
				userUpwardGestureTimeRef.current = 0;
			}
		},
		[disengageStick],
	);

	const handleTouchEnd = useCallback(() => {
		touchActiveRef.current = false;
		lastTouchEndTimeRef.current = Date.now();
	}, []);

	const handlePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			if (e.target instanceof Element && e.target.closest("[data-disclosure]")) suppressAutoPin();
			if (e.button === 1) {
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
				return;
			}
			if (e.button !== 0) return;
			const el = e.currentTarget;
			if (e.target === el && e.clientX >= el.getBoundingClientRect().left + el.clientWidth) {
				isPointerDownRef.current = true;
			}
		},
		[disengageStick, suppressAutoPin],
	);

	useEffect(() => {
		const onPointerUp = (e?: MouseEvent | PointerEvent) => {
			isPointerDownRef.current = false;
			if (!e || (e as MouseEvent).button === 1) middleDownRef.current = false;
		};
		const onPointerDownGlobal = (e: MouseEvent | PointerEvent) => {
			if (!activeRef.current) return;
			if (e.button === 1) {
				middleDownRef.current = true;
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
			}
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (!activeRef.current) return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
				return;
			}
			if ((e.key === "Enter" || e.key === " ") && target?.closest?.("[data-disclosure]")) {
				suppressAutoPin();
				return;
			}
			if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home") {
				disengageStick();
			} else if (e.key === "End") {
				userUpwardGestureTimeRef.current = 0;
			}
		};
		window.addEventListener("pointerup", onPointerUp);
		window.addEventListener("pointercancel", onPointerUp);
		window.addEventListener("pointerdown", onPointerDownGlobal, { capture: true });
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("pointerup", onPointerUp);
			window.removeEventListener("pointercancel", onPointerUp);
			window.removeEventListener("pointerdown", onPointerDownGlobal, { capture: true });
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [disengageStick, suppressAutoPin]);

	const onScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el || !activeRef.current) return;
		const st = el.scrollTop;
		const sh = el.scrollHeight;
		const ch = el.clientHeight;
		const dSt = st - prevStRef.current;
		const dSh = sh - prevScrollHeightRef.current;
		prevStRef.current = st;
		savedScrollTopRef.current = st;
		prevScrollHeightRef.current = sh;
		const nearBottom = sh - st - ch < 36;
		const now = Date.now();
		const programmatic = now < progUntilRef.current;

		if (middleDownRef.current && dSt < 0) {
			userUpwardGestureTimeRef.current = now;
			disengageStick();
		}

		const recentTouch = touchActiveRef.current || now - lastTouchEndTimeRef.current < 2500;
		if (!programmatic && recentTouch && dSt < 0 && dSh >= 0) {
			userUpwardGestureTimeRef.current = now;
		}

		const hasUserUpwardIntent =
			now - userUpwardGestureTimeRef.current < 800 ||
			(recentTouch && dSt < 0) ||
			(isPointerDownRef.current && dSt < 0) ||
			middleDownRef.current;

		const decision = classifyScroll({
			dSt,
			dSh,
			escaped: escapedRef.current,
			graceActive: programmatic,
			stuck: stickRef.current,
		});
		if (decision.reassert && !hasUserUpwardIntent) {
			pinToBottom();
		}
		const { shouldEscape, shouldReassert } = shouldEscapeOnScroll({
			decisionFlipEscape: decision.flipEscape,
			hasUserUpwardIntent,
			stuck: stickRef.current,
			escaped: escapedRef.current,
		});
		if (shouldEscape) {
			escapedRef.current = true;
			stickRef.current = false;
		} else if (shouldReassert) {
			pinToBottom();
		}

		if (!programmatic) {
			if (dSt < 0 && !nearBottom && dSh >= 0 && (hasUserUpwardIntent || recentTouch)) {
				escapedRef.current = true;
				stickRef.current = false;
			} else if (!hasUserUpwardIntent && nearBottom && (dSt > 0 || !escapedRef.current)) {
				stickRef.current = true;
				escapedRef.current = false;
			}
		}
		const isMovingUp = dSt < 0 || hasUserUpwardIntent;
		maybePreloadEarlier(isMovingUp, { scrollTop: st, scrollHeight: sh, clientHeight: ch });
		setStickBottom((prev) => (prev !== stickRef.current ? stickRef.current : prev));
	}, [pinToBottom, disengageStick, maybePreloadEarlier, scrollRef]);

	const wasStreamingRef = useRef(!!isStreaming);
	useEffect(() => {
		const was = wasStreamingRef.current;
		wasStreamingRef.current = !!isStreaming;
		if (
			shouldScrollToBottomOnStreamChange({
				wasStreaming: was,
				isStreaming: !!isStreaming,
				escaped: escapedRef.current,
				hasJumpTarget: Boolean(jumpTarget || urlJumpMessageId),
			})
		) {
			scrollToBottom();
			return;
		}
		if (was && !isStreaming && !escapedRef.current) {
			const snap = () => {
				if (scrollRef.current && !escapedRef.current) {
					stickRef.current = true;
					setStickBottom(true);
					pinToBottom();
				}
			};
			requestAnimationFrame(() => requestAnimationFrame(snap));
		}
	}, [isStreaming, jumpTarget, urlJumpMessageId, scrollToBottom, pinToBottom, scrollRef]);

	const lastQuestionId = questions.length > 0 ? questions[questions.length - 1].id : null;
	const prevConvKeyRef = useRef(`${conversationId ?? ""}:${sessionFile ?? ""}`);
	const prevLastQuestionIdRef = useRef<string | null>(lastQuestionId);
	useEffect(() => {
		const convKey = `${conversationId ?? ""}:${sessionFile ?? ""}`;
		const convChanged = convKey !== prevConvKeyRef.current;
		const el = scrollRef.current;
		const nearBottom = el ? el.scrollHeight - el.scrollTop - el.clientHeight < 36 : true;
		const isOptimisticEcho = Boolean(lastQuestionId && isEchoMessageId(lastQuestionId));
		const { shouldScroll } = classifyQuestionAddedScroll({
			convChanged,
			lastQuestionId,
			prevLastQuestionId: prevLastQuestionIdRef.current,
			escaped: escapedRef.current,
			nearBottom,
			hasJumpTarget: Boolean(jumpTarget || urlJumpMessageId),
		});
		prevConvKeyRef.current = convKey;
		prevLastQuestionIdRef.current = lastQuestionId;
		if (shouldScroll || isOptimisticEcho) {
			scrollToBottom();
		}
	}, [conversationId, sessionFile, lastQuestionId, jumpTarget, urlJumpMessageId, scrollToBottom]);

	const prevUserPromptNonceRef = useRef(userPromptNonce ?? 0);
	useEffect(() => {
		const nonce = userPromptNonce ?? 0;
		if (nonce > prevUserPromptNonceRef.current) {
			prevUserPromptNonceRef.current = nonce;
			scrollToBottom();
		}
	}, [userPromptNonce, scrollToBottom]);

	useLayoutEffect(() => {
		const wasActive = wasActiveRef.current;
		wasActiveRef.current = active;
		if (!active || wasActive) return;
		const el = scrollRef.current;
		if (!el) return;
		progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
		if (stickRef.current && !escapedRef.current) {
			el.scrollTop = el.scrollHeight;
		} else {
			el.scrollTop = savedScrollTopRef.current;
		}
		prevStRef.current = el.scrollTop;
		savedScrollTopRef.current = el.scrollTop;
		prevScrollHeightRef.current = el.scrollHeight;
	}, [active, scrollRef]);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el || !activeRef.current) return;
		if (stickRef.current && !escapedRef.current) {
			pinToBottom();
		}
	}, [messages, isStreaming, liveOutputs, toolStatuses, pinToBottom, scrollRef]);

	const queueSig = queue ? queue.steering.join("\u0000") + "\u0001" + queue.followUp.join("\u0000") : "";
	const queueTotal = queue ? queue.steering.length + queue.followUp.length : 0;
	const prevQueueTotalRef = useRef(queueTotal);
	useLayoutEffect(() => {
		const added = queueTotal > prevQueueTotalRef.current;
		prevQueueTotalRef.current = queueTotal;
		if (added) {
			scrollToBottom();
			return;
		}
		const el = scrollRef.current;
		if (el && stickRef.current && !escapedRef.current) {
			pinToBottom();
		}
	}, [queueSig, queueTotal, scrollToBottom, pinToBottom, scrollRef]);

	/**
	 * 输入框量过身高之后的**唯一处理口**（登记到 `transcript-viewport`，
	 * 输入框只知道自己的几何，不知道用户在不在看历史）。
	 * 只贴底时重新贴底：这一下同时抹平「量身高时 `height:auto` 瞬时塌缩」把 `scrollTop` 夹掉的那几像素；
	 * 不贴底一律原地不动——那正是用户正在读的地方。
	 */
	const followComposerResize = useCallback(() => {
		if (!shouldFollowViewportShrink({ stuck: stickRef.current, escaped: escapedRef.current })) return;
		pinToBottom();
	}, [pinToBottom]);

	useEffect(() => {
		if (!active) return;
		return registerTranscriptViewportSink(followComposerResize);
	}, [active, followComposerResize]);

	useEffect(() => {
		const el = scrollRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		let prevH = el.clientHeight;
		const ro = new ResizeObserver(() => {
			if (!activeRef.current) return;
			const h = el.clientHeight;
			const grew = h - prevH;
			prevH = h;
			if (grew > 0) {
				el.scrollTop = Math.min(el.scrollTop, el.scrollHeight - el.clientHeight);
			} else if (grew < 0 && stickRef.current && !escapedRef.current) {
				pinToBottom();
			}
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, [pinToBottom, scrollRef]);

	useEffect(() => {
		const el = scrollRef.current;
		if (!el || typeof MutationObserver === "undefined") return;
		let queued = false;
		const mo = new MutationObserver(() => {
			if (!activeRef.current || queued) return;
			queued = true;
			requestAnimationFrame(() => {
				queued = false;
				const el2 = scrollRef.current;
				if (!el2 || !activeRef.current) return;
				if (
					shouldPinOnDomMutation({
						now: Date.now(),
						holdUntil: holdPinUntilRef.current,
						stuck: stickRef.current,
						escaped: escapedRef.current,
					})
				) {
					pinToBottom();
					setStickBottom(true);
				}
			});
		});
		mo.observe(el, { childList: true, subtree: true });
		return () => mo.disconnect();
	}, [pinToBottom, scrollRef]);

	useEffect(() => {
		const rail = railRef.current;
		const el = scrollRef.current;
		if (!rail || !el) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const list = rail.querySelector<HTMLElement>(".qn-list");
			if (list && list.contains(e.target as Node) && list.scrollHeight > list.clientHeight) {
				list.scrollTop += e.deltaY;
				return;
			}
			if (e.deltaY < 0) {
				disengageStick();
			} else if (e.deltaY > 0) {
				userUpwardGestureTimeRef.current = 0;
				if (el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
					escapedRef.current = false;
					stickRef.current = true;
					setStickBottom(true);
				}
			}
			el.scrollTop += e.deltaY;
		};
		rail.addEventListener("wheel", onWheel, { passive: false });
		return () => rail.removeEventListener("wheel", onWheel);
	}, [disengageStick, scrollRef]);

	useEffect(() => () => clearScrollTimers(), [clearScrollTimers]);

	return {
		scrollRef,
		railRef,
		stickBottom,
		escapedRef,
		stickRef,
		scrollToBottom,
		pinToBottom,
		disengageStick,
		pauseForSelection,
		suppressAutoPin,
		handleWheel,
		handleTouchStart,
		handleTouchMove,
		handleTouchEnd,
		handlePointerDown,
		onScroll,
	};
}
