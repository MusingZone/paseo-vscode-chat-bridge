import fs from "node:fs";
import path from "node:path";
import {
  extractAgyRunIdsFromText,
  extractExplicitLaunchAgyRunIdsFromText,
  isAgyCapableToolName,
  isAgyLaunchCommand,
  isAgyReadonlyCommand,
  isDedicatedAgyLaunchToolName,
  isDelegatedLauncherLabel,
  isValidAgyRunIdToken,
  stripPowerShellHereStrings,
} from "#bridge/format";
import { normalizeDirKey } from "#bridge/protocol";
import { getDelegatedRunsDir } from "#bridge/runtime";
import type {
  AgyProgressEntry,
  AgyRunHealthState,
  AgyRunProgress,
  AgyRunStatus,
  BackgroundWorkItem,
  StatusKey,
  Turn,
} from "../shared/contracts";

export const AGY_SCAN_CACHE_TTL_MS = 3_000;
export const AGY_RECENT_WINDOW_MS = 60 * 60_000;
export const DEFAULT_AGY_HEARTBEAT_STALL_MS = 5 * 60_000;
export const DEFAULT_AGY_IDLE_STALL_MS = 30 * 60_000; // Default 1800s idle threshold
export const AGY_DEAD_PROGRESS_GRACE_MS = 2 * 60_000;
export const MAX_AGY_JSON_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB cap for run_meta.json / summary.json
export const AGY_CAUSAL_TIME_TOLERANCE_MS = 30_000;

const MAX_INCOMPLETE_SCAN = 32;
const AGY_TAIL_BYTES_SUMMARY = 32_768;
const AGY_TAIL_BYTES_DETAIL = 65_536;
const MAX_PROGRESS_SUMMARY_CHARS = 160;
const MAX_WARNINGS = 8;

// Terminal status codes written to run_meta.json / summary.json
const TERMINAL_AGY_STATUSES = new Set([
  "ok",
  "ok_with_warning",
  "error",
  "failed",
  "timeout",
  "idle_timeout",
  "cancelled",
  "killed",
  "stream_error",
  "network_error",
  "auth_required",
  "blocked",
  "no_output",
  "xhigh_rejected",
  "unsupported_slash_command",
  "refused",
]);

const FAILED_AGY_STATUSES = new Set([
  "error",
  "failed",
  "timeout",
  "idle_timeout",
  "cancelled",
  "killed",
  "stream_error",
  "network_error",
  "auth_required",
  "blocked",
  "no_output",
  "xhigh_rejected",
  "unsupported_slash_command",
  "refused",
]);

// All 24 structured progress.jsonl event kinds (+ legacy compat warn/error)
const DISPLAYABLE_PROGRESS_KINDS = new Set([
  "start",
  "init",
  "says",
  "tool",
  "tool_done",
  "file_write",
  "cmd_start",
  "cmd_done",
  "cmd_failed",
  "command_result",
  "subagent_start",
  "subagent_finish",
  "workflow_start",
  "workflow_finish",
  "swarm",
  "swarm_starting",
  "swarm_start",
  "swarm_status",
  "swarm_finish",
  "step_error",
  "warning",
  "warn",
  "error",
  "timeout",
  "heartbeat",
  "done",
]);

export interface AgyReadOptions {
  nowMs?: number;
  runsDir?: string;
  heartbeatStallMs?: number;
  idleStallMs?: number;
  maxEntries?: number;
  checkPid?: (pid: number) => boolean;
}

let agyCache: { scannedAtMs: number; dir: string; runs: AgyRunStatus[] } | null = null;

export function clearAgyRunsCache(): void {
  agyCache = null;
}

export function getAgyRunsDir(): string {
  return getDelegatedRunsDir();
}

/**
 * Strictly validates a delegated `run_id`
 * (`^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$`) while rejecting any path traversal tokens.
 */
export function isValidAgyRunId(raw: unknown): raw is string {
  if (!isValidAgyRunIdToken(raw)) return false;
  if (raw.includes(":")) return false;
  return true;
}

/**
 * Resolves `%LOCALAPPDATA%\agy-run\runs\<runId>` strictly inside `runsDir`,
 * blocking path traversal, absolute paths, drive letters, and symlink escapes.
 * Returns `null` for any invalid or escaping path.
 */
export function resolveSafeAgyRunDir(
  runId: unknown,
  runsDir: string = getAgyRunsDir(),
): string | null {
  if (!isValidAgyRunId(runId)) return null;
  if (!runsDir || typeof runsDir !== "string") return null;

  const resolvedBase = path.resolve(runsDir);
  const candidate = path.resolve(resolvedBase, runId);

  if (path.dirname(candidate) !== resolvedBase) return null;
  if (path.relative(resolvedBase, candidate) !== runId) return null;

  try {
    if (fs.existsSync(candidate)) {
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
      const realBase = fs.realpathSync(resolvedBase);
      const realCandidate = fs.realpathSync(candidate);
      if (path.dirname(realCandidate) !== realBase) return null;
    }
  } catch {
    return null;
  }

  return candidate;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function statRegularFileSafe(filePath: string): fs.Stats | null {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    return lst;
  } catch {
    return null;
  }
}

