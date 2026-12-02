import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { retainBuildAssets } from "./build-assets";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const buildId = process.env.KEEL_BUILD_ID ?? new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14);

/**
 * dev 时 /api、/ws 代理到哪个内核。默认 8788（`npm run dev` 自带的那条），但一个数据目录只允许
 * 一个内核：如果本机已经有一条内核在跑（比如 8787 的前台 dev），dev 前端就该直连它，而不是再拉
 * 第二条（会因实例锁起不来）。用 KEEL_DEV_PROXY_TARGET 覆盖。
 */
const PROXY_TARGET = process.env.KEEL_DEV_PROXY_TARGET ?? "http://localhost:8788";

function swBuildIdPlugin(id: string) {
	return {
		name: "sw-build-id",
		transformIndexHtml() {
			return [{ tag: "meta", attrs: { name: "pi-web-build-id", content: id }, injectTo: "head" as const }];
		},
		closeBundle() {
			const swPath = join(__dirname, "dist", "sw.js");
			if (existsSync(swPath)) {
				const content = readFileSync(swPath, "utf-8");
				writeFileSync(swPath, content.replace(/__BUILD_ID__/g, id), "utf-8");
			}
		},
	};
}

export default defineConfig({
	root: __dirname,
	base: "./",
	plugins: [react(), swBuildIdPlugin(buildId), retainBuildAssets(join(__dirname, "dist"))],
	define: {
		__BUILD_ID__: JSON.stringify(buildId),
	},
	build: {
		outDir: join(__dirname, "dist"),
		emptyOutDir: false,
		target: "es2022",
		rollupOptions: {
			output: {
				advancedChunks: {
					groups: [
						{ name: "react", test: /node_modules[\\/](react|react-dom)[\\/]/ },
						{
							name: "markdown",
							test: /node_modules[\\/](react-markdown|remark-gfm|remark-math|remark-breaks|rehype-highlight|rehype-raw|highlight\.js)[\\/]/,
						},
						{
							name: "math",
							test: /(?:node_modules[\\/](rehype-katex|katex)[\\/]|[\\/]markdown-math-renderer\.ts$)/,
						},
						{ name: "xterm", test: /node_modules[\\/]@xterm[\\/](xterm|addon-fit)[\\/]/ },
					],
				},
			},
		},
	},
	server: {
		port: 5173,
		proxy: {
			"/api": PROXY_TARGET,
			"/themes": PROXY_TARGET,
			"/plugins": PROXY_TARGET,
			"/plugins-api": PROXY_TARGET,
			"/plugins-shared": PROXY_TARGET,
			"/ws": {
				target: PROXY_TARGET.replace(/^http/, "ws"),
				ws: true,
				configure(proxy) {
					proxy.on("error", (_err, _req, socket) => {
						(socket as { destroy?: () => void } | undefined)?.destroy?.();
					});
					proxy.on("proxyReqWs", (_proxyReq, _req, socket) => {
						socket.on("error", () => {});
					});
				},
			},
		},
	},
});
