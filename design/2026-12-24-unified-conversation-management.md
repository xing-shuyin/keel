# 统一对话管理模块设计（完成单源行模型的后半截）

> 状态：提案（调研依据见 [`2026-12-24-conversation-domain-inventory.md`](./2026-12-24-conversation-domain-inventory.md)；bug 实证见 `docs/archive/reviews/2026-12-24-conversation-bug-audit.md`）。
> 日期：2026-12-24

## 一、背景与问题

`design/2026-12-22-session-row-unification.md` 已经完成了「一条会话一行」的前半截：`shared/session.ts` 定义了唯一的 `SessionKey { engine, id }` 与 `SessionRow`，前端历史与运行行统一由 `session_rows` 帧投影，`web/src/state/chat/navigation-ops/` 提供在飞切换状态机，服务端有 `workspace-queue.ts` 串行队列和代次跳过机制。

但后半截没收尾，形成四组结构性张力（事实均已在源码核实）：

1. **命令没统一，身份三轨制**：
   - 同一「打开一行」动作在前端分裂为 `switch_conversation { id: "c-N" }`（驻留行）、`switch_session { path: v.address }`（历史行）、`open_shared_conversation { owner, id }`（别处行）、`open_scheduled_conversation`（定时任务行）、`take_over_conversation { owner, id }`（过户）。
   - 同一管理动作分双轨：置顶/改名各有两套（`pin_session { path }` vs `pin_conversation { id }`，`rename_session { path }` vs `rename_conversation { id, label }`）。
   - `SessionRow.handleId`（驻留句柄 `c-N`）注释写明「P2 统一成 `session_command{key}` 后删除」，实际 `session_command` 类型已定义但零接线，前端高亮与 reducer 仍认 `activeConversationId`（本地 `c-N` 或远端共享句柄），而 `row.key.id` 是 UUID/sessionId/universal conv.id。
2. **`session_rows` 一帧四用**：
   - 同时携带 `{ project, rows, hasMore?, elsewhere, activeId }`。前端 reducer 必须靠 `stateFromCache`（乐观缓存）与 `state.sharedConversation`（共享视图）两个启发式特判去猜该不该信帧里的 `activeId`；`navigation-ops` 把 `msg.activeId` 当切换落地证据（`catalog.ts:95`）。
   - `elsewhere` 同时以合成行（`row.activity.elsewhere`）和旁表 `state.elsewhere` 两种形式存在，前端 `session-rows-split.ts` 又按 `r.id` / `parentConvId` 二次拆分——同一个事实两处出口。
3. **跨项目切换在客户端做分布式事务编排**：
   - 前端把跨项目点击拆成 `set_cwd`（`kind: "cwd"` op）+ `switch_session`（`kind: "session"` op）两条消息；`send.ts` 明确让 cwd op 不算 `stateIsStale`，又用双向 `includes` 做 `matchesCurrent` 兜底。服务端 `workspace-queue.ts` 的 `claimWorkspaceTarget` 序号去重只接在 `set_cwd` 上，`switch_session` 入队 `runWorkspaceCommand` 时**没领序号、也没跳过已被更新点击顶掉的中间目标**。
4. **身份漂移与回执缺关联**：
   - 纯内存草稿行若 `key.id` 先取临时 `c-N` 或从 `sessionFile` 正则提取 UUID，落盘后 key 改变导致行跳动/树重挂。
   - 分页回执（`use-session-list-requests.ts`）靠「下一次 `sessionRows[key].rows` 引用变化」判断 `list_sessions` 完成，无请求号，同项目并发请求互相结账。
   - `session-frame.ts` 里 `buildSessionRows` 按标题合并 elsewhere（同名串行）、先 `limit` 截断再合 elsewhere（越界运行会话被拆成双行或生成 unstable `handleId` 合成行），加上 `includeElsewhere` 配置项让「同一份历史在不同配置开关下形态不同」（已实证默认配置下另建合成行）。

## 二、方案

### 2.1 总原则：接着做完单源，不推翻重来

