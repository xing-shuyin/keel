import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

/** 1×1 PNG：够真实到走压缩与上传，又不会拖慢测试。 */
const SHOT_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGUlEQVR42mPQ0NA4ceIEJsmAVRRIMgxKHQAq1VoBpMoeXQAAAABJRU5ErkJggg==";
const DRAFT_TEXT = "草稿图片跨会话测试-请勿发送";
/** 粘贴截图会按附件 token 单源在正文里留下原子替代（见 composer-tokens.ts），草稿正文因此带 token。 */
const DRAFT_VALUE = new RegExp(`^${DRAFT_TEXT}\\s*@pasted-shot\\.png\\s*$`);

/** 真实 paste 事件进输入框（与用户 Ctrl+V 同一条路径）。 */
async function pasteScreenshot(page: Page): Promise<void> {
	await page.locator(".inputbox textarea").evaluate((el: HTMLTextAreaElement, b64: string) => {
		const binary = atob(b64);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		const data = new DataTransfer();
		data.items.add(new File([bytes], "pasted-shot.png", { type: "image/png" }));
		el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
	}, SHOT_PNG_BASE64);
}

const imageChip = (page: Page) => page.locator(".attach-chip.image");

/**
 * #1129：开启/关闭「输入框草稿跨对话保留」都不得让未发送的附件凭空消失——
 * 草稿是文字 + 附件引用一条记录，切会话与刷新一起恢复。
 */
test.describe("输入框草稿携带附件（#1129）", () => {
	test("粘贴截图后切会话再切回，文字与附件一起恢复（刷新后仍在）", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({ match: "会话A起点", text: "收到。" });
		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		// 先建一个真有历史的会话 A（左栏才有行可点回来）
		await textarea.fill("会话A起点");
		await expect(page.getByRole("button", { name: /发送/ })).toBeEnabled({ timeout: 15_000 });
		await page.getByRole("button", { name: /发送/ }).click();
		await expect(page.locator("[data-chat-transcript]").getByText("收到。")).toBeVisible({ timeout: 15_000 });
		// 按标题定位：点「新建对话」之后新对话本身也是一条 `.lp-row[data-session-key]`（还排在最前），
		// 用 `.first()` 会点到它而不是会话 A。
		const rowA = page.locator('.lp-row[data-session-key]:has-text("会话A起点")').first();
		await expect(rowA).toBeVisible({ timeout: 10_000 });

		// 输入文字 + 粘贴截图：附件立刻换内容地址引用（草稿里只存 hash）
		await textarea.fill(DRAFT_TEXT);
		await pasteScreenshot(page);
		await expect(imageChip(page)).toHaveCount(1, { timeout: 15_000 });
		await expect(imageChip(page).locator("img")).toHaveAttribute("src", /\/api\/attachment\/[a-f0-9]{64}/, {
			timeout: 15_000,
		});

		// 切到另一个会话（新建），再切回 A
		await page.locator(".lp-new-chat-primary").first().click();
		await expect(textarea).toBeEnabled({ timeout: 15_000 });
		await rowA.click();
		// 草稿是「正文 + 附件」一条记录：正文里带着附件 token（粘贴即插入），chip 一起回来。
		await expect(textarea).toHaveValue(DRAFT_VALUE, { timeout: 15_000 });
		await expect(imageChip(page)).toHaveCount(1, { timeout: 15_000 });

		// 刷新：文字与附件都要回来（附件本体在内容寻址库，引用在草稿里）
		await page.reload();
		await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 15_000 });
		await expect(page.locator(".inputbox textarea")).toHaveValue(DRAFT_VALUE, { timeout: 15_000 });
		await expect(imageChip(page)).toHaveCount(1, { timeout: 15_000 });
		await expect(imageChip(page).locator("img")).toHaveAttribute("src", /\/api\/attachment\/[a-f0-9]{64}/, {
			timeout: 15_000,
		});
	});
});

test.describe("输入框草稿携带附件（#1129）· 只有附件与撤销", () => {
	test("只贴一张图（没有文字）也随会话恢复；撤掉后不留幽灵草稿", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({ match: "会话B起点", text: "收到。" });
		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		await textarea.fill("会话B起点");
		await expect(page.getByRole("button", { name: /发送/ })).toBeEnabled({ timeout: 15_000 });
		await page.getByRole("button", { name: /发送/ }).click();
		await expect(page.locator("[data-chat-transcript]").getByText("收到。")).toBeVisible({ timeout: 15_000 });
		// 同 test 1：新对话行也带 data-session-key 且排在最前，必须按标题定位。
		const rowB = page.locator('.lp-row[data-session-key]:has-text("会话B起点")').first();
		await expect(rowB).toBeVisible({ timeout: 10_000 });

		// 只有附件、一个字不打
		await pasteScreenshot(page);
		await expect(imageChip(page)).toHaveCount(1, { timeout: 15_000 });
		await expect(imageChip(page).locator("img")).toHaveAttribute("src", /\/api\/attachment\/[a-f0-9]{64}/, {
			timeout: 15_000,
		});

		await page.locator(".lp-new-chat-primary").first().click();
		await expect(textarea).toBeEnabled({ timeout: 15_000 });
		await rowB.click();
		await expect(imageChip(page)).toHaveCount(1, { timeout: 15_000 });

		// 撤掉唯一的附件后再切走切回：草稿里不能再冒出来
		await imageChip(page).locator(".attach-remove").click();
		await expect(imageChip(page)).toHaveCount(0);
		await page.locator(".lp-new-chat-primary").first().click();
		await expect(textarea).toBeEnabled({ timeout: 15_000 });
		await rowB.click();
		await expect(textarea).toHaveValue("", { timeout: 15_000 });
		await expect(imageChip(page)).toHaveCount(0);
	});
});
