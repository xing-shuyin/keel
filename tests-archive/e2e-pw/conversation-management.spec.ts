import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "./fixtures.js";

const SESSION_BTN = ".lp-tree-session-item";

async function newConversation(page: Page, text: string) {
	const textarea = page.locator(".inputbox textarea");
	const transcript = () => page.locator("[data-chat-transcript]").last();
	const sendBtn = page.getByRole("button", { name: /发送/ });
	await expect(textarea).toBeEnabled({ timeout: 15_000 });
	await page.locator(".lp-new-chat-primary").click();
	await expect(textarea).toBeEnabled({ timeout: 15_000 });
	await expect(textarea).toHaveValue("", { timeout: 10_000 });
	// 首屏模型/配置就绪可能触发一次输入框重挂载：确认填入值稳定后再发送，避免偶发丢发送。
	for (let attempt = 0; attempt < 3; attempt++) {
		await textarea.fill(text);
		await expect(textarea).toHaveValue(text, { timeout: 5_000 });
		await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
		await sendBtn.click();
		try {
			await expect(transcript()).toContainText("Mock LLM default reply.", { timeout: 12_000 });
			break;
		} catch (err) {
			if (attempt === 2) throw err;
		}
	}
	await expect(textarea).toBeEnabled({ timeout: 15_000 });
	await page.waitForTimeout(300);
}

test("pi 会话行：切换与草稿恢复、上下文菜单重命名、钉住/取消钉住、关闭移出", async ({ page, appUrl }) => {
	await page.goto(appUrl.baseUrl);
	const textarea = page.locator(".inputbox textarea");
	const transcript = () => page.locator("[data-chat-transcript]").last();
	const sendBtn = page.getByRole("button", { name: /发送/ });
	const rowOf = (title: string) => page.locator(SESSION_BTN).filter({ hasText: title }).locator("..");

	// 1. 首条对话：创建 pi 会话行并恢复消息
	await expect(textarea).toBeEnabled({ timeout: 15_000 });
	await textarea.fill("alpha question");
	await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
	await sendBtn.click();
	await expect(transcript()).toContainText("alpha question", { timeout: 15_000 });
	await expect(rowOf("alpha question")).toHaveCount(1, { timeout: 15_000 });

	// 2. 新建对话，创建第二条会话行
	await newConversation(page, "beta question");
	await expect(rowOf("beta question")).toHaveCount(1, { timeout: 15_000 });

	// 3. 切换行：消息与草稿各自恢复（双向）
	await page.waitForTimeout(600);
	const betaDraft = "beta draft unique";
	await textarea.fill(betaDraft);
	await page.waitForTimeout(600);
	await rowOf("alpha question").locator(SESSION_BTN).click();
	await expect(transcript()).toContainText("alpha question", { timeout: 15_000 });
	await expect(textarea).not.toHaveValue(betaDraft, { timeout: 15_000 });
	await rowOf("beta question").locator(SESSION_BTN).click();
	await expect(transcript()).toContainText("beta question", { timeout: 15_000 });
	await expect(textarea).toHaveValue(betaDraft, { timeout: 15_000 });
	await textarea.fill("");

	// 4. 重命名（右键菜单 → 盘上转录改名 → 行标题更新）
	await rowOf("alpha question").locator(SESSION_BTN).click({ button: "right" });
	await page.locator('.ctx-menu-item[aria-label="重命名"]').click();
	const renameInput = page.locator(".session-rename-input");
	await expect(renameInput).toBeVisible({ timeout: 10_000 });
	await renameInput.fill("renamed alpha");
	await renameInput.press("Enter");
	await expect(rowOf("renamed alpha")).toHaveCount(1, { timeout: 15_000 });
	await expect(rowOf("alpha question")).toHaveCount(0);

	// 5. 钉住 / 取消钉住（菜单文案随状态切换）
	await rowOf("renamed alpha").locator(SESSION_BTN).click({ button: "right" });
	await page.locator('.ctx-menu-item[aria-label="钉住"]').click();
	await page.waitForTimeout(800);
	await rowOf("renamed alpha").locator(SESSION_BTN).click({ button: "right" });
	await expect(page.locator('.ctx-menu-item[aria-label="取消钉住"]')).toBeVisible({ timeout: 10_000 });
	await page.locator('.ctx-menu-item[aria-label="取消钉住"]').click();
	await page.waitForTimeout(800);
	await rowOf("renamed alpha").locator(SESSION_BTN).click({ button: "right" });
	await expect(page.locator('.ctx-menu-item[aria-label="钉住"]')).toBeVisible({ timeout: 10_000 });
	await page.keyboard.press("Escape");

	// 6. 关闭（两步确认，从运行列表移出但历史保留）
	const title = page.locator('.lp-tree-session-item[title="beta question"]');
	await expect(title).toBeVisible({ timeout: 15_000 });
	const delButton = title.locator("xpath=..").locator('button[title="从运行列表移出（历史记录保留）"]');
	await expect(delButton).toHaveCount(1, { timeout: 10_000 });
	await title.hover();
	await expect(delButton).toBeVisible({ timeout: 10_000 });
	await delButton.click();
	await expect(title.locator("xpath=..").locator('button[title="确认移出"]')).toBeVisible({ timeout: 5_000 });
	await title.locator("xpath=..").locator('button[title="确认移出"]').click();
	await expect(title).toHaveCount(0, { timeout: 15_000 });
});

