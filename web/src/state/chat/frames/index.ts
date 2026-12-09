/**
 * 帧路由：**唯一的派发点**。
 *
 * 合并表按域拆在 `frames/*.ts` 里（会话 / 列表 / 模型 / 交互 / 插件 / 终端），这里只做两件事：
 * 把表拼起来、把一帧交给对应的处理器。没登记的帧类型返回 `false`，由调用方记一条 debug
 * （issue #980 的口径：不静默吞掉，也不刷屏）。
 *
 * 新增一种服务端帧 = 在某个域文件里加一个键；`FrameHandlerMap` 是 `ServerMessage["type"]` 的映射类型，
 * 拼错或漏类型都过不了 `npm run typecheck`。
 */
import type { ServerMessage } from "../../../types";
import { interactionsFrames } from "./interactions";
import { listsFrames } from "./lists";
import { modelsFrames } from "./models";
import { pluginsFrames } from "./plugins";
import { sessionFrames } from "./session";
import { terminalFrames } from "./terminal";
import type { FrameContext, FrameHandlerMap } from "./types";

const handlers: FrameHandlerMap = {
	...sessionFrames,
	...listsFrames,
	...modelsFrames,
	...interactionsFrames,
	...pluginsFrames,
	...terminalFrames,
};

/** 处理一帧；`false` = 没有域认领它（调用方决定怎么记）。 */
export function dispatchFrame(ctx: FrameContext, msg: ServerMessage): boolean {
	const handler = (handlers as Record<string, unknown>)[msg.type] as
		((context: FrameContext, message: ServerMessage) => void) | undefined;
	if (!handler) return false;
	handler(ctx, msg);
	return true;
}

/** 诊断用：这张表收了多少种帧（与协议里的帧类型数量对不上时，说明有新帧还没接）。 */
export function handledFrameCount(): number {
	return Object.keys(handlers).length;
}
