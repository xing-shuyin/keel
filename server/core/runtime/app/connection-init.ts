import type { DispatchSession } from "../engine-service.js";
import type { ModelAdminPort } from "../contracts/model-admin.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { ServerMessage } from "../../../../shared/protocol.js";
import { DEFAULT_GOAL_PREFS, goalStatusOfPrefs } from "../domains/goals/handlers.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { ClientRuntime } from "./client-runtime.js";
import { permissionFrame } from "./extra-handlers.js";
import type { HostFaces } from "./host-faces.js";
import type { SessionRegistry } from "./session-registry.js";
import { isUnattendedClientId } from "../client-id-utils.js";

const QUIESCE_NOTICE: ServerMessage = {
	type: "notice",
	level: "error",
	text: "服务器正在排空存量工作（quiesce），已拒绝新的对话/消息/编辑。存量运行会继续跑完；用 pi-web-ui server unquiesce 可恢复。",
	textEn:
		"Server is draining (quiesce) and rejected the new chat/message/edit. Existing runs continue; resume with pi-web-ui server unquiesce.",
};

export interface QuiesceGate {
	isQuiesced(): boolean;

	emit(msg: ServerMessage): void;
}

function applyQuiesceGate(session: DispatchSession, gate: QuiesceGate): void {
	const reject = (): boolean => {
		if (!gate.isQuiesced()) return false;
		gate.emit(QUIESCE_NOTICE);

		session.flushSnapshot();
		return true;
	};

	const prompt = session.prompt.bind(session);
	session.prompt = async (text, attachments, queue) => {
		if (reject()) return;
		await prompt(text, attachments, queue);
	};

	const newChat = session.newChat.bind(session);
	session.newChat = async (...args) => (reject() ? false : newChat(...args));

	const editMessage = session.editMessage.bind(session);
	session.editMessage = async (...args) => {
		if (reject()) return;
		await editMessage(...args);
	};

	const retryLast = session.retryLast.bind(session);
	session.retryLast = async (...args) => {
		if (reject()) return;
		await retryLast(...args);
	};
}

async function openLeadingConversation(runtime: ClientRuntime, sessions: SessionRegistry): Promise<void> {
	if (runtime.registry.activeConv() || runtime.isDisposed()) return;

	if (isUnattendedClientId(runtime.options.clientId)) return;

	const recent = await runtime.leadingSessionFile();

	const opened = recent ? runtime.registry.bySessionFile(recent) : undefined;
	if (opened) {
		runtime.registry.activate(opened.id);
		runtime.publisher.switchConversation(opened.id);
		return;
	}

	const holder = recent ? runtime.options.findSessionOwner?.(recent) : undefined;
	if (recent && holder && runtime.options.attachSharedConversation && holder.clientId !== runtime.options.clientId) {
		void Promise.resolve(runtime.options.attachSharedConversation(holder)).then(
			(ok) => {
				if (runtime.isDisposed()) return;
				if (ok) {
					runtime.publisher.flush({ forceFull: true });
					runtime.pushConversations();
					runtime.optionalFrames()?.refreshSessions();
					return;
				}

				runtime.createConversation();
				runtime.publisher.flush({ forceFull: true });
				runtime.pushConversations();
			},
			() => {
				if (!runtime.isDisposed()) {
					runtime.createConversation();
					runtime.publisher.flush({ forceFull: true });
				}
			},
		);
		return;
	}
	const conv: Conversation = runtime.createConversation(recent ? { sessionFile: recent } : undefined);

	void sessions.ensure(conv).then(
		() => {
			if (runtime.isDisposed()) return;
			if (runtime.registry.activeId() === conv.id) runtime.publisher.flush({ forceFull: true });
			runtime.pushConversations();
			runtime.optionalFrames()?.refreshSessions();
		},
		(error: unknown) => {
			const code = (error as { code?: string })?.code;
			const message = error instanceof Error ? error.message : String(error);
			if (code === "session_held" || message.includes("already held by another client")) {
				const owner = runtime.options.findSessionOwner?.(recent ?? "");
				if (owner && runtime.options.attachSharedConversation) {
					void Promise.resolve(runtime.options.attachSharedConversation(owner)).then((ok) => {
						if (runtime.isDisposed()) return;
						if (!ok) runtime.createConversation();
						runtime.publisher.flush({ forceFull: true });
						runtime.pushConversations();
						runtime.optionalFrames()?.refreshSessions();
					});
					return;
				}
				runtime.publisher.flush({ forceFull: true });
				runtime.publisher.request();
				return;
			}
			if (!runtime.isDisposed() && !runtime.options.transport.isClosed()) {
				runtime.options.transport.send({
					type: "notice",
					level: "error",
					text: `打开会话失败：${message}`,
					textEn: `Failed to open the session: ${message}`,
				});
			}
			runtime.publisher.request();
		},
	);
}

export interface ConnectFrameInput {
	runtime: ClientRuntime;
	faces: HostFaces;

	modelAdmin: ModelAdminPort | undefined;
	stateStore: SettingsStorePort;
	clientId: string;

	emit(msg: ServerMessage): void;
}

function pushConnectFrames(input: ConnectFrameInput, dispatch: DispatchSession): void {
	const { runtime, faces, modelAdmin, stateStore, clientId, emit } = input;

	runtime.pushConversations();

	emit({ type: "goal_status", status: goalStatusOfPrefs(stateStore.getGoalPrefs(clientId) ?? DEFAULT_GOAL_PREFS) });

	dispatch.pushSettings();

	faces.background?.refreshBgTasks();

	if (modelAdmin) {
		dispatch.listProviderKeys();
		dispatch.listProviderOAuthFlows();
	}

	runtime.optionalFrames()?.pushDefaultModel();

	void dispatch.refreshAgentPresets?.();
	emit(permissionFrame(stateStore.getSettingsSnapshot(clientId).defaultPermissionPreset));

	void runtime.optionalFrames()?.refreshSessions();

	runtime.pushQuestionQueue();

	faces.uiBridge?.syncCurrent?.();
}

export interface ConnectionInitInput extends ConnectFrameInput {
	sessions: SessionRegistry;

	isQuiesced(): boolean;
}

export async function initializeConnection(input: ConnectionInitInput): Promise<() => void> {
	const dispatch = input.runtime.handlers();
	await openLeadingConversation(input.runtime, input.sessions);
	applyQuiesceGate(dispatch, { isQuiesced: input.isQuiesced, emit: input.emit });
	const pushInitial = (): void => pushConnectFrames(input, dispatch);
	pushInitial();
	return pushInitial;
}
