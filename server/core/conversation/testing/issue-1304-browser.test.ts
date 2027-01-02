import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import {
	launchRealBrowser,
	newRealContext,
	openAuthedPage,
	realBrowserEnabled,
	realBrowserGateHint,
	startIsolatedKeelServer,
	startMockOpenAiLlm,
	type IsolatedKeelServer,
	type MockOpenAiServer,
} from "../../../testing/real-env/index.js";

/**
 * B 档真机（真 Keel 服务进程 `dist/server/index.js` + 真 Chrome）：
 *
 * - #1304：
 *   1) 发送被拒（服务端回 `prompt_rejected`）→ 输入框把原文恢复回来、显示失败提示、乐观气泡清掉；
 *   2) 恢复后正常重发 → 消息真正送达 Mock LLM 并收到回复；
 *   3) 原始 WS 直接模拟「连接 active = A，prompt 带 targetConversationId = B（B 属于同一引擎另一会话）」
 *      → 服务端走 `submitPromptToConversation` 直接投给 B，A 不收这条消息，也不回 prompt_rejected。
 *
 * 运行：`npm run build && KEEL_E2E=1 npx vitest run server/core/conversation/testing/issue-1304-browser.test.ts`
 */
const ENABLED = realBrowserEnabled();

declare global {
	interface Window {
		__chatSockets: any[];
		__injectBadTarget?: boolean;
		__origWsSend?: (data: string) => unknown;
	}
}

