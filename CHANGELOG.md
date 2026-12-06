# Changelog

All notable changes to **VS Code Chat Bridge** are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.1] - 2026-12-06

### Changed
- **Richer per-turn usage footer:** Each response footer now shows the actual model and reasoning tier (including default/explicit provenance or an honest host-unexposed label), plus cache-read share and multi-call model count when available. The existing credits, token, and duration fields remain compact in a second line.
- **Reliable stale-cache refresh:** `card_file` freshness now uses the helper snapshot's `generatedAt`, while upstream `observedAt` remains a visible business-data cutoff. Long-running helpers continue through background polling for their full 30-second lifetime, and concurrent-helper exit code `75` is treated as busy rather than a false success.
- **Leaner conversation actions:** Removed the redundant Copy Session ID row from the chat-list long-press sheet; archive/restore and historical-error acknowledgement remain available.

### Fixed
- **Copyable rich model output:** Safely representable Markdown now renders as native selectable text, including small list/quote/metadata lines. Static questions, tool details, delegated progress, errors, and risk text are selectable; complex host Markdown exposes Copy Section and GFM tables expose Copy Table. Existing copy controls for whole replies, prompts, code blocks, drafts, and raw Markdown remain intact.
- **Unified implicit-worktree guard:** Paseo workspace hints, restored New Chat drafts, the Tap UI/server path, and `vsc new` now all remap linked Git worktrees to the corresponding primary checkout by default. Only an explicit worktree selection or CLI `--allow-worktree` preserves an isolated checkout.
- **Reliable waiting-input pushes:** A single in-process input-attention subscription remains active inside the Paseo daemon regardless of which plugin screen is open. Fresh waiting states, reconnect gaps, and stage-chat input use the delivery-aware push path; waiting-input notifications are no longer coupled to the `notifyOnStall` switch or suppressed merely because an initial subscription opened.

## [0.6.0] - 2026-12-06

### Added
- **Bidirectional VS Code Agents pin sync:** Added an Agents-window companion extension (`vscode-pin-bridge/`) that invokes the native Sessions pin/unpin commands. Paseo Star now updates native VS Code pin state when the companion is installed/enabled, while native Agents pin changes flow back through the profile's read-only pin store; unresponsive companion requests retain an explicitly labeled local fallback.
- **Workspace image attachments:** New-chat and follow-up composers support up to four real-path- and signature-validated PNG/JPG/WebP/GIF/BMP files at 2 MiB each, with workspace search, selected-image chips, and retry/error handling.
- **Immersive file reading:** Markdown, HTML, and image previews can enter a full-screen reader; images now support 5x zoom and 2 MiB payloads.

### Changed
- **Starred library UX:** Reframed pinning as “Star”, added a primary Starred filter and compact row marker, but kept the All list in normal recency order instead of reserving a separate pinned group. Archive remains behind Settings, and ordinary row actions live in the complete long-press sheet. Horizontal swipes avoid the native system-edge zone and spring back reliably.
- **Product defaults and worktree safety:** New chats prefer MAI Code 2 / max, follow-ups inherit per-conversation model/tier, and implicit linked worktrees resolve to the primary checkout unless explicitly allowed.
- **More appropriate action flow:** New Chat always shows a concise overview before the final create action, Queue and “Queue modification” dispatch on one tap, and normal follow-up Send alone keeps the negotiated same-button second tap under `high_risk_only`. Steer, stop, overwrite, delete, and other high-risk/destructive actions remain explicitly confirmed.
- **Compact attachment composer:** The image-format/size explanation moves into the picker modal and accessibility label instead of occupying a permanent row below the add button.
- **Mail-style conversation actions:** Long-press now presents common actions as a compact grid and groups lower-priority archive/acknowledge rows. The rename field is deferred until Rename is selected.
- **Input attention:** A chat transitioning to needs-input now triggers the shared deduplicated phone push path and an in-app switch prompt even while another screen/chat is active.
- **Clear process/result separation:** When a turn contains assistant output before a later tool call plus a post-tool result, Paseo renders the earlier text in a muted “中间过程” card and introduces the “最终结果” with a labeled divider. Ordinary single-stage replies keep the existing compact layout, while copy/quote uses only the final result.

