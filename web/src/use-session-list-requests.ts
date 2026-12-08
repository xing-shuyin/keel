import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionSummary } from "./types";
import { normalizeSessionPathKey } from "./use-chat";

type Request = { type: "list_sessions"; path?: string; limit?: number };
export function useSessionListRequests({
	send,
	ready,
	status,
	engine,
	/** 每次成功握手 +1（重连 / 服务重启）：在飞表要跟着重置，否则旧请求占着位置（#1041）。 */
	connectionEpoch,
	cwd,
	sessions,
	projectSessions,
	projectSessionsPartial,
}: {
	send: (message: Request) => boolean;
	ready: boolean;
	status: string;
	engine?: string;
	connectionEpoch?: number;
	cwd: string;
	sessions: SessionSummary[];
	projectSessions?: Record<string, SessionSummary[]>;
	/** 该项目当前列表来自预热缓存（`sessions.partial`）：不算回执，不能结束等待。 */
	projectSessionsPartial?: Record<string, boolean>;
}) {
	const requests = useRef(
		new Map<
			string,
			{
				baseline?: SessionSummary[];
				timer: ReturnType<typeof setTimeout>;
				deadline: number;
				/** 在飞请求的条数：「同一个请求」才算重复，翻页（要得更多）必须放行。 */
				limit?: number;
				timedOut?: boolean;
			}
		>(),
	);
	const scope = `${ready}:${status}:${engine ?? ""}:${connectionEpoch ?? 0}`;
	const previousScope = useRef(scope);
	const [pending, setPending] = useState<Set<string>>(() => new Set());
	const [failed, setFailed] = useState<Set<string>>(() => new Set());
	const current = useRef({ cwd, sessions, projectSessions });
	current.current = { cwd, sessions, projectSessions };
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
			if (projectSessionsPartial?.[key]) continue;
			const response = projectSessions?.[key] ?? (key === normalizeSessionPathKey(cwd) ? sessions : undefined);
			if (response === undefined || response === item.baseline) continue;
			clearTimeout(item.timer);
			requests.current.delete(key);
			setPending((prev) => remove(prev, key));
			setFailed((prev) => remove(prev, key));
		}
	}, [projectSessions, projectSessionsPartial, sessions, cwd]);
	const request = useCallback(
		(message: Request) => {
			if (!ready || status !== "open") return false;
			const state = current.current;
			const key = normalizeSessionPathKey(message.path ?? state.cwd);
			const previous = requests.current.get(key);
			if (previous && !previous.timedOut && previous.limit === message.limit) return true;
			if (previous) clearTimeout(previous.timer);
			if (!send(message)) return false;
			const baseline =
				state.projectSessions?.[key] ?? (key === normalizeSessionPathKey(state.cwd) ? state.sessions : undefined);
			const timer = setTimeout(() => expire(key), 20000);
			requests.current.set(key, { baseline, timer, deadline: Date.now() + 20000, limit: message.limit });
			setPending((prev) => new Set(prev).add(key));
			setFailed((prev) => remove(prev, key));
			return true;
		},
		[send, ready, status, expire],
	);
	return { request, pending, failed };
}
