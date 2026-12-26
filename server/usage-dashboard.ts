import fs from "node:fs";
import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { UsageReport, UsageSourceRegistration } from "@getpaseo/plugin/server";
import { z } from "zod";
import { fetchBridgeSessions, fetchSessionDetail } from "#bridge/commands";
import {
  getStateDir,
  isHermeticTestRuntime,
  locatePaseoCli,
  runSilent,
} from "#bridge/runtime";
import {
  clearTranscriptTelemetryCache,
  defaultCopilotSessionStateDir,
  lookupBatchSessionChatsReadOnly,
  scanSdkTranscriptTelemetryIncremental,
  type ChatDbRow,
} from "#bridge/store";
import type {
  getUsageDashboardRpc,
  LocalModelUsageRow,
  LocalSessionTelemetrySummary,
  LocalWorkspaceUsageRow,
  UsageBreakdown,
  UsageDashboardSnapshot,
  UsageDetailFact,
  UsagePeriodFilter,
  UsageQuotaWindow,
  UsageSourceCard,
  UsageSourceCategory,
  UsageSourceStatus,
} from "../shared/contracts";
import {
  UsageBreakdownSchema,
  UsageDetailFactSchema,
  UsageQuotaWindowSchema,
  UsageSourceStatusSchema,
} from "../shared/contracts";
import {
  computeSessionOngoing,
  normalizePathForMatch,
  setBoundedMapEntry,
} from "../shared/formatters";
import { isHostUnavailableError, mapSessionSummariesWithClaims } from "./bridge-handlers";
import { scanRecentAgyRuns } from "./health-monitor";
import {
  findLatestAgyQuotaResetEvidence,
  findLatestAgyQuotaStateEvidence,
  type AgyQuotaStateEvidence,
  type AgyQuotaResetEvidence,
} from "./agy-runs";

export const USAGE_SOURCES_FILENAME = "usage-sources.json";
export const SELF_USAGE_SOURCE_IDS = new Set([
  "vscode-local-sessions",
  "configured-api-budgets",
]);

const FOREGROUND_CACHE_TTL_MS = 35_000;
const HTTP_TIMEOUT_MS = 3_200;
const HTTP_FORCE_REFRESH_TIMEOUT_MS = 4_200;
const PASEO_USAGE_TIMEOUT_MS = 3_800;
const PASEO_USAGE_CONTINUATION_TIMEOUT_MS = 8_500;
const PASEO_USAGE_FORCE_TIMEOUT_MS = 8_000;
const PASEO_USAGE_HARD_CEILING_MS = 12_000;
const MAX_HTTP_RESPONSE_BYTES = 256 * 1024;
const MAX_SESSION_USAGE_CACHE_ENTRIES = 180;
const MAX_LOCAL_SESSIONS_TO_SCAN = 60;
const MAX_LIVE_FALLBACK_DETAIL_FETCHES = 2;
const DEFAULT_COLD_TELEMETRY_BUDGET_MS = 2_200;
const ONGOING_AHP_DETAIL_CACHE_TTL_MS = 12_000;

export interface ConfiguredUsageSourceSpec {
  id: string;
  title: string;
  subtitle?: string | null;
  category?: UsageSourceCategory;
  provider?: string | null;
  kind: "litellm_key_info" | "http_json" | "card_file";
  /** Required for `litellm_key_info` / `http_json`. */
  url?: string;
  /** `card_file`: snapshot JSON (`{generatedAt, cards: [...]}`) written by a local helper. */
  file?: string | null;
  /** `card_file`: argv that rewrites `file`; spawned hidden when the snapshot is stale or on manual refresh. */
  refreshCommand?: string[] | null;
  refreshAfterSeconds?: number;
  /** Optional lower-frequency Antigravity refresh cadence while the weekly CLI quota is exhausted. */
  exhaustedRefreshAfterSeconds?: number;
  staleAfterSeconds?: number;
  refreshWaitMs?: number;
  /** Opt in to low-frequency, in-process TTL refresh while Paseo is running. */
  backgroundRefresh?: boolean;
  keyFile?: string | null;
  keyEnv?: string | null;
  authScheme?: "Bearer" | "x-api-key" | "Authorization";
  unit?: string | null;
  periodLabel?: string | null;
  sourceLabel?: string | null;
  limitations?: string[];
  actionHint?: string | null;
  enabled?: boolean;
  /** Display order among all cards (lower first); unordered cards follow ordered ones. */
  order?: number;
}

export interface HttpProbeResponse {
  status: number;
  contentType: string | null;
  location: string | null;
  bodyText: string;
}

export interface PaseoUsageReportWireEntry {
  id?: string;
  sourceId?: string;
  sourceLabel?: string | null;
  providerId?: string | null;
  label?: string | null;
  accountLabel?: string | null;
  account?: {
    label?: string | null;
  } | null;
  fetchedAt?: string | null;
  observedAt?: string | null;
  successfulAt?: string | null;
  error?: string | null;
  report?: {
    status?: string;
    planLabel?: string | null;
    observedAt?: string | null;
    providerId?: string | null;
    message?: string | null;
    error?: string | null;
    problem?: {
      kind?: string;
      status?: number;
      expiresAt?: string;
      detail?: string;
    } | null;
    windows?: Array<{
      id?: string;
      label?: string;
      shortLabel?: string;
      usedPct?: number | null;
      remainingPct?: number | null;
      resetsAt?: string | null;
      durationSeconds?: number | null;
      tone?: "default" | "ok" | "warning" | "danger";
    }>;
    balances?: Array<{
      id?: string;
      label?: string;
      used?: number | null;
      remaining?: number | null;
      limit?: number | null;
      unit?: string | null;
      resetsAt?: string | null;
      tone?: "default" | "ok" | "warning" | "danger";
    }>;
    details?: Array<{
      id?: string;
      label?: string;
      value?: string;
      tone?: "default" | "ok" | "warning" | "danger";
    }>;
  } | null;
}

export interface UsageDashboardTestHooks {
  now?: () => number;
  coldScanBudgetMs?: number;
  perTranscriptArtificialDelayMs?: number;
  paseoUsageTimeoutMs?: number;
  paseoUsageContinuationTimeoutMs?: number;
  paseoUsageForceTimeoutMs?: number;
  paseoUsageHardCeilingMs?: number;
  allowCardFileRefresh?: boolean;
  cardFileRefreshHardTimeoutMs?: number;
  readConfiguredSources?: () => ConfiguredUsageSourceSpec[];
  httpFetch?: (url: string, headers: Record<string, string>) => Promise<HttpProbeResponse>;
  listPaseoUsage?: () => Promise<PaseoUsageReportWireEntry[]>;
  collectLocalTelemetry?: (
    period: UsagePeriodFilter,
    workspacePath: string | null,
    nowMs: number,
  ) => Promise<LocalSessionTelemetrySummary>;
}

let testHooks: UsageDashboardTestHooks | null = null;

export function setUsageDashboardTestHooks(hooks: UsageDashboardTestHooks | null): () => void {
  const prev = testHooks;
  testHooks = hooks;
  paseoCacheGeneration += 1;
  if (inFlightPaseoUsage) {
    inFlightPaseoUsage.evicted = true;
  }
  inFlightPaseoUsage = null;
  return () => {
    testHooks = prev;
    paseoCacheGeneration += 1;
    if (inFlightPaseoUsage) {
      inFlightPaseoUsage.evicted = true;
    }
    inFlightPaseoUsage = null;
  };
}

interface CachedTurnTelemetryEntry {
  modifiedKey: string;
  cachedAtMs: number;
  backedByTranscript: boolean;
  turns: Array<{
    startedAtMs: number | null;
    model: string | null;
    credits: number | null;
    sessionCredits: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
  }>;
}

const sessionTelemetryCache = new Map<string, CachedTurnTelemetryEntry>();
let paseoCacheGeneration = 0;
let paseoSourcesCache: {
  atMs: number;
  cards: UsageSourceCard[];
} | null = null;
let configuredSourcesCache: {
  atMs: number;
  specsKey: string;
  cards: UsageSourceCard[];
} | null = null;
let lastKnownPaseoState: {
  observedAtIso: string;
  cards: UsageSourceCard[];
} | null = null;
let inFlightPaseoUsage: {
  startedAtMs: number;
  generation: number;
  fromForceRefresh: boolean;
  evicted: boolean;
  promise: Promise<{ entries: PaseoUsageReportWireEntry[]; failed: boolean }>;
} | null = null;

export function clearUsageDashboardCache(): void {
  sessionTelemetryCache.clear();
  clearTranscriptTelemetryCache();
  paseoCacheGeneration += 1;
  if (inFlightPaseoUsage) {
    inFlightPaseoUsage.evicted = true;
  }
  paseoSourcesCache = null;
  configuredSourcesCache = null;
  lastKnownPaseoState = null;
  inFlightPaseoUsage = null;
}

export function getUsageSourcesConfigPath(): string {
  const envOverride = process.env.VSC_USAGE_SOURCES_FILE?.trim();
  if (envOverride) {
    return path.resolve(envOverride);
  }
  return path.join(getStateDir(), USAGE_SOURCES_FILENAME);
}

function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

const ConfiguredSourceSchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  subtitle: z.string().max(200).nullable().optional(),
  category: z
    .enum(["allowance", "gateway_budget", "enterprise_portal", "local_telemetry"])
    .optional(),
  provider: z.string().max(80).nullable().optional(),
  kind: z.enum(["litellm_key_info", "http_json", "card_file"]),
  url: z.string().url().max(512).optional(),
  file: z.string().max(512).nullable().optional(),
  refreshCommand: z.array(z.string().max(1024)).min(1).max(32).nullable().optional(),
  refreshAfterSeconds: z.number().int().min(60).max(7 * 86400).optional(),
  exhaustedRefreshAfterSeconds: z.number().int().min(60).max(7 * 86400).optional(),
  staleAfterSeconds: z.number().int().min(60).max(30 * 86400).optional(),
  refreshWaitMs: z.number().int().min(0).max(60_000).optional(),
  backgroundRefresh: z.boolean().optional(),
  keyFile: z.string().max(512).nullable().optional(),
  keyEnv: z.string().max(120).nullable().optional(),
  authScheme: z.enum(["Bearer", "x-api-key", "Authorization"]).optional(),
  unit: z.string().max(32).nullable().optional(),
  periodLabel: z.string().max(64).nullable().optional(),
  sourceLabel: z.string().max(160).nullable().optional(),
  limitations: z.array(z.string().max(240)).max(8).optional(),
  actionHint: z.string().max(300).nullable().optional(),
  enabled: z.boolean().optional(),
  order: z.number().finite().optional(),
}).refine((spec) => (spec.kind === "card_file" ? Boolean(spec.file?.trim()) : Boolean(spec.url)), {
  message: "card_file sources need `file`; HTTP sources need `url`.",
});

const ConfiguredSourcesFileSchema = z.union([
  z.array(ConfiguredSourceSchema),
  z.object({
    sources: z.array(ConfiguredSourceSchema),
  }),
]);

export function readConfiguredUsageSources(): ConfiguredUsageSourceSpec[] {
  if (testHooks?.readConfiguredSources) {
    return testHooks.readConfiguredSources();
  }
  const filePath = getUsageSourcesConfigPath();
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf8");
    const parsedJson = JSON.parse(raw);
    const parsed = ConfiguredSourcesFileSchema.safeParse(parsedJson);
    if (!parsed.success) return [];
    const list = Array.isArray(parsed.data) ? parsed.data : parsed.data.sources;
    return list.filter((item) => item.enabled !== false);
  } catch {
    return [];
  }
}

function readSecretKeyMaterial(spec: ConfiguredUsageSourceSpec): {
  key: string | null;
  missingConfiguredKey: boolean;
} {
  if (spec.keyEnv && spec.keyEnv.trim()) {
    const val = process.env[spec.keyEnv.trim()]?.trim() || "";
    if (val) return { key: val, missingConfiguredKey: false };
    if (!spec.keyFile) return { key: null, missingConfiguredKey: true };
  }
  if (spec.keyFile && spec.keyFile.trim()) {
    try {
      const resolved = expandHomePath(spec.keyFile);
      if (!fs.existsSync(resolved)) {
        return { key: null, missingConfiguredKey: true };
      }
      const val = fs.readFileSync(resolved, "utf8").trim();
      return val
        ? { key: val, missingConfiguredKey: false }
        : { key: null, missingConfiguredKey: true };
    } catch {
      return { key: null, missingConfiguredKey: true };
    }
  }
  return { key: null, missingConfiguredKey: false };
}

let cachedSystemCaBundle: readonly string[] | undefined;

function getVerifiedHttpsCaBundle(): readonly string[] | undefined {
  if (cachedSystemCaBundle !== undefined) {
    return cachedSystemCaBundle.length > 0 ? cachedSystemCaBundle : undefined;
  }
  try {
    const tlsWithSysCa = tls as typeof tls & {
      getCACertificates?: (type?: "default" | "system" | "bundled" | "extra") => string[];
    };
    if (typeof tlsWithSysCa.getCACertificates === "function") {
      const sysCas = tlsWithSysCa.getCACertificates("system");
      if (Array.isArray(sysCas) && sysCas.length > 0) {
        cachedSystemCaBundle = [...tls.rootCertificates, ...sysCas];
        return cachedSystemCaBundle;
      }
    }
  } catch {
    // Fall back to Node's default root certificate store
  }
  cachedSystemCaBundle = [];
  return undefined;
}

function performSingleHttpGet(
  urlStr: string,
  headers: Record<string, string>,
  timeoutMs = HTTP_TIMEOUT_MS,
): Promise<HttpProbeResponse> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlStr);
  } catch (err) {
    return Promise.reject(err);
  }
  const isHttps = parsedUrl.protocol === "https:";
  if (!isHttps && parsedUrl.protocol !== "http:") {
    return Promise.reject(new Error(`Unsupported protocol: ${parsedUrl.protocol}`));
  }
  if (testHooks?.httpFetch) {
    return testHooks.httpFetch(urlStr, headers);
  }
  if (isHermeticTestRuntime()) {
    return Promise.reject(new Error("Hermetic test runtime blocks live external HTTP probes."));
  }
  return new Promise((resolve, reject) => {
    const transport = isHttps ? https : http;
    const caBundle = isHttps ? getVerifiedHttpsCaBundle() : undefined;
    const req = transport.request(
      parsedUrl,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "vscode-chat-bridge-usage/1.0",
          ...headers,
        },
        timeout: timeoutMs,
        ...(caBundle ? { ca: caBundle as string[] } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          if (total < MAX_HTTP_RESPONSE_BYTES) {
            const slice =
              total + chunk.length > MAX_HTTP_RESPONSE_BYTES
                ? chunk.subarray(0, MAX_HTTP_RESPONSE_BYTES - total)
                : chunk;
            chunks.push(slice);
            total += slice.length;
          }
        });
        res.on("end", () => {
          const contentTypeHeader = res.headers["content-type"];
          const locationHeader = res.headers.location;
          resolve({
            status: res.statusCode ?? 0,
            contentType: Array.isArray(contentTypeHeader)
              ? contentTypeHeader[0] ?? null
              : (contentTypeHeader ?? null),
            location: Array.isArray(locationHeader)
              ? locationHeader[0] ?? null
              : (locationHeader ?? null),
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("Request timed out"), { code: "ETIMEDOUT" }));
    });
    req.on("error", (err) => {
      reject(err);
    });
    req.end();
  });
}

function isSsoRedirectLocation(location: string | null): boolean {
  if (!location) return false;
  const lower = location.toLowerCase();
  return (
    lower.includes("/auth/signin") ||
    lower.includes("/api/auth/") ||
    lower.includes("/login") ||
    lower.includes("/signin") ||
    lower.includes("/sso") ||
    lower.includes("oauth2") ||
    lower.includes("authorize") ||
    lower.includes("saml") ||
    lower.includes("oidc") ||
    lower.includes("microsoftonline") ||
    lower.includes("okta")
  );
}

