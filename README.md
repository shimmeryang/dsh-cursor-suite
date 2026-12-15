# dsh-cursor-suite

**English** | [简体中文](README_zh.md)

One DeepSeek Harness plugin that ships two halves together:

1. **Cursor subscription provider** — browser PKCE sign-in, model discovery, streaming Agent protocol, DSH tools instead of Cursor-native execs.
2. **`read_image` vision bridge** — when the active route (including Cursor) cannot see pixels, forwards the file to a vision-capable subagent and returns text.

> ⚠️ The Cursor half talks to Cursor’s unpublished Agent protocol (`agent.v1.AgentService/Run`). It is community reverse-engineering and may break when Cursor changes servers. Not affiliated with Anysphere or Cursor. Follow Cursor’s terms of service.

## Features

- Sign in with a Cursor account (no API key); credentials live in DSH’s store with automatic refresh.
- The model picker offers the Cursor model families enabled in **Settings → Cursor Suite**. Discovery merges Cursor's effort variants into one row per family; the available families are grouped into enabled, newest, and collapsed older models. When the named/API pool is ≥95% used, named selections are still remapped to Auto.
- **Default model selection:** `grok-4.7-high-fast`, `gemini-4-neon-high`, `gpt-6.2-sol-high`, `gemini-4-carbon-high`, `gemini-4-hydrogen-high`, `gemini-4-argon-medium`, `gpt-6.3-astra-high`, `gpt-6.1-terra-max`. Toggle more families in the settings panel; disabling a model does not invalidate existing sessions that already use it.
- Streams text and reasoning; DSH tools run locally. Native Cursor Shell/Read/Grep/… execs are declined with the same wording as [dsh-cursor-subscription](https://github.com/orrinzeng/dsh-cursor-subscription).
- Stream end matches upstream subscription: wait for `turnEnded` (checkpoint alone does not finish an answer step).
- Replaces the built-in `read_image` so image tools work on routes that advertise image input but drop pixels (Cursor).
- Settings page under **Settings → Cursor Suite** (namespace `cursor-suite`): sign-in, usage, model catalog toggles and search, tool-round / retry / replay options, and the Cursor built-in tool disable switch.

## Screenshots

**Subscription quota, sign-in status, and per-model usage**

![Cursor Suite — quota and usage](docs/settings-usage.png)

**Runtime limits / retries, and `read_image` vision delegation**

![Cursor Suite — runtime settings and vision](docs/settings-runtime-vision.png)

## Installation

### Plugin Market (dshmarket)

After this package is listed in [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin), install it from **Plugins → Plugin Market** as `dsh-cursor-suite`, or:

```sh
dsh plugin --profile desktop add github:Dream-swift/dsh-cursor-suite
```

Restart DSH after install. Do **not** install `dsh-cursor-subscription` or a separate read-image bridge in the same profile — this suite already includes both.

### From GitHub (manual)

```sh
dsh plugin --profile desktop add github:Dream-swift/dsh-cursor-suite
dsh plugin --profile desktop list dsh-cursor-suite --depth 0
```

pnpm may skip a release younger than 24 hours (`minimumReleaseAge`). Pin a version or exempt the package name in the profile’s `pnpm-workspace.yaml`.

### Local development

In the profile directory (e.g. `%USERPROFILE%\.dsh\profiles\desktop`):

```sh
pnpm add file:G:/DeepSeek_Sandbox/qqbot/_repo/dsh-cursor-suite
```

Add `dsh-cursor-suite` to `dsh.profile.bundles` in that profile’s `package.json`, then restart DSH.

## Sign-in and usage

1. Open **Settings → Cursor Suite**.
2. Choose **Browser Sign-in** and finish the Cursor OAuth flow.
3. Pick a Cursor model, then choose **Reasoning effort** in the same menu. The picker offers the models enabled in the settings panel (the original eight by default); effort variants are not extra models.
4. When the agent needs files or a shell, it should use DSH tools (`pwsh`, `read`, `grep`, …), not Cursor-native Shell.

| Model | Reasoning efforts | Default |
|---|---|---|
| Grok 4.7 Fast | Low, Medium, High, Extra High | High |
| Gemini 4 Neon | Low, Medium, High, Extra High | High |
| GPT-6.2 Sol | Low, Medium, High, Extra High, Max | High |
| Gemini 4 Carbon | Low, Medium, High | High |
| Gemini 4 Hydrogen | Low, Medium, High, Extra High | High |
| Gemini 4 Argon | Low, Medium, High | Medium |
| GPT-6.3 Astra | Low, Medium, High, Extra High, Max | High |
| GPT-6.1 Terra | None, Low, Medium, High, Extra High, Max | Max |

Online discovery limits these choices to exact variants returned by Cursor. Offline discovery uses this known catalog; account availability is still decided by Cursor. Existing session model IDs remain valid, and omitting an effort preserves the original default. Grok stays on Fast variants at every effort. Changing model or effort starts a new Cursor run from DSH history instead of resuming an old tool bridge. Near the quota limit, the existing Auto fallback overrides the requested variant at dispatch.

Vision: when the model calls `read_image` under Cursor, the bridge may call a vision route (default `deepseek-account` / `deepseek-flash`). Configure the bridge under its own settings file `~/.dsh/read-image-bridge.json` if needed.

## Model catalog settings

The Cursor Suite model panel uses the backend `catalog`, `selected`, and `revision` fields from the `models` RPC instead of rendering the legacy model list directly.

- **Enabled:** models whose IDs are in `selected`, sorted by display name. These are the only models advertised in the DSH picker.
- **Newest:** unselected models whose product line has the highest version. `thinking`/non-thinking and `fast`/non-fast are separate lines, so GPT-6.2 Sol and GPT-6.3 Astra are both newest in their own lines.
- **Older:** other unselected models, collapsed by default. The group button shows **Show N more** (`再显示 N 项`) and switches to **Show less** (`收起`) when expanded.
- **Search:** the input filters by display name and ID, ignores case, and requires every whitespace-separated term to match. While a trimmed query is active, group headings are hidden, matching newest and older models are shown in one flat list, and no matches shows the localized empty state.
- **Switches:** each change immediately calls `settings/update` with the new `visibleModels` array and the current `revision`. The response replaces the saved selection and revision while keeping the catalog. Saves that fail show a failure notice; revision conflicts show a conflict notice and reload `models`. At least one model must stay enabled, so the last enabled switch is disabled while saving or when it is the only enabled model.

`visibleModels` is the persisted setting key. It must be a non-empty array of unique non-empty strings and is validated by `resolveCursorSettings`; invalid values are rejected. The default is the original eight IDs listed above. If the configured list is empty or every configured ID has disappeared from discovery, the session picker falls back to those eight default families rather than becoming empty. The full catalog is still returned so the settings panel can offer newly discovered models.

## interaction_query handling

Cursor's built-in tools (web search, web fetch, and related requests) arrive as `AgentServerMessage` field 7, `interaction_query`. The adapter decodes the query `id` and oneof `variant`, then immediately writes an `AgentClientMessage` field 6 `interaction_response` with the same ID. It replies with variant-specific rejection payloads for web search/fetch, mode switching, MCP auth, image generation, SCM connection, PR management, environment replacement, question asking, and plan creation. `setup_vm_environment` receives an empty success response because that variant has no rejection branch. Unknown variants are logged and abort the run instead of waiting silently.

The fixed rejection reason is: `Built-in Cursor tool is unavailable here. Use the MCP tools provided by the client (for example web_fetch or web_search) instead.` If a stall timeout fires while an `interaction_query` response could not be written, or while an **MCP** `toolCallStarted` has no following `mcpArgs`, the run aborts with an error naming every unresolved interaction id/variant or pending MCP call id, so DSH can surface and retry it. Native/built-in tool starts are not counted as MCP calls; a text-only stall without those conditions still pauses for the next DSH step. Unknown interaction variants, including the reserved field 15, still abort loudly without sending a reply.

## Live tool bridge

After Cursor hands an MCP tool call to DSH, the adapter keeps that run alive and resumes it on the next DSH step only when every pending `toolCallId` has exactly one tool result after the last assistant message, no real user message follows (complete `<system-reminder>` blocks are ignored), and the run was not invalidated by a route change, compaction, or `replayHistoryEachStep`. If any condition fails, the adapter logs a warning with the missing ids, closes the old run, drops its checkpoint and blobs, and rebuilds from DSH history. It never sends a placeholder `Tool result not provided`.

## Known limitations

- `disableBuiltinTools` (default `true`, Runtime settings checkbox) writes the verified `RequestContext` off switches 17 `web_search_enabled` and 24 `web_fetch_enabled`; live runs showed Cursor's WebSearch and WebFetch tools disappearing. The other candidate flags 32 `supports_mcp_auth`, 35 `read_lints_enabled`, 50 `search_conversations_enabled`, and 51 `send_message_enabled` were accepted individually but showed no observable tool change in the probe, so they are not in the default subset. Turn the setting off to send the previous request bytes.
- With the switch on, Cursor's built-in web tools are not offered; other built-in tools may still exist and are declined through interaction/exec handling.
- Declining a Cursor built-in tool only tells the model that tool is unavailable and points it at the client's MCP tools. Whether the model actually retries with `web_fetch` or `web_search` depends on model behavior.

## Updating and removing

```sh
dsh plugin --profile desktop update dsh-cursor-suite
dsh plugin --profile desktop remove dsh-cursor-suite
```

Restart DSH after update or removal.

## Relationship to dsh-cursor-subscription

| | `dsh-cursor-subscription` | `dsh-cursor-suite` |
|--|--|--|
| Cursor provider | Yes | Yes (same protocol family) |
| `read_image` bridge | No | Yes |
| Settings namespace | `cursor-subscription` | `cursor-suite` |
| Bundle row id | `cursor-subscription` | `cursor-suite` |

Use **one** of them per profile.

## Troubleshooting

- **Still signed out after browser login:** Finish the redirect page; polling waits ~2.5 minutes.
- **Empty model list:** Discovery can fail by account type; fallback models still accept a manual id.
- **401:** Re-sign-in when refresh tokens expire.
- **`patch: entry "cursor-suite" not found` / peer mismatch:** This build targets DSH 0.3.0-rc.1 and later on the 0.3 line (`engines.dsh: ^0.3.0-rc.1`); on older DSH lines install a build whose `peerDependencies` match your runtime.
- **Images ignored on Cursor:** Confirm this suite is loaded and built-in `tool-fs.readImage` is off via the bundle patch.

## License

[MIT](LICENSE)
