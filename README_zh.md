# dsh-cursor-suite

[English](README.md) | **简体中文**

一个 DeepSeek Harness 插件，把两半能力打成一套安装：

1. **Cursor 订阅通道**：浏览器 PKCE 登录、模型发现、Agent 协议流式对话；工具走 DSH 本地工具，而不是 Cursor 原生 exec。
2. **`read_image` 视觉桥**：当前路由（含 Cursor）看不了图时，把图片交给具备视觉能力的子路由，再把文字结果交回模型。

> ⚠️ Cursor 半边对接的是未公开的 Agent 协议（`agent.v1.AgentService/Run`），属于社区逆向，Cursor 改服务端后可能失效。与 Anysphere / Cursor 无关，请遵守 Cursor 服务条款。

## 功能

- 用 Cursor 账号登录（无需 API Key）；凭证进 DSH 凭据库并自动刷新。
- 模型选择器只提供 **设置 → Cursor Suite** 中启用的 Cursor 模型族。发现结果会把同一族的推理档位合并成一行；可用模型分为已启用、最新和默认折叠的旧版。命名池用量 ≥95% 时，仍会把命名模型选择改到 Auto。
- **默认启用的模型：** `grok-4.7-high-fast`、`gemini-4-neon-high`、`gpt-6.2-sol-high`、`gemini-4-carbon-high`、`gemini-4-hydrogen-high`、`gemini-4-argon-medium`、`gpt-6.3-astra-high`、`gpt-6.1-terra-max`。可在设置面板打开更多模型族；关闭某个模型不会使正在使用它的旧会话失效。
- 流式正文与思考；原生 Shell/Read/Grep 等会被拒绝，文案与 [dsh-cursor-subscription](https://github.com/orrinzeng/dsh-cursor-subscription) 一致。
- 流结束策略与上游 subscription 一致：答案步等 `turnEnded`，不因 checkpoint 提前收束。
- 接管内置 `read_image`，让「声称支持图片却丢像素」的路由也能读图。
- 设置页：**设置 → Cursor Suite**（命名空间 `cursor-suite`）：登录、用量、模型目录开关与搜索、工具轮次 / 重试 / 重放设置，以及关闭 Cursor 内置工具的开关。

## 界面预览

**订阅额度、登录状态与分模型用量**

![Cursor 套件 — 额度与用量](docs/settings-usage.png)

**运行设置（工具轮次 / 重试）与 `read_image` 视觉委托**

![Cursor 套件 — 运行设置与识图](docs/settings-runtime-vision.png)

## 安装

### 插件市场（dshmarket）

收录进 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 后，可在 **插件 → 插件市场** 搜索 `dsh-cursor-suite` 安装，或：

```sh
dsh plugin --profile desktop add github:Dream-swift/dsh-cursor-suite
```

装完后重启 DSH。同一 profile **不要**再装 `dsh-cursor-subscription` 或单独的 read-image 桥，本套件已包含两者。

### 从 GitHub 手动安装

```sh
dsh plugin --profile desktop add github:Dream-swift/dsh-cursor-suite
dsh plugin --profile desktop list dsh-cursor-suite --depth 0
```

pnpm 可能跳过 24 小时内刚发的版本；可钉死版本号，或在 profile 的 `pnpm-workspace.yaml` 里把本包装进 `minimumReleaseAgeExclude`。

### 本地开发

在 profile 目录（如 `%USERPROFILE%\.dsh\profiles\desktop`）：

```sh
pnpm add file:G:/DeepSeek_Sandbox/qqbot/_repo/dsh-cursor-suite
```

把 `dsh-cursor-suite` 写进该 profile `package.json` 的 `dsh.profile.bundles`，然后重启 DSH。

## 登录与使用

1. 打开 **设置 → Cursor Suite**。
2. 选 **浏览器登录**，完成 Cursor 授权。
3. 在会话菜单选择 Cursor 模型，再选择 **推理等级**。选择器只显示设置面板中启用的模型（默认是上面的八个）；各推理等级不展开成额外模型。
4. 需要跑命令/读文件时走 DSH 工具（`pwsh`、`read`、`grep` 等），不要用 Cursor 原生 Shell。

| 模型 | 推理等级 | 默认等级 |
|---|---|---|
| Grok 4.7 Fast | Low、Medium、High、Extra High | High |
| Gemini 4 Neon | Low、Medium、High、Extra High | High |
| GPT-6.2 Sol | Low、Medium、High、Extra High、Max | High |
| Gemini 4 Carbon | Low、Medium、High | High |
| Gemini 4 Hydrogen | Low、Medium、High、Extra High | High |
| Gemini 4 Argon | Low、Medium、High | Medium |
| GPT-6.3 Astra | Low、Medium、High、Extra High、Max | High |
| GPT-6.1 Terra | None、Low、Medium、High、Extra High、Max | Max |

在线发现时，只展示 Cursor 实际返回的对应变体；离线时使用此已知清单，账号是否可用仍由 Cursor 决定。原会话模型 ID 保持兼容，不选等级时保留原默认档位。Grok 在所有等级下均保持 Fast。切换模型或等级时，从 DSH 历史重建 Cursor 请求，不续用旧工具连接。配额接近上限时，原有 Auto 兜底仍会在发送请求时覆盖所选变体。

读图：在 Cursor 路由下调用 `read_image` 时，桥可能打到视觉路由（默认 `deepseek-account` / `deepseek-flash`）。需要改配置时编辑 `~/.dsh/read-image-bridge.json`。

## 模型目录设置

Cursor Suite 的模型面板直接使用后端 `models` RPC 返回的 `catalog`、`selected` 与 `revision` 字段，不再用旧模型列表渲染。

- **已启用：** ID 位于 `selected` 的模型，按显示名排序；DSH 模型选择器只展示这些模型。
- **最新：** 未启用、且版本号在同一产品线内最高的模型。`thinking` 与非 `thinking`、`fast` 与非 `fast` 各算独立产品线，因此 GPT-6.2 Sol 与 GPT-6.3 Astra 在各自产品线里都是最新。
- **旧版：** 其他未启用模型，默认折叠。分组按钮显示 **再显示 N 项**（`Show N more`），展开后变为 **收起**（`Show less`）。
- **搜索：** 输入框匹配显示名与 ID，忽略大小写，多个空格分隔的词必须全部命中。trim 后非空时隐藏分组标题，把命中的最新与旧版模型平铺在同一个列表中；无命中显示当前语言的空状态。
- **开关：** 每次切换立即调用 `settings/update`，提交新的 `visibleModels` 数组和当前 `revision`。成功后用返回的选择列表和修订号更新状态，同时保留完整目录。保存失败显示失败提示；revision 冲突显示冲突提示并重新拉取 `models`。至少必须保留一个启用的模型，因此保存进行中以及唯一启用项的开关会禁用。

`visibleModels` 是持久化设置键：必须是非空、无重复的非空字符串数组，由 `resolveCursorSettings` 校验，非法值会被拒绝。默认值是上面列出的八个原始 ID。若配置为空或所有配置的 ID 都已在发现结果中消失，会话模型选择器会回退到八个默认族，而不是变成空列表；后端仍返回完整目录，让设置面板可以打开新发现的模型。

## interaction_query 处理

Cursor 内置工具（网页搜索、网页抓取及相关请求）通过 `AgentServerMessage` 字段 7 `interaction_query` 发来。插件解码查询的 `id` 与 oneof `variant`，随后立即写出 `AgentClientMessage` 字段 6 `interaction_response` 并回传相同 ID。它按变体返回对应的拒绝载荷，覆盖网页搜索/抓取、模式切换、MCP 认证、图片生成、SCM 连接、PR 管理、环境替换、提问与计划创建。`setup_vm_environment` 没有拒绝分支，因此回复空成功消息。未知变体会写日志并 abort，不会静默等待。

固定拒绝文案为：`Built-in Cursor tool is unavailable here. Use the MCP tools provided by the client (for example web_fetch or web_search) instead.` 如果超时时仍有未能写回的 `interaction_query` 应答，或出现 **MCP** 的 `toolCallStarted` 后一直没有等到 `mcpArgs`，插件会以错误 abort；错误会列出全部未答的 interaction id/variant 或待回传 MCP callId，让 DSH 能显示并重试。native/内置工具的 started 不计入待回传 MCP 集合；没有上述异常、只有正文输出的超时仍暂停等待下一个 DSH 步骤。未知交互变体（包括预留的 field 15）仍立即显式报错且不写 reply。

## Live 工具桥

Cursor 把一次 MCP 工具调用交给 DSH 后，适配器会保持该运行存活并在下一个 DSH step 续用，但仅当每个待回传 `toolCallId` 在最后一条 assistant 消息之后恰好对应本轮的 1 条工具结果、之后没有真实用户消息（完整的 `<system-reminder>` 块会被忽略），且没有因 route change、compaction 或 `replayHistoryEachStep` 失效。任一条件不满足时，适配器用 warning 记录缺失的 id，关闭旧运行、丢弃 checkpoint 与 blobs，并从 DSH 历史重建。它不再发送占位的 `Tool result not provided`。

## 已知限制

- `disableBuiltinTools`（默认 `true`，Runtime settings 中的 checkbox）写入已验证的 `RequestContext` 关闭字段 17 `web_search_enabled` 与 24 `web_fetch_enabled`；实测中 Cursor 的 WebSearch 与 WebFetch 不再出现在工具列表中。其余候选字段 32 `supports_mcp_auth`、35 `read_lints_enabled`、50 `search_conversations_enabled`、51 `send_message_enabled` 逐个实测时服务端接受但未观察到工具变化，因此不放进默认子集。取消勾选即可恢复之前的请求字节。
- 打开该开关时 Cursor 的内置网络工具不会提供；其它内置工具仍可能存在，会经 interaction/exec 处理被拒绝。拒绝 Cursor 内置工具只是告诉模型该工具不可用，并提示改用客户端的 MCP 工具；模型是否会实际改用 `web_fetch` 或 `web_search` 取决于模型自身行为。

## 更新与卸载

```sh
dsh plugin --profile desktop update dsh-cursor-suite
dsh plugin --profile desktop remove dsh-cursor-suite
```

之后手动重启 DSH。

## 与 dsh-cursor-subscription 的关系

| | `dsh-cursor-subscription` | `dsh-cursor-suite` |
|--|--|--|
| Cursor 通道 | 有 | 有 |
| `read_image` 桥 | 无 | 有 |
| 设置命名空间 | `cursor-subscription` | `cursor-suite` |
| Bundle 行 id | `cursor-subscription` | `cursor-suite` |

每个 profile 只装其中一个即可。

## 排错

- **登录后仍显示未登录：** 确认浏览器走完回调；轮询大约 2.5 分钟。
- **模型列表为空：** 发现失败时会用内置兜底列表，仍可手填模型 id。
- **401：** 刷新令牌失效时重新登录。
- **`patch: entry "cursor-suite" not found` / peer 不兼容：** 本构建面向 DSH 0.3.0-rc.1 及 0.3 线更高版本（`engines.dsh: ^0.3.0-rc.1`）；更早的 DSH 线请安装匹配的版本。
- **Cursor 下图片无效：** 确认已加载本套件，且 bundle patch 已关闭内置 `tool-fs.readImage`。

## 许可证

[MIT](LICENSE)
