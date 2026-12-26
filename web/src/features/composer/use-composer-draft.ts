import { useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import { appSend } from "../../app-globals";
import { getLastSessionSwitchTime, restoreComposerAttachments } from "../../composer-bridge";
import {
	fromDraftAttachments,
	selectDraftToRestore,
	shouldAdoptFirstIdentity,
	shouldPreserveDraftOnSwitch,
	toDraftAttachments,
	type DraftAttachment,
	type DraftAttachmentRef,
	type DraftRecord,
} from "../../composer-draft";

const DRAFT_TEXT_CAP = 20000;
const DRAFT_SAVE_DEBOUNCE_MS = 2000;

function readLocalDraft(key: string): DraftRecord | null {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return null;
		const o = JSON.parse(raw) as { text?: unknown; attachments?: unknown; ts?: unknown };
		const text = typeof o.text === "string" ? o.text.slice(0, DRAFT_TEXT_CAP) : "";
		const attachments = Array.isArray(o.attachments) ? (o.attachments as DraftAttachmentRef[]) : [];
		if (typeof o.ts !== "number") return null;
		if (!text.trim() && attachments.length === 0) return null;
		return { text, attachments, ts: o.ts };
	} catch {
		return null;
	}
}

export interface UseComposerDraftOptions {
	sessionId?: string;
	conversationId?: string | null;
	sessionDraft?: { text: string; attachments?: DraftAttachmentRef[]; ts: number } | null;
	/** 输入框当前附件：与文字同一条草稿（切会话 / 刷新一起恢复）。 */
	attachments: DraftAttachment[];
	connected: boolean;
	ready: boolean;
	isTouch: boolean;
	messagesLength: number;
	hasGroupDevices: boolean;
	preserveDraftAcrossConversations: boolean;
	taRef: RefObject<HTMLTextAreaElement | null>;
	historyIndexRef: MutableRefObject<number>;
	setText: Dispatch<SetStateAction<string>>;
	clearMenu: () => void;
	refreshMenus: (value: string, cursor: number | null) => void;
	onGroupTextEdit?: (value: string) => void;
}

/**
 * 输入框草稿：文字与附件引用走同一条记录、同一个落盘口（localStorage 镜像 + 服务端草稿库）。
 *
 * 不变量：切会话 / 刷新 / 跨对话结转都以「一条草稿」为单位，附件不会单独被清空——
 * 附件只在 restore 时整批替换，不存在「文字留下、图片消失」的半截状态。
 */
