// 71：协议簇从 server/core/runtime 上收 shared/（模块位置变化，wire 字段未变）。
// 72：新增 `session_rows` 帧（会话行，一条会话一行；P0 影子 / P1 前端消费）。
// 73：删 `SessionSummary.subagentChildCount`（血缘计数收成 `SessionRow.lineage.childCount` 一个）。
// 74：`session_rows` 帧带 `hasMore`（分页下界，替代旧 `sessions` 帧的同名字段）。
// 75：`SessionActivity` 带 `questionId`（待答提问身份，侧栏横幅不再读旧 `conversations` 帧）。
// 76：`session_rows` 帧带 `elsewhere` 与 `activeId`（跨端运行列表与活动对话身份并入行帧）。
// 77：删旧 sessions 帧（历史列表只剩 session_rows 帧）。
// 78：删旧 conversations 帧（运行态 / elsewhere / activeId 全由 session_rows 承载）与空处理器 session_patched。
// 79：新增会话树导航协议（`SessionTreeView` / `SessionTreeEntry`，`/tree` 只读投影与导航回执）。
// 80：`ElsewhereRunning` 增加可选 `sessionId`（别处运行会话的稳定 UUID，跨端行身份不再借持有方局部 convId）。
// 81：新增 session_command（带 requestId）/ open_session_command / session_command_result / view_changed；UiState 带 sessionKey。
export const PROTOCOL_VERSION = 81;
