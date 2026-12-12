/**
 * 一条 ACP 连接的**生命周期槽**：连接、引擎会话 id、原生子会话的活性事实，全归它。
 *
 * 为什么单独一层：这三样若挂在一次 `sendPrompt()` 的闭包里，回合结束就没有地址可查，
 * 宿主只能靠「把子行标成 unknown」收场。槽把「回合」与「连接」拆开；`release(reason)`
 * 是唯一关闭点。
 *
 * **连接寿命 = 对话寿命**：回合正常结束不关连接，`idle` 就是保活态（下一个回合直接复用
 * 同一条连接与进程，见 `acp-driver.ts` 的 `reusableGeneration()`）。只有四种情况会关：
 * 显式 `abort`（含被取消的回合）、对话 `dispose`、连接意外断开（`connection-lost`）、
 * 被新引擎会话取代（`superseded`），以及**空闲到期回收**（`idle-reap`，见
 * `KEEL_ACP_IDLE_REAP_MS`）。因此这里**不设**一个单独的 `draining` 状态：那会是
 * 一个回合结束后永远进不去的旁路；关闭条件由上面这几个入口显式回答。
 *
 * 活性只有 `liveChildSessions()` 一个出口（槽 → 驱动 → 宿主同一条链路）：
 * 「谁还活着」不在这里之外再算第二份。
 *
 * 本文件只做状态与所有权，不负责 `session/new` / `session/load` 的协商，也不发 RPC。
 */
import type { AgentSubagentInfo, AgentSubagentSink } from "../driver-base.js";
import type { AcpConnection } from "./connection.js";

/** `closed` → `opening` → `idle` → `prompting` → `idle`；`closed` 是唯一没有连接的状态，`release()` 后一定回到这里。 */
export type AcpSessionSlotState = "closed" | "opening" | "idle" | "prompting";

/** 当前引擎会话怎么来的：新建 / `session/load` 重放 / `session/resume` 复用。 */
export type AcpSessionOrigin = "none" | "fresh" | "replayed" | "reused";

export type AcpSessionReleaseReason =
	"abort" | "dispose" | "connection-lost" | "idle-reap" | "replay-end" | "superseded";

/**
 * 多久没有新帧就不算「还在跑」。没有这条，一个只被公告过、之后再也不更新的幽灵子代理会
 * 永久算活：回合收尾不肯 settle、孤儿调用不肯收、连接也永远没有回收的理由。
 */
export const ACP_SUBAGENT_STALE_MS = 15 * 60_000;

/** ACP `subagent_update.state` says the child is still working, and it reported recently enough to believe. */
export function isLiveAcpSubagent(
	info: AgentSubagentInfo,
	lastSeenAt: number,
	now = Date.now(),
	staleAfterMs = ACP_SUBAGENT_STALE_MS,
): boolean {
	// A child announced by `session/load` is history: its `running` state is what the
	// recording said, not something this connection is executing right now.
	if (info.replaying) return false;
	const state = info.state?.state;
	if (state && state !== "running" && state !== "requires_action") return false;
	return now - lastSeenAt < staleAfterMs;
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
	/** Last frame time per native child; the staleness clock of `isLiveAcpSubagent` lives with the info. */
	readonly subagentSeenAt = new Map<string, number>();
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

	/** 公告/更新一个原生子会话；信息、取消能力与活性时钟只有这一个写入口。 */
	noteChild(sessionId: string, info: AgentSubagentInfo, now = Date.now()): void {
		this.subagentInfo.set(sessionId, info);
		this.subagentSeenAt.set(sessionId, now);
		if (info.capabilities?.cancel) this.subagentCancel.add(sessionId);
		else this.subagentCancel.delete(sessionId);
	}

	/**
	 * Native children this connection still owns work for — the **single** answer to
	 * "is this connection still doing subagent work?". Replayed children are history, and a
	 * child that stopped reporting is not work either.
	 */
	liveChildSessions(now = Date.now()): string[] {
		const live: string[] = [];
		for (const [sessionId, info] of this.subagentInfo) {
			if (isLiveAcpSubagent(info, this.subagentSeenAt.get(sessionId) ?? Number.NEGATIVE_INFINITY, now)) {
				live.push(sessionId);
			}
		}
		return live;
	}

	clearChildren(): void {
		this.subagentSinks.clear();
		this.subagentInfo.clear();
		this.subagentSeenAt.clear();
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
