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
import {
  clearSessionIdentityAliasCache,
  lookupBatchSessionIdentityAliasesSync,
  lookupSessionIdentityAliasesSync,
} from "#bridge/store";
import type {
  AgyConversationState,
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
const AGY_HEAD_BYTES = 32_768;
const AGY_TAIL_BYTES_SUMMARY = 32_768;
const AGY_TAIL_BYTES_DETAIL = 65_536;
const MAX_PROGRESS_SUMMARY_CHARS = 160;
const MAX_WARNINGS = 8;
const CONVERSATION_NOT_FOUND_RE =
  /\bconversation(?:\s+id)?(?:\s+["'`]?[A-Za-z0-9._:<>{}-]{1,128}["'`]?)?\s+(?:was\s+)?(?:not\s+found|does\s+not\s+exist)\b|\b(?:no\s+such|unknown|could\s+not\s+find)\s+conversation\b/i;

// Terminal status codes written to run_meta.json / summary.json
const TERMINAL_AGY_STATUSES = new Set([
  "ok",
  "ok_with_warning",
  "error",
  "failed",
  "conversation_not_found",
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
  "conversation_not_found",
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

export interface AgyQuotaResetEvidence {
  runId: string;
  observedAt: string;
  resetsAt: string;
  remainingSeconds: number;
  detail: string;
}

export interface AgyQuotaStateEvidence {
  state: "exhausted" | "reset_due" | "available" | "unknown";
  runId: string | null;
  observedAt: string | null;
  resetsAt: string | null;
  remainingSeconds: number | null;
  successObservedAt: string | null;
}

export function parseAgyQuotaResetCountdown(
  detail: unknown,
  observedAt: unknown,
): Omit<AgyQuotaResetEvidence, "runId"> | null {
  if (typeof detail !== "string" || typeof observedAt !== "string") return null;
  const normalized = detail.replace(/\s+/g, " ").trim();
  if (!/weekly/i.test(normalized) || !/usage limit|quota limit/i.test(normalized)) return null;
  const match = /\bresets?\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(
    normalized,
  );
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    minutes >= 60 ||
    seconds >= 60
  ) {
    return null;
  }
  const remainingSeconds = hours * 3600 + minutes * 60 + seconds;
  if (remainingSeconds <= 0 || remainingSeconds > 14 * 24 * 3600) return null;
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs)) return null;
  return {
    observedAt: new Date(observedMs).toISOString(),
    resetsAt: new Date(observedMs + remainingSeconds * 1000).toISOString(),
    remainingSeconds,
    detail: normalized.slice(0, 600),
  };
}

const AGY_OLD_COMPLETED_REVERIFY_MS = 60_000;

interface CachedAgyDirIndexEntry {
  dirPath: string;
  dirMtimeMs: number;
  effectiveMtimeMs: number;
  hasSummary: boolean;
  verifiedAtMs: number;
  metaMtimeMs: number;
  summaryMtimeMs: number;
  progMtimeMs: number;
  progSize: number;
}

let agyCache: { scannedAtMs: number; dir: string; runs: AgyRunStatus[] } | null = null;
let agyDirIndexCache: { dir: string; realBase: string; entries: Map<string, CachedAgyDirIndexEntry> } | null = null;
let agyCompletedInspectCache: { dir: string; entries: Map<string, { sig: string; rec: InspectedRunRecord }> } | null = null;

export function clearAgyRunsCache(): void {
  agyCache = null;
  agyDirIndexCache = null;
  agyCompletedInspectCache = null;
  clearSessionIdentityAliasCache();
}

function resolveSafeAgyRunDirWithRealBase(
  runId: string,
  resolvedBase: string,
  realBase: string,
): string | null {
  if (!isValidAgyRunId(runId)) return null;
  const candidate = path.resolve(resolvedBase, runId);
  if (path.dirname(candidate) !== resolvedBase) return null;
  if (path.relative(resolvedBase, candidate) !== runId) return null;
  try {
    const lst = fs.lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const realCandidate = fs.realpathSync(candidate);
    if (path.dirname(realCandidate) !== realBase) return null;
  } catch {
    return null;
  }
  return candidate;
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

export function findLatestAgyQuotaResetEvidence(
  nowMs = Date.now(),
  opts: Pick<AgyReadOptions, "runsDir" | "maxEntries"> = {},
): AgyQuotaResetEvidence | null {
  const observation = findLatestAgyQuotaObservation(nowMs, opts);
  if (!observation || Date.parse(observation.resetsAt) <= nowMs) return null;
  return observation;
}

export function findLatestAgyQuotaStateEvidence(
  nowMs = Date.now(),
  opts: Pick<AgyReadOptions, "runsDir" | "maxEntries"> = {},
): AgyQuotaStateEvidence {
  const reset = findLatestAgyQuotaObservation(nowMs, opts);
  if (!reset) {
    const recentSuccess = findLatestSuccessfulAgyRunObservation(nowMs, opts);
    return {
      state: recentSuccess ? "available" : "unknown",
      runId: recentSuccess?.runId ?? null,
      observedAt: recentSuccess?.observedAt ?? null,
      resetsAt: null,
      remainingSeconds: null,
      successObservedAt: recentSuccess?.observedAt ?? null,
    };
  }

  const resetObservedMs = Date.parse(reset.observedAt);
  const resetMs = Date.parse(reset.resetsAt);
  if (resetMs <= nowMs - 7 * 24 * 3600_000) {
    const recentSuccess = findLatestSuccessfulAgyRunObservation(nowMs, opts);
    return {
      state: recentSuccess ? "available" : "unknown",
      runId: recentSuccess?.runId ?? null,
      observedAt: recentSuccess?.observedAt ?? null,
      resetsAt: null,
      remainingSeconds: null,
      successObservedAt: recentSuccess?.observedAt ?? null,
    };
  }
  const recentSuccess = findLatestSuccessfulAgyRunObservation(nowMs, {
    ...opts,
    afterMs: resetObservedMs,
  });
  if (recentSuccess) {
    return {
      state: "available",
      runId: recentSuccess.runId,
      observedAt: recentSuccess.observedAt,
      resetsAt: reset.resetsAt,
      remainingSeconds: Math.max(0, Math.ceil((resetMs - nowMs) / 1000)),
      successObservedAt: recentSuccess.observedAt,
    };
  }
  return {
    state: resetMs > nowMs ? "exhausted" : "reset_due",
    runId: reset.runId,
    observedAt: reset.observedAt,
    resetsAt: reset.resetsAt,
    remainingSeconds: Math.max(0, Math.ceil((resetMs - nowMs) / 1000)),
    successObservedAt: null,
  };
}

function readAgyQuotaCandidates(
  opts: Pick<AgyReadOptions, "runsDir" | "maxEntries"> = {},
): Array<{ runId: string; dirPath: string; mtimeMs: number }> {
  const runsDir = opts.runsDir ?? getAgyRunsDir();
  if (!runsDir) return [];
  const resolvedBase = path.resolve(runsDir);
  let realBase: string;
  try {
    realBase = fs.realpathSync(resolvedBase);
  } catch {
    return [];
  }
  const candidates: Array<{ runId: string; dirPath: string; mtimeMs: number }> = [];
  try {
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (
        entry.isSymbolicLink() ||
        !entry.isDirectory() ||
        !isValidAgyRunId(entry.name)
      ) {
        continue;
      }
      const dirPath = resolveSafeAgyRunDirWithRealBase(entry.name, resolvedBase, realBase);
      if (!dirPath) continue;
      const summaryStat = statRegularFileSafe(path.join(dirPath, "summary.json"));
      if (!summaryStat) continue;
      candidates.push({ runId: entry.name, dirPath, mtimeMs: summaryStat.mtimeMs });
    }
  } catch {
    return [];
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = Math.max(1, Math.min(opts.maxEntries ?? 256, 2048));
  return candidates.slice(0, limit);
}

function findLatestAgyQuotaObservation(
  nowMs: number,
  opts: Pick<AgyReadOptions, "runsDir" | "maxEntries"> = {},
): AgyQuotaResetEvidence | null {
  if (!Number.isFinite(nowMs)) return null;
  for (const candidate of readAgyQuotaCandidates(opts)) {
    const summary = readJsonFileSafe(path.join(candidate.dirPath, "summary.json"));
    if (!summary) continue;
    const detail =
      (typeof summary.error === "string" && summary.error.trim()) ||
      (typeof summary.detail === "string" && summary.detail.trim()) ||
      null;
    if (!detail) continue;
    const meta = readJsonFileSafe(path.join(candidate.dirPath, "run_meta.json"));
    const observedAt =
      (typeof meta?.finished_at === "string" && meta.finished_at) ||
      (typeof summary.finished_at === "string" && summary.finished_at) ||
      new Date(candidate.mtimeMs).toISOString();
    const parsed = parseAgyQuotaResetCountdown(detail, observedAt);
    if (!parsed) continue;
    if (!Number.isFinite(Date.parse(parsed.resetsAt))) continue;
    return { runId: candidate.runId, ...parsed };
  }
  return null;
}

function findLatestSuccessfulAgyRunObservation(
  nowMs: number,
  opts: Pick<AgyReadOptions, "runsDir" | "maxEntries"> & { afterMs?: number } = {},
): { runId: string; observedAt: string } | null {
  const maxAgeMs = 7 * 24 * 3600_000;
  for (const candidate of readAgyQuotaCandidates(opts)) {
    const summary = readJsonFileSafe(path.join(candidate.dirPath, "summary.json"));
    if (!summary) continue;
    const status = typeof summary.status === "string" ? summary.status.trim() : "";
    if (status !== "ok" && status !== "ok_with_warning") continue;
    const meta = readJsonFileSafe(path.join(candidate.dirPath, "run_meta.json"));
    const observedAt =
      (typeof meta?.finished_at === "string" && meta.finished_at) ||
      (typeof summary.finished_at === "string" && summary.finished_at) ||
      new Date(candidate.mtimeMs).toISOString();
    const observedMs = Date.parse(observedAt);
    if (
      !Number.isFinite(observedMs) ||
      nowMs - observedMs > maxAgeMs ||
      (typeof opts.afterMs === "number" && observedMs <= opts.afterMs)
    ) {
      continue;
    }
    return { runId: candidate.runId, observedAt: new Date(observedMs).toISOString() };
  }
  return null;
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
  hasRootInit: boolean;
  rootConversationId: string | null;
  rootInitModel: string | null;
  rootInitAttempt: number;
  highestRootAttempt: number;
  invalidatedConversationIds: Set<string>;
  entries: AgyProgressEntry[];
}

interface ByteIndexedLine {
  startByte: number;
  endByte: number;
  text: string;
}

function splitBufferLinesWithOffsets(
  buf: Buffer,
  baseOffset: number,
  opts: { dropLeadingFragment: boolean; dropTrailingUnterminated: boolean },
): { lines: ByteIndexedLine[]; consumedEndByte: number } {
  const lines: ByteIndexedLine[] = [];
  let pos = 0;
  let consumedEndByte = baseOffset;
  if (opts.dropLeadingFragment) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl === -1) {
      return { lines: [], consumedEndByte: baseOffset };
    }
    pos = firstNl + 1;
    consumedEndByte = baseOffset + pos;
  }
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) {
      if (!opts.dropTrailingUnterminated && pos < buf.length) {
        const sliceEnd = buf[buf.length - 1] === 0x0d ? buf.length - 1 : buf.length;
        lines.push({
          startByte: baseOffset + pos,
          endByte: baseOffset + buf.length,
          text: buf.subarray(pos, sliceEnd).toString("utf8"),
        });
        consumedEndByte = baseOffset + buf.length;
      }
      break;
    }
    const sliceEnd = nl > pos && buf[nl - 1] === 0x0d ? nl - 1 : nl;
    lines.push({
      startByte: baseOffset + pos,
      endByte: baseOffset + nl + 1,
      text: buf.subarray(pos, sliceEnd).toString("utf8"),
    });
    pos = nl + 1;
    consumedEndByte = baseOffset + pos;
  }
  return { lines, consumedEndByte };
}

