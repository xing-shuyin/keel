import { expect, openBarItem, test } from "./fixtures.js";

test.describe("画布工作流视图（迁移自 08-canvas）", () => {
	test("顶栏进入画布视图并切回对话", async ({ page, appUrl }) => {
		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 15_000 });

		expect(await openBarItem(page, "host:canvas")).toBe(true);
		await expect(page.locator(".canvas-studio-root").first()).toBeVisible({ timeout: 25_000 });

		expect(await openBarItem(page, "host:chat")).toBe(true);
		await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 15_000 });
	});
});
