# 对话域全功能盘点（重构前置调研）

> 状态：调研稿（仅事实盘点与约束识别，不是重构设计稿）。
> 方法：协议全量字面量扫描 + 5 个分域只读子代理 + 主代理对关键文件逐行核实。凡子代理报告中与当前 HEAD 源码不符的字段/文件（例如把旧设计稿字段 `kind: root|child` 当作 `SessionRow` 字段、不存在 `web/src/session-row-view.ts` 等），均以当前源码核实结果为准并已在文中纠正。
> 配套参考：`docs/archive/reviews/2026-12-24-conversation-bug-audit.md`（近期 bug 审计）、`design/2026-12-22-session-row-unification.md`（单源行模型已落地记录）、`design/2026-12-24-conversation-state-sync.md`（状态同步原则）。

---

## 0. 一句话现状判断

**「一条会话一行」的统一模型（`SessionRow` / `SessionKey`）和统一导航 op 状态机已经建好并取代了旧 `conversations`/`sessions` 帧**，但只统一到了「服务端出帧」这一半：

- 出帧后半截（`session_rows` 帧里同时塞 `rows` + `activeId` + `elsewhere`，前端 reducer 又写 `activeConversationId`）让行帧重新背负了导航与高亮职责；
- 命令侧（前端点击 → 服务端切换）仍靠 `switch_session` / `switch_conversation` / `set_cwd` / `open_shared_conversation` / `take_over_conversation` 多条旧消息拼合，`session_command` 类型存在但服务端与前端均未接线；
- 活动窗口的 `id` 口径仍是驻留句柄 `convId`（`c-N`）或共享会话的远端 `convId`，与 `SessionRow.key.id`（pi = sessionId/UUID、universal = 会话 id）**不是同一套标识**。

所以重构的正确目标不是推翻重来，而是**完成单源行模型没走完的后半截（命令归一 + key 身份贯穿 + 旁路状态脱钩）**，同时把所有会话来源和会话内能力装回同一个模型，不丢现有功能。

---

## 1. 当前真实的「会话行」出帧与消费链路（代码已核实）

```
各引擎/席位（pi / universal / ACP / native-cli）
   │ 各自构建本地 SessionRow[] 发内部帧 { type:"session_rows", project, rows, hasMore?, elsewhere?, activeId? }
   │  · pi 投影：server/core/runtime/app/session-rows.ts (emitPiShadowSessionRows) + server/session-frame.ts (buildSessionRows)
   ▼
MultiEngineBroker（server/multi-engine.ts:201-253）
   │ recordSessionRows(engine, project, rows, hasMore, { elsewhere, activeId })
   │ sessionDirectory?.noteSessionRows(engine, rows)
   │ frames.mergedSessionRows(project, { activeEngine, cliOverlay }) → 合并多引擎/CLI 覆盖层
   ▼ 发 { type:"session_rows", project, rows, hasMore?, elsewhere?, activeId? }（对前端客户端）
前端 web/src/state/chat/frames/lists.ts:15
   ├─ if (msg.activeId) ctx.setSyncActiveId(msg.activeId)
   └─ dispatch("session_rows") → reducer/sessions.ts:8
        · state.sessionRows[projectKey] = { rows, hasMore? }（整体替换该项目窗口）
        · state.elsewhere = action.elsewhere（若有）
        · state.activeConversationId = action.activeId（除非 stateFromCache 乐观缓存或 state.sharedConversation 为真）
```

关键事实：

- 线上真正发给浏览器的消息类型是 **`session_rows`**（`shared/protocol-server-messages.ts:310`），不是设计稿中间态的 `sessions`；`conversations` 帧已从服务端发出路径退场（仅保留删除乐观更新的 `optimistic_delete_session` 等局部 action）。
- **`session_rows` 当前是一帧四用**：①行列表 ②活动对话句柄 `activeId`（本地 `c-N` 句柄，不是 `key.id`）③跨端运行 `elsewhere` ④分页下界 `hasMore`。这是 reducer 里必须写 `sharedActive` 和 `optimistic` 两重特判保护 activeId 的直接原因。

---

## 2. 协议面全景（从 `shared/` 扫描）

- 客户端→服务端消息共约 240 个字面量；服务端→客户端消息共约 129 个字面量。
- 与「对话/会话管理」直接相关的客户端消息（按域分组）：

