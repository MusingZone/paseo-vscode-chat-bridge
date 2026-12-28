# Auto Tasks Option A acceptance

Status: implemented in the approved `design/auto-tasks-module` worktree; not merged, reloaded, published, or connected to any live GitHub write action.

## What was built

| Phase | Result |
| --- | --- |
| Host read contract | `dashboard.py json` and the explicit `auto-tasks-v1-json` alias return schema version 1, generated/revision values, a host identity, independent task/presentation/push/watchdog health, owner-item count, stable task views, real repo-maintainer attention items, and a per-item action registry. Legacy `text`, `html`, and `tty` renderers remain available. |
| Read-only plugin UI | A global **Auto Tasks / 自动任务** sidebar entry, optional workspace panel, Command Center entry, Needs attention/All tasks tabs, task detail, item detail, bounded report/check/finding/reply display, owner-only badge, independent health banner, stale cache, loading, unavailable, and empty states. |
| Preview-only action | The server re-reads the selected item and builds the exact reply text, merge method, state change, redraft note/current draft, action impact, and canonical SHA-256 payload hash. |
| Approved execution | The confirmation token is one-time, expires after five minutes, and is bound to host/item/action/item revision/payload hash/request. Execution uses a persistent exclusive request ledger, append-only audit, fixed maintainer ctl actions, and authoritative post-state readback. A plugin client cannot submit an arbitrary command or host path. |
| Push deep link | `common\paseo_push.py` builds a privacy-safe `kind: plugin` route to the exact Auto Tasks item. `maintainer.py` supplies stable item IDs while retaining `terminal=True` as fallback. Agent/chat-routing environment variables remain detached. |

The real captured #5 item is `repo-maintainer:MusingZone/vscode-translate-anywhere#5`, with one enabled public-reply decision and two major findings. Its `merge_after_changes` verdict keeps `merge` disabled; `resolve` is also disabled because it is a pull request rather than an issue.

## Verification and results

### Plugin

- `npm run typecheck`: pass.
- `npm run test:plugin`: 402 tests pass, including the new Auto Tasks host/UI/action cases.
- `npm run test:cli`: 45 tests pass.
- `npm run test:toolchain`: 9 tests pass.
- `npm run privacy-scan`: 0 findings; 26 binary files intentionally skipped.
- `npm test`: typecheck, plugin, CLI, toolchain, and privacy scan pass after the host-name/path privacy cleanup.

The focused Auto Tasks cases cover:

