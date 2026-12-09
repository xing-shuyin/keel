export function mergeRecalledDraft(current: string, recalled: string): string {
	if (!recalled) return current;
	if (!current.trim()) return recalled;
	return `${current.replace(/\s+$/, "")}\n${recalled}`;
}

/**
 * 草稿里那条附件引用的形状：`path` / `name` 可能缺（线上协议里 `name` 是可选的），
 * 恢复时由 `fromDraftAttachments` 统一补齐——所以草稿层不必假装它们一定在。
 */
export type DraftAttachmentRef = Omit<DraftAttachment, "path" | "name"> & { path?: string; name?: string };

/** 一条草稿：文字 + 附件引用（同一个 ts）。文字和附件永远是同一条记录，不拆成两套存取。 */
export interface DraftRecord {
	text: string;
	attachments: DraftAttachmentRef[];
	ts: number;
}

function hasDraftContent(draft: { text?: string; attachments?: DraftAttachmentRef[] } | null | undefined): boolean {
	return Boolean(draft && ((draft.text ?? "").trim() || (draft.attachments?.length ?? 0) > 0));
}

function asDraftRecord(draft: { text?: string; attachments?: DraftAttachmentRef[]; ts: number }): DraftRecord {
	return { text: draft.text ?? "", attachments: draft.attachments ?? [], ts: draft.ts };
}

/**
 * 服务端草稿与本地镜像取较新的那份：**只看一条记录**（文字+附件同生共死）。
 * 只有附件没有文字的草稿同样要恢复——这正是「引用和文字同等看待」。
 */
export function selectDraftToRestore(
	server: { text: string; attachments?: DraftAttachmentRef[]; ts: number } | null | undefined,
	local: { text: string; attachments?: DraftAttachmentRef[]; ts: number } | null,
	appliedTs: number,
): DraftRecord | null {
	let best: DraftRecord | null = null;
	if (server && server.ts > 0 && hasDraftContent(server)) best = asDraftRecord(server);
	if (local && hasDraftContent(local) && local.ts > (best?.ts ?? 0)) best = asDraftRecord(local);
	if (!best || best.ts <= appliedTs) return null;
	return best;
}

export interface DraftAttachment {
	path: string;
	name: string;
	mode?: "inline" | "reference" | "lines" | "page" | "conversation" | "quote" | "canvas" | "terminal";
	quote?: import("../../server/protocol.js").TextQuote;
	/** `mode: "terminal"`：终端标签 id（同一个 tab 多次引用只留一条）。 */
	terminalId?: string;
	conversationId?: string;
	sessionPath?: string;
	isDir?: boolean;
	lines?: { start: number; end: number };
	imageData?: string;
	mimeType?: string;
	fileData?: string;
	/** 已落内容寻址附件库的引用（粘贴/选择的附件在进输入框时就有，草稿只存它）。 */
	attachmentHash?: string;
	attachmentUrl?: string;
	size?: number;
	key?: string;
}

function attachmentIdentity(a: DraftAttachment): string | null {
	if (a.mode === "quote" && a.quote) {
		return `quote:${JSON.stringify([a.quote.sessionId ?? "", a.quote.messageId, a.quote.role, a.quote.text])}`;
	}
	if (a.mode === "terminal" && a.terminalId) return `terminal:${a.terminalId}`;
	if (a.key) return `key:${a.key}`;
	if (a.mode === "conversation") {
		if (a.conversationId) return `conv:id:${a.conversationId}`;
		if (a.sessionPath) return `conv:path:${a.sessionPath}`;
		return null;
	}
	if (!a.path) return null;
	return `${a.path}|${a.mode}|${a.lines ? `${a.lines.start}-${a.lines.end}` : ""}`;
}

/**
 * 草稿里能存的那部分附件：只有引用，内联字节一律剥掉。
 * 指不到的（只有 `imageData`/`fileData`、还没换到 hash 的粘贴图）返回 null——它只能发出去，存不进草稿。
 */