| 域                  | 消息 type                                                                                                                                                                                                                                                                      | 说明/现状                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 驻留会话句柄操作    | `new_chat`（带 `ephemeral`）、`switch_conversation`、`dismiss_conversation`、`rename_conversation`、`fork_conversation`、`persist_conversation`                                                                                                                                | 以驻留句柄 `convId`（`c-N`）寻址                                                                                                                                                                                                                |
| 盘上海话/统一行寻址 | `switch_session`（`sessionId`/`id`/`path`）、`delete_session`、`rename_session`、`pin_session`                                                                                                                                                                                 | 以 `sessionId` / 路径寻址；`pin_session` 走置顶持久化                                                                                                                                                                                           |
| 通用引擎/席位会话   | `switch_universal_session`（部分引擎内部）、`delete_universal_session`（内部）、`pin_conversation`、`set_session_model`、`set_session_engine`                                                                                                                                  | `switch_session` 在服务端按引擎/地址解析                                                                                                                                                                                                        |
| 工作区与项目        | `set_cwd`、`set_workspace_roots`、`open_project` / `open_folder`（HTTP/WS）、`list_directory`、`search_files`、`search_sessions`（`query, cwd?, engine?, limit?, reqId?`）                                                                                                     | 搜索结果帧 `session_search_results`，服务端按 reqId 聚合各引擎结果                                                                                                                                                                              |
| 多端占用与共享      | `take_over_conversation`（或 `take_over_owner` 相关分支）、`open_shared_conversation`、`close_shared_conversation`、`set_shared_conversation_permission`、`claim_conversation_control`、`release_conversation_control`、`peek_elsewhere_question`、`answer_elsewhere_question` | 同时存在「ownership 租约」与「共享 seat / viewer 视图」两套语义，pi 与 universal 各自实现一套                                                                                                                                                   |
| 轮次与投递          | `prompt`（含 `queueMode?: "steer"                                                                                                                                                                                                                                              | "followUp"`、`attachments`、`model`、`goalDispatch` 等）、`steer`（`send.ts` 实际发带 queueMode 的 prompt）、`abort`、`abort_bash`、`retry_last`（前端动作，需核实具体通道）                                                                    | 服务端入站门闸 `domains/turns/gate.ts`、唯一喂轮出口 `session-turns.ts` |
| 转录编辑与树        | `fork_session(entryId)`、`rollback_session(entryId)`、`rollback_code(messageId)`、`edit_message(messageId, text, entryId?)`、`delete_message(messageId)`、`get_session_tree(sessionId?)`、`navigate_session_tree(entryId, sessionId?, summarize?, customInstructions?)`        | pi SDK 的 branch/tree 能力，树结果帧 `session_tree`                                                                                                                                                                                             |
| 会话内交互应答      | `question_answer`、`dismiss_question`、`tool_approval_response`、`dialog_response`、`tui_overlay_input`、`tui_overlay_cancel`                                                                                                                                                  | 相关推送帧有 `question_pending` / `question_resolved` / `tool_approval_pending` / `tool_approval_resolved` / `global_interactions`（**均已核实存在于 `shared/protocol-server-messages.ts`**，子代理 4 称 `tool_approval_pending` 不存在是误报） |
| 模式与目标/交接     | `set_plan_mode`、`plan_update`、`plan_step_update`、`plan_step_delete`、`plan_clean_handoff`、`handoff_conversation`、`set_delegate_mode`、`set_goal`、`clear_goal`、`start_goal_wizard`、`compact`（走 slash `/compact` 或手动压缩模块）                                      | plan / goal / delegate 状态挂在会话快照 `state`（`UiState`）里                                                                                                                                                                                  |

---

## 3. 数据结构与标识体系（为什么 id 容易混）

### 3.1 已经统一的 `SessionRow`（`shared/session.ts`）

真实字段（当前 HEAD，4566 字节文件）：`key: { engine, id }`、`project`、`title`、`displayName`、`firstMessage`、`messageCount`、`modified`、`editedAt?`、`pinned`、`handleId?`（驻留句柄 `c-N`，注释标明 P2 删）、`address?`（转录 `.jsonl` 路径或 universal 的 key.id）、`persisted`、`ephemeral?`、`resident`、`activity: SessionActivity`（`streaming` / `pending` / `question` / `reason` / `elsewhere` 等）、`lineage?: { parent: SessionKey, depth, childCount }`、`badges?: { channel, botId, botName, nativeCli, nativeCliLive }`。