test("分页展开、历史行切换与两步删除落盘消失、侧栏过滤", async ({ page, appUrl }) => {
	test.setTimeout(180_000);
	await page.goto(appUrl.baseUrl);
	await expect(page.locator(".inputbox textarea")).toBeEnabled({ timeout: 30_000 });

	// 建 6 条历史会话：第 6 条超出默认分页（SESSION_ROWS_DEFAULT = 5）
	for (const topic of ["one", "two", "three", "four", "five", "six"]) {
		await newConversation(page, `历史标记${topic}`);
	}
	// 把最早的 one 移出运行列表，使其按 mtime 排在历史第 6（被「显示更多」收纳）
	const oneRunRow = page.locator(".lp-row[data-row-kind='conversation']", { hasText: "历史标记one" }).first();
	await oneRunRow.locator(".lp-tree-session-item").hover();
	await oneRunRow.locator('button[title="从运行列表移出（历史记录保留）"]').click();
	await oneRunRow.locator('button[title="确认移出"]').click();
	await expect(page.locator(".lp-row[data-row-kind='conversation']", { hasText: "历史标记one" })).toHaveCount(0, {
		timeout: 15_000,
	});

	// 分页：「显示更多」点击后 Alpha/one 等隐藏行展开
	const showMore = page.locator(".lp-show-more-row").filter({ hasText: "显示更多" });
	await expect(showMore).toBeVisible({ timeout: 20_000 });
	const beforeCount = await page.locator(SESSION_BTN).count();
	await showMore.click();
	await expect.poll(() => page.locator(SESSION_BTN).count(), { timeout: 10_000 }).toBeGreaterThan(beforeCount);
	await expect(page.locator('.lp-row[data-row-kind="history"]', { hasText: "历史标记one" }).first()).toBeVisible();

	// 把 one 移出运行列表（若驻留则移出一次即可回历史），随后对历史行做两步删除
	const ensureClosed = async (title: string) => {
		const runRow = page.locator('.lp-row[data-row-kind="conversation"]', { hasText: title }).first();
		if ((await runRow.count()) === 0) return;
		await runRow.locator(".lp-tree-session-item").hover();
		await runRow.locator('button[title="从运行列表移出（历史记录保留）"]').click();
		await runRow.locator('button[title="确认移出"]').click();
		await expect(runRow).toHaveCount(0, { timeout: 15_000 });
	};

	// 历史行点击切回转录（one 可能已被「显示更多」收纳，先展开）
	await ensureClosed("历史标记one");
	const moreAfterClose = page.locator(".lp-show-more-row").filter({ hasText: "显示更多" });
	if ((await moreAfterClose.count()) > 0) await moreAfterClose.first().click();
	const oneRowAny = page.locator(".lp-tree-session-item").filter({ hasText: "历史标记one" }).first();
	await expect(oneRowAny).toBeVisible({ timeout: 15_000 });
	await oneRowAny.click();
	await expect(page.locator("[data-chat-transcript]").last()).toContainText("历史标记one", { timeout: 20_000 });

	// 切到 two 确保活动会话不是待删目标，再把 one 移出并两步删除
	const twoRowAny = page.locator(".lp-tree-session-item").filter({ hasText: "历史标记two" }).first();
	await twoRowAny.click();
	await expect(page.locator("[data-chat-transcript]").last()).toContainText("历史标记two", { timeout: 20_000 });
	await ensureClosed("历史标记one");

	const oneHistoryFinal = page.locator('.lp-row[data-row-kind="history"]', { hasText: "历史标记one" }).first();
	await expect(oneHistoryFinal).toHaveCount(1, { timeout: 15_000 });
	await oneHistoryFinal.locator(".lp-tree-session-item").hover();
	await oneHistoryFinal
		.locator('button[title="删除该对话记录（不可恢复）"]')
		.evaluate((el: HTMLButtonElement) => el.click());
	const confirmBtn = oneHistoryFinal.locator('button[title="确认删除"]');
	await expect(confirmBtn).toHaveCount(1, { timeout: 5_000 });
	await confirmBtn.evaluate((el: HTMLButtonElement) => el.click());
	await expect(page.locator(SESSION_BTN).filter({ hasText: "历史标记one" })).toHaveCount(0, { timeout: 20_000 });

	// 核对落盘：agent/sessions 下不再有包含「历史标记one」的 jsonl
	await expect
		.poll(
			() => {
				const sessionsRoot = join(appUrl.stateDir, "agent", "sessions");
				const walk = (dir: string): string[] =>
					readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
						e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
					);
				return walk(sessionsRoot).some((f) => f.endsWith(".jsonl") && readFileSync(f, "utf8").includes("历史标记one"));
			},
			{ timeout: 10_000 },
		)
		.toBe(false);

	// 侧栏过滤：命中 / 无匹配空态 / 清除恢复
	await page.getByRole("button", { name: "过滤项目和对话" }).click();
	const filterInput = page.locator('.lp-filter input[aria-label="过滤项目和对话"]');
	await expect(filterInput).toBeVisible();
	await filterInput.fill("历史标记two");
	await expect(page.locator(SESSION_BTN).filter({ hasText: "历史标记two" })).toHaveCount(1, { timeout: 15_000 });
	await expect(page.locator(SESSION_BTN).filter({ hasText: "历史标记three" })).toHaveCount(0);

	await filterInput.fill("绝不存在的关键词xyz123");
	await expect(page.locator(".lp-filter-empty")).toContainText("没有匹配的项目或对话");
	await page.locator(".lp-filter-clear").click();
	await expect(filterInput).toHaveValue("");
	await expect(page.locator(".lp-filter-empty")).toHaveCount(0);
});
