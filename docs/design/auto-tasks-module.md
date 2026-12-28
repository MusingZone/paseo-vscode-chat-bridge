# Auto Tasks module for the Paseo mobile plugin

Status: Option A approved and implemented in the `design/auto-tasks-module` worktree
Captured: 2026-12-28 01:08 local time on the owner workstation
Preview: [auto-tasks-module-preview.html](auto-tasks-module-preview.html)
Acceptance: [auto-tasks-module-acceptance.md](auto-tasks-module-acceptance.md)

## Preview files

- Interactive, script-free comparison page: [auto-tasks-module-preview.html](auto-tasks-module-preview.html)
- Option A / recommended: [390px screenshot](screenshots/auto-tasks-module-option-a.png)
- Option B: [390px screenshot](screenshots/auto-tasks-module-option-b.png)
- Option C: [390px screenshot](screenshots/auto-tasks-module-option-c.png)
- Needs attention: [390px screenshot](screenshots/auto-tasks-module-queue.png)
- All tasks/status panel: [390px screenshot](screenshots/auto-tasks-module-all-tasks.png)
- #5 item detail: [390px screenshot](screenshots/auto-tasks-module-pr5-detail.png)
- Public reply confirmation: [390px screenshot](screenshots/auto-tasks-module-post-reply-confirm.png)
- Redraft input: [390px screenshot](screenshots/auto-tasks-module-redraft.png)
- Task detail: [390px screenshot](screenshots/auto-tasks-module-task-detail.png)
- Short landscape: [760x390 screenshot](screenshots/auto-tasks-module-landscape.png)

Preview verification used an isolated headless Chrome with script execution disabled. All nine anchors were clicked at 390 px; each target landed at 120 px below the viewport top, the document width stayed 390 px, no visible control was below 44 px high, and the document contained zero `<script>` elements. A 760x390 landscape pass also kept `scrollWidth === innerWidth`.

## 1. Recommendation

Add a first-class global module named **Auto Tasks / 自动任务** to `vscode-chat-bridge`.

- Put **自动任务** in the sidebar header beside **VS Code 对话**, not under a workspace named `auto-tasks`.
- Give the row one numeric badge for items that cannot continue without the owner. Current value: `1`.
- Show health separately as a color/state indicator. The badge is never used for failures, task count, archived tasks, or push delivery.
- Make the module open to two tabs:
  - **待我处理**: decisions and approvals that are blocked on the owner.
  - **全部任务**: the status dashboard, including active, recently completed, archived, watchdog, and push health.
- Add a detail screen for each task and each actionable item.
- Deep-link auto-task notifications to an exact item on Paseo 0.18+; retain the current terminal as a graceful fallback for older clients, a disabled plugin, or a missing host route.

This keeps the module broader than a todo list while preserving the strongest existing behavior: a read-only status surface for every task and a precise queue for work that actually needs a human decision.

### Recommended screen names

| English | Chinese | Purpose |
| --- | --- | --- |
| Auto Tasks | 自动任务 | Module and global sidebar entry |
| Needs attention | 待我处理 | Owner-blocked queue |
| All tasks | 全部任务 | Status panel replacement |
| Task details | 任务详情 | Lifecycle, schedule, logs, AI-rescue history |
| Item details | 处理详情 | Report, draft, evidence, actions |
| Confirm action | 确认操作 | Exact public/external impact and final payload |

## 2. Current-state inventory

This proposal is based only on read-only evidence. No owner action was run, and no runtime file was changed.

