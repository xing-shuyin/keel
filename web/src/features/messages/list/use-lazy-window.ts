import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
	applyVisibilityDelta,
	contentFingerprint,
	pickAlways,
	visibilityDecision,
	type HeightEntry,
} from "../../../lazy-window";
import type { QuietItem } from "../../../quiet-fold";
import type { UiMessage } from "../../../types";
import { clusterMessages, singleItemId, type ClusterOptions, type MessageClusterItem } from "./message-clustering";

const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_FP: ReadonlyMap<string, number> = new Map();

/**
 * 初始/换会话时的隐藏集合：按**渲染单元**算（超长消息切出来的片各自是一条）。
 * 这里与 observer 路径同一口径：簇按「任一成员常驻」算常驻，切出来的片按所属消息算。
 */
function hiddenOf(
	items: readonly MessageClusterItem[],
	always: ReadonlySet<string>,
	mounted?: ReadonlySet<string> | null,
): Set<string> {
	const out = new Set<string>();
	for (const it of items) {
		const id = it.type === "tool_cluster" ? it.id : singleItemId(it);
		const pinned = it.type === "tool_cluster" ? it.messages.some((m) => always.has(m.id)) : always.has(it.message.id);
		if (pinned || mounted?.has(id)) continue;
		out.add(id);
	}
	return out;
}

export const VIRTUAL_MIN = 30;
export const LAZY_MOUNT_MARGIN = 1200;
export const LAZY_UNMOUNT_MARGIN = 2400;

export interface UseLazyWindowParams {
	scrollRef: RefObject<HTMLDivElement | null>;
	convKey: string;
	previewHandoff: boolean;
	messages: readonly UiMessage[];
	stateMessages: readonly UiMessage[];
	clusteredItems: readonly QuietItem[];
	clusterOptions: ClusterOptions;
	keepRecentCount: number;
	reversePagination: boolean;
	searchOpen: boolean;
	quietActive: boolean;
	expanded: ReadonlySet<string>;
	active?: boolean;
	/** 触屏/窄屏关闭视口虚拟化：原生惯性滚动期间不卸载/回填占位，避免跳动与重影（#1176）。 */
	virtualDisabled?: boolean;
	/** 滚动锚点被别处接管时置真（分页 prepend 的 settle 环）：那期间补偿归它。 */
	suspendRef?: RefObject<boolean>;
	/** 用户当前是否贴底；图片/工具块补高时持续贴底，不靠延时跳滚。 */
	stickRef?: RefObject<boolean>;
	escapedRef?: RefObject<boolean>;
}

/**
 * 视口懒挂载 + 布局高度单一权威。
 *
 * 不变量（与 `../../../lazy-window.ts` 配套，详见 docs/archive/streaming-stability.md）：
 * 1. `heightMetaRef` 是**布局高度唯一真值**；占位高度只经 `getPlaceholderHeight` 取。
 * 2. 显隐判定只走 `visibilityDecision`；IntersectionObserver 只提供「几何变了」事件。
 * 3. 高度变化只在 `applyHeight` 一处补偿 `scrollTop`，且只补偿视口上方的项——
 *    这条让「挂载 → 布局移动 → 出带 → 卸载」不再自激（#1117 的持续闪屏）。
 *    `suspendRef` 为真时交给分页 settle 环，避免两个补偿者叠加。
 */
