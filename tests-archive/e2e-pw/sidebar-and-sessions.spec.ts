import { expect, test } from "./fixtures.js";

const MARKER = "sidebar-pw-marker";

test.describe("左栏会话生命周期与全局搜索（迁移自 03-sidebar-and-sessions）", () => {
	test("新建对话 → 发送消息生成会话行 → Ctrl+K 搜索命中 → 刷新持久化恢复", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({ match: MARKER, text: "会话已持久化。" });

		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		await expect(textarea).toBeEnabled({ timeout: 15_000 });
		await expect(page.locator(".lp-panel").first()).toBeVisible();

		// 1. 新建对话后输入框保持可用
		const newChatBtn = page.locator(".lp-new-chat-primary").first();
		await expect(newChatBtn).toBeVisible();
		await newChatBtn.click();
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		// 2. 发送消息并在左栏生成以首条消息为标题的对话行
		await textarea.fill(MARKER);
		const sendBtn = page.getByRole("button", { name: /发送/ });
		await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
		await sendBtn.click();

		await expect(page.locator("[data-chat-transcript]").getByText(MARKER)).toBeVisible({ timeout: 15_000 });
		await expect(page.getByText("会话已持久化。")).toBeVisible({ timeout: 15_000 });

		const row = page.locator(".lp-row[data-session-key]").first();
		await expect(row).toBeVisible({ timeout: 10_000 });
		await expect(row.locator(".conv-title-text")).toContainText(MARKER);

		// 3. Ctrl+K 全局搜索命中该对话
		await page.keyboard.press("Control+k");
		const searchInput = page.locator(".gs-modal input").first();
		await expect(searchInput).toBeVisible({ timeout: 5_000 });
		await searchInput.fill(MARKER);
		await expect(page.locator(".gs-item").first()).toBeVisible({ timeout: 10_000 });
		await page.keyboard.press("Escape");
		await expect(searchInput).toBeHidden();

		// 4. 刷新后消息与会话行仍在
		await page.reload();
		await expect(page.locator("[data-chat-transcript]").getByText(MARKER)).toBeVisible({ timeout: 15_000 });
		await expect(page.locator(".lp-row[data-session-key]").first()).toBeVisible({ timeout: 10_000 });
	});
});
