# ADR 0005：270k 动态上下文窗口封顶与建连前传输重试
- 状态：accepted
- 日期：2026-12-16
- 适用实现：`lib/cursor/index.js` 的 `DEFAULT_CONTEXT_WINDOW`、`MAX_CONTEXT_WINDOW`、`decodeCheckpointTokenUsage`、`resolveModel`、`connectRetryCount`、`isRetryableConnectError`、`classifyCursorError`、`lib/cursor/models.js`

## 背景

适配器此前把上下文窗口静态写死为 `200000`，并且 `decodeCheckpointUsedTokens` 只解析 checkpoint `f5.f1`（已用 prompt tokens），丢弃服务端上报的 `f5.f2` 窗口上限（G4N-02）。实测服务端对 Gemini 4 Neon 上报 `f5.f2=300000` 且有约 11.9k 固定系统/工具开销，过早以 200k 触发 compaction 会反复清空 checkpoint 并导致 0% 缓存。另一方面，GPT Astra 超过 270k 会翻倍收费。建连阶段则缺少对瞬时 DNS/连接/HTTP2 预响应异常的有限重试（P0-5），一次网络抖动就会让整轮失败。

## 决策

### P0-2 270k 动态窗口上限

1. `DEFAULT_CONTEXT_WINDOW = 270000`，新增 `MAX_CONTEXT_WINDOW = 270000`；`lib/cursor/models.js` 的离线回退 `FALLBACK_CURSOR_MODELS` 也改为 270000。
2. `decodeCheckpointTokenUsage(checkpoint)` 同时解码 `f5.f1`（`usedTokens`）与 `f5.f2`（`contextWindow`），仅接受正安全整数；`decodeCheckpointUsedTokens` 保持向后兼容，只返回 `usedTokens`。
3. 每当 checkpoint 带有效正整数的 `f5.f2`，按请求/生效的 `modelId` 缓存有效窗口 `Math.min(observedF2, MAX_CONTEXT_WINDOW)`：服务端上报 300000 时得到 270000；某模型上报 200000 时收敛为 200000。原因：**GPT Astra 超过 270k 会翻倍收费**，同时 270000 相对服务端约 11.9k 固定开销留出安全余量。
4. `resolveModel()` 优先返回该 `modelId` 已观测并封顶的有效窗口；尚未观测前返回默认 `270000`。

### P0-5 建连前传输重试边界

1. 新增 `DEFAULT_CONNECT_RETRY_COUNT = 2`；`Config` 新增 `.volatile()` 字段 `connectRetryCount`（0–10 的整数），`resolveCursorSettings` 显式校验归一化。HTTP 状态码重试保持 `DEFAULT_RETRY_COUNT = 0` 与原有 `retryCount` 语义。
2. 建连传输重试预算 `maxConnectRetries = Math.max(requestSettings.connectRetryCount, requestSettings.retryCount)`。
3. `isRetryableConnectError(error)` 检查 `error.code`、`error.cause.code` 与 `error.message`，覆盖瞬时 DNS/建连/HTTP2 预响应异常：`ENOTFOUND`、`EAI_AGAIN`、`ETIMEDOUT`、`ECONNRESET`、`ECONNREFUSED`、`EPIPE`、`EHOSTUNREACH`、`ENETUNREACH`、`ERR_HTTP2_STREAM_CANCEL`、`ERR_HTTP2_GOAWAY_SESSION`、`ERR_HTTP2_SESSION_ERROR`、`pending stream`、`Cursor HTTP response timeout`。
4. `#stream` 的建连循环以 `try/catch` 包裹 `run.start()`、`run.writeMessage(...)`、`run.waitForResponse(...)`。仅当全部满足才重试：非 Live Bridge 续写（新建 run，续写路径不进入该循环）、尚未收到响应头（`run.responseStatus === undefined`）、`!upstream.aborted`、`isRetryableConnectError(err)` 为真、`connectRetriesUsed < maxConnectRetries`。
5. 每次重试前必须清理：`upstream.removeEventListener("abort", abortRun)`、`run.close()`、置空 `run`/`abortRun`。等待使用 `retryIntervalMs * 2 ** attempt * (0.75 + 0.5 * rand)`，上限 `MAX_CONNECT_RETRY_BACKOFF_MS = 10000`，等待期间 abort 立即中断。
6. 重试仅限收到响应头之前的传输阶段；已收到响应头后的 HTTP 状态码/协议错误、内容类型错误、取消等绝不进入传输重试。
7. 补全 `classifyCursorError(message)`：`ENOTFOUND`、`EAI_AGAIN`、`EHOSTUNREACH`、`ENETUNREACH`、`EPIPE`、`pending stream`、`ERR_HTTP2_` 归类为 `TRANSPORT`；`timeout`、`timed out`、`ETIMEDOUT` 仍为 `TIMEOUT`；带 `error.code` 的传输错误同样归类为 `TRANSPORT`。

## 后果

- 窗口不再过早压缩，也不突破 270k 计费线；窗口值按模型独立观测，未观测前保守使用 270k。
- 建连瞬断最多额外尝试配置预算次，可重放同一个已编码请求字节；不会重试已收到响应头的半途流，避免重复远端模型工作。
- 失败尝试的 run 与 abort 监听在重试前释放，不泄漏 socket。

## 验收

`lib/cursor/protocol-contract.test.mjs` 覆盖 f5.f1/f5.f2 解码、300000→270000 封顶、200000 收敛、按模型隔离、无效 f2 忽略、可重试错误清单、重试预算、清理、指数退避+抖动+10s 上限、abort 中断、`TRANSPORT`/`TIMEOUT` 归类；真实 API 冒烟验证服务端上报 300000 时 `resolveModel().context.contextWindow === 270000`。
