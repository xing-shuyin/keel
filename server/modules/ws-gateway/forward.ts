import { createConversationBridge } from "../../core/runtime/conversation-manager/execute.js";
/**
 * 客户端消息转发：本地命令之外的消息交给当前会话 / 共享会话 / 跨引擎路由。
 *
 * 从 server/modules/ws-gateway/index.ts 拆出（见 design/2026-12-17-ws-gateway-split.md）。
 * 无状态工厂直接 import；连接级状态由 ForwardLink 注入，clientId / closed 必须实时读取。
 */
import { findEngineHoldingClient } from "../../engine-owner-route.js";
import {
	handleBgServerMessage,
	handleFileMessage,
	handleInteractiveResponseMessage,
	handleModelAndProviderMessage,
	handlePlanAndGoalMessage,
	handlePresetAndDshMessage,
	handleRemoteSshMessage,
	handleScheduleMessage,
	handleScmMessage,
	handleSessionLifecycleMessage,
	handleSettingsMessage,
	handleTerminalMessage,
} from "../../dispatch-domain-handlers.js";
import { handleCanvasMessage } from "../../canvas/canvas-dispatch.js";
import { handleCanvasTriggerMessage } from "../../canvas/canvas-trigger-dispatch.js";
import { handleHostBackgroundTaskMessage } from "../../background-task-service.js";
import { handlePluginMessage } from "../../dispatch-plugin-handlers.js";
import { materializeNativeCliReferences } from "../../native-cli-references.js";
import { probeAllEngines } from "../../engine-probe.js";
import { recordUnknownWsType } from "../../ws-unknown-types.js";
import { resolve } from "node:path";
import type { ClientMessage, ServerMessage } from "../../../shared/protocol.js";
import type { DispatchSession, EngineService } from "../../core/runtime/engine-service.js";
import type { ForwardDeps } from "./index.js";
import { respondState } from "./snapshot.js";

/** 连接级行为端口：由网关注入。 */
export interface ForwardLink {
	send: (msg: ServerMessage) => boolean | void;
	sendShared: (msg: ServerMessage) => void;
	clientId(): string | null;
	closed(): boolean;
	dispatch: (msg: ClientMessage, wireBytes?: number) => void;
	applyDomConsent: (pluginId: string, granted: boolean) => void;
}