export function useLazyWindow({
	scrollRef,
	convKey,
	previewHandoff,
	messages,
	stateMessages,
	clusteredItems,
	clusterOptions,
	keepRecentCount,
	reversePagination,
	searchOpen,
	quietActive,
	expanded,
	active = true,
	virtualDisabled = false,
	suspendRef,
	stickRef,
	escapedRef,
}: UseLazyWindowParams) {
	const activeRef = useRef(active);
	activeRef.current = active;

	// 常驻预算按视口派生（原来是 1600px 魔数：单条巨型消息一条就吃穿它）。
	const alwaysBudget = Math.max(2 * (scrollRef.current?.clientHeight || 800), keepRecentCount * 120);

	const [hidden, setHidden] = useState<Set<string>>(() => {
		if (virtualDisabled || reversePagination || stateMessages.length <= VIRTUAL_MIN) return new Set();
		return hiddenOf(clusterMessages(stateMessages, clusterOptions), pickAlways(stateMessages, new Map(), alwaysBudget));
	});

	const heightsRef = useRef(new Map<string, number>());
	/** 本次刚挂上的单元：它们的第一笔高度要按「刚被占位换掉的高度」补偿，而不是上一次实测。 */
	const freshRef = useRef(new Set<string>());
	const heightMetaRef = useRef(new Map<string, HeightEntry>());
	const elsRef = useRef(new Map<string, HTMLDivElement>());

	const virtualOn =
		!virtualDisabled && !reversePagination && stateMessages.length > VIRTUAL_MIN && !searchOpen && !quietActive;
	const virtualOnRef = useRef(virtualOn);
	virtualOnRef.current = virtualOn;

	const baseAlways = useMemo(
		() => (virtualOn ? pickAlways(messages, heightsRef.current, alwaysBudget) : EMPTY_ID_SET),
		[virtualOn, messages, keepRecentCount, alwaysBudget],
	);
	const alwaysSet = useMemo(() => {
		const set = new Set(baseAlways);
		for (const it of clusteredItems) {
			if (it.type === "tool_cluster") {
				if (it.messages.some((m) => baseAlways.has(m.id))) set.add(it.id);
			} else if (it.type === "single" && it.range && baseAlways.has(it.message.id)) {
				set.add(singleItemId(it));
			}
		}
		return set;
	}, [baseAlways, clusteredItems]);
	const alwaysRef = useRef(alwaysSet);
	alwaysRef.current = alwaysSet;

	const fingerprints = useMemo(() => {
		if (!virtualOn) return EMPTY_FP;
		const m = new Map<string, number>();
		for (const msg of stateMessages) m.set(msg.id, contentFingerprint(msg));
		for (const it of clusteredItems) {
			if (it.type === "tool_cluster") {
				let sum = 0;
				for (const msg of it.messages) sum += m.get(msg.id) ?? 0;
				m.set(it.id, sum);
			} else if (it.type === "single" && it.range) {
				m.set(
					singleItemId(it),
					contentFingerprint({ content: it.message.content.slice(it.range.start, it.range.end) }),
				);
			}
		}
		return m;
	}, [virtualOn, stateMessages, clusteredItems]);

	const fpRef = useRef(fingerprints);
	fpRef.current = fingerprints;

	const hiddenRef = useRef(hidden);
	let effectiveHidden = hidden;
	const prevLazyConvKeyRef = useRef(convKey);
	if (prevLazyConvKeyRef.current !== convKey || previewHandoff) {
		prevLazyConvKeyRef.current = convKey;
		const items = clusterMessages(stateMessages, clusterOptions);
		const keep = new Set(items.map((it) => (it.type === "tool_cluster" ? it.id : singleItemId(it))));
		for (const id of elsRef.current.keys()) {
			if (!keep.has(id)) elsRef.current.delete(id);
		}
		if (!virtualDisabled && !reversePagination && stateMessages.length > VIRTUAL_MIN) {
			const newAlways = pickAlways(stateMessages, heightsRef.current, alwaysBudget);
			const mountedNow = previewHandoff ? new Set(elsRef.current.keys()) : null;
			const nextHidden = hiddenOf(items, newAlways, mountedNow);
			effectiveHidden = nextHidden;
			setHidden(nextHidden);
			hiddenRef.current = nextHidden;
		} else if (hidden.size > 0) {
			const empty = new Set<string>();
			effectiveHidden = empty;
			setHidden(empty);
			hiddenRef.current = empty;
		}
	}
	hiddenRef.current = effectiveHidden;

	/** 项顶边（`display: contents` 的簇没有自己的盒子，取第一个子元素）。 */
	const boxTopOf = useCallback((el: HTMLElement): number | null => {
		const rects = el.getClientRects();
		if (rects.length > 0) return rects[0]!.top;
		const first = el.firstElementChild;
		return first ? first.getBoundingClientRect().top : null;
	}, []);

	const shiftScroll = useCallback(
		(delta: number) => {
			const root = scrollRef.current;
			if (!root || delta === 0) return;
			if (suspendRef?.current) return;
			root.scrollTop += delta;
		},
		[scrollRef, suspendRef],
	);

	/**
	 * 高度写入的**唯一**入口：算基准 → 落盘新高度 → 补偿差值。
	 *
	 * 基准只能是「DOM 上一次真实占的高度」：刚挂上的单元是占位高度（`applied`），
	 * 之后是这个单元上一次的实测值。两者混用会让每次重测都多补一次（流式时每帧补）。
	 */
	const applyHeight = useCallback(
		(id: string, h: number, applied: number) => {
			if (!(h > 0)) return;
			const fp = fpRef.current.get(id) ?? -1;
			// 首测的基准是「刚才占位实际占的高度」（applied），之后再变才是「上一次实测」。
			const base = freshRef.current.delete(id) ? applied : (heightsRef.current.get(id) ?? applied);
			const el = elsRef.current.get(id);
			const root = scrollRef.current;
			const top = el ? boxTopOf(el) : null;
			const aboveAnchor =
				el !== undefined &&
				el.dataset.lazyShown === "1" &&
				top !== null &&
				root !== null &&
				top + h <= root.getBoundingClientRect().top + 1;
			heightMetaRef.current.set(id, { h, len: fp });
			heightsRef.current.set(id, h);
			const keepBottom = root !== null && stickRef?.current === true && escapedRef?.current === false;
			if (aboveAnchor || keepBottom) shiftScroll(h - base);
		},
		[boxTopOf, shiftScroll, scrollRef, stickRef, escapedRef],
	);

	const mountObserverRef = useRef<IntersectionObserver | null>(null);
	const unmountObserverRef = useRef<IntersectionObserver | null>(null);
	const resizeObserverRef = useRef<ResizeObserver | null>(null);

	/** 判定一次「这一项现在该显还是该隐」——observer 只提供事件，规则在纯函数里。 */
	const decideAt = useCallback(
		(el: HTMLElement) => {
			const id = el.dataset.lazyId ?? "";
			const root = scrollRef.current;
			if (!id || !root) return null;
			const r = root.getBoundingClientRect();
			const box = el.getBoundingClientRect();
			return visibilityDecision({
				box,
				mounted: !hiddenRef.current.has(id),
				always: alwaysRef.current.has(id),
				mountViewport: { top: r.top - LAZY_MOUNT_MARGIN, bottom: r.bottom + LAZY_MOUNT_MARGIN },
				unmountViewport: { top: r.top - LAZY_UNMOUNT_MARGIN, bottom: r.bottom + LAZY_UNMOUNT_MARGIN },
			});
		},
		[scrollRef],
	);

	useEffect(() => {
		if (!virtualOn) {
			setHidden((prev) => (prev.size ? new Set<string>() : prev));
			return;
		}
		const root = scrollRef.current;
		if (!root || typeof IntersectionObserver === "undefined") return;

		const mountObs = new IntersectionObserver(
			(entries) => {
				if (!virtualOnRef.current || !activeRef.current) return;
				const show: string[] = [];
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					const el = entry.target as HTMLElement;
					const id = el.dataset.lazyId;
					if (id && decideAt(el) === "enter") show.push(id);
				}
				if (show.length > 0) setHidden((prev) => applyVisibilityDelta(prev, show, []));
			},
			{ root, rootMargin: `${LAZY_MOUNT_MARGIN}px 0px ${LAZY_MOUNT_MARGIN}px 0px`, threshold: 0 },
		);

		const unmountObs = new IntersectionObserver(
			(entries) => {
				if (!virtualOnRef.current || !activeRef.current) return;
				const hide: string[] = [];
				for (const entry of entries) {
					if (entry.isIntersecting) continue;
					const el = entry.target as HTMLElement;
					const id = el.dataset.lazyId;
					if (id && decideAt(el) === "leave") hide.push(id);
				}
				if (hide.length > 0) setHidden((prev) => applyVisibilityDelta(prev, [], hide));
			},
			{ root, rootMargin: `${LAZY_UNMOUNT_MARGIN}px 0px ${LAZY_UNMOUNT_MARGIN}px 0px`, threshold: 0 },
		);

		mountObserverRef.current = mountObs;
		unmountObserverRef.current = unmountObs;
		for (const el of elsRef.current.values()) {
			mountObs.observe(el);
			unmountObs.observe(el);
		}

		return () => {
			mountObs.disconnect();
			unmountObs.disconnect();
			mountObserverRef.current = null;
			unmountObserverRef.current = null;
		};
	}, [virtualOn, scrollRef, convKey, decideAt]);

	/**
	 * 已挂载项的**内容**变高（图片/公式/流式尾巴/工具输出）也走同一个补偿口：
	 * 只认 `data-lazy-shown`，占位元素的尺寸永远不会被记成实测高度。
	 */
	useEffect(() => {
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver((entries) => {
			if (!activeRef.current) return;
			for (const entry of entries) {
				const el = entry.target as HTMLElement;
				if (el.dataset.lazyShown !== "1") continue;
				const id = el.dataset.lazyId ?? "";
				if (!id) continue;
				const box = entry.borderBoxSize?.[0];
				const h = box ? box.blockSize : el.offsetHeight;
				if (h > 0) applyHeight(id, h, heightsRef.current.get(id) ?? h);
			}
		});
		resizeObserverRef.current = ro;
		for (const el of elsRef.current.values()) ro.observe(el);
		return () => {
			ro.disconnect();
			resizeObserverRef.current = null;
		};
	}, [applyHeight]);

	const attachEl = useCallback((el: HTMLDivElement | null) => {
		if (!el) return;
		const id = el.dataset.lazyId ?? "";
		if (!id) return;
		const prev = elsRef.current.get(id);
		if (prev === el) return;
		if (prev) {
			mountObserverRef.current?.unobserve(prev);
			unmountObserverRef.current?.unobserve(prev);
			resizeObserverRef.current?.unobserve(prev);
		}
		elsRef.current.set(id, el);
		freshRef.current.add(id);
		mountObserverRef.current?.observe(el);
		unmountObserverRef.current?.observe(el);
		resizeObserverRef.current?.observe(el);
	}, []);

	useEffect(() => {
		const ids = new Set<string>(stateMessages.map((m) => m.id));
		for (const it of clusteredItems) {
			if (it.type === "tool_cluster") ids.add(it.id);
			else if (it.type === "single") ids.add(singleItemId(it));
			else ids.add(it.id);
		}
		for (const [id, el] of elsRef.current) {
			if (ids.has(id)) continue;
			mountObserverRef.current?.unobserve(el);
			unmountObserverRef.current?.unobserve(el);
			resizeObserverRef.current?.unobserve(el);
			elsRef.current.delete(id);
			heightsRef.current.delete(id);
			heightMetaRef.current.delete(id);
		}
		setHidden((prev) => {
			let changed = false;
			const next = new Set<string>();
			for (const id of prev) {
				if (ids.has(id)) next.add(id);
				else changed = true;
			}
			return changed ? next : prev;
		});
	}, [stateMessages, clusteredItems, expanded]);

	return {
		virtualOn,
		effectiveHidden,
		alwaysSet,
		fingerprints,
		heightsRef,
		heightMetaRef,
		elsRef,
		attachEl,
		storeHeight: applyHeight,
	};
}
