import type { QueuedPromptAttachment } from "./protocol-attachments.js";

export interface CommandDef {
	name: string;
	command: string;
	cwd?: string;
}

export type NativeCliPreset = import("./engine-catalog.js").NativeCliEngineId | "custom";

export interface NativeCliDiscoveryResult {
	target: "local" | "ssh";
	cwd: string;
	clis: Array<{ preset: NativeCliPreset; available: boolean; executable?: string; error?: string }>;
	persistence?: { available: boolean; error?: string };
}

export interface NativeCliStatus {
	phase:
		"starting" | "running" | "working" | "waiting_input" | "waiting_approval" | "disconnected" | "exited" | "error";
	updatedAt: number;
	lastActivityAt?: number;
	activity?: "working" | "idle" | "waiting_input" | "waiting_approval";
	sessionId?: string;
	resumable?: boolean;
	persistent?: boolean;
	nativeEvents?: boolean;
	exitCode?: number | null;
	error?: string;
}

export interface NativeCliConversation {
	config: NativeCliConfig;
	terminalId: string;
	status?: NativeCliStatus;
}

export interface NativeCliConfig {
	preset: NativeCliPreset;
	executable?: string;
	args?: string[];
	keepAlive?: boolean;
	model?: { provider: string; id: string };
}

export interface SavedCustomCli {
	id: string;

	name: string;
	executable: string;
	args: string[];
	createdAt: number;
	updatedAt: number;
}

export interface TerminalInfo {
	id: string;
	title: string;
	cwd: string;
	cols: number;
	rows: number;
	running: boolean;
	exitCode: number | null;
	command?: CommandDef;
	nativeCli?: NativeCliConfig;
	agentBash?: boolean;
	ownerKind?: "client" | "conversation";
}

export interface SlashCommandInfo {
	name: string;
	description?: string;
	descriptionEn?: string;
	argumentHint?: string;
	argumentHintEn?: string;
	source: "builtin" | "extension" | "prompt" | "skill" | "plugin";
}

export interface MaterialBlob {
	name?: string;
	mimeType?: string;

	data: string;
}

export interface QueuedPromptItem {
	id: string;
	clientId?: string;
	/** true = 仍在 Keel 暂存层等待压缩结束（尚未交给 SDK），可无损撤回（#1305）。 */
	parked?: boolean;
	text: string;
	attachments?: QueuedPromptAttachment[];
	createdAt?: number;
}
