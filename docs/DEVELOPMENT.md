# Development & Testing Guide

This guide covers local setup, running the hermetic test suites, verifying live VS Code Agent Host compatibility after editor updates, and refreshing UI screenshots.

## Prerequisites

- **Node.js 22.15 or newer** (uses built-in `node:test`, `node:sqlite`, and `module.registerHooks`).
- **Desktop VS Code ≥ 1.144** (tested on **1.147**; default **Copilot** harness requires no extra VS Code setting—only required for live interactive testing and `npm run contract`; unit and component tests run offline against mock named-pipe AHP servers).
- **Paseo ≥ 0.17.4** (tested on **0.17.4** and **0.18.1**; **0.18.0+** recommended for testing direct push-notification routing, with `"pluginsEnabled": true`).
- Optional, for `npm run screenshots`: a local Chrome or Edge installation (set `CHROME_BIN` if it is not in a standard location; falls back to Python `playwright` in restricted sandboxes where direct `--screenshot` is blocked).

## Quick start

```bash
git clone https://github.com/MusingZone/paseo-vscode-chat-bridge.git
cd paseo-vscode-chat-bridge
npm ci
npm test
```

### Cloud-synced checkouts & multi-PC local cache

Both the CLI (`cli/vsc.mjs`) and Paseo plugin installation (`paseo plugin install`) have **zero runtime npm dependencies**. `node_modules` and compiled test output are only used for local `typecheck`, `test:plugin`, and `screenshots`.

If the repository resides inside a cloud-synced directory (such as OneDrive, Dropbox, or iCloud), avoid syncing ~14k `node_modules` files and compiled test JS by keeping them in an OS-local cache directory:

- **Default local cache directory** (override with `PASEO_VSC_LOCAL_DIR`):
  - Windows: `%LOCALAPPDATA%\paseo-vscode-chat-bridge-dev`
  - macOS: `~/Library/Caches/paseo-vscode-chat-bridge-dev`
  - Linux: `${XDG_CACHE_HOME:-~/.cache}/paseo-vscode-chat-bridge-dev`
- **Fresh setup or after `package-lock.json` updates** (must be run independently on each machine that runs `npm test`):
  ```bash
  npm run setup:local
  ```
- **Migrate an existing checkout** (moves `./node_modules` and `./tests/.compiled` into the OS-local cache without creating cloud-synced junctions/symlinks):
  ```bash
  node tools/dev-toolchain.mjs migrate
  ```
- **Inspect active toolchain paths or roll back to in-repo directories**:
  ```bash
  node tools/dev-toolchain.mjs paths
  node tools/dev-toolchain.mjs rollback
  ```

Standard checkouts with in-repo `./node_modules` (such as `npm ci` in CI) continue to work automatically without setting any environment variable.

> **VS Code IntelliSense (`tsserver`):** `.vscode/settings.json` points VS Code at the portable workspace TypeScript SDK shim (`tools/tsdk/lib/tsserver.js`). On first open in a trusted workspace, click **Allow** when VS Code prompts *"Would you like to use the workspace TypeScript version?"* (or run **TypeScript: Select TypeScript Version → Use Workspace Version**; VS Code saves that choice machine-locally and never syncs it). Once enabled, VS Code resolves `@types/*`, `react`, `react-native`, `@getpaseo/plugin`, and `zod` directly from the OS-local cache with zero workspace junctions/symlinks, passes through transparently in standard `npm ci` checkouts, and falls back to VS Code's bundled TypeScript on fresh clones before setup. *(Note: experimental `tsgo` / `js/ts.experimental.useTsgo` does not execute JS `tsserver.js` shims; keep standard `tsserver` enabled when using local-cache mode, or use `npm ci` in a non-synced clone.)* `setup:local` runs `npm ci --ignore-scripts` by default; pass `-- --run-scripts` only if a package install script is explicitly required.

`npm test` runs five checks in sequence:

