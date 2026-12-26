# 对话域浏览器验收手册（真实服务 + 浏览器）

> 依据设计清单 `design/2026-12-24-conversation-domain-inventory.md`（模块 M2–M15）。
> 本手册沉淀 2026-12-25 一轮「真实 tsx/Vite 服务 + Mock LLM + Chromium」全方位实测后的**稳定选择器、时序条件与避坑结论**，供后续手工验收、AI 代测或补充自动化用例时直接照抄。
> 可自动化的回归用例落在同目录 `conversation-domain-regression.spec.ts`（复用 `./fixtures.js` 自包含随机端口服务，无需手工起服务）。

## 1. 运行方式（自动回归 vs 手工探查）

- **自动回归**（推荐）：
  - 前置：`npm run build`（fixture 用 `dist/server/index.js` 与 `web/dist/index.html`）。
  - 命令：`npx playwright test tests-archive/e2e-pw/conversation-domain-regression.spec.ts --workers=1`。
  - 特性：每个 test 独立随机端口 spawn 服务 + 独立临时 `dataDir/agentDir/workDir` + 独立 Mock LLM，结束自动 killTree 清理，不碰开发端口。
- **手工 / AI 探查环境**：若需接真实模型或长时间观察，用 `server/index.ts`（tsx）+ Vite dev 分离启动，数据目录用环境变量（`KEEL_DATA_DIR`、`PI_CODING_AGENT_DIR`、`KEEL_PORT`、`KEEL_TOKEN`）指到隔离目录；测试产物只放 `.scratch/`（已 gitignore），不要把 `dbg-*.mjs` 一次性探针脚本提交入库。

## 2. Mock LLM 使用铁律（`tests-archive/lib/mock-llm.mjs`）

1. **队列是 FIFO，且输入框「幽灵补全」也会打同一个 `/chat/completions`**（防抖约 450ms）：
   - 官方 `fixtures.ts` 已自动在队首放 sticky 空回复拦截补全请求。**自己手写 enqueue 时不要破坏这条队首 sticky 项**，也不要 `reset()` 清空它（清掉后补全请求会抢走你为对话排队的文案，真实对话收到兜底 `Mock LLM default reply.`）。
   - 给真实对话排队一律带唯一的 `match` 字符串（如 `case "A1_STREAM_OK"`），断言 `mock.requests()` 里命中对应 body 的最终 user 消息。
2. **常用 `enqueue` 字段**：`{ match, text, chunks, delayMs, status, error, toolCalls, afterToolText }`。
   - 流式观察必须给 `delayMs`（如 `100–200ms`）并配 `chunks` 或较长 `text`，否则回复在几百毫秒内流完，抓不到停止按钮。
   - 工具调用：`toolCalls: [{ id: "call-1", type: "function", name: "bash", arguments: JSON.stringify({ command: "echo OK" }) }]` + `afterToolText`（工具执行完回灌模型后的总结文本）。

## 3. 时序与交互避坑（本轮最多假失败来源）

| 坑                                                                              | 原因                                                                                                                                | 正确做法                                                                                                                    |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 输入 `/name xxx` 后按 Tab 拼进无关文字                                          | 输入框幽灵补全（`use-composer-ghost`）在命令态也会预测并抢 Tab                                                                      | 输入完先 `press("Escape")` 关掉补全与菜单，再点发送按钮或 `press("Enter")`                                                  |
| 点了「新对话」立刻输入，内容进了旧会话                                          | `newChat` 创建与切流是异步的（WS 往返）                                                                                             | 点击后等输入框解除 `disabled`（placeholder 不是「正在连接服务器…」），并留 500–1000ms 稳定窗口再 fill                       |
| 拿 WS `state.isStreaming` 判流式结束不准                                        | `chat` delta 帧里的 `isStreaming` 更新不及时                                                                                        | 用 DOM：流式中 `button.btn.stop` 可见；结束后 `button.btn.stop` 消失（或等目标回复文本可见）                                |
| 跨窗口/新 context 测试自己会话，右键变成「交接给 / 强行关闭」、行没有 `.active` | `pi-web-client-id`（localStorage）标识浏览器控制端身份；新 context 生成了新 UUID，服务端按共享会话控制租约把行判为 `elsewhereOwner` | 行归属/重命名/删除测试**针对同一个 test 页面（同一 context）自己新建的会话**做，不要跨 test 或跨 context 挑遗留会话断言归属 |
| 侧栏过滤结果查不到                                                              | 历史索引异步同步，过滤词变化后需 2–3 秒稳定                                                                                         | `expect(...).toBeVisible({ timeout: 8000 })` 或轮询行数稳定，不要 `waitForTimeout(500)` 后断言                              |
| Ctrl+F 按了没反应                                                               | 焦点在输入框（textarea）内时，产品**刻意**让位给浏览器原生查找                                                                      | 先点 `main` 非输入区（或 `.msg` 容器）再 `Control+F`                                                                        |
| 浮出按钮 `.msg-action` 匹配到两个只命中一个 hidden                              | 同时存在文本版（hidden）和图标版（aria-label）                                                                                      | 定位图标版 `button.msg-action[title="…"]`，先 hover 目标消息让它可见再点击                                                  |

