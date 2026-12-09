/**
 * 导航 op 的目录（唯一声明「什么叫完成」的地方）。
 *
 * 一个 op = 一条会换掉「当前对话 / 当前工作区」的命令。它的生命周期由 `ops.ts` 统一管，
 * 这里只放**声明**：起始进度与文案、deadline、以及「哪一帧算落地」。
 *
 * 判据必须**只看帧**，不看 React 状态：帧是服务端给的唯一事实，读 `chat.state` 会受渲染时序影响
 * （同一 tick 内还没 apply），这正是以前「拿 cwd 去比会话身份、永远等不到」那类 bug 的温床。
 */
import type { MessageKey } from "../../../i18n/catalog";
import type { ServerMessage } from "../../../types";

/** 与 `WorkspaceTransitionState["kind"]` 同一套值：协议里 `transition_progress.kind` 就是这四个。 */
export type NavKind = "cwd" | "session" | "new_chat" | "conversation";

/** op 启动时从当前状态抄下来的「基线身份」：只用来判「换没换」。 */
export interface NavBaseline {
	conversationId?: string;
	sessionId?: string;
	sessionFile?: string;
	cwd?: string;
}

export interface NavSpec {
	kind: NavKind;
	/** 目标身份：`cwd` 是路径，`session` 是路径或会话 id，`conversation` 是对话 id，`new_chat` 为空。 */
	target: string;
	baseline: NavBaseline;
	/** 超时后重试：由入口闭包把原命令再发一次（幂等）。 */
	retry?: () => void;
}

export interface NavCatalogEntry {
	/** 启动时的进度与文案（与历史实现逐字一致，避免这一版改变观感）。 */
	start: { progress: number; textKey: MessageKey };
	/**
	 * 兜底预算：到点由 `ops` 收尾成 `timeout`（不是静默清除）。
	 * 20s 是历史口径；分档预算在「超时可见 + 重试」那一步再调。
	 */
	deadlineMs: number;
	/** 这一帧是不是「这个 op 的目标已经到位」。只看帧，不看状态。 */
	landed(spec: NavSpec, msg: ServerMessage): boolean;
	/** 这一帧是不是**发给这个 op** 的服务端进度/终态帧（别人的帧不许收掉本 op）。 */
	mine(spec: NavSpec, msg: ServerMessage): boolean;
}

export function normalizeNavTarget(value: string | undefined): string {
	return (value ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 目标与会话身份「对得上」：相等，或互为子串（路径 / sessionId / 文件路径常是同一对象的不同写法）。 */
function sameIdentity(target: string, candidate: string | undefined): boolean {
	if (!target || !candidate) return false;
	return target === candidate || candidate.includes(target) || target.includes(candidate);
}

function frameConversationId(msg: ServerMessage): string | undefined {
	switch (msg.type) {
		case "snapshot":
			return msg.state.conversationId;
		case "conversations":
			return msg.activeId;
		case "new_chat_result":
			return msg.conversationId;
		default:
			return undefined;
	}
}

export const NAV_CATALOG: Record<NavKind, NavCatalogEntry> = {
	cwd: {
		start: { progress: 14, textKey: "transitionSwitchWorkspace" },
		deadlineMs: 20_000,
		// 工作区切换只认服务端的 `transition_progress`（start/done/error）——落地即那条 done 帧。
		landed: () => false,
		mine: (spec, msg) =>
			msg.type === "transition_progress" &&
			msg.kind === "cwd" &&
			normalizeNavTarget(msg.target) === normalizeNavTarget(spec.target),
	},
	session: {
		start: { progress: 14, textKey: "transitionStreamingSession" },
		deadlineMs: 20_000,
		landed: (spec, msg) => {
			const target = normalizeNavTarget(spec.target);
			if (!target) return false;
			if (msg.type === "snapshot") {
				return (
					sameIdentity(target, normalizeNavTarget(msg.state.sessionId)) ||
					sameIdentity(target, normalizeNavTarget(msg.state.sessionFile)) ||
					sameIdentity(target, normalizeNavTarget(msg.state.conversationId))
				);
			}
			// 已缓存的会话切换走 `conversations` 帧（客户端命中缓存时甚至不置过渡态）。
			return msg.type === "conversations" && sameIdentity(target, normalizeNavTarget(msg.activeId));
		},
		mine: (spec, msg) =>
			msg.type === "transition_progress" &&
			msg.kind === "session" &&
			sameIdentity(normalizeNavTarget(spec.target), normalizeNavTarget(msg.target)),
	},
	conversation: {
		start: { progress: 35, textKey: "transitionSwitchConversation" },
		deadlineMs: 20_000,
		landed: (spec, msg) => {
			const target = normalizeNavTarget(spec.target);
			return Boolean(target) && normalizeNavTarget(frameConversationId(msg)) === target;
		},
		mine: (spec, msg) =>
			msg.type === "transition_progress" &&
			msg.kind === "conversation" &&
			normalizeNavTarget(msg.target) === normalizeNavTarget(spec.target),
	},
	new_chat: {
		start: { progress: 22, textKey: "transitionNewChat" },
		deadlineMs: 20_000,
		/**
		 * 新建对话的确认信号是**活动对话换了身份**（发出前那条的 id 记在 baseline 里）。
		 * 以前拿 cwd 去比 `sessionId` / `sessionFile` / `conversationId`：在自己项目里点「+」不换工作区，
		 * 服务端也就没有 `transition_progress … done` 可等，比对永不成立 → 进度条停在 26% 等 20 秒（#1153）。
		 */
		landed: (spec, msg) => {
			const id = normalizeNavTarget(frameConversationId(msg));
			if (!id) return false;
			return id !== normalizeNavTarget(spec.baseline.conversationId);
		},
		// 服务端目前不为 `new_chat` 发进度帧（下一步补 `runtime` / `done`）；来了就认。
		mine: (_spec, msg) => msg.type === "transition_progress" && msg.kind === "new_chat",
	},
};

/** 服务端终态帧：`done` = 成功，`error` = 失败。其余相位只是进度。 */
export function terminalPhaseOf(msg: ServerMessage): "done" | "error" | null {
	if (msg.type !== "transition_progress") return null;
	if (msg.phase === "done") return "done";
	if (msg.phase === "error") return "error";
	return null;
}
