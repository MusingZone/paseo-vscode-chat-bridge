# Changelog

All notable changes to **VS Code Chat Bridge** are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
- **Decluttered chat detail header:** Folded low-frequency actions (`预览`/`源码`, `阶段`, `刷新`, `底部`) into the accessible `⋯` overflow menu on compact mobile headers (and moved Preview/Source into `⋯` across both mobile and desktop), increased header/menu vertical breathing space, prevented compact horizontal metadata truncation, and added a subtle `源码` indicator when Raw mode is active.
- **Viewport-anchored floating model pickers & safe-area ergonomics (`client/dropdown-layout.ts`):** Moved New Chat and follow-up model pickers into viewport-anchored floating sheets outside outer scroll containers so bottom-scrolled lists reach every model without clipping, clear the Face ID Home Indicator safe area, adapt to compact `320px` and keyboard-open heights with horizontal thinking chips, and close cleanly on selection, outside tap, or Android Back.
- **Mobile UI hardening & list responsiveness:** Collapsed the pending queue by default behind a sticky summary bar, added unified exclusive overlay management (`useExclusiveOverlay`), warm in-session chat list snapshot caching with concurrent health probes and incremental delegated-run scanning, improved keyboard avoidance and multiline IME auto-grow clipping, and hardened draft conflict detection (monotone CAS / `shouldDropStaleDraftGet` / single-GET hydration / server-atomic `replacePending`).

### Fixed
- **Live chat subscription resync debouncing & dedup:** Debounce `vsc.chat.watch` authoritative snapshot resyncs across rapid `< 180 ms` action bursts so high-resolution Linux/macOS timers never overwrite a newer live `chat/inputRequested` state or cancel a pending push retry timer; deduplicate semantically identical snapshots and sync `SessionActiveClientSet` / `SessionActiveClientRemoved` accurately.
- **Cross-platform path & CLI support on macOS and Linux:** Normalize Windows and POSIX workspace paths consistently across `vsc ls`, `vsc folders`, compose folder pickers, and session detail views; set executable mode (`+x`) on CLI/tool entrypoints for `npm link`; and broaden `code`, `paseo`, and `.sh`/`.cmd` push-helper discovery across Windows, macOS, and Linux.
- **Follow-up unavailable-model fallback & multi-frame keyboard shrink anchoring:** Fixed an edge case where an existing chat referencing an unavailable or policy-blocked model could remain selected in the follow-up composer, and merged multi-frame mobile keyboard shrink acknowledgements so opening the keyboard does not snap near-bottom readers away from latest output.

## [0.1.0] - 2026-11-29

### Added
- **Paseo mobile & PC plugin (`vscode-chat-bridge`):** Sidebar entry, full-screen view, workspace tab, and Command Center actions (`VS Code 对话`) for browsing and streaming live VS Code Copilot chats.
- **Mobile question & tool approval:** Answer `ask_user` prompts (single/multi-select, text, boolean, number, plan review, cancel/decline) and approve or deny tool confirmations from your phone.
- **Safe Markdown preview:** Render headings, lists, fenced code, and GFM tables with Paseo dark/light themes and a one-tap raw source toggle; see [SECURITY.md](SECURITY.md) for sanitization guarantees.
- **New chats, mid-turn steering & draft recovery:** Start chats in any recent folder or without a folder, configure `defaultModel` and optional `blockedModels`, steer or queue messages during active turns with 10-minute undo recovery, and keep unsent drafts across app switches and multi-device conflicts; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Turn health & optional integrations:** Distinguish active tools, async background shells, and optional structured delegated runs from stuck turns, with optional status-only phone pushes via a user-configured `pushScript` (jumping straight into the target chat on Paseo 0.18+); see [docs/HEALTH-MATRIX.md](docs/HEALTH-MATRIX.md).
- **Standalone zero-dependency `vsc` CLI (`cli/vsc.mjs`, `cli/vsc.cmd`):** Terminal and `--json` commands (`ls`, `show`, `tail`, `wait`, `new`, `send`, `queue`, `answer`, `approve`, `deny`, `stop`, `models`, `folders`, `config`, `help`) with CJK-aware narrow terminal layout and read-only storage fallback.
- **Automated tests & privacy checks:** Hermetic plugin and CLI test suites (`npm test`), live protocol contract verifier (`npm run contract`), and CI-enforced repository privacy scanner (`tools/privacy-scan.mjs`).

[Unreleased]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/50e5bb5...v0.2.0
[0.1.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/commit/50e5bb5f015a98840aee69662bde01af1f2bd7a2
