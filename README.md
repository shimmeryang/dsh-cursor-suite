# dsh-cursor-suite

**English** | [简体中文](README_zh.md)

One DeepSeek Harness plugin that ships two halves together:

1. **Cursor subscription provider** — browser PKCE sign-in, model discovery, streaming Agent protocol, DSH tools instead of Cursor-native execs.
2. **`read_image` vision bridge** — when the active route (including Cursor) cannot see pixels, forwards the file to a vision-capable subagent and returns text.

> ⚠️ The Cursor half talks to Cursor’s unpublished Agent protocol (`agent.v1.AgentService/Run`). It is community reverse-engineering and may break when Cursor changes servers. Not affiliated with Anysphere or Cursor. Follow Cursor’s terms of service.

## Features

- Sign in with a Cursor account (no API key); credentials live in DSH’s store with automatic refresh.
- Model picker lists a curated set of eight Cursor models (see below) instead of every effort variant Cursor advertises; when the named/API pool is ≥95% used, stale named selections are still remapped to Auto.
- **Curated model list:** `grok-4.7-high-fast`, `gemini-4-neon-high`, `gpt-6.2-sol-high`, `gemini-4-carbon-high`, `gemini-4-hydrogen-high`, `gemini-4-argon-medium`, `gpt-6.3-astra-high`, `gpt-6.1-terra-max`. Edit `lib/cursor/models.js` to change it.
- Streams text and reasoning; DSH tools run locally. Native Cursor Shell/Read/Grep/… execs are declined with the same wording as [dsh-cursor-subscription](https://github.com/orrinzeng/dsh-cursor-subscription).
- Stream end matches upstream subscription: wait for `turnEnded` (checkpoint alone does not finish an answer step).
- Replaces the built-in `read_image` so image tools work on routes that advertise image input but drop pixels (Cursor).
- Settings page under **Settings → Cursor Suite** (namespace `cursor-suite`): sign-in, usage, models, tool-round / retry / replay options.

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
3. Pick a Cursor model, then choose **Reasoning effort** in the same menu. The model list stays at eight entries; effort variants are not extra models.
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
