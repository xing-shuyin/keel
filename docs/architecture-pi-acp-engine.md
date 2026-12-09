# 独立引擎 `pi-acp`（真 pi CLI，走 ACP）

> **定位**：与内置 `pi` 引擎（宿主内 SDK）**并列**的独立引擎，`id: "pi-acp"`。
> 它跑的是**真的 `pi` 可执行文件**，经第三方适配器 [`pi-acp`](https://www.npmjs.com/package/pi-acp) 桥成 ACP；
> 两套引擎各有自己的服务实例、会话、工具面与运行态，**互不影响**。
> 相关：[`architecture-plugins.md`](architecture-plugins.md#mcp-工具桥servermcp-bridgets)（MCP 工具桥）· [`architecture-runtime.md`](architecture-runtime.md)（运行态与投递）· [`env-vars.md`](env-vars.md)

## 它是什么 / 不是什么

- **是**：引擎切换里的 **Pi ACP**，和内置 **Pi** 并列的一个**界面对话引擎** —— 会话就是聊天界面里的普通对话
  （消息流 / 思考流 / 工具卡 / 审批），和 Claude ACP 完全同一套界面与帧通道（`message_delta` / `snapshot`）。
- **不是**：终端 / 原生 CLI 面板。它**不在**「原生 CLI」预设里（`ENGINE_CATALOG["pi-acp"].cliCommand = null`，
  `server/native-cli-routes.ts` 只列 `cliCommand` 非空的引擎），也不碰终端 PTY。
- 「原生 pi 环境」指的是**配置与环境**同源：同一份 `<agentDir>/auth.json` / `models.json` / `mcp.json`
  （`PI_CODING_AGENT_DIR` 对齐宿主 agentDir），不是「让你在终端里敲 pi」。

## 运行链

```
Web UI ──ws──> UniversalAgentService(engine: "pi-acp")
                     │ driverFactory
                     ▼
                PiAcpDriver  ──stdio ACP JSON-RPC──>  pi-acp (npm, bin: pi-acp)
                                                          │  spawn: pi --mode rpc --no-themes [--session <file>]
                                                          ▼
                                                     真 pi CLI（自己的 auth / models / mcp.json / sessions）
```

- 驱动：`server/universal/drivers/pi-acp-driver.ts`（继承 `AcpAgentDriver`，与 `claude` / `codex` / `opencode` / `dsh` 同一条 ACP 通道）。
- 服务实例与注册：`server/index.ts` 的 `piAcpServiceInstance` / `engineHolders()` / `ensureEngine("pi-acp")`。
- 目录条目：`packages/keel/src/engine-catalog.ts`（`acpPackageName: "pi-acp"`，`cliCommand: null` —— 它不是一个给用户直接开的原生 CLI，`pi` 自己已经在列表里）。

## 与内置 `pi` 引擎的区别（别再混为一谈）

|          | `pi`（主引擎）                                                                                              | `pi-acp`（本引擎）                                                              |
| -------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 跑在哪   | 宿主进程内，SDK `createAgentSessionServices`                                                                | 独立子进程：`pi --mode rpc`                                                     |
| 工具面   | 宿主注册的内核工具 + 插件 + MCP 桥工具（含宿主内部 MCP）；`codemode` / `tool_search` 由宿主装配 pi 内置扩展 | pi CLI 自己的工具与扩展（含 pi 的 `mcp` 扩展）；**宿主内部 MCP 不可用**（见下） |
| 会话存储 | keel 转录（`<agentDir>/sessions` 等，按放置单源）                                                           | pi 自己的 session 文件 + `universal-sessions/pi-acp/` 索引                      |
| MCP      | 宿主 MCP 桥（`server/mcp-bridge.ts`）连接                                                                   | **pi 内置 MCP 扩展**读 `mcp.json` 自己连                                        |
| 模型表   | SDK `ModelRuntime`                                                                                          | `pi --list-models`（`<provider>/<model>`）                                      |

## MCP：靠 pi 自己的 `mcp.json`，不走 ACP

`pi-acp` **不实现** ACP 的 `mcpServers`（`initialize` 里 `agentCapabilities.mcpCapabilities.http/sse` 都是 `false`，
参数只存不用）。因此本驱动：

- `capabilities.mcpTransport = "none"` —— 宿主不会给它注入内部 MCP 端口（`universal-session` 只对 `"http"` 注入）；
- `getMcpServers()` 覆写成 `[]` —— 不往 `session/new` 塞一份「看起来生效、其实被丢掉」的服务器列表；
- 启动适配器时设 `PI_CODING_AGENT_DIR = 宿主 agentDir`（`PiAcpDriver.buildEnv()`），保证 pi 读的是**同一份**
  `<agentDir>/mcp.json`、凭据与模型表；项目级 `<cwd>/.pi/mcp.json` 照旧由 pi 自己合并。

结果：界面「设置 → MCP 服务器」里配的服务器，在这个引擎里由 pi 连接、按 pi 的 `exposure`
（默认 `codemode`，需要 pi 的 `codemode` 扩展在场）暴露 —— 这就是「纯 pi 环境」的原样行为。

**已知边界**：宿主内部 MCP（`conversation` / `schedule` / `present_files` / `browser_*` 等）在这个引擎里不可用。
`pi-acp` 不收 `mcpServers`，而把宿主端口写进用户仓库的 `.pi/mcp.json` 会污染工作区（且 token 是每会话一份），
所以这一版**明确不做**：该引擎的能力面就是 pi CLI 自己的能力面。

## 已知噪声：pi 的启动信息块

`pi-acp` 在 `session/new` 后会把一段「启动信息」（pi 版本 / 技能列表 / 扩展）当作 `agent_message_chunk`
发出去，而宿主是「第一条消息时开会话」，所以它会落在**第一轮的 assistant 正文前面**（不是我们的帧，也不是模型输出）。
关掉的办法是 pi 自己的设置：`<agentDir>/settings.json` 里 `"quietStartup": true`（或项目 `.pi/settings.json`）。
驱动不代写用户设置文件，所以默认保留。

## 能力位（由驱动声明，缺省都来自适配器广告）

- `supportsModelSwitch`：`session/set_model`（适配器实现为 `unstable_setSessionModel`）。
- `supportsThinkingLevels`：`session/set_mode`，档位 = pi 的思考档位 `minimal|low|medium|high|xhigh|max`（**没有 `off`**）。
- `supportsTreeFork` / `supportsHistoryEdit`：`false`（`initialize` 只广告 `sessionCapabilities: {list, delete}`）。
- `supportsAskUser` / `nativeAskUser` / `supportsSubagents`：`false`（适配器不实现 `session/request_permission` 与 elicitation，也没有子会话）。
- `steer`：沿用 ACP 基类的唯一判据（`initialize._meta.steering.supported`），适配器没广告就是 `false`。

**模型与档位的落点**：ACP 连接是**每轮一份**（`sendPrompt` 收尾就 `stop`），所以 `setModel()` / `setThinkingLevel()`
只记意图，真正发 RPC 在下一轮的 `configureSession()` 里（与 `opencode-acp-driver.ts` 同一口径）。

## 新增/维护这个引擎要碰的注册面

| 位置                                                                              | 作用                                                                                             |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `packages/keel/src/engine-catalog.ts`                                             | 引擎目录（`EngineId` 由它派生，新增条目会让类型层把漏改的地方顶出来）                            |
| `server/index.ts`                                                                 | 服务实例、`engineHolders()`、`ensureEngine()`、`--engine` / `switch_engine` 白名单、`allEngines` |
| `server/engine-probe.ts`                                                          | 安装/版本探测（适配器 + 它背后的 `pi` 两个都齐才算可用）                                         |
| `server/client-state.ts`                                                          | 客户端引擎 / 默认引擎白名单                                                                      |
| `server/unified-sessions-bootstrap.ts`                                            | 统一会话索引纳入 `universal-sessions/pi-acp`                                                     |
| `web/src/components/EnginePicker.tsx` + `web/src/i18n/messages/core/{zh,en}.json` | 引擎选择器与文案（`npm run i18n:sync` 同步 12 个语言包）                                         |

## 守卫

- `tests/unit/pi-acp-driver.test.ts`：形态声明（`mcpTransport: "none"`、无 fork/历史编辑、档位集合）、
  `session/new` 不带 `mcpServers`、`PI_CODING_AGENT_DIR` 透传、模型/档位在下一轮 `configureSession` 落到
  `session/set_model` / `session/set_mode`、`pi --list-models` 解析、探测不谎报。
- `tests/unit/engine-cli.test.ts`：从 npm 装的引擎清单（`pi-acp` 在其中）。
- `tests/unit/env-registry.test.ts`：`PI_ACP_PI_COMMAND` 已登记（见 [`env-vars.md`](env-vars.md)）。