function parseProgressTail(
  progressPath: string,
  tailBytes: number,
  maxEntries: number,
  ignoreUnterminatedTail = false,
  expectedRunId?: string | null,
  expectedMinAttempt = 1,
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
    hasRootInit: false,
    rootConversationId: null,
    rootInitModel: null,
    rootInitAttempt: 0,
    highestRootAttempt: 0,
    invalidatedConversationIds: new Set<string>(),
    entries: [],
  };
  const stat = statRegularFileSafe(progressPath);
  if (!stat) return empty;
  empty.fileMtimeMs = stat.mtimeMs;
  if (stat.size <= 0) return empty;

  const readSize = Math.min(stat.size, tailBytes);
  const startOffset = stat.size - readSize;
  let headSlice: Buffer | null = null;
  let headRead = 0;
  let tailSlice: Buffer;
  const fd = fs.openSync(progressPath, "r");
  try {
    if (startOffset > 0) {
      const headTarget = startOffset <= AGY_HEAD_BYTES ? AGY_HEAD_BYTES + 8192 : AGY_HEAD_BYTES;
      const headSize = Math.min(stat.size, headTarget);
      const headBuf = Buffer.alloc(headSize);
      headRead = fs.readSync(fd, headBuf, 0, headSize, 0);
      headSlice = headBuf.subarray(0, headRead);
    }
    const buf = Buffer.alloc(readSize);
    const tailRead = fs.readSync(fd, buf, 0, readSize, startOffset);
    tailSlice = buf.subarray(0, tailRead);

    let hasRootInit = false;
    let rootConversationId: string | null = null;
    let rootInitModel: string | null = null;
    let rootInitAttempt = 0;
    let highestRootAttempt = 0;
    let retryBoundaryActive = false;
    let invalidatedConversationIds = new Set<string>();
    const normalizedExpectedRunId =
      typeof expectedRunId === "string" && expectedRunId.trim() ? expectedRunId.trim() : null;

    const recordRootInitFromObj = (rec: Record<string, unknown>) => {
      if (typeof rec.stage === "string" && rec.stage.trim().length > 0) {
        return;
      }
      if (
        normalizedExpectedRunId &&
        typeof rec.run_id === "string" &&
        rec.run_id.trim().length > 0 &&
        rec.run_id.trim() !== normalizedExpectedRunId
      ) {
        return;
      }
      const kind = typeof rec.kind === "string" ? rec.kind : "";
      const code = typeof rec.code === "string" ? rec.code.trim().toUpperCase() : "";
      const recAttempt =
        typeof rec.attempt === "number" && Number.isFinite(rec.attempt) && rec.attempt >= 1
          ? Math.floor(rec.attempt)
          : null;

      // Never allow a late/reordered record from an older attempt to overwrite or resurrect identity.
      if (recAttempt !== null && highestRootAttempt > 0 && recAttempt < highestRootAttempt) {
        return;
      }

      if (kind === "warning" && (code === "MODEL_DOWNGRADE" || code === "PROXY_FALLBACK")) {
        if (rootConversationId) {
          invalidatedConversationIds.add(rootConversationId);
        }
        hasRootInit = false;
        rootConversationId = null;
        rootInitModel = null;
        retryBoundaryActive = true;
        if (recAttempt !== null && recAttempt > highestRootAttempt) {
          highestRootAttempt = recAttempt;
        }
        return;
      }

      if (recAttempt !== null && recAttempt > highestRootAttempt) {
        if (highestRootAttempt > 0 || hasRootInit) {
          if (rootConversationId) {
            invalidatedConversationIds.add(rootConversationId);
          }
          hasRootInit = false;
          rootConversationId = null;
          rootInitModel = null;
          retryBoundaryActive = false;
        }
        highestRootAttempt = recAttempt;
      }

      const cid =
        typeof rec.conversation_id === "string" && rec.conversation_id.trim()
          ? rec.conversation_id.trim()
          : null;
      if (kind === "init") {
        hasRootInit = true;
        rootConversationId = cid;
        retryBoundaryActive = false;
        const effectiveAttempt = recAttempt ?? (highestRootAttempt > 0 ? highestRootAttempt : 1);
        rootInitAttempt = effectiveAttempt;
        if (effectiveAttempt > highestRootAttempt) {
          highestRootAttempt = effectiveAttempt;
        }
        if (typeof rec.model === "string" && rec.model.trim()) {
          rootInitModel = rec.model.trim();
        }
      } else if (
        cid &&
        !rootConversationId &&
        kind !== "done" &&
        !retryBoundaryActive &&
        !invalidatedConversationIds.has(cid)
      ) {
        rootConversationId = cid;
      }
    };

    // Deduplicate overlapping head/tail slices strictly by exact file byte offset,
    // never by monotonic `seq`, so out-of-order root events and reused attempt sequences
    // are preserved accurately without double-processing seam lines.
    let headConsumedEndByte = 0;
    if (headSlice && headSlice.length > 0) {
      const headSplit = splitBufferLinesWithOffsets(headSlice, 0, {
        dropLeadingFragment: false,
        dropTrailingUnterminated: stat.size > headRead || ignoreUnterminatedTail,
      });
      headConsumedEndByte = headSplit.consumedEndByte;
      for (const line of headSplit.lines) {
        const trimmed = line.text.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            recordRootInitFromObj(obj as Record<string, unknown>);
          }
        } catch {
          // Ignore truncated or malformed head boundary line
        }
      }
    }

    const afterHeadSnapshot = {
      hasRootInit,
      rootConversationId,
      rootInitModel,
      rootInitAttempt,
      highestRootAttempt,
      retryBoundaryActive,
      invalidatedConversationIds: new Set(invalidatedConversationIds),
    };

    const tailSplit = splitBufferLinesWithOffsets(tailSlice, startOffset, {
      dropLeadingFragment: startOffset > 0,
      dropTrailingUnterminated: ignoreUnterminatedTail,
    });

    const parsedRecords: Array<{ rec: Record<string, unknown>; startByte: number }> = [];
    for (const line of tailSplit.lines) {
      const trimmed = line.text.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsedRecords.push({ rec: obj as Record<string, unknown>, startByte: line.startByte });
        }
      } catch {
        // Skip partial trailing line while writer flushes
      }
    }

    for (const { rec, startByte } of parsedRecords) {
      if (startByte >= headConsumedEndByte) {
        recordRootInitFromObj(rec);
      }
    }

    // If an unread middle gap exists between head and tail AND root init for the latest
    // attempt is missing/superseded (e.g. Attempt 2 init landed near a 32KB/64KB seam),
    // perform a single bounded gap scan in exact file order (`head -> gap -> tail`).
    const tailFirstStartByte =
      tailSplit.lines.length > 0 ? tailSplit.lines[0].startByte : startOffset;
    const minNeededAttempt = Math.max(highestRootAttempt, Math.max(1, Math.floor(expectedMinAttempt)));
    const needsMiddleGapScan =
      startOffset > 0 &&
      tailFirstStartByte > headConsumedEndByte &&
      tailFirstStartByte - headConsumedEndByte <= MAX_AGY_JSON_FILE_BYTES &&
      (!hasRootInit || rootInitAttempt < minNeededAttempt || retryBoundaryActive);
    if (needsMiddleGapScan) {
      hasRootInit = afterHeadSnapshot.hasRootInit;
      rootConversationId = afterHeadSnapshot.rootConversationId;
      rootInitModel = afterHeadSnapshot.rootInitModel;
      rootInitAttempt = afterHeadSnapshot.rootInitAttempt;
      highestRootAttempt = afterHeadSnapshot.highestRootAttempt;
      retryBoundaryActive = afterHeadSnapshot.retryBoundaryActive;
      invalidatedConversationIds = new Set(afterHeadSnapshot.invalidatedConversationIds);

      const gapLen = tailFirstStartByte - headConsumedEndByte;
      const gapBuf = Buffer.alloc(gapLen);
      let gapOff = 0;
      while (gapOff < gapLen) {
        const n = fs.readSync(fd, gapBuf, gapOff, gapLen - gapOff, headConsumedEndByte + gapOff);
        if (n <= 0) break;
        gapOff += n;
      }
      const gapSplit = splitBufferLinesWithOffsets(gapBuf.subarray(0, gapOff), headConsumedEndByte, {
        dropLeadingFragment: false,
        dropTrailingUnterminated: false,
      });
      for (const line of gapSplit.lines) {
        const trimmed = line.text.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            recordRootInitFromObj(obj as Record<string, unknown>);
          }
        } catch {
          // Ignore malformed line in gap
        }
      }
      for (const { rec, startByte } of parsedRecords) {
        if (startByte >= tailFirstStartByte) {
          recordRootInitFromObj(rec);
        }
      }
    }

    if (parsedRecords.length === 0) {
      return {
        ...empty,
        hasRootInit,
        rootConversationId,
        rootInitModel,
        rootInitAttempt,
        highestRootAttempt,
        invalidatedConversationIds,
      };
    }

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
      const { rec } = parsedRecords[i];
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
  for (const { rec } of parsedRecords) {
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
      hasRootInit,
      rootConversationId,
      rootInitModel,
      rootInitAttempt,
      highestRootAttempt,
      invalidatedConversationIds,
      entries: selectedEntries,
    };
  } catch {
    return empty;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function formatActiveActivity(hb: ParsedHeartbeat | null): string | null {
  if (!hb?.active || hb.active === "idle") return null;
  if (hb.activeDetail) {
    return sanitizeSingleLine(`${hb.active}: ${hb.activeDetail}`, 80);
  }
  return hb.active;
}

// Structural suffix hint matching `_unique_child_run_id` (`-verify`, `-verify2`,
// `-fix1`, with optional 4-hex collision suffix `-a1b2` or small retry index `-2`).
// NEVER authoritative on its own: explicit metadata (`is_child_stage`, `parent_run_id`,
// parent `child_run_ids`/`active_child_run_id`/`verification.rounds`) and lifecycle
// containment govern parent/child association.
const CHILD_STAGE_SUFFIX_RE = /^(.+)-((?:verify|fix)\d*)(?:-(?:[0-9a-f]{4}|\d{1,3}))?$/i;

interface RunLinkMetadata {
  runId: string;
  explicitParentId: string | null;
  /** `true` = explicit child, `false` = explicit standalone, `null` = legacy/absent metadata. */
  explicitChildFlag: boolean | null;
  explicitStage: string | null;
  /** True when the run writes modern child-tracking fields (`child_run_ids`, `active_child_run_id`, or `verification`). */
  hasParentChildTrackingSchema: boolean;
  childRunIds: Set<string>;
  isTerminal: boolean;
  startedMs: number;
  finishedMs: number;
  cwd: string | null;
  originCwd: string | null;
}

interface InspectedRunRecord {
  status: AgyRunStatus;
  entries: AgyProgressEntry[];
  isTerminal: boolean;
  pidAlive: boolean;
  startedMs: number;
  effectiveLastActivityMs: number;
  childRunIds: string[];
  metaActiveChildRunId: string | null;
  metaActiveStage: string | null;
  linkMeta: RunLinkMetadata;
}

function hasMaterializedRunArtifacts(dirPath: string): boolean {
  return Boolean(
    statRegularFileSafe(path.join(dirPath, "run_meta.json")) ||
      statRegularFileSafe(path.join(dirPath, "summary.json")) ||
      statRegularFileSafe(path.join(dirPath, "progress.jsonl")),
  );
}

function collectValidRunIdsFromUnknown(raw: unknown, out: Set<string>, excludeId?: string): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (typeof item === "string" && isValidAgyRunId(item) && item !== excludeId) {
      out.add(item);
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      for (const key of ["run_id", "verify_run_id", "fix_run_id"] as const) {
        const rid = rec[key];
        if (typeof rid === "string" && isValidAgyRunId(rid) && rid !== excludeId) {
          out.add(rid);
        }
      }
    }
  }
}

