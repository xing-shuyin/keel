import { expect, test } from "./fixtures.js";

test.describe("设置弹窗骨架与页签过滤（迁移自 05-settings-and-extensions）", () => {
	test("打开设置、遍历所有页签非空且高亮、关键字过滤、Esc 关闭", async ({ page, appUrl }) => {
		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 15_000 });

		const settingsBtn = page.getByRole("button", { name: /设置/ }).first();
		await expect(settingsBtn).toBeVisible();
		await settingsBtn.click();

		const modal = page.locator(".settings-modal").first();
		await expect(modal).toBeVisible({ timeout: 10_000 });
		await expect(page.locator(".settings-rail").first()).not.toContainText(/\bDSH\b/i);

		const tabs = page.locator(".settings-tab");
		const tabCount = await tabs.count();
		expect(tabCount).toBeGreaterThanOrEqual(8);

		const probeCount = Math.min(tabCount, 12);
		for (let i = 0; i < probeCount; i++) {
			await tabs.nth(i).click();
			await expect(page.locator(".settings-tab.active")).toHaveCount(1);
			await expect
				.poll(async () => (await page.locator(".settings-modal .modal-body").first().innerText()).trim().length, {
					timeout: 5_000,
				})
				.toBeGreaterThan(0);
		}

		// 页签搜索过滤
		const search = page.locator(".settings-cmd-input").first();
		await expect(search).toBeVisible();
		const firstLabel = (
			await page.locator('.settings-tab:not([data-tab="recent"])').first().locator(".settings-tab-label").innerText()
		).trim();
		await search.fill(firstLabel);
		await expect
			.poll(async () => await page.locator(".settings-tab").count(), { timeout: 5_000 })
			.toBeLessThan(tabCount);
		expect(await page.locator(".settings-tab").count()).toBeGreaterThan(0);

		await search.fill("");
		await page.keyboard.press("Escape");
		await page.keyboard.press("Escape");
		await expect(modal).toBeHidden();
	});
});