### Fixed
- **Quieter completed-question draft recovery:** Saved question answers remain recoverable but no longer create list badges, auto-open the follow-up composer, or occupy a persistent docked banner. The detail More menu now exposes explicit review/copy/delete, while auto-after-edit pending recovery notices are dismissed when the user leaves the chat.
- **Artifact previews:** All nested tool `filePaths[]` references survive normalization and transport, with duplicate primary-file chips removed so generated files remain tappable without false “missing” references.
- **Cursor-edge scrolling:** Collapsed or overflowing multiline composers nudge their enclosing page in both directions when the caret reaches a clipped edge, without disrupting IME or active text selection.
- **Usage refresh transparency:** Manual refresh now stays visibly busy through asynchronous continuation, then reports “updated”, “unchanged”, “still stale”, or failure in the header; card-file sources expose refreshing/failed state so old data is not summarized as a completed refresh.

## [0.5.0] - 2026-12-04

### Added
- **Session metadata parity:** Paseo and the standalone CLI can now rename, archive, restore, pin, and copy native VS Code session links. Rename/archive use AHP `session/titleChanged` and `session/isArchivedChanged`, while archived chats move into a dedicated list filter and archive marks all interactive chats read first.
- **Pinned session ordering and VS Code pin import:** Locally pinned chats sort before ordinary recents, persist in `ui-state.json`, and import `agentSessions.state.cache` pin markers read-only from VS Code profile storage when that cache has flushed to disk. Mounted list/detail subscriptions also reconcile later cross-process pin-file changes without changing VS Code's database.
- **Touch-first chat row actions:** Long-press reveals compact quick actions; right-swipe toggles read/unread and left-swipe toggles pin without intercepting vertical scrolling.
- **Safe mobile HTML preview (`shared/html-preview.ts`):** Render `.html` files and fenced `html` blocks as inert readable Markdown while removing scripts, styles, iframes, objects, templates, SVG/canvas, and remote image execution.
- **Plugin liveness diagnostics:** Daemon-side handlers log sanitized slow-RPC and event-loop lag timings without recording prompts, paths, tokens, or payloads.

### Changed
- **Pin write boundary:** VS Code Agents owns pin state in its in-memory UI storage and AHP 1.2 exposes no pin mutation, so Paseo pin/unpin remains local and is labeled honestly rather than writing `state.vscdb` behind the running editor.
- **Compact overflow actions:** The chat `⋯` menu now mounts immediately (no height/opacity animation), keeps common session actions in a compact primary row, and folds secondary tools behind an explicit details toggle.
- **Usage dashboard semantic separation:** Team budget consumption is separated from per-person absolute spend; explanatory denominators, headcounts, prior-month values, and caveats move into the collapsed bottom notes.
- **File preview permissions & defaults:** Markdown opens in Preview by default; explicit taps may authorize one absolute/home/file URL outside the workspace, while sensitive files, external directory enumeration, UNC/device paths, and symlink escapes remain blocked.
- **Push identity and source ordering:** Pushes and UI consistently show `#<shortId>` / approved aliases; richer Intel cards retain explicit order and absorb the matching Paseo Copilot card when valid.

### Fixed
- **Enterprise usage freshness and overflow handling:** Over-100% Antigravity `usedShare` ratios are preserved exactly (the visual bar alone is capped at 100%), cards use real upstream `observedAt` / `placedAsOf` cutoffs for staleness instead of refresh time, and partial portal failures become explicit `partial` cards without pretending a refresh updated stale data.
- **Snapshot schema and relay resilience:** Team explanatory notes can exceed the old 8-item snapshot limit without invalidating every Intel card; retryable relay/draft liveness failures retain the newest in-memory draft, and helper refresh waits remain below Paseo's liveness deadline.
- **Archived activity and helper termination:** Archived sessions can no longer leak into active input-needed prompts. Card-file helpers now record non-zero exits, enforce a 30-second hard lifetime, terminate hung children, and surface visible `partial` or `error` states on later reads instead of silently presenting the previous snapshot as a successful refresh.

