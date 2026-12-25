export type * from "../../shared/protocol";

import type { FileEntry, SessionRow } from "../../shared/protocol";
export type { FileEntry };

/** 一个项目的会话行帧（`session_rows`，按项目归一化键存）：行列表 + 分页下界。 */
export interface SessionRowsFrame {
	requestId?: string;
	rows: SessionRow[];
	/** 服务端还有没发出来的行（被分页条数截过）：侧栏据此显示「显示更多」。 */
	hasMore?: boolean;
}

export type ConnStatus = "connecting" | "open" | "closed";

export interface FileListing {
	path: string;
	parent: string | null;
	entries: FileEntry[];
	truncated: boolean;
	absolute?: boolean;
}

export interface FileContent {
	path: string;
	name: string;
	kind: "image" | "video" | "audio" | "pdf" | "text" | "none";
	text: string;
	truncated: boolean;
	binary: boolean;
	lines: number;
	size: number;
}

export interface ToolStatus {
	toolCallId: string;
	toolName: string;
	isError: boolean;
	exitCode?: number;
	durationMs?: number;
}