export function normalizeDurationLabel(
  rawDuration: string | number | null | undefined,
): string | null {
  if (typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0) {
    const sec = Math.round(rawDuration);
    if (sec >= 27 * 86400 && sec <= 32 * 86400) return "月度周期";
    if (sec === 7 * 86400) return "7 天周期";
    if (sec === 86400) return "24 小时周期";
    if (sec % 3600 === 0 && sec < 86400) return `${sec / 3600} 小时窗口`;
    if (sec % 86400 === 0) return `${sec / 86400} 天周期`;
    return `${Math.round(sec / 60)} 分钟窗口`;
  }
  if (typeof rawDuration === "string" && rawDuration.trim()) {
    const s = rawDuration.trim().toLowerCase();
    if (s === "1mo" || s === "30d" || s === "monthly" || s === "month") return "月度周期";
    if (s === "7d" || s === "1w" || s === "weekly" || s === "week") return "7 天周期";
    if (s === "1d" || s === "24h" || s === "daily" || s === "day") return "每日周期";
    const matchHours = /^(\d+)h$/.exec(s);
    if (matchHours) return `${matchHours[1]} 小时窗口`;
    const matchDays = /^(\d+)d$/.exec(s);
    if (matchDays) return `${matchDays[1]} 天周期`;
    return rawDuration.trim().slice(0, 40);
  }
  return null;
}

export function normalizeUnitLabel(rawUnit: string | null | undefined): string | null {
  if (typeof rawUnit !== "string" || !rawUnit.trim()) return null;
  const trimmed = rawUnit.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "usd" || lower === "$") return "USD";
  if (lower === "credits" || lower === "credit") return "credits";
  if (lower === "requests" || lower === "request" || lower === "interactions") return "次请求";
  if (lower === "tokens" || lower === "token") return "tokens";
  if (lower === "percent" || lower === "%") return "%";
  return trimmed.slice(0, 24);
}

function finiteNonNegative(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : null;
}

function roundMetric(val: number, decimals = 2): number {
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

function resolveToneFromUsedPercent(
  pctUsed: number | null,
): "default" | "ok" | "warning" | "danger" {
  if (pctUsed === null) return "default";
  if (pctUsed >= 95) return "danger";
  if (pctUsed >= 80) return "warning";
  return "ok";
}

function statusDisplayLabelForSource(status: UsageSourceStatus): string {
  switch (status) {
    case "available":
      return "正常可用";
    case "loading":
      return "读取中…";
    case "stale":
      return "缓存已过期";
    case "partial":
      return "数据不完整";
    case "empty":
      return "暂无配额项";
    case "expired_auth":
      return "需令牌或重新认证";
    case "sso_required":
      return "需交互式 SSO";
    case "permission_denied":
      return "权限受限";
    case "offline":
      return "离线 / 不可达";
    case "unavailable":
      return "暂不可用";
    case "error":
      return "查询出错";
  }
}

// ─── card_file sources: cards precomputed by a local helper (e.g. SSO-backed portals) ───

const CARD_FILE_DEFAULT_REFRESH_AFTER_S = 30 * 60;
const CARD_FILE_DEFAULT_STALE_AFTER_S = 6 * 3600;
const CARD_FILE_DEFAULT_REFRESH_WAIT_MS = 5_000;
const CARD_FILE_MAX_REFRESH_WAIT_MS = 8_000;
const CARD_FILE_MIN_SPAWN_INTERVAL_MS = 60_000;
const CARD_FILE_MAX_BYTES = 512 * 1024;
const CARD_FILE_HARD_REFRESH_TIMEOUT_MS = 120_000;
const CARD_FILE_BUSY_EXIT_CODE = 75;
const CARD_FILE_EXTERNAL_BUSY_GRACE_MS = 150_000;

const SnapshotCardSchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  subtitle: z.string().max(200).nullable().optional(),
  provider: z.string().max(80).nullable().optional(),
  status: UsageSourceStatusSchema.optional(),
  statusMessage: z.string().max(600).nullable().optional(),
  actionHint: z.string().max(400).nullable().optional(),
  observedAt: z.string().nullable().optional(),
  sourceLabel: z.string().max(200).nullable().optional(),
  limitations: z.array(z.string().max(600)).max(24).optional(),
  windows: z.array(UsageQuotaWindowSchema).max(12).optional(),
  facts: z.array(UsageDetailFactSchema).max(24).optional(),
  breakdowns: z.array(UsageBreakdownSchema).max(12).optional(),
  absorbProviders: z.array(z.string().max(80)).max(8).optional(),
  order: z.number().finite().optional(),
});
const CardSnapshotFileSchema = z.object({
  generatedAt: z.string().nullable().optional(),
  lastError: z.string().max(400).nullable().optional(),
  cards: z.array(SnapshotCardSchema).max(12),
});

export type CardFileRefreshResult =
  | { ok: true; completedAtMs: number }
  | {
      ok: false;
      kind: "busy" | "exit" | "error" | "timeout";
      completedAtMs: number;
      exitCode?: number | null;
    };

interface CardFileRefreshState {
  child: ReturnType<typeof spawn> | null;
  done: Promise<CardFileRefreshResult> | null;
  lastSpawnMs: number;
  lastResult: CardFileRefreshResult | null;
  baselineSnapshotMtimeMs: number | null;
}
const cardFileRefreshStates = new Map<string, CardFileRefreshState>();

function terminateCardFileRefreshProcess(child: ReturnType<typeof spawn>): void {
  try {
    if (process.platform !== "win32" && typeof child.pid === "number") {
      process.kill(-child.pid, "SIGKILL");
    } else {
      child.kill();
    }
  } catch {
    try {
      child.kill();
    } catch {
      // The process may have exited between the timeout and the kill attempt.
    }
  }
}

function describeCardFileRefreshFailure(result: CardFileRefreshResult): string {
  if (result.ok) return "";
  if (result.kind === "busy") return "另一个助手刷新进程仍在运行，当前仍在等待它写入结果。";
  if (result.kind === "timeout") return "最近一次助手刷新超时，进程已终止。";
  if (result.kind === "error") return "最近一次助手刷新未能启动。";
  return `最近一次助手刷新异常退出${result.exitCode === null || result.exitCode === undefined ? "" : `（退出码 ${result.exitCode}）`}。`;
}

function startCardFileRefresh(
  spec: ConfiguredUsageSourceSpec,
  nowMs: number,
  force: boolean,
): Promise<CardFileRefreshResult> | null {
  const argv = spec.refreshCommand;
  if (!argv?.length || (isHermeticTestRuntime() && !testHooks?.allowCardFileRefresh)) return null;
  const state = cardFileRefreshStates.get(spec.id) ?? {
    child: null,
    done: null,
    lastSpawnMs: 0,
    lastResult: null,
    baselineSnapshotMtimeMs: null,
  };
  cardFileRefreshStates.set(spec.id, state);
  if (state.child && state.done) return state.done;
  if (!force && nowMs - state.lastSpawnMs < CARD_FILE_MIN_SPAWN_INTERVAL_MS) return null;
  state.lastSpawnMs = nowMs;
  try {
    const [bin, ...args] = argv.map((part, index) => (index === 0 ? expandHomePath(part) : part));
    try {
      state.baselineSnapshotMtimeMs = fs.statSync(expandHomePath(spec.file ?? "")).mtimeMs;
    } catch {
      state.baselineSnapshotMtimeMs = null;
    }
    const child = spawn(bin, args, {
      windowsHide: true,
      stdio: "ignore",
      env: process.env,
      detached: process.platform !== "win32",
    });
    state.child = child;
    state.lastResult = null;
    state.done = new Promise<CardFileRefreshResult>((resolve) => {
      let settled = false;
      let hardTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (result: CardFileRefreshResult) => {
        if (settled) return;
        settled = true;
        if (hardTimer) clearTimeout(hardTimer);
        if (state.child === child) state.child = null;
        state.done = null;
        state.lastResult = result;
        configuredSourcesCache = null;
        resolve(result);
      };
      child.once("exit", (code) => {
        finish(
          code === 0
            ? { ok: true, completedAtMs: Date.now() }
            : code === CARD_FILE_BUSY_EXIT_CODE
              ? {
                  ok: false,
                  kind: "busy",
                  completedAtMs: Date.now(),
                  exitCode: code,
                }
            : { ok: false, kind: "exit", completedAtMs: Date.now(), exitCode: code },
        );
      });
      child.once("error", () => {
        finish({ ok: false, kind: "error", completedAtMs: Date.now() });
      });
      hardTimer = setTimeout(() => {
        terminateCardFileRefreshProcess(child);
        finish({ ok: false, kind: "timeout", completedAtMs: Date.now() });
      }, testHooks?.cardFileRefreshHardTimeoutMs ?? CARD_FILE_HARD_REFRESH_TIMEOUT_MS);
      hardTimer.unref?.();
    });
    return state.done;
  } catch {
    state.child = null;
    state.done = null;
    state.lastResult = {
      ok: false,
      kind: "error",
      completedAtMs: nowMs,
    };
    return Promise.resolve(state.lastResult);
  }
}

async function readCardSnapshot(
  filePath: string,
): Promise<z.infer<typeof CardSnapshotFileSchema> | "missing" | "invalid"> {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return "missing";
    if (stat.size > CARD_FILE_MAX_BYTES) return "invalid";
    const parsed = CardSnapshotFileSchema.safeParse(
      JSON.parse(await fs.promises.readFile(filePath, "utf8")),
    );
    return parsed.success ? parsed.data : "invalid";
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
    return "invalid";
  }
}

async function readCardSnapshotMtimeMs(filePath: string): Promise<number | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

export type CardFileBackgroundRefreshResult =
  | { kind: "not_due"; nextDueInMs: number }
  | { kind: "throttled"; retryAfterMs: number }
  | { kind: "completed"; result: CardFileRefreshResult; nextDueInMs: number };

type CardSnapshot = z.infer<typeof CardSnapshotFileSchema>;

function readLatestCliQuotaObservation(
  snapshot: CardSnapshot | "missing" | "invalid",
): {
  exhausted: boolean;
  observedAt: string | null;
  resetsAt: string | null;
} | null {
  if (typeof snapshot !== "object") return null;
  let latest:
    | {
        exhausted: boolean;
        observedAt: string | null;
        resetsAt: string | null;
        observedMs: number;
      }
    | null = null;
  for (const card of snapshot.cards) {
    for (const window of card.windows ?? []) {
      if (
        window.id !== "cli-weekly-quota" ||
        window.percentRemaining === null ||
        window.percentRemaining === undefined
      ) {
        continue;
      }
      const observedMs = window.observedAt
        ? Date.parse(window.observedAt)
        : Number.NEGATIVE_INFINITY;
      if (!latest || observedMs >= latest.observedMs) {
        latest = {
          exhausted: window.percentRemaining <= 0,
          observedAt: window.observedAt ?? null,
          resetsAt: window.resetsAt ?? null,
          observedMs,
        };
      }
    }
  }
  return latest
    ? {
        exhausted: latest.exhausted,
        observedAt: latest.observedAt,
        resetsAt: latest.resetsAt,
      }
    : null;
}

export function resolveCardFileRefreshTiming(
  spec: ConfiguredUsageSourceSpec,
  nowMs = Date.now(),
  quotaState: AgyQuotaStateEvidence | null = null,
  snapshot: CardSnapshot | "missing" | "invalid" | null = null,
): { refreshAfterMs: number; staleAfterMs: number; refreshAfterSeconds: number } {
  const normalSeconds =
    spec.refreshAfterSeconds ?? CARD_FILE_DEFAULT_REFRESH_AFTER_S;
  let refreshAfterSeconds = normalSeconds;
  if (spec.exhaustedRefreshAfterSeconds) {
    const state = quotaState ?? findLatestAgyQuotaStateEvidence(nowMs);
    const cliQuota = snapshot ? readLatestCliQuotaObservation(snapshot) : null;
    const stateObservedMs = state.observedAt
      ? Date.parse(state.observedAt)
      : Number.NEGATIVE_INFINITY;
    const cliObservedMs = cliQuota?.observedAt
      ? Date.parse(cliQuota.observedAt)
      : Number.NEGATIVE_INFINITY;
    const cliIsNewer =
      cliQuota !== null &&
      (!Number.isFinite(stateObservedMs) || cliObservedMs >= stateObservedMs);
    const exhausted = cliIsNewer
      ? cliQuota.exhausted
      : state.state === "exhausted";
    const resetsAt = cliIsNewer ? cliQuota.resetsAt : state.resetsAt;
    const resetMs = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    // Callers compare this interval with the snapshot age, so the reset cap must
    // be measured from the same anchor (snapshot generation), not from "now".
    const snapshotGeneratedMs =
      snapshot && typeof snapshot === "object" && snapshot.generatedAt
        ? Date.parse(snapshot.generatedAt)
        : Number.NaN;
    const anchorMs = Number.isFinite(snapshotGeneratedMs)
      ? Math.min(snapshotGeneratedMs, nowMs)
      : nowMs;
    if (
      exhausted &&
      (!Number.isFinite(resetMs) || resetMs > nowMs)
    ) {
      refreshAfterSeconds = Math.min(
        spec.exhaustedRefreshAfterSeconds,
        Number.isFinite(resetMs)
          ? Math.max(60, Math.ceil((resetMs - anchorMs) / 1000))
          : spec.exhaustedRefreshAfterSeconds,
      );
    }
  }
  const staleAfterSeconds = Math.max(
    spec.staleAfterSeconds ?? CARD_FILE_DEFAULT_STALE_AFTER_S,
    refreshAfterSeconds * 2,
  );
  return {
    refreshAfterMs: refreshAfterSeconds * 1000,
    staleAfterMs: staleAfterSeconds * 1000,
    refreshAfterSeconds,
  };
}

export async function refreshDueCardFileSourceInBackground(
  spec: ConfiguredUsageSourceSpec,
  nowMs = Date.now(),
): Promise<CardFileBackgroundRefreshResult> {
  if (spec.kind !== "card_file" || !spec.refreshCommand?.length) {
    return { kind: "not_due", nextDueInMs: Number.POSITIVE_INFINITY };
  }
  const filePath = expandHomePath(spec.file ?? "");
  const snapshot = await readCardSnapshot(filePath);
  const { refreshAfterMs } = resolveCardFileRefreshTiming(
    spec,
    nowMs,
    null,
    snapshot,
  );
  const generatedAtMs =
    typeof snapshot === "object" && snapshot.generatedAt
      ? Date.parse(snapshot.generatedAt)
      : Number.NaN;
  if (Number.isFinite(generatedAtMs)) {
    const nextDueInMs = generatedAtMs + refreshAfterMs - nowMs;
    if (nextDueInMs > 0) {
      return { kind: "not_due", nextDueInMs };
    }
  }
  const active = startCardFileRefresh(spec, nowMs, false);
  if (!active) {
    return { kind: "throttled", retryAfterMs: CARD_FILE_MIN_SPAWN_INTERVAL_MS };
  }
  const result = await active;
  const refreshedSnapshot = result.ok
    ? await readCardSnapshot(filePath)
    : snapshot;
  const nextDueInMs = resolveCardFileRefreshTiming(
    spec,
    Date.now(),
    null,
    refreshedSnapshot,
  ).refreshAfterMs;
  return { kind: "completed", result, nextDueInMs };
}

export function boundCardFileRefreshWaitMs(configured: number | null | undefined): number {
  const raw = typeof configured === "number" && Number.isFinite(configured)
    ? configured
    : CARD_FILE_DEFAULT_REFRESH_WAIT_MS;
  return Math.max(0, Math.min(CARD_FILE_MAX_REFRESH_WAIT_MS, Math.floor(raw)));
}