export function draftAttachmentRef(input: DraftAttachmentRef): DraftAttachment | null {
	const a = { ...input, path: input.path ?? "", name: input.name ?? input.path ?? "" };
	if (a.mode === "quote" && a.quote) return { path: "", name: "", mode: "quote", quote: a.quote, key: a.key };
	if (a.mode === "terminal" && a.terminalId)
		return { path: a.path, name: a.name, mode: "terminal", terminalId: a.terminalId, key: a.key };
	if (a.attachmentHash) {
		return {
			path: a.path,
			name: a.name,
			mode: a.mode,
			attachmentHash: a.attachmentHash,
			...(a.attachmentUrl ? { attachmentUrl: a.attachmentUrl } : {}),
			...(a.mimeType ? { mimeType: a.mimeType } : {}),
			...(typeof a.size === "number" ? { size: a.size } : {}),
			key: a.key,
		};
	}
	if (a.mode === "conversation" && (a.conversationId || a.sessionPath)) {
		return {
			path: a.path,
			name: a.name,
			mode: "conversation",
			...(a.conversationId ? { conversationId: a.conversationId } : {}),
			...(a.sessionPath ? { sessionPath: a.sessionPath } : {}),
			key: a.key,
		};
	}
	if (!a.path) return null;
	return {
		path: a.path,
		name: a.name,
		mode: a.mode,
		isDir: a.isDir,
		...(a.lines ? { lines: a.lines } : {}),
		key: a.key,
	};
}

/** 输入框附件 → 草稿附件（只留可恢复的引用，顺序不变）。 */
export function toDraftAttachments(items: DraftAttachmentRef[] | undefined): DraftAttachment[] {
	if (!items?.length) return [];
	const out: DraftAttachment[] = [];
	for (const item of items) {
		const ref = draftAttachmentRef(item);
		if (ref) out.push(ref);
	}
	return out;
}

/** 草稿附件 → 输入框附件：补齐 `path` / `name`（库里可能没写），其余原样放回。 */
export function fromDraftAttachments(items: DraftAttachmentRef[] | undefined): DraftAttachment[] {
	return (items ?? []).map((item) => ({
		...item,
		path: item.path ?? "",
		name: item.name ?? item.path ?? "",
	}));
}

export function appendDraftAttachments(current: DraftAttachment[], incoming: DraftAttachment[]): DraftAttachment[] {
	if (incoming.length === 0) return current;
	if (current.length === 0) return [...incoming];
	const seen = new Set(current.map(attachmentIdentity).filter((id): id is string => id !== null));
	const out = [...current];
	for (const item of incoming) {
		const id = attachmentIdentity(item);
		if (id !== null) {
			if (seen.has(id)) continue;
			seen.add(id);
		}
		out.push(item);
	}
	return out;
}

export function shouldCarryOverDraft(
	pendingCarry: string | null | undefined,
	targetMessageCount: number,
	hasExistingDraftOnTarget: boolean,
): boolean {
	if (!pendingCarry || !pendingCarry.trim()) return false;
	if (targetMessageCount > 0) return false;
	if (hasExistingDraftOnTarget) return false;
	return true;
}

export function shouldPreserveDraftOnSwitch(
	pendingCarry: { text?: string; attachments?: DraftAttachmentRef[] } | string | null | undefined,
	userEditedAfterSwitch: boolean,
	targetMessageCount: number,
	hasExistingDraftOnTarget: boolean,
	preserveDraftAcrossConversations: boolean = false,
): boolean {
	// 老调用点仍传纯文字：两种形状都认，判据是「草稿里有东西」（文字或附件）。
	const carry = typeof pendingCarry === "string" ? { text: pendingCarry } : (pendingCarry ?? null);
	if (!hasDraftContent(carry)) return false;
	if (userEditedAfterSwitch) return true;
	if (preserveDraftAcrossConversations) return true;
	return false;
}

export type TemplateFillChoice = "cancel" | "append" | "overwrite";

export function shouldConfirmTemplateFill(current: string, incoming: string): boolean {
	if (!incoming || !incoming.trim()) return false;
	const cur = current.trim();
	if (!cur) return false;
	if (cur === incoming.trim()) return false;
	return true;
}

export function applyTemplateFill(current: string, incoming: string, choice: TemplateFillChoice): string | null {
	switch (choice) {
		case "cancel":
			return null;
		case "append":
			return mergeRecalledDraft(current, incoming);
		case "overwrite":
			return incoming;
	}
}
