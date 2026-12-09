import { Type } from "typebox";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	PI_HOST_OWNED_BUILTIN_EXTENSIONS,
	piBuiltinExtensionFactories,
} from "../../packages/keel/src/adapters/sdk/pi-builtin-extensions.js";
import { openTurnSession } from "../../packages/keel/src/adapters/sdk/session-opener.js";
import { applyAgentToolsGating } from "../../packages/keel/src/tool-catalog.js";
import { getSdkBuiltinExtensionFactories } from "../../server/sdk-builtin-extensions.js";

/**
 * #1133：pi 1.8 起 codemode / tool-search / mcp 都是**内置扩展**，只有 pi CLI 会把它们塞进
 * `extensionFactories`。宿主只传提示词扩展时，会话里没有 codemode / tool_search，
 * 于是 `exposure: "codemode"`（pi 与宿主桥的默认暴露方式）的 MCP 工具全部不可达 ——
 * 表现就是「pi 引擎没有 MCP 支持」。这组用例钉住两件事：
 * 1. 清单只有一个来源（pi 自己的 `builtInExtensions`），宿主只决定谁不加载；
 * 2. 真建一个会话，codemode / tool_search 确实注册进来了，而宿主接管的 mcp 没进来。
 */

const tempDirs: string[] = [];
async function makeTempDir(prefix = "pi-builtin-ext-"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}
afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("pi 内置扩展：清单单一来源", () => {
	it("从 pi 自己的 builtInExtensions 读出，宿主只剔除 mcp", async () => {
		const entries = await piBuiltinExtensionFactories();
		const names = entries.map((entry) => entry.name);

		expect(names).toContain("codemode");
		expect(names).toContain("tool-search");
		expect(names).toContain("llama.cpp");
		for (const owned of PI_HOST_OWNED_BUILTIN_EXTENSIONS) expect(names).not.toContain(owned);
		expect(PI_HOST_OWNED_BUILTIN_EXTENSIONS).toContain("mcp");

		// `replaceable` 是 pi 给的语义（第三方扩展注册同名工具/命令时顶替内置），别自己改口径。
		for (const entry of entries) {
			expect(entry.builtin).toBe(true);
			expect(typeof entry.factory).toBe("function");
		}
		expect(entries.find((entry) => entry.name === "codemode")?.replaceable).toBe(true);
	});

	it("服务端库存投影与清单同源：同名同工厂，只多一个 hidden", async () => {
		const [live, inventory] = await Promise.all([piBuiltinExtensionFactories(), getSdkBuiltinExtensionFactories()]);
		expect(inventory.map((entry) => entry.name)).toEqual(live.map((entry) => entry.name));
		for (const [index, entry] of inventory.entries()) {
			expect(entry.hidden).toBe(true);
			expect(entry.factory).toBe(live[index].factory);
		}
	});
});

describe("pi 内置扩展：真建会话", () => {
	it("会话里有 codemode / tool_search，且没有宿主接管的 mcp 扩展", async () => {
		const cwd = await makeTempDir();
		const agentDir = await makeTempDir();
		const opened = await openTurnSession({ cwd, agentDir });
		try {
			const session = opened.session as unknown as {
				getAllTools?: () => Array<{ name: string }>;
				getToolDefinition?: (name: string) => unknown;
			};
			const names = (session.getAllTools?.() ?? []).map((tool) => tool.name);
			expect(names).toContain("codemode");
			expect(names).toContain("tool_search");
			// pi 的 mcp 扩展会注册这几个资源工具；它没加载 = 连接方只有宿主桥，不会双连。
			expect(names).not.toContain("list_mcp_resources");
			expect(typeof session.getToolDefinition?.("codemode")).toBe("object");
		} finally {
			opened.dispose();
		}
	});

	/**
	 * MCP 工具从桥进来是 `customTools`（命名空间 `mcp__<服务器>`、默认 `codemode` 暴露）。
	 * 门控把非 `direct` 的它们从活跃集里拿掉是**故意的**：它们只能被 codemode 脚本调。
	 * 这条用例钉住「拿掉之后确实还有路」——codemode / tool_search 真的在会话里注册了。
	 */
	it("codemode 暴露的 MCP 工具被门控拿掉后仍有调用路径", async () => {
		const cwd = await makeTempDir();
		const agentDir = await makeTempDir();
		const mcpTool = (name: string, exposure: "codemode" | "deferred") => ({
			name,
			description: `${name} 描述`,
			parameters: Type.Unsafe<Record<string, unknown>>({ type: "object", properties: {} }),
			exposure,
			namespace: { name: "mcp__demo", description: "demo MCP" },
			execute: async () => "ok",
		});
		const opened = await openTurnSession({
			cwd,
			agentDir,
			customTools: [mcpTool("mcp__demo__echo", "codemode"), mcpTool("mcp__demo__slow", "deferred")],
		});
		try {
			const session = opened.session as unknown as Parameters<typeof applyAgentToolsGating>[0];
			// 门控：非 `direct` 的 MCP 工具从活跃集里拿掉（它们是 codemode / tool_search 的活），
			// 存在 `deferred` 时自动拉起 tool_search。
			applyAgentToolsGating(session, [], "standard");
			const active = session.getActiveToolNames();
			expect(active).toContain("codemode");
			expect(active).toContain("tool_search");
			expect(active).not.toContain("mcp__demo__echo");
			expect(active).not.toContain("mcp__demo__slow");
			// 用户关掉 codemode 开关就是真的关掉。
			applyAgentToolsGating(session, ["codemode"], "standard");
			expect(session.getActiveToolNames()).not.toContain("codemode");
		} finally {
			opened.dispose();
		}
	});
});