function buildRunLinkMetadata(
  runId: string,
  meta: Record<string, unknown> | null,
  summary: Record<string, unknown> | null,
  summaryStatMtimeMs: number | null,
): RunLinkMetadata {
  const resolvedRunId = typeof meta?.run_id === "string" && isValidAgyRunId(meta.run_id) ? meta.run_id : runId;
  const rawParentId =
    (typeof meta?.parent_run_id === "string" && isValidAgyRunId(meta.parent_run_id) ? meta.parent_run_id : null) ||
    (typeof summary?.parent_run_id === "string" && isValidAgyRunId(summary.parent_run_id) ? summary.parent_run_id : null);
  const explicitParentId = rawParentId && rawParentId !== resolvedRunId ? rawParentId : null;
  const explicitStage =
    (typeof meta?.stage === "string" && meta.stage.trim() ? meta.stage.trim() : null) ||
    (typeof summary?.stage === "string" && summary.stage.trim() ? summary.stage.trim() : null);

  let explicitChildFlag: boolean | null = null;
  if (explicitParentId || meta?.is_child_stage === true || summary?.is_child_stage === true) {
    explicitChildFlag = true;
  } else if (meta?.is_child_stage === false || summary?.is_child_stage === false) {
    explicitChildFlag = false;
  }

  const metaActiveChildRunId =
    typeof meta?.active_child_run_id === "string" && isValidAgyRunId(meta.active_child_run_id)
      ? meta.active_child_run_id
      : null;
  const childRunIds = new Set<string>();
  collectValidRunIdsFromUnknown(meta?.child_run_ids, childRunIds, resolvedRunId);
  collectValidRunIdsFromUnknown(summary?.child_run_ids, childRunIds, resolvedRunId);
  const verifRounds = (summary?.verification as { rounds?: unknown } | undefined)?.rounds;
  collectValidRunIdsFromUnknown(verifRounds, childRunIds, resolvedRunId);
  if (metaActiveChildRunId && metaActiveChildRunId !== resolvedRunId) {
    childRunIds.add(metaActiveChildRunId);
  }

  const hasParentChildTrackingSchema = Boolean(
    (meta && (Array.isArray(meta.child_run_ids) || Object.prototype.hasOwnProperty.call(meta, "active_child_run_id"))) ||
      (summary &&
        (Array.isArray(summary.child_run_ids) ||
          (summary.verification !== null && typeof summary.verification === "object"))),
  );

  const metaStatus = typeof meta?.status === "string" ? meta.status.trim() : "";
  const metaFinishedAt =
    typeof meta?.finished_at === "string" && meta.finished_at.trim() ? meta.finished_at.trim() : null;
  const summaryFinishedAt =
    typeof summary?.finished_at === "string" && summary.finished_at.trim() ? summary.finished_at.trim() : null;
  const isTerminal =
    Boolean(summary) || Boolean(metaFinishedAt) || TERMINAL_AGY_STATUSES.has(metaStatus.toLowerCase());

  const startedRaw =
    (typeof meta?.started_at === "string" && meta.started_at) ||
    (typeof summary?.started_at === "string" && summary.started_at) ||
    null;
  const startedMs = startedRaw ? Date.parse(startedRaw) : NaN;

  const finishedRaw = summaryFinishedAt || metaFinishedAt;
  const parsedFinishedMs = finishedRaw ? Date.parse(finishedRaw) : NaN;
  const finishedMs = Number.isFinite(parsedFinishedMs)
    ? parsedFinishedMs
    : isTerminal && summaryStatMtimeMs !== null
      ? summaryStatMtimeMs
      : NaN;

  const cwd =
    (typeof summary?.cwd === "string" && summary.cwd) ||
    (typeof meta?.cwd === "string" && meta.cwd) ||
    null;
  const originCwd =
    (typeof summary?.origin_cwd === "string" && summary.origin_cwd) ||
    (typeof meta?.origin_cwd === "string" && meta.origin_cwd) ||
    null;

  return {
    runId: resolvedRunId,
    explicitParentId,
    explicitChildFlag,
    explicitStage,
    hasParentChildTrackingSchema,
    childRunIds,
    isTerminal,
    startedMs,
    finishedMs,
    cwd,
    originCwd,
  };
}

function readRunLinkMetadata(runId: string, dirPath: string): RunLinkMetadata | null {
  const meta = readJsonFileSafe(path.join(dirPath, "run_meta.json"));
  const summaryPath = path.join(dirPath, "summary.json");
  const summaryStat = statRegularFileSafe(summaryPath);
  const summary = readJsonFileSafe(summaryPath);
  if (!meta && !summary && !statRegularFileSafe(path.join(dirPath, "progress.jsonl"))) {
    return null;
  }
  return buildRunLinkMetadata(runId, meta, summary, summaryStat?.mtimeMs ?? null);
}

function matchesParentPrefixForLegacyChild(parentRunId: string, prefix: string): boolean {
  if (prefix === parentRunId) return true;
  // `_unique_child_run_id` truncates long base IDs (> ~67 chars) before appending `-${suffix}-${hex4}`.
  return parentRunId.length > 60 && prefix.length >= 60 && parentRunId.startsWith(prefix);
}

/**
 * Single authoritative gate deciding whether `child` is a genuine child stage of `parent`.
 *
 * Precedence:
 * 1. Explicit standalone metadata (`is_child_stage: false` without `parent_run_id`) NEVER attaches.
 * 2. Explicit child `parent_run_id` mismatch NEVER attaches; a child stage NEVER parents another stage.
 * 3. Explicit metadata link on EITHER side (`child.parent_run_id === parent.runId` OR
 *    `parent.child_run_ids` / `active_child_run_id` / `verification.rounds` lists `child.runId`)
 *    is authoritative — even across collision suffixes, truncated prefixes, or out-of-order writes.
 * 4. Legacy/missing-metadata fallback applies ONLY when neither side contradicts it with modern
 *    tracking metadata AND `child`'s lifespan is causally contained within `parent`'s lifespan
 *    (a finished older run NEVER adopts a still-alive or later-started legacy run by filename).
 */
function validateParentChildRelation(
  parent: RunLinkMetadata,
  child: RunLinkMetadata,
  opts?: { childAlive?: boolean },
): { authoritative: boolean; stage: string } | null {
  if (!parent.runId || !child.runId || parent.runId === child.runId) {
    return null;
  }
  if (child.explicitChildFlag === false) {
    return null;
  }
  if (child.explicitParentId && child.explicitParentId !== parent.runId) {
    return null;
  }
  if (parent.explicitChildFlag === true) {
    return null;
  }

  const suffixMatch = CHILD_STAGE_SUFFIX_RE.exec(child.runId);
  const suffixStage = suffixMatch ? suffixMatch[2].toLowerCase() : null;

  if (child.explicitParentId === parent.runId || parent.childRunIds.has(child.runId)) {
    return {
      authoritative: true,
      stage: child.explicitStage || suffixStage || "stage",
    };
  }

  // Legacy fallback: require structural stage suffix + matching parent prefix
  if (!suffixMatch || !matchesParentPrefixForLegacyChild(parent.runId, suffixMatch[1])) {
    return null;
  }

  // Modern parents always register children in `child_run_ids` / `active_child_run_id` before launch.
  // If a modern parent omits this run and the child did not explicitly declare `is_child_stage: true`,
  // never guess a parent/child link from the filename.
  if (parent.hasParentChildTrackingSchema && child.explicitChildFlag !== true) {
    return null;
  }

  if (parent.cwd && child.cwd && !sameDir(parent.cwd, child.cwd)) {
    return null;
  }
  if (parent.originCwd && child.originCwd && !sameDir(parent.originCwd, child.originCwd)) {
    return null;
  }

  if (
    Number.isFinite(parent.startedMs) &&
    Number.isFinite(child.startedMs) &&
    parent.startedMs > child.startedMs + AGY_CAUSAL_TIME_TOLERANCE_MS
  ) {
    return null;
  }

  const childIsAlive = opts?.childAlive ?? !child.isTerminal;
  if (parent.isTerminal) {
    // A finished older run must never swallow an active or later-started/later-finished run by filename.
    if (childIsAlive) {
      return null;
    }
    if (!Number.isFinite(parent.finishedMs) || !Number.isFinite(child.startedMs)) {
      return null;
    }
    if (child.startedMs > parent.finishedMs + AGY_CAUSAL_TIME_TOLERANCE_MS) {
      return null;
    }
    if (
      Number.isFinite(child.finishedMs) &&
      child.finishedMs > parent.finishedMs + AGY_CAUSAL_TIME_TOLERANCE_MS
    ) {
      return null;
    }
  }

  return {
    authoritative: false,
    stage: child.explicitStage || suffixStage || "stage",
  };
}