export async function evaluateCardFileSource(
  spec: ConfiguredUsageSourceSpec,
  nowIso: string,
  forceRefresh = false,
): Promise<UsageSourceCard[]> {
  const nowMs = Date.parse(nowIso);
  const filePath = expandHomePath(spec.file ?? "");
  const category: UsageSourceCategory = spec.category ?? "enterprise_portal";

  let snapshot = await readCardSnapshot(filePath);
  const timing = resolveCardFileRefreshTiming(spec, nowMs, null, snapshot);
  const refreshAfterMs = timing.refreshAfterMs;
  const staleAfterMs = timing.staleAfterMs;
  const generatedMs = (s: typeof snapshot) =>
    typeof s === "object" && s.generatedAt ? Date.parse(s.generatedAt) : Number.NaN;
  const ageMs = nowMs - generatedMs(snapshot);
  const needsRefresh = forceRefresh || typeof snapshot !== "object" || !(ageMs < refreshAfterMs);
  if (needsRefresh) {
    const done = startCardFileRefresh(spec, nowMs, forceRefresh);
    const waitMs = boundCardFileRefreshWaitMs(spec.refreshWaitMs);
    if (done && (forceRefresh || typeof snapshot !== "object") && waitMs > 0) {
      let waitTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          done,
          new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, waitMs);
          }),
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
      snapshot = await readCardSnapshot(filePath);
    }
  }
  const refreshState = cardFileRefreshStates.get(spec.id);
  const snapshotMtimeMs = await readCardSnapshotMtimeMs(filePath);
  if (
    refreshState?.lastResult &&
    !refreshState.lastResult.ok &&
    typeof snapshot === "object" &&
    refreshState.baselineSnapshotMtimeMs !== snapshotMtimeMs &&
    (snapshotMtimeMs !== null || refreshState.baselineSnapshotMtimeMs === null)
  ) {
    refreshState.lastResult = {
      ok: true,
      completedAtMs: nowMs,
    };
  }
  const busyAgeMs =
    refreshState?.lastResult && !refreshState.lastResult.ok && refreshState.lastResult.kind === "busy"
      ? Math.max(0, nowMs - refreshState.lastResult.completedAtMs)
      : Number.POSITIVE_INFINITY;
  const refreshExternallyBusy =
    busyAgeMs >= 0 && busyAgeMs < CARD_FILE_EXTERNAL_BUSY_GRACE_MS;
  const refreshStillRunning = refreshState?.child != null || refreshExternallyBusy;
  const refreshBusyResult =
    refreshExternallyBusy &&
    refreshState?.lastResult &&
    !refreshState.lastResult.ok &&
    refreshState.lastResult.kind === "busy"
      ? refreshState.lastResult
      : null;
  const refreshFailure =
    refreshState?.lastResult?.ok === false && !refreshExternallyBusy
      ? refreshState.lastResult
      : null;

  const baseLimitations = Array.isArray(spec.limitations) ? [...spec.limitations] : [];
  const sourceLabel = spec.sourceLabel?.trim() || "本机助手快照";
  if (typeof snapshot !== "object" || snapshot.cards.length === 0) {
    const refreshing = refreshStillRunning;
    const status: UsageSourceStatus =
      refreshing ? "loading" : refreshFailure || snapshot === "invalid" ? "error" : "unavailable";
    return [
      {
        id: spec.id,
        title: spec.title,
        subtitle: spec.subtitle ?? null,
        category,
        provider: spec.provider ?? null,
        status,
        statusLabel: statusDisplayLabelForSource(status),
        statusMessage: refreshing
          ? refreshBusyResult
            ? describeCardFileRefreshFailure(refreshBusyResult)
            : "正在后台登录并拉取数据，完成后自动继续读取。"
          : refreshFailure
            ? describeCardFileRefreshFailure(refreshFailure)
            : typeof snapshot === "object" && snapshot.lastError
            ? `本机助手上次刷新失败：${snapshot.lastError}`
            : snapshot === "invalid"
              ? "本机助手生成的快照文件格式无效。"
              : "本机助手尚未生成数据快照。",
        refreshState: refreshing ? "refreshing" : refreshFailure ? "failed" : "idle",
        actionHint: spec.actionHint ?? null,
        observedAt: null,
        refreshedAt: typeof snapshot === "object" ? snapshot.generatedAt ?? null : null,
        refreshIntervalSeconds:
          spec.backgroundRefresh
            ? timing.refreshAfterSeconds
            : null,
        sourceLabel,
        limitations: baseLimitations,
        windows: [],
        facts: [],
      },
    ];
  }

  const snapshotGeneratedAtMs = generatedMs(snapshot);
  const lastError = snapshot.lastError ?? null;
  const refreshInFlight = refreshStillRunning;
  return snapshot.cards.map((card): UsageSourceCard => {
    const observedAt = card.observedAt ?? snapshot.generatedAt ?? null;
    const isSnapshotStale =
      !Number.isFinite(snapshotGeneratedAtMs) ||
      nowMs - snapshotGeneratedAtMs >= staleAfterMs;
    let status: UsageSourceStatus = card.status ?? "available";
    let statusMessage = card.statusMessage ?? null;
    if (status === "available" && refreshInFlight && !isSnapshotStale) {
      statusMessage = [
        observedAt ? `数据截至 ${observedAt}` : "缺少数据截止时间",
        refreshBusyResult
          ? describeCardFileRefreshFailure(refreshBusyResult)
          : "当前刷新仍在后台执行；这次已成功读取的快照仍可用，完成后自动更新。",
        statusMessage,
      ]
        .filter(Boolean)
        .join("\n");
    } else if (status === "available" && isSnapshotStale) {
      status = "stale";
      statusMessage = [
        observedAt ? `数据截至 ${observedAt}` : "缺少数据截止时间",
        refreshFailure ? describeCardFileRefreshFailure(refreshFailure) : null,
        lastError ? `最近一次刷新失败：${lastError}` : null,
        "刚完成页面刷新不代表上游门户数据已经更新。",
        statusMessage,
      ]
        .filter(Boolean)
        .join("\n");
    } else if (status === "available" && refreshFailure) {
      status = "partial";
      statusMessage = [describeCardFileRefreshFailure(refreshFailure), statusMessage]
        .filter(Boolean)
        .join("\n");
    } else if (status === "available" && lastError) {
      status = "partial";
      statusMessage = `最近一次刷新不完整：${lastError}`;
    }
    const limitations = [...(card.limitations ?? []), ...baseLimitations];
    if (refreshInFlight) {
      limitations.unshift(
        "当前读取的是上一份已成功拉取的快照，后台助手仍在更新；完成后会自动继续检查，不需要反复手动刷新。",
      );
    }
    const breakdowns: UsageBreakdown[] | undefined = card.breakdowns?.length ? card.breakdowns : undefined;
    return {
      id: `${spec.id}:${card.id}`,
      title: card.title,
      subtitle: card.subtitle ?? null,
      category,
      provider: card.provider ?? spec.provider ?? null,
      status,
      statusLabel: statusDisplayLabelForSource(status),
      statusMessage,
      refreshState: refreshInFlight ? "refreshing" : refreshFailure || lastError ? "failed" : "idle",
      actionHint: card.actionHint ?? (status === "available" ? null : spec.actionHint ?? null),
      observedAt,
      refreshedAt: snapshot.generatedAt ?? null,
      refreshIntervalSeconds:
        spec.backgroundRefresh
          ? timing.refreshAfterSeconds
          : null,
      sourceLabel: card.sourceLabel?.trim() || sourceLabel,
      limitations: limitations.slice(0, 24),
      windows: card.windows ?? [],
      facts: card.facts ?? [],
      ...(breakdowns ? { breakdowns } : {}),
      ...(card.absorbProviders?.length ? { absorbProviders: card.absorbProviders } : {}),
      ...(card.order !== undefined || spec.order !== undefined ? { order: card.order ?? spec.order } : {}),
    };
  });
}

async function evaluateConfiguredSourceCards(
  spec: ConfiguredUsageSourceSpec,
  nowIso: string,
  httpTimeoutMs: number,
  forceRefresh: boolean,
): Promise<UsageSourceCard[]> {
  if (spec.kind === "card_file") return evaluateCardFileSource(spec, nowIso, forceRefresh);
  const card = await evaluateConfiguredSource(spec, nowIso, httpTimeoutMs);
  return [spec.order !== undefined ? { ...card, order: spec.order } : card];
}

const ABSORBABLE_STATUSES: ReadonlySet<UsageSourceStatus> = new Set([
  "available",
  "stale",
  "partial",
]);

function hasUsableUsageData(card: UsageSourceCard): boolean {
  return (
    card.windows.some(
      (window) =>
        window.used !== null ||
        window.limit !== null ||
        window.remaining !== null ||
        window.percentUsed !== null ||
        window.percentRemaining !== null,
    ) ||
    card.facts.some((fact) => Boolean(fact.value.trim())) ||
    Boolean(card.breakdowns?.some((breakdown) => breakdown.rows.length > 0))
  );
}

/**
 * Lets a richer card (e.g. an enterprise portal snapshot) replace Paseo's built-in quota card for
 * the same provider, so the provider is shown once with a single figure. Falls back to the built-in
 * card whenever the absorbing card has no usable data. Then applies the optional `order`.
 */
export function mergeAndOrderSourceCards(cards: UsageSourceCard[]): UsageSourceCard[] {
  let result = [...cards];
  for (const absorber of cards) {
    if (!absorber.absorbProviders?.length || !ABSORBABLE_STATUSES.has(absorber.status)) continue;
    if (!hasUsableUsageData(absorber)) continue;
    const absorbed = result.filter(
      (c) => c !== absorber && c.id.startsWith("paseo-") && c.provider !== null && absorber.absorbProviders!.includes(c.provider),
    );
    if (absorbed.length === 0) continue;
    result = result.filter((c) => !absorbed.includes(c));
  }
  return result
    .map((card, index) => ({ card, index }))
    .sort((a, b) => {
      const ao = a.card.order ?? Number.POSITIVE_INFINITY;
      const bo = b.card.order ?? Number.POSITIVE_INFINITY;
      return ao === bo ? a.index - b.index : ao - bo;
    })
    .map(({ card }) => card);
}

