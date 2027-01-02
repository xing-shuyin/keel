# 项目大纲

> 按功能定位代码：每个功能只有一个"从这里进去"的入口。**本文 §2 与 [`AGENTS.md`](../AGENTS.md) 的单源表是同一份事实**：单源文件被移动/改名/删除时，在同一个提交里更新这两处——漂移由根目录 `docs-drift.test.ts` 守卫（死链/不存在的单源路径直接红）。设计原则见 [design-philosophy.md](./design-philosophy.md)。

## 1. 顶层分区

| 目录                                                                                      | 角色                                                                                                                              |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `server/`                                                                                 | 运行时 + HTTP/WS 服务：协议、会话、快照、回合、工具、终端、插件、设备中心                                                         |
| `web/src/`                                                                                | 浏览器端 React 应用（`app/` 壳层、`state/` 状态机、`features/` 功能、`components/` UI、`styles/` 样式）                           |
| `desktop/`                                                                                | Electron 桌面壳（窗口、更新、系统集成、内置浏览器主进程）                                                                         |
| `mobile/`                                                                                 | 移动端壳与原生能力                                                                                                                |
| `browser/`                                                                                | 内置浏览器的运行时与渲染层（vault、customize 等）                                                                                 |
| `shared/`                                                                                 | 跨端共享的协议类型、纯函数与常量（协议按域拆在 `protocol-*.ts`，统一出口 `protocol.ts`；提示词模板纯函数在 `prompt-template.ts`） |
| `keel-engine/`                                                                            | 独立 keel 引擎的目标形态（`keel-engine/src/`；原设计稿已随归档删除）                                                              |
| `durable/`                                                                                | durable 引擎实现                                                                                                                  |
| `plugins/` · `plugin-sdk/` · `plugin-registry/` · `extensions/`                           | 插件体系：内置插件、SDK、注册表、扩展                                                                                             |
| `pipelines/`                                                                              | 出包/发布流水线                                                                                                                   |
| `scripts/` · `bin/`                                                                       | 开发脚本与 CLI 入口（`bin/keel.mjs` 是服务生命周期单源）                                                                          |
| `tests/`                                                                                  | 旧测试目录（只剩 `unit/compaction-breaker-and-pdf.test.ts`）；新测试就近放在被测模块旁 `<module>.test.ts`                         |
| `docs/`                                                                                   | 活文档 5 份（[索引](./README.md)）+ `archive/` 归档 4 篇（冻结）                                                                  |
| `design/`（当前不存在）                                                                   | 设计稿目录：新功能要写设计稿就新建它，不写就直接进代码 + 在本目录留结论                                                           |
| `themes/` · `locales/` · `assets/` · `artifacts/` · `native/` · `launcher/` · `release*/` | 主题、语言包、素材、原生件、启动器、发布产物                                                                                      |
| `tests-archive/`                                                                          | 旧全量套件（1569 个文件，**冻结**：不在 CI、不参与 typecheck；`test:integration` / `test:e2e` 仍指向它）                          |

## 2. 按功能找代码（单源）

