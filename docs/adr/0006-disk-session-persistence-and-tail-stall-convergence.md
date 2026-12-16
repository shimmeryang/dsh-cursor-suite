# ADR 0006：磁盘会话持久化与尾帧静默收敛
- 状态：accepted
- 日期：2026-12-16（2026-12-16 修订：15 秒 tail-settle 仅限未提供工具的请求，工具态改用 90 秒 progress + retryable abort）
- 适用实现：`lib/cursor/session-store.js`、`lib/cursor/index.js` 的 `#stream`、`#loadPersistedSession`、`#savePersistedSession`、`#deletePersistedSession`、`decodeInteractionUpdate`、`describeServerFrame`、`idleCheck`、`Config`

## 背景

为每个会话保留的 checkpoint/blobs/conversationId 此前只存在内存 `#sessions` 中，30 分钟不活跃即被回收，重启 DSH 后全部丢失，下一轮冷启动缓存命中为 0%（G4N-08）。同时线上出现两种挂起：服务端发送未知 `interaction#17`/`#27` 帧时日志只有笼统 `unknown`（G4N-09），以及模型已输出正文后服务端只发心跳、不发送 `turnEnded` 也不关流，用户固定等待 60 秒后被 progress timeout 以可重试 TIMEOUT 终止，已读正文被丢弃（Hang #3 / G4N-10）。

## 决策

### P1-1 磁盘会话存储（`lib/cursor/session-store.js`）

1. 布局：`<dir>/sessions/<sha256(sessionKey)>.json`（JSON v1：`{ version: 1, sessionKey, conversationId, systemHash, compactionId, lastAccessMs, checkpoint: <base64>, blobIds: string[] }`）与 `<dir>/blobs/<blobIdHex>`（原始二进制）。blob 以服务端 blob id 内容寻址，写入前若目标已存在则跳过，跨轮/跨会话去重。
2. 原子写：先写同目录 `<target>.tmp.<pid>.<rand>`，再 `rename` 到目标路径；异常时尽力删除临时文件。更新同一 session 覆盖同一哈希文件。
3. 安全读回与降级：校验 `version === 1`、`sessionKey` 匹配、合法 `conversationId`/非负 `lastAccessMs`、合法 base64 非空 `checkpoint`、`blobIds` 格式安全且全部可读、`now - lastAccessMs <= ttlMs`（兼容旧条目缺失 `systemHash` 视为 `""`）。任何 JSON 损坏、版本/字段不合法、过期、blob 缺失或 I/O 异常均捕获并返回 `undefined` 且尽力删除损坏元数据文件，绝不抛出未捕获错误。
4. LRU GC 与孤儿清理：清理超过 `ttlMs` 的过期 session 元数据；统计 `sessions/` + `blobs/` 总占用，超过 `maxBytes` 时按 `lastAccessMs` 从旧到新删除 session 文件直至回到预算内；每次淘汰后扫描存活 session 引用的 `blobIds` 集合，删除未被引用的孤儿 blob；跳过近期 `.tmp.` 文件（超过 10 分钟视为陈旧临时文件清理）。
5. 接入：`Config` 新增 `.volatile()` 字段 `sessionStoreDir`（默认 `join(homedir(), ".dsh", "cursor-sessions")`，`null`/`""`/空白禁用，`CursorAdapter` 支持 `options.sessionStoreDir` 注入以隔离测试）、`sessionDiskTtlMs`（默认 7 天）、`sessionStoreMaxBytes`（默认 512 MiB），并在 `resolveCursorSettings` 显式校验归一化。`#stream` 先查内存 `#sessions`，未命中异步从 `SessionStore` 读回，有效则写入内存并复用 checkpoint/blobs/conversationId/systemHash/compactionId。流结束且有有效 checkpoint 时落盘（replay 重建不写为热状态）；I/O 错误仅记录日志不影响 `finish`。`compacted`、`systemHash` 变更、replay、路由变更或降级重建会清理/覆盖旧磁盘条目，并 GC 其孤儿 blob。内存 `#evictStaleSessions()` 保持 30 分钟 TTL，仅回收内存条目与关闭 live bridge socket，不删除磁盘上的有效状态。

### P1-2 未知帧观测与 15s 尾帧收敛