export function createForwarder(
	deps: ForwardDeps & ForwardLink,
): (msg: ClientMessage, cs: DispatchSession, targetService?: EngineService) => void {
	const {
		send,
		sendShared,
		clientId,
		closed,
		dispatch,
		applyDomConsent,
		CWD,
		DATA_DIR,
		ORIGIN,
		backgroundTasks,
		broadcastCanvas,
		canvasOrchestrator,
		canvasTriggerRunnerInstance,
		canvasTriggerStore,
		confirmPluginInstallHelper,
		engineHolders,
		findDomConsentById,
		pendingDomConsents,
		pendingPathRequests,
		pendingPermissionRequests,
		pluginInstaller,
		pluginMgr,
		pushPluginGrants,
		pushPluginPermissions,
		reloadPluginsAndPush,
		remoteSshService,
		scheduleQuit,
		scheduler,
		service,
		sessionDirectory,
		sharedStateStore,
		wss,
	} = deps;
	return (msg, cs, targetService) => {
		const cid = clientId();
		if (!cid) return;
		const effectiveService = targetService ?? service;
		try {
			if (effectiveService.dispatchSharedConversationMessage?.(cid, msg)) return;
			if (handleInteractiveResponseMessage(msg, cs, effectiveService, cid, send)) return;
			if (handleFileMessage(msg, cs)) return;
			if (handleScmMessage(msg, cs, send)) return;
			if (handleHostBackgroundTaskMessage(msg, cid, send, backgroundTasks)) return;
			if (handleBgServerMessage(msg, cs)) return;
			if (handlePresetAndDshMessage(msg, cs)) return;
			if (handleModelAndProviderMessage(msg, cs)) return;
			const cliPasteClientId = cid;
			const cliPasteSettings = sharedStateStore.getSettingsSnapshot(cliPasteClientId);
			if (
				handleTerminalMessage(msg, cs, {
					clientId: cliPasteClientId,
					dataDir: DATA_DIR,
					settings: cliPasteSettings,
					send,
					materializeAttachments: (attachments, conversationId, pasteText) =>
						materializeNativeCliReferences(attachments, {
							clientId: cliPasteClientId,
							settings: cliPasteSettings,
							dataDir: DATA_DIR,
							pasteText,
							readPage: async (req, signal) => {
								if (!cs.pageCall) throw new Error("This engine cannot read browser references");
								return cs.pageCall(req, signal, conversationId);
							},
							readConversation: async (source, signal) => {
								if (!cs.readQuickAskConversation) throw new Error("This engine cannot read conversation references");
								return cs.readQuickAskConversation(source, signal);
							},
						}),
				})
			)
				return;
			if (
				cid &&
				(msg.type === "switch_conversation" ||
					msg.type === "switch_session" ||
					msg.type === "new_chat" ||
					msg.type === "set_cwd")
			) {
				service.closeSharedConversation?.(cid);
			}
			if (handleSessionLifecycleMessage(msg, cs, send, effectiveService, cid)) return;
			if (handlePlanAndGoalMessage(msg, cs)) return;
			if (handleScheduleMessage(msg, scheduler, send)) return;
			if (
				handleCanvasTriggerMessage(msg, send, {
					store: canvasTriggerStore,
					runner: canvasTriggerRunnerInstance,
					broadcast: broadcastCanvas,
				})
			)
				return;
			if (handleRemoteSshMessage(msg, remoteSshService, send)) return;
			if (handleSettingsMessage(msg, cs, send)) return;
			if (handleCanvasMessage(msg, DATA_DIR, canvasOrchestrator, send, { runBase: cs.cwd })) return;
			if (
				handlePluginMessage(msg, {
					pluginMgr,
					pluginInstaller,
					cs,
					clientId: cid,
					send,
					dataDir: DATA_DIR,
					cwd: CWD,
					clients: wss.clients,
					pendingPathRequests,
					pendingPermissionRequests,
					pendingDomConsents,
					findDomConsentById,
					applyDomConsent,
					pushPluginGrants,
					pushPluginPermissions,
					reloadPluginsAndPush,
					confirmPluginInstallHelper,
				})
			)
				return;

			let conversationBridge: ReturnType<typeof createConversationBridge> | undefined;
			const bridge = () =>
				(conversationBridge ??= createConversationBridge({
					engineId: targetService && targetService !== service ? "universal" : "pi",
					clientId: cid,
					cs,
					service: effectiveService,
					send: (frame) => send(frame),
					sessionDirectory:
						sessionDirectory ??
						(
							effectiveService as unknown as {
								sessionDirectory?: import("../../session-directory.js").SessionDirectory;
							}
						).sessionDirectory,
					listExternalRunning: () => {
						const fn = (
							effectiveService as unknown as {
								listExternalRunning?: (cid?: string) => { convId: string; sessionId?: string; owner: string }[];
							}
						).listExternalRunning;
						return fn ? fn.call(effectiveService, cid) : [];
					},
					findSessionFileById: (sid) => {
						const fn = (cs as unknown as { findSessionFileById?: (id: string) => string | undefined })
							.findSessionFileById;
						if (fn) return fn.call(cs, sid);
						// pi 引擎：宿主按稳定 session id 找盘上转录（不信任客户端 hint 路径）。
						return sessionDirectory?.findSessionFileById(sid);
					},
					findLocalSession: (key) => {
						const surface = (
							cs as unknown as {
								surface?: () => {
									conversations: () => {
										facts: () => { id: string; sessionId?: string; sessionFile?: string; cwd?: string }[];
									};
								};
							}
						).surface;
						const facts = surface ? surface().conversations().facts() : [];
						const hit = facts.find((f) => f.sessionId === key.id || f.id === key.id || f.sessionFile === key.id);
						if (hit) {
							return { convId: hit.id, ...(hit.sessionFile ? { sessionFile: hit.sessionFile } : {}), cwd: hit.cwd };
						}
						// pi 引擎：行账（session_rows 帧）只给转录路径，行 id 不是驻留句柄；再退到按 id 查盘上转录。
						const running = sessionDirectory?.findRunningConversation(key.id);
						if (running?.conv.sessionFile) {
							return {
								sessionFile: running.conv.sessionFile,
								...(running.conv.cwd ? { cwd: running.conv.cwd } : {}),
							};
						}
						const file = sessionDirectory?.findSessionFileById(key.id);
						return file ? { sessionFile: file } : undefined;
					},
				}));
			switch (msg.type) {
				case "open_session_command": {
					void bridge()
						.open(msg)
						.then((result) => {
							send(result);
						})
						.catch((err) => {
							send({
								type: "session_command_result",
								requestId: msg.requestId,
								ok: false,
								key: msg.key,
								code: "error",
								error: err instanceof Error ? err.message : String(err),
							});
						});
					return;
				}
				case "session_command": {
					void bridge()
						.manage(msg)
						.then((result) => {
							if (result) send(result);
						})
						.catch((err) => {
							if (!msg.requestId) return;
							send({
								type: "session_command_result",
								requestId: msg.requestId,
								ok: false,
								key: msg.key,
								code: "error",
								error: err instanceof Error ? err.message : String(err),
							});
						});
					return;
				}
				case "prompt": {
					if (
						msg.targetConversationId !== undefined &&
						(typeof msg.targetConversationId !== "string" ||
							!msg.targetConversationId ||
							cs.activeConversationId?.() !== msg.targetConversationId)
					) {
						send({
							type: "notice",
							level: "warning",
							text: "发送已取消：目标对话已改变，请重新发送。",
							textEn: "Prompt canceled: the target conversation changed. Please send again.",
						});
						break;
					}
					const hasAttach = Boolean(msg.attachments && msg.attachments.length > 0);
					if (!msg.text?.trim() && !hasAttach) {
						send({
							type: "notice",
							level: "warning",
							text: "发送已忽略：提示词为空且未附带文件或上下文引用。",
							textEn: "Prompt ignored: text is empty and no attachments were provided.",
						});
						break;
					}
					const promptPromise = cs.submitPrompt
						? cs.submitPrompt({
								text: msg.text,
								attachments: msg.attachments,
								queue: msg.queue,
								clientId: msg.clientId,
							})
						: cs.prompt(msg.text, msg.attachments, msg.queue);
					void promptPromise.catch((err: unknown) => {
						// `prompt()` 的前置门禁是直接抛的：不接住就只剩一条 Unhandled Rejection，
						// 用户那边看起来就是「点了发送什么都没发生」。
						send({
							type: "notice",
							level: "error",
							text: `发送失败：${(err as Error)?.message ?? err}`,
							textEn: `Failed to send: ${(err as Error)?.message ?? err}`,
						});
					});
					break;
				}
				case "queue_remove":
					void cs.removeQueued(msg.kind, msg.text, msg.index, msg.id);
					break;
				case "draft_update":
					cs.saveDraft?.(msg.sessionId, msg.text, msg.ts, msg.attachments);
					break;
				case "abort":
					void cs.abort();
					break;
				case "abort_bash":
					void cs.abortBash(msg.conversationId);
					break;
				case "retry_last":
					void cs.retryLast();
					break;
				case "get_state":
					respondState(cs, send, { since: msg.rev });
					break;
				case "get_commands":
					void cs.pushSlashCommands();
					break;
				case "get_tool_info":
					if (typeof cs.getToolInfo === "function") {
						void cs.getToolInfo(msg.name);
					} else {
						send({ type: "tool_info", name: msg.name, found: false, unsupported: true });
					}
					break;
				case "get_tool_prompt":
					if (typeof cs.getToolPrompt === "function") {
						void cs.getToolPrompt(msg.name);
					} else {
						send({ type: "tool_prompt", name: msg.name, found: false, unsupported: true });
					}
					break;
				case "open_scheduled_conversation": {
					// 侧栏「定时任务」行点击：空闲调度宿主先放手，再在本端直接打开该会话（自动跟随工作区）；
					// 若调度任务正在跑，则附着到它的可写共享视图，避免点击无响应。
					service.closeSharedConversation?.(cid);
					const ownerId = msg.taskId.startsWith("scheduler:") ? msg.taskId : `scheduler:${msg.taskId}`;
					const file =
						msg.sessionFile ||
						(msg.conversationId ? service.scheduledConversationFile?.(ownerId, msg.conversationId) : undefined);
					if (!file) {
						send({
							type: "notice",
							level: "warning",
							text: "找不到该定时任务的会话记录（可能尚未产生输出或已清理）",
							textEn: "Session file for this scheduled task was not found.",
						});
						break;
					}
					const release = service.releaseScheduledConversation?.(file);
					if (release?.status === "running" && release.ownerId && release.conversationId) {
						void Promise.resolve(
							service.openSharedConversation?.(cid, release.ownerId, release.conversationId, send, { readOnly: false }),
						);
					} else {
						void cs.switchSession(file);
					}
					break;
				}
				case "open_shared_conversation": {
					// 多端共享：附着到持有方托管的对话上看实时快照，可写视图还能直接发送（同一把活跃运行 / 输入锁）。
					// 不迁移对话所有权；引擎未实现共享视图时退回旧的接手机制。
					if (
						service.openSharedConversation?.(cid, msg.owner, msg.id, sendShared, {
							readOnly: msg.readOnly === true,
						})
					) {
						return;
					}
					const holder = findEngineHoldingClient(engineHolders(), msg.owner, msg.id);
					if (!holder) {
						send({
							type: "notice",
							level: "warning",
							text: "这条对话不在本服务器的任何页面里开着（原生 CLI / 远端设备）—— 请在原窗口查看",
							textEn:
								"That conversation is not open in any page on this server (native CLI / remote device) — check it in the original window.",
						});
						return;
					}
					if (msg.readOnly) {
						send({
							type: "notice",
							level: "info",
							text: "当前引擎不支持共享查看，已改为由本页接管打开",
							textEn: "This engine does not support shared viewing; opening it here instead and taking control.",
						});
					}
					void service.takeOverConversation?.(cid, msg.owner, msg.id);
					return;
				}
				case "take_over_conversation":
					if (typeof service.takeOverConversation === "function") {
						void service.takeOverConversation(cid, msg.owner, msg.id);
					} else {
						send({
							type: "notice",
							level: "error",
							text: "当前引擎不支持过户（take over），请用 pi 引擎",
							textEn: "Takeover is not supported by the current engine; use the pi engine.",
						});
					}
					break;
				case "navigate_question":
					if (typeof service.navigateQuestion === "function") void service.navigateQuestion(cid, msg.id, msg.owner);
					break;
				case "peek_elsewhere_question":
					if (typeof service.peekElsewhereQuestion === "function") {
						void service.peekElsewhereQuestion(cid, msg.owner, msg.id);
					} else {
						send({
							type: "notice",
							level: "error",
							text: "当前引擎不支持跨页作答，请用 pi 引擎",
							textEn: "Cross-page answering is not supported by the current engine; use the pi engine.",
						});
					}
					break;
				case "set_locale":
					void service.setLocale(cid, msg.locale);
					break;
				case "check_update":
					void cs.checkUpdate();
					break;
				case "check_updates_all":
					void cs.checkUpdatesAll(msg.force === true);
					void probeAllEngines(true).then((engines) => {
						if (!closed()) send({ type: "engines_status", engines });
					});
					break;
				case "check_plugin_updates":
					if (typeof cs.checkPluginUpdates === "function") {
						void cs.checkPluginUpdates(true, msg.id);
					}
					break;
				case "restart_service": {
					if (!ORIGIN.supervisor) {
						send({
							type: "notice",
							level: "error",
							text: "当前实例不是由 keel 服务启动的（前台运行），无法自动重启；请在终端里重启，或先用 keel server install 安装服务。",
							textEn:
								"This instance runs in the foreground, not as a keel service — nothing would bring it back. Restart it in its terminal, or install the service with `keel server install`.",
						});
						break;
					}
					send({
						type: "notice",
						level: "info",
						text: "正在重启服务…页面会在服务恢复后自动重连，进行中的对话会自动恢复并继续。",
						textEn:
							"Restarting the service… this page reconnects once it is back; running conversations resume automatically.",
					});
					try {
						service.recordInterruptedRuns();
					} catch {}
					setTimeout(() => void scheduleQuit(), 400);
					break;
				}
				default: {
					const raw = (msg as unknown as { type?: unknown }).type;
					const name = typeof raw === "string" ? raw : String(raw);
					const r = recordUnknownWsType(name);
					if (r.warn) console.warn(`[ws] unknown message type "${name}" (x${r.count})`);
					break;
				}
			}
		} catch (err) {
			console.error(`[dispatch error on "${msg.type}"]:`, err);
			if (!closed()) {
				send({
					type: "notice",
					level: "error",
					text: `操作「${msg.type}」执行出错：${err instanceof Error ? err.message : String(err)}`,
					textEn: `Error executing "${msg.type}": ${err instanceof Error ? err.message : String(err)}`,
				});
			}
		}
	};
}