| Script | Command | What it verifies |
| --- | --- | --- |
| `npm run typecheck` | `node tools/dev-toolchain.mjs typecheck` | Strict TypeScript types across `index.client.tsx`, `index.server.ts`, `client/`, `server/`, `shared/`, and `tests/`. |
| `npm run test:plugin` | `node tools/dev-toolchain.mjs test-plugin --test-concurrency=1` | Linear Markdown sanitizer (`markdown.test.ts`), RPC handlers / live subscriptions / CAS draft store / health matrix (`contracts-server.test.ts`), and React Native UI flows (`components.test.tsx`). Runs the heavy suites serially to match CI and avoid benchmark/interaction contention. Supports Node test options (such as `-- --test-name-pattern=linear` or `-- --test-name-pattern linear`) without dropping the default compiled suites, as well as explicit suite paths. |
| `npm run test:cli` | `node --test cli/test/bridge.test.mjs` | AHP WebSocket framing, protocol version guard, URI conversion, CJK terminal formatting, read-only SQLite/JSONL store, CLI commands, `blockedModels`, and push routing. |
| `npm run test:toolchain` | `node --test tests/dev-toolchain.test.mjs` | Isolated regression tests for `test-plugin` flag/value/suite forwarding (ensuring live `cli/test/contract.mjs` is never accidentally discovered) and the workspace `tsdk` `tsserver` shim. |
| `npm run privacy-scan` | `node tools/privacy-scan.mjs` | Checks repository files (plus optional local git-ignored `.privacy-denylist`) for user paths, cloud-sync paths, private IPs, unapproved emails, non-synthetic test UUIDs, push tokens, or secrets. |

## Hermetic test isolation

Both test runners (`tests/mock-env.mjs` and `cli/test/bridge.test.mjs`) import `tests/hermetic-env.mjs` first, scrubbing all ambient `VSC_*` (`VSC_DEFAULT_MODEL`, `VSC_BLOCKED_MODELS`, `VSC_DELEGATED_RUNS_DIR`, `VSC_DELEGATED_LAUNCHER`, etc.), `AGY_RUN_STATE_DIR`, `PASEO_CLI_PATH`, and `EXPO_PUSH_TOKEN` variables before any bridge module loads, redirecting all state, endpoint discovery, SQLite, transcript, and delegated-run paths into an ephemeral `os.tmpdir()` directory, and setting `VSC_TEST_HERMETIC=1` + `VSC_PUSH_SCRIPT=""`.

Running `npm test` **never** reads your real VS Code chats, **never** modifies `%LOCALAPPDATA%\vscode-chat-bridge`, and **never** invokes external push helpers (`sendPhonePush` fails closed with `blocked:test-runner` unless a test explicitly installs an in-memory mock transport).

## Developing with a local Paseo daemon

To load your working tree directly into a local Paseo daemon:

```bash
# Install from your local checkout (once)
paseo plugin install "$PWD"

# After editing TypeScript / TSX files:
npm run typecheck
paseo plugin reload vscode-chat-bridge
paseo plugin ls
paseo plugin logs vscode-chat-bridge
```

See [Architecture & coding rules in CONTRIBUTING.md](../CONTRIBUTING.md#architecture--coding-rules) for Paseo's strict `client/` vs `server/` module boundaries and `ImeSafeTextInput` rules. Before submitting UI changes, verify no DOM APIs leaked into `client/`:

```bash
rg -n "document\.|window\.|localStorage|navigator\.|<(?:div|span|p|a|img|button|input|form|table|thead|tbody|tr|td|th|ul|ol|li|section|article|header|footer|main|nav|textarea|select|option|label|iframe|canvas|svg|path|h[1-6])[\s>/]|className=|onClick=" client/
```

## Live VS Code protocol contract check

After updating VS Code, run the strictly read-only live contract check against a running VS Code window:

```bash
npm run contract
```

This verifies endpoint discovery v2 (with `connectionToken` redacted), negotiated AHP `protocolVersion` (`1.0.x–1.2.x`), `RootState.agents` model catalog, parity between AHP `listSessions` and `code agent ps --json -a`, session/chat snapshot subscriptions, and read-only `agent-host.db` queries.

## Refreshing screenshots

`tools/render-screenshots.mjs` mounts `VscodeChatsShell` via `react-test-renderer` against synthetic demo data, maps the component tree into a mock `420×900` phone frame, and captures uniform `840×1800` 2x PNGs using headless Chrome or Edge:

```bash
npm run screenshots
```

For the optional Auto Tasks module, capture a read-only v1 host snapshot and
render the real React Native screen at 390x844 and 760x390 in both languages and
themes:

```bash
python path/to/auto-tasks/dashboard/dashboard.py auto-tasks-v1-json > auto-tasks-snapshot.json
npm run screenshots -- --auto-tasks-only --auto-tasks-data=auto-tasks-snapshot.json \
  --auto-tasks-output=docs/design/screenshots --audit-layout
```

The snapshot file is a temporary local artifact and must not be committed.
The projector strips host paths and command fields before the screenshot
component sees the data.
