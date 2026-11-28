# Turn Health & Delegated Run Decision Matrix

Long-running VS Code Copilot turns often launch legitimate background work—such as async shell tasks (`chatState.backgroundWork`), server-side build/test tools, subagents (`originKind: "tool"`), or external delegated CLI runners. Naive inactivity timers produce false "stalled" alerts during normal multi-minute builds, while blindly trusting folder names can hide genuinely hung turns.

This document explains the optional delegated-run directory convention and documents the correlation rules in `server/health-monitor.ts` and `server/agy-runs.ts`.

## What is a delegated run?

A **delegated run** is an optional local directory convention for workflows where a VS Code Copilot chat delegates a long-running task to an external CLI runner on the same PC. You do **not** need any external runner to use VS Code Chat Bridge—if the configured `delegatedRunsDir` does not exist or is set to `"off"` (`vsc config set-runs-dir off` or `VSC_DELEGATED_RUNS_DIR=off`), the bridge skips scanning without error and keeps the **后台委派任务** (*Delegated Task*) card hidden.

When an external runner writes per-run status files under `<delegatedRunsDir>/<runId>/` (defaulting to `%LOCALAPPDATA%\agy-run\runs\<runId>\` on Windows or `${XDG_STATE_HOME:-~/.local/state}/agy-run/runs/<runId>/` on macOS/Linux), the bridge reads those files strictly read-only to suppress false stall alerts while the job is healthy and to show recent progress steps on your phone.

## Delegated run directory format

Any custom CLI wrapper can integrate with this panel by creating `<delegatedRunsDir>/<runId>/` (where `runId` matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$`) containing up to three UTF-8 files:

| File | Required? | Purpose & key fields |
| --- | :-: | --- |
| `run_meta.json` | Recommended | Written when the run starts (≤ 2 MiB). Fields: `run_id` (`string`), `pid` (`number`, optional `child_pid`), `status` (`"running"` or terminal status), `started_at` (ISO-8601), `finished_at` (`string \| null`), `cwd` (`string`), `origin_cwd` (`string`, workspace folder where launched), `requested_model` (`string`), optional `idle_timeout` (seconds). |
| `progress.jsonl` | Optional | Append-only newline-delimited JSON events (bridge reads only the last 32–64 KiB). Common fields per line: `seq` (`number`), `ts` (ISO-8601), `elapsed_s` (`number`), `kind` (`"start"`, `"says"`, `"tool"`, `"file_write"`, `"cmd_start"`, `"cmd_done"`, `"cmd_failed"`, `"heartbeat"`, `"warning"`, `"error"`, `"done"`), `line` (short human-readable summary). For `"heartbeat"`, optional `steps`, `tool_steps`, `active`, `active_detail`, `since_last_event_s`. |
| `summary.json` | On finish | Written atomically when the run terminates (≤ 2 MiB). Fields: `status` (`"ok"`, `"ok_with_warning"`, or failure code such as `"error"`, `"timeout"`, `"cancelled"`), `started_at`, `finished_at`, `duration_s` (`number`), `model` (`string`), `tool_steps` (`number`), `changes` (`{ counts: { added, modified, deleted } }`), `warnings` (`Array<string \| { code, message }>`), optional `error` / `detail` / `finished_reason`. |

## Health states

