/**
 * `/subagent` 参数解析（外部引擎会话里唯一的派发入口，issue #1079）。
 *
 * 以前这条命令只认 `/subagent[:type] <提示词>`，模型只能落到 `currentModel` ——
 * 也就是「同一引擎的同一个模型」。于是「agy 会话 → keel 侧模型」两侧都到不了：
 * `conversation` 不进内部 MCP，`/subagent` 又换不了模型。现在补上显式的
 * `--model` / `--template` / `--persist`，并把**同引擎**这件事写进命令描述。
 *
 * 解析是纯函数：坏参数给出可行动的用法提示，而不是静默忽略。
 */
export interface SubagentSlashInvocation {
	/** `/subagent:explore` 的类型（缺省 `general`）。 */
	type: string;
	prompt: string;
	/** 期望的子代理模型（`provider/id`）。只在当前引擎的模型目录里有效。 */
	model?: string;
	/** 子代理模板名（`subagent-templates.json`）。 */
	template?: string;
	/** 子代理会话是否留在历史里。 */
	persist: boolean;
}

export interface SubagentSlashParseError {
	error: string;
}

const USAGE_ZH =
	"用法: /subagent[:类型] [--model <provider/id>] [--template <模板名>] [--persist] <提示词>" +
	"（子代理跑在**同一引擎**上，--model 只能是本引擎模型目录里的模型）";
const USAGE_EN =
	"Usage: /subagent[:type] [--model <provider/id>] [--template <name>] [--persist] <prompt> " +
	"(the subagent runs on the SAME engine; --model must be a model from this engine's catalog)";

export function subagentSlashUsage(lang: "zh" | "en" = "zh"): string {
	return lang === "zh" ? USAGE_ZH : USAGE_EN;
}

export function parseSubagentSlash(
	name: string,
	args: string,
	lang: "zh" | "en" = "zh",
): SubagentSlashInvocation | SubagentSlashParseError {
	const type = name.startsWith("subagent:") ? name.slice("subagent:".length).trim() || "general" : "general";
	const tokens = args.split(/\s+/).filter(Boolean);
	let model: string | undefined;
	let template: string | undefined;
	let persist = false;

	// 只解析**开头**的旗标：第一个非旗标 token 之后全是提示词（`/subagent 解释 --flag 的含义`
	// 不能被当成未知旗标，而 `--modle x` 这种手误仍要报出来）。
	let index = 0;
	for (; index < tokens.length; index++) {
		const token = tokens[index];
		const inline = token.match(/^--(model|template)=(.*)$/);
		if (inline) {
			const key = inline[1] as "model" | "template";
			const value = inline[2].trim();
			if (!value) return { error: subagentSlashUsage(lang) };
			if (key === "model") model = value;
			else template = value;
			continue;
		}
		if (token === "--model" || token === "--template") {
			const value = (tokens[index + 1] ?? "").trim();
			if (!value) return { error: subagentSlashUsage(lang) };
			if (token === "--model") model = value;
			else template = value;
			index += 1;
			continue;
		}
		if (token === "--persist") {
			persist = true;
			continue;
		}
		if (token.startsWith("--")) return { error: subagentSlashUsage(lang) };
		break;
	}

	const prompt = tokens.slice(index).join(" ").trim();
	if (!prompt) return { error: subagentSlashUsage(lang) };
	return { type, prompt, ...(model ? { model } : {}), ...(template ? { template } : {}), persist };
}