function inferStructuralParentStage(
  childLinkMeta: RunLinkMetadata,
  childAlive: boolean,
  runsDir?: string,
): { parentRunId: string; stage: string } | null {
  if (!runsDir || childLinkMeta.explicitChildFlag === false) return null;

  const candidateParentIds = new Set<string>();
  const m = CHILD_STAGE_SUFFIX_RE.exec(childLinkMeta.runId);
  if (m && m[1] && m[1] !== childLinkMeta.runId && isValidAgyRunId(m[1])) {
    candidateParentIds.add(m[1]);
    if (m[1].length >= 60) {
      try {
        for (const ent of fs.readdirSync(runsDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
          if (ent.name !== childLinkMeta.runId && ent.name.startsWith(m[1]) && isValidAgyRunId(ent.name)) {
            candidateParentIds.add(ent.name);
          }
        }
      } catch {
        // ignore unreadable runsDir
      }
    }
  }

  for (const candidateParent of candidateParentIds) {
    const parentDir = resolveSafeAgyRunDir(candidateParent, runsDir);
    if (!parentDir || !hasMaterializedRunArtifacts(parentDir)) continue;
    const parentLinkMeta = readRunLinkMetadata(candidateParent, parentDir);
    if (!parentLinkMeta) continue;
    const rel = validateParentChildRelation(parentLinkMeta, childLinkMeta, { childAlive });
    if (rel) {
      return { parentRunId: parentLinkMeta.runId, stage: rel.stage };
    }
  }

  return null;
}

function inspectRunDirectory(
  runId: string,
  dirPath: string,
  opts: {
    nowMs: number;
    runsDir?: string;
    heartbeatStallMs: number;
    idleStallMs: number;
    tailBytes: number;
    maxEntries: number;
    checkPid: (pid: number) => boolean;
  },
): InspectedRunRecord | null {
  const metaPath = path.join(dirPath, "run_meta.json");
  const summaryPath = path.join(dirPath, "summary.json");
  const metaStat = statRegularFileSafe(metaPath);
  const summaryStat = statRegularFileSafe(summaryPath);
  const meta = readJsonFileSafe(metaPath);
  const summary = readJsonFileSafe(summaryPath);
  const prelimMetaStatus = typeof meta?.status === "string" ? meta.status.trim() : "";
  const prelimMetaFinishedAt =
    typeof meta?.finished_at === "string" && meta.finished_at.trim() ? meta.finished_at.trim() : null;
  const prelimIsTerminal =
    Boolean(summary) ||
    Boolean(prelimMetaFinishedAt) ||
    TERMINAL_AGY_STATUSES.has(prelimMetaStatus.toLowerCase());
  const expectedRunId =
    typeof meta?.run_id === "string" && meta.run_id.trim() ? meta.run_id.trim() : runId;
  const prelimMetaAttempt =
    typeof meta?.attempt === "number" && Number.isFinite(meta.attempt) && meta.attempt >= 1
      ? Math.floor(meta.attempt)
      : 1;
  const prog = parseProgressTail(
    path.join(dirPath, "progress.jsonl"),
    opts.tailBytes,
    opts.maxEntries,
    !prelimIsTerminal,
    expectedRunId,
    prelimMetaAttempt,
  );

  if (!meta && !summary && prog.fileMtimeMs === null) {
    return null;
  }

  const metaUnreadable = Boolean(metaStat && !meta);
  const summaryUnreadable = Boolean(summaryStat && !summary);

  let dirMtimeMs = opts.nowMs;
  try {
    dirMtimeMs = fs.statSync(dirPath).mtimeMs;
  } catch {
    // ignore
  }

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
      if (metaUnreadable || summaryUnreadable) {
        status = "unknown";
        healthState = "unknown";
        errorMessage = summaryUnreadable
          ? "summary.json 无法读取或格式损坏，任务最终状态未知"
          : "run_meta.json 无法读取或格式损坏，无法确认关联进程状态";
      } else {
        status = "dead";
        healthState = "dead";
        const ageLabel = formatDurationMinutes(Math.floor(progressAgeMs / 1000));
        stallReason = `关联进程已退出且未生成 summary.json（最后进度在 ${ageLabel}前）`;
      }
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
    prog.rootInitModel ||
    (typeof summary?.model === "string" && summary.model) ||
    requestedModel ||
    null;

  const explicitConvStateRaw =
    typeof summary?.conversation_state === "string" && summary.conversation_state.trim()
      ? summary.conversation_state.trim()
      : !summary && typeof meta?.conversation_state === "string" && meta.conversation_state.trim()
        ? meta.conversation_state.trim()
        : "";
  const metaAttempt =
    typeof meta?.attempt === "number" && Number.isFinite(meta.attempt) && meta.attempt >= 1
      ? Math.floor(meta.attempt)
      : 1;
  const effectiveInitAttempt =
    prog.rootInitAttempt > 0 ? prog.rootInitAttempt : prog.hasRootInit ? 1 : 0;
  const retryInvalidatedProgInit =
    !summary && explicitConvStateRaw === "initializing" && metaAttempt > effectiveInitAttempt;
  const hasCurrentRootInit = prog.hasRootInit && !retryInvalidatedProgInit;
  const currentProgConvId = retryInvalidatedProgInit ? null : prog.rootConversationId;

  const rawDiagText = [
    summary?.error,
    summary?.detail,
    meta?.error,
    meta?.detail,
    errorMessage,
  ]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .join("\n");
  const isConvNotFound =
    explicitConvStateRaw === "not_found" ||
    status.toLowerCase() === "conversation_not_found" ||
    (!hasCurrentRootInit &&
      !summary?.client_selected_model &&
      CONVERSATION_NOT_FOUND_RE.test(rawDiagText));

  let conversationId: string | null = null;
  let conversationState: AgyConversationState;
  if (explicitConvStateRaw === "not_applicable") {
    conversationState = "not_applicable";
  } else if (isConvNotFound) {
    conversationId = null;
    conversationState = "not_found";
  } else if (explicitConvStateRaw === "missing") {
    conversationId = null;
    conversationState = "missing";
  } else {
    const summaryHasConvField =
      Boolean(summary) && Object.prototype.hasOwnProperty.call(summary, "conversation_id");
    const metaConv =
      typeof meta?.conversation_id === "string" && meta.conversation_id.trim()
        ? meta.conversation_id.trim()
        : null;
    const progSupersedesMetaAttempt =
      prog.highestRootAttempt > metaAttempt ||
      (metaConv !== null && !prog.hasRootInit && prog.invalidatedConversationIds.has(metaConv));
    const candidateConv = summaryHasConvField
      ? typeof summary?.conversation_id === "string" && summary.conversation_id.trim()
        ? summary.conversation_id.trim()
        : null
      : progSupersedesMetaAttempt
        ? currentProgConvId || null
        : metaConv || currentProgConvId || null;
    if (candidateConv) {
      conversationId = candidateConv;
      conversationState = "ready";
    } else if (alive) {
      conversationState = "initializing";
    } else if (summary?.command && !hasCurrentRootInit) {
      conversationState = "not_applicable";
    } else {
      conversationState = "missing";
    }
  }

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

  const linkMeta = buildRunLinkMetadata(runId, meta, summary, summaryStat?.mtimeMs ?? null);
  const resolvedRunId = linkMeta.runId;
  let parentRunId: string | null = linkMeta.explicitParentId;
  let stage: string | null = linkMeta.explicitStage;
  let isChildStage = linkMeta.explicitChildFlag === true;

  if (linkMeta.explicitChildFlag !== false && !parentRunId) {
    const inferred = inferStructuralParentStage(linkMeta, alive, opts.runsDir);
    if (inferred) {
      parentRunId = inferred.parentRunId;
      stage = stage || inferred.stage;
      isChildStage = true;
    }
  }

  const metaActiveChildRunId =
    typeof meta?.active_child_run_id === "string" && isValidAgyRunId(meta.active_child_run_id)
      ? meta.active_child_run_id
      : null;
  const metaActiveStage =
    typeof meta?.active_stage === "string" && meta.active_stage.trim() ? meta.active_stage.trim() : null;

  const activeActivity = alive
    ? formatActiveActivity(prog.latestHeartbeat) ||
      (conversationState === "initializing" && healthState === "running" && !errorMessage
        ? "正在初始化委派会话…"
        : null)
    : null;

  const agyStatus: AgyRunStatus = {
    runId: resolvedRunId,
    alive,
    status,
    model,
    requestedModel,
    conversationId,
    conversationState,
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
    activeActivity,
    changesSummary,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(finishedReason ? { finishedReason } : {}),
    healthState,
    ...(stallReason ? { stallReason } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    ...(isChildStage ? { isChildStage: true } : {}),
    ...(stage ? { stage } : {}),
  };

  return {
    status: agyStatus,
    entries: prog.entries,
    isTerminal,
    pidAlive,
    startedMs,
    effectiveLastActivityMs,
    childRunIds: [...linkMeta.childRunIds],
    metaActiveChildRunId,
    metaActiveStage,
    linkMeta,
  };
}

function discoverChildRunIdsForRoot(
  rootLinkMeta: RunLinkMetadata,
  runsDir: string,
  seededIds: readonly string[],
): string[] {
  const rootRunId = rootLinkMeta.runId;
  const found = new Set<string>();
  const seedSet = new Set<string>([
    ...rootLinkMeta.childRunIds,
    ...seededIds.filter((id) => isValidAgyRunId(id) && id !== rootRunId),
  ]);

  for (const cid of seedSet) {
    const cDir = resolveSafeAgyRunDir(cid, runsDir);
    if (!cDir) continue;
    const cMeta = readRunLinkMetadata(cid, cDir);
    if (!cMeta) {
      // Keep out-of-order registered child whose artifacts have not appeared yet
      found.add(cid);
      continue;
    }
    if (cMeta.explicitChildFlag === false) continue;
    if (cMeta.explicitParentId && cMeta.explicitParentId !== rootRunId) continue;
    found.add(cid);
  }

  try {
    const exactPrefix = `${rootRunId}-`;
    const truncatedPrefix = rootRunId.length > 60 ? rootRunId.slice(0, 60) : null;
    let incompleteChecked = 0;
    for (const ent of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      if (ent.name === rootRunId || found.has(ent.name) || !isValidAgyRunId(ent.name)) continue;
      const cDir = resolveSafeAgyRunDir(ent.name, runsDir);
      if (!cDir) continue;

      const matchesPrefix =
        ent.name.startsWith(exactPrefix) ||
        Boolean(truncatedPrefix && ent.name.startsWith(truncatedPrefix));
      let shouldInspect = matchesPrefix;
      if (!shouldInspect && incompleteChecked < MAX_INCOMPLETE_SCAN) {
        const hasSummary = Boolean(statRegularFileSafe(path.join(cDir, "summary.json")));
        if (!hasSummary && statRegularFileSafe(path.join(cDir, "run_meta.json"))) {
          shouldInspect = true;
          incompleteChecked += 1;
        }
      }
      if (!shouldInspect) continue;

      const cMeta = readRunLinkMetadata(ent.name, cDir);
      if (!cMeta) continue;
      if (validateParentChildRelation(rootLinkMeta, cMeta)) {
        found.add(ent.name);
      }
    }
  } catch {
    // ignore unreadable directory listing
  }
  return [...found];
}

function rollupRootWithChildStages(
  root: InspectedRunRecord,
  children: readonly InspectedRunRecord[],
  opts: { nowMs: number; heartbeatStallMs: number; maxEntries: number },
): { status: AgyRunStatus; entries: AgyProgressEntry[] } {
  if (root.status.isChildStage) {
    return { status: root.status, entries: root.entries };
  }
  if (children.length === 0) {
    if (
      !root.isTerminal &&
      root.status.alive &&
      (root.metaActiveStage || root.metaActiveChildRunId)
    ) {
      return {
        status: {
          ...root.status,
          ...(root.metaActiveStage ? { activeStage: root.metaActiveStage } : {}),
          ...(root.metaActiveChildRunId ? { activeChildRunId: root.metaActiveChildRunId } : {}),
        },
        entries: root.entries,
      };
    }
    return { status: root.status, entries: root.entries };
  }

  const orderedChildren = [...children].sort((a, b) => {
    const am = Number.isFinite(a.startedMs) ? a.startedMs : 0;
    const bm = Number.isFinite(b.startedMs) ? b.startedMs : 0;
    if (am !== bm) return am - bm;
    return a.status.runId.localeCompare(b.status.runId);
  });

  const anyToolSteps =
    root.status.toolSteps !== null || orderedChildren.some((c) => c.status.toolSteps !== null);
  const cumulativeToolSteps = anyToolSteps
    ? (root.status.toolSteps ?? 0) +
      orderedChildren.reduce((sum, c) => sum + (c.status.toolSteps ?? 0), 0)
    : null;

  const cappedCount = Math.max(1, Math.min(15, Math.floor(opts.maxEntries)));
  const mergedEntries: AgyProgressEntry[] = [
    ...root.entries,
    ...orderedChildren.flatMap((c) => {
      const stageTag = c.status.stage || "stage";
      return c.entries.map((e) => ({
        ...e,
        summary: sanitizeSingleLine(`[${stageTag}] ${e.summary}`, MAX_PROGRESS_SUMMARY_CHARS),
      }));
    }),
  ].slice(-cappedCount);

  const aliveChildren = orderedChildren.filter((c) => c.status.alive);
  const aliveChild =
    (root.metaActiveChildRunId
      ? aliveChildren.find((c) => c.status.runId === root.metaActiveChildRunId)
      : null) ??
    (aliveChildren.length > 0 ? aliveChildren[aliveChildren.length - 1] : null);

  // If the root run is terminal AND no verified child stage is still alive, preserve
  // the terminal root verdict with cumulative tool steps and merged progress entries.
  // If an explicitly linked child stage is still alive (out-of-order completion),
  // keep rolling up the live child so the chat does not emit a false "ended (ok)" stall.
  if (root.isTerminal && !aliveChild) {
    return {
      status: {
        ...root.status,
        ...(cumulativeToolSteps !== null ? { toolSteps: cumulativeToolSteps } : {}),
      },
      entries: mergedEntries,
    };
  }

  const latestChild = [...orderedChildren].sort((a, b) => {
    const aRef = Math.max(
      Number.isFinite(a.effectiveLastActivityMs) ? a.effectiveLastActivityMs : 0,
      Date.parse(a.status.updatedAt || "") || 0,
    );
    const bRef = Math.max(
      Number.isFinite(b.effectiveLastActivityMs) ? b.effectiveLastActivityMs : 0,
      Date.parse(b.status.updatedAt || "") || 0,
    );
    if (aRef !== bRef) return aRef - bRef;
    const am = Number.isFinite(a.startedMs) ? a.startedMs : 0;
    const bm = Number.isFinite(b.startedMs) ? b.startedMs : 0;
    if (am !== bm) return am - bm;
    return a.status.runId.localeCompare(b.status.runId);
  })[orderedChildren.length - 1];
  const freshestActivityMs = Math.max(
    Number.isFinite(root.effectiveLastActivityMs) ? root.effectiveLastActivityMs : 0,
    ...orderedChildren.map((c) => (Number.isFinite(c.effectiveLastActivityMs) ? c.effectiveLastActivityMs : 0)),
  );
  const freshestUpdatedMs = Math.max(
    Date.parse(root.status.updatedAt || "") || 0,
    ...orderedChildren.map((c) => Date.parse(c.status.updatedAt || c.status.lastActivityAt || "") || 0),
  );
  const nextLastActivityAt =
    freshestActivityMs > 0 ? new Date(freshestActivityMs).toISOString() : root.status.lastActivityAt;
  const nextLastActivitySecondsAgo =
    freshestActivityMs > 0 ? Math.max(0, Math.floor((opts.nowMs - freshestActivityMs) / 1000)) : root.status.lastActivitySecondsAgo;
  const nextUpdatedAt =
    freshestUpdatedMs > 0 ? new Date(freshestUpdatedMs).toISOString() : root.status.updatedAt;
  const nextElapsedSeconds = Number.isFinite(root.startedMs)
    ? Math.max(0, Math.round((opts.nowMs - root.startedMs) / 1000))
    : root.status.elapsedSeconds;

  const { stallReason: _dropRootStall, errorMessage: _dropRootErr, ...cleanRootBase } = root.status;

  if (aliveChild) {
    const childStage =
      aliveChild.status.stage ||
      root.metaActiveStage ||
      CHILD_STAGE_SUFFIX_RE.exec(aliveChild.status.runId)?.[2]?.toLowerCase() ||
      "verify";
    const childHealth = aliveChild.status.healthState ?? "running";
    const nextHealthState: AgyRunHealthState = childHealth === "stalled" ? "stalled" : "running";
    const nextStatus = nextHealthState === "stalled" ? "stalled" : "running";
    const nextStallReason =
      nextHealthState === "stalled"
        ? `[${childStage}] ${aliveChild.status.stallReason || "子阶段长时间无新进度"}`
        : undefined;
    const nextActiveActivity = aliveChild.status.activeActivity
      ? sanitizeSingleLine(`[${childStage}] ${aliveChild.status.activeActivity}`, 80)
      : `[${childStage}] 运行中`;
    const nextLastLine = aliveChild.status.lastLine
      ? sanitizeSingleLine(`[${childStage}] ${aliveChild.status.lastLine}`, 180)
      : root.status.lastLine;

    return {
      status: {
        ...cleanRootBase,
        alive: true,
        status: nextStatus,
        healthState: nextHealthState,
        updatedAt: nextUpdatedAt,
        lastActivityAt: nextLastActivityAt,
        lastActivitySecondsAgo: nextLastActivitySecondsAgo,
        elapsedSeconds: nextElapsedSeconds,
        toolSteps: cumulativeToolSteps,
        activeActivity: nextActiveActivity,
        lastLine: nextLastLine,
        activeStage: childStage,
        activeChildRunId: aliveChild.status.runId,
        ...(nextStallReason ? { stallReason: nextStallReason } : {}),
      },
      entries: mergedEntries,
    };
  }

  if (!aliveChild && root.status.healthState === "unknown" && !root.status.alive) {
    const stageLabelUnknown =
      root.metaActiveStage ||
      latestChild.status.stage ||
      CHILD_STAGE_SUFFIX_RE.exec(latestChild.status.runId)?.[2]?.toLowerCase() ||
      "verify";
    const unknownLastLine = latestChild.status.lastLine
      ? sanitizeSingleLine(`[${stageLabelUnknown}] ${latestChild.status.lastLine}`, 180)
      : root.status.lastLine;
    return {
      status: {
        ...cleanRootBase,
        alive: false,
        status: "unknown",
        healthState: "unknown",
        updatedAt: nextUpdatedAt,
        lastActivityAt: nextLastActivityAt,
        lastActivitySecondsAgo: nextLastActivitySecondsAgo,
        elapsedSeconds: nextElapsedSeconds,
        toolSteps: cumulativeToolSteps,
        activeActivity: null,
        lastLine: unknownLastLine,
        errorMessage:
          root.status.errorMessage || "关联父任务元数据无法读取或格式损坏，任务最终状态未知",
      },
      entries: mergedEntries,
    };
  }

  // All existing child stages have finished, while the parent root run has NOT written summary.json yet
  const latestRefMs = Math.max(freshestActivityMs, freshestUpdatedMs);
  const sinceChildEndMs = latestRefMs > 0 ? Math.max(0, opts.nowMs - latestRefMs) : Infinity;
  const handoffAlive = root.pidAlive || sinceChildEndMs < AGY_DEAD_PROGRESS_GRACE_MS;
  const stageLabel =
    root.metaActiveStage ||
    latestChild.status.stage ||
    CHILD_STAGE_SUFFIX_RE.exec(latestChild.status.runId)?.[2]?.toLowerCase() ||
    "verify";
  const handoffLastLine = latestChild.status.lastLine
    ? sanitizeSingleLine(`[${stageLabel}] ${latestChild.status.lastLine}`, 180)
    : root.status.lastLine;

  if (!handoffAlive) {
    const ageLabel = Number.isFinite(sinceChildEndMs)
      ? formatDurationMinutes(Math.floor(sinceChildEndMs / 1000))
      : "数分钟";
    return {
      status: {
        ...cleanRootBase,
        alive: false,
        status: "dead",
        healthState: "dead",
        updatedAt: nextUpdatedAt,
        lastActivityAt: nextLastActivityAt,
        lastActivitySecondsAgo: nextLastActivitySecondsAgo,
        elapsedSeconds: nextElapsedSeconds,
        toolSteps: cumulativeToolSteps,
        activeActivity: null,
        lastLine: handoffLastLine,
        stallReason: `子阶段（${latestChild.status.runId}）结束后父进程已退出且未生成 summary.json（最后进度在 ${ageLabel}前）`,
      },
      entries: mergedEntries,
    };
  }

  if (sinceChildEndMs >= opts.heartbeatStallMs) {
    const stallAgeLabel = formatDurationMinutes(Math.floor(sinceChildEndMs / 1000));
    return {
      status: {
        ...cleanRootBase,
        alive: true,
        status: "stalled",
        healthState: "stalled",
        updatedAt: nextUpdatedAt,
        lastActivityAt: nextLastActivityAt,
        lastActivitySecondsAgo: nextLastActivitySecondsAgo,
        elapsedSeconds: nextElapsedSeconds,
        toolSteps: cumulativeToolSteps,
        activeActivity: null,
        lastLine: handoffLastLine,
        activeStage: stageLabel,
        stallReason: `子阶段（${latestChild.status.runId}）结束后已连续 ${stallAgeLabel} 未进入下一阶段或写入最终结果`,
      },
      entries: mergedEntries,
    };
  }

  return {
    status: {
      ...cleanRootBase,
      alive: true,
      status: "running",
      healthState: "running",
      updatedAt: nextUpdatedAt,
      lastActivityAt: nextLastActivityAt,
      lastActivitySecondsAgo: nextLastActivitySecondsAgo,
      elapsedSeconds: nextElapsedSeconds,
      toolSteps: cumulativeToolSteps,
      activeActivity: `[${stageLabel}] 阶段切换中`,
      lastLine: handoffLastLine,
      activeStage: stageLabel,
      ...(root.metaActiveChildRunId ? { activeChildRunId: root.metaActiveChildRunId } : {}),
    },
    entries: mergedEntries,
  };
}

function inspectAndRollupById(
  runId: string,
  safeDir: string,
  runsDir: string,
  opts: {
    nowMs: number;
    heartbeatStallMs: number;
    idleStallMs: number;
    tailBytes: number;
    maxEntries: number;
    checkPid: (pid: number) => boolean;
  },
): { status: AgyRunStatus; entries: AgyProgressEntry[] } | null {
  const inspected = inspectRunDirectory(runId, safeDir, { ...opts, runsDir });
  if (!inspected) return null;
  if (inspected.status.isChildStage) {
    return { status: inspected.status, entries: inspected.entries };
  }
  const childIds = discoverChildRunIdsForRoot(inspected.linkMeta, runsDir, inspected.childRunIds);
  if (childIds.length === 0) {
    return rollupRootWithChildStages(inspected, [], opts);
  }
  const childRecords: InspectedRunRecord[] = [];
  for (const cid of childIds) {
    const cDir = resolveSafeAgyRunDir(cid, runsDir);
    if (!cDir || !fs.existsSync(cDir)) continue;
    const cRec = inspectRunDirectory(cid, cDir, { ...opts, runsDir });
    if (!cRec) continue;
    const rel = validateParentChildRelation(inspected.linkMeta, cRec.linkMeta, {
      childAlive: cRec.status.alive,
    });
    if (!rel) continue;
    if (!cRec.status.stage && rel.stage) {
      cRec.status = {
        ...cRec.status,
        parentRunId: inspected.status.runId,
        isChildStage: true,
        stage: rel.stage,
      };
    }
    childRecords.push(cRec);
  }
  return rollupRootWithChildStages(inspected, childRecords, opts);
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

  const inspected = inspectAndRollupById(runId, safeDir, runsDir, {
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

  const inspected = inspectAndRollupById(runId, safeDir, runsDir, {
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
    conversationId: s.conversationId ?? null,
    ...(s.conversationState ? { conversationState: s.conversationState } : {}),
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
    ...(s.parentRunId ? { parentRunId: s.parentRunId } : {}),
    ...(s.isChildStage ? { isChildStage: true } : {}),
    ...(s.stage ? { stage: s.stage } : {}),
    ...(s.activeStage ? { activeStage: s.activeStage } : {}),
    ...(s.activeChildRunId ? { activeChildRunId: s.activeChildRunId } : {}),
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

    const resolvedBase = path.resolve(runsDir);
    let realBase: string;
    try {
      realBase = fs.realpathSync(resolvedBase);
    } catch {
      realBase = resolvedBase;
    }

    const dirIndex =
      useDefaultCache && agyDirIndexCache && agyDirIndexCache.dir === runsDir && agyDirIndexCache.realBase === realBase
        ? agyDirIndexCache
        : useDefaultCache
          ? (agyDirIndexCache = { dir: runsDir, realBase, entries: new Map() })
          : null;
    const inspectCache =
      useDefaultCache && agyCompletedInspectCache && agyCompletedInspectCache.dir === runsDir
        ? agyCompletedInspectCache
        : useDefaultCache
          ? (agyCompletedInspectCache = { dir: runsDir, entries: new Map() })
          : null;

    const dirEntries = fs.readdirSync(runsDir, { withFileTypes: true });
    const seenDirNames = new Set<string>();
    const candidateMap = new Map<
      string,
      {
        name: string;
        dirPath: string;
        effectiveMtimeMs: number;
        selectionMtimeMs: number;
        hasSummary: boolean;
        inspectSig: string;
      }
    >();

    for (const ent of dirEntries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      if (!isValidAgyRunId(ent.name)) continue;
      seenDirNames.add(ent.name);

      const cachedEntry = dirIndex?.entries.get(ent.name);
      if (
        cachedEntry &&
        cachedEntry.hasSummary &&
        nowMs >= cachedEntry.effectiveMtimeMs &&
        nowMs - cachedEntry.effectiveMtimeMs > AGY_RECENT_WINDOW_MS &&
        nowMs >= cachedEntry.verifiedAtMs &&
        nowMs - cachedEntry.verifiedAtMs < AGY_OLD_COMPLETED_REVERIFY_MS
      ) {
        candidateMap.set(ent.name, {
          name: ent.name,
          dirPath: cachedEntry.dirPath,
          effectiveMtimeMs: cachedEntry.effectiveMtimeMs,
          selectionMtimeMs: cachedEntry.effectiveMtimeMs,
          hasSummary: true,
          inspectSig: `${cachedEntry.metaMtimeMs}:${cachedEntry.summaryMtimeMs}:${cachedEntry.progMtimeMs}:${cachedEntry.progSize}`,
        });
        continue;
      }

      let dirPath: string | null = null;
      let dirStat: fs.Stats | null = null;
      if (cachedEntry) {
        try {
          const lst = fs.lstatSync(cachedEntry.dirPath);
          if (!lst.isSymbolicLink() && lst.isDirectory()) {
            dirPath = cachedEntry.dirPath;
            dirStat = lst;
          }
        } catch {
          dirPath = null;
        }
      }
      if (!dirPath) {
        dirPath = resolveSafeAgyRunDirWithRealBase(ent.name, resolvedBase, realBase);
      }
      if (!dirPath) continue;
      try {
        if (!dirStat) {
          dirStat = fs.statSync(dirPath);
        }
        const progStat = statRegularFileSafe(path.join(dirPath, "progress.jsonl"));
        const metaStat = statRegularFileSafe(path.join(dirPath, "run_meta.json"));
        const summaryStat = statRegularFileSafe(path.join(dirPath, "summary.json"));
        if (!summaryStat && !metaStat && !progStat) {
          dirIndex?.entries.delete(ent.name);
          continue;
        }
        const metaMtimeMs = metaStat?.mtimeMs ?? 0;
        const summaryMtimeMs = summaryStat?.mtimeMs ?? 0;
        const progMtimeMs = progStat?.mtimeMs ?? 0;
        const progSize = progStat?.size ?? 0;
        const effectiveMtimeMs = Math.max(
          dirStat.mtimeMs,
          progMtimeMs,
          metaMtimeMs,
          summaryMtimeMs,
        );
        const hasSummary = Boolean(summaryStat);
        if (dirIndex) {
          dirIndex.entries.set(ent.name, {
            dirPath,
            dirMtimeMs: dirStat.mtimeMs,
            effectiveMtimeMs,
            hasSummary,
            verifiedAtMs: nowMs,
            metaMtimeMs,
            summaryMtimeMs,
            progMtimeMs,
            progSize,
          });
        }
        candidateMap.set(ent.name, {
          name: ent.name,
          dirPath,
          effectiveMtimeMs,
          selectionMtimeMs: effectiveMtimeMs,
          hasSummary,
          inspectSig: `${metaMtimeMs}:${summaryMtimeMs}:${progMtimeMs}:${progSize}`,
        });
      } catch {
        // skip unreadable run dir
      }
    }

    if (dirIndex) {
      for (const existingName of [...dirIndex.entries.keys()]) {
        if (!seenDirNames.has(existingName)) {
          dirIndex.entries.delete(existingName);
          inspectCache?.entries.delete(existingName);
        }
      }
    }

    // Boost parent root candidates' selection score (never their own effectiveMtimeMs) with
    // recent structural child-stage mtime so long-running `--verify` root runs aren't evicted before rollup.
    for (const item of candidateMap.values()) {
      const m = CHILD_STAGE_SUFFIX_RE.exec(item.name);
      if (!m) continue;
      const parentEntry = candidateMap.get(m[1]);
      if (parentEntry && item.effectiveMtimeMs > parentEntry.selectionMtimeMs) {
        parentEntry.selectionMtimeMs = item.effectiveMtimeMs;
      }
    }

    const incompleteCandidates = [...candidateMap.values()].filter((c) => !c.hasSummary);
    const completedCandidates = [...candidateMap.values()].filter((c) => c.hasSummary);

    incompleteCandidates.sort((a, b) => b.selectionMtimeMs - a.selectionMtimeMs);
    completedCandidates.sort((a, b) => b.selectionMtimeMs - a.selectionMtimeMs);

    const selectedNames = new Set<string>();
    const toInspect: Array<{
      name: string;
      dirPath: string;
      effectiveMtimeMs: number;
      hasSummary: boolean;
      inspectSig: string;
    }> = [];
    const addCandidate = (c: {
      name: string;
      dirPath: string;
      effectiveMtimeMs: number;
      hasSummary: boolean;
      inspectSig: string;
    }) => {
      if (selectedNames.has(c.name)) return;
      selectedNames.add(c.name);
      toInspect.push(c);
    };
    for (const c of incompleteCandidates.slice(0, MAX_INCOMPLETE_SCAN)) addCandidate(c);
    for (const c of completedCandidates.slice(0, Math.max(1, maxRuns * 2))) addCandidate(c);

    // Ensure candidate parent/child directories are inspected together so metadata validation
    // sees both sides (association itself is still strictly gated by `validateParentChildRelation`).
    for (const c of [...toInspect]) {
      const m = CHILD_STAGE_SUFFIX_RE.exec(c.name);
      if (m && candidateMap.has(m[1])) {
        addCandidate(candidateMap.get(m[1])!);
      }
      const prefix = `${c.name}-`;
      for (const other of candidateMap.values()) {
        if (other.name.startsWith(prefix)) {
          const om = CHILD_STAGE_SUFFIX_RE.exec(other.name);
          if (om && om[1] === c.name) {
            addCandidate(other);
          }
        }
      }
    }

    const checkPid = opts.checkPid ?? defaultIsPidAlive;
    const heartbeatStallMs = opts.heartbeatStallMs ?? DEFAULT_AGY_HEARTBEAT_STALL_MS;
    const idleStallMs = opts.idleStallMs ?? DEFAULT_AGY_IDLE_STALL_MS;

    const inspectedById = new Map<string, { rec: InspectedRunRecord; effectiveMtimeMs: number }>();
    for (const item of toInspect) {
      const cachedInspect =
        inspectCache && item.hasSummary ? inspectCache.entries.get(item.name) : undefined;
      if (cachedInspect && cachedInspect.sig === item.inspectSig && !cachedInspect.rec.status.alive) {
        const lastActMs = Date.parse(cachedInspect.rec.status.lastActivityAt || "");
        const freshLastActSec = Number.isFinite(lastActMs)
          ? Math.max(0, Math.floor((nowMs - lastActMs) / 1000))
          : cachedInspect.rec.status.lastActivitySecondsAgo;
        const clonedRec: InspectedRunRecord = {
          ...cachedInspect.rec,
          status: {
            ...cachedInspect.rec.status,
            lastActivitySecondsAgo: freshLastActSec,
          },
        };
        inspectedById.set(clonedRec.status.runId, {
          rec: clonedRec,
          effectiveMtimeMs: item.effectiveMtimeMs,
        });
        continue;
      }
      const inspected = inspectRunDirectory(item.name, item.dirPath, {
        nowMs,
        runsDir,
        heartbeatStallMs,
        idleStallMs,
        tailBytes: AGY_TAIL_BYTES_SUMMARY,
        maxEntries: 1,
        checkPid,
      });
      if (!inspected) continue;
      if (inspectCache && item.hasSummary && !inspected.status.alive) {
        inspectCache.entries.set(item.name, { sig: item.inspectSig, rec: inspected });
        while (inspectCache.entries.size > 128) {
          const oldestKey = inspectCache.entries.keys().next().value;
          if (oldestKey === undefined) break;
          inspectCache.entries.delete(oldestKey);
        }
      }
      inspectedById.set(inspected.status.runId, {
        rec: inspected,
        effectiveMtimeMs: item.effectiveMtimeMs,
      });
    }

    // Load any explicit `parentRunId` or `childRunIds` referenced by inspected records
    for (const { rec } of [...inspectedById.values()]) {
      const pid = rec.status.parentRunId;
      if (pid && !inspectedById.has(pid)) {
        const pDir = resolveSafeAgyRunDir(pid, runsDir);
        if (pDir && fs.existsSync(pDir)) {
          const pRec = inspectRunDirectory(pid, pDir, {
            nowMs,
            runsDir,
            heartbeatStallMs,
            idleStallMs,
            tailBytes: AGY_TAIL_BYTES_SUMMARY,
            maxEntries: 1,
            checkPid,
          });
          if (pRec) {
            inspectedById.set(pRec.status.runId, { rec: pRec, effectiveMtimeMs: nowMs });
          }
        }
      }
      if (!rec.status.isChildStage) {
        for (const cid of rec.childRunIds) {
          if (inspectedById.has(cid)) continue;
          const cDir = resolveSafeAgyRunDir(cid, runsDir);
          if (cDir && fs.existsSync(cDir)) {
            const cRec = inspectRunDirectory(cid, cDir, {
              nowMs,
              runsDir,
              heartbeatStallMs,
              idleStallMs,
              tailBytes: AGY_TAIL_BYTES_SUMMARY,
              maxEntries: 1,
              checkPid,
            });
            if (cRec) {
              inspectedById.set(cRec.status.runId, { rec: cRec, effectiveMtimeMs: nowMs });
            }
          }
        }
      }
    }

    const childrenByParent = new Map<string, InspectedRunRecord[]>();
    const absorbedChildIds = new Set<string>();
    const attachChildToParent = (parentId: string, childRec: InspectedRunRecord, stageHint?: string) => {
      let list = childrenByParent.get(parentId);
      if (!list) {
        list = [];
        childrenByParent.set(parentId, list);
      }
      if (list.some((existing) => existing.status.runId === childRec.status.runId)) {
        absorbedChildIds.add(childRec.status.runId);
        return;
      }
      const normalizedRec =
        childRec.status.parentRunId === parentId && childRec.status.isChildStage
          ? childRec
          : {
              ...childRec,
              status: {
                ...childRec.status,
                parentRunId: parentId,
                isChildStage: true,
                ...(childRec.status.stage || stageHint ? { stage: childRec.status.stage || stageHint } : {}),
              },
            };
      list.push(normalizedRec);
      absorbedChildIds.add(childRec.status.runId);
    };

    for (const { rec } of inspectedById.values()) {
      if (rec.status.isChildStage && rec.status.parentRunId) {
        const parentEntry = inspectedById.get(rec.status.parentRunId);
        if (parentEntry) {
          const rel = validateParentChildRelation(parentEntry.rec.linkMeta, rec.linkMeta, {
            childAlive: rec.status.alive,
          });
          if (rel) {
            attachChildToParent(parentEntry.rec.status.runId, rec, rel.stage);
          }
        }
      }
    }

    // Also attach children authoritatively registered in a parent's `child_run_ids` / `active_child_run_id`
    // even if the child's own `run_meta.json` has not been written yet or is unreadable.
    for (const { rec: parentRec } of inspectedById.values()) {
      if (parentRec.status.isChildStage) continue;
      for (const cid of parentRec.childRunIds) {
        const childEntry = inspectedById.get(cid);
        if (!childEntry) continue;
        const rel = validateParentChildRelation(parentRec.linkMeta, childEntry.rec.linkMeta, {
          childAlive: childEntry.rec.status.alive,
        });
        if (rel) {
          attachChildToParent(parentRec.status.runId, childEntry.rec, rel.stage);
        }
      }
    }

    for (const { rec, effectiveMtimeMs } of inspectedById.values()) {
      // Verified child stages (`--verify` / `fix*`) are rolled up into their parent root run and
      // never exposed as standalone session candidates in `scanRecentAgyRuns`.
      if (absorbedChildIds.has(rec.status.runId)) {
        continue;
      }
      const childRecs = childrenByParent.get(rec.status.runId) ?? [];
      const rolled = rollupRootWithChildStages(rec, childRecs, {
        nowMs,
        heartbeatStallMs,
        maxEntries: 1,
      });
      const s = rolled.status;
      const updatedMs = Date.parse(s.updatedAt || s.startedAt || "") || effectiveMtimeMs;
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
  const trimmed = sessionUri.trim();
  const m = /^(?:ahp-session|copilotcli|copilot-chat|vscode-chat-session):\/+(?:[^/]+\/)*([A-Za-z0-9][A-Za-z0-9._-]{5,80})$/i.exec(
    trimmed,
  );
  return m ? m[1].toLowerCase() : null;
}

export function resolveSessionIdentityIds(
  sessionUri: string | null | undefined,
  agentHostDbPath?: string,
): string[] {
  const seen = new Set<string>();
  const primary = extractSessionOriginChatId(sessionUri);
  if (primary) seen.add(primary);
  if (typeof sessionUri === "string" && sessionUri.trim()) {
    const aliases = lookupSessionIdentityAliasesSync(
      sessionUri,
      agentHostDbPath !== undefined ? { dbPath: agentHostDbPath } : undefined,
    );
    for (const id of aliases) {
      if (id) seen.add(id.toLowerCase());
    }
  }
  return [...seen];
}

export function resolveBatchSessionIdentityIds(
  sessionUris: readonly string[],
  agentHostDbPath?: string,
): Map<string, string[]> {
  const batch = lookupBatchSessionIdentityAliasesSync(
    sessionUris,
    agentHostDbPath !== undefined ? { dbPath: agentHostDbPath } : undefined,
  );
  for (const sessionUri of sessionUris) {
    const seen = new Set<string>(batch.get(sessionUri) ?? []);
    const primary = extractSessionOriginChatId(sessionUri);
    if (primary) seen.add(primary);
    batch.set(sessionUri, [...seen]);
  }
  return batch;
}

export function extractOriginCwdChatId(originCwd: string | null | undefined): string | null {
  if (!originCwd || typeof originCwd !== "string") return null;
  const normalized = originCwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const m = /\/\.copilot\/(?:chats|session-state)\/([a-z0-9][a-z0-9._-]{5,80})(?:\/|$)/.exec(normalized);
  return m ? m[1] : null;
}

export function originCwdMatchesSessionId(
  originCwd: string | null | undefined,
  sessionIds: string | readonly string[] | ReadonlySet<string> | null | undefined,
): boolean {
  if (!originCwd || !sessionIds) return false;
  const normalized = originCwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const idList =
    typeof sessionIds === "string"
      ? [sessionIds]
      : sessionIds instanceof Set
        ? [...sessionIds]
        : Array.isArray(sessionIds)
          ? sessionIds
          : [];
  for (const rawId of idList) {
    if (!rawId) continue;
    const lower = rawId.toLowerCase();
    for (const root of ["/.copilot/chats/", "/.copilot/session-state/"]) {
      const marker = `${root}${lower}`;
      if (normalized.endsWith(marker) || normalized.includes(`${marker}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Expands a claimed `runId` into its full parent + child-stage run family so
 * cross-session claim exclusion covers `<root>`, `<root>-verify*`, and `<root>-fix*`.
 */
export function expandAgyRunFamilyIds(
  run: Pick<AgyRunStatus, "runId" | "parentRunId" | "activeChildRunId">,
  knownRuns: readonly AgyRunStatus[] = [],
  runsDir?: string,
): string[] {
  const family = new Set<string>();
  if (run.runId) family.add(run.runId);
  // Only link to a parent when authoritative `parentRunId` is set — NEVER infer a parent
  // from filename suffix alone (standalone `<earlier>-fix` runs are independent families).
  const rootId =
    run.parentRunId && isValidAgyRunId(run.parentRunId) ? run.parentRunId : run.runId;
  if (rootId) family.add(rootId);
  if (run.activeChildRunId) family.add(run.activeChildRunId);
  for (const r of knownRuns) {
    if (r.runId === rootId || r.parentRunId === rootId) {
      family.add(r.runId);
      if (r.activeChildRunId) family.add(r.activeChildRunId);
    }
  }
  if (rootId && runsDir) {
    const rootDir = resolveSafeAgyRunDir(rootId, runsDir);
    const rootLinkMeta = rootDir ? readRunLinkMetadata(rootId, rootDir) : null;
    if (rootLinkMeta) {
      for (const cid of discoverChildRunIdsForRoot(rootLinkMeta, runsDir, [])) {
        family.add(cid);
      }
    }
  }
  return [...family];
}

/**
 * If ALL active `agy` `backgroundWork` shells specify explicit `--run-id` / `$runId=`
 * launch arguments, none of those explicit runs is currently alive, and the newest
 * explicit launch ID does NOT exist as a materialized run directory yet (e.g. waiting
 * on a workspace lock or wrapper startup), returns that pending run ID so callers
 * remain in neutral `background_waiting` instead of falling through to directory or
 * peer-session runs.
 */
export function extractPendingExplicitBgRunId(opts: {
  backgroundWork?: readonly BackgroundWorkItem[];
  runs?: readonly AgyRunStatus[];
  runsDir?: string;
  nowMs?: number;
}): string | null {
  const activeBg = Array.isArray(opts.backgroundWork) ? opts.backgroundWork : [];
  if (activeBg.length === 0) return null;
  const agyBg = activeBg.filter((bw) => classifyBackgroundWorkAgy(bw) === "agy");
  if (agyBg.length === 0) return null;

  const effectiveRunsDir = opts.runsDir ?? getAgyRunsDir();
  const knownById = new Map((opts.runs ?? []).map((r) => [r.runId, r]));
  const refNowMs = opts.nowMs ?? Date.now();

  const resolveStatus = (id: string): AgyRunStatus | null => {
    const inMem = knownById.get(id);
    if (inMem) return inMem;
    if (!effectiveRunsDir) return null;
    return readAgyRunStatusById(id, { runsDir: effectiveRunsDir, nowMs: refNowMs });
  };

  for (let i = agyBg.length - 1; i >= 0; i -= 1) {
    const bw = agyBg[i];
    const explicitIds = extractExplicitLaunchAgyRunIdsFromText(bw.command || "");
    if (explicitIds.length === 0) {
      // Another active agy shell has no explicit `--run-id` (auto-ID launch); allow normal matching
      return null;
    }
    let lastMaterializedIdx = -1;
    let lastMaterializedStatus: AgyRunStatus | null = null;
    for (let j = 0; j < explicitIds.length; j += 1) {
      const st = resolveStatus(explicitIds[j]);
      if (st?.alive) return null;
      if (st !== null) {
        lastMaterializedIdx = j;
        lastMaterializedStatus = st;
      }
    }
    if (lastMaterializedIdx === explicitIds.length - 1) {
      // The final explicit `--run-id` in the newest active agy shell has already materialized;
      // any earlier unmaterialized `--run-id` (e.g. skipped `if ($false)` branch) was bypassed.
      return null;
    }
    if (lastMaterializedIdx < 0) {
      return explicitIds[0];
    }
    const prevFinMs = lastMaterializedStatus
      ? Date.parse(lastMaterializedStatus.updatedAt || lastMaterializedStatus.lastActivityAt || "")
      : NaN;
    const anyRunAlive = (opts.runs ?? []).some((r) => r.alive);
    if (anyRunAlive || !Number.isFinite(prevFinMs) || refNowMs - prevFinMs < 5 * 60_000) {
      return explicitIds[lastMaterializedIdx + 1];
    }
    return null;
  }
  return null;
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
      if (Array.isArray(t.agyRunIds)) {
        for (let j = t.agyRunIds.length - 1; j >= 0; j -= 1) {
          add(t.agyRunIds[j], "tool_input", isCurrentTurn, {
            turnStartedAtMs,
            turnHasAgyLaunchEvidence,
            turnHasNonAgyOnlyTools,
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
  sameFolderActiveSessionCount?: number;
  agentHostDbPath?: string;
  sessionIdentityIds?: readonly string[];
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
  sessionIds: ReadonlySet<string>;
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
  sameFolderActiveSessionCount: number;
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
  ctx: Pick<AgyEligibilityContext, "sessionIds" | "folder">,
): { tier: number; reason: string } | null {
  const cmdCwds = extractCwdArgsFromCommand(bw.command);
  if (ctx.sessionIds.size > 0 && originCwdMatchesSessionId(run.originCwd, ctx.sessionIds)) {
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
  ctx: Pick<AgyEligibilityContext, "sessionIds" | "folder" | "workspaceless">,
): boolean {
  if (ctx.sessionIds.size > 0 && originCwdMatchesSessionId(run.originCwd, ctx.sessionIds)) {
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
  // Gate 0: Child stages (`--verify` / `fix*`) are represented via their parent root run
  // and never matched standalone unless explicitly launched via `--run-id <childId>`.
  if (run.isChildStage && cand.kind !== "background_work_explicit") {
    return false;
  }

  // Gate 1: Scratch / SDK session-state UUID exclusivity (ALL 7 sources)
  const ownerUuid = extractOriginCwdChatId(run.originCwd);
  if (ownerUuid && !ctx.sessionIds.has(ownerUuid)) {
    return false;
  }

  // Gate 2: Cross-session exact-claim exclusion (all sources except self-authoritative launch/UUID)
  if (
    cand.kind !== "background_work_explicit" &&
    cand.kind !== "session_origin_cwd" &&
    (ctx.excludedRunIds?.has(run.runId) ||
      (run.parentRunId ? ctx.excludedRunIds?.has(run.parentRunId) : false))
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
    if (ctx.sessionIds.size === 0 || !originCwdMatchesSessionId(run.originCwd, ctx.sessionIds)) {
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
  // When multiple active sessions share the same workspace folder, directory+time alone
  // (tiers 1..3 without per-session `session_origin_cwd`) cannot disambiguate which chat
  // spawned the run: downgrade to informational `"weak"` so peer sessions never false-stall.
  const isAmbiguousSameFolder =
    best.reason !== "session_origin_cwd" && ctx.sameFolderActiveSessionCount > 1;
  return {
    ...best.run,
    matchConfidence: isAmbiguousSameFolder ? "weak" : "exact",
    matchReason: isAmbiguousSameFolder ? "ambiguous_same_folder" : best.reason,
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
  const sessionIdList =
    matchOpts.sessionIdentityIds !== undefined
      ? [...new Set(matchOpts.sessionIdentityIds.filter(Boolean))]
      : resolveSessionIdentityIds(opts.sessionUri, matchOpts.agentHostDbPath);
  const sessionId = sessionIdList[0] ?? null;
  const sessionIds = new Set(sessionIdList);
  const folder = !opts.workspaceless && opts.folder && opts.folder !== "(workspaceless)" ? opts.folder : null;
  const lastTurn = Array.isArray(opts.turns) && opts.turns.length > 0 ? opts.turns[opts.turns.length - 1] : undefined;
  const lastTurnStartMs = Date.parse(lastTurn?.startedAt || "");

  const ctx: AgyEligibilityContext = {
    sessionId,
    sessionIds,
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
    sameFolderActiveSessionCount: Math.max(1, matchOpts.sameFolderActiveSessionCount ?? 1),
  };

  const candidates = extractReferencedAgyRuns({
    backgroundWork: activeBgWork,
    turns: opts.turns,
    runsDir: matchOpts.runsDir,
    knownRunIds,
  });

  const promoteChildToRootIfAvailable = (
    status: AgyRunStatus,
    cand: ReferencedAgyRunCandidate,
  ): AgyRunStatus => {
    if (status.isChildStage && status.parentRunId && !cand.explicitLaunch) {
      const rootInList = runs.find((r) => r.runId === status.parentRunId);
      if (rootInList && (rootInList.alive || !status.alive)) {
        return {
          ...rootInList,
          matchConfidence: "exact",
          matchReason: cand.source,
        };
      }
      if (matchOpts.allowDirectDiskLookup) {
        const rootFromDisk = readAgyRunStatusById(status.parentRunId, {
          nowMs,
          runsDir: matchOpts.runsDir,
          heartbeatStallMs: matchOpts.heartbeatStallMs,
          idleStallMs: matchOpts.idleStallMs,
          checkPid: matchOpts.checkPid,
        });
        if (rootFromDisk && (rootFromDisk.alive || !status.alive)) {
          return {
            ...rootFromDisk,
            matchConfidence: "exact",
            matchReason: cand.source,
          };
        }
      }
    }
    return status;
  };

  const resolveCandidate = (cand: ReferencedAgyRunCandidate): AgyRunStatus | null => {
    const inList = runs.find((r) => r.runId === cand.runId);
    if (inList) {
      return promoteChildToRootIfAvailable(
        {
          ...inList,
          matchConfidence: "exact",
          matchReason: cand.source,
        },
        cand,
      );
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
        return promoteChildToRootIfAvailable(
          {
            ...fromDisk,
            matchConfidence: "exact",
            matchReason: cand.source,
          },
          cand,
        );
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

  // Guard: If ALL active `agy` backgroundWork shells explicitly specify `--run-id <X>` and the
  // newest explicit run has NOT materialized on disk yet (e.g. waiting on workspace lock or startup),
  // NEVER fall through to directory/passive/turn/weak matching (which could steal a peer chat's run
  // or report an older finished run as hung).
  const pendingExplicitBgRunId = extractPendingExplicitBgRunId({
    backgroundWork: activeBgWork,
    runs,
    runsDir: matchOpts.runsDir,
    nowMs,
  });
  if (pendingExplicitBgRunId) {
    return null;
  }

  // 2. Active `agy` backgroundWork directory+time matching (alive-first, strongest tier, newest-started)
  let bestBgDir: AgyRunStatus | null = null;
  if (hasActiveBgWork && runs.length > 0) {
    const bgDirMatches: Array<{ run: AgyRunStatus; aliveRank: number; confRank: number; startMs: number }> = [];
    for (let i = activeBgWork.length - 1; i >= 0; i -= 1) {
      const bw = activeBgWork[i];
      if (classifyBackgroundWorkAgy(bw) !== "agy") continue;
      const byBgDir = matchRunForAgyBackgroundWork(bw, runs, ctx);
      if (byBgDir) {
        const rawStartMs = runStartedMs(byBgDir);
        bgDirMatches.push({
          run: byBgDir,
          aliveRank: byBgDir.alive ? 0 : 1,
          confRank: byBgDir.matchConfidence === "exact" ? 0 : 1,
          startMs: Number.isFinite(rawStartMs) ? rawStartMs : 0,
        });
      }
    }
    if (bgDirMatches.length > 0) {
      bgDirMatches.sort(
        (a, b) => a.aliveRank - b.aliveRank || a.confRank - b.confRank || b.startMs - a.startMs,
      );
      bestBgDir = bgDirMatches[0].run;
    }
  }

  // If Priority 1 found only a finished explicit run while the active agy shell has a live newer run,
  // prefer the live run so chained Step 1 (explicit) -> Step 2 (auto ID) never false-stalls.
  if (bestBgDir?.alive && bestBgDir.matchConfidence === "exact") {
    const expStart = bestExplicitBg ? runStartedMs(bestExplicitBg) : NaN;
    const dirStart = runStartedMs(bestBgDir);
    if (!bestExplicitBg || !Number.isFinite(expStart) || !Number.isFinite(dirStart) || dirStart >= expStart - AGY_CAUSAL_TIME_TOLERANCE_MS) {
      return bestBgDir;
    }
  }
  if (bestExplicitBg) {
    return bestExplicitBg;
  }
  if (bestBgDir && bestBgDir.matchConfidence === "exact") {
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

  // 4. Per-session workspaceless (--scratch / session-state) exact UUID match via origin_cwd
  if (sessionIds.size > 0 && runs.length > 0) {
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

  // 5. Recent turns' `tool_input` / `turn_text` exact references (current turn first, then turns[-2..-3]).
  //    Rank alive runs first, then newest startedAt, and if the current turn issued a newer explicit
  //    `--run-id` launch whose run directory has not materialized yet, never fall back to an older
  //    already-finished run from earlier in the turn or an earlier turn.
  let currentTurnHasUnmaterializedNewerLaunch = false;
  for (const currentTurnOnly of [true, false]) {
    if (!currentTurnOnly && currentTurnHasUnmaterializedNewerLaunch) {
      break;
    }
    const turnResolved: Array<{ run: AgyRunStatus; aliveRank: number; startMs: number; order: number }> = [];
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const cand = candidates[idx];
      if (cand.source === "background_work") continue;
      if (cand.inCurrentTurn !== currentTurnOnly) continue;
      const resolved = resolveCandidate(cand);
      if (!resolved) {
        if (currentTurnOnly && cand.explicitLaunch && turnResolved.length === 0) {
          currentTurnHasUnmaterializedNewerLaunch = true;
        }
        continue;
      }
      if (currentTurnOnly && currentTurnHasUnmaterializedNewerLaunch && !resolved.alive) {
        // An unmaterialized newer `--run-id` was issued after this finished run: superseded!
        continue;
      }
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
      const rawStartMs = runStartedMs(resolved);
      turnResolved.push({
        run: resolved,
        aliveRank: resolved.alive ? 0 : 1,
        startMs: Number.isFinite(rawStartMs) ? rawStartMs : 0,
        order: idx,
      });
    }
    if (turnResolved.length > 0) {
      turnResolved.sort(
        (a, b) => a.aliveRank - b.aliveRank || b.startMs - a.startMs || a.order - b.order,
      );
      return turnResolved[0].run;
    }
  }

  // Ambiguous same-folder backgroundWork match surfaces as weak hint if no exact match applied
  if (bestBgDir) {
    return bestBgDir;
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
