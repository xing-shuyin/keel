import type { CSSProperties, Dispatch, MouseEvent, ReactNode, SetStateAction } from "react";
import { FiEdit2 } from "react-icons/fi";
import { HostIcon } from "../../../host-icon";
import { useT } from "../../../i18n";
import { nativeCliRowState } from "../../../native-cli";
import type { EngineId, SessionRow } from "../../../types";
import type { UiSlotEntry } from "../../../ui-slots";
import { clearConversationUnread } from "../../../unread-conversations";
import { normalizeSessionPathKey } from "../../../use-chat";
import { categorizeTitle, channelBadgeLabel, type SessionMenuTarget } from "../model";
import { rowId, rowView } from "../session-row-view";
import type { HistoryRunningInfo } from "../project-tree";
import { rowErrorTitle, rowIsActive, rowStatusOf, type RowActivityFacts, type RowStatusKind } from "../row-status";
import { EngineGlyph, RowMain, RowStatusIndicator, SubagentTreeBadge } from "./RowWidgets";

export interface HistorySessionRowProps {
	session: SessionRow;
	currentFile: string | null;
	sharedConversationOwner?: string;
	activeConversationId: string;
	transition?: { kind: string; target: string } | null;
	getHistoryRunningInfo: (s: SessionRow) => HistoryRunningInfo | undefined;
	checkUnread: (keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string }) => boolean;
	renameOverrides: Record<string, string>;
	renaming: string | null;
	setRenaming: Dispatch<SetStateAction<string | null>>;
	renameDraft: string;
	setRenameDraft: Dispatch<SetStateAction<string>>;
	commitRename: (key: string, msg: { type: "rename_session"; path: string }, path: string, prevTitle: string) => void;
	cancelRename: () => void;
	confirmDel: string | null;
	setConfirmDel: Dispatch<SetStateAction<string | null>>;
	openSessionMenu: (e: MouseEvent, target: SessionMenuTarget) => void;
	panelSend: (
		msg:
			| { type: "switch_conversation"; id: string; engine?: EngineId }
			| { type: "switch_session"; path: string; engine?: EngineId }
			| { type: "delete_session"; path: string; engine?: EngineId },
	) => boolean;
	delButton: (key: string, title: string, confirmTitle: string, onConfirm: () => void) => ReactNode;
	renderInlineEntries: (entries: UiSlotEntry[] | undefined, cls: string) => ReactNode;
	historyRowEntries: UiSlotEntry[];
	/** 折叠 / 展开这条历史会话名下的子代理（与运行行共用同一份折叠状态）。 */
	toggleSubagents: (id: string) => void;
	collapsedSubagents: Set<string>;
}

