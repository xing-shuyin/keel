/**
 * 过渡条（`chat.transition`）的收尾判据（唯一单源）。
 *
 * 存在的理由：三类过渡的**确认信号根本不同**，把它们写成一处 `target` 字符串比对，就会有一类永远
 * 等不到自己的信号——
 *
 * - `new_chat`：确认信号是**活动对话换了身份**。新建对话没有「目标路径」可等：在自己项目里点「+」
 *   根本不会有工作区切换，服务端也就不会发 `transition_progress … done`；拿 cwd 去比
 *   `sessionId` / `sessionFile` / `conversationId` 永远不成立，进度条只能停在 26%（`transition_tick`
 *   的 start 档上限）等 20 秒兜底——用户看到的就是「新建对话走到一半卡住了」（#1153）。
 *   所以发出时 `target` 记的是**发出前那条对话的 conversationId**：只要活动对话不再是它，就是到位了。
 * - `cwd`：工作区切换由服务端的 `transition_progress`（`phase: done` / `error`）收尾，这里不判。
 * - `session` / `conversation`：目标本身就是一个会话身份，按身份比对（含互为子串：路径 / 会话 id /
 *   会话文件可能是同一个东西的不同写法）。
 */

export interface TransitionConfirmState {
	conversationId?: string;
	sessionId?: string;
	sessionFile?: string;
}

export interface TransitionConfirmInput {
	kind: "cwd" | "session" | "new_chat" | "conversation";
	/** `new_chat` = 发出前的 conversationId；其余 = 目标会话身份。 */
	target: string;
	/** 没有会话态（还没握手完 / 刚断开）时不判：那时比对没有意义。 */
	state: TransitionConfirmState | null | undefined;
}

function normalize(value: string | undefined): string {
	return (value ?? "").trim().replace(/\\/g, "/").toLowerCase();
}

/** 这条过渡是不是已经到位了（到位后调用方清掉过渡条）。 */
export function transitionConfirmed(input: TransitionConfirmInput): boolean {
	const state = input.state;
	if (!state) return false;
	const target = normalize(input.target);
	if (!target) return false;
	if (input.kind === "cwd") return false;
	const cid = normalize(state.conversationId);
	if (input.kind === "new_chat") {
		// 换了一条对话 = 新建成功；还是原来那条（服务端复用了空白对话）则由 `new_chat_result` 与兜底计时收尾。
		return Boolean(cid) && cid !== target;
	}
	const sid = normalize(state.sessionId);
	const file = normalize(state.sessionFile);
	return (
		sid === target ||
		file === target ||
		cid === target ||
		(Boolean(sid) && (sid.includes(target) || target.includes(sid))) ||
		(Boolean(file) && (file.includes(target) || target.includes(file)))
	);
}
