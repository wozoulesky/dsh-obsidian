# DSH Bridge

Embed your locally running [DeepSeek Harness (DSH)](https://www.npmjs.com/package/@deepseek-ai/dsh) into Obsidian as an AI collaborator: your vault becomes its working directory, and DSH can read, write, and search your notes directly.

[中文文档](./README.zh.md)

## Why this plugin

Most Obsidian ↔ agent bridges wrap a web UI or shell out to a CLI. This one is a **native client**: it speaks DSH's own RPC and event stream, then renders everything with Obsidian's own UI.

- **Native, not embedded** — chat, tool cards, approvals and plan mode are real Obsidian UI: your theme, your fonts, your hotkeys.
- **Inline edit with a word-level diff** — select text, give an instruction, review the diff, apply; `Cmd+Z` undoes it.
- **Approvals land where you are** — DSH's write/exec confirmations and its questions appear inside the panel, no window switching, and they survive a reconnect.
- **Connection diagnosis** — `401` / `404` / connection-refused / TLS & custom CA errors are translated into an actionable conclusion (Settings → *Diagnose connection*).
- **Engineered to last** — 890+ unit tests, strict TypeScript build, byte-reproducible artifacts, listed in the community directory.

The plugin is a client, not a runtime: it needs a local DSH to talk to (see Prerequisites). If something looks wrong, the diagnose button will tell you which of the two it is.

## Prerequisites

- **A running local DSH instance** — **no port setup needed**. Even though the DSH desktop app picks a random port on every launch (and `dsh web` defaults to `3080`), the plugin starts immediately without blocking Obsidian, locates the live port in the background, and reconnects automatically if DSH starts later or restarts on a new port.
- **Your vault is inside DSH's accessible workspace** (controlled by DSH's sandbox / workspace settings).
- **Obsidian ≥ 1.7.2, desktop build only** (two separate requirements):
  - **Version ≥ 1.7.2**: required for sidebar layout APIs (`revealLeaf`, etc.).
  - **Desktop only (`isDesktopOnly: true`)**: the plugin reads the local signing secret from `~/.dsh/.credentials.yaml` to authenticate with DSH, which requires desktop Node filesystem access (unavailable on mobile).
  - **Works with DSH desktop app and `dsh web`**: both share the same `~/.dsh/.credentials.yaml` auth secret, and `3080` (`dsh web` default) is checked automatically. The desktop app is verified end-to-end on real hardware; `dsh web` uses the same protocol path but hasn't been separately end-to-end tested yet (see Compatibility below).
- **Remote / non-loopback hosts & HTTPS (e.g. Tailscale IP)**: automatic port discovery intentionally scans only local loopback (`http://127.0.0.1`). If your DSH `webserver` listens on a non-loopback address (such as `https://100.64.0.10:3080`) or uses `https://`, set **DSH URL** manually in Settings (changes take effect immediately when closing Settings, clicking **Diagnose connection**, or clicking **Reconnect**). If your server uses a self-signed, `mkcert`, or private CA certificate, set **HTTPS CA root certificate path** in Settings (for `mkcert`, point to `rootCA.pem` from `mkcert -CAROOT`, not a leaf-only `cert.pem`) or set `NODE_EXTRA_CA_CERTS`; the certificate is appended to the default trust store for both `https` RPCs and `wss` streams.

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

1. Open **Settings → Community plugins → Browse**, search **DSH Bridge**, then **Install** and **Enable** (desktop only).
2. Make sure DSH is running locally — **you don't need to fill in an address**. The plugin finds DSH's port in the background and saves it automatically.
3. Click the robot icon in the left ribbon (or run **Open DSH panel** from the command palette) to start chatting.

If DSH starts after Obsidian or restarts on a new port, simply switch back to Obsidian, click **Reconnect** in the panel, or click **Diagnose connection** in Settings — it reconnects in place with no reload needed.

**Interface language:** Follows your Obsidian language automatically by default (Chinese in Chinese locales, English elsewhere). You can also switch anytime in **Settings → Interface language** (`Follow Obsidian` / `中文` / `English`): settings, status bar, ribbon tooltip, and open chat panels update immediately, and command palette names update after reloading the plugin.

