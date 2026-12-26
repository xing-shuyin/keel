import type { CSSProperties, Dispatch, MouseEvent, MutableRefObject, ReactNode, SetStateAction } from "react";
import { FiCheck, FiEdit2, FiMoreVertical, FiSquare, FiTrash2, FiX } from "react-icons/fi";
import type { ConvRowItem } from "../../../conv-groups";
import { HostIcon } from "../../../host-icon";
import { useT } from "../../../i18n";
import { nativeCliRowState } from "../../../native-cli";
import type { EngineId, SessionRow } from "../../../types";
import type { UiSlotEntry } from "../../../ui-slots";
import { clearConversationUnread } from "../../../unread-conversations";
import { normalizeSessionPathKey } from "../../../use-chat";
import { categorizeTitle, channelBadgeLabel, type SessionMenuTarget } from "../model";
import type { RowConv } from "../project-tree";
import { rowParentId, rowView } from "../session-row-view";
import { rowErrorTitle, rowIsActive, rowStatusOf, type RowActivityFacts, type RowStatusKind } from "../row-status";
import {
	EngineGlyph,
	RowMain,
	RowStatusIndicator,
	SubagentTreeBadge,
	handoffBadge,
	subagentVerdictBadge,
} from "./RowWidgets";

let __navReqSeq = 0;
function newNavRequestId(): string {
	__navReqSeq += 1;
	return `nav-${Date.now().toString(36)}-${__navReqSeq.toString(36)}`;
}

export interface ConversationRowProps {
	item: ConvRowItem;
	projectPath?: string;
	conversations: SessionRow[];
	sharedConversationOwner?: string;
	activeConversationId: string;
	checkUnread: (keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string }) => boolean;
	confirmTakeover: string | null;
	setConfirmTakeover: Dispatch<SetStateAction<string | null>>;
	confirmDel: string | null;
	setConfirmDel: Dispatch<SetStateAction<string | null>>;
	openSessionMenu: (e: MouseEvent, target: SessionMenuTarget) => void;
	showSessionMenu: (x: number, y: number, target: SessionMenuTarget) => void;
	sessionMenuAvailable: boolean;
	forceArmedRef: MutableRefObject<string | null>;
	panelSend: (
		msg:
			| { type: "switch_conversation"; id: string; engine?: EngineId }
			| { type: "switch_session"; path: string; sessionId?: string }
			| { type: "open_shared_conversation"; owner: string; id: string; readOnly?: boolean }
			| { type: "open_scheduled_conversation"; taskId: string; conversationId?: string; sessionFile?: string }
			| { type: "take_over_conversation"; owner: string; id: string }
			| { type: "peek_elsewhere_question"; owner: string; id: string }
			| { type: "dismiss_conversation"; id: string; withFinishedSubagents?: boolean; force?: boolean; owner?: string }
			| { type: "delete_session"; path: string; engine?: EngineId }
			| { type: "stop_subagent"; id: string }
			| import("../../../types").OpenSessionCommand
			| import("../../../types").SessionCommand,
	) => boolean;
	toggleSubagents: (id: string) => void;
	presetNames?: Record<string, string>;
	delButton: (
		key: string,
		title: string,
		confirmTitle: string,
		onConfirm: () => void,
		icon?: ReactNode,
		skipConfirm?: boolean,
	) => ReactNode;
	renameOverrides: Record<string, string>;
	renaming: string | null;
	setRenaming: Dispatch<SetStateAction<string | null>>;
	renameDraft: string;
	setRenameDraft: Dispatch<SetStateAction<string>>;
	commitRename: (
		key: string,
		msg: import("../../../../../shared/session.js").SessionCommand,
		id: string,
		prevTitle: string,
	) => void;
	cancelRename: () => void;
	finishedSubagentCount: (list: SessionRow[], parentId: string) => number;
	countRunningSubagentDescendants: (list: SessionRow[], scopeId?: string) => number;
	countScopeSubagents: (list: SessionRow[], scopeId?: string) => number;
	renderInlineEntries: (entries: UiSlotEntry[] | undefined, cls: string) => ReactNode;
	runningRowEntries: UiSlotEntry[];
}