## 4. 已验证的可靠选择器速查

- **新建对话**：`.lp-new-chat-primary`；**新对话引擎菜单按钮**：`.lp-new-chat-engine-btn`；菜单行 `.lp-new-chat-engine-row`（如含文本 `KEEL`）。
- **输入框与发送**：`.inputbox textarea:visible`（取 `last()`）；**直接 `input.press("Enter")` 发送最稳**（发送按钮没有稳定的 `title="发送消息"`，且新建会话时偶发停留在「选择模型」状态，发送前最好确认模型 chip 已显示模型名如 `Mock GPT`）；停止按钮 `button.btn.stop`。
- **附件与编辑重问**：上传图片后输入框会出现 `@文件名` 原子 token，**之后不要用 `fill("纯文字")` 整框覆盖**（`composer-tokens` 双向同步会把被删掉的 token 对应附件一并移除！正确做法是先读 `await input.inputValue()` 再拼接文本后 fill）；「编辑重问」按钮用 `main button.msg-action` 过滤文本 `"编辑重问"`（其 `title` 属性其实是「编辑后重问」不是「编辑重问」，按 title 模糊匹配会落空）。
- **模型与档位 chip**：`.inputbox button.chip`（菜单项 `.dd-menu:visible button.dd-item`）；权限档位同为 `.inputbox button.chip`（如「工作区内修改」）。非推理模型的思考档位菜单只有「关闭」；推理模型才有「低 / 高」等。
- **附件**：`.inputbox input[type="file"]`（注意页面上可能有多个 `input[type=file]`，限定在 `.inputbox` 内；上传图片必须是真实有效 PNG/JPEG，损坏字节会被 `fileToProcessedImage` 拒绝并提示「图片读取失败」）。
- **会话行**：外层 `[data-session-key]`；内层按钮 `button.session-item`（当前活跃行类名为 `session-item active`）；行内悬停按钮：
  - 重命名：`button.lp-rename` → 输入框 `input.session-rename-input`（改完回车）；
  - 移出运行列表（保留历史）：`button[title="从运行列表移出（历史记录保留）"]` → `button[title="确认移出"]`；
  - 删除历史记录（**仅非流式、非 completionPending 且已移入历史/非当前运行行的条目出现**）：`button[title="删除该对话记录（不可恢复）"]` → `button[title="确认删除"]`。
  - 注意：普通运行行**没有**删除按钮，必须先两步「移出」转历史；跨身份 `elsewhereOwner` 共享行走的是另一套菜单（见 P5）。
- **搜索**：左侧放大镜 `button[title="过滤项目和对话"]` → `input[placeholder="过滤项目和对话"]`；全局搜索 `Control+K` → `input[placeholder="搜索项目、历史对话、工作区文件…"]`；对话内搜索 `Control+F` → `input.search-input:visible`（计数形如 `1/2`）。
- **消息级操作**（hover 消息气泡后）：
  - 图标按钮 `button.msg-action`，title 含「复制」「重新提问」「编辑重问」「派生分支」「回滚到此」「朗读」；
  - 「编辑重问」弹出的编辑框改值后可用 **`Control+Enter`** 提交（普通 Enter 换行）；
  - 消息右键菜单项：「复制 Markdown / 复制纯文本 / 复制为图片 / 复制消息链接 / 派生分支」；消息右键**没有**重试/编辑（重试按钮在报错块上）。

## 5. 按清单模块的验收勾选表

### A / M2 基础对话、模型与思考档位、报错恢复

