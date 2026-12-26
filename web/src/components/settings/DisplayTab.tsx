import { useEffect, useState } from "react";
import { FiMessageSquare } from "react-icons/fi";
import { saveHideQuestionNavSettings, useHideQuestionNav } from "../../chat-width-settings";
import { saveSendKeyPref, useEffectiveSendKey, type SendKey } from "../../composer-keys";
import { useT } from "../../i18n";
import { savePresentAutoOpen, usePresentAutoOpen } from "../../present-settings";
import { saveProjectClickSwitch, useProjectClickSwitch } from "../../project-click-settings";
import { saveProjectOrderManual, useProjectOrderManual } from "../../project-order-settings";
import { saveQuietModeSettings, useQuietMode } from "../../quiet-mode";
import type { UiSettingsState } from "../../types";
import { RecapSettings } from "../RecapSettings";
import { FieldRow } from "./FieldRow";
import { ToggleRow } from "./ToggleRow";

type DisplaySettingsSlice = Pick<
	UiSettingsState,
	| "thinkingWrap"
	| "toolsWrap"
	| "toolImagesEnabled"
	| "keepRecentMessages"
	| "compactionPreviewTurns"
	| "reversePagination"
	| "showForkedParentSessions"
	| "retainFinishedConversations"
	| "bgTaskWakeMode"
	| "openRecentSessionOnProjectSwitch"
	| "minimalNewChat"
	| "preserveDraftAcrossConversations"
	| "subagentModels"
>;

