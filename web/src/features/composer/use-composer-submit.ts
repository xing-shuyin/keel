import { useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import { appSend, useAppField } from "../../app-globals";
import type { DraftAttachment } from "../../composer-draft";
import { restoreComposerAttachments } from "../../composer-bridge";
import { buildBotDraftPrompt, startBotDraftChat } from "../../bot-create";
import { goalMaterialsOf, sendBlockedReason } from "../../composer-gate";
import { groupMessageTargets } from "../../device-group-messages";
import { setGoalCompose, setGoalPlan } from "../../goal-compose";
import {
	groupReferenceDestination,
	serializeGroupMemberReferences,
	type GroupMemberReference,
} from "../../group-member-reference";
import { useT } from "../../i18n";
import { recordModelUsage } from "../../model-usage";
import { pushPromptHistory } from "../../prompt-history";
import { hasActiveQuestionSubmit, submitActiveQuestionFromComposer } from "../../question-composer-bridge";
import { expandTemplateCommand } from "../../template-commands";
import { openSessionTree } from "../session-tree/session-tree-store";
import type { GoalStatus } from "../../types";
import type { ComposerAttachmentItem } from "./ComposerAttachmentChips";

export interface UseComposerSubmitOptions {
	text: string;
	setText: Dispatch<SetStateAction<string>>;
	attachments: ComposerAttachmentItem[];
	connected: boolean;
	sessionReady: boolean;
	isTouch: boolean;
	goalMode: boolean;
	goalRefine: boolean;
	goalPlan: boolean;
	goal?: GoalStatus | null;
	capabilities: { conversationRef?: boolean };
	groupDevices?: readonly GroupMemberReference["member"][];
	groupPlanOnly: boolean;
	onGroupSend?: (
		text: string,
		targets: string[],
		conversationId?: string,
		options?: { planOnly?: boolean },
	) => Promise<boolean>;
	selectedGroupDevices: MutableRefObject<Set<string>>;
	groupReferences: MutableRefObject<GroupMemberReference[]>;
	groupReferenceText: MutableRefObject<string>;
	textMirrorRef: MutableRefObject<string>;
	historyIndexRef: MutableRefObject<number>;
	draftRef: MutableRefObject<string>;
	taRef: RefObject<HTMLTextAreaElement | null>;
	clearDraftAfterConsume: () => void;
	flushComposerDraft: () => void;
	noteComposerEdit: (value: string) => void;
	onNotice: (level: "info" | "warning" | "error", text: string) => void;
	onSent: () => void;
	setHelpWidth: Dispatch<SetStateAction<number | undefined>>;
	setShowHelp: Dispatch<SetStateAction<boolean>>;
	copyLastAssistant: () => Promise<void>;
	botDraftMode: boolean;
	setBotDraftMode: Dispatch<SetStateAction<boolean>>;
	activeBotId?: string | null;
	botDraftPrompt?: string;
	botDraftDefaultPrompt?: string;
	cwd: string;
	conversationId?: string;
	switchUnconfirmed?: boolean;
	commandTemplates: Parameters<typeof expandTemplateCommand>[1];
	model?: { provider: string; id: string } | null;
}

export function useComposerSubmit({
	text,
	setText,
	attachments,
	connected,
	sessionReady,
	isTouch,
	goalMode,
	goalRefine,
	goalPlan,
	goal,
	capabilities,
	groupDevices,
	groupPlanOnly,
	onGroupSend,
	selectedGroupDevices,
	groupReferences,
	groupReferenceText,
	textMirrorRef,
	historyIndexRef,
	draftRef,
	taRef,
	clearDraftAfterConsume,
	flushComposerDraft,
	noteComposerEdit,
	onNotice,
	onSent,
	setHelpWidth,
	setShowHelp,
	copyLastAssistant,
	botDraftMode,
	setBotDraftMode,
	activeBotId,
	botDraftPrompt,
	botDraftDefaultPrompt,
	cwd,
	conversationId,
	switchUnconfirmed,
	commandTemplates,
	model,
}: UseComposerSubmitOptions) {
	const t = useT();
	const groupSending = useRef(false);

	const submittedInRenderRef = useRef(false);
	/** #1304：最近一次发出的输入 id（发送被拒时据此把原文/附件还给输入框） */
	const pendingPromptsRef = useRef<
		Map<
			string,
			{
				rawText: string;
				attachments: ComposerAttachmentItem[];
				targetConvId?: string;
				at: number;
			}
		>
	>(new Map());
	const promptRejection = useAppField("promptRejection");
	const currentConvIdRef = useRef(conversationId);
	currentConvIdRef.current = conversationId;

	// #1304：收到 prompt_rejected 回执时把原文与附件放回输入框（只恢复用户还没写新内容的部分，不覆盖正在输入的新草稿）。
	useEffect(() => {
		if (!promptRejection) return;
		const map = pendingPromptsRef.current;
		let entry: { rawText: string; attachments: ComposerAttachmentItem[]; targetConvId?: string } | undefined;
		if (promptRejection.promptId && map.has(promptRejection.promptId)) {
			entry = map.get(promptRejection.promptId)!;
			map.delete(promptRejection.promptId);
		} else if (map.size === 1) {
			// 服务端没带 promptId（旧路径）且只有一条在途发送：兜底恢复它。
			const [firstKey, firstVal] = [...map.entries()][0]!;
			entry = firstVal;
			map.delete(firstKey);
		}
		if (!entry) return;
		const restoredText = entry.rawText;
		const currentText = textMirrorRef.current;
		const nextText = currentText.trim()
			? restoredText
				? `${restoredText}
${currentText.replace(/^s+/, "")}`
				: currentText
			: restoredText;
		setText(nextText);
		noteComposerEdit(nextText);
		draftRef.current = nextText;
		if (entry.attachments.length > 0) {
			restoreComposerAttachments(
				entry.attachments.map((a) => ({
					path: a.path,
					name: a.name,
					...(a.mode ? { mode: a.mode as DraftAttachment["mode"] } : {}),
					...(a.quote ? { quote: a.quote } : {}),
					...(a.terminalId ? { terminalId: a.terminalId } : {}),
					...(a.conversationId ? { conversationId: a.conversationId } : {}),
					...(a.sessionPath ? { sessionPath: a.sessionPath } : {}),
					...(a.lines ? { lines: a.lines } : {}),
					...(a.imageData ? { imageData: a.imageData } : {}),
					...(a.mimeType ? { mimeType: a.mimeType } : {}),
					...(a.fileData ? { fileData: a.fileData } : {}),
					...(a.attachmentHash ? { attachmentHash: a.attachmentHash } : {}),
					...(a.attachmentUrl ? { attachmentUrl: a.attachmentUrl } : {}),
					...(typeof a.size === "number" ? { size: a.size } : {}),
				})),
			);
		}
		taRef.current?.focus();
		onNotice("error", t("promptSendFailed", { reason: promptRejection.reason }));
	}, [promptRejection]);
	useEffect(() => {
		submittedInRenderRef.current = false;
	}, [text, attachments]);

	const buildPromptAttachments = () =>
		attachments.map((a) => {
			if (a.mode === "quote") return { path: "", mode: "quote" as const, quote: a.quote };
			if (a.attachmentHash) {
				return {
					path: a.path,
					attachmentHash: a.attachmentHash,
					attachmentUrl: a.attachmentUrl,
					mimeType: a.mimeType,
					name: a.name,
					size: a.size,
				};
			}
			if (a.imageData) {
				return {
					path: "",
					imageData: a.imageData,
					mimeType: a.mimeType,
					name: a.name,
				};
			}
			if (a.fileData) {
				return {
					path: "",
					fileData: a.fileData,
					mimeType: a.mimeType,
					name: a.name,
					size: a.size,
				};
			}
			return {
				path: a.path,
				mode: a.mode,
				...(a.lines ? { lines: a.lines } : {}),
				...(a.mode === "page" || a.mode === "canvas" || a.mode === "terminal" ? { name: a.name } : {}),
				...(a.mode === "terminal" && a.terminalId ? { terminalId: a.terminalId } : {}),
				...(a.mode === "conversation"
					? {
							name: a.name,
							...(a.conversationId ? { conversationId: a.conversationId } : {}),
							...(a.sessionPath ? { sessionPath: a.sessionPath } : {}),
						}
					: {}),
			};
		});

	const goalMaterials = () => {
		const projection = goalMaterialsOf(buildPromptAttachments());
		if (projection.unusable.length > 0) {
			onNotice("warning", t("goalMaterialUnaddressable", { names: projection.unusable.join("、") }));
		}
		return projection;
	};

	const dispatchPrompt = (
		promptText: string,
		rawText: string,
		queue: boolean,
		onAccepted: () => void,
		focusOnAccept: boolean,
		interrupt = false,
	) => {
		// #1304：这条输入带一个稳定 id —— 服务端按它做幂等（重发同一 id 不会执行两次），
		// 发送被拒时也能凭它把原文/附件还给输入框。
		const promptId = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		pendingPromptsRef.current.set(promptId, {
			rawText,
			attachments: [...attachments],
			...(conversationId ? { targetConvId: conversationId } : {}),
			at: Date.now(),
		});
		// 兜底 TTL（90s）：若这条消息顺利进引擎，不清除会泄漏 Map —— 这里只是输入框本地 Map，条目很小。
		setTimeout(() => {
			const m = pendingPromptsRef.current.get(promptId);
			if (m && Date.now() - m.at >= 85_000) pendingPromptsRef.current.delete(promptId);
		}, 90_000);
		if (
			!appSend({
				type: "prompt",
				text: promptText,
				queue,
				clientId: promptId,
				...(interrupt && !queue ? { interrupt: true } : {}),
				attachments: buildPromptAttachments(),
				...(conversationId ? { targetConversationId: conversationId } : {}),
			})
		) {
			onNotice("error", t("netDisconnected"));
			return;
		}
		if (rawText || attachments.length > 0) pushPromptHistory(rawText, attachments);
		historyIndexRef.current = -1;
		draftRef.current = "";
		onAccepted();
		onSent();
		if (model) recordModelUsage(`${model.provider}/${model.id}`);
		if (focusOnAccept) taRef.current?.focus();
	};

	const submit = (queue = false, interrupt = false) => {
		if (submittedInRenderRef.current) return;
		if (switchUnconfirmed) {
			onNotice("warning", t("sessionInitializingNotice"));
			return;
		}
		const trimmed = text.trim();
		const hasAttach = attachments.length > 0;

		if (!trimmed && (goalMode || !hasAttach)) return;
		if (!groupDevices && !goalMode && !queue && hasActiveQuestionSubmit()) {
			if (submitActiveQuestionFromComposer()) return;
		}
		if (!connected) {
			onNotice("error", t("netDisconnected"));
			return;
		}
		if (!sessionReady) {
			onNotice("warning", t("sessionInitializingNotice"));
			return;
		}
		if (groupDevices) {
			if (!onGroupSend || groupSending.current) return;
			let destination: string | undefined;
			try {
				destination = groupReferenceDestination(groupReferences.current);
			} catch (error) {
				onNotice("error", (error as Error).message);
				return;
			}
			groupSending.current = true;
			const serialized = serializeGroupMemberReferences(text, groupReferences.current);
			void onGroupSend(
				serialized.text.trim(),
				[
					...new Set([
						...serialized.targets,
						...groupMessageTargets(trimmed, groupDevices).filter((id) => selectedGroupDevices.current.has(id)),
					]),
				],
				destination,
				{ planOnly: groupPlanOnly },
			)
				.then((ok) => {
					if (ok && textMirrorRef.current.trim() === trimmed) {
						setText("");
						selectedGroupDevices.current.clear();
						groupReferences.current = [];
						groupReferenceText.current = "";
						clearDraftAfterConsume();
						onSent();
					}
				})
				.catch((error: unknown) => onNotice("error", String(error)))
				.finally(() => {
					groupSending.current = false;
				});
			return;
		}

		const block = sendBlockedReason({
			attachments,
			conversationRefSupported: Boolean(capabilities.conversationRef),
		});
		if (block) {
			onNotice(block.level, t(block.key));
			return;
		}
		if (goalMode) {
			const prefsLocked = goal?.locked ?? true;
			const prefsRounds = goal?.maxRounds ?? 0;
			const prefsReview = (goal?.reviewModel ?? "").trim() ? (goal?.reviewModel as string) : "";

			const { materials, blobs: materialBlobs } = goalMaterials();
			let ok = false;
			if (goalRefine) {
				ok = appSend({
					type: "start_goal_wizard",
					text: trimmed,
					...(prefsReview ? { wizardModel: prefsReview } : {}),
					maxRounds: prefsRounds,
					locked: prefsLocked,
					...(materials.length > 0 ? { materials } : {}),
					...(materialBlobs.length > 0 ? { materialBlobs } : {}),
				});
			} else {
				ok = appSend({
					type: "set_goal",
					goal: trimmed,
					...(prefsReview ? { reviewModel: prefsReview } : {}),
					maxRounds: prefsRounds,
					locked: prefsLocked,
					...(materials.length > 0 ? { materials } : {}),
					...(materialBlobs.length > 0 ? { materialBlobs } : {}),
				});
			}
			if (goalPlan) {
				appSend({ type: "set_plan_mode", enabled: true });

				setGoalPlan(false);
			}
			if (ok) {
				if (trimmed || attachments.length > 0) pushPromptHistory(trimmed, attachments);
				historyIndexRef.current = -1;
				draftRef.current = "";
				setText("");
				clearDraftAfterConsume();
				setGoalCompose(false);
				onSent();
				taRef.current?.focus();
			} else {
				onNotice("error", t("netDisconnected"));
			}
			return;
		}
		if (trimmed === "/help") {
			submittedInRenderRef.current = true;
			const box = taRef.current?.closest(".inputbox")?.getBoundingClientRect();
			setHelpWidth(box?.width);
			setShowHelp(true);
			setText("");
			clearDraftAfterConsume();
			taRef.current?.focus();
			return;
		}
		if (trimmed === "/copy") {
			submittedInRenderRef.current = true;
			setText("");
			clearDraftAfterConsume();
			taRef.current?.focus();
			void copyLastAssistant();
			return;
		}
		if (trimmed === "/tree") {
			submittedInRenderRef.current = true;
			setText("");
			clearDraftAfterConsume();
			taRef.current?.focus();
			openSessionTree(conversationId);
			return;
		}
		if (botDraftMode) {
			if (!trimmed) return;
			if (activeBotId) {
				submittedInRenderRef.current = true;
				void startBotDraftChat(trimmed, {
					promptTemplate: botDraftPrompt,
					defaultTemplate: botDraftDefaultPrompt,
					cwd,
				}).catch((err: unknown) => {
					onNotice("error", err instanceof Error ? err.message : String(err));
				});
				pushPromptHistory(trimmed, attachments);
				historyIndexRef.current = -1;
				draftRef.current = "";
				setText("");
				clearDraftAfterConsume();
				setBotDraftMode(false);
				onSent();
				taRef.current?.focus();
				return;
			}
			const promptText = buildBotDraftPrompt(botDraftPrompt ?? "", botDraftDefaultPrompt ?? "", trimmed);
			dispatchPrompt(
				promptText,
				trimmed,
				queue,
				() => {
					submittedInRenderRef.current = true;
					setText("");
					clearDraftAfterConsume();
					setBotDraftMode(false);
				},
				true,
				interrupt,
			);
			return;
		}
		dispatchPrompt(
			expandTemplateCommand(trimmed, commandTemplates),
			trimmed,
			queue,
			() => {
				submittedInRenderRef.current = true;
				setText("");
				clearDraftAfterConsume();
			},
			true,
			interrupt,
		);
	};

	const sendPhrase = (phrase: string, queue = false) => {
		if (groupDevices) return;
		const trimmed = phrase.trim();
		if (!trimmed) return;
		if (!connected) {
			onNotice("error", t("netDisconnected"));
			return;
		}
		if (!sessionReady) {
			onNotice("warning", t("sessionInitializingNotice"));
			return;
		}
		dispatchPrompt(trimmed, trimmed, queue, flushComposerDraft, !isTouch);
	};

	return {
		submit,
		sendPhrase,
	};
}
