/**
 * A 档真机：**进程内**的真 `UniversalAgentService` 席位（不是 mock 假服务）。
 *
 * 和 B 档（真进程 + 真浏览器）比：这里不读 `dist/`、不拉浏览器、不写死端口，直接把真服务端
 * 对象图（`UniversalAgentService` → `UniversalSession` → 出帧 / 回合 / 队列 / 快照投影）跑起来，
 * 只把**引擎**换成可控驱动（`MockAgentDriver` 的子类：想让它吐工具就吐工具，想让它挂着就挂着）。
 *
 * 所以它默认就在 `npm test` 里跑（秒级），也是回归「服务端行为」的首选：
 * 队列落哪个、文案说什么、能力位读谁的、回合什么时候收口——都不用起浏览器就能钉死。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DispatchSession } from "../../core/runtime/engine-service.js";
import type { ToolBridgeEngineId } from "../../../shared/protocol.js";
import type { UiState } from "../../../shared/protocol-ui.js";
import { MockAgentDriver } from "../../universal/drivers/mock-driver.js";
import type { DriverFactory } from "../../universal/engine-seat-service.js";
import { UniversalAgentService } from "../../universal/universal-service.js";
import { foldServerState, noticeTexts, waitUntil, type CapturedFrame } from "./frames.js";

export interface RealSeatOptions {
	/** 服务进程的引擎 id（决定席位落哪套驱动命名空间）；默认 `claude`。 */
	engine?: ToolBridgeEngineId;
	/** 造驱动：不传就用 `MockAgentDriver`（默认不注入 steer，即 `steer: false`）。 */
	driverFactory?: DriverFactory;
	/** 席位 clientId，默认 `real-seat`。 */
	clientId?: string;
	/** 工作目录；不传则开一个临时目录（用例之间互不影响）。 */
	cwd?: string;
	/** 内置 MCP 的 HTTP 地址（真机用例里由用例自己起 express 路由挂 `mountInternalMcpRoute`）。 */
	internalMcpUrl?: () => string | null;
}

/** attach 出来的席位：`DispatchSession` 的可选成员在真席位上都存在，这里按可用性放宽成必填。 */
export type RealSeatSession = DispatchSession & {
	getCapabilities?: () => { steer?: boolean } & Record<string, unknown>;
	activeConversationId?: () => string;
	newChat?: (botId?: string, reuseEmpty?: boolean, botName?: string) => unknown;
};

export interface RealSeat {
	service: UniversalAgentService;
	session: RealSeatSession;
	/** 该席位收到的**全部**出帧（`snapshot` / `snapshot_delta` / `notice` / …）。 */
	frames: CapturedFrame[];
	/** 折叠当前状态（见 `foldServerState`：只用 `snapshot` 会读到开局那份空状态）。 */
	state(): UiState | undefined;
	/** 到目前为止的提示文案（队列落点、能力位之类的行为断言常看它）。 */
	notices(): string[];
	waitFor(predicate: () => boolean | Promise<boolean>, opts?: { timeoutMs?: number; label?: string }): Promise<void>;
	dispose(): Promise<void>;
}

/**
 * 起一个真实的通用引擎席位。
 *
 * ```ts
 * const seat = await startRealSeat({ driverFactory: (cwd) => new MyDriver(cwd) });
 * await seat.session.prompt("跑个工具");
 * expect(seat.notices()).toContain("已加入排队，将在当前回复生成完成后自动发送");
 * await seat.dispose();
 * ```
 */
export async function startRealSeat(opts: RealSeatOptions = {}): Promise<RealSeat> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "keel-real-seat-"));
	const cwd = opts.cwd ?? path.join(root, "work");
	const dataDir = path.join(root, "data");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(dataDir, { recursive: true });

	const frames: CapturedFrame[] = [];
	const service = new UniversalAgentService({
		cwd,
		dataDir,
		engine: opts.engine ?? "claude",
		driverFactory: opts.driverFactory ?? ((dir: string) => new MockAgentDriver(dir)),
		...(opts.internalMcpUrl ? { internalMcpUrl: opts.internalMcpUrl } : {}),
	});
	const session = (await service.attach(opts.clientId ?? "real-seat", (msg) => {
		frames.push(msg as CapturedFrame);
	})) as RealSeatSession;

	const dispose = async () => {
		await service.disposeAll().catch(() => {});
		try {
			fs.rmSync(root, { recursive: true, force: true });
		} catch {
			// Windows 句柄释放稍滞后：临时目录交给系统清理，不阻塞用例退出。
		}
	};

	return {
		service,
		session,
		frames,
		state: () => foldServerState(frames),
		notices: () => noticeTexts(frames),
		waitFor: (predicate, o) => waitUntil(predicate, o),
		dispose,
	};
}