/** 交互与输入：常用交互、消息默认折叠及会话列表行为。 */
export function DisplayTab({
	settings,
	onPatch,
}: {
	settings: DisplaySettingsSlice;
	onPatch: (patch: Partial<DisplaySettingsSlice>) => void;
}) {
	const t = useT();
	const quietMode = useQuietMode();
	const hideQuestionNav = useHideQuestionNav();
	const effectiveSendKey = useEffectiveSendKey();
	const presentAutoOpen = usePresentAutoOpen();
	const projectClickSwitch = useProjectClickSwitch();
	const projectOrderManual = useProjectOrderManual();

	const [keepRecentDraft, setKeepRecentDraft] = useState<string>(String(settings.keepRecentMessages ?? 15));
	useEffect(() => {
		setKeepRecentDraft(String(settings.keepRecentMessages ?? 15));
	}, [settings.keepRecentMessages]);
	const [compactionPreviewDraft, setCompactionPreviewDraft] = useState<string>(
		String(settings.compactionPreviewTurns ?? 0),
	);
	useEffect(() => {
		setCompactionPreviewDraft(String(settings.compactionPreviewTurns ?? 0));
	}, [settings.compactionPreviewTurns]);

	return (
		<>
			<div className="set-section">
				<div className="set-section-title">常用交互</div>
				<ToggleRow
					title={t("quietMode")}
					tip={t("quietModeDesc")}
					enabled={quietMode.enabled}
					onToggle={() => saveQuietModeSettings({ ...quietMode, enabled: !quietMode.enabled })}
				/>
				{quietMode.enabled && (
					<FieldRow label={t("quietModeStyle")} htmlFor="quiet-style">
						<select
							id="quiet-style"
							className="set-select"
							value={quietMode.style}
							onChange={(e) =>
								saveQuietModeSettings({ ...quietMode, style: e.target.value === "zero" ? "zero" : "fold" })
							}
						>
							<option value="fold">{t("quietStyleFold")}</option>
							<option value="zero">{t("quietStyleZero")}</option>
						</select>
					</FieldRow>
				)}
				<FieldRow label={t("sendKeyMode")} tip={t("sendKeyModeDesc")} htmlFor="send-key-mode">
					<select
						id="send-key-mode"
						className="set-select"
						value={effectiveSendKey}
						onChange={(e) => saveSendKeyPref(e.target.value as SendKey)}
					>
						<option value="enter">{t("sendKeyEnter")}</option>
						<option value="mod-enter">{t("sendKeyModEnter")}</option>
					</select>
				</FieldRow>
				<ToggleRow
					title={t("minimalNewChat")}
					tip={t("minimalNewChatDesc")}
					enabled={settings.minimalNewChat ?? false}
					onToggle={() => onPatch({ minimalNewChat: !(settings.minimalNewChat ?? false) })}
				/>
				<ToggleRow
					title={t("preserveDraftAcrossConversations")}
					tip={t("preserveDraftAcrossConversationsDesc")}
					enabled={settings.preserveDraftAcrossConversations ?? false}
					onToggle={() =>
						onPatch({
							preserveDraftAcrossConversations: !(settings.preserveDraftAcrossConversations ?? false),
						})
					}
				/>
			</div>

			<div className="set-section">
				<div className="set-section-title">
					<FiMessageSquare className="set-section-icon" />
					消息展示与折叠
				</div>
				<ToggleRow
					title={t("thinkingWrap")}
					tip={t("thinkingWrapDesc")}
					enabled={settings.thinkingWrap ?? true}
					onToggle={() => onPatch({ thinkingWrap: !(settings.thinkingWrap ?? true) })}
				/>
				<ToggleRow
					title={t("toolsWrap")}
					tip={t("toolsWrapDesc")}
					enabled={settings.toolsWrap ?? true}
					onToggle={() => onPatch({ toolsWrap: !(settings.toolsWrap ?? true) })}
				/>
				<ToggleRow
					title={t("toolImages")}
					tip={t("toolImagesDesc")}
					enabled={settings.toolImagesEnabled ?? true}
					onToggle={() => onPatch({ toolImagesEnabled: !(settings.toolImagesEnabled ?? true) })}
				/>
				<ToggleRow
					title={t("hideQuestionNav")}
					tip={t("hideQuestionNavDesc")}
					enabled={hideQuestionNav}
					onToggle={() => saveHideQuestionNavSettings({ hide: !hideQuestionNav })}
				/>
				<ToggleRow
					title={t("presentAutoOpen")}
					tip={t("presentAutoOpenDesc")}
					enabled={presentAutoOpen}
					onToggle={() => savePresentAutoOpen(!presentAutoOpen)}
				/>
				<FieldRow
					label={t("compactionPreviewTurns")}
					tip={t("compactionPreviewTurnsDesc")}
					htmlFor="compaction-preview-turns"
				>
					<input
						id="compaction-preview-turns"
						className="set-input"
						type="number"
						min={0}
						max={100}
						step={1}
						value={compactionPreviewDraft}
						onChange={(e) => setCompactionPreviewDraft(e.target.value)}
						onBlur={() => {
							const n = Math.min(100, Math.max(0, Math.floor(Number(compactionPreviewDraft) || 0)));
							setCompactionPreviewDraft(String(n));
							if (n !== (settings.compactionPreviewTurns ?? 0)) onPatch({ compactionPreviewTurns: n });
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
				</FieldRow>
				<FieldRow label={t("bgTaskWakeMode")} tip={t("bgTaskWakeModeDesc")} htmlFor="bg-task-wake-mode">
					<select
						id="bg-task-wake-mode"
						className="set-select"
						value={settings.bgTaskWakeMode ?? "failures"}
						onChange={(e) =>
							onPatch({
								bgTaskWakeMode:
									e.target.value === "never" ? "never" : e.target.value === "batch" ? "batch" : "failures",
							})
						}
					>
						<option value="failures">{t("bgTaskWakeFailures")}</option>
						<option value="batch">{t("bgTaskWakeBatch")}</option>
						<option value="never">{t("bgTaskWakeNever")}</option>
					</select>
				</FieldRow>
			</div>

			<div className="set-section">
				<div className="set-section-title">会话与项目列表</div>
				<ToggleRow
					title={t("retainFinishedConversations")}
					tip={t("retainFinishedConversationsDesc")}
					enabled={settings.retainFinishedConversations ?? false}
					onToggle={() =>
						onPatch({
							retainFinishedConversations: !(settings.retainFinishedConversations ?? false),
						})
					}
				/>
				<ToggleRow
					title={t("showForkedParents")}
					tip={t("showForkedParentsDesc")}
					enabled={settings.showForkedParentSessions ?? false}
					onToggle={() => onPatch({ showForkedParentSessions: !(settings.showForkedParentSessions ?? false) })}
				/>
				<ToggleRow
					title={t("openRecentSessionOnProjectSwitch")}
					tip={t("openRecentSessionOnProjectSwitchDesc")}
					enabled={settings.openRecentSessionOnProjectSwitch ?? true}
					onToggle={() =>
						onPatch({
							openRecentSessionOnProjectSwitch: !(settings.openRecentSessionOnProjectSwitch ?? true),
						})
					}
				/>
				<ToggleRow
					title={t("projectClickSwitch")}
					tip={t("projectClickSwitchDesc")}
					enabled={projectClickSwitch}
					onToggle={() => saveProjectClickSwitch(!projectClickSwitch)}
				/>
				<ToggleRow
					title={t("projectOrderManual")}
					tip={t("projectOrderManualDesc")}
					enabled={projectOrderManual}
					onToggle={() => saveProjectOrderManual(!projectOrderManual)}
				/>
				<FieldRow label={t("keepRecent")} tip={t("keepRecentDesc")} htmlFor="keep-recent">
					<input
						id="keep-recent"
						className="set-input"
						type="number"
						min={5}
						max={100}
						step={1}
						value={keepRecentDraft}
						onChange={(e) => setKeepRecentDraft(e.target.value)}
						onBlur={() => {
							const n = Math.min(100, Math.max(5, Math.floor(Number(keepRecentDraft) || 15)));
							setKeepRecentDraft(String(n));
							if (n !== settings.keepRecentMessages) onPatch({ keepRecentMessages: n });
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
				</FieldRow>
				<ToggleRow
					title={t("reversePagination")}
					tip={t("reversePaginationDesc")}
					enabled={settings.reversePagination ?? false}
					onToggle={() => onPatch({ reversePagination: !(settings.reversePagination ?? false) })}
				/>
			</div>
			<RecapSettings models={settings.subagentModels ?? []} />
		</>
	);
}
