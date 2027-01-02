import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// #1296：同一页面只能有一个 useChat() 实例。
// 每个 useChat() 都会建立一条同 clientId 的 WebSocket 连接；两个实例持有不同 cwd 时会交替
// setAppGlobals，导致共享会话切换时项目目录/侧栏焦点反复跳动，且向上翻页请求发到错误连接。
// 需要聊天状态的次级组件一律读 app-globals（useAppField / useAppGlobals）。

const SRC = join(process.cwd(), "web", "src");
const ALLOWED = new Set(["App.tsx"]);

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full);
	}
	return out;
}

/** 去掉注释，避免注释里提到的 `useChat()` 被当成调用点。 */
function stripComments(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** 代码里真正调用 useChat() 的次数（排除 `function useChat()` 声明）。 */
function callSites(text: string): number {
	return stripComments(text).match(/(?<!function )\buseChat\s*\(\s*\)/g)?.length ?? 0;
}

describe("single chat connection", () => {
	it("useChat() 只在 App.tsx 里调用一次", () => {
		const offenders: string[] = [];
		for (const file of walk(SRC)) {
			const rel = file.slice(SRC.length + 1).replace(/\\/g, "/");
			if (!callSites(readFileSync(file, "utf8"))) continue;
			if (!ALLOWED.has(rel)) offenders.push(rel);
		}
		expect(offenders).toEqual([]);
	});

	it("App.tsx 里 useChat() 恰好调用一次", () => {
		expect(callSites(readFileSync(join(SRC, "App.tsx"), "utf8"))).toBe(1);
	});
});
