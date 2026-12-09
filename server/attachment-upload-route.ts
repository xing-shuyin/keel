import type { Express, Request } from "express";
import { saveAttachment } from "./attachment-store.js";

/**
 * 输入框附件（粘贴的截图 / 选中的本地文件）在**进来的那一刻**就落内容寻址附件库。
 *
 * 为什么要有这条路由：草稿要与文字同等对待（跨会话、跨刷新都能恢复），而草稿记录必须小到能随手写，
 * 所以草稿里只允许存 `{attachmentHash, name, mimeType, size}` 这类引用。引用要先有——于是附件本体
 * 在粘贴时上传，`GET /api/attachment/:hash` 再把它读回来。发送链路不需要任何改动：`PromptAttachment`
 * 早就支持 `attachmentHash`（队列撤回/重投用的是同一份引用）。
 *
 * 只登记一条路：请求体是裸字节（`application/octet-stream`），不走 JSON——base64 会再涨 1/3，
 * 20MB 的聊天上传上限乘上去比默认的 10mb JSON 闸还大，改 JSON 限额等于为了附件把全局放宽。
 */
export function registerAttachmentUploadRoute(app: Express, getMaxBytes: (clientId: string) => number): void {
	app.post("/api/attachment", async (req: Request, res) => {
		const clientId = typeof req.query.clientId === "string" ? req.query.clientId : "";
		const name = typeof req.query.name === "string" ? req.query.name : "";
		const rawMime = typeof req.query.mimeType === "string" ? req.query.mimeType : "";
		const mimeType = /^[\w.+-]+\/[\w.+-]+$/.test(rawMime) ? rawMime : "application/octet-stream";
		try {
			const maxBytes = getMaxBytes(clientId);
			const lengthHeader = req.headers["content-length"];
			const length = lengthHeader === undefined ? undefined : Number(lengthHeader);
			if (length !== undefined && (!Number.isSafeInteger(length) || length < 0))
				throw new Error("Invalid content length");
			if (length !== undefined && length > maxBytes) {
				res.status(413).send("Attachment exceeds size limit");
				return;
			}
			const budget = length ?? maxBytes;
			const chunks: Buffer[] = [];
			let bytes = 0;
			for await (const chunk of req.iterator({ destroyOnReturn: false })) {
				const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				bytes += data.length;
				if (bytes > budget) {
					res.status(413).send("Attachment exceeds size limit");
					return;
				}
				chunks.push(data);
			}
			if (length !== undefined && bytes !== length) throw new Error("Incomplete upload");
			if (bytes === 0) throw new Error("Empty attachment");
			const ext = /^\.[A-Za-z0-9]{1,10}$/.test(name.slice(name.lastIndexOf(".")))
				? name.slice(name.lastIndexOf("."))
				: undefined;
			const stored = await saveAttachment(Buffer.concat(chunks, bytes), mimeType, ext);
			res.json({ hash: stored.hash, url: stored.url, size: stored.size, mimeType: stored.mimeType });
		} catch (err) {
			if (!res.headersSent && !res.destroyed) res.status(400).send(err instanceof Error ? err.message : String(err));
		}
	});
}
