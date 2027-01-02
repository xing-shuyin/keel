import type { Request, Response } from "express";

import { execFile } from "node:child_process";
import { watch as fsWatch } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { ensurePluginDeps } from "./plugin-facilities.js";
import { normalizeGrantPath } from "./plugin-grants.js";
import { ensurePluginAsset, getPluginAssetStatus } from "./plugin-assets.js";
import { createProject } from "./plugin-project.js";
import {
	armDelay,
	loadScheduleRecords,
	nextCronFire,
	parseCronSpec,
	saveScheduleRecords,
	type CronParts,
} from "./plugin-schedule.js";
import { formatPluginLogText, normalizePluginLogLevel } from "./plugin-logs.js";
import { checkMcpServer, installMcpServer, listAllMcpServers } from "./mcp-manager.js";
import { cleanOverlaySettings, readSettingsOverlayFile, runtimeSettingsValues } from "./plugin-settings-store.js";
import { createMemoryToolDefinitions, makeMemoryTool } from "./memory/tools.js";
import type { MemoryCaller } from "./memory/index.js";
import { getSharedNotificationService } from "./notifications.js";
import { listTrashedSessions } from "./core/runtime/app/session-trash-ops.js";
import { canDeleteSessionPath, deleteSessionFile } from "./core/runtime/domains/sessions/index.js";
import { ConversationRegistry } from "./core/runtime/kernel/conversation/index.js";
import { getSessionTrash } from "./core/runtime/session-trash.js";
import { pluginNetFetch } from "./plugin-net.js";
import { sttService } from "./stt-service.js";
import { ttsService } from "./tts-service.js";
import type { PluginBusEvent } from "../shared/protocol.js";
import type { UiPluginInfo } from "../shared/protocol.js";
import type { PluginDeliveryItem, PluginDeliveryRequest, PluginWorkItems } from "../plugin-sdk/index.js";
import type { ToolPostHandler, ToolPreHandler } from "./core/runtime/plugin-tool-guard.js";
import type { MemoryService } from "./memory/index.js";
import type { PluginSecrets, PluginStorage, WorkspaceFS } from "./plugin-facilities.js";
import { ID_RE, parseUiArrange, parseUiItem, UI_SLOT_ALIASES } from "./plugin-ui.js";
import { UI_SLOTS } from "./plugin-ui-slots.js";
import { nextSlotFrom } from "./scheduler-model.js";
import type { UiRuntimeUi } from "./plugin-manifest.js";
import type {
	PluginAgentTool,
	PluginBgTask,
	PluginChatRequest,
	PluginChatResult,
	PluginCommandDef,
	PluginConversationListItem,
	PluginConversationSnapshot,
	PluginEffectStack,
	PluginNewChatRequest,
	PluginNewChatResult,
	PluginMarkerDef,
	PluginRunEvent,
	PluginToolEvent,
} from "./plugins.js";
import type { PluginHost, PluginManager } from "./plugins.js";

const execFileAsync = promisify(execFile);

/** 把 wire 回收站运维的错误码翻成插件作者看得懂的一句话（#1297）。 */
function trashErrorText(code: string | undefined, verb: "trashed" | "purged"): string {
	switch (code) {
		case "not-allowed":
			return `Only transcripts inside the session directory can be ${verb}`;
		case "running":
			return `Cannot ${verb === "trashed" ? "trash" : "purge"} a running conversation`;
		case "no-data-dir":
			return "Host has no data directory configured";
		default:
			return code || `Failed to ${verb === "trashed" ? "trash" : "purge"} transcript`;
	}
}

const NO_FS_PROMISE = Promise.reject(new Error('插件未声明能力 "fs"（manifest.permissions）——请求被拒'));
NO_FS_PROMISE.catch(() => {});

const NO_FS_WRITE_PROMISE = Promise.reject(
	new Error('缺少写能力：需要 "fs"/"fs:write"（manifest.permissions）——请求被拒'),
);
NO_FS_WRITE_PROMISE.catch(() => {});

export interface CrossDirFs {
	list(dir: string): Promise<Array<{ name: string; type: "dir" | "file" }>>;
	read(path: string): Promise<Buffer>;
	readText(path: string, maxBytes?: number): Promise<string>;
	write(path: string, data: string | Uint8Array): Promise<void>;
	remove(path: string): Promise<void>;
	stat(path: string): Promise<{ name: string; type: "file" | "dir"; size: number; mtime: number }>;
	mkdir(path: string): Promise<void>;
	append(path: string, data: string | Uint8Array): Promise<void>;
	glob(dir: string, pattern: string): Promise<string[]>;
}

export interface PluginHostDeps {
	manager: PluginManager;
	info: UiPluginInfo;
	dir: string;
	stateDir: string;
	dataDir: string;
	pluginBgTasks: Map<string, Map<string, PluginBgTask>>;
	storage: PluginStorage;
	pushRuntimeDiag(pluginId: string, msg: string): void;
	cwdValue(): string;
	uiRuntimeFor(pluginId: string): UiRuntimeUi;
	removeUiItem(pluginId: string, id: string): void;
	waitRunEnd(conversationId: string, timeoutMs: number, runId?: string): Promise<boolean>;
	bgTaskTable: Map<string, PluginBgTask>;
	can(family: string): boolean;
	canRead(): boolean;
	canWrite(): boolean;
	sendChat(req: PluginChatRequest): Promise<PluginChatResult>;
	newChat(req: PluginNewChatRequest): Promise<PluginNewChatResult>;
	workItemsCall<T>(method: keyof PluginWorkItems, args: Record<string, unknown>): Promise<T>;
	secrets: PluginSecrets;
	workspaceFs: WorkspaceFS;
	crossDirFs: CrossDirFs;
	netAllow: string[];
	effects: PluginEffectStack;
	isCurrent(): boolean;
	handlers: Set<(payload: unknown) => void>;
	toolHandlers: Set<(ev: PluginToolEvent) => void>;
	preGuards: Set<ToolPreHandler>;
	postGuards: Set<ToolPostHandler>;
	runHandlers: Set<(ev: PluginRunEvent) => void>;
	convChangeHandlers: Set<() => void>;
	modelChangeHandlers: Set<(snap: PluginConversationSnapshot) => void>;
	attachHandlers: Set<(clientId: string) => void>;
	cwdHandlers: Set<(cwd: string) => void>;
	httpRoutes: Map<string, (req: Request, res: Response) => void>;
	settingsHandlers: Set<(values: Record<string, unknown>) => void>;
	getLeftPanelOwned(): boolean;
	setLeftPanelOwned(v: boolean): void;
	getPluginAbort(): AbortController | null;
	setPluginAbort(v: AbortController | null): void;
	registerCommand(pluginId: string, cmd: PluginCommandDef): () => void;
	getMemoryService(): MemoryService;
	registerAgentTool(pluginId: string, tool: PluginAgentTool): () => void;
	registerMarker(pluginId: string, marker: PluginMarkerDef): () => void;
}

