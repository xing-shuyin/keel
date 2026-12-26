import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test, expect, chatRequests } from "./fixtures.js";

/**
 * 对话域深度回归（独立于 conversation-management.spec.ts，不改共享 fixture）。
 * 覆盖本轮真实浏览器全方位实测确认高价值、且易因重构悄悄回归的场景：
 *   1. 图片附件以 image_url 形式进入模型请求（附件 token 不可被输入覆盖删除）。
 *   2. `/name` 斜杠重命名写入会话转录并在刷新后侧栏标题持久化。
 *   3. 消息级「编辑重问」产生新分支回复；断网恢复后无需刷新可继续对话。
 *   4. KEEL 通用引擎新对话可发送并收到回复。
 *
 * 选择器与避坑说明见同目录 CONVERSATION-DOMAIN-CHECKLIST.md。
 */

function listJsonlFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listJsonlFiles(p));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(p);
	}
	return out;
}

async function openFreshChat(page: import("@playwright/test").Page) {
	await page.locator(".lp-new-chat-primary").first().click();
	const input = page.locator(".inputbox textarea:visible").last();
	await expect(input).toBeEnabled({ timeout: 10_000 });
	await page.waitForTimeout(800);
	await expect(page.locator(".inputbox button.chip").filter({ hasText: "Mock GPT" }).first())
		.toBeVisible({ timeout: 10_000 })
		.catch(() => {});
	return input;
}

async function sendText(
	page: import("@playwright/test").Page,
	input: ReturnType<import("@playwright/test").Page["locator"]>,
	text: string,
) {
	await input.fill(text);
	await page.keyboard.press("Escape"); // 关闭幽灵补全/菜单，避免回车被菜单项拦截
	await expect(input).toHaveValue(text);
	await input.press("Enter");
}

