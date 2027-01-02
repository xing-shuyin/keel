import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
 * B 档真机（真服务进程 + 真 Chrome + Mock LLM）：
 *
 * - #1296：一个页面只能有一条聊天 WebSocket。侧栏回收站以前自己又调了一次 `useChat()`，
 *   两个连接持不同 cwd → 共享会话切换时项目目录/侧栏焦点反复跳动、向上翻页请求发到错误连接。
 * - #1302：普通模式下（关闭「完整显示工具」）一整轮的中间步骤收成一行 `已工作 N 秒 ›`，
 *   回答下面列出改动的文件与增删行数。
 *
 * 运行：`npm run build && KEEL_E2E=1 npx vitest run server/core/conversation/testing/issue-1296-1302-browser.test.ts`
 */
const ENABLED = realBrowserEnabled();

describe.runIf(ENABLED)(ENABLED ? "真机 B 档：#1302 一轮收成一行" : realBrowserGateHint(), () => {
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
			const w = window as unknown as { __sockets: WebSocket[] };
			w.__sockets = [];
			function Wrap(this: unknown, u: string | URL, p?: string | string[]) {
				const inst = p === undefined ? new Orig(u as string) : new Orig(u as string, p as string);
				w.__sockets.push(inst);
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

	async function socketCount(target: Page): Promise<number> {
		return await target.evaluate(() => (window as unknown as { __sockets?: unknown[] }).__sockets?.length ?? 0);
	}

	it("#1302 一轮工具调用收成一行「已工作 N 秒」，并列出改动的文件", async () => {
		mock.clear();
		const target = "note.txt";
		mock.push([
			{
				matchLast: "改一下 note.txt",
				toolCalls: [
					{
						name: "edit",
						arguments: { path: target, oldText: "hello", newText: "hello world" },
					},
				],
			},
			{ matchTool: "edit", text: "已经把 note.txt 改成 hello world 了。" },
		]);

		await page.locator("button.lp-new-chat-primary").first().click();
		await page.waitForTimeout(1200);
		const chip = page
			.locator("button.chip:visible")
			.filter({ hasText: /Mock GPT|选择模型/ })
			.last();
		if ((await chip.count()) && (await chip.innerText()).includes("选择模型")) {
			await chip.click();
			await page.waitForTimeout(400);
			await page.locator("button.dd-item:visible").filter({ hasText: "Mock GPT" }).first().click();
			await page.waitForTimeout(800);
		}
		const ta = page.locator("textarea:visible").first();
		await ta.fill("改一下 note.txt");
		await ta.press("Enter");

		await expect
			.poll(async () => (await page.locator("body").innerText()).includes("已经把 note.txt"), { timeout: 40_000 })
			.toBe(true);

		const body = await page.locator("body").innerText();
		expect(body).toMatch(/已工作 \d+ 秒/);
		expect(body).toContain("个文件已更改");
		expect(body).toContain("note.txt");
	}, 90_000);
});
