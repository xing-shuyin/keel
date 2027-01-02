import type { UiMessage } from "./types";
import { asToolCall } from "./features/messages/message-helpers";

/**
 * 一轮「干了什么」的摘要（#1302）：
 *
 * 普通模式下（关闭「完整显示工具」）回答下面只留一行 `已工作 27 秒 ›`，
 * 以及这轮改了哪些文件、各增删几行；中间的工具步骤点开再看。
 *
 * 纯函数，方便单测；渲染在 `MessageList` 里。
 */

export interface TurnFileChange {
	path: string;
	additions: number;
	deletions: number;
}

export interface TurnActivitySummary {
	/** 这一轮用时（秒，至少 1）。 */
	seconds: number;
	/** 这轮改了哪些文件（按出现顺序去重）。 */
	files: TurnFileChange[];
	/** 折叠起来的工具/思考条数。 */
	steps: number;
	/** 还没解决的错误（在最外层直接显示）。 */
	errors: string[];
}

const EDIT_TOOL_NAMES = new Set([
	"edit",
	"write",
	"edit_file",
	"write_file",
	"create_file",
	"apply_patch",
	"str_replace",
	"str_replace_editor",
	"notebook_edit",
]);

interface ToolArgs {
	path?: string;
	oldText?: string;
	newText?: string;
	content?: string;
}

function parseArgs(raw: unknown): ToolArgs {
	if (!raw) return {};
	if (typeof raw === "object") return raw as ToolArgs;
	if (typeof raw !== "string") return {};
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? (parsed as ToolArgs) : {};
	} catch {
		return {};
	}
}

function pathOf(args: ToolArgs): string {
	const raw = (args as Record<string, unknown>).path ?? (args as Record<string, unknown>).file_path;
	return typeof raw === "string" ? raw : "";
}

function countLines(text: string | undefined): number {
	if (!text) return 0;
	return text.split("\n").filter((line, index, all) => !(index === all.length - 1 && line === "")).length;
}

/** 从一次编辑调用里估出增删行数（拿不到就 0）。 */
function changeOf(args: ToolArgs): { additions: number; deletions: number } {
	if (typeof args.content === "string") return { additions: countLines(args.content), deletions: 0 };
	if (typeof args.newText === "string") {
		return { additions: countLines(args.newText), deletions: countLines(args.oldText) };
	}
	return { additions: 0, deletions: 0 };
}

function textOf(m: UiMessage): string {
	if (!Array.isArray(m.content)) return "";
	for (const block of m.content) {
		const b = block as { type?: string; text?: string };
		if (b?.type === "text" && typeof b.text === "string") return b.text;
	}
	return "";
}

/** 这一轮里改动的文件与增删行数。 */
export function changedFilesOf(messages: readonly UiMessage[]): TurnFileChange[] {
	const byPath = new Map<string, TurnFileChange>();
	for (const m of messages) {
		if (!Array.isArray(m.content)) continue;
		for (const block of m.content) {
			const tc = asToolCall(block);
			if (!tc || !EDIT_TOOL_NAMES.has(tc.name)) continue;
			const args = parseArgs(tc.argumentsText);
			const path = pathOf(args);
			if (!path) continue;
			const { additions, deletions } = changeOf(args);
			const prev = byPath.get(path);
			if (prev) {
				prev.additions += additions;
				prev.deletions += deletions;
			} else {
				byPath.set(path, { path, additions, deletions });
			}
		}
	}
	return [...byPath.values()];
}

function timestampOf(m: UiMessage): number | undefined {
	const ts = (m as { timestamp?: unknown }).timestamp;
	return typeof ts === "number" && Number.isFinite(ts) ? ts : undefined;
}

/** 这一轮从用户提问到最后一条回答的用时（秒）。 */
export function turnElapsedSeconds(messages: readonly UiMessage[]): number {
	const first = timestampOf(messages.find((m) => m.role === "user") ?? messages[0]!);
	let last: number | undefined;
	for (const m of messages) {
		const ts = timestampOf(m);
		if (ts !== undefined) last = ts;
	}
	if (first === undefined || last === undefined) return 1;
	return Math.max(1, Math.round((last - first) / 1000));
}

/** 折叠起来的活动条数（工具调用 + 思考块）。 */
export function countActivitySteps(messages: readonly UiMessage[]): number {
	let steps = 0;
	for (const m of messages) {
		if (!Array.isArray(m.content)) continue;
		for (const block of m.content) {
			const b = block as { type?: string };
			if (!b || typeof b !== "object") continue;
			if (b.type === "toolCall" || b.type === "tool_call" || b.type === "thinking") steps += 1;
		}
	}
	return steps;
}

/** 还没解决的错误（assistant 上的 errorMessage）。 */
export function unresolvedErrorsOf(messages: readonly UiMessage[]): string[] {
	const out: string[] = [];
	for (const m of messages) {
		const err = (m as { errorMessage?: unknown }).errorMessage;
		if (typeof err === "string" && err.trim()) out.push(err.trim());
	}
	return out;
}

export function summarizeTurn(messages: readonly UiMessage[]): TurnActivitySummary {
	return {
		seconds: turnElapsedSeconds(messages),
		files: changedFilesOf(messages),
		steps: countActivitySteps(messages),
		errors: unresolvedErrorsOf(messages),
	};
}

/** `+2 −2` 这种紧凑写法。 */
export function formatFileDelta(change: TurnFileChange): string {
	const parts: string[] = [];
	if (change.additions > 0) parts.push(`+${change.additions}`);
	if (change.deletions > 0) parts.push(`−${change.deletions}`);
	return parts.join(" ");
}

export function baseNameOf(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean);
	return parts.at(-1) ?? path;
}

/** 回答下面那一行「N 个文件已更改 +X −Y」。 */
export function formatChangedFilesSummary(files: readonly TurnFileChange[]): string {
	if (files.length === 0) return "";
	const additions = files.reduce((sum, f) => sum + f.additions, 0);
	const deletions = files.reduce((sum, f) => sum + f.deletions, 0);
	const delta = [additions > 0 ? `+${additions}` : "", deletions > 0 ? `−${deletions}` : ""].filter(Boolean).join(" ");
	return delta ? `${files.length} 个文件已更改 ${delta}` : `${files.length} 个文件已更改`;
}

/** 执行中那一行「工具 · 操作对象 · 结果」。 */
export function currentOperationOf(messages: readonly UiMessage[], liveToolName?: string): string {
	if (liveToolName) return liveToolName;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const m = messages[i]!;
		if (!Array.isArray(m.content)) continue;
		for (let j = m.content.length - 1; j >= 0; j -= 1) {
			const tc = asToolCall(m.content[j]);
			if (!tc) continue;
			const args = parseArgs(tc.argumentsText);
			const target =
				pathOf(args) ||
				(typeof (args as Record<string, unknown>).command === "string"
					? String((args as Record<string, unknown>).command)
					: "");
			return target ? `${tc.name} · ${baseNameOf(target)}` : tc.name;
		}
	}
	return textOf(messages.at(-1) ?? ({ content: [] } as unknown as UiMessage)).slice(0, 60);
}