## [0.4.0] - 2026-12-02

### Added
- **Local helper snapshot source (`card_file` in `usage-sources.json`):** A script you control can write a snapshot JSON of ready-made cards (quota windows, key facts and ranked `breakdowns` bar lists) for portals that need your own sign-in flow; the plugin only reads the file, starts the configured `refreshCommand` hidden in the background when the snapshot is older than `refreshAfterSeconds`, waits up to `refreshWaitMs` on a manual refresh, and labels snapshots older than `staleAfterSeconds` as stale.
- **Card `order` and `absorbProviders`:** Configured and snapshot cards can be ordered explicitly, and a richer card can replace Paseo's built-in quota card for the same provider while it has data, so each provider appears once with one figure; the built-in card returns whenever the snapshot is unavailable.

### Changed
- **Usage & Allowance dashboard redesign (`client/usage-dashboard.tsx`, `vsc.usage.dashboard`):** Always shows the current calendar month, drops the period selector, source filter and local VS Code session telemetry section (`includeLocalTelemetry: false`), shows a large headline figure with limit and percentage per quota window, lists key facts as a compact label and value list, renders breakdowns as lighter ranked bar lists that highlight your own row, and collapses de-duplicated source notes at the bottom.

### Fixed
- **Cross-platform test stability:** POSIX `file://` URL preview cases and Unix socket paths in the plugin tests no longer fail on Linux and macOS runners.

## [0.3.0] - 2026-12-02

### Added
- **Interactive workspace-scoped file preview (`shared/file-links.ts`, `server/file-preview.ts`, `client/file-preview-modal.tsx`, `vsc.file.preview`):** Tappable local file links and mentions across assistant Markdown, user prompts, tool-call chips, and pending input requests open a read-only preview modal (Markdown/line-numbered Source view with `#L` line highlighting, bounded directory browsing, explicit-tap raster image preview, and copy/quote/insert-to-composer actions), enforcing workspace or exact session-referenced scope while blocking sensitive files, symlink escapes, UNC shares, and Windows device paths.
- **Progressive Usage & Allowance Dashboard (`server/usage-dashboard.ts`, `client/usage-dashboard.tsx`, `vsc.usage.dashboard`, `configured-api-budgets`):** Dedicated Paseo screen, sidebar entry, workspace panel, Command Center actions, and chat-list header jump displaying Paseo provider quotas, optional user-configured local API key budgets and external quota probes (`usage-sources.json`, with OS CA certificate support), and local VS Code session/model/workspace telemetry. Runs strictly on open or manual refresh with zero background pollers, progressive cold-start loading and stale-cache labeling (never presenting stale data as fresh or fabricating missing totals), honest status classification (`available`, `loading`, `stale`, `empty`, `expired_auth`, `sso_required`, `permission_denied`, `offline`, `unavailable`, `error`), and Paseo `registerUsageSource` integration for configured LiteLLM-compatible key budgets.
- **Native Paseo Settings screen (`client/settings-screen.tsx`, `vsc.settings.get` / `vsc.settings.save`):** Manage new-chat default model & reasoning tier, `blockedModels` rules, and notification toggles (`notifyOnStall`, `notifyOnComplete`, `enablePaseoDesktopNotifications`) directly inside Paseo (**Settings → VS Code Chat Bridge** / **设置 → VS Code 对话设置**), backed by the same machine-local `config.json` as `vsc config` without exposing or altering `pushScript`.
- **Session read/unread controls (`vsc.session.set-read`, `vsc read` / `vsc unread`, `vsc ls --unread`):** Added an `Unread (N)` (`未读 (N)`) filter chip, unread row indicators and badges, quick & long-press list toggles, and detail-view read/unread toggles (in `⋯` on compact mobile and inline on desktop), syncing bidirectionally with VS Code's AHP `IsRead` state (`chat/isReadChanged` and `session/isReadChanged`) with offline/fallback persistence in `ui-state.json`.
- **Opt-in final-answer completion push & privacy-safe push aliases (`notifyOnComplete`, `sessionAliases`):** Optional `notifyOnComplete` toggle sends a single deduplicated completion push when a watched prompt's final answer completes while suppressing stage/subagent chats and intermediate pre-wakeup turns (active background work, queued messages, live delegated runs, or active non-archived subchats). Push payloads now use privacy-safe `#<shortId>` labels (or an explicit user-set non-sensitive alias from the detail `⋯` menu / `ui-state.json`) instead of raw conversation titles or workspace paths.
- **Paseo native localization for app navigation & settings (`client/i18n.ts`):** Localized sidebar entries, workspace tabs, Command Center actions, list header controls, and Settings screen via `@getpaseo/plugin`'s `defineTranslations` (**VS Code Chats** / **Usage & Allowance** / **VS Code Chat Bridge** in English Paseo; **VS Code 对话** / **用量与额度** / **VS Code 对话设置** in Chinese Paseo).
- **In-chat reading ergonomics (`client/chat-detail.tsx`, `client/markdown-view.tsx`):** Added one-tap fenced code block copy (**复制代码**), quote reply, copy prompt, in-chat turn search, and expandable tool-call details.
- **Optional Windows silent background-host helper (`tools/vscode-bg-host.ps1`, `tools/Start-VSCodeBgHost.vbs`):** Maintains a hidden tool-window anchor on a dedicated folder so closing all visible desktop VS Code windows on Windows keeps the embedded Agent Host and active chats alive, with elevation/desktop-isolation guards and fail-closed `stop`.

