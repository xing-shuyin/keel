import { expect, test } from "./fixtures.js";

/**
 * 会话 recap（issue #1066）端到端：设置里显式开开关 + 选模型 → 一轮对话结束后自动生成三段。
 * 生成走独立侧查询（非流式），Mock LLM 用 `nonStream + match` 命中，不占真实对话的队列。
 */
async function enableRecap(page: import("@playwright/test").Page) {
	await page.getByRole("button", { name: /设置/ }).first().click();
	await expect(page.locator(".settings-modal").first()).toBeVisible({ timeout: 10_000 });
	await page.locator('.settings-tab[data-tab="quick"]').first().click();

	const toggle = page.locator('.settings-modal .set-row:has-text("开启会话回顾") .set-switch').first();
	await expect(toggle).toBeVisible({ timeout: 10_000 });
	await toggle.click();

	const model = page.locator('.settings-modal .set-row:has-text("recap 模型") select').first();
	await expect(model).toBeVisible();
	await model.selectOption("mock/mock-gpt");
	await expect(model).toHaveValue("mock/mock-gpt");

	await page.keyboard.press("Escape");
	await expect(page.locator(".settings-modal")).toHaveCount(0);
}

test.describe("会话 recap", () => {
	test("一轮结束后自动生成，展开可见目标 / 现在 / 下一步", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({ match: "recap E2E", text: "收到，正在处理。" });
		mockLlm.enqueue({
			match: "You write the recap",
			nonStream: true,
			text: '{"goal":"给 keel 加会话 recap","now":"跑通了端到端","next":"提 PR"}',
		});

		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		await expect(textarea).toBeEnabled({ timeout: 15_000 });
		await enableRecap(page);

		// 空会话不显示 recap 行，也不发注定 404 的请求
		await expect(page.locator(".recapbar")).toHaveCount(0);

		await textarea.fill("recap E2E 请回复一句");
		await page.getByRole("button", { name: /发送/ }).click();
		await expect(page.locator("[data-chat-transcript]").getByText("收到，正在处理。")).toBeVisible({
			timeout: 20_000,
		});

		const bar = page.locator(".recapbar");
		await expect(bar).toBeVisible({ timeout: 20_000 });
		await expect(bar.locator(".recapbar-text")).toContainText("给 keel 加会话 recap");

		await bar.locator(".recapbar-main").click();
		const card = bar.locator(".recapbar-card");
		await expect(card).toBeVisible();
		await expect(card).toContainText("跑通了端到端");
		await expect(card).toContainText("提 PR");
		await expect(card.locator(".recapbar-seg-label")).toHaveCount(3);

		// 结果按会话缓存在本机，刷新后先出缓存
		const cache = await page.evaluate(() => localStorage.getItem("keel.recap.cache.v1"));
		expect(cache && Object.keys(JSON.parse(cache)).length).toBe(1);

		await page.screenshot({ path: "artifacts/recap-bar-design/e2e-desktop.png", fullPage: false });

		await page.reload();
		await expect(page.locator(".recapbar")).toBeVisible({ timeout: 20_000 });
		await expect(page.locator(".recapbar-text")).toContainText("给 keel 加会话 recap");
	});

	test("手机视口：一行不溢出，展开卡是流内卡片", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({ match: "recap mobile", text: "好的。" });
		mockLlm.enqueue({
			match: "You write the recap",
			nonStream: true,
			text: '{"goal":"把 recap 放进输入框上方那条带子","now":"移动端一行省略","next":"补设置入口"}',
		});

		await page.setViewportSize({ width: 390, height: 844 });
		// 手机设置是「首页 → 分组 → Tab」三级，布局用不上；直接写 localStorage 单源。
		await page.addInitScript(() => {
			localStorage.setItem("keel.recap.settings.v1", JSON.stringify({ enabled: true, model: "mock/mock-gpt" }));
		});
		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		await textarea.fill("recap mobile 一句话");
		await page.getByRole("button", { name: /发送/ }).click();
		await expect(page.locator("[data-chat-transcript]").getByText("好的。")).toBeVisible({ timeout: 20_000 });

		const bar = page.locator(".recapbar");
		await expect(bar).toBeVisible({ timeout: 20_000 });
		await expect(bar).toHaveAttribute("data-state", "ok", { timeout: 20_000 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		expect(await bar.evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);

		await bar.locator(".recapbar-main").click();
		await expect(bar.locator(".recapbar-card")).toBeVisible();
		await page.screenshot({ path: "artifacts/recap-bar-design/e2e-mobile.png", fullPage: false });
	});
});
