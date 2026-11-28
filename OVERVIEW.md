# VS Code Chat Bridge

Browse, monitor, answer, and start native VS Code Copilot chats directly inside Paseo on mobile and PC.

> **Note:** In the Paseo app, the plugin UI is currently Simplified Chinese and appears in the sidebar and workspace tabs as **VS Code 对话**.

## How it works

The plugin runs a daemon-side handler on your PC that connects to the running VS Code editor's local Agent Host Protocol (AHP 1.0–1.2) endpoint over its OS-permissioned named pipe or UNIX domain socket. Phone ↔ PC traffic uses Paseo's end-to-end encrypted host connection (direct on LAN or through Paseo's relay). The plugin opens no extra ports of its own, keeps VS Code's `connectionToken` strictly in daemon memory, and falls back to read-only SQLite and JSONL inspection if a future VS Code update bumps the protocol version.

## Setup and requirements

- **Paseo ≥ 0.17.4** on your PC daemon and client apps (tested on **0.17.4** and **0.18.1**; **≥ 0.18.0** on mobile enables tapping an optional phone push notification to jump directly into the target VS Code chat; 0.17.x mobile apps fall back to a workspace terminal guide; enable plugins in **Settings → Plugins → Enable plugins**).
- **Desktop VS Code ≥ 1.144** open on your PC with GitHub Copilot signed in (tested on **VS Code 1.147**; no extra VS Code setting is needed on default installs when the **Copilot** harness is selected—enable `"chat.agentHost.byokModels.enabled": true` only for custom BYOK model endpoints; `code agent ps` verifies the local Agent Host is active).
- **Node.js ≥ 22.15** on your PC if you also use the standalone `vsc` CLI or run local tests.
- Machine-local settings (`defaultModel`, `blockedModels`, `defaultThinking`, optional `pushScript`, optional `delegatedRunsDir`, optional `delegatedLauncher`, and `enablePaseoDesktopNotifications`) live in `%LOCALAPPDATA%\vscode-chat-bridge\config.json` on Windows or `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json` on macOS and Linux.

## Capabilities, optional integrations, and limits

- **Attention-first chat list:** Search and filter VS Code chats with needs-input and running chats pinned first, plus a one-tap jump banner.
- **Safe Markdown preview:** Renders headings, emphasis, links, lists, fenced code, and GFM tables with a one-tap raw source toggle while neutralizing raw HTML, auto-loading images, and unsafe URL schemes.
- **Mobile answers & tool approvals:** Answer `ask_user` / `inputRequest` prompts (choices, text, boolean, numbers, plan review) and approve or deny tool calls from your phone. Interactive OAuth / MCP `toolAuthentication` sign-in flows still require VS Code on your PC.
- **Start, steer, queue & keep drafts:** Start native VS Code chats in an existing folder or workspaceless mode, steer or queue messages mid-turn with 10-minute undo recovery, and persist drafts locally with conflict snapshots ("Keep Both").
- **Optional integrations:** Phone push notifications require a user-configured `pushScript` helper (sent via Expo's push service with only `<title> — <status>`, never chat prose or tokens); the read-only **后台委派任务** (*Delegated Task*) progress card appears only when external runners write structured progress in `delegatedRunsDir`.