Prefer a manual install? Download `main.js`, `manifest.json`, and `styles.css` from the [GitHub releases page](https://github.com/wozoulesky/dsh-obsidian/releases) and place them into `vault/.obsidian/plugins/dsh-bridge/`.

## Installation (local / dev)

1. `npm install && npm run build`
2. Copy `main.js`, `manifest.json`, and `styles.css` into `vault/.obsidian/plugins/dsh-bridge/`
3. Settings → Community plugins → enable "DSH Bridge"

## Privacy

All data flows through your local DSH to its configured model providers, using the same policy as the DSH Web GUI. The plugin sends no telemetry.

## Translations / Localization

The plugin ships with built-in Chinese and English UI string tables, plus optional JSON override support for any custom language or wording:

1. In the plugin settings tab, click **Export i18n template** — this creates `dsh-bridge.i18n.json` at the **root of your vault** (visible in Obsidian's file explorer) using the currently active built-in language. If the file already exists, you'll be asked to confirm before overwriting it.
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

- **Transport**: Unary RPC over Node `http`/`https` (`POST /api/<namespace>/<method>` with `{args}` payload + self-signed browser-session cookie); live streams over a bundled `ws` WebSocket (`/api/remote.mux` — `session/follow`, `session/control`, `$events`), with optional custom CA certificates appended to the default trust store for both `https` and `wss`. A core layer folds session events into view models; a UI layer renders the sidebar and modals.
- **Zero-command port discovery & self-healing** (for DSH 0.2.1+ random ports and DSH 0.2.2+ without disk cookies): startup is non-blocking, while background discovery probes saved URL → Linux `/proc/net/tcp` and legacy 0.2.1 Cookie DB → static candidates (`19387` / `3080`) → 256-concurrency loopback ephemeral port scan (`HEAD /` 401 fingerprint + re-signed `session/list`), then saves and hot-switches in place. While running, reconnect failures trigger backoff cooldown discovery, waking immediately on Obsidian window focus (tiered throttling), panel retry, or Settings → *Diagnose connection*.

### DSH compatibility

| DSH version line | Plugin version | Status |
| --- | --- | --- |
| **0.3.0 line** (verified on `0.3.0-rc.1`) | 0.3.1+ | ✅ **Verified end-to-end in Obsidian 1.15.1** (2026-12-12): zero-command port discovery & hot-switch onto ephemeral DSH ports, Session Format V4 `tool/result` bodies & error states, live `approval/request` modal with localized `displayReason` & `$events/result` response, `subagent` session filtering (`session/list`), `models/catalog` primary endpoint, and fixed-nonce cookie caching / per-URL auth reuse without `~/.dsh/.credentials.yaml` `deviceId` churn; `user/message` (`retry` / `user-question-reply`), 401 revocation recovery, HTTPS dual cookies, `side` origin filtering, and aligned `ImageAttachmentRef` covered by unit tests. `0.3.2+` also verified in Obsidian 1.15.1 (2026-12-19) against a non-loopback `https://` + `wss://` server with fullchain TLS and custom CA hot-sync |
| **0.2.3 line** (audited on `0.2.3-alpha.4`) | 0.3.0+ | ✅ **Compatible** (via `models/catalog` primary with automatic `session/modelCatalog` fallback; not separately live-tested on a `0.2.3` desktop binary) |
| **0.2.2 line** (verified on `0.2.2-rc.5`) | 0.3.0+ | ✅ **Verified end-to-end in Obsidian 1.15.1** (2026-12-06): zero-command port discovery without disk cookies (~0.8s) + live DSH restart auto-hot-switch, batched `projection.changes`, `session/follow` `activate`, streaming chat, scroll-anchored pagination, approvals, diagnosis, inline-edit diff, and live language switching; `ImageAttachmentRef` and `corrupt-record` fallback covered by unit tests |
| **0.2.0 / 0.2.1 line** (verified on `0.2.0-rc.2`) | 0.1.8+ | ✅ **Verified end-to-end in Obsidian 1.13.7** (2026-10-01): auth, all 18 RPC endpoints, 3 mux streams, @-mentions, approvals, inline-edit diff, and random port auto-detection (Cookie DB + loopback scan). Detailed record: [docs/dsh-0.2-compat-audit-2026-10-01.md](docs/dsh-0.2-compat-audit-2026-10-01.md) |
| **0.1.5 line** (verified on `0.1.5-rc.1`) | 0.1.6+ (incl. 0.1.7) | ✅ **Verified end-to-end** on a real vault (2026-09-13): streamed output, approvals, inline-edit diff, reconnect |
| **`dsh web` launch mode** (default port `3080`) | 0.2.0+ | ⚠️ **Not separately end-to-end tested**: uses the same `~/.dsh/.credentials.yaml` auth and RPC/WS protocol as the desktop app, with `19387 / 3080` checked as built-in static candidates. Open an issue if you hit problems |
| **0.1.2 line** (`0.1.2-rc.1`, `0.1.2`) | 0.1.5+ | ✅ **Supported** via capability probing (automatically drops unsupported 0.1.5 stream fields). Verified at 0.1.5 and kept covered by unit tests |
| Before 0.1.2 (e.g. `0.1.0-rc.6`) | ≤ 0.1.4 | ❌ **Not supported** — returns 401/404. Upgrade DSH, or stay on plugin 0.1.4 |
| Newer than 0.3.0 (0.3.1+ / 0.4+) | latest plugin | ⚠️ **Unverified** — DSH evolves endpoints and message formats across releases; if the panel breaks after upgrading DSH, check for a plugin update first |

**Direct filesystem access (disclosed for community review):** The plugin uses Node `fs` strictly **read-only** outside the vault root (vault APIs cannot access these paths), with zero writes, zero telemetry/exfiltration, and zero `child_process` / external commands, for three purposes:
1. **Authentication (`~/.dsh/.credentials.yaml` / `$DSH_HOME/.credentials.yaml`, or user-configured path):** Reads the local DSH signing secret solely to sign browser-session cookies for your configured DSH address (localhost by default); never logs or transmits the secret itself.
2. **Local port discovery fallback:** Reads Linux `/proc/net/tcp` and `/proc/net/tcp6` (to inspect localhost listening ports without spawning `lsof`/`ss`) and legacy DSH `0.2.1` desktop Chromium `Cookies` / `Network/Cookies` files (under the OS Electron user data directory for `@deepseek-ai/dsh-desktop`) solely to locate the active local DSH port.
3. **Custom HTTPS CA certificate (optional user-configured path or `$NODE_EXTRA_CA_CERTS`):** Accessed strictly read-only, and **only** when connecting to an `https://` DSH URL with a custom CA path (or `NODE_EXTRA_CA_CERTS`) configured, solely to verify the user's TLS server certificate.