1. valid #5 owner item;
2. negative stale payload/hash veto;
3. unavailable snapshot plus last-good stale data;
4. unrelated healthy task without a badge;
5. empty owner queue with the All Tasks list retained;
6. confirmation expiry, single use, idempotency, audit, and post-state readback;
7. phone-safe projection with no command or `C:\` path;
8. deep-link payload and old-terminal fallback.

### Host automation

- Dashboard venv: 12 unit tests pass (`test_dashboard_contract` + `test_longfor_login`).
- Repo maintainer: 20 unittest cases pass. `pytest` was not installed, so the documented `python -m unittest test_maintainer` fallback was used.
- Python compilation of `dashboard.py`, `maintainer.py`, and `common\paseo_push.py`: pass.
- `dashboard.py auto-tasks-v1-json` against live host state: `schemaVersion=1`, `needsActionCount=1`, `tasks=ok`, `presentation=degraded`, `overall=degraded`, one item, `merge=false`.
- The compiled plugin server read that live host snapshot: source state `fresh`, one owner item, no projected host path, and the same independent health values.
- The plugin server generated a real read-only #5 `post-reply` preview: exact body present, SHA-256 payload hash present, expiry present, confirmation token present. It did not execute the ctl action.

No public GitHub action was run. In particular, there was no post, merge, close, resolve, or real redraft invocation on [MusingZone/vscode-translate-anywhere#5](https://github.com/MusingZone/vscode-translate-anywhere/pull/5).

## Screenshots

The repository screenshot pipeline rendered the real React Native component against the real projected snapshot and then audited control width/overflow. The 2x Retina files below map to the required CSS viewports:

| Viewport | Dark | Light |
| --- | --- | --- |
| Chinese 390×844 | [PNG](screenshots/auto-tasks-real-zh-dark-390x844.png) | [PNG](screenshots/auto-tasks-real-zh-light-390x844.png) |
| Chinese 760×390 | [PNG](screenshots/auto-tasks-real-zh-dark-760x390.png) | [PNG](screenshots/auto-tasks-real-zh-light-760x390.png) |
| English 390×844 | [PNG](screenshots/auto-tasks-real-en-dark-390x844.png) | [PNG](screenshots/auto-tasks-real-en-light-390x844.png) |
| English 760×390 | [PNG](screenshots/auto-tasks-real-en-dark-760x390.png) | [PNG](screenshots/auto-tasks-real-en-light-760x390.png) |

Comparison with the approved Option A preview:

- the global module uses **Auto Tasks / 自动任务**, not Todo;
- Needs attention is the default because the real snapshot has one owner item;
- the badge counts one owner decision while the amber presentation tone remains separate;
- the #5 card carries the same `merge_after_changes`, security/CI/test/finding summary;
- item actions are not exposed on the list card;
- the short landscape remains within its viewport and uses the same scrollable component;
- all tested pressable/action controls retain at least 44 px height;
- the real UI data contains bilingual report/reply content, while every UI control has Chinese and English translation resources.

## Deviations from the design

1. **Redraft preview:** the screen shows the exact owner instruction and current draft before confirmation. The replacement reply itself is generated by the trusted maintainer agent only when the locally mutating `redraft` action executes; its new hash is then verified by readback. This avoids running an agent as a side effect of a preview. Nothing is published.
2. **Installed-client visual check:** the screenshots are real component renders through the repository’s standard React Native screenshot tool with real projected data, but the plugin was intentionally not reloaded into the running Paseo installation. A final on-device visual/touch check remains part of deployment.
3. **Action audit creation:** the audit path and JSONL format were validated with isolated fake-runner tests. No real audit file was created because no host action was executed.

## Residual risks

- Expo receipt, lock-screen display, on-device deep-link tap behavior, and exact 390/landscape touch behavior still require an approved plugin reload and one device-side verification.
- The running `AutoTasksDashboard` and `RepoMaintainer` scheduled processes still contain the pre-change code until explicitly restarted.
- The plugin currently keeps confirmation records in process memory. A plugin reload safely invalidates them; the user must preview again. Persistent idempotency and audit remain outside OneDrive.
- The old status terminal is retained for the seven-day stabilization window, even though its elevated-Paseo pipe is currently degraded.
- The live execution adapter has been tested with a fake runner, but the first approved real action remains a final operational gate.

## Deployment and rollback

Do not perform these steps until the owner approves live deployment.

1. Commit the implementation on `design/auto-tasks-module` (repo-local MusingZone identity, UTF-8 no-BOM message file, required Co-authored-by trailer).
2. Merge into the main checkout; do not modify the separate main checkout from this session:
   ```bash
   git switch main
   git merge --no-ff design/auto-tasks-module
   ```
3. Reload the installed directory plugin and verify status/logs:
   ```bash
   paseo plugin reload vscode-chat-bridge
   paseo plugin ls
   paseo plugin logs vscode-chat-bridge
   ```
4. Restart `AutoTasksDashboard` only after the backup and plugin status are confirmed:
   ```cmd
   dashboard-ctl.cmd restart
   dashboard-ctl.cmd status
   dashboard-ctl.cmd text
   ```
5. Restart `RepoMaintainer`, then verify one healthy process and a read-only status/list:
   ```cmd
   repo-maintainer-ctl.cmd restart
   repo-maintainer-ctl.cmd status
   repo-maintainer-ctl.cmd list
   ```
6. Open Auto Tasks in Paseo, verify sidebar badge/health, the real #5 route, and 390×844/short-landscape behavior. Send one real push only after separate notification approval; no public action is needed for this deployment check.
7. After seven stable days, decide whether to retire the old status terminal. Until then, keep the current terminal fallback and do not remove its configuration.

Rollback is file-only before any live action: restore the corresponding source files from `_backup\20261228-1431-auto-tasks-module\`, reload the plugin, and restart only the affected scheduled task. Do not delete live `state.json` or audit/ledger files.

## References

- Approved design: [auto-tasks-module.md](auto-tasks-module.md)
- Visual target: [auto-tasks-module-preview.html](auto-tasks-module-preview.html)
- [Paseo plugin quickstart](https://paseo.sh/docs/plugins.md)
- [Paseo sidebar views](https://paseo.sh/docs/plugins/sidebar-views.md)
- [Paseo plugin reference](https://paseo.sh/docs/reference/plugins.md)
- Installed source check: Paseo `0.22.4` `app.asar` retained `plugin.notification` payloads with `pluginId`, `notificationId`, `open.screenId`, and `open.params`.