| 功能                                         | 入口                                                                                                                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI / 服务生命周期 / 自升级                  | `bin/keel.mjs`                                                                                                                                                                |
| 协议类型（HTTP/WS 消息）                     | `shared/protocol.ts`（统一出口；按域拆在 `protocol-*.ts`，已从 server 上收）                                                                                                  |
| 快照/出帧/多对话并发                         | `server/core/runtime/domains/snapshots/channel.ts`                                                                                                                            |
| 会话退役 / 喂轮                              | `server/core/runtime/session-turns.ts`、`domains/turns/gate.ts`                                                                                                               |
| 每轮事实                                     | `server/core/runtime/domains/turns/turn-context.ts`、`contracts/turn-context.ts`                                                                                              |
| 路径边界 / 投影 / 转录所有权                 | `server/core/runtime/path-boundary.ts`                                                                                                                                        |
| 转录打开预检（修复/悬空工具/健康索引）       | `server/core/runtime/transcript-prepare.ts`★（`transcript-scan.ts` 单遍扫描、`transcript-health-store.ts` 跨进程签名索引）                                                    |
| 安全边界（口令/Cookie/Origin）               | `server/auth-throttle.ts`                                                                                                                                                     |
| 工作区命令队列                               | `server/workspace-queue.ts`                                                                                                                                                   |
| 终端 PTY / 原生 CLI / bash 接管              | `server/terminals.ts`、`server/core/runtime/app/terminal-bash-wiring.ts`                                                                                                      |
| 子代理 / 工作树 / 过户                       | `server/core/runtime/app/subagent-settlement.ts`                                                                                                                              |
| 通用对话投递 / 渠道会话所有权                | `server/core/runtime/conversation-delivery.ts`（过程/交互/结果信封；`plugin:*` 禁止过户）                                                                                     |
| 多端共享会话 / 输入控制权租约                | `server/core/runtime/app/shared-conversation.ts`、`server/universal/shared-seat-view.ts`                                                                                      |
| 工具开关 / 工具提示词                        | `server/core/runtime/domains/tools/`（`gating.ts` / `loadout.ts` / `presets.ts`）                                                                                             |
| 上下文预算                                   | `server/soft-cap.ts`                                                                                                                                                          |
| 前端 HTTP                                    | `web/src/api-client.ts`                                                                                                                                                       |
| 前端状态机                                   | `web/src/state/chat/`（reducer、connection、navigation-ops）                                                                                                                  |
| 消息列表 / 虚拟窗口                          | `web/src/components/MessageList.tsx`、`web/src/features/messages/list/use-lazy-window.ts`                                                                                     |
| 终端 UI                                      | `web/src/components/TerminalPanel.tsx`、`TermXterm.tsx`                                                                                                                       |
| 侧栏排序                                     | `web/src/conversation-order.ts`                                                                                                                                               |
| 会话行（一条会话一行）                       | `server/session-index.ts`（目录单源）、`server/session-frame.ts`（唯一出帧）、`shared/session.ts`                                                                             |
| Pi sessionDir 目录解析（#1307）              | `server/core/runtime/pi-session-dir.ts`★（env > 项目 .pi/settings.json > 全局 settings.json；写/列/找/删/resume 共用）                                                        |
| 跨引擎会话目录                               | `server/session-directory.ts`（无落盘索引；冷启动直读引擎存储 + `SessionFrameView` 帧聚合）                                                                                   |
| 会话驻留 / 租约 / 自动淘汰                   | `server/residency.ts`、`server/universal/resident-eviction.ts`（通用席位巡检）、`server/core/runtime/app/resident-eviction.ts`（pi 席位巡检）                                 |
| 会话树导航（/tree）                          | `server/core/runtime/domains/sessions/tree.ts`（域）、`session-tree-model.ts`（纯模型）、`leaf.ts`（叶指针复位）、`web/src/features/session-tree/`（面板 + store）            |
| 子代理血缘（父子边）                         | `server/lineage.ts`                                                                                                                                                           |
| 插件回收站表面（与 wire 齐平）               | `server/plugin-session-trash-ops.ts`★（跨运行时聚合）、`server/core/runtime/contracts/session-trash.ts`（端口）、`server/core/runtime/app/dispatch-handlers.ts`（运行时实现） |
| 一轮活动摘要（已工作 N 秒 / 改动文件 +N −N） | `web/src/turn-activity.ts`★（纯逻辑）、`web/src/components/MessageList.tsx`（收成一行 + 文件清单）                                                                            |
| 对话分析（分步时间线 / 工具耗时 / 指标曲线） | `web/src/conversation-analysis.ts`★（纯逻辑）、`web/src/turn-latency.ts`（首字延迟实测）、`web/src/components/AnalysisPanel.tsx`（面板）                                      |
| i18n                                         | `web/src/i18n/catalog.ts`                                                                                                                                                     |
| 真机测试组件（真服务 / 真浏览器）            | `server/testing/real-env/index.ts`（单源；详见 [§5.1](#51-真机测试组件servertestingreal-env)）                                                                                |

## 3. 目标结构与迁移阶段

```
（目标，参照 keel）
  apps/
    server/  web/  desktop/  mobile/
  packages/
    protocol/      # 协议类型 + 纯函数，server/web 都只依赖它
    runtime-core/  # 引擎/运行时内核（成熟后从 server 抽出）
```

| 阶段    | 内容                                                                                                             | 状态                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 0 | 依赖边界守卫测试（web 不得 import server，只减不增的白名单）                                                     | 已完成：根目录 `dependency-boundaries.test.ts`——web→server 白名单 4 个；server↛web；desktop↛web/server；browser/plugin-sdk/extensions↛server/web；modules 只能 type-only 引用组合根                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Phase 1 | 协议与纯函数上收 `shared/`（`protocol.ts`、text-quote、tool-args、审批默认规则、附件卡片契约、canvas 消息判定…） | 已完成：协议簇、文本工具、审批默认规则、设备中心桌面契约、工具开关/预设、设备中心 Bot/群组协议类型、提示词模板纯函数等已迁 `shared/`，web→server 模块引用清零（`dependency-boundaries.test.ts` 白名单为空）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Phase 2 | `server/index.ts` 拆成组合根 + `modules/<feature>/{service,routes,index}.ts`                                     | 已完成：已抽出 `server/modules/web-static/`、`kernel-boot/`、`request-auth/`、`catalog-sync/`、`http-origin/`、`shutdown/`、`client-push/`、`owner-routing/`、`engine-pool/`、`pi-engine/`、`ws-gateway/`（含 `upgrade.ts` / `hello.ts` / `connection.ts` / `local-commands.ts` / `forward.ts`）、`engine-hooks/`、`http-auth-gate/`、`http-auth-routes/`、`http-assets/`、`http-plugins/`、`http-files/`、`engine-registry/`、`background-boot/`、`plugin-client-ports/`、`plugin-consent/`，`index.ts` 收窄为纯组合根；`universal-session.ts` 与 `device-center/hub.ts`（已拆出 `hub-auth-routes.ts` / `hub-bot-routes.ts` / `hub-blackboard-routes.ts` / `hub-webhook-routes.ts` / `hub-task-routes.ts` / `hub-integration-routes.ts` / `hub-conversation-routes.ts` / `hub-device-routes.ts`）持续按域分层 |
| Phase 3 | workspace 化 `apps/` + `packages/`（可选，Phase 0-2 完成后）                                                     | 未开始                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## 4. 重构前的量化底账

- `server/`：1046 个 TS 文件、约 11.3 万行，371 个文件平铺在根目录。
- `web/src/`：597 个文件，237 个平铺在根目录，179 个在 `components/`。
- 60 个 `web/src` 文件直接 import `server/`。
- 巨型单文件（按行数）：`server/device-center/hub.ts`（3528）、`server/universal/universal-session.ts`（3000）。`shared/protocol.ts` 已按域拆分（出口仍单源）。
- 插件宿主（Phase 4 收口）：入口 `server/plugins.ts`（16 行，只做装配与再导出）→ `server/plugins/` 下 20 个单一职责模块：`contracts.ts`（34 行：共享原语、常量与单向再导出）、`host-contract.ts`（319 行：PluginHost 宿主端口与注册面类型）、`host-fs-contract.ts`（29 行：`host.fs` 文件系统门面类型）、`loaded-plugin.ts`（52 行：已加载插件运行态记录）、`effect-stack.ts`（63 行：激活副作用栈）、`events.ts`（326 行：事件分发、登记与 UI 运行时）、`session-tools.ts`（28 行：插件工具同步进会话）、`plugin-diagnostics.ts`（53 行：诊断与日志）、`lifecycle.ts`（273 行：激活/反激活）、`manager-delivery.ts`（53 行：投递账本三元组与统计）、`manager-state.ts`（231 行：共享运行态、工作区上下文与服务注册表）、`http-serving.ts`（136 行：HTTP 请求派发与设置落盘）、`manager-host.ts`（187 行：PluginManagerHost 装配面与标量适配器）、`messaging.ts`（162 行：发送者登记、消息/日志下行与广播去重）、`manager.ts`（336 行：PluginManager 门面/组合根）、`host-assembly.ts`（151 行：activatePlugin 编排并再导出契约）、`activation-host.ts`（219 行：PluginActivationHost 契约、PluginHost 组装与失效守卫）、`activation-preflight.ts`（211 行：manifest/API/requires/engines 预检）、`activation-workspace.ts`（116 行：工作区文件授权边界）、`builtin-sync.ts`（98 行：随包插件同步）。实测：入口 16、最大模块 `manager.ts`/`host-contract.ts` 336、总计 3093 行；行数棘轮与分层守卫在 `server/plugins/plugin-split.test.ts`（入口 ≤16、单模块 ≤336、总计 ≤3101、模块数 ≥19，只降不升）。
- `server/universal/` 的分层（Phase 2 已完成）：`server/universal/composition.ts`（677 行，组合根：`composeUniversalSession` 服务装配（含子代理运行态接线）+ `bootstrapUniversalSession` 启动初始化，依赖运行态一律经 host 回读）、`turn-plan.ts`（单轮开场/入站副作用判定纯函数）、`turn-sink.ts`（回合事件 sink）、`turn-send.ts`（发送段 + 工具桥/MCP 注册）、`turn-slash.ts`（斜杠命令段）、`turn-run.ts`（单轮执行编排）、`subagent-runtime.ts`（子代理派发/驱动/停止/等待/交接/通知；位置参数解包点仍只有 `subagentSpawnSpecOf`）、`sandbox-ops.ts`（受管沙盒操作：创建/重置/转永久/导出/差异/写回源项目/销毁，端口 `SandboxOpsHost`）、`page-call-bridge.ts`（页面/手机请求的挂起表，端口 `PageCallBridgeHost`）、`plan-ops.ts`（计划清单增删改与出帧取舍，端口 `PlanOpsHost`）、`tool-introspection.ts`（工具详情/提示词/压缩消息回放，端口 `ToolIntrospectionHost`）、`session-tool-bridge.ts`（工具桥接候选、磁盘技能目录与内部 MCP 工具装配，端口 `SessionToolBridgeHost`）、`preset-ops.ts`（设置预设增删改与分享端口，端口 `PresetOpsHost`）、`snapshot-projection.ts`（`UiState` 快照状态投影，端口 `SnapshotProjectionHost`）、`workspace-ops.ts`（工作区切换/根目录/工作树移除，端口 `WorkspaceOpsHost`）、`market-ops.ts`（MCP/Skill 市场拉取，端口 `MarketOpsHost`）、`session-resources.ts`（斜杠模型列表/技能发现与资源重载，端口 `SessionResourcesHost`）、`model-ops.ts`（模型列表/切换/思考档位/默认模型，端口 `ModelOpsHost`）、`settings-bridge.ts`（设置投影为 `settings_state` 帧与补丁提交，端口 `SettingsBridgeHost`）、`compaction-ops.ts`（压缩生命周期：开始/摘要流入/收尾，端口 `CompactionOpsHost`）、`turn-finalize.ts`（回合收尾：撤回合、结算子代理与用量、关孤儿工具调用、落盘接续，端口 `TurnFinalizeHost`）、`conversation-meta.ts`（重命名/置顶/草稿保存，端口 `ConversationMetaHost`）、`conversation-removal.ts`（删除/收尾对话与项目会话，端口 `ConversationRemovalHost`）、`conversation-branching.ts`（回滚/持久化/分叉/编辑重发，端口 `ConversationBranchingHost`）、`session-list.ts`（左栏会话摘要帧、历史行分页记账与左栏搜索，端口 `SessionListHost`）、`acp-subagent-runtime.ts`（ACP 运行态）、`approval-queue.ts`（工具审批队列：待批表/超时/决议/快照投影，端口 `ApprovalQueueHost`）、`model-registry.ts`（模型目录与上下文窗口解析）、`turn-stats.ts`（统计零值/上下文占用唯一写法/回合成本结算）、`scm-commit-message.ts`（提交信息生成）、`detach-grace.ts`（断开宽限）、`handoff.ts`（跨引擎交接）、`turn-steer.ts`（回合中注入）、`skill-install.ts`（技能文件安装/卸载）、`turn-messages.ts`（流式段收口）、`turn-checkpoint.ts`（回合检查点落盘）、`driver-base.ts`（驱动基类）。`prompt()` 只按 `planTurnOpen` 的结论执行（41 行），`server/universal/universal-session.ts` 只留对外入口（`DispatchSession` 转发 + 状态容器，构造函数 44 行）。

## 5. 测试体系（重构期）

- **`tests-archive/`**：旧全量套件（1569 个测试文件、约 4.95 万行）整体归档，**冻结**：默认不跑、不参与 typecheck、**CI 也不跑**（`.github/workflows/ci.yml` 只剩 `checks` + `unit` 两个 job，`unit` 就是 `npx vitest run` 跑本文件说的新体系）。要回归老套件只能本地手动：`npm run test:browser` / `test:integration` / `test:e2e`（对应配置指向归档路径）。
- **就近测试**：新测试跟被测模块走，`<module>.test.ts` 放在它旁边（参照 keel 的 `src/modules/chat/approval-policy.test.ts`）——**没有 tests/ 目录**。原则：**写一个新功能，就测这个新功能**；守卫测试只钉不变量，不铺全量快照。
- 种子：根目录 `dependency-boundaries.test.ts`（依赖方向守卫，Phase 0）、`ci-workflow.test.ts`（`.github/workflows/*.yml` 守卫：不许再指向归档套件 + 命令里写死的仓库路径必须在场 + `npm run <script>` 必须真存在）、`docs-drift.test.ts`（**文档与实现对不上就红**：活文档里的相对链接与反引号里的仓库路径必须真实存在、`AGENTS.md` 体积设上限、必须写明「文档与实现不一致时以代码为准并立即回写」）、`server/universal/universal-session.test.ts`（行数棘轮：`universal-session.ts` 物理行数只降不升，当前基线 3000；每拆出一块就下调到实测值，禁止上调）。
- 配置：`vitest.config.ts`（include `**/*.test.ts`，排除 `tests-archive/` 与嵌套 node_modules）· `vitest.setup.ts`（chrome.i18n 假实现）· `scripts/hide-windows.mjs`（Windows 子进程窗口预载）· `tsconfig.tests.json` 覆盖全仓测试，各应用 tsconfig 排除 `*.test.ts`。
- `npm test` 只跑新套件；`npm run test:all` 才会连归档套件一起跑。

### 5.1 真机测试组件（`server/testing/real-env/`）

**单源入口**：`server/testing/real-env/index.ts`。新写真机用例**只 import 这里**，不许再各自复制起服务 / 拉浏览器 / 找 Chrome / 折快照的代码。

两档，按「真到哪一层」选，别默认上浏览器：

| 档                | 真在哪                                                     | 入口                                                                                              | 前置            | 默认 `npm test`      | 适合钉什么                                                |
| ----------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------- | -------------------- | --------------------------------------------------------- |
| **A 档** 进程内   | 真 `UniversalAgentService` / `UniversalSession` + 可控驱动 | `startRealSeat()`                                                                                 | 无              | **跑**（秒级）       | 队列落点、提示文案、能力位作用域、回合收口时机、出帧投影  |
| **B 档** 真浏览器 | 真 `dist/server/index.js` 进程 + 真 Chrome + Mock LLM      | `startMockOpenAiLlm()` + `startIsolatedKeelServer()` + `launchRealBrowser()` / `openAuthedPage()` | `npm run build` | 跳过（`KEEL_E2E=1`） | 首屏渲染、按钮旅程、WS 断线重连、跨标签同步、真实审批弹窗 |

两档共用 `foldServerState()` / `noticeTexts()` / `waitUntil()`；门控与前置检查在 `env.ts`（`realBrowserEnabled()` / `realBrowserGateHint()`）。

#### 用法

A 档（服务端行为，最快的真机回归）：

```ts
import { startRealSeat } from "../testing/real-env/index.js";

const seat = await startRealSeat({ driverFactory: (cwd) => new HoldToolDriver(cwd) });
await seat.session.prompt("HOLD_TOOL 先跑一个长工具");
await seat.session.submitPrompt!({ text: "第二条消息", queue: false, clientId: "cli-2" });
expect(seat.state()!.queue.followUp).toEqual(["第二条消息"]); // 落跟随队列，不是插队队列
expect(seat.notices()).toContain("已加入排队，将在当前回复生成完成后自动发送");
await seat.dispose();
```

模板见 `server/universal/turn-delivery.real.test.ts`：驱动只 `extends MockAgentDriver`（想吐工具就吐、想挂着就挂着），其余全是真对象。

B 档（浏览器旅程）：

```ts
const mock = await startMockOpenAiLlm();
const server = await startIsolatedKeelServer({ mockBaseUrl: mock.baseUrl });
const { browser } = await launchRealBrowser();
const ctx = await newRealContext(browser);
const page = await openAuthedPage(ctx, server);
// …操作与断言…
await closeBrowserAndServer(browser, server);
await mock.close();
```

模板见 `server/core/conversation/testing/browser-conversation-flows.test.ts`（6 条：多标签同步 / 跨标签停止流 / 断网重连补帧 / 插队与排队顺序 / 工具执行期插话 / 真实审批）。用例外层用 `describe.runIf(realBrowserEnabled())` 包住。

#### 硬规矩（都是踩过的坑，违反就假绿或假红）

1. **B 档先 `npm run build`**：服务读 `dist/server/index.js`、页面读 `web/dist/index.html`，缺一个 `startIsolatedKeelServer` 直接抛 `REAL_ENV_MISSING_BUILD`。`dist/` 过期会让用例按**旧前端**变红（实测：改过 UI 没重构建，6 条红 3 条；构建后 6/6 绿）。
2. **用例里不许自己 `execSync("npm run build")`**：多 worker 并行时一个用例重写 `dist/`、另一个正在 `spawn dist/server/index.js`，出与被测逻辑无关的假红。
3. **端口动态拿**（`freeLocalPort()` 的 `listen(0)`），不写死槽位：写死时残留旧进程会「就绪」在旧构建上，跑出假绿。
4. **收尾杀进程树**：B 档按 浏览器 → 服务 → mock LLM 顺序（`closeBrowserAndServer`）；A 档 `seat.dispose()`。否则残留 server 占端口、临时目录删不掉。
5. **读状态只用 `foldServerState()`**：服务端只在会话首帧发整份 `snapshot`，之后全是 `snapshot_delta`；直接取 `frames.filter(f => f.type === "snapshot").at(-1)` 会一直读开局那份空状态（「队列是空的」就是这么来的）。
6. **缺 Chrome 直接抛**（`findChromeExecutable()`，可用 `KEEL_E2E_CHROME` 指定），不静默 `skip`——静默跳过会让真机门禁永远绿。
7. **依赖方向**：A 档用例放在 `server/` 下就**不能** import `web/src/*`（`dependency-boundaries.test.ts` 守卫）。前端那半（如乐观队列对账）写前端就近测试（`web/src/optimistic-queue.test.ts`），两侧各钉各的。

#### 命令

```bash
npx vitest run server/universal/turn-delivery.real.test.ts     # A 档：默认池，秒级
npm test                                                       # 全套（A 档在内）
npm run build && KEEL_E2E=1 npx vitest run server/core/conversation/testing/browser-conversation-flows.test.ts
npm run test:browser:local                                     # 同上的 npm 脚本（仍认历史名 KEEL_UI_E2E=1）
```

#### 统一现状

| 套件                                                                        | 档       | 状态                                                                                 |
| --------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------ |
| `server/universal/turn-delivery.real.test.ts`                               | A        | 用组件（#1268 回归模板）                                                             |
| `server/core/conversation/testing/browser-conversation-flows.test.ts`       | B        | 用组件；原 browser-e2e-harness / mock-openai-llm 已并入组件，旧路径删除              |
| `server/core/conversation/testing/browser-conversation-restart.test.ts`     | B        | 用组件；服务重启后重开上次对话（转录完好 + 健康索引落盘），`reuseRootDir` 同目录重启 |
| `tests-archive/e2e-pw/*`、`tests-archive/browser/*`、`tests-archive/unit/*` | B / 集成 | **不动**：归档区整体冻结，各自夹具留档。新用例一律用上面的组件，不要照抄归档写法     |

## 6. 发版策略（默认只发 npm）

推 `v*` tag 会同时触发 5 个工作流（npm / 桌面三平台 / 手机 arm64 运行时 / 浏览器扩展 / Release 说明），
一轮 60–90 分钟——而桌面安装包大部分时候根本没变。所以**日常就一条命令**：

```bash
npm run ship:npm                # patch：升版本 → 折叠 CHANGELOG → 提交 → 推 main → 触发 npm-release.yml 发布
npm run ship:npm -- minor       # 或 major / 显式 0.140.0
npm run ship:npm -- --dry-run   # 只看计划，不动文件
```

- **本机只做前四件事**（约 10 秒），**上传交给 GitHub OIDC**（`npm-release.yml`，约 10 分钟）：
  - 不推 tag ⇒ 桌面 / 手机 / 扩展 / Release 说明四条工作流一个都不动，`desktop-latest` 频道只在真发桌面版时滚动；
  - 不用任何 2FA（绑安全密钥 / Passkey 的账号根本没有六位验证码），也不会被 registry 暂存；
  - 本机不用传 139 MB —— npm 上传期间一个字都不打印，历史两次发布失败都是被当成卡死掐掉的（§6.1）。
- 跟进度 `gh run watch`；完成后 `npm view keel-agent version` 核对新版本。
- 要本机上传（老做法）：`npm run ship:npm -- --local-publish`（打包 5 s + 上传几分钟，**别按 Ctrl-C**，每 15 s 打一次心跳）。
- 其它开关：`--checks`（发前跑 typecheck + 全量单测）· `--rehearse`（演练：真构建真打包，但不提交/不推送/publish 只 dry-run，结束还原文件）· `--native`（连 ffmpeg / codec / device-p2p 一起重建）· `--skip-build` · `--tag`（顺手推 tag，触发桌面等 4 条工作流）· `--no-push`（配 `--local-publish` 用）。
- 开头会算一遍「桌面壳相对上次桌面发布变了没」（复用 `scripts/check-desktop-changed.mjs`）：没变就直说「只发 npm 就够」。
- 实现拆成三块：`scripts/ship-npm.mjs`（编排）· `scripts/lib/release-version.mjs`（版本号 / 版本行 / CHANGELOG 折叠，纯函数）· `scripts/lib/npm-fast-pack.mjs`（自算文件清单 + 单次 tar，5 s 打完 139 MB，清单与 `npm pack` 实测 2116/2116 一致，结果仍由 `inspectNpmTarball` 校验）。

| 阶段      | 推 tag 的 CI 链路            | `npm run ship:npm`（默认） | `--local-publish`           |
| --------- | ---------------------------- | -------------------------- | --------------------------- |
| 触发      | 5 个工作流排队               | 本机 10 s + 1 条工作流     | 本机                        |
| 构建      | 每个工作流各装一次依赖再构建 | CI 里跑                    | `npm run build` 约 6 s      |
| 打包      | npm pack 16 s + 归一化 ~10 s | CI 里跑                    | fast-pack 约 5 s            |
| 上传      | CI                           | GitHub 的机器传（快）      | 本机 139 MB（几分钟，别断） |
| 桌面/手机 | detect + 可能 30–45 分钟     | 不跑                       | 不跑                        |
| 端到端    | 60–90 分钟                   | **约 10 分钟，本机 10 秒** | 约 1–5 分钟（看上行带宽）   |

真要在本地出桌面/手机包：`npm run release:local`（`--skip-desktop` / `--skip-mobile` 可挑）；要整条 CI 链路：`npm run ship:npm -- --tag` 或直接推 `v*` tag。

**补打 tag 出桌面包（npm 已经先手动发过）**：直接 `git tag vX.Y.Z && git push origin vX.Y.Z` 就行。`npm-release.yml` 在 `Verify version to publish` 里查一遍 `npm view keel-agent@<版本>`，已在库就把构建/打包/发布三步整体跳过（`skip_publish=true`），不会因为「版本已存在」把 tag 这一轮跑红；半途失败的发布重跑同理。桌面包那 4 条工作流照常跑。

**手机 APK 补一份**（tag 那轮红了，例如上游依赖被挪走）：`gh workflow run mobile-release.yml --ref main -f tag=vX.Y.Z`——`tag` 输入会核对 `package.json` 版本并把 APK 挂到那个 Release 上；留空只构建不上传。

### 6.1 npm 的 2FA 与「暂存发布」（别去找六位验证码）

- **六位验证码只在账号绑了验证器 App（TOTP）时才有。** 绑的是**安全密钥 / Passkey** 的账号**没有码**——npm 也不发邮件码；
  本机 `~/.npmrc` 里的 token 发布时不会弹 2FA 输入框，所以「找不到 6 位码」是正常的。
- 没有码的时候，registry 会把这次发布**放进暂存区**（staged，历史实测十几分钟后才落库，重试会 409）。批准入口：
  `npm stage list` → `npm stage approve <stage-id>`（按提示碰一下安全密钥），或 **npmjs.com → 账号设置 → Staged Packages 标签页**。
- **彻底免掉 2FA / 暂存等待**：走 GitHub OIDC 可信发布（仓库已配好 `.github/workflows/npm-release.yml`）：

  ```bash
  git push origin main                      # 版本号已提交的话
  gh workflow run npm-release.yml --ref main   # tag 留空 = 用当前分支 package.json 的版本
  ```

  只跑 npm 这一条工作流，**不推 tag ⇒ 桌面/手机/扩展/Release 说明一个都不动**；约 10 分钟，不碰 2FA、不会被暂存。
  （推 `v*` tag 会同时触发另外 4 条工作流，那是「要出桌面/手机包」时才走的路。）
