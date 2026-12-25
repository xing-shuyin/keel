/**
 * 别名解析表（§2.2）：把 handleId / 转录路径 / driverSessionId 收敛到唯一 `SessionKey`。
 * 只做全等查找（规范化后 Map.get），严禁任何子串兜底匹配。
 */
import type { SessionKey } from "../../../../shared/session.js";

/** Map 键：engine 精确、id 精确（区分大小写）。 */
export function keyStringOf(key: SessionKey): string {
	return `${key.engine}:${key.id}`;
}

function stripTrailingSlashes(value: string): string {
	let out = value;
	while (out.length > 1 && out.endsWith("/")) {
		// 保留 Windows 盘符根 "C:/"
		if (/^[a-zA-Z]:\/$/.test(out)) break;
		out = out.slice(0, -1);
	}
	return out;
}

/**
 * 别名规范化：去首尾空白、反斜杠转正斜杠、去尾斜杠；
 * 含路径分隔符或盘符的形态（大小写不敏感的文件系统路径）整体小写，普通 id 保持原大小写。
 */
export function normalizeAlias(value: string): string {
	const trimmed = value.trim().replace(/\\/g, "/");
	const stripped = stripTrailingSlashes(trimmed);
	if (stripped.indexOf("/") !== -1 || /^[a-zA-Z]:($|\/)/.test(stripped)) {
		return stripped.toLowerCase();
	}
	return stripped;
}

interface AliasBinding {
	keyString: string;
}

export class AliasIndex {
	private readonly byKey = new Map<string, SessionKey>();
	private readonly byAlias = new Map<string, AliasBinding>();
	private readonly aliasesByKey = new Map<string, Set<string>>();

	/** 注册 key 本体与其全部别名；同一 alias 绑到不同 key 时按最新注册覆盖。 */
	register(key: SessionKey, aliases: readonly (string | undefined)[] = []): void {
		const ks = keyStringOf(key);
		this.byKey.set(ks, { engine: key.engine, id: key.id });
		const owned = this.aliasesByKey.get(ks) ?? new Set<string>();
		this.aliasesByKey.set(ks, owned);

		const all = [key.id, ...aliases];
		for (const raw of all) {
			if (raw === undefined) continue;
			const norm = normalizeAlias(raw);
			if (!norm) continue;
			const prev = this.byAlias.get(norm);
			if (prev && prev.keyString !== ks) {
				this.aliasesByKey.get(prev.keyString)?.delete(norm);
			}
			this.byAlias.set(norm, { keyString: ks });
			owned.add(norm);
		}
	}

	resolve(ref: { key?: SessionKey; alias?: string }): SessionKey | undefined {
		if (ref.key) {
			const direct = this.byKey.get(keyStringOf(ref.key));
			if (direct) return { ...direct };
			const aliasHit =
				(ref.alias !== undefined ? this.byAlias.get(normalizeAlias(ref.alias)) : undefined) ??
				this.byAlias.get(normalizeAlias(ref.key.id));
			if (aliasHit) {
				const canonical = this.byKey.get(aliasHit.keyString);
				if (canonical && canonical.engine === ref.key.engine) return { ...canonical };
			}
			// 首次见到的合法 key 不拒绝，原样返回
			return ref.key;
		}
		if (ref.alias !== undefined) {
			const hit = this.byAlias.get(normalizeAlias(ref.alias));
			const canonical = hit ? this.byKey.get(hit.keyString) : undefined;
			return canonical ? { ...canonical } : undefined;
		}
		return undefined;
	}

	/** 清理该 key 的 canonical 登记与其拥有的别名（已被其它 key 覆盖的别名不动）。 */
	unregisterKey(key: SessionKey): void {
		const ks = keyStringOf(key);
		this.byKey.delete(ks);
		const owned = this.aliasesByKey.get(ks);
		if (!owned) return;
		for (const norm of owned) {
			if (this.byAlias.get(norm)?.keyString === ks) {
				this.byAlias.delete(norm);
			}
		}
		this.aliasesByKey.delete(ks);
	}
}
