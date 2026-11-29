# Changelog

All notable changes to **VS Code Chat Bridge** are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Live chat subscription resync debouncing:** Debounce `vsc.chat.watch` authoritative snapshot resyncs across rapid `< 180 ms` action bursts so high-resolution Linux/macOS timers never overwrite a newer live `chat/inputRequested` state or cancel a pending push retry timer.
- **Cross-platform path & CLI support on macOS and Linux:** Normalize Windows and POSIX workspace paths consistently across `vsc ls`, `vsc folders`, compose folder pickers, and session detail views; set executable mode (`+x`) on CLI/tool entrypoints for `npm link`; and broaden `code`, `paseo`, and `.sh`/`.cmd` push-helper discovery across Windows, macOS, and Linux.

## [0.1.0] - 2026-11-29

### Added
- **Paseo mobile & PC plugin (`vscode-chat-bridge`):** Sidebar entry, full-screen view, workspace tab, and Command Center actions (`VS Code 对话`) for browsing and streaming live VS Code Copilot chats.
- **Mobile question & tool approval:** Answer `ask_user` prompts (single/multi-select, text, boolean, number, plan review, cancel/decline) and approve or deny tool confirmations from your phone.
- **Safe Markdown preview:** Render headings, lists, fenced code, and GFM tables with Paseo dark/light themes and a one-tap raw source toggle; see [SECURITY.md](SECURITY.md) for sanitization guarantees.
- **New chats, mid-turn steering & draft recovery:** Start chats in any recent folder or without a folder, configure `defaultModel` and optional `blockedModels`, steer or queue messages during active turns with 10-minute undo recovery, and keep unsent drafts across app switches and multi-device conflicts; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Turn health & optional integrations:** Distinguish active tools, async background shells, and optional structured delegated runs from stuck turns, with optional status-only phone pushes via a user-configured `pushScript` (jumping straight into the target chat on Paseo 0.18+); see [docs/HEALTH-MATRIX.md](docs/HEALTH-MATRIX.md).
- **Standalone zero-dependency `vsc` CLI (`cli/vsc.mjs`, `cli/vsc.cmd`):** Terminal and `--json` commands (`ls`, `show`, `tail`, `wait`, `new`, `send`, `queue`, `answer`, `approve`, `deny`, `stop`, `models`, `folders`, `config`, `help`) with CJK-aware narrow terminal layout and read-only storage fallback.
- **Automated tests & privacy checks:** Hermetic plugin and CLI test suites (`npm test`), live protocol contract verifier (`npm run contract`), and CI-enforced repository privacy scanner (`tools/privacy-scan.mjs`).

[Unreleased]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/releases/tag/v0.1.0