| Health state | UI presentation | Triggers phone alert? | Meaning |
| --- | --- | :-: | --- |
| `healthy` | Normal status badge | No | Turn is idle, waiting for user input (`waiting_input`), or actively streaming deltas/reasoning/usage within the stall threshold. |
| `tool_running` / `tool_long_running` | Neutral badge (`工具运行中` / `工具已运行很久`) | No | A server-side tool call (shell, search, subagent) is actively executing. |
| `background_waiting` | Neutral badge (`后台运行中 · 已 N 分`) | No | Current turn has attached `chatState.backgroundWork` (or recently finished a delegated step within the grace window) and is awaiting runtime completion notification. |
| `delegated_running` | Neutral badge (`委派任务运行中`) + read-only **后台委派任务** card | No | Session is causally linked (`matchConfidence: "exact"`) to a live, healthy delegated run. |
| `stalled_client_tool` | Warning card + **释放客户端** (*Release Client*) action | **Yes** | A client-contributed tool call (`contributorKind: "client"`) has not responded for ≥ 90 s (default), typically because the originating UI client disconnected. |
| `stalled` | Warning card (`可能卡住`) + **停止** (*Stop*) action | **Yes** | Active turn has made zero progress for ≥ 5 min (default) with no active server tool or live background work (`silent_stall`), OR an exact-linked delegated run is stalled (`agy_stalled`), exited without `summary.json` (`agy_process_dead`), or finished ≥ `stallMs` ago while the chat remains stuck waiting (`agy_finished_chat_stalled`). |
| `interrupted` | Error card (`执行中断`) | **Yes** | Turn terminated with an error state (`turn_error`) or disconnected client tool failure. |

> **Alert suppression invariants:** Initial view mounts (`live_initial`), sessions waiting on user input (`statusKey === "input"`), completed idle sessions, and turns explicitly cancelled by the user (`markUserStoppedSession`) **never** emit stall push notifications. All alerts are deduplicated in flight and across live subscriptions + the per-turn watchdog.

## For contributors: Correlation invariants & decision matrix

Before any `<delegatedRunsDir>/<runId>` directory is associated with a VS Code session, `isAgyCandidateEligible` enforces six uniform invariants across every candidate source:

1. **Workspaceless scratch-UUID exclusivity:** Runs whose `origin_cwd` ends with `/.copilot/chats/<uuid>` belong exclusively to that workspaceless session UUID and can never attach to any other session.
2. **Cross-session claim exclusion (`excludedRunIds`):** Once Session A holds an authoritative exact claim on `<runId>`, no non-self-authoritative source on Session B may claim or weakly hint `<runId>`.
3. **Explicit unrelated `backgroundWork` protection:** If all attached `backgroundWork` items on a session explicitly run unrelated commands (for example `npm test`, `cargo build`, `helper.py`, or read-only status checks), unrelated delegated runs are never attached.
4. **Workspace / directory compatibility:** Non-authoritative sources must match the session's normalized workspace folder (`cwd` or `origin_cwd`). Parent monorepo folders never absorb runs launched inside deep unrelated subfolders.
5. **Active `backgroundWork` causal window:** Directory-matched runs for an active delegated runner shell must satisfy `startedAt ∈ [bw.startedAt - 30s, nowMs + 30s]`, ranked **alive-first** and **newest-started** so chained multi-step shells never false-alert on an earlier completed step.
6. **Turn causal window & launch-evidence sufficiency:** Read-only shell outputs (`Get-Content`, `node`), PowerShell here-string brief bodies (`@' ... '@`), concatenated variable prefixes (`$runId = "prefix-" + $suffix`), host-truncated UI strings, and bare assistant prose without launch evidence are **never** treated as exact launch claims.

### Candidate Source × Session State × Run State

