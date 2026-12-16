# dsh-cursor-suite 领域术语

本文件固定 Cursor 适配层中跨步骤、跨协议行为最容易混淆的术语。行为与边界以本仓库的 ADR 为准。

| 术语 | 定义 |
|---|---|
| **Cursor Adapter（适配器）** | `lib/cursor/index.js` 中实现 `cursor-subscription` provider 的 `CursorAdapter`：把 DSH 的 LLM 请求映射到 Cursor 的 AgentService Run，并把服务端帧映射回 DSH chunks。 |
| **AgentRun（Cursor Run）** | `AgentRun` 实例所持有的单条 HTTP/2 双向 Connect 流：可读 `AgentServerMessage` 帧、可写 `AgentClientMessage` 帧，带心跳与终态 trailer。一次请求可能新建它，也可能复用一个仍活着的实例。 |
| **Live Bridge（实时连接桥）** | `#sessions` 中为某个 DSH session 保留的仍活着的 `AgentRun`，连同它等待 DSH 回来的 `pendingExecs` 与 `toolRoundCount`。它只应在一个 DSH 工具结果轮内跨相邻 step 使用。 |
| **Pending Exec（待回传工具执行）** | 已由 Cursor 通过 `exec_server_message.mcp_args` 把参数交给 DSH、但 DSH 的结果尚未写回 `AgentRun` 的执行槽位：`{ id, execId, toolCallId }`。 |
| **MCP Call（外部工具调用）** | Cursor 通过 `ToolCall.mcp_tool_call`（field 15）指明的外部工具调用；其参数以 `mcp_args` 到达，结果由 DSH 返回。只有 MCP Call 参与“是否收到 `mcpArgs`”的挂起判定。 |
| **Native Call（内置工具调用）** | Cursor 自己的内置工具及其它非 `mcp_tool_call` 的 `ToolCall`。它们走 `interaction_query` 或非 `mcpArgs` 的 exec 帧；不计入待回传 MCP Call 集合。 |
| **Turn Tool Results（本轮工具结果）** | 只归属当前待续传轮的 DSH `role: "tool"` 消息或 `tool-result` 块：位于 Action Boundary 之后、按 toolCallId 匹配。区别于整段对话历史里的旧工具结果。 |
| **Action Boundary（动作边界）** | 最后一条 `role: "assistant"` 消息的下一个下标；`actionBoundary(messages)` 的返回值。边界之后是本轮用户消息或工具结果。 |
| **New User Interrupt（新用户消息打断）** | Action Boundary 之后的 `role: "user"` 消息，剥离 tool-result 块与完整 `<system-reminder>…</system-reminder>` 块后，仍留下非空文本或其它内容块。出现它就不能复用旧 Live Bridge。 |
| **System Reminder（系统提醒）** | DSH 以用户角色追加的机器上下文（例如时间采样、runtime context），整体包在 `<system-reminder>…</system-reminder>` 中。它不算用户打断。 |
| **Cold-Start Rebuild（冷启动重建）** | 关闭旧 Live Bridge、丢弃 checkpoint 与 blobs，用 DSH 的完整 messages 建立新 Cursor Run。旧桥未在五秒内完成、结果缺失、用户打断或失效时走这条安全回退路径。 |
| **Durable Checkpoint（持久会话检查点）** | 服务端在 `conversation_checkpoint_update` 中下发、由适配器保留的 Cursor conversation state（`persisted.checkpoint`）及其引用 blobs。新的 compact id、replay 设置、模型路由变化或重建时丢弃。 |
| **Interaction Query / Response（交互询问 / 应答）** | Cursor 的内置工具交互请求（`AgentServerMessage` field 7，带 `id` 与一个 variant oneof）和适配器写回的应答（`AgentClientMessage` field 6）。应答的结果字段号等于 query variant，且带该 variant 自己的响应消息包装。 |
| **Built-in Tool Disable Switches（内置工具关闭开关）** | `RequestContext` 的六个布尔字段：17 `web_search_enabled`、24 `web_fetch_enabled`、32 `supports_mcp_auth`、35 `read_lints_enabled`、50 `search_conversations_enabled`、51 `send_message_enabled`。只有经真实服务端实测确认安全的字段才会默认写 0。 |
| **disableBuiltinTools（总开关）** | 配置项，默认值经实测后确定为开启；为 `true` 时只写已确认安全有效的那部分关闭字段，为 `false` 时一个字段也不写，用于随时回退。 |
| **Stall（挂起超时）** | 帧循环的计时状态：idle 120 秒（没有任何帧），progress 60 秒（没有任何非心跳内容帧），以及 `mcpArgs` 之后等待 burst 收尾的 `toolCallSettle` 500 毫秒（不是挂起）。 |
| **Unknown Interaction Variant（未知交互变体）** | 当前适配器没有应答编码器的 `interaction_query` variant（包括新版本预留的 15）。保持 fail-loud：记录警告并中止该轮，不写任何应答，不静默、不猜格式。 |
| **Route Change / Replay / Compaction** | 请求模型或实际 pool 选中的模型变了（route change）、`replayHistoryEachStep=true`，或 DSH compact checkpoint 的 compactionId 变了。它们都使旧 checkpoint / live bridge 不可复用，必须重建。 |
| **Conversation Identity & Rebuild Boundaries（会话标识与重建边界）** | 每个 DSH session 状态持有固定 `conversationId`（UUID v4）。持有有效 checkpoint 的热轮次复用同一 id；新建 session、`compacted`（新 `compactionId`）、`replayHistoryEachStep=true`、`options.system` 变更、磁盘持久化损坏/过期降级冷启动以及模型路由变更时丢弃 checkpoint 并轮换新 UUID；无 `sessionId` 的无状态请求每次临时生成。见 ADR-0004。 |
| **Effective Context Window Ceiling (270k)（有效上下文窗口上限）** | 静态默认 `DEFAULT_CONTEXT_WINDOW = 270000`；收到 checkpoint `f5.f2` 正整数的模型上限后按 modelId 缓存 `Math.min(observedF2, 270000)`，`resolveModel()` 优先返回缓存值。270k 上限的硬原因：**GPT Astra 超过 270k 会翻倍收费**，同时为服务端约 11.9k 固定开销留安全余量。见 ADR-0005。 |
| **System Instruction Cold-Start Injection（系统指令冷启动注入）** | DSH `options.system` 与 `role="system"` 消息拼接 trim 成的系统文本，仅在冷启动（无 checkpoint）时作为 `<dsh_system_instructions>\n…\n</dsh_system_instructions>` 前置到首个 action 文本最前面，与正文以空行分隔；热轮次不重复注入以保持前缀缓存稳定。`systemHash = sha256(systemText)`（空文本为 `""`）随会话保存，下一轮哈希变化即关闭 live bridge、丢弃 checkpoint/blobs 并轮换 conversationId 实现冷重建。见 ADR-0004。 |
| **Pre-Response Connect Retry（建连前传输重试）** | 仅在建连阶段（`start()`、写请求、等待响应头之前）、非 Live Bridge 续写、未收到响应头、请求未 abort 且错误属于瞬时传输错误（DNS/连接/HTTP2 预响应异常与 `Cursor HTTP response timeout`）时，按 `max(connectRetryCount, retryCount)` 预算重试。每次重试前移除 abort 监听、关闭并丢弃旧 run；退避为 `retryIntervalMs * 2^attempt` 加 ±25% 抖动，上限 10 秒且可被 abort 立即中断。HTTP 状态码重试仍仅用 `retryCount`（默认 0）。见 ADR-0005。 |
| **Durable Session Store（磁盘会话存储）** | `<dir>/sessions/<sha256(sessionKey)>.json` 元数据（version 1、sessionKey、conversationId、systemHash、compactionId、lastAccessMs、base64 checkpoint、blobIds）与 `<dir>/blobs/<blobIdHex>` 内容寻址原始字节。写入经同目录临时文件 rename 原子替换；读回校验版本、checkpoint、TTL 与全部 blob 存在，任何损坏/过期/缺失均返回 undefined 并尽力删除元数据以安全冷启动。保存时执行 TTL 过期、`maxBytes` 下按 `lastAccessMs` 的 LRU 淘汰与孤儿 blob 清理；内存 30 分钟 TTL 仅回收内存与关闭 bridge，不删有效磁盘状态。见 ADR-0006。 |
| **Tail-Settle Convergence（尾帧静默收敛）** | `idleCheck` 在保持 ADR-0003 stall 检查顺序（未答 interaction → 等待 mcpArgs 的 MCP 调用 → 已有正文/工具调用的 stall 规则）之后，仅当 `textOutput.length > 0`、无 pending 工具调用、`pendingInteractions`/`pendingMcpCalls` 为空且 `anonymousPendingMcpCalls === 0`、距上次真实内容进度（心跳与未知 interactionUpdate 不计）达到 `streamTailSettleMs`（默认 15 秒）时，写入带 `tail-settle` 标记的挂起诊断并 `stopReading()` 正常收尾（保留已输出文本与 checkpoint，不产生 retryable TIMEOUT）。纯思考、工具调用中、存在未答 interaction 或 MCP 调用时仍完整享受 60 秒 progress / 120 秒 idle 保护。见 ADR-0006。 |
