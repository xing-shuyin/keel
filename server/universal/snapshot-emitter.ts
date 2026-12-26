/**
 * 通用引擎的快照出帧模块：从 `universal-session.ts` 抽出的「出帧 + 合帧」这一块。
 *
 * 只搬运行态与流程，不改判定：发不发 / 全量还是增量仍由内核的出帧闸
 * （`server/core/runtime/domains/snapshots/channel.ts`）按每 sink 基线决定；本模块负责
 * 产 `SnapshotProduct`、扇出到 sink、以及节流窗口内的合帧。
 *
 * 会话状态与发送能力由组合根经窄端口注入（与 `session-ui-bridge.ts` / `approval-queue.ts`
 * 同一个 host 端口模式），本模块不 import `./universal-session`。
 */
import type { ServerMessage, UiState } from "../../shared/protocol.js";
import type { SnapshotProduct } from "../snapshot-channel.js";
import { buildSnapshotProduct, SnapshotSinkSet } from "../snapshot-sinks.js";

/** 合帧窗口（毫秒）：同一窗口内的多次出帧合并成一次，窗口内出现过 force 就升级为全量。 */
export const SNAPSHOT_INTERVAL_MS = 60;

/**
 * 快照出帧的宿主端口：会话状态与发送能力由组合根注入，模块只持有出帧自己的运行态
 * （出帧闸、合帧定时器句柄、待发全量标记）。
 */
export interface SnapshotEmitterHost {
	/** 当前会话状态（快照基线）：每帧现算，rev / version 的递增等副作用留在组合根。 */
	currentState: (conversationId?: string) => UiState;
	/** 宿主当前激活的对话 id（非活动会话收尾只发缓存帧）。 */
	activeConversationId?: () => string;
	/** 扇出发送（与 `UniversalSession.send` 同源）：非快照帧仍从组合根走这里。 */
	send: (msg: ServerMessage) => void;
	/** 已挂载的 sink，按挂载顺序（attach / detach 后取 live 集合）。 */
	sinks: () => Iterable<(msg: ServerMessage) => void>;
	/** 会话是否已销毁：销毁后不再出帧，也不再排帧。 */
	isDisposed: () => boolean;
	/** 每次真正执行出帧尝试后的信号（即使闸判定内容未变）：多端共享视图据此刷新宿主非活动对话。 */
	onFlushed?: () => void;
}

/** 把一份完整状态拆成出帧闸要的输入：light 参与内容键，messages 单独走（全量带上 / 增量切片）。 */
export function snapshotProductOf(state: UiState): SnapshotProduct {
	const { messages, ...light } = state;
	return buildSnapshotProduct(light, messages);
}

export class SnapshotEmitter {
	/**
	 * 出帧闸：每 sink 一份基线。按实例持有而不是模块级——同一个 `send` 在引擎热切换时会被复用，
	 * 基线跨引擎串用会错发增量。
	 */
	private readonly snapshots: SnapshotSinkSet;
	/** 合帧窗口内有人要求整包（已入列消息正文变了，增量装不下）时置位，出帧时清零。 */
	private pendingFullFrame = false;
	/** 合帧定时器句柄：`turn-finalize` 等宿主端口会读它 / 取消它。 */
	private timer: NodeJS.Timeout | null = null;

	constructor(private readonly host: SnapshotEmitterHost) {
		this.snapshots = new SnapshotSinkSet(() => host.sinks());
	}

	/** 合帧定时器句柄（读 = 还有没有待发帧；写 = 取消 / 接管）。 */
	get snapshotTimer(): NodeJS.Timeout | null {
		return this.timer;
	}

	set snapshotTimer(timer: NodeJS.Timeout | null) {
		this.timer = timer;
	}

	/** 后台会话的最终状态：只刷新客户端缓存，不改变活动会话。 */
	flushCacheSnapshot(state: UiState): void {
		if (this.host.isDisposed()) return;
		this.pushSnapshot(state, false, true);
		this.host.onFlushed?.();
	}

	/** 立即出帧：`forceFull` 跳过增量判定（全量重发）。销毁后直接返回。 */
	/** 非活动会话收尾只广播缓存帧（cacheOnly），不打断客户端正在查看的对话。 */
	flushConversationSnapshot(conversationId: string): void {
		this.flushSnapshot(false, conversationId, conversationId !== this.host.activeConversationId?.());
	}

	flushSnapshot(forceFull = false, conversationId?: string, cacheOnly = false): void {
		if (this.host.isDisposed()) return;
		this.pushSnapshot(this.host.currentState(conversationId), forceFull, cacheOnly);
		this.host.onFlushed?.();
	}

	/**
	 * 只给一个 sink 回帧（`get_state` / 重连）：`since` 是它自报持有的 rev。
	 * 这个 sink 不归本服务时退化为整包扇出。
	 */
	respondWithSnapshot(send: (msg: ServerMessage) => void, options: { since?: number; force?: boolean } = {}): void {
		if (this.host.isDisposed()) return;
		const state = this.host.currentState();
		// 没报 `since` = 客户端声明「我手上没有状态」：这一帧必须真发全量。
		const force = options.force ?? options.since === undefined;
		if (this.snapshots.pushTo(send, snapshotProductOf(state), { ...options, force }) === null)
			this.pushSnapshot(state, force);
	}

	/** 出帧：全量 / 增量的判定与拼帧都在闸里，这里只报「这一帧是什么内容」。 */
	pushSnapshot(state: UiState, forceFull: boolean, cacheOnly = false): void {
		this.snapshots.push(snapshotProductOf(state), { force: forceFull, cacheOnly });
	}

	/** 排一帧：窗口内首次调用起定时器，后续调用只做合并（force 累积升级为全量）。 */
	scheduleThrottledSnapshot(forceFull = false): void {
		this.pendingFullFrame ||= forceFull;
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			const force = this.pendingFullFrame;
			this.pendingFullFrame = false;
			this.flushSnapshot(force);
		}, SNAPSHOT_INTERVAL_MS);
	}

	/** 清掉合帧定时器（会话销毁时调用）：待发帧随实例一起作废。 */
	dispose(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}
}
