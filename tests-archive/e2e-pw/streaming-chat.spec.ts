import { chatRequests, expect, test } from "./fixtures.js";

test.describe("Mock LLM 全栈流式对话与工具调用 E2E", () => {
	test("发送消息后流式渲染 Markdown 回复", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({
			match: "请打个招呼",
			sticky: true,
			chunks: ["你好，", "这是来自 Mock LLM 的", " **流式回复**。"],
			delayMs: 20,
		});

		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		await textarea.fill("请打个招呼");
		const sendBtn = page.getByRole("button", { name: /发送/ });
		await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
		await sendBtn.click();

		await expect(page.locator("[data-chat-transcript]").getByText("请打个招呼")).toBeVisible();
		await expect(page.getByText(/这是来自 Mock LLM 的/)).toBeVisible({ timeout: 15_000 });
		await expect(page.getByText("流式回复")).toBeVisible();
		expect(chatRequests(mockLlm).length).toBeGreaterThanOrEqual(1);
	});

	test("Mock LLM 触发真实 read 工具调用并完成多轮闭环", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({
			toolCalls: [
				{
					id: "call_read_hello_1",
					name: "read",
					arguments: JSON.stringify({ path: "hello.ts" }),
				},
			],
		});
		mockLlm.enqueue({
			text: '已读取 hello.ts，其中导出了 greeting = "keel"。',
		});

		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		await textarea.fill("读取 hello.ts");
		const sendBtn = page.getByRole("button", { name: /发送/ });
		await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
		await sendBtn.click();

		await expect(page.getByText(/已读取 hello\.ts/)).toBeVisible({ timeout: 20_000 });
		expect(chatRequests(mockLlm).length).toBe(2);
	});

	test("Mock LLM 返回错误后前端保持可用且可恢复继续对话", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({
			match: "第一次触发错误",
			status: 400,
			errorBody: { error: { message: "Mock bad request", type: "invalid_request_error" } },
		});
		mockLlm.enqueue({
			match: "第二次恢复发送",
			sticky: true,
			text: "错误恢复后成功返回。",
		});

		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		const sendBtn = page.getByRole("button", { name: /发送/ });
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		await textarea.fill("第一次触发错误");
		await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
		await sendBtn.click();

		// 失败后输入框仍应恢复可用，允许继续发送下一条消息
		await expect(textarea).toBeEnabled({ timeout: 15_000 });
		await textarea.fill("第二次恢复发送");
		await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
		await sendBtn.click();

		await expect(page.getByText("错误恢复后成功返回。")).toBeVisible({ timeout: 15_000 });
	});

	test("手机视口 (390x844) 下整站渲染无横向溢出且可流式对话", async ({ page, appUrl, mockLlm }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		mockLlm.enqueue({
			text: "移动端流式回复正常。",
		});

		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		const sendBtn = page.getByRole("button", { name: /发送/ });
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
		);
		expect(overflow).toBe(false);

		await textarea.fill("手机端测试");
		await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
		await sendBtn.click();

		await expect(page.getByText("移动端流式回复正常。")).toBeVisible({ timeout: 15_000 });
		const overflowAfter = await page.evaluate(
			() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
		);
		expect(overflowAfter).toBe(false);
	});

	test("Mock LLM 触发真实 bash 工具执行并渲染结果", async ({ page, appUrl, mockLlm }) => {
		mockLlm.enqueue({
			toolCalls: [
				{
					id: "call_bash_echo_1",
					name: "bash",
					arguments: JSON.stringify({ command: "echo hello-from-bash" }),
				},
			],
		});
		mockLlm.enqueue({
			text: "bash 命令执行完成：hello-from-bash。",
		});

		await page.goto(appUrl.baseUrl);
		const textarea = page.locator(".inputbox textarea");
		const sendBtn = page.getByRole("button", { name: /发送/ });
		await expect(textarea).toBeEnabled({ timeout: 15_000 });

		await textarea.fill("运行 echo 命令");
		await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
		await sendBtn.click();

		await expect(page.getByText(/bash 命令执行完成：hello-from-bash/)).toBeVisible({ timeout: 20_000 });
		expect(chatRequests(mockLlm).length).toBe(2);
	});
});