- [ ] 新建对话发送，回复流式到达且完整落盘；连续两轮上下文正确累积。
- [ ] 思考档位：非推理模型只能「关闭」；推理模型（需在 `models.json` 配 `reasoning: true`）可切「低 / 高」并在服务端请求体体现。
- [ ] Markdown 标题/代码块/表格渲染，代码块复制按钮把代码写入剪贴板。
- [ ] Mock 注入 `status: 400, error: { message: "…" }`：界面出现错误详情与重试入口；随后下一轮正常请求恢复对话。
- [ ] 多模态图片：上传有效 PNG（模型 `models.json` 声明 `input: ["text", "image"]`），Mock 收到最后一条 user message 的 content 数组含 `type: "image_url"`。
- [ ] 斜杠命令与补全：`/` 弹菜单可筛选；`@文件名` 弹出文件补全并生成引用。
  - **已修复回归点（原 P0）**：`/name 新名字` 曾因 SDK 内置执行直接写 jsonl `session_info` 并发 `session_info_changed`、绕过宿主 `renameSession`，导致内存 `conv.meta.title` 旧值盖过磁盘新标题，刷新后侧栏回退为首句 prompt。现已在 `engine-sessions.ts` 订阅 `session_info_changed` 修复，并由 `conversation-domain-regression.spec.ts` 做正向防回归断言（侧栏行按钮同时具有 `session-item` 与 `lp-tree-session-item` 两个 class）。

### B / M9–M11 会话管理、搜索与导出

- [ ] 一对话一行（侧栏不重复）；同一 context 下当前会话行带 `.active`。
- [ ] 行内重命名后刷新仍保留；钉住/取消钉住后刷新仍保留。
- [ ] 两步移出保留磁盘记录；移入历史后两步删除移除会话及磁盘 `.jsonl`（普通 pi 文件会话）。
- [ ] 侧栏放大镜过滤；Ctrl+K 全局搜索能命中正文关键词并点开对应会话；Ctrl+F 对话内搜索计数正确。
- [ ] 会话右键「下载 Markdown / 复制为 Markdown」内容包含正文。

### C / M4 消息操作

- [ ] 悬浮按钮复制正文到剪贴板；右键「复制为图片」剪贴板出现 `image/png`。
- [ ] 「重新提问」基于同一 user 内容再跑一次；「编辑重问」修改后提交产生新分支回复；「派生分支」创建独立新会话；「回滚到此」截断后续对话。
- [ ] 选中回复文字弹出「随手问 / 解释」入口；顶栏导出图片入口可用。

### D / M5 异常与重连恢复

- [ ] 流式中点停止：后续文本不再增长。
- [ ] 流式中发第二条消息：排队显示，前一条结束后自动续跑。
- [ ] 流式中途断网（CDP `Network.emulateNetworkConditions offline:true` 或 `context.setOffline(true)`）再恢复：前端自动重连，后续可继续对话。
- [ ] 后端进程被强杀并在**同一数据目录**拉起（不刷新浏览器页面）：页面自动重连、历史不丢、继续发消息有回复。

### F / G 工具、压缩、会话树与通用引擎

- [ ] `toolCalls` 触发对应工具卡渲染与执行结果回显（是否弹审批取决于当前权限档位）。
- [ ] `/compact`：短会话返回「Nothing to compact」提示（已知文案体验问题 P4，见下）；长会话可压缩并落盘 compaction 状态。
- [ ] 会话树按钮或 `/tree` 打开 `.session-tree-drawer` 并展示节点。
- [ ] 引擎菜单选 `KEEL` 新建通用引擎对话并收到回显；菜单底部「导入对话」可打开外部引擎会话扫描弹窗。

## 6. 已知体验问题（复测遇到属预期表现，详见问题汇总）

实测沉淀的 5 个非阻塞体验问题（详见 `.scratch/conv-domain-test/ISSUES.md` 或向最新一轮测试报告索取）：

1. **P1** 斜杠命令模式下幽灵补全未禁用，Tab 会把补全文本拼进命令参数（自动化务必 Escape）。
2. **P2** 侧栏重命名/过滤/移出依赖异步索引回推，有 1.5–3s 延迟，自动化须用轮询断言而非固定短 sleep。
3. **P3** 0 条消息的空会话执行 `/name` 主区域停留在新对话起始页，只有短暂 notice 和延迟后的侧栏标题变化。
4. **P4** 短会话 `/compact` 用 error notice 显示英文 `Nothing to compact (session too small)`。
5. **P5** 跨浏览器 clientId 时本机会话显示 `elsewhereOwner` 共享行菜单，无常规删除入口。
