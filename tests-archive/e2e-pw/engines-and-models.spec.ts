import { expect, test } from "./fixtures.js";

test.describe("引擎与模型选择器（迁移自 04-engines-and-models）", () => {
	test("引擎全集渲染、当前引擎选中态、Pi 下不渲染 DSH 预设条", async ({ page, appUrl }) => {
		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 15_000 });

		const engineBtn = page.locator(".engine-picker-btn").first();
		await expect(engineBtn).toBeVisible({ timeout: 10_000 });
		await engineBtn.click();

		await expect(page.locator(".engine-picker-menu").first()).toBeVisible({ timeout: 10_000 });
		await expect(page.locator(".engine-picker-item .engine-badge").first()).toBeVisible({ timeout: 10_000 });

		const joined = (await page.locator(".engine-picker-item").allInnerTexts()).join("\n");
		expect(joined).toMatch(/\bPI\b/);
		expect(joined).toMatch(/\bCLAUDE\b/);
		expect(joined).toMatch(/\bCODEX\b/);
		expect(joined).toMatch(/\bOPENCODE\b/);
		expect(joined).toMatch(/\bDSH\b/);
		await expect(page.locator(".engine-picker-item .engine-picker-check")).toHaveCount(1);

		const piRow = page.locator('.engine-picker-item:has(.engine-badge:text-is("PI"))').first();
		await expect(piRow).toBeVisible();
		await piRow.click();

		await expect(page.locator(".engine-picker-menu")).toHaveCount(0);
		await expect(engineBtn).toHaveText(/^PI$/i);
		await expect(page.locator(".dsh-presetbar")).toHaveCount(0);
	});
});
