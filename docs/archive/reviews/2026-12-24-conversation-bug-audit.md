# 对话链路深度审查报告（2026-12-24）

## 审查方式与可信度说明

- 两轮共 9 个只读子代理并行审查（第一轮 5 个因 `workbuddy/kimi-k3.2-flash` 模型额度 429 耗尽未产出；第二轮 4 个换用 `workbuddy-ai/kimi-k3.2-flash` 完成）+ 主代理人工逐行复核。
- 子代理环境缺少 bash 权限且部分文件名靠推断，报告中混有**引用不存在文件/函数的幻觉条目**（已在下文「已排除的误报」列明，切勿据此修改代码）。
- 下文所有「确认问题」均已在当前工作区 HEAD（`607b22ec`）用真实文件路径与行号核实代码逻辑。标注「待验证」的为代码缺陷逻辑成立、但具体线上触发频率取决于调用组合，建议先用最小单测钉住再改。

---

## 一、已确认的 Bug（按严重度排序）

### P1-1. 合成 elsewhere 行用 `sessionId`（UUID）当 `handleId`，前端点击拿它去 `openSharedConversation` 在持有方 registry 里查不到

- **位置**：
  - `server/session-frame.ts:137-141`（`stableId = w.sessionId || ... || \`elsewhere:...\``，合成行 `key.id`与`handleId`均写`stableId`）
  - `web/src/features/sidebar/session-row-view.ts:135`（`row.activity.elsewhere` → `v.elsewhereOwner`）
  - `web/src/features/sidebar/components/ConversationRow.tsx:127`（`elseConvId = v.id`；`sharedConvId` 取 `subagentParentId ?? elseConvId`）及点击分支（约 `:230-245`，`elseConvId` 传给 `open_shared_conversation` 或 `switch_session`）
  - `server/core/runtime/app/shared-conversation.ts:59-63`（按 `ownerRt.registry.get(convId)` 查找；找不到时若不以 `c-\d+` 开头则退化到 `sessionFile.includes(convId)` 模糊匹配）
- **触发步骤**：
  1. 会话 S 在另一进程/设备运行，`w.sessionId` 为 UUID（`607b22ec` 后新增字段），本地索引里暂无对应行（如新会话尚未入索引/未落盘、或排序在 `limit` 之外）。
  2. `buildSessionRows` 生成合成 elsewhere 行，`row.id`/`handleId` 是该 **UUID**，`row.activity.elsewhere` 是 `w.owner`。
  3. `ConversationRow` 的 `rowView` 取 `v.id` 作为 `elseConvId`，点击时把 **UUID** 当作 `conversationId` 发给 `open_shared_conversation`（owner = `w.owner`）。
  4. 持有方 `openSharedConversation` 用 `registry.get(UUID)` 查不到，落入 `sessionFile.includes(UUID)` 子串匹配——若该会话尚未写入 `sessionFile` 则直接 `return false`（**点了没反应**）；若路径包含其他字符恰好子串命中，还可能**附着到错误会话**。
- **附带问题（父子子代理行）**：`ConversationRow.tsx:147` 对子代理行取 `subagentParentId = rowParentId(c)` 作为 `sharedConvId`，而 `rowParentId` 来自 `lineage.parent.id`（父行 `key.id`，可能是 UUID 或 `elsewhere:...`），传给持有方 `registry.get` 同样可能查不到。
- **最小复现测试**：构造 `w = { sessionId: "<uuid>", convId: "c-2", sessionFile: "/.../2026-xxx.jsonl", owner: "owner-1" }`（`sessionFile` 文件名本身不含 UUID 字符串）喂给 `buildSessionRows`，取生成行的 `id` 调 `SharedViewerRegistry.open("v", "owner", row.id, send, runtimes)`，断言当前返回 `false`。

### P1-2. `switch_session` 双向 `includes` 子串模糊匹配会话身份，会把「点击另一条会话」误判为「已经在当前会话」而直接忽略

- **位置**：`web/src/state/chat/actions/send.ts:144-168`（`matchesCurrent` 与 `cachedHit`）。
- **代码证据**：
  ```ts
  (curSid && (curSid.includes(tgt) || tgt.includes(curSid))) || (cur && (cur.includes(tgt) || tgt.includes(cur)));
  ```
  `cachedHit` 对 `cachedStates` 也用 `sid.includes(tgt) || tgt.includes(sid)` 找第一个命中项。
- **触发步骤**：当前会话 `sessionId = "abc-123"`（或路径尾部含目标短标识），目标会话标识为 `"abc"` 或路径子串（例如目标 `c-1` 与当前 `sessionFile` 中某段、`session-1` 与 `session-12`）。无在飞 `session` op 时 `matchesCurrent` 为真 → 跳过 `ops.start`，**点击切换完全无反应**；若有 `cwd` 在飞导致 `stateIsStale` 或走到 `cachedHit`，则切到**错误缓存会话**。
- **最小复现测试**：`curState.sessionId = "sess-100"`，发送 `switch_session { sessionId: "sess-10" }`（无在飞 op），断言发起了新 `session` 导航 op 而不是早退；`cachedStates` 里放 `sess-100` 和 `sess-10`，断言精确命中 `sess-10`。

