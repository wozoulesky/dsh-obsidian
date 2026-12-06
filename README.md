# DSH Bridge

Embed your locally running [DeepSeek Harness (DSH)](https://www.npmjs.com/package/@deepseek-ai/dsh) into Obsidian as an AI collaborator: your vault becomes its working directory, and DSH can read, write, and search your notes directly.

[中文文档](./README.zh.md)

## Why this plugin

Most Obsidian ↔ agent bridges wrap a web UI or shell out to a CLI. This one is a **native client**: it speaks DSH's own RPC and event stream, then renders everything with Obsidian's own UI.

- **Native, not embedded** — chat, tool cards, approvals and plan mode are real Obsidian UI: your theme, your fonts, your hotkeys.
- **Inline edit with a word-level diff** — select text, give an instruction, review the diff, apply; `Cmd+Z` undoes it.
- **Approvals land where you are** — DSH's write/exec confirmations and its questions appear inside the panel, no window switching, and they survive a reconnect.
- **Connection diagnosis** — `401` / `404` / connection-refused are translated into an actionable conclusion (Settings → *Diagnose connection*).
- **Engineered to last** — 760+ unit tests, strict TypeScript build, byte-reproducible artifacts, listed in the community directory.

The plugin is a client, not a runtime: it needs a local DSH to talk to (see Prerequisites). If something looks wrong, the diagnose button will tell you which of the two it is.

## Prerequisites

- A running DSH instance on your machine. **Don't worry about the port**: since DSH 0.2.1 the desktop app is assigned a **random port on each launch** (it used to pin `19387`), and the `dsh web` command defaults to `3080`. Because DSH 0.2.2+ no longer writes desktop cookies to disk, the plugin uses **non-blocking startup + zero-command multi-tier port discovery**: startup opens immediately without blocking the UI, while background discovery probes saved URL → Linux `/proc/net/tcp` and legacy 0.2.1 Cookie DB → static candidates (`19387` / `3080`) → fast 256-concurrency sliding-window loopback ephemeral port scan (`HEAD /` 401 fingerprint + re-signed `session/list`), then saves and hot-switches once found — **you normally don't need to type an address**. It also **self-heals while running**: if DSH restarts or changes ports, the plugin re-probes after a backoff cooldown, wakes on Obsidian window focus (tiered throttling) or manual retry, and **hot-switches in place** when Settings → *Diagnose connection* finds a live port — **no reload needed**
- Your vault must be inside DSH's accessible directory scope (decided by DSH's sandbox / workspace config)
- **Obsidian ≥ 1.7.2, desktop build only**. These are two different constraints:
  - `1.7.2` is an Obsidian **version** requirement (sidebar `revealLeaf` and related APIs). Upgrade Obsidian if you are below it.
  - "Desktop build" is an Obsidian **client-form** requirement, unrelated to the version: the plugin signs its auth cookie with the secret in `~/.dsh/.credentials.yaml`, and mobile has no Node filesystem access, so it cannot sign one. Hence `isDesktopOnly: true`.
  - **This does not constrain how you run DSH**: auth uses the same `client-connection/browser-session` secret in `~/.dsh/.credentials.yaml`, regardless of whether DSH runs as the desktop app or via `dsh web`; `3080` (the `dsh web` default) is already a built-in static candidate. The desktop app is fully verified on real hardware; `dsh web` follows the same auth and protocol path but has **not been separately end-to-end tested** (see the compatibility table below).

## Features

**Conversation**

- **Chat sidebar** — streamed responses, tool-call cards, session switching and creation, "load older" pagination, and automatic re-sync after reconnects
- **Approval & question popups** — retryable, grouped per session, replayed after a reconnect
- **Thinking process** — collapsible reasoning block above each reply, streamed live and folded once the turn completes
- **Image attachments** — attach images from your vault to a prompt; the agent reads them directly

**Editing your notes**

- **Inline edit** — select text + hotkey → instruction → word-level diff preview → apply (editor selection is re-validated before applying; large selections degrade to a plain confirm dialog)
- **@mentions** — type `@` to pick vault files (`@file:path`, content injected) or folders (`@folder:path`, directory tree injected), with truncation and missing-file notices
- **Slash commands & plan mode** — commands come from the running DSH (so the list always matches your install), plus the local `/clear`; `Shift+Tab` toggles plan mode with a status banner

