<!-- prettier-ignore-start -->
# AGENTS.md — keel 关键功能 → 单源

> **本文件是热层，只做路由**：改什么、去哪读。原则与不变量在 [`docs/design-philosophy.md`](docs/design-philosophy.md)，代码地图/单源表在 [`docs/project-outline.md`](docs/project-outline.md)（§2），组件清单在 [`docs/common-components.md`](docs/common-components.md)，环境变量在 [`docs/env-vars.md`](docs/env-vars.md)，插件/设备中心/群组编排的细则是 `docs/archive/` 那 4 篇（冻结只读）。别再往这里堆段落——**体积上限与死链由根目录 `docs-drift.test.ts` 守卫**。要写设计稿就新建 `design/` 目录（当前不存在）。改完在 pi 里 `/reload`。
>
> **文档和实现对不上时：以代码为准，并且在同一个提交里把文档改对**（发现即改，绝不留到"下次"）。改了单源文件位置/名字、退役或新增环境变量、新增可复用组件、删了归档文档——同一个提交里同步 `AGENTS.md` + `docs/project-outline.md`（+ `env-vars.md` / `common-components.md`），死链直接删掉而不是留悬空指针。

## 0. 是什么

pi 编码智能体（`@earendil-works/pi-coding-agent` SDK）的 Web 聊天界面：浏览器对话、文件树、附件、内置终端、模型管理、插件市场、设备中心/群组、画布工作流、桌面壳。
技术栈：Node（>= 22.19.0）+ Express + `ws` · React 19 + Vite · xterm.js + node-pty · 单文件 `web/src/styles.css`。版本号在 `package.json` 与 `package-lock.json` 两处同步。

## 1. 关键功能 → 单源 → 文档

> 每行只留**一个入口**（★ = 该能力的唯一单源）；其余实现文件从单源的 import 关系追，或查 [`docs/project-outline.md`](docs/project-outline.md) §2；细则文档的主题与阅读路线在 [`docs/README.md`](docs/README.md)。

