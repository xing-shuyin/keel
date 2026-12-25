import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionRow, SessionRowsFrame } from "./types";
import { normalizeSessionPathKey } from "./use-chat";

type Request = { type: "list_sessions"; path?: string; limit?: number; requestId?: string };
/**
 * 按项目发 `list_sessions` 并等**会话行帧**（`session_rows`）作答：
 * 回执唯一判据 = `sessionRows[项目]` 换了一份新行列表（同一个项目只按「有新答案」结账，
 * 与旧 `sessions` 帧同一口径）。预热缓存帧只填空、不算回执，所以这里不认它。
 */
export function useSessionListRequests({
	send,
	ready,
	status,
	engine,
	/** 每次成功握手 +1（重连 / 服务重启）：在飞表要跟着重置，否则旧请求占着位置（#1041）。 */
	connectionEpoch,
	cwd,
	sessionRows,
}: {
	send: (message: Request) => boolean;
	ready: boolean;
	status: string;
	engine?: string;
	connectionEpoch?: number;
	cwd: string;
	sessionRows?: Record<string, SessionRowsFrame>;
}) {
	/**
	 * 在飞请求表。**主键是项目**，不是请求：服务端的 `sessions` 帧不带请求号，所以一条响应
	 * 只能按「这个项目有了新答案」来结账（同一项目的并发请求会互相结账——翻页要得更多时
	 * 仍然如此，见 `request()` 的去重口径）。不变量只有两条：
	 * 1. 表里有条目 ⇒ 一定有一颗在走（`send` 失败不进表、翻页先发后换）；
	 * 2. 表外的响应也能清掉失败标记（迟到的答案照样算答案）。
	 */
	const requests = useRef(
		new Map<
			string,
			{
				baseline?: SessionRow[];
				timer: ReturnType<typeof setTimeout>;
				deadline: number;
				/** 在飞请求的条数：「同一个请求」才算重复，翻页（要得更多）必须放行。 */
				limit?: number;
				requestId?: string;
				timedOut?: boolean;
			}
		>(),
	);
	const scope = `${ready}:${status}:${engine ?? ""}:${connectionEpoch ?? 0}`;
	const previousScope = useRef(scope);
	const [pending, setPending] = useState<Set<string>>(() => new Set());
	const [failed, setFailed] = useState<Set<string>>(() => new Set());
	const current = useRef({ cwd, sessionRows });
	current.current = { cwd, sessionRows };
	const remove = (values: Set<string>, key: string) => {
		if (!values.has(key)) return values;
		const next = new Set(values);
		next.delete(key);
		return next;
	};
	const expire = useCallback((key: string) => {
		const item = requests.current.get(key);
		if (item) item.timedOut = true;
		setPending((prev) => remove(prev, key));
		setFailed((prev) => new Set(prev).add(key));
	}, []);
	useEffect(() => {
		if (previousScope.current !== scope) {
			requests.current.clear();
			setPending(new Set());
			setFailed(new Set());
			previousScope.current = scope;
		}
		for (const [key, item] of requests.current) {
			if (!item.timedOut) item.timer = setTimeout(() => expire(key), Math.max(0, item.deadline - Date.now()));
		}
		return () => {
			for (const item of requests.current.values()) clearTimeout(item.timer);
		};
	}, [scope, expire]);
	useEffect(() => {
		for (const [key, item] of requests.current) {
			const frame = sessionRows?.[key];
			const response = frame?.rows;
			// 带 requestId 的请求只认对应 requestId 的回执帧，不被并发请求或自动补推帧结账。
			if (item.requestId ? frame?.requestId !== item.requestId : response === undefined || response === item.baseline)
				continue;
			clearTimeout(item.timer);
			requests.current.delete(key);
			setPending((prev) => remove(prev, key));
			setFailed((prev) => remove(prev, key));
		}
	}, [sessionRows, expire]);
	const request = useCallback(
		(message: Request) => {
			if (!ready || status !== "open") return false;
			const state = current.current;
			const key = normalizeSessionPathKey(message.path ?? state.cwd);
			const previous = requests.current.get(key);
			if (previous && !previous.timedOut && previous.limit === message.limit) return true;
			// **先发，再换账**：`send` 失败时上一轮的条目与定时器都必须原样留着。反过来（先摘定时器
			// 再 send）会让失败路径留下「有条目、没定时器」的僵尸，`pending` 永远卡死 →「显示更多」
			// 永久 disabled，直到断线/重连（scope 变化）才恢复。
			const requestId = message.requestId ?? `ls-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
			const outgoing = { ...message, requestId };
			if (!send(outgoing)) return false;
			if (previous) clearTimeout(previous.timer);
			const baseline = state.sessionRows?.[key]?.rows;
			const timer = setTimeout(() => expire(key), 20000);
			requests.current.set(key, { baseline, timer, deadline: Date.now() + 20000, limit: outgoing.limit, requestId });
			setPending((prev) => new Set(prev).add(key));
			setFailed((prev) => remove(prev, key));
			return true;
		},
		[send, ready, status, expire],
	);
	return { request, pending, failed };
}