**Context & control**

- **Model & reasoning effort** — pick provider/model and reasoning effort from the panel; the list is grouped from your DSH model catalog
- **Context usage** — a status line showing projected tokens against the context window, plus output tokens
- **Todo list** — the agent's live todo list with pending / in-progress / completed states
- **Goal panel** — view and control a long-running goal (create / pause / resume / complete / clear)

Long sessions stay bounded: when DSH compacts history, replaced messages collapse into the summary instead of piling up.

## Screenshots

| Chat sidebar | @ Mention picker |
| --- | --- |
| ![Chat sidebar with streamed conversation](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/01-chat-panel.png) | ![@ mention file picker](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/02-mention-picker.png) |

| Inline edit diff preview | Approval popup |
| --- | --- |
| ![Inline edit word-level diff preview](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/03-inline-edit-diff.png) | ![DSH tool approval popup](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/04-approval.png) |

| Thinking process & context usage | Todos & goal |
| --- | --- |
| ![Collapsible reasoning block while streaming, with the context/usage status line](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/05-thinking-context.png) | ![Live todo list with three states and the goal bar](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/06-todos-goal.png) |

| Model & reasoning effort | Connection diagnosis |
| --- | --- |
| ![Model dropdown grouped by provider, next to the reasoning-effort selector](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/07-model-effort.png) | ![Settings → Diagnose connection reporting a healthy connection](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/09-diagnose-ok.png) |

## Installation (Community Plugins)

1. Settings → Third-party plugins → Browse → search **DSH Bridge** → Install → Enable (desktop only)
2. Just make sure DSH is running — **no address to fill in**: startup is non-blocking, and the plugin runs zero-command multi-tier discovery in the background to locate the real port and save it back to settings. If DSH starts later — or restarts on a new port — focusing the Obsidian window, clicking retry in the panel, or waiting for background backoff discovery reconnects automatically; if it still cannot connect, click **Diagnose connection** in settings, which also hot-switches in place without reloading.

The UI language **follows your Obsidian language setting automatically** by default (Chinese in Chinese locales, English elsewhere), and can also be switched explicitly to **中文** or **English** in Settings → *Interface language* (takes effect immediately for the settings tab, status bar, and chat panel; command palette names update after reload).