| 功能 | 单源 |
| --- | --- |
| **CLI 短命令 / 服务生命周期 / 自升级** | `bin/keel.mjs`★ |
| 快照驱动 / 出帧闸 / 协议单源 / 多对话并发 | `server/core/runtime/domains/snapshots/channel.ts`★（`server/snapshot-channel.ts` 只是 re-export） |
| 侧栏排序 / 置顶 / 行归属与身份 | `web/src/conversation-order.ts`★ |
| **会话行 / 驻留 / 血缘**（一条会话一行） | `server/session-index.ts`★ · `server/residency.ts` · `server/lineage.ts` · `server/session-frame.ts` |
| **Pi 会话目录（`sessionDir` 读写一致）** | `server/core/runtime/pi-session-dir.ts`★ |
| **会话树导航（/tree）** | `server/core/runtime/domains/sessions/tree.ts`★ · `session-tree-model.ts` · `leaf.ts` |
| 转录打开预检（修复 / 悬空工具调用 / 跨进程健康索引） | `server/core/runtime/transcript-prepare.ts`★ · `transcript-scan.ts` · `transcript-health-store.ts` |
| 安全边界（loopback/Origin/Cookie/appUrl/口令） | `server/auth-throttle.ts`★ |
| 单源判定（路径/回包/投影/错误/转录所有权） | `server/core/runtime/path-boundary.ts`★ |
| 前端 HTTP 请求（URL + 口令 + 失败回执） | `web/src/api-client.ts`★ |
| 输入框附件 token（原子替代 / 双向同步删除） | `web/src/composer-tokens.ts`★ |
| 安静模式（只显示每轮最终回复 / 零痕迹） | `web/src/quiet-fold.ts`★ |
| 随手问 / 选中文字解释 | `server/quick-ask.ts` |
| 系统提示词组装 / 设置保存回执 | `server/prompt-composer.ts`★ |
| **mermaid 图表** | `web/src/mermaid-render.ts`★ |
| **ACP 引擎层 / 适配器安装 / 原生子会话** | `server/universal/acp/`★ |
| 工具开关 / 工具提示词 / 内置工具覆盖 | `server/core/runtime/domains/tools/`★（`gating.ts` / `loadout.ts` / `presets.ts`） |
| 上下文预算 / 延迟加载 / 证据外置 | `server/soft-cap.ts` |
| **完整性单源** | `server/core/runtime/versioned-doc.ts`★ |
| **会话退役 / 唯一喂轮出口** | `server/core/runtime/session-turns.ts`★ |
| **入站投递**（压缩门 / 流式插队） | `server/core/runtime/domains/turns/gate.ts`★ |
| 工具审批门禁与规则库 | `server/core/runtime/tool-approval.ts` |
| 桌面更新（状态机 / 单源结论 / 演进设计稿） | `desktop/updater.ts`★ |
| Windows 系统集成（默认浏览器 / 文件关联） | `desktop/system-integration.ts`★ |
| 内置浏览器 / 桌面三模式 / Web 原生桥 / 快捷键 | `desktop/window-shortcuts.ts`★ |
| 凭据保险库（密码/TOTP/Passkey/扫码） | `browser/renderer/vault.ts`★ |
| 页面脚本注入（`browser_script`） | `server/browser-script-tool.ts` |
| 自定义新标签页 / 主题覆盖（`browser_design`） | `browser/runtime/customize.ts`★ |
| 左上角设备浮层（列表 / 手机抽屉） | `web/src/components/DevicePanel.tsx`★ |
| 手机 App / 多设备切换 / 原生通知 | `mobile/` |
| 终端 PTY / 原生 CLI / bash 接管 / SCM | `server/terminals.ts`★（+ `server/core/runtime/app/terminal-bash-wiring.ts`） |
| **Windows bash 来源**（候选 / 随包 / 安装期下载） | `server/windows-bash.ts`★ |
| 终端右键引用（终端 / 输出文字） | `web/src/terminal-quote.ts`★ |
| 命令防卡死 / 硬超时 / 后台托管 / shim 解析 | `server/bg-tasks/`★ |
| 附件 / 图片预览 / OCR / 标注 / 系统截图 | `server/file-save.ts` |
| 插件体系 / UI 插槽 / MCP 项目运行态 | `server/plugin-facade.ts`★ |
| 插件物化 / 状态目录 | `server/plugin-paths.ts`★ |
| **插件回收站表面**（与 wire 齐平：守卫 / 运行中拒绝 / purge 副作用） | `server/plugin-session-trash-ops.ts`★ |
| 引擎自带插件行（DSH profile） | `server/dsh-plugin-overlay.ts`★ |
| **独立 keel 引擎**（目标形态设计稿） | `keel-engine/src/index.ts`★ |
| 统一 TTS / 系统语音 / 插件音色 / QQ 语音 | `server/tts-service.ts`★ |
| 子代理 / 通信 / 工作树 / 过户 | `server/core/runtime/app/subagent-settlement.ts`★ |
| 通用对话投递（过程/交互/结果）/ 渠道会话禁止过户 | `server/core/runtime/conversation-delivery.ts`★ |
| 多端共享会话 / 输入控制权租约（pi + 通用引擎） | `server/core/runtime/app/shared-conversation.ts`★ · `server/universal/shared-seat-view.ts` |
| 目标模式 2.0 / 委派 / 计划模式 | `server/goal-run-rounds.ts` |
| 无人值守 / 常驻执行者 / `alwaysOn` 插件 | `server/background-executors.ts`★ |
| 沙盒工作区 | — |
| 设备中心 / 群组 Bot / 远程桌面 / 文件同步 | `server/device-center/` |
| **Bot 独立化 / 私聊** | `server/device-center/bot-chat.ts`★ |
| Hub 在线升级 / 发布包验收 | `bin/hub-upgrade.mjs`★ |
| 画布协同 / 语音 / 自动触发 | `server/canvas/canvas-triggers.ts`★ |
| 导入其他引擎对话 | `server/conversation-import/`★ |
| 预设导入导出 / 社区分享 | `server/preset-share.ts` |
| **一轮活动摘要**（已工作 N 秒 / 改动文件 +N −N） | `web/src/turn-activity.ts`★ |
| **对话分析**（分步时间线 / 工具耗时 / 指标曲线） | `web/src/conversation-analysis.ts`★（`turn-latency.ts` 首字延迟实测 · `components/AnalysisPanel.tsx` 面板） |
| 本地化 / 模块字典 / 语言包同步 | `web/src/i18n/catalog.ts`★ |
| UI 布局 / 主题 / 样式红线 | `web/src/ui-scale.ts`★ |
| 文件落位 / 临时产物（根白名单、脚本落点） | `.gitignore` |
| **真机测试组件**（进程内真席位 / 真进程 + 真浏览器） | `server/testing/real-env/index.ts`★ |