### Changed
- **Ongoing (`进行中`) status precedence (`server/lib/protocol.mjs`, `shared/formatters.ts`, `cli/vsc.mjs`):** Terminal `SessionStatus.Error` states (acknowledged or unacknowledged) are no longer classified as active/ongoing; `vsc ls --active` and the UI's ongoing filter show only genuinely running or needs-input sessions, while acknowledging historical failures never clears active sessions.
- **Scoped model & reasoning-tier defaults & responsive model pickers (`client/composer-model-policy.ts`, `client/chat-detail.tsx`, `client/new-chat-modal.tsx`, `server/lib/commands.mjs`, `server/lib/format.mjs`):** New chats default to the configured `defaultModel` (or live eligible host default) with the model's native default reasoning tier unless explicitly configured; follow-up messages default strictly to the model and reasoning tier last used in that specific conversation (when exposed by VS Code), reset per-turn overrides after accepted sends, surface unavailable/blocked fallbacks explicitly without fabricating unexposed tiers, and constrain responsive model picker layouts cleanly on compact and wide viewports.
- **Low-emphasis follow-up edit recovery (`client/chat-detail.tsx`):** Replaced prominent recovery banners with compact single-line secondary bars (`>= 44px` touch targets), tucking automatic post-edit removal recovery behind `更多…` and preserved-draft switch/discard options behind `草稿选项 ⋯` with two-step discard confirmation.
- **Expanded `.gitignore` hygiene & privacy scanner guards (`.gitignore`, `tools/privacy-scan.mjs`):** Excluded local temporary/backup/env/packaging/archive/verification artifacts (`*.tgz`, `.tmp/`, `tmp/`, `*.tmp`, `*.bak`, `*.orig`, `*.swp`, `.env*`, `.local-*/`, `*.local.*`, `verification/`) from Git tracking and guarded `.local-archive/` in `privacy-scan.mjs`.

