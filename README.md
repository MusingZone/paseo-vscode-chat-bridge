# VS Code Chat Bridge — Continue Your VS Code Copilot Chats on Your Phone

[![CI](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/paseo-vscode-chat-bridge?include_prereleases)](https://github.com/MusingZone/paseo-vscode-chat-bridge/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.17.4-4c8dff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** | [简体中文](README.zh-CN.md)

**Check on, answer, and start your VS Code Copilot chats from your phone.** VS Code Chat Bridge is a [Paseo](https://paseo.sh) plugin (plugin ID `vscode-chat-bridge`, shown in Paseo as **VS Code Chats** in English or **VS Code 对话** in Chinese): it lists the Copilot chats running in VS Code on your PC, lets you answer the agent's questions and approve tool calls with one tap, and starts new chats that run directly in VS Code so you can pick right back up at your keyboard. A zero-dependency `vsc` CLI provides the same controls from any terminal.

- **Real VS Code chats:** Every chat loads your workspace hooks, skills, custom instructions, and MCP tools—not a separate sandbox.
- **Built for mobile thumbs:** Chats waiting on you sort to the top, Starred has a clear separate group, horizontal gestures respect the native edge-back zone, and caret-edge motion nudges the page without breaking Chinese Pinyin input.
- **Zero extra ports:** Connects locally on your PC over VS Code's named pipe or UNIX socket inside Paseo's end-to-end encrypted connection. Optional phone pushes send only a privacy-safe conversation ID (or explicit user-set alias) and short status—never raw chat titles, folder paths, or message text.
- **Auto Tasks:** An optional global **Auto Tasks** module reads a host-owned stable snapshot, separates owner-blocked work from task health, and previews every write before a one-time confirmation. It never receives command paths or credentials, and Paseo 0.18+ notifications can open the exact item while older clients retain the terminal fallback.

| Attention-First Chat List | Question & Tool Approval |
| :---: | :---: |
| <picture><img src="images/chat-list.en.png" alt="English-localized chat list with needs-input banner" width="340"></picture> | <picture><img src="images/input-approval.en.png" alt="English-localized question and tool approval" width="340"></picture> |

> **Interface language:** Paseo navigation labels (sidebar entries, workspace tabs, Command Center actions, list header controls, and the plugin Settings screen) localize automatically via Paseo's native translations (**VS Code Chats**, **Usage & Allowance**, **VS Code Chat Bridge** in English; **VS Code 对话**, **用量与额度**, **VS Code 对话设置** in Chinese). The English README uses a dedicated English-localized demo render, while the Chinese README uses the Chinese render; both are generated from the same real component tree and synthetic fixtures ([`tools/render-screenshots.mjs`](tools/render-screenshots.mjs)). The in-app i18n rollout is still broader for navigation and settings than for older hard-coded chat controls, so the screenshots are intentionally labeled as localized demos rather than literal captures of every host locale. The outer phone frame is a mock-up, not Paseo's own chrome. Not affiliated with or endorsed by Microsoft, GitHub, or Paseo.

## Quick start

1. **Install and pair Paseo:** Install [Paseo](https://paseo.sh) (**≥ 0.17.4**; daemon-tested on **0.18.1**, with current **0.18.2+** recommended on the phone). Keep the desktop app, daemon, and phone app on the same stable release when possible—0.18.2 includes multi-workspace reconnect/mobile-freeze fixes—then pair and enable plugins (**Settings → Plugins → Enable plugins**, or `"pluginsEnabled": true` in `~/.paseo/config.json`).
2. **Keep desktop VS Code open:** Open desktop VS Code on **Windows, macOS, or Linux** (**≥ 1.144**, tested on **1.147**; AHP v1.0 and `code agent` shipped in 1.144) with GitHub Copilot signed in. No extra VS Code setting is needed on default installs—just keep the default **Copilot** harness selected in the chat harness picker (enable `"chat.agentHost.byokModels.enabled": true` only if you use custom BYOK model endpoints), and run `code agent ps` on your PC to verify the Agent Host is active (Node.js **≥ 22.15** is also needed for the standalone `vsc` CLI).
3. **Install the plugin:**
   ```bash
   paseo plugin install github:MusingZone/paseo-vscode-chat-bridge
   paseo plugin ls   # status should reach "running"
   ```
   On your phone or PC, open the Paseo sidebar and tap **VS Code Chats** (shown as **VS Code 对话** when Paseo is set to Chinese).
4. **Enable native VS Code Agents pin sync (optional):** package and install the one-time companion in [`vscode-pin-bridge/`](vscode-pin-bridge/README.md), open the VS Code **Agents** window, then enable **Paseo VS Code Chat Session Sync** under **Customizations → Extensions**. Without it, Star changes remain a clearly labeled Paseo-local fallback while native VS Code pin changes are still imported. Deleting a session does not require the companion.

## Features

| Feature | What you get |
| --- | --- |
| **Attention first & session metadata** | Chats that need your input and genuinely running chats sort first. Ordinary rows use the latest real message/assistant/turn event, not VS Code's metadata-only `modifiedAt`, so SDK resume/shutdown, read-state, managed-plugin, or Pin writes cannot yank an old idle chat to the top. **Starred** is an independent filter and visual marker inside Paseo, not a pinned group that consumes the top of the All list; unstarred recent rows keep their normal order. Ended errors and archived chats stay out of the ongoing filter. Long-press opens a mail-style sheet: read/star/rename use compact, single-line tiles, while archive/history acknowledgement/Delete sit in a quieter grouped list; normal row tap is the only Open action. After explicit confirmation on the phone, Delete uses the native Agent Host session operation and checks that the session disappeared. VS Code may also clean an associated isolated worktree. Right-swipe toggles read/unread and left-swipe toggles Star. With the Agents companion enabled, Star and native VS Code Agents Pin still synchronize bidirectionally. |
| **Auto Tasks owner queue** | The global **Auto Tasks / 自动任务** screen is available beside **VS Code Chats**. Its count is only owner-blocked items; task, presentation, push, and watchdog health use independent tones. The daemon executes a read-only host `auto-tasks-v1-json` snapshot command and sends the phone only a bounded projection. Public/destructive actions require an item detail, exact final-payload preview, one-time confirmation token, persistent request deduplication, append-only audit, and authoritative post-state readback. `merge` stays disabled when the review verdict is `merge_after_changes`. |
| **Field-scoped conversation search** | A typed query defaults to **Title** and exposes separate 44 px **Title / Workspace / Model** scopes, with no ID search. **My prompts** and **Model replies** are distinct lazy-loading scopes so a user's question is never confused with the assistant answer; **All** combines every field while placing metadata matches before content-only rows. Results show the matched field and, for prompt/reply matches, the exact snippet. The model-reply index excludes subagent assistant events. |
| **Answer & approve** | Reply to agent questions (single/multi-select, free text, boolean, numbers, plan review) and allow or deny tool calls on your phone. Focused answer fields reserve action space and show a fixed **Submit answer** action beside keyboard dismissal, so custom answers remain actionable without closing the keyboard or hunting for the in-card button. |
| **Fast large & multi-chat sessions** | Detail opens without waiting for the file drawer or full folder/model catalog. Large chat histories now follow AHP `turnsNextCursor` with bounded `fetchTurns` pages instead of mistaking the host's byte-sized first window for the complete transcript; the UI shows whether older rounds remain and preserves already-loaded rounds across reconnects. Subagent events are excluded from a parent transcript fallback. Huge tool histories send compact summaries first, render only a page of tool rows at a time, and load full parameters on demand. `progressive-v2` subscriptions ship granular turn/tool patches so a single turn with hundreds of tool calls does not resend the whole turn after every update. |
| **Turn timing & latest-call throughput** | Running replies show an absolute clock such as `Working 8m 19s`. Agent Host reports output tokens and `vscode.modelCall.durationMs` only in the completed model call's AHP `chat/usage` update, not incrementally while that call streams. The bridge therefore labels the value **latest call** and uses VS Code's exact formula: matching `modelCall.outputTokens / modelCall.durationMs`, never aggregate turn totals or characters. Tool/background states keep elapsed time, input waits avoid an unknown duration, disconnects/read-only fallbacks freeze progress, and completion stops the clock. |
| **Readable on a phone & file/HTML preview** | Markdown opens in rendered Preview by default. On iOS, headings, paragraphs, lists, quotes, small-font metadata, questions, tool details, progress, recovered drafts, and option descriptions use read-only text inputs backed by `UITextView`, so long-press exposes real start/end selection handles rather than copying the whole paragraph. Android/web use native selectable text. Complex host-rendered Markdown and tables rely on the native long-press selection menu, and file/external links are tapped directly in the text (on iOS, lines that contain links stay tappable text so the first tap opens the preview). Code blocks, prompts, and whole replies keep dedicated copy controls. When a turn has both pre-tool process text and a post-tool conclusion, Paseo separates them into a muted **Process** card and a labeled **Final result** section; copy/quote targets the final result. File previews open as a full-screen page over the chat rather than a pull-down sheet, so long documents scroll in one continuous drag and an accidental downward swipe cannot shrink or dismiss them; close with the title-bar ✕ or Android Back. Paseo's fixed host navigation row owns the localized product title, while Balanced/Compact portrait modes remove the duplicate in-plugin title row. Settings offers three persistent densities: Balanced (default), Compact, and More detail. Short landscape follow-up keyboard behavior is independently selectable as **C Focus (default)**, **A Compact**, or **Current legacy**: C hides the plugin's second header/body and turns input plus model/attachment/send/dismiss into one horizontal strip above the keyboard; portrait and desktop are unchanged. Paseo 0.17.4 always renders its outer `ScreenHeader`/`CompactHeader`, so that host-owned title row cannot be removed by the plugin. Normal and immersive previews keep a 44 px collapse/expand action, remember the list choice, and resize/recreate the HTML frame when the available width changes so rotation cannot leave a stale white strip. `.html` files and fenced `html` blocks use an inert reader, and Markdown/HTML/image previews support an immersive reading mode (images zoom to 5×); **Original / Reading / Source** stays on the file-path row instead of occupying a separate line. Local image sources up to 20 MiB are signature-checked and, when needed, normalized on the PC for mobile; the final Base64 payload stays within 2 MiB, and native decode failures become a visible retry state instead of a blank panel. Generated tool artifacts keep every exact `filePaths[]` reference, and tapping a file stays inside the plugin without a misleading workspace or PC-browser exit. |
| **PC Files & in-chat attachments** | **PC Files** is a global sidebar and Command Center screen for any readable path on the PC. One search/path box searches the complete server-side artifact index or accepts drive, `~`, `%ENV%`, quoted, `file:///`, and UNC paths with child-name completion. Results combine `session-state/.../files`, changed-file checkpoints, tool/edit arguments, assistant/file references, and active/archive catalogs rather than only the first recent sessions or first 24 mentions; sibling versions such as `v2`/`v3`/`v4` still fold together. Files sort by actual modification time descending. PC Files renders 80 rows per page. The chat drawer's IME-safe search field stays mounted through cold load, loading, and empty results, while keyboard-height measurement keeps the search row and independently scrollable results above the soft keyboard. Outside taps dismiss the keyboard before closing an active query, and Clear resets/refocuses the same node. A stable semantic chip row filters **All / Documents / Data / Images / Code / Other** with counts and composes with search; sorting toggles between **Documents first** and **Recently modified**. The debounced query searches the current session's complete scoped server index before the 200-row display cap, so `md` and `html` do not depend on the initial page. Short terms match extensions or token prefixes, preserving `read` → README and JPEG → `image` without treating `tsx.cmd` as Markdown. Transcript hits and query-filtered ACP hits have independent priority before the reference cap. The drawer still renders 50 rows per page. The screen remembers recently opened and pinned files and browses This PC, profile shortcuts, and chat workspaces with breadcrumbs and pagination. Chat detail adds a 📎 count chip and file drawer. The shared reader refreshes, pins, switches versions without losing mode, and offers immersive reading within the plugin with a persistent exit control. Recognized source code uses Paseo's built-in lazy syntax highlighter with a plain source/line-gutter fallback. It renders HTML as **Original** through runtime-detected `HtmlFrame`; older Paseo apps safely use **Read**. Tap the current mode to choose Original, Reading, or Source. Original uses a light default canvas which authored styles can override; scripts and external resources are unavailable in the isolated frame. |
| **Start, steer, images & confirmations** | New chats prefer the product default **MAI Code 2 / max** when available (then fall back safely), while follow-ups, steer, queue, retry, and edited resend inherit that conversation's previous valid model and tier. If a temporarily unresolved UI value reaches the server as `thinking: null`, the bridge treats it as “not explicitly changed” and recovers the same-model tier from sent-turn provenance or the exact AHP session model configuration; an explicit clear remains `null`. Conversation and turn headers keep requested/session-tier truth distinct from a missing host execution echo. Every New Chat first opens a concise overview page before the final create action. Queue is one tap, including “Queue modification” while editing a pending item; Steer and destructive actions remain explicitly confirmed. Steer injects into the current turn, so a different or unconfirmed running model/tier is rejected before dispatch; use Queue for a different model. AHP cannot atomically check the running turn and dispatch. With `high_risk_only`, ordinary follow-up Send still uses a lightweight same-button second tap. Compose and follow-up accept up to six attachments: phone uploads (anything sent once through any Paseo agent chat lands in the daemon's upload inbox) or workspace images/documents. Images ≤ 5 MiB reach the model as images, compressed on the PC to 2048 px when large; other files are passed as path references. Implicit linked-worktree folders remap to the primary checkout unless explicitly allowed. |
| **Model picker & automatic catalog sync** | Opening the picker reconnects to VS Code Agent Host and reads a fresh AHP `agents[].models` snapshot. Returning from the background refreshes with a 60-second cooldown, an open picker/settings screen refreshes once every 24 hours as a backstop, and Settings also has manual Refresh. The observed timestamp and advertised counts cover Copilot, Claude, Codex, and any other host provider; old UI cache is never presented as the current host catalog. VS Code's hidden-model and recent-use records are still merged read-only. Recent models are quick-access duplicates: every recent model also remains at its original position in its normal provider/category group, instead of disappearing from the catalog. Balanced/Compact modes keep catalog, policy, and unavailable-thinking explanations behind a 44 px info action; Compact rows are one-line, while More detail keeps IDs/tiers inline. Local `blockedModels` remains a hard non-selectable/non-sendable boundary: a newly advertised matching model is reported as policy-hidden rather than silently enabled. Accepted sends remember valid tiers; matching standalone routing-tier entries are folded into a visible router. Existing chats, restored drafts, configured defaults, and CLI IDs are not migrated. |
| **Reconnect & launch** | If the Agent Host is disconnected, Windows hosts offer **Start VS Code** from the chat list and retry the connection while VS Code starts. Missing named pipes are ignored without opening them. |
| **Model routing & promotions** | Follow-ups inherit the selected model and tier, not a model Fusion happened to route to; the compact footer shows the selected route and its details show the concrete model when available. For a multi-model turn, reported credits are the turn total, not a per-model charge; missing credits are unknown. Known Copilot promotions open published terms and dates. Eligibility, stacking, and actual billing are not independently verified, and reported credits are never discounted again. Custom endpoints and turns outside the verified promotion window do not get a badge. |
| **Usage & allowance dashboard** | On-demand by default, with opt-in TTL/background refresh for explicitly configured local snapshot sources: Copilot stays first, valid Intel Team/Gemini cards absorb duplicates, and local refresh time is separated from each upstream data cutoff. Percentage facts, Copilot per-contributor spend, and multi-tool budget ledger entries render as number + progress bar; Gemini separates Tokens estimates, structured CLI quota, and observed limit rejections. Visible rows omit portal implementation labels such as `Copa`; full provenance remains in More detail/bottom notes. |
| **Drafts protected** | Actionable follow-up and preserved-queue drafts reopen normally. An accepted Send/Steer/Queue clears the exact prompt from the mounted composer, memory mirror, and disk together even if tapping the button blurs the input before the Host acknowledgement; genuine newer edits and active IME composition remain untouched. The New Chat restored-draft banner is information-only; clearing moved behind the confirmed top-right `⋯` action. Completed-question answer drafts remain stored but stay quiet: they no longer open the composer or create a list badge, and can be reviewed/copied/deleted on demand from the detail **⋯ → Other actions** menu. Relay failures keep the latest memory copy and retry after reconnect; stale save warnings clear when an authoritative disk read proves the same content was persisted. |
| **Turn health, history errors & pushes** | Distinguishes normal tools, async shells, delegated runs, and stalled turns. A live transition to “needs input” now pushes immediately and presents an in-app switch prompt even if another chat/screen is open; the final-result path remains deduplicated. Push titles use `VS Code · #<shortId>` (or an approved alias) without leaking raw titles, paths, or content. |
| **Standalone `vsc` CLI** | Zero-dependency Node.js CLI (`cli/vsc.mjs`) with narrow-screen CJK formatting and `--json` output for scripts and AI agents. `vsc new` remaps implicit linked worktrees to the primary checkout; pass `--allow-worktree` only for an explicitly requested isolated checkout. |

| Streaming Detail & Delegated Progress | Draft-Safe New Chat |
| :---: | :---: |
| <picture><img src="images/chat-detail.en.png" alt="English-localized chat detail with Markdown table, credits, and delegated task progress" width="340"></picture> | <picture><img src="images/new-chat.en.png" alt="English-localized draft-safe new chat screen" width="340"></picture> |

## How it works

<picture><img src="images/architecture.svg" alt="VS Code Chat Bridge Architecture" width="100%"></picture>

1. **Paseo App (`index.client.tsx` + `client/`):** Built with React Native components and Paseo theme tokens for iOS, Android, PC, and web. Communicates with your PC through Paseo's end-to-end encrypted daemon connection using Zod-validated RPCs on both ends.
2. **Paseo Daemon Plugin (`index.server.ts` + `server/`) & CLI (`cli/vsc.mjs`):** Share the zero-dependency bridge core in `server/lib/`. On your PC, they connect to VS Code's local Agent Host Protocol (AHP 1.0–1.2) over its OS-permissioned named pipe or UNIX socket, closing sockets as soon as a view unmounts or a CLI command finishes.
3. **Read-only fallback:** If a future VS Code update bumps AHP past `1.2.x`, write actions pause safely while read-only inspection (`ls`, `show`, `tail`, `wait`) falls back to `code agent` and read-only `agent-host.db` / `events.jsonl` files.

Design & health rules: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/HEALTH-MATRIX.md](docs/HEALTH-MATRIX.md).

## Installation

### Option 1: Install from GitHub (recommended)

`paseo-plugin.json` and the zero-dependency server core live at the repository root, so Paseo installs directly from Git with no build step:

```bash
# Track main
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge

# Or pin a release tag
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge --ref v0.6.1

paseo plugin ls
```

Installing the GitHub plugin provides the standalone Paseo plugin and `vsc` CLI only; it does not install or require any external personal push scripts or delegated-run helpers (those are strictly optional local integrations).

### Option 2: Install from a local clone (plugin + `vsc` CLI)

Use a local clone if you also want the `vsc` CLI, AI agent skill integration, or instant local reloads:

```bash
git clone https://github.com/MusingZone/paseo-vscode-chat-bridge.git
cd paseo-vscode-chat-bridge
paseo plugin install "$PWD"
paseo plugin ls
```

- **Optional `vsc` on `PATH`:** Run `npm link` (or `npm install -g .`) inside the clone to expose `vsc` globally, or invoke `node cli/vsc.mjs` directly.
- **Optional AI agent skill:** Symlink or copy [`SKILL.md`](SKILL.md) into your agent's skills directory (for example `~/.copilot/skills/vscode-chat-bridge/SKILL.md`) and replace `<repo-dir>` with your clone path.

<details>
<summary><b>Configuration (<code>config.json</code> &amp; environment variables)</b></summary>

Machine-local settings are stored outside the repository in `%LOCALAPPDATA%\vscode-chat-bridge\config.json` on Windows or `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json` on macOS and Linux. Manage new-chat defaults, `blockedModels`, and notifications directly in Paseo (**Settings → VS Code Chat Bridge** / gear icon in the chat list) or via `vsc config ...` — both share the same `config.json` file:

| Key / Env Var | Default | Description |
| --- | --- | --- |
| `defaultModel` / `VSC_DEFAULT_MODEL` | Auto (`mai-code-2` when available) | Product default for **new chats** (`vsc config set-model <id>` or Paseo Settings), with host fallback when MAI is unavailable. Follow-ups inherit each existing conversation's own last-used model. |
| `blockedModels` / `VSC_BLOCKED_MODELS` | `[]` | Model IDs or display-name substrings (or `^prefix` rules, case-insensitive) that `vsc` and chat composers refuse (`vsc config set-blocked-models <p1,p2\|off>`). |
| `defaultThinking` | `max` for MAI; model default otherwise | Default reasoning effort when supported (`vsc config set-thinking <level\|off>`). In the UI, a valid remembered tier for that model takes precedence; the CLI still uses the configured default. |
| `notifyOnStall` | `true` | Send privacy-safe stall alerts when a `pushScript` is configured. Waiting-for-input is input-priority and remains enabled independently of this switch. |
| `notifyOnComplete` | `false` | Opt in to a single privacy-safe push when a watched prompt's final answer completes (automatically suppresses subagent/stage chats and intermediate pre-wakeup turns). |
| `pushScript` / `VSC_PUSH_SCRIPT` | Unset (auto-checks state dir) | Optional local push helper script (`vsc config set-push-script <path\|auto\|off>`). When unset or `"off"`, pushes are reported as skipped. |
| `VSC_PUSH_HEALTH_SUPPORTED` | Unset | Set to `"1"` only for a custom helper that explicitly implements a **read-only** `--health` JSON contract. Settings never calls `--health` on unknown helpers, preventing a status probe from becoming an accidental push. |
| `delegatedRunsDir` / `VSC_DELEGATED_RUNS_DIR` | Platform state dir | Optional directory of structured background-run folders (`vsc config set-runs-dir <path\|auto\|off>`). Silently ignored when absent or `"off"`. |
| `delegatedLauncher` / `VSC_DELEGATED_LAUNCHER` | Built-in `agy` patterns | Optional custom runner script basenames (comma-separated) recognized as delegated background launchers alongside `agy`. |
| `enablePaseoDesktopNotifications` | `false` | Opt in to Paseo 0.18+ `server.notifications.send` desktop/web toasts (kept `false` by default to avoid duplicate away-mode mobile pushes when `pushScript` is used). |
| `VSC_DISABLE_STALL_PUSH` | Unset | Set to `"1"` in the daemon environment to disable stall alerts while leaving input and opt-in completion notifications intact. |
| `VSC_DISABLE_PHONE_PUSH` | Unset | Set to `"1"` in the daemon environment to disable all automatic plugin phone push channels (stall, input, and completion). |
| `VSC_USAGE_SOURCES_FILE` | `<stateDir>/usage-sources.json` | Optional JSON file configuring local API key budgets (`litellm_key_info`) or external quota probes (`http_json`) or local helper snapshots (`card_file`) for the Usage & Allowance dashboard. |
| `VSC_CODE_CLI` | Auto-detected | Explicit path to VS Code's `code` / `code.cmd` binary if it is not in standard install locations or `PATH`. |

</details>

<details>
<summary><b>Optional integrations: Phone push, Delegated task progress &amp; Usage sources</b></summary>

None of these integrations are required—the plugin and `vsc` CLI work out of the box without them.

#### 1. Phone push (`pushScript`)

To receive privacy-safe mobile push notifications on stall/input events, opt-in final-answer completion (`notifyOnComplete`), or `vsc wait --push`, point `vsc config set-push-script <path>` at a small `.mjs`/`.js` (run with Node.js), `.py` (run with Python), `.sh`/`.cmd`, or executable helper. When Paseo **0.18+** is installed on your phone, tapping the notification jumps straight into that VS Code chat.

- **Invocation contract:** `helper [--prefix P] [--show-file PATH] [--data-json JSON] [--fallback-terminal] -- "对话 #<shortId> — <status>"`. Session-aware pushes expand their title prefix to `【VS Code · #<shortId>】` (or the approved alias), so the lock-screen title and body match the short ID shown in the plugin; raw titles and workspace paths are never passed to push relays.
- **Expected stdout:** Print `pushed` on the last line and exit `0` when delivered (or `queued` if buffered offline).
- **Recovery and health:** the plugin's in-process attention subscription persists only `running` / `completion-pending` session state and rearms self-stopping watchdogs after plugin reload, so a final completion that happened while disconnected can still be recovered without an extra daemon or scheduled task. Delivered/queued alert keys are also persisted, preventing reload-driven duplicates. Empty AHP `cancelled` request placeholders emitted during host resume are not treated as real conversation interruptions; genuine cancelled/error turns still alert. Session-aware Expo pushes use a stable hashed `collapseId`, so iOS replaces the older displayed state for that same chat while different chats stay independent. Paseo Settings performs a read-only `--health` probe only for helpers that declare the explicit contract marker and surfaces pending retries, token/device expiry, app/plugin preference vetoes, Expo receipt state, and the explicit physical boundary: a push-service receipt does not prove that the phone displayed a notification.
- **Minimal Node.js example (`push-helper.mjs`):**
  ```js
  #!/usr/bin/env node
  const args = process.argv.slice(2);
  const sep = args.indexOf("--");
  const body = sep >= 0 ? args[sep + 1] : args.at(-1);
  const idx = args.indexOf("--data-json");
  const data = idx >= 0 ? JSON.parse(args[idx + 1]) : {};
  const res = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: process.env.EXPO_PUSH_TOKEN, title: "VS Code", body, data }),
  });
  if (!res.ok) process.exit(1);
  console.log("pushed");
  ```

#### 2. Delegated task progress (`delegatedRunsDir`)

If your workflow delegates long-running tasks from Copilot to an external CLI runner that writes `run_meta.json`, `progress.jsonl`, and `summary.json` under `<delegatedRunsDir>/<runId>/`, the bridge suppresses false stall alerts while that runner is healthy and renders a strictly read-only **后台委派任务** (*Delegated Task*) progress card in chat detail. If the directory does not exist or is set to `"off"`, the panel stays hidden. See [docs/HEALTH-MATRIX.md](docs/HEALTH-MATRIX.md#delegated-run-directory-format) for the file schema.

#### 3. Usage & Allowance sources (`usage-sources.json`)

The Usage & Allowance dashboard works out of the box with Paseo provider quotas. To also display LiteLLM-compatible API key budgets (`litellm_key_info`, also registered with Paseo's native `configured-api-budgets` usage source) or authenticated JSON quota endpoints (`http_json`), create `usage-sources.json` inside your state directory (`%LOCALAPPDATA%\vscode-chat-bridge\usage-sources.json` on Windows or `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/usage-sources.json` on macOS/Linux):

```json
{
  "sources": [
    {
      "id": "gateway-budget",
      "title": "API Gateway Budget",
      "kind": "litellm_key_info",
      "url": "https://gateway.example.test/key/info",
      "keyEnv": "MY_GATEWAY_API_KEY",
      "authScheme": "Bearer",
      "unit": "USD"
    }
  ]
}
```

- Sources are fetched on open or manual refresh by default. A `card_file` source may explicitly opt into background TTL refresh with `"backgroundRefresh": true`; failures back off instead of hammering the helper. Requests use OS root CAs when available (`tls.getCACertificates("system")`), support `keyFile` or `keyEnv` without logging secrets, and never extract browser cookies or automate interactive SSO logins.
- **`card_file` (local helper snapshots):** for portals that need your own sign-in flow, let a script you control write a snapshot JSON with `generatedAt`, optional `lastError`, cards, and per-card `observedAt`. `generatedAt` is the local cache timestamp; `observedAt` remains the upstream portal cutoff. `refreshAfterSeconds` defines the normal TTL; `exhaustedRefreshAfterSeconds` can opt an Antigravity-aware source into a slower cadence while real weekly-limit evidence is still waiting for its reset, but schedules the next check no later than that reset. Setting `backgroundRefresh: true` lets the existing plugin process schedule one hidden helper with single-flight locking, result-cache invalidation, external-lock handling, and exponential failure backoff. `refreshWaitMs` defaults to 5000 and is capped at 8000. Exit `75` means another helper is already running and is treated as busy, not success. A card may use `order`, `absorbProviders`, and `breakdown.collapsedRows`.
- **Card order:** any source or snapshot card may set a numeric `order`; cards are sorted ascending, and cards without one keep their position after the ordered ones.
- **Antigravity usage vs quota:** Tokens displays its 7-day Pacific-time estimated dollar amount without dividing it by the `$50` reference or drawing a fake quota bar. If the estimate crosses the reference, the card labels that as a risk. A structured `agy usage --json` result supplies a real CLI remaining percentage/reset window; otherwise the bridge truthfully says the CLI has no quota summary and relies on actual weekly-limit rejections. Reset countdowns and “reset due, awaiting confirmation” state use absolute timestamps plus the newest real evidence. This probe is non-LLM: it never sends a model request merely to test quota. Team Gemini per-person figures remain withheld because monthly seat/token estimates cannot be compared honestly with personal weekly quota state.
- **Usage card hierarchy:** Copilot is first, Gemini second, and Team third. Decision-useful quota/reset facts stay prominent; source cutoffs, update delay, 30-day model/token statistics, and seat/license metadata are folded into the bottom explanation section.

</details>

## Usage

### In Paseo (Mobile & PC)

- **Sidebar:** Tap **VS Code Chats** (**VS Code 对话**) or **Usage & Allowance** (**用量与额度**) in the top sidebar header.
- **Settings:** Open **Settings → VS Code Chat Bridge** (or tap the **Settings** button in the chat list header) to configure new-chat default model & reasoning tier, `blockedModels`, and notification toggles (`notifyOnStall`, `notifyOnComplete`, desktop toasts).
- **Command Center (`Ctrl+K` / `⌘K`):** Run **Open VS Code Chats**, **New VS Code Chat**, **Open Usage & Allowance Dashboard**, **VS Code Chat Bridge Settings**, or—inside a workspace—**Open VS Code Chats in Tab** / **Open Usage & Allowance in Tab** (Chinese: **打开 VS Code 对话**, **新建 VS Code 对话**, **打开用量与额度看板**, **打开 VS Code 对话设置**, **在标签页打开 VS Code 对话**, **在标签页打开用量与额度看板**).
- **Workspace Panel:** Add the **VS Code Chats** (**VS Code 对话**) or **Usage & Allowance** (**用量与额度**) tab inside any Paseo workspace; the chats tab is scoped to that folder.

### Standalone `vsc` CLI

After running `npm link` in the clone (or substituting `node cli/vsc.mjs` for `vsc`):

```bash
# Browse, filter & monitor
vsc ls                                      # Needs-input & running chats first
vsc ls --unread                             # Only unread chats
vsc ls --archived                           # Only archived chats
vsc show 1 -n 5                             # Status, pending prompts & last 5 turns
vsc tail a1b2c3d4                           # Stream live events until Ctrl+C
vsc wait 1 --push                           # Block until turn ends or needs input

# Read state, answer & approve
vsc read 1                                  # Mark session as read (syncs with VS Code)
vsc unread 1                                # Mark session as unread
vsc rename 1 --title "Release triage"       # Rename natively in VS Code
vsc pin 1                                   # Star in Paseo + native VS Code Agents Pin
vsc archive 1                               # Archive natively in VS Code
vsc unarchive 1                             # Restore from archive
vsc answer 1 "dual-key"                     # Answer a pending ask_user question
vsc approve 1                               # Allow pending tool confirmation
vsc deny 1 --reason "Skip e2e"              # Deny pending tool confirmation

# Start, follow up, steer & queue
vsc new --cwd ~/projects/app --prompt-file task.md --model claude-sonnet-4.5
# Windows: vsc new --cwd D:\Projects\app --prompt-file task.md --model claude-sonnet-4.5
vsc new --no-folder --prompt "Summarize HTTP/3 congestion control"
vsc send 1 --prompt-file next.md --queue
vsc queue 1 ls
vsc stop 1
```

<details>
<summary><b>CLI reference (<code>REF</code> syntax, <code>--json</code>, exit codes)</b></summary>

- **Full options per command:** Run `vsc help` or `vsc help <command>`.
- **`REF`** accepts: (1) a 1-based row number from the last `vsc ls`, (2) a session or chat ID prefix (`a1b2c3d4`), (3) a case-insensitive title substring, or (4) a full `ahp-session:/…` / `ahp-chat:/…` URI. Ambiguous matches fail closed and print candidate IDs.
- **`--json`** outputs structured JSON on `ls`, `show`, `wait`, `read`, `unread`, `rename`, `pin`, `unpin`, `archive`, `unarchive`, `answer`, `approve`, `deny`, `stop`, `new`, `send`, `queue`, `models`, and `folders`—recommended for scripts and AI agents.
- **`--width N`** overrides terminal column width (`< 72` columns uses a two-line phone layout; `≥ 72` uses an aligned table). `NO_COLOR=1` disables ANSI colors.
- **Exit codes:** `0` OK / turn completed · `1` usage, bridge, or turn error · `2` chat needs user input · `124` `wait` timed out · `130` interrupted (`Ctrl+C`).

</details>

## Privacy & security

- **No telemetry or extra always-on process.** The plugin contacts no server of its own. Mounted live list/detail subscriptions stop on unmount; one bounded, event-driven in-process attention subscription and self-stopping per-session watchdogs handle notification recovery without adding a daemon or scheduled task. Phone ↔ PC traffic uses Paseo's end-to-end encrypted connection (direct on LAN or through Paseo's relay). Optional phone pushes go through your configured `pushScript` (for example Expo/APNs/FCM) and carry **only** a privacy-safe `#<shortId>` (or explicit user-set non-sensitive alias), a short status word, and allow-listed routing IDs—never raw conversation titles, folder paths, prompts, or tokens.
- **In-memory local credentials & zero browser-cookie scraping.** VS Code's `connectionToken` stays in process memory and is stripped before any diagnostic output. Optional `usage-sources.json` probes use only user-configured `keyFile`/`keyEnv` headers on demand and never read browser cookies or automate SSO logins.
- **Read-only local storage & explicitly scoped file preview.** `agent-host.db`, `events.jsonl`, and any `delegatedRunsDir` files are opened strictly read-only. In-chat file preview permits an explicitly tapped absolute file or directory outside the workspace, matching the read-only PC Files browser. Transcript mentions still authorize only the exact named file; explicit directory browsing omits sensitive children and symlinks that escape the opened directory, while UNC shares and Windows device paths remain blocked. Text/source files up to 10 MiB are accepted and paged through bounded line/byte windows.
- **Global PC Files is read-only, but intentionally unscoped.** The separate PC Files RPCs accept any filesystem/UNC location the daemon account can read and reject only technical hazards such as Windows device namespaces, binary/size limits, and timed-out paths. Credential-looking files are not denied: the reader requires explicit confirmation before requesting their content. Existing in-chat `vsc.file.preview` scope rules remain unchanged.
- **Linear-time Markdown sanitization & CI privacy checks.** Untrusted HTML, auto-loading images, and unsafe URL schemes are neutralized before preview, and [`tools/privacy-scan.mjs`](tools/privacy-scan.mjs) runs on every CI push.

Full details: [SECURITY.md](SECURITY.md).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `"VS Code agent host is not running"` | Desktop VS Code is closed, or Copilot Chat's Agent Host is inactive. Open VS Code on your PC, sign in to GitHub Copilot, and check `code agent ps`. |
| `"Unsupported agent host protocol version …"` | A VS Code update bumped AHP past `1.2.x`. Read-only commands (`ls`, `show`, `tail`, `wait`) keep working via fallback; run `npm run contract` and update the plugin. |
| Plugin does not appear in Paseo on phone | Check `paseo plugin ls` shows `running` (`"pluginsEnabled": true` in `~/.paseo/config.json`) and update the mobile Paseo app to **≥ 0.17.4** (**≥ 0.18.0** for push-to-chat jump). |
| Tapping a phone push opens a terminal instead of the chat | Your mobile Paseo app is on `0.17.x`. Update Paseo on your phone to **0.18.0+** to jump straight into chat detail. |
| `Liveness check timed out (15000ms)` prevents a send or draft save | Align the phone, desktop app, and daemon on 0.18.2+ where possible, then let Paseo reconnect. The plugin retains the draft and retries after live streaming returns; plugin logs now include >1 s RPC timing and >500 ms event-loop lag diagnostics. For another reproduction, you may opt in to local VS Code AHP wire logging with `"chat.agentHost.ahpJsonlLoggingEnabled": true`; restart VS Code afterward. The logs stay local but may contain protocol metadata. |
| Garbled Chinese characters in Windows terminal | Invoke `node cli/vsc.mjs ...` directly instead of piping through legacy Windows PowerShell 5.1 without UTF-8 console encoding. |
| Local code edits do not show in Paseo | Run `npm run typecheck` and `paseo plugin reload vscode-chat-bridge`. |

<details>
<summary><b>Limitations &amp; known issues</b></summary>

- **Desktop VS Code must be running (optional Windows silent background host).** On Windows, closing the last VS Code window normally exits Electron (`window-all-closed`) and stops its embedded Agent Host. For hands-free local persistence where UI windows act as front ends and closing all windows keeps running tasks alive, see [`tools/vscode-bg-host.ps1`](tools/vscode-bg-host.ps1) and [`tools/Start-VSCodeBgHost.vbs`](tools/Start-VSCodeBgHost.vbs) (uses a dedicated hidden anchor folder so default folder opens do not reuse it; set `"window.openFilesInNewWindow": "on"` and `"window.openFoldersInNewWindow": "on"` in VS Code settings for full isolation, and reopen UI windows via `-Action open` or `code -n` when 0 visible windows remain). Note: unlike Paseo's standalone Node daemon, desktop VS Code stays resident in memory, elevated VS Code instances require running the helper at matching elevation, and `File -> Exit` (`Ctrl+Q`) or OS reboot still exits it.
- **Physical iPhone verification status.** Release `v0.5.0` UI components, the usage dashboard, compact overflow tray, and swipe responder logic were verified via automated React Test Renderer suites and a live Paseo `0.18.2` daemon; verify native haptics, touch thresholds, IME behavior, and push-tap routing on-device after updating.
- **Usage Dashboard authentication & SSO boundaries.** External sources configured in `usage-sources.json` require valid user-maintained tokens (`keyFile`/`keyEnv`): endpoints returning HTTP `401` (`expired_auth`) need reauthentication/token refresh, and portals gated by interactive browser SSO (`302` redirect or HTML login page, `sso_required`) cannot be queried automatically because the plugin intentionally never extracts browser cookies or automates SSO sign-in.
- **Multi-model routers (Copilot `auto` / Fusion) & `blockedModels`.** AHP 1.2.0 does not expose a per-request client-side model exclusion flag on multi-model routers such as Copilot `auto` / Fusion, so routing through Fusion cannot guarantee exclusion of specific models; keep router IDs blocked in `blockedModels` (for example `^auto`) whenever strict model exclusion is required.
- **Standalone push-helper callers.** While this plugin suppresses intermediate/stage notifications internally, independent external scripts that invoke a shared local push helper directly without stage metadata cannot be prevented by this plugin from emitting intermediate alerts.
- **Optional local helpers are not bundled.** Installing or updating the GitHub plugin release does not install personal push helpers or external delegated-run orchestrators; those remain optional user-managed local tools outside this repository.
- **Interactive OAuth / MCP sign-in (`toolAuthentication`).** Browser sign-in flows for MCP tools still need to be completed on your PC in VS Code.
- **Native Paseo parity blockers (Paseo 0.18.1 / AHP 1.2.0).** Paseo's plugin SDK currently exposes `navigation.openAgent`, `openWorkspace`, and Electron `openBrowser`, but no plugin `openFile` API and no `onLinkPress` prop on `<Markdown>`, so file preview runs inside the plugin's own modal (`vsc.file.preview`). Conversation branching/forking (`forkMenu`), Mermaid/SVG rendering, voice dictation, and composer image uploads are currently blocked by missing AHP 1.2.0 wire RPCs or plugin SDK hooks.
- **Native Agents session synchronization.** AHP 1.2 exposes no pin mutation, so Pin uses the optional [`vscode-pin-bridge/`](vscode-pin-bridge/) companion and falls back to local `ui-state.json` when unavailable. Confirmed Delete instead uses AHP 1.2 `disposeSession` directly, after checking the exact session and all its chats for active work; the host can also clean an associated isolated worktree. The status check and deletion are not atomic. A lost response or unverifiable session list is reported as an uncertain result: refresh and inspect before retrying. Older bridge clients may still use the companion's desktop-confirmation handoff. No process writes `state.vscdb` directly.
- **iOS left-edge swipe-back (`@getpaseo/plugin@0.17.4`).** Paseo's plugin SDK cannot intercept iOS's system edge-swipe gesture. Re-opening **VS Code Chats** (**VS Code 对话**) restores your last session, per-chat reading position, and unsent drafts.
- **Queued message editing.** Because AHP 1.2's `chat/pendingMessageSet` lacks atomic compare-and-set, editing a queued item converts it into a composer draft and removes the original item by hash only after your edited message is sent.
- **Multi-device concurrent draft edits.** Draft conflict detection uses single-daemon server revisions and surfaces a manual conflict card ("Keep Both" or confirmed overwrite) rather than automatic 3-way merge; rapid millisecond-level cross-device races or multiple independent daemon writers to the same state directory are outside guaranteed zero-loss bounds.

</details>

## Updating & uninstalling

```bash
# GitHub installation: check & apply updates (or pass --ref vX.Y.Z)
paseo plugin update vscode-chat-bridge --check
paseo plugin update vscode-chat-bridge --yes

# Local clone installation: pull & reload
git pull --ff-only
paseo plugin reload vscode-chat-bridge

# Uninstall from Paseo
paseo plugin remove vscode-chat-bridge
```

Across multiple PCs, run `paseo plugin update vscode-chat-bridge --yes` on Git installs or `git pull --ff-only && paseo plugin reload vscode-chat-bridge` on local clones. Your local `config.json` and unsent drafts live outside the plugin folder and are left untouched by updates or `paseo plugin remove`.

## Contributing

Issues and pull requests are welcome at [github.com/MusingZone/paseo-vscode-chat-bridge](https://github.com/MusingZone/paseo-vscode-chat-bridge). See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for local setup, hermetic tests (`npm test`), and architecture rules. Maintainer release checklist: [RELEASING.md](RELEASING.md). Release history: [CHANGELOG.md](CHANGELOG.md).

## Credits

- Built on the [Paseo Plugin SDK](https://paseo.sh/docs/plugins) (`@getpaseo/plugin`) and VS Code's local Agent Host Protocol.

## License

[MIT](LICENSE) © 2026 MusingZone.
