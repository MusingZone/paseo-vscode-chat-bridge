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
- **Strictly read-only storage access & scoped file preview.**
  - Fallback session and transcript inspection opens `agent-host.db` in SQLite read-only mode (`{ readOnly: true }` / `mode=ro`) and never writes, locks, or alters VS Code databases or `events.jsonl` transcripts.
  - The optional delegated background-run progress reader (`vsc.agy.progress`) validates `runId` against `^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$`, rejects path traversal tokens, colons, and symbolic links via `lstatSync` + `realpathSync` containment checks inside `delegatedRunsDir`, caps JSON reads at 2 MiB, and exposes zero process-kill or file-write actions.
  - Chat-list content recency is derived with bounded, read-only reverse tails from the local Copilot SDK `events.jsonl` transcript (up to 8 MiB, six concurrent scans). Only `user.message`, `assistant.message`, and `assistant.turn_end` timestamps count; resume/shutdown, usage, managed-plugin, read-state, and Pin metadata cannot rewrite a session's conversation age.
  - PC Files artifact discovery reads only bounded local SDK transcript tails (512 KiB), in six concurrent read-only streams. Default recent views deep-scan the latest 24 sessions; explicit search scans all candidate sessions but skips transcript chunks that cannot contain literal multi-part query tokens. It extracts path strings and changed-file lists but returns only files that still exist and pass the normal PC Files path/sensitive checks; arbitrary transcript prose, tool output, and credentials are never sent to the phone.
  - Interactive file preview (`vsc.file.preview`, `server/file-preview.ts`) is strictly read-only. Workspace/session-referenced files remain normal; an additional `allowExternalAbsolute` authorization bit is set only by the file-preview UI after a user explicitly taps an absolute/home/file URL. It permits that one external file but never external directory enumeration or recursive child access. Canonical targets are still checked to block symlink escapes, UNC network paths, Windows device paths, sensitive credential/key files (`.env*`, `.ssh`, `.aws`, `.netrc`, `.npmrc`, private keys, VS Code endpoint/token stores), and over-limit payloads. Image extensions must match recognized file signatures; sources are capped at 20 MiB, large/HEIC/HEIF inputs are normalized on the PC when possible, and the returned Base64 data URL is capped at 2 MiB. Text/image/directory reads use asynchronous filesystem calls and time-bounded image conversion so preview never performs unbounded filesystem or decode work.
- **On-demand Usage Dashboard boundaries (`server/usage-dashboard.ts`).**
  - Runs strictly on view open or explicit user refresh with zero background polling timers.
  - Optional external probes configured in `usage-sources.json` enforce `http:`/`https:` URL schemes, bound response reads to 256 KiB, send only user-configured `keyFile`/`keyEnv` credentials in request headers without logging secrets, follow at most one same-host non-SSO HTTPS redirect, and never extract browser cookies or automate interactive SSO logins.
- **Linear-time Markdown sanitization (`shared/markdown.ts`) and inert HTML conversion (`shared/html-preview.ts`).**
  - Before rendering assistant Markdown on mobile or PC, `sanitizeMarkdownForPreview()` neutralizes raw HTML tags/comments, auto-loading CommonMark/GFM images (preventing remote tracking pixels), and plain, percent-encoded, or HTML-entity-encoded unsafe URL schemes (`javascript:`, `vbscript:`, `data:`, `file:`, `blob:`) using linear `O(n)` scanners with a 1 MiB input bound (immune to ReDoS).
  - `.html` files and fenced `html` code blocks opt into a separate bounded converter that emits only inert Markdown: scripts, styles, head content, SVG/canvas/iframe/object/template/noscript blocks, controls, and automatic image fetches are removed. Only sanitized HTTP(S), `file:`, or relative link targets survive; plugin file links still pass through the same explicit file-preview authorization.
- **Privacy-safe status-only push notifications.**
  - Optional phone push notifications (sent by your configured `pushScript` through Expo's push service and APNs/FCM) contain **only** a privacy-safe label (`对话 #<shortId8>` or an explicit user-approved non-sensitive alias ≤ 28 chars stored in `ui-state.json` / `config.json`), a short status label, and allow-listed Paseo routing identifiers (`pluginId`, `screenId`, `notificationId`, `session`, `reason`, capped at 1024 UTF-8 bytes). Session-aware notification titles are decorated as `VS Code · #<shortId8>` so the title maps directly to the visible list/detail badge without exposing the raw conversation title.
  - Raw conversation titles, workspace paths, chat prompts, assistant responses, pending question text, tool arguments, background log lines, and push tokens are never embedded in push payloads or diagnostic strings.
  - Opt-in final-answer pushes (`notifyOnComplete`) suppress stage/subagent chats and intermediate pre-wakeup turns; independent external scripts invoking a shared push helper without stage metadata remain outside this plugin's lifecycle tracking.
- **Fail-closed protocol & mutation guards.**
  - Unrecognized future VS Code AHP versions automatically disable write actions (`new`, `send`, `answer`, `approve`, `stop`) while preserving read-only inspection.
  - Non-atomic in-place pending-message edits (`vsc.pending.edit`) fail closed with `PENDING_EDIT_UNSUPPORTED`; pending-message removal verifies the expected UTF-8 SHA-256 text hash before dispatching `chat/pendingMessageRemoved`.