export function useComposerDraft({
	sessionId,
	conversationId,
	sessionDraft,
	attachments,
	connected,
	ready,
	isTouch,
	messagesLength,
	hasGroupDevices,
	preserveDraftAcrossConversations,
	taRef,
	historyIndexRef,
	setText,
	clearMenu,
	refreshMenus,
	onGroupTextEdit,
}: UseComposerDraftOptions) {
	const draftSessionKey = sessionId ? `${conversationId ?? ""}${sessionId}` : null;
	const draftLocalKey = draftSessionKey && sessionId ? `pi-web-ui:composer-draft:${sessionId}` : null;
	const textMirrorRef = useRef("");
	const lastEditTsRef = useRef(0);
	const touchedRef = useRef(false);
	const appliedDraftTsRef = useRef(0);
	const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const draftScopeRef = useRef<string | null>(null);
	/** 作用域 effect 是否已经跑过：首次运行是「挂载」，不是切换。 */
	const scopeInitializedRef = useRef(false);
	/** 上一次草稿作用域对应的 conversationId：同一对话内占位 sessionId（如 c-1）升级为真实 session uuid 时不变。 */
	const scopeConversationIdRef = useRef<string | null>(conversationId ?? null);
	const pendingCarryOverRef = useRef<{
		text: string;
		attachments: DraftAttachmentRef[];
		userEditedAfterSwitch: boolean;
	} | null>(null);
	const preserveAcrossRef = useRef(preserveDraftAcrossConversations);
	preserveAcrossRef.current = preserveDraftAcrossConversations;
	const attachmentsRef = useRef<DraftAttachment[]>(attachments);
	attachmentsRef.current = attachments;
	/** 上一次落盘时的附件引用（JSON）：附件单独变化（只贴图不打字）也要存草稿。 */
	const persistedAttachmentsRef = useRef("[]");

	const persistComposerDraft = (
		sid: string,
		localKey: string,
		text: string,
		ts: number,
		items: DraftAttachmentRef[] = attachmentsRef.current,
	) => {
		const capped = text.slice(0, DRAFT_TEXT_CAP);
		const refs = toDraftAttachments(items);
		persistedAttachmentsRef.current = JSON.stringify(refs);
		try {
			if (capped.trim() || refs.length > 0)
				localStorage.setItem(localKey, JSON.stringify({ text: capped, attachments: refs, ts }));
			else localStorage.removeItem(localKey);
		} catch {}
		if (!hasGroupDevices) appSend({ type: "draft_update", sessionId: sid, text: capped, ts, attachments: refs });
	};

	const flushComposerDraft = () => {
		if (draftTimerRef.current) {
			clearTimeout(draftTimerRef.current);
			draftTimerRef.current = null;
		}
		if (!touchedRef.current || !draftSessionKey || !draftLocalKey || !sessionId || !connected) return;
		persistComposerDraft(sessionId, draftLocalKey, textMirrorRef.current, lastEditTsRef.current);
	};

	const noteComposerEdit = (value: string) => {
		onGroupTextEdit?.(value);
		textMirrorRef.current = value;
		touchedRef.current = true;
		lastEditTsRef.current = Date.now();
		if (draftLocalKey) {
			const capped = value.slice(0, DRAFT_TEXT_CAP);
			const refs = toDraftAttachments(attachmentsRef.current);
			try {
				if (capped.trim() || refs.length > 0)
					localStorage.setItem(
						draftLocalKey,
						JSON.stringify({ text: capped, attachments: refs, ts: lastEditTsRef.current }),
					);
				else localStorage.removeItem(draftLocalKey);
			} catch {}
		}
		if (draftSessionKey && sessionId && connected) {
			if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
			const sid = sessionId;
			const localKey = draftLocalKey;
			const ts = lastEditTsRef.current;
			const scope = draftSessionKey;
			draftTimerRef.current = setTimeout(() => {
				draftTimerRef.current = null;
				if (scope !== draftScopeRef.current || !localKey) return;
				persistComposerDraft(sid, localKey, textMirrorRef.current, ts);
			}, DRAFT_SAVE_DEBOUNCE_MS);
		}
	};

	/**
	 * 附件单独变化（只贴图不打字 / 删掉最后一个附件）也要动草稿：附件和文字是同一条记录。
	 * 删空时立即把落盘的那条清掉，否则「撤掉图片再切走」会在本地镜像里留一个幽灵附件。
	 */
	useEffect(() => {
		if (!draftSessionKey || !draftLocalKey || !sessionId) return;
		const refs = toDraftAttachments(attachments);
		const json = JSON.stringify(refs);
		if (json === persistedAttachmentsRef.current) return;
		persistedAttachmentsRef.current = json;
		const text = textMirrorRef.current.slice(0, DRAFT_TEXT_CAP);
		if (!text.trim() && refs.length === 0) {
			touchedRef.current = false;
			lastEditTsRef.current = 0;
			try {
				localStorage.removeItem(draftLocalKey);
			} catch {}
			if (connected && !hasGroupDevices) persistComposerDraft(sessionId, draftLocalKey, "", Date.now());
			return;
		}
		touchedRef.current = true;
		lastEditTsRef.current = Date.now();
		try {
			localStorage.setItem(draftLocalKey, JSON.stringify({ text, attachments: refs, ts: lastEditTsRef.current }));
		} catch {}
		if (!connected || hasGroupDevices) return;
		if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
		const scope = draftSessionKey;
		draftTimerRef.current = setTimeout(() => {
			draftTimerRef.current = null;
			if (scope !== draftScopeRef.current) return;
			persistComposerDraft(sessionId, draftLocalKey, textMirrorRef.current, lastEditTsRef.current);
		}, DRAFT_SAVE_DEBOUNCE_MS);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [attachments, draftSessionKey, draftLocalKey, sessionId, connected, hasGroupDevices]);

	const clearDraftAfterConsume = () => {
		if (draftLocalKey) {
			try {
				localStorage.removeItem(draftLocalKey);
			} catch {}
		}
		if (draftTimerRef.current) {
			clearTimeout(draftTimerRef.current);
			draftTimerRef.current = null;
		}
		touchedRef.current = false;
		appliedDraftTsRef.current = Date.now();
		textMirrorRef.current = "";
		lastEditTsRef.current = 0;
		persistedAttachmentsRef.current = "[]";
	};

	useEffect(() => {
		const scope = draftSessionKey;
		const sid = sessionId;
		const localKey = draftLocalKey;
		return () => {
			if (draftTimerRef.current) {
				clearTimeout(draftTimerRef.current);
				draftTimerRef.current = null;
			}
			const curText = textMirrorRef.current;
			const curAttachments = toDraftAttachments(attachmentsRef.current);
			if (touchedRef.current && (curText.trim() || curAttachments.length > 0)) {
				if (scope && sid && localKey) {
					persistComposerDraft(sid, localKey, curText, lastEditTsRef.current);
				}
				const switchTime = getLastSessionSwitchTime();
				const userEditedAfterSwitch = scope === null || Boolean(switchTime > 0 && lastEditTsRef.current > switchTime);
				pendingCarryOverRef.current = { text: curText, attachments: curAttachments, userEditedAfterSwitch };
			} else {
				pendingCarryOverRef.current = null;
			}
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [draftSessionKey]);

	useEffect(() => {
		// 上一次的作用域要先取出来：`null → 真实 id` 是新对话落身份，不是换会话。
		const previousScope = draftScopeRef.current;
		// 第一次跑只是「挂载时把作用域写进去」，不是切换（挂载时用户还没机会动输入框）。
		const transitionedScope = scopeInitializedRef.current;
		scopeInitializedRef.current = true;
		const previousConversationId = scopeConversationIdRef.current;
		scopeConversationIdRef.current = conversationId ?? null;
		draftScopeRef.current = draftSessionKey;
		const carryInfo = pendingCarryOverRef.current;
		pendingCarryOverRef.current = null;
		const carryText = carryInfo?.text ?? null;
		const carryAttachments = carryInfo?.attachments ?? [];
		const userEditedAfterSwitch = carryInfo?.userEditedAfterSwitch ?? false;

		const existingLocal = draftLocalKey ? readLocalDraft(draftLocalKey) : null;
		const hasExistingDraft = Boolean(
			(sessionDraft && ((sessionDraft.text?.trim() ?? "") || (sessionDraft.attachments?.length ?? 0) > 0)) ||
			(existingLocal && ((existingLocal.text?.trim() ?? "") || existingLocal.attachments.length > 0)),
		);

		const shouldPreserve = shouldPreserveDraftOnSwitch(
			{ text: carryText ?? undefined, attachments: carryAttachments },
			userEditedAfterSwitch,
			messagesLength,
			hasExistingDraft,
			preserveAcrossRef.current,
		);

		// 首屏快照比用户打字/贴附件慢一拍：作用域从「无身份」变成「有身份」，这还是同一段输入，
		// 不能当成切会话清空（否则刚贴的附件、刚打的字会凭空消失）。
		const adoptFirstIdentity =
			transitionedScope &&
			shouldAdoptFirstIdentity({
				previousScope,
				nextScope: draftSessionKey,
				touched: touchedRef.current,
			});
		// 同一对话内占位 sessionId（如 c-1）随模型/配置就绪升级为真实 session uuid，也不该清空输入。
		const sessionUpgradeInSameConversation =
			transitionedScope &&
			previousScope !== null &&
			Boolean(conversationId) &&
			previousConversationId === conversationId;
		if (adoptFirstIdentity && !shouldPreserve) {
			appliedDraftTsRef.current = Date.now();
			lastEditTsRef.current = appliedDraftTsRef.current;
			if (draftLocalKey && sessionId) {
				persistComposerDraft(sessionId, draftLocalKey, textMirrorRef.current, lastEditTsRef.current);
			}
		} else if (sessionUpgradeInSameConversation && draftLocalKey && sessionId) {
			touchedRef.current = true;
			appliedDraftTsRef.current = Date.now();
			lastEditTsRef.current = appliedDraftTsRef.current;
			persistComposerDraft(
				sessionId,
				draftLocalKey,
				textMirrorRef.current,
				lastEditTsRef.current,
				attachmentsRef.current as unknown as DraftAttachmentRef[],
			);
		}

		if (shouldPreserve && carryText !== null && draftLocalKey && sessionId) {
			touchedRef.current = true;
			appliedDraftTsRef.current = Date.now();
			textMirrorRef.current = carryText;
			lastEditTsRef.current = appliedDraftTsRef.current;
			setText(carryText);
			restoreComposerAttachments(fromDraftAttachments(carryAttachments));
			if (!hasExistingDraft) {
				persistComposerDraft(sessionId, draftLocalKey, carryText, lastEditTsRef.current, carryAttachments);
			}
		} else if (!adoptFirstIdentity && !sessionUpgradeInSameConversation) {
			touchedRef.current = false;
			appliedDraftTsRef.current = 0;
			textMirrorRef.current = "";
			lastEditTsRef.current = 0;
			setText("");
			// 切走的草稿已经单独存过了：这里清空的是「这个会话此刻的输入框」，不是它的草稿。
			restoreComposerAttachments([]);
			persistedAttachmentsRef.current = "[]";
		}
		clearMenu();
		historyIndexRef.current = -1;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [draftSessionKey]);

	const prevSessionKeyRef = useRef<string | null>(null);
	useEffect(() => {
		const isNewChat = messagesLength === 0;
		const sessionChanged = prevSessionKeyRef.current !== null && prevSessionKeyRef.current !== draftSessionKey;
		const isInitialNewChat = prevSessionKeyRef.current === null && isNewChat;
		prevSessionKeyRef.current = draftSessionKey;
		if (ready && !isTouch && (sessionChanged || isInitialNewChat)) {
			requestAnimationFrame(() => {
				taRef.current?.focus();
			});
		}
	}, [draftSessionKey, messagesLength, ready]);

	useEffect(() => {
		if (!draftSessionKey || !draftLocalKey) return;
		if (touchedRef.current) return;
		if (textMirrorRef.current !== "") return;
		if (attachmentsRef.current.length > 0) return;
		const cappedServer =
			sessionDraft && (sessionDraft.text?.trim() || (sessionDraft.attachments?.length ?? 0) > 0)
				? {
						text: (sessionDraft.text ?? "").slice(0, DRAFT_TEXT_CAP),
						attachments: sessionDraft.attachments ?? [],
						ts: sessionDraft.ts,
					}
				: null;
		const best = selectDraftToRestore(cappedServer, readLocalDraft(draftLocalKey), appliedDraftTsRef.current);
		if (!best) return;
		appliedDraftTsRef.current = best.ts;
		textMirrorRef.current = best.text;
		lastEditTsRef.current = best.ts;
		persistedAttachmentsRef.current = JSON.stringify(best.attachments);
		setText(best.text);
		restoreComposerAttachments(fromDraftAttachments(best.attachments));
		refreshMenus(best.text, null);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	});

	return {
		textMirrorRef,
		lastEditTsRef,
		touchedRef,
		flushComposerDraft,
		noteComposerEdit,
		clearDraftAfterConsume,
	};
}
