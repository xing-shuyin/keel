import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { FiList, FiSquare, FiPaperclip, FiArrowUp, FiBookOpen, FiMic, FiCamera, FiTarget } from "react-icons/fi";
import type { SlashCommandInfo } from "../types";
import { isZhLocale, useT, useI18n } from "../i18n";
import { appSend, useAppField, useEngineCapabilities } from "../app-globals";
import {
	applyTemplateFill,
	mergeRecalledDraft,
	shouldConfirmTemplateFill,
	type TemplateFillChoice,
} from "../composer-draft";
import { HostIcon } from "../host-icon";
import { SlashHelpModal } from "./SlashHelpModal";
import { registerDraftSink, registerFocusSink, registerInsertSink } from "../composer-bridge";
import {
	getActiveQuestionSubmitSnapshot,
	subscribeActiveQuestionSubmit,
	useQuestionComposerBridge,
} from "../question-composer-bridge";
import { shouldSkipInsertion } from "../composer-insert";
import { hasSendableContent, sendBlockedReason } from "../composer-gate";
import { setGoalCompose, setGoalPanelOpen, useGoalCompose, useGoalPlan, useGoalRefine } from "../goal-compose";
import { caretVisualLineFlags } from "../caret-visual-line";
import { isRasterImage } from "../image-paste";
import { collectClipboardFiles } from "../clipboard-files";
import { loadPromptHistory } from "../prompt-history";
import { fromDraftAttachments, toDraftAttachments, type DraftAttachmentRef } from "../composer-draft";
import { restoreComposerAttachments } from "../composer-bridge";
import { detectTouchFirstDevice } from "../touch-device";
import { resolveEnterAction, useEffectiveSendKey } from "../composer-keys";
import { resolveProjectDisplayName } from "../title-settings";
import { copyTextToClipboard } from "../use-copy-feedback";
import { useImeCompositionGuard } from "../use-ime-composition-guard";
import { groupByAlign } from "../ui-slots";
import { ModelThinking } from "./ModelThinking";
import { SystemScreenshotButton } from "./SystemScreenshotButton";
import { UiEntryMenuAnchor } from "../ui-entry-menu";
import { groupMessageTargets } from "../device-group-messages";
import { subscribeBotReference } from "../bot-reference";
import { subscribeBotAiDraftMode } from "../bot-create";
import { RecapBar } from "./RecapBar";
import { useRecapSettings } from "../recap";
import {
	insertGroupMember,
	registerGroupMemberSink,
	updateGroupMemberReferences,
	groupMemberDeletion,
	type GroupMemberReference,
} from "../group-member-reference";
import { DshPresetBar } from "./DshPresetBar";
import { ClaudePermissionBar } from "./ClaudePermissionBar";
import { DshPermissionBar } from "./DshPermissionBar";
import { useTemplates } from "./PromptTemplates";
import { availableTemplateCommands, normalizeTemplateCommand } from "../template-commands";
import { ComposerAttachmentChips } from "../features/composer/ComposerAttachmentChips";
import { useComposerDraft } from "../features/composer/use-composer-draft";
import { useComposerGhost } from "../features/composer/use-composer-ghost";
import { ComposerTextArea } from "../features/composer/ComposerTextArea";
import { ComposerModeChips } from "../features/composer/ComposerModeChips";
import { useComposerMenus } from "../features/composer/use-composer-menus";
import { useComposerAttachmentTokens } from "../features/composer/use-composer-attachment-tokens";
import {
	COMPOSER_H_KEY,
	COMPOSER_MIN_H,
	getComposerSafeMaxH,
	useComposerResize,
} from "../features/composer/use-composer-resize";
import { useComposerSubmit } from "../features/composer/use-composer-submit";
import type { ChatInputProps } from "../features/composer/chat-input-props";

const IS_TOUCH = detectTouchFirstDevice();

const COMPOSER_MAX_H = 320;

