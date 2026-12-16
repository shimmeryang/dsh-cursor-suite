# ADR 0003：并发交互与外部工具调用按 ID 追踪

- 状态：accepted
- 日期：2026-12-15
- 适用实现：`decodeInteractionUpdate`、`#stream` 的待答交互与待回传 MCP 调用状态、`handleStall`

## 背景

Cursor 能在同一毫秒发出多个 `interaction_query`，也会为并行调用同时发出多个 `ToolCallStartedUpdate` / `ToolCallCompletedUpdate`。旧实现用单个 `pendingInteraction` 变量，写入失败的旧 query 会被后来成功写入的 query 覆盖；旧的 `pendingToolCallArgs` 计数又在 `mcpArgs` 与 `toolCallCompleted` 处各减一次，且会把 native 内置工具调用算进去。这会导致未答查询丢失、并发计数错误与误报 “Cursor started a tool call but never sent mcpArgs”。

## 决策

1. `pendingInteractions` 改为 `Map<number, number>`（id → variant）。发出应答前按 id 登记，`writeMessage` 成功才按 id 删除；写失败保留，stall 时报告全部未答 id + variant。
2. 从 `ToolCallStartedUpdate` / `ToolCallCompletedUpdate` 解析 field 1 `call_id`，并判断 field 2 `tool_call` 是否包含 field 15 `mcp_tool_call`。只有 MCP 调用参与 `pendingMcpCalls`。
3. `pendingMcpCalls` 是规范化 callId 的 `Set<string>`；`toolCallStarted`（MCP）加入 / 计匿名，`mcpArgs` 按 `normalizeToolCallId(mcp.toolCallId)`、原始 `mcp.toolCallId`、`execId` 候选中和删除，`toolCallCompleted` 同样按 id 删除，全部幂等。空 callId 用 `anonymousPendingMcpCount` 兜底，避免旧协议缺字段时误判。
4. stall 判定顺序：先看未答 interactions（有则 abort 并列出全部），再看未收到 `mcpArgs` 的 MCP 调用（有则 abort 并列出 callId），最后沿用现有 `textOutput` / `toolCallPending` 的 pause / abort 规则。阈值保持 idle 120s、progress 60s、toolCallSettle 500ms；2026-12-16 修订见 ADR-0006/0007：提供工具定义且已输出正文、无 pending 工具/交互/MCP 调用时的 progress 阈值至少为 90 秒，到期以可重试 TIMEOUT 中止而不是 pause 后静默 stop。
5. 未公开的新交互类型保持 fail-loud：继续用 `unsupported interaction_query variant N` 报错并中止该轮，且不写 reply；不为将来 variant 15 预先猜格式。

## 后果

同一时刻的查询与调用可按稳定 id 隔离，乱序到达不再串位；native 调用的 started/completed 不再影响 MCP 的缺失判定；stall 信息更具体。未知名变体仍会显式失败，而不是被吞掉。