**「一个会话只有一个稳定 `SessionKey`；命令只带 `key` 与 `requestId` 发给服务端；服务端统一串行决定怎么切；行列表只走 `session_rows`，当前视图只走 `view_changed` / 快照。」**

不把轮次、队列、审批、压缩、树导航塞进列表模块（它们继续按现有 `cs` 会话状态与快照机制工作），只统一**会话列表的事实投影、行身份、打开/关闭/管理命令和导航视图状态**。

```mermaid
flowchart TD
  subgraph Web[前端]
    UI[侧栏行 / 搜索结果 / 全局入口] -->|open_session_command { key, requestId }| API[命令发送 actions]
    UI -->|management session_command { key, op }| API
    API --> NOPS[NavigationOps 在飞状态机<br/>判据只看 requestId 回执与目标帧]
    SR[session_rows 帧] --> ROWSTORE[行存储 sessionRowsByProject]
    SC[snapshot / shared_opened 帧<br/>带 activeKey: SessionKey] --> VIEWSTORE[当前视图 activeSessionKey]
  end
  subgraph Server[服务端]
    CMD[统一命令入口<br/>conversation-manager] --> Q[workspace-queue 串行队列<br/>open 领代次跳过过期中间项]
    Q --> RESOLVE[按 SessionKey 解析<br/>别名表: handleId / 路径 / UUID / conv.id]
    RESOLVE --> DECIDE{该会话此刻在哪}
    DECIDE -->|本端可开| LOCAL[切工作区若需要 + switchSession/switchConversation]
    DECIDE -->|别处持有| SHARED[附着共享 openSharedConversation]
    DECIDE -->|显式取权| TAKEOVER[takeOverConversation]
    LOCAL --> ACK[session_command_result { requestId, ok, key, mode }<br/>+ 正常 snapshot 快照]
    SHARED --> ACK2[session_command_result ok<br/>+ 带 sharedConversation 的快照]
    IDX[各引擎事实源 pi / universal / CLI] --> MERGE[统一行投影器<br/>单一合并顺序与 key 归一]
    MERGE --> SR
  end
```

### 2.2 统一身份与别名解析（`SessionKey` 唯一身份，`key.id` 永不漂移）

**1. `key.id` 的取值单源化（按引擎固定规则）**：

- `pi`：落盘会话 = JSONL header 的稳定 sessionId（当前 `entry.id`）；**未落盘的新会话/草稿在创建 `Conversation` 时就把其永久 UUID 定为 `key.id`**（已实测验证：pi SDK `SessionManager.inMemory()` 在内存创建时即生成稳定 `getSessionId()` UUID，`getHeader().id` 与之相等；只需保证 `ConversationFrameFact.sessionId` 在建会话时即填入该 UUID，不让 `piSessionIdOfFact` 退化到 `fact.id`（`c-N`））。落盘前后 `key.id` 不变，彻底消除草稿行闪变。`persisted` 只表示盘上有没有文件，`ephemeral` 只表示用户显式临时会话（现有正交语义保留）。
- `universal`（含各驱动与 ACP）：`key.id = conv.id`（宿主会话 id，与 `universal/session-rows.ts:52` 现状一致）；`driverSessionId`（ACP 外部 session id）登记进服务端**别名表**，不放进 `key.id`。
- 原生 CLI 行：底层仍是 pi jsonl，沿用 pi sessionId 加 `badges.nativeCli`（现状保留）。

**2. 服务端唯一别名解析器（`resolveSessionKey`）**：
收敛在对话管理模块（`server/core/runtime/conversation-manager/`）内，负责把外部传入或内部遗留的任意标识翻译成 `SessionKey`，但**对外协议只收 `SessionKey` 或明确的 `{ kind: "path", path }` 导入式定位（仅兼容旧入口）**：