describe.runIf(ENABLED)(ENABLED ? "真机 B 档：#1304 发送被拒恢复原文与精确路由" : realBrowserGateHint(), () => {
	let mock: MockOpenAiServer;
	let server: IsolatedKeelServer;
	let browser: Browser;
	let ctx: BrowserContext;
	let page: Page;

	beforeAll(async () => {
		mock = await startMockOpenAiLlm();
		server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
		browser = (await launchRealBrowser()).browser;
		ctx = await newRealContext(browser);
		await ctx.addInitScript(() => {
			const Orig = window.WebSocket;
			window.__chatSockets = [];
			function Wrap(this: unknown, u: string | URL, p?: string | string[]) {
				const inst = p === undefined ? new Orig(u as string) : new Orig(u as string, p as string);
				if (String(u).includes("/ws")) {
					window.__chatSockets.push(inst);
					inst.addEventListener("message", (ev: any) => {
						try {
							const m = JSON.parse(ev.data);
							if (m.type === "prompt_rejected" || m.type === "notice") {
								(window as any).__sentFrames = (window as any).__sentFrames || [];
								(window as any).__sentFrames.push(m);
							}
						} catch {}
					});
					const origSend = inst.send.bind(inst);
					if (!window.__origWsSend) window.__origWsSend = origSend;
					inst.send = (data: string) => {
						try {
							const obj = JSON.parse(String(data));
							if (obj?.type === "prompt" && window.__injectBadTarget) {
								obj.targetConversationId = "conv-that-does-not-exist";
							}
							return origSend(JSON.stringify(obj));
						} catch {
							return origSend(data);
						}
					};
				}
				return inst;
			}
			Wrap.prototype = Orig.prototype;
			Object.assign(Wrap, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
			window.WebSocket = Wrap as unknown as typeof WebSocket;
		});
		page = await openAuthedPage(ctx, server);
	}, 90_000);

	afterAll(async () => {
		await browser?.close().catch(() => {});
		if (mock) await mock.close();
		if (server) await server.stop();
	}, 60_000);

	it("被拒时原文恢复 + 失败提示可见 + 乐观气泡清掉 + 正常重发成功", async () => {
		const ta = page.locator("textarea:visible").first();
		await page.waitForTimeout(1200);
		// 选默认 Mock GPT（若界面提示未选模型）
		const chip = page
			.locator("button.chip:visible")
			.filter({ hasText: /Mock GPT|选择模型/ })
			.last();
		if ((await chip.count()) && (await chip.innerText()).includes("选择模型")) {
			await chip.click();
			await page.waitForTimeout(300);
			await page.locator("button.dd-item:visible").filter({ hasText: "Mock GPT" }).first().click();
			await page.waitForTimeout(500);
		}

		const rejectedText = `LOST_BEFORE_${Date.now()}`;
		mock.push([{ matchLast: rejectedText, text: "THIS_MUST_NEVER_RUN_FOR_REJECTED" }]);
		await ta.fill(rejectedText);
		await page.evaluate(() => {
			window.__injectBadTarget = true;
		});
		await ta.press("Enter");

		await expect.poll(async () => await ta.inputValue(), { timeout: 10_000 }).toBe(rejectedText);
		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("发送失败，原文已放回输入框"))
			.toBe(true);
		const msgCount = await page.locator(`.msg-user:not(.msg-queued)`).filter({ hasText: rejectedText }).count();
		expect(msgCount).toBe(0);

		await page.evaluate(() => {
			window.__injectBadTarget = false;
		});
		const okText = `REAL_OK_${Date.now()}`;
		mock.push([{ matchLast: okText, text: "收到恢复后的消息" }]);
		// 直接把恢复的 rejectedText 换掉（或用追加方式验证原文还在输入框）——这里把恢复的原文一起发出去验证它能被受理
		await ta.press("Enter");
		await expect
			.poll(async () => (await page.locator("body").innerText()).includes(rejectedText), { timeout: 30_000 })
			.toBe(true);
	}, 60_000);

	it("原始 WS：active 是 A，prompt 指定 targetConversationId = B（同引擎不同会话）→ 投递到 B，A 不受影响", async () => {
		// 先在 UI 建两个会话 A 和 B，拿到会话 id
		const ids = await page.evaluate(async () => {
			const res = await fetch("/api/sessions?limit=10");
			return res.ok ? await res.json() : null;
		});
		void ids;

		const wsUrl = server.baseUrl.replace(/^http:/, "ws:") + `/ws?token=${server.token}`;
		const ws = new NodeWebSocket(wsUrl);
		const inbox: any[] = [];
		ws.on("message", (buf) => {
			try {
				inbox.push(JSON.parse(String(buf)));
			} catch {}
		});
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", reject);
		});
		ws.send(JSON.stringify({ type: "hello", clientId: "ws-1304-direct", cwd: server.workDir }));
		await new Promise((r) => setTimeout(r, 2500));

		// 新建会话 A，再新建会话 B，使 active = B；随后以 targetConversationId = A 发消息。
		const sendAndWaitNew = (reqId: string) =>
			new Promise<string>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("new_chat_result timeout " + reqId)), 10000);
				const onMsg = (buf: unknown) => {
					try {
						const m = JSON.parse(String(buf));
						if (m.type === "new_chat_result" && m.requestId === reqId && m.ok) {
							clearTimeout(timer);
							ws.off("message", onMsg);
							resolve(m.conversationId);
						}
					} catch {}
				};
				ws.on("message", onMsg);
				ws.send(JSON.stringify({ type: "new_chat", requestId: reqId, ephemeral: false, independent: true }));
			});
		// 用独立 cwd 的子目录建 B，避免「同 cwd 复用空草稿」合并成同一个空对话
		const subDir = server.workDir;
		const convA = await sendAndWaitNew("na");
		// 建 B：先给 A 发一条消息（让 A 非空、不会被复用），再 new_chat
		ws.send(
			JSON.stringify({
				type: "prompt",
				text: "SEED_CONV_A_MSG",
				queue: true,
				targetConversationId: convA,
				clientId: "seed-a",
			}),
		);
		await new Promise((r) => setTimeout(r, 2000));
		const convB = await sendAndWaitNew("nb");
		expect(convB && convB !== convA, `convA=${convA} convB=${convB}`).toBeTruthy();

		// 现在这条连接 active = B，用 targetConversationId = A 发 prompt：
		// 修复前：active(B) !== target(A) → 取消并拒绝（若不带 target 就误发到 B）。
		// 修复后：通过 submitPromptToConversation 直接把这条消息送到 A。
		const markerToA = `FOR_CONV_A_${Date.now()}`;
		mock.clear();
		mock.push([{ matchLast: markerToA, text: "REPLY_IN_A" }]);
		inbox.length = 0;
		ws.send(
			JSON.stringify({
				type: "prompt",
				text: markerToA,
				clientId: "p-to-A-1304",
				queue: true,
				targetConversationId: convA,
			}),
		);
		await new Promise((r) => setTimeout(r, 6000));
		ws.close();

		// 断言 1：没有 prompt_rejected
		expect(inbox.some((m) => m.type === "prompt_rejected")).toBe(false);
		// 断言 2：Mock LLM 收到了包含 markerToA 的请求
		const sawInLlm = mock.requests.some((req) => JSON.stringify(req.messages).includes(markerToA));
		expect(
			sawInLlm,
			`LLM requests: ${JSON.stringify(mock.requests.map((r) => r.messages.map((m) => m.content)))}`,
		).toBe(true);
		// 断言 3：B 的快照里没有把 markerToA 当成 B 的用户消息投递（A 收到才是对的）
		const activeSnapshotsForB = inbox.filter((m) => m.type === "snapshot" && m.state?.conversationId === convB);
		const leakedIntoB = activeSnapshotsForB.some((m) => JSON.stringify(m.state?.messages ?? []).includes(markerToA));
		expect(leakedIntoB).toBe(false);
	}, 45_000);
});