### 3.2 目前并存的其他身份/结构（并存是历史演进结果，不是设计遗漏）

1. **驻留对话句柄 `convId`（`c-N`）**：`Conversation` / `ClientRuntime` 内存实体 id，也是会话快照 `state.conversationId` 和 `activeConversationId` 的值。新建/切到空白会话时，快照 `conversationId` 是 `c-N`，而侧栏行 `row.key.id` 是 `sessionId`（UUID 或文件名里的 uuid）——前端 `navigation-ops/catalog.ts` 必须把 `switch_session` 的目标（可能是路径或 UUID）与回包里的 `convId` 做比对（见 `catalog.ts:95` 用 `normalizeNavTarget(msg.activeId)` 匹配 target）。
2. **`ElsewhereRunning`（跨端运行条目）**：独立结构 `{ convId, sessionId?, sessionFile?, title, cwd, owner, ownerClientId, isStreaming, isSubagent, parentId, engine? }`。`owner` 在不同来源里语义不一致：`engine-elsewhere.ts:44` 写的是 `conv.id`（对话 id），`session-frame.ts` 的合成 elsewhere 行 `key.id` 在 1d01eb4b 后改成 `w.sessionId`（UUID），而 `session-surface.ts` 还存在 `elsewhere:` 前缀兼容——**同一个 elsewhere 会话有 3 种 id 表示**。
3. **驻留内存草稿行**：`emitPiShadowSessionRows` 把内存 facts 中未在盘上的行以 `persisted: false` 塞进 `SessionIndex.upsertDraft`（`key.id` 取 `piSessionIdOfFact(fact)`，有 `sessionId` 用 `sessionId`，无则从 `sessionFile` 正则提 UUID，都没有退化为 `fact.id = c-N`）——**未落盘空白草稿的 `key.id` 和落盘后的 `key.id` 可能从 `c-N` 变成 UUID**，导致行 key 漂移、树节点重挂载、前端缓存 miss。
4. **旁表状态 `state.elsewhere` + `state.sessionRows`**：前端 reducer 除按项目存 `sessionRows` 外，还单独维护 `state.elsewhere`（`ElsewhereRunning[]`）。`elsewhere` 子代理父关系又是 `parentId`（局部 `c-N`）而不是 `SessionKey`。
5. **多引擎行聚合缓存**：`multi-engine.ts` 内部 `frames.recordSessionRows`（按 engine+project 存）→ `mergedSessionRows`；另有 `sessionDirectory.noteSessionRows`（搜索索引用）。

---

## 4. 会话来源矩阵（必须全部保留的场景）