export function createPluginHost(deps: PluginHostDeps): PluginHost {
	const host: PluginHost = {
		broadcast: (payload) => deps.manager.broadcast(deps.info.id, payload),
		notify: (level, text, textEn) => deps.manager.notifyAll(level, text, textEn),
		notifications: {
			push: (input) =>
				getSharedNotificationService(deps.dataDir).push({
					sourceKind: "plugin",
					sourceId: deps.info.id,
					sourceName: deps.info.name || deps.info.id,
					...input,
				}),
		},
		sendTo: (clientId, payload) => deps.manager.sendTo(clientId, deps.info.id, payload),
		isCurrent: () => deps.isCurrent(),
		onMessage: (h) => {
			deps.handlers.add(h);
			return () => deps.handlers.delete(h);
		},
		onClientMessage: (h) => {
			return host.onMessage((payload, from) => {
				const reply = (res: unknown) => {
					if (from) {
						host.sendTo(from, res);
					} else {
						host.broadcast(res);
					}
				};
				try {
					const ret = h(payload, reply);
					if (ret instanceof Promise) {
						ret.catch((err) => {
							console.error(`[plugin:${deps.info.id}] onClientMessage async handler failed:`, err);
						});
					}
				} catch (err) {
					console.error(`[plugin:${deps.info.id}] onClientMessage handler failed:`, err);
				}
			});
		},
		onToolEvent: (h) => {
			deps.toolHandlers.add(h);
			return () => deps.toolHandlers.delete(h);
		},
		onToolPre: (h) => {
			if (!deps.can("tools")) return () => {};
			deps.preGuards.add(h);
			return () => deps.preGuards.delete(h);
		},
		onToolPost: (h) => {
			if (!deps.can("tools")) return () => {};
			deps.postGuards.add(h);
			return () => deps.postGuards.delete(h);
		},
		onRunEvent: (h) => {
			deps.runHandlers.add(h);
			return () => deps.runHandlers.delete(h);
		},
		onConversationChanged: (h) => {
			deps.convChangeHandlers.add(h);
			return () => deps.convChangeHandlers.delete(h);
		},
		onClientModelChanged: (h) => {
			deps.modelChangeHandlers.add(h);
			return () => deps.modelChangeHandlers.delete(h);
		},
		getActiveConversation: (opts) => deps.manager.getActiveConversation(opts),
		chat: (req) => deps.sendChat(req),
		newChat: (req) => deps.newChat(req ?? {}),
		workItems: {
			rooms: () => deps.workItemsCall("rooms", {}),
			ingest: (input) => deps.workItemsCall("ingest", { ...input }),
			list: (opts) => deps.workItemsCall("list", { ...opts }),
			get: (id) => deps.workItemsCall("get", { id }),
			update: (id, patch) => deps.workItemsCall("update", { id, patch }),
			claimDelivery: (opts) => deps.workItemsCall("claimDelivery", { ...opts }),
			completeDelivery: (id, result) => deps.workItemsCall("completeDelivery", { id, ...result }),
			failDelivery: (id, result) => deps.workItemsCall("failDelivery", { id, ...result }),
		},
		inbox: (() => {
			const inbox = deps.manager.inboxFor(deps.info.id);
			return {
				claim: (key: string, meta?: Record<string, unknown>) => inbox.claim(key, meta),
				complete: (key: string, result?: { conversationId?: string; runId?: string; meta?: Record<string, unknown> }) =>
					inbox.complete(key, result ?? {}),
				fail: (key: string, error: unknown) => inbox.fail(key, error),
				pending: () => inbox.pending(),
				dead: () => inbox.dead(),
			};
		})(),
		delivery: (() => {
			const queue = deps.manager.deliveryFor(deps.info.id);
			const requireChat = (): void => {
				if (!deps.can("chat")) throw new Error(`插件未声明能力 "chat"（manifest.permissions）——出站发送被拒`);
			};
			return {
				register: (input: {
					channel: string;
					send: (item: PluginDeliveryItem) => Promise<void>;
					classify?: (err: unknown) => import("./plugin-delivery.js").DeliveryErrorClass | null;
				}) => {
					requireChat();
					queue.registerSender(String(input?.channel ?? ""), input.send, input?.classify);
					return () => queue.unregisterSender(String(input?.channel ?? ""));
				},
				send: (req: PluginDeliveryRequest) => {
					requireChat();
					return queue.sendNow(req);
				},
				stats: () => queue.stats(),
				pending: () => queue.pending(),
				dead: () => queue.dead(),
			};
		})(),
		chatWait: async (req, opts) => {
			try {
				const sent = await deps.sendChat(req);
				const cid = sent?.conversationId ?? "";
				const runId = sent?.runId ?? "";

				if (!runId) return { ok: false, conversationId: cid, error: "无头调用未返回 runId，无法等待本轮结束" };
				const timeoutMs = Math.max(1000, Math.min(Number(opts?.timeoutMs ?? 120_000) || 120_000, 600_000));
				const ended = await deps.waitRunEnd(cid, timeoutMs, runId);
				if (!ended)
					return { ok: false, conversationId: cid, error: `等待运行结束超时（约${Math.round(timeoutMs / 1000)}s）` };
				return { ok: true, conversationId: cid };
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},
		llm: {
			supportsImages: true,
			complete: async (req) => {
				if (!deps.can("llm")) return { ok: false, error: `插件未声明能力 "llm"（manifest.permissions）——请求被拒` };
				const model = typeof req?.model === "string" ? req.model.trim() : "";
				if (model && !deps.manager.permGrants.modelAllowed(deps.info.id, model))
					return {
						ok: false,
						error: `llm: 模型 ${model} 不在用户批准的作用域内（可 host.requestPermission 重新申请）`,
					};
				if (!deps.manager.llmProvider) return { ok: false, error: "宿主未提供 LLM 直调（llmProvider 未接入）" };
				try {
					return await deps.manager.llmProvider(deps.info.id, req ?? { prompt: "" });
				} catch (err) {
					return { ok: false, error: (err as Error).message };
				}
			},
		},
		decision: {
			evaluate: async (req) => {
				if (!deps.can("llm")) {
					return { ok: false, answers: {}, error: `插件未声明能力 "llm"（manifest.permissions）——请求被拒` };
				}
				if (!deps.manager.decisionProvider) {
					return { ok: false, answers: {}, error: "宿主未提供决策模型服务（decisionProvider 未接入）" };
				}
				try {
					return await deps.manager.decisionProvider.evaluate(deps.info.id, req);
				} catch (err) {
					return { ok: false, answers: {}, error: (err as Error).message };
				}
			},
			evaluateBatch: async (items, opts) => {
				if (!deps.can("llm")) {
					return { ok: false, results: [], error: `插件未声明能力 "llm"（manifest.permissions）——请求被拒` };
				}
				if (!deps.manager.decisionProvider) {
					return { ok: false, results: [], error: "宿主未提供决策模型服务（decisionProvider 未接入）" };
				}
				try {
					return await deps.manager.decisionProvider.evaluateBatch(deps.info.id, items, opts);
				} catch (err) {
					return { ok: false, results: [], error: (err as Error).message };
				}
			},
		},
		requestPermission: async (req) => {
			const family = (req as { family?: unknown } | undefined)?.family;
			if (family !== "net" && family !== "llm")
				throw new Error(`requestPermission: 不支持的能力族「${String(family)}」（目前只收 net/llm）`);
			if (!deps.can(family)) return false;
			const hosts =
				family === "net" && Array.isArray((req as { hosts?: unknown }).hosts)
					? (req as { hosts: unknown[] }).hosts
							.filter((x): x is string => typeof x === "string" && x.trim() !== "")
							.map((x) => x.trim().toLowerCase())
							.slice(0, 32)
					: undefined;
			if (family === "net" && (!hosts || hosts.length === 0))
				throw new Error("requestPermission: family=net 必须给 hosts（要批准的主机列表）");
			const models =
				family === "llm" && Array.isArray((req as { models?: unknown }).models)
					? (req as { models: unknown[] }).models
							.filter((x): x is string => typeof x === "string" && x.includes("/"))
							.map((x) => x.trim())
							.slice(0, 32)
					: undefined;
			const reason =
				typeof (req as { reason?: unknown }).reason === "string"
					? String((req as { reason?: string }).reason).slice(0, 200)
					: undefined;
			const reasonEn =
				typeof (req as { reasonEn?: unknown }).reasonEn === "string"
					? String((req as { reasonEn?: string }).reasonEn).slice(0, 200)
					: undefined;
			if (
				family === "net" &&
				hosts!.every((h) => deps.netAllow.some((entry) => h === entry || h.endsWith(`.${entry}`)))
			)
				return true;
			if (family === "net" && hosts!.every((h) => deps.manager.permGrants.has(deps.info.id, "net", { host: h })))
				return true;
			if (
				family === "llm" &&
				deps.manager.permGrants.has(deps.info.id, "llm", models?.[0] ? { model: models[0] } : undefined)
			)
				return true;
			if (!deps.manager.permissionRequester) return false;
			let ans: { ok: boolean; remember: boolean };
			try {
				ans = await deps.manager.permissionRequester(deps.info.id, {
					family,
					...(hosts ? { hosts } : {}),
					...(models ? { models } : {}),
					...(reason ? { reason } : {}),
					...(reasonEn ? { reasonEn } : {}),
				});
			} catch {
				return false;
			}
			if (!ans?.ok) return false;
			try {
				await deps.manager.permGrants.grant(deps.info.id, family, {
					hosts,
					models,
					reason,
					reasonEn,
					remember: ans.remember === true,
				});
			} catch (err) {
				console.error(`[plugin:${deps.info.id}] permission grant failed:`, err);
				return false;
			}
			try {
				deps.manager.onPermGrantsChanged?.();
			} catch {}
			return true;
		},
		conversations: {
			list: () => {
				try {
					const r = deps.manager.conversationLister?.();
					if (r instanceof Promise) {
						return r.catch((err) => {
							console.error(`[plugin:${deps.info.id}] conversationLister failed:`, err);
							return [];
						});
					}
					return r ?? [];
				} catch (err) {
					console.error(`[plugin:${deps.info.id}] conversationLister failed:`, err);
					return [];
				}
			},
			get: (id) => {
				try {
					const s = deps.manager.getActiveConversation();
					return s && s.conversationId === String(id) ? s : null;
				} catch {
					return null;
				}
			},
			search: (query, limit) => {
				try {
					const q = String(query ?? "");
					const n = Math.max(1, Math.min(Number(limit ?? 20) || 20, 100));
					if (deps.manager.conversationSearcher) {
						const r = deps.manager.conversationSearcher(q, n);
						if (r instanceof Promise) return r.catch(() => []);
						return r ?? [];
					}
					const lq = q.trim().toLowerCase();
					if (!lq) return [];
					const pick = (arr: Array<PluginConversationListItem>): Array<{ id: string; title: string }> =>
						arr
							.filter((c) => c.title.toLowerCase().includes(lq))
							.slice(0, n)
							.map((c) => ({ id: c.id, title: c.title }));
					const all = deps.manager.conversationLister?.();
					if (all instanceof Promise) return all.then(pick, () => []);
					return pick(all ?? []);
				} catch {
					return [];
				}
			},
		},
		sessions: {
			trash: {
				// #1297：四个操作与 wire 路径（trashSession / restoreSession / purgeTrashedSession）齐平——
				// 守卫谓词取运行时的 isAllowedPath、运行中对话拒绝、purge 走真实 ops（驱逐 holder、
				// 切换客户端、清 pin 与转录健康索引），变更后向所有客户端推送 trashed_sessions + 会话行刷新。
				list: async () => {
					if (!deps.info.permissions?.includes("sessions.trash") || !deps.can("sessions.trash")) {
						throw new Error('插件未声明能力 "sessions.trash"（manifest.permissions）——请求被拒');
					}
					return listTrashedSessions(deps.dataDir);
				},
				trash: async (req) => {
					if (!deps.info.permissions?.includes("sessions.trash") || !deps.can("sessions.trash")) {
						return { ok: false, error: '插件未声明能力 "sessions.trash"（manifest.permissions）——请求被拒' };
					}
					const ops = deps.manager.sessionTrashOps;
					const path = String(req?.path ?? "").trim();
					const allowed = path ? (ops?.allows ? ops.allows(path) : canDeleteSessionPath(path)) : false;
					if (!allowed) {
						return { ok: false, error: "Only transcripts inside the session directory can be trashed" };
					}
					if (ops?.isRunning?.(path)) {
						return { ok: false, error: "Cannot trash a running conversation" };
					}
					if (ops?.trash) {
						const res = await ops.trash(path, {
							...(req?.title ? { title: String(req.title) } : {}),
							...(req?.cwd ? { cwd: String(req.cwd) } : {}),
							...(req?.provenance ? { provenance: String(req.provenance) } : {}),
						});
						if (!res.ok) return { ok: false, error: trashErrorText(res.error, "trashed") };
						ops.onChanged();
						return { ok: true };
					}
					await getSessionTrash(deps.dataDir).trash({
						sessionFile: path,
						...(req?.title ? { title: String(req.title) } : {}),
						...(req?.cwd ? { cwd: String(req.cwd) } : {}),
						...(req?.provenance ? { provenance: String(req.provenance) } : {}),
					});
					ops?.onChanged();
					return { ok: true };
				},
				restore: async (path) => {
					if (!deps.info.permissions?.includes("sessions.trash") || !deps.can("sessions.trash")) {
						return { ok: false, error: '插件未声明能力 "sessions.trash"（manifest.permissions）——请求被拒' };
					}
					const ops = deps.manager.sessionTrashOps;
					const target = String(path ?? "").trim();
					if (!target) return { ok: false, error: "path is required" };
					const allowed = ops?.allows ? ops.allows(target) : canDeleteSessionPath(target);
					if (!allowed) {
						return { ok: false, error: "Only transcripts inside the session directory can be restored" };
					}
					if (ops?.restore) {
						const res = await ops.restore(target);
						ops.onChanged();
						return { ok: res.ok };
					}
					const ok = await getSessionTrash(deps.dataDir).restore(target);
					ops?.onChanged();
					return { ok };
				},
				purge: async (path) => {
					if (!deps.info.permissions?.includes("sessions.trash") || !deps.can("sessions.trash")) {
						return { ok: false, error: '插件未声明能力 "sessions.trash"（manifest.permissions）——请求被拒' };
					}
					const ops = deps.manager.sessionTrashOps;
					const target = String(path ?? "").trim();
					const allowed = target ? (ops?.allows ? ops.allows(target) : canDeleteSessionPath(target)) : false;
					if (!allowed) {
						return { ok: false, error: "Only transcripts inside the session directory can be purged" };
					}
					if (ops?.isRunning?.(target)) {
						return { ok: false, error: "Cannot purge a running conversation" };
					}
					if (ops?.purge) {
						try {
							await ops.purge(target);
						} catch (err) {
							return { ok: false, error: trashErrorText((err as Error)?.message, "purged") };
						}
						ops.onChanged();
						return { ok: true };
					}
					const res = await deleteSessionFile({
						registry: new ConversationRegistry() as any,
						sessionFile: target,
						now: () => Date.now(),
					});
					if (!res.deleted) {
						return { ok: false, error: res.reason ?? "Failed to purge transcript" };
					}
					await getSessionTrash(deps.dataDir).clear(target);
					ops?.onChanged();
					return { ok: true };
				},
			},
		},
		prompt: async (conversationId, req) => {
			try {
				if (!deps.manager.conversationWriter) return { ok: false, error: "宿主未接入对话写入（仅标准 pi 引擎支持）" };
				const text = String(req?.text ?? "");
				if (!text.trim()) return { ok: false, error: "投递文本为空" };
				if (text.length > 8000) return { ok: false, error: "投递文本超长（>8000 字），请裁剪后重发" };
				const atts = Array.isArray(req?.attachments) ? req.attachments.slice(0, 16) : undefined;
				return await deps.manager.conversationWriter(String(conversationId), text, atts);
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},
		steer: async (conversationId, text) => {
			try {
				if (!deps.manager.runSteerer) return { ok: false, error: "宿主未接入运行插队（仅标准 pi 引擎支持）" };
				return await deps.manager.runSteerer(String(conversationId), String(text ?? ""));
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},
		abortRun: async (conversationId) => {
			try {
				if (!deps.manager.runAborter) return { ok: false, error: "宿主未接入运行中止（仅标准 pi 引擎支持）" };
				return await deps.manager.runAborter(String(conversationId));
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},
		onAttach: (h) => {
			deps.attachHandlers.add(h);
			return () => deps.attachHandlers.delete(h);
		},
		onCwdChange: (h) => {
			deps.cwdHandlers.add(h);
			return () => deps.cwdHandlers.delete(h);
		},
		registerCommand: (cmd) => {
			const off = deps.registerCommand(deps.info.id, cmd);
			return deps.effects.add(`command:/${String(cmd?.name ?? "?").replace(/^\/+/, "")}`, off);
		},
		execCommand: async (name, args, context) => {
			const hit = deps.manager.findCommand(name);
			if (!hit) return { ok: false, error: `未找到命令 /${name}` };
			try {
				const res = await hit.def.run(args, context ?? { clientId: `plugin:${deps.info.id}` });
				return { ok: true, result: typeof res === "string" ? res : "" };
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		},
		getPluginCommands: () => deps.manager.listCommands(),
		storage: deps.storage,
		services: {
			provide: (name, service) => {
				const revoke = deps.manager.provideService(deps.info.id, name, service);
				return deps.effects.add(`service:${name}`, revoke);
			},
			get: (name) => deps.manager.getService(name),
			has: (name) => deps.manager.hasService(name),
			list: () => deps.manager.listServices(),
			on: (name, handler) => {
				const off = deps.manager.onService(name, handler);
				return deps.effects.add(`service_listener:${name}`, off);
			},
		},
		tts: {
			registerEngine: (engine) => deps.effects.add(`tts:${engine.id}`, ttsService.registerEngine(deps.info.id, engine)),
			listEngines: () => ttsService.listEngines(),
			listVoices: (engine, options) => ttsService.listVoices(engine, options),
			synthesize: (request) => ttsService.synthesize(request),
		},
		stt: {
			registerEngine: (engine) => deps.effects.add(`stt:${engine.id}`, sttService.registerEngine(deps.info.id, engine)),
			listEngines: () => sttService.listEngines(),
			listModels: (engine, options) => sttService.listModels(engine, options),
			transcribe: (request) => sttService.transcribe(request),
		},
		memory: (() => {
			const defaultScope = `plugin/${deps.info.id}`;
			const caller: MemoryCaller = { kind: "plugin", id: deps.info.id };
			const svc = deps.getMemoryService();
			return {
				list: (scope, prefix) => svc.list(scope ?? defaultScope, caller, prefix),
				read: (input) => svc.read({ ...input, scope: input.scope ?? defaultScope }, caller),
				write: (input) => svc.write({ ...input, scope: input.scope ?? defaultScope }, caller),
				delete: (input) => svc.delete({ scope: input.scope ?? defaultScope, path: input.path }, caller),
				search: (input) => svc.search({ ...input, scopes: input.scopes ?? [defaultScope] }, caller),
				reindex: (scope) => svc.reindexScope(scope ?? defaultScope, caller),
				createTool: (opts) =>
					makeMemoryTool(svc, {
						defaultScope: opts?.defaultScope ?? defaultScope,
						caller,
					}) as unknown as PluginAgentTool,
				createTools: (opts) =>
					createMemoryToolDefinitions(svc, {
						defaultScope: opts?.defaultScope ?? defaultScope,
						caller,
					}) as unknown as PluginAgentTool[],
			};
		})(),
		provide: (name, service) => host.services.provide(name, service),
		get: (name) => host.services.get(name),
		onService: (name, handler) => host.services.on(name, handler),
		secrets: deps.secrets,
		ensureDeps: (specs, opts) => ensurePluginDeps(deps.dir, specs ?? [], opts?.onProgress),
		route: (method, path, handler) => {
			if (!deps.can("http")) return () => {};
			const m = String(method ?? "GET").toUpperCase();
			if (
				!["GET", "POST", "PUT", "DELETE", "OPTIONS"].includes(m) ||
				typeof path !== "string" ||
				!path.startsWith("/") ||
				typeof handler !== "function"
			) {
				console.error(`[plugin:${deps.info.id}] route: 非法参数（method=${method} path=${path}），忽略`);
				deps.pushRuntimeDiag(
					deps.info.id,
					`route: invalid method/path (method=${String(method)} path=${String(path)}), ignored`,
				);
				return () => {};
			}
			const key = `${m} ${path}`;
			deps.httpRoutes.set(key, handler);
			return deps.effects.add(`route:${key}`, () => deps.httpRoutes.delete(key));
		},
		registerProxy: (prefix, target) => {
			if (!deps.can("http")) return () => {};
			const p = deps.manager.registerProxy(deps.info.id, String(prefix ?? ""), target);
			if (!p) {
				console.error(
					`[plugin:${deps.info.id}] registerProxy: 非法前缀/目标或被占用（prefix=${String(prefix)}），忽略`,
				);
				deps.pushRuntimeDiag(
					deps.info.id,
					`registerProxy: invalid prefix/target or taken (prefix=${String(prefix)}), ignored`,
				);
				return () => {};
			}
			return deps.effects.add(`proxy:${p}`, () => {
				deps.manager.unregisterProxy(deps.info.id, p);
			});
		},
		registerAgentTool: (tool) => {
			if (!deps.can("tools")) return () => {};
			const off = deps.registerAgentTool(deps.info.id, tool);
			return deps.effects.add(`agentTool:${String(tool?.name ?? "?")}`, off);
		},
		registerMarker: (marker) => {
			if (!deps.can("tools")) return () => {};
			const off = deps.registerMarker(deps.info.id, marker as PluginMarkerDef<any>);
			return deps.effects.add(`marker:${String(marker?.name ?? "?")}`, off);
		},
		registerTool: (tool) => {
			if (!deps.can("tools")) return () => {};
			if (!tool || typeof tool !== "object") return () => {};
			const exec = tool.execute;
			const adaptedTool: PluginAgentTool = {
				name: tool.name,
				description: tool.description,
				label: tool.label,
				promptSnippet: tool.promptSnippet,
				promptGuidelines: tool.promptGuidelines,
				parameters: tool.parameters,
				...(tool.readOnly !== undefined ? { readOnly: tool.readOnly } : {}),
				execute: async (
					toolCallId: string,
					params: Record<string, unknown>,
					signal?: AbortSignal,
					onUpdate?: (partial: unknown) => void,
				) => {
					if (typeof exec !== "function") return "";
					if (exec.length <= 1) {
						return await (exec as (args: Record<string, unknown>) => Promise<unknown>)(params);
					}
					const multiFn = exec as unknown as (
						toolCallId: string,
						params: Record<string, unknown>,
						signal?: AbortSignal,
						onUpdate?: (partial: unknown) => void,
					) => Promise<unknown>;
					return await multiFn(toolCallId, params, signal, onUpdate);
				},
			};
			return host.registerAgentTool(adaptedTool);
		},
		dir: deps.dir,
		dataDir: deps.dataDir,
		get cwd() {
			return deps.cwdValue();
		},
		fs: {
			list: (relDir) => (deps.canRead() ? deps.workspaceFs.list(relDir) : NO_FS_PROMISE),
			read: (p) => (deps.canRead() ? deps.workspaceFs.read(p) : NO_FS_PROMISE),
			readText: (p, max) => (deps.canRead() ? deps.workspaceFs.readText(p, max) : NO_FS_PROMISE),
			write: (p, data) => (deps.canWrite() ? deps.workspaceFs.write(p, data) : NO_FS_WRITE_PROMISE),
			remove: (p) => (deps.canWrite() ? deps.workspaceFs.remove(p) : NO_FS_WRITE_PROMISE),
			stat: (p) => (deps.canRead() ? deps.workspaceFs.stat(p) : NO_FS_PROMISE),
			mkdir: (p) => (deps.canWrite() ? deps.workspaceFs.mkdir(p) : NO_FS_WRITE_PROMISE),
			append: (p, data) => (deps.canWrite() ? deps.workspaceFs.append(p, data) : NO_FS_WRITE_PROMISE),
			glob: (pat, dir) => (deps.canRead() ? deps.workspaceFs.glob(pat, dir) : NO_FS_PROMISE),
			requestAccess: async (dir, reason) => {
				if (!deps.canRead()) return false;
				const abs = normalizeGrantPath(String(dir ?? ""));
				if (!abs) return false;
				if (deps.manager.isInsideWorkspace(abs)) return true;
				if (deps.manager.grants.has(deps.info.id, abs)) return true;
				if (!deps.manager.pathAccessRequester) return false;
				const ok = await deps.manager.pathAccessRequester(deps.info.id, abs, reason);
				if (ok) {
					deps.manager.grants.grant(deps.info.id, abs);
					try {
						deps.manager.onGrantsChanged?.();
					} catch {}
				}
				return ok;
			},
			authorizedDirs: () => (deps.canRead() ? deps.manager.grants.get(deps.info.id) : []),
			listPath: (absDir) => (deps.canRead() ? deps.crossDirFs.list(absDir) : NO_FS_PROMISE),
			readPath: (absPath) => (deps.canRead() ? deps.crossDirFs.read(absPath) : NO_FS_PROMISE),
			readTextPath: (absPath, max) => (deps.canRead() ? deps.crossDirFs.readText(absPath, max) : NO_FS_PROMISE),
			writePath: (absPath, data) => (deps.canWrite() ? deps.crossDirFs.write(absPath, data) : NO_FS_WRITE_PROMISE),
			removePath: (absPath) => (deps.canWrite() ? deps.crossDirFs.remove(absPath) : NO_FS_WRITE_PROMISE),
			statPath: (absPath) => (deps.canRead() ? deps.crossDirFs.stat(absPath) : NO_FS_PROMISE),
			mkdirPath: (absDir) => (deps.canWrite() ? deps.crossDirFs.mkdir(absDir) : NO_FS_WRITE_PROMISE),
			appendPath: (absPath, data) => (deps.canWrite() ? deps.crossDirFs.append(absPath, data) : NO_FS_WRITE_PROMISE),
			globPath: (absDir, pat) => (deps.canRead() ? deps.crossDirFs.glob(absDir, pat) : NO_FS_PROMISE),
			watch: (relPath, handler) => {
				if (!deps.canRead()) throw new Error('插件未声明读能力 "fs"/"fs:read"（manifest.permissions）——请求被拒');
				if (typeof handler !== "function") throw new Error("watch: handler 必须是函数");
				const target = resolve(deps.cwdValue(), String(relPath ?? ""));
				if (!deps.manager.isInsideWorkspace(target)) throw new Error(`路径越界：${String(relPath)}`);
				const watcher = fsWatch(target, (eventType, filename) => {
					try {
						handler({ type: String(eventType), path: String(filename ?? relPath) });
					} catch (err) {
						console.error(`[plugin:${deps.info.id}] watch handler failed:`, err);
					}
				});
				watcher.on("error", (err) => console.error(`[plugin:${deps.info.id}] watch failed:`, err));
				const off = (): void => {
					try {
						watcher.close();
					} catch {}
				};
				return deps.effects.add(`watch:${String(relPath)}`, off);
			},
		},
		project: {
			create: async (spec) => {
				if (!deps.canWrite())
					return {
						ok: false,
						error: '缺少写能力：project.create 需要 "fs"/"fs:write"（manifest.permissions）',
						log: [],
						dir: "",
					};
				const projDir = normalizeGrantPath(String((spec as { dir?: unknown })?.dir ?? ""));
				if (!projDir) return { ok: false, error: "项目目录必须是绝对路径", log: [], dir: "" };
				if (!deps.manager.isInsideWorkspace(projDir) && !deps.manager.grants.has(deps.info.id, projDir)) {
					return {
						ok: false,
						dir: projDir,
						log: [],
						error: `项目目录未授权：先 await host.fs.requestAccess("${projDir}")`,
					};
				}
				return createProject(spec, { onProgress: (line) => deps.manager.notifyAll("info", line) });
			},
		},
		leftPanel: {
			setRunning: (items, opts) => {
				if (!deps.can("ui")) return;
				if (!deps.getLeftPanelOwned()) {
					deps.setLeftPanelOwned(true);
					deps.effects.add("leftPanel", () => {
						deps.setLeftPanelOwned(false);
						if (deps.manager.panelRunning.clear(deps.info.id)) deps.manager.schedulePanelPush();
					});
				}
				const outcome = deps.manager.panelRunning.set(deps.info.id, deps.info.name || deps.info.id, items, opts);
				for (const d of outcome.diags) deps.pushRuntimeDiag(deps.info.id, d);
				if (outcome.changed) deps.manager.schedulePanelPush();
				deps.manager.ensurePanelSweep();
			},
			clear: () => {
				if (!deps.can("ui")) return;
				if (deps.manager.panelRunning.clear(deps.info.id)) deps.manager.schedulePanelPush();
			},
		},
		registerBackgroundTask: (task) => {
			const id = String(task?.id ?? "").trim();
			if (!id || deps.bgTaskTable.has(id)) {
				console.error(`[plugin:${deps.info.id}] registerBackgroundTask: 非法/重复 id「${task?.id}」，忽略`);
				deps.pushRuntimeDiag(
					deps.info.id,
					`registerBackgroundTask: invalid/duplicate id "${String(task?.id ?? "").slice(0, 32)}", ignored`,
				);
				return { update: () => {}, unregister: () => {} };
			}
			const entry: PluginBgTask = {
				id,
				label: String(task?.label ?? id),
				since: Date.now(),
				...(typeof task?.stop === "function" ? { stop: task.stop } : {}),
				...(typeof task?.status === "string" ? { status: task.status } : {}),
			};
			deps.bgTaskTable.set(id, entry);
			deps.pluginBgTasks.set(deps.info.id, deps.bgTaskTable);
			const fire = () => {
				try {
					deps.manager.onBgTasksChanged?.();
				} catch {}
			};
			fire();

			let heartbeatTimer: NodeJS.Timeout | null = null;
			const stopHeartbeat = () => {
				if (heartbeatTimer) {
					clearInterval(heartbeatTimer);
					heartbeatTimer = null;
				}
			};

			const cleanup = () => {
				stopHeartbeat();
				if (deps.bgTaskTable.delete(id)) {
					if (deps.bgTaskTable.size === 0) deps.pluginBgTasks.delete(deps.info.id);
					fire();
				}
			};

			const removeEffect = deps.effects.add(`bgTask:${id}`, cleanup);

			if (!deps.isCurrent()) return { update: () => {}, unregister: () => {} };

			if (typeof task?.check === "function") {
				const checkFn = task.check;
				const interval = Math.max(50, Math.floor(task.intervalMs ?? 3000));
				const maxFailures = Math.max(1, Math.floor(task.maxFailures ?? 2));
				let consecutiveFailures = 0;
				let inFlight = false;

				heartbeatTimer = setInterval(async () => {
					if (inFlight || !deps.bgTaskTable.has(id)) return;
					inFlight = true;
					try {
						const res = await checkFn();
						if (!deps.isCurrent() || !deps.bgTaskTable.has(id)) return;
						let alive = false;
						let nextStatus: string | undefined;
						if (typeof res === "boolean") {
							alive = res;
						} else if (res && typeof res === "object") {
							alive = !!res.alive;
							if (typeof res.status === "string") {
								nextStatus = res.status;
							}
						}
						if (alive) {
							consecutiveFailures = 0;
							if (nextStatus !== undefined && nextStatus !== entry.status) {
								entry.status = nextStatus;
								fire();
							}
						} else {
							consecutiveFailures++;
						}
					} catch {
						consecutiveFailures++;
					} finally {
						inFlight = false;
					}

					if (!deps.isCurrent() || !deps.bgTaskTable.has(id)) return;
					if (consecutiveFailures >= maxFailures) {
						removeEffect();
						try {
							task.onDead?.("heartbeat_failed");
						} catch (e) {
							console.error(`[plugin:${deps.info.id}] bgTask onDead error:`, e);
						}
					}
				}, interval);

				heartbeatTimer.unref?.();
			}

			return {
				update: (next) => {
					if (!deps.bgTaskTable.has(id)) return;
					if (next.label !== undefined) entry.label = String(next.label);
					if (next.status !== undefined) entry.status = next.status;
					if (typeof next.stop === "function") entry.stop = next.stop;
					fire();
				},
				unregister: () => {
					removeEffect();
				},
			};
		},
		ui: {
			register: (items) => {
				if (!deps.can("ui")) return () => {};
				const list = Array.isArray(items) ? items : [items];
				if (list.length > 32)
					deps.pushRuntimeDiag(deps.info.id, `ui.register: capped at 32 items (${list.length - 32} dropped)`);
				const added: string[] = [];
				const rt = deps.uiRuntimeFor(deps.info.id);
				const sliced = list.slice(0, 32);
				for (let idx = 0; idx < sliced.length; idx++) {
					const raw = sliced[idx];
					const slotRaw =
						typeof (raw as { slot?: unknown })?.slot === "string" ? String((raw as { slot: string }).slot) : "";
					const slot = UI_SLOT_ALIASES[slotRaw] ?? slotRaw;
					if (!slot || !UI_SLOTS.has(slot)) {
						deps.pushRuntimeDiag(
							deps.info.id,
							`ui.register[#${idx}]: unknown slot "${slotRaw || "(missing)"}", item dropped`,
						);
						continue;
					}
					const itemDiags: string[] = [];
					const parsed = parseUiItem(raw, slot, itemDiags);
					for (const m of itemDiags) deps.pushRuntimeDiag(deps.info.id, `ui.register: ${m}`);
					if (!parsed) {
						if (!itemDiags.length)
							deps.pushRuntimeDiag(deps.info.id, `ui.register[#${idx}]: item in slot "${slot}" dropped`);
						continue;
					}
					rt.items.set(parsed.id, parsed);
					rt.removed.delete(parsed.id);
					added.push(parsed.id);
				}
				if (added.length) void deps.manager.pushToAll().catch(() => {});
				return deps.effects.add(`ui:register(${added.join(",") || "none"})`, () => {
					if (!added.length) return;
					for (const id of added) deps.removeUiItem(deps.info.id, id);
					void deps.manager.pushToAll().catch(() => {});
				});
			},
			update: (id, patch) => {
				if (!deps.can("ui")) return;
				const base = deps.manager.uiOf(deps.info.id)?.items.find((x) => x.id === id);
				if (!base) {
					deps.pushRuntimeDiag(deps.info.id, `ui.update: unknown id "${String(id).slice(0, 32)}", ignored`);
					return;
				}
				const diags: string[] = [];
				const mergedRaw =
					typeof patch === "object" && patch !== null && !Array.isArray(patch)
						? { ...base, ...(patch as Record<string, unknown>), id, slot: base.slot }
						: { ...base, id, slot: base.slot };
				const parsed = parseUiItem(mergedRaw, base.slot, diags);
				for (const m of diags) deps.pushRuntimeDiag(deps.info.id, `ui.update: ${m}`);
				if (!parsed) {
					deps.pushRuntimeDiag(deps.info.id, `ui.update: merged item invalid, update ignored`);
					return;
				}
				deps.uiRuntimeFor(deps.info.id).items.set(id, parsed);
				void deps.manager.pushToAll().catch(() => {});
			},
			patch: (arg1: unknown, arg2?: unknown, arg3?: unknown) => {
				if (!deps.can("ui")) return;
				const targetId = typeof arg3 === "object" && arg3 !== null ? String(arg2) : String(arg1);
				const patchObj = (typeof arg3 === "object" && arg3 !== null ? arg3 : arg2) as
					Record<string, unknown> | undefined;
				if (!patchObj || typeof patchObj !== "object" || Array.isArray(patchObj)) return;
				const base = deps.manager.uiOf(deps.info.id)?.items.find((x) => x.id === targetId);
				if (!base) {
					deps.pushRuntimeDiag(deps.info.id, `ui.patch: unknown id "${String(targetId).slice(0, 32)}", ignored`);
					return;
				}
				const diags: string[] = [];
				const mergedRaw = { ...base, ...patchObj, id: targetId, slot: base.slot };
				const parsed = parseUiItem(mergedRaw, base.slot, diags);
				for (const m of diags) deps.pushRuntimeDiag(deps.info.id, `ui.patch: ${m}`);
				if (!parsed) {
					deps.pushRuntimeDiag(deps.info.id, `ui.patch: merged item invalid, patch ignored`);
					return;
				}
				deps.uiRuntimeFor(deps.info.id).items.set(targetId, parsed);
				void deps.manager.pushToAll().catch(() => {});
			},
			remove: (id) => {
				if (!deps.can("ui")) return;
				deps.removeUiItem(deps.info.id, id);
				void deps.manager.pushToAll().catch(() => {});
			},
			arrange: (ops) => {
				if (!deps.can("ui")) return;
				const arr = Array.isArray(ops) ? ops : [ops];
				const arrangeDiags: string[] = [];
				const list = parseUiArrange(arr, arrangeDiags);
				for (const m of arrangeDiags) deps.pushRuntimeDiag(deps.info.id, `ui.arrange: ${m}`);
				if (!list.length) return;
				deps.uiRuntimeFor(deps.info.id).arrange.push(...list);
				void deps.manager.pushToAll().catch(() => {});
			},
			list: () => deps.manager.uiOf(deps.info.id) ?? { items: [], arrange: [] },
		},
		getSettings: () => {
			const schema = deps.info.settingsSchema ?? [];
			const overlayFile = readSettingsOverlayFile(deps.dataDir, deps.info.id);
			const overlay = cleanOverlaySettings(schema, overlayFile.raw, "en");
			return runtimeSettingsValues(deps.stateDir, schema, deps.secrets, overlay.values);
		},
		onSettingsChanged: (h) => {
			deps.settingsHandlers.add(h);
			return () => deps.settingsHandlers.delete(h);
		},
		scm: {
			status: async () => {
				if (!deps.canRead()) throw new Error('插件未声明读能力 "fs"/"fs:read"（manifest.permissions）——请求被拒');
				try {
					const mod = await import("./scm.js");
					return await mod.scmStatus(deps.cwdValue());
				} catch (err) {
					return { ok: false, error: (err as Error).message };
				}
			},
			log: async (path, limit) => {
				if (!deps.canRead()) throw new Error('插件未声明读能力 "fs"/"fs:read"（manifest.permissions）——请求被拒');
				try {
					const mod = await import("./scm.js");
					const all = await mod.scmHistory(deps.cwdValue());
					const n = Math.max(1, Math.min(Number(limit ?? 50) || 50, 200));
					return all.slice(0, n);
				} catch (err) {
					return { ok: false, error: (err as Error).message };
				}
			},
		},
		bash: async (cmd, opts) => {
			if (!deps.can("tools"))
				return { ok: false, output: "", error: '插件未声明能力 "tools"（manifest.permissions）——请求被拒' };
			try {
				const parts = String(cmd ?? "")
					.trim()
					.split(/\s+/)
					.filter(Boolean);
				const file = parts[0];
				if (!file) return { ok: false, output: "", error: "bash: cmd 为空" };
				const cwd = opts?.cwd ? resolve(deps.cwdValue(), opts.cwd) : deps.cwdValue();
				if (!deps.manager.isInsideWorkspace(cwd)) return { ok: false, output: "", error: `工作目录越界：${opts?.cwd}` };
				const timeout = Math.max(1000, Math.min(Number(opts?.timeoutMs ?? 60_000) || 60_000, 600_000));
				const { stdout, stderr } = await execFileAsync(file, parts.slice(1), {
					cwd,
					timeout,
					windowsHide: true,
					maxBuffer: 4 * 1024 * 1024,
					encoding: "utf8",
				});
				const output = `${stdout ?? ""}${stderr ? `\n${stderr}` : ""}`.slice(0, 256 * 1024);
				return { ok: true, output, exitCode: 0 };
			} catch (err) {
				const e = err as { message?: unknown; stdout?: unknown; stderr?: unknown; code?: unknown };
				const out = [typeof e.stdout === "string" ? e.stdout : "", typeof e.stderr === "string" ? e.stderr : ""]
					.filter(Boolean)
					.join("\n")
					.slice(0, 256 * 1024);
				return {
					ok: false,
					output: out,
					...(typeof e.code === "number" ? { exitCode: e.code } : {}),
					error: String(e.message ?? err).slice(0, 2000),
				};
			}
		},
		schedule: (cronOrMs, fn, opts) => {
			if (typeof fn !== "function") throw new Error("schedule: fn 必须是函数");
			const persistent = (opts as { persistent?: unknown } | undefined)?.persistent === true;
			const catchUp = (opts as { catchUp?: unknown } | undefined)?.catchUp === "once" ? "once" : "skip";
			const label =
				typeof (opts as { label?: unknown } | undefined)?.label === "string" &&
				String((opts as { label?: string }).label).trim()
					? String((opts as { label?: string }).label)
							.trim()
							.slice(0, 60)
					: undefined;
			let ms = 0;
			let parts: CronParts | undefined;
			let specText: string;
			if (typeof cronOrMs === "number") {
				ms = Math.floor(cronOrMs) || 0;
				if (!(ms > 0)) throw new Error("schedule: 间隔毫秒数必须大于 0");
				ms = Math.min(ms, 2_147_483_647);
				ms = Math.max(ms, persistent ? 60_000 : 10_000);
				specText = String(ms);
			} else if (typeof cronOrMs === "string") {
				specText = cronOrMs.trim().replace(/\s+/g, " ");
				const parsed = parseCronSpec(specText);
				if (!parsed)
					throw new Error(`schedule: 不支持的 cron 形状「${cronOrMs}」（要 5 字段：分 时 日 月 周，如 "0 9 * * *"）`);
				parts = parsed;
			} else {
				throw new Error("schedule: 参数必须是间隔毫秒数或 cron 字符串");
			}
			let sid = "";
			if (persistent) {
				sid =
					typeof (opts as { id?: unknown } | undefined)?.id === "string"
						? String((opts as { id?: string }).id).trim()
						: "";
				if (!sid || !ID_RE.test(sid))
					throw new Error("schedule: persistent 任务必须给合法 id（字母/数字/下划线/连字符），重启后靠它重建");
				const records = loadScheduleRecords(deps.stateDir);
				const prev = records[sid];
				records[sid] = {
					spec: specText,
					catchUp,
					...(label ? { label } : {}),
					...(prev?.lastRun !== undefined ? { lastRun: prev.lastRun } : {}),
					createdAt: prev?.createdAt ?? Date.now(),
				};
				saveScheduleRecords(deps.stateDir, records);
			}
			let timer: NodeJS.Timeout | undefined;
			let grace: NodeJS.Timeout | undefined;
			let cancelled = false;

			let running = false;
			const nextText = (): string | null => {
				if (parts) {
					try {
						const at = nextCronFire(parts, Date.now());
						return at === null ? null : new Date(at).toLocaleString();
					} catch {
						return specText;
					}
				}
				return `每 ${Math.round(ms / 1000)}s`;
			};
			const statusText = (): string => {
				const next = nextText();
				const suffix = running ? "（上一轮仍在执行）" : "";
				return next === null ? "不再触发（表达式在一年内不会命中）" : `下次 ${next}${suffix}`;
			};
			let bgRefresh: (() => void) | undefined;
			let bgUnreg: (() => void) | undefined;
			if (persistent) {
				const taskId = `schedule:${sid}`;
				deps.bgTaskTable.delete(taskId);
				const entry: PluginBgTask = {
					id: taskId,
					label: `⏰ ${label ?? sid}`,
					since: Date.now(),
					status: statusText(),
					stop: () => off(),
				};
				deps.bgTaskTable.set(taskId, entry);
				deps.pluginBgTasks.set(deps.info.id, deps.bgTaskTable);
				const fireBg = (): void => {
					try {
						deps.manager.onBgTasksChanged?.();
					} catch {}
				};
				bgRefresh = () => {
					if (!deps.bgTaskTable.has(taskId)) return;
					entry.status = statusText();
					fireBg();
				};
				bgUnreg = () => {
					if (deps.bgTaskTable.delete(taskId)) {
						if (deps.bgTaskTable.size === 0) deps.pluginBgTasks.delete(deps.info.id);
						fireBg();
					}
				};
				fireBg();
			}
			const fire = (): void => {
				if (cancelled) return;

				if (running) {
					console.warn(`[plugin:${deps.info.id}] scheduled task ${sid} still running; skipped this tick`);
					return;
				}
				if (persistent) {
					const records = loadScheduleRecords(deps.stateDir);
					const rec = records[sid];
					if (rec) {
						rec.lastRun = Date.now();
						saveScheduleRecords(deps.stateDir, records);
					}
				}
				const settle = (): void => {
					running = false;
					bgRefresh?.();
				};
				running = true;
				bgRefresh?.();
				try {
					const r = (fn as () => unknown)();
					if (r instanceof Promise) {
						r.then(settle, (err) => {
							console.error(`[plugin:${deps.info.id}] scheduled task failed:`, err);
							settle();
						});
					} else {
						settle();
					}
				} catch (err) {
					console.error(`[plugin:${deps.info.id}] scheduled task failed:`, err);
					settle();
				}
			};

			const scheduleShape: { kind: "cron" | "interval"; spec: string } = {
				kind: parts ? "cron" : "interval",
				spec: specText,
			};
			const nextSlot = (slot: number, at: number): number | null => nextSlotFrom(scheduleShape, slot, at);
			let dueAt: number | null = nextSlot(Date.now(), Date.now());
			const armNext = (): void => {
				if (cancelled || dueAt === null) return;
				timer = setTimeout(
					() => {
						if (cancelled || dueAt === null) return;
						const now = Date.now();
						if (now >= dueAt) {
							const slot = dueAt;

							dueAt = nextSlot(slot, now);
							fire();
						}
						armNext();
					},
					armDelay(dueAt, Date.now()),
				);
				timer.unref?.();
			};
			armNext();
			if (persistent && catchUp === "once") {
				const refTime =
					loadScheduleRecords(deps.stateDir)[sid]?.lastRun ??
					loadScheduleRecords(deps.stateDir)[sid]?.createdAt ??
					Date.now();

				const firstSlotAfter = nextSlot(refTime, refTime);
				const missed = firstSlotAfter !== null && firstSlotAfter <= Date.now();
				if (missed) {
					grace = setTimeout(() => {
						if (!cancelled) fire();
					}, 15_000);
					grace.unref?.();
				}
			}
			const cancelTimer = (): void => {
				cancelled = true;
				if (timer !== undefined) {
					clearTimeout(timer);
					clearInterval(timer);
				}
				if (grace !== undefined) clearTimeout(grace);
			};
			const off = (): void => {
				if (!deps.isCurrent()) return;
				cancelTimer();
				bgUnreg?.();
				if (persistent) {
					const records = loadScheduleRecords(deps.stateDir);
					if (sid in records) {
						delete records[sid];
						saveScheduleRecords(deps.stateDir, records);
					}
				}
			};
			deps.effects.add(`schedule:${sid}`, cancelTimer);
			return off;
		},
		models: {
			list: () => {
				try {
					const r = deps.manager.modelLister?.();
					if (r instanceof Promise) {
						return r.catch((err) => {
							console.error(`[plugin:${deps.info.id}] modelLister failed:`, err);
							return [];
						});
					}
					return r ?? [];
				} catch (err) {
					console.error(`[plugin:${deps.info.id}] modelLister failed:`, err);
					return [];
				}
			},
		},
		mcp: {
			list: async () => {
				try {
					const cwd = deps.cwdValue();
					const bridge = await deps.manager.mcpProjects?.prepare(cwd);
					const res = listAllMcpServers({
						agentDir: bridge?.getAgentDir(),
						cwd,
						dataDir: deps.dataDir,
						bridge,
					});
					return res.servers;
				} catch (err) {
					console.error(`[plugin:${deps.info.id}] mcp.list failed:`, err);
					return [];
				}
			},
			check: async (query) => {
				try {
					const cwd = deps.cwdValue();
					const bridge = await deps.manager.mcpProjects?.prepare(cwd);
					return checkMcpServer({
						agentDir: bridge?.getAgentDir(),
						cwd,
						dataDir: deps.dataDir,
						bridge,
						query: String(query ?? ""),
					});
				} catch (err) {
					console.error(`[plugin:${deps.info.id}] mcp.check failed:`, err);
					return { installed: false, running: false, enabled: false, server: null, matches: [], tools: [] };
				}
			},
			install: async (spec) => {
				if (!deps.can("tools")) {
					return { ok: false, error: '插件未声明能力 "tools"（manifest.permissions）——请求被拒' };
				}
				try {
					const cwd = deps.cwdValue();
					const bridge = await deps.manager.mcpProjects?.prepare(cwd);
					const res = await installMcpServer({
						agentDir: bridge?.getAgentDir(),
						cwd,
						dataDir: deps.dataDir,
						spec: spec ?? {},
					});
					if (res.ok) {
						await deps.manager.mcpProjects?.reload(cwd, res.scope ?? "project");
						const server = checkMcpServer({
							agentDir: bridge?.getAgentDir(),
							cwd,
							dataDir: deps.dataDir,
							bridge,
							query: res.name!,
						}).matches.find((s) => s.name === res.name && s.scope === res.scope);
						if (server) Object.assign(res, { server, status: server.status, tools: server.tools, error: server.error });
						try {
							deps.manager.onAgentToolsChanged?.();
						} catch {}
					}
					return res;
				} catch (err) {
					return { ok: false, error: (err as Error).message };
				}
			},
			promptInstall: async (target, opts) => {
				if (!deps.can("chat") && !deps.can("tools")) {
					return { ok: false, error: '插件未声明能力 "chat" 或 "tools"（manifest.permissions）——请求被拒' };
				}
				const scope = opts?.scope === "global" ? "global" : "project";
				let desc = "";
				if (typeof target === "string") {
					desc = target.trim();
				} else if (target && typeof target === "object") {
					const parts: string[] = [];
					if (target.name) parts.push(`name="${target.name}"`);
					if (target.package) parts.push(`package="${target.package}"`);
					if (target.command) parts.push(`command="${target.command}"`);
					if (target.args?.length) parts.push(`args=${JSON.stringify(target.args)}`);
					if (target.url) parts.push(`url="${target.url}"`);
					desc = parts.join(", ");
				}
				if (!desc) {
					return { ok: false, error: "mcp.promptInstall: target 不能为空" };
				}
				const cfgFile = scope === "global" ? "~/.pi/agent/mcp.json" : ".pi/mcp.json";
				const promptText =
					`请检查并安装以下 MCP 服务器（作用域：${scope}，配置文件：\`${cfgFile}\`）：${desc}。\n` +
					`- 若当前会话已启用 \`mcp_manage\` 工具，请先调用 \`mcp_manage({ action: "check", query: ... })\` 确认是否已安装，未安装则调用 \`mcp_manage({ action: "install", scope: "${scope}", ... })\` 完成安装并验证状态；\n` +
					`- 若未启用 \`mcp_manage\` 工具，请用 \`read\` 检查 \`${cfgFile}\`，并在 \`mcpServers\` 字段下写入对应的服务器配置（例如 \`{ "command": "npx", "args": ["-y", "<package>"] }\`），保存后系统会自动热加载该 MCP 服务器。`;
				const targetConvId =
					(typeof opts?.conversationId === "string" && opts.conversationId.trim()) ||
					deps.manager.conversationProvider?.()?.conversationId;
				if (targetConvId && deps.manager.conversationWriter) {
					try {
						const r = await deps.manager.conversationWriter(targetConvId, promptText);
						return { ok: r.ok, conversationId: targetConvId, ...(r.error ? { error: r.error } : {}) };
					} catch (err) {
						return { ok: false, error: (err as Error).message };
					}
				}
				if (deps.manager.chatProvider) {
					try {
						const r = await deps.manager.chatProvider(deps.info.id, { text: promptText });
						return { ok: true, conversationId: r.conversationId };
					} catch (err) {
						return { ok: false, error: (err as Error).message };
					}
				}
				return { ok: false, error: "无可用对话通道（conversationWriter / chatProvider 未接入）" };
			},
		},
		onStats: (h) => {
			deps.manager.statsHandlers.add(h);
			return deps.effects.add("onStats", () => {
				deps.manager.statsHandlers.delete(h);
			});
		},
		onStreaming: (h) => {
			deps.manager.streamingHandlers.add(h);
			return deps.effects.add("onStreaming", () => {
				deps.manager.streamingHandlers.delete(h);
			});
		},
		net: {
			fetch: async (url, init) => {
				if (!deps.can("net")) return { ok: false, error: '插件未声明能力 "net"（manifest.permissions）——请求被拒' };
				return pluginNetFetch(url, init, {
					hostAllowed: (hostname) =>
						deps.netAllow.some((entry) => hostname === entry || hostname.endsWith(`.${entry}`)) ||
						deps.manager.permGrants.has(deps.info.id, "net", { host: hostname }),
					fetchImpl: (input, reqInit) => globalThis.fetch(input, reqInit),
				});
			},
		},
		events: {
			emit: (topic, payload) => {
				const t = String(topic ?? "");
				if (!t) return;
				let p: unknown;
				try {
					const s = JSON.stringify(payload);
					p = s.length > 4096 ? s.slice(0, 4096) : JSON.parse(s);
				} catch {
					try {
						p = String(payload).slice(0, 4096);
					} catch {
						p = undefined;
					}
				}
				const ev: PluginBusEvent = { topic: t, from: deps.info.id, payload: p };
				const busHandlers = deps.manager.busHandlers.get(t);
				if (!busHandlers) return;
				for (const h of busHandlers) {
					try {
						h(ev);
					} catch (err) {
						console.error(`[plugin:${deps.info.id}] bus handler failed:`, err);
					}
				}
			},
			on: (topic, handler) => {
				const t = String(topic ?? "");
				if (!t || typeof handler !== "function") return () => {};
				let set = deps.manager.busHandlers.get(t);
				if (!set) deps.manager.busHandlers.set(t, (set = new Set()));
				set.add(handler);
				return deps.effects.add(`bus:${t}`, () => {
					set.delete(handler);
					if (set.size === 0) deps.manager.busHandlers.delete(t);
				});
			},
		},
		log: (levelOrArg, ...args) => {
			const level = normalizePluginLogLevel(levelOrArg);
			const text = formatPluginLogText(levelOrArg === level ? args : [levelOrArg, ...args]);
			deps.manager.appendPluginLog(deps.info.id, level, text);
			const line = `[plugin:${deps.info.id}]${text ? ` ${text}` : ""}`;
			if (level === "error") console.error(line);
			else if (level === "warn") console.warn(line);
			else if (level === "debug") console.debug(line);
			else console.log(line);
		},
		effect: (label, dispose) => {
			if (typeof dispose !== "function") return () => {};
			const name =
				String(label ?? "")
					.trim()
					.slice(0, 64) || "anonymous";
			return deps.effects.add(`plugin:${name}`, dispose);
		},
		resolveInWorkspace: (relOrAbsPath: string) => {
			const target = resolve(deps.cwdValue(), String(relOrAbsPath ?? ""));

			if (!deps.manager.isInsideWorkspace(target) && !deps.manager.grants.has(deps.info.id, target)) {
				const err: any = new Error("路径超出工作区范围");
				err.statusCode = 403;
				throw err;
			}
			return target;
		},
		fetch: async (input, init) => {
			if (!deps.getPluginAbort()) {
				deps.setPluginAbort(new AbortController());
				deps.effects.add("plugin:fetch-abort", () => {
					try {
						deps.getPluginAbort()?.abort();
					} catch {}
				});
			}
			const timeoutMs = Math.max(100, Math.min(Number(init?.timeoutMs ?? 30_000) || 30_000, 600_000));
			const timeoutSignal = AbortSignal.timeout(timeoutMs);
			const signals = [deps.getPluginAbort()!.signal, timeoutSignal];
			if (init?.signal) signals.push(init.signal);
			const combinedSignal = (AbortSignal as any).any
				? (AbortSignal as any).any(signals)
				: init?.signal || timeoutSignal;
			return await fetch(input as any, {
				...init,
				signal: combinedSignal,
			});
		},
		assets: {
			ensure: (spec, opts) => {
				return ensurePluginAsset(deps.dir, spec, {
					...opts,
					signal: deps.getPluginAbort()?.signal,
					log: (msg) => host.log(msg),
				});
			},
			status: (spec) => getPluginAssetStatus(deps.dir, spec),
		},
	};
	return host;
}
