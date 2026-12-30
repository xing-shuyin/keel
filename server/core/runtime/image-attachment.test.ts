import { mkdtempSync, rmSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { initAttachmentStore } from "./attachment-store.js";
import { serializeMessage } from "./serialize.js";

it.each(["data", "source"])("历史图片 %s 复用附件，内容、类型、文件或存储变化时失效", (kind) => {
	const dir = mkdtempSync(join(tmpdir(), "keel-image-"));
	try {
		const dest = initAttachmentStore(dir);
		const block: any =
			kind === "data"
				? { type: "image", data: "AA==", mimeType: "image/png" }
				: { type: "image", source: { type: "base64", data: "AA==", mediaType: "image/png" } };
		const payload = block.source ?? block;
		const project = () => serializeMessage({ role: "user", timestamp: 1, content: [block] }, 0);
		const first = project();
		expect(JSON.stringify(first)).toContain("/api/attachment/");
		const decode = vi.spyOn(Buffer, "from");
		try {
			const repeat = project();
			const calls = decode.mock.calls.filter((args) => args[0] === "AA==");
			expect(calls).toHaveLength(0);
			expect(repeat).toEqual(first);
		} finally {
			decode.mockRestore();
		}
		unlinkSync(join(dest, readdirSync(dest)[0]));
		expect(project()).toEqual(first);
		expect(readdirSync(dest)).toHaveLength(1);
		payload.data = "AQ==";
		expect(project()).not.toEqual(first);
		payload[kind === "data" ? "mimeType" : "mediaType"] = "image/jpeg";
		project();
		expect(readdirSync(dest).some((f) => f.endsWith(".jpg"))).toBe(true);
		const next = initAttachmentStore(join(dir, "other"));
		project();
		expect(readdirSync(next)).toHaveLength(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
