#!/usr/bin/env node
/**
 * 本地开发桌面壳的快捷入口（`npm run desktop:dev:hot`）。
 *
 * 和 `desktop:dev` 的区别只有一个：**前端不再全量重打**。
 * 桌面壳连的是 Vite 开发服务（5173，/api 与 /ws 代理到 8788），改 `web/src` 就是热更新；
 * 只有 `desktop/`、`browser/` 这些壳自己的源码变了才重新编译（按 mtime 判定，不无条件全量）。
 *
 * 顺序：壳产物是否过期 → 起 dev 栈（8788 + 5173，已在跑就复用）→ 把壳指向 Vite → 起 Electron。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_PORT = 8788;
const WEB_PORT = 5173;
const VITE_URL = `http://localhost:${WEB_PORT}`;

const log = (message) => console.log(`[keel dev] ${message}`);

function newestMtime(dirs, extensions) {
	let newest = 0;
	for (const dir of dirs) {
		const stack = [join(ROOT, dir)];
		while (stack.length) {
			const current = stack.pop();
			if (!existsSync(current)) continue;
			for (const entry of readdirSync(current, { withFileTypes: true })) {
				const full = join(current, entry.name);
				if (entry.isDirectory()) {
					if (entry.name === "node_modules" || entry.name === "dist") continue;
					stack.push(full);
					continue;
				}
				if (!extensions.some((ext) => entry.name.endsWith(ext))) continue;
				const { mtimeMs } = statSync(full);
				if (mtimeMs > newest) newest = mtimeMs;
			}
		}
	}
	return newest;
}

const STAMP_FILE = join(ROOT, "node_modules", ".keel-desktop-build-stamp");

/** 当前 HEAD：切分支会改内容但未必让 mtime 更新得更晚（比如切回旧提交），必须记下来比对。 */
function currentHead() {
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf-8" });
	return head.status === 0 ? head.stdout.trim() : "";
}

/**
 * 壳产物要不要重编译。两个判据缺一不可：
 * - 源码 mtime 比产物新（改了文件）；
 * - 或 HEAD 与上次编译时不同（切了分支 / 拉了新代码）——这一条是补上「壳比前端旧」的坑：
 *   preload 缺少前端调用的新方法时，界面会在 mount 阶段直接抛错。
 */
function desktopBuildStale() {
	const outputs = ["dist/desktop/main.js", "dist/desktop/preload.cjs"];
	if (outputs.some((file) => !existsSync(join(ROOT, file)))) return true;
	const head = currentHead();
	if (head) {
		let stamped = "";
		try {
			stamped = readFileSync(STAMP_FILE, "utf-8").trim();
		} catch {}
		if (stamped !== head) return true;
	}
	const oldest = Math.min(...outputs.map((file) => statSync(join(ROOT, file)).mtimeMs - 1500));
	const sources = newestMtime(["desktop", "browser"], [".ts", ".tsx", ".cts", ".css", ".js", ".html"]);
	return sources > oldest;
}

/** 编译成功才落印章：中途失败下次仍会重建。 */
function stampBuild() {
	const head = currentHead();
	if (!head) return;
	try {
		writeFileSync(
			STAMP_FILE,
			`${head}
`,
			"utf-8",
		);
	} catch {}
}

function run(command, args) {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(command, args, { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" });
		child.on("exit", (code) =>
			code === 0 ? resolveRun() : rejectRun(new Error(`${command} ${args.join(" ")} exited ${code}`)),
		);
		child.on("error", rejectRun);
	});
}

async function reachable(url) {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(1200) });
		return response.ok;
	} catch {
		return false;
	}
}

/**
 * 端口就绪的判据必须自己试 IPv4 和 IPv6：Vite 默认只绑 `::1`（Windows 上常见），
 * 而 Node 的 `localhost` 解析在这台机器上会先走 127.0.0.1，于是“服务已在跑”会被误判成没起。
 */
function portOpen(port) {
	const attempt = (host) =>
		new Promise((resolveAttempt) => {
			const socket = connect({ host, port });
			const done = (open) => {
				socket.destroy();
				resolveAttempt(open);
			};
			socket.setTimeout(1200, () => done(false));
			socket.once("connect", () => done(true));
			socket.once("error", () => done(false));
		});
	return attempt("127.0.0.1").then((open) => open || attempt("::1"));
}

