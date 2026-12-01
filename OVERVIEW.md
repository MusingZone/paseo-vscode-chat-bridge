# VS Code Chat Bridge

Browse, monitor, answer, and start native VS Code Copilot chats directly inside Paseo on mobile and PC.

> **Note:** In the Paseo app, the plugin UI is currently Simplified Chinese and appears in the sidebar and workspace tabs as **VS Code 对话**.

## How it works

The plugin runs a daemon-side handler on your PC that connects to the running VS Code editor's local Agent Host Protocol (AHP 1.0-1.2) endpoint over its OS-permissioned named pipe or UNIX domain socket. Phone to PC traffic uses Paseo's end-to-end encrypted host connection (direct on LAN or through Paseo's relay). The plugin opens no extra ports of its own, keeps VS Code's `connectionToken` strictly in daemon memory, and falls back to read-only SQLite and JSONL inspection if a future VS Code update bumps the protocol version.

## Setup and requirements

- **Paseo >= 0.17.4** on your PC daemon and client apps (tested on **0.17.4** and **0.18.1**; **>= 0.18.0** on mobile enables tapping an optional phone push notification to jump directly into the target VS Code chat; 0.17.x mobile apps fall back to a workspace terminal guide; enable plugins in **Settings -> Plugins -> Enable plugins**).
- **Desktop VS Code >= 1.144** open on your PC with GitHub Copilot signed in (tested on **VS Code 1.147**; no extra VS Code setting is needed on default installs when the **Copilot** harness is selected; enable `"chat.agentHost.byokModels.enabled": true` only for custom BYOK model endpoints; `code agent ps` verifies the local Agent Host is active).
- **Node.js >= 22.15** on your PC if you also use the standalone `vsc` CLI or run local tests.
- **Machine-local state:** Settings (`defaultModel`, `blockedModels`, `defaultThinking`, optional `pushScript`, optional `delegatedRunsDir`, optional `delegatedLauncher`, and `enablePaseoDesktopNotifications`) live in `%LOCALAPPDATA%\vscode-chat-bridge\config.json` on Windows or `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json` on macOS and Linux. Unsent drafts, per-chat reading positions, remembered composer model/thinking preferences, and acknowledged historical failure markers live alongside them in `draft.json`, `chat-drafts.json`, and `ui-state.json`.

## Capabilities, data boundaries, and limits

- **Attention-first chat list & fast re-entry:** Search and filter VS Code chats with needs-input and running chats pinned first, a one-tap jump banner, and warm in-session list caching that displays the last snapshot immediately while live status refreshes.
- **Per-chat reading position & clean mobile reading:** First visits open at the latest output once content and viewport layout are measured, while reopening a chat restores your last reading position without snapping away when new messages stream in (an unread jump pill lets you return to the bottom). Safe Markdown preview renders headings, emphasis, links, lists, fenced code, and GFM tables while neutralizing raw HTML, auto-loading images, and unsafe URL schemes; switching between Preview and Raw source lives in the header overflow menu (`⋯`) to leave more room for messages.
- **Dismissible historical failure emphasis:** Ended failed or interrupted turns can be acknowledged from the list or detail view to clear persistent red emphasis across restarts without deleting history, while new distinct errors and active actionable alerts (needs-input or stalled turns) always remain highlighted.
- **Mobile answers & tool approvals:** Answer `ask_user` / `inputRequest` prompts (choices, text, boolean, numbers, plan review) and approve or deny tool calls from your phone. Interactive OAuth / MCP `toolAuthentication` sign-in flows still require VS Code on your PC.
- **Start, steer, queue & remembered model selection:** Start native VS Code chats in an existing folder or workspaceless mode, steer or queue messages mid-turn with 10-minute undo recovery, and remember your last explicitly selected valid model and thinking level across chats and relaunches without silently overriding an existing chat's valid model or local `blockedModels` rules.
- **Draft recovery & known multi-device limits:** Unsent drafts persist locally with server-assigned CAS revisions and side-by-side conflict snapshots ("Keep Both"). Millisecond-level concurrent edits from two devices surface a manual conflict card rather than automatic 3-way merge, and guarantees assume a single daemon process owning local state files.
- **Data read, permissions, and where data goes:** The unsandboxed daemon plugin reads VS Code's local AHP endpoint metadata (keeping `connectionToken` in memory only), local SQLite/JSONL session records in read-only mode on protocol fallback, local bridge state files, and optional `delegatedRunsDir` metadata. Chat content travels only over your Paseo client-daemon encrypted connection; the plugin collects no telemetry and makes no external network calls unless you configure an optional `pushScript` (which sends only `<title> - <status>`, never chat prose or tokens). The read-only **后台委派任务** (*Delegated Task*) progress card appears only when external runners write structured progress in `delegatedRunsDir`.