| Evidence | Current finding |
| --- | --- |
| `dashboard\dashboard-ctl.cmd text` at 01:07 | Three main tasks, three archived tasks, watchdog and push channel healthy |
| `%LOCALAPPDATA%\auto-tasks\dashboard\runtime\status.json` | Dashboard process running as PID 57112, but its mobile status terminal is `failed` |
| `%LOCALAPPDATA%\auto-tasks\dashboard\runtime\dashboard.log` | Repeated `DAEMON_UNREACHABLE`: Paseo elevated daemon pipe returns `EPERM` from the ordinary tray process |
| Paseo 0.22.4 read-only terminal listing | The `auto-tasks` workspace contains the daily detail terminal, but no terminal named `【状态面板】auto-tasks 实时状态` |
| `%LOCALAPPDATA%\auto-tasks\dashboard\runtime\tty.heartbeat` | Last heartbeat is 2026-12-21 21:09:33 |
| `repo-maintainer-ctl.cmd list/status` | Process healthy; one owner-blocked item, MusingZone/vscode-translate-anywhere#5 |
| [MusingZone/vscode-translate-anywhere#5](https://github.com/MusingZone/vscode-translate-anywhere/pull/5) | PR review complete; verdict `merge_after_changes`; security clean; CI green; 147/147 tests |
| Local #5 report and draft | Two major changes requested, exact bilingual reply draft ready, no reply published |
| [CI run 52072906089](https://github.com/MusingZone/vscode-translate-anywhere/actions/runs/52072906089) | Referenced by the local report as successful |
| `paseo plugin ls` | `vscode-chat-bridge` is running; installed directory is the primary OneDrive checkout, not this design worktree |

The current dashboard JSON is a suitable base because it already normalizes task placement, health, schedule, digest, push state, incident summaries, and log tails. It is not yet a safe action API: it contains host paths and task internals but has no owner-item list, action registry, stale-preview protection, or audit contract.

## 3. Product references

The following practices were used as references, not copied layouts:

1. GitHub's notification inbox separates **All/Unread/custom filters** from a detailed investigation view and lets the user preview an item before deciding. That supports a queue first, but retains access to the complete task inventory.
   Source: [Managing notifications from your inbox](https://docs.github.com/en/subscriptions-and-notifications/how-tos/viewing-and-triaging-notifications/managing-notifications-from-your-inbox)
2. GitHub opens one notification into its source conversation and offers the relevant triage actions there, rather than putting every action on the notification banner. That maps to item detail plus a deliberate confirm screen.
   Source: [Triaging a single notification](https://docs.github.com/en/subscriptions-and-notifications/how-tos/viewing-and-triaging-notifications/triaging-a-single-notification)
3. Apple recommends concise, privacy-safe notifications and says a badge should represent a count of unread/available notifications, not unrelated system numbers. The proposed numeric badge therefore counts only owner-blocked items; health uses a distinct dot/tone.
   Source: [Apple Human Interface Guidelines: Notifications](https://developer.apple.com/design/human-interface-guidelines/notifications)
4. Apple recommends using a confirmation only for important or hard-to-undo actions, describing the outcome specifically, using an explicit verb instead of "OK," and retaining Cancel. This supports the preview-first action flow below.
   Source: [Apple Human Interface Guidelines: Alerts](https://developer.apple.com/design/human-interface-guidelines/alerts)

## 4. Information-architecture options

### Option A — Global Auto Tasks module (recommended)

```text
Paseo sidebar
├─ VS Code 对话
├─ 自动任务 [1] [amber health dot]   ← opens a full screen
├─ 用量与额度
└─ 电脑文件
```

Inside the module:

```text
自动任务
├─ 待我处理 (owner-blocked items)
│  └─ PR #5 → report → draft → actions → confirmation
└─ 全部任务
   ├─ 主区
   ├─ 最近结束
   ├─ 归档 / 停用
   └─ task detail → recent runs / next run / logs / AI rescue
```

Benefits:

- The entry is discoverable from any workspace and does not depend on finding the `auto-tasks` workspace.
- Count and health can be visible before entering the module.
- The name describes both queue and status/dashboard behavior.
- Push deep links can open the module directly.
- It uses existing public plugin contributions: global screen, sidebar header item, workspace panel, command-center entry, and 0.18+ `onNotificationOpen`.

Costs:

- Adds one sidebar row and one full screen.
- Needs a host-side data adapter and a bounded cache/subscription.

### Option B — Workspace panel only

Keep the existing `auto-tasks` workspace as the home and add an **自动任务** tab beside terminals/files.

Benefits:

- Closest to today's mental model: Paseo → auto-tasks workspace → status.
- Avoids adding a top-level global row.
- Reuses workspace context for the old terminal fallback.

Costs:

- Hides both the badge and module behind a workspace the user must already find.
- Notifications still need a workspace route, even when the source task lives in another workspace.
- "All tasks" remains conceptually tied to one workspace rather than to host-level automation.
- It does not solve the current terminal failure or make owner-blocked work globally visible.

### Option C — Add a Tasks tab inside VS Code Chats

Turn the existing Chats screen into `对话 / 自动任务 / 用量` navigation.

Benefits:

- No additional top-level sidebar entry.
- Reuses a mature shell and host picker.

Costs:

- Conflates unrelated object lifecycles: chat turns versus background tasks.
- Chat filters, draft state, push routing, and model/usage context become coupled to task actions.
- A new Auto Tasks notification can arrive while a chat detail or composer state is active, creating navigation and state-restoration ambiguity.
- Calling the tab "Todo / 待办" would hide the status panel; calling the whole screen "VS Code" makes the auto-tasks module a second-class feature.

### Comparison

| Criterion | A. Global Auto Tasks | B. Workspace panel | C. Chats tab |
| --- | --- | --- | --- |
| Find from anywhere | Strong | Weak | Strong |
| Badge at global level | Strong | Workspace only | Mixed with chat state |
| Replaces status terminal | Strong | Strong | Strong |
| Push deep-link clarity | Strong | Medium | Weak |
| Keeps chat and task state separate | Strong | Strong | Weak |
| Lowest implementation risk | Medium | Low | High |
| Preserves future extensibility | Strong | Medium | Weak |
| Recommendation | **Approve** | Keep as optional secondary panel | Do not use |

Option A may also register an optional `auto-tasks` workspace panel that opens the same screen/state. That panel is convenience, not the primary entry.

## 5. Badge, health, and sorting contract

### Numeric badge

`needsActionCount` is the number of `attentionItems` whose `state` is `awaiting_user` and whose actions contain at least one enabled decision that cannot proceed automatically.

At this captured state:

- #5 is one item: count `1`.
- A normal running task is not counted.
- A completed/archived task is not counted.
- A pure health warning is not counted.
- A task awaiting login, payment, or other explicit owner action would count once, regardless of how many actions it offers.

### Health tone

Health is independent of the numeric badge:

| Tone | Meaning |
| --- | --- |
| Green | Task and presentation channel healthy |
| Amber | Degraded but usable, for example the phone terminal fallback failed while task status remains available |
| Red | A task is failed/stalled, data is stale, or an action cannot safely run |
| Gray | Disabled, archived, or host unavailable |

The current screen should say **任务运行正常 · 状态入口降级**: the task snapshot reports business health as `ok`, but the former phone terminal is unavailable because the tray cannot reach the elevated Paseo daemon. The new module must not inherit the present wording "全部正常" while silently retaining a failed access surface.

### Queue sorting

1. Public/external deadline or time-sensitive owner action.
2. High-risk blocked decision.
3. New item by `updatedAt`.
4. Host or task name.

Health banners remain above the tabs and never consume the numeric badge.

## 6. Screens and mobile flow

### 6.1 Sidebar and home

The global row shows:

- label: **自动任务**
- trailing count: `1` when owner decisions exist
- trailing health dot: amber/red if the presentation surface or any task is degraded
- no badge when count is zero

The home screen shows host identity, last snapshot time, a refresh action, two tabs, and an amber/red banner if the source or action channel is degraded.

Default tab recommendation:

- Open **待我处理** when `needsActionCount > 0`.
- Otherwise open **全部任务**.
- Preserve the user's last tab for an ordinary revisit in the same foreground session; a deep link always wins.

### 6.2 Needs attention

The current #5 card contains:

- owner item type: **PR #5**
- source task: **仓库维护**
- repo and title: `MusingZone/vscode-translate-anywhere`
- decision: **需小改后合并**
- evidence: CI success, 147/147 tests, privacy audit passed, security clean, two major findings
- age and update time
- action: **查看报告与回复**

The card does not expose a direct "merge" button because the current review verdict is `merge_after_changes`.

### 6.3 All tasks

This tab renders the current dashboard's three sections:

1. **主区**: running, pending, and abnormal tasks.
2. **最近结束**: recently completed tasks before archive timeout.
3. **归档 / 停用**: collapsed by default.

Task cards include:

- display name and health
- last run, next run, last result
- latest push and schedule state
- digest summary
- current busy/pause state
- error count and one-line warning summary

Current live data for the prototype:

| Task | State | Last / next |
| --- | --- | --- |
| 龙湖签到 | Pending today, due before 14:00 | 12-27 11:33 / 12-28 08:01 |
| GitHub 仓库维护 | Healthy, one owner item | 00:56 / 02:00 |
| 状态托盘 | Tray healthy, phone terminal degraded | 01:08 / about 01:09 |
| 中山报告/候补 | Completed, archived | — |
| 仁济号源 | Completed, archived | — |
| 百果园榴莲捡漏 | Disabled, archived | — |

### 6.4 Task detail

For a task:

- status and current reason
- last run, next run, configured schedule, latest result
- digest summary
- recent run timeline, with bounded log excerpts
- recent AI-rescue incidents and outcomes
- deep links to open relevant owner items
- source/task configuration links only when the host explicitly marks them safe to reveal

Phone clients must not receive full local paths. The plugin server may hold a local path for its own preview/read action, but the phone projection uses opaque item/report IDs.

### 6.5 Actionable item detail

For #5:

- PR title, author, URL, current state
- review verdict and security result
- complete list of two findings with severity/source
- test/check summary, including the distinction between the original environment failure and the later passing privacy audit
- fail-to-pass evidence
- CI link
- exact current reply draft
- actions filtered by `enabled`/state

Primary actions:

- **发布回复**
- **要求重写** with a text field for the owner's instructions

Secondary overflow:

- **重新审查**
- **关闭 PR**
- **忽略后续**

Disabled with an explanation:

- **合并 PR** — disabled while review verdict is `merge_after_changes`
- **完成并关闭** — not applicable to a PR owner item

## 7. Data-contract design

### 7.1 One host source, no task-file parsing in the plugin

The plugin server reads exactly one stable host-side snapshot:

```text
dashboard.py auto-tasks-v1-json
```

That command is the future read-only host contract. It is still preferred over a new always-on service:

- no new port;
- no separate watcher;
- bounded, on-demand process execution;
- one owner of schema normalization;
- all task-specific parsing remains in `auto-tasks`.

`dashboard.py json` is the migration starting point. Its current output should be extended rather than replaced, so desktop tray, text, HTML, and phone module keep one semantic source.

The plugin must never parse:

- `repo-maintainer\runtime\state.json`;
- report or reply markdown files;
- `status.json` from an individual task;
- the state lock;
- credentials or push-token files.

The host snapshot is read-only. Every write returns through an allow-listed host action adapter.

### 7.2 Host snapshot v1

Illustrative shape:

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-28T01:08:00",
  "revision": "sha256:host-snapshot-revision",
  "host": {
    "id": "host01",
    "displayName": "本机",
    "capabilities": ["auto-tasks-v1", "action-preview-v1", "plugin-deeplink-v1"]
  },
  "health": {
    "tasks": "ok",
    "presentation": "degraded",
    "push": "ok",
    "overall": "degraded"
  },
  "needsActionCount": 1,
  "attentionItems": [
    {
      "id": "repo-maintainer:MusingZone/vscode-translate-anywhere#5",
      "taskId": "repo-maintainer",
      "kind": "pull-request-review",
      "state": "awaiting_user",
      "title": "feat: read selections and translations aloud with local voices",
      "subtitle": "MusingZone/vscode-translate-anywhere #5",
      "updatedAt": "2026-12-28T00:45:42",
      "revision": "sha256:item-revision",
      "target": {
        "key": "MusingZone/vscode-translate-anywhere#5",
        "url": "https://github.com/MusingZone/vscode-translate-anywhere/pull/5"
      },
      "review": {
        "verdict": "merge_after_changes",
        "security": "clean",
        "ci": "success",
        "majorFindings": 2,
        "testsPassed": 147,
        "testsTotal": 147
      },
      "report": {
        "id": "pr-5-report-v1",
        "summary": "Local TTS is useful and the privacy design is clean, but playback handover and source-language selection need fixes.",
        "findings": [
          {
            "severity": "major",
            "summary": "Stop the old window's playback before bridge ownership moves."
          },
          {
            "severity": "major",
            "summary": "Select a reliable source language and do not reuse stale AI Horde settings."
          }
        ]
      },
      "reply": {
        "id": "pr-5-reply-v1",
        "sha256": "sha256:exact-current-body",
        "text": "The exact bilingual reply body, including any footer that the host will append."
      },
      "actions": [
        {
          "id": "post-reply",
          "label": "发布回复",
          "enabled": true,
          "risk": "public",
          "public": true,
          "irreversible": false,
          "confirmation": {
            "kind": "full-text",
            "title": "将回复公开发布到 GitHub？",
            "impact": "Publishes the exact displayed text on PR #5 as the configured repository identity."
          },
          "command": {
            "adapter": "repo-maintainer",
            "program": "repo-maintainer-ctl.cmd",
            "args": ["post-reply", "{{target.key}}"]
          },
          "input": null
        },
        {
          "id": "redraft",
          "label": "要求重写",
          "enabled": true,
          "risk": "local-draft",
          "public": false,
          "irreversible": false,
          "confirmation": {
            "kind": "replacement-preview",
            "title": "重写当前回复草稿？",
            "impact": "The current local reply draft will be replaced; nothing is published."
          },
          "command": {
            "adapter": "repo-maintainer",
            "program": "repo-maintainer-ctl.cmd",
            "args": ["redraft", "{{target.key}}", "{{input.note}}"]
          },
          "input": {
            "field": "note",
            "label": "修改要求",
            "required": true,
            "maxLength": 2000
          }
        },
        {
          "id": "merge",
          "label": "合并 PR",
          "enabled": false,
          "disabledReason": "Review verdict is merge_after_changes.",
          "risk": "public-irreversible",
          "public": true,
          "irreversible": true,
          "confirmation": {
            "kind": "target-impact",
            "title": "Squash merge PR #5？",
            "impact": "Changes the public PR state and branch history."
          },
          "command": {
            "adapter": "repo-maintainer",
            "program": "repo-maintainer-ctl.cmd",
            "args": ["merge", "{{target.key}}"]
          },
          "input": null
        }
      ]
    }
  ],
  "tasks": [
    {
      "id": "repo-maintainer",
      "name": "GitHub 仓库维护",
      "placement": "main",
      "health": "ok",
      "state": "running",
      "lastRun": "2026-12-28T00:56:52",
      "nextRun": "2026-12-28T02:00:17",
      "digest": [
        "待你验收 1 项（vscode-translate-anywhere#5）"
      ],
      "needsActionCount": 1
    }
  ],
  "system": {
    "watchdog": {
      "health": "ok",
      "lastRun": "2026-12-28T01:07:02",
      "nextRun": "2026-12-28T02:07:00"
    },
    "push": {
      "health": "ok",
      "pending": 0,
      "lastDelivery": "2026-12-28T00:57:00"
    }
  }
}
```

The `command` object belongs to the **host snapshot only**. It is resolved by the host adapter from trusted config. The plugin RPC must not send raw `program` or `args` to the phone, and the phone cannot request arbitrary commands.

### 7.3 Phone-safe projection

The plugin server converts the host snapshot into a Zod-validated phone projection:

- preserve IDs, labels, status, schedule, summaries, report sections, exact final draft, and action metadata;
- strip host paths, executable paths, command strings, lock/pid details, raw log lines, token/credential fields, and full push metadata;
- include only bounded, redacted log summaries;
- use opaque report IDs rather than a path;
- include `revision`, `updatedAt`, and content hashes for stale-state protection;
- return host-specific identity so a future second-host client cannot apply an action to the wrong host.

### 7.4 Refresh and subscription

Use a bounded local RPC/subscription pattern already supported by the plugin:

- first screen open: `autoTasks.snapshot.get`;
- subsequent updates: watch the host snapshot/cache at a modest interval (initial proposal: 20–30 s, aligned with dashboard's 20 s cadence);
- stop the watch when the screen unmounts;
- cache the last valid snapshot so a short host failure shows stale data, not a blank screen;
- label stale data with `lastGoodAt`; do not relabel cached success as current success;
- never run ctl with write verbs as a polling or refresh side effect.

## 8. Action registry and safety

### 8.1 Current #5 availability

| Action | Public | Irreversible | Enabled now | Confirmation |
| --- | --- | --- | --- | --- |
| `post-reply` | Yes | No | Yes | Full exact text, repo, PR, posting identity |
| `redraft` | No | Locally replaces draft | Yes | Input requirements plus old/new draft preview |
| `retry` | No | No, but reruns agents | Yes after queue/budget check | Re-review impact and budget |
| `ignore` | No | Stops automatic tracking | Secondary, confirmation | State impact, not a GitHub mutation |
| `merge` | Yes | Yes | **No** while verdict is `merge_after_changes` | Future only; show target, squash method, branch deletion, CI/verdict |
| `close` | Yes | Yes for workflow purposes | Available in overflow | Close target and external state |
| `resolve` | Yes if draft exists | Yes | Not applicable to this PR | Combined reply + issue closure preview |

### 8.2 Two-stage execution

Every mutation uses:

```text
tap action
  → action.preview(itemId, actionId, input, expectedItemRevision)
  → host re-reads current state and computes exact impact
  → phone shows a dedicated confirmation screen
  → action.execute(requestId, confirmationToken)
  → host validates token/hash/host/item/action exactly once
  → existing ctl runs
  → host reads state back
  → plugin shows result and audit ID
```

Rules:

1. A confirmation token is single-use, short-lived, and bound to `hostId + itemId + itemRevision + actionId + payloadHash + inputHash`.
2. If the draft, PR state, review verdict, CI result, or head commit changes, preview fails and the user is sent back to refresh.
3. For a public or irreversible action, the confirmation screen displays the exact final effect:
   - post reply: exact final text including footer;
   - merge: repository, PR, squash method, branch handling, current head/CI/verdict;
   - close: repository, issue/PR, resulting state;
   - resolve: exact reply plus issue-close reason and labels to remove.
4. Buttons use result verbs, for example **确认发布 / 确认合并 / 确认关闭**, not "OK."
5. Cancel is always visible and has the safest visual weight.
6. `redraft` includes a multiline input. It shows the current draft and a generation result before anything can be published.
7. The plugin disables duplicate taps while a request is in flight and the host deduplicates `requestId`.

### 8.3 Audit record

Every attempted host action, including a local draft rewrite, writes an append-only record outside OneDrive, initially proposed as:

```text
%LOCALAPPDATA%\auto-tasks\common\runtime\action-audit.jsonl
```

Fields:

- `id`, `requestId`, timestamp
- plugin/relay source
- host and action adapter
- item/task ID
- action ID and risk class
- expected and actual item revisions
- confirmation/payload hash
- redacted input hash and bounded input class
- command reference, never token-bearing command line
- started/finished/result/error category
- external target URL/result identifier where applicable

The UI is allowed to show a short audit ID and final result. Audit records never contain tokens, credentials, full local paths, or unnecessary personal data.

### 8.4 Identity and credential boundary

- GitHub operations remain on the host through the existing ctl convention and configured repository identity.
- Personal-repo commands use the existing command-scoped MusingZone identity; the phone cannot select, switch, or receive an account token.
- The active workstation account is not changed by a mobile action design.
- The plugin server does not open a network port.
- Phone-to-host traffic stays inside Paseo's existing encrypted daemon connection/relay.
- Credentials and GitHub tokens never enter a Zod phone contract, UI state, notification body, deep-link data, or audit line.

### 8.5 Result truthfulness

The adapter must read back the authoritative post-state before showing success:

- `post-reply`: confirm the host draft's posted hash/state changed and retain the posted identifier returned by ctl.
- `merge`/`close`/`resolve`: refresh the tracked state and external result, not only ctl exit code.
- `redraft`: verify the new draft file/state hash differs and matches the confirmation result.
- `retry`/`ignore`: verify the tracked state changed.

If a prerequisite such as configured identity, lock, network, or permission is absent, label the result `PRECONDITION_BLOCKED`, not as a product success or an ignored failure.

## 9. Push deep-link migration

### 9.1 Current behavior

`repo-maintainer\maintainer.py` calls `common\paseo_push.py` with:

```python
terminal=True
show_file=<report>
```

The current helper creates a detail terminal in the repo-maintainer workspace and attaches terminal routing. This is a useful fallback but does not open a specific plugin item.

### 9.2 Proposed payload

Attach a plugin route and keep a terminal fallback:

```json
{
  "kind": "plugin",
  "pluginId": "vscode-chat-bridge",
  "notificationId": "auto-tasks-<stable-item-hash>-<event>",
  "open": {
    "type": "screen",
    "screenId": "auto-tasks",
    "params": {
      "item": "repo-maintainer:MusingZone/vscode-translate-anywhere#5",
      "notification": "review-ready"
    }
  },
  "data": {
    "module": "auto-tasks",
    "itemId": "repo-maintainer:MusingZone/vscode-translate-anywhere#5",
    "reason": "needs-action"
  }
}
```

No report prose, reply draft, full path, token, or command is placed in the push payload. The notification body is only a concise status phrase.

### 9.3 Required code migration at implementation time

Host side:

1. Add a shared `build_auto_tasks_push_data(itemId, reason)` helper in `common\paseo_push.py`.
2. Change `repo-maintainer.phone_push` to accept an item ID and call the helper with `terminal=True` so plugin and fallback terminal routes coexist.
3. Pass the stable item ID from the owner-blocking paths, starting with #5's "review ready" notification.
4. Use stable collapse/deduplication per item+event; avoid repeated pushes if only the body wording changed.

Plugin side:

1. Register an `auto-tasks` screen and global sidebar row.
2. Extend `onNotificationOpen` so `module === "auto-tasks"` and a valid item ID route to that screen.
3. Feature-detect 0.18+ behavior; keep the current manifest minimum `>=0.17.4`.
4. On 0.17.x, preserve the terminal route and never require the plugin deep-link handler.
5. If the plugin screen is unavailable, disabled, or snapshot loading fails, the terminal fallback remains usable and the UI does not claim that the direct route succeeded.

### 9.4 Status-terminal rollout

Do not remove the status terminal in the same release that introduces the module. Ship with both, route new pushes to the plugin first, and retain terminal fallback. After one approved stabilization window, the owner may decide to stop auto-creating the global status terminal. The old terminal process is not repaired in this design-only round.

## 10. Extensibility

For every additional repository under `repo-maintainer`, only update `repo-maintainer\config.json`'s `repos[]`. The existing adapter emits:

- task
- target item ID
- owner-blocked state
- report/draft
- filtered `actions`

The plugin remains unchanged when `antigravity-vscode-bridge` or another repo is added.

For a genuinely new task type, add one host-side adapter that maps its config/state into the same snapshot schema. Register that adapter in `auto-tasks` host config. The phone module still needs no task-specific code.

Required adapter registration:

- stable task ID and display name;
- placement and health mapping;
- attention-item mapper;
- action ID/command registry;
- preview renderer;
- post-state readback;
- audit fields;
- safe retry/idempotency behavior.

This is intentionally not a generic "run any shell command from a phone" API.

## 11. Implementation phases after approval

### Phase 1 — Read-only host contract

- Extend `dashboard.py json` with `schemaVersion`, `health`, `revision`, `needsActionCount`, `attentionItems`, and phone-safe report projections.
- Add schema/fixture tests using #5's captured shape, a healthy task, an archived task, a host degraded state, and an empty queue.
- Add no write RPC and no owner actions.

### Phase 2 — Auto Tasks read-only UI

- Register the global screen/sidebar row and optional auto-tasks workspace panel.
- Render Needs attention and All tasks.
- Add task/item detail and deep-link route.
- Implement badge count and health dot independently.
- Keep all task/source reads host-side.

### Phase 3 — Preview-only actions

- Add `autoTasks.action.preview`.
- Generate exact final body/impact and a short-lived confirmation token.
- Add no action execution yet.
- Validate stale item revision and hash behavior.

### Phase 4 — Approved action execution

- Add `autoTasks.action.execute` for allow-listed action IDs only.
- Call the existing ctl adapters.
- Add audit and authoritative readback.
- Handle `PRECONDITION_BLOCKED`, timeout, stale state, and unavailable identity explicitly.

### Phase 5 — Push migration and rollout

- Migrate `repo-maintainer` pushes to plugin route plus terminal fallback.
- Verify direct tap on Paseo 0.18+, fallback on 0.17.x, and plugin-disabled behavior.
- After approved stabilization, decide whether to stop creating the old status terminal.

## 12. Acceptance criteria

### Product and information architecture

- The module is named **自动任务 / Auto Tasks**, not "Todo / 待办."
- A global sidebar entry opens the module from any workspace.
- The number badge equals the count of owner-blocked items and excludes health/task totals.
- Health has a distinct color/state and accessible text.
- Needs attention defaults for the current queue; All tasks contains all six current task entries.
- A task detail shows latest run, next run, log summary, and AI-rescue records.

### Data and security

- The plugin never opens `state.json`, report files, reply files, or task runtime files directly.
- The phone contract has no command path, host path, token, credential, or raw push token.
- The phone cannot submit arbitrary shell text or an arbitrary command ID.
- All write attempts use an allow-listed adapter and exact content preview.
- External/public or irreversible actions cannot execute without fresh confirmation.
- `merge` stays disabled for the current #5 verdict `merge_after_changes`.

### State correctness

- Snapshot `revision`, item `revision`, and exact draft hash prevent stale execution.
- Repeated taps cannot execute the same confirmation twice.
- A success UI appears only after authoritative post-state readback.
- Cached/stale data is explicitly labeled; wrapper/ctl exit success is not enough.
- Action success and failure have corresponding append-only audit records.

### Deep link

- A #5 notification opens `auto-tasks` and selects the #5 item on Paseo 0.18+.
- A 0.17.x, disabled-plugin, or missing-route case opens the detail terminal fallback.
- Repeated taps route to the same item without restoring an unrelated chat or old screen.

### Mobile UX

- All action targets are at least 44 px high.
- The preview and implementation work at 390 px, short landscape, dark/light mode, and large text.
- No tab, screen, or source action depends on JavaScript.
- The whole page never scrolls horizontally; long repository names, draft text, and log excerpts wrap or own their local scroller.
- Keyboard focus is visible and redraft input preserves CJK IME composition.

### Validation data

Fixtures include:

1. Current valid transition: #5 `awaiting_user`, one enabled public reply, merge disabled by verdict.
2. Negative sentinel: public action rejected when confirmation/draft hash is stale.
3. Partial/missing transition: plugin snapshot unavailable, host fallback remains visible and data is marked stale.
4. Unrelated non-failing case: healthy task with no attention item and no badge.
5. Empty queue: badge disappears; All tasks remains populated.

## 13. Decisions requiring owner approval

1. **Approve Option A** and the names **自动任务 / Auto Tasks**.
2. Confirm that the default is **待我处理** when at least one owner-blocked item exists, otherwise **全部任务**.
3. Confirm that `merge` is unavailable for a `merge_after_changes` verdict until the host review state changes.
4. Confirm that public/external actions are limited to an item detail screen and a dedicated confirmation screen; they are never offered in the notification itself.
5. Confirm whether the old status terminal remains as fallback for a full seven-day stabilization window before it is disabled.
6. Confirm that `ignore`, `close`, and future destructive actions stay in a secondary overflow action sheet rather than the primary card row.

No source implementation, auto-tasks runtime write, branch merge, GitHub reply, task start/stop, plugin reload, commit, or publication is authorized by this design round.
