import { expect, openBarItem, test } from "./fixtures.js";

test.describe("智能体区与设备中心（迁移自 07-bots-and-devices）", () => {
	test("侧栏 Bot 分区与新建菜单、进入设备中心并返回对话", async ({ page, appUrl }) => {
		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 15_000 });

		await expect(page.locator(".lp-bots-section")).toHaveCount(1);
		const createBtn = page.locator(".lp-bots-create-wrap .lp-bots-import").first();
		await expect(createBtn).toBeVisible();
		await createBtn.click();
		await expect(page.locator(".lp-bots-create-menu").first()).toBeVisible({ timeout: 5_000 });
		expect(await page.locator(".lp-bots-create-menu [role='menuitem']").count()).toBeGreaterThan(0);
		await page.keyboard.press("Escape");

		expect(await openBarItem(page, "host:device-center")).toBe(true);
		await expect(page.locator(".dc-page").first()).toBeVisible({ timeout: 15_000 });

		expect(await openBarItem(page, "host:chat")).toBe(true);
		await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 15_000 });
	});
});
