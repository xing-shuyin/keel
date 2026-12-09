import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
} from "@earendil-works/pi-coding-agent";

/**
 * pi 内置扩展清单的**唯一来源**（codemode / tool-search / llama.cpp / mcp）。
 *
 * pi 1.8 起把这几件从内核搬成了内置扩展，只有 CLI 的 `main` 会把它们放进
 * `resourceLoaderOptions.extensionFactories`。只调 SDK 建会话的宿主（本仓库）不传 = 会话里
 * 一个也没有：MCP 工具按 `exposure: "codemode"` 注册后**没有任何调用路径**（codemode 的
 * `searchTools()`、tool_search 的按需加载、`/mcp` 全随扩展一起缺席），表现就是
 * 「pi 引擎没有 MCP 支持」（issue #1133）。
 *
 * 清单本身不抄一份：从 pi 自己的 `dist/extensions/index.js: builtInExtensions` 读，我们只决定
 * 「谁在本宿主里不许加载」。唯一被拦下的是 `mcp` —— 连接层归宿主的 MCP 桥
 * （`server/mcp-bridge.ts`：热加载、exposure 校验、OAuth 接口、项目运行态）。放进 pi 的 mcp
 * 扩展会与桥**重复连同一批服务器**并抢注同名 `mcp__<server>__<tool>` 工具；桥注册的工具照样按
 * pi 的 exposure 语义暴露，所以 MCP 能力一点没少，只是连接方只有一个。
 */

export interface PiBuiltinExtension {
	name: string;
	factory: (pi: any) => void | Promise<void>;
	builtin: true;
	replaceable?: boolean;
}

/** 内置扩展里由宿主接管的那几个：不进会话，也不许用 settings 的 `+builtin:<name>` 拉回来。 */
export const PI_HOST_OWNED_BUILTIN_EXTENSIONS: readonly string[] = ["mcp"];

/** pi 内置扩展的入口文件（`builtInExtensions` 只从这里导出，包 `exports` 没开这条子路径）。 */
export function resolvePiExtensionsIndexPath(): string | null {
	try {
		const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
		const candidate = join(dirname(entry), "extensions", "index.js");
		if (existsSync(candidate)) return candidate;
	} catch {}
	return null;
}

/**
 * 深路径读不到（包换了产物布局、被打成单文件）时的兜底：根导出里能拿到的那两个。
 * 少 llama.cpp 但语义不变——`builtin: true` 的条目由 pi 的 package manager 解析
 * `builtin:<name>`，settings 的 `-builtin:<name>` 与 `--no-extensions` 照样能关。
 */
function fallbackFactories(): PiBuiltinExtension[] {
	return [
		{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
		{ name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
		{ name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
	];
}

let cached: Promise<PiBuiltinExtension[]> | null = null;

/** 本宿主该装进会话的 pi 内置扩展（已剔除宿主接管的那些）。进程内只解析一次。 */
export function piBuiltinExtensionFactories(): Promise<PiBuiltinExtension[]> {
	cached ??= load();
	return cached;
}

async function load(): Promise<PiBuiltinExtension[]> {
	const entries = await readPiBuiltins();
	return entries.filter((entry) => !PI_HOST_OWNED_BUILTIN_EXTENSIONS.includes(entry.name));
}

async function readPiBuiltins(): Promise<PiBuiltinExtension[]> {
	const indexPath = resolvePiExtensionsIndexPath();
	if (indexPath) {
		try {
			const mod = (await import(pathToFileURL(indexPath).href)) as {
				builtInExtensions?: Array<{ name?: unknown; factory?: unknown; replaceable?: unknown }>;
			};
			const list = Array.isArray(mod.builtInExtensions) ? mod.builtInExtensions : [];
			const entries = list
				.filter(
					(ext): ext is { name: string; factory: (pi: any) => void | Promise<void>; replaceable?: boolean } =>
						typeof ext?.name === "string" && ext.name.length > 0 && typeof ext.factory === "function",
				)
				.map((ext) => ({
					name: ext.name,
					factory: ext.factory,
					builtin: true as const,
					...(ext.replaceable === true ? { replaceable: true } : {}),
				}));
			if (entries.length > 0) return entries;
		} catch {}
	}
	return fallbackFactories();
}