### P1-3. 跨项目快速连点时，在飞 `cwd` op 不计入「当前状态已过期」，与 P1-2 的 `matchesCurrent` 叠加导致切换被吞

- **位置**：`web/src/state/chat/actions/send.ts:156-161`（`stateIsStale` 显式排除 `kind === "cwd"`）。
- **触发步骤**：
  1. 当前在项目 A 的会话 S1，点击项目 B 的会话 S2 → 发起 `set_cwd(B)`（在飞 `cwd` op）+ `switch_session(S2)`。
  2. 在 `cwd(B)` 或切会话尚未完全落地、`curState` 仍是 S1 时，用户再点回 S1（或 `curState` 被 `set_cwd` 帧部分更新后点击另一会话）。
  3. 若此时 `inFlight.kind === "cwd"`，`stateIsStale` 为 `false`，再叠加 `matchesCurrent` 子串或相等命中 → **这次点击被丢弃**，而服务端 cwd 正在切到 B，留下「cwd 切到 B、活动会话仍是 S1」或反向错配。
- **最小复现测试**：构造 `ops.active = { kind: "cwd", target: B }`，对当前 `curState` 的会话发 `switch_session`，断言不会因为 `!stateIsStale` 被吞掉。

### P1-4. `buildSessionRows` 用 `title` 合并 elsewhere 与本地行，会把同名不同会话串成一行并改写 `address`

- **位置**：`server/session-frame.ts:112-133`（尤其 `:118-119`、`:132-133`）。
- **代码证据**：
  ```ts
  !w.sessionFile && w.independent !== false ? byTitle.get(w.title) : undefined;
  ```
  命中后 `matched` 分支会执行 `target.address = next.address ?? target.address`，且 `target.activity = next.activity`（把 `elsewhere` 标记覆盖或残留）。另外第 127–135 行 `matched` 分支只设置 `rowByElsewhere` 就 `continue`，**不为 `matched` 行补 `childParentRef`**（对比 `synthetic` 分支第 161 行有写 `childParentRef`），被合并的 elsewhere 子代理行父子归属丢失。
- **触发步骤**：两个不同项目/不同底层会话都叫默认标题（如「新对话」或相同首句摘要），其中一个无 `sessionFile`（未落盘新会话）在别处运行 → 合并到本地另一个同名会话行上，侧栏行数少一条、归属项目/转录地址错乱。
- **最小复现测试**：本地 `rows` 放 `{ title: "新对话", address: "/a.jsonl", key: { engine: "pi", id: "A" } }`，`elsewhere` 放 `{ title: "新对话", convId: "c-2", owner: "owner1" }`（无 `sessionFile`），断言不合并（本地行不被改写 `activity.elsewhere`/`address`，另出独立 elsewhere 行）。

### P1-5. `buildSessionRows` 先按 `limit` 截断再合并 elsewhere，且 `seenKeys` 记账不全，导致超出 limit 的本地运行行被拆成「本地旧行 + elsewhere 新行」双行或丢行

- **位置**：
  - `server/session-frame.ts:54`（`records.slice(0, input.limit)`）与 `:72-75`（`rows` 初始只由截断后的 `rows0` 映射）
  - `:138-140`（`elsewhere` 合成后 `seenKeys.add`）
  - `server/core/runtime/app/client-assembly.ts:383`（`limit: 50`）
  - `web/src/state/chat/reducer/sessions.ts`（`case "session_rows"`：本地窗口未翻页时整体替换 `sessionRows`）
- **触发步骤**：某项目本地有 60 个历史行，第 55 名的会话此刻在别处运行（`elsewhere` 包含它）。前 50 名切出后它不在 `rows`/`byId`/`byAddress` 里 → 第 135 行匹配不到 `matched` → 生成一条 UUID/`elsewhere:` key 的 `synthetic` 行；同时 `keptLocal`/`allRows` 合并后该行 key 是 `elsewhere:...` 而非本地 `key.id`，前端行列表里同一会话出现两条（或前端 `rowId` 合并去重口径不一致导致行跳动、分页 `hasMore` 与实际行集错位）。
- **最小复现测试**：`input.limit = 1`，本地 2 条记录，第 2 条在 `elsewhere` 里有对应 `sessionFile` 匹配，断言最终输出只包含 1 条代表该会话的行且 `key.id` 稳定不变成 elsewhere 合成 key。