| Candidate source & confidence | Session state | Run = `alive` (healthy) | Run = `stalled` (heartbeat stopped ≥ 5m, `IDLE_CHECK_UNVERIFIED`, or idle ≥ 30m) | Run = `dead` (`!alive`, no `summary.json`) | Run = `finished` (`< stallMs` grace vs `>= stallMs`) |
| --- | --- | --- | --- | --- | --- |
| **1. `background_work`** (explicit `--run-id` / `$runId=`) **[exact]**<br>**2. `background_work_dir`** (`origin_cwd` / `--cwd` / `cwd`) **[exact]**<br>**3. `background_work`** (passive, non-`non_agy`) **[exact]** | `running (+bgWork)` or `complete (+bgWork)` | `delegated_running` (neutral, no push) | `stalled` (`agy_stalled`, push) | `stalled` (`agy_process_dead`, push; skipped if a newer `bw` started after death) | `< stallMs`: `background_waiting` (neutral; summary cache re-evaluates at `>= stallMs`)<br>`>= stallMs`: `stalled` (`agy_finished_chat_stalled`, push; yields if same shell has an alive newer run) |
| **4. `session_origin_cwd`** (1-to-1 `--scratch` UUID) **[exact]** | `running` (silent) or `complete` (waiting) | `delegated_running` (causal to `lastTurn` when running w/o `bgWork`) | `stalled` (`agy_stalled`, push) | `stalled` (`agy_process_dead`, push) | `< stallMs`: `healthy` / `background_waiting`<br>`>= stallMs`: `stalled` (`agy_finished_chat_stalled`, push) |
| **4. `session_origin_cwd`** **[exact]** | `running (+activeServerTool, no bgWork)` | `delegated_running` | `stalled` (`agy_stalled`, push — synchronous hang) | `tool_running` / `healthy` (Copilot moved on; no false `agy_process_dead`) | `tool_running` / `healthy` (no false `agy_finished_chat_stalled`) |
| **4. `session_origin_cwd`** **[exact]** | `idle` | `delegated_running` (detached scratch run, no push) | `healthy` (no alert/push; panel shows `stalled`) | `healthy` (no alert/push; panel shows `dead`) | `healthy` (no alert/push; panel shows summary) |
| **5. `tool_input`** (confirmed launch call only) **[exact]** | `running` (silent) or `complete` (waiting) | `delegated_running` (when not excluded, folder-compatible, `startedAt >= turnStart - 30s`) | `stalled` (`agy_stalled`, push) | `stalled` (`agy_process_dead`, push) | `< stallMs`: `healthy` / `background_waiting`<br>`>= stallMs`: `stalled` (`agy_finished_chat_stalled`, push) |
| **5. `tool_input`** **[exact]** | `running (+activeServerTool, no bgWork)` | `delegated_running` | `stalled` (`agy_stalled`, push — synchronous blocking hang) | `tool_running` / `healthy` | `tool_running` / `healthy` |
| **5. `tool_input`** **[exact]** | `idle` | `delegated_running` (detached launch only, `startedAt <= modifiedAt + 30s`) | `healthy` (no alert/push; panel shows `stalled`) | `healthy` (no alert/push; panel shows `dead`) | `healthy` (no alert/push; panel shows summary) |
| **6. `turn_text`** (assistant prose with active launch `bgWork` or launch tool in turn) | Same as `tool_input` | Same as `tool_input` (uniformly gated) | Same as `tool_input` | Same as `tool_input` | Same as `tool_input` |
| **6. `turn_text`** (bare prose without launch `bgWork` or launch tool) | Any (`running` / `complete` / `idle` / `input`) | **Rejected as exact** (never masks `silent_stall`, never promotes `idle`) | **Rejected as exact** | **Rejected as exact** | **Rejected as exact** |
| **7. `origin_cwd` / `cwd`** **[weak, strict `sameDir` only]** | `running` (no unrelated `bgWork`) | Informational panel hint only (`matchConfidence: "weak"`); **never** promotes to `delegated_running`, **never** masks `silent_stall` | Panel hint only; **never** triggers `agy_stalled` | Panel hint only; **never** triggers `agy_process_dead` | Panel hint only (≤ 20m); **never** triggers `agy_finished_chat_stalled` |
| **7. `origin_cwd` / `cwd`** **[weak]** | `running (+unrelated bgWork)` or `idle` / `input` / `error` | **Rejected** (`agyRun: null`) | **Rejected** | **Rejected** | On `idle`, finished ≤ 20m & `startedAt <= mod + 10s` shows detail hint only; `null` on summary / unrelated bg |
| **Any source (1–7)** | `input` (`waitingForUser`) | `healthy` (`waiting_input`, no stall push) | `healthy` (`waiting_input`) | `healthy` (`waiting_input`) | `healthy` (`waiting_input`) |
| **Any source (1–7)** | `error` | `interrupted` (`turn_error`) | `interrupted` (`turn_error`) | `interrupted` (`turn_error`) | `interrupted` (`turn_error`) |

### Filesystem & security bounds on `vsc.agy.progress`

See [SECURITY.md](../SECURITY.md) for `runId` validation, symlink rejection, canonical containment checks, and file-size caps.
