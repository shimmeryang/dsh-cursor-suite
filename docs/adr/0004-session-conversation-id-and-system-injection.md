# ADR 0004：会话固定 conversationId 与系统指令冷启动注入
- 状态：accepted
- 日期：2026-12-16
- 适用实现：`lib/cursor/index.js` 的 `CursorAdapter.#stream`、`extractSystemText`、`systemHashOf`、`coldStartActionText`、`buildRunPayload`、`lib/cursor/session-store.js`

## 背景

此前 `buildRunPayload` 每轮都生成新的 `conversationId`（G4N-07），服务端缓存的会话副本可能命中不到，导致热轮 cacheRead 概率性跌到约 40%。同时 DSH 通过 `options.system` 及 `role: "system"` 消息下发的系统指令在冷启动时仅写入客户端根 prompt blob，而 Cursor 服务端会用自己的根 blob 替换掉它（G4N-01），模型实际看不到自定义系统指令。

## 决策

### P0-1 固定 conversationId 及轮换边界

1. 每个带 `sessionId` 的会话状态（内存 `#sessions` 条目及磁盘元数据）持有固定 `conversationId`（UUID v4）。
2. 同一会话持有有效 `checkpoint` 的热轮次在 `buildRunPayload` / `encodeRunRequest` 中复用该 `conversationId`。
3. 凡丢弃 checkpoint 重建对话状态的场景一律轮换新的 `randomUUID()`：① 新建 session；② `compacted`（新的 `compactionId`）；③ `replayHistoryEachStep === true`；④ 磁盘持久化损坏、过期或无效降级冷启动；⑤ `options.system` / 系统消息文本的 `systemHash` 变更；⑥ 模型路由变更或 live bridge 不可恢复而重建。无 `sessionId` 的无状态请求每次生成临时 UUID。
4. action 的 `messageId` 继续每轮 `randomUUID()`（G4N-13 不在此 ADR 范围内，保持不变）。

### P0-4 options.system 冷启动注入与 systemHash 变更重建

1. `extractSystemText(options)` 是唯一提取逻辑：拼接 `options.system` 与 `options.messages` 中 `role === "system"` 消息的文本块，去掉空片段后以换行连接并 `trim`。`buildInitialConversationState`、冷启动文本和哈希检测共用它。
2. `systemHash = systemText.length > 0 ? sha256Hex(systemText) : ""`，写入会话内存状态及磁盘元数据；旧条目缺少该字段时视为 `""`。
3. 若 `prior.checkpoint !== undefined` 且 `prior.systemHash !== systemHash`：关闭并丢弃旧 live bridge，清空 `checkpoint`/`blobs`，轮换 `conversationId`，删除/覆盖旧磁盘条目，本轮按冷启动重建并重新注入新系统指令。无系统文本且旧条目无 `systemHash` 时不触发重建。
4. 冷启动（`checkpoint === undefined`）且 `systemText.length > 0` 时，将 `<dsh_system_instructions>\n${systemText}\n</dsh_system_instructions>` 放在 `coldStartActionText(options)` 结果的最前面，与后续正文之间用 `\n\n` 分隔；热轮次（有 checkpoint）不重复注入。

## 后果

- 同一会话热轮复用相同 conversationId，配合磁盘恢复可保持热缓存命中；系统提示词变化时自动付出一次冷启动成本，确保模型看到最新指令。
- 冷启动首轮多出系统指令文本 token；热轮次请求前缀稳定，不因系统消息重复漂移。
- 不改变 G4N-13 的 action `messageId` 随机策略。

## 验收

离线单测（`lib/cursor/protocol-contract.test.mjs`）覆盖：`conversationId` 固定/轮换/无状态独立、compaction/replay/route 变更、冷/热系统注入、systemHash 变更关闭 live bridge；真实 API 冒烟验证系统指令密钥首轮复述、修改后新密钥复述、同 session 连续 3 轮 conversationId 固定且 cacheRead 命中稳定。
