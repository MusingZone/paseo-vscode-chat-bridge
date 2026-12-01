# Architecture & Design

**VS Code Chat Bridge** connects [Paseo](https://paseo.sh) (mobile and PC) and a standalone Node.js CLI (`vsc`) to the local **Agent Host Protocol (AHP 1.0–1.2)** endpoint inside a running desktop VS Code instance.

<picture><img src="../images/architecture.svg" alt="VS Code Chat Bridge Architecture" width="100%"></picture>

## Design goals

1. **Real VS Code chats, zero vendor lock-in.** Every session started or continued from Paseo or `vsc` is a native VS Code Agent Host session (`vscode.external: false`). Your workspace hooks, skills, custom instructions, MCP servers, and language models work identically, and you can continue seamlessly at your PC keyboard anytime.
2. **Zero extra network surface.** Neither the Paseo plugin nor the CLI opens a TCP port or runs an always-on watcher process:
   - Between your phone and your PC, traffic travels inside Paseo's end-to-end encrypted daemon connection (direct on LAN or through Paseo's relay) via Zod-validated RPCs and subscriptions (`shared/contracts.ts`).
   - On your PC, the bridge connects over VS Code's local named pipe (`\\.\pipe\...` on Windows) or UNIX domain socket using a minimal built-in RFC 6455 WebSocket + JSON-RPC 2.0 client (`server/lib/protocol.mjs`).
3. **Fail-closed protocol drift protection.** All AHP wire-protocol knowledge lives in `server/lib/protocol.mjs`. If a future VS Code update bumps the protocol past the verified `1.0.x–1.2.x` range, write commands (`new`, `send`, `answer`, `approve`, `stop`) refuse cleanly while read-only inspection (`ls`, `show`, `tail`, `wait`) automatically falls back to `code agent` and read-only SQLite/JSONL files.
4. **Mobile-first ergonomics & draft safety.** Designed for thumb use on narrow screens:
   - Needs-input and running sessions sort to the top with a one-tap jump banner and foreground switch prompt.
   - Multiline text inputs (`client/ime-text-input.tsx`) use uncontrolled React Native state so iOS/Android CJK Pinyin IME composition never flickers or drops pre-edit syllables.
   - New-chat and per-session follow-up drafts persist locally with server-assigned optimistic concurrency (CAS) revisions, ordered clear tombstones, and side-by-side conflict snapshots ("Keep Both") so unsent prompts are never silently lost.

For credential handling, read-only storage guarantees, Markdown sanitization, and status-only push boundaries, see [SECURITY.md](../SECURITY.md).

## Repository module map

