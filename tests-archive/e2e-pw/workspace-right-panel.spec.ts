import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "./fixtures.js";

test.use({ initGit: true });

test.describe("右侧工作区与内置终端（迁移自 06-workspace-right-panel）", () => {
	test("文件树预览、Git SCM 变更追踪、内置终端真实执行命令", async ({ page, appUrl, workDir }) => {
		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 15_000 });

		// 1. 右侧文件树列出 hello.ts，点击后打开文件预览并展示正文
		const fileRow = page.locator(".panel-right .file-item.file").filter({ hasText: "hello.ts" }).first();
		await expect(fileRow).toBeVisible({ timeout: 15_000 });
		await fileRow.locator(".file-name").first().click();

		const overlay = page.locator(".fp-overlay").first();
		await expect(overlay).toBeVisible();
		await expect(page.locator(".fp-name").first()).toHaveText("hello.ts");
		await expect(page.locator(".fp-code-text").first()).toContainText("keel");
		await page.locator(".fp-close").first().click();
		await expect(overlay).toBeHidden();

		// 2. 修改已跟踪文件后，Git SCM 面板列出变更文件
		writeFileSync(join(workDir, "hello.ts"), 'export const greeting = "keel-updated";\n', "utf8");
		const gitTab = page.locator('.panel-right .slot-tab[title*="Git"]').first();
		await expect(gitTab).toBeVisible();
		await gitTab.click();
		await expect(page.locator(".scm-view .scm-file").filter({ hasText: "hello.ts" }).first()).toBeVisible({
			timeout: 15_000,
		});

		// 3. 打开内置终端并真实执行一条命令，校验命令回显 + 输出
		const termTab = page.getByRole("tab", { name: /终端/ }).first();
		await expect(termTab).toBeVisible();
		await termTab.click();

		const xterm = page.locator(".xterm").first();
		await expect(xterm).toBeVisible({ timeout: 15_000 });
		const rows = page.locator(".xterm-rows").first();
		await expect.poll(async () => (await rows.innerText()).trim().length, { timeout: 15_000 }).toBeGreaterThan(0);

		await xterm.click();
		await page.keyboard.type("echo e2e-pw-terminal-ok", { delay: 15 });
		await page.keyboard.press("Enter");

		await expect
			.poll(async () => (await rows.innerText()).split("e2e-pw-terminal-ok").length - 1, { timeout: 15_000 })
			.toBeGreaterThanOrEqual(2);
	});
});
