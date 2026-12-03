import type { Express } from "express";
import {
	applyConversationImport,
	importEngineInfos,
	isImportEngineId,
	scanImportCandidates,
} from "./conversation-import/index.js";

/**
 * 外部引擎对话导入的三个 HTTP 端点。
 *
 * 为什么不用 WS 协议：扫描/导入是**一次性请求**，不参与会话快照；走 HTTP 不需要碰
 * `ClientMessage` 联合类型、出帧闸和拒绝回包注册表，写盘后由客户端发一条既有的
 * `list_sessions` 让各引擎重新列历史，左栏刷新仍是单一来源。
 */
export function registerConversationImportRoutes(app: Express, opts: { dataDir: string }): void {
	app.get("/api/conversation-import/engines", (_req, res) => {
		res.json({ engines: importEngineInfos() });
	});

	app.get("/api/conversation-import/scan", async (req, res) => {
		const engine = req.query.engine;
		if (!isImportEngineId(engine)) {
			res.status(400).json({ error: "unknown engine" });
			return;
		}
		const cwd = typeof req.query.cwd === "string" && req.query.cwd.trim() ? req.query.cwd.trim() : undefined;
		const limitRaw = Number(req.query.limit);
		try {
			const scanned = await scanImportCandidates({
				dataDir: opts.dataDir,
				engine,
				cwd,
				limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
			});
			res.json(scanned);
		} catch (error) {
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.post("/api/conversation-import/apply", async (req, res) => {
		const body = (req.body ?? {}) as { engine?: unknown; ids?: unknown };
		if (!isImportEngineId(body.engine)) {
			res.status(400).json({ error: "unknown engine" });
			return;
		}
		const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string" && !!id) : [];
		if (ids.length === 0) {
			res.status(400).json({ error: "ids required" });
			return;
		}
		try {
			const result = await applyConversationImport({ dataDir: opts.dataDir, engine: body.engine, externalIds: ids });
			res.json(result);
		} catch (error) {
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});
}