test.describe("对话域深度回归（自包含）", () => {
	test("图片附件以 image_url 形式进入模型请求", async ({ page, appUrl, mockLlm }) => {
		// 给默认模型补上视觉能力声明（fixture 默认 models.json 未声明 input）
		const modelsPath = join(appUrl.stateDir, "agent", "models.json");
		const cfg = JSON.parse(readFileSync(modelsPath, "utf8"));
		cfg.providers.mock.models = [{ id: "mock-gpt", name: "Mock GPT", input: ["text", "image"] }];
		writeFileSync(modelsPath, JSON.stringify(cfg, null, 2), "utf8");

		// 合法 1x1 纯红 PNG（固定有效字节，避免损坏夹具被前端解码拒绝）
		const pngPath = join(appUrl.stateDir, "valid-red.png");
		const validPngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
		writeFileSync(pngPath, Buffer.from(validPngBase64, "base64"));

		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".lp-new-chat-primary").first()).toBeVisible({ timeout: 15_000 });
		const input = await openFreshChat(page);

		// 注意：上传图片会在输入框插入 @文件名 token，随后不能用 fill() 整框覆盖（会触发双向同步删除附件），应追加文本
		await page.locator('.inputbox input[type="file"]').first().setInputFiles(pngPath);
		await expect(input).toHaveValue(/valid-red\.png/, { timeout: 8_000 });
		await expect(page.locator("body")).not.toContainText("图片读取失败");

		const withToken = await input.inputValue();
		mockLlm.enqueue({ match: "IMG_CASE_SEND", text: "IMG_REPLY_CONFIRMED" });
		await input.fill(`${withToken} IMG_CASE_SEND 描述这张图`);
		await page.keyboard.press("Escape");
		await expect(input).toHaveValue(/valid-red\.png/);
		await input.press("Enter");

		await expect(page.locator("main")).toContainText("IMG_REPLY_CONFIRMED", { timeout: 15_000 });
		const hit = chatRequests(mockLlm).find((r) => JSON.stringify(r).includes("IMG_CASE_SEND"));
		expect(hit, "模型应收到含图片的消息请求").toBeTruthy();
		expect(JSON.stringify((hit as { messages: unknown }).messages)).toContain("image_url");
	});

	// 回归：SDK 内置 `/name` 发 session_info_changed 绕过宿主 renameSession，宿主订阅后同步内存标题并刷新侧栏行。
	test("/name 重命名写入会话转录并在刷新后侧栏持久化", async ({ page, appUrl, mockLlm }) => {
		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".lp-new-chat-primary").first()).toBeVisible({ timeout: 15_000 });
		mockLlm.enqueue({ match: "RN_BASE_Q", text: "RN_BASE_A" });
		const input = await openFreshChat(page);
		await sendText(page, input, "RN_BASE_Q 第一句");
		await expect(page.locator("main")).toContainText("RN_BASE_A", { timeout: 15_000 });

		const newName = "持久化标题阿尔法";
		await input.fill(`/name ${newName}`);
		await page.keyboard.press("Escape");
		await expect(input).toHaveValue(`/name ${newName}`);
		await input.press("Enter");

		// 1) 服务端会话转录必须写入 session_info 名称（权威持久化证据）
		const sessionsDir = join(appUrl.stateDir, "agent", "sessions");
		await expect
			.poll(
				() => {
					try {
						return listJsonlFiles(sessionsDir).some((f) => readFileSync(f, "utf8").includes(`"name":"${newName}"`));
					} catch {
						return false;
					}
				},
				{ timeout: 10_000 },
			)
			.toBe(true);

		// 2) 刷新页面后侧栏必须显示新名字（权威数据重载后不再受乐观缓存占位影响）
		await page.reload();
		await expect(page.locator(".lp-new-chat-primary").first()).toBeVisible({ timeout: 15_000 });
		await expect(page.locator(".lp-tree-session-item").filter({ hasText: newName }).first()).toBeVisible({
			timeout: 15_000,
		});
	});

	test("消息「编辑重问」产生新分支回复，断网恢复后无需刷新可继续对话", async ({ page, appUrl, mockLlm, context }) => {
		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".lp-new-chat-primary").first()).toBeVisible({ timeout: 15_000 });
		mockLlm.enqueue({ match: "ED_FIRST", text: "ED_FIRST_REPLY" });
		const input = await openFreshChat(page);
		await sendText(page, input, "ED_FIRST 原始问题");
		await expect(page.locator("main")).toContainText("ED_FIRST_REPLY", { timeout: 15_000 });

		const bubble = page.locator("main .msg").filter({ hasText: "ED_FIRST" }).first();
		await bubble.hover();
		const editBtn = page.locator("main button.msg-action", { hasText: "编辑重问" }).first();
		await expect(editBtn).toBeAttached({ timeout: 5_000 });
		await editBtn.click({ force: true });

		// 编辑重问会在原消息位置展开 textarea，初值为原问题
		const areas = await page.locator("main textarea:visible").all();
		let target: (typeof areas)[number] | undefined;
		for (const a of areas) {
			if ((await a.inputValue()).includes("ED_FIRST")) target = a;
		}
		expect(target, "点击编辑重问后应出现带原问题的编辑框").toBeTruthy();

		mockLlm.enqueue({ match: "ED_SECOND", text: "ED_SECOND_REPLY" });
		await target!.fill("ED_SECOND 修改后的问题");
		await target!.press("Control+Enter");
		await expect(page.locator("main")).toContainText("ED_SECOND_REPLY", { timeout: 15_000 });

		// 断网 → 恢复 → 不刷新页面继续发送
		await context.setOffline(true);
		await page.waitForTimeout(1200);
		expect(await page.evaluate(() => !navigator.onLine)).toBe(true);
		await context.setOffline(false);
		await page.waitForTimeout(2500);

		mockLlm.enqueue({ match: "NET_BACK_Q", text: "NET_BACK_REPLY_OK" });
		await expect(input).toBeEnabled({ timeout: 10_000 });
		await sendText(page, input, "NET_BACK_Q 网络恢复后消息");
		await expect(page.locator("main")).toContainText("NET_BACK_REPLY_OK", { timeout: 15_000 });
		// 编辑重问后的新分支历史在断网重连后保留
		await expect(page.locator("main")).toContainText("ED_SECOND_REPLY");
	});

	test("KEEL 通用引擎新对话可发送并收到回复", async ({ page, appUrl }) => {
		await page.goto(appUrl.baseUrl);
		await expect(page.locator(".lp-new-chat-engine-btn:visible").first()).toBeVisible({ timeout: 15_000 });
		await page.locator(".lp-new-chat-engine-btn:visible").first().click();
		await page.waitForTimeout(600);
		const keelRow = page.locator(".lp-new-chat-engine-row:visible").filter({ hasText: "KEEL" }).first();
		await expect(keelRow).toBeVisible({ timeout: 5_000 });
		await keelRow.click();
		await page.waitForTimeout(500);

		const input = await openFreshChat(page);
		await sendText(page, input, "KEEL_UNIVERSAL_SMOKE 回显测试");
		await expect(page.locator("main")).toContainText("KEEL_UNIVERSAL_SMOKE", { timeout: 15_000 });
		// MockAgentDriver 回显内容除原问题外应产生非空回复正文
		await expect
			.poll(
				async () =>
					(await page.locator("main").innerText()).replace(/KEEL_UNIVERSAL_SMOKE 回显测试/g, "").replace(/\s/g, "")
						.length,
				{ timeout: 10_000 },
			)
			.toBeGreaterThan(0);
	});
});
