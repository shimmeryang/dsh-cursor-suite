# ADR 0001：Live Bridge 仅在本轮工具结果齐全且无打断时复用

- 状态：accepted
- 日期：2026-12-15
- 适用实现：`lib/cursor/index.js` 的 `#stream`、`collectToolResults`、`actionBoundary`

## 背景

`collectToolResults(options)` 过去扫描整段 `options.messages`，而 `canResume` 只要求 `toolResults.length > 0`。历史里有过任意工具结果，就可能把旧 id 的结果当作续传依据；`liveBridge.pendingExecs` 中缺失的 `toolCallId` 会收到一条伪造的 `Tool result not provided` 并写回仍活着的 Cursor 流。这会在并行工具调用、checkpoint 提前收束、用户打断或 DSH 重试后污染服务端上下文，并表现为“Tool result not provided”。

## 决策

1. 只收集 `actionBoundary(options.messages)` 之后的消息中的工具结果。`role: "tool"` 消息与旧的 `tool-result` 块都按工具调用 id 规范化后索引。
2. 仅同时满足以下条件才复用 Live Bridge：未发生 route change，`replayHistoryEachStep` 为 false，未发生新的 compaction，`liveBridge` 存在且其 run 未 finished / stream 未 destroyed，`pendingExecs.length > 0`，每个 `pendingExecs.toolCallId` 在本轮工具结果中唯一命中，并且 boundary 之后没有 New User Interrupt。
3. New User Interrupt 的判定：遍历 boundary 之后的 `role: "user"` 消息，移除 `tool-result` 块及完整的 `<system-reminder>…</system-reminder>` 块；只要仍存在非空文本或其它内容块，就视为打断。纯 System Reminder 不算。
4. 任一复用的前提不成立时：用 `logger.warn` 记录原因（缺失的 toolCallId 或发现新用户消息），关闭旧 run，丢弃 checkpoint 与 blobs，走既有 `buildRunPayload` 冷启动重建。续传路径不发送 `Tool result not provided`。
5. 续传成功时只按 id 把本轮结果写回各自的 pendingExec，不改变现有工具轮次计数与 checkpoint 持久化规则。

## 后果

- 复用命中的日常 DSH 工具轮仍使用同一 Cursor Run；只有真正无法配对的轮次付一次全量重建成本。
- 旧的历史工具结果不再让错误的复用通过；缺失 id 与用户打断可被日志定位。
- 历史中旧的工具结果仍可用于冷启动的对话内容，但不会作为本轮 pendingExecs 的匹配依据。

## 验收

单元测试覆盖：本轮齐全复用；历史有旧结果但本轮缺失时重建且没有 `Tool result not provided`；重复结果同样降级；纯 reminder 允许复用、用户文本拒绝复用；并发多个 callId 的结果按 id 正确回传。真机验收：并行多个 DSH 工具调用后结果齐全，不再报 `Tool result not provided`，挂起日志无异常超时。
