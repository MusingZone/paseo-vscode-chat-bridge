# Security Policy

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Instead, use GitHub's private vulnerability reporting: **Security → Report a vulnerability** at <https://github.com/MusingZone/paseo-vscode-chat-bridge/security>.

You can expect an initial response within 7 days.

## Security & privacy architecture

- **Trusted Paseo plugin execution model.** Like all Paseo plugins, `index.server.ts` runs as trusted local code inside a Paseo daemon subprocess under your OS user account, and `index.client.tsx` runs inside the Paseo app. Only install plugins from sources and revisions you trust.
- **No telemetry & zero extra network ports.**
  - The plugin contacts no server of its own and opens **no** HTTP/WebSocket listener or TCP port.
  - Phone ↔ PC traffic uses Paseo's end-to-end encrypted host connection (direct on LAN or through Paseo's relay), with every RPC and subscription payload validated by Zod schemas on both ends.
  - On your PC, the bridge connects to VS Code's Agent Host over its OS-permissioned named pipe (`\\.\pipe\...` on Windows) or user-owned UNIX domain socket.
- **In-memory local endpoint credentials.**
  - VS Code's local `connectionToken` is read from the per-user endpoint registry (`%APPDATA%\Code\agent-host\local-endpoint\entries\` on Windows, `~/Library/Application Support/Code/...` on macOS, `~/.config/Code/...` on Linux) and held strictly in process memory for the WebSocket upgrade handshake.
  - `redactEndpoint()` strips `connectionToken` before any diagnostic output.
- **Strictly read-only storage access.**
  - Fallback session and transcript inspection opens `agent-host.db` in SQLite read-only mode (`{ readOnly: true }` / `mode=ro`) and never writes, locks, or alters VS Code databases or `events.jsonl` transcripts.
  - The optional delegated background-run progress reader (`vsc.agy.progress`) validates `runId` against `^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$`, rejects path traversal tokens, colons, and symbolic links via `lstatSync` + `realpathSync` containment checks inside `delegatedRunsDir`, caps JSON reads at 2 MiB, and exposes zero process-kill or file-write actions.
- **Linear-time Markdown sanitization (`shared/markdown.ts`).**
  - Before rendering assistant Markdown on mobile or PC, `sanitizeMarkdownForPreview()` neutralizes raw HTML tags/comments, auto-loading CommonMark/GFM images (preventing remote tracking pixels), and plain, percent-encoded, or HTML-entity-encoded unsafe URL schemes (`javascript:`, `vbscript:`, `data:`, `file:`, `blob:`) using linear `O(n)` scanners with a 1 MiB input bound (immune to ReDoS).
- **Status-only push notifications.**
  - Optional phone push notifications (sent by your configured `pushScript` through Expo's push service and APNs/FCM) contain **only** `<sanitized title (≤80 chars)> — <status label>` and allow-listed Paseo routing identifiers (`pluginId`, `screenId`, `notificationId`, `session`, `reason`, capped at 1024 UTF-8 bytes).
  - Chat prompts, assistant responses, pending question text, tool arguments, background log lines, and push tokens are never embedded in push payloads or diagnostic strings.
- **Fail-closed protocol & mutation guards.**
  - Unrecognized future VS Code AHP versions automatically disable write actions (`new`, `send`, `answer`, `approve`, `stop`) while preserving read-only inspection.
  - Non-atomic in-place pending-message edits (`vsc.pending.edit`) fail closed with `PENDING_EDIT_UNSUPPORTED`; pending-message removal verifies the expected UTF-8 SHA-256 text hash before dispatching `chat/pendingMessageRemoved`.