### P2-1. 别处子代理行的父会话不在当前 `elsewhere`/本地列表时，`lineage.parent` 指向不存在的 key，行被 `kept` 静默吞掉

- **位置**：`server/session-frame.ts:164-192`（`scopedConvKey`、`globalKey` 索引与 `kept` 过滤；第 167 行注释自己承认跨端 `parentId` 是持有方局部 `convId`）。
- **根因**：父会话已跑完（不在 `elsewhere` 运行列表里，也不在本地前 N 条里）而子代理仍在跑时，`childParentRef` 里的 `parentId` 是局部 `c-N`，`globalKey.get` 或 `scopedConvKey.get` 拼出的 `parentKey` 不在 `presentKeys` 中，最终 `kept` 把该行从 `synthetic` 过滤掉。侧栏「别处正在运行的子代理」凭空消失。
- **最小复现测试**：`elsewhere` 只有一条 `{ isSubagent: true, parentId: "c-9", owner: "o1", sessionId: "child-uuid", convId: "c-10" }`（无父行），断言最终返回的行里仍包含该子行（降级为顶层展示或回退到父 sessionId，而不是丢弃）。

### P2-2. 共享视图 `SharedViewerRegistry.open` 的 `rev` 继承判断混用 `resolvedConvId` 与入参 `convId`；且按 `send` 函数引用缓存 channel，同 key 换 sender 时 channel 状态分裂

- **位置**：`server/core/runtime/app/shared-conversation.ts:67-79, 248-272`（`pushEntry` / `channelFor`）。
- **代码证据**：
  - 第 67、72 行：`resolvedConvId = conv.id`（如 `c-2`），`entry.conversationId = resolvedConvId`。
  - 第 75 行：`rev: prev && prev.ownerId === ownerId && prev.conversationId === convId ? prev.rev : 0`——当调用方传的是 **UUID**（`open` 第 59-63 行专门支持传 UUID）时，`entry.conversationId` 存的是 `"c-2"`，下次再传同一 UUID，`prev.conversationId`（`"c-2"`）永远不等于 `convId`（UUID），`rev` 退回 0。
  - `pushEntry` 用 `entry.rev` 写 `product.state.rev`，而 `channelFor(entry.send)` 的 `SnapshotChannel` 基线 `rev` 存在 channel 内部（`planSnapshot` 维护的 `state.rev` 与 `viewer.rev` 是两套计数器）。`SnapshotChannel` 的增量帧 `baseRev` 来自 channel 自己的 `rev`，前端 `reducer/snapshots.ts:241` 严格比对 `ui.rev !== d.baseRev`（`ui.rev` 来自上次全量的 `product.state.rev` = `entry.rev`）。
  - **后果**：第 1 次 push（force 全量）channel `rev` 从 0 → 1，`entry.rev` 从 0 → 1，前端 `ui.rev = 1`。之后非 force 增量 push：`channel` 把 rev 推到 2 发 `{ baseRev: 1, rev: 2 }`，而 `entry.rev` 变成 2；只要中途任何一次 push 因背压/未送达 `channel` 没提交基线（`rev` 停在 1），或重开走了 channel 复用，channel 下次发 `baseRev: 1` 时前端 `ui.rev` 已是 2（或反之），`ui.rev !== d.baseRev` 直接 return state（静默丢弃增量，且这里没有走 `needsFullSnapshot` 补偿的代码路径——第 241 行是直接 `return state`）。
- **最小复现测试**：mock 一个第一次 `send` 返回 `true`、第二次返回 `false`（未送达）、第三次返回 `true` 的 sender，连续推 3 次非 force 更新，验证第三次增量在前端 `ui.rev` 基线下是否被 `ui.rev !== d.baseRev` 丢弃且不会补全量。

### P2-3. 全量 `session_rows` 写死/透传 `hasMore`，与前端整体替换窗口叠加会冲掉已分页加载的更早历史行

- **位置**：
  - `server/session-frame.ts:212`（`...(input.hasMore ? { hasMore: true } : {})`，`client-assembly.ts:383` 以 `limit: 50` 调用）
  - `web/src/state/chat/frames/lists.ts:15-24`（`...(msg.hasMore ? { hasMore: true } : {})`，没有时即 `undefined`）
  - `web/src/state/chat/reducer/sessions.ts` 的 `session_rows` 分支（未翻页时 `rows` 整体替换 `state.sessionRows`）
- **问题**：`lists.ts:21` 在服务端没传 `hasMore`（表示「不更新分页状态」还是「false」语义不明）时把 action 的 `hasMore` 设为 `undefined`；需核对 reducer 里 `sessionRowsHasMore` 对 `hasMore === undefined` 的处理。若 reducer 写成 `action.hasMore ?? false` 或 `Boolean(action.hasMore)`，则**每次普通全量 `session_rows` 推送都会把 `hasMore` 清成 false**，「加载更多历史」入口消失。