## 2. 工程流

命令（`package.json` 为准）：`npm run dev` · `typecheck` · `test` · `ci:local` · `build`。
真机测试：[project-outline.md §5.1](docs/project-outline.md#51-真机测试组件servertestingreal-env)（A 档 `startRealSeat()` 默认跑 · B 档 `npm run build && KEEL_E2E=1`）。
环境变量：[env-vars.md](docs/env-vars.md)。**发版：默认只发 npm，本机一条命令 `npm run ship:npm`（不推 tag ⇒ 桌面/手机/扩展包不动，约 1 分钟）；真要出桌面包再 `--tag` 或 `npm run release:local`——细节见 [project-outline.md §6](docs/project-outline.md#6-发版策略默认只发-npm)。**

## 3. 红线（一句话索引；原 agent-rules.md 的细则已随归档删除，以下是现行版本）

- **安全/协议**：`details` ≤64KB · 服务端 URL 必包 `appUrl()` · 口令表单必须原生 `POST /__pi/auth`
- **提示词/工具**：三处职责分离、纯英文精简 · schema 只留字段名/类型 · 只走结构化槽位 · 卡片类工具必须 exposure="model-only"（`ui-surface-tools`）
- **运行态**：出帧只走 `snapshot-channel.ts` · 喂一轮只走 `session-turns.ts` · 每轮事实只走 `turn-context.ts`（持久、位置唯一、禁请求期追加） · 回合收口看最后一条 assistant（`lastAssistantError`） · 服务端禁同步子进程
- **前端/插件**：实底文字走 `--accent-contrast` · 叠栈浮层走 `useOverlayZIndex()` · 失效门面拒而不抛
- **终端/文档**：长驻走 `bash({background:true})`、死命令走 `safe-exec` · 文档中文单版本

## 4. 提交前三连验（CI 硬门禁）

1. `npx prettier --write <改动文件>`
2. `npm run typecheck`（6 个 tsconfig 零错误；单测 mock 用 `{} as any`）
3. `npx vitest run <相关单测>`
## 5. 文档纪律（发现对不上就改，别攒着）

- **代码是唯一事实来源。** 文档与代码冲突 → 改文档（不是改测试）。
- 改了什么就同步什么：单源文件搬迁/改名/删除 → 本文 §1 + `docs/project-outline.md` §2；环境变量增删/退役 → `docs/env-vars.md`（退役的挪进 §「已退役」）；可复用组件 → `docs/common-components.md`。
- 指向已删归档文档的链接**直接删掉**，不要留悬空指针；`docs/archive/` 那 4 篇是冻结只读，不再维护。
- 上面两条有守卫：`npx vitest run docs-drift.test.ts` 会因死链、不存在的单源路径、没记账的环境变量名、本文件超重而红。红了按报错改文档。
<!-- prettier-ignore-end -->