export const ChatInput = memo(function ChatInput({
	groupDevices,
	groupReady,
	groupPrimaryBotName,
	groupConversationError,
	groupConversations = [],
	onGroupSend,
	onAbort,
	streaming,
	planMode,
	messages,
	slashCommands,
	modelState,
	models,
	modelsLoading,
	attachments,
	pendingUploads,
	onRemoveAttachment,
	onAnnotateImage,
	onAddImageFiles,
	onAddLocalFiles,
	onAddPathAttachment,
	fileSearch,
	onSearchFiles,
	onNotice,
	onSent,
	onManageModels,
	providerKeys,
	providers,
	defaultModel,
	quickPhrases,
	quickPhrasesEnabled,
	composerCompleteEnabled = true,
	composerCompleteMinChars = 2,
	composerCompleteAutoContinue = false,
	pasteLongTextThreshold = 4000,
	recallDrafts,
	composerLeading,
	composerActions,
	onUiAction,
	dshPermCurrent,
	claudePermCurrent,
	claudePermModes,
	dshPermOptions,
	dshPermDefault,
	dshPreset,
	dshPresets,
	dshPresetDefault,
	dshBlank,
	conversationId,
	switchUnconfirmed,
	sessionDraft,
	sessionId,
	preserveDraftAcrossConversations = false,
	goal,
	goalModeEnabled = true,
	botDraftPrompt,
	botDraftDefaultPrompt,
	activeBotId,
	recapContext,
}: ChatInputProps) {
	const t = useT();
	const localReady = useAppField("ready");
	const ready = groupDevices ? Boolean(groupReady) : localReady;
	const capabilities = useEngineCapabilities();
	const effectivePlanMode = Boolean(planMode && capabilities.planMode);
	const [botDraftMode, setBotDraftMode] = useState(false);
	const goalCompose = useGoalCompose();
	const goalRefine = useGoalRefine();
	const goalPlan = useGoalPlan();
	const goalActive = Boolean(goal?.goal) || Boolean(goal?.wizard?.active);
	const goalMode = goalModeEnabled && !groupDevices && goalCompose && !goalActive;

	useEffect(() => {
		if (goalActive || !goalModeEnabled) {
			setGoalCompose(false);
			setGoalPanelOpen(false);
		}
	}, [goalActive, goalModeEnabled]);
	useEffect(() => {
		setGoalCompose(false);
		setGoalPanelOpen(false);
	}, [conversationId]);
	const { locale } = useI18n();
	const effectiveSendKey = useEffectiveSendKey(IS_TOUCH);
	const isModEnter = effectiveSendKey === "mod-enter";
	const cwd = useAppField("cwd");
	const projects = useAppField("projects");
	const engine = useAppField("engine");
	const idleProjectName = resolveProjectDisplayName(cwd || "", projects) || "pi";
	const { openPicker, templates } = useTemplates();
	const commandTemplates = availableTemplateCommands(templates, slashCommands);
	const allSlashCommands: SlashCommandInfo[] = [
		...slashCommands.filter((c) => c.name !== "tree" || capabilities.treeFork === true),
		...commandTemplates.map((tpl) => ({
			name: normalizeTemplateCommand(tpl.command ?? ""),
			description: tpl.desc || tpl.title,
			source: "prompt" as const,
		})),
	];
	const slashDesc = (c: SlashCommandInfo) =>
		!isZhLocale(locale) && c.descriptionEn ? c.descriptionEn : (c.description ?? "");
	const slashHint = (c: SlashCommandInfo) =>
		!isZhLocale(locale) && c.argumentHintEn ? c.argumentHintEn : (c.argumentHint ?? "");
	const [text, setText] = useState("");
	const connected = ready;
	const [showHelp, setShowHelp] = useState(false);
	const [helpWidth, setHelpWidth] = useState<number | undefined>(undefined);
	const taRef = useRef<HTMLTextAreaElement>(null);
	const composerRef = useRef<HTMLDivElement>(null);
	const attachRowRef = useRef<HTMLDivElement>(null);
	const quickRowRef = useRef<HTMLDivElement>(null);
	const recapRowRef = useRef<HTMLDivElement>(null);

	const recapSettings = useRecapSettings();
	const recapEnabled = !!recapContext && recapSettings.enabled;
	const fileInputRef = useRef<HTMLInputElement>(null);
	const historyIndexRef = useRef(-1);
	const draftRef = useRef("");
	const draftAttachmentsRef = useRef<DraftAttachmentRef[]>([]);
	const [groupPlanOnly, setGroupPlanOnly] = useState(false);
	const lastRecallSeqRef = useRef(0);
	const selectedGroupDevices = useRef(new Set<string>());
	const groupReferences = useRef<GroupMemberReference[]>([]);
	const groupReferenceText = useRef("");
	const imeGuard = useImeCompositionGuard();

	const questionTakesComposer = useSyncExternalStore(
		subscribeActiveQuestionSubmit,
		getActiveQuestionSubmitSnapshot,
		getActiveQuestionSubmitSnapshot,
	);

	const { composerH, setComposerH, dragResizeRef } = useComposerResize({
		maxH: COMPOSER_MAX_H,
		text,
		attachmentsCount: attachments.length,
		pendingUploadsCount: pendingUploads?.length ?? 0,
		quickPhrasesEnabled,
		quickPhrasesCount: quickPhrases.length,
		taRef,
		composerRef,
		attachRowRef,
		quickRowRef,
		recapRowRef,
		recapEnabled,
	});

	const clearMenuRef = useRef<() => void>(() => {});
	const refreshMenusRef = useRef<(value: string, cursor: number | null) => void>(() => {});
	const { textMirrorRef, lastEditTsRef, touchedRef, flushComposerDraft, noteComposerEdit, clearDraftAfterConsume } =
		useComposerDraft({
			sessionId,
			conversationId,
			sessionDraft,
			attachments,
			connected,
			ready,
			isTouch: IS_TOUCH,
			messagesLength: messages.length,
			hasGroupDevices: Boolean(groupDevices),
			preserveDraftAcrossConversations,
			taRef,
			historyIndexRef,
			setText,
			clearMenu: () => clearMenuRef.current(),
			refreshMenus: (value, cursor) => refreshMenusRef.current(value, cursor),
			onGroupTextEdit: groupDevices
				? (value) => {
						groupReferences.current = updateGroupMemberReferences(
							groupReferenceText.current,
							value,
							groupReferences.current,
						);
						groupReferenceText.current = value;
						const present = new Set(groupMessageTargets(value, groupDevices));
						for (const id of selectedGroupDevices.current)
							if (!present.has(id)) selectedGroupDevices.current.delete(id);
					}
				: undefined,
		});

	const {
		menu,
		setMenu,
		setMenuIndex,
		menuTextRef,
		menuRef,
		refreshMenus,
		updateCompletions,
		acceptMenu,
		renderSlashRows,
		renderAtRows,
	} = useComposerMenus({
		ready,
		text,
		setText,
		taRef,
		allSlashCommands,
		slashCommands,
		slashDesc,
		slashHint,
		capabilities,
		fileSearch,
		onSearchFiles,
		onAddPathAttachment,
		groupDevices,
		groupConversations,
		selectedGroupDevices,
		groupReferences,
		noteComposerEdit,
	});
	clearMenuRef.current = () => setMenu(null);
	refreshMenusRef.current = refreshMenus;

	const { tryDeleteToken, dropAttachmentsRemovedByEdit } = useComposerAttachmentTokens({
		attachments,
		text,
		setText,
		taRef,
		menuTextRef,
		noteComposerEdit,
		onRemoveAttachment,
	});

	const ghost = useComposerGhost({
		enabled: composerCompleteEnabled && !groupDevices,
		minChars: composerCompleteMinChars,
		autoContinue: composerCompleteAutoContinue,
		connected,
		text,
		taRef,
		menuOpen: Boolean(menu),
		messages,
		cwd,
		attachments,
		model: modelState?.model,
		applyText: (next) => {
			menuTextRef.current = next;
			setText(next);
			noteComposerEdit(next);
			requestAnimationFrame(() => {
				const ta = taRef.current;
				if (ta) {
					ta.focus();
					ta.setSelectionRange(next.length, next.length);
				}
			});
		},
	});
	useEffect(() => {
		if (!recallDrafts || recallDrafts.length === 0) return;
		const pending = recallDrafts.filter((d) => d.text && d.seq > lastRecallSeqRef.current);
		if (pending.length === 0) return;
		lastRecallSeqRef.current = pending[pending.length - 1].seq;
		setMenu(null);
		const next = pending.reduce((acc, d) => mergeRecalledDraft(acc, d.text), lastTextRef.current);
		menuTextRef.current = next;
		setText(next);
		noteComposerEdit(next);
		historyIndexRef.current = -1;
		draftRef.current = "";
		draftAttachmentsRef.current = [];
		requestAnimationFrame(() => {
			const ta = taRef.current;
			if (!ta) return;
			ta.focus();
			ta.selectionStart = ta.selectionEnd = ta.value.length;
		});
	}, [recallDrafts]);

	useEffect(() => {
		if (groupDevices) return;
		registerDraftSink((incoming) => {
			setMenu(null);
			const next = mergeRecalledDraft(lastTextRef.current, incoming);
			menuTextRef.current = next;
			setText(next);
			noteComposerEdit(next);
			historyIndexRef.current = -1;
			draftRef.current = "";
			requestAnimationFrame(() => {
				const ta = taRef.current;
				if (!ta) return;
				ta.focus();
				ta.selectionStart = ta.selectionEnd = ta.value.length;
			});
		});
		return () => registerDraftSink(null);
	}, []);

	useEffect(() => {
		registerFocusSink(() => {
			if (!IS_TOUCH) {
				requestAnimationFrame(() => {
					taRef.current?.focus();
				});
			}
		});
		return () => registerFocusSink(null);
	}, []);

	const textRef = useRef("");
	textRef.current = text;

	const pendingInsertCursorRef = useRef<{ seq: number; pos: number } | null>(null);
	useEffect(() => {
		if (groupDevices) return;
		registerInsertSink((textToInsert, options) => {
			if (options?.dedupe !== false && shouldSkipInsertion(textRef.current, textToInsert)) return;
			const ta = taRef.current;
			const current = textRef.current;

			const commitInsertion = (next: string) => {
				textRef.current = next;
				textMirrorRef.current = next;
				menuTextRef.current = next;
				touchedRef.current = true;
				lastEditTsRef.current = Date.now();
				setText(next);
			};
			if (!ta) {
				commitInsertion(current + (current && !current.endsWith(" ") ? " " : "") + textToInsert);
				return;
			}
			const pending = pendingInsertCursorRef.current;
			const start = pending ? pending.pos : (ta.selectionStart ?? current.length);
			const end = pending ? pending.pos : (ta.selectionEnd ?? current.length);
			const needsPrefixSpace = start > 0 && !/[\s([{]$/.test(current.slice(0, start));
			const prefix = needsPrefixSpace ? " " : "";
			const insert = prefix + textToInsert;
			const next = current.slice(0, start) + insert + current.slice(end);
			commitInsertion(next);
			const newCursor = start + insert.length;
			const seq = (pending?.seq ?? 0) + 1;
			pendingInsertCursorRef.current = { seq, pos: newCursor };
			requestAnimationFrame(() => {
				if (pendingInsertCursorRef.current?.seq !== seq) return;
				pendingInsertCursorRef.current = null;
				ta.focus();
				ta.selectionStart = ta.selectionEnd = newCursor;
			});
		});
		return () => registerInsertSink(null);
	}, []);

	useEffect(() => {
		groupReferences.current = [];
		groupReferenceText.current = textRef.current;
		if (!groupDevices || !sessionId?.startsWith("device-group:")) return;
		return registerGroupMemberSink(sessionId.slice("device-group:".length), (member) => {
			const existing = groupReferences.current.find((ref) => ref.member.id === member.id);
			if (existing) {
				taRef.current?.focus();
				return;
			}
			const ta = taRef.current;
			const next = insertGroupMember(textRef.current, ta?.selectionStart ?? textRef.current.length, member);
			groupReferences.current = updateGroupMemberReferences(textRef.current, next.text, groupReferences.current);
			groupReferences.current.push({ start: next.cursor - member.name.length - 2, end: next.cursor - 1, member });
			groupReferenceText.current = next.text;
			textMirrorRef.current = next.text;
			textRef.current = next.text;
			menuTextRef.current = next.text;
			setText(next.text);
			requestAnimationFrame(() => {
				taRef.current?.focus();
				taRef.current?.setSelectionRange(next.cursor, next.cursor);
			});
		});
	}, [sessionId, Boolean(groupDevices)]);
	useEffect(
		() =>
			subscribeBotAiDraftMode(() => {
				setBotDraftMode(true);
				window.setTimeout(() => taRef.current?.focus(), 0);
			}),
		[],
	);

	useEffect(
		() =>
			subscribeBotReference((bot) => {
				const member = groupDevices?.find((device) => device.id === bot.botId || device.name === bot.name);
				const ta = taRef.current;
				const current = textRef.current;
				const start = ta?.selectionStart ?? current.length;
				const end = ta?.selectionEnd ?? current.length;
				const next = member ? insertGroupMember(current, start, member) : undefined;
				const token = `@${bot.name}`;
				const prefix = start > 0 && !/[\s([{]$/.test(current.slice(0, start)) ? " " : "";
				const insert = next ? next.text.slice(start, next.cursor) : `${prefix}${token} `;
				const resolved = next ?? {
					text: current.slice(0, start) + insert + current.slice(end),
					cursor: start + insert.length,
				};
				if (member) {
					groupReferences.current = [
						...groupReferences.current,
						{ start: resolved.cursor - member.name.length - 2, end: resolved.cursor - 1, member },
					];
					groupReferenceText.current = resolved.text;
				}
				textMirrorRef.current = resolved.text;
				textRef.current = resolved.text;
				menuTextRef.current = resolved.text;
				setText(resolved.text);
				requestAnimationFrame(() => {
					taRef.current?.focus();
					taRef.current?.setSelectionRange(resolved.cursor, resolved.cursor);
				});
			}),
		[groupDevices],
	);
	const handleTextChange = (value: string, cursor: number | null) => {
		historyIndexRef.current = -1;

		dropAttachmentsRemovedByEdit(textRef.current, value);
		setText(value);
		refreshMenus(value, cursor);
		noteComposerEdit(value);
	};

	const SOURCE_LABEL: Record<SlashCommandInfo["source"], string> = {
		builtin: t("slashBuiltin"),
		extension: t("slashExtension"),
		prompt: t("slashPrompt"),
		skill: t("slashSkill"),
		plugin: t("slashPlugin"),
	};

	const copyLastAssistant = async () => {
		const msgs = messages;
		const last = [...msgs]
			.reverse()
			.find((m) => m.role === "assistant" && m.content.some((b) => b.type === "text" && (b as { text?: string }).text));
		const textToCopy = last?.content
			.filter((b) => b.type === "text")
			.map((b) => (b as { text: string }).text)
			.join("\n");
		if (!textToCopy) {
			onNotice("warning", t("slashCopyEmpty"));
			return;
		}
		const ok = await copyTextToClipboard(textToCopy);
		if (ok) {
			onNotice("info", t("slashCopied"));
		} else {
			onNotice("error", t("slashCopyFailed"));
		}
	};

	const handleFiles = (files: FileList | File[] | null) => {
		if (groupDevices) return;
		if (!files || files.length === 0) {
			onNotice("warning", t("foldersNotSupported"));
			return;
		}
		const images = Array.from(files).filter((f) => isRasterImage(f.type));
		const others = Array.from(files).filter((f) => !isRasterImage(f.type));
		const noVision = currentModelNoVision();
		if (images.length > 0 && noVision) {
			onNotice("warning", noVision);
		} else if (images.length > 0) {
			onAddImageFiles(images);
		}
		if (others.length > 0) onAddLocalFiles(others);
	};

	const pasteSeqRef = useRef(0);
	const convertTextToTxtAttachment = (content: string) => {
		pasteSeqRef.current += 1;
		const name = `pasted-text-${pasteSeqRef.current}.txt`;
		const file = new File([content], name, { type: "text/plain;charset=utf-8" });
		onAddLocalFiles([file]);
	};

	const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
		const files = collectClipboardFiles(e.clipboardData?.items, e.clipboardData?.files);
		if (files.length > 0) {
			e.preventDefault();
			handleFiles(files);
			return;
		}
		if (pasteLongTextThreshold > 0) {
			const pastedText = e.clipboardData?.getData("text/plain") ?? "";
			if (pastedText.length > pasteLongTextThreshold) {
				e.preventDefault();
				convertTextToTxtAttachment(pastedText);
				onNotice("info", t("pasteLongTextConverted", { count: pastedText.length }));
			}
		}
	};

	const currentModelNoVision = (): string | null => {
		const m = modelState?.model;
		if (!m?.id) return null;
		const info = models.find((x) => x.id === m.id);
		return info && info.vision === false ? t("modelNoVision", { name: info.name }) : null;
	};

	const sessionReady = ready && Boolean(sessionId);

	const lastTextRef = useRef(text);
	useEffect(() => {
		lastTextRef.current = text;
	}, [text]);
	useEffect(() => {
		if (!groupDevices && /^\/[^\s]*$/.test(lastTextRef.current)) updateCompletions(lastTextRef.current);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [slashCommands]);

	const [pendingFill, setPendingFill] = useState<string | null>(null);
	const resolvePendingFill = (choice: TemplateFillChoice) => {
		const incoming = pendingFill;
		setPendingFill(null);
		if (incoming === null) return;
		const next = applyTemplateFill(lastTextRef.current, incoming, choice);
		if (next !== null) {
			setMenu(null);
			menuTextRef.current = next;
			setText(next);
		}
		requestAnimationFrame(() => taRef.current?.focus());
	};
	useEffect(() => {
		if (groupDevices) return;
		const onFill = (e: Event) => {
			const detail = (e as CustomEvent<string>).detail;
			if (typeof detail !== "string") return;
			if (shouldConfirmTemplateFill(lastTextRef.current, detail)) {
				setPendingFill(detail);
				return;
			}
			setMenu(null);
			menuTextRef.current = detail;
			setText(detail);
			noteComposerEdit(detail);
			taRef.current?.focus();
		};
		window.addEventListener("pi-web:fill", onFill);
		return () => window.removeEventListener("pi-web:fill", onFill);
	}, []);

	useEffect(() => {
		if (!showHelp && pendingFill === null) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				if (pendingFill !== null) {
					setPendingFill(null);
					requestAnimationFrame(() => taRef.current?.focus());
				} else {
					setShowHelp(false);
				}
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [showHelp, pendingFill]);

	const { submit, sendPhrase } = useComposerSubmit({
		text,
		setText,
		attachments,
		connected,
		sessionReady,
		isTouch: IS_TOUCH,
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
		model: modelState?.model,
	});

	useQuestionComposerBridge(useEffect, {
		groupDevices: Boolean(groupDevices),
		text,
		attachments,
		attachmentLabel: t("attachment"),
		setText,
		clearDraftAfterConsume,
		onSent,
	});

	const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if (imeGuard.isImeKey(e.nativeEvent)) return;
		if (menu && menu.items.length > 0) {
			const len = menu.items.length;
			switch (e.key) {
				case "ArrowDown":
					e.preventDefault();
					setMenuIndex((i) => (i + 1) % len);
					return;
				case "ArrowUp":
					e.preventDefault();
					setMenuIndex((i) => (i - 1 + len) % len);
					return;
				case "Tab":
				case "Enter":
					e.preventDefault();
					acceptMenu();
					return;
				case "Escape":
					e.preventDefault();
					setMenu(null);
					return;
			}
		}
		if (ghost.handleKeyDown(e)) return;

		if (groupDevices && (e.key === "Backspace" || e.key === "Delete") && !e.nativeEvent.isComposing) {
			const ta = taRef.current;
			if (ta) {
				const range = groupMemberDeletion(text, ta.selectionStart, ta.selectionEnd, e.key, groupReferences.current);
				if (range) {
					e.preventDefault();
					const next = text.slice(0, range.start) + text.slice(range.end);
					noteComposerEdit(next);
					setText(next);
					textRef.current = next;
					requestAnimationFrame(() => ta.setSelectionRange(range.start, range.start));
					return;
				}
			}
		}
		if (tryDeleteToken(e)) return;

		if (!groupDevices && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
			if (e.ctrlKey || e.metaKey || e.altKey) return;
			const ta = taRef.current;
			if (!ta) return;
			const isUp = e.key === "ArrowUp";
			const lineFlags = caretVisualLineFlags(ta);
			if (isUp && !lineFlags.first) return;
			if (!isUp && !lineFlags.last) return;
			if (!isUp && historyIndexRef.current === -1) return;
			const history = loadPromptHistory();
			if (history.length === 0) return;
			e.preventDefault();
			const applyHistoryState = (nextText: string, nextAttachments?: DraftAttachmentRef[]) => {
				setText(nextText);
				restoreComposerAttachments(fromDraftAttachments(nextAttachments));
				updateCompletions(nextText);
				requestAnimationFrame(() => {
					const el = taRef.current;
					if (el) el.selectionStart = el.selectionEnd = nextText.length;
				});
			};
			if (isUp) {
				if (historyIndexRef.current === -1) {
					draftRef.current = text;
					draftAttachmentsRef.current = toDraftAttachments(attachments);
					const idx = history.length - 1;
					historyIndexRef.current = idx;
					const next = history[idx];
					applyHistoryState(next.text, next.attachments);
				} else if (historyIndexRef.current > 0) {
					const idx = historyIndexRef.current - 1;
					historyIndexRef.current = idx;
					const next = history[idx];
					applyHistoryState(next.text, next.attachments);
				}
			} else {
				const idx = historyIndexRef.current + 1;
				if (idx < history.length) {
					historyIndexRef.current = idx;
					const next = history[idx];
					applyHistoryState(next.text, next.attachments);
				} else {
					historyIndexRef.current = -1;
					const draft = draftRef.current;
					const draftAtts = draftAttachmentsRef.current;
					draftAttachmentsRef.current = [];
					applyHistoryState(draft, draftAtts);
				}
			}
			return;
		}
		if (e.key === "Escape" && historyIndexRef.current !== -1) {
			e.preventDefault();
			const draft = draftRef.current;
			const draftAtts = draftAttachmentsRef.current;
			historyIndexRef.current = -1;
			draftAttachmentsRef.current = [];
			setText(draft);
			restoreComposerAttachments(fromDraftAttachments(draftAtts));
			updateCompletions(draft);
			requestAnimationFrame(() => {
				const el = taRef.current;
				if (el) el.selectionStart = el.selectionEnd = draft.length;
			});
			return;
		}
		if (e.key === "Enter" && streaming && !goalMode) {
			if (e.altKey || (effectiveSendKey === "enter" && (e.ctrlKey || e.metaKey) && !e.shiftKey)) {
				e.preventDefault();
				submit(true);
				return;
			}
		}
		const enterAction = resolveEnterAction({
			key: e.key,
			shiftKey: e.shiftKey,
			ctrlKey: e.ctrlKey,
			metaKey: e.metaKey,
			isTouch: IS_TOUCH,
			pref: effectiveSendKey,
		});
		if (enterAction === "send") {
			e.preventDefault();
			// 流式期主发送键：支持轮中注入走 steer；不支持则打断并发送；Alt+Enter / Ctrl+Enter 显式排队（#1274）。
			submit(false, streaming && !goalMode && capabilities.steer === false);
			return;
		}
		if (enterAction === "newline") {
			return;
		}
	};

	const sendBlock = sendBlockedReason({
		attachments,
		conversationRefSupported: Boolean(capabilities.conversationRef),
	});
	const canSubmit = sessionReady && !sendBlock && hasSendableContent(text, attachments) && !(goalMode && !text.trim());

	const pluginActions = useMemo(
		() => groupByAlign((composerActions ?? []).filter((it) => it.source !== "host" && !it.hidden)),
		[composerActions],
	);
	const leadingActions = useMemo(
		() => (composerLeading ?? []).filter((it) => it.source !== "host" && !it.hidden),
		[composerLeading],
	);
	const composerWired = composerActions !== undefined;
	const composerGroups = useMemo(
		() => groupByAlign((composerActions ?? []).filter((it) => !it.hidden)),
		[composerActions],
	);
	const renderPluginAction = (it: import("../ui-slots").UiSlotEntry) => {
		if (it.kind === "select" && it.options?.length) {
			const cur = it.options.some((o) => o.value === it.value) ? (it.value as string) : it.options[0]!.value;
			return (
				<select
					key={it.id}
					className="composer-plugin-select"
					title={it.hint || it.label}
					aria-label={it.label}
					value={cur}
					onChange={(e) => onUiAction?.(it, e.target.value)}
				>
					{it.options.map((o) => (
						<option key={o.value} value={o.value}>
							{o.label}
						</option>
					))}
				</select>
			);
		}
		const icon = it.icon === "mic" ? <FiMic /> : it.icon === "camera" ? <FiCamera /> : it.icon || it.label;
		return (
			<button
				key={it.id}
				type="button"
				className="btn composer-plugin-action"
				data-action={it.action}
				data-plugin-slot-id={it.id}
				title={it.hint || it.label}
				aria-label={it.label}
				onClick={() => onUiAction?.(it)}
			>
				{icon}
			</button>
		);
	};

	const canSteer = Boolean(capabilities.steer !== false);
	const showGoalToggle = goalModeEnabled && !groupDevices && !goalActive;
	const goalToggle = showGoalToggle ? (
		<button
			type="button"
			className="btn goal-toggle"
			title={goalMode ? t("goalSendTip") : t("goalComposeEnter")}
			aria-label={t("goalComposeEnter")}
			aria-pressed={goalMode}
			disabled={!connected}
			onClick={() => {
				const next = !goalCompose;
				setGoalCompose(next);
				setGoalPanelOpen(next);
				requestAnimationFrame(() => taRef.current?.focus());
			}}
		>
			<FiTarget />
		</button>
	) : null;
	const renderActions = () => (
		<div className="inputbox-actions">
			{streaming && !goalMode ? (
				canSubmit ? (
					<div className="split-send">
						<button
							type="button"
							className="split-queue"
							title={t("supplementTip")}
							aria-label={t("queueFollowTag")}
							onClick={() => submit(true)}
						>
							<FiList />
						</button>
						<button
							type="button"
							className={`split-steer${!canSteer ? " split-interrupt" : ""}`}
							title={
								canSteer
									? isModEnter
										? t("steerTipMod")
										: t("steerTip")
									: isModEnter
										? t("interruptSendTipMod")
										: t("interruptSendTip")
							}
							aria-label={canSteer ? t("queueSteerTag") : t("interruptSendTag")}
							onClick={() => submit(false, !canSteer)}
						>
							<FiArrowUp />
						</button>
					</div>
				) : (
					<button
						type="button"
						className="btn stop"
						title={t("stopAgent")}
						onClick={() => (onAbort ? onAbort() : appSend({ type: "abort" }))}
					>
						<FiSquare />
					</button>
				)
			) : (
				<button
					type="button"
					className={`btn send${goalMode ? " goal" : ""}`}
					title={
						sendBlock
							? t(sendBlock.key)
							: goalMode
								? t("goalSendTip")
								: !connected
									? t("netDisconnected")
									: !sessionReady
										? t("sessionInitializingNotice")
										: isModEnter
											? t("sendTipMod")
											: t("sendTip")
					}
					disabled={!canSubmit}
					onClick={() => submit()}
				>
					{goalMode ? <FiTarget /> : <FiArrowUp />}
				</button>
			)}
		</div>
	);
	const composerHostNodes: Record<string, ReactNode> = {
		"host:composer-upload": (
			<button
				type="button"
				className="btn attach-img"
				title={t("uploadFile")}
				disabled={!connected}
				onClick={() => fileInputRef.current?.click()}
			>
				<FiPaperclip />
			</button>
		),
		"host:composer-screenshot": <SystemScreenshotButton onNotice={onNotice} />,
		"host:composer-templates": (
			<button type="button" className="btn tpl-open" title={t("tpl.openPicker")} onClick={openPicker}>
				<FiBookOpen />
			</button>
		),
		"host:composer-model": (
			<ModelThinking
				only="model"
				state={modelState}
				models={models}
				modelsLoading={modelsLoading}
				onManageModels={onManageModels}
				providerKeys={providerKeys}
				providers={providers}
				defaultModel={defaultModel}
				compact
			/>
		),
		"host:composer-thinking": (
			<ModelThinking
				only="thinking"
				state={modelState}
				models={models}
				modelsLoading={modelsLoading}
				onManageModels={onManageModels}
				providerKeys={providerKeys}
				compact
			/>
		),
		"host:composer-claude-perm":
			claudePermModes && claudePermModes.length > 0 && claudePermCurrent ? (
				<ClaudePermissionBar compact current={claudePermCurrent} modes={claudePermModes} />
			) : null,
		"host:composer-dsh-perm":
			dshPermOptions && dshPermOptions.length > 0 && dshPermDefault !== undefined ? (
				<DshPermissionBar
					compact
					current={dshPermCurrent ?? null}
					options={dshPermOptions}
					defaultPreset={dshPermDefault}
					conversationId={conversationId ?? ""}
				/>
			) : null,
		"host:composer-dsh-preset":
			dshPresets && dshPresets.length > 0 && dshPresetDefault !== undefined ? (
				<DshPresetBar
					compact
					preset={dshPreset ?? null}
					presets={dshPresets}
					defaultPreset={dshPresetDefault}
					blank={dshBlank ?? false}
					conversationId={conversationId ?? ""}
				/>
			) : null,
		"host:composer-send": renderActions(),
	};

	const withEntryMenu = (it: import("../ui-slots").UiSlotEntry, node: ReactNode) => (
		<UiEntryMenuAnchor key={it.id} entry={it}>
			{node}
		</UiEntryMenuAnchor>
	);
	const renderComposerEntry = (it: import("../ui-slots").UiSlotEntry) =>
		withEntryMenu(it, it.source === "host" ? (composerHostNodes[it.id] ?? null) : renderPluginAction(it));

	return (
		<div
			ref={composerRef}
			className="inputbar"
			onDragOver={(e) => {
				e.preventDefault();
			}}
			onDrop={(e) => {
				e.preventDefault();
				e.stopPropagation();
				handleFiles(e.dataTransfer?.files ?? null);
			}}
		>
			{recapEnabled && recapContext && <RecapBar context={recapContext} streaming={streaming} rowRef={recapRowRef} />}
			<ComposerAttachmentChips
				attachRowRef={attachRowRef}
				attachments={attachments}
				pendingUploads={pendingUploads}
				botDraftMode={botDraftMode}
				onCancelBotDraft={() => setBotDraftMode(false)}
				onRemoveAttachment={onRemoveAttachment}
				onAnnotateImage={onAnnotateImage}
			/>
			{menu && menu.items.length > 0 && (
				<div
					className="slash-menu"
					role="listbox"
					ref={menuRef}
					aria-label={menu.kind === "slash" ? t("slashCommands") : t("atMentions")}
					data-menu-kind={menu.kind}
				>
					<div className="slash-menu-hint">
						<span>{menu.kind === "slash" ? t("slashMenuHint") : t("atMenuHint")}</span>
						<span className="slash-menu-close" onClick={() => setMenu(null)}>
							Esc
						</span>
					</div>
					{menu.kind === "slash" ? renderSlashRows() : renderAtRows()}
					{groupDevices && menu.kind === "at" && groupConversationError && (
						<div className="slash-desc" role="status">
							{groupConversationError}
						</div>
					)}
				</div>
			)}
			{pendingFill !== null && (
				<div className="modal-backdrop" onClick={() => resolvePendingFill("cancel")}>
					<div
						className="slash-help"
						role="dialog"
						aria-modal="true"
						aria-label={t("tpl.confirmFillTitle")}
						style={{ maxWidth: 420 }}
						onClick={(e) => e.stopPropagation()}
					>
						<div className="slash-help-head">
							<span>{t("tpl.confirmFillTitle")}</span>
						</div>
						<div className="slash-help-body" style={{ padding: "12px 16px" }}>
							<p style={{ margin: "0 0 14px", lineHeight: 1.5 }}>{t("tpl.confirmFillDesc")}</p>
							<div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
								<button type="button" className="btn" autoFocus onClick={() => resolvePendingFill("cancel")}>
									{t("cancel")}
								</button>
								<button type="button" className="btn" onClick={() => resolvePendingFill("append")}>
									{t("tpl.confirmFillAppend")}
								</button>
								<button type="button" className="btn primary" onClick={() => resolvePendingFill("overwrite")}>
									{t("tpl.confirmFillOverwrite")}
								</button>
							</div>
						</div>
					</div>
				</div>
			)}
			{showHelp && (
				<SlashHelpModal
					engine={engine}
					helpWidth={helpWidth}
					commands={allSlashCommands}
					sourceLabel={SOURCE_LABEL}
					slashDesc={slashDesc}
					slashHint={slashHint}
					onClose={() => setShowHelp(false)}
				/>
			)}
			{quickPhrasesEnabled && quickPhrases.length > 0 && (
				<div className="quick-row" aria-label={t("quickPhrases")} ref={quickRowRef}>
					{quickPhrases.map((p) => (
						<button
							key={p}
							type="button"
							className="quick-chip"
							title={`${t("quickPhrasesTip", { text: p })}\n${t("quickPhrasesSendTip")}`}
							disabled={!connected}
							onClick={() => sendPhrase(p)}
							onContextMenu={(e) => {
								e.preventDefault();
								e.stopPropagation();
								sendPhrase(p, true);
							}}
						>
							{p}
						</button>
					))}
				</div>
			)}
			<div className="inputbox" data-pi-anchor="composer">
				<div
					className={`composer-resize${composerH != null && composerH > COMPOSER_MIN_H + 4 ? " is-manual" : ""}`}
					aria-label={
						composerH != null && composerH > COMPOSER_MIN_H + 4 ? t("composerResizeFixed") : t("composerResize")
					}
					role="separator"
					aria-orientation="horizontal"
					aria-valuenow={Math.round(composerH ?? COMPOSER_MIN_H)}
					aria-valuemin={COMPOSER_MIN_H}
					aria-valuemax={COMPOSER_MAX_H}
					onPointerDown={(e) => {
						e.currentTarget.setPointerCapture?.(e.pointerId);
						const cur = taRef.current?.getBoundingClientRect().height;
						dragResizeRef.current = {
							startY: e.clientY,
							startH: typeof cur === "number" && Number.isFinite(cur) ? cur : (composerH ?? COMPOSER_MIN_H),
							next: null,
						};
					}}
					onPointerMove={(e) => {
						const d = dragResizeRef.current;
						if (!d) return;
						const maxCap = getComposerSafeMaxH(COMPOSER_MAX_H);
						const next = Math.min(maxCap, Math.max(COMPOSER_MIN_H, d.startH + (d.startY - e.clientY)));
						d.next = next;
						if (next <= COMPOSER_MIN_H + 4) {
							setComposerH(null);
						} else {
							setComposerH(next);
						}
					}}
					onPointerUp={() => {
						const next = dragResizeRef.current?.next;
						dragResizeRef.current = null;
						if (next == null) return;
						try {
							if (next <= COMPOSER_MIN_H + 4) {
								setComposerH(null);
								localStorage.removeItem(COMPOSER_H_KEY);
							} else {
								const rounded = Math.round(next);
								setComposerH(rounded);
								localStorage.setItem(COMPOSER_H_KEY, String(rounded));
							}
						} catch {}
					}}
					onPointerCancel={() => {
						dragResizeRef.current = null;
					}}
					onDoubleClick={() => {
						setComposerH(null);
						try {
							localStorage.removeItem(COMPOSER_H_KEY);
						} catch {}
					}}
				>
					<span className="composer-resize-tip">
						{composerH != null && composerH > COMPOSER_MIN_H + 4 ? t("composerResizeFixed") : t("composerResize")}
					</span>
				</div>
				<input
					ref={fileInputRef}
					type="file"
					multiple
					hidden
					onChange={(e) => {
						handleFiles(e.target.files);
						e.target.value = "";
					}}
				/>
				<ComposerTextArea
					taRef={taRef}
					value={text}
					placeholder={{
						groupDevices,
						groupPrimaryBotName,
						connected,
						questionTakesComposer,
						goalMode,
						streaming,
						botDraftMode,
						effectivePlanMode,
						isModEnter,
						idleProjectName,
					}}
					disabled={!connected}
					ghost={ghost}
					onChange={handleTextChange}
					onBlur={flushComposerDraft}
					onSelect={(el) => {
						if (menu?.kind === "at" && (el.selectionStart < menu.start || el.selectionStart > menu.end)) setMenu(null);
					}}
					onKeyDown={onKeyDown}
					onPaste={onPaste}
					onCompositionEnd={imeGuard.onCompositionEnd}
				/>
				<ComposerModeChips
					chips={[
						effectivePlanMode
							? {
									label: t("planModeBadge"),
									title: t("planModeTip"),
									onDismiss: () => appSend({ type: "set_plan_mode", enabled: false }),
								}
							: null,
						groupDevices && groupPlanOnly
							? {
									label: t("chatInputGroupPlanMode"),
									title: t("chatInputGroupPlanModeTip"),
									onDismiss: () => setGroupPlanOnly(false),
								}
							: null,
					]}
				/>
				<div className="composer-tools">
					{groupDevices ? (
						<>
							<div className="composer-tools-left">
								<button
									type="button"
									className="btn group-at-btn"
									title={t("chatInputGroupMentionTip")}
									onClick={() => {
										const ta = taRef.current;
										const cur = ta ? ta.selectionStart : text.length;
										const next = text.slice(0, cur) + "@" + text.slice(cur);
										handleTextChange(next, cur + 1);
										ta?.focus();
									}}
								>
									@
								</button>
								<button
									type="button"
									className={`btn group-plan-toggle ${groupPlanOnly ? "active" : ""}`}
									title={t("chatInputGroupTaskPlanModeTip")}
									onClick={() => setGroupPlanOnly((prev) => !prev)}
								>
									<span className="group-plan-icon">
										<HostIcon name="clipboard" />
									</span>
									<span className="group-plan-label">{t("chatInputGroupPlanOnly")}</span>
								</button>
							</div>
							<div className="composer-tools-right">{renderActions()}</div>
						</>
					) : composerWired ? (
						<>
							<div className="composer-tools-left">
								{goalToggle}
								{leadingActions.map((it) => withEntryMenu(it, renderPluginAction(it)))}
								{composerGroups.start.map(renderComposerEntry)}
							</div>
							{composerGroups.center.length > 0 && (
								<div className="composer-tools-center">{composerGroups.center.map(renderComposerEntry)}</div>
							)}
							<div className="composer-tools-right">
								{pasteLongTextThreshold > 0 && text.length >= Math.min(pasteLongTextThreshold, 1000) && (
									<button
										type="button"
										className="btn"
										title={t("convertDraftToTxtTip")}
										disabled={!connected}
										onClick={() => {
											convertTextToTxtAttachment(text);
											setText("");
											noteComposerEdit("");
											onNotice("info", t("pasteLongTextConverted", { count: text.length }));
											requestAnimationFrame(() => taRef.current?.focus());
										}}
									>
										{t("convertDraftToTxt")}
									</button>
								)}
								{composerGroups.end.map(renderComposerEntry)}
							</div>
						</>
					) : (
						<>
							<div className="composer-tools-left">
								{goalToggle}
								{leadingActions.map((it) => withEntryMenu(it, renderPluginAction(it)))}
								<button
									type="button"
									className="btn attach-img"
									title={t("uploadFile")}
									disabled={!connected}
									onClick={() => fileInputRef.current?.click()}
								>
									<FiPaperclip />
								</button>
								{pluginActions.start.map((it) => withEntryMenu(it, renderPluginAction(it)))}
								<button type="button" className="btn tpl-open" title={t("tpl.openPicker")} onClick={openPicker}>
									<FiBookOpen />
								</button>
								<ModelThinking
									state={modelState}
									models={models}
									modelsLoading={modelsLoading}
									onManageModels={onManageModels}
									providerKeys={providerKeys}
									providers={providers}
									defaultModel={defaultModel}
									compact
								/>
								{dshPermOptions && dshPermOptions.length > 0 && dshPermDefault !== undefined && (
									<DshPermissionBar
										compact
										current={dshPermCurrent ?? null}
										options={dshPermOptions}
										defaultPreset={dshPermDefault}
										conversationId={conversationId ?? ""}
									/>
								)}
								{dshPresets && dshPresets.length > 0 && dshPresetDefault !== undefined && (
									<DshPresetBar
										compact
										preset={dshPreset ?? null}
										presets={dshPresets}
										defaultPreset={dshPresetDefault}
										blank={dshBlank ?? false}
										conversationId={conversationId ?? ""}
									/>
								)}
							</div>
							{pluginActions.center.length > 0 && (
								<div className="composer-tools-center">{pluginActions.center.map(renderPluginAction)}</div>
							)}
							<div className="composer-tools-right">
								{pasteLongTextThreshold > 0 && text.length >= Math.min(pasteLongTextThreshold, 1000) && (
									<button
										type="button"
										className="btn"
										title={t("convertDraftToTxtTip")}
										disabled={!connected}
										onClick={() => {
											convertTextToTxtAttachment(text);
											setText("");
											noteComposerEdit("");
											onNotice("info", t("pasteLongTextConverted", { count: text.length }));
											requestAnimationFrame(() => taRef.current?.focus());
										}}
									>
										{t("convertDraftToTxt")}
									</button>
								)}
								{pluginActions.end.map(renderPluginAction)}
								{renderActions()}
							</div>
						</>
					)}
				</div>
			</div>
		</div>
	);
});