async function evaluateConfiguredSource(
  spec: ConfiguredUsageSourceSpec,
  nowIso: string,
  httpTimeoutMs = HTTP_TIMEOUT_MS,
): Promise<UsageSourceCard> {
  const category: UsageSourceCategory =
    spec.category ??
    (spec.kind === "litellm_key_info" ? "gateway_budget" : "enterprise_portal");
  const baseSourceLabel =
    spec.sourceLabel?.trim() ||
    (spec.kind === "litellm_key_info" ? "本地密钥直连 API (/key/info)" : "外部配额接口");
  const baseLimitations = Array.isArray(spec.limitations) ? [...spec.limitations] : [];

  const { key, missingConfiguredKey } = readSecretKeyMaterial(spec);
  if (missingConfiguredKey) {
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status: "expired_auth",
      statusLabel: statusDisplayLabelForSource("expired_auth"),
      statusMessage: "本机尚未找到已配置的 API 密钥文件或环境变量。",
      actionHint:
        spec.actionHint ??
        "请确认本机密钥文件存在且当前用户可读，然后点击右上角「刷新」。",
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations: baseLimitations,
      windows: [],
      facts: [],
    };
  }

  const headers: Record<string, string> = {};
  if (key) {
    const scheme = spec.authScheme ?? "Bearer";
    if (scheme === "x-api-key") {
      headers["x-api-key"] = key;
    } else if (scheme === "Authorization") {
      headers.Authorization = key;
    } else {
      headers.Authorization = `Bearer ${key}`;
    }
  }

  let resp: HttpProbeResponse;
  try {
    resp = await performSingleHttpGet(spec.url ?? "", headers, httpTimeoutMs);
    // Follow at most 1 same-host HTTPS trailing-slash canonicalization redirect (never cross-host or SSO)
    if (
      (resp.status === 301 || resp.status === 308) &&
      resp.location &&
      !isSsoRedirectLocation(resp.location)
    ) {
      const orig = new URL(spec.url ?? "");
      const nextUrl = new URL(resp.location, orig);
      if (nextUrl.hostname === orig.hostname && nextUrl.protocol === "https:") {
        resp = await performSingleHttpGet(nextUrl.toString(), headers, httpTimeoutMs);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Unsupported protocol:")) {
      return {
        id: spec.id,
        title: spec.title,
        subtitle: spec.subtitle ?? null,
        category,
        provider: spec.provider ?? null,
        status: "error",
        statusLabel: statusDisplayLabelForSource("error"),
        statusMessage: "数据源配置了不支持的协议（仅支持 http / https）。",
        actionHint: spec.actionHint ?? "请将数据源 URL 修改为 https:// 或 http:// 地址。",
        observedAt: nowIso,
        sourceLabel: baseSourceLabel,
        limitations: baseLimitations,
        windows: [],
        facts: [],
      };
    }
    const code =
      err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
        ? String((err as { code?: unknown }).code)
        : "";
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status: "offline",
      statusLabel: statusDisplayLabelForSource("offline"),
      statusMessage: code
        ? `当前网络无法连接该数据源（${code}）。`
        : "当前网络或企业内网连接不可达。",
      actionHint:
        spec.actionHint ?? "请检查企业内网 / VPN 连接状态后手动刷新。",
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations: baseLimitations,
      windows: [],
      facts: [],
    };
  }

  if (resp.status >= 300 && resp.status < 400) {
    const sso = isSsoRedirectLocation(resp.location);
    const status: UsageSourceStatus = sso ? "sso_required" : "unavailable";
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status,
      statusLabel: statusDisplayLabelForSource(status),
      statusMessage: sso
        ? "该服务要求浏览器交互式企业 SSO 登录，未暴露免 Cookie 直连 API 会话。"
        : `服务端返回重定向（HTTP ${resp.status}）。`,
      actionHint:
        spec.actionHint ??
        (sso
          ? "遵循安全与隐私边界，插件不提取浏览器 Cookie；如平台支持个人 API Token，可在 usage-sources.json 配置 keyFile 或 keyEnv。"
          : null),
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations: baseLimitations,
      windows: [],
      facts: [],
    };
  }

  if (resp.status === 401) {
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status: "expired_auth",
      statusLabel: statusDisplayLabelForSource("expired_auth"),
      statusMessage: key
        ? "配置的访问令牌已过期或被拒绝（HTTP 401）。"
        : "接口要求身份认证令牌（HTTP 401），当前未配置可用 API Token。",
      actionHint:
        spec.actionHint ??
        "如该平台提供官方个人 API Token，可在本机 usage-sources.json 中配置 keyFile / keyEnv 后点击刷新；插件不会提取浏览器登录 Cookie。",
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations: baseLimitations,
      windows: [],
      facts: [],
    };
  }

  if (resp.status === 403) {
    const proxyBlocked =
      resp.bodyText.includes("ACCESS DENIED") || resp.bodyText.includes("PROXY_DENY");
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status: "permission_denied",
      statusLabel: statusDisplayLabelForSource("permission_denied"),
      statusMessage: proxyBlocked
        ? "请求被代理策略拦截（HTTP 403）。"
        : "当前账号或令牌无权访问该配额接口（HTTP 403）。",
      actionHint: spec.actionHint ?? "请确认账号权限组或代理策略是否已开通。",
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations: baseLimitations,
      windows: [],
      facts: [],
    };
  }

  if (resp.status < 200 || resp.status >= 300) {
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status: "error",
      statusLabel: statusDisplayLabelForSource("error"),
      statusMessage: `接口返回异常状态码（HTTP ${resp.status}）。`,
      actionHint: spec.actionHint ?? null,
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations: baseLimitations,
      windows: [],
      facts: [],
    };
  }

  const ctype = (resp.contentType || "").toLowerCase();
  if (ctype.includes("text/html") || resp.bodyText.trimStart().startsWith("<!DOCTYPE")) {
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status: "sso_required",
      statusLabel: statusDisplayLabelForSource("sso_required"),
      statusMessage: "接口返回了前端登录页 HTML 而非结构化配额 JSON（受交互式 SSO 保护）。",
      actionHint:
        spec.actionHint ??
        "遵循安全边界不抓取网页或提取浏览器 Cookie；若后续开通 Bearer API Token 可在 usage-sources.json 配置后直连。",
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations: baseLimitations,
      windows: [],
      facts: [],
    };
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(resp.bodyText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Non-object JSON");
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status: "error",
      statusLabel: statusDisplayLabelForSource("error"),
      statusMessage: "接口响应不是有效的 JSON 对象。",
      actionHint: spec.actionHint ?? null,
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations: baseLimitations,
      windows: [],
      facts: [],
    };
  }

  if (spec.kind === "litellm_key_info") {
    const info =
      payload.info && typeof payload.info === "object" && !Array.isArray(payload.info)
        ? (payload.info as Record<string, unknown>)
        : payload;
    const spend = finiteNonNegative(info.spend);
    const maxBudget = finiteNonNegative(info.max_budget);
    const hasLimit = maxBudget !== null && maxBudget > 0;
    const remaining =
      hasLimit && spend !== null ? roundMetric(Math.max(0, maxBudget - spend), 2) : null;
    const pctUsed =
      hasLimit && spend !== null ? roundMetric((spend / maxBudget) * 100, 1) : null;
    const pctRemaining =
      pctUsed !== null ? roundMetric(Math.max(0, 100 - Math.min(100, pctUsed)), 1) : null;
    const periodLabel =
      normalizeDurationLabel(
        typeof info.budget_duration === "string" ? info.budget_duration : null,
      ) ??
      spec.periodLabel ??
      null;
    const resetsAt =
      typeof info.budget_reset_at === "string" && info.budget_reset_at.trim()
        ? info.budget_reset_at.trim()
        : null;
    const unit = normalizeUnitLabel(
      typeof info.currency === "string" ? info.currency : (spec.unit ?? "预算单位"),
    );

    const windows: UsageQuotaWindow[] = [];
    if (spend !== null || maxBudget !== null) {
      windows.push({
        id: "key_budget",
        label: periodLabel ? `${periodLabel}额度` : "密钥预算额度",
        used: spend !== null ? roundMetric(spend, 2) : null,
        limit: hasLimit ? roundMetric(maxBudget, 2) : null,
        remaining,
        percentUsed: pctUsed,
        percentRemaining: pctRemaining,
        unit,
        periodLabel,
        resetsAt,
        tone: resolveToneFromUsedPercent(pctUsed),
      });
    }

    const facts: UsageDetailFact[] = [];
    const rpm = finiteNonNegative(info.rpm_limit);
    const tpm = finiteNonNegative(info.tpm_limit);
    if (rpm !== null && rpm > 0) {
      facts.push({ id: "rpm", label: "速率上限 (RPM)", value: `${rpm} / 分钟` });
    }
    if (tpm !== null && tpm > 0) {
      facts.push({ id: "tpm", label: "吞吐上限 (TPM)", value: `${tpm.toLocaleString()} tok/分` });
    }
    if (Array.isArray(info.models) && info.models.length > 0) {
      facts.push({ id: "models", label: "授权模型范围", value: `${info.models.length} 个模型条目` });
    }
    if (info.model_spend && typeof info.model_spend === "object" && !Array.isArray(info.model_spend)) {
      const entries = Object.entries(info.model_spend as Record<string, unknown>)
        .map(([k, v]) => ({ model: k.trim(), spendVal: finiteNonNegative(v) }))
        .filter((e): e is { model: string; spendVal: number } => Boolean(e.model) && e.spendVal !== null && e.spendVal > 0)
        .sort((a, b) => b.spendVal - a.spendVal)
        .slice(0, 4);
      for (const entry of entries) {
        facts.push({
          id: `model_spend_${entry.model}`,
          label: `模型 ${entry.model}`,
          value: `${roundMetric(entry.spendVal, 2)} ${unit}`,
        });
      }
    }
    if (typeof info.expires === "string" && info.expires.trim()) {
      facts.push({ id: "expires", label: "密钥到期", value: info.expires.trim() });
    }

    const status: UsageSourceStatus = windows.length > 0 || facts.length > 0 ? "available" : "empty";
    return {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      category,
      provider: spec.provider ?? null,
      status,
      statusLabel: statusDisplayLabelForSource(status),
      statusMessage: status === "empty" ? "接口未返回可用预算字段。" : null,
      observedAt: nowIso,
      sourceLabel: baseSourceLabel,
      limitations:
        baseLimitations.length > 0
          ? baseLimitations
          : ["仅展示该本地 API 密钥自身的累计消耗与周期上限，仅在打开或手动刷新时拉取。"],
      windows,
      facts,
    };
  }

  // Generic `http_json` adapter: parse only genuinely supplied fields without inventing totals
  const windows: UsageQuotaWindow[] = [];
  const facts: UsageDetailFact[] = [];

  if (Array.isArray(payload.windows)) {
    for (let i = 0; i < payload.windows.length; i += 1) {
      const rawW = payload.windows[i];
      if (!rawW || typeof rawW !== "object") continue;
      const w = rawW as Record<string, unknown>;
      const used = finiteNonNegative(w.used ?? w.spend);
      const limit = finiteNonNegative(w.limit ?? w.quota ?? w.max_budget);
      const remaining =
        finiteNonNegative(w.remaining) ??
        (limit !== null && limit > 0 && used !== null ? roundMetric(Math.max(0, limit - used), 2) : null);
      const pctUsed =
        finiteNonNegative(w.percentUsed ?? w.usedPct) ??
        (limit !== null && limit > 0 && used !== null ? roundMetric((used / limit) * 100, 1) : null);
      const pctRem =
        finiteNonNegative(w.percentRemaining ?? w.remainingPct) ??
        (pctUsed !== null ? roundMetric(Math.max(0, 100 - Math.min(100, pctUsed)), 1) : null);
      windows.push({
        id: typeof w.id === "string" && w.id ? w.id : `win-${i + 1}`,
        label: typeof w.label === "string" && w.label ? w.label : `配额窗口 ${i + 1}`,
        used,
        limit,
        remaining,
        percentUsed: pctUsed,
        percentRemaining: pctRem,
        unit: normalizeUnitLabel(typeof w.unit === "string" ? w.unit : spec.unit),
        periodLabel:
          normalizeDurationLabel(
            (w.period ?? w.duration ?? w.durationSeconds) as string | number | null | undefined,
          ) ??
          spec.periodLabel ??
          null,
        resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
        tone: resolveToneFromUsedPercent(pctUsed),
      });
    }
  } else {
    const used = finiteNonNegative(payload.used ?? payload.spend ?? payload.consumed);
    const limit = finiteNonNegative(payload.limit ?? payload.quota ?? payload.max_budget ?? payload.budget);
    const remaining =
      finiteNonNegative(payload.remaining ?? payload.balance) ??
      (limit !== null && limit > 0 && used !== null ? roundMetric(Math.max(0, limit - used), 2) : null);
    const pctUsed =
      finiteNonNegative(payload.percentUsed ?? payload.usedPct) ??
      (limit !== null && limit > 0 && used !== null ? roundMetric((used / limit) * 100, 1) : null);
    const pctRem =
      finiteNonNegative(payload.percentRemaining ?? payload.remainingPct) ??
      (pctUsed !== null ? roundMetric(Math.max(0, 100 - Math.min(100, pctUsed)), 1) : null);
    if (used !== null || limit !== null || remaining !== null || pctUsed !== null || pctRem !== null) {
      windows.push({
        id: "primary",
        label: spec.periodLabel ? `${spec.periodLabel}额度` : "账户配额",
        used,
        limit,
        remaining,
        percentUsed: pctUsed,
        percentRemaining: pctRem,
        unit: normalizeUnitLabel(typeof payload.unit === "string" ? payload.unit : spec.unit),
        periodLabel:
          normalizeDurationLabel(
            (payload.period ?? payload.budget_duration) as string | number | null | undefined,
          ) ??
          spec.periodLabel ??
          null,
        resetsAt:
          typeof payload.resetsAt === "string"
            ? payload.resetsAt
            : typeof payload.reset_at === "string"
              ? payload.reset_at
              : null,
        tone: resolveToneFromUsedPercent(pctUsed),
      });
    }
  }

  const observedAt =
    typeof payload.observedAt === "string" && payload.observedAt.trim()
      ? payload.observedAt.trim()
      : nowIso;
  const status: UsageSourceStatus = windows.length > 0 || facts.length > 0 ? "available" : "empty";
  return {
    id: spec.id,
    title: spec.title,
    subtitle: spec.subtitle ?? null,
    category,
    provider: spec.provider ?? null,
    status,
    statusLabel: statusDisplayLabelForSource(status),
    statusMessage: status === "empty" ? "接口响应成功，但未包含已识别的用量或额度字段。" : null,
    observedAt,
    sourceLabel: baseSourceLabel,
    limitations: baseLimitations,
    windows,
    facts,
  };
}

function formatProviderTitle(sourceId: string, providerId: string | null | undefined): string {
  const key = (sourceId || providerId || "provider").toLowerCase();
  if (key.includes("copilot")) return "GitHub Copilot 配额";
  if (key.includes("openrouter")) return "OpenRouter 账户额度";
  if (key.includes("claude") || key.includes("anthropic")) return "Claude 用量窗口";
  if (key.includes("codex") || key.includes("openai")) return "Codex / OpenAI 用量窗口";
  if (key.includes("antigravity") || key.includes("gemini")) return "Gemini / Antigravity 配额";
  return `${sourceId || providerId || "Provider"} 配额`;
}

export interface PaseoProviderUsageWireItem {
  providerId?: string;
  displayName?: string;
  status?: string;
  planLabel?: string | null;
  sourceLabel?: string | null;
  fetchedAt?: string | null;
  nextRefreshAt?: string | null;
  windows?: NonNullable<PaseoUsageReportWireEntry["report"]>["windows"];
  balances?: NonNullable<PaseoUsageReportWireEntry["report"]>["balances"];
  details?: NonNullable<PaseoUsageReportWireEntry["report"]>["details"];
  error?: string | null;
}

export interface PaseoUsageApiLike {
  providers?: {
    listUsage?: (options?: { requestId?: string }) => Promise<unknown>;
  };
}

function parseProviderUnavailableProblem(
  rawError: string | null | undefined,
): NonNullable<PaseoUsageReportWireEntry["report"]>["problem"] {
  const errText = typeof rawError === "string" ? rawError.trim() : "";
  if (!errText) return null;
  if (/^login expired\b/i.test(errText)) {
    return { kind: "expired", detail: errText };
  }
  const rejectedMatch = /^login rejected \(http (\d+)\)/i.exec(errText);
  if (rejectedMatch) {
    return { kind: "rejected", status: Number(rejectedMatch[1]) };
  }
  return { kind: "no_quota", detail: errText };
}

function normalizePaseoSdkUsageResponse(raw: unknown): PaseoUsageReportWireEntry[] | null {
  if (Array.isArray(raw)) {
    return raw as PaseoUsageReportWireEntry[];
  }
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as {
    fetchedAt?: unknown;
    providers?: unknown;
    reports?: unknown;
  };
  if (Array.isArray(obj.reports)) {
    return obj.reports as PaseoUsageReportWireEntry[];
  }
  if (!Array.isArray(obj.providers)) {
    return null;
  }
  const topFetchedAt =
    typeof obj.fetchedAt === "string" && obj.fetchedAt.trim() ? obj.fetchedAt.trim() : null;
  const countsByProviderId = new Map<string, number>();
  for (const item of obj.providers) {
    if (!item || typeof item !== "object") continue;
    const pid =
      typeof (item as PaseoProviderUsageWireItem).providerId === "string" &&
      (item as PaseoProviderUsageWireItem).providerId!.trim()
        ? (item as PaseoProviderUsageWireItem).providerId!.trim()
        : "provider";
    countsByProviderId.set(pid, (countsByProviderId.get(pid) ?? 0) + 1);
  }
  const seenByProviderId = new Map<string, number>();
  const entries: PaseoUsageReportWireEntry[] = [];
  for (const rawItem of obj.providers) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const p = rawItem as PaseoProviderUsageWireItem;
    const pid =
      typeof p.providerId === "string" && p.providerId.trim() ? p.providerId.trim() : "provider";
    const occurrence = (seenByProviderId.get(pid) ?? 0) + 1;
    seenByProviderId.set(pid, occurrence);
    const id = (countsByProviderId.get(pid) ?? 0) > 1 ? `${pid}:${occurrence}` : pid;
    const itemFetchedAt =
      (typeof p.fetchedAt === "string" && p.fetchedAt.trim()) || topFetchedAt || null;
    const displayLabel =
      (typeof p.sourceLabel === "string" && p.sourceLabel.trim()) ||
      (typeof p.displayName === "string" && p.displayName.trim()) ||
      null;
    const status = typeof p.status === "string" ? p.status : "unavailable";
    let report: PaseoUsageReportWireEntry["report"];
    if (status === "available") {
      report = {
        status: "available",
        planLabel: typeof p.planLabel === "string" ? p.planLabel : null,
        observedAt: itemFetchedAt,
        providerId: pid,
        windows: Array.isArray(p.windows) ? p.windows : [],
        balances: Array.isArray(p.balances) ? p.balances : [],
        details: Array.isArray(p.details) ? p.details : [],
      };
    } else if (status === "error") {
      report = {
        status: "error",
        providerId: pid,
        error: typeof p.error === "string" ? p.error : "",
      };
    } else {
      report = {
        status: "unavailable",
        providerId: pid,
        problem: parseProviderUnavailableProblem(p.error),
      };
    }
    entries.push({
      id,
      sourceId: pid,
      providerId: pid,
      sourceLabel: displayLabel,
      fetchedAt: itemFetchedAt,
      observedAt: itemFetchedAt,
      error: typeof p.error === "string" ? p.error : null,
      report,
    });
  }
  return entries;
}

interface RawPaseoUsageResult {
  entries: PaseoUsageReportWireEntry[];
  timedOut: boolean;
  timedOutHard: boolean;
  failed: boolean;
  hadSource: boolean;
}

function buildPendingPaseoSourceCard(nowIso: string): UsageSourceCard {
  return {
    id: "paseo-host-pending",
    title: "Paseo 已登录提供方配额",
    subtitle: "GitHub Copilot 等宿主账号配额读取中",
    category: "allowance",
    provider: "paseo",
    status: "loading",
    statusLabel: statusDisplayLabelForSource("loading"),
    statusMessage:
      "Paseo 宿主正在向已登录模型提供方拉取实时配额（首次冷启动约需 5–12 秒），完成后将自动补齐。",
    actionHint: "保持当前页面打开即可自动更新，也可稍后点击右上角「刷新」。",
    observedAt: nowIso,
    sourceLabel: "Paseo 内置用量源 (拉取中)",
    limitations: [
      "首屏响应预算内宿主配额请求仍在处理中，绝不静默省略提供方或写入残缺缓存。",
    ],
    windows: [],
    facts: [],
  };
}

function buildUnavailablePaseoSourceCard(
  nowIso: string,
  timedOutHard: boolean,
  failed = false,
): UsageSourceCard {
  const status: UsageSourceStatus = !timedOutHard && failed ? "error" : "unavailable";
  return {
    id: timedOutHard
      ? "paseo-host-timeout"
      : failed
        ? "paseo-host-error"
        : "paseo-host-unavailable",
    title: "Paseo 已登录提供方配额",
    subtitle: null,
    category: "allowance",
    provider: "paseo",
    status,
    statusLabel: timedOutHard ? "读取超时" : statusDisplayLabelForSource(status),
    statusMessage: timedOutHard
      ? "向 Paseo 宿主拉取已登录提供方实时配额超时，未写入缓存。"
      : failed
        ? "向 Paseo 宿主读取提供方配额出错，未返回有效实时报告。"
        : "当前未能从 Paseo 宿主读取提供方配额快照。",
    actionHint: "请点击右上角「刷新」重新向宿主拉取最新配额。",
    observedAt: nowIso,
    sourceLabel: "Paseo 内置用量源",
    limitations: [
      "仅展示提供方接口返回的真实状态，超时或失败时不伪造数值且不缓存残缺列表。",
    ],
    windows: [],
    facts: [],
  };
}

function stripStaleSourceLabelSuffix(sourceLabel: string): string {
  return sourceLabel.replace(/\s*·\s*(?:旧快照|过期缓存)$/, "");
}