| Layer | Path | Runtime | Responsibility |
| --- | --- | --- | --- |
| **Plugin manifest** | `paseo-plugin.json`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md` | Paseo daemon & app | Declares plugin ID `vscode-chat-bridge` (`VS Code Chat Bridge`), interface screenshots (`media`), and Paseo compatibility (`>=0.17.4`, with `0.18+` feature detection). |
| **Shared contracts** | `shared/contracts.ts`, `shared/formatters.ts`, `shared/markdown.ts` | Client + Server | Zod schemas for all 18 RPCs (including `vsc.ui-state.get` / `vsc.ui-state.save`) and 2 live subscriptions, URI/hash helpers, and linear-time `O(n)` Markdown sanitizer. |
| **Client UI** | `index.client.tsx`, `client/*.ts(x)` | Paseo React Native | Sidebar entry, full screen, workspace tab, Command Center actions, `onNotificationOpen` handler, chat list, streaming detail view with per-chat reading-position restoration (`client/reading-position.ts`) and overflow-menu Preview/Source toggle, remembered composer model/thinking policy (`client/composer-model-policy.ts`), input/approval cards, optional delegated task card, and draft-safe composer. |
| **Plugin server** | `index.server.ts`, `server/*.ts` | Paseo daemon subprocess | RPC handlers with idempotency deduplication, live AHP subscription multiplexers, optimistic CAS draft store, turn health monitor, and self-stopping per-turn watchdog. |
| **Bridge core** | `server/lib/*.mjs` (+ `.d.ts`) | Node.js 22+ (zero deps) | Pure Node built-in AHP WebSocket/JSON-RPC client, configurable `blockedModels` filter, turn normalizer, CJK terminal formatter, REF resolver, read-only SQLite/JSONL store, and optional push helper runner. |
| **Standalone CLI** | `cli/vsc.mjs`, `cli/vsc.cmd` | Node.js 22+ (zero deps) | Terminal & AI-agent CLI (`ls`, `show`, `tail`, `wait`, `new`, `send`, `queue`, `answer`, `approve`, `deny`, `stop`, `models`, `folders`, `config`, `help`). |

## Live subscription lifecycle

- **Mount-scoped sockets:** Opening the **VS Code 对话** screen or workspace panel starts `vsc.sessions.watch` (for list updates); opening a session starts `vsc.chat.watch` (for live turn, delta, reasoning, tool-call, pending-message, and input-request events). Unmounting the view or disconnecting the client immediately closes the underlying named-pipe socket.
- **Self-stopping turn watchdog:** When a turn is running or launched via Paseo, a lightweight timer checks turn health with bounded backoff and automatically cancels itself as soon as the turn finishes, enters waiting-for-input, or is stopped by the user.

## Pending-message safety & draft conflict recovery

- **Why in-place queued edit is disabled (`PENDING_EDIT_UNSUPPORTED`):** In AHP 1.2.x, `chat/pendingMessageSet` is an unconditional upsert with no server-enforced compare-and-set (CAS). Editing a queued message in place could recreate a message milliseconds after the host already started executing it. Instead, tapping **编辑** (*Edit*) in the UI converts the item into a follow-up draft bound to `{ id, kind, originalTextHash }` (SHA-256) while preserving any pre-existing ordinary draft separately. Once the edited draft is sent, the original queued item is removed via `chat/pendingMessageRemoved` **only** if its SHA-256 text hash still matches; if the host already consumed it, removal is skipped and a duplicate-execution warning is shown.
- **Two-step removal & 10-minute undo:** Manually removing a queued or steering message requires an inline confirmation showing the first 80 characters, verifies `expectedTextHash`, and retains the removed text locally for 10 minutes so one tap restores it into the composer draft without auto-sending.
- **Known multi-device concurrency limits:** Single-daemon CAS revisions catch out-of-order and cross-device saves and preserve recovery snapshots, but do not perform automatic 3-way text merge; millisecond-level concurrent writes require manual conflict resolution, in-flight new-chat create + metadata edit with identical text can race, `activePreservedEditId` pre-selection does not survive unmount (preserved items remain intact in the list), and multi-process concurrent writes to local state files are unsupported.
- **Per-chat reading position & composer preference persistence (`ui-state.json`):** Reading positions (capped at 200 LRU entries) and explicit composer model/thinking preferences (capped at 32 models) are stored separately from `config.json` in daemon `getStateDir()/ui-state.json`. First visits default to the bottom across progressive async layout; reopened history offsets stay anchored while live updates surface an unread jump pill. Remembered model/thinking choices never mutate `config.json` and never silently override an existing chat's valid model, falling back cleanly when a model is unavailable or matches local `blockedModels`.

## Push notification routing

- **Optional user helper (`pushScript`):** When configured, alerts invoke `pushScript` (Node `.mjs`/`.js`, Python `.py`, or executable), which delivers the status line through Expo's push service (and APNs/FCM). When unconfigured or `"off"`, pushes are skipped cleanly.
- **Paseo 0.18+ direct jump & 0.17.x fallback:** On Paseo 0.18+ mobile apps, tapping the notification invokes `client.onNotificationOpen` (with declarative `open.screen` fallback) and opens the exact chat detail screen. On Paseo 0.17.x mobile apps, the notification falls back to a local UTF-8 guide terminal showing the shortest path into the chat.
- **Single-push default:** Paseo 0.18's native `server.notifications.send` pushes to mobile whenever no desktop/web client was active in the past 3 minutes, which would duplicate direct `pushScript` alerts when away from your PC. It therefore defaults to `false` (`enablePaseoDesktopNotifications: true` in `config.json` opts in for desktop toast users who mute the plugin on mobile).
