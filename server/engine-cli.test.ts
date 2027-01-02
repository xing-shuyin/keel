import { describe, expect, it } from "vitest";
import { resolveCliExecutableLaunch } from "./engine-cli.js";

describe("resolveCliExecutableLaunch（非 Windows 显式路径的 JS 脚本走 node 解释器）", () => {
	it("linux 下 .mjs / .js 显式路径由 node 执行，不依赖 shebang 与 +x 权限", () => {
		const l1 = resolveCliExecutableLaunch("/tmp/fake-codex.mjs", ["debug", "models", "--bundled"], {
			platform: "linux",
		});
		expect(l1.file).toBe(process.execPath);
		expect(l1.args).toEqual(["/tmp/fake-codex.mjs", "debug", "models", "--bundled"]);

		const l2 = resolveCliExecutableLaunch("/usr/local/bin/custom-cli.js", [], { platform: "linux" });
		expect(l2.file).toBe(process.execPath);
		expect(l2.args).toEqual(["/usr/local/bin/custom-cli.js"]);
	});

	it("普通原生二进制仍直接执行", () => {
		const l = resolveCliExecutableLaunch("/usr/local/bin/codex", ["--version"], { platform: "linux" });
		expect(l).toEqual({ file: "/usr/local/bin/codex", args: ["--version"] });
	});
});