### Fixed
- **Desktop web/PC input caret placement, selection & click stability (`client/keyboard-layout.ts`, `client/dismiss-layer.ts`, `client/ime-text-input.tsx`, `client/chat-detail.tsx`, `client/new-chat-modal.tsx`, `client/input-request-panel.tsx`):** Prevented desktop web focus from triggering mobile soft-keyboard layout shifts (`resolveSoftKeyboardActive`), replaced inactive `<Pressable disabled>` wrappers around composers/headers/banners with plain `<View>` (`OverlayDismissRegion`) to eliminate react-native-web `aria-disabled` / `pointer-events: none` interference, and set `userSelect: "text"` on web inputs.
- **Incremental transcript telemetry scanning & rotation safety (`server/lib/store.mjs`):** Replaced sequential SQLite opens and blocking full-file JSONL reads with batched read-only lookups, chunked event-loop-yielding incremental scanning with per-file FIFO mutex serialization, copy-on-write byte cursors, and 64-bit inode/size/mtime rotation detection.
- **Split-view read/unread sync & completion-push edge cases (`client/chat-detail.tsx`, `client/chat-list.tsx`, `server/subscriptions.ts`, `server/health-monitor.ts`, `server/agy-runs.ts`):** Fixed desktop split-view reopen auto-read, cross-pane read sync, rejected auto-read rollback, authoritative vs fallback read-state precedence, `VSC_DISABLE_STALL_PUSH=1` independence for input/completion watchdogs, subchat `InputNeeded` drain pushes, and stale `activeChildRunId` on dead parent delegated runs.

## [0.2.1] - 2026-12-01

### Fixed
- **macOS symlinked-path entry detection (`tools/dev-toolchain.mjs`):** Canonicalize `process.argv[1]` and `import.meta.url` with `fs.realpathSync.native` when checking direct CLI invocation so `tools/dev-toolchain.mjs` runs reliably under symlinked directories such as macOS `/var/folders` -> `/private/var/folders`.

## [0.2.0] - 2026-12-01

### Added
- **Per-chat reading position restoration (`ui-state.json`, `vsc.ui-state.get` / `vsc.ui-state.save`):** First visits open at the latest output at the bottom, while reopening a chat restores its last saved reading offset (including across progressive async layout, chat switches, animated scroll-to-top/bottom, and cold app relaunches) without pulling readers away from history when new output streams in.
- **Remembered composer model & thinking selection:** Explicitly choosing a model or thinking level in either the New Chat or follow-up composer is persisted locally in `ui-state.json` and restored across chats and relaunches, while never silently overriding an existing chat's valid model, falling back cleanly when a model is unavailable or matches local `blockedModels`.
- **Dismissible historical failure emphasis:** Acknowledge ended failed or interrupted turns from the chat list or detail header (persisted in `ui-state.json` across restarts) without deleting history, while new distinct errors and active alerts always remain highlighted.
- **Localized plugin overview (`OVERVIEW.zh-CN.md`) & manifest screenshots:** Declared `images/*.png` in `paseo-plugin.json` `media` and `package.json` `files` to match Paseo plugin registry requirements.
- **Cloud-sync-safe local development toolchain (`tools/dev-toolchain.mjs`, `tools/tsdk/`):** Supports keeping `node_modules` and compiled test JS in an OS-local cache outside cloud-synced folders while preserving standard `npm ci` workflows and VS Code workspace TypeScript IntelliSense.