export function ConversationRow({
	item: {
		c,
		depth,
		hasKids,
		isCollapsed,
		descendantCount,
		hasStreaming,
		hasError,
		hasQuestion,
		matchedModified,
		parentSessionPath,
	},
	projectPath,
	conversations,
	sharedConversationOwner,
	activeConversationId,
	checkUnread,
	confirmTakeover,
	setConfirmTakeover,
	confirmDel,
	setConfirmDel,
	openSessionMenu,
	showSessionMenu,
	sessionMenuAvailable,
	forceArmedRef,
	panelSend,
	toggleSubagents,
	presetNames,
	delButton,
	renameOverrides,
	renaming,
	setRenaming,
	renameDraft,
	setRenameDraft,
	commitRename,
	cancelRename,
	finishedSubagentCount,
	countRunningSubagentDescendants,
	countScopeSubagents,
	renderInlineEntries,
	runningRowEntries,
}: ConversationRowProps) {
	const t = useT();
	// 行事实的读取口径单源（`session-row-view`）：组件只说「事实」，不管它在协议的哪个嵌套字段里。
	const v = rowView(c);
	const convSessionKey = normalizeSessionPathKey(v.address || v.sessionId || v.id);
	const cliActivity = v.nativeCli?.status?.lastActivityAt ?? v.nativeCli?.status?.updatedAt;
	const convTime = Math.max(c.modified ?? 0, matchedModified ?? 0, cliActivity ?? 0) || undefined;

	if (v.elsewhereOwner) {
		const elseOwner = v.elsewhereOwner;
		const elseConvId = v.id;
		const isPseudo =
			elseOwner.startsWith("plugin:") ||
			elseOwner.startsWith("scheduler:") ||
			elseOwner.startsWith("canvas:") ||
			elseOwner.startsWith("canvas-");
		const isOffline = Boolean(v.elsewhereOffline) && !isPseudo;
		const isScheduler = Boolean(elseOwner.startsWith("scheduler:"));
		const isPlugin = Boolean(elseOwner.startsWith("plugin:"));
		const pluginId = isPlugin ? (elseOwner.split(":")[1] ?? "") : "";
		const channelKey = v.channel ?? pluginId;
		const channelLabel = channelKey ? channelBadgeLabel(channelKey, t) : "";
		const engineGlyph = v.engine ?? (channelKey || isPlugin ? "pi" : undefined);
		const isShared = false;
		const isSubagentRow = Boolean(v.isSubagent);
		// 子代理行点开看它所属的父对话（共享视图）；对话状态仍在宿主运行态里。
		const subagentParentId = isSubagentRow ? (rowParentId(c) ?? undefined) : undefined;
		const sharedConvId = (subagentParentId ?? elseConvId) as string | undefined;
		// 任何端都可以附着到别处托管的对话上（共享视图：可直接看、可直接继续聊，不迁移所有权）。
		// 统一可点击：只要有转录文件路径、稳定会话 id 或可共享定位的持有方 id，就允许直接打开（不再按「主设备/只读」锁死）。
		const rowFile = v.address || "";
		const rowStableSessionId = v.sessionId && !v.sessionId.startsWith("elsewhere:") ? v.sessionId : "";
		// 统一可点击：只要有转录路径、稳定会话 id 或可共享定位的持有方 id，就允许打开（不再按「主设备」锁死）。
		const canClick = Boolean(rowFile || rowStableSessionId || (elseOwner && (isScheduler ? elseConvId : sharedConvId)));
		const active = sharedConversationOwner === elseOwner && activeConversationId === elseConvId;
		// 事实先采集，优先级由 `row-status` 单源裁定（这一族与运行/历史行共用同一张表）。
		const elseFacts: RowActivityFacts = {
			streaming: Boolean(v.isStreaming || hasStreaming),
			completionPending: Boolean(v.completionPending),
			question: Boolean(v.hasQuestion),
			error: v.error,
		};
		const isActuallyRunning = rowIsActive(elseFacts);
		const isUnread =
			!active &&
			!isActuallyRunning &&
			checkUnread({
				id: v.id,
				sessionId: v.sessionId,
				sessionFile: v.address,
			});
		const confirming = false;
		const tooltip = isSubagentRow
			? `${t("subagentBadge")}\n${v.project}`
			: isShared
				? v.project
				: isScheduler
					? `${t("schedulerViewTip")}\n${v.project}`
					: isPlugin
						? `${t("channelConversationViewTip")}\n${v.project}`
						: `${t(isOffline ? "elsewhereOfflineTip" : "sharedConversationViewTip")}\n${v.project}`;

		const { cleanTitle, categoryTag } = categorizeTitle(
			c.title,
			{ fork: Boolean(v.forkFrom || false), scheduler: isScheduler },
			t,
		);
		// 跨端行的状态判据（与其余两族共用 `row-status` 的优先级表）：渲染统一走 `RowStatusIndicator`。
		const elseStatusKind: RowStatusKind | undefined = rowStatusOf({ ...elseFacts, unread: isUnread });
		const elseStatusTitle =
			elseStatusKind === "question"
				? t("takeoverHasQuestion")
				: elseStatusKind === "error"
					? rowErrorTitle(elseFacts)
					: undefined;

		return (
			<div
				className={`lp-row${depth > 0 ? " lp-sub" : ""}${hasKids ? " lp-has-kids" : ""}`}
				data-session-key={convSessionKey}
				data-row-kind="conversation"
				style={depth > 0 ? ({ "--depth": Math.min(depth, 4) } as CSSProperties) : undefined}
				onMouseLeave={() => {
					setConfirmTakeover((k) => (k === v.id ? null : k));
					setConfirmDel((k) => (k === `else:${v.id}` ? null : k));
				}}
				onContextMenu={(e) =>
					openSessionMenu(e, {
						id: elseConvId ?? v.id,
						kind: "elsewhere",
						label: c.title,
						...(elseOwner ? { owner: elseOwner } : {}),
						...(isPseudo ? { pseudo: true } : {}),
					})
				}
			>
				<button
					type="button"
					className={`session-item lp-tree-session-item elsewhere-item${active ? " active" : ""}${canClick ? "" : " elsewhere-static"}${confirming ? " confirm" : ""}${isActuallyRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}`}
					title={tooltip}
					tabIndex={canClick ? 0 : -1}
					onClick={
						canClick
							? () => {
									if (!isScheduler && elseOwner && !isPseudo) {
										panelSend({
											type: "open_session_command",
											key: c.key,
											requestId: newNavRequestId(),
											...(rowFile || elseConvId
												? {
														hint: {
															owner: elseOwner as string,
															...(rowFile ? { address: rowFile } : {}),
															conversationId: String(sharedConvId || elseConvId),
														},
													}
												: { hint: { owner: elseOwner as string, conversationId: String(sharedConvId || elseConvId) } }),
										});
										return;
									}
									if (rowFile) {
										panelSend({
											type: "open_session_command",
											key: c.key,
											requestId: newNavRequestId(),
											hint: {
												...(rowFile ? { address: rowFile } : {}),
												conversationId: String(elseConvId || c.key.id || ""),
											},
										});
										return;
									}
									if (isScheduler) {
										panelSend({
											type: "open_scheduled_conversation",
											taskId: (elseOwner as string).replace(/^scheduler:(?:wake-)?/, ""),
											conversationId: elseConvId as string,
											...(rowFile ? { sessionFile: rowFile } : {}),
										});
										return;
									}
									// 可写共享视图：附着到宿主对话上看实时快照并可直接发送；所有权不迁移。
									panelSend({
										type: "open_shared_conversation",
										owner: elseOwner as string,
										id: sharedConvId as string,
										readOnly: false,
									});
								}
							: undefined
					}
				>
					{engineGlyph && <EngineGlyph engine={engineGlyph} />}
					{active && <span className="conv-current-badge">{t("current")}</span>}
					<span className="conv-title-text" title={c.title}>
						{confirming ? t("takeoverConfirm") : cleanTitle}
					</span>
					{channelLabel && (
						<span className="lp-cli-badge" title={t("channelConversationViewTip")}>
							{channelLabel}
						</span>
					)}

					<span className="conv-meta-zone">
						{hasKids && (
							<SubagentTreeBadge
								count={descendantCount}
								isCollapsed={isCollapsed}
								hasStreaming={hasStreaming}
								hasQuestion={hasQuestion}
								hasError={hasError}
								onToggle={() => toggleSubagents(v.familyId)}
							/>
						)}
						{c.pinned && (
							<span className="pin-badge" title={t("pinnedConversation")}>
								<HostIcon name="pin" />
							</span>
						)}
						{v.isEphemeral && (
							<span className="ephemeral-badge" title={t("newChatEphemeralTip")}>
								{t("newChatEphemeral")}
							</span>
						)}
						{categoryTag && (
							<span className={`category-badge-pill ${categoryTag.key}`}>
								{categoryTag.key === "fork" && (
									<>
										<HostIcon name="fork" />{" "}
									</>
								)}
								{categoryTag.label}
							</span>
						)}
						{v.engine && v.engine !== "pi" && (
							<span className="category-badge-pill engine">{v.engine.toUpperCase()}</span>
						)}

						{isScheduler ? (
							<span className="category-badge-pill scheduler">{t("scheduledTaskBadge")}</span>
						) : !isShared && !isPlugin ? (
							<span className="category-badge-pill elsewhere">
								{isPseudo ? t("elsewherePseudoBadge") : t("elsewhereBadge")}
							</span>
						) : null}

						{isOffline && (
							<span className="category-badge-pill elsewhere offline" title={t("elsewhereOfflineTip")}>
								{t("elsewhereOfflineBadge")}
							</span>
						)}

						{isSubagentRow && (
							<span className="category-badge-pill subagent" title={c.title}>
								{t("subagentBadge")}
							</span>
						)}

						{v.botId && (
							<span className="category-badge-pill bot" title={t("botChatWith", { name: v.botName ?? v.botId })}>
								<HostIcon name="bot" />
								<span className="category-badge-pill-text">{v.botName ?? t("lpBadgeBot")}</span>
							</span>
						)}

						{v.agentPreset && v.agentPreset !== "standard" && (
							<span className="category-badge-pill subagent" title={v.agentPreset}>
								{presetNames?.[v.agentPreset] ?? v.agentPreset}
							</span>
						)}

						{handoffBadge(v, t)}
						{subagentVerdictBadge(v, t)}

						<RowStatusIndicator
							kind={elseStatusKind}
							time={convTime}
							title={elseStatusTitle}
							questionClickable={Boolean(elseOwner && elseConvId && !isPseudo)}
							onQuestionClick={
								elseOwner && elseConvId && !isPseudo
									? (e) => {
											e.stopPropagation();
											panelSend({
												type: "peek_elsewhere_question",
												owner: elseOwner as string,
												id: elseConvId as string,
											});
										}
									: undefined
							}
						/>
					</span>
				</button>
				{sessionMenuAvailable && confirmDel !== `else:${v.id}` && (
					<button
						type="button"
						className="lp-del lp-elsewhere-act"
						style={{ right: 32 }}
						title={t("elsewhereActions")}
						onClick={(e) => {
							e.stopPropagation();
							forceArmedRef.current = null;
							const r = e.currentTarget.getBoundingClientRect();
							showSessionMenu(r.left, r.bottom + 4, {
								id: elseConvId ?? v.id,
								kind: "elsewhere",
								label: c.title,
								...(elseOwner ? { owner: elseOwner } : {}),
								...(isPseudo ? { pseudo: true } : {}),
							});
						}}
					>
						<FiMoreVertical />
					</button>
				)}
				{delButton(
					`else:${v.id}`,
					t("dismissConversation"),
					t("dismissConversationConfirm"),
					() =>
						panelSend({
							type: "dismiss_conversation",
							id: (elseConvId ?? v.id) as string,
							force: true,
							...(elseOwner ? { owner: elseOwner } : {}),
						}),
					<FiX />,
				)}
			</div>
		);
	}

	const active = activeConversationId === v.id || activeConversationId === v.sessionId;
	const isCli = Boolean(v.nativeCli);
	const cliPhase = v.nativeCli?.status?.phase;
	const cliState = isCli ? nativeCliRowState(v.nativeCli, v.error) : undefined;
	const isCliRunning = cliState === "busy";
	const isCliWaiting = cliState === "waiting";
	const isCliExited = cliState === "ended";
	// 事实先采集，优先级由 `row-status` 单源裁定。
	const rowFacts: RowActivityFacts = {
		streaming: Boolean(v.isStreaming || hasStreaming),
		completionPending: Boolean(v.completionPending),
		question: Boolean(hasQuestion || v.hasQuestion || isCliWaiting),
		error: v.error || v.nativeCli?.status?.error || cliPhase === "error",
		cliRunning: isCliRunning,
	};
	const isActuallyRunning = rowIsActive(rowFacts);
	const isUnread =
		!active &&
		!isActuallyRunning &&
		checkUnread({
			id: v.id,
			sessionId: v.sessionId,
			sessionFile: v.address,
		});
	const convKey = `conv:${v.id}`;
	const isArmed = confirmDel === convKey;

	const { cleanTitle, categoryTag } = categorizeTitle(
		renameOverrides[v.id] ?? c.title,
		{
			fork: Boolean(v.forkFrom || false || parentSessionPath),
			scheduler: Boolean(v.elsewhereOwner?.startsWith("scheduler:")),
		},
		t,
	);
	// 状态角标**只由 `row-status` 排一次优先级**；渲染统一走 `RowStatusIndicator`。
	const statusKind: RowStatusKind | undefined = rowStatusOf({ ...rowFacts, unread: isUnread });
	const statusTitle =
		statusKind === "question"
			? cliPhase === "waiting_approval"
				? t("nativeCliSession.waitingApproval")
				: t("nativeCliSession.waitingInput") || t("waitingQuestionBadge")
			: statusKind === "error"
				? (rowErrorTitle(rowFacts) ?? t("nativeCliSession.error"))
				: undefined;

	return (
		<div
			className={`lp-row${depth > 0 ? " lp-sub" : ""}${hasKids ? " lp-has-kids" : ""}`}
			data-session-key={convSessionKey}
			data-row-kind="conversation"
			style={depth > 0 ? ({ "--depth": Math.min(depth, 4) } as CSSProperties) : undefined}
			onMouseLeave={() => setConfirmDel((k) => (k === convKey ? null : k))}
			onContextMenu={(e) => openSessionMenu(e, { id: v.id, kind: "running", label: c.title })}
		>
			<RowMain
				editing={renaming === `conv:${v.id}`}
				className={`session-item lp-tree-session-item ${active ? "active" : ""}${isActuallyRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}`}
				title={`${c.title}${projectPath ? "" : ` — ${v.project}`}`}
				aria-current={active ? "true" : undefined}
				data-lp-nav=""
				onClick={() => {
					// 正在改这一行的名字时不接受「点行 = 切会话」（另一族行 `HistoryRows` 同口径）；
					// 其它行照常响应，否则改一个名字就把整棵左栏的点击冻住。
					if (renaming === `conv:${v.id}`) return;
					clearConversationUnread(v.id);
					if (v.sessionId) clearConversationUnread(v.sessionId);
					if (v.address) clearConversationUnread(v.address);
					if (!active && c.key) {
						panelSend({
							type: "open_session_command",
							key: c.key,
							requestId: newNavRequestId(),
							...(v.address || v.id
								? {
										hint: {
											...(v.address ? { address: v.address } : {}),
											conversationId: v.id,
										},
									}
								: {}),
						});
					} else if (!active) {
						panelSend({
							type: "switch_conversation",
							id: v.id,
							...(v.engine ? { engine: v.engine } : {}),
						});
					}
				}}
			>
				<div className="conv-main-col">
					<div className="conv-title-row">
						{v.nativeCli ? (
							<EngineGlyph
								engine={v.nativeCli.config?.preset ?? v.engine}
								className={`native-cli-conversation-icon${isCliRunning ? " is-running" : isCliWaiting ? " is-waiting" : isCliExited ? " is-exited" : ""}`}
								title={
									cliPhase
										? `${t("nativeCli")} (${t(`nativeCliSession.${cliPhase === "waiting_input" ? "waitingInput" : cliPhase === "waiting_approval" ? "waitingApproval" : cliPhase}`) || cliPhase})`
										: t("nativeCli")
								}
								ariaLabel={t("nativeCli")}
							/>
						) : (
							<EngineGlyph engine={v.engine} />
						)}
						{active && <span className="conv-current-badge">{t("current")}</span>}
						{renaming === `conv:${v.id}` ? (
							<input
								autoFocus
								className="session-rename-input"
								value={renameDraft}
								placeholder={t("renameSessionPlaceholder")}
								onClick={(e) => e.stopPropagation()}
								onChange={(e) => setRenameDraft(e.target.value)}
								onKeyDown={(e) => {
									e.stopPropagation();
									if (e.key === "Enter" && !e.nativeEvent.isComposing) {
										commitRename(`conv:${v.id}`, { type: "session_command", key: c.key, op: "rename" }, v.id, c.title);
									} else if (e.key === "Escape") {
										cancelRename();
									}
								}}
								onBlur={() =>
									commitRename(`conv:${v.id}`, { type: "session_command", key: c.key, op: "rename" }, v.id, c.title)
								}
							/>
						) : (
							<span className="conv-title-text" title={c.title}>
								{cleanTitle}
							</span>
						)}
						{v.nativeCli && <span className="lp-cli-badge">CLI</span>}
						{!v.nativeCli && v.channel && (
							<span className="lp-cli-badge" title={t("channelConversationViewTip")}>
								{channelBadgeLabel(v.channel, t)}
							</span>
						)}

						<span className="conv-meta-zone">
							{hasKids && (
								<SubagentTreeBadge
									count={descendantCount}
									isCollapsed={isCollapsed}
									hasStreaming={hasStreaming}
									hasQuestion={hasQuestion}
									hasError={hasError}
									onToggle={() => toggleSubagents(v.familyId)}
								/>
							)}
							<RowStatusIndicator kind={statusKind} time={convTime} title={statusTitle} />
						</span>
					</div>
					{(() => {
						const verdict = subagentVerdictBadge(v, t);
						const hasTags =
							c.pinned ||
							v.isEphemeral ||
							categoryTag ||
							Boolean(v.botId) ||
							(v.agentPreset && v.agentPreset !== "standard") ||
							Boolean(verdict);
						if (!hasTags) return null;
						return (
							<div className="conv-tags-row">
								{c.pinned && (
									<span className="pin-badge" title={t("pinnedConversation")}>
										<HostIcon name="pin" />
									</span>
								)}
								{v.isEphemeral && (
									<span className="ephemeral-badge" title={t("newChatEphemeralTip")}>
										{t("newChatEphemeral")}
									</span>
								)}
								{categoryTag && (
									<span className={`category-badge-pill ${categoryTag.key}`}>
										{categoryTag.key === "fork" && (
											<>
												<HostIcon name="fork" />{" "}
											</>
										)}
										{categoryTag.label}
									</span>
								)}
								{v.botId && (
									<span className="category-badge-pill bot" title={t("botChatWith", { name: v.botName ?? v.botId })}>
										<HostIcon name="bot" />
										<span className="category-badge-pill-text">{v.botName ?? t("lpBadgeBot")}</span>
									</span>
								)}
								{v.agentPreset && v.agentPreset !== "standard" && (
									<span className="category-badge-pill subagent" title={v.agentPreset}>
										{presetNames?.[v.agentPreset] ?? v.agentPreset}
									</span>
								)}
								{verdict}
							</div>
						);
					})()}
				</div>
			</RowMain>
			{!isArmed && (
				<button
					type="button"
					className="lp-del lp-rename"
					title={t("renameSession")}
					onClick={(e) => {
						e.stopPropagation();
						setConfirmDel(null);
						setRenameDraft(c.title);
						setRenaming(convKey);
					}}
				>
					<FiEdit2 />
				</button>
			)}
			{v.isSubagent && v.readOnly && v.isStreaming && !isArmed && (
				<button
					type="button"
					className="lp-del lp-stop"
					title={t("stopSubagent")}
					onClick={(e) => {
						e.stopPropagation();
						setConfirmDel(null);
						panelSend({ type: "stop_subagent", id: v.id });
					}}
				>
					<FiSquare />
				</button>
			)}
			{(() => {
				const key = convKey;
				const armed = isArmed;
				const nFinished = finishedSubagentCount(conversations, v.id);
				const nRunning = countRunningSubagentDescendants(conversations, v.id);
				const nAll = countScopeSubagents(conversations, v.id);
				// 子代理会话不该被「移出运行列表」（它本来就不在运行列表里）：× 是直接删除转录。
				if (v.subagentChild && nAll === 0 && !v.isStreaming) {
					return delButton(
						key,
						t("deleteSession"),
						t("deleteSessionConfirm"),
						() => panelSend({ type: "session_command", key: c.key, op: "delete" }),
						<FiTrash2 />,
					);
				}
				if (nAll === 0 && !v.isStreaming) {
					return delButton(
						key,
						t("dismissConversation"),
						t("dismissConversationConfirm"),
						() => panelSend({ type: "session_command", key: c.key, op: "close" }),
						<FiX />,
						!v.nativeCli,
					);
				}
				if (nAll === 0) {
					return delButton(
						key,
						t("dismissConversation"),
						t("dismissStreamingConfirm"),
						() => panelSend({ type: "dismiss_conversation", id: v.id, force: true }),
						<FiX />,
					);
				}
				if (!armed) {
					return (
						<button
							type="button"
							className="lp-del"
							title={t("dismissConversation")}
							onClick={(e) => {
								e.stopPropagation();
								setConfirmDel(key);
							}}
						>
							<FiX />
						</button>
					);
				}
				return (
					<span className="lp-del-group">
						<button
							type="button"
							className="lp-del-opt danger"
							title={t("forceDismissTitle", { n: nAll, m: nRunning })}
							onClick={(e) => {
								e.stopPropagation();
								setConfirmDel(null);
								panelSend({ type: "dismiss_conversation", id: v.id, force: true });
							}}
						>
							{t("dismissForceAll")}
						</button>
						<button
							type="button"
							className="lp-del confirm"
							title={
								nRunning > 0
									? nFinished > 0
										? t("dismissFinishedSubagentsScoped", { n: nFinished })
										: t("dismissConversationConfirm")
									: t("dismissConversationConfirm")
							}
							onClick={(e) => {
								e.stopPropagation();
								setConfirmDel(null);
								panelSend({ type: "dismiss_conversation", id: v.id, withFinishedSubagents: true });
							}}
						>
							<FiCheck />
						</button>
					</span>
				);
			})()}
			{renderInlineEntries(runningRowEntries, "lp-slot-sessions")}
		</div>
	);
}
