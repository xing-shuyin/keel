import { expect, test } from "./fixtures.js";

const TOKEN = "e2e-pw-secret-token";

test.use({ authToken: TOKEN });

test.describe("口令登录与 Cookie 续期链路（迁移自 01-auth-and-boot）", () => {
	test("未登录返回 401 原生表单、错误口令拦截、正确口令登录且刷新保持登录态", async ({ page, appUrl }) => {
		const res = await page.goto(appUrl.baseUrl);
		expect(res?.status()).toBe(401);

		const form = page.locator("#auth-form");
		const tokenInput = page.locator("#token-input");
		await expect(tokenInput).toBeVisible();
		await expect(form).toHaveAttribute("method", /post/i);
		await expect(form).toHaveAttribute("action", "/__pi/auth");
		await expect(tokenInput).toHaveAttribute("type", "password");

		// 错误口令停留在登录页
		await tokenInput.fill("wrong-token");
		await Promise.all([page.waitForNavigation(), page.locator('#auth-form button[type="submit"]').click()]);
		await expect(tokenInput).toBeVisible();

		// 正确口令登录、URL 不暴露 ?token=、输入框就绪
		await tokenInput.fill(TOKEN);
		await Promise.all([page.waitForNavigation(), page.locator('#auth-form button[type="submit"]').click()]);
		const textarea = page.locator(".inputbox textarea");
		await expect(textarea).toBeEnabled({ timeout: 15_000 });
		expect(page.url()).not.toContain("token=");

		// 刷新页面后 HttpOnly Cookie 保持登录态
		await page.reload();
		await expect(textarea).toBeEnabled({ timeout: 15_000 });
	});
});