| 来源                                          | 身份特点                                                                                                                                | 如何入行                                                                                                         | 特殊约束                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pi 普通用户会话                               | 盘转录 `entry.id`（UUID 或文件名 id）+ 内存 `convId(c-N)` / `sessionId`                                                                 | `session-rows.ts` 盘上 `SessionRecord` + 内存 facts 草稿/覆盖标题条数                                            | 盘上事实（身份/分页）与内存事实（实时标题/消息数/运行态）**双覆盖**；改标题不等扫盘立即生效                                                                                                                                                                                                                                           |
| pi 空白草稿 / `ephemeral` 临时会话            | 只有内存 `c-N`，`persisted: false`，`ephemeral` 仅用户显式开临时对话时为真                                                              | `upsertDraft`                                                                                                    | 「空白未落盘」≠「ephemeral」；侧栏有「空白对话不出行」过滤（`isDefaultConversationTitle`）但新开的空白草稿又要有入口可切回                                                                                                                                                                                                            |
| pi 驻留子代理会话                             | 子会话有独立 sessionId / 转录或纯内存（一次性子代理 `persisted:false`）；父子关系来自 `keel/subagent-link` 或 `subagentParentSessionId` | `SessionRecord.parent` + `LineageIndex`（`lineage.parent/depth/childCount`）                                     | 子代理支持 `rehydrate`/`revive`/`reopen(resume                                                                                                                                                                                                                                                                                        | continuation)`；账本结算 `subagent-settlement.ts`；行上展示折叠/childCount |
| universal（内置多驱动/CLI 通用会话）          | `key.id` = universal 会话 id，`handleId`/`convId` 与引擎 seat 绑定                                                                      | 各 universal 引擎各自发 `session_rows`，经 `multi-engine.ts` 合并；universal `history-rows.ts` 等                | 分页扫盘、席位（seat）切换/接管（`engine-seat-service.ts`）、驻留淘汰（`resident-eviction.ts`）、模型切换                                                                                                                                                                                                                             |
| ACP 引擎会话与 ACP 原生子会话                 | ACP 顶层会话有引擎 sessionId；ACP 子代理会话固定 id `acp-sa-${sessionId}`（`acp-subagent-runtime.ts:62`）                               | ACP 子会话**只活在宿主 `UniversalSession.conversations` Map 内存行**，不落独立普通会话，配父转录里的合成工具卡片 | `session/load` 重放每个 driver session 只试一次（`AcpReplayState` 防重）；**ACP 对话在项目树下的归属**是另一个并行对话正在讨论的需求（见 §8）                                                                                                                                                                                         |
| 跨端运行（elsewhere）/ 离线席位 / 伪 owner 行 | 来源：`engine-elsewhere.ts` 本进程跨 `ClientRuntime` 持有关系，或席位/跨进程上报                                                        | pi 侧在 `session-frame.ts` 合成 elsewhere 行 + `elsewhere` 数组随帧下发                                          | 伪 owner 前缀：`owner` 以 `plugin:` / `scheduler:` / `canvas:` / `canvas-` 开头走特殊分支（`ConversationRow.tsx:128-137`），不算离线；`elsewhereOffline` 为真且非伪 owner 时展示离线态；`take_over_conversation` 字段 `{ owner, id }`，`forward.ts:306` 调 `service.takeOverConversation(cid, owner, id)`，非 pi 引擎回「不支持过户」 |
| 渠道 Bot 会话（QQ 等私聊/群）                 | 带 `badges.botId / botName / channel`                                                                                                   | 普通会话行加 badge；`bot-chat.ts` 路由                                                                           | **渠道会话禁止过户**（红线，见 `conversation-delivery.ts` 与 AGENTS 条目）                                                                                                                                                                                                                                                            |
| 定时任务（scheduler）会话                     | 普通持久会话 + 任务绑定 cwd，可能每次运行新开或复用                                                                                     | 通过投递层进普通会话列表；`open_scheduled_conversation` 走共享打开                                               | 复用普通对话投递出口，禁止伪造用户标签页操作                                                                                                                                                                                                                                                                                          |
| 导入外部引擎会话（`conversation-import/`）    | 一次性把 Claude/Codex 转录解析写成**本地 pi 持久会话**                                                                                  | 落盘后作为普通 `SessionRecord` 进列表                                                                            | 与 handoff（跨引擎上下文打包到新会话）不同：import 是完整历史格式转换                                                                                                                                                                                                                                                                 |
| 原生 CLI 会话（终端 CLI）                     | `address`（转录路径）或 CLI 会话标识，`badges.nativeCli` / `nativeCliLive`                                                              | `multi-engine.ts` 的 `cliOverlayActive` 时合并 CLI 覆盖层；`CLI_OVERLAY_FRAME_TYPES` 只有 pi 的帧能透传前台      | CLI 覆盖层打开时非前台引擎行/快照路由有专门分支（`multi-engine.ts:225`）                                                                                                                                                                                                                                                              |
| 跨引擎/子代理 Handoff                         | 产生**新会话**（跨引擎打包总结注入新会话）或**同会话切引擎**（`performSameSessionHandoff`）                                             | 新会话作为新行进列表，旧行保留                                                                                   | `handoff_conversation` 消息、`engine-handoff.ts`、`universal/handoff.ts`、子代理 `subagent-handoff.ts` 三条不同路径                                                                                                                                                                                                                   |
| 无人值守 / 后台常驻执行者 / Goal run          | 绑定宿主对话或独立执行器身份                                                                                                            | 会话本身在列表里，多轮 goal run 在会话内推进（`goal-run-rounds.ts`）                                             | 喂轮统一走 `session-turns.ts`                                                                                                                                                                                                                                                                                                         |

---

## 5. 侧栏、排序、分页、搜索与工作区功能矩阵（全部经当前源码核实）

> 说明：另一轮子代理报告的 `session_list` 帧、`computeSidebarModel`、`envFilter`、`web/src/components/ProjectsSection.tsx` 在当前 HEAD 均不存在（`ProjectsSection.tsx` 在 `web/src/features/sidebar/components/` 下）。下列均为当前代码实据。

### 5.1 侧栏渲染与展示