6. `decodeInteractionUpdate` 识别 `field === 17`（如 `f1`/`f2` 标量）与 `field === 27`（opaque 载荷），其他未知 `interactionUpdate` 保留 `field` 与 `rawLength`（及安全标量）摘要；`describeServerFrame` 输出 `interaction#17(f1=1,f2=2242)`、`interaction#27(len=…)`、`interaction#<n>(len=…)`，不再吞成 `unknown`。未知 `interactionUpdate` 不算内容进度（不刷新 `lastProgress`），仅作观测。
7. 新增 `DEFAULT_STREAM_TAIL_SETTLE_MS = 15000` 及 `.volatile()` 配置字段 `streamTailSettleMs`（0–600000 整数）。`idleCheck` 保留 ADR-0003 stall 检查顺序，并增加独立尾帧收敛：仅当请求未携带工具定义（`mcpTools.length === 0`）、`textOutput.length > 0`、`!toolCallPending`、`pendingInteractions.size === 0`、`pendingMcpCalls.size === 0 && anonymousPendingMcpCalls === 0`、且 `this.now() - lastProgress >= requestSettings.streamTailSettleMs` 时，向 `hangTracePath` 写入带 `tail-settle` 标记的诊断记录并调用 `stopReading()` 正常收尾，保留已输出 `textOutput` 与 `checkpoint`，不产生 retryable TIMEOUT。提供工具定义的请求在已有正文且无 pending 时禁用这条 15 秒收敛：`partialToolCall`、`toolCallStarted`、`toolCallDelta` 等真实进度帧照常刷新 `lastProgress`，但实测仅心跳的静默最长可持续 59.2 秒（模型正在生成大段工具参数），不能据此判为最终回答；其 progress 阈值取 `max(progressTimeoutMs, STREAM_TOOL_PROGRESS_TIMEOUT_MS = 90000)`，到期由 `handleStall` 对非 pending 工具请求调用 `run.abort`，产生可重试 TIMEOUT，而不是 pause 后产出静默 `finish(stop)`。纯思考（`textOutput.length === 0`）、工具调用中（`toolCallPending`）或存在未答 interaction/MCP 调用时仍按原顺序保护，并继续使用 60 秒 `STREAM_PROGRESS_TIMEOUT_MS` 与 120 秒 `STREAM_IDLE_TIMEOUT_MS`。

### 与 ADR-0003 的兼容性

- 未知 `interaction_query` variant 继续 fail-loud：记录警告并中止该轮，不写任何 reply；只有已支持的 variant 才按 id 登记 `pendingInteractions` 并拒绝应答。
- `pendingInteractions`/`pendingMcpCalls` 仍按稳定 id 追踪；未答 interaction 或未收到 `mcpArgs` 的 MCP 调用在 stall 报告中优先列出全部 id，尾帧收敛不会在它们存在时触发。
- 未知 `interactionUpdate`（含 `#17`/`#27`）只用于 trace 摘要，不参与应答，也不阻止后续未答查询的 fail-loud。

## 后果

- 进程重启或内存 TTL 回收后可恢复热轮 checkpoint/blobs/conversationId，磁盘占用有 TTL 与总字节双重上界。
- 损坏或过期的持久化状态只会导致安全冷启动并轮换 conversationId，不会让请求失败。
- 无工具请求在已输出正文且无挂起项时，静默尾帧 15 秒收敛为正常 stop，减少无谓等待并保留已有正文/usage；提供工具的请求不会因 15 秒静默被误判为完成，而是获得 90 秒工具态 progress 保护并最终以可重试 TIMEOUT 报错，pending 工具调用、纯思考与未答交互的保护不变。

## 验收

`lib/cursor/session-store.test.mjs`（保存/读回、跨实例恢复、blob 去重、原子写、损坏 JSON/缺失 blob 安全降级、TTL、LRU 淘汰、孤儿 blob GC、近期临时文件跳过）；`lib/cursor/protocol-contract.test.mjs` 覆盖 #17/#27 解码与 trace 文本、未知帧不刷新进度、无工具请求的 15 秒收敛、工具请求 15 秒静默不收敛且延迟 `mcpArgs` 能产出 `tool-calls`、工具态 90 秒 progress 以 TIMEOUT 而非 stop 收尾、thinking-only/工具调用/未答交互/MCP 调用的 60s/120s 保护、ADR-0003 回归；真实 API 冒烟验证第二实例从磁盘恢复 checkpoint/blobs/conversationId 并复现热缓存命中。
