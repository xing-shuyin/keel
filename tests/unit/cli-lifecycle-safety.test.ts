import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../../bin/keel.mjs", import.meta.url), "utf8");

function functionSource(name: string) {
	const start = source.indexOf(`function ${name}(`);
	const end = source.indexOf("\n}", start);
	if (start < 0 || end < 0) throw new Error(`Missing CLI function: ${name}`);
	return source.slice(start, end + 2);
}

function processCheck({
	image = "node.exe",
	commandLine = "node C:/keel/dist/server/index.js",
	name,
}: { image?: string; commandLine?: string; name?: string } = {}) {
	return runInNewContext(`${functionSource("isWinServiceProcess")}\nisWinServiceProcess(42, name)`, {
		name,
		SERVER_ENTRY: "C:/keel/dist/server/index.js",
		SDK_HOOK: "C:/keel/dist/server/resolve-global-sdk.js",
		WIN_SERVICE_IMAGE_RE: /^(powershell|pwsh|node)\.exe$/i,
		winPidImageName: () => image,
		winPidCommandLine: () => commandLine,
		winServiceScriptPaths: (value: string) => [
			`C:\\Users\\test\\AppData\\Roaming\\pi-web-ui\\${value}.ps1`,
			`C:\\Users\\test\\AppData\\Roaming\\pi-web-ui\\${value}-shortcut.ps1`,
		],
	}) as boolean;
}

describe("CLI lifecycle safety", () => {
	it("accepts a Windows process only when its command line belongs to this installation", () => {
		expect(processCheck()).toBe(true);
		expect(processCheck({ commandLine: "node C:/other/server.js" })).toBe(false);
		expect(
			processCheck({ commandLine: "node --import C:/keel/dist/server/resolve-global-sdk.js C:/other/server.js" }),
		).toBe(false);
		expect(processCheck({ commandLine: "" })).toBe(false);
		expect(processCheck({ image: "python.exe" })).toBe(false);
	});

	it("recognizes the watchdog script for the selected service name", () => {
		expect(
			processCheck({
				image: "powershell.exe",
				commandLine: 'powershell -File "C:\\Users\\test\\AppData\\Roaming\\pi-web-ui\\custom.ps1"',
				name: "custom",
			}),
		).toBe(true);
		expect(
			processCheck({
				image: "powershell.exe",
				commandLine: 'powershell -File "C:\\Users\\test\\AppData\\Roaming\\pi-web-ui\\custom.ps1"',
				name: "other",
			}),
		).toBe(false);
	});

	it("recognizes the desktop-shortcut shell that wrote the pid file (issue #1078)", () => {
		// 快捷方式那份脚本叫 `<name>-shortcut.ps1`，字符串上并不包含 `<name>.ps1`；
		// 只认后者时 `keel stop` 会打印「无法核实 PID」并跳过强杀。
		expect(
			processCheck({
				image: "pwsh.exe",
				commandLine:
					'"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\\Users\\test\\AppData\\Roaming\\pi-web-ui\\pi-web-ui-shortcut.ps1"',
				name: "pi-web-ui",
			}),
		).toBe(true);
		expect(
			processCheck({
				image: "pwsh.exe",
				commandLine: '-File "C:\\Users\\test\\AppData\\Roaming\\pi-web-ui\\other-shortcut.ps1"',
				name: "pi-web-ui",
			}),
		).toBe(false);
	});

	it("stops both launch shells as stray watchdogs, using the same script list", () => {
		const calls: string[][] = [];
		runInNewContext(`${functionSource("stopStrayWindowsWatchdogs")}\nstopStrayWindowsWatchdogs("pi-web-ui")`, {
			psQuote: (value: string) => `'${value.replace(/'/g, "''")}'`,
			winServiceScriptPaths: (name: string) => [`C:\\svc\\${name}.ps1`, `C:\\svc\\${name}-shortcut.ps1`],
			winPowershell: () => "pwsh.exe",
			spawnSync: (cmd: string, args: string[]) => {
				calls.push([cmd, ...args]);
				return { status: 0, stdout: "" };
			},
			Number,
			run: () => undefined,
		});
		const script = calls[0]?.join(" ") ?? "";
		expect(script).toContain("C:\\svc\\pi-web-ui.ps1");
		expect(script).toContain("C:\\svc\\pi-web-ui-shortcut.ps1");
		expect(script).toContain(" -or ");
	});

	it.each(["abc", "0", "65536", "12.5"])("rejects invalid lifecycle port %s", (port) => {
		const fail = vi.fn((message: string) => {
			throw new Error(message);
		});
		expect(() =>
			runInNewContext(`${functionSource("resolvedServicePort")}\nresolvedServicePort({ port })`, {
				port,
				process: { env: {} },
				readInstalledServiceEnv: () => ({}),
				fail,
				ZH: false,
			}),
		).toThrow("Invalid port");
	});

	it("stops stray watchdogs before the port fallback so they cannot respawn the server", () => {
		const body = functionSource("stopWinInstance");
		expect(body.indexOf("stopStrayWindowsWatchdogs(name)")).toBeLessThan(body.indexOf("winListeningPidsOnPort(port)"));
		expect(body).toContain("killWinServicePid(lpid)");
	});
});