/** 端口通了还不够：内核要能把 /api/health 答上来才算可用（两种地址都试）。 */
async function serverReady(port) {
	for (const host of ["127.0.0.1", "[::1]"]) {
		if (await reachable(`http://${host}:${port}/api/health`)) return true;
	}
	return false;
}

/**
 * 已在本机跑着的内核优先。一个数据目录只允许一个内核（实例锁），所有 dev 前端都该直连它，
 * 而不是再拉第二条——那会因为锁起不来，白等两分钟。
 */
async function findRunningKernel() {
	for (const port of [SERVER_PORT, 8787]) {
		if (await serverReady(port)) return port;
	}
	return null;
}

async function waitFor(check, label, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return true;
		await new Promise((r) => setTimeout(r, 500));
	}
	log(`${label} 在 ${Math.round(timeoutMs / 1000)}s 内没起来`);
	return false;
}

/** 只拉 Vite（前端热更新）；内核要么复用已有，要么交给 `npm run dev:server` 配套起的一条。 */
async function ensureVite(kernelPort) {
	if (await portOpen(WEB_PORT)) {
		log(`复用已运行的 Vite（${WEB_PORT}，代理到 ${kernelPort}）`);
		return true;
	}
	log(`${kernelPort} 已有内核，只拉 Vite（${WEB_PORT}）做前端热更新`);
	spawn("npm", ["run", "dev:web"], {
		cwd: ROOT,
		detached: true,
		stdio: "ignore",
		shell: process.platform === "win32",
		windowsHide: true,
		env: { ...process.env, KEEL_DEV_PROXY_TARGET: `http://localhost:${kernelPort}` },
	}).unref();
	return waitFor(() => portOpen(WEB_PORT), "vite", 60_000);
}

/** 一条内核都没有：拉完整的 dev 栈（server 8788 + vite）。 */
async function startFullDevStack() {
	log("本机没有在跑的内核，拉起完整 dev 栈：npm run dev（server 8788 + vite 5173）");
	spawn("npm", ["run", "dev"], {
		cwd: ROOT,
		detached: true,
		stdio: "ignore",
		shell: process.platform === "win32",
		windowsHide: true,
	}).unref();
	const okServer = await waitFor(() => serverReady(SERVER_PORT), "server", 120_000);
	const okWeb = await waitFor(() => portOpen(WEB_PORT), "vite", 60_000);
	return okServer && okWeb ? SERVER_PORT : null;
}

/**
 * 壳读的是自己的 browser settings（userData 下的 agentUrl）。
 * dev 下把目标钉在 Vite 上：HMR 生效，且 /api、/ws 由 Vite 代理到 8788。
 */
function pointShellAtVite() {
	const file = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "keel", "browser", "settings.json");
	if (!existsSync(file)) return;
	let settings;
	try {
		settings = JSON.parse(readFileSync(file, "utf-8"));
	} catch {
		return;
	}
	if (settings.agentUrl === VITE_URL) return;
	const previous = settings.agentUrl || "空";
	settings.agentUrl = VITE_URL;
	writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, "utf-8");
	log(`壳的 Agent 地址 ${previous} → ${VITE_URL}`);
}

function electronBinary() {
	const exe = process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron" : "electron";
	const full = join(ROOT, "node_modules", "electron", "dist", exe);
	return existsSync(full) ? full : null;
}

const stale = desktopBuildStale();
if (stale) {
	log("壳产物过期（源码改动或换了提交），重新编译 desktop/ + browser/");
	await run("npm", ["run", "build:desktop"]);
	stampBuild();
} else {
	log("壳产物是最新的，跳过编译");
}

if (!(await findRunningKernel().then(async (port) => (port ? ensureVite(port) : startFullDevStack().then(Boolean))))) {
	log("dev 栈没起来，先用 npm run dev 看下日志再试");
	process.exit(1);
}

pointShellAtVite();

const electron = electronBinary();
if (!electron) {
	log("没找到 electron（node_modules/electron/dist），先跑 npm install");
	process.exit(1);
}

log("启动 Electron（改 web/src 会热更新；改 desktop/ 或 browser/ 才需要重开）");
const shell = spawn(electron, [join(ROOT, "dist", "desktop", "main.js")], {
	cwd: ROOT,
	detached: true,
	stdio: "ignore",
	windowsHide: false,
});
shell.unref();
process.exit(0);