function readJsonFileSafe(
  filePath: string,
  maxBytes: number = MAX_AGY_JSON_FILE_BYTES,
): Record<string, unknown> | null {
  const stat = statRegularFileSafe(filePath);
  if (!stat || stat.size <= 0 || stat.size > maxBytes) return null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size <= 0 || fst.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = fs.readSync(fd, buf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const raw = buf.subarray(0, offset).toString("utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function sanitizeSingleLine(text: string, maxChars: number): string {
  const clean = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(1, maxChars - 1)) + "…";
}

function stripAgyLinePrefix(raw: string): string {
  return raw.replace(/^\[agy\s+\d+:\d+\]\s*/, "").trim();
}

function formatDurationMinutes(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} 秒`;
  return `${Math.round(seconds / 60)} 分钟`;
}

function normalizeSummaryWarnings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_WARNINGS) break;
    if (typeof item === "string" && item.trim()) {
      out.push(sanitizeSingleLine(item, MAX_PROGRESS_SUMMARY_CHARS));
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const code = typeof rec.code === "string" && rec.code.trim() ? rec.code.trim() : "";
      const msg =
        (typeof rec.message === "string" && rec.message.trim()) ||
        (typeof rec.detail === "string" && rec.detail.trim()) ||
        (typeof rec.reason === "string" && rec.reason.trim()) ||
        "";
      const label = code && msg ? `${code}: ${msg}` : code || msg;
      if (label) {
        out.push(sanitizeSingleLine(label, MAX_PROGRESS_SUMMARY_CHARS));
      }
    }
  }
  return out;
}

interface ParsedHeartbeat {
  ts: string | null;
  tsMs: number | null;
  elapsedSeconds: number | null;
  steps: number | null;
  toolSteps: number | null;
  active: string | null;
  activeDetail: string | null;
  activeForSeconds: number | null;
  hasActiveTools: boolean;
  sinceLastEventSeconds: number | null;
  lastEvent: string | null;
  lastSays: string | null;
}

interface ParsedProgressTail {
  fileMtimeMs: number | null;
  lastLine: string | null;
  lastProgressTs: string | null;
  lastProgressMs: number | null;
  lastElapsedSeconds: number | null;
  hasHeartbeat: boolean;
  latestHeartbeat: ParsedHeartbeat | null;
  lastRealEventTs: string | null;
  lastRealEventMs: number | null;
  idleWarnLine: string | null;
  latestToolSteps: number | null;
  entries: AgyProgressEntry[];
}

function parseProgressTail(
  progressPath: string,
  tailBytes: number,
  maxEntries: number,
): ParsedProgressTail {
  const empty: ParsedProgressTail = {
    fileMtimeMs: null,
    lastLine: null,
    lastProgressTs: null,
    lastProgressMs: null,
    lastElapsedSeconds: null,
    hasHeartbeat: false,
    latestHeartbeat: null,
    lastRealEventTs: null,
    lastRealEventMs: null,
    idleWarnLine: null,
    latestToolSteps: null,
    entries: [],
  };
  const stat = statRegularFileSafe(progressPath);
  if (!stat) return empty;
  empty.fileMtimeMs = stat.mtimeMs;
  if (stat.size <= 0) return empty;

  const readSize = Math.min(stat.size, tailBytes);
  const startOffset = stat.size - readSize;
  let tail = "";
  const fd = fs.openSync(progressPath, "r");
  try {
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, startOffset);
    tail = buf.toString("utf8");
  } catch {
    return empty;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }

  let rawLines = tail.split(/\r?\n/);
  if (startOffset > 0 && rawLines.length > 0) {
    // Drop truncated leading fragment when reading mid-file
    rawLines = rawLines.slice(1);
  }

  const parsedRecords: Array<Record<string, unknown>> = [];
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsedRecords.push(obj as Record<string, unknown>);
      }
    } catch {
      // Skip partial trailing line while writer flushes
    }
  }

  if (parsedRecords.length === 0) return empty;

  let hasHeartbeat = false;
  let latestHeartbeat: ParsedHeartbeat | null = null;
  let lastRealEventTs: string | null = null;
  let lastRealEventMs: number | null = null;
  let lastRealEventIndex = -1;
  let idleWarnLine: string | null = null;
  let idleWarnIndex = -1;
  let latestToolSteps: number | null = null;
  let lastLine: string | null = null;
  let lastProgressTs: string | null = null;
  let lastProgressMs: number | null = null;
  let lastElapsedSeconds: number | null = null;

  for (let i = 0; i < parsedRecords.length; i += 1) {
    const rec = parsedRecords[i];
    const kind = typeof rec.kind === "string" ? rec.kind : "";
    const ts = typeof rec.ts === "string" ? rec.ts : null;
    const tsMs = ts ? Date.parse(ts) : NaN;
    const validTsMs = Number.isFinite(tsMs) ? tsMs : null;
    const elapsed =
      typeof rec.elapsed_s === "number" && Number.isFinite(rec.elapsed_s) ? rec.elapsed_s : null;
    const rawText = typeof rec.line === "string" ? stripAgyLinePrefix(rec.line) : "";

    if (rawText) lastLine = sanitizeSingleLine(rawText, 180);
    if (ts) {
      lastProgressTs = ts;
      if (validTsMs !== null) lastProgressMs = validTsMs;
    }
    if (elapsed !== null) lastElapsedSeconds = elapsed;
    if (typeof rec.tool_steps === "number" && Number.isFinite(rec.tool_steps)) {
      latestToolSteps = rec.tool_steps;
    }

    if (kind === "heartbeat") {
      hasHeartbeat = true;
      latestHeartbeat = {
        ts,
        tsMs: validTsMs,
        elapsedSeconds: elapsed,
        steps: typeof rec.steps === "number" && Number.isFinite(rec.steps) ? rec.steps : null,
        toolSteps: typeof rec.tool_steps === "number" && Number.isFinite(rec.tool_steps) ? rec.tool_steps : null,
        active: typeof rec.active === "string" && rec.active.trim() ? rec.active.trim() : null,
        activeDetail:
          typeof rec.active_detail === "string" && rec.active_detail.trim()
            ? sanitizeSingleLine(rec.active_detail, 80)
            : null,
        activeForSeconds:
          typeof rec.active_for_s === "number" && Number.isFinite(rec.active_for_s)
            ? rec.active_for_s
            : null,
        hasActiveTools: Array.isArray(rec.active_tools) && rec.active_tools.length > 0,
        sinceLastEventSeconds:
          typeof rec.since_last_event_s === "number" && Number.isFinite(rec.since_last_event_s)
            ? rec.since_last_event_s
            : null,
        lastEvent: typeof rec.last_event === "string" && rec.last_event.trim() ? rec.last_event.trim() : null,
        lastSays:
          typeof rec.last_says === "string" && rec.last_says.trim()
            ? sanitizeSingleLine(rec.last_says, 140)
            : null,
      };
    } else if (kind === "warning" || kind === "warn") {
      const code = typeof rec.code === "string" ? rec.code.trim().toUpperCase() : "";
      const isIdleWarn =
        code === "IDLE_CHECK_UNVERIFIED" ||
        typeof rec.idle_limit_s === "number" ||
        typeof rec.idle_s === "number" ||
        /IDLE_CHECK_UNVERIFIED|idle threshold|idle_timeout|no new events/i.test(rawText);
      if (isIdleWarn) {
        idleWarnLine = sanitizeSingleLine(rawText || "delegated run idle threshold reached", 180);
        idleWarnIndex = i;
      }
      // Warnings are wrapper diagnostics, NEVER real forward progress:
      // do not refresh lastRealEventTs / lastRealEventMs / lastRealEventIndex.
    } else if (kind === "timeout") {
      idleWarnLine = sanitizeSingleLine(rawText || "delegated run timeout", 180);
      idleWarnIndex = i;
    } else if (kind) {
      lastRealEventTs = ts ?? lastRealEventTs;
      if (validTsMs !== null) lastRealEventMs = validTsMs;
      lastRealEventIndex = i;
    }
  }

  // Only treat an idle warning as active if no real activity happened after it
  const activeIdleWarn = idleWarnIndex > lastRealEventIndex ? idleWarnLine : null;

  // Build compact recent entries list (collapse repetitive heartbeats so says/cmd/tool stay visible)
  const rawEntries: AgyProgressEntry[] = [];
  for (const rec of parsedRecords) {
    const kind = typeof rec.kind === "string" ? rec.kind : "";
    if (!DISPLAYABLE_PROGRESS_KINDS.has(kind)) continue;
    const rawText = typeof rec.line === "string" ? stripAgyLinePrefix(rec.line) : "";
    if (!rawText) continue;
    const entry: AgyProgressEntry = {
      seq: typeof rec.seq === "number" && Number.isFinite(rec.seq) ? rec.seq : null,
      ts: typeof rec.ts === "string" ? rec.ts : null,
      elapsedSeconds:
        typeof rec.elapsed_s === "number" && Number.isFinite(rec.elapsed_s) ? rec.elapsed_s : null,
      kind,
      summary: sanitizeSingleLine(rawText, MAX_PROGRESS_SUMMARY_CHARS),
    };
    if (kind === "heartbeat" && rawEntries.length > 0 && rawEntries[rawEntries.length - 1].kind === "heartbeat") {
      // Collapse consecutive heartbeats into the latest one
      rawEntries[rawEntries.length - 1] = entry;
    } else {
      rawEntries.push(entry);
    }
  }

  const cappedCount = Math.max(1, Math.min(15, Math.floor(maxEntries)));
  const nonHeartbeat = rawEntries.filter((e) => e.kind !== "heartbeat");
  const lastEntry = rawEntries.length > 0 ? rawEntries[rawEntries.length - 1] : null;
  let selectedEntries: AgyProgressEntry[];
  if (nonHeartbeat.length === 0) {
    selectedEntries = rawEntries.slice(-cappedCount);
  } else if (lastEntry && lastEntry.kind === "heartbeat") {
    selectedEntries =
      cappedCount > 1 ? [...nonHeartbeat.slice(-(cappedCount - 1)), lastEntry] : [lastEntry];
  } else {
    selectedEntries = nonHeartbeat.slice(-cappedCount);
  }

  return {
    fileMtimeMs: stat.mtimeMs,
    lastLine,
    lastProgressTs,
    lastProgressMs,
    lastElapsedSeconds,
    hasHeartbeat,
    latestHeartbeat,
    lastRealEventTs,
    lastRealEventMs,
    idleWarnLine: activeIdleWarn,
    latestToolSteps,
    entries: selectedEntries,
  };
}

function formatActiveActivity(hb: ParsedHeartbeat | null): string | null {
  if (!hb?.active || hb.active === "idle") return null;
  if (hb.activeDetail) {
    return sanitizeSingleLine(`${hb.active}: ${hb.activeDetail}`, 80);
  }
  return hb.active;
}

function inspectRunDirectory(
  runId: string,
  dirPath: string,
  opts: {
    nowMs: number;
    heartbeatStallMs: number;
    idleStallMs: number;
    tailBytes: number;
    maxEntries: number;
    checkPid: (pid: number) => boolean;
  },
): { status: AgyRunStatus; entries: AgyProgressEntry[] } | null {
  const meta = readJsonFileSafe(path.join(dirPath, "run_meta.json"));
  const summary = readJsonFileSafe(path.join(dirPath, "summary.json"));
  const prog = parseProgressTail(path.join(dirPath, "progress.jsonl"), opts.tailBytes, opts.maxEntries);

  if (!meta && !summary && prog.fileMtimeMs === null) {
    return null;
  }

  let dirMtimeMs = opts.nowMs;
  try {
    dirMtimeMs = fs.statSync(dirPath).mtimeMs;
  } catch {
    // ignore
  }

  const summaryStat = statRegularFileSafe(path.join(dirPath, "summary.json"));
  const metaStatus = typeof meta?.status === "string" ? meta.status.trim() : "";
  const summaryStatus = typeof summary?.status === "string" ? summary.status.trim() : "";
  const metaFinishedAt = typeof meta?.finished_at === "string" && meta.finished_at.trim() ? meta.finished_at.trim() : null;
  const summaryFinishedAt =
    typeof summary?.finished_at === "string" && summary.finished_at.trim()
      ? summary.finished_at.trim()
      : metaFinishedAt || prog.lastProgressTs || (summaryStat ? new Date(summaryStat.mtimeMs).toISOString() : null);

  const isTerminal =
    Boolean(summary) ||
    Boolean(metaFinishedAt) ||
    TERMINAL_AGY_STATUSES.has(metaStatus.toLowerCase());

  const pid = typeof meta?.pid === "number" ? meta.pid : null;
  const childPid = typeof meta?.child_pid === "number" ? meta.child_pid : null;
  const pidAlive = Boolean((pid && opts.checkPid(pid)) || (childPid && opts.checkPid(childPid)));

  const startedAt =
    (typeof meta?.started_at === "string" && meta.started_at) ||
    (typeof summary?.started_at === "string" && summary.started_at) ||
    null;
  const startedMs = startedAt ? Date.parse(startedAt) : dirMtimeMs;

  const progressActivityMs =
    prog.lastProgressMs ?? prog.fileMtimeMs ?? (Number.isFinite(startedMs) ? startedMs : dirMtimeMs);
  const progressDeltaMs = opts.nowMs - progressActivityMs;
  const progressAgeMs = Math.max(0, progressDeltaMs);
  const progressFresh =
    (prog.lastProgressMs !== null || prog.fileMtimeMs !== null) &&
    progressDeltaMs >= -60_000 &&
    progressDeltaMs < AGY_DEAD_PROGRESS_GRACE_MS;

  // Compute last real event timestamp (distinguishing heartbeat ticks from actual tool/model events)
  let lastRealActivityMs: number | null = prog.lastRealEventMs;
  if (prog.latestHeartbeat?.tsMs !== null && prog.latestHeartbeat?.tsMs !== undefined) {
    if (prog.latestHeartbeat.sinceLastEventSeconds !== null) {
      const fromHbMs = Math.max(
        0,
        prog.latestHeartbeat.tsMs - prog.latestHeartbeat.sinceLastEventSeconds * 1000,
      );
      if (lastRealActivityMs === null || fromHbMs > lastRealActivityMs) {
        lastRealActivityMs = fromHbMs;
      }
    }
  }
  const effectiveLastActivityMs = isTerminal
    ? (summaryFinishedAt && Number.isFinite(Date.parse(summaryFinishedAt))
        ? Date.parse(summaryFinishedAt)
        : progressActivityMs)
    : (lastRealActivityMs ?? progressActivityMs);
  const lastActivityAt = Number.isFinite(effectiveLastActivityMs)
    ? new Date(effectiveLastActivityMs).toISOString()
    : prog.lastProgressTs || startedAt;
  const lastActivitySecondsAgo = Number.isFinite(effectiveLastActivityMs)
    ? Math.max(0, Math.floor((opts.nowMs - effectiveLastActivityMs) / 1000))
    : null;

  const warnings = normalizeSummaryWarnings(summary?.warnings);
  const finishedReason =
    typeof summary?.finished_reason === "string" && summary.finished_reason.trim()
      ? sanitizeSingleLine(summary.finished_reason, 160)
      : null;

  let alive = false;
  let status = "unknown";
  let healthState: AgyRunHealthState = "unknown";
  let stallReason: string | null = null;
  let errorMessage: string | null = null;

  if (isTerminal) {
    alive = false;
    status = summaryStatus || metaStatus || "unknown";
    const lower = status.toLowerCase();
    const rawErr =
      (typeof summary?.error === "string" && summary.error.trim()) ||
      (typeof summary?.detail === "string" && summary.detail.trim()) ||
      finishedReason ||
      null;
    if (lower === "ok") {
      healthState = warnings.length > 0 ? "warning" : "completed";
    } else if (lower === "ok_with_warning") {
      healthState = "warning";
    } else if (lower === "unknown" || lower === "") {
      healthState = "unknown";
      errorMessage = rawErr ? sanitizeSingleLine(rawErr, 200) : null;
    } else if (FAILED_AGY_STATUSES.has(lower) || lower !== "") {
      // Every non-ok / non-ok_with_warning terminal status is treated as failure
      // with summary.detail / summary.error preserved (never masked by warnings).
      healthState = "failed";
      errorMessage = rawErr ? sanitizeSingleLine(rawErr, 200) : null;
    }
  } else {
    alive = pidAlive || progressFresh;
    if (!alive) {
      status = "dead";
      healthState = "dead";
      const ageLabel = formatDurationMinutes(Math.floor(progressAgeMs / 1000));
      stallReason = `关联进程已退出且未生成 summary.json（最后进度在 ${ageLabel}前）`;
    } else {
      const configuredIdleMs =
        typeof meta?.idle_timeout === "number" && Number.isFinite(meta.idle_timeout) && meta.idle_timeout > 0
          ? meta.idle_timeout * 1000
          : opts.idleStallMs;

      const hb = prog.latestHeartbeat;
      const hbIdleMs =
        hb && hb.sinceLastEventSeconds !== null
          ? hb.sinceLastEventSeconds * 1000 +
            (hb.tsMs !== null ? Math.max(0, opts.nowMs - hb.tsMs) : 0)
          : null;
      // Only active tools (NOT idle or thinking/responding) keep an eventless
      // stream from tripping the idle threshold.
      const hbHasActiveTool =
        Boolean(hb?.hasActiveTools) ||
        Boolean(hb?.active && hb.active !== "idle" && hb.active !== "thinking/responding");
      const hbIsIdle = !hbHasActiveTool;

      const noHbIdleMs =
        lastRealActivityMs !== null ? Math.max(0, opts.nowMs - lastRealActivityMs) : progressAgeMs;

      if (prog.hasHeartbeat && progressAgeMs >= opts.heartbeatStallMs) {
        status = "stalled";
        healthState = "stalled";
        stallReason = `已连续 ${formatDurationMinutes(Math.floor(progressAgeMs / 1000))} 未收到 agy 心跳或进度写入`;
      } else if (prog.idleWarnLine) {
        status = "stalled";
        healthState = "stalled";
        stallReason = `后台委派任务已触发空闲超时告警（${prog.idleWarnLine}）`;
      } else if (hbIdleMs !== null && hbIdleMs >= configuredIdleMs && hbIsIdle) {
        status = "stalled";
        healthState = "stalled";
        stallReason = `agy 心跳显示空闲已达 ${formatDurationMinutes(Math.floor(hbIdleMs / 1000))} 无新事件`;
      } else if (!prog.hasHeartbeat && noHbIdleMs >= configuredIdleMs) {
        status = "stalled";
        healthState = "stalled";
        stallReason = `未收到 agy 心跳且已连续 ${formatDurationMinutes(Math.floor(noHbIdleMs / 1000))} 无任何进度事件`;
      } else {
        status = "running";
        healthState = "running";
      }
    }
  }

  const rawChanges = (
    summary?.changes as { counts?: { added?: number; modified?: number; deleted?: number } } | undefined
  )?.counts;
  const changesSummary = rawChanges
    ? `+${rawChanges.added ?? 0} ~${rawChanges.modified ?? 0} -${rawChanges.deleted ?? 0}`
    : null;

  const updatedAt = isTerminal
    ? summaryFinishedAt || prog.lastProgressTs || new Date(dirMtimeMs).toISOString()
    : prog.lastProgressTs ||
      (prog.fileMtimeMs !== null ? new Date(prog.fileMtimeMs).toISOString() : new Date(dirMtimeMs).toISOString());

  const elapsedSeconds =
    typeof summary?.duration_s === "number" && Number.isFinite(summary.duration_s)
      ? Math.round(summary.duration_s)
      : alive && Number.isFinite(startedMs)
        ? Math.max(0, Math.round((opts.nowMs - startedMs) / 1000))
        : prog.lastElapsedSeconds !== null
          ? Math.round(prog.lastElapsedSeconds)
          : Number.isFinite(startedMs)
            ? Math.max(0, Math.round((opts.nowMs - startedMs) / 1000))
            : null;

  const requestedModel =
    (typeof meta?.requested_model === "string" && meta.requested_model) ||
    (typeof summary?.requested_model === "string" && summary.requested_model) ||
    null;

  const model =
    (typeof summary?.client_selected_model === "string" && summary.client_selected_model) ||
    (typeof summary?.model === "string" && summary.model) ||
    requestedModel ||
    null;

  const cwd =
    (typeof summary?.cwd === "string" && summary.cwd) ||
    (typeof meta?.cwd === "string" && meta.cwd) ||
    null;

  const originCwd =
    (typeof summary?.origin_cwd === "string" && summary.origin_cwd) ||
    (typeof meta?.origin_cwd === "string" && meta.origin_cwd) ||
    null;

  const steps = prog.latestHeartbeat?.steps ?? null;
  const toolSteps =
    typeof summary?.tool_steps === "number" && Number.isFinite(summary.tool_steps)
      ? summary.tool_steps
      : prog.latestHeartbeat?.toolSteps ?? prog.latestToolSteps;

  const agyStatus: AgyRunStatus = {
    runId: typeof meta?.run_id === "string" && isValidAgyRunId(meta.run_id) ? meta.run_id : runId,
    alive,
    status,
    model,
    requestedModel,
    cwd,
    originCwd,
    startedAt,
    updatedAt,
    lastActivityAt,
    lastActivitySecondsAgo,
    elapsedSeconds,
    lastLine: prog.lastLine,
    steps,
    toolSteps,
    activeActivity: alive ? formatActiveActivity(prog.latestHeartbeat) : null,
    changesSummary,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(finishedReason ? { finishedReason } : {}),
    healthState,
    ...(stallReason ? { stallReason } : {}),
  };

  return { status: agyStatus, entries: prog.entries };
}

/**
 * Strictly read-only direct lookup of a single validated `agy-run` directory.
 * Rejects any invalid or escaping `runId` before touching the filesystem.
 */
export function readAgyRunStatusById(
  runId: string,
  opts: AgyReadOptions = {},
): AgyRunStatus | null {
  const runsDir = opts.runsDir ?? getAgyRunsDir();
  const safeDir = resolveSafeAgyRunDir(runId, runsDir);
  if (!safeDir) return null;
  if (!fs.existsSync(safeDir)) return null;

  const inspected = inspectRunDirectory(runId, safeDir, {
    nowMs: opts.nowMs ?? Date.now(),
    heartbeatStallMs: opts.heartbeatStallMs ?? DEFAULT_AGY_HEARTBEAT_STALL_MS,
    idleStallMs: opts.idleStallMs ?? DEFAULT_AGY_IDLE_STALL_MS,
    tailBytes: AGY_TAIL_BYTES_SUMMARY,
    maxEntries: 1,
    checkPid: opts.checkPid ?? defaultIsPidAlive,
  });
  return inspected?.status ?? null;
}

/**
 * Strictly read-only detailed progress reader for the mobile delegated task panel.
 * Reads only validated `<delegatedRunsDir>/<runId>` files with bounded tail reads.
 */
export function readAgyRunProgressById(
  runId: string,
  opts: AgyReadOptions = {},
): AgyRunProgress | null {
  const runsDir = opts.runsDir ?? getAgyRunsDir();
  const safeDir = resolveSafeAgyRunDir(runId, runsDir);
  if (!safeDir) return null;
  if (!fs.existsSync(safeDir)) return null;

  const inspected = inspectRunDirectory(runId, safeDir, {
    nowMs: opts.nowMs ?? Date.now(),
    heartbeatStallMs: opts.heartbeatStallMs ?? DEFAULT_AGY_HEARTBEAT_STALL_MS,
    idleStallMs: opts.idleStallMs ?? DEFAULT_AGY_IDLE_STALL_MS,
    tailBytes: AGY_TAIL_BYTES_DETAIL,
    maxEntries: opts.maxEntries ?? 8,
    checkPid: opts.checkPid ?? defaultIsPidAlive,
  });
  if (!inspected) return null;

  const s = inspected.status;
  return {
    runId: s.runId,
    alive: s.alive,
    status: s.status,
    healthState: s.healthState ?? (s.alive ? "running" : "unknown"),
    model: s.model,
    requestedModel: s.requestedModel ?? null,
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    lastActivityAt: s.lastActivityAt ?? s.updatedAt,
    lastActivitySecondsAgo: s.lastActivitySecondsAgo ?? null,
    elapsedSeconds: s.elapsedSeconds,
    steps: s.steps ?? null,
    toolSteps: s.toolSteps,
    activeActivity: s.activeActivity ?? null,
    changesSummary: s.changesSummary,
    finishedReason: s.finishedReason ?? null,
    warnings: s.warnings ?? [],
    errorMessage: s.errorMessage ?? null,
    stallReason: s.stallReason ?? null,
    entries: inspected.entries,
  };
}

/**
 * Lightweight, cached read-only scan of recent & currently running Antigravity
 * (`agy-run`) directories on this PC.
 *
 * Fixes the Windows NTFS directory-mtime trap: appending to `progress.jsonl`
 * does NOT update the parent directory's mtime, so we check file mtimes AND
 * always prioritize incomplete runs (`!summary.json`) so long-running live runs
 * are never evicted by newer short runs.
 */
export function scanRecentAgyRuns(
  nowMs = Date.now(),
  maxRuns = 12,
  opts: Omit<AgyReadOptions, "nowMs" | "maxEntries"> = {},
): AgyRunStatus[] {
  const runsDir = opts.runsDir ?? getAgyRunsDir();
  if (!runsDir) return [];
  const useDefaultCache =
    !opts.runsDir &&
    !opts.checkPid &&
    opts.heartbeatStallMs === undefined &&
    opts.idleStallMs === undefined;

  if (
    useDefaultCache &&
    agyCache &&
    agyCache.dir === runsDir &&
    nowMs >= agyCache.scannedAtMs &&
    nowMs - agyCache.scannedAtMs < AGY_SCAN_CACHE_TTL_MS
  ) {
    return agyCache.runs;
  }

  const results: AgyRunStatus[] = [];
  try {
    if (!fs.existsSync(runsDir)) {
      if (useDefaultCache) agyCache = { scannedAtMs: nowMs, dir: runsDir, runs: [] };
      return [];
    }

    const dirEntries = fs.readdirSync(runsDir, { withFileTypes: true });
    const incompleteCandidates: Array<{ name: string; dirPath: string; effectiveMtimeMs: number }> = [];
    const completedCandidates: Array<{ name: string; dirPath: string; effectiveMtimeMs: number }> = [];

    for (const ent of dirEntries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      if (!isValidAgyRunId(ent.name)) continue;
      const dirPath = resolveSafeAgyRunDir(ent.name, runsDir);
      if (!dirPath) continue;
      try {
        const dirStat = fs.statSync(dirPath);
        const progStat = statRegularFileSafe(path.join(dirPath, "progress.jsonl"));
        const metaStat = statRegularFileSafe(path.join(dirPath, "run_meta.json"));
        const summaryStat = statRegularFileSafe(path.join(dirPath, "summary.json"));
        const effectiveMtimeMs = Math.max(
          dirStat.mtimeMs,
          progStat?.mtimeMs ?? 0,
          metaStat?.mtimeMs ?? 0,
          summaryStat?.mtimeMs ?? 0,
        );
        if (!summaryStat && (metaStat || progStat)) {
          incompleteCandidates.push({ name: ent.name, dirPath, effectiveMtimeMs });
        } else if (summaryStat) {
          completedCandidates.push({ name: ent.name, dirPath, effectiveMtimeMs });
        }
      } catch {
        // skip unreadable run dir
      }
    }

    incompleteCandidates.sort((a, b) => b.effectiveMtimeMs - a.effectiveMtimeMs);
    completedCandidates.sort((a, b) => b.effectiveMtimeMs - a.effectiveMtimeMs);

    const toInspect = [
      ...incompleteCandidates.slice(0, MAX_INCOMPLETE_SCAN),
      ...completedCandidates.slice(0, Math.max(1, maxRuns)),
    ];

    const checkPid = opts.checkPid ?? defaultIsPidAlive;
    const heartbeatStallMs = opts.heartbeatStallMs ?? DEFAULT_AGY_HEARTBEAT_STALL_MS;
    const idleStallMs = opts.idleStallMs ?? DEFAULT_AGY_IDLE_STALL_MS;

    for (const item of toInspect) {
      const inspected = inspectRunDirectory(item.name, item.dirPath, {
        nowMs,
        heartbeatStallMs,
        idleStallMs,
        tailBytes: AGY_TAIL_BYTES_SUMMARY,
        maxEntries: 1,
        checkPid,
      });
      if (!inspected) continue;
      const s = inspected.status;
      const updatedMs = Date.parse(s.updatedAt || s.startedAt || "") || item.effectiveMtimeMs;
      if (!s.alive && s.healthState !== "dead" && nowMs - updatedMs > AGY_RECENT_WINDOW_MS) {
        continue;
      }
      if (s.healthState === "dead" && nowMs - updatedMs > AGY_RECENT_WINDOW_MS) {
        continue;
      }
      results.push(s);
    }

    // Sort live runs first, then most recently updated
    results.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      const am = Date.parse(a.updatedAt || a.startedAt || "") || 0;
      const bm = Date.parse(b.updatedAt || b.startedAt || "") || 0;
      return bm - am;
    });
  } catch {
    // Non-fatal: missing or inaccessible agy-run dir
  }

  if (useDefaultCache) {
    agyCache = { scannedAtMs: nowMs, dir: runsDir, runs: results };
  }
  return results;
}

function sameDir(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = normalizeDirKey(a);
  const nb = normalizeDirKey(b);
  return Boolean(na && nb && na === nb);
}

function isDirectChildDir(parent: string | null | undefined, child: string | null | undefined): boolean {
  if (!parent || !child) return false;
  const np = normalizeDirKey(parent).replace(/\\/g, "/");
  const nc = normalizeDirKey(child).replace(/\\/g, "/");
  if (!np || !nc) return false;
  const prefix = np === "/" ? "/" : `${np}/`;
  if (!nc.startsWith(prefix)) return false;
  const rest = nc.slice(prefix.length);
  return Boolean(rest && !rest.includes("/"));
}

export function extractSessionOriginChatId(sessionUri: string | null | undefined): string | null {
  if (typeof sessionUri !== "string") return null;
  const m = /^ahp-session:\/+([A-Za-z0-9][A-Za-z0-9-]{5,63})$/i.exec(sessionUri.trim());
  return m ? m[1].toLowerCase() : null;
}

export function extractOriginCwdChatId(originCwd: string | null | undefined): string | null {
  if (!originCwd || typeof originCwd !== "string") return null;
  const normalized = originCwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const m = /\/\.copilot\/chats\/([a-z0-9][a-z0-9-]{5,63})(?:\/|$)/.exec(normalized);
  return m ? m[1] : null;
}

export function originCwdMatchesSessionId(
  originCwd: string | null | undefined,
  sessionId: string | null | undefined,
): boolean {
  if (!originCwd || !sessionId) return false;
  const normalized = originCwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const marker = `/.copilot/chats/${sessionId.toLowerCase()}`;
  return normalized.endsWith(marker) || normalized.includes(`${marker}/`);
}

/**
 * Classifies whether a `backgroundWork` shell item launches a delegated `agy` runner,
 * explicitly runs a non-`agy` command (e.g. `npm test`, `cargo build`, read-only `progress` check),
 * or is unknown.
 */
export function classifyBackgroundWorkAgy(bw: BackgroundWorkItem): "agy" | "non_agy" | "unknown" {
  const rawCmd = typeof bw.command === "string" ? bw.command.trim() : "";
  const strippedCmd = rawCmd ? stripPowerShellHereStrings(rawCmd).trim() : "";
  const label = typeof bw.label === "string" ? bw.label.trim() : "";

  const looksTruncatedBeforeCmd =
    Boolean(rawCmd) &&
    (rawCmd.includes("@'") || rawCmd.includes('@"')) &&
    (!strippedCmd || /=\s*$/.test(strippedCmd));

  if (strippedCmd && !looksTruncatedBeforeCmd) {
    if (isAgyLaunchCommand(strippedCmd)) {
      return "agy";
    }
    if (
      extractExplicitLaunchAgyRunIdsFromText(strippedCmd).length > 0 &&
      !isAgyReadonlyCommand(strippedCmd)
    ) {
      return "agy";
    }
    return "non_agy";
  }

  if (label && isDelegatedLauncherLabel(label)) {
    return "agy";
  }
  return "unknown";
}

function extractCwdArgsFromCommand(cmd: string | null | undefined): string[] {
  if (!cmd) return [];
  const stripped = stripPowerShellHereStrings(cmd);
  const out: string[] = [];
  const re = /--cwd(?:=|\s+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'\r\n;]+))/gi;
  for (const m of stripped.matchAll(re)) {
    const raw = (m[1] || m[2] || m[3] || "").trim();
    if (!raw || raw.startsWith("$")) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

export interface ReferencedAgyRunCandidate {
  runId: string;
  source: "background_work" | "tool_input" | "turn_text";
  inCurrentTurn: boolean;
  /** True when extracted from an explicit `--run-id` / `$runId=` launch argument. */
  explicitLaunch?: boolean;
  /** Originating backgroundWork item when `source === "background_work"`. */
  bgWorkItem?: BackgroundWorkItem;
  /** Parsed `startedAt` ms of the originating turn when `source` is `tool_input` or `turn_text`. */
  turnStartedAtMs?: number | null;
  /** True when the originating turn contains a confirmed agy launch tool call or launch `agyRunIds`. */
  turnHasAgyLaunchEvidence?: boolean;
  /** True when the originating turn ran tool calls and NONE of them were agy-capable tools. */
  turnHasNonAgyOnlyTools?: boolean;
}

/**
 * Extracts explicit candidate `agy` run IDs from a session in strict priority order:
 * 1. Explicit `--run-id` / `$runId=` launch arguments in active `backgroundWork`
 * 2. Passive run references in active non-`non_agy` `backgroundWork` (stripped of here-strings)
 * 3. Recent turns' `agyRunIds` (captured from untruncated confirmed launch tool calls) & launch `tc.arg`
 * 4. Recent turns' assistant prose (`turn_text`)
 */
export function extractReferencedAgyRuns(opts: {
  backgroundWork?: readonly BackgroundWorkItem[];
  turns?: readonly Turn[];
  runsDir?: string;
  knownRunIds?: ReadonlySet<string>;
}): ReferencedAgyRunCandidate[] {
  const ordered: ReferencedAgyRunCandidate[] = [];
  const seen = new Set<string>();
  const extractOpts = {
    ...(opts.runsDir !== undefined ? { runsDir: opts.runsDir } : {}),
    ...(opts.knownRunIds ? { knownRunIds: opts.knownRunIds } : {}),
  };
  const add = (
    runId: string,
    source: ReferencedAgyRunCandidate["source"],
    inCurrentTurn: boolean,
    extra?: {
      explicitLaunch?: boolean;
      bgWorkItem?: BackgroundWorkItem;
      turnStartedAtMs?: number | null;
      turnHasAgyLaunchEvidence?: boolean;
      turnHasNonAgyOnlyTools?: boolean;
    },
  ) => {
    if (!isValidAgyRunId(runId) || seen.has(runId)) return;
    seen.add(runId);
    ordered.push({
      runId,
      source,
      inCurrentTurn,
      ...(extra?.explicitLaunch ? { explicitLaunch: true } : {}),
      ...(extra?.bgWorkItem ? { bgWorkItem: extra.bgWorkItem } : {}),
      ...(extra?.turnStartedAtMs !== undefined ? { turnStartedAtMs: extra.turnStartedAtMs } : {}),
      ...(extra?.turnHasAgyLaunchEvidence ? { turnHasAgyLaunchEvidence: true } : {}),
      ...(extra?.turnHasNonAgyOnlyTools ? { turnHasNonAgyOnlyTools: true } : {}),
    });
  };

  // 1a. Active backgroundWork: explicit `--run-id` / `$runId=` launch flags first (newest first)
  if (Array.isArray(opts.backgroundWork) && opts.backgroundWork.length > 0) {
    for (let i = opts.backgroundWork.length - 1; i >= 0; i -= 1) {
      const bw = opts.backgroundWork[i];
      if (!bw.command || classifyBackgroundWorkAgy(bw) === "non_agy") continue;
      const launchIds = extractExplicitLaunchAgyRunIdsFromText(bw.command);
      for (let j = launchIds.length - 1; j >= 0; j -= 1) {
        add(launchIds[j], "background_work", true, { explicitLaunch: true, bgWorkItem: bw });
      }
    }
    // 1b. Active backgroundWork: passive run IDs (here-strings already stripped; skip explicit non_agy shells)
    for (let i = opts.backgroundWork.length - 1; i >= 0; i -= 1) {
      const bw = opts.backgroundWork[i];
      if (classifyBackgroundWorkAgy(bw) === "non_agy") continue;
      const blobs = [bw.command, bw.label].filter((s): s is string => Boolean(s));
      for (const blob of blobs) {
        const ids = extractAgyRunIdsFromText(blob, extractOpts);
        for (let j = ids.length - 1; j >= 0; j -= 1) {
          add(ids[j], "background_work", true, { bgWorkItem: bw });
        }
      }
    }
  }

  // 2. Recent turns (newest turn first; within each turn newest reference first)
  if (Array.isArray(opts.turns) && opts.turns.length > 0) {
    const recent = opts.turns.slice(-3);
    const lastIdx = recent.length - 1;
    for (let ti = lastIdx; ti >= 0; ti -= 1) {
      const t = recent[ti];
      const isCurrentTurn = ti === lastIdx;
      const parsedTurnStart = t.startedAt ? Date.parse(t.startedAt) : NaN;
      const turnStartedAtMs = Number.isFinite(parsedTurnStart) ? parsedTurnStart : null;
      const tCalls: Turn["toolCalls"] = Array.isArray(t.toolCalls) ? t.toolCalls : [];
      const hasAnyAgyCapableTool = tCalls.some(
        (tc) => isAgyCapableToolName(tc.name) || isAgyCapableToolName(tc.displayName),
      );
      const turnHasNonAgyOnlyTools = tCalls.length > 0 && !hasAnyAgyCapableTool;
      const turnHasAgyLaunchTool = tCalls.some(
        (tc) =>
          isDedicatedAgyLaunchToolName(tc.name) ||
          isDedicatedAgyLaunchToolName(tc.displayName) ||
          ((isAgyCapableToolName(tc.name) || isAgyCapableToolName(tc.displayName)) &&
            (isAgyLaunchCommand(tc.arg) || extractExplicitLaunchAgyRunIdsFromText(tc.arg || "").length > 0)),
      );
      const turnHasAgyLaunchEvidence =
        turnHasAgyLaunchTool || (Array.isArray(t.agyRunIds) && t.agyRunIds.length > 0 && !turnHasNonAgyOnlyTools);

      if (Array.isArray(t.agyRunIds)) {
        for (let j = t.agyRunIds.length - 1; j >= 0; j -= 1) {
          add(t.agyRunIds[j], "tool_input", isCurrentTurn, {
            turnStartedAtMs,
            turnHasAgyLaunchEvidence,
            turnHasNonAgyOnlyTools,
          });
        }
      }
      for (let j = tCalls.length - 1; j >= 0; j -= 1) {
        const tc = tCalls[j];
        if (!tc.arg) continue;
        const dedicatedLaunch =
          isDedicatedAgyLaunchToolName(tc.name) || isDedicatedAgyLaunchToolName(tc.displayName);
        const shellLaunch =
          !dedicatedLaunch &&
          (isAgyCapableToolName(tc.name) || isAgyCapableToolName(tc.displayName)) &&
          (isAgyLaunchCommand(tc.arg) || extractExplicitLaunchAgyRunIdsFromText(tc.arg).length > 0);
        if (!dedicatedLaunch && !shellLaunch) continue;
        const ids = dedicatedLaunch
          ? extractAgyRunIdsFromText(tc.arg, extractOpts)
          : extractExplicitLaunchAgyRunIdsFromText(tc.arg);
        for (let k = ids.length - 1; k >= 0; k -= 1) {
          add(ids[k], "tool_input", isCurrentTurn, {
            explicitLaunch: shellLaunch,
            turnStartedAtMs,
            turnHasAgyLaunchEvidence: true,
            turnHasNonAgyOnlyTools: false,
          });
        }
      }
      const textBlobs = [t.finalAssistantText, ...(t.assistantParts || [])].filter(Boolean);
      for (let j = textBlobs.length - 1; j >= 0; j -= 1) {
        const ids = extractAgyRunIdsFromText(textBlobs[j], extractOpts);
        for (let k = ids.length - 1; k >= 0; k -= 1) {
          add(ids[k], "turn_text", isCurrentTurn, {
            turnStartedAtMs,
            turnHasAgyLaunchEvidence,
            turnHasNonAgyOnlyTools,
          });
        }
      }
    }
  }

  return ordered;
}

export interface MatchAgyRunSessionInput {
  sessionUri?: string | null;
  folder?: string | null;
  workspaceless?: boolean;
  backgroundWork?: readonly BackgroundWorkItem[];
  turns?: readonly Turn[];
  createdAt?: string | null;
  modifiedAt?: string | null;
  statusKey?: StatusKey;
}

export interface MatchAgyRunOptions {
  allowDirectDiskLookup?: boolean;
  runsDir?: string;
  heartbeatStallMs?: number;
  idleStallMs?: number;
  checkPid?: (pid: number) => boolean;
  excludedRunIds?: ReadonlySet<string>;
}

function runLastActivityMs(r: AgyRunStatus): number {
  return Date.parse(r.lastActivityAt || r.updatedAt || r.startedAt || "");
}

function runStartedMs(r: AgyRunStatus): number {
  return Date.parse(r.startedAt || "");
}

/**
 * Causal-time invariant: an `agy` run can only be evidence for an active
 * `backgroundWork` shell if the run did NOT start materially before that shell
 * started (small clock/ordering tolerance), and did NOT already reach terminal
 * completion before that shell even started.
 */
export function isRunCausallyValidForBgWork(run: AgyRunStatus, bw: BackgroundWorkItem): boolean {
  const bwStartMs = bw.startedAt ? Date.parse(bw.startedAt) : NaN;
  if (!Number.isFinite(bwStartMs)) return true;

  const startMs = runStartedMs(run);
  if (Number.isFinite(startMs) && startMs < bwStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS) {
    return false;
  }

  if (!run.alive) {
    const finMs = Date.parse(run.updatedAt || run.lastActivityAt || "");
    if (Number.isFinite(finMs) && finMs < bwStartMs - 5_000) {
      return false;
    }
  }

  return true;
}

export type AgyCandidateKind =
  | "background_work_explicit"
  | "background_work_dir"
  | "background_work_passive"
  | "session_origin_cwd"
  | "tool_input"
  | "turn_text"
  | "weak_dir";

interface AgyEligibilityContext {
  sessionId: string | null;
  folder: string | null;
  workspaceless: boolean;
  isRunningSession: boolean;
  hasActiveBgWork: boolean;
  hasActiveAgyBgWork: boolean;
  allBgExplicitlyNonAgy: boolean;
  activeBgWork: readonly BackgroundWorkItem[];
  lastTurnStartMs: number;
  lastTurnState: string | null;
  sessionCreatedMs: number;
  sessionModMs: number;
  nowMs: number;
  excludedRunIds?: ReadonlySet<string>;
}

interface AgyEligibilityCandidate {
  kind: AgyCandidateKind;
  bgWorkItem?: BackgroundWorkItem;
  turnStartedAtMs?: number | null;
  turnHasAgyLaunchEvidence?: boolean;
  turnHasNonAgyOnlyTools?: boolean;
  requireLiveWeak?: boolean;
}

function scoreBgDirTier(
  run: AgyRunStatus,
  bw: BackgroundWorkItem,
  ctx: Pick<AgyEligibilityContext, "sessionId" | "folder">,
): { tier: number; reason: string } | null {
  const cmdCwds = extractCwdArgsFromCommand(bw.command);
  if (ctx.sessionId && originCwdMatchesSessionId(run.originCwd, ctx.sessionId)) {
    return { tier: 0, reason: "session_origin_cwd" };
  }
  if (cmdCwds.length > 0 && cmdCwds.some((c) => sameDir(c, run.cwd) || sameDir(c, run.originCwd))) {
    return { tier: 1, reason: "background_work_dir" };
  }
  if (ctx.folder && sameDir(ctx.folder, run.originCwd)) {
    return { tier: 1, reason: "background_work_dir" };
  }
  if (ctx.folder && sameDir(ctx.folder, run.cwd)) {
    return { tier: 2, reason: "background_work_dir" };
  }
  if (ctx.folder && isDirectChildDir(ctx.folder, run.cwd)) {
    return { tier: 3, reason: "background_work_dir" };
  }
  return null;
}

function isFolderCompatibleForCandidate(
  run: AgyRunStatus,
  ctx: Pick<AgyEligibilityContext, "sessionId" | "folder" | "workspaceless">,
): boolean {
  if (ctx.sessionId && originCwdMatchesSessionId(run.originCwd, ctx.sessionId)) {
    return true;
  }
  if (ctx.folder) {
    if (!run.originCwd && !run.cwd) return true;
    return (
      sameDir(ctx.folder, run.originCwd) ||
      sameDir(ctx.folder, run.cwd) ||
      isDirectChildDir(ctx.folder, run.cwd)
    );
  }
  // Workspaceless session: accept minimal path-less runs, reject runs bound to unrelated project folders.
  return !run.originCwd && !run.cwd;
}

/**
 * Unified eligibility validator applied across ALL 7 candidate sources
 * (`background_work_explicit`, `background_work_dir`, `background_work_passive`,
 * `session_origin_cwd`, `tool_input`, `turn_text`, `weak_dir`) so no branch can
 * bypass claim exclusion, directory compatibility, causal time, or launch-evidence rules.
 *
 * Enforces 6 invariants in uniform order:
 * 1. Scratch-UUID exclusivity (`origin_cwd` `/.copilot/chats/<otherUuid>` never leaks across sessions)
 * 2. Cross-session exact-claim exclusion (`excludedRunIds` for all non-self-authoritative sources)
 * 3. Explicit non-`agy` `backgroundWork` protection (`helper.py`, `npm test`, read-only `progress` checks)
 * 4. Workspace / directory compatibility (strict `sameDir` for weak; folder-compatible for passive/tool_input/turn_text)
 * 5. Active `backgroundWork` causal-time invariant (`startedAt >= bw.startedAt - 30s`, not finished before shell start,
 *    and for `background_work_dir`: `[bw.startedAt - 30s, nowMs + 30s]` supporting chained runs & >5m prep)
 * 6. Turn & session causal-time invariant + launch-evidence sufficiency (read-only/prose-only never masquerades as launch)
 */
function isAgyCandidateEligible(
  run: AgyRunStatus,
  cand: AgyEligibilityCandidate,
  ctx: AgyEligibilityContext,
): boolean {
  // Gate 1: Scratch-UUID exclusivity (ALL 7 sources)
  const ownerUuid = extractOriginCwdChatId(run.originCwd);
  if (ownerUuid && ownerUuid !== ctx.sessionId) {
    return false;
  }

  // Gate 2: Cross-session exact-claim exclusion (all sources except self-authoritative launch/UUID)
  if (
    cand.kind !== "background_work_explicit" &&
    cand.kind !== "session_origin_cwd" &&
    ctx.excludedRunIds?.has(run.runId)
  ) {
    return false;
  }

  // Gate 3: Explicit non-agy backgroundWork guard
  if (
    ctx.allBgExplicitlyNonAgy &&
    (cand.kind === "background_work_dir" ||
      cand.kind === "background_work_passive" ||
      cand.kind === "weak_dir")
  ) {
    return false;
  }

  // Gate 4: Workspace / directory compatibility
  if (cand.kind === "session_origin_cwd") {
    if (!ctx.sessionId || !originCwdMatchesSessionId(run.originCwd, ctx.sessionId)) {
      return false;
    }
  } else if (cand.kind === "background_work_dir") {
    if (!cand.bgWorkItem || !scoreBgDirTier(run, cand.bgWorkItem, ctx)) {
      return false;
    }
  } else if (
    cand.kind === "background_work_passive" ||
    cand.kind === "tool_input" ||
    cand.kind === "turn_text"
  ) {
    if (!isFolderCompatibleForCandidate(run, ctx)) {
      return false;
    }
  } else if (cand.kind === "weak_dir") {
    if (!ctx.folder || (!sameDir(ctx.folder, run.originCwd) && !sameDir(ctx.folder, run.cwd))) {
      return false;
    }
  }

  const runStartMs = runStartedMs(run);
  const lastActMs = runLastActivityMs(run);
  const updatedMs = Date.parse(run.updatedAt || run.startedAt || "");
  const isLiveHealthy = run.alive && (run.healthState ?? "running") === "running";

  // Gate 5: Active backgroundWork causal-time invariant (ALL 7 sources when activeBgWork is present)
  if (cand.bgWorkItem) {
    if (!isRunCausallyValidForBgWork(run, cand.bgWorkItem)) {
      return false;
    }
    if (cand.kind === "background_work_dir") {
      const bwStartMs = cand.bgWorkItem.startedAt ? Date.parse(cand.bgWorkItem.startedAt) : NaN;
      if (Number.isFinite(bwStartMs)) {
        if (!Number.isFinite(runStartMs)) return false;
        if (runStartMs < bwStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS) return false;
        if (runStartMs > ctx.nowMs + AGY_CAUSAL_TIME_TOLERANCE_MS) return false;
      }
    }
  } else if (ctx.hasActiveBgWork) {
    if (!ctx.activeBgWork.some((bw) => isRunCausallyValidForBgWork(run, bw))) {
      return false;
    }
  }

  // Gate 6: Turn / session causal time & launch-evidence sufficiency
  if (cand.kind === "turn_text") {
    // Prose alone is NEVER exact launch evidence; require active agy backgroundWork or launch tool evidence in that turn.
    if (!ctx.hasActiveAgyBgWork && !cand.turnHasAgyLaunchEvidence) {
      return false;
    }
  }

  if (cand.kind === "tool_input" && cand.turnHasNonAgyOnlyTools) {
    return false;
  }

  if (cand.kind === "tool_input" || cand.kind === "turn_text") {
    // 6a. Originating turn lower bound: a run started before this turn began was not launched by this turn
    if (
      typeof cand.turnStartedAtMs === "number" &&
      Number.isFinite(cand.turnStartedAtMs) &&
      Number.isFinite(runStartMs) &&
      runStartMs < cand.turnStartedAtMs - AGY_CAUSAL_TIME_TOLERANCE_MS
    ) {
      return false;
    }

    // 6b. Running session without active backgroundWork: candidate must causally belong to the current turn
    //     so earlier turns' dead/stalled/finished/detached runs never mask silent_stall or false-alert on a new turn
    if (ctx.isRunningSession && !ctx.hasActiveBgWork && Number.isFinite(ctx.lastTurnStartMs)) {
      if (Number.isFinite(runStartMs)) {
        if (runStartMs < ctx.lastTurnStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS) {
          return false;
        }
      } else if (!isLiveHealthy && Number.isFinite(lastActMs)) {
        if (lastActMs < ctx.lastTurnStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS) {
          return false;
        }
      }
    }

    // 6c. Non-running session (`idle`/`input`/`error`) upper bound: cannot have launched a run after the session ended
    if (!ctx.isRunningSession && !ctx.hasActiveBgWork && Number.isFinite(ctx.sessionModMs) && Number.isFinite(runStartMs)) {
      if (runStartMs > ctx.sessionModMs + AGY_CAUSAL_TIME_TOLERANCE_MS) {
        return false;
      }
    }
  }

  if (cand.kind === "session_origin_cwd") {
    if (ctx.isRunningSession && !ctx.hasActiveBgWork && Number.isFinite(ctx.lastTurnStartMs)) {
      if (!isLiveHealthy) {
        const activeAfterTurn =
          Number.isFinite(lastActMs) && lastActMs >= ctx.lastTurnStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS;
        const startedAfterTurn =
          Number.isFinite(runStartMs) && runStartMs >= ctx.lastTurnStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS;
        if (!activeAfterTurn && !startedAfterTurn) {
          return false;
        }
      } else if (
        ctx.lastTurnState === "running" &&
        Number.isFinite(runStartMs) &&
        runStartMs < ctx.lastTurnStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS
      ) {
        return false;
      }
    }
  }

  if (cand.kind === "weak_dir") {
    const refMs = Number.isFinite(runStartMs) ? runStartMs : updatedMs;
    if (Number.isFinite(ctx.sessionCreatedMs) && Number.isFinite(refMs) && refMs < ctx.sessionCreatedMs - 5 * 60_000) {
      return false;
    }
    if (!ctx.isRunningSession) {
      // Non-running (idle / input / error / unknown) sessions MUST NEVER weakly adopt live runs
      // or runs started after the session ended, and MUST NOT match advancing heartbeat updatedMs.
      if (cand.requireLiveWeak || run.alive) return false;
      if (!Number.isFinite(ctx.sessionModMs) || !Number.isFinite(runStartMs)) return false;
      if (runStartMs > ctx.sessionModMs + 10_000) return false;
      if (ctx.sessionModMs - runStartMs > 20 * 60_000) return false;
      return Number.isFinite(updatedMs) && ctx.nowMs - updatedMs <= 20 * 60_000;
    }
    if (cand.requireLiveWeak) {
      return run.alive;
    }
    return !run.alive && Number.isFinite(updatedMs) && ctx.nowMs - updatedMs <= 20 * 60_000;
  }

  return true;
}

function matchRunForAgyBackgroundWork(
  bw: BackgroundWorkItem,
  runs: readonly AgyRunStatus[],
  ctx: AgyEligibilityContext,
): AgyRunStatus | null {
  if (runs.length === 0) return null;

  const scored: Array<{ run: AgyRunStatus; tier: number; aliveRank: number; startMs: number; reason: string }> = [];

  for (const r of runs) {
    if (!isAgyCandidateEligible(r, { kind: "background_work_dir", bgWorkItem: bw }, ctx)) {
      continue;
    }
    const dirScore = scoreBgDirTier(r, bw, ctx);
    if (!dirScore) continue;
    const rawStartMs = runStartedMs(r);
    scored.push({
      run: r,
      tier: dirScore.tier,
      aliveRank: r.alive ? 0 : 1,
      startMs: Number.isFinite(rawStartMs) ? rawStartMs : 0,
      reason: dirScore.reason,
    });
  }

  if (scored.length === 0) return null;
  // Prefer currently alive run first, then strongest directory match tier, then newest-started run
  // (ensuring chained multi-run shells never pick an earlier finished step over a newer step).
  scored.sort((a, b) => a.aliveRank - b.aliveRank || a.tier - b.tier || b.startMs - a.startMs);
  const best = scored[0];
  return {
    ...best.run,
    matchConfidence: "exact",
    matchReason: best.reason,
  };
}

/**
 * Matches an `agy-run` instance to a VS Code chat session in strict causal priority order,
 * routing EVERY candidate source through the unified `isAgyCandidateEligible` gate:
 *
 * 1. Active `backgroundWork` explicit `--run-id` / `$runId=` launch arguments (alive-first, newest-started;
 *    if only a finished Step 1 explicit run exists while the same/active `agy` shell launched a newer alive
 *    Step 2 run, yields to the alive Step 2 run from Priority 2).
 * 2. Active delegated runner `backgroundWork` matched by `session_origin_cwd` / `--cwd` / `origin_cwd` / `cwd`
 *    within `[bw.startedAt - 30s, nowMs + 30s]` (no 5m lag cap; alive-first, newest-started).
 * 3. Active non-`non_agy` `backgroundWork` passive run IDs (here-strings stripped, folder & claim gated).
 * 4. Per-session workspaceless `--scratch` exact UUID match (`origin_cwd` `/.copilot/chats/<sessionUuid>`).
 * 5. Recent turns' `tool_input` (confirmed launch evidence) and `turn_text` (only with active `agy` bgWork
 *    or launch tool evidence), uniformly gated by claim exclusion, folder compatibility, and turn/session causality.
 * 6. Weak directory fallback (`matchConfidence: "weak"`, strict `sameDir` ONLY): panel-only informational hint,
 *    never attaches live runs to non-running sessions or non-`agy` backgroundWork, never promotes to
 *    `delegated_running`, and never suppresses `silent_stall`.
 */
export function matchAgyRunForSession(
  opts: MatchAgyRunSessionInput,
  runs: readonly AgyRunStatus[],
  nowMs = Date.now(),
  matchOpts: MatchAgyRunOptions = {},
): AgyRunStatus | null {
  const knownRunIds = new Set(runs.map((r) => r.runId));
  const activeBgWork = Array.isArray(opts.backgroundWork) ? opts.backgroundWork : [];
  const hasActiveBgWork = activeBgWork.length > 0;
  const hasActiveAgyBgWork = activeBgWork.some((bw) => classifyBackgroundWorkAgy(bw) === "agy");
  const allBgExplicitlyNonAgy =
    hasActiveBgWork && activeBgWork.every((bw) => classifyBackgroundWorkAgy(bw) === "non_agy");
  const sessionId = extractSessionOriginChatId(opts.sessionUri);
  const folder = !opts.workspaceless && opts.folder && opts.folder !== "(workspaceless)" ? opts.folder : null;
  const lastTurn = Array.isArray(opts.turns) && opts.turns.length > 0 ? opts.turns[opts.turns.length - 1] : undefined;
  const lastTurnStartMs = Date.parse(lastTurn?.startedAt || "");

  const ctx: AgyEligibilityContext = {
    sessionId,
    folder,
    workspaceless: Boolean(opts.workspaceless),
    isRunningSession: opts.statusKey === "running",
    hasActiveBgWork,
    hasActiveAgyBgWork,
    allBgExplicitlyNonAgy,
    activeBgWork,
    lastTurnStartMs,
    lastTurnState: lastTurn?.state ?? null,
    sessionCreatedMs: opts.createdAt ? Date.parse(opts.createdAt) : NaN,
    sessionModMs: opts.modifiedAt ? Date.parse(opts.modifiedAt) : NaN,
    nowMs,
    excludedRunIds: matchOpts.excludedRunIds,
  };

  const candidates = extractReferencedAgyRuns({
    backgroundWork: activeBgWork,
    turns: opts.turns,
    runsDir: matchOpts.runsDir,
    knownRunIds,
  });

  const resolveCandidate = (cand: ReferencedAgyRunCandidate): AgyRunStatus | null => {
    const inList = runs.find((r) => r.runId === cand.runId);
    if (inList) {
      return {
        ...inList,
        matchConfidence: "exact",
        matchReason: cand.source,
      };
    }
    if (matchOpts.allowDirectDiskLookup) {
      const fromDisk = readAgyRunStatusById(cand.runId, {
        nowMs,
        runsDir: matchOpts.runsDir,
        heartbeatStallMs: matchOpts.heartbeatStallMs,
        idleStallMs: matchOpts.idleStallMs,
        checkPid: matchOpts.checkPid,
      });
      if (fromDisk) {
        return {
          ...fromDisk,
          matchConfidence: "exact",
          matchReason: cand.source,
        };
      }
    }
    return null;
  };

  // 1. Active backgroundWork explicit launch (`--run-id` / `$runId=`) — collect & rank alive-first, newest-started
  const explicitBgResolved: Array<{ run: AgyRunStatus; aliveRank: number; startMs: number; order: number }> = [];
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const cand = candidates[idx];
    if (cand.source !== "background_work" || !cand.explicitLaunch) continue;
    const resolved = resolveCandidate(cand);
    if (!resolved) continue;
    if (!isAgyCandidateEligible(resolved, { kind: "background_work_explicit", bgWorkItem: cand.bgWorkItem }, ctx)) {
      continue;
    }
    const rawStartMs = runStartedMs(resolved);
    explicitBgResolved.push({
      run: resolved,
      aliveRank: resolved.alive ? 0 : 1,
      startMs: Number.isFinite(rawStartMs) ? rawStartMs : 0,
      order: idx,
    });
  }
  explicitBgResolved.sort(
    (a, b) => a.aliveRank - b.aliveRank || b.startMs - a.startMs || a.order - b.order,
  );
  const bestExplicitBg = explicitBgResolved.length > 0 ? explicitBgResolved[0].run : null;
  if (bestExplicitBg?.alive) {
    return bestExplicitBg;
  }

  // 2. Active `agy` backgroundWork directory+time matching (alive-first, strongest tier, newest-started)
  let bestBgDir: AgyRunStatus | null = null;
  if (hasActiveBgWork && runs.length > 0) {
    const bgDirMatches: Array<{ run: AgyRunStatus; aliveRank: number; startMs: number }> = [];
    for (let i = activeBgWork.length - 1; i >= 0; i -= 1) {
      const bw = activeBgWork[i];
      if (classifyBackgroundWorkAgy(bw) !== "agy") continue;
      const byBgDir = matchRunForAgyBackgroundWork(bw, runs, ctx);
      if (byBgDir) {
        const rawStartMs = runStartedMs(byBgDir);
        bgDirMatches.push({
          run: byBgDir,
          aliveRank: byBgDir.alive ? 0 : 1,
          startMs: Number.isFinite(rawStartMs) ? rawStartMs : 0,
        });
      }
    }
    if (bgDirMatches.length > 0) {
      bgDirMatches.sort((a, b) => a.aliveRank - b.aliveRank || b.startMs - a.startMs);
      bestBgDir = bgDirMatches[0].run;
    }
  }

  // If Priority 1 found only a finished explicit run while the active agy shell has a live newer run,
  // prefer the live run so chained Step 1 (explicit) -> Step 2 (auto ID) never false-stalls.
  if (bestBgDir?.alive) {
    const expStart = bestExplicitBg ? runStartedMs(bestExplicitBg) : NaN;
    const dirStart = runStartedMs(bestBgDir);
    if (!bestExplicitBg || !Number.isFinite(expStart) || !Number.isFinite(dirStart) || dirStart >= expStart - AGY_CAUSAL_TIME_TOLERANCE_MS) {
      return bestBgDir;
    }
  }
  if (bestExplicitBg) {
    return bestExplicitBg;
  }
  if (bestBgDir) {
    return bestBgDir;
  }

  // 3. Active backgroundWork passive run IDs (stripped of here-strings, uniformly gated)
  for (const cand of candidates) {
    if (cand.source !== "background_work" || cand.explicitLaunch) continue;
    const resolved = resolveCandidate(cand);
    if (!resolved) continue;
    if (!isAgyCandidateEligible(resolved, { kind: "background_work_passive", bgWorkItem: cand.bgWorkItem }, ctx)) {
      continue;
    }
    return resolved;
  }

  // 4. Per-session workspaceless (--scratch) exact UUID match via origin_cwd = .../.copilot/chats/<sessionUuid>
  if (sessionId && runs.length > 0) {
    const sessionRuns = runs.filter((r) => isAgyCandidateEligible(r, { kind: "session_origin_cwd" }, ctx));
    if (sessionRuns.length > 0) {
      const liveSessionRun = sessionRuns.find((r) => r.alive);
      if (liveSessionRun) {
        return {
          ...liveSessionRun,
          matchConfidence: "exact",
          matchReason: "session_origin_cwd",
        };
      }
      return {
        ...sessionRuns[0],
        matchConfidence: "exact",
        matchReason: "session_origin_cwd",
      };
    }
  }

  // 5. Recent turns' `tool_input` / `turn_text` exact references (current turn first, then turns[-2..-3])
  //    Every candidate passes the exact same `isAgyCandidateEligible` gate.
  for (const currentTurnOnly of [true, false]) {
    for (const cand of candidates) {
      if (cand.source === "background_work") continue;
      if (cand.inCurrentTurn !== currentTurnOnly) continue;
      const resolved = resolveCandidate(cand);
      if (!resolved) continue;
      const kind: AgyCandidateKind = cand.source === "tool_input" ? "tool_input" : "turn_text";
      if (
        !isAgyCandidateEligible(
          resolved,
          {
            kind,
            turnStartedAtMs: cand.turnStartedAtMs,
            turnHasAgyLaunchEvidence: cand.turnHasAgyLaunchEvidence,
            turnHasNonAgyOnlyTools: cand.turnHasNonAgyOnlyTools,
          },
          ctx,
        )
      ) {
        continue;
      }
      return resolved;
    }
  }

  if (!runs || runs.length === 0) return null;

  // 6. Weak directory fallback: strictly informational panel hint ONLY (uniformly gated).
  if (!allBgExplicitlyNonAgy && folder) {
    const pickByField = (field: "originCwd" | "cwd"): AgyRunStatus | null => {
      const liveMatch = runs.find((r) => {
        const dir = field === "originCwd" ? r.originCwd : r.cwd;
        return Boolean(dir && sameDir(folder, dir) && isAgyCandidateEligible(r, { kind: "weak_dir", requireLiveWeak: true }, ctx));
      });
      if (liveMatch) {
        return {
          ...liveMatch,
          matchConfidence: "weak",
          matchReason: field === "originCwd" ? "origin_cwd" : "cwd",
        };
      }
      const recentMatch = runs.find((r) => {
        const dir = field === "originCwd" ? r.originCwd : r.cwd;
        return Boolean(dir && sameDir(folder, dir) && isAgyCandidateEligible(r, { kind: "weak_dir", requireLiveWeak: false }, ctx));
      });
      if (recentMatch) {
        return {
          ...recentMatch,
          matchConfidence: "weak",
          matchReason: field === "originCwd" ? "origin_cwd" : "cwd",
        };
      }
      return null;
    };

    const byOrigin = pickByField("originCwd");
    if (byOrigin) return byOrigin;
    const byCwd = pickByField("cwd");
    if (byCwd) return byCwd;
  }

  return null;
}
