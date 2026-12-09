import { mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerAttachmentUploadRoute } from "../../server/attachment-upload-route.js";
import { findAttachment, initAttachmentStore } from "../../server/attachment-store.js";

const MAX_BYTES = 4096;
const dataDir = mkdtempSync(join(tmpdir(), "attach-upload-"));
const attachmentsDir = initAttachmentStore(dataDir);

const app = express();
registerAttachmentUploadRoute(app, () => MAX_BYTES);
const server = createServer(app);
let base = "";

beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(
	() =>
		new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		}),
);

const upload = (bytes: Buffer, query: Record<string, string>) =>
	fetch(`${base}/api/attachment?${new URLSearchParams(query).toString()}`, {
		method: "POST",
		headers: { "Content-Type": "application/octet-stream" },
		// 裸字节：Buffer 的底层 ArrayBuffer 切片（`Uint8Array` 在 TS DOM lib 里不是合法 BodyInit）。
		body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
	});

describe("POST /api/attachment（待发附件进内容寻址库）", () => {
	it("落库并回 hash / url / size / mimeType，正文按 hash 可读回", async () => {
		const bytes = Buffer.from("草稿里的粘贴图", "utf8");
		const res = await upload(bytes, { name: "pasted-shot.png", mimeType: "image/png" });
		expect(res.status).toBe(200);
		const body = (await res.json()) as { hash: string; url: string; size: number; mimeType: string };
		expect(body.hash).toMatch(/^[a-f0-9]{64}$/);
		expect(body.url).toBe(`/api/attachment/${body.hash}`);
		expect(body.size).toBe(bytes.length);
		expect(body.mimeType).toBe("image/png");
		const record = await findAttachment(body.hash);
		expect(record?.size).toBe(bytes.length);
	});

	it("内容相同只存一份（内容寻址去重）", async () => {
		const bytes = Buffer.from("同一个截图贴两次", "utf8");
		const first = (await (await upload(bytes, { name: "a.png", mimeType: "image/png" })).json()) as { hash: string };
		const second = (await (await upload(bytes, { name: "b.png", mimeType: "image/png" })).json()) as { hash: string };
		expect(second.hash).toBe(first.hash);
		const sameHash = readdirSync(attachmentsDir).filter((f) => f.startsWith(first.hash));
		expect(sameHash.length).toBe(1);
	});

	it("超过聊天上传上限 → 413（不落半截文件）", async () => {
		const before = readdirSync(attachmentsDir).length;
		const res = await upload(Buffer.alloc(MAX_BYTES + 1, 7), { name: "big.bin", mimeType: "application/octet-stream" });
		expect(res.status).toBe(413);
		expect(readdirSync(attachmentsDir).length).toBe(before);
	});

	it("空正文 → 400", async () => {
		const res = await upload(Buffer.alloc(0), { name: "empty.txt", mimeType: "text/plain" });
		expect(res.status).toBe(400);
	});

	it("怪异的 mimeType 退化成 octet-stream，不信任客户端字符串", async () => {
		const res = await upload(Buffer.from("x"), { name: "a.bin", mimeType: "text/html; <script>" });
		expect(res.status).toBe(200);
		expect(((await res.json()) as { mimeType: string }).mimeType).toBe("application/octet-stream");
	});
});
