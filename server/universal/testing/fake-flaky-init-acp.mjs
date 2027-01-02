// 受控 ACP 适配器（#1299 真机用例）：按需在 initialize 握手时「卡住」，用来复现偶发初始化超时。
//
// 环境变量：
//   FAKE_ACP_LOG          追加日志（每行一次方法调用）
//   FAKE_ACP_HANG_MODE    "first" = 只有第一个进程卡住；"always" = 每个进程都卡住；不设 = 不卡
//   FAKE_ACP_HANG_STATE   记录「已经卡过一次」的标记文件（进程间共享）
import readline from "node:readline";
import fs from "node:fs";

const logFile = process.env.FAKE_ACP_LOG;
const hangMode = process.env.FAKE_ACP_HANG_MODE ?? "";
const hangState = process.env.FAKE_ACP_HANG_STATE ?? "";

const log = (s) => {
	if (logFile) fs.appendFileSync(logFile, `${Date.now()} ${s}\n`);
};

function shouldHang() {
	if (hangMode === "always") return true;
	if (hangMode !== "first") return false;
	try {
		if (fs.existsSync(hangState)) return false;
		fs.writeFileSync(hangState, String(process.pid), "utf8");
		return true;
	} catch {
		return false;
	}
}

const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let seq = 0;

rl.on("line", (line) => {
	let m;
	try {
		m = JSON.parse(line);
	} catch {
		return;
	}
	if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) return;
	const { id, method, params } = m;
	log(`${method || "response"} id=${id ?? ""} pid=${process.pid}`);
	if (method === "initialize") {
		if (shouldHang()) {
			log(`initialize HANG pid=${process.pid}`);
			return; // 故意不回：复现握手超时
		}
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentCapabilities: {
					loadSession: false,
					promptCapabilities: { text: true },
				},
				_meta: { steering: { supported: false } },
			},
		});
		return;
	}
	if (method === "session/new") {
		send({ jsonrpc: "2.0", id, result: { sessionId: `fake-flaky-${++seq}` } });
		return;
	}
	if (method === "session/prompt") {
		const text = (params?.prompt ?? []).map((c) => c.text ?? "").join("");
		log(`prompt received pid=${process.pid}`);
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params?.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `TURN_OK:${text}` },
				},
			},
		});
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}
	if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
});

process.on("SIGTERM", () => process.exit(0));