- **组件落点**：`LeftPanel.tsx` + `features/sidebar/components/ProjectsSection.tsx` + `HistoryRows.tsx` + `ConversationRow.tsx`；行视图模型在 `features/sidebar/session-row-view.ts`；常量与小工具在 `features/sidebar/model.ts`（首屏请求 `SESSION_LIST_FIRST_PAGE = 20`、展开步长 `SESSION_ROWS_STEP = 10`、默认直接展示 `SESSION_ROWS_DEFAULT = 5`、项目块宽度记忆 `LS_LP_SIZES` 等）。
- **项目块**：按项目根（cwd）成块展示，含当前 cwd 会话与各项目历史行；行支持内联插件扩展槽 `rowInlineEntries`（`model.ts:171`）。
- **历史行重命名**：`HistoryRows.tsx:216` 提交 `rename_session { path: v.address, name }`（即改 jsonl 路径行）；`ConversationRow.tsx:494` 提交 `rename_conversation { id: v.id, label }`（改驻留/通用会话）。
- **排序与时间**：`SessionRow.editedAt` 为服务端给出的用户创作时间；前端 `conversation-order.ts` 维护 `orderedAt`（promoted 顺序，持久化到 localStorage/sessionStorage 键 `pi-web-ui:conv-order-promoted:v1` 并经 `loadConversationOrderFromServer` 同步到服务端），用户发 prompt 时调 `recordUserPrompt` 推进顺序。`ConversationRow.tsx:121-123` 另有把 `nativeCli.status` 时间与 `matchedModified` 混入显示时间的分支。

### 5.2 行点击与菜单全量动作（已核实消息字面量）

- **点击**（`ConversationRow.tsx:215-245, 455-465`、`HistoryRows.tsx:170-185`）：
  - 已驻留本地/通用行 → `switch_conversation { id: v.id, engine }`（`c-N` 句柄）；
  - 历史/未驻留行 → `switch_session { path: v.address, sessionId? / engine? }`；
  - 带 elsewhere/owner 的行 → `open_shared_conversation { owner, id, readOnly? }`；
  - 定时任务会话 → `open_scheduled_conversation { taskId, conversationId?, sessionFile? }`；
  - 菜单里另一路点击分支 → `take_over_conversation { owner, id }`（`use-session-menu.tsx:213`）。
- **菜单/操作项**（`use-session-menu.tsx:213-268`、`ConversationRow.tsx:335-700`）：
  - 置顶：`pin_session { path, pinned }`（按转录路径）或 `pin_conversation { id, pinned }`（按会话句柄，双轨并存）；
  - 重命名：`rename_session`（路径）或 `rename_conversation`（id，仅传 label，**重命名成功回执是 `ConversationRow` 里本地 `commitRename` 乐观更新标题**，失败还原 prevTitle）；
  - 临时转正：`persist_conversation { id }`；
  - 关闭/移出驻留：`dismiss_conversation { id, withFinishedSubagents?, force?, owner? }`（点击后乐观 `optimistic_delete_session` 摘行）；
  - 子代理专属：`detach_subagent { id, path?, engine? }`（子代理脱离父会话独立成行）、`dismiss_finished_subagents { parentId? }`（批量收起已完成子代理）、`stop_subagent { id }`；
  - 删除：`delete_session { path, engine? }`；
  - 跨端问卷查看：`peek_elsewhere_question { owner, id }`；
  - 另有 `fork_session`、`rollback_session` 等在会话/右键其他入口（不在该菜单 5 个 pin/detach 字面量内）。

### 5.3 分页与请求回执（单帧循环，没有 requestId）

- 客户端发 `list_sessions { path?, limit? }`（`shared/protocol-client-messages.ts:269`）或 `list_projects`（`:275`）。
- 服务端 `dispatch-domain-handlers.ts:779`：若带 `limit` 调 `cs.setSessionListLimit(path ?? cwd, limit)`（夹在 `[20, 5000]`，默认 20，存于每客户端的 `runtime.sessionLimits` Map）→ 触发 `refreshSessions()` / `pushSessionsForCwd` 扫盘（`host-frames.ts:26-108`，扫盘合并 `scanJobs` + 代次 `beginSessionScan` 丢弃过期扫描结果）→ **只回 `session_rows` 帧**，`hasMore` 由扫到的总数与当前 limit 对比得出（`domains/history/limit.ts`）。
- 前端「显示更多」（`ProjectsSection.tsx:972-978`）递增可见条数并重新发 `list_sessions { path, limit: Math.max(20, nextVisible + 10) }`。
- **回执判定在 `web/src/use-session-list-requests.ts`**：客户端维护「按项目路径」的在飞表（20s 超时），以**下一次到达的该项目 `sessionRows[key].rows` 引用不同于基线**作为「请求已完成」的唯一信号。代码注释明确承认：**没有请求号，同一项目两个不同 limit 的并发请求会互相结账**（`limit` 相同去重、不同放行）。这就是 `session_rows` 兼作行数据与分页回执耦合的直接体现。
- 删除/移除项目另有乐观 action：`optimistic_delete_session`（按 address 或 key.id 摘除各项目行）、`optimistic_delete_project_sessions`（清空某项目行数组）。