- 建立 `Map<alias, SessionKey>`（字符串索引键统一 `${engine}:${id.toLowerCase()}`）：收录 `key.id`、`handleId`（`c-N`）、`address`（转录绝对路径，归一化分隔符/大小写）、universal `driverSessionId`。
- 别名随驻留会话释放而清理，**禁止 `sessionFile.includes(key)` 或 `id.includes(other)` 子串兜底**（当前 `shared-conversation.ts:63` 和 `navigation-ops/catalog.ts:48` 的子串匹配正是误切根源）。
- 解析失败返回明确错误码 `session_not_found`，绝不再退化到 `activeId` 旧会话或 `activeCwd` 下找同名。

**3. `handleId` 退场**：
`SessionRow.handleId` 保留到迁移末期作兼容字段，但新前端一律不读。所有行内动作（重命名、置顶、关闭、删除、fork、detach 等）改走 `SessionCommand { key, op }`。

### 2.3 统一命令协议（只加窄字段，扩展现有 `SessionCommand`）

在 `shared/session.ts` 上扩展（协议 bump 版本）：

```ts
// 1. 管理动作：key 取代 path / id 双轨
export type SessionCommandOp =
	| "close" // 移出驻留（替代 dismiss_conversation / close_session）
	| "delete" // 删会话（替代 delete_session / delete_conversation，服务端按引擎分派）
	| "rename" // 改名（统一写该引擎权威 title，不再区分 *_session / *_conversation）
	| "pin"
	| "unpin" // 置顶（统一写 sidecar / conv.pinned 同一入口）
	| "persist" // 临时转正式（persist_conversation）
	| "detach" // 子代理脱离独立（detach_subagent）
	| "dismiss_finished"; // 批量收起已完成子代理（带 key 指定父）

export interface SessionCommand {
	type: "session_command";
	key: SessionKey; // dismiss_finished 时 key 指父会话
	op: SessionCommandOp;
	requestId?: string; // 有则回 session_command_result
	name?: string;
	pinned?: boolean;
}

// 2. 打开会话：服务端唯一决策本地切 / 跨项目 / 共享附着 / 过户
export interface OpenSessionCommand {
	type: "open_session_command";
	key: SessionKey; // 唯一目标标识；特殊地址查找先由前端或搜索接口带 address 补全
	/** 打开方式提示，默认 auto：服务端按归属与占用事实决定。 */
	mode?: "auto" | "shared" | "takeover";
	/** 只读提示（仅 mode=shared 时有意义）；默认 false 走共享租约设计。 */
	readOnly?: boolean;
	/** 幂等回执关联号：前端 NavigationOps 凭它认终态，不再猜快照 id。 */
	requestId: string;
	/** 搜索跳转锚点等只读展示参数（透传进快照/前端定位，不参与身份判断）。 */
	anchor?: { messageId?: string; timestamp?: number };
}

export interface SessionCommandResult {
	type: "session_command_result";
	requestId: string;
	ok: boolean;
	key: SessionKey;
	/** open 时实际采用的方式，供前端决定展示文案或是否需要脱离共享视图。 */
	mode?: "local" | "shared" | "takeover";
	code?: "session_not_found" | "engine_unsupported" | "forbidden_channel" | "workspace_unavailable" | "busy" | "error";
	error?: string;
}

// 3. 当前视图归属单独成帧（替代 session_rows.activeId 与快照里的猜测）
export interface ViewChangedFrame {
	type: "view_changed";
	/** 当前活动视图对应的稳定会话键；空白未落盘草稿也有稳定 key。 */
	activeKey?: SessionKey;
	/** 当前视图是否附着在别处共享会话（不依赖推断）。 */
	shared?: { owner: string; key: SessionKey; readOnly: boolean };
	/** 与快照 rev 对齐：本视图当前快照基线 rev（供 delta 对账）。 */
	rev?: number;
}
```

