// 受控 ACP stdio 适配器（真机用例用）：广告 http MCP 能力，缓存 session/new·load 下发的 mcpServers，
// 每轮用**缓存里的** url + token 去打内置 MCP，并把 HTTP 状态码回报给用例。
//
// 这正是 #1303 的复现路径：适配器只在打开会话时读一次 mcpServers（真实 codex-acp 的行为），
// 复用连接时不会再读。用例据此断言「首轮 / 复用轮 / 空闲回收后」都是 200。
import readline from "node:readline";
import fs from "node:fs";

const logFile = process.env.FAKE_MCP_ACP_LOG;
const log = (s) => {
	if (logFile) fs.appendFileSync(logFile, `${Date.now()} ${s}\n`);
};

const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let seq = 0;
let cachedServers = [];
let pid = 0;

function internalServer() {
	return cachedServers.find((s) => typeof s?.url === "string" && /internal-mcp/.test(s.url)) ?? cachedServers[0];
}

async function probeMcp() {
	const server = internalServer();
	if (!server?.url) return "NO_SERVER";
	// ACP 的 headers 是 [{name, value}] 数组；也兼容对象写法。
	const headerPairs = Array.isArray(server.headers)
		? server.headers.map((h) => [h?.name ?? "", h?.value ?? ""])
		: Object.entries(server.headers ?? {});
	const headers = { "content-type": "application/json", ...Object.fromEntries(headerPairs) };
	try {
		const res = await fetch(server.url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: {},
			}),
		});
		return String(res.status);
	} catch (err) {
		return `ERR:${err?.message ?? err}`;
	}
}

rl.on("line", async (line) => {
	let m;
	try {
		m = JSON.parse(line);
	} catch {
		return;
	}
	if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) return;
	const { id, method, params } = m;
	log(`${method || "response"} id=${id ?? ""}`);
	try {
		if (method === "initialize") {
			pid = process.pid;
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: 1,
					agentCapabilities: {
						loadSession: true,
						mcpCapabilities: { http: true, sse: false },
						promptCapabilities: { text: true },
					},
					_meta: { steering: { supported: false } },
				},
			});
		} else if (method === "session/new") {
			cachedServers = params?.mcpServers ?? [];
			log(`session/new mcpServers=${cachedServers.length} pid=${pid}`);
			send({ jsonrpc: "2.0", id, result: { sessionId: `fake-mcp-${++seq}` } });
		} else if (method === "session/load" || method === "session/resume") {
			// 真实 codex-acp：session/load 会重新装 session state（含 mcpServers）
			cachedServers = params?.mcpServers ?? cachedServers;
			log(`${method} mcpServers=${cachedServers.length} pid=${pid}`);
			send({ jsonrpc: "2.0", id, result: { sessionId: params?.sessionId ?? `fake-mcp-${++seq}` } });
		} else if (
			method === "session/set_model" ||
			method === "session/set_config_option" ||
			method === "session/set_mode"
		) {
			send({ jsonrpc: "2.0", id, result: {} });
		} else if (method === "session/cancel") {
			if (id !== undefined) send({ jsonrpc: "2.0", id, result: null });
		} else if (method === "session/prompt") {
			const sid = params?.sessionId;
			const status = await probeMcp();
			log(`probe status=${status} pid=${pid}`);
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: `MCP_STATUS:${status} PID:${pid}` },
					},
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		} else if (id !== undefined) {
			send({ jsonrpc: "2.0", id, result: {} });
		}
	} catch (err) {
		log(`ERR ${err?.message}`);
		if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message || err) } });
	}
});

process.on("SIGTERM", () => process.exit(0));
