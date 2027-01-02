import { dirname } from "node:path";
import { normalizePathKey } from "../projects-schema.js";
import { isRemoteWorkspaceUri, resolveWorkspaceSessionDir } from "../remote-workspace.js";
import { piDefaultSessionDirForCwd, piHistoryScanPlanFor } from "../pi-session-dir.js";

/** 主历史根之外的补充根（如开启自定义 sessionDir 后仍在默认目录的旧历史）。 */
export function historyPlanExtraRoots(cwd: string, agentDir?: string): readonly string[] {
	return piHistoryScanPlanFor(cwd, { agentDir }).extraRoots;
}

export class HistoryRoots {
	private readonly learnedRoots = new Map<string, string>();

	constructor(
		private readonly dataDir: () => string | undefined,
		private readonly cwd: () => string,
		private readonly agentDir?: string | (() => string | undefined),
	) {}

	private resolveAgentDir(): string | undefined {
		return typeof this.agentDir === "function" ? this.agentDir() : this.agentDir;
	}

	noteSessionFile(file: string | undefined, cwd = this.cwd()): void {
		if (!file || !cwd) return;
		this.learnedRoots.set(normalizePathKey(cwd), dirname(file));
	}

	root(): string | undefined {
		return this.rootFor(this.cwd());
	}

	rootFor(targetCwd: string): string | undefined {
		return this.resolveFor(targetCwd).root;
	}

	resolveFor(targetCwd: string): { root?: string; matchCwd?: string } {
		if (!targetCwd) return {};
		const agentDir = this.resolveAgentDir();
		if (isRemoteWorkspaceUri(targetCwd)) {
			const base = resolveWorkspaceSessionDir(this.dataDir(), targetCwd);
			return { root: piDefaultSessionDirForCwd(base, agentDir) };
		}
		// #1307：每次解析都读最新 env / settings.json 的 sessionDir，不缓存跨会话污染结果。
		// 配置了自定义目录时它是扁平共享目录，必须带 matchCwd 按项目过滤，绝不能因 learnedRoots 丢掉 matchCwd。
		const plan = piHistoryScanPlanFor(targetCwd, { agentDir });
		if (plan.matchCwd) {
			return { root: plan.root, matchCwd: plan.matchCwd };
		}
		const learned = this.learnedRoots.get(normalizePathKey(targetCwd));
		if (learned && learned !== plan.root) return { root: learned };
		return {
			...(plan.root ? { root: plan.root } : {}),
			...(plan.matchCwd ? { matchCwd: plan.matchCwd } : {}),
		};
	}
}