- **兼容**：`switch_session`、`switch_conversation`、`pin_session`/`pin_conversation`、`rename_*` 保留为旧客户端入口，服务端全部转发到同一个 `ConversationManager` 执行器（`switch_session { path }` 仅作为入站适配先经别名表把 path 解析成 `SessionKey`，再走统一流程；`open_shared_conversation` 转发到 `OpenSessionCommand` 的 `mode: "shared"`）。前端新代码只发新命令。
- **`openSession` 在 `mode: "auto"` 下服务端决策规则（固定优先级）**：
  1. `key` 指向的会话当前已被本客户端附着为共享视图且就是同一会话 → no-op 幂等回 `ok: true, mode: "shared"`（不重新订阅、不清草稿）。
  2. 本端可直接打开（本地驻留句柄、本端持有租约、或未被别人占用）→ 进入 `runWorkspaceCommand` 串行队列执行：
     - 领 `claimWorkspaceTarget` 序号（扩展现有机制，不只为 `set_cwd` 用）：出队时若序号已过期且后面还有新的 `open` 目标，**直接跳过中间项**回 `ok: true`（标记 superseded 可选，前端由新 op 顶掉旧 op）；
     - 若 `conv.cwd` 与当前 `cwd` 不同：先调统一工作区切换（复用现有跨项目 cwd 同步与文件树刷新）再切会话；切失败回 `workspace_unavailable`；
     - 若目标已在本地驻留：调 `switchConversation(convId)`；否则按 `SessionKey`（pi 用 `sessionFile`/`sessionId` 精确开，universal 用 `conv.id` 精确 resume）打开。
     - 全程关闭旧的非本目标共享附着（复用 `closeSharedConversation`，且只保留本次目标的附着）。
  3. `key` 由别的 owner 持有（跨进程/跨端占用、或本端被别的 clientId 占用）：
     - `mode === "takeover"`：走 `takeOverConversation`（拒绝规则照旧：渠道会话禁止过户、owner 是自己提示「已在此处」），成功后切到本地会话，`mode: "takeover"`。
     - `mode === "auto"` 或 `"shared"`：走 `openSharedConversation`（`mode: "auto"` 默认用可写共享设计，不再前端猜 `readOnly`；若目标行处于离线 `elsewhereOffline` 或伪 owner 不支持共享时，回明确 `engine_unsupported` / `workspace_unavailable` 或提供只读预览提示，不静默失败）。
- **打开完成后的权威状态**：执行器切完后发出 `ViewChangedFrame`（含 `activeKey` 与 `rev`），紧跟或随附正常 `snapshot`（共享视图则快照带 `state.sharedConversation`），最后发 `session_command_result` 终态回执。`SessionCommandResult` 与 `ViewChangedFrame` 是导航落地的唯一判据。

### 2.4 `session_rows` 纯净化：行列表与视图/旁表脱钩

**1. 服务端行投影收口**：

- 所有引擎统一只往 `SessionIndex`（`server/session-index.ts`）的 `SessionRecord` 喂事实，`session_rows` 由唯一的 `emitSessionRows` 组装：
  - **先合并后截断**：本地记录（盘上扫盘结果 + 内存草稿 facts）与跨端 elsewhere **先按同一稳定 `SessionKey` 合并去重、排好父子关系（lineage）**，再按项目 `limit` 截取窗口；`limit` 只截历史展示，**活跃/运行中的行（驻留行、正在 elsewhere 运行的行）不参与 limit 截断，始终优先保留**——从根上消灭 `limit` 截断后再塞 elsewhere 合成行的双行问题。
  - **删除 `byTitle` 匹配合并**（`session-frame.ts:118-119`）：跨端行合并只认精确 `SessionKey`（或已知同一 `address` 映射到同一 `SessionKey`），没有身份匹配就独立成行。
  - **父子 key 统一**：`lineage.parent` 始终是父会话的 `SessionKey`（`{ engine, id }`）。跨端 `ElsewhereRunning.parentId` 若来自持有方局部 `c-N`，持有方上报时就携带 `parentSessionKey`（协议 `ElsewhereRunning` 扩展可选字段），服务端转成 `SessionKey`；实在解析不到父行 key 时把该子行挂在顶层并标 `orphan`（用 `depth: 1` 或省略 `lineage.parent`），**不静默过滤掉运行中的子行**（去掉 `kept` 丢行逻辑）。
