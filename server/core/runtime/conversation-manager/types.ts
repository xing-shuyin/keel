/**
 * 统一对话管理模块的纯领域接口（只依赖窄端口，不 import 宿主运行时实现）。
 * 设计稿：design/2026-12-24-unified-conversation-management.md §2.2 / §2.3 / §2.6。
 */
import type { SessionCommandErrorCode, SessionCommandResult, SessionKey } from "../../../../shared/session.js";

export interface ResolvedOpenTarget {
	key: SessionKey;
	cwd?: string;
	conversationId?: string;
	sessionFile?: string;
	ownedHere: boolean;
	ownedByCurrentClient: boolean;
	elsewhere?: { owner: string; conversationId: string };
	channelBound?: boolean;
	supportsShared?: boolean;
	supportsTakeover?: boolean;
}

export interface OpenLocalOutcome {
	ok: boolean;
	code?: SessionCommandErrorCode;
	error?: string;
	key: SessionKey;
}

export interface OpenSharedOutcome {
	ok: boolean;
	code?: SessionCommandErrorCode;
	error?: string;
	conversationId?: string;
}

export interface TakeoverOutcome {
	ok: boolean;
	/** 端口内部已完成本地切换，opener 不再重复 openLocal。 */
	alreadyOpen?: boolean;
	code?: SessionCommandErrorCode;
	error?: string;
}

export interface OpenPorts {
	resolveTarget(
		cmd: import("../../../../shared/session.js").OpenSessionCommand,
	): Promise<ResolvedOpenTarget | undefined>;
	/** 关闭共享附着；传 exceptKey 时保留该 key 的共享附着（由端口自行处理）。 */
	closeShared(exceptKey?: SessionKey): Promise<void> | void;
	openLocal(target: ResolvedOpenTarget): Promise<OpenLocalOutcome>;
	openShared(target: ResolvedOpenTarget, readOnly: boolean | undefined): Promise<OpenSharedOutcome>;
	takeover(target: ResolvedOpenTarget): Promise<TakeoverOutcome>;
	isClosed(): boolean;
}

export interface OpenSessionOutcome {
	result: SessionCommandResult;
}

/** 管理 op 端口的返回：void / { ok:true } 视为成功；{ ok:false } 视为失败。 */
export type ManageOpOutcome = void | { ok?: boolean; code?: SessionCommandErrorCode; error?: string };

export interface ManagePorts {
	/** 可选：把入站 key（或 handleId 形态 id）解析成规范 SessionKey。 */
	resolveAlias?(key: SessionKey): SessionKey | undefined;
	close?(key: SessionKey): Promise<ManageOpOutcome> | ManageOpOutcome;
	delete?(key: SessionKey): Promise<ManageOpOutcome> | ManageOpOutcome;
	rename?(key: SessionKey, name: string): Promise<ManageOpOutcome> | ManageOpOutcome;
	pin?(key: SessionKey, pinned: boolean): Promise<ManageOpOutcome> | ManageOpOutcome;
	persist?(key: SessionKey): Promise<ManageOpOutcome> | ManageOpOutcome;
	detach?(key: SessionKey): Promise<ManageOpOutcome> | ManageOpOutcome;
	dismissFinished?(key: SessionKey | undefined): Promise<ManageOpOutcome> | ManageOpOutcome;
}
