import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { createHash } from "node:crypto";
import { writeJsonAtomic, writeJsonAtomicSync } from "../atomic-file.js";
import { normalizePathKey } from "../client-state.js";
import { lastUserMessageAt } from "../core/runtime/domains/history/edited-at.js";
import type { UniversalConversation } from "./universal-types.js";

interface CachedConversationFile {
	mtimeMs: number;
	size: number;
	conv: UniversalConversation;
}

/** 深度拷贝一份会话：`listConversations` 返回的是缓存快照的外壳（`messages` 共享只读），进内存的活跃对话必须独立一份。 */
export function cloneUniversalConversation(conv: UniversalConversation): UniversalConversation {
	return structuredClone(conv);
}

export class UniversalSessionStore {
	private readonly baseDir: string;
	/**
	 * 同一文件的写入串成一条链：排队顺序就是落盘顺序。
	 * 异步落盘不会自发保序，而「后写的旧快照盖掉先写的新快照」等于丢消息；
	 * 排队顺序只能由一处持有，不能交给各调用点各自 `void writeJsonAtomic()`。
	 */
	private readonly writeChains = new Map<string, Promise<void>>();
	/**
	 * 读盘缓存：`file → { mtimeMs, size, conv }`。会话 JSON 一个文件一条会话，
	 * `listConversations` / `loadConversation` / 跨项目查 id 都从这里读（读盘收成一个入口）：
	 * mtime 与 size 都没变就**不重新解析**（P0 验收：解析文件数 = 0）。
	 * 返回给调用方的是一层外壳拷贝（`{ ...conv }`），缓存里的对象不被调用方改写。
	 */
	private readonly fileCache = new Map<string, CachedConversationFile>();
	/** 子代理列表只缓存轻量元数据，绝不把完整 messages 留进内存。 */
	private readonly metadataCache = new Map<string, CachedConversationFile>();

	constructor(
		dataDir: string,
		private readonly engine = "claude",
	) {
		if (!/^[a-zA-Z0-9_-]+$/.test(engine)) throw new Error("Invalid engine namespace");
		this.baseDir = join(dataDir, "universal-sessions", engine);
		try {
			mkdirSync(this.baseDir, { recursive: true });
		} catch {}
	}

	private cwdDir(cwd: string): string {
		const normKey = normalizePathKey(cwd);
		const hash = createHash("sha256").update(normKey).digest("hex").slice(0, 16);
		const dir = join(this.baseDir, hash);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		return dir;
	}

	private convPath(cwd: string, convId: string): string {
		const safeId = convId.replace(/[^a-zA-Z0-9_-]/g, "_");
		return join(this.cwdDir(cwd), `${safeId}.json`);
	}