### 5.4 搜索

- 侧栏内即时过滤为前端本地过滤；全局/服务端搜索发 `search_sessions`（协议 :272，`query, limit?`），服务端由 `MultiEngineBroker` 聚合各引擎回包后回 `session_search_results`（协议 server :321），前端 reducer 存入 `state.sessionSearch`（action type 名为 `session_search_result`）。

### 5.5 工作区与切换的耦合

- `set_cwd`（切工作区根）会改变当前活动会话归属，并触发对应项目历史列表刷新；服务端在 `forward.ts:120` 于 `set_cwd`/`switch_session`/`new_chat` 前关闭当前共享视图附着。
- `switch_worktree`（切工作树）与 `switch_engine`（切前台引擎）在协议与 `forward.ts` 中存在（`set_workspace_roots` 不在协议字面量中）。跨项目点会话时若前端先发 `set_cwd` 再发 `switch_session`，会产生两个独立的导航 op（`kind: "cwd"` 与 `kind: "session"`），两者在 `send.ts` 里互不视为过期，容易出现「cwd 已切到 B、会话仍停在 A」的中间态。

---

## 6. 会话窗口内部（对话进行中）功能与数据挂载

这些能力**不该被「对话列表管理模块」直接吞进列表状态**，但列表状态必须与它们的 id 对齐：

1. **转录快照与流式增量**：`snapshot`（全量 `UiState`）/ `snapshot_delta`（增量，带 `baseRev`/`rev` 严格对齐）。`UiState` 里挂：消息列表、正在流式消息、plan 状态、goal 状态（`GoalStatus`）、`stats.contextUsage`（上下文用量与分类占比）、`sharedConversation` 标记、模型/权限模式等。
2. **轮次投递**：唯一喂轮出口 `server/core/runtime/session-turns.ts`；压缩门/入站队列 `server/core/runtime/domains/turns/gate.ts`；流式插队 `queueMode: "steer"` 与排队 `followUp`。
   - 前端乐观队列在 `web/src/optimistic-queue.ts`（不是 `state/chat/` 下），echo id 前缀 `"echo-"`、15s TTL（排队项 10min）、以 `clientId` 与服务器队列项幂等对账，失败发 `optimistic_queue_clear`；撤回队列项走本地/HTTP（`shared/queue-utils.js`），**没有 WS `queue_remove` 消息**。
3. **草稿**：跨端草稿同步走 **HTTP + localStorage**（`web/src/features/composer/use-composer-draft.ts` + `domains/sessions/state.ts` 的 `saveDraft`），失焦 flush；**没有 WS `draft_update` 消息**。
4. **中断**：`abort` 同时打断会话轮和（`queueMicrotask`）压缩（`dispatch-domain-handlers.ts:739`）；`abort_bash` 单独中断 bash。
5. **树导航 `/tree`**：`get_session_tree` 只读返回 `session_tree`；`navigate_session_tree` 移动 leaf，可 `summarize: true` 写分支摘要并带 `customInstructions`；pi SDK 底层 `navigateTree` 自带流式/压缩期拒绝。
6. **分支与回滚**：`fork_session`（从 entry 新建分叉会话）、`rollback_session`（移动 leaf 回退，后续对话进新分支）、`rollback_code`、`edit_message`（编辑重跑）、`delete_message`（删分支段），核心在 `domains/turns/edits.ts`。
7. **压缩**：`/compact` slash 或前端 `send.ts` 的 `compact` 动作 → `manual-compaction.ts`（带空闲超时与串行收口）；压缩前消息查看走 `compacted-history.ts` + 前端 `compacted-history-state.ts`（**没有 `get_compacted_messages` WS 消息**）。
8. **挂起交互跨会话保留**：`question_pending` / `tool_approval_pending` / `global_interactions` 由 `frames/interactions.ts` 按 `sessionId` 隔离写入 pending 状态；切换会话 A→B 时 A 的问题/审批留在 A 名下，回来后仍可见可答；另有服务端 `global-interactions.ts` 做进程级互斥。

