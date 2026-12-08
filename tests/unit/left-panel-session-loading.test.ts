/** @vitest-environment jsdom */
import { act, createElement, StrictMode, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppGlobals } from "../../web/src/app-globals.js";
import { LeftPanel } from "../../web/src/components/LeftPanel.js";
import { LanguageProvider } from "../../web/src/i18n.js";

let root: Root;
let container: HTMLDivElement;
let props: ComponentProps<typeof LeftPanel>;
let connected: boolean;
const panelSend = vi.fn((_msg: { type: string; path?: string }) => connected);
const historyRequests = () =>
	panelSend.mock.calls.filter(([msg]) => msg.type === "list_sessions" && msg.path === "/archive");
/** 活动项目（`/current`）也走同一条请求路径（#1132），给它一帧答复就能让它的加载态结束。 */
const answerActiveProject = () => ({ ...props, sessions: [] });

function render(strict = false) {
	act(() => {
		const panel = createElement(LanguageProvider, null, createElement(LeftPanel, props));
		root.render(strict ? createElement(StrictMode, null, panel) : panel);
	});
}

function connect() {
	connected = true;
	act(() => setAppGlobals({ ready: true, status: "open" }));
}

beforeEach(() => {
	const store = new Map<string, string>();
	Object.defineProperty(window, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, String(value)),
			removeItem: (key: string) => store.delete(key),
			clear: () => store.clear(),
		},
	});
	localStorage.setItem("pi-web-ui:lang", "zh");
	localStorage.setItem("pi-web-ui:lp-expanded-projects", JSON.stringify(["/archive"]));
	connected = false;
	panelSend.mockClear();
	setAppGlobals({ cwd: "/current", ready: false, status: "connecting", workspaceRoots: [] });
	props = {
		active: true,
		sessionFile: null,
		conversations: [],
		elsewhere: [],
		sessions: [],
		projects: [
			{ path: "/current", lastUsed: 2 },
			{ path: "/archive", lastUsed: 1 },
		],
		activeConversationId: "",
		panelSend,
	};
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.useRealTimers();
});

describe("restored project session loading", () => {
	it("stops waiting after a timeout, retries on click, and accepts the response", () => {
		vi.useFakeTimers();
		connect();
		render(true);
		act(() => vi.advanceTimersByTime(20001));
		// 活动项目同样会超时；先让它收到一帧，剩下的重试芯片才是 /archive 的。
		props = answerActiveProject();
		render(true);
		expect(container.textContent).not.toContain("正在读取会话");
		const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.includes("点击重试"),
		);
		expect(retry).toBeTruthy();
		act(() => retry!.click());
		expect(historyRequests()).toHaveLength(2);
		expect(container.textContent).toContain("正在读取会话");
		props = { ...props, projectSessions: { "/archive": [] } };
		render(true);
		expect(container.textContent).not.toContain("点击重试");
		expect(container.textContent).not.toContain("正在读取会话");
	});
	it("requests expanded projects again when the engine changes", () => {
		connect();
		render();
		props = { ...props, engine: "codex", projectSessions: {} };
		render();
		expect(historyRequests()).toHaveLength(2);
		props = { ...props, projectSessions: { "/archive": [] }, sessions: [] };
		render();
		expect(container.textContent).not.toContain("正在读取会话");
	});
	it("waits for connection and resolves an empty response without a click", () => {
		render();
		expect(historyRequests()).toHaveLength(0);
		connect();
		expect(historyRequests()).toHaveLength(1);
		expect(container.textContent).toContain("正在读取会话");
		props = { ...props, projectSessions: { "/archive": [] }, sessions: [] };
		render();
		expect(container.textContent).not.toContain("正在读取会话");
		expect(container.querySelectorAll(".lp-project-empty-tip")[1]?.textContent).toContain("暂无历史会话");
	});

	it("waits for the handshake even if the socket is already open", () => {
		connected = true;
		setAppGlobals({ status: "open" });
		render();
		expect(historyRequests()).toHaveLength(0);
		act(() => setAppGlobals({ ready: true }));
		expect(historyRequests()).toHaveLength(1);
	});

	it("does not mark a rejected send as loading or suppress the next attempt", () => {
		setAppGlobals({ ready: true, status: "open" });
		render();
		expect(historyRequests()).toHaveLength(1);
		expect(container.textContent).not.toContain("正在读取会话");
		connected = true;
		props = { ...props, projects: [...props.projects] };
		render();
		expect(historyRequests()).toHaveLength(2);
		expect(container.textContent).toContain("正在读取会话");
	});

	it("reissues interrupted requests after reconnecting", () => {
		connect();
		render();
		expect(historyRequests()).toHaveLength(1);
		connected = false;
		act(() => setAppGlobals({ status: "closed" }));
		connect();
		expect(historyRequests()).toHaveLength(2);
		props = { ...props, projectSessions: { "/archive": [] }, sessions: [] };
		render();
		expect(container.textContent).not.toContain("正在读取会话");
	});

	it("sends once under StrictMode and does not refetch after an empty response", () => {
		connect();
		render(true);
		expect(historyRequests()).toHaveLength(1);
		props = { ...props, projectSessions: { "/archive": [] }, sessions: [], projects: [...props.projects] };
		render(true);
		expect(historyRequests()).toHaveLength(1);
		expect(container.textContent).not.toContain("正在读取会话");
	});

	it("does not duplicate the request when a project is expanded by clicking", () => {
		localStorage.setItem("pi-web-ui:lp-expanded-projects", "[]");
		connect();
		render();
		expect(historyRequests()).toHaveLength(0);
		const project = [...container.querySelectorAll<HTMLElement>(".lp-project-head-row")].find((row) =>
			row.textContent?.includes("archive"),
		);
		expect(project).toBeTruthy();
		act(() => project!.querySelector<HTMLElement>(".lp-project-chevron")!.click());
		expect(historyRequests()).toHaveLength(1);
	});
	it("活动项目也走同一条请求路径：按 path 请求，超时后给重试入口（#1132）", () => {
		vi.useFakeTimers();
		connect();
		render();
		// 活动项目 /current 与展开的 /archive 一样，都按 path 发出带条数的请求。
		const activeRequests = panelSend.mock.calls.filter(
			([msg]) => msg.type === "list_sessions" && msg.path === "/current",
		);
		expect(activeRequests).toHaveLength(1);
		act(() => vi.advanceTimersByTime(20001));
		const retryChips = [...container.querySelectorAll<HTMLButtonElement>(".lp-retry-chip")];
		// 两个项目都超时 → 两块重试芯片（活动项目不再是「没有恢复入口」的那一个）。
		expect(retryChips).toHaveLength(2);
	});
	it("预热帧（partial）不算答复：加载态继续，等真扫描帧才结束（#1132）", () => {
		connect();
		render();
		expect(container.textContent).toContain("正在读取会话");
		const activeTip = () => container.querySelectorAll(".lp-project-empty-tip")[0]?.textContent;
		expect(activeTip()).toContain("正在读取会话");
		// 持久化索引那一帧（partial）只填空，不算「已答复」。
		props = { ...props, sessions: [], projectSessionsPartial: { "/current": true } };
		render();
		expect(activeTip()).toContain("正在读取会话");
		// 真扫描帧到了（预热标记被清掉）才结束等待。
		props = { ...props, sessions: [], projectSessionsPartial: {} };
		render();
		expect(activeTip()).toContain("暂无历史会话");
	});
});