### P2-4. 非共享 `readOnly` 状态下 Composer 与 `send.ts` 均无拦截（低-中，触发面取决于是否存在本地 `readOnly: true` 路径）

- **位置**：`web/src/App.tsx`（共享状态下输入已放开由 `SharedViewer` 处理），`web/src/components/Composer.tsx` 与 `web/src/state/chat/actions/send.ts` 均无 `readOnly` 判断。若后端因座位/租约问题下发 `readOnly: true`，用户能打字发送、只收到服务端拒收错误。**优先级低，需先确认存在本地非共享 `readOnly: true` 场景。**

---

## 二、审查过但不构成 Bug / 已排除的误报（防踩坑清单）

1. **「`/tree` 在流式中无并发保护 / `leaf.ts` 的 `assertCanMutateLeaf` 被旁路」**
   - 核实：`server/core/runtime/adapters/sdk/session-edits.ts` 直接调 SDK `session.navigateTree`，pi SDK `agent-session.js` 的 `navigateTree` **内部自带 `isStreaming` / `isCompacting` 检查并抛错**。确实没走 `leaf.ts` 的包装层，但底层有拦截；不会直接把正在跑的轮写乱。TOCTOU 窗口极小。
2. **「切回本地会话不关共享附着导致本地快照被过滤」**
   - 核实：`forward.ts:120` 在 `switch_session` / `switch_conversation` / `new_chat` / `set_cwd` 前统一调了 `closeSharedConversation`；`close()` 会 `viewers.delete` 并 `this.channels.delete(entry.send)`（channel 是 `WeakMap`，下次以新闭包 `send` 重建，无复用旧基线问题）。
3. **「重开共享附着因 `rev` 重置为 1 导致前端永远丢帧」**
   - 核实：`open` 末尾固定 `pushEntry(..., { force: true })` 发全量快照，前端 `applySnapshot` 直接替换本地 `ui.rev` 基线，不会卡在旧 rev。真正的问题是 **非 force 增量**下的 `entry.rev` 与 channel 内部 rev 双轨计数（已列入 P2-2）。
4. **「点击 elsewhere 行会发协议外 `session_cwd_path` 消息 / `App.tsx` 的 `sessionCwdForClient` / `isProjectConversationScope`」**
   - 核实：当前仓库 `web/src` 与 `server` 中**不存在这些文件和标识符**，属子代理幻觉或把旧记忆当代码。
5. **「默认只读改成默认可写、去掉 `state.readOnly` 锁输入是 bug」**
   - 核实：`design/2026-12-22-shared-conversation-control-lease.md` 与 `shared-conversation.ts:65` 注释明确共享视图默认**可写共享**是产品设计，不是误改。
6. **`open_scheduled_conversation` 用普通 `send` 收不到帧**
   - 核实：共享快照的 `light` 带 `sharedConversation` 标记，`ws-gateway/index.ts` 的 `send` 过滤器对带该标记且 `conversationId` 匹配的 snapshot/delta 会放行（而增量 `baseRev` 问题见 P2-2）。不是主因。

---

## 三、建议修复顺序

1. **先修 `server/session-frame.ts` 的行合并与 key 口径**（P1-1、P1-4、P1-5、P2-1 都在这一处）：
   - 统一 elsewhere 行的「跨端定位键」与「UI 行 key」职责：点击传给 `openSharedConversation` 的应是持有方可解析的 `w.convId`（或显式携带 `w.sessionId` 字段并在 `open()` 里先按 `meta.sessionId` 精确查，禁止 `sessionFile.includes` 模糊兜底）；不要靠裸 `sessionId` 和 `c-N` 混在同一字段里猜。
   - 删除 `byTitle` 合并分支（只认 `sessionFile` 或 `sessionId`/`convId` 精确匹配）；`matched` 分支同步补 `childParentRef`。
   - 先合并 `elsewhere` 与本地行的身份，再按 `limit` 截断；父行不在 `presentKeys` 时不要静默 `filter` 掉子行，应降级挂顶层或保留本地父引用。
2. **修前端 `send.ts` 的切换判定**（P1-2、P1-3）：去掉双向 `includes`，会话标识按精确归一化相等比较；在飞 `cwd` op 与 `session` op 组合时以最新目标为准，不按旧 `curState` 早退。
3. **修 `shared-conversation.ts` 的 rev 单轨化**（P2-2）：`rev` 直接由 `SnapshotChannel` 单一计数器产出（不要在 `pushEntry` 手动 `entry.rev += 1` 又传给 `product` 干扰 channel 基线），`prev` 继承比较统一用 `resolvedConvId`。
4. 核对 P2-3 的 `hasMore` reducer 语义并补 reducer 单测。

每条修复都建议先写上面给出的最小复现单测（红），再改到绿。