Prefer a manual install? Grab the latest artifacts from the [GitHub releases page](https://github.com/wozoulesky/dsh-obsidian/releases) and extract them into `vault/.obsidian/plugins/dsh-bridge/`.

## Installation (local / dev)

1. `npm install && npm run build`
2. Copy `main.js`, `manifest.json`, and `styles.css` into `vault/.obsidian/plugins/dsh-bridge/`
3. Settings → Community plugins → enable "DSH Bridge"

## Privacy

All data flows through your local DSH to its configured model providers, using the same policy as the DSH Web GUI. The plugin sends no telemetry.

## Translations / Localization

The plugin ships with built-in Chinese and English UI string tables, plus optional JSON override support for any custom language or wording:

1. In the plugin settings tab, click **Export i18n template** — this creates `dsh-bridge.i18n.json` at the **root of your vault** (visible in Obsidian's file explorer) using the currently active built-in language.
2. Replace the values with your translations (or hand the file to your local DSH / any translator).
3. Reload Obsidian (or disable/enable the plugin) to apply — repeatable.

The vault-root file takes priority; a legacy `i18n.json` inside the plugin directory (`.obsidian/plugins/dsh-bridge/`) is still read as a fallback. When an override file is present, its entries override the built-in language setting (shown in Settings); delete or rename the file to return to built-in strings. Missing keys, empty values, or invalid JSON silently fall back to the built-in defaults. Model-facing instructions (inline-edit prompt, @mention expansion) intentionally remain in Chinese; the UI-only string table is safe to translate.

## Development

```bash
npm install
npm run dev    # watch build
npm test       # unit tests
```

## Architecture

Transport: unary RPC over Node `http` (`POST /api/<namespace>/<method>` with `{args}` payload + self-signed browser-session cookie); live streams over a bundled `ws` WebSocket (`/api/remote.mux` — `session/follow`, `session/control`, `$events`). A core layer folds session events into view models; a UI layer renders the sidebar and modals.

### DSH compatibility

| DSH version line | Plugin version | Status |
| --- | --- | --- |
| **0.2.3 line** (protocol-audited against `0.2.3-alpha.4`) | 0.2.0+ (current branch) | ✅ **Forward-compatible (not yet verified against a live 0.2.3 desktop app)**: automatic dual-endpoint fallback between `models/catalog` and `session/modelCatalog`; cookie auth and WS mux frame protocol remain compatible |
| **0.2.2 line** (verified on `0.2.2-rc.5`) | 0.2.0+ (current branch) | ✅ **Protocol-layer verification and in-Obsidian 1.15.1 UI acceptance both pass** (2026-12-06): verified zero-command multi-tier port discovery without disk cookies (found random port in 787ms and auto-hot-switched in the background across a live DSH restart without reloading Obsidian), batched `projection.changes` updates (title/context/output), `session/follow` `activate` negotiation, streaming chat, history pagination with scroll anchoring, approval modal (incl. Esc dismiss without loop and reveal recovery), connection diagnosis, and inline-edit diff preview; `session/attachment` `ImageAttachmentRef` and `corrupt-record` fallback are covered by unit tests |
| **0.2.0 / 0.2.1 line** (verified on `0.2.0-rc.2`) | 0.1.8+ | ✅ **Protocol-layer verification and in-Obsidian UI acceptance both pass** (2026-10-01): the plugin's own code connected to a live 0.2.0-rc.2 over real HTTP + WebSocket — authentication, all 18 RPC endpoints, and the `$events` / `session/control` / `session/follow` streams pass; and a real Obsidian 1.13.7 accepted @-mentions, streaming output, approval-gated file writes, inline-edit diff, and port auto-detection. Since 0.2.1 the desktop app is assigned a random port on each launch (`dsh web` still defaults to 3080), now covered by both legacy Cookie DB lookup and zero-command loopback scan. Per-item record and verification boundaries: [docs/dsh-0.2-compat-audit-2026-10-01.md](docs/dsh-0.2-compat-audit-2026-10-01.md) (see its expiry note for the port claim) |
| **0.1.5 line** (verified on `0.1.5-rc.1`) | 0.1.6+ (incl. 0.1.7) | ✅ **Verified end to end** on a real vault (2026-09-13): streamed output, approvals, inline-edit diff, reconnect |
| **`dsh web` launch mode** (defaults to port 3080) | 0.2.0+ | ⚠️ **not separately end-to-end tested**. Auth, RPC envelope, and WS frame protocol are identical to the desktop app (same `client-connection/browser-session` secret in `~/.dsh/.credentials.yaml`), and `19387` and `3080` are built-in static candidates (checked in `19387 / 3080` order), so it is expected to work; but as of 0.2.0 it has not been run through full acceptance on a real `dsh web` instance. Please open an issue if you hit problems. |
| **0.1.2 line** (`0.1.2-rc.1`, `0.1.2`) | 0.1.5+ | ✅ **Supported** — the contract this plugin was built against. 0.1.6+ keeps it working through capability probing: the 0.1.5 streaming channel is requested field by field and dropped automatically if the server rejects it. Verified on a real machine at plugin 0.1.5, covered by unit tests since |
| before 0.1.2 (e.g. `0.1.0-rc.6`) | ≤ 0.1.4 | ❌ **Not supported** — returns 401/404. Upgrade DSH, or stay on plugin 0.1.4 |
| newer than 0.2.3 (0.3+) | latest plugin | ⚠️ **Unverified** — DSH ships often and has evolved endpoints and stream contracts across releases (0.1.2 → 0.1.5 → 0.2.2 → 0.2.3). If the panel breaks after a DSH upgrade, check for a plugin update first |

**Direct filesystem access (disclosed for community review):** DSH's browser-session authentication requires reading the signing secret from `~/.dsh/.credentials.yaml` (the DSH process's credentials store, outside the vault). The plugin reads this file **read-only** — it never writes, never logs its contents, and only uses the secret to sign the per-request cookie required by DSH's browser-session API (0.1.2-rc.1 onwards). The vault API cannot reach this path (it is outside the vault root), so Node `fs` is required for this one purpose.

## Related

- [obsidian-project-management](https://github.com/wozoulesky/obsidian-project-management) — the Obsidian-based project management skill that governs this plugin's development workflow (project records are tracked in a local Obsidian vault).