- **`session_rows` 帧只留 `{ type, project, rows, hasMore?, nextBefore? }`**：
  - 删掉帧上的 `elsewhere` 字段（elsewhere 已全部体现在 `row.activity.elsewhere` 中）；
  - 删掉帧上的 `activeId` 字段（当前视图改由 `ViewChangedFrame` / 快照携带 `activeKey` 告知）；
  - 删掉 `buildSessionRows` 的 `includeElsewhere` 双路径开关（`session-rows.ts` 统一处理）；
  - `hasMore` 明确语义：表示「该项目的扫盘结果在该窗口之外还有未包含历史」，前端不得把未收到 `hasMore` 当 false 清空（除非权威完整帧明确为 false）。

**2. 前端列表状态收敛**：

- `state.sessionRows` 只存 `{ [projectKey]: { rows, hasMore? } }`。
- 删除 `state.elsewhere`（或仅保留作内部调试快照，侧栏模型与行点击不再读它；`session-rows-split.ts` 简化为纯按 `SessionRow.lineage` 的树投影，父子匹配统一用 `sessionKeyId`）。
- `activeConversationId`（`c-N`）降级为「当前快照内部句柄」仅供仍需它的旧内部逻辑使用；侧栏高亮（`ConversationRow`）、共享附着判断统一改读 **`state.activeSessionKey`**（由 `view_changed` 与快照显式字段共同更新）。在 `UiState` 增加可选 `sessionKey?: SessionKey` 字段，使 `applySnapshot` 天然维护当前视图的 key，无需额外等一帧。

### 2.5 前端 NavigationOps 与分页回执解耦

**1. 导航状态机（`web/src/state/chat/navigation-ops/`）**：

- `NavKind` 收敛：保留 `"cwd"`（用户显式只切目录）、`"session"`（统一打开任意行，不再区分 session / conversation / new_chat 三种拼法；新建会话可暂保留 `"new_chat"` 但最终也归一为带 `cwd` 的 `open_session_command` 或新建命令）。
- 不再发 `set_cwd` + `switch_session` 两条消息：**跨项目打开只发一条 `open_session_command`**（cwd 切换在服务端 `runWorkspaceCommand` 内完成）。
- `catalog.ts` 的 `sameIdentity` **删掉 `includes` 双向子串匹配**，改为：快照 `msg.state.sessionKey`（或 `session_command_result` 的 `key`）与目标 `SessionKey` 精确相等（`sameSessionKey`）。
- `landed` 判据改为显式两阶段：
  - 失败即终态：收到匹配 `requestId` 的 `session_command_result { ok: false }` 或同 `requestId` 的 `transition_progress(phase:"error")` → `failed`；
  - 成功落地：收到匹配 `requestId` 的 `session_command_result { ok: true }` **且**（收到快照且 `sessionKey` 匹配目标）→ `done`。若 snapshot 先于 result 到达，`NavigationOps` 记录该 requestId 的 snapshot 已到标记，result 到达即 settle，**不再依赖 180ms 猜测或 `session_rows.activeId` 判断**。
- `kind: "cwd"` 与 `open_session_command` 互斥同槽：用户连点跨项目行时，后一个 `open_session_command` 按现有机制 `supersede` 前一个 op，但**旧 op 的服务端执行若已进入队列，服务端凭 `claimWorkspaceTarget` 序号跳过过期 cwd/切换**，不会把界面拉回旧项目。

**2. 分页与 `list_sessions` 回执关联**：

- 给 `list_sessions` 增加可选 `requestId`；服务端出 `session_rows` 时透传可选 `requestId`（由本次触发扫盘的请求带回；自动补推不带）。
- `use-session-list-requests.ts` 改为按 `requestId`（无 requestId 的自动推帧则不触发 request resolve，仅更新数据）结账；同项目新请求 supersede 旧 pending 请求，超时保留但只清自己的 pending 项。
- 「显示更多」只改本地可见行数，若需要扫盘则发带新 `requestId` 和更大 `limit` 的 `list_sessions`；在飞的旧 `list_sessions` 回包不会把新窗口冲小（服务端出帧闸 `shouldDeliverSessionFrame` 已有代次判断，按项目+limit 高水位或 requestId 保护）。