---

## 7. 生命周期与状态机核心规则（重构不可破坏的红线与既有原则）

来源：`design/2026-12-24-conversation-state-sync.md`（现状已定原则）与 AGENTS.md：

1. **4 张概念状态表分离**（代码里已部分实现，需保留边界）：
   - `EngineRunState`（引擎真实运行态，单源在引擎/驱动侧）；
   - `SeatRoute`（归属、租约、seat 位置，universal `seat` 体系）；
   - `ClientView`（某客户端当前在看哪个会话 + 持有的快照基线 `rev`）；
   - `ClientNavIntent`（在飞跳转目标/代次，`navigation-ops.ts` 的 `opId + expected` 验证回包）。
     原则：**不把四者塞进同一个枚举或用界面 `sending` 代替运行态**。切会话时清理的是旧 `ClientView` 的渲染与在途提示，不是杀引擎运行；旧会话迟到帧靠「会话身份隔离 + rev 代次」挡住。
2. **唯一喂轮 / 唯一出帧**：喂轮只走 `session-turns.ts`；快照出帧只走 `domains/snapshots/channel.ts`（SnapshotChannel）。会话列表行帧与快照帧是两条不同通道。
3. **单行不变量**：一条会话一行（`SessionKey` 唯一）；排序唯一用 `editedAt`；`address`（转录路径）只做 UI 展示/定位文件，不做身份。
4. **安全与渠道边界**：渠道会话禁止过户；口令/URL 规则与对话无关模块不耦合；子代理/会话树切换的持久化与运行隔离由 SDK/引擎保证。
5. **多引擎**：前台引擎（`activeEngine`）决定哪些 `snapshot`/`prompt` 直达当前对话窗口；非前台引擎只贡献列表行（`session_rows`）和全局交互/错误通知（`global_interactions`、带 `global:true` 的 question/approval、`notice` error）。这一点是现有 `multi-engine.ts` 稳定的边界，重构对话管理时不能破坏「非前台引擎快照不灌进当前窗口」。

---

## 8. 基于盘点看到的 5 个结构性张力（后续设计要解的真问题）

1. **身份三轨制没合拢**：`SessionKey.id`（pi=UUID/sessionId，universal=会话 id）、`handleId`（`c-N`）、共享/others 的 `elsewhere` 标识。行模型已统一用 `SessionKey`，但**打开/激活态（`activeConversationId`）、点击命令、父子 `lineage`（跨端时拿 `parentId` 局部 `c-N` 对 `key.id`）还在用 `c-N`**。`handleId` 注释写明「P2 删」，实际 P2 后仍因 `session_command` 未实现而保留。
2. **`session_rows` 帧职责超载 + 前端派生状态混杂**：`session_rows` 同时改 `sessionRows[project]`、`activeConversationId`、`elsewhere`，于是前端 reducer 必须用 `stateFromCache`（乐观缓存）和 `state.sharedConversation`（共享态）两个启发式条件去「猜」要不要信任帧里的 `activeId`；`navigation-ops` 也要识别 `session_rows` 作为导航落地证据（`catalog.ts:61,95`）。
3. **切换命令在客户端做分布式事务编排**：一次跨项目点击别处会话，客户端可能发出 `set_cwd` + `switch_session` / `open_shared_conversation` + 本地 reducer 状态假设。`send.ts` 里 `cwd` op 与 `session` op 互相不算 stale、`includes` 子串匹配兜底，都是客户端替服务端做决策的表现。**切换决策（本地切 / 跨项目切 cwd 后切 / 走共享附着 / 走过户）本质上是服务端根据会话事实能唯一判定的事。**
4. **草稿/未落盘行的身份漂移与「空白会话不出行」规则边界**：内存草稿在拿到 `sessionId` 或落盘前后 `key.id` 可能变（`c-N` → UUID），这是「草稿行闪一下消失/重排/树折叠状态丢」类 bug 的根源。`persisted:false` 与 `ephemeral` 已正交分离（好设计，必须保留），缺的是**草稿 key 从创建起就稳定为最终 `SessionKey.id`**。
5. **两套「别处会话」合并逻辑并存**：服务端 `session-frame.ts` 已经在把 `elsewhere` 合成 `SessionRow` 塞进 `rows`；同时帧里**又把原始 `elsewhere` 数组原样发给前端**，前端还保留 `state.elsewhere` 并在部分投影（`session-rows-split.ts`）里再参与拆分/合并。同一份事实两个出口（行内 `activity.elsewhere` + 帧上 `elsewhere` 字段），这正是双行、合并丢行、`limit` 截断后被重新塞回问题的温床。ACP 会话在项目树下的归属（并行议题）也卡在这里——项目归属必须在服务端投影成唯一 `row.project` / 归属桶，前端不再按旁表二次归类。

