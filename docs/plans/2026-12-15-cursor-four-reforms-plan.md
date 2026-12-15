# 执行计划：Cursor 适配插件四项改造

日期：2026-12-15。范围：`D:\Workshop\dsh-cursor-suite`（分支 `feat/model-catalog-and-query-fix`）。本计划由用户确认“全按推荐”后落地。

## 已确认的边界

- 续传：见 `docs/adr/0001-live-bridge-strict-resume.md`。只算本轮工具结果；全量命中、无打断才复用；否则 warn + 冷启动重建。
- 内置工具开关：见 `docs/adr/0002-disable-cursor-builtin-tools.md`。单一 `disableBuiltinTools` 布尔配置 + 设置页 checkbox + 12 语种；六项字段逐项实测后只默认启用安全有效子集，false 时一个不写。
- 并发追踪：见 `docs/adr/0003-id-scoped-concurrent-tracking.md`。Map/Set 按 id；native 不计入 mcpArgs 缺失；未知 variant 立即报错。
- 文档落点：术语 `CONTEXT.md`；ADR 在 `docs/adr/`；计划在 `docs/plans/`；最终 handoff 在 `D:\Workshop\deepseek-harness\docs\handoff\`。`package.json.files` 的 `docs` 收窄为 `docs/*.png`，防止内部文档进 npm 包。
- 提交边界：不 push、不改版本号；全部单测与换行/格式检查通过后做规范化本地 commit。

## 工作项与状态

- [x] 文档先行：CONTEXT.md、三份 ADR、本执行计划、package files 收窄、`.gitattributes`、`npm test` 脚本。
- [x] 续传：限制 Turn Tool Results 到 Action Boundary 之后；新增 New User Interrupt 判定；严格 `canResume`；warn + 冷启动重建；不再发 `Tool result not provided`。
- [x] 并发：`pendingInteractions` Map；解析 ToolCallStarted/Completed 的 callId 与 isMcp；pendingMcpCalls Set + anonymous 计数；stall 消息列全 id；保留未知 variant 报错。
- [x] 内置工具开关：`disableBuiltinTools` Config（volatile, 默认 true）+ resolve + settings 白名单 + client checkbox + 12 语种；`encodeRequestContextResult(tools, disableBuiltinTools)` 只写确认子集 [17,24]。
- [x] 单测：覆盖下面 U1–U12，并跑全套（`npm test` → 53/53）；换行检查见下。
- [x] 同步 web profile：29/29 文件逐字节一致，`lib/cursor/index.js` sha256 `01beee81…`；等待用户重启 DSH（3080 监听进程仍为 18:18:13 启动）。
- [ ] 真机实测：六开关矩阵、并行调用、交互拒绝、续传/降级与挂起日志。（独立探针已完成大部分真实 API 验证，见下；DSH 重启后的端到端仍待做）
- [x] 回填 ADR 0002 状态/最终子集、实施记录与本地提交（`7f0e3e0`、`b98960e`、`f530a83`）；ADR 0002 已 accepted，最终子集 [17,24]。最终 handoff 在 `D:\Workshop\deepseek-harness\docs\handoff\2026-12-15-session-handoff.md`。
- [ ] 用户在重启后做最终 DSH 级验收并补最终记录。

## 单元测试清单

- U1 本轮工具结果齐全：复用同 run，按 callId 把每个 pendingExec 的结果各写一次；新 run 不增加。
- U2 历史有旧结果但本轮缺结果：不复用，旧 run 关闭，checkpoint/blobs 丢弃并冷启动重建；没有 `Tool result not provided` 写回；warn 包含缺失 id。并行两条 pending 只缺其一时也降级（`f530a83` 补测）。
- U3 本轮有重复/歧义结果：同样降级重建。
- U4 Action Boundary 后仅 system-reminder（可多个）：允许复用；剥不干净的提醒或真实用户文本：拒绝复用并 warn。
- U5 并发 mcp callId 乱序返回：结果按 id 各归位，不出串；缺失其一即降级。
- U6 同毫秒多个 interaction_query，id 不同：各自应答；第一个写失败、第二个写成功时仍留下第一个的 Map 项，stall 的消息列出全部未答 id/variant。
- U7 native toolCallStarted 不导致 `never sent mcpArgs`；真正的 MCP started 无 mcpArgs 才 abort，并列出 callId；started/completed 幂等，不双减。
- U8 未知 variant 15 / 99：立刻显式报错、不写 reply、日志有 warning。
- U9 `disableBuiltinTools=true` 的 RequestContext 只含确认开启的字段（值 0）与 tools；false 时字节与旧默认完全一致。
- U10 `resolveCursorSettings` 接受 disableBuiltinTools 布尔并默认 true；settings/update 白名单接受它；非法值拒绝。
- U11 设置页 checkbox 存在（源码/交付检查），12 语种 label/hint 完整（由整套测试或源码检查覆盖）。
- U12 超时阈值不变：idle 120s、progress 60s、toolCallSettle 500ms。

## 真机验收清单（重启 DSH 后）

- L1 六开关：全置 0 冒烟 + 逐项矩阵；记录是否断流、超时、是否仍见对应内置工具或 `declined` 行；回填最终默认子集。
- L2 并行工具：一个 Gemini 轮次并行多个 DSH 工具（run_code）调用，工具结果全部返回，不出现 `Tool result not provided` 或异常超时。
- L3 交互拒绝：要求 Gemini 用 Cursor 内置 WebFetch/WebSearch，出现 `[cursor] declined …` 进度行且不断流；随后改走 run_code 的 DSH 工具或给出明确可重试错误。
- L4 续传/重建：观察并行调用后的续传成功；用新消息打断或缺失结果场景确认冷启动重建没有旧结果误配（若 UI 不便构造，以单测结果 + 真机正常复用记录为依据，并明确说明）。
- L5 检查 `cursor-hang-trace.log` 无本次新异常超时记录的堆叠。

## 回退

- 内置工具开关：设置页取消勾选 `disableBuiltinTools`（或 profile/cordis 配置覆盖为 false）并重启；之后 RequestContext 不再写任何关闭字段。
- 若 `disableBuiltinTools` 某项导致异常：从确认子集移除该字段，重新跑测试，不需要用户做数据处理。

## 验证命令

- `cd D:\Workshop\dsh-cursor-suite; node --test lib/`（全部通过）
- `node --check lib/cursor/index.js; node --check lib/client.js`
- `git diff --check`；用 `git ls-files --eol` 核实本次文件换行为 LF（新增 `.gitattributes`: `* text=auto eol=lf`，PNG binary）。

## 实施记录/实测结果

### 改动摘要

- 续传：`collectToolResults` 只从 `actionBoundary` 后收集；`canResume` 要求 live run、pendingExecs 非空且每个 id 在本轮结果中唯一命中、无新用户消息、无 replay/compaction/route change。不满足就 `logger.warn(...rebuilding...: <reason>)`，关闭旧 run、丢弃 checkpoint/blobs 并重建；删除了 `Tool result not provided` 占位发送。
- 并发：`pendingInteractions` 是 `Map<id,variant>`（写成功才删）；`decodeInteractionUpdate` 解析 `call_id` 与 `mcp_tool_call`（field 15）；`pendingMcpCalls` Set + anonymous 计数，`mcpArgs`/`toolCallCompleted` 按 id 幂等移除；stall 错误列出所有未答 id/variant 或未到 mcpArgs 的 callId。未知 variant（含 15、99）仍 fail-loud。
- 内置工具：`disableBuiltinTools` Config 默认 true，resolve 校验 + settings/update 白名单 + RuntimeSettingsCard checkbox + 12 语种 + settings 测试；默认常量 `DISABLED_BUILTIN_TOOL_FIELDS = [17,24]`（六项候选都做过真实服务端探针，只有 17/24 有可见效果）。
- 文档：`CONTEXT.md`、ADR 0001–0003、本计划；`package.json.files` 收窄为 `docs/*.png` 并加 `npm test`；新增 `.gitattributes`（`* text=auto eol=lf`、PNG binary）。

### 真实服务端探针（独立 Node 进程调用同一 CursorAdapter，真实 Cursor API）

使用凭据库中的 Cursor OAuth token（脚本不打印 token），模型 `gemini-4-neon-high`（effort high），没有给 DSH 工具：

| 场景 | RequestContext | 结果 |
|---|---|---|
| 总开关 off（控制） | 不写 | 向 Gemini 要求 Cursor 内置 WebFetch：它真的发起 → 进度行 `[cursor] declined Cursor's built-in web fetch request; use the DSH tools instead` → 模型据拒绝文案解释无法抓取 → `finish: stop`，无断流/错误。 |
| 总开关 on（当时全六项 0） | 17,24,32,35,50,51 | 同一 WebFetch 提示：无 declined；模型答“当前工具列表中没有 WebFetch”；`finish: stop`。 |
| 仅 17=0 | 17 | 要求 WebSearch：模型答 WebSearch 不在列表、WebFetch 仍在；`finish: stop`。 |
| 仅 24=0 | 24 | 要求 WebFetch：模型答 WebFetch 不在列表、WebSearch 仍在；`finish: stop`。 |
| 仅 32 / 35 / 50 / 51 | 单个 | 各自“Reply exactly PROBE_OK”运行均返回 PROBE_OK、`finish: stop`、无错误。 |
| 全六项 on 工具自述 | 六项 | off: WebSearch 在、WebFetch 在、ReadLints 不在、SearchConversations 不在、SendMessage 不在；on: 五项均不在。故 32/35/50/51 没有独立可见效果，不进入默认子集。 |
| 所有六项全量简单探针 | 六项 | “Reply exactly PROBE_OK” → PROBE_OK、stop；无报错。 |

`finish` 全部取 adapter 的 `finish` reason：控制组、单字段探针与 on 探针均为 `{"kind":"stop"}`。

### 真机并行工具/续传（同 CursorAdapter，真实 API）

定义 MCP `echo` 工具（request_context 下发），要求 Gemini 在同一 assistant 回复中并行调用两次。第一次 stream：`finish: tool-calls`，输出两个 tool-call blocks（id 不同，text alpha/beta）。把两个结果按 `toolCallIds` 回传后第二次调用同一 `sessionId`：
- 日志 `cursor-subscription: resumed the live Cursor bridge for %d tool result(s) 2`
- `logs.warn` 为空
- `finish: stop`
- 模型最终正文包含 alpha 与 beta 两个结果。

（这验证了“当前轮完整结果 + 无打断 → 复用同 run，并行结果按 callId 对位”。缺少一条结果的 live fallback 探针在 120 秒评估窗口被截断，未取得报告；降级重建由 U2/U3/U5 等单测覆盖。）

### DSH 重启与设置页验证（2026-12-15 21:01）

- 用户重启后，监听 3080 的进程为 PID 252168，启动于 20:59:03（晚于 profile 同步与所有代码提交），确认加载新代码。
- 用 Chrome 无障碍树打开 Cursor 套件设置，确认 Runtime settings 出现 checkbox `关闭 Cursor 内置工具`（automationId `cursor-subscription-disableBuiltinTools`）。
- 通过 `Toggle.Toggle` + `保存设置`：首次切换并保存后 `cordis.patch.yml` 出现 `disableBuiltinTools: false`（说明原值为默认 true），页面显示 `设置已保存。`；再次切换并保存后恢复 `disableBuiltinTools: true`，最终 profile 配置为 true。
- 主会话仍是 `nrc/deepseek-v4.1-flash`。本次回合进行中尝试打开模型选择器未成功（可能在生成中不可操作）；需用户在 UI 中把当前会话切到 `cursor-subscription/gemini-4-neon-high` 后再做 DSH 级 Cursor 端到端验收（并行 DSH 工具、交互拒绝、挂起日志）。

### DSH 级 Cursor 真机端到端验收（2026-12-15 21:41–21:44）

用户将当前会话模型切至 `cursor-subscription/gemini-4-neon-high` 后，在已重启的 DSH（PID 252168）真实会话中完成端到端验收：

- **路由与工具下发**：会话日志 `seq 3555`（`request/header`）确认 `provider: "cursor-subscription"`、`model: "gemini-4-neon-high"`；`seq 3561` 进度行记录 `[cursor] loaded the DSH tool schemas (1 tools)`。
- **内置工具默认禁用**：在 `cordis.patch.yml` 保持 `disableBuiltinTools: true` 时，模型可见工具列表不含 `WebSearch` 与 `WebFetch`（`DISABLED_BUILTIN_TOOL_FIELDS = [17, 24]` 在 DSH 会话中生效）。
- **并行工具调用与实时连接续传**：同一回合内连续两次并行发出两条 `dsh-cursor-subscription:run_code` 调用（`0_tool_0c318a9a-...` / `1_tool_0c318a9a-...` 与 `0_tool_ec781004-...` / `1_tool_ec781004-...`），连同后续步骤共完成 7 步 live bridge 续传，全部按 callId 精确对位返回，未复现 `Tool result not provided`、结果错配或断流。
- **内置工具交互拒绝不断流**：主动触发 Cursor 内置 `Read` 工具调用，DSH 适配器拦截并记录进度行 `[cursor] native read call declined; using the DSH tools instead`（`seq 3598`），向模型返回拒绝提示后流保持不断裂，继续正常调用 DSH `run_code` 工具。（此前独立 `CursorAdapter` 真实 API 探针亦已验证 `disableBuiltinTools=false` 时 `WebFetch` 触发 `interaction_query` 拒绝且 `finish: stop` 不断流。）
- **挂起 trace 无新增异常**：`%USERPROFILE%\.dsh\cursor-hang-trace.log` 维持 `size: 12470`、`mtime: 2026-12-15T12:11:04.989Z`（CST 20:11:04），本次真机验收无新增超时记录。
- **测试、格式与副本同步**：`node --test lib/` 53/53 通过；`node --check lib/cursor/index.js`、`lib/client.js` 与 `git diff --check` 均通过；仓库与 web profile 安装副本的 `lib/cursor/index.js` sha256 一致（`01beee814a75bcebc9e33ee834601f2a961bbddf6ce4ad3715407f234a569e6d`）。

### 验收收口与已知限制

- 已完成项：第二轮边界确认、文档（`CONTEXT.md` / ADR 0001–0003 / 执行计划 / README）、四项改造代码与 53 项单元测试、六开关真实服务端探针、web profile 同步、DSH 重启后设置页与 Gemini 4 Neon 端到端验收、交接文档更新与本地规范化提交。
- 已知限制：缺少部分工具结果时的降级重建路径在独立 live 探针 120s 窗口内被截断未取回报告，该路径由单元测试（U2/U3/U5 与并行缺一测例）覆盖；按约定保持本地提交、**不 push**、**不修改版本号**（`0.7.0`）。