### 2.6 服务端模块落点与边界（高内聚低耦合）

新建目录 **`server/core/runtime/conversation-manager/`**（服务端对话管理模块唯一单源）：

- `index.ts`：导出 `createConversationManager(deps)`，不反向依赖 `multi-engine.ts` 具体 broker 实现，只通过窄接口 `ManagerPorts` 交互。
- `keys.ts`：别名表 `registerAlias(alias, key)` / `resolveKey(ref)` / `evictAlias`；禁止 `includes`。
- `open.ts`：实现 §2.3 的 `open` 决策器（`mode` 解析 + 本地/共享/过户分派），通过 `runWorkspaceCommand` 串行化。
- `manage.ts`：实现 `SessionCommand` 的 `close/delete/rename/pin/persist/detach/dismiss_finished` 按 `key.engine` 与注册表分派到对应引擎的执行函数（pi → `session-management.ts` / `domains/sessions/admin.ts` 等；universal → `conversation-meta.ts` / `conversation-removal.ts` / `pinConversation`），统一回执 `session_command_result`。
- `rows.ts`（或收敛改造现有 `server/session-frame.ts` + `app/session-rows.ts`）：唯一 `SessionRow[]` 组装纯函数。纯函数可单测，不直接持 socket。
- `session-rows.ts` 的 `piRowFromRecord` 与 `session-frame.ts` 的 `buildSessionRows` 合并为**一份行转换函数**（消除现在两套各自写 `handleId`/`badges`/`activity` 的重复实现）。

**分层与红线**：

- `conversation-manager` 属于 `server/core/runtime/`，只依赖 domains 与窄接口；前端 `web/` 只发 `shared/` 协议命令，不 import 服务端文件。
- 不碰 `session-turns.ts`（喂轮）、`gate.ts`（压缩门）、`SnapshotChannel`（会话内快照增量基线机制，除了 `UiState` 加一个可选 `sessionKey` 字段，出帧仍走 channel）。
- `take_over_conversation` 的「渠道会话禁止过户」等红线原样保留在过户执行器里，命令层不得绕过。

## 三、成本与取舍

1. **不选「全新一套 `ConversationKey` 字符串模型」而沿用 `SessionKey` 的原因**：`SessionKey { engine, id }` 已是 `shared/session.ts` 事实标准，且有 `sessionKeyId` / `sameSessionKey` 单源判等；另起模型会制造第三轮迁移。
2. **不保留 `address`（文件路径）作为命令入参的原因**：universal 行的 `address` 是目录甚至省略，路径只适用于 pi；统一用 `SessionKey` 后，行点击永远不需要猜传 `path` 还是 `id`。代价是**历史行点击时需要前端已有该行的 `SessionKey`**（`session_rows` 已下发每行 `key`，天然满足；搜索 `SessionSummary` 结果补带 `engine` 与稳定 `id` 即可构造 `SessionKey`）。
3. **删 `session_rows.elsewhere` 和 `activeId` 的兼容性成本**：属于破坏性协议变更，需同步升 `PROTOCOL_VERSION`。过渡期服务端可在旧前端字段上双写一个版本或按协议版本裁剪（服务端已知 client 协议版本时），一个迭代后删除。为了简洁，建议 Web 前后端同仓同步发布，直接切换并在服务端过渡期保留旧命令入口转发（旧命令入口只是薄适配层，不是第二份业务实现）。
4. **统一 `open` 由服务端决定共享附着 vs 本地切的好处**：前端不再感知「持有方是谁、该传局部 `c-2` 还是 UUID」，跨端重连后 `owner` 变了也由服务端实时解析；代价是打开前先做一次服务端解析（毫秒级内存查找），远小于跨项目扫盘和切换的开销。
5. **`mode: "auto"` 默认共享可写（`readOnly: false`）**：遵循 `2026-12-22-shared-conversation-control-lease.md` 的既定产品原则（共享默认可写、控制租约管并发写），不额外发明前端弹窗确认。

