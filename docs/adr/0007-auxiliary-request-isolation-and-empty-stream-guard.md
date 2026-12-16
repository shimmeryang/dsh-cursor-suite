# ADR 0007：辅助请求隔离、Live Bridge 原子认领与空流保护

- 状态：accepted
- 日期：2026-12-16
- 适用实现：`lib/cursor/index.js` 的 `#stream`、`canResume`、`handleStall`、`tryTailSettle`

## 背景

DSH 的 `timeline-report` 辅助模型请求会复用主对话的 `sessionId`，只通过 `options.purpose` 区分。旧实现只用 `sessionId` 索引 `#sessions`，主步在 `canResume` 恢复 live bridge 时也没有先摘除 `prior.bridge`。辅助请求随后进入 `#stream`，因没有本轮工具结果命中 `resumeBlocker`，在重建分支调用 `liveBridge.run.close()` 并删除会话 checkpoint。`AgentRun.close()` 以正常 EOF 结束主步正在读取的帧流；主步最终对 0 正文/思考/工具调用的流输出 `finish(stop)`，DSH 便把整个 turn 记为正常 completed。

2026-12-16 的现场是 Turn 43 Step 23：step 开始 241ms 后触发 `plugin:timeline/request`，149ms 后主步收到空 assistant 消息、`outputTokens: 0` 与 `finish(stop)`。

## 决策

1. **辅助请求无状态隔离**：`options.purpose !== undefined` 时，`#stream` 把内部 `sessionKey` 强制设为 `undefined`。它不读取 `#sessions`、不调用 `#loadPersistedSession`、不读取或删除磁盘 checkpoint、不接触主对话的 live bridge，也不保存本次结果。辅助请求因此始终新建自己的 Run，结束后只关闭自己的 Run。
2. **Live Bridge 原子认领**：`canResume` 判定成功后，在下一个 `yield` 或 `await` 之前执行 `prior.bridge = undefined` 并把 `run` 保存在当前请求的局部变量中。当前步只有在末尾确认产生 `pendingExecs` 且 Run 仍活着时，才把新的 `{ run, pendingExecs, toolRoundCount }` 写回 `#sessions`；若当前步失败，`finally` 关闭它已认领的 Run。并发请求看不到已被认领的 bridge，不能复用或关闭它。
3. **空流不得静默完成**：步骤收尾时，若既没有正文 text-delta、也没有任何 reasoning-delta（模型思考或适配器进度）、也没有 tool-call 产出，且不是服务端错误终态或 trailer 错误，则输出可重试的 `finish(error)`，错误码 `EMPTY_RESPONSE`，不再输出 `finish(stop)`。即使流以 `turnEnded` 结束，零内容的 stop 也是退化完成，按 DSH 其他适配器的约定报 `EMPTY_RESPONSE`。
4. **工具态不使用短尾帧收敛**：见 ADR-0006 的 2026-12-16 修订。提供工具定义的请求不会因 15 秒静默被 `tryTailSettle` 判为完成；它在最后正文之后的 progress 保护至少为 90 秒，到期以可重试 TIMEOUT 中止，不静默产出 stop。

## 后果

- `timeline-report` 等后台报告每次都使用新 Cursor Run，不能复用主对话的服务端缓存，但不会污染主对话的 checkpoint 或工具桥。
- live bridge 的可见生命周期止于认领；并发主请求会冷启动自己的 Run，而不是与当前步骤同时读取同一个帧流。
- 空响应由 DSH retry policy 按 `EMPTY_RESPONSE` 处理（默认策略可重试）；用户不会再看到“任务已完成但没有任何回复”。
- 若主步在认领 bridge 后失败，原 Run 被关闭且 `#sessions` 中不再保留 bridge，下一请求按既有 checkpoint 路径重建。

## 验收

`lib/cursor/protocol-contract.test.mjs` 覆盖：

- 带 `purpose: "timeline-report"` 的请求不会关闭、写入或删除主会话的 live bridge 与磁盘 checkpoint，主步之后仍能恢复原 Run；
- 两个并发的 `canResume` 请求中只有第一个认领原 bridge，第二个冷启动新 Run 且不会关闭在用的 Run；
- 空 EOF 与空的 `turnEnded` 都以 `EMPTY_RESPONSE` 错误收尾，而仅有 reasoning 的输出不被误判为空流。
