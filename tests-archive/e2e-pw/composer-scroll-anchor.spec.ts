import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

/**
 * issue #1152：在输入框里打字，对话正文会跳来跳去。
 *
 * 根因是输入框的高度测量里写死了「保持贴底」：它每折一行就把消息区的 `scrollTop` 往上推一行，
 * 完全不管用户是不是正翻在上面读历史（回头删字又被推回来）。现在输入框只量自己的身高，
 * 正文跟不跟由消息区按自己的贴底状态决定。
 *
 * 这两条钉子分别钉住两个方向：翻着历史读时正文不动，贴底时继续贴底。
 */
const LONG_REPLY = Array.from({ length: 160 }, (_, i) => `- 第 ${i + 1} 行长文本用于撑高消息区。`).join("\n");
/** 18 个汉字；连打几次就会折行，把输入框顶高几行。 */
const DRAFT = "这是一段比较长的中文草稿用来触发折行";

async function openLongTranscript(page: Page, appUrl: { baseUrl: string }, mockLlm: { enqueue: (x: unknown) => void }) {
	mockLlm.enqueue({ sticky: true, text: `长回复如下：\n\n${LONG_REPLY}` });
	await page.goto(appUrl.baseUrl);
	const textarea = page.locator(".inputbox textarea");
	await expect(textarea).toBeEnabled({ timeout: 20_000 });
	await textarea.fill("请给一段长回复");
	const sendBtn = page.getByRole("button", { name: /发送/ });
	await expect(sendBtn).toBeEnabled({ timeout: 20_000 });
	await sendBtn.click();
	await expect(page.getByText("第 160 行")).toBeVisible({ timeout: 30_000 });
	// 等流式收尾，否则吸底跟随会盖过本用例要观察的位移
	await page.waitForTimeout(2_500);
	return textarea;
}

/** 读消息区几何：`dist` 是「离底部还有多远」，贴底时为 0。 */
async function readTranscript(page: Page) {
	return page
		.locator("[data-chat-transcript]")
		.first()
		.evaluate(() => {
			const el = document.querySelector("[data-chat-transcript]") as HTMLElement;
			const bar = el.closest("main")!.querySelector(".inputbar") as HTMLElement;
			return {
				scrollTop: Math.round(el.scrollTop),
				dist: el.scrollHeight - el.clientHeight - Math.round(el.scrollTop),
				composerH: Math.round(bar.getBoundingClientRect().height),
			};
		});
}

test.describe("输入框长高不许动用户的阅读位置（issue #1152）", () => {
	test("向上翻着看历史时打字，正文原地不动", async ({ page, appUrl, mockLlm }) => {
		const textarea = await openLongTranscript(page, { baseUrl: appUrl.baseUrl }, mockLlm);
		const transcript = page.locator("[data-chat-transcript]").first();
		await transcript.hover();
		await page.mouse.wheel(0, -1600);
		await page.waitForTimeout(600);
		const before = await readTranscript(page);
		expect(before.dist).toBeGreaterThan(800);

		await textarea.click();
		for (let i = 0; i < 6; i++) {
			await textarea.pressSequentially(DRAFT, { delay: 8 });
			await page.waitForTimeout(60);
		}

		const after = await readTranscript(page);
		// 输入框确实长高了（否则这条用例什么都没验证）
		expect(after.composerH).toBeGreaterThan(before.composerH);
		// 正文一个像素都不许被拽走
		expect(after.scrollTop).toBe(before.scrollTop);
	});

	test("贴底时打字，正文继续贴底", async ({ page, appUrl, mockLlm }) => {
		const textarea = await openLongTranscript(page, { baseUrl: appUrl.baseUrl }, mockLlm);
		const before = await readTranscript(page);
		expect(Math.abs(before.dist)).toBeLessThanOrEqual(1);

		await textarea.click();
		for (let i = 0; i < 6; i++) {
			await textarea.pressSequentially(DRAFT, { delay: 8 });
			await page.waitForTimeout(60);
		}

		const after = await readTranscript(page);
		expect(after.composerH).toBeGreaterThan(before.composerH);
		expect(Math.abs(after.dist)).toBeLessThanOrEqual(1);
	});
});
