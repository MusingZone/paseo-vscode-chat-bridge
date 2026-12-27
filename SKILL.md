---
name: vscode-chat-bridge
description: 'Browse, monitor, answer, start, rename, pin, archive, and restore native VS Code Copilot Agent Host chats from Paseo or the standalone `vsc` CLI. Use for chat progress, read/unread state, title/organization actions, pending questions, tool approvals, live events, or dispatching a real VS Code task.'
argument-hint: 'ls | show <ref> | rename <ref> --title <text> | pin <ref> | archive <ref> | tail <ref> | wait <ref> | answer <ref> [ans] | approve <ref> | deny <ref> | stop <ref> | new ...'
user-invocable: true
disable-model-invocation: false
---

# VS Code Chat Bridge (`vsc` CLI + Paseo Plugin)

Two surfaces over the same zero-dependency Node.js bridge library (`server/lib/`), speaking VS Code's local Agent Host Protocol (AHP 1.0–1.2) over its local named pipe or UNIX socket:

1. **Paseo Plugin (`index.client.tsx` + `index.server.ts`)** — interactive mobile and PC UI inside Paseo (shown as **VS Code Chats** / **Usage & Allowance** in English or **VS Code 对话** / **用量与额度** in Chinese via Paseo's native translations):
   - Open **VS Code Chats** (**VS Code 对话**) or **Usage & Allowance** (**用量与额度**) from the Paseo sidebar header, run **Open VS Code Chats** / **New VS Code Chat** / **Open Usage & Allowance Dashboard** / **VS Code Chat Bridge Settings** (**打开 VS Code 对话** / **新建 VS Code 对话** / **打开用量与额度看板** / **打开 VS Code 对话设置**) from Command Center (`Ctrl+K` / `⌘K`), open **Settings → VS Code Chat Bridge** (**VS Code 对话设置**), or add the **VS Code Chats** (**VS Code 对话**) or **Usage & Allowance** (**用量与额度**) workspace panel tab.
   - Requires desktop VS Code **≥ 1.144** (tested on **1.147**) and Paseo **≥ 0.17.4** (tested on **0.17.4** and **0.18.1**; **≥ 0.18.0** on mobile for push-notification taps to jump directly into the target chat).
2. **Standalone CLI (`cli/vsc.mjs` / `cli/vsc.cmd`)** — for AI agents, scripts, and terminal sessions:

```text
node "<repo-dir>/cli/vsc.mjs" <command> [options]
"<repo-dir>\cli\vsc.cmd" <command> [options]
```

Call `node` directly with `--json` when driving from an AI agent. On Windows, avoid piping UTF-8 output through legacy Windows PowerShell 5.1 pipelines without UTF-8 console encoding.

## Common tasks

| Goal | Command |
| --- | --- |
| List VS Code chats (`needs input`, pinned, running first) | `vsc ls [--active] [--unread \| --archived] [--cwd DIR] [--json]` |
| Mark a session as read or unread | `vsc read REF [--json]` / `vsc unread REF [--json]` |
| Rename or copy a native session link | `vsc rename REF --title "TITLE" [--json]`; copy from the Paseo detail `⋯` menu |
| Star in Paseo and sync the VS Code Agents pin | `vsc pin REF [--json]` / `vsc unpin REF [--json]` |
| Archive or restore natively in VS Code | `vsc archive REF [--json]` / `vsc unarchive REF [--json]` |
| Read status, pending prompts, and last `N` turns | `vsc show REF [-n 5] [-v] [--json]` |
| Stream live events until Ctrl+C | `vsc tail REF [--duration S] [--raw]` |
| Wait until a turn finishes or requests input | `vsc wait REF [--timeout S] [--push] [--json]` |
| Start a native VS Code chat (folder or workspaceless) | `vsc new [--cwd DIR \| --no-folder] --prompt-file F [--model M] [--thinking L] [--allow-worktree] [--json]` |
| Answer a pending `ask_user` / `inputRequest` prompt | `vsc answer REF [ANSWER] [--answers-json JSON] [--decline \| --cancel] [--json]` |
| Approve or deny a pending tool confirmation | `vsc approve REF [--option ID] [--json]` / `vsc deny REF [--reason TEXT] [--json]` |
| Send a follow-up to an idle chat | `vsc send REF --prompt-file F [--json]` |
| Steer or queue while a turn is running | `vsc send REF --prompt-file F --steer` / `--queue` |
| List or remove pending queued/steering messages | `vsc queue REF [ls \| rm ID] [--steer] [--json]` |
| Stop a running turn | `vsc stop REF [--json]` |
| List eligible models or recent workspace folders | `vsc models [--json]` / `vsc folders [--json]` |
| View or update local defaults | `vsc config [show \| path \| set-model ID \| set-blocked-models LIST\|off \| set-thinking L\|off \| set-push-script PATH\|auto\|off \| set-runs-dir PATH\|auto\|off]` |

**`REF` resolution:** accepts a 1-based number from the last `vsc ls`, an 8-char session/chat ID prefix (for example `a1b2c3d4`), a case-insensitive title substring, or a full `ahp-session:/…` / `ahp-chat:/…` URI. Ambiguous references fail closed and list matching candidates.

**Exit codes:** `0` ok / turn completed · `1` error · `2` needs user input · `124` timeout · `130` interrupted.

**Pin sync:** AHP 1.2 has no pin write action. Install and enable the companion under `vscode-pin-bridge/` in the VS Code Agents window. It executes the native `sessionsViewPane.pinSession` / `unpinSession` commands through a same-user request directory; Paseo reads the Agents profile `sessionsListControl.pinnedSessions` state read-only. If the companion is unavailable, pin remains a local fallback and returns `hostSynced: false`; rename, read/unread, and archive/restore are native Agent Host actions. Inside Paseo's All list, Star is a filter and row marker rather than a top sort/group; this does not change VS Code Agents' native pin layout.

**Attention priority:** Waiting-for-user-input pushes are mandatory and independent of `notifyOnStall`. The Paseo daemon keeps one in-process input-only AHP subscription so transitions are not missed merely because the list/detail screen is unmounted, the app is foreground/background, or the model stops quickly. Delivered/queued input keys persist locally for once-only recovery across daemon reloads. Mounted list/detail screens also force an authoritative foreground-resume rebaseline; terminal AHP events are reconciled monotonically and the list retries a bounded probe if the first Host summary still says `running`, without overriding explicit background work, delegated runs, input waits, or active peer chats.

## Agent playbook

### Dispatch a task into VS Code

1. **Resolve target folder or workspaceless mode:**
   - If no folder is needed, pass `--no-folder`.
   - Otherwise run `vsc folders --json` to match an existing project path. Never guess or auto-create directories (`new --cwd` requires an existing directory).
   - Linked Git worktrees resolve to the corresponding primary checkout by default. Use `--allow-worktree` only when the user explicitly requested that isolated worktree.
2. **Confirm model & thinking level:**
   - Read `vsc config show` or `vsc models --json` and respect any configured `blockedModels`.
   - Pass `--thinking <level>` only when advertised in the model's `configSchema.properties.thinkingLevel.enum`.
3. **Write multi-line prompts to a temporary UTF-8 file** and invoke:
   ```bash
   node "<repo-dir>/cli/vsc.mjs" new --cwd "<existing-dir>" --prompt-file "<tmp-utf8-file>" --title "<short-title>" --json
   ```
   Remove the temporary prompt file afterwards.

### Check progress or handle pending input

1. Run `vsc ls --json` and prioritize sessions where `statusKey === "input"`.
2. Run `vsc show <ref> -n 3 --json` to summarize current tool activity, pending questions/confirmations, and the latest assistant reply.
3. Only run `vsc answer`, `vsc approve`, `vsc deny`, `vsc send`, or `vsc stop` after explicit user confirmation of the target chat and decision.

For full security and privacy boundaries, see [SECURITY.md](SECURITY.md).