---

## 9. 补充核实结论（前文待定项已全部核实）

1. **分页保留**：前端 `reducer/sessions.ts:29` 对非缓存窗口的 `session_rows` 就是 `state.sessionRows[projectKey] = { rows: action.rows, ...(action.hasMore ? { hasMore: true } : {}) }` **整体覆盖且只在有 `hasMore` 时写 true**（没有 `hasMore` 时会把旧的 `hasMore` 属性删掉，即重置为 undefined/false）；本地行先在服务端 `session-frame.ts` 按 `limit` 截断再合并 elsewhere 合成行，这正是越界行变成 elsewhere 合成行 / 已加载窗口被顶掉的原因。
2. **过户消息真实字面量**：就是 `take_over_conversation`，字段 `{ owner, id }`，在 `forward.ts:306` 调 `service.takeOverConversation(clientId, msg.owner, msg.id)`（非 pi 引擎直接回「不支持过户，请用 pi 引擎」）。不存在 `take_over_owner` 消息。
3. **原生 CLI 行**：
   - 行点击高亮判断在 `ConversationRow.tsx:390`：`activeConversationId === v.id || activeConversationId === v.sessionId`（在 `elsewhere` 分支之后又算的 `active`，不是共享/elsewhere 视图单独判）；
   - CLI 状态来自 `nativeCliRowState(v.nativeCli, v.error)`（`busy` / `waiting` / `ended`），其中 `waiting` 会映射为行上 `question` 状态点（`:401`）；`v.nativeCli` 上带 `status.lastActivityAt / updatedAt / phase / error`；
   - `ConversationRow.tsx:123` 还会用 `nativeCli.status` 的 `lastActivityAt/updatedAt` 与 `matchedModified` 混入展示时间——**行展示时间/排序时间的地方混了 `cliActivity` 与 `matchedModified`**，绕过了 `SessionRow.editedAt` 唯一排序键原则。
4. **universal 行构建**：universal 各席位引擎同样通过 `emitPiShadowSessionRows` 同型的 `type: "session_rows"` 内部帧上报（`handleId` 为席位会话 id、`address` 大多省略或等于 `key.id`），由 `multi-engine.ts` 按 engine+project 合并；`handleId` 在 universal 行里基本未被服务端填充（grep `handleId` 在 `server/universal/` 无业务命中），`SessionRow` 注释「`handleId` 只在 `resident` 时有意义」实际在 universal 上经常缺失——**任何依赖 `handleId` 的命令对 universal 都不通用，必须统一按 `key` 定位**。
5. **其他与列表联动的工作区消息**：`switch_worktree`（切工作树）、`new_cli_chat`（新建 CLI 对话）、`switch_engine`（切前台引擎）、`terminal_cli_control` / `terminal_cli_paste`（终端内 CLI 会话联动）都在协议里存在，切换会话时与 `set_cwd` 存在潜在交叉。

## 10. 对子代理幻觉报告的最终核验备忘（设计时不必再查）

- **universal 侧身份与标题双源问题在当前 HEAD 已收口**：`universal/session-rows.ts:52` 的行 `key` 就是 `sessionKeyOf(engine, conv.id)`（非 `driverSessionId`）；`universal/session-list.ts:64` 注释明确「标题只认会话存储 `title`，不再从 `client-state.json` 双写取覆盖值」；`pinConversation` 写 `conv.pinned`（`session-list.ts:262`）。
- **所谓「`session_list` 帧、`computeSidebarModel`、`envFilter`、WS `queue_remove` / `draft_update` / `get_compacted_messages` 消息」均不在当前代码库中**。真实的分页回执耦合在 `use-session-list-requests.ts` 用 `sessionRows` 引用变化判断请求完成（详见 §5.3）；真实菜单动作字面量见 §5.2。
