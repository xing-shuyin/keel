/**
 * 一条 ACP 连接的**生命周期槽**：连接、引擎会话 id、原生子会话的活性事实，全归它。
 *
 * 为什么单独一层：这三样若挂在一次 `sendPrompt()` 的闭包里，回合结束就没有地址可查，
 * 宿主只能靠「把子行标成 unknown」收场。槽把「回合」与「连接」拆开；`release(reason)`
 * 是唯一关闭点。
 *
 * **连接寿命 = 对话寿命**：回合正常结束不关连接，`idle` 就是保活态（下一个回合直接复用
 * 同一条连接与进程，见 `acp-driver.ts` 的 `reusableGeneration()`）。只有四种情况会关：
 * 显式 `abort`、对话 `dispose`、连接意外断开（`connection-lost`）、被新引擎会话取代
 * （`superseded`）。因此这里**不设**一个单独的 `draining` 状态：那会是一个回合结束后
 * 永远进不去的旁路；关闭条件由上面四个入口显式回答。
 *
 * 本文件只做状态与所有权，不负责 `session/new` / `session/load` 的协商，也不发 RPC。
 */
import type { AgentSubagentInfo, AgentSubagentSink } from "../driver-base.js";
import type { AcpConnection } from "./connection.js";

/** `closed` → `opening` → `idle` → `prompting` → `idle`；`closed` 是唯一没有连接的状态，`release()` 后一定回到这里。 */
export type AcpSessionSlotState = "closed" | "opening" | "idle" | "prompting";

/** 当前引擎会话怎么来的：新建 / `session/load` 重放 / `session/resume` 复用。 */
export type AcpSessionOrigin = "none" | "fresh" | "replayed" | "reused";

export type AcpSessionReleaseReason = "abort" | "dispose" | "connection-lost" | "replay-end" | "superseded";

/** ACP `subagent_update.state` says the child is still working, or has not reported yet. */
export function isLiveAcpSubagent(info: AgentSubagentInfo): boolean {
	// A child announced by `session/load` is history: its `running` state is what the
	// recording said, not something this connection is executing right now.
	if (info.replaying) return false;
	const state = info.state?.state;
	return !state || state === "running" || state === "requires_action";
}

export class AcpSessionSlot {
	state: AcpSessionSlotState = "closed";
	origin: AcpSessionOrigin = "none";
	/** Set between `attachConnection()` and `release()`; null before/after. */
	connection: AcpConnection | null = null;
	/** The engine-side session id of the open connection (empty when closed). */
	sessionId = "";
	/** Native child transcripts on this connection, by child session id. */
	readonly subagentSinks = new Map<string, AgentSubagentSink>();
	/** Last announced labels/state per native child. */
	readonly subagentInfo = new Map<string, AgentSubagentInfo>();
	/** Native children that advertised `capabilities.cancel`. */
	readonly subagentCancel = new Set<string>();
	/** Diagnostics: why the last generation was closed. */
	lastReleaseReason: AcpSessionReleaseReason | null = null;

	private closing: Promise<void> | null = null;
	/** Armed when a turn's prompt settles: this generation may only be released from here. */
	private sealed: { promise: Promise<void>; resolve: () => void } | null = null;

	/**
	 * A close is starting: `closeBarrier()` resolves when it finishes. Called by the single
	 * close path (`release` in the driver) before the connection is torn down, so a new
	 * generation started in the same tick waits instead of racing `beginOpen()`.
	 */
	seal(): void {
		if (this.state === "closed" || this.sealed) return;
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		this.sealed = { promise, resolve };
	}

	/**
	 * What a new generation must await before `beginOpen()`, or `null` when the slot is
	 * already closed. It is deliberately **not** an `async` helper: callers keep their
	 * synchronous fast path (spawn right away) when there is nothing to wait for.
	 */
	closeBarrier(): Promise<void> | null {
		return this.sealed?.promise ?? this.closing;
	}

	/** Start a new connection generation. Only valid from `closed`. */
	beginOpen(origin: AcpSessionOrigin): void {
		if (this.state !== "closed") {
			throw new Error(`ACP session slot is not closed (state=${this.state})`);
		}
		this.connection = null;
		this.sessionId = "";
		this.clearChildren();
		this.origin = origin;
		this.lastReleaseReason = null;
		this.state = "opening";
	}

	attachConnection(connection: AcpConnection): void {
		if (this.state !== "opening" || this.connection) {
			throw new Error(`ACP session slot cannot attach a connection (state=${this.state})`);
		}
		this.connection = connection;
	}

	/** `session/new` / `load` / `resume` returned: the connection can take prompts. */
	opened(sessionId: string): void {
		if (this.state !== "opening") return;
		this.sessionId = sessionId;
		this.state = "idle";
	}

	beginPrompt(): void {
		if (this.state !== "idle") {
			throw new Error(`ACP session slot cannot start a prompt (state=${this.state})`);
		}
		this.state = "prompting";
	}

	/** The `session/prompt` request settled; the connection itself is still open. */
	endPrompt(): void {
		if (this.state === "prompting") this.state = "idle";
	}

	/**
	 * Native children this connection still owns work for. Replayed children are history,
	 * not live work — the host must not keep rows open for them.
	 */
	liveChildSessions(): string[] {
		const live: string[] = [];
		for (const [sessionId, info] of this.subagentInfo) {
			if (isLiveAcpSubagent(info)) live.push(sessionId);
		}
		return live;
	}

	/** The single source for "may this connection still be doing native-subagent work?". */
	hasLiveSubagents(): boolean {
		for (const info of this.subagentInfo.values()) {
			if (isLiveAcpSubagent(info)) return true;
		}
		return false;
	}

	clearChildren(): void {
		this.subagentSinks.clear();
		this.subagentInfo.clear();
		this.subagentCancel.clear();
	}

	/**
	 * The only place that closes a connection. Idempotent per generation: concurrent callers
	 * share one close; the slot is cleared and `closed` only after the callback settles.
	 */
	release(reason: AcpSessionReleaseReason, close: () => Promise<void>): Promise<void> {
		if (this.state === "closed" && !this.closing) return Promise.resolve();
		this.lastReleaseReason = reason;
		if (this.closing) return this.closing;
		this.closing = (async () => {
			try {
				await close();
			} finally {
				this.connection = null;
				this.sessionId = "";
				this.clearChildren();
				this.origin = "none";
				this.state = "closed";
				this.closing = null;
				const sealed = this.sealed;
				this.sealed = null;
				sealed?.resolve();
			}
		})();
		return this.closing;
	}
}
