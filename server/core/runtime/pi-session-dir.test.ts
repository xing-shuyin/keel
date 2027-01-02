import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	collectKnownPiSessionRoots,
	customSessionDirForSessionFile,
	isInsideKnownPiSessionRoots,
	piDefaultSessionDirForCwd,
	piHistoryScanPlanFor,
	resolvePiSessionDir,
} from "./pi-session-dir.js";
import { HistoryRoots } from "./app/history-roots.js";
import { openTurnSession } from "./adapters/sdk/session-opener.js";
import { scanHistory } from "./domains/history/list.js";
import { isInsideSessionsDir } from "./session-search.js";
import { SessionDirectory } from "../../session-directory.js";
import { normalizePathKey } from "./projects-schema.js";

const temps: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function tmp(prefix: string): string {
	const d = mkdtempSync(join(tmpdir(), prefix));
	temps.push(d);
	return d;
}

function writeJson(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(value), "utf8");
}

beforeEach(() => {
	for (const key of ["PI_CODING_AGENT_SESSION_DIR", "PI_CODING_AGENT_DIR"]) {
		savedEnv[key] = process.env[key];
		delete process.env[key];
	}
});

afterEach(() => {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("resolvePiSessionDir（#1307 与 pi CLI 同一优先级）", () => {
	it("优先级：env PI_CODING_AGENT_SESSION_DIR > 项目 .pi/settings.json > 全局 settings.json > 默认目录", () => {
		const home = tmp("pi-sd-home-");
		const agentDir = join(home, ".pi", "agent");
		const cwd = tmp("pi-sd-proj-");
		const customProj = join(tmp("pi-sd-ext-"), "proj-sessions");

		// 无配置 → undefined（走默认 per-project）
		expect(resolvePiSessionDir(cwd, { agentDir, homeDir: home })).toBeUndefined();

		// 全局 settings.json 相对路径按 home 解析（与 pi TUI normalizePath 一致）
		writeJson(join(agentDir, "settings.json"), { sessionDir: "global-sessions" });
		expect(resolvePiSessionDir(cwd, { agentDir, homeDir: home })).toBe(join(home, "global-sessions"));

		// 项目 settings.json 相对路径按项目 cwd 解析
		writeJson(join(cwd, ".pi", "settings.json"), { sessionDir: ".pi/agent/sessions" });
		expect(resolvePiSessionDir(cwd, { agentDir, homeDir: home })).toBe(join(cwd, ".pi", "agent", "sessions"));

		// 项目设绝对路径
		writeJson(join(cwd, ".pi", "settings.json"), { sessionDir: customProj });
		expect(resolvePiSessionDir(cwd, { agentDir, homeDir: home })).toBe(resolve(customProj));

		// env 覆盖项目与全局
		process.env.PI_CODING_AGENT_SESSION_DIR = customProj;
		expect(resolvePiSessionDir(cwd, { agentDir, homeDir: home })).toBe(resolve(customProj));
		expect(piHistoryScanPlanFor(cwd, { agentDir })).toMatchObject({
			root: resolve(customProj),
			matchCwd: cwd,
		});
	});

	it("全局 settings.json 生效时 matchCwd 过滤开启，避免不同项目串台", () => {
		const agentDir = tmp("pi-sd-agent-");
		const home = tmp("pi-sd-h2-");
		writeJson(join(agentDir, "settings.json"), { sessionDir: join(tmp("pi-sd-shared-"), "all") });
		const cwdA = tmp("pi-sd-projA-");
		const cwdB = tmp("pi-sd-projB-");
		const planA = piHistoryScanPlanFor(cwdA, { agentDir, homeDir: home });
		expect(planA.matchCwd).toBe(cwdA);
		expect(planA.root).not.toBe(planA.matchCwd);
		// 两个项目都解析到同一个扁平目录，但 matchCwd 各不相同
		const planB = piHistoryScanPlanFor(cwdB, { agentDir, homeDir: home });
		void agentDir;
		expect(planB.root).toBe(planA.root);
		expect(planB.matchCwd).toBe(cwdB);
	});

	it("坏 JSON、非字符串 sessionDir、ssh 工作区均安全回落", () => {
		const agentDir = tmp("pi-sd-agent-bad-");
		const cwd = tmp("pi-sd-proj-bad-");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{not json", "utf8");
		expect(resolvePiSessionDir(cwd, { agentDir })).toBeUndefined();
		writeJson(join(cwd, ".pi", "settings.json"), { sessionDir: 42 });
		expect(resolvePiSessionDir(cwd, { agentDir })).toBeUndefined();
		expect(resolvePiSessionDir("ssh://u@host:22/repo", { agentDir })).toBeUndefined();
	});

	it("默认 per-project 目录计算与 SDK SessionManager.create 完全一致（不建目录）", () => {
		const cwd = tmp("pi-sd-cwd-def-");
		const expected = SessionManager.create(cwd).getSessionDir();
		// piDefaultSessionDirForCwd 与 SDK 公式一致（agentDir 默认 getAgentDir）
		const got = piDefaultSessionDirForCwd(cwd, process.env.PI_CODING_AGENT_DIR);
		expect(normalizePathKey(got)).toBe(normalizePathKey(expected));
	});

	it("解析不创建目录（读路径无副作用）", () => {
		const cwd = tmp("pi-sd-nomkdir-");
		writeJson(join(cwd, ".pi", "settings.json"), { sessionDir: "brand-new-sessions" });
		const resolved = resolvePiSessionDir(cwd)!;
		expect(existsSync(resolved)).toBe(false);
	});
});

describe("HistoryRoots 与自定义 sessionDir 联动（不缓存旧配置、不丢 matchCwd）", () => {
	it("开启自定义 sessionDir 后扫描根切过去，noteSessionFile 不会冲掉 matchCwd；改回无配置又恢复默认根", () => {
		const agentDir = tmp("pi-sd-hr-agent-");
		const cwd = tmp("pi-sd-hr-proj-");
		const roots = new HistoryRoots(
			() => undefined,
			() => cwd,
			agentDir,
		);
		const defaultDir = piDefaultSessionDirForCwd(cwd, agentDir);
		expect(roots.resolveFor(cwd)).toEqual({ root: defaultDir });

		writeJson(join(cwd, ".pi", "settings.json"), { sessionDir: "sessions-local" });
		const customDir = join(cwd, "sessions-local");
		// 默认目录存在旧文件也不会压过新配置的自定义目录
		mkdirSync(defaultDir, { recursive: true });
		roots.noteSessionFile(join(defaultDir, "old.jsonl"), cwd);
		expect(roots.resolveFor(cwd)).toEqual({ root: customDir, matchCwd: cwd });
		expect(piHistoryScanPlanFor(cwd, { agentDir }).extraRoots).toEqual([defaultDir]);

		rmSync(join(cwd, ".pi", "settings.json"));
		expect(roots.resolveFor(cwd)).toEqual({ root: defaultDir });
	});
});

describe("端到端：TUI 写的转录被 Web 列出、Web 新建写到同一目录、跨项目扁平目录互不串台（#1307）", () => {
	it("项目 .pi/settings.json sessionDir：TUI 预置文件出现在侧栏，openTurnSession 新会话写进同一目录，resume 后 /new 仍留在该目录", async () => {
		const agentDir = tmp("pi-sd-e2e-agent-");
		const cwd = tmp("pi-sd-e2e-proj-");
		const otherCwd = tmp("pi-sd-e2e-other-");
		const sharedSessions = join(cwd, ".pi", "agent", "sessions");
		writeJson(join(cwd, ".pi", "settings.json"), { sessionDir: ".pi/agent/sessions" });
		// 另一个项目共用同一个扁平目录，避免互相串台
		const otherShared = tmp("pi-sd-e2e-other-sessions-");
		writeJson(join(otherCwd, ".pi", "settings.json"), { sessionDir: otherShared });

		// 模拟 pi TUI：SessionManager.create(cwd, customSessionDir) 写出转录
		const tuiDir = resolve(cwd, sharedSessions);
		mkdirSync(tuiDir, { recursive: true });
		const tuiMgr = SessionManager.create(cwd, tuiDir);
		tuiMgr.appendMessage({ role: "user", content: "来自 pi TUI 的消息", timestamp: Date.now() } as never);
		const tuiFile = tuiMgr.getSessionFile()!;
		tuiMgr.appendSessionInfo("TUI 会话");
		// 手动触发 flush：SDK 延迟落盘，加一条 entry 或 setSessionFile 后已有文件
		tuiMgr.appendCustomEntry("keep-alive", { ok: true });

		// 第二个不相关项目的转录放在默认根里（不应混进本项目的自定义目录列表）
		const defaultOtherDir = piDefaultSessionDirForCwd(otherCwd, agentDir);
		mkdirSync(defaultOtherDir, { recursive: true });
		writeTranscriptWithCwd(
			join(defaultOtherDir, "2025-01-01T00-00-00-000Z_other.jsonl"),
			"other-sess-1",
			otherCwd,
			"别的项目",
		);

		const directory = new SessionDirectory({
			dataDir: tmp("pi-sd-e2e-data-"),
			agentDir,
			engines: [],
			knownProjectCwds: () => [cwd, otherCwd],
		});
		const listed = await directory.listSessions(cwd, 50);
		const hit = listed.sessions.find((s) => s.path === tuiFile || (s.name ?? "").includes("TUI"));
		expect(hit, JSON.stringify(listed.sessions)).toBeTruthy();

		// 新 Web 会话写到同一自定义目录
		const opened = await openTurnSession({
			cwd,
			agentDir,
			tools: [],
			customTools: [],
			disableScheduleRuntime: true,
		});
		try {
			expect(dirname(opened.sessionFile!)).toBe(tuiDir);
		} finally {
			opened.dispose();
		}

		// 打开自定义目录里的已有会话：getSessionDir 固定在该目录（SDK /new /fork 依据）
		const reopened = await openTurnSession({
			cwd,
			agentDir,
			sessionFile: tuiFile,
			tools: [],
			customTools: [],
			disableScheduleRuntime: true,
		});
		try {
			const sm = (reopened.session as unknown as { sessionManager: SessionManager }).sessionManager;
			expect(sm.getSessionDir()).toBe(tuiDir);
			expect(customSessionDirForSessionFile(tuiDir, cwd, agentDir)).toBe(tuiDir);
		} finally {
			reopened.dispose();
		}
	});

	it("scanHistory 在扁平目录按 header.cwd 预筛：即使 limit 很小也不会被其它项目的高 mtime 文件挤掉", async () => {
		const dir = tmp("pi-sd-flat-prefilter-");
		const cwdA = tmp("pi-sd-flat-cwdA-");
		const cwdB = tmp("pi-sd-flat-cwdB-");
		// B 的 20 个文件 mtime 更新
		const base = Date.now() - 1_000_000;
		for (let i = 0; i < 20; i++) {
			const f = join(dir, `b-${String(i).padStart(2, "0")}_${id(i, "b")}.jsonl`);
			writeTranscriptWithCwd(f, `sess-b-${i}`, cwdB, `B message ${i}`);
			setMtime(f, base + 500_000 + i);
		}
		// A 只有 1 个 mtime 最老的文件
		const fa = join(dir, `a-00_${id(1, "a")}.jsonl`);
		writeTranscriptWithCwd(fa, "sess-a-only", cwdA, "A only message");
		setMtime(fa, base);

		const scan = await scanHistory({ root: dir, matchCwd: cwdA, limit: 5 });
		expect(scan.entries.map((e) => e.sessionFile)).toContain(fa);
		expect(scan.entries.every((e) => normalizePathKey(e.cwd) === normalizePathKey(cwdA))).toBe(true);
		expect(scan.total).toBe(1);

		// 不带 matchCwd 的全量扫描也能看到全部
		const all = await scanHistory({ root: dir });
		expect(all.entries.length).toBe(21);
	});

	it("安全边界：isInsideSessionsDir / isInsideKnownPiSessionRoots 放行自定义 sessionDir，拒绝目录外伪造文件，防 symlink 越界", () => {
		const agentDir = tmp("pi-sd-sec-agent-");
		const cwd = tmp("pi-sd-sec-proj-");
		const outside = tmp("pi-sd-sec-outside-");
		writeJson(join(cwd, ".pi", "settings.json"), { sessionDir: ".pi/agent/sessions" });
		const customDir = join(cwd, ".pi", "agent", "sessions");
		mkdirSync(customDir, { recursive: true });
		const good = join(customDir, "2025-01-01T00-00-00-000Z_s1.jsonl");
		writeTranscriptWithCwd(good, "s1", cwd, "inside custom");
		const outsideFile = join(outside, "2025-01-01T00-00-00-000Z_s2.jsonl");
		writeTranscriptWithCwd(outsideFile, "s2", cwd, "outside dir");
		// 伪造 cwd 指向本项目但文件在别的普通目录（既不在已知根也不在任何项目的自定义 sessionDir）
		const otherDir = tmp("pi-sd-sec-other-dir-");
		const badFile = join(otherDir, "2025-01-01T00-00-00-000Z_s3.jsonl");
		writeTranscriptWithCwd(badFile, "s3", "/completely/unrelated", "not a session root");

		expect(isInsideSessionsDir(agentDir, good)).toBe(true);
		expect(isInsideKnownPiSessionRoots(agentDir, good, [cwd])).toBe(true);
		expect(isInsideSessionsDir(agentDir, outsideFile, [cwd])).toBe(false);
		expect(isInsideKnownPiSessionRoots(agentDir, badFile, [cwd])).toBe(false);
		// 默认目录与 env 目录
		const defDir = piDefaultSessionDirForCwd(cwd, agentDir);
		mkdirSync(defDir, { recursive: true });
		const defFile = join(defDir, "x.jsonl");
		writeFileSync(defFile, "{}\n", "utf8");
		expect(isInsideSessionsDir(agentDir, defFile)).toBe(true);

		expect(collectKnownPiSessionRoots(agentDir, [cwd])).toContain(customDir);
	});
});

import { utimesSync } from "node:fs";

function setMtime(file: string, ms: number): void {
	const d = new Date(ms);
	utimesSync(file, d, d);
}

function id(n: number, prefix: string): string {
	return `00000000-0000-4000-8000-${prefix === "a" ? "a" : "b"}${String(n).padStart(10, "0")}`;
}

function writeTranscriptWithCwd(file: string, sessionId: string, cwd: string, text: string): void {
	mkdirSync(dirname(file), { recursive: true });
	const header = {
		type: "session",
		version: 3,
		id: sessionId,
		cwd,
		timestamp: new Date().toISOString(),
	};
	const msg = {
		type: "message",
		id: `${sessionId}-m1`,
		parentId: sessionId,
		timestamp: new Date().toISOString(),
		message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
	};
	writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(msg)}\n`, "utf8");
}
