# ADR 0002：按实测默认关闭 Cursor 内置工具的请求开关

- 状态：accepted
- 日期：2026-12-15
- 适用实现：`Config.disableBuiltinTools`、`DISABLED_BUILTIN_TOOL_FIELDS`、`encodeRequestContextResult`、`lib/client.js` 的 RuntimeSettingsCard

## 背景

即使 `interaction_query` 已被正确拒绝，Gemini 4 Neon 仍会先尝试 Cursor 内置的 WebFetch / WebSearch 等工具，带来额外的“调用→拒绝→重试”延迟。cursor-agent `2026.12.14-b001b4d` 的 `RequestContext` proto 有六个候选布尔字段：17 `web_search_enabled`、24 `web_fetch_enabled`、32 `supports_mcp_auth`、35 `read_lints_enabled`、50 `search_conversations_enabled`、51 `send_message_enabled`。

## 实测结论（2026-12-15，真实 Cursor API）

用同一份 `CursorAdapter` / `encodeRequestContextResult` 对 api2.cursor.sh 发真实运行，模型 `gemini-4-neon-high`（effort high），探针用例不向 DSH 传工具。

| 场景 | RequestContext | 观察 | finish |
|---|---|---|---|
| 总开关关（控制组） | 不写字段 | 要求 WebFetch 时 Gemini 真的发起内置调用，出现 `[cursor] declined Cursor's built-in web fetch request; use the DSH tools instead`，之后解释被拒、无断流 | stop |
| 仅 17 置 0 | 17 | 要求 WebSearch 时 Gemini 回答 WebSearch 不在工具列表；WebFetch 仍在 | stop |
| 仅 24 置 0 | 24 | 要求 WebFetch 时 Gemini 回答 WebFetch 不在工具列表；WebSearch 仍在 | stop |
| 仅 32 置 0 | 32 | 无工具任务返回 `PROBE_OK`，服务端接受、无报错/断流 | stop |
| 仅 35 置 0 | 35 | 同上；未观察到工具变化 | stop |
| 仅 50 置 0 | 50 | 同上；未观察到工具变化 | stop |
| 仅 51 置 0 | 51 | 同上；未观察到工具变化 | stop |
| 六项全部置 0 | 17,24,32,35,50,51 | 要求 WebFetch 时 WebSearch 与 WebFetch 均不在工具列表；无报错/断流 | stop |

工具清单自述（控制组关 → 全六项开）：WebSearch 在→不在，WebFetch 在→不在；ReadLints / SearchConversations / SendMessage 在控制组已是不在，单字段置 0 没有可见差异。仅凭这些数据不能证明 32 / 35 / 50 / 51 有效，因此它们不进入默认子集。

## 决策

1. 新增 `disableBuiltinTools` 布尔配置（`.volatile()`，默认 `true`），经 `resolveCursorSettings` 校验并进入 `settings/update` 白名单；在现有 RuntimeSettingsCard 中以 checkbox 暴露（保存按钮 + revision），并补齐 12 语种文案。保存后对之后发送的 RequestContext 生效。
2. `DISABLED_BUILTIN_TOOL_FIELDS = [17, 24]`：只有这两个字段被直接证实能在真实服务端隐藏对应的 WebSearch / WebFetch。`encodeRequestContextResult(tools, disableBuiltinTools)` 在总开关为 true 时只写这两个字段（值 0）；其余四个候选字段不写。
3. `disableBuiltinTools=false` 时六个字段都不写，保持改动前的请求字节，可用于随时回退。
4. 不通过删除 `interaction_query` 拒绝路径来“禁工具”：拒绝并显式报告仍是所有内置工具的兜底。

## 后果

- 默认减少 Gemini 对 Cursor WebSearch/WebFetch 的无效尝试。
- 32 / 35 / 50 / 51 没有进入默认子集；若将来在更贴合真实 DSH 环境的运行中证明有效，再单独更新常量、ADR 与测试。
- `interaction_query`、原生 exec 的拒绝路径保持不变。

## 回退

将 `disableBuiltinTools` 设为 false（设置页 checkbox 取消勾选保存，或 profile 配置覆盖）后，下一次 RequestContext 不会写任何关闭字段；无需改代码。