function degradeStalePaseoCard(
  card: UsageSourceCard,
  reason: "syncing" | "hard_timeout" | "failed",
): UsageSourceCard {
  const cleanSourceLabel = stripStaleSourceLabelSuffix(card.sourceLabel);
  if (reason === "syncing") {
    const syncNote = "当前卡片展示上次成功采样的历史快照，实时刷新仍在进行中。";
    return {
      ...card,
      status: "stale",
      statusLabel: "旧快照（同步中）",
      statusMessage: "当前先展示上次成功采样的缓存快照，正在同步最新实时配额…",
      actionHint: "保持当前页面打开即可自动补齐最新配额，也可稍后手动刷新。",
      // Strictly preserve original `card.observedAt` so historical data is never misdated as fresh
      observedAt: card.observedAt,
      sourceLabel: `${cleanSourceLabel} · 旧快照`,
      limitations: card.limitations.includes(syncNote)
        ? card.limitations
        : [syncNote, ...card.limitations],
    };
  }

  const isTimeout = reason === "hard_timeout";
  const staleNote = isTimeout
    ? "本次向 Paseo 宿主刷新配额超时，保留上次采样快照仅供参考，非当前实时额度。"
    : "本次向 Paseo 宿主读取配额失败，保留上次采样快照仅供参考，非当前实时额度。";
  return {
    ...card,
    status: "stale",
    statusLabel: isTimeout ? "缓存已过期（刷新超时）" : "缓存已过期（刷新失败）",
    statusMessage: isTimeout
      ? "向 Paseo 宿主刷新实时配额超时，当前仅展示较早采样的缓存快照，非最新实时数据。"
      : "向 Paseo 宿主读取实时配额失败，当前仅展示较早采样的缓存快照，非最新实时数据。",
    actionHint: "请点击右上角「刷新」重新拉取最新实时配额。",
    // Strictly preserve original `card.observedAt`
    observedAt: card.observedAt,
    sourceLabel: `${cleanSourceLabel} · 过期缓存`,
    limitations: card.limitations.includes(staleNote)
      ? card.limitations
      : [staleNote, ...card.limitations],
  };
}

function resolvePaseoCardsObservedIso(cards: readonly UsageSourceCard[], fallbackIso: string): string {
  let latestMs = -Infinity;
  let latestIso: string | null = null;
  for (const c of cards) {
    if (!c.observedAt) continue;
    const ms = Date.parse(c.observedAt);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = c.observedAt;
    }
  }
  return latestIso ?? fallbackIso;
}

