import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	useReversePagination,
	shouldKeepAnchorOnTimeout,
} from "../../web/src/features/messages/list/use-reverse-pagination.js";
// @ts-expect-error vite css
import "../../web/src/styles.css";
import { MessageList } from "../../web/src/components/MessageList.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { useLazyWindow } from "../../web/src/features/messages/list/use-lazy-window.js";
import type { UiMessage, UiState } from "../../web/src/types.js";
import { makeAssistantMessage, makeUiState, makeUserMessage } from "./golden-snapshots.js";

const TOTAL = 160;

function makeLongHistory(): UiMessage[] {
	const out: UiMessage[] = [];
	for (let i = 0; i < TOTAL; i++) {
		if (i === 0) {
			out.push({
				id: "m0-old-compaction-summary",
				role: "compactionSummary",
				content: [{ type: "text", text: "OLD_COMPACTION_SUMMARY" }],
				timestamp: 1_699_999_900_000,
			} as unknown as UiMessage);
			continue;
		}
		const isLongAnswer = i === 68 || i === 70;
		const text = isLongAnswer
			? Array.from({ length: 220 }, (_, l) => `第 ${l + 1} 行详细说明：这一段用来制造很长的正文高度。`).join("\n\n")
			: `第 ${i} 条正文行 L1-L5 `.repeat(10);
		out.push(
			i % 2 === 1
				? makeUserMessage(`u-${i}`, `问题 ${i}：${text}`, 1_700_000_000_000 + i * 1000)
				: makeAssistantMessage(`a-${i}`, [{ type: "text", text }], {
						timestamp: 1_700_000_000_000 + i * 1000,
					}),
		);
	}
	return out;
}

const history = makeLongHistory();

function winState(start: number): UiState {
	return makeUiState({
		messages: history.slice(start),
		historyStart: start,
		historyTotal: TOTAL,
		historyGeneration: "gen-1306",
	});
}

function shell(state: UiState, reversePagination: boolean) {
	return createElement(
		"div",
		{ className: "app-shell", style: { height: "100vh", display: "flex", flexDirection: "column" } },
		createElement(
			LanguageProvider,
			null,
			createElement(TemplateProvider, {
				currentModelId: null,
				children: createElement(MessageList, {
					state,
					liveOutputs: new Map(),
					toolStatuses: new Map(),
					active: true,
					reversePagination,
				}),
			}),
		),
	);
}

const transcriptEl = () => document.querySelector("[data-chat-transcript]") as HTMLElement | null;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function frames(n = 4) {
	for (let i = 0; i < n; i++) await new Promise<void>((r) => requestAnimationFrame(() => r()));
}
function wheelUp(el: HTMLElement, deltaY: number) {
	el.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
	el.scrollTop = Math.max(0, el.scrollTop + deltaY);
}

function markerOffset(el: HTMLElement, marker: string): { top: number; text: string } | null {
	const cTop = el.getBoundingClientRect().top;
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	let node = walker.nextNode();
	while (node) {
		if (node.textContent?.includes(marker)) {
			const range = document.createRange();
			range.selectNodeContents(node);
			for (const r of range.getClientRects()) {
				if (r.bottom > cTop + 2 && r.top < cTop + el.clientHeight - 2) {
					return { top: Math.round(r.top - cTop), text: (node.textContent ?? "").slice(0, 40) };
				}
			}
		}
		node = walker.nextNode();
	}
	return null;
}

