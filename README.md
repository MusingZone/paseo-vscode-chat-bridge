# VS Code Chat Bridge — Continue Your VS Code Copilot Chats on Your Phone

[![CI](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/paseo-vscode-chat-bridge?include_prereleases)](https://github.com/MusingZone/paseo-vscode-chat-bridge/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.17.4-4c8dff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** | [简体中文](README.zh-CN.md)

**Check on, answer, and start your VS Code Copilot chats from your phone.** VS Code Chat Bridge is a [Paseo](https://paseo.sh) plugin (plugin ID `vscode-chat-bridge`, shown in the app as **VS Code 对话**): it lists the Copilot chats running in VS Code on your PC, lets you answer the agent's questions and approve tool calls with one tap, and starts new chats that run directly in VS Code so you can pick right back up at your keyboard. A zero-dependency `vsc` CLI provides the same controls from any terminal.

- **Real VS Code chats:** Every chat loads your workspace hooks, skills, custom instructions, and MCP tools—not a separate sandbox.
- **Built for mobile thumbs:** Chats waiting on you sort to the top, unsent drafts survive app switches (keeping both copies on conflict), and Chinese Pinyin input stays smooth and drop-free.
- **Zero extra ports:** Connects locally on your PC over VS Code's named pipe or UNIX socket inside Paseo's end-to-end encrypted connection. Optional phone pushes send only `<title> — <status>`.

| Attention-First Chat List | Question & Tool Approval |
| :---: | :---: |
| <picture><img src="images/chat-list.png" alt="Chat list with needs-input banner" width="340"></picture> | <picture><img src="images/input-approval.png" alt="Answering a question and approving a tool call" width="340"></picture> |

> **Interface language:** The in-app UI is currently Simplified Chinese; menu names below are shown as they appear in the app, with English translations. Screenshots are generated from the plugin's real component tree with synthetic demo data ([`tools/render-screenshots.mjs`](tools/render-screenshots.mjs)); the outer phone frame is a mock-up, not Paseo's own chrome. Not affiliated with or endorsed by Microsoft, GitHub, or Paseo.

## Quick start

1. **Install and pair Paseo:** Install [Paseo](https://paseo.sh) (**≥ 0.17.4**, tested on **0.17.4** and **0.18.1**; **0.18.0+** recommended on mobile for tap-to-open chat pushes) on your PC and phone, pair them, and enable plugins (**Settings → Plugins → Enable plugins**, or `"pluginsEnabled": true` in `~/.paseo/config.json`).
2. **Keep desktop VS Code open:** Open desktop VS Code on **Windows, macOS, or Linux** (**≥ 1.144**, tested on **1.147**; AHP v1.0 and `code agent` shipped in 1.144) with GitHub Copilot signed in. No extra VS Code setting is needed on default installs—just keep the default **Copilot** harness selected in the chat harness picker (enable `"chat.agentHost.byokModels.enabled": true` only if you use custom BYOK model endpoints), and run `code agent ps` on your PC to verify the Agent Host is active (Node.js **≥ 22.15** is also needed for the standalone `vsc` CLI).
3. **Install the plugin:**
   ```bash
   paseo plugin install github:MusingZone/paseo-vscode-chat-bridge
   paseo plugin ls   # status should reach "running"
   ```
   On your phone, open the Paseo sidebar and tap **VS Code 对话** (*VS Code Chats*).

## Features

| Feature | What you get |
| --- | --- |
| **Attention first** | Chats that need your input—then running ones—sort to the top, with a one-tap banner when a chat asks for attention. |
| **Answer & approve** | Reply to agent questions (single/multi-select, free text, boolean, numbers, plan review) and allow or deny tool calls on your phone. |
| **Readable on a phone** | Clean sanitized Markdown, code blocks, and GFM tables with Paseo dark/light theme support, per-chat reading position restoration (latest at bottom on first visit, restored scroll offset on reopen), and a decluttered header with Preview/**源码** (*Raw*) switching in the `⋯` overflow menu. |
| **Start or steer** | Start a chat in any recent folder or without a folder; remembers your last explicitly used valid model and thinking level across chats without silently changing an existing chat's model; steer or queue follow-ups mid-turn with a 10-minute undo banner. |
| **Drafts protected** | Unsent prompts save automatically on Back or app switch; concurrent edits from two devices surface a conflict card with side-by-side "Keep Both" recovery instead of silent overwrites. |
| **Turn health & dismissible history errors** | Distinguishes normal tool calls, async shells, and optional [delegated background runs](docs/HEALTH-MATRIX.md#what-is-a-delegated-run) from stalled turns, lets you acknowledge past ended failures to clear persistent red emphasis without hiding new errors or deleting history, and supports optional status-only phone pushes. |
| **Standalone `vsc` CLI** | Zero-dependency Node.js CLI (`cli/vsc.mjs`) with narrow-screen CJK formatting and `--json` output for scripts and AI agents. |

| Streaming Detail & Delegated Progress | Draft-Safe New Chat |
| :---: | :---: |
| <picture><img src="images/chat-detail.png" alt="Chat detail with Markdown table, credits, and delegated task progress" width="340"></picture> | <picture><img src="images/new-chat.png" alt="Draft-safe new chat screen" width="340"></picture> |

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
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge --ref v0.1.0

paseo plugin ls
```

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

Machine-local settings are stored outside the repository in `%LOCALAPPDATA%\vscode-chat-bridge\config.json` on Windows or `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json` on macOS and Linux. Inspect or update them with `vsc config ...`:

| Key / Env Var | Default | Description |
| --- | --- | --- |
| `defaultModel` / `VSC_DEFAULT_MODEL` | `"claude-sonnet-4.5"` | Default model ID for new chats (`vsc config set-model <id>`). |
| `blockedModels` / `VSC_BLOCKED_MODELS` | `[]` | Model IDs or display-name substrings (or `^prefix` rules, case-insensitive) that `vsc` and chat composers refuse (`vsc config set-blocked-models <p1,p2\|off>`). |
| `defaultThinking` | `null` (model default) | Default reasoning effort (`low` \| `medium` \| `high` \| `xhigh` \| `max`), used when supported by the model (`vsc config set-thinking <level\|off>`). |
| `pushScript` / `VSC_PUSH_SCRIPT` | Unset (auto-checks state dir) | Optional local push helper script (`vsc config set-push-script <path\|auto\|off>`). When unset or `"off"`, pushes are silently skipped. |
| `delegatedRunsDir` / `VSC_DELEGATED_RUNS_DIR` | Platform state dir | Optional directory of structured background-run folders (`vsc config set-runs-dir <path\|auto\|off>`). Silently ignored when absent or `"off"`. |
| `delegatedLauncher` / `VSC_DELEGATED_LAUNCHER` | Built-in `agy` patterns | Optional custom runner script basenames (comma-separated) recognized as delegated background launchers alongside `agy`. |
| `enablePaseoDesktopNotifications` | `false` | Opt in to Paseo 0.18+ `server.notifications.send` desktop/web toasts (kept `false` by default to avoid duplicate away-mode mobile pushes when `pushScript` is used). |
| `VSC_DISABLE_STALL_PUSH` | Unset | Set to `"1"` in the daemon environment to disable automatic stall/input watchdog pushes. |
| `VSC_CODE_CLI` | Auto-detected | Explicit path to VS Code's `code` / `code.cmd` binary if it is not in standard install locations or `PATH`. |

</details>

<details>
<summary><b>Optional integrations: Phone push &amp; Delegated task progress</b></summary>

Neither integration is required—the plugin and `vsc` CLI work out of the box without them.

#### 1. Phone push (`pushScript`)

To receive status-only mobile push notifications on stall/input events or `vsc wait --push`, point `vsc config set-push-script <path>` at a small `.mjs`/`.js` (run with Node.js), `.py` (run with Python), `.sh`/`.cmd`, or executable helper. When Paseo **0.18+** is installed on your phone, tapping the notification jumps straight into that VS Code chat.

- **Invocation contract:** `helper [--prefix P] [--cwd DIR] [--show-file PATH] [--data-json JSON] [--fallback-terminal] -- "<title> — <status>"`
- **Expected stdout:** Print `pushed` on the last line and exit `0` when delivered (or `queued` if buffered offline).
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

</details>

## Usage

### In Paseo (Mobile & PC)

- **Sidebar:** Tap **VS Code 对话** (*VS Code Chats*) in the top sidebar header.
- **Command Center (`Ctrl+K` / `⌘K`):** Run **打开 VS Code 对话** (*Open VS Code Chats*), **新建 VS Code 对话** (*New VS Code Chat*), or—inside a workspace—**在标签页打开 VS Code 对话** (*Open in Workspace Tab*).
- **Workspace Panel:** Add the **VS Code 对话** tab inside any Paseo workspace to filter chats to that folder.

### Standalone `vsc` CLI

After running `npm link` in the clone (or substituting `node cli/vsc.mjs` for `vsc`):

```bash
# Browse & monitor
vsc ls                                      # Needs-input & running chats first
vsc show 1 -n 5                             # Status, pending prompts & last 5 turns
vsc tail a1b2c3d4                           # Stream live events until Ctrl+C
vsc wait 1 --push                           # Block until turn ends or needs input

# Answer & approve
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
- **`--json`** outputs structured JSON on `ls`, `show`, `wait`, `answer`, `approve`, `deny`, `stop`, `new`, `send`, `queue`, `models`, and `folders`—recommended for scripts and AI agents.
- **`--width N`** overrides terminal column width (`< 72` columns uses a two-line phone layout; `≥ 72` uses an aligned table). `NO_COLOR=1` disables ANSI colors.
- **Exit codes:** `0` OK / turn completed · `1` usage, bridge, or turn error · `2` chat needs user input · `124` `wait` timed out · `130` interrupted (`Ctrl+C`).

</details>

## Privacy & security

- **No telemetry.** The plugin contacts no server of its own. Phone ↔ PC traffic uses Paseo's end-to-end encrypted connection (direct on LAN or through Paseo's relay). Optional phone pushes go through Expo's push service (and APNs/FCM) and carry only the chat title, a short status word, and allow-listed routing IDs.
- **In-memory local credentials.** VS Code's `connectionToken` stays in process memory and is stripped before any diagnostic output.
- **Read-only local storage.** `agent-host.db`, `events.jsonl`, and any `delegatedRunsDir` files are opened strictly read-only; the delegated task card has no cancel or write actions.
- **Linear-time Markdown sanitization & CI privacy checks.** Untrusted HTML, auto-loading images, and unsafe URL schemes are neutralized before preview, and [`tools/privacy-scan.mjs`](tools/privacy-scan.mjs) runs on every CI push.

Full details: [SECURITY.md](SECURITY.md).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `"VS Code agent host is not running"` | Desktop VS Code is closed, or Copilot Chat's Agent Host is inactive. Open VS Code on your PC, sign in to GitHub Copilot, and check `code agent ps`. |
| `"Unsupported agent host protocol version …"` | A VS Code update bumped AHP past `1.2.x`. Read-only commands (`ls`, `show`, `tail`, `wait`) keep working via fallback; run `npm run contract` and update the plugin. |
| Plugin does not appear in Paseo on phone | Check `paseo plugin ls` shows `running` (`"pluginsEnabled": true` in `~/.paseo/config.json`) and update the mobile Paseo app to **≥ 0.17.4** (**≥ 0.18.0** for push-to-chat jump). |
| Tapping a phone push opens a terminal instead of the chat | Your mobile Paseo app is on `0.17.x`. Update Paseo on your phone to **0.18.0+** to jump straight into chat detail. |
| Garbled Chinese characters in Windows terminal | Invoke `node cli/vsc.mjs ...` directly instead of piping through legacy Windows PowerShell 5.1 without UTF-8 console encoding. |
| Local code edits do not show in Paseo | Run `npm run typecheck` and `paseo plugin reload vscode-chat-bridge`. |

<details>
<summary><b>Limitations &amp; known issues</b></summary>

- **Desktop VS Code must be running.** Waking a closed VS Code instance remotely is out of scope; write actions require a live local Agent Host endpoint.
- **Interactive OAuth / MCP sign-in (`toolAuthentication`).** Browser sign-in flows for MCP tools still need to be completed on your PC in VS Code.
- **iOS left-edge swipe-back (`@getpaseo/plugin@0.17.4`).** Paseo's plugin SDK cannot intercept iOS's system edge-swipe gesture. Re-opening **VS Code 对话** restores your last session, per-chat reading position, and unsent drafts.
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