async function fetchRawPaseoUsageReports(
  paseoApi: PaseoUsageApiLike | null | undefined,
  timeoutMs: number,
  hardCeilingMs: number,
  nowMs: number,
  opts?: { forceRefresh?: boolean; isContinuation?: boolean },
): Promise<RawPaseoUsageResult> {
  const forceRefresh = Boolean(opts?.forceRefresh);
  const isContinuation = Boolean(opts?.isContinuation);
  const hookFn = testHooks?.listPaseoUsage ?? null;
  const sdkFn =
    !hookFn && paseoApi?.providers && typeof paseoApi.providers.listUsage === "function"
      ? () => paseoApi.providers!.listUsage!()
      : null;

  if (hookFn || sdkFn) {
    if (inFlightPaseoUsage) {
      const priorElapsedMs = Math.max(0, nowMs - inFlightPaseoUsage.startedAtMs);
      if (priorElapsedMs >= hardCeilingMs) {
        inFlightPaseoUsage.evicted = true;
        inFlightPaseoUsage = null;
        if (isContinuation && !forceRefresh) {
          return {
            entries: [],
            timedOut: true,
            timedOutHard: true,
            failed: false,
            hadSource: true,
          };
        }
      } else if (forceRefresh && !inFlightPaseoUsage.fromForceRefresh && priorElapsedMs > 0) {
        // An explicit manual refresh after an earlier soft-timeout should trigger a fresh query
        // rather than staying wedged behind an older non-refresh promise.
        inFlightPaseoUsage.evicted = true;
        inFlightPaseoUsage = null;
      }
    }

    let active = inFlightPaseoUsage;
    if (!active) {
      const startedAtMs = nowMs;
      const generation = paseoCacheGeneration;
      const rawPromise: Promise<{ entries: PaseoUsageReportWireEntry[]; failed: boolean }> =
        Promise.resolve()
          .then(() => (hookFn ? hookFn() : sdkFn!()))
          .then(
            (res) => {
              if (hookFn) {
                return { entries: Array.isArray(res) ? res : [], failed: false };
              }
              const normalized = normalizePaseoSdkUsageResponse(res);
              return normalized !== null
                ? { entries: normalized, failed: false }
                : { entries: [], failed: true };
            },
            () => ({ entries: [], failed: true }),
          );
      const tracked = {
        startedAtMs,
        generation,
        fromForceRefresh: forceRefresh,
        evicted: false,
        promise: rawPromise,
      };
      inFlightPaseoUsage = tracked;
      active = tracked;
      void rawPromise.then((settled) => {
        if (inFlightPaseoUsage === tracked) {
          inFlightPaseoUsage = null;
        }
        if (!settled.failed && !tracked.evicted && tracked.generation === paseoCacheGeneration) {
          const settleNowMs = testHooks?.now ? testHooks.now() : Date.now();
          const settleIso = new Date(settleNowMs).toISOString();
          const lateCards = settled.entries
            .map((entry) => mapPaseoUsageReportToCard(entry, settleIso))
            .filter((c): c is UsageSourceCard => c !== null);
          lastKnownPaseoState = {
            observedAtIso: resolvePaseoCardsObservedIso(lateCards, settleIso),
            cards: lateCards,
          };
          paseoSourcesCache = {
            atMs: settleNowMs,
            cards: lateCards,
          };
        }
      });
    }

    const remainingHardMs = Math.max(1, hardCeilingMs - Math.max(0, nowMs - active.startedAtMs));
    const effectiveWaitMs = Math.max(1, Math.min(timeoutMs, remainingHardMs));
    let timer: ReturnType<typeof setTimeout> | null = null;
    let raced: { entries: PaseoUsageReportWireEntry[]; failed: boolean } | "timeout";
    try {
      raced = await Promise.race([
        active.promise,
        new Promise<"timeout">((resolve) => {
          // Keep this short, bounded race timer ref'd while actively awaited:
          // `clearTimeout` always runs in `finally`, and calling `.unref()` allows
          // Node's event loop to drain prematurely when `active.promise` has no OS handle.
          timer = setTimeout(() => {
            resolve("timeout");
          }, effectiveWaitMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (raced === "timeout") {
      const currentMs = testHooks?.now ? testHooks.now() : Date.now();
      const totalElapsedMs = Math.max(0, currentMs - active.startedAtMs);
      const isHard = totalElapsedMs >= hardCeilingMs || effectiveWaitMs >= remainingHardMs;
      if (isHard) {
        active.evicted = true;
        if (inFlightPaseoUsage === active) {
          inFlightPaseoUsage = null;
        }
      }
      return {
        entries: [],
        timedOut: true,
        timedOutHard: isHard,
        failed: false,
        hadSource: true,
      };
    }

    if (!raced.failed) {
      return {
        entries: raced.entries,
        timedOut: false,
        timedOutHard: false,
        failed: false,
        hadSource: true,
      };
    }

    // Authoritative in-process Paseo SDK (`ctx.paseo.providers.listUsage`) or test hook failed:
    // never fall through to `paseo usage ls --json` (which would either return unrefreshed host
    // cache as fresh `"available"` or drop `hadSource: true` when the CLI binary is absent).
    return {
      entries: [],
      timedOut: false,
      timedOutHard: false,
      failed: true,
      hadSource: true,
    };
  }

  if (isHermeticTestRuntime()) {
    return {
      entries: [],
      timedOut: false,
      timedOutHard: false,
      failed: false,
      hadSource: false,
    };
  }
  const paseoCli = locatePaseoCli();
  if (!paseoCli) {
    return {
      entries: [],
      timedOut: false,
      timedOutHard: false,
      failed: false,
      hadSource: false,
    };
  }
  const cliTimeoutMs = Math.max(1, Math.min(timeoutMs, hardCeilingMs));
  const needsFreshCliFetch = forceRefresh || lastKnownPaseoState !== null;
  const cliArgs = needsFreshCliFetch
    ? ["usage", "ls", "--refresh", "--json"]
    : ["usage", "ls", "--json"];
  try {
    const { stdout } = await runSilent(paseoCli, cliArgs, { timeoutMs: cliTimeoutMs });
    const parsed = JSON.parse(stdout);
    const normalized = normalizePaseoSdkUsageResponse(parsed);
    if (normalized === null) {
      return {
        entries: [],
        timedOut: false,
        timedOutHard: false,
        failed: true,
        hadSource: true,
      };
    }
    return {
      entries: normalized,
      timedOut: false,
      timedOutHard: false,
      failed: false,
      hadSource: true,
    };
  } catch (err) {
    const isCliTimeout = Boolean(
      err &&
        typeof err === "object" &&
        ((err as { killed?: unknown }).killed === true ||
          (err as { code?: unknown }).code === "ETIMEDOUT" ||
          /timed?\s*out/i.test(String((err as { message?: unknown }).message ?? ""))),
    );
    return {
      entries: [],
      timedOut: isCliTimeout,
      timedOutHard: isCliTimeout,
      failed: !isCliTimeout,
      hadSource: true,
    };
  }
}

function mapPaseoUsageReportToCard(
  entry: PaseoUsageReportWireEntry,
  nowIso: string,
): UsageSourceCard | null {
  const sourceId = typeof entry.sourceId === "string" ? entry.sourceId.trim() : "";
  if (SELF_USAGE_SOURCE_IDS.has(sourceId)) return null;
  const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `paseo:${sourceId || "report"}`;
  const rep = entry.report ?? null;
  const providerId = rep?.providerId ?? entry.providerId ?? (sourceId || null);
  const title = formatProviderTitle(sourceId, providerId);
  const subtitle =
    typeof rep?.planLabel === "string" && rep.planLabel.trim() ? rep.planLabel.trim() : null;
  const observedAt =
    (typeof rep?.observedAt === "string" && rep.observedAt.trim()) ||
    (typeof entry.fetchedAt === "string" && entry.fetchedAt.trim()) ||
    (typeof entry.observedAt === "string" && entry.observedAt.trim()) ||
    (typeof entry.successfulAt === "string" && entry.successfulAt.trim()) ||
    nowIso;
  const sourceLabel = `Paseo 内置用量源 (${sourceId || "host"})`;

  if (!rep) {
    const status: UsageSourceStatus = entry.error ? "error" : "unavailable";
    return {
      id: `paseo-${id}`,
      title,
      subtitle,
      category: "allowance",
      provider: providerId,
      status,
      statusLabel: statusDisplayLabelForSource(status),
      statusMessage: entry.error ? "读取宿主用量报告失败。" : "宿主暂未返回该提供方快照。",
      observedAt,
      sourceLabel,
      limitations: ["数据来自本机 Paseo 已登录提供方报告，仅显示提供方实际返回的百分比或余额。"],
      windows: [],
      facts: [],
    };
  }

  if (rep.status === "unavailable") {
    const probKind = rep.problem?.kind;
    let status: UsageSourceStatus = "unavailable";
    let statusMessage = "该提供方当前未返回可用额度。";
    if (probKind === "expired") {
      status = "expired_auth";
      statusMessage = "本地登录凭证已过期，请重新登录该提供方后刷新。";
    } else if (probKind === "rejected") {
      status = rep.problem?.status === 403 ? "permission_denied" : "expired_auth";
      statusMessage =
        rep.problem?.status === 403
          ? "提供方拒绝了额度查询权限（HTTP 403）。"
          : `提供方拒绝了当前凭证（HTTP ${rep.problem?.status ?? 401}）。`;
    } else if (probKind === "no_quota") {
      status = "empty";
      statusMessage = rep.problem?.detail || "当前订阅类型无独立配额上限。";
    }
    return {
      id: `paseo-${id}`,
      title,
      subtitle,
      category: "allowance",
      provider: providerId,
      status,
      statusLabel: statusDisplayLabelForSource(status),
      statusMessage,
      observedAt,
      sourceLabel,
      limitations: ["仅展示提供方接口返回的真实状态，不伪造额度。"],
      windows: [],
      facts: [],
    };
  }

  if (rep.status === "error") {
    return {
      id: `paseo-${id}`,
      title,
      subtitle,
      category: "allowance",
      provider: providerId,
      status: "error",
      statusLabel: statusDisplayLabelForSource("error"),
      statusMessage: "向提供方拉取实时配额时出错。",
      observedAt,
      sourceLabel,
      limitations: [],
      windows: [],
      facts: [],
    };
  }

  const windows: UsageQuotaWindow[] = [];
  for (const w of rep.windows || []) {
    const usedPct =
      typeof w.usedPct === "number" && Number.isFinite(w.usedPct)
        ? roundMetric(Math.max(0, w.usedPct), 1)
        : typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
          ? roundMetric(Math.max(0, 100 - w.remainingPct), 1)
          : null;
    const remPct =
      typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
        ? roundMetric(Math.max(0, w.remainingPct), 1)
        : usedPct !== null
          ? roundMetric(Math.max(0, 100 - Math.min(100, usedPct)), 1)
          : null;
    windows.push({
      id: w.id || "window",
      label:
        w.id === "premium_interactions"
          ? "高级请求配额 (Premium Requests)"
          : w.label || w.shortLabel || w.id || "配额窗口",
      used: null,
      limit: null,
      remaining: null,
      percentUsed: usedPct,
      percentRemaining: remPct,
      unit: "%",
      periodLabel:
        normalizeDurationLabel(w.durationSeconds ?? null) ??
        (w.id === "premium_interactions" ? "自然月周期" : null),
      resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
      tone: w.tone ?? resolveToneFromUsedPercent(usedPct),
    });
  }

  for (const b of rep.balances || []) {
    const used = finiteNonNegative(b.used);
    const limit = finiteNonNegative(b.limit);
    const remaining = finiteNonNegative(b.remaining);
    const pctUsed =
      limit !== null && limit > 0 && used !== null
        ? roundMetric((used / limit) * 100, 1)
        : limit !== null && limit > 0 && remaining !== null
          ? roundMetric(((limit - remaining) / limit) * 100, 1)
          : null;
    const pctRem =
      pctUsed !== null ? roundMetric(Math.max(0, 100 - Math.min(100, pctUsed)), 1) : null;
    windows.push({
      id: `bal:${b.id || "balance"}`,
      label: b.label || "账户余额",
      used,
      limit,
      remaining,
      percentUsed: pctUsed,
      percentRemaining: pctRem,
      unit: normalizeUnitLabel(b.unit),
      periodLabel: null,
      resetsAt: typeof b.resetsAt === "string" ? b.resetsAt : null,
      tone: b.tone ?? resolveToneFromUsedPercent(pctUsed),
    });
  }

  const facts: UsageDetailFact[] = [];
  for (const d of rep.details || []) {
    if (!d?.label || typeof d.value !== "string" || !d.value.trim()) continue;
    // Redact any raw email-like strings defensively so identity strings stay private
    if (d.value.includes("@")) continue;
    facts.push({
      id: d.id || d.label,
      label:
        d.id === "premium_remaining"
          ? "剩余高级额度"
          : d.id === "reset"
            ? "重置说明"
            : d.label,
      value: d.value.trim().slice(0, 120),
      ...(d.tone ? { tone: d.tone } : {}),
    });
  }

  const status: UsageSourceStatus = windows.length > 0 || facts.length > 0 ? "available" : "empty";
  return {
    id: `paseo-${id}`,
    title,
    subtitle,
    category: "allowance",
    provider: providerId,
    status,
    statusLabel: statusDisplayLabelForSource(status),
    statusMessage: null,
    observedAt,
    sourceLabel,
    limitations: [
      "仅展示提供方官方接口实际下发的配额窗口、百分比、余额或重置时间，未下发的具体限额数值不作估算。",
    ],
    windows,
    facts,
  };
}

function periodCutoffMs(period: UsagePeriodFilter, nowMs: number): number | null {
  if (period === "all") return null;
  if (period === "today") {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  if (period === "7d") return nowMs - 7 * 24 * 60 * 60_000;
  return nowMs - 30 * 24 * 60 * 60_000;
}

export function periodDisplayLabelZh(period: UsagePeriodFilter): string {
  switch (period) {
    case "today":
      return "今日（00:00 起）";
    case "7d":
      return "近 7 天";
    case "30d":
      return "近 30 天";
    case "all":
      return "全部已缓存会话";
  }
}

async function readSessionTurnsTelemetry(
  sessionUri: string,
  modifiedAt: string | null,
  isOngoing: boolean,
  dbRows: readonly ChatDbRow[],
  nowMs: number,
  liveFetchBudget: { remaining: number },
  endpointOptions?: Record<string, unknown>,
): Promise<{ turns: CachedTurnTelemetryEntry["turns"]; wasCachedHit: boolean }> {
  const modifiedKey = `${modifiedAt || "none"}|${isOngoing ? "1" : "0"}`;
  const cached = sessionTelemetryCache.get(sessionUri);
  if (cached && !isOngoing && cached.modifiedKey === modifiedKey) {
    return { turns: cached.turns, wasCachedHit: true };
  }
  if (
    cached &&
    isOngoing &&
    !cached.backedByTranscript &&
    cached.modifiedKey === modifiedKey &&
    nowMs >= cached.cachedAtMs &&
    nowMs - cached.cachedAtMs < ONGOING_AHP_DETAIL_CACHE_TTL_MS
  ) {
    return { turns: cached.turns, wasCachedHit: true };
  }

  let extracted: CachedTurnTelemetryEntry["turns"] = [];
  let backedByTranscript = false;
  let allSubchatsWarm = dbRows.length > 0;
  const stateDir = defaultCopilotSessionStateDir();
  const artificialDelayMs = testHooks?.perTranscriptArtificialDelayMs ?? 0;

  try {
    if (dbRows.length > 0) {
      const subRows = dbRows.slice(0, 3).filter((r) => Boolean(r.sdkSessionId));
      if (subRows.length === 0) {
        allSubchatsWarm = false;
      }
      for (const row of subRows) {
        if (!row.sdkSessionId) continue;
        if (artificialDelayMs > 0 && !cached) {
          await new Promise((resolve) => setTimeout(resolve, artificialDelayMs));
        }
        const snap = await scanSdkTranscriptTelemetryIncremental(row.sdkSessionId, {
          stateDir: stateDir ?? undefined,
          fallbackModel: row.modelId || null,
        });
        if (snap) {
          backedByTranscript = true;
          for (const t of snap.turns) {
            extracted.push({
              startedAtMs: t.startedAtMs,
              model: t.model || snap.model || row.modelId || null,
              credits: finiteNonNegative(t.credits),
              sessionCredits: finiteNonNegative(t.sessionCredits),
              inputTokens: finiteNonNegative(t.inputTokens),
              outputTokens: finiteNonNegative(t.outputTokens),
              cacheReadTokens: finiteNonNegative(t.cacheReadTokens),
            });
          }
        } else {
          allSubchatsWarm = false;
        }
      }
    } else {
      allSubchatsWarm = false;
    }
  } catch {
    allSubchatsWarm = false;
  }

  // Live AHP fallback for ongoing or DB-unmapped sessions whose turn usage only lives in AHP memory
  if (
    extracted.length === 0 &&
    !backedByTranscript &&
    (isOngoing || dbRows.length === 0) &&
    liveFetchBudget.remaining > 0
  ) {
    liveFetchBudget.remaining -= 1;
    try {
      const detailRes = await fetchSessionDetail(sessionUri, {
        turns: 25,
        endpointOptions,
      });
      for (const t of detailRes.detail.turns || []) {
        const startedMs = t.startedAt ? Date.parse(t.startedAt) : NaN;
        extracted.push({
          startedAtMs: Number.isFinite(startedMs) ? startedMs : null,
          model: t.model || detailRes.detail.model || null,
          credits: finiteNonNegative(t.usage?.credits),
          sessionCredits: finiteNonNegative(t.usage?.sessionCredits),
          inputTokens: finiteNonNegative(t.usage?.inputTokens),
          outputTokens: finiteNonNegative(t.usage?.outputTokens),
          cacheReadTokens: finiteNonNegative(t.usage?.cacheReadTokens),
        });
      }
    } catch {
      // Ignore transient detail fetch failure
    }
  }

  setBoundedMapEntry(
    sessionTelemetryCache,
    sessionUri,
    {
      modifiedKey,
      cachedAtMs: nowMs,
      backedByTranscript,
      turns: extracted,
    },
    MAX_SESSION_USAGE_CACHE_ENTRIES,
  );
  return { turns: extracted, wasCachedHit: Boolean(cached && allSubchatsWarm) };
}

export async function collectLocalSessionTelemetry(
  period: UsagePeriodFilter,
  workspacePath: string | null,
  nowMs = Date.now(),
  endpointOptions?: Record<string, unknown>,
): Promise<LocalSessionTelemetrySummary> {
  if (testHooks?.collectLocalTelemetry) {
    return testHooks.collectLocalTelemetry(period, workspacePath, nowMs);
  }
  const nowIso = new Date(nowMs).toISOString();
  const cutoffMs = periodCutoffMs(period, nowMs);
  const workspaceNorm = workspacePath ? normalizePathForMatch(workspacePath) : null;

  let listRes;
  try {
    listRes = await fetchBridgeSessions({
      active: false,
      all: true,
      includeArchived: true,
      updateLastLs: false,
      endpointOptions,
    });
  } catch (err) {
    if (isHostUnavailableError(err)) {
      return {
        period,
        periodLabel: periodDisplayLabelZh(period),
        hostConnected: false,
        fallbackMode: false,
        completeness: "complete",
        targetSessions: 0,
        scannedSessions: 0,
        deferredSessions: 0,
        coveredRangeStartAt: null,
        coveredRangeEndAt: null,
        matchedSessions: 0,
        activeSessions: 0,
        totalTurns: 0,
        totalCredits: null,
        totalInputTokens: null,
        totalOutputTokens: null,
        totalCacheReadTokens: null,
        byModel: [],
        byWorkspace: [],
        observedAt: nowIso,
        limitations: [
          "VS Code Agent Host 当前未连接，无法读取本机实时会话统计。",
        ],
      };
    }
    throw err;
  }

  const agyRuns = scanRecentAgyRuns(nowMs);
  const mappedSessions = mapSessionSummariesWithClaims(listRes.sessions, agyRuns, nowMs, {
    authoritativeHost: !listRes.fallback,
  });
  const scopedSessions = workspaceNorm
    ? mappedSessions.filter(
        (s) => !s.workspaceless && normalizePathForMatch(s.folder) === workspaceNorm,
      )
    : mappedSessions;

  const candidateSessions = scopedSessions
    .filter((s) => {
      if (cutoffMs === null) return true;
      const activityMs = s.contentActivityAt
        ? Date.parse(s.contentActivityAt)
        : s.modifiedAt
          ? Date.parse(s.modifiedAt)
          : NaN;
      return !Number.isFinite(activityMs) || activityMs >= cutoffMs;
    })
    .sort((a, b) => {
      const am = Date.parse(a.contentActivityAt || a.modifiedAt || "");
      const bm = Date.parse(b.contentActivityAt || b.modifiedAt || "");
      return (Number.isFinite(bm) ? bm : 0) - (Number.isFinite(am) ? am : 0);
    })
    .slice(0, MAX_LOCAL_SESSIONS_TO_SCAN);

  // Single batched read-only SQLite lookup across all candidate sessions (< 5 ms cold, < 0.1 ms warm)
  const batchChatRows = await lookupBatchSessionChatsReadOnly(
    candidateSessions.map((s) => s.resource),
  );

  const liveBudget = { remaining: listRes.fallback ? 0 : MAX_LIVE_FALLBACK_DETAIL_FETCHES };
  const coldBudgetMs =
    typeof testHooks?.coldScanBudgetMs === "number" && testHooks.coldScanBudgetMs > 0
      ? testHooks.coldScanBudgetMs
      : DEFAULT_COLD_TELEMETRY_BUDGET_MS;
  const scanStartWallMs = Date.now();

  let scannedCount = 0;
  let coldScannedThisPass = 0;
  let deferredCount = 0;
  let coveredMinMs = Infinity;
  let coveredMaxMs = -Infinity;
  let matchedSessions = 0;
  let activeSessions = 0;
  let totalTurns = 0;
  let sumCredits = 0;
  let hasAnyCredits = false;
  let sumIn = 0;
  let hasAnyInputTokens = false;
  let sumOut = 0;
  let hasAnyOutputTokens = false;
  let sumCache = 0;
  let hasAnyCacheReadTokens = false;

  const extractSafeFolderSegments = (rawFolder: string | null | undefined): string[] => {
    if (!rawFolder || rawFolder === "(workspaceless)") return [];
    const parts = rawFolder
      .replace(/\\/g, "/")
      .split("/")
      .map((seg) => seg.trim())
      .filter((seg) => Boolean(seg) && !/^[A-Za-z]:$/.test(seg));
    // Strip OS home directory prefix (`Users/<user>` or `home/<user>`) so disambiguation never leaks local usernames
    const usersIdx = parts.findIndex((p) => /^(users|home)$/i.test(p));
    if (usersIdx >= 0 && usersIdx + 2 <= parts.length) {
      return parts.slice(usersIdx + 2);
    }
    return parts;
  };

  const modelAgg = new Map<
    string,
    {
      model: string;
      provider: string;
      sessions: Set<string>;
      turnCount: number;
      credits: number;
      hasCredits: boolean;
      inputTokens: number;
      hasInputTokens: boolean;
      outputTokens: number;
      hasOutputTokens: boolean;
      cacheReadTokens: number;
      hasCacheReadTokens: boolean;
      lastUsedMs: number;
    }
  >();

  const wsAgg = new Map<
    string,
    {
      baseLabel: string;
      parentLabel: string | null;
      workspaceless: boolean;
      sessions: Set<string>;
      activeSessions: Set<string>;
      turnCount: number;
      credits: number;
      hasCredits: boolean;
      inputTokens: number;
      hasInputTokens: boolean;
      outputTokens: number;
      hasOutputTokens: boolean;
      lastUsedMs: number;
    }
  >();

  for (const s of candidateSessions) {
    const isAlreadyCached = sessionTelemetryCache.has(s.resource);
    if (
      !isAlreadyCached &&
      coldScannedThisPass >= 1 &&
      Date.now() - scanStartWallMs >= coldBudgetMs
    ) {
      deferredCount += 1;
      continue;
    }

    const ongoing =
      typeof s.active === "boolean"
        ? s.active
        : computeSessionOngoing({ statusKey: s.statusKey, chats: s.chats, health: s.health });
    const dbRows = batchChatRows.get(s.resource) ?? [];
    const contentRevision = s.contentActivityAt ?? s.modifiedAt;
    const { turns, wasCachedHit } = await readSessionTurnsTelemetry(
      s.resource,
      contentRevision,
      ongoing,
      dbRows,
      nowMs,
      liveBudget,
      endpointOptions,
    );
    scannedCount += 1;
    if (!wasCachedHit && !isAlreadyCached) {
      coldScannedThisPass += 1;
    }
    const sessionModMs = contentRevision ? Date.parse(contentRevision) : NaN;
    if (Number.isFinite(sessionModMs)) {
      if (sessionModMs < coveredMinMs) coveredMinMs = sessionModMs;
      if (sessionModMs > coveredMaxMs) coveredMaxMs = sessionModMs;
    }
    const inWindowTurns = turns.filter((t) => {
      if (cutoffMs === null) return true;
      if (t.startedAtMs !== null) return t.startedAtMs >= cutoffMs;
      return Number.isFinite(sessionModMs) ? sessionModMs >= cutoffMs : false;
    });

    if (inWindowTurns.length === 0 && cutoffMs !== null) {
      if (!Number.isFinite(sessionModMs) || sessionModMs < cutoffMs) {
        continue;
      }
    }

    matchedSessions += 1;
    if (ongoing) activeSessions += 1;

    // Session credit rollup: max(latest sessionCredits when period==='all', sum of turn credits)
    let sessTurnCredits = 0;
    let sessHasCredits = false;
    let sessLatestTotalCredits: number | null = null;
    for (const t of inWindowTurns) {
      if (t.credits !== null) {
        sessTurnCredits += t.credits;
        sessHasCredits = true;
      }
      if (period === "all" && t.sessionCredits !== null) {
        sessLatestTotalCredits = Math.max(sessLatestTotalCredits ?? 0, t.sessionCredits);
      }
    }
    const effectiveSessionCredits =
      sessLatestTotalCredits !== null || sessHasCredits
        ? Math.max(sessLatestTotalCredits ?? 0, sessHasCredits ? sessTurnCredits : 0)
        : null;
    if (effectiveSessionCredits !== null) {
      sumCredits += effectiveSessionCredits;
      hasAnyCredits = true;
    }

    const wsKey = s.workspaceless
      ? "__workspaceless__"
      : normalizePathForMatch(s.folder || s.folderName || "workspace");
    const safeSegs = s.workspaceless ? [] : extractSafeFolderSegments(s.folder);
    const wsBaseLabel = s.workspaceless
      ? "无工作区对话"
      : (s.folderName || safeSegs[safeSegs.length - 1] || "工作区");
    const wsParentLabel =
      !s.workspaceless && safeSegs.length >= 2 ? safeSegs[safeSegs.length - 2] : null;
    let wsEntry = wsAgg.get(wsKey);
    if (!wsEntry) {
      wsEntry = {
        baseLabel: wsBaseLabel,
        parentLabel: wsParentLabel,
        workspaceless: s.workspaceless,
        sessions: new Set(),
        activeSessions: new Set(),
        turnCount: 0,
        credits: 0,
        hasCredits: false,
        inputTokens: 0,
        hasInputTokens: false,
        outputTokens: 0,
        hasOutputTokens: false,
        lastUsedMs: 0,
      };
      wsAgg.set(wsKey, wsEntry);
    }
    wsEntry.sessions.add(s.resource);
    if (ongoing) wsEntry.activeSessions.add(s.resource);
    if (Number.isFinite(sessionModMs) && sessionModMs > wsEntry.lastUsedMs) {
      wsEntry.lastUsedMs = sessionModMs;
    }
    if (effectiveSessionCredits !== null) {
      wsEntry.credits += effectiveSessionCredits;
      wsEntry.hasCredits = true;
    }

    if (inWindowTurns.length === 0) {
      const fallbackModel = s.model || "(未记录模型)";
      const mKey = `${s.provider}::${fallbackModel}`;
      let mEntry = modelAgg.get(mKey);
      if (!mEntry) {
        mEntry = {
          model: fallbackModel,
          provider: s.provider,
          sessions: new Set(),
          turnCount: 0,
          credits: 0,
          hasCredits: false,
          inputTokens: 0,
          hasInputTokens: false,
          outputTokens: 0,
          hasOutputTokens: false,
          cacheReadTokens: 0,
          hasCacheReadTokens: false,
          lastUsedMs: 0,
        };
        modelAgg.set(mKey, mEntry);
      }
      mEntry.sessions.add(s.resource);
      if (Number.isFinite(sessionModMs) && sessionModMs > mEntry.lastUsedMs) {
        mEntry.lastUsedMs = sessionModMs;
      }
      continue;
    }

    for (const t of inWindowTurns) {
      totalTurns += 1;
      wsEntry.turnCount += 1;
      const modelName = t.model || s.model || "(未记录模型)";
      const mKey = `${s.provider}::${modelName}`;
      let mEntry = modelAgg.get(mKey);
      if (!mEntry) {
        mEntry = {
          model: modelName,
          provider: s.provider,
          sessions: new Set(),
          turnCount: 0,
          credits: 0,
          hasCredits: false,
          inputTokens: 0,
          hasInputTokens: false,
          outputTokens: 0,
          hasOutputTokens: false,
          cacheReadTokens: 0,
          hasCacheReadTokens: false,
          lastUsedMs: 0,
        };
        modelAgg.set(mKey, mEntry);
      }
      mEntry.sessions.add(s.resource);
      mEntry.turnCount += 1;
      const refMs = t.startedAtMs ?? (Number.isFinite(sessionModMs) ? sessionModMs : 0);
      if (refMs > mEntry.lastUsedMs) mEntry.lastUsedMs = refMs;

      if (t.credits !== null) {
        mEntry.credits += t.credits;
        mEntry.hasCredits = true;
      }
      if (t.inputTokens !== null) {
        sumIn += t.inputTokens;
        hasAnyInputTokens = true;
        mEntry.inputTokens += t.inputTokens;
        mEntry.hasInputTokens = true;
        wsEntry.inputTokens += t.inputTokens;
        wsEntry.hasInputTokens = true;
      }
      if (t.outputTokens !== null) {
        sumOut += t.outputTokens;
        hasAnyOutputTokens = true;
        mEntry.outputTokens += t.outputTokens;
        mEntry.hasOutputTokens = true;
        wsEntry.outputTokens += t.outputTokens;
        wsEntry.hasOutputTokens = true;
      }
      if (t.cacheReadTokens !== null) {
        sumCache += t.cacheReadTokens;
        hasAnyCacheReadTokens = true;
        mEntry.cacheReadTokens += t.cacheReadTokens;
        mEntry.hasCacheReadTokens = true;
      }
    }
  }

  const byModel: LocalModelUsageRow[] = [...modelAgg.values()]
    .sort((a, b) => {
      if (b.credits !== a.credits) return b.credits - a.credits;
      if (b.turnCount !== a.turnCount) return b.turnCount - a.turnCount;
      return b.lastUsedMs - a.lastUsedMs;
    })
    .map((m) => ({
      model: m.model,
      provider: m.provider,
      sessionCount: m.sessions.size,
      turnCount: m.turnCount,
      credits: m.hasCredits ? roundMetric(m.credits, 2) : null,
      inputTokens: m.hasInputTokens ? Math.round(m.inputTokens) : null,
      outputTokens: m.hasOutputTokens ? Math.round(m.outputTokens) : null,
      cacheReadTokens: m.hasCacheReadTokens ? Math.round(m.cacheReadTokens) : null,
      lastUsedAt: m.lastUsedMs > 0 ? new Date(m.lastUsedMs).toISOString() : null,
    }));

  const wsValues = [...wsAgg.values()].sort((a, b) => {
    if (b.turnCount !== a.turnCount) return b.turnCount - a.turnCount;
    return b.lastUsedMs - a.lastUsedMs;
  });
  const baseLabelCounts = new Map<string, number>();
  for (const w of wsValues) {
    if (!w.workspaceless) {
      baseLabelCounts.set(w.baseLabel, (baseLabelCounts.get(w.baseLabel) ?? 0) + 1);
    }
  }
  const usedDisplayLabels = new Map<string, number>();
  const byWorkspace: LocalWorkspaceUsageRow[] = wsValues.map((w) => {
    let candidateLabel = w.baseLabel;
    if (!w.workspaceless && (baseLabelCounts.get(w.baseLabel) ?? 0) > 1 && w.parentLabel) {
      candidateLabel = `${w.parentLabel}/${w.baseLabel}`;
    }
    const prevCount = usedDisplayLabels.get(candidateLabel) ?? 0;
    usedDisplayLabels.set(candidateLabel, prevCount + 1);
    const workspaceLabel = prevCount > 0 ? `${candidateLabel} (#${prevCount + 1})` : candidateLabel;
    return {
      workspaceLabel,
      workspaceless: w.workspaceless,
      sessionCount: w.sessions.size,
      activeCount: w.activeSessions.size,
      turnCount: w.turnCount,
      credits: w.hasCredits ? roundMetric(w.credits, 2) : null,
      inputTokens: w.hasInputTokens ? Math.round(w.inputTokens) : null,
      outputTokens: w.hasOutputTokens ? Math.round(w.outputTokens) : null,
      lastUsedAt: w.lastUsedMs > 0 ? new Date(w.lastUsedMs).toISOString() : null,
    };
  });

  const completeness: "complete" | "partial" = deferredCount > 0 ? "partial" : "complete";
  const coveredRangeStartAt =
    Number.isFinite(coveredMinMs) && coveredMinMs !== Infinity
      ? new Date(coveredMinMs).toISOString()
      : null;
  const coveredRangeEndAt =
    Number.isFinite(coveredMaxMs) && coveredMaxMs !== -Infinity
      ? new Date(coveredMaxMs).toISOString()
      : null;

  const limitations: string[] = [];
  if (completeness === "partial") {
    limitations.push(
      `首屏响应预算内已完整扫描最近 ${scannedCount} / ${candidateSessions.length} 个会话，其余 ${deferredCount} 个较早会话正在前台增量补齐，绝不静默截断。`,
    );
  }
  limitations.push(
    `仅统计本机 VS Code Agent Host 最近 ${Math.min(scopedSessions.length, MAX_LOCAL_SESSIONS_TO_SCAN)} 个会话的本地记录，不等同于云端全账户账单总额。`,
    "仅当底层模型提供方在会话事件中实际返回 credits 或 token 计数时才计入，未返回的模型轮次仅计轮次数。",
  );

  return {
    period,
    periodLabel: periodDisplayLabelZh(period),
    hostConnected: true,
    fallbackMode: listRes.fallback,
    completeness,
    targetSessions: candidateSessions.length,
    scannedSessions: scannedCount,
    deferredSessions: deferredCount,
    coveredRangeStartAt,
    coveredRangeEndAt,
    matchedSessions,
    activeSessions,
    totalTurns,
    totalCredits: hasAnyCredits ? roundMetric(sumCredits, 2) : null,
    totalInputTokens: hasAnyInputTokens ? Math.round(sumIn) : null,
    totalOutputTokens: hasAnyOutputTokens ? Math.round(sumOut) : null,
    totalCacheReadTokens: hasAnyCacheReadTokens ? Math.round(sumCache) : null,
    byModel,
    byWorkspace,
    observedAt: nowIso,
    limitations,
  };
}

export async function handleGetUsageDashboard(
  input: RpcInput<typeof getUsageDashboardRpc>,
  opts?: {
    paseo?: PaseoUsageApiLike | null;
    endpointOptions?: Record<string, unknown>;
  },
): Promise<RpcOutput<typeof getUsageDashboardRpc>> {
  const period: UsagePeriodFilter = input?.period ?? "30d";
  const forceRefresh = Boolean(input?.forceRefresh);
  const workspacePath = input?.workspacePath?.trim() || null;
  const nowMs = testHooks?.now ? testHooks.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const resolveSourcesPromise = (async (): Promise<{
    cards: UsageSourceCard[];
    completeness: "complete" | "partial" | "stale" | "error";
    pendingMessage: string | null;
    snapshotUpdatedAtIso: string;
  }> => {
    const configuredSpecs = readConfiguredUsageSources();
    const specsKey = JSON.stringify(configuredSpecs);
    const freshPaseoCache =
      !forceRefresh &&
      paseoSourcesCache &&
      nowMs >= paseoSourcesCache.atMs &&
      nowMs - paseoSourcesCache.atMs < FOREGROUND_CACHE_TTL_MS
        ? paseoSourcesCache
        : null;
    const freshConfiguredCache =
      !forceRefresh &&
      configuredSourcesCache &&
      configuredSourcesCache.specsKey === specsKey &&
      nowMs >= configuredSourcesCache.atMs &&
      nowMs - configuredSourcesCache.atMs < FOREGROUND_CACHE_TTL_MS &&
      !configuredSourcesCache.cards.some((card) => card.refreshState === "refreshing")
        ? configuredSourcesCache
        : null;

    if (freshPaseoCache && freshConfiguredCache) {
      const hasCachedCards =
        freshPaseoCache.cards.length > 0 || freshConfiguredCache.cards.length > 0;
      const warmAtMs = hasCachedCards
        ? Math.max(
            freshPaseoCache.cards.length > 0 ? freshPaseoCache.atMs : 0,
            freshConfiguredCache.cards.length > 0 ? freshConfiguredCache.atMs : 0,
          )
        : nowMs;
      return {
        cards: [...freshPaseoCache.cards, ...configuredCardsFromCache(freshConfiguredCache)],
        completeness: "complete",
        pendingMessage: null,
        snapshotUpdatedAtIso: new Date(warmAtMs).toISOString(),
      };
    }

    const httpTimeout = forceRefresh ? HTTP_FORCE_REFRESH_TIMEOUT_MS : HTTP_TIMEOUT_MS;
    const normalTimeout = testHooks?.paseoUsageTimeoutMs ?? PASEO_USAGE_TIMEOUT_MS;
    const continuationTimeout =
      testHooks?.paseoUsageContinuationTimeoutMs ?? PASEO_USAGE_CONTINUATION_TIMEOUT_MS;
    const forceTimeout = testHooks?.paseoUsageForceTimeoutMs ?? PASEO_USAGE_FORCE_TIMEOUT_MS;
    const hardCeilingMs = testHooks?.paseoUsageHardCeilingMs ?? PASEO_USAGE_HARD_CEILING_MS;

    const isContinuationForInFlight =
      !forceRefresh && inFlightPaseoUsage !== null && freshConfiguredCache !== null;
    const paseoTimeout = forceRefresh
      ? forceTimeout
      : isContinuationForInFlight
        ? continuationTimeout
        : normalTimeout;

    const [paseoRes, configuredCards] = await Promise.all([
      freshPaseoCache
        ? Promise.resolve<RawPaseoUsageResult | null>(null)
        : fetchRawPaseoUsageReports(opts?.paseo ?? null, paseoTimeout, hardCeilingMs, nowMs, {
            forceRefresh,
            isContinuation: isContinuationForInFlight,
          }),
      freshConfiguredCache
        ? Promise.resolve(freshConfiguredCache.cards)
        : Promise.all(
            configuredSpecs.map((spec) =>
              evaluateConfiguredSourceCards(spec, nowIso, httpTimeout, forceRefresh),
            ),
          ).then((evaluatedLists) => {
            const evaluated = evaluatedLists.flat();
            configuredSourcesCache = {
              atMs: nowMs,
              specsKey,
              cards: evaluated,
            };
            return evaluated;
          }),
    ]);

    if (freshPaseoCache || !paseoRes) {
      const cachedCards = freshPaseoCache ? freshPaseoCache.cards : [];
      return {
        cards: [...cachedCards, ...configuredCards],
        completeness: "complete",
        pendingMessage: null,
        snapshotUpdatedAtIso: nowIso,
      };
    }

    if (!paseoRes.timedOut && !paseoRes.failed) {
      const paseoCards = paseoRes.entries
        .map((entry) => mapPaseoUsageReportToCard(entry, nowIso))
        .filter((c): c is UsageSourceCard => c !== null);
      lastKnownPaseoState = {
        observedAtIso: resolvePaseoCardsObservedIso(paseoCards, nowIso),
        cards: paseoCards,
      };
      paseoSourcesCache = { atMs: nowMs, cards: paseoCards };
      return {
        cards: [...paseoCards, ...configuredCards],
        completeness: "complete",
        pendingMessage: null,
        snapshotUpdatedAtIso: nowIso,
      };
    }

    if (paseoRes.timedOut && !paseoRes.timedOutHard) {
      if (lastKnownPaseoState && lastKnownPaseoState.cards.length > 0) {
        return {
          cards: [
            ...lastKnownPaseoState.cards.map((c) => degradeStalePaseoCard(c, "syncing")),
            ...configuredCards,
          ],
          completeness: "partial",
          pendingMessage: "当前先展示最近一次 Paseo 提供方缓存快照，正在同步最新实时额度…",
          snapshotUpdatedAtIso: lastKnownPaseoState.observedAtIso,
        };
      }
      return {
        cards: [buildPendingPaseoSourceCard(nowIso), ...configuredCards],
        completeness: "partial",
        pendingMessage:
          "正在等待 Paseo 宿主返回已登录模型提供方实时配额（如 GitHub Copilot），完成后将自动补齐…",
        snapshotUpdatedAtIso: nowIso,
      };
    }

    // Hard timeout or provider RPC failure: never poison `paseoSourcesCache` and never label stale cards as fresh/available/complete!
    if (lastKnownPaseoState && lastKnownPaseoState.cards.length > 0) {
      const reason = paseoRes.timedOutHard ? "hard_timeout" : "failed";
      return {
        cards: [
          ...lastKnownPaseoState.cards.map((c) => degradeStalePaseoCard(c, reason)),
          ...configuredCards,
        ],
        completeness: "stale",
        pendingMessage: paseoRes.timedOutHard
          ? "向 Paseo 宿主刷新配额超时：下方宿主卡片保留较早采样的历史快照（非实时），请点击右上角「刷新」重试。"
          : "向 Paseo 宿主读取配额失败：下方宿主卡片保留较早采样的历史快照（非实时），请点击右上角「刷新」重试。",
        snapshotUpdatedAtIso: lastKnownPaseoState.observedAtIso,
      };
    }

    if (paseoRes.hadSource) {
      return {
        cards: [
          buildUnavailablePaseoSourceCard(nowIso, paseoRes.timedOutHard, paseoRes.failed),
          ...configuredCards,
        ],
        completeness: "error",
        pendingMessage: paseoRes.timedOutHard
          ? "向 Paseo 宿主拉取实时配额超时，请点击右上角「刷新」重试。"
          : "向 Paseo 宿主拉取实时配额出错，请点击右上角「刷新」重试。",
        snapshotUpdatedAtIso: nowIso,
      };
    }

    return {
      cards: [...configuredCards],
      completeness: "complete",
      pendingMessage: null,
      snapshotUpdatedAtIso: nowIso,
    };
  })();

  const [sourcesBundle, localTelemetry] = await Promise.all([
    resolveSourcesPromise,
    input?.includeLocalTelemetry === false
      ? Promise.resolve(null)
      : collectLocalSessionTelemetry(period, workspacePath, nowMs, opts?.endpointOptions),
  ]);
  const mergedCards = augmentAntigravityQuotaState(
    mergeAndOrderSourceCards(sourcesBundle.cards),
    findLatestAgyQuotaStateEvidence(nowMs),
    nowMs,
  );
  const refreshingCards = mergedCards.filter((card) => card.refreshState === "refreshing");
  const visibleUnsettledCards = mergedCards.filter(
    (card) =>
      card.refreshState === "refreshing" ||
      card.refreshState === "failed" ||
      card.status === "loading" ||
      card.status === "stale" ||
      card.status === "partial" ||
      card.status === "expired_auth" ||
      card.status === "sso_required" ||
      card.status === "permission_denied" ||
      card.status === "offline" ||
      card.status === "unavailable" ||
      card.status === "error",
  );
  const failedOrStaleCards = mergedCards.filter(
    (card) =>
      card.refreshState === "failed" ||
      card.status === "stale" ||
      card.status === "partial",
  );
  let sourcesCompleteness = sourcesBundle.completeness;
  let pendingSourcesMessage = sourcesBundle.pendingMessage;
  if (
    (sourcesCompleteness === "stale" || sourcesCompleteness === "error") &&
    mergedCards.length > 0 &&
    visibleUnsettledCards.length === 0
  ) {
    sourcesCompleteness = "complete";
    pendingSourcesMessage = null;
  } else if (sourcesCompleteness === "complete" && refreshingCards.length > 0) {
    sourcesCompleteness = "partial";
    pendingSourcesMessage =
      `${refreshingCards.length} 个额度来源仍在后台刷新，页面暂时显示上一份快照；完成后会自动补齐。`;
  } else if (
    sourcesCompleteness === "complete" &&
    failedOrStaleCards.length > 0
  ) {
    sourcesCompleteness = "stale";
    pendingSourcesMessage =
      failedOrStaleCards
        .map((card) => card.statusMessage)
        .find((message): message is string => Boolean(message?.trim())) ??
      `${failedOrStaleCards.length} 个额度来源刷新未完成，当前内容仍来自较早快照。`;
  }

  const snapshot: UsageDashboardSnapshot = {
    period,
    updatedAt: sourcesBundle.snapshotUpdatedAtIso,
    configHintPath: USAGE_SOURCES_FILENAME,
    sourcesCompleteness,
    pendingSourcesMessage,
    sources: mergedCards,
    localTelemetry,
  };
  return snapshot;
}

function configuredCardsFromCache(cache: { cards: UsageSourceCard[] }): UsageSourceCard[] {
  return cache.cards;
}

function formatAgyQuotaResetLocal(resetAt: string): string {
  const date = new Date(resetAt);
  const local = `${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return `${local} 本机时间`;
}

function parseEstimatedUsdFact(value: string | null | undefined): number | null {
  const match = /^\s*\$\s*([0-9][0-9,]*(?:\.\d+)?)\b/.exec(value ?? "");
  if (!match) return null;
  const parsed = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

export function augmentAntigravityQuotaReset(
  cards: UsageSourceCard[],
  evidence: AgyQuotaResetEvidence | null,
  nowMs = Date.now(),
): UsageSourceCard[] {
  const state: AgyQuotaStateEvidence = evidence
    ? {
        state: "exhausted",
        runId: evidence.runId,
        observedAt: evidence.observedAt,
        resetsAt: evidence.resetsAt,
        remainingSeconds: evidence.remainingSeconds,
        successObservedAt: null,
      }
    : {
        state: "unknown",
        runId: null,
        observedAt: null,
        resetsAt: null,
        remainingSeconds: null,
        successObservedAt: null,
      };
  return augmentAntigravityQuotaState(cards, state, nowMs);
}

export function augmentAntigravityQuotaState(
  cards: UsageSourceCard[],
  quotaState: AgyQuotaStateEvidence,
  nowMs = Date.now(),
): UsageSourceCard[] {
  const copilotCard = cards.find((card) => {
    const id = card.id.toLowerCase();
    return id === "copilot-budget" || id.endsWith(":copilot-budget");
  });
  const personalCopilotUsed =
    copilotCard?.windows.find((window) => window.id === "copilot-cap")?.used ?? null;

  return cards.map((card) => {
    const cardId = card.id.toLowerCase();
    if (cardId === "team" || cardId.endsWith(":team")) {
      const teamGeminiNote: UsageDetailFact = {
        id: "gemini-team-coverage",
        label: "Gemini 团队口径",
        value: "不展示人均：Tokens 月账与个人 7 天周额度不是同一统计口径",
        tone: "warning",
        prominence: "secondary",
      };
      const breakdowns = (card.breakdowns ?? [])
        .filter((breakdown) => !breakdown.id.startsWith("avg-gemini-"))
        .map((breakdown) => {
          if (breakdown.id === "budget") {
            return {
              ...breakdown,
              title: "AI 总预算账本（Tokens · 多工具）",
              rows: breakdown.rows.map((row) => ({
                ...row,
                label: row.label
                  .replace("（+1 团队）", " · 直属团队")
                  .replace("（+2 组织）", " · 上级组织"),
              })),
            };
          }
          if (breakdown.id.startsWith("avg-copilot-")) {
            const rows = breakdown.rows.map((row) => {
              const sublabel = row.sublabel?.replace(/^\s*Copa\s*·\s*/i, "") ?? row.sublabel;
              if (row.id === "me" && personalCopilotUsed !== null) {
                return {
                  ...row,
                  value: personalCopilotUsed,
                  valueLabel: `$${personalCopilotUsed.toFixed(2)}`,
                  sublabel: "当前个人实际花费",
                  highlight: true,
                };
              }
              return {
                ...row,
                label: row.label
                  .replace(" 人均（+1）", " · 人均")
                  .replace(" 人均（+2）", " · 人均"),
                sublabel,
                highlight: false,
              };
            });
            const maxValue = Math.max(
              0,
              ...rows.map((row) =>
                typeof row.value === "number" && Number.isFinite(row.value)
                  ? Math.max(0, row.value)
                  : 0,
              ),
            );
            return {
              ...breakdown,
              title: "GitHub Copilot：本月实际花费 / 贡献者",
              rows: rows.map((row) => ({
                ...row,
                share:
                  typeof row.value === "number" &&
                  Number.isFinite(row.value) &&
                  maxValue > 0
                    ? Math.min(1, Math.max(0, row.value / maxValue))
                    : row.value === 0
                      ? 0
                      : null,
              })),
            };
          }
          return breakdown;
        })
        .sort((a, b) => {
          const rank = (id: string) =>
            id.startsWith("avg-copilot-") ? 0 : id === "budget" ? 1 : 2;
          return rank(a.id) - rank(b.id);
        });
      return {
        ...card,
        subtitle: "Copilot 花费对比 · 团队预算概况",
        sourceLabel: "Tokens 预算 · 团队实际花费 / 贡献者",
        facts: [
          ...(card.facts ?? []).filter((item) => item.id !== teamGeminiNote.id),
          teamGeminiNote,
        ],
        breakdowns,
        limitations: [],
      };
    }
    if (cardId !== "antigravity" && !cardId.endsWith(":antigravity")) return card;
    const sourceCliWindow =
      card.windows?.find((window) => window.id === "cli-weekly-quota") ?? null;
    const sourceCliObservedMs = sourceCliWindow?.observedAt
      ? Date.parse(sourceCliWindow.observedAt)
      : Number.NaN;
    const quotaObservedMs = quotaState.observedAt
      ? Date.parse(quotaState.observedAt)
      : Number.NaN;
    const preferStructuredCliProbe =
      Boolean(sourceCliWindow) &&
      (!Number.isFinite(quotaObservedMs) ||
        (Number.isFinite(sourceCliObservedMs) &&
          sourceCliObservedMs > quotaObservedMs));
    const portalFacts = (card.facts ?? []).filter(
      (item) =>
        item.id !== "agy-weekly-reset-observed" &&
        item.id !== "agy-weekly-limit" &&
        item.id !== "cli-limit-status" &&
        item.id !== "cli-probe-state" &&
        item.id !== "cli-probe-reset" &&
        item.id !== "cli-probe-detail" &&
        item.id !== "estimated-reset" &&
        item.id !== "estimated-cycle" &&
        item.id !== "reset-confidence",
    );
    let rollingEstimate = portalFacts.find((item) => item.id === "rolling-estimate");
    if (!rollingEstimate) {
      const used = card.windows?.[0]?.used;
      if (used !== null && used !== undefined && Number.isFinite(used)) {
        rollingEstimate = {
          id: "rolling-estimate",
          label: "Tokens 近 7 天估算花费",
          value: `$${used.toFixed(2)}（非 CLI 限额计量）`,
          tone: "default",
          prominence: "primary",
        };
      }
    }
    const sourceRollingWindow =
      card.windows?.find(
        (window) =>
          window.unit === "USD" &&
          window.used !== null &&
          Number.isFinite(window.used),
      ) ?? null;
    const rollingEstimateUsd =
      (sourceRollingWindow?.used ?? parseEstimatedUsdFact(rollingEstimate?.value));
    const rollingEstimateWindow: UsageQuotaWindow | null =
      rollingEstimateUsd !== null && rollingEstimateUsd !== undefined
        ? {
            id: "tokens-rolling-estimate",
            label: "Tokens 近 7 天估算花费（非 CLI 额度）",
            used: rollingEstimateUsd,
            limit: null,
            remaining: null,
            percentUsed: null,
            percentRemaining: null,
            unit: "USD",
            periodLabel:
              portalFacts.find((item) => item.id === "display-window")?.value ??
              sourceRollingWindow?.periodLabel ??
              "太平洋时间滚动 7 天",
            resetsAt: null,
            tone: "default",
            note:
              "金额来自 Tokens 的美元估算，不代表 Antigravity CLI 的执行额度或剩余额度。",
          }
        : null;
    if (sourceRollingWindow?.tone && rollingEstimateWindow) {
      rollingEstimateWindow.tone = sourceRollingWindow.tone;
    }
    const stablePortalFacts = [
      ...(rollingEstimate ? [rollingEstimate] : []),
      ...portalFacts.filter((item) => item.id !== "rolling-estimate"),
    ].map((item) => {
      if (item.id === "daily-pace") {
        return { ...item, prominence: "secondary" as const };
      }
      if (item.id === "rolling-estimate") {
        return {
          ...item,
          prominence: rollingEstimateWindow
            ? ("secondary" as const)
            : ("primary" as const),
        };
      }
      return item;
    });
    const resetAt =
      !preferStructuredCliProbe &&
      (quotaState.state === "exhausted" || quotaState.state === "reset_due")
        ? quotaState.resetsAt
        : sourceCliWindow?.resetsAt ?? null;
    const resetFact: UsageDetailFact | null = resetAt
      ? {
          id: "agy-weekly-reset-observed",
          label:
            !preferStructuredCliProbe && quotaState.state === "reset_due"
              ? "CLI 重置时刻"
              : "CLI 周额度重置",
          value: formatAgyQuotaResetLocal(resetAt),
          tone: "warning",
          prominence: "primary",
        }
      : null;
    let cliWindow: UsageQuotaWindow | null = sourceCliWindow
      ? { ...sourceCliWindow }
      : null;
    let cliFact: UsageDetailFact;
    let subtitle = "Antigravity · Tokens 估算用量 · CLI 额度状态";
    if (
      !preferStructuredCliProbe &&
      quotaState.state === "exhausted" &&
      quotaState.resetsAt
    ) {
      cliWindow = {
        id: "cli-weekly-quota",
        label: "Antigravity CLI 周额度",
        used: null,
        limit: null,
        remaining: null,
        percentUsed: 100,
        percentRemaining: 0,
        unit: "%",
        periodLabel: "真实限额拒绝已确认",
        resetsAt: quotaState.resetsAt,
        tone: "danger",
        note: "真实 agy 任务被个人周限额拒绝；重置时间来自该响应的倒计时。",
      };
      cliFact = {
        id: "agy-weekly-limit",
        label: "Antigravity CLI 周额度",
        value: "$50/周 · 已用尽",
        tone: "danger",
        prominence: "primary",
      };
      subtitle = "Antigravity · CLI 周额度已用尽";
    } else if (
      !preferStructuredCliProbe &&
      quotaState.state === "reset_due" &&
      quotaState.resetsAt
    ) {
      cliWindow = null;
      cliFact = {
        id: "agy-weekly-limit",
        label: "Antigravity CLI 周额度",
        value: "上次已用尽 · 重置时刻已到，等待真实成功请求或 CLI 探针确认",
        tone: "warning",
        prominence: "primary",
      };
      subtitle = "Antigravity · 上次已触发限额 · 等待重置确认";
    } else if (cliWindow && cliWindow.percentRemaining !== null) {
      const remaining = Math.max(0, Math.min(100, cliWindow.percentRemaining));
      cliFact = {
        id: "cli-probe-state",
        label: "Antigravity CLI 周额度",
        value:
          remaining <= 0
            ? "已用尽"
            : `剩余 ${Math.round(remaining * 10) / 10}%`,
        tone: remaining <= 5 ? "danger" : remaining <= 20 ? "warning" : "ok",
        prominence: "primary",
      };
      subtitle =
        remaining <= 0
          ? "Antigravity · CLI 周额度已用尽"
          : `Antigravity · CLI 剩余 ${Math.round(remaining * 10) / 10}%`;
    } else if (
      quotaState.state === "available" &&
      quotaState.successObservedAt
    ) {
      cliFact = {
        id: "cli-probe-state",
        label: "Antigravity CLI 周额度",
        value: `重置后已成功运行 · ${formatAgyQuotaResetLocal(quotaState.successObservedAt)}`,
        tone: "ok",
        prominence: "primary",
      };
      subtitle = "Antigravity · 重置后已确认可用";
    } else {
      cliFact = {
        id: "cli-limit-status",
        label: "Antigravity CLI 周额度",
        value: "CLI 未返回结构化摘要；只按真实限额响应确认",
        tone: "default",
        prominence: "secondary",
      };
    }
    const limitations = [
      ...(card.limitations ?? []).filter(
        (item) =>
          !item.includes("CLI 本地限额响应") &&
          !item.includes("限额响应中的倒计时"),
      ),
      "CLI 周限额拒绝只提供用尽状态和倒计时，不提供已消耗美元；Tokens 的 7 天美元是独立估算，不能套入 $50 算剩余。",
      "本机 CLI 探针只调用 agy usage --json，不发起模型请求；后台来源刷新采用 TTL 与失败退避，旧数据只作为明确标记的缓存。",
    ];
    return {
      ...card,
      subtitle,
      windows: [
        ...(cliWindow ? [cliWindow] : []),
        ...(rollingEstimateWindow ? [rollingEstimateWindow] : []),
      ],
      facts: [
        cliFact,
        ...(resetFact ? [resetFact] : []),
        ...stablePortalFacts,
      ],
      limitations,
    };
  });
}

const BudgetAccountInputSchema = z.object({
  sourceId: z.string(),
});

/**
 * Exposes locally configured LiteLLM / API key budgets (`litellm_key_info`) to
 * Paseo's native `server.registerUsageSource` surface so Paseo's built-in Usage UI
 * and `paseo usage ls` also display configured API budgets without any background poller.
 */
export function buildConfiguredBudgetUsageSource(): UsageSourceRegistration {
  return {
    id: "configured-api-budgets",
    label: "API Key Budgets",
    input: BudgetAccountInputSchema,
    async discover(scope: { kind: string }) {
      if (scope.kind !== "global") return [];
      const specs = readConfiguredUsageSources().filter((s) => s.kind === "litellm_key_info");
      return specs.map((spec) => ({
        key: spec.id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "budget",
        label: spec.title,
        ...(spec.provider ? { provider: spec.provider } : {}),
        input: { sourceId: spec.id },
      }));
    },
    async fetch(rawInput: unknown): Promise<UsageReport> {
      const parsed = BudgetAccountInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { status: "error", error: "Invalid budget source input." };
      }
      const spec = readConfiguredUsageSources().find((s) => s.id === parsed.data.sourceId);
      if (!spec) {
        return {
          status: "unavailable",
          problem: { kind: "no_quota", detail: "Budget source is no longer configured." },
        };
      }
      const nowIso = new Date().toISOString();
      const card = await evaluateConfiguredSource(spec, nowIso);
      if (card.status === "expired_auth") {
        return {
          status: "unavailable",
          problem: { kind: "rejected", status: 401 },
        };
      }
      if (card.status === "permission_denied") {
        return {
          status: "unavailable",
          problem: { kind: "rejected", status: 403 },
        };
      }
      if (card.status !== "available") {
        return {
          status: "error",
          error: card.statusMessage || card.statusLabel,
        };
      }
      const primary = card.windows[0];
      const allowedUnits = new Set(["usd", "credits", "requests", "tokens"]);
      const rawUnit = (primary?.unit || "credits").toLowerCase();
      const paseoUnit = (allowedUnits.has(rawUnit) ? rawUnit : "credits") as
        | "usd"
        | "credits"
        | "requests"
        | "tokens";
      return {
        status: "available",
        ...(card.subtitle ? { planLabel: card.subtitle } : {}),
        ...(card.observedAt ? { observedAt: card.observedAt } : {}),
        windows: primary && primary.percentUsed !== null
          ? [
              {
                id: primary.id,
                label: primary.label,
                summary: true,
                usedPct: Math.min(100, Math.max(0, primary.percentUsed)),
                remainingPct: primary.percentRemaining ?? Math.max(0, 100 - Math.min(100, primary.percentUsed)),
                resetsAt: primary.resetsAt,
                tone: primary.tone,
              },
            ]
          : [],
        balances: primary && (primary.used !== null || primary.limit !== null || primary.remaining !== null)
          ? [
              {
                id: `${primary.id}-balance`,
                label: primary.label,
                used: primary.used,
                limit: primary.limit,
                remaining: primary.remaining,
                unit: paseoUnit,
                resetsAt: primary.resetsAt,
                tone: primary.tone,
              },
            ]
          : [],
        details: card.facts.map((f) => ({
          id: f.id,
          label: f.label,
          value: f.value,
          ...(f.tone ? { tone: f.tone } : {}),
        })),
      };
    },
  };
}