## 四、不变量与守卫

| 不变量                                                                                                        | 守卫方式（测试/静态检查）                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 会话行身份唯一且稳定：同一底层会话在落盘前后、重连前后 `sessionKeyId(row.key)` 不变，不与另一行重复        | `conversation-manager/keys.test.ts` + `rows.test.ts`（草稿创建→落盘前后 key 不变；同名不同会话不合并）                                                   |
| 2. 身份比较全等，禁止 `includes` 子串匹配                                                                     | `keys.ts` 单测（`"sess-10"` 不命中 `"sess-100"`）；静态 lint/test 检查 `conversation-manager/` 与 `navigation-ops/catalog.ts` 无 `.includes(` 做 id 判等 |
| 3. 一次打开只发一条命令，服务端串行执行且过期中间切换被跳过                                                   | `open.test.ts`：mock 慢 cwd 切换，连续 open A→B→C，断言只真正切到 C（A/B 若未开始被代次跳过），且结果回执 `requestId` 一一对应                           |
| 4. 共享视图默认写共享与附着生命周期：切走自动退订旧共享，切到同一共享视图幂等不重订阅                         | 扩展现有 `shared-conversation.test.ts`：附着 S1 → open 本地 S2 断言 S1 viewer 关闭；重复 open S1 两次断言底层 channel 只有一个在推                       |
| 5. `session_rows` 只承担行列表：不再改 `activeConversationId` / `state.elsewhere`                             | reducer 单测：派发带任何遗留字段的 `session_rows` 不改变 `activeSessionKey`；行投影测试覆盖 `limit` 截断下 elsewhere 运行行不丢不双                      |
| 6. 列表只走统一排序与项目归属：侧栏无 `state.elsewhere` 二次合并、无 `cliActivity` 覆盖 `editedAt` 参与排序   | `conversation-order` 与 `features/sidebar/` 测试 + grep 守卫                                                                                             |
| 7. 导航 op 只认 `requestId` 回执与目标 `SessionKey` 快照：迟到旧快照不触发落地、失败 `ok:false` 立即 `failed` | `navigation-ops/` 单测：先收目标 snapshot 后收 result 立即 done；先收 result 后收目标 snapshot 不提前 done；乱序 `key` 不同的 snapshot 不落地            |
| 8. 喂轮/压缩/树导航/渠道禁过户红线不变                                                                        | 现有 `session-turns`、`gate`、`tree`、渠道过户拒绝测试全绿                                                                                               |

## 五、实施步骤

分 5 步，每步独立通过 CI 三连验，可随时合入，不一次切全仓：

### Step 1：纯服务端收敛行投影与 key 稳定性（不改协议消费，零前端风险）

1. 把 `piRowFromRecord`（`session-rows.ts`）与 `buildSessionRows` 的本地行转换收敛成一份行转换函数；统一草稿 `key.id` 取值（优先会话 `sessionId`/创建时 UUID，不以 `c-N` 覆盖）。
2. `session-frame.ts` 去掉 `byTitle` 匹配合并；先合并 elsewhere 再套 `limit`（活跃/运行行豁免截断）；补 `matched` 分支的父子关系；删除 `kept` 静默过滤，父 key 不可解析时降级顶层。
3. 在 `ElsewhereRunning` 增加可选 `parentSessionKey` / `sessionKey`，投影优先使用它。
4. 补全 `rows.test.ts`：同名合并、超 limit 运行行、跨端子代理父子、草稿 key 稳定四组回归测试（把审计报告的 P1-1/P1-4/P1-5/P2-1 在这一步修掉）。

### Step 2：落地 `ConversationManager` 与 `session_command` / `open_session_command` 服务端执行器

