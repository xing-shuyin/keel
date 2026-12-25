import type { ModelErrorReport } from "./model-error-types.js";
import type { NativeCliConversation } from "./protocol-native-cli.js";
import type { EngineId } from "./protocol.js";

export interface ConversationSummary {
	engine?: EngineId;
	nativeCli?: NativeCliConversation;
	independent?: boolean;
	id: string;
	title: string;
	cwd: string;
	messageCount: number;
	isStreaming: boolean;
	completionPending?: boolean;
	isSubagent: boolean;
	/** 接续自哪条对话 / 哪个引擎（跨引擎交接的出处，左栏据此显示徽标）。 */
	handoffFrom?: { conversationId: string; engine: string };
	/** Native subagent sessions are view only: the client cannot prompt them. */
	readOnly?: boolean;
	agentPreset?: string;
	presetLocked?: boolean;
	/** 私聊会话绑定的 Bot（普通对话 + Bot 身份）；普通对话/群任务无此字段。 */
	botId?: string;
	botName?: string;
	error?: string;
	/** 左栏悬停提示用的错误分类摘要（原文仍在 `error`；判据见 `server/model-error.ts`）。 */
	errorInfo?: ModelErrorReport;
	canceled?: boolean;
	/**
	 * 子代理完成证据的裁决：服务端已经用子代理自己的转录核对过它自报的文件/命令。
	 * `unverified`/`partial`/`blocked` 要在左栏显式标出来，别让「没验证」看起来像「已验证」。
	 */
	subagentVerdict?: "pass" | "partial" | "unverified" | "blocked";
	parentId?: string;
	model?: string;
	thinkingLevel?: string;
	sessionId?: string;
	sessionFile?: string;
	hasQuestion?: boolean;
	questionId?: string;
	questionTitle?: string;
	isEphemeral?: boolean;
	/** 带家谱的持久子会话（`kind: "child"` + `parentId`）：固定占一行、客户端把 × 当「删除会话」。 */
	subagentChild?: boolean;
	pinned?: boolean;
	hasUserTerminals?: boolean;
	forkFrom?: {
		conversationId: string;
		messageId?: string;
		title?: string;
	};
	/**
	 * 该会话是从别的会话分叉出来的（角标用）。
	 * `forkFrom` 只活在内存里，重启/重开后只能靠会话文件头的 `parentSession` 推出来，
	 * 所以客户端判角标要同时看 `forkFrom || forked`。
	 */
	forked?: true;
	/**
	 * 左栏排序/显示用的**用户创作时间**（最后一个回合的起始、带时间的改名）。
	 * **「本次被打开」与「回合收尾」都不算编辑**：对话对象物化的时刻（`ConversationMeta.lastActiveAt`）、
	 * 引擎把话说完都不往这里写，否则点开 / 跑完一条会话就会把它顶到最上面。缺省 = 这条对话还没有过用户编辑，
	 * 客户端按它已有的位置排。
	 */
	modified?: number;
	/** 会话侧的「用户创作时间」（同 `SessionSummary.editedAt`）：两个行族用同一个排序键。 */
	editedAt?: number;
	/** 渠道插件 ID（`qq` / `wechat` …）：渠道会话在左栏显示渠道标签。 */
	channel?: string;
}

export interface ElsewhereRunning {
	/** 托管该对话的引擎（左栏行首按它显示引擎图标）。 */
	engine?: EngineId;
	/** 渠道插件 ID（渠道会话行显示 QQ 等标签；与转录里的 `keel/channel` 同源）。 */
	channel?: string;
	independent?: boolean;
	forked?: boolean;
	title: string;
	cwd: string;
	isStreaming: boolean;
	sessionFile?: string;
	owner?: string;
	convId?: string;
	/** 稳定会话 UUID（区别于持有方内部的局部 convId），用于跨端稳定定位同一行。 */
	sessionId?: string;
	hasQuestion?: boolean;
	questionTitle?: string;
	pseudo?: boolean;
	ownerOffline?: boolean;
	/** 子代理行：挂到同一持有方的父对话行下面（只读查看） */
	isSubagent?: boolean;
	/** 父对话在持有方内部的 id；客户端拼成 `elsewhere:<owner>:<parentId>` 认父行 */
	parentId?: string;
	/** 子代理父会话的稳定 SessionKey（跨端不用局部 parentId 猜父行）。 */
	parentSessionKey?: import("./session.js").SessionKey;
}
