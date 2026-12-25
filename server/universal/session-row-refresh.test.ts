import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerMessage } from "../../shared/protocol.js";
import { UniversalSessionStore } from "./session-store.js";
import { UniversalAgentService } from "./universal-service.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-row-refresh-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		try {
			rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Windows 临时目录偶发占用，忽略清理失败
		}
	}
});

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("condition not met before timeout");
}

function rowFrameWith(
	frames: readonly ServerMessage[],
	predicate: (frame: Extract<ServerMessage, { type: "session_rows" }>) => boolean,
): Extract<ServerMessage, { type: "session_rows" }> | undefined {
	return [...frames]
		.reverse()
		.find((m): m is Extract<ServerMessage, { type: "session_rows" }> => m.type === "session_rows" && predicate(m));
}

describe("通用引擎改名 / 钉住 / 删除后行帧刷新（旧 conversations 帧退场）", () => {
	it("改名、钉住、删除都会通过 session_rows 反映到侧栏，全程不发 conversations 帧", async () => {
		const root = makeTempDir();
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		const service = new UniversalAgentService({ cwd, dataDir: join(root, "data"), engine: "claude" });
		const frames: ServerMessage[] = [];
		const session = await service.attach("client-1", (msg) => void frames.push(msg));
		try {
			await session.newChat(undefined, false);
			const id = session.activeConversationId!();
			await session.prompt("hello row refresh");
			await waitFor(() => Boolean(rowFrameWith(frames, (f) => f.rows.some((r) => r.key.id === id))));

			// 改名
			frames.length = 0;
			await session.renameConversation(id, "改名后的会话");
			const renamed = rowFrameWith(frames, (f) => f.rows.some((r) => r.key.id === id && r.title === "改名后的会话"));
			expect(renamed?.rows.find((r) => r.key.id === id)?.title).toBe("改名后的会话");

			// 钉住
			frames.length = 0;
			await session.setConversationPinned!(id, true);
			const pinned = rowFrameWith(frames, (f) => f.rows.some((r) => r.key.id === id && r.pinned));
			expect(pinned?.rows.find((r) => r.key.id === id)?.pinned).toBe(true);

			// 删除
			frames.length = 0;
			await session.deleteSession!(id);
			await waitFor(() => Boolean(rowFrameWith(frames, (f) => f.rows.every((r) => r.key.id !== id))));
			expect((frames as { type: string }[]).some((m) => m.type === "conversations")).toBe(false);

			// 删除后补位的新对话不应落盘成「新对话」历史，盘上应为空
			expect(new UniversalSessionStore(join(root, "data"), "claude").listConversations(cwd)).toEqual([]);
			const afterDeleteFrame = rowFrameWith(frames, (f) => f.rows.every((r) => r.key.id !== id));
			expect(afterDeleteFrame?.rows.every((r) => !r.persisted)).toBe(true);
		} finally {
			service.detach("client-1", () => {});
		}
	});
});