	listConversations(cwd: string): UniversalConversation[] {
		this.importLegacy(cwd);
		const dir = this.cwdDir(cwd);
		if (!existsSync(dir)) return [];
		const present = new Set<string>();
		const list: UniversalConversation[] = [];
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".json")) continue;
			const full = join(dir, file);
			present.add(full);
			const conv = this.readCached(full);
			if (conv) list.push({ ...conv });
		}
		this.pruneDirCache(dir, present);
		return list.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	/** 全部项目桶里的会话（跨项目检索兜底用）：与按项目读共用同一份 mtime 缓存。 */
	listAllConversations(): UniversalConversation[] {
		if (!existsSync(this.baseDir)) return [];
		const out: UniversalConversation[] = [];
		try {
			for (const entry of readdirSync(this.baseDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const dir = join(this.baseDir, entry.name);
				let names: string[] = [];
				try {
					names = readdirSync(dir);
				} catch {
					continue;
				}
				for (const file of names) {
					if (!file.endsWith(".json")) continue;
					const conv = this.readCached(join(dir, file));
					if (conv) out.push({ ...conv });
				}
			}
		} catch {}
		return out;
	}

	loadConversation(cwd: string, convId: string): UniversalConversation | null {
		this.importLegacy(cwd);
		const p = this.convPath(cwd, convId);
		const conv = this.readCached(p);
		if (!conv || conv.id !== convId) return null;
		return cloneUniversalConversation(conv);
	}

	/** 跨项目目录按会话 ID 兜底查找：当当前已切到新项目、用户点击旧项目会话时使用。 */
	findConversationById(convId: string): { cwd?: string; conv: UniversalConversation } | null {
		if (!existsSync(this.baseDir)) return null;
		const safeId = convId.replace(/[^a-zA-Z0-9_-]/g, "_");
		const fileName = `${safeId}.json`;
		try {
			for (const entry of readdirSync(this.baseDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const p = join(this.baseDir, entry.name, fileName);
				const conv = this.readCached(p);
				if (conv && conv.id === convId) {
					return { cwd: conv.cwd, conv: { ...conv } };
				}
			}
		} catch {}
		return null;
	}

	/**
	 * 跨项目扫各 cwd 桶里的子会话（只认 `subconv-*.json`）。
	 * 跨引擎子代理的父在别的引擎（pi）里，cwd 又属于别的项目：本席位当前 cwd 的列表看不到它，
	 * 左栏就会整条消失——这里把它们捞出来交给 `emitConversations` 露面。
	 * 只解析并缓存列表元数据；完整会话等用户真正打开时才走 `loadConversation`。
	 */
	listSubagentConversationsAcrossProjects(): UniversalConversation[] {
		if (!existsSync(this.baseDir)) return [];
		const byId = new Map<string, UniversalConversation>();
		try {
			for (const entry of readdirSync(this.baseDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const dir = join(this.baseDir, entry.name);
				let names: string[] = [];
				try {
					names = readdirSync(dir);
				} catch {
					continue;
				}
				for (const file of names) {
					if (!file.startsWith("subconv-") || !file.endsWith(".json")) continue;
					const conv = this.readMetadata(join(dir, file));
					if (!conv || !conv.isSubagent || !conv.subagentParentId) continue;
					const prev = byId.get(conv.id);
					if (!prev || (conv.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) byId.set(conv.id, conv);
				}
			}
		} catch {}
		return Array.from(byId.values());
	}

	/** 列表专用：解析完整文件后立即丢弃 messages，只保留行投影需要的标量字段。 */
	private readMetadata(file: string): UniversalConversation | undefined {
		try {
			const stat = statSync(file);
			const cached = this.metadataCache.get(file);
			if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return { ...cached.conv };
			const parsed = JSON.parse(readFileSync(file, "utf-8")) as Partial<UniversalConversation> | null;
			if (!parsed || typeof parsed.id !== "string") return undefined;
			const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
			let firstMessage = "";
			for (const message of messages) {
				if (message.role !== "user") continue;
				for (const block of message.content) {
					if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
						firstMessage = (block as { text: string }).text;
						break;
					}
				}
				if (firstMessage) break;
			}
			const { messages: _messages, ...scalar } = parsed;
			const conv: UniversalConversation = {
				...scalar,
				id: parsed.id,
				title: parsed.title ?? "",
				createdAt: parsed.createdAt ?? 0,
				updatedAt: parsed.updatedAt ?? 0,
				messages: [],
				messageCount: messages.length,
				firstMessage,
				editedAt: lastUserMessageAt(messages),
			};
			this.metadataCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, conv });
			return { ...conv };
		} catch {
			this.metadataCache.delete(file);
			return undefined;
		}
	}
	/**
	 * 保存一条会话（真值）：返回的 promise 在文件真正落盘后 resolve，失败会 reject。
	 * 调用方必须 `await`，或在无法 await 的同步回调里用 `queueWrite`。
	 */
	saveConversation(cwd: string, conv: UniversalConversation): Promise<void> {
		const file = this.convPath(cwd, conv.id);
		const { messageCount: _messageCount, firstMessage: _firstMessage, editedAt: _editedAt, ...persistable } = conv;
		const data = { ...persistable, cwd: conv.cwd ?? cwd, engine: this.engine };
		return this.enqueueWrite(file, data).then(() => {
			this.rememberSaved(file, data);
		});
	}

	/**
	 * 无法 await 的落盘点（同步 sink 回调 / 构造器）：排队写入，失败只记录不抛。
	 * 顺序仍由同一文件的写链保证。
	 */
	queueWrite(cwd: string, conv: UniversalConversation): void {
		void this.saveConversation(cwd, conv).catch((error) => {
			console.error("[universal] 会话落盘失败：", error);
		});
	}

	private enqueueWrite(file: string, data: unknown): Promise<void> {
		const previous = this.writeChains.get(file) ?? Promise.resolve();
		// 前一笔失败不阻断后一笔：一次 EPERM 不能让这份会话从此再也写不进去。
		const next = previous.catch(() => {}).then(() => writeJsonAtomic(file, data));
		const tail = next.catch(() => {});
		this.writeChains.set(file, tail);
		void tail.then(() => {
			if (this.writeChains.get(file) === tail) {
				this.writeChains.delete(file);
			}
		});
		return next;
	}

	/** 等这个文件上还没落盘的写入（删除前必用：旧快照不许把删掉的会话写回来）。 */
	private async flushWrites(file: string): Promise<void> {
		for (let tail = this.writeChains.get(file); tail; tail = this.writeChains.get(file)) await tail;
	}

	/** 等所有排队写入落盘（关停 / 需要「已持久化」这个事实的测试用）。 */
	async flush(): Promise<void> {
		for (let tails = [...this.writeChains.values()]; tails.length > 0; tails = [...this.writeChains.values()])
			await Promise.all(tails);
	}

	/**
	 * 启动期一次性全量搬迁老布局会话：`universal-sessions/<hash>/*.json`（没有引擎层）
	 * → `universal-sessions/<engine>/<hash>/*.json`。原来只在用户点开那个项目时懒迁移
	 * （`importLegacy`），升级后没点开的项目就等于「丢」了。幂等，可反复调用。
	 *
	 * `knownEngines` 用来跳过兄弟引擎目录（那些目录下是 hash 子目录，不是会话文件）。
	 * 返回搬进与未能定位 cwd 的条数；单文件失败只计数，不影响其他文件。
	 */
	importAllLegacyConversations(
		knownEngines: readonly string[] = [],
		unownedEngine = "claude",
	): { imported: number; pending: number } {
		let imported = 0;
		let pending = 0;
		const legacyRoot = join(this.baseDir, "..");
		let names: string[];
		try {
			names = readdirSync(legacyRoot);
		} catch {
			return { imported, pending };
		}
		const skip = new Set([this.engine, ...knownEngines]);
		for (const name of names) {
			if (skip.has(name)) continue;
			const dir = join(legacyRoot, name);
			let files: string[];
			try {
				if (!statSync(dir).isDirectory()) continue;
				files = readdirSync(dir);
			} catch {
				continue;
			}
			// 老布局桶下直接是会话 `.json`；没有就不是桶，别乱动。
			if (!files.some((f) => f.endsWith(".json"))) continue;
			for (const file of files) {
				if (!file.endsWith(".json")) continue;
				const path = join(dir, file);
				try {
					const conv = JSON.parse(readFileSync(path, "utf-8")) as UniversalConversation;
					if (!conv || typeof conv.id !== "string" || !Array.isArray(conv.messages)) continue;
					// 有 engine 的会话只归那个引擎；没 engine 的老会话是单引擎时代的，只归默认引擎，别每个引擎各抄一份。
					if (conv.engine ? conv.engine !== this.engine : this.engine !== unownedEngine) continue;
					const cwd = typeof conv.cwd === "string" ? conv.cwd : "";
					if (!cwd) {
						pending++;
						continue;
					}
					const dest = this.convPath(cwd, conv.id);
					if (!conv.engine) {
						const marker = `${dest}.legacy-imported`;
						if (existsSync(marker)) continue;
						const importedConv = { ...conv, driverSessionId: undefined };
						if (!existsSync(dest)) {
							this.saveConversationSync(cwd, importedConv);
							imported++;
						}
						if (existsSync(dest)) writeJsonAtomicSync(marker, { imported: true });
						continue;
					}
					if (!existsSync(dest)) {
						this.saveConversationSync(cwd, conv);
						imported++;
					}
					// 写成功才删源：源文件是真值，删早了就没了。
					unlinkSync(path);
				} catch {
					pending++;
				}
			}
		}
		return { imported, pending };
	}

	private importLegacy(cwd: string): void {
		const hash = createHash("sha256").update(normalizePathKey(cwd)).digest("hex").slice(0, 16);
		const legacyDir = join(this.baseDir, "..", hash);
		if (!existsSync(legacyDir)) return;
		for (const file of readdirSync(legacyDir)) {
			if (!file.endsWith(".json")) continue;
			const path = join(legacyDir, file);
			try {
				const conv = JSON.parse(readFileSync(path, "utf-8")) as UniversalConversation;
				if ((conv.engine && conv.engine !== this.engine) || !conv.id || !Array.isArray(conv.messages)) continue;
				const dest = this.convPath(cwd, conv.id);
				if (!conv.engine) {
					const marker = `${dest}.legacy-imported`;
					if (existsSync(marker)) continue;
					const imported = { ...conv, driverSessionId: undefined };
					if (!existsSync(dest)) this.saveConversationSync(cwd, imported);
					if (existsSync(dest)) writeJsonAtomicSync(marker, { imported: true });
					continue;
				}
				if (!existsSync(dest)) this.saveConversationSync(cwd, conv);
				// 写成功（失败会抛到外层 catch，源文件保留）才删源：源文件是真值，删早了就没了。
				unlinkSync(path);
			} catch {}
		}
	}

	/**
	 * 遗留会话迁移**不能**异步：迁移是在同步读（包括构造器水合）里完成的，
	 * 「迁移完这一行就丢给队列」会让本次读返回空列表——用户升级后看到会话消失。
	 * 所以这里保留本文件唯一的同步原子写（一次性的老数据搬迁，不是请求热路径）。
	 */
	private saveConversationSync(cwd: string, conv: UniversalConversation): void {
		const file = this.convPath(cwd, conv.id);
		writeJsonAtomicSync(file, { ...conv, engine: this.engine });
		this.fileCache.delete(file);
		this.metadataCache.delete(file);
	}

	async deleteConversation(cwd: string, convId: string): Promise<void> {
		this.importLegacy(cwd);
		const p = this.convPath(cwd, convId);
		await this.flushWrites(p);
		if (existsSync(p)) {
			try {
				unlinkSync(p);
			} catch {}
		}
		this.fileCache.delete(p);
		this.metadataCache.delete(p);
	}

	async renameConversation(cwd: string, convId: string, title: string): Promise<void> {
		// 先等排队写入落盘，否则「读旧快照 + 改标题」会把带消息的新版本盖回去。
		await this.flushWrites(this.convPath(cwd, convId));
		const conv = this.loadConversation(cwd, convId);
		if (conv) {
			conv.title = title;
			conv.updatedAt = Date.now();
			await this.saveConversation(cwd, conv);
		}
	}

	async pinConversation(cwd: string, convId: string, pinned: boolean): Promise<void> {
		await this.flushWrites(this.convPath(cwd, convId));
		const conv = this.loadConversation(cwd, convId);
		if (conv) {
			conv.pinned = pinned;
			await this.saveConversation(cwd, conv);
		}
	}

	/** 读盘单入口（带 mtime+size 缓存）：只在这里 `JSON.parse` 会话文件。 */
	private readCached(file: string): UniversalConversation | null {
		let mtimeMs: number;
		let size: number;
		try {
			const st = statSync(file);
			mtimeMs = st.mtimeMs;
			size = st.size;
		} catch {
			this.fileCache.delete(file);
			return null;
		}
		const hit = this.fileCache.get(file);
		if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.conv;
		try {
			const data = JSON.parse(readFileSync(file, "utf-8")) as UniversalConversation;
			if (!data || data.engine !== this.engine || !data.id || !Array.isArray(data.messages)) {
				this.fileCache.delete(file);
				return null;
			}
			this.fileCache.set(file, { mtimeMs, size, conv: data });
			return data;
		} catch {
			this.fileCache.delete(file);
			return null;
		}
	}

	/** 自己刚写完的文件：落盘后按新 stat 更新缓存，省掉紧跟着的 `listConversations` 再解析一遍。 */
	private rememberSaved(file: string, data: UniversalConversation): void {
		try {
			const st = statSync(file);
			this.fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, conv: structuredClone(data) });
		} catch {
			this.fileCache.delete(file);
			this.metadataCache.delete(file);
		}
	}

	/** 目录里已经不在的条目从缓存里摘掉（删文件 / 改名后不留下幽灵）。 */
	private pruneDirCache(dir: string, present: ReadonlySet<string>): void {
		const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
		for (const key of this.fileCache.keys()) {
			if (key.startsWith(prefix) && !present.has(key)) this.fileCache.delete(key);
		}
		for (const key of this.metadataCache.keys()) {
			if (key.startsWith(prefix) && !present.has(key)) this.metadataCache.delete(key);
		}
	}
}