1. 建 `server/core/runtime/conversation-manager/`（`keys.ts` / `open.ts` / `manage.ts` / `index.ts`），挂进 `client-runtime` / `core-engine` 的服务装配。
2. 扩展 `shared/session.ts` 与 `shared/protocol-*.ts`：`SessionCommand` 增加 `requestId`、新 op；新增 `open_session_command` 与 `session_command_result`、`view_changed` 帧；`bump` `PROTOCOL_VERSION`。
3. `open` 接 `workspace-queue` 串行队列并启用 `claimWorkspaceTarget` 代次跳过（扩展到 session 切换）；切 cwd 复用现有 workspace switch；共享/过户分派走现有 `openSharedConversation` / `takeOverConversation` 逻辑。
4. 旧命令 `switch_session` / `switch_conversation` / `pin_session` / `pin_conversation` / `rename_session` / `rename_conversation` / `delete_session` 保留薄转发到新执行器（统一走别名解析，把 `session-surface.ts` 的 path 直接切改为经别名表）。
5. 补 `open.test.ts` 与 `manage.test.ts`。

### Step 3：视图状态显式化与 `session_rows` 瘦身（前后端同仓同步切）

1. `UiState` 增加可选 `sessionKey?: SessionKey`（切会话/快照生成处填入真实 `key`）；服务端发 `view_changed`。
2. 从 `session_rows` 帧类型移除 `activeId`、`elsewhere`；同步清理 `client-assembly.ts`、`multi-engine.ts`、`session-frame.ts` 的组装与透传，删除 `includeElsewhere` 配置。
3. 前端新增 `state.activeSessionKey`（由快照 `sessionKey` 和 `view_changed` 维护），`ConversationRow` 高亮与共享态判断改用它；`reducer/sessions.ts` 不再处理 `activeId`/`elsewhere`；删除 `state.elsewhere` 在侧栏的二次消费，简化 `session-rows-split.ts`。

### Step 4：前端命令与导航状态机切到单命令 + `requestId` 终态

1. `actions/send.ts` 或新增 `actions/session-commands.ts`：行点击、全局搜索跳转（远端行也统一用 `open_session_command` 传目标 `key`）、右键菜单管理动作全部改发 `open_session_command` / `session_command`。
2. 简化 `send.ts` 里手写的 `switch_session` / `switch_conversation` 大段 op 分支；删除 `cwd` 与 `session` 两条 op 客户端编排。
3. `navigation-ops/catalog.ts` 改为按 `requestId` + `SessionKey` 精确判 `landed`/`mine`，去掉 `sameIdentity` 的 `includes`；`NavigationOps` 在 op 上下文里记录「目标 snapshot 已到」以处理 result 与 snapshot 的两种到达顺序。
4. `list_sessions` 加 `requestId` 并透传进 `session_rows`，`use-session-list-requests.ts` 改为按 `requestId` 匹配回执。

### Step 5：清理退场与守卫固化

1. 移除 `SessionRow.handleId`（或标 deprecated 并确认零引用后删除），清理前端残余 `c-N` 行 id 假设与 `address` 当身份比较处。
2. 清理不再需要的 `SessionCommand` 空类型壳与旧 `open_shared_conversation` 前端入口；补架构守卫测试（禁 `includes` 判 id、`session_rows` 不携带视图字段）。

## 六、审阅对照（design/README.md 清单）

- **属于哪一层？依赖方向**：`shared/session.ts`（协议与纯 key 工具）← `server/core/runtime/conversation-manager/`（领域模块）← `web/src/state/chat/`（前端消费）。单向依赖，无循环。
- **有没有第二份实现**：消除 `switch_session` vs `switch_conversation` 与 `pin_session` vs `pin_conversation` 的服务端两套分派；合并 `piRowFromRecord` 与 `buildSessionRows` 两份行构造器；`elsewhere` 只保留行内 `activity.elsewhere` 一个投影出口。
- **既有红线**：出帧仍走 SnapshotChannel（仅 `UiState` 多一个 `sessionKey` 字段），喂轮仍走 `session-turns.ts`，渠道会话禁过户保留，`PROTOCOL_VERSION` 同步 bump。
