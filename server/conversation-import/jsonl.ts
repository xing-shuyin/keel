import { createReadStream, statSync } from "node:fs";
import { createInterface } from "node:readline";

/** 单份 transcript 的读取上限：超过就当「无法安全导入」跳过，避免一个畸形文件拖死服务端。 */
export const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

export interface JsonlReadOptions {
	/** 字节上限，默认 {@link MAX_TRANSCRIPT_BYTES}。 */
	maxBytes?: number;
	/** 逐行回调返回 `false` 时提前结束（例如已经读到需要的那一行）。 */
	stopAfter?: number;
}

export function fileSize(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

/**
 * 流式逐行读取 JSONL，坏行静默跳过（外部引擎的 transcript 允许半行/坏行）。
 * 这是所有导入适配器读 transcript 的唯一入口：一次性口径、一次性上限。
 */
export async function readJsonl(
	file: string,
	onValue: (value: Record<string, unknown>, line: string) => boolean | void,
	opts: JsonlReadOptions = {},
): Promise<void> {
	const maxBytes = opts.maxBytes ?? MAX_TRANSCRIPT_BYTES;
	let read = 0;
	const stream = createReadStream(file, { encoding: "utf8" });
	const rl = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		for await (const line of rl) {
			read += Buffer.byteLength(line) + 1;
			if (read > maxBytes) break;
			const trimmed = line.trim();
			if (!trimmed) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				continue;
			}
			if (!parsed || typeof parsed !== "object") continue;
			if (onValue(parsed as Record<string, unknown>, trimmed) === false) break;
		}
	} finally {
		rl.close();
		stream.destroy();
	}
}

/** 只读头 `maxLines` 行（列表扫描用，避免整份解析）。 */
export async function peekJsonl(file: string, maxLines = 40): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	await readJsonl(
		file,
		(value) => {
			out.push(value);
			return out.length < maxLines;
		},
		{ maxBytes: 2 * 1024 * 1024 },
	);
	return out;
}

export function pathKind(path: string): "dir" | "file" | "none" {
	try {
		const info = statSync(path);
		if (info.isDirectory()) return "dir";
		return info.isFile() ? "file" : "none";
	} catch {
		return "none";
	}
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** 毫秒时间戳规整：接受数字、ISO 字符串、`2026-11-26 04:36:17.8+00:00` 这类变体。 */
export function toMillis(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
	}
	if (typeof value === "string" && value.trim()) {
		const raw = value.trim();
		const normalized = /^\d{4}-\d{2}-\d{2} \d/.test(raw) ? raw.replace(" ", "T") : raw;
		// JS 只认 3 位毫秒：把 6 位微秒裁掉再解析。
		const parsed = Date.parse(normalized.replace(/(\.\d{3})\d+/, "$1"));
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

/** 单行文本摘要（列表里的预览/标题用）。 */
export function summarize(text: string, max = 120): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function stripAnsi(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/[\u001b\u009b][[()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[0-9A-ORZcf-nqry=><]/g, "");
}