export function HistorySessionRow({
	session: s,
	currentFile,
	sharedConversationOwner,
	activeConversationId,
	transition,
	getHistoryRunningInfo,
	checkUnread,
	renameOverrides,
	renaming,
	setRenaming,
	renameDraft,
	setRenameDraft,
	commitRename,
	cancelRename,
	confirmDel,
	setConfirmDel,
	openSessionMenu,
	panelSend,
	delButton,
	renderInlineEntries,
	historyRowEntries,
	toggleSubagents,
	collapsedSubagents,
}: HistorySessionRowProps) {
	const t = useT();
	// 行事实的读取口径单源（`session-row-view`）。
	const v = rowView(s);
	const displayTitle = v.displayName || v.firstMessage?.trim();
	const defaultTitle = displayTitle && displayTitle.length > 0 ? displayTitle : t("emptyChat");

	const normCur = normalizeSessionPathKey(currentFile);
	const normPath = normalizeSessionPathKey(v.address);
	const runInfo = getHistoryRunningInfo(s);
	const runConv = runInfo?.conv;
	const rv = runConv ? rowView(runConv) : undefined;
	const cliLive = rv?.nativeCli;
	const runId = runConv ? rowId(runConv) : undefined;
	const active = Boolean(
		(!sharedConversationOwner && activeConversationId && runId === activeConversationId) ||
		(normCur && normCur === normPath && (!runId || !activeConversationId || runId === activeConversationId)),
	);
	const switching = transition?.kind === "session" && normalizeSessionPathKey(transition.target) === normPath;
	const isStreaming = Boolean(runInfo?.isStreaming);
	const hasQuestion = Boolean(runInfo?.hasQuestion);
	const hasError = Boolean(runInfo?.hasError || runInfo?.error);
	const isCli = Boolean(v.nativeCli || v.nativeCliConfig || cliLive);
	const channelKey = v.channel ?? rv?.channel;
	const channelLabel = channelKey ? channelBadgeLabel(channelKey, t) : "";
	const cliPhase = cliLive?.status?.phase;
	const cliState = isCli ? nativeCliRowState(cliLive, runInfo?.error) : undefined;
	const isCliRunning = cliState === "busy";
	const isCliWaiting = cliState === "waiting";
	const isCliExited = cliState === "ended";
	// 事实先采集，优先级由 `row-status` 单源裁定（与运行/跨端行共用同一张表）。
	const rowFacts: RowActivityFacts = {
		switching,
		streaming: Boolean(runInfo?.isStreaming),
		completionPending: Boolean(runInfo?.completionPending),
		question: Boolean(hasQuestion || isCliWaiting),
		error: runInfo?.error || cliLive?.status?.error || hasError || cliPhase === "error",
		cliRunning: isCliRunning,
	};
	const isActuallyRunning = rowIsActive(rowFacts);
	const isUnread =
		!active &&
		!isActuallyRunning &&
		checkUnread({
			id: runConv ? rowId(runConv) : undefined,
			sessionId: v.sessionId,
			sessionFile: v.address,
			path: v.address,
		});

	const rawTitle = renameOverrides[v.address] ?? defaultTitle;
	const { cleanTitle, categoryTag } = categorizeTitle(
		rawTitle,
		{
			fork: Boolean(rv?.forkFrom),
			scheduler: Boolean(runConv?.activity.elsewhere?.startsWith("scheduler:")),
			tui: false,
		},
		t,
	);

	const sessionKey = normPath || normalizeSessionPathKey(v.sessionId) || v.address;
	const botId = rv?.botId;
	const botName = rv?.botName;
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

	const subagentTotal = v.childCount;
	return (
		<div
			className={`lp-row${v.depth && v.depth > 0 ? " lp-sub" : ""}`}
			style={v.depth && v.depth > 0 ? ({ "--depth": Math.min(v.depth, 4) } as CSSProperties) : undefined}
			data-session-key={sessionKey}
			data-row-kind="history"
			onMouseLeave={() => setConfirmDel((k) => (k === `sess:${v.address}` ? null : k))}
			onContextMenu={(e) => openSessionMenu(e, { id: v.address, kind: "history", label: rawTitle, pinned: v.pinned })}
		>
			<RowMain
				editing={renaming === v.address}
				className={`session-item lp-tree-session-item ${active ? "active" : ""} ${switching ? "switching" : ""}${isActuallyRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}`}
				title={v.address}
				disabled={switching}
				aria-current={active ? "true" : undefined}
				data-lp-nav=""
				onClick={() => {
					// 只挡「正在改这一行」，不是「任意一行在改名就全网不响应」：
					// 以前拿全局 `renaming` 当模式位，改一个名字期间所有历史行都点不动（死点击）。
					if (renaming === v.address || switching) return;
					clearConversationUnread(v.address);
					if (v.sessionId) clearConversationUnread(v.sessionId);
					if (runId) clearConversationUnread(runId);
					if (runId && !runConv?.activity.elsewhere) {
						if (!active)
							panelSend({
								type: "switch_conversation",
								id: runId,
								...(runConv?.key.engine ? { engine: runConv?.key.engine } : {}),
							});
						return;
					}
					if (!active)
						panelSend({
							type: "switch_session",
							path: v.address,
							...(v.engine ? { engine: v.engine } : {}),
						});
				}}
			>
				<div className="conv-main-col">
					<div className="conv-title-row">
						{active && <span className="conv-current-badge">{t("current")}</span>}
						{isCli ? (
							<EngineGlyph
								engine={v.nativeCliConfig?.preset ?? cliLive?.config?.preset ?? v.engine}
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
						{renaming === v.address ? (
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
										commitRename(v.address, { type: "rename_session", path: v.address }, v.address, rawTitle);
									} else if (e.key === "Escape") {
										cancelRename();
									}
								}}
								onBlur={() => commitRename(v.address, { type: "rename_session", path: v.address }, v.address, rawTitle)}
							/>
						) : (
							<span className="conv-title-text" title={rawTitle}>
								{cleanTitle}
							</span>
						)}
						{isCli && <span className="lp-cli-badge">CLI</span>}
						{!isCli && channelLabel && (
							<span className="lp-cli-badge" title={t("channelConversationViewTip")}>
								{channelLabel}
							</span>
						)}
						<span className="conv-meta-zone">
							{subagentTotal > 0 && (
								<SubagentTreeBadge
									count={subagentTotal}
									isCollapsed={collapsedSubagents.has(v.familyId)}
									onToggle={() => toggleSubagents(v.familyId)}
								/>
							)}
							<RowStatusIndicator kind={statusKind} time={v.modified} title={statusTitle} />
						</span>
					</div>
					{(v.pinned || rv?.isEphemeral || categoryTag || Boolean(botId)) && (
						<div className="conv-tags-row">
							{v.pinned && (
								<span className="pin-badge" title={t("pinnedConversation")}>
									<HostIcon name="pin" />
								</span>
							)}
							{rv?.isEphemeral && (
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
							{botId && (
								<span className="category-badge-pill bot" title={t("botChatWith", { name: botName ?? botId })}>
									<HostIcon name="bot" />
									<span className="category-badge-pill-text">{botName ?? t("lpBadgeBot")}</span>
								</span>
							)}
						</div>
					)}
				</div>
			</RowMain>
			{confirmDel !== `sess:${v.address}` && (
				<button
					type="button"
					className="lp-del lp-rename"
					title={t("renameSession")}
					onClick={(e) => {
						e.stopPropagation();
						setConfirmDel(null);
						setRenameDraft(v.title);
						setRenaming(v.address);
					}}
				>
					<FiEdit2 />
				</button>
			)}
			{/* 删除只在「真的没人在跑」时给：`completionPending`（排队/收尾）也算在跑。 */}
			{!(isStreaming || rowFacts.completionPending) &&
				delButton(`sess:${v.address}`, t("deleteSession"), t("deleteSessionConfirm"), () => {
					panelSend({
						type: "delete_session",
						path: v.address,
						...(v.engine ? { engine: v.engine } : {}),
					});
				})}
			{renderInlineEntries(historyRowEntries, "lp-slot-sessions")}
		</div>
	);
}
