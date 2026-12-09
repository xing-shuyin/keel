import { apiFetch, readApiFailure } from "./api-client";

/** 已落内容寻址附件库的附件引用（草稿只存这个，不存 base64）。 */
export interface UploadedAttachment {
	hash: string;
	url: string;
	size: number;
	mimeType: string;
}

function base64ToBytes(base64: string): ArrayBuffer {
	const clean = base64.replace(/^data:[^;]*;base64,/, "");
	const binary = atob(clean);
	const buffer = new ArrayBuffer(binary.length);
	const view = new Uint8Array(buffer);
	for (let i = 0; i < binary.length; i++) view[i] = binary.charCodeAt(i);
	return buffer;
}

/**
 * 把输入框里还没发送的内联字节交给附件库，换回 `{hash, url}` 引用。
 *
 * 草稿与文字同等对待（跨会话 / 跨刷新都能恢复）的前提是：草稿记录里只有引用。图片本体留在
 * 内容寻址附件库（`GET /api/attachment/:hash` 取回），发送链路也用同一份 hash 引用，
 * 不因为「先上传过一次」多存一份。
 */
export async function uploadAttachment(input: {
	data: string;
	name: string;
	mimeType?: string;
	clientId?: string;
}): Promise<UploadedAttachment> {
	const params = new URLSearchParams({ name: input.name });
	if (input.mimeType) params.set("mimeType", input.mimeType);
	if (input.clientId) params.set("clientId", input.clientId);
	const response = await apiFetch(`/api/attachment?${params.toString()}`, {
		method: "POST",
		headers: { "Content-Type": "application/octet-stream" },
		rawBody: base64ToBytes(input.data),
	});
	if (!response.ok) {
		const failure = await readApiFailure(response);
		throw new Error(failure.error);
	}
	const body = (await response.json()) as Partial<UploadedAttachment>;
	if (!body.hash || !body.url) throw new Error("Attachment upload returned no hash");
	return {
		hash: body.hash,
		url: body.url,
		size: typeof body.size === "number" ? body.size : 0,
		mimeType: body.mimeType ?? input.mimeType ?? "application/octet-stream",
	};
}