### Changed
- **Decluttered chat detail header:** Folded low-frequency actions (`预览`/`源码` *Preview*/*Raw*, `阶段` *Stages*, `刷新` *Refresh*, `底部` *Bottom*) into the accessible `⋯` overflow menu on compact mobile headers (and moved Preview/Source into `⋯` across both mobile and desktop), increased header/menu vertical breathing space, prevented compact horizontal metadata truncation, and added a subtle `源码` (*Raw*) indicator when Raw mode is active.
- **Viewport-anchored floating model pickers & safe-area ergonomics (`client/dropdown-layout.ts`):** Moved New Chat and follow-up model pickers into viewport-anchored floating sheets outside outer scroll containers so bottom-scrolled lists reach every model without clipping, clear the Face ID Home Indicator safe area, adapt to compact `320px` and keyboard-open heights with horizontal thinking chips, and close cleanly on selection, outside tap, or Android Back.
- **Mobile UI hardening & list responsiveness:** Collapsed the pending queue by default behind a sticky summary bar, added unified exclusive overlay management (`useExclusiveOverlay`), warm in-session chat list snapshot caching with concurrent health probes and incremental delegated-run scanning, improved keyboard avoidance and multiline IME auto-grow clipping, and hardened draft conflict detection (monotone CAS / `shouldDropStaleDraftGet` / single-GET hydration / server-atomic `replacePending`).

### Fixed
- **Live chat subscription resync debouncing & dedup:** Debounce `vsc.chat.watch` authoritative snapshot resyncs across rapid `< 180 ms` action bursts so high-resolution Linux/macOS timers never overwrite a newer live `chat/inputRequested` state or cancel a pending push retry timer; deduplicate semantically identical snapshots and sync `SessionActiveClientSet` / `SessionActiveClientRemoved` accurately.
- **Cross-platform path & CLI support on macOS and Linux:** Normalize Windows and POSIX workspace paths consistently across `vsc ls`, `vsc folders`, compose folder pickers, and session detail views; set executable mode (`+x`) on CLI/tool entrypoints for `npm link`; and broaden `code`, `paseo`, and `.sh`/`.cmd` push-helper discovery across Windows, macOS, and Linux.
- **Follow-up unavailable-model fallback & multi-frame keyboard shrink anchoring:** Fixed an edge case where an existing chat referencing an unavailable or policy-blocked model could remain selected in the follow-up composer, and merged multi-frame mobile keyboard shrink acknowledgements so opening the keyboard does not snap near-bottom readers away from latest output.

## [0.1.0] - 2026-11-29

### Added
- **Paseo mobile & PC plugin (`vscode-chat-bridge`):** Sidebar entry, full-screen view, workspace tab, and Command Center actions (`VS Code 对话`, *VS Code Chats*) for browsing and streaming live VS Code Copilot chats.
- **Mobile question & tool approval:** Answer `ask_user` prompts (single/multi-select, text, boolean, number, plan review, cancel/decline) and approve or deny tool confirmations from your phone.
- **Safe Markdown preview:** Render headings, lists, fenced code, and GFM tables with Paseo dark/light themes and a one-tap raw source toggle; see [SECURITY.md](SECURITY.md) for sanitization guarantees.
- **New chats, mid-turn steering & draft recovery:** Start chats in any recent folder or without a folder, configure `defaultModel` and optional `blockedModels`, steer or queue messages during active turns with 10-minute undo recovery, and keep unsent drafts across app switches and multi-device conflicts; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Turn health & optional integrations:** Distinguish active tools, async background shells, and optional structured delegated runs from stuck turns, with optional status-only phone pushes via a user-configured `pushScript` (jumping straight into the target chat on Paseo 0.18+); see [docs/HEALTH-MATRIX.md](docs/HEALTH-MATRIX.md).
- **Standalone zero-dependency `vsc` CLI (`cli/vsc.mjs`, `cli/vsc.cmd`):** Terminal and `--json` commands (`ls`, `show`, `tail`, `wait`, `new`, `send`, `queue`, `answer`, `approve`, `deny`, `stop`, `models`, `folders`, `config`, `help`) with CJK-aware narrow terminal layout and read-only storage fallback.
- **Automated tests & privacy checks:** Hermetic plugin and CLI test suites (`npm test`), live protocol contract verifier (`npm run contract`), and CI-enforced repository privacy scanner (`tools/privacy-scan.mjs`).

[Unreleased]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.6.1...HEAD
[0.6.1]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/50e5bb5...v0.2.0
[0.1.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/commit/50e5bb5f015a98840aee69662bde01af1f2bd7a2