describe("#1306 真机浏览器：回看长回复不跳动（三条独立路径）", () => {
	afterEach(() => {
		resetAppGlobals();
		setAppSend(null);
	});

	it("路径1（桌面滚轮）：慢分页 >3 秒迟到返回，原文行额外位移 ≤ 16px", async () => {
		await page.viewport(1280, 800);
		setAppGlobals({ ready: true });
		let start = TOTAL - 80;
		const handle = await render(shell(winState(start), true));
		await wait(600);
		await frames(6);
		const el = transcriptEl()!;
		expect(el.textContent).toContain("第 159 条正文");

		setAppSend((msg) => {
			const rec = msg as { type?: string; count?: number; all?: boolean };
			if (rec.type !== "load_earlier_messages") return true;
			const next = rec.all ? 0 : Math.max(1, start - (rec.count ?? 30));
			setTimeout(() => {
				start = next;
				void handle.rerender(shell(winState(start), true));
			}, 3400);
			return true;
		});

		wheelUp(el, -600);
		await frames(4);
		wheelUp(el, -150);
		el.scrollTop = 600;
		await wait(200);
		const userMoved = markerOffset(el, "问题 ");
		expect(userMoved).not.toBeNull();
		const userKey = userMoved!.text.split("：")[0] + "：";

		await wait(3400 + 800);
		await frames(12);
		const after = markerOffset(el, userKey);
		expect(after, "迟到历史合并后原阅读行仍在视口内").not.toBeNull();
		const delta = Math.abs(after!.top - userMoved!.top);
		expect(delta, `userMoved=${JSON.stringify(userMoved)} after=${JSON.stringify(after)}`).toBeLessThanOrEqual(16);
	}, 30_000);

	it("路径2（旧摘要）：补历史页首条带旧压缩摘要时，绝不自动 scrollIntoView 跳到摘要开头", async () => {
		await page.viewport(390, 844);
		setAppGlobals({ ready: true });
		setAppSend((msg) => {
			const rec = msg as { type?: string };
			if (rec.type !== "load_earlier_messages") return true;
			setTimeout(() => void handle.rerender(shell(winState(0), false)), 350);
			return true;
		});
		const handle = await render(shell(winState(40), false));
		const el = transcriptEl()!;
		expect(el.textContent).toContain("问题 157");
		wheelUp(el, -500);
		el.scrollTop = 1800;
		await frames(8);
		const beforeTop = el.scrollTop;
		expect(beforeTop).toBe(1800);

		wheelUp(el, -100);
		await wait(1200);
		await frames(12);
		expect(el.textContent).toContain("上下文已压缩");
		expect(el.scrollTop, `旧摘要插入前 scrollTop=${beforeTop}，插入后=${el.scrollTop}`).toBeGreaterThan(800);
	}, 30_000);

	it("路径3（桌面虚拟化）：真 useLazyWindow 上方占位块展开成真实长正文（底边越过 root.top）后下方锚点原地不动", async () => {
		await page.viewport(1280, 800);
		setAppGlobals({ ready: true });
		setAppSend(() => true);

		const items: UiMessage[] = [];
		for (let i = 0; i < 120; i++) {
			items.push(
				i % 2 === 1
					? makeUserMessage(`u-${i}`, `Q-${i}`)
					: makeAssistantMessage(`a-${i}`, [{ type: "text", text: `A-${i}` }], {
							timestamp: 1_700_000_000_000 + i * 1000,
						}),
			);
		}
		const TARGET_ID = "u-60";

		function TargetAwareRow(props: {
			id: string;
			show: boolean;
			isTarget: boolean;
			baseH: number;
			height: number;
			attachEl: (el: HTMLDivElement | null) => void;
			onMeasured: (id: string, h: number, applied: number) => void;
		}) {
			const innerRef = useRef<HTMLDivElement | null>(null);
			useLayoutEffect(() => {
				if (!props.show) return;
				const el = innerRef.current;
				if (!el) return;
				const h = props.isTarget ? props.height : el.offsetHeight;
				if (h > 0) props.onMeasured(props.id, h, props.baseH);
			}, [props.show]);
			if (!props.show) {
				return createElement("div", {
					ref: props.attachEl,
					"data-lazy-id": props.id,
					className: "msg-lazy-ph",
					style: { height: props.baseH },
				});
			}
			const contentH = props.isTarget ? props.height : props.baseH;
			return createElement(
				"div",
				{ ref: props.attachEl, "data-lazy-id": props.id, "data-lazy-shown": "1", style: { height: contentH } },
				createElement("div", { ref: innerRef, style: { height: "100%" } }, `row ${props.id}`),
			);
		}

		function Harness({ expand }: { expand: boolean }) {
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const lw = useLazyWindow({
				scrollRef,
				convKey: "conv-1306-lazy",
				previewHandoff: false,
				messages: items,
				stateMessages: items,
				clusteredItems: [],
				clusterOptions: {} as any,
				keepRecentCount: 10,
				reversePagination: false,
				searchOpen: false,
				quietActive: false,
				expanded: new Set<string>(),
				active: true,
			});
			return createElement(
				"div",
				{ style: { height: "800px", display: "flex", flexDirection: "column" } },
				createElement(
					"div",
					{
						ref: (node: HTMLDivElement | null) => {
							(scrollRef as { current: HTMLDivElement | null }).current = node;
						},
						"data-chat-transcript": "1",
						style: { height: "800px", overflowY: "auto", overflowAnchor: "none" },
					},
					items.map((m) => {
						const isTarget = m.id === TARGET_ID;
						const isHiddenByHook = !expand && lw.effectiveHidden.has(m.id);
						const show = isTarget ? expand : !isHiddenByHook;
						return createElement(TargetAwareRow, {
							key: m.id,
							id: m.id,
							show,
							isTarget,
							baseH: 40,
							height: 1800,
							attachEl: lw.attachEl,
							onMeasured: lw.storeHeight,
						});
					}),
				),
			);
		}

		const handle = await render(createElement(Harness, { expand: false }));
		const el = transcriptEl()!;
		el.scrollTop = 60 * 40 + 100; // 占位顶部在 root.top 上方 100px，底边在上方 60px（完全在上方）
		await frames(8);
		const cTop = el.getBoundingClientRect().top;
		const findAnchor = () => {
			for (const n of el.querySelectorAll<HTMLElement>("[data-lazy-id]")) {
				const r = n.getBoundingClientRect();
				if (r.bottom > cTop + 4) return { id: n.dataset.lazyId ?? "", top: Math.round(r.top - cTop) };
			}
			return null;
		};
		const before = findAnchor()!;
		expect(before.id).not.toBe("");

		await handle.rerender(createElement(Harness, { expand: true }));
		await frames(12);

		const after = el.querySelector<HTMLElement>(`[data-lazy-id="${before.id}"]`);
		expect(after, "原阅读锚点仍在 DOM 中").not.toBeNull();
		const afterTop = Math.round(after!.getBoundingClientRect().top - cTop);
		const delta = Math.abs(afterTop - before.top);
		expect(delta, `before=${JSON.stringify(before)} afterTop=${afterTop}`).toBeLessThanOrEqual(16);
	}, 20_000);

	it("路径1b（>3s 定时器边界真测）：真实 useReversePagination 超时后锚点不丢，迟到页仍补偿", async () => {
		await page.viewport(1280, 800);
		// 直接驱动 useReversePagination（可控 messages prop，不让 hook 立即本地扩窗）
		const all = makeLongHistory();
		const loaded = all.slice(80); // 80 条消息
		let triggerLoad!: () => void;
		let deliverLate!: (firstId?: string) => void;

		function HookHost({ extra }: { extra: UiMessage[] }) {
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const msgs = [...extra, ...loaded];
			// reversePagination=false 时 hook 不本地扩 visibleCount（visibleCount 固定 initial），正好纯测迟到回包补偿！
			const rp = useReversePagination({
				state: makeUiState({ messages: msgs, conversationId: "c-1306-late", historyStart: 60, historyTotal: TOTAL }),
				scrollRef,
				messages: msgs,
				preview: false,
				readOnly: false,
				reversePagination: false,
				flowStream: false,
				keepRecentCount: 10,
				exportOpen: false,
				searchOpen: false,
			} as any);
			useEffect(() => {
				triggerLoad = () => rp.loadEarlier(20);
			});
			return createElement(
				"div",
				{ style: { height: "800px" } },
				createElement(
					"div",
					{
						ref: scrollRef,
						"data-chat-transcript": "1",
						style: { height: "800px", overflowY: "auto", overflowAnchor: "none" },
					},
					msgs.map((m) =>
						createElement("div", { key: m.id, "data-lazy-id": m.id, style: { height: 120 } }, "msg " + m.id),
					),
				),
			);
		}
		void deliverLate;
		const all0 = makeLongHistory();
		let lateExtra: UiMessage[] = [];
		setAppSend((msg) => {
			if ((msg as { type?: string }).type !== "load_earlier_messages") return true;
			setTimeout(() => {
				lateExtra = all0.slice(60, 80);
				void handle.rerender(createElement(HookHost, { extra: lateExtra }));
			}, 3400);
			return true;
		});
		const handle = await render(createElement(HookHost, { extra: lateExtra }));
		const el = transcriptEl()!;
		el.scrollTop = 1200;
		await frames(6);

		const findTop = () => {
			const cTop = el.getBoundingClientRect().top;
			for (const n of el.querySelectorAll<HTMLElement>("[data-lazy-id]")) {
				const r = n.getBoundingClientRect();
				if (r.bottom > cTop + 2) return { id: n.dataset.lazyId, top: r.top - cTop };
			}
			return null;
		};
		expect(shouldKeepAnchorOnTimeout()).toBe(true); // 回退旧实现（超时清锚点）立即红
		triggerLoad();
		await frames(4);
		// 跨过 3s 超时点
		await wait(3400);
		const beforeLate = findTop()!;
		expect(beforeLate).not.toBeNull();

		// 等 3.4s 的迟到回包自动送达并合并（总计 3400ms 超时后再过 ~800ms 交付）
		await wait(900);
		await frames(10);
		const afterLate = findTop()!;
		// 补偿生效：scrollTop 增加了 ~2400，原顶部行仍钉在原屏幕位置（偏差 ≤ 4px）
		expect(afterLate.id).toBe(beforeLate.id);
		expect(
			Math.abs(afterLate.top - beforeLate.top),
			`before=${JSON.stringify(beforeLate)} after=${JSON.stringify(afterLate)}`,
		).toBeLessThanOrEqual(4);
	}, 20_000);
});
