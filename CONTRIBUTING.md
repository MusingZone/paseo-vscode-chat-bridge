# Contributing to VS Code Chat Bridge

Thanks for your interest! Bug reports, protocol compatibility updates, and focused pull requests are welcome.
For larger UI or protocol changes, please open an [issue](https://github.com/MusingZone/paseo-vscode-chat-bridge/issues) first so we can align on the design.

## Development setup

Requirements:

- Windows, macOS, or Linux.
- Node.js 22.15 or newer.
- Optional, for `npm run contract`: Desktop VS Code with GitHub Copilot Chat signed in.
- Optional, for live plugin testing: Paseo 0.17.4+ (0.18+ recommended).
- Optional, for `npm run screenshots`: a local Chrome or Edge (set `CHROME_BIN` if it is not in a standard location; falls back to Python `playwright` in restricted sandboxes).

```bash
git clone https://github.com/MusingZone/paseo-vscode-chat-bridge.git
cd paseo-vscode-chat-bridge
npm ci
npm test
```

If your checkout lives inside a cloud-synced folder (such as OneDrive, Dropbox, or iCloud), keep `node_modules` and compiled test artifacts in an OS-local cache directory instead of the synced workspace:

```bash
npm run setup:local
npm test
```

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for machine-local cache paths (`PASEO_VSC_LOCAL_DIR`), migration/rollback commands, multi-PC setup, the local Paseo reload workflow, and hermetic test setup.

## Architecture & coding rules

1. **Paseo runtime boundaries are strict:**
   - `client/` runs inside Paseo on iOS, Android, PC, and web. Use only React Native primitives (`View`, `Text`, `Pressable`, `ScrollView`, `TextInput`), colors from `theme.colors`, and Lucide icon names via `@getpaseo/plugin/client/ui`. Never use HTML elements, `window`/`document`, or `node:*` imports in `client/`.
   - `server/` runs in a Paseo daemon Node subprocess. Never import `client/`, `react`, or `react-native` from `server/`.
   - `server/lib/` (`#bridge/*`) must stay **zero-dependency** pure Node.js ESM so `cli/vsc.mjs` runs anywhere without `npm install` and Paseo Git installs require no build step.
2. **CJK IME safety:** Every `TextInput` in `client/` must go through `ImeSafeTextInput` (uncontrolled `defaultValue` + `resetRevision`, no controlled `value` prop) so iOS/Android Pinyin composition is never disrupted.
3. **Security & privacy invariants:** Follow all storage, credential, Markdown sanitization, and status-only push rules in [SECURITY.md](SECURITY.md).
4. **Tests & privacy scan required:**
   - Run `npm test` (`typecheck` + `test:plugin` + `test:cli` + `test:toolchain` + `privacy-scan`) before opening a PR.
   - Do not commit hardcoded user-profile paths, cloud-sync workspace paths, machine hostnames, non-synthetic UUIDs, real chat transcripts, or generated `tests/.compiled/` files.
   - Files use LF line endings (except `.cmd` / `.bat` / `.ps1`, enforced by `.gitattributes`).

## License

By contributing, you agree that your contribution will be licensed under the [MIT License](LICENSE).
