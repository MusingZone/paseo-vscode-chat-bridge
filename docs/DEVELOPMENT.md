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

`npm test` runs four checks in sequence:

| Script | Command | What it verifies |
| --- | --- | --- |
| `npm run typecheck` | `tsc --noEmit` | Strict TypeScript types across `index.client.tsx`, `index.server.ts`, `client/`, `server/`, `shared/`, and `tests/`. |
| `npm run test:plugin` | `tsc -p tsconfig.test.json && node --import ./tests/mock-env.mjs --test ...` | Linear Markdown sanitizer (`markdown.test.ts`), RPC handlers / live subscriptions / CAS draft store / health matrix (`contracts-server.test.ts`), and React Native UI flows (`components.test.tsx`). |
| `npm run test:cli` | `node --test cli/test/bridge.test.mjs` | AHP WebSocket framing, protocol version guard, URI conversion, CJK terminal formatting, read-only SQLite/JSONL store, CLI commands, `blockedModels`, and push routing. |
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
