import crypto from "node:crypto";
import { extractAgyRunIdsFromText } from "#bridge/format";
import { normalizeDirKey, SessionStatus } from "#bridge/protocol";
import {
  buildPluginPushData,
  classifyPushDelivery,
  formatPushStatusLine,
  isHermeticTestRuntime,
  readConfig,
  readUiState,
  resolveSafePushSessionLabel,
  sendPhonePush,
  updateUiState,
  type AcknowledgedFailureRecord,
  type PushDeliveryState,
} from "#bridge/runtime";
import type {
  AgyRunStatus,
  PendingMessage,
  SessionDetail,
  SessionHealth,
  SessionSummary,
  Turn,
} from "../shared/contracts";
import {
  AGY_CAUSAL_TIME_TOLERANCE_MS,
  AGY_RECENT_WINDOW_MS,
  classifyBackgroundWorkAgy,
  clearAgyRunsCache,
  expandAgyRunFamilyIds,
  extractPendingExplicitBgRunId,
  extractSessionOriginChatId,
  getAgyRunsDir,
  isRunCausallyValidForBgWork,
  isValidAgyRunId,
  matchAgyRunForSession,
  MAX_AGY_JSON_FILE_BYTES,
  originCwdMatchesSessionId,
  readAgyRunProgressById,
  readAgyRunStatusById,
  resolveBatchSessionIdentityIds,
  resolveSafeAgyRunDir,
  scanRecentAgyRuns,
} from "./agy-runs";

export {
  getAgyRunsDir,
  isValidAgyRunId,
  matchAgyRunForSession,
  MAX_AGY_JSON_FILE_BYTES,
  readAgyRunProgressById,
  readAgyRunStatusById,
  resolveSafeAgyRunDir,
  scanRecentAgyRuns,
};

export const DEFAULT_STALL_THRESHOLD_MS = 5 * 60_000;
export const DEFAULT_CLIENT_TOOL_STALL_MS = 90_000;
export const DEFAULT_TOOL_RUNNING_LABEL_MS = 60_000;
export const DEFAULT_LONG_TOOL_THRESHOLD_MS = 2 * 60 * 60_000;
export const DEFAULT_MAX_PUSH_ATTEMPTS = 3;
export const DEFAULT_PUSH_RETRY_COOLDOWN_MS = 30_000;
export const DEFAULT_WATCHDOG_GRACE_MS = 15_000;
export const DEFAULT_WATCHDOG_MIN_RECHECK_MS = 5_000;
export const DEFAULT_WATCHDOG_MAX_CONSECUTIVE_ERRORS = 10;
const MAX_DIAGNOSTIC_HISTORY = 50;

export interface HealthEvalOptions {
  nowMs?: number;
  authoritativeHost?: boolean;
  stallThresholdMs?: number;
  clientToolStallMs?: number;
  longToolThresholdMs?: number;
  agyRuns?: AgyRunStatus[];
  excludedAgyRunIds?: ReadonlySet<string>;
  sameFolderActiveSessionCount?: number;
  agentHostDbPath?: string;
  sessionIdentityIds?: readonly string[];
  allowDirectDiskLookup?: boolean;
  agyRunsDir?: string;
  agyHeartbeatStallMs?: number;
  agyIdleStallMs?: number;
  agyCheckPid?: (pid: number) => boolean;
  lastProgressMs?: number | null;
}

export type HealthNotifySource =
  | "watchdog"
  | "live_tick"
  | "live_transition"
  | "live_initial"
  | "global_watch"
  | "direct";

export type HealthReasonCode =
  | "none"
  | "client_tool_stall"
  | "silent_stall"
  | "server_tool_running"
  | "server_tool_long_running"
  | "background_work_waiting"
  | "turn_error"
  | "cancelled_empty"
  | "tool_failed_empty"
  | "delegated_agy"
  | "agy_stalled"
  | "agy_process_dead"
  | "agy_finished_chat_stalled"
  | "waiting_input"
  | "turn_complete";

export type HealthNotifyDecision =
  | "pushed"
  | "queued_by_helper"
  | "suppressed_disabled"
  | "suppressed_healthy"
  | "suppressed_waiting_input"
  | "suppressed_not_running"
  | "suppressed_stage_chat"
  | "suppressed_intermediate_stage"
  | "suppressed_initial_historical"
  | "suppressed_user_stopped"
  | "suppressed_deduped"
  | "suppressed_in_flight"
  | "suppressed_config"
  | "suppressed_retry_backoff"
  | "suppressed_retry_exhausted"
  | "push_skipped"
  | "push_blocked"
  | "push_failed"
  | "watchdog_check_error";

export type SanitizedPushStatus =
  | "pushed"
  | "queued"
  | "queued:expo_unreachable"
  | "queued:no_token"
  | "skipped:disabled"
  | "skipped:helper_missing"
  | "skipped:python_missing"
  | "skipped:other"
  | "blocked:test_runner"
  | "blocked:other"
  | "failed:timeout"
  | "failed:network"
  | "failed:host_unavailable"
  | "failed:transport_error"
  | "failed:unknown"
  | "watchdog:host_unavailable"
  | "watchdog:timeout"
  | "watchdog:fetch_error";

/** Privacy-safe diagnostic snapshot (never includes title, prompt, reply, reasoning text, tool args, or tokens). */
export interface HealthNotifyDiagnostic {
  timestamp: string;
  channel: "health" | "input" | "complete";
  source: HealthNotifySource;
  sessionIdShort: string;
  healthState: SessionHealth["state"];
  reasonCode: HealthReasonCode;
  statusKey: SessionDetail["statusKey"];
  lastTurnId: string | null;
  lastTurnState: string | null;
  idleSeconds: number | null;
  assistantChars: number;
  reasoningChars: number;
  runningToolCount: number;
  runningClientToolCount: number;
  failedToolCount: number;
  inputNeededCount: number;
  inputKind?: string | null;
  decision: HealthNotifyDecision;
  deliveryState?: PushDeliveryState;
  attempt?: number;
  pushStatus?: SanitizedPushStatus;
}

export interface HealthNotifyOptions {
  source?: HealthNotifySource;
  nowMs?: number;
  maxAttempts?: number;
  retryCooldownMs?: number;
  forceEnable?: boolean;
  onDiagnostic?: (diag: HealthNotifyDiagnostic) => void;
}

export interface TurnWatchdogStepOutcome {
  detail: SessionDetail;
  health: SessionHealth;
  pushed: boolean;
  queued: boolean;
  decision?: HealthNotifyDecision;
  done: boolean;
  nextDelayMs: number | null;
}

export interface TurnWatchdogOptions {
  initialDelayMs?: number;
  stallThresholdMs?: number;
  clientToolStallMs?: number;
  longToolThresholdMs?: number;
  graceMs?: number;
  minRecheckMs?: number;
  retryDelayMs?: number;
  maxChecks?: number;
  maxLifetimeMs?: number;
  maxConsecutiveErrors?: number;
  notifyOnComplete?: boolean;
  persistNotificationWatchState?: boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  onDiagnostic?: (diag: HealthNotifyDiagnostic) => void;
}

interface TrackedProgress {
  turnId: string;
  lastProgressMs: number;
  lastFingerprint: string;
  observedChange: boolean;
}

interface ActiveWatchdogEntry {
  handle: ReturnType<typeof setTimeout> | null;
  clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  cancelled: boolean;
}

const USER_STOP_SUPPRESS_TTL_MS = 30_000;

interface CachedSessionHealthEntry {
  health: SessionHealth;
  updatedAtMs: number;
  sourceModifiedAtMs: number | null;
  chatModifiedAtMs: number | null;
  sessionModifiedAtMs: number | null;
  chatModifiedAt: string | null;
  sessionModifiedAt: string | null;
  chatUri: string | null;
  sourceStatusKey: SessionDetail["statusKey"] | null;
}

export interface FailureAckChangeEvent {
  sessionUri: string;
  chatUri: string | null;
  record: AcknowledgedFailureRecord | null;
}

export interface ReadStateChangeEvent {
  sessionUri: string;
  isRead: boolean | null;
  hostSynced?: boolean;
}

export interface PinStateChangeEvent {
  sessionUri: string;
  isPinned: boolean;
  pinSource: "local" | "vscode" | null;
}

export type PendingMessageChangeEvent =
  | {
      action: "upsert";
      sessionUri: string;
      chatUri: string | null;
      item: PendingMessage;
    }
  | {
      action: "remove";
      sessionUri: string;
      chatUri: string | null;
      id: string;
      kind?: "steering" | "queued" | null;
    };

export type ChatMutationChangeEvent =
  | {
      kind: "turn-started";
      sessionUri: string;
      chatUri: string | null;
      turnId: string;
      prompt: string;
      model: string | null;
      thinking: string | null;
    }
  | {
      kind: "input-completed";
      sessionUri: string;
      chatUri: string | null;
      inputRequestId: string;
    }
  | {
      kind: "tool-confirmed";
      sessionUri: string;
      chatUri: string | null;
      turnId: string;
      toolCallId: string;
      approved: boolean;
      isResultConfirmation: boolean;
    }
  | {
      kind: "refresh";
      sessionUri: string;
      chatUri: string | null;
      reason: "send" | "stop" | "release-client" | "remove-pending";
    };

const sessionProgressMap = new Map<string, TrackedProgress>();
const cachedHealthBySession = new Map<string, CachedSessionHealthEntry>();
const failureAckListeners = new Set<(event: FailureAckChangeEvent) => void>();
const readStateListeners = new Set<(event: ReadStateChangeEvent) => void>();
const pinStateListeners = new Set<(event: PinStateChangeEvent) => void>();
const pendingMessageListeners = new Set<(event: PendingMessageChangeEvent) => void>();
const chatMutationListeners = new Set<(event: ChatMutationChangeEvent) => void>();

export function subscribeFailureAckChanges(
  listener: (event: FailureAckChangeEvent) => void,
): () => void {
  failureAckListeners.add(listener);
  return () => {
    failureAckListeners.delete(listener);
  };
}

export function emitFailureAckChange(event: FailureAckChangeEvent): void {
  for (const listener of [...failureAckListeners]) {
    try {
      listener(event);
    } catch {
      // isolate subscriber failures
    }
  }
}

export function subscribeReadStateChanges(
  listener: (event: ReadStateChangeEvent) => void,
): () => void {
  readStateListeners.add(listener);
  return () => {
    readStateListeners.delete(listener);
  };
}

export function emitReadStateChange(event: ReadStateChangeEvent): void {
  for (const listener of [...readStateListeners]) {
    try {
      listener(event);
    } catch {
      // isolate subscriber failures
    }
  }
}

export function subscribePinStateChanges(
  listener: (event: PinStateChangeEvent) => void,
): () => void {
  pinStateListeners.add(listener);
  return () => {
    pinStateListeners.delete(listener);
  };
}

export function emitPinStateChange(event: PinStateChangeEvent): void {
  for (const listener of [...pinStateListeners]) {
    try {
      listener(event);
    } catch {
      // isolate subscriber failures
    }
  }
}

export function subscribePendingMessageChanges(
  listener: (event: PendingMessageChangeEvent) => void,
): () => void {
  pendingMessageListeners.add(listener);
  return () => {
    pendingMessageListeners.delete(listener);
  };
}

export function emitPendingMessageChange(event: PendingMessageChangeEvent): void {
  for (const listener of [...pendingMessageListeners]) {
    try {
      listener(event);
    } catch {
      // isolate subscriber failures
    }
  }
}

export function subscribeChatMutationChanges(
  listener: (event: ChatMutationChangeEvent) => void,
): () => void {
  chatMutationListeners.add(listener);
  return () => {
    chatMutationListeners.delete(listener);
  };
}

export function emitChatMutationChange(event: ChatMutationChangeEvent): void {
  for (const listener of [...chatMutationListeners]) {
    try {
      listener(event);
    } catch {
      // isolate subscriber failures
    }
  }
}

export interface HealthNotifyOutcome {
  pushed: boolean;
  queued: boolean;
  diagnostic: HealthNotifyDiagnostic;
  /** Present ONLY when `diagnostic.decision === "suppressed_in_flight"`, allowing another active subscriber to observe the owner's outcome if the owner closes before completion. */
  inFlightPromise?: Promise<HealthNotifyOutcome>;
}

/** Populated ONLY when a push was actually delivered or accepted into the helper's resend queue. */
const deliveredAlerts = new Map<string, "delivered" | "queued">();
/** Alert keys currently awaiting a push transport response (prevents concurrent duplicate sends and allows subscriber handoff on owner close). */
const inFlightAlerts = new Map<string, Promise<HealthNotifyOutcome>>();
const failedAlertAttempts = new Map<string, { attempts: number; lastAttemptMs: number; lastStatus: SanitizedPushStatus }>();
const activeWatchdogEntries = new Map<string, ActiveWatchdogEntry>();
const userStoppedSessions = new Map<string, number>();
const recentDiagnostics: HealthNotifyDiagnostic[] = [];

export type PaseoNotificationOpenTarget =
  | { type: "agent"; agentId: string }
  | { type: "workspace"; workspaceId: string }
  | { type: "screen"; screenId: string; params?: Record<string, string> };

export interface PaseoPluginNotificationInput {
  title: string;
  body: string;
  key?: string;
  open?: PaseoNotificationOpenTarget;
  data?: Record<string, unknown>;
}

export type PaseoPluginNotificationResult =
  | { status: "sent"; notificationId: string }
  | { status: "deduplicated" }
  | { status: "rate_limited" };

export type PaseoPluginNotificationSender = (
  input: PaseoPluginNotificationInput,
) => Promise<PaseoPluginNotificationResult>;

const MAX_PASEO_NOTIFICATION_KEY_CHARS = 128;
const MAX_PASEO_NOTIFICATION_OPEN_BYTES = 1024;
const MAX_PASEO_NOTIFICATION_DATA_BYTES = 1024;

let diagnosticSink: ((diag: HealthNotifyDiagnostic) => void) | null = null;
let paseoPluginNotificationSender: PaseoPluginNotificationSender | null = null;

export function setHealthDiagnosticLogger(
  logger: ((diag: HealthNotifyDiagnostic) => void) | null,
): () => void {
  const prev = diagnosticSink;
  diagnosticSink = logger;
  return () => {
    diagnosticSink = prev;
  };
}

/**
 * Bind Paseo 0.18+ `server.notifications.send` (when available on the daemon).
 * Used ONLY when `config.enablePaseoDesktopNotifications === true` (opt-in,
 * default `false`) because Paseo 0.18.1's `sendPluginNotification` also triggers
 * Expo mobile push whenever no desktop/web client is active within 3 minutes,
 * which would send duplicate phone notifications alongside an external push helper.
 */
export function setPaseoPluginNotificationSender(
  sender: PaseoPluginNotificationSender | null,
): () => void {
  const prev = paseoPluginNotificationSender;
  paseoPluginNotificationSender = typeof sender === "function" ? sender : null;
  return () => {
    paseoPluginNotificationSender = prev;
  };
}

function buildBoundedPaseoNotificationKey(dedupeKey: string): string {
  const trimmed = dedupeKey.trim();
  if (trimmed.length > 0 && trimmed.length <= MAX_PASEO_NOTIFICATION_KEY_CHARS) {
    return trimmed;
  }
  const digest = crypto.createHash("sha256").update(trimmed || "vsc-alert", "utf8").digest("hex");
  return `vsc:${digest}`;
}

/**
 * Build a validated Paseo 0.18+ `server.notifications.send` payload matching
 * installed Paseo 0.18.1 `plugins/notifications.js` limits (key <= 128 chars,
 * title <= 160, body <= 500, open/data <= 1024 bytes, zero chat prose/tokens).
 */
export function buildPaseoNativeNotificationInput(params: {
  title: string;
  stateText: string;
  sessionUri: string;
  guideKind?: string | null;
  dedupeKey: string;
  notificationId: string;
}): PaseoPluginNotificationInput {
  const routing = buildPluginPushData({
    sessionUri: params.sessionUri,
    guideKind: params.guideKind,
    notificationId: params.notificationId,
  });
  let open: PaseoNotificationOpenTarget = {
    type: "screen",
    screenId: routing.open.screenId,
    ...(Object.keys(routing.open.params).length > 0 ? { params: { ...routing.open.params } } : {}),
  };
  let data: Record<string, unknown> = { ...routing.data };

  // Enforce Paseo 0.18.1 UTF-8 byte limits (<= 1024 bytes each for open and data).
  // If either exceeds 1024 UTF-8 bytes, drop `session` and keep explicit list + notif params.
  if (
    Buffer.byteLength(JSON.stringify(open), "utf8") > MAX_PASEO_NOTIFICATION_OPEN_BYTES ||
    Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_PASEO_NOTIFICATION_DATA_BYTES
  ) {
    const safeNotif =
      open.type === "screen" && typeof open.params?.notif === "string" && open.params.notif.trim()
        ? open.params.notif.trim()
        : routing.notificationId;
    open = {
      type: "screen",
      screenId: open.type === "screen" ? open.screenId : "chats",
      params: { list: "1", notif: safeNotif },
    };
    delete data.session;
    if (Buffer.byteLength(JSON.stringify(open), "utf8") > MAX_PASEO_NOTIFICATION_OPEN_BYTES) {
      open = {
        type: "screen",
        screenId: "chats",
        params: { list: "1", notif: `vsc-${crypto.randomUUID()}` },
      };
    }
    if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_PASEO_NOTIFICATION_DATA_BYTES) {
      data = { reason: typeof data.reason === "string" ? data.reason : "update" };
    }
  }

  return {
    title: `VS Code · ${params.title}`.slice(0, 160),
    body: formatPushStatusLine(params.title, params.stateText),
    key: buildBoundedPaseoNotificationKey(params.dedupeKey),
    open,
    data,
  };
}

export function getRecentHealthDiagnostics(): readonly HealthNotifyDiagnostic[] {
  return [...recentDiagnostics];
}

const observedSameFolderActiveMap = new Map<string, { count: number; updatedAtMs: number }>();

export function clearHealthMonitorState(): void {
  sessionProgressMap.clear();
  cachedHealthBySession.clear();
  observedSameFolderActiveMap.clear();
  deliveredAlerts.clear();
  inFlightAlerts.clear();
  failedAlertAttempts.clear();
  userStoppedSessions.clear();
  recentDiagnostics.length = 0;
  for (const entry of activeWatchdogEntries.values()) {
    entry.cancelled = true;
    if (entry.handle !== null) {
      entry.clearTimer(entry.handle);
      entry.handle = null;
    }
  }
  activeWatchdogEntries.clear();
  clearAgyRunsCache();
}

export function markUserStoppedSession(sessionUri: string, nowMs = Date.now()): void {
  userStoppedSessions.set(sessionUri, nowMs);
  if (userStoppedSessions.size > 100) {
    const oldest = userStoppedSessions.keys().next().value;
    if (oldest) userStoppedSessions.delete(oldest);
  }
}

export function computeInterruptedFailureKey(params: {
  lastTurnId?: string | null;
  reasonCode: string;
  detailText?: string | null;
  modifiedAt?: string | null;
}): string {
  const turnPart = params.lastTurnId?.trim()
    ? `turn:${params.lastTurnId.trim()}`
    : `mod:${params.modifiedAt?.trim() || "none"}`;
  const reasonPart = params.reasonCode.trim() || "interrupted";
  const detailHash = crypto
    .createHash("sha256")
    .update((params.detailText || "").trim(), "utf8")
    .digest("hex")
    .slice(0, 12);
  return `${turnPart}|${reasonPart}|${detailHash}`;
}

export function computeSummaryErrorFailureKey(modifiedAt?: string | null): string {
  return `summary:${modifiedAt?.trim() || "none"}|session_error`;
}

export function makeFailureAckStorageKey(sessionUri: string, chatUri?: string | null): string {
  const s = sessionUri.trim();
  const c = chatUri?.trim() || "";
  return c ? `${s}\u0000${c}` : s;
}

function resolveDetailDefaultChatUri(
  detail: Pick<SessionDetail, "defaultChat" | "chats">,
): string | null {
  return (
    detail.defaultChat?.trim() ||
    detail.chats?.find((c) => c.isDefault)?.resource?.trim() ||
    null
  );
}

export function isDetailForPrimaryChat(
  detail: Pick<SessionDetail, "chatUri" | "defaultChat" | "chats">,
): boolean {
  const defaultChat = resolveDetailDefaultChatUri(detail);
  const chatUri = detail.chatUri?.trim() || null;
  if (!defaultChat || !chatUri) return true;
  return chatUri === defaultChat;
}

export function isDetailStageOrSubagentChat(
  detail: Pick<SessionDetail, "chatUri" | "defaultChat" | "chats">,
): boolean {
  const defaultChat = resolveDetailDefaultChatUri(detail);
  const chatUri = detail.chatUri?.trim() || null;
  if (!chatUri) return false;
  if (defaultChat && chatUri === defaultChat) return false;
  const matched = detail.chats?.find((c) => c.resource === chatUri);
  if (!matched || matched.isDefault) return false;
  return matched.originKind === "tool" || matched.interactivity === "read-only";
}

function parseTimestampMs(ts?: string | null): number | null {
  if (!ts || typeof ts !== "string") return null;
  const trimmed = ts.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function timestampsMatch(a?: string | null, b?: string | null): boolean {
  const ta = a?.trim() || "";
  const tb = b?.trim() || "";
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  const ma = parseTimestampMs(ta);
  const mb = parseTimestampMs(tb);
  return ma !== null && mb !== null && ma === mb;
}

function extractSummaryFailureKeyTimestamp(failureKey: string): string | null {
  if (!failureKey.startsWith("summary:")) return null;
  const sep = failureKey.indexOf("|");
  const raw = (
    sep >= 0 ? failureKey.slice("summary:".length, sep) : failureKey.slice("summary:".length)
  ).trim();
  if (!raw || raw === "none") return null;
  return raw;
}

function isErrorLikeFailureKey(failureKey: string): boolean {
  return (
    failureKey.startsWith("summary:") ||
    failureKey.includes("|turn_error|") ||
    failureKey.includes("|session_error|")
  );
}

export function doesAckRecordMatchFailure(
  ack:
    | Pick<AcknowledgedFailureRecord, "failureKey" | "summaryModifiedAt" | "chatModifiedAt">
    | null
    | undefined,
  candidate: {
    failureKey: string | null | undefined;
    summaryModifiedAt?: string | null;
    chatModifiedAt?: string | null;
  },
): boolean {
  const incomingKey = candidate.failureKey?.trim() || "";
  const storedKey = ack?.failureKey?.trim() || "";
  if (!ack || !storedKey || !incomingKey) return false;

  // 1. Exact failureKey match (always authoritative)
  if (storedKey === incomingKey) return true;

  // 2. Bidirectional reconciliation between summary:<ts>|session_error and detail
  //    turn:/mod: error keys. Never cross-match two distinct detail-level keys!
  const incomingIsSummary = incomingKey.startsWith("summary:");
  const storedIsSummary = storedKey.startsWith("summary:");
  if (!incomingIsSummary && !storedIsSummary) {
    return false;
  }
  if (!isErrorLikeFailureKey(storedKey) || !isErrorLikeFailureKey(incomingKey)) {
    return false;
  }

  const storedChatMod = ack.chatModifiedAt?.trim() || null;
  const storedSummaryMod = ack.summaryModifiedAt?.trim() || null;
  const storedFallbackTs = storedIsSummary ? extractSummaryFailureKeyTimestamp(storedKey) : null;

  const incomingChatMod = candidate.chatModifiedAt?.trim() || null;
  const incomingSummaryMod = candidate.summaryModifiedAt?.trim() || null;
  const incomingFallbackTs = incomingIsSummary ? extractSummaryFailureKeyTimestamp(incomingKey) : null;

  // Prefer authoritative chat-level timestamp when both sides provide it:
  // immune to session-level metadata bumps (e.g. SessionStatus.IsRead) while strictly
  // surfacing any new turn/error immediately.
  if (storedChatMod && incomingChatMod) {
    return timestampsMatch(storedChatMod, incomingChatMod);
  }

  if (storedChatMod) {
    if (storedSummaryMod && incomingSummaryMod) {
      return timestampsMatch(storedSummaryMod, incomingSummaryMod);
    }
    const incomingRef = incomingSummaryMod ?? incomingFallbackTs;
    if (incomingRef) {
      return (
        timestampsMatch(storedChatMod, incomingRef) ||
        (storedSummaryMod ? timestampsMatch(storedSummaryMod, incomingRef) : false)
      );
    }
    return false;
  }

  // Legacy/minimal stored record without chatModifiedAt (e.g. list summary with empty chats[]
  // or legacy record written before chatModifiedAt existed):
  const storedRef = storedSummaryMod ?? storedFallbackTs;
  if (!storedRef) return false;
  if (incomingChatMod && timestampsMatch(incomingChatMod, storedRef)) return true;
  if (incomingSummaryMod && timestampsMatch(incomingSummaryMod, storedRef)) return true;
  if (incomingFallbackTs && timestampsMatch(incomingFallbackTs, storedRef)) return true;
  return false;
}

export function isFailureAcknowledgedForSession(
  sessionUri: string,
  failureKey: string | null | undefined,
  summaryModifiedAt?: string | null,
  opts?: {
    chatModifiedAt?: string | null;
    chatUri?: string | null;
    defaultChatUri?: string | null;
  },
): boolean {
  if (!sessionUri || !failureKey) return false;
  try {
    const uiState = readUiState();
    const map = uiState.acknowledgedFailures;
    if (!map) return false;
    const trimmedSession = sessionUri.trim();
    const trimmedChat = opts?.chatUri?.trim() || null;
    const trimmedDefault = opts?.defaultChatUri?.trim() || null;
    const isNonDefaultChat = Boolean(
      trimmedChat && trimmedDefault && trimmedChat !== trimmedDefault,
    );
    const candidate = {
      failureKey,
      summaryModifiedAt: summaryModifiedAt ?? null,
      chatModifiedAt: opts?.chatModifiedAt ?? null,
    };
    if (isNonDefaultChat && trimmedChat) {
      const scopedKey = makeFailureAckStorageKey(trimmedSession, trimmedChat);
      if (!Object.hasOwn(map, scopedKey)) return false;
      return doesAckRecordMatchFailure(map[scopedKey], candidate);
    }
    if (
      Object.hasOwn(map, trimmedSession) &&
      doesAckRecordMatchFailure(map[trimmedSession], candidate)
    ) {
      return true;
    }
    const primaryChat = trimmedChat || trimmedDefault;
    if (primaryChat) {
      const primaryScopedKey = makeFailureAckStorageKey(trimmedSession, primaryChat);
      if (
        Object.hasOwn(map, primaryScopedKey) &&
        doesAckRecordMatchFailure(map[primaryScopedKey], candidate)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function syncAcknowledgedFailureInHealthCache(
  sessionUri: string,
  record: AcknowledgedFailureRecord | null,
  chatUri?: string | null,
): void {
  const trimmedSession = sessionUri.trim();
  const cached = cachedHealthBySession.get(trimmedSession);
  if (!cached || cached.health.state !== "interrupted") return;
  const trimmedChat = chatUri?.trim() || null;
  // cachedHealthBySession stores primary-chat health only; non-default peer/stage
  // acknowledgements must never overwrite or clear the main chat's cached state.
  if (trimmedChat && (!cached.chatUri || trimmedChat !== cached.chatUri)) {
    return;
  }
  const ack =
    record !== null &&
    doesAckRecordMatchFailure(record, {
      failureKey: cached.health.failureKey ?? null,
      summaryModifiedAt: cached.sessionModifiedAt,
      chatModifiedAt: cached.chatModifiedAt,
    });
  cachedHealthBySession.set(trimmedSession, {
    ...cached,
    health: {
      ...cached.health,
      acknowledged: ack,
    },
  });
}

function isRecentlyUserStopped(sessionUri: string, nowMs: number): boolean {
  const stoppedAt = userStoppedSessions.get(sessionUri);
  if (stoppedAt === undefined) return false;
  if (nowMs - stoppedAt <= USER_STOP_SUPPRESS_TTL_MS) return true;
  userStoppedSessions.delete(sessionUri);
  return false;
}

export function turnProgressFingerprint(turn: Turn): string {
  const assistantLen = (turn.assistantParts || []).reduce((sum, p) => sum + p.length, 0);
  const reasoningLen = (turn.reasoningParts || []).reduce((sum, p) => sum + p.length, 0);
  const toolSig = (turn.toolCalls || [])
    .map((tc) => `${tc.id}:${tc.status}:${tc.arg.length}:${tc.errorMessage ? 1 : 0}`)
    .join(",");
  return `${turn.state}|${turn.finalAssistantText.length}|${assistantLen}|${reasoningLen}|${toolSig}|${turn.inputRequests.length}|${turn.errors.length}`;
}

export function recordSessionTurnProgress(sessionUri: string, turn: Turn | undefined, nowMs = Date.now()): number | null {
  if (!turn) return null;
  const fp = turnProgressFingerprint(turn);
  const existing = sessionProgressMap.get(sessionUri);
  if (!existing || existing.turnId !== turn.id) {
    const startedMs = Date.parse(turn.startedAt || "");
    const initialMs = Number.isFinite(startedMs) ? Math.min(startedMs, nowMs) : nowMs;
    sessionProgressMap.set(sessionUri, {
      turnId: turn.id,
      lastProgressMs: initialMs,
      lastFingerprint: fp,
      observedChange: false,
    });
    return initialMs;
  }
  if (existing.lastFingerprint !== fp) {
    sessionProgressMap.set(sessionUri, {
      turnId: turn.id,
      lastProgressMs: nowMs,
      lastFingerprint: fp,
      observedChange: true,
    });
    return nowMs;
  }
  return existing.lastProgressMs;
}

function resolveThresholds(opts?: HealthEvalOptions): { stallMs: number; clientToolStallMs: number; longToolMs: number } {
  const cfg = readConfig();
  const cfgStallMs =
    typeof cfg.stallMinutes === "number" && Number.isFinite(cfg.stallMinutes) && cfg.stallMinutes > 0
      ? cfg.stallMinutes * 60_000
      : DEFAULT_STALL_THRESHOLD_MS;
  return {
    stallMs: opts?.stallThresholdMs ?? cfgStallMs,
    clientToolStallMs: opts?.clientToolStallMs ?? DEFAULT_CLIENT_TOOL_STALL_MS,
    longToolMs: opts?.longToolThresholdMs ?? DEFAULT_LONG_TOOL_THRESHOLD_MS,
  };
}

function isActiveToolStatus(status: string | null | undefined): boolean {
  return status === "running" || status === "streaming" || status === "in-progress" || status === "executing";
}

function formatMinutesLabel(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} 秒`;
  return `${Math.round(seconds / 60)} 分钟`;
}

function formatToolRunningLabel(seconds: number, longRunning: boolean): string {
  if (longRunning) {
    const hrs = Math.floor(seconds / 3600);
    const remMins = Math.floor((seconds % 3600) / 60);
    const dur =
      hrs > 0
        ? remMins > 0
          ? `${hrs}小时${remMins}分`
          : `${hrs}小时`
        : `${Math.max(1, Math.round(seconds / 60))}分`;
    return `工具已运行很久 · ${dur}`;
  }
  if (seconds < 60) {
    return `工具运行中 · ${Math.max(1, seconds)} 秒`;
  }
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    return remM > 0 ? `工具运行中 · 已 ${hrs}小时${remM}分` : `工具运行中 · 已 ${hrs}小时`;
  }
  return `工具运行中 · 已 ${mins} 分`;
}

function formatBackgroundWaitingLabel(seconds: number): string {
  if (seconds < 60) return "后台运行中";
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    return remM > 0 ? `后台运行中 · 已 ${hrs}小时${remM}分` : `后台运行中 · 已 ${hrs}小时`;
  }
  return `后台运行中 · 已 ${mins} 分`;
}

function buildDelegatedRunningHealth(matchedAgy: AgyRunStatus): SessionHealth {
  const elapsedStr =
    typeof matchedAgy.elapsedSeconds === "number"
      ? `已运行 ${formatMinutesLabel(matchedAgy.elapsedSeconds)}`
      : "运行中";
  const stageTag = matchedAgy.activeStage ? `，阶段 ${matchedAgy.activeStage}` : "";
  const weakTag = matchedAgy.matchConfidence === "weak" ? "，按目录关联" : "";
  return {
    state: "delegated_running",
    label: "委派任务运行中",
    detail: `${matchedAgy.model || "后台任务"}（${matchedAgy.runId}，${elapsedStr}${stageTag}${weakTag}）${matchedAgy.lastLine ? ` · ${matchedAgy.lastLine}` : ""}`,
    reasonCode: "delegated_agy",
    stalledSeconds: null,
    canRetry: false,
    retryPrompt: null,
    agyRun: matchedAgy,
  };
}

function buildBackgroundWaitingHealth(
  detail: SessionDetail,
  nowMs: number,
  fallbackStartMs: number,
  matchedAgy: AgyRunStatus | null,
  customDetail?: string,
): SessionHealth {
  const bgWork = detail.backgroundWork || [];
  const primary = bgWork.length > 0 ? bgWork[bgWork.length - 1] : null;
  const startCandidates = bgWork
    .map((bw) => (bw.startedAt ? Date.parse(bw.startedAt) : NaN))
    .filter((ms) => Number.isFinite(ms));
  const refStartMs = startCandidates.length > 0 ? Math.min(...startCandidates) : fallbackStartMs;
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - refStartMs) / 1000));
  const label = formatBackgroundWaitingLabel(elapsedSeconds);
  const bwTitle = primary ? (primary.label || primary.shellId || primary.id || "后台任务") : "后台任务";
  return {
    state: "background_waiting",
    label,
    detail:
      customDetail ||
      `正在等待后台任务「${bwTitle}」完成通知（已运行 ${formatMinutesLabel(elapsedSeconds)}），期间对话无新输出属正常现象。`,
    reasonCode: "background_work_waiting",
    stalledSeconds: null,
    stuckToolName: primary ? bwTitle : null,
    stuckClientId: null,
    canRetry: false,
    retryPrompt: null,
    agyRun: matchedAgy,
  };
}

function isAuthoritativeExactAgyMatch(run: AgyRunStatus): boolean {
  return (
    run.matchConfidence === "exact" &&
    Boolean(run.runId) &&
    run.matchReason !== "background_work_dir"
  );
}

export function countSameFolderActiveSessions(
  sessions: readonly Pick<SessionSummary, "resource" | "folder" | "workspaceless" | "statusKey">[],
  target: Pick<SessionSummary, "resource" | "folder" | "workspaceless">,
  nowMs = Date.now(),
): number {
  if (target.workspaceless || !target.folder || target.folder === "(workspaceless)") {
    return 1;
  }
  const targetKey = normalizeDirKey(target.folder);
  if (!targetKey) return 1;
  return buildSameFolderActiveSessionCounts(sessions, nowMs).get(targetKey) ?? 1;
}

export function buildSameFolderActiveSessionCounts(
  sessions: readonly Pick<SessionSummary, "resource" | "folder" | "workspaceless" | "statusKey">[],
  nowMs = Date.now(),
): ReadonlyMap<string, number> {
  const activeByFolder = new Map<string, Set<string>>();
  for (const s of sessions) {
    if (s.workspaceless || !s.folder || s.folder === "(workspaceless)") continue;
    const key = normalizeDirKey(s.folder);
    if (!key) continue;
    let activeUris = activeByFolder.get(key);
    if (!activeUris) {
      activeUris = new Set();
      activeByFolder.set(key, activeUris);
    }
    if (s.statusKey === "running") activeUris.add(s.resource);
  }
  const counts = new Map<string, number>();
  for (const [key, activeUris] of activeByFolder) {
    const count = Math.max(1, activeUris.size);
    counts.set(key, count);
    observedSameFolderActiveMap.set(key, { count, updatedAtMs: nowMs });
  }
  while (observedSameFolderActiveMap.size > 120) {
    const oldest = observedSameFolderActiveMap.keys().next().value;
    if (!oldest) break;
    observedSameFolderActiveMap.delete(oldest);
  }
  return counts;
}

export function getObservedSameFolderActiveCount(
  folder: string | null | undefined,
  workspaceless: boolean | undefined,
  minUpdatedAtMs: number,
  nowMs = Date.now(),
): number | null {
  if (workspaceless || !folder || folder === "(workspaceless)") return 1;
  const key = normalizeDirKey(folder);
  if (!key) return null;
  const entry = observedSameFolderActiveMap.get(key);
  if (!entry) return null;
  if (entry.updatedAtMs < minUpdatedAtMs) return null;
  if (nowMs < entry.updatedAtMs || nowMs - entry.updatedAtMs >= 2 * 60_000) return null;
  return entry.count;
}

export function stripClaimedAgyFromCachedSessionHealth(sessionUri: string, runId: string): void {
  const cached = cachedHealthBySession.get(sessionUri);
  if (!cached || !cached.health.agyRun) return;
  if (
    cached.health.agyRun.runId !== runId &&
    cached.health.agyRun.parentRunId !== runId &&
    cached.health.agyRun.activeChildRunId !== runId
  ) {
    return;
  }
  if (
    cached.health.state === "delegated_running" ||
    cached.health.reasonCode === "agy_stalled" ||
    cached.health.reasonCode === "agy_process_dead" ||
    cached.health.reasonCode === "agy_finished_chat_stalled"
  ) {
    cachedHealthBySession.delete(sessionUri);
  } else {
    cachedHealthBySession.set(sessionUri, {
      ...cached,
      health: { ...cached.health, agyRun: null },
    });
  }
}

function collectExactClaimedAgyRunIds(
  excludeSessionUri: string,
  nowMs: number,
  knownRuns: readonly AgyRunStatus[],
  runsDir?: string,
  extra?: ReadonlySet<string>,
): Set<string> {
  const claimed = new Set<string>(extra ? [...extra] : []);
  for (const [uri, entry] of cachedHealthBySession.entries()) {
    if (uri === excludeSessionUri) continue;
    if (nowMs < entry.updatedAtMs || nowMs - entry.updatedAtMs >= AGY_RECENT_WINDOW_MS) continue;
    const run = entry.health.agyRun;
    if (run && isAuthoritativeExactAgyMatch(run)) {
      for (const id of expandAgyRunFamilyIds(run, knownRuns, runsDir)) {
        claimed.add(id);
      }
    }
  }
  return claimed;
}

/**
 * Collects all `runId -> Set<sessionUri>` exact claims across a list of sessions
 * (from already-attached authoritative exact health, per-session scratch/SDK UUID
 * `origin_cwd`, and fresh cached exact diagnoses) across full parent+child run
 * families so list-level weak or directory matching never steals another chat's run.
 */
export function collectListExactAgyClaims(
  sessions: readonly Pick<SessionSummary, "resource" | "health">[],
  agyRuns: readonly AgyRunStatus[],
  nowMs = Date.now(),
  opts?: {
    runsDir?: string;
    agentHostDbPath?: string;
    sessionIdsByUri?: ReadonlyMap<string, readonly string[]>;
  },
): Map<string, Set<string>> {
  const claims = new Map<string, Set<string>>();
  const sessionIdsByUri = opts?.sessionIdsByUri ??
    resolveBatchSessionIdentityIds(
      sessions.map((session) => session.resource),
      opts?.agentHostDbPath,
    );
  const addClaimFamily = (
    run: Pick<AgyRunStatus, "runId" | "parentRunId" | "activeChildRunId">,
    uri: string,
  ) => {
    if (!run.runId || !uri) return;
    for (const fid of expandAgyRunFamilyIds(run, agyRuns, opts?.runsDir)) {
      let owners = claims.get(fid);
      if (!owners) {
        owners = new Set<string>();
        claims.set(fid, owners);
      }
      owners.add(uri);
    }
  };

  for (const [uri, entry] of cachedHealthBySession.entries()) {
    if (nowMs < entry.updatedAtMs || nowMs - entry.updatedAtMs >= AGY_RECENT_WINDOW_MS) continue;
    const run = entry.health.agyRun;
    if (run && isAuthoritativeExactAgyMatch(run)) {
      addClaimFamily(run, uri);
    }
  }

  for (const s of sessions) {
    const run = s.health?.agyRun;
    if (run && isAuthoritativeExactAgyMatch(run)) {
      addClaimFamily(run, s.resource);
    }
    const sessionIds = sessionIdsByUri.get(s.resource) ?? [];
    if (sessionIds.length > 0 && agyRuns.length > 0) {
      for (const r of agyRuns) {
        if (originCwdMatchesSessionId(r.originCwd, sessionIds)) {
          addClaimFamily(r, s.resource);
        }
      }
    }
  }

  return claims;
}

export function getExcludedAgyRunIdsFromClaims(
  claims: ReadonlyMap<string, ReadonlySet<string>>,
  sessionUri: string,
): Set<string> {
  const excluded = new Set<string>();
  for (const [runId, owners] of claims.entries()) {
    for (const owner of owners) {
      if (owner !== sessionUri) {
        excluded.add(runId);
        break;
      }
    }
  }
  return excluded;
}

function isRunIdReferencedInTurn(
  runId: string,
  turn: Turn | undefined,
  runsDir?: string,
  knownRunIds?: ReadonlySet<string>,
): boolean {
  if (!turn || !runId) return false;
  if (turn.agyRunIds?.includes(runId)) return true;
  const extractOpts = {
    ...(runsDir !== undefined ? { runsDir } : {}),
    ...(knownRunIds ? { knownRunIds } : {}),
  };
  for (const tc of turn.toolCalls || []) {
    if (tc.arg && extractAgyRunIdsFromText(tc.arg, extractOpts).includes(runId)) return true;
  }
  if (turn.finalAssistantText && extractAgyRunIdsFromText(turn.finalAssistantText, extractOpts).includes(runId)) {
    return true;
  }
  for (const part of turn.assistantParts || []) {
    if (part && extractAgyRunIdsFromText(part, extractOpts).includes(runId)) return true;
  }
  return false;
}

/**
 * Determines whether an exact-matched `agy` run belongs to the current turn /
 * active `backgroundWork` (rather than being a dead/stalled/finished leftover
 * from an earlier turn in `turns[-2..-3]`).
 */
function isExactAgyRelevantToCurrentWork(
  exactAgy: AgyRunStatus,
  lastTurn: Turn | undefined,
  runsDir?: string,
  knownRunIds?: ReadonlySet<string>,
): boolean {
  if (exactAgy.matchReason === "background_work" || exactAgy.matchReason === "background_work_dir") {
    return true;
  }

  const turnStartMs = Date.parse(lastTurn?.startedAt || "");
  const agyLastMs = Date.parse(exactAgy.lastActivityAt || exactAgy.updatedAt || exactAgy.startedAt || "");
  const agyStartMs = Date.parse(exactAgy.startedAt || "");
  const isLiveHealthy = exactAgy.alive && (exactAgy.healthState ?? "running") === "running";

  if (
    (exactAgy.matchReason === "tool_input" || exactAgy.matchReason === "turn_text") &&
    isRunIdReferencedInTurn(exactAgy.runId, lastTurn, runsDir, knownRunIds)
  ) {
    // A dead/stalled/finished run that already stopped before this turn started cannot explain a stall in this turn
    if (
      !isLiveHealthy &&
      Number.isFinite(turnStartMs) &&
      Number.isFinite(agyLastMs) &&
      agyLastMs < turnStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS
    ) {
      return false;
    }
    return true;
  }

  if (Number.isFinite(turnStartMs)) {
    if (Number.isFinite(agyLastMs) && agyLastMs >= turnStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS) return true;
    if (
      exactAgy.matchReason === "session_origin_cwd" &&
      Number.isFinite(agyStartMs) &&
      agyStartMs >= turnStartMs - AGY_CAUSAL_TIME_TOLERANCE_MS
    ) {
      return true;
    }
    return false;
  }

  return exactAgy.matchReason === "session_origin_cwd";
}

function evaluateExactAgyForWaitingSession(params: {
  detail: SessionDetail;
  exactAgy: AgyRunStatus;
  exactAgyRelevant: boolean;
  lastTurn: Turn | undefined;
  isRunning: boolean;
  hasBackgroundWork: boolean;
  hasActiveServerWork: boolean;
  nowMs: number;
  lastActivityMs: number;
  idleSeconds: number;
  stallMs: number;
  retryPrompt: string | null;
}): SessionHealth | null {
  const {
    detail,
    exactAgy,
    exactAgyRelevant,
    lastTurn,
    isRunning,
    hasBackgroundWork,
    hasActiveServerWork,
    nowMs,
    lastActivityMs,
    idleSeconds,
    stallMs,
    retryPrompt,
  } = params;

  const exactHealth = exactAgy.healthState ?? (exactAgy.alive ? "running" : "unknown");

  if (exactAgyRelevant && exactHealth === "stalled") {
    const stalledSec = exactAgy.lastActivitySecondsAgo ?? idleSeconds;
    return {
      state: "stalled",
      label: "可能卡住（委派任务停滞）",
      detail: `关联的委派任务（${exactAgy.runId}）${exactAgy.stallReason || "长时间无新进度"}，可能已挂起。`,
      reasonCode: "agy_stalled",
      stalledSeconds: stalledSec,
      stuckToolName: null,
      stuckClientId: null,
      canRetry: Boolean(retryPrompt),
      retryPrompt,
      agyRun: exactAgy,
    };
  }

  // If the linked agy run is no longer alive (either crashed `dead` without summary.json OR
  // reached terminal state with summary.json) and Copilot already moved on to another active
  // server tool / tool-subchat with no attached backgroundWork, never false-alert.
  // (Sync blocking hangs where exactAgy.alive && exactHealth === "stalled" were handled above.)
  if (!exactAgy.alive && hasActiveServerWork && !hasBackgroundWork) {
    return null;
  }

  if (exactAgyRelevant && exactHealth === "dead") {
    if (hasBackgroundWork) {
      const bgItems = detail.backgroundWork || [];
      if (!bgItems.some((bw) => isRunCausallyValidForBgWork(exactAgy, bw))) {
        return null;
      }
    }
    const deadSec = exactAgy.lastActivitySecondsAgo ?? idleSeconds;
    return {
      state: "stalled",
      label: "可能卡住（委派进程已退出）",
      detail: `关联的委派任务（${exactAgy.runId}）${exactAgy.stallReason || "进程已退出且未生成 summary.json"}，对话可能未收到完成通知。`,
      reasonCode: "agy_process_dead",
      stalledSeconds: deadSec,
      stuckToolName: null,
      stuckClientId: null,
      canRetry: Boolean(retryPrompt),
      retryPrompt,
      agyRun: exactAgy,
    };
  }

  if (exactAgyRelevant && exactAgy.alive && exactHealth === "running") {
    return buildDelegatedRunningHealth(exactAgy);
  }

  if (!exactAgy.alive && exactAgyRelevant && exactHealth === "unknown") {
    if (hasBackgroundWork) {
      return buildBackgroundWaitingHealth(
        detail,
        nowMs,
        lastActivityMs,
        exactAgy,
        `关联的委派任务（${exactAgy.runId}）元数据暂不可用或状态未知，正在等待后台任务状态更新。`,
      );
    }
    // Never falsely claim the delegated process "ended (ok)" when metadata is unknown/unreadable;
    // fall through so active server tools or genuine silent_stall (>= stallMs) evaluate accurately.
    return null;
  }

  // Exact agy run already reached a terminal state (summary.json / finished_at exists)
  if (!exactAgy.alive && exactAgyRelevant) {
    const agyFinishedMs = Date.parse(exactAgy.updatedAt || exactAgy.lastActivityAt || "");
    if (!Number.isFinite(agyFinishedMs)) return null;

    // Causal time check (applies uniformly regardless of matchReason, including background_work):
    // if no active backgroundWork shell is causally compatible with this finished run (e.g. a newer
    // shell started after this run finished), Copilot has already moved on — never false-alert.
    if (hasBackgroundWork) {
      const bgItems = detail.backgroundWork || [];
      const causallyOwnedByActiveBg = bgItems.some((bw) => isRunCausallyValidForBgWork(exactAgy, bw));
      if (!causallyOwnedByActiveBg) {
        return null;
      }
    }

    const postFinishRefMs = Math.max(lastActivityMs, agyFinishedMs);
    const postFinishIdleMs = Math.max(0, nowMs - postFinishRefMs);
    const postFinishIdleSec = Math.floor(postFinishIdleMs / 1000);
    const waitingAfterEnd =
      hasBackgroundWork || (detail.statusKey === "running" && lastTurn?.state === "complete");

    if (waitingAfterEnd) {
      if (postFinishIdleMs >= stallMs) {
        return {
          state: "stalled",
          label: "可能卡住（委派任务已结束但对话未继续）",
          detail: `关联的委派任务（${exactAgy.runId}）已结束（${exactAgy.status}），但超过 ${formatMinutesLabel(postFinishIdleSec)} 对话仍未继续，可能未收到后台完成通知。`,
          reasonCode: "agy_finished_chat_stalled",
          stalledSeconds: postFinishIdleSec,
          stuckToolName: null,
          stuckClientId: null,
          canRetry: Boolean(retryPrompt),
          retryPrompt,
          agyRun: exactAgy,
        };
      }
      return buildBackgroundWaitingHealth(
        detail,
        nowMs,
        lastActivityMs,
        exactAgy,
        `委派任务（${exactAgy.runId}）已结束（${exactAgy.status}），正在等待对话接收完成通知。`,
      );
    }

    if (isRunning && lastActivityMs <= agyFinishedMs + 10_000) {
      if (postFinishIdleMs >= stallMs) {
        return {
          state: "stalled",
          label: "可能卡住（委派任务已结束但对话未继续）",
          detail: `关联的委派任务（${exactAgy.runId}）已结束（${exactAgy.status}），超过 ${formatMinutesLabel(postFinishIdleSec)} 对话仍无后续进展。`,
          reasonCode: "agy_finished_chat_stalled",
          stalledSeconds: postFinishIdleSec,
          stuckToolName: null,
          stuckClientId: null,
          canRetry: Boolean(retryPrompt),
          retryPrompt,
          agyRun: exactAgy,
        };
      }
      if (agyFinishedMs > lastActivityMs) {
        return {
          state: "healthy",
          label: "",
          detail: null,
          reasonCode: "none",
          agyRun: exactAgy,
        };
      }
    }
  }

  return null;
}

/**
 * Evaluates a `SessionDetail` for interrupted/dead turns, stalled runs,
 * stuck VS Code client tools (e.g. `tool_search_tool` on a background window),
 * attached background work (async shells / background scripts / subagents),
 * active long-running server tools, and Antigravity (`agy-run`) delegations.
 */
export function evaluateDetailHealth(detail: SessionDetail, opts: HealthEvalOptions = {}): SessionHealth {
  const nowMs = opts.nowMs ?? Date.now();
  const { stallMs, clientToolStallMs, longToolMs } = resolveThresholds(opts);
  const allowDirectDiskLookup = opts.allowDirectDiskLookup ?? (opts.agyRuns === undefined);
  const runs =
    opts.agyRuns ??
    scanRecentAgyRuns(nowMs, 12, {
      runsDir: opts.agyRunsDir,
      heartbeatStallMs: opts.agyHeartbeatStallMs,
      idleStallMs: opts.agyIdleStallMs,
      checkPid: opts.agyCheckPid,
    });
  const excludedRunIds = collectExactClaimedAgyRunIds(
    detail.resource,
    nowMs,
    runs,
    opts.agyRunsDir,
    opts.excludedAgyRunIds,
  );
  const matchedAgy = matchAgyRunForSession(
    {
      sessionUri: detail.resource,
      folder: detail.folder,
      workspaceless: detail.workspaceless,
      backgroundWork: detail.backgroundWork,
      turns: detail.turns,
      createdAt: detail.createdAt,
      modifiedAt: detail.modifiedAt,
      statusKey: detail.statusKey,
    },
    runs,
    nowMs,
    {
      allowDirectDiskLookup,
      runsDir: opts.agyRunsDir,
      heartbeatStallMs: opts.agyHeartbeatStallMs,
      idleStallMs: opts.agyIdleStallMs,
      checkPid: opts.agyCheckPid,
      excludedRunIds,
      sameFolderActiveSessionCount: opts.sameFolderActiveSessionCount,
      agentHostDbPath: opts.agentHostDbPath,
      sessionIdentityIds: opts.sessionIdentityIds,
    },
  );
  const pendingExplicitRunId = !matchedAgy
    ? extractPendingExplicitBgRunId({
        backgroundWork: detail.backgroundWork,
        runs,
        runsDir: opts.agyRunsDir,
        nowMs,
      })
    : null;

  const isPrimaryChat = isDetailForPrimaryChat(detail);
  const defaultChatUri = resolveDetailDefaultChatUri(detail);
  const progressScopeKey = isPrimaryChat
    ? detail.resource
    : makeFailureAckStorageKey(detail.resource, detail.chatUri);
  const lastTurn = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : undefined;
  const retryPrompt = lastTurn?.userText?.trim() ? lastTurn.userText.trim() : null;
  const trackedMs =
    opts.lastProgressMs !== undefined
      ? opts.lastProgressMs
      : recordSessionTurnProgress(progressScopeKey, lastTurn, nowMs);
  const trackedRecord = lastTurn ? sessionProgressMap.get(progressScopeKey) : undefined;
  const modifiedMs = Date.parse(detail.modifiedAt || "");
  const startedMs = Date.parse(lastTurn?.startedAt || "");
  const effectiveTrackedMs =
    opts.lastProgressMs !== undefined
      ? trackedMs
      : Number.isFinite(startedMs) || trackedRecord?.observedChange
        ? trackedMs
        : null;
  const activityCandidates = [effectiveTrackedMs, modifiedMs, startedMs].filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n),
  );
  const lastActivityMs = activityCandidates.length > 0 ? Math.max(...activityCandidates) : nowMs;
  const idleMs = Math.max(0, nowMs - lastActivityMs);
  const idleSeconds = Math.floor(idleMs / 1000);

  const hasPendingToolConfirmation = Boolean(
    lastTurn?.toolCalls.some(
      (tc) => tc.status === "pending-confirmation" || tc.status === "pending-result-confirmation",
    ),
  );
  const waitingForUser =
    detail.statusKey === "input" || detail.inputNeeded.length > 0 || hasPendingToolConfirmation;
  const turnExplicitlyEnded =
    Boolean(lastTurn) &&
    (lastTurn!.state === "complete" || lastTurn!.state === "cancelled" || lastTurn!.state === "error");
  const isRunning =
    !waitingForUser &&
    (lastTurn?.state === "running" || (detail.statusKey === "running" && !turnExplicitlyEnded));

  const bgWork = detail.backgroundWork || [];
  const hasBackgroundWork = bgWork.length > 0;
  const allBgExplicitlyNonAgy =
    hasBackgroundWork && bgWork.every((bw) => classifyBackgroundWorkAgy(bw) === "non_agy");
  const exactAgy = matchedAgy && matchedAgy.matchConfidence === "exact" ? matchedAgy : null;
  const agyHealth = matchedAgy?.healthState ?? (matchedAgy?.alive ? "running" : "unknown");
  const knownRunIds = new Set(runs.map((r) => r.runId));
  const exactAgyRelevant = exactAgy
    ? isExactAgyRelevantToCurrentWork(exactAgy, lastTurn, opts.agyRunsDir, knownRunIds)
    : false;

  let health: SessionHealth;

  // 1. Check active running turn
  if (isRunning) {
    // 1a. Stuck on a client-contributed tool (e.g. VS Code workbench tool_search_tool)
    const activeClientTool = lastTurn?.toolCalls.find(
      (tc) =>
        isActiveToolStatus(tc.status) &&
        tc.contributorKind === "client",
    );
    if (activeClientTool && idleMs >= clientToolStallMs) {
      const shortClient = activeClientTool.contributorClientId
        ? activeClientTool.contributorClientId.slice(0, 8)
        : "桌面客户端";
      health = {
        state: "stalled_client_tool",
        label: "可能卡住（客户端工具无响应）",
        detail: `工具「${activeClientTool.displayName || activeClientTool.name}」等待 VS Code 客户端 ${shortClient} 已超过 ${formatMinutesLabel(idleSeconds)}，可能因窗口切后台或已断开导致挂起。`,
        reasonCode: "client_tool_stall",
        stalledSeconds: idleSeconds,
        stuckToolName: activeClientTool.displayName || activeClientTool.name,
        stuckClientId: activeClientTool.contributorClientId || null,
        canRetry: Boolean(retryPrompt),
        retryPrompt,
        agyRun: matchedAgy,
      };
      cacheDetailHealthIfPrimary(detail, health, nowMs);
      return health;
    }

    const activeServerTool = lastTurn?.toolCalls.find(
      (tc) => isActiveToolStatus(tc.status) && tc.contributorKind !== "client",
    );
    const activeToolSubchat = detail.chats.find(
      (c) =>
        !c.isDefault &&
        !c.isArchived &&
        ((c.status ?? 0) & SessionStatus.IsArchived) === 0 &&
        c.originKind === "tool" &&
        c.statusKey === "running",
    );

    // 1b. Exact-matched Antigravity (`agy-run`) run: judge liveness directly from current agy evidence
    if (exactAgy) {
      const exactResult = evaluateExactAgyForWaitingSession({
        detail,
        exactAgy,
        exactAgyRelevant,
        lastTurn,
        isRunning: true,
        hasBackgroundWork,
        hasActiveServerWork: Boolean(activeServerTool || activeToolSubchat),
        nowMs,
        lastActivityMs,
        idleSeconds,
        stallMs,
        retryPrompt,
      });
      if (exactResult) {
        cacheDetailHealthIfPrimary(detail, exactResult, nowMs);
        return exactResult;
      }
    }

    // 1c. Attached background work (e.g. async PowerShell running a long build, external script,
    // or unlinked agy runner): Copilot is awaiting runtime completion notification.
    // Note: weak directory matches NEVER bypass into `delegated_running` or suppress `silent_stall` (1e).
    if (hasBackgroundWork) {
      health = buildBackgroundWaitingHealth(
        detail,
        nowMs,
        lastActivityMs,
        allBgExplicitlyNonAgy ? null : matchedAgy,
        pendingExplicitRunId
          ? `正在等待委派任务（${pendingExplicitRunId}）启动或获取工作区锁，期间对话无新输出属正常现象。`
          : undefined,
      );
      cacheDetailHealthIfPrimary(detail, health, nowMs);
      return health;
    }

    // 1d. Active server-side tool call (e.g. powershell, read_powershell, background task, subagent)
    // or active tool-origin subchat: normal long-running execution, NEVER yellow "可能卡住"!
    if (activeServerTool || activeToolSubchat) {
      const toolLabel = activeServerTool
        ? activeServerTool.displayName || activeServerTool.name
        : activeToolSubchat?.title || "后台子任务";
      const showToolNoticeMs = Math.min(DEFAULT_TOOL_RUNNING_LABEL_MS, stallMs);
      if (idleMs >= longToolMs) {
        health = {
          state: "tool_long_running",
          label: formatToolRunningLabel(idleSeconds, true),
          detail: `服务端工具「${toolLabel}」已持续运行 ${formatMinutesLabel(idleSeconds)}，目前仍在执行中；如确需中止可手动停止。`,
          reasonCode: "server_tool_long_running",
          stalledSeconds: null,
          stuckToolName: toolLabel,
          stuckClientId: null,
          canRetry: false,
          retryPrompt: null,
          agyRun: matchedAgy,
        };
        cacheDetailHealthIfPrimary(detail, health, nowMs);
        return health;
      }
      if (idleMs >= showToolNoticeMs) {
        health = {
          state: "tool_running",
          label: formatToolRunningLabel(idleSeconds, false),
          detail: `正在执行「${toolLabel}」（已运行 ${formatMinutesLabel(idleSeconds)}），长耗时命令或子代理期间暂无文本输出属正常现象。`,
          reasonCode: "server_tool_running",
          stalledSeconds: null,
          stuckToolName: toolLabel,
          stuckClientId: null,
          canRetry: false,
          retryPrompt: null,
          agyRun: matchedAgy,
        };
        cacheDetailHealthIfPrimary(detail, health, nowMs);
        return health;
      }
      health = {
        state: "healthy",
        label: "",
        detail: null,
        reasonCode: "none",
        agyRun: matchedAgy,
      };
      cacheDetailHealthIfPrimary(detail, health, nowMs);
      return health;
    }

    // 1e. General silent stall (no active server tool, no attached background work, no live agy run,
    // and no assistant/reasoning/tool/modifiedAt progress for >= stallMs).
    if (idleMs >= stallMs) {
      health = {
        state: "stalled",
        label: "可能卡住",
        detail: `已连续 ${formatMinutesLabel(idleSeconds)} 无任何输出或工具进展，可能已挂起。`,
        reasonCode: "silent_stall",
        stalledSeconds: idleSeconds,
        stuckToolName: null,
        stuckClientId: null,
        canRetry: Boolean(retryPrompt),
        retryPrompt,
        agyRun: matchedAgy,
      };
      cacheDetailHealthIfPrimary(detail, health, nowMs);
      return health;
    }
  }

  // 2. Check ended turns that died / errored / silently interrupted (e.g. Turn #10 cancelled, Turn #11 failed tool + empty reply)
  if (!isRunning && !waitingForUser && lastTurn) {
    const activeChatSummary =
      detail.chatUri && Array.isArray(detail.chats)
        ? detail.chats.find((c) => c.resource === detail.chatUri)
        : undefined;
    const chatHasErrorStatus = isPrimaryChat
      ? detail.statusKey === "error"
      : activeChatSummary?.statusKey === "error";
    const detailSummaryModAt = isPrimaryChat
      ? (detail.sessionModifiedAt ?? detail.modifiedAt ?? null)
      : null;
    const detailChatModAt = detail.modifiedAt ?? activeChatSummary?.modifiedAt ?? null;
    const ackLookupOpts = {
      chatModifiedAt: detailChatModAt,
      chatUri: detail.chatUri,
      defaultChatUri,
    };

    const replyText = [lastTurn.finalAssistantText, ...(lastTurn.assistantParts || [])]
      .map((s) => s.trim())
      .filter(Boolean)
      .join("");
    const failedTool = [...(lastTurn.toolCalls || [])]
      .reverse()
      .find(
        (tc) =>
          tc.status === "error" ||
          tc.status === "failed" ||
          tc.status === "cancelled" ||
          Boolean(tc.errorMessage),
      );

    if (chatHasErrorStatus || lastTurn.state === "error") {
      const reason = lastTurn.errors[0] || failedTool?.errorMessage || "本轮执行遇到错误并已终止。";
      const failureKey = computeInterruptedFailureKey({
        lastTurnId: lastTurn.id,
        reasonCode: "turn_error",
        detailText: reason,
        modifiedAt: detail.modifiedAt,
      });
      const acknowledged = isFailureAcknowledgedForSession(
        detail.resource,
        failureKey,
        detailSummaryModAt,
        ackLookupOpts,
      );
      health = {
        state: "interrupted",
        label: "已中断（执行出错）",
        detail: reason,
        reasonCode: "turn_error",
        stalledSeconds: null,
        stuckToolName: failedTool ? (failedTool.displayName || failedTool.name) : null,
        stuckClientId: failedTool?.contributorClientId || null,
        canRetry: Boolean(retryPrompt),
        retryPrompt,
        failureKey,
        acknowledged,
        agyRun: matchedAgy,
      };
      cacheDetailHealthIfPrimary(detail, health, nowMs);
      return health;
    }

    const cancelledHadWork =
      Boolean(lastTurn.userText?.trim()) ||
      Boolean(lastTurn.reasoningParts?.some((part) => part.trim())) ||
      (lastTurn.toolCalls?.length ?? 0) > 0 ||
      (lastTurn.errors?.length ?? 0) > 0 ||
      Boolean(failedTool);
    if (
      lastTurn.state === "cancelled" &&
      !replyText &&
      !cancelledHadWork
    ) {
      health = {
        state: "healthy",
        label: "",
        detail: null,
        reasonCode: "none",
        agyRun: matchedAgy,
      };
      cacheDetailHealthIfPrimary(detail, health, nowMs);
      return health;
    }

    if (lastTurn.state === "cancelled" && !replyText) {
      const reason = failedTool
        ? `本轮在执行「${failedTool.displayName || failedTool.name}」时被中断，未产生回复。`
        : "上一轮已被取消或中断，未产生最终回复。";
      const failureKey = computeInterruptedFailureKey({
        lastTurnId: lastTurn.id,
        reasonCode: "cancelled_empty",
        detailText: reason,
        modifiedAt: detail.modifiedAt,
      });
      const acknowledged = isFailureAcknowledgedForSession(
        detail.resource,
        failureKey,
        detailSummaryModAt,
        ackLookupOpts,
      );
      health = {
        state: "interrupted",
        label: "已中断",
        detail: reason,
        reasonCode: "cancelled_empty",
        stalledSeconds: null,
        stuckToolName: failedTool ? (failedTool.displayName || failedTool.name) : null,
        stuckClientId: failedTool?.contributorClientId || null,
        canRetry: Boolean(retryPrompt),
        retryPrompt,
        failureKey,
        acknowledged,
        agyRun: matchedAgy,
      };
      cacheDetailHealthIfPrimary(detail, health, nowMs);
      return health;
    }

    if (lastTurn.state === "complete" && !replyText && failedTool) {
      const errText = failedTool.errorMessage || `工具「${failedTool.displayName || failedTool.name}」执行失败`;
      const isDisconnect = /disconnect|interrupt|cancel/i.test(errText);
      const failureKey = computeInterruptedFailureKey({
        lastTurnId: lastTurn.id,
        reasonCode: "tool_failed_empty",
        detailText: errText,
        modifiedAt: detail.modifiedAt,
      });
      const acknowledged = isFailureAcknowledgedForSession(
        detail.resource,
        failureKey,
        detailSummaryModAt,
        ackLookupOpts,
      );
      health = {
        state: "interrupted",
        label: isDisconnect ? "已中断（客户端断连）" : "已中断（工具失败）",
        detail: errText,
        reasonCode: "tool_failed_empty",
        stalledSeconds: null,
        stuckToolName: failedTool.displayName || failedTool.name,
        stuckClientId: failedTool.contributorClientId || null,
        canRetry: Boolean(retryPrompt),
        retryPrompt,
        failureKey,
        acknowledged,
        agyRun: matchedAgy,
      };
      cacheDetailHealthIfPrimary(detail, health, nowMs);
      return health;
    }
  }

  // 3. Even when Copilot already ended its turn (`lastTurn.state === "complete"`), check exact agy
  // stall / death / finished-but-chat-stalled uniformly while waiting on background work,
  // or surface live delegated Antigravity run / attached background work neutrally.
  if (!waitingForUser && exactAgy && (detail.statusKey === "running" || hasBackgroundWork)) {
    const exactResult = evaluateExactAgyForWaitingSession({
      detail,
      exactAgy,
      exactAgyRelevant,
      lastTurn,
      isRunning: false,
      hasBackgroundWork,
      hasActiveServerWork: false,
      nowMs,
      lastActivityMs,
      idleSeconds,
      stallMs,
      retryPrompt,
    });
    if (exactResult) {
      cacheDetailHealthIfPrimary(detail, exactResult, nowMs);
      return exactResult;
    }
  }

  // Only exact launch / ownership matches (active backgroundWork, confirmed launch tool_input,
  // or scratch UUID `session_origin_cwd`) may mark a session `delegated_running`; bare prose
  // (`turn_text`) and weak directory matches NEVER promote `idle` or unrelated sessions.
  const canPromoteIdleToDelegated =
    detail.statusKey === "running" ||
    hasBackgroundWork ||
    exactAgy?.matchReason === "session_origin_cwd" ||
    exactAgy?.matchReason === "tool_input" ||
    exactAgy?.matchReason === "background_work" ||
    exactAgy?.matchReason === "background_work_dir";
  if (
    !waitingForUser &&
    detail.statusKey !== "error" &&
    exactAgy?.alive &&
    agyHealth === "running" &&
    canPromoteIdleToDelegated
  ) {
    health = buildDelegatedRunningHealth(exactAgy);
    cacheDetailHealthIfPrimary(detail, health, nowMs);
    return health;
  }

  if (!waitingForUser && hasBackgroundWork) {
    health = buildBackgroundWaitingHealth(
      detail,
      nowMs,
      Number.isFinite(modifiedMs) ? modifiedMs : nowMs,
      allBgExplicitlyNonAgy ? null : matchedAgy,
      pendingExplicitRunId
        ? `正在等待委派任务（${pendingExplicitRunId}）启动或获取工作区锁，期间对话无新输出属正常现象。`
        : undefined,
    );
    cacheDetailHealthIfPrimary(detail, health, nowMs);
    return health;
  }

  if (!waitingForUser && detail.statusKey === "running" && turnExplicitlyEnded && lastTurn?.state === "complete") {
    health = buildBackgroundWaitingHealth(
      detail,
      nowMs,
      Number.isFinite(modifiedMs) ? modifiedMs : nowMs,
      matchedAgy,
      "本轮回复已结束，对话仍在等待后台任务完成通知。",
    );
    cacheDetailHealthIfPrimary(detail, health, nowMs);
    return health;
  }

  health = {
    state: "healthy",
    label: "",
    detail: null,
    reasonCode: waitingForUser ? "waiting_input" : "none",
    agyRun: matchedAgy,
  };
  cacheDetailHealthIfPrimary(detail, health, nowMs);
  return health;
}

function cacheDetailHealthIfPrimary(
  detail: SessionDetail,
  health: SessionHealth,
  nowMs: number,
): void {
  if (!isDetailForPrimaryChat(detail)) return;
  const defaultChatMeta =
    detail.chats?.find((c) => c.isDefault) ??
    (detail.chats?.length === 1 ? detail.chats[0] : undefined);
  const chatModifiedAt = detail.modifiedAt ?? defaultChatMeta?.modifiedAt ?? null;
  const sessionModifiedAt = detail.sessionModifiedAt ?? detail.modifiedAt ?? null;
  const chatUri = detail.chatUri ?? resolveDetailDefaultChatUri(detail);
  cacheHealth(detail.resource, health, nowMs, {
    chatModifiedAt,
    sessionModifiedAt,
    chatUri,
    sourceStatusKey: detail.statusKey,
  });
}

function cacheHealth(
  sessionUri: string,
  health: SessionHealth,
  nowMs: number,
  meta?: {
    chatModifiedAt?: string | null;
    sessionModifiedAt?: string | null;
    chatUri?: string | null;
    sourceStatusKey?: SessionDetail["statusKey"] | null;
  },
): void {
  const chatMod = meta?.chatModifiedAt?.trim() || null;
  const sessMod = meta?.sessionModifiedAt?.trim() || null;
  const chatModMs = parseTimestampMs(chatMod);
  const sessModMs = parseTimestampMs(sessMod);
  cachedHealthBySession.set(sessionUri, {
    health,
    updatedAtMs: nowMs,
    sourceModifiedAtMs: chatModMs ?? sessModMs,
    chatModifiedAtMs: chatModMs,
    sessionModifiedAtMs: sessModMs,
    chatModifiedAt: chatMod,
    sessionModifiedAt: sessMod,
    chatUri: meta?.chatUri?.trim() || null,
    sourceStatusKey: meta?.sourceStatusKey ?? null,
  });
  if (cachedHealthBySession.size > 120) {
    const oldest = cachedHealthBySession.keys().next().value;
    if (oldest) cachedHealthBySession.delete(oldest);
  }
}

export function getCachedSessionHealthAgeMs(sessionUri: string, nowMs = Date.now()): number | null {
  const cached = cachedHealthBySession.get(sessionUri);
  if (!cached) return null;
  return Math.max(0, nowMs - cached.updatedAtMs);
}

/**
 * Lightweight list-level health badge derivation (reuses recent detail evaluation
 * + checks active tool subchats + running session `modifiedAt` age + live `agy-run` match).
 */
export function evaluateSummaryHealth(summary: SessionSummary, opts: HealthEvalOptions = {}): SessionHealth | null {
  const nowMs = opts.nowMs ?? Date.now();
  const { stallMs, longToolMs } = resolveThresholds(opts);
  const runs =
    opts.agyRuns ??
    scanRecentAgyRuns(nowMs, 12, {
      runsDir: opts.agyRunsDir,
      heartbeatStallMs: opts.agyHeartbeatStallMs,
      idleStallMs: opts.agyIdleStallMs,
      checkPid: opts.agyCheckPid,
    });
  const excludedRunIds = collectExactClaimedAgyRunIds(
    summary.resource,
    nowMs,
    runs,
    opts.agyRunsDir,
    opts.excludedAgyRunIds,
  );
  const matchedAgy = matchAgyRunForSession(
    {
      sessionUri: summary.resource,
      folder: summary.folder,
      workspaceless: summary.workspaceless,
      createdAt: summary.createdAt,
      modifiedAt: summary.modifiedAt,
      statusKey: summary.statusKey,
    },
    runs,
    nowMs,
    {
      allowDirectDiskLookup: false,
      excludedRunIds,
      sameFolderActiveSessionCount: opts.sameFolderActiveSessionCount,
      agentHostDbPath: opts.agentHostDbPath,
      sessionIdentityIds: opts.sessionIdentityIds,
    },
  );
  const agyLiveHealthy = Boolean(matchedAgy?.alive && (matchedAgy.healthState ?? "running") === "running");
  const matchedIsExact = matchedAgy?.matchConfidence === "exact";

  const resolveFreshRunForCache = (runId: string): AgyRunStatus | null => {
    const inScan = runs.find((r) => r.runId === runId);
    if (inScan) return inScan;
    const allowDisk = opts.allowDirectDiskLookup ?? (opts.agyRuns === undefined || Boolean(opts.agyRunsDir));
    if (allowDisk) {
      const fromDisk = readAgyRunStatusById(runId, {
        nowMs,
        runsDir: opts.agyRunsDir,
        heartbeatStallMs: opts.agyHeartbeatStallMs,
        idleStallMs: opts.agyIdleStallMs,
        checkPid: opts.agyCheckPid,
      });
      if (fromDisk?.isChildStage && fromDisk.parentRunId) {
        const rootInScan = runs.find((r) => r.runId === fromDisk.parentRunId);
        if (rootInScan && (rootInScan.alive || !fromDisk.alive)) return rootInScan;
        const rootFromDisk = readAgyRunStatusById(fromDisk.parentRunId, {
          nowMs,
          runsDir: opts.agyRunsDir,
          heartbeatStallMs: opts.agyHeartbeatStallMs,
          idleStallMs: opts.agyIdleStallMs,
          checkPid: opts.agyCheckPid,
        });
        if (rootFromDisk && (rootFromDisk.alive || !fromDisk.alive)) return rootFromDisk;
      }
      return fromDisk;
    }
    return null;
  };

  // Reuse recent detail-level diagnosis (including background_waiting / tool_running / delegated_running / stalled),
  // ALWAYS verifying fresh liveness for cached exact `agyRun`s and invalidating stale stall warnings
  // whenever authoritative newer chat activity arrives (including fallback, reconnect, and >6-session paths).
  const cached = cachedHealthBySession.get(summary.resource);
  if (cached && nowMs >= cached.updatedAtMs && nowMs - cached.updatedAtMs < 5 * 60_000) {
    const c = cached.health;
    const isCachedStallWarning = c.state === "stalled" || c.state === "stalled_client_tool";
    const summaryModMs = Date.parse(summary.modifiedAt || "");
    const defaultChat =
      summary.chats.find((ch) => ch.isDefault) ??
      (summary.chats.length === 1 ? summary.chats[0] : undefined);
    const defaultChatModMs = Date.parse(defaultChat?.modifiedAt || "");
    const effectiveSummaryModMs =
      Number.isFinite(summaryModMs) && Number.isFinite(defaultChatModMs)
        ? Math.max(summaryModMs, defaultChatModMs)
        : Number.isFinite(summaryModMs)
          ? summaryModMs
          : defaultChatModMs;
    const hasNewerChatActivity =
      Number.isFinite(effectiveSummaryModMs) &&
      (effectiveSummaryModMs > cached.updatedAtMs ||
        (cached.sourceModifiedAtMs !== null &&
          effectiveSummaryModMs > cached.sourceModifiedAtMs &&
          (!Number.isFinite(defaultChatModMs) || defaultChatModMs > cached.sourceModifiedAtMs) &&
          nowMs - effectiveSummaryModMs < stallMs));

    const cachedExactAmbiguousSameFolder = Boolean(
      c.agyRun &&
        c.agyRun.matchConfidence === "exact" &&
        c.agyRun.matchReason === "background_work_dir" &&
        (opts.sameFolderActiveSessionCount ?? 1) > 1,
    );
    const cachedExactClaimedElsewhere = Boolean(
      c.agyRun &&
        c.agyRun.matchConfidence === "exact" &&
        c.agyRun.matchReason === "background_work_dir" &&
        (excludedRunIds.has(c.agyRun.runId) || cachedExactAmbiguousSameFolder),
    );
    const cachedHasExactAgy = c.agyRun?.matchConfidence === "exact" && !cachedExactClaimedElsewhere;
    const cachedWeakInvalidated = Boolean(
      c.agyRun && (!cachedHasExactAgy) && (excludedRunIds.has(c.agyRun.runId) || cachedExactAmbiguousSameFolder),
    );
    const validCachedAgy = cachedWeakInvalidated ? null : (c.agyRun ?? null);
    const resolvedAgy = cachedHasExactAgy ? c.agyRun : (matchedAgy ?? validCachedAgy);

    if (
      isCachedStallWarning &&
      (summary.statusKey === "idle" ||
        summary.statusKey === "input" ||
        (summary.statusKey === "running" && hasNewerChatActivity))
    ) {
      // Authoritative session progress (or exit from running) invalidates any cached stall warning;
      // fall through to fresh evaluation so missing data never fabricates "running" and genuine
      // subsequent stalls are still surfaced.
      cachedHealthBySession.delete(summary.resource);
    } else if (cachedWeakInvalidated && (c.state === "delegated_running" || cachedExactClaimedElsewhere)) {
      cachedHealthBySession.delete(summary.resource);
    } else if (c.state === "interrupted" && summary.statusKey !== "running" && summary.statusKey !== "input") {
      const cachedChatRefMs = cached.chatModifiedAtMs ?? cached.sourceModifiedAtMs;
      const cachedSessionRefMs = cached.sessionModifiedAtMs ?? cached.sourceModifiedAtMs;
      const hasNewerInterruptedActivity = Number.isFinite(defaultChatModMs)
        ? cachedChatRefMs !== null && defaultChatModMs > cachedChatRefMs
        : cachedSessionRefMs !== null &&
          Number.isFinite(summaryModMs) &&
          summaryModMs > cachedSessionRefMs;
      const escalatedToError =
        summary.statusKey === "error" &&
        cached.sourceStatusKey !== null &&
        cached.sourceStatusKey !== "error";
      if (hasNewerInterruptedActivity || escalatedToError) {
        cachedHealthBySession.delete(summary.resource);
      } else {
        const acknowledged = isFailureAcknowledgedForSession(
          summary.resource,
          c.failureKey ?? null,
          summary.modifiedAt,
          {
            chatModifiedAt: defaultChat?.modifiedAt ?? null,
            defaultChatUri: summary.defaultChat ?? defaultChat?.resource ?? null,
          },
        );
        return resolvedAgy
          ? { ...c, acknowledged, agyRun: resolvedAgy }
          : { ...c, acknowledged, agyRun: null };
      }
    } else if (summary.statusKey === "idle" && cachedHasExactAgy && c.agyRun && c.state === "delegated_running") {
      // Reconcile cached detached exact run on an idle session: keep delegated_running ONLY while alive+running,
      // and evict immediately once finished/dead/stalled (idle sessions never trigger stall alerts).
      const freshBase = resolveFreshRunForCache(c.agyRun.runId);
      if (freshBase && freshBase.alive && (freshBase.healthState ?? "running") === "running") {
        return buildDelegatedRunningHealth({
          ...freshBase,
          matchConfidence: "exact",
          matchReason: c.agyRun.matchReason,
        });
      }
      cachedHealthBySession.delete(summary.resource);
    } else if (summary.statusKey === "running") {
      // Exact cached diagnosis: reconcile against fresh scan / disk liveness on every evaluation
      if (cachedHasExactAgy && c.agyRun) {
        const freshBase = resolveFreshRunForCache(c.agyRun.runId);
        if (freshBase) {
          const freshRun: AgyRunStatus = {
            ...freshBase,
            matchConfidence: "exact",
            matchReason: c.agyRun.matchReason,
          };
          const freshHealth = freshRun.healthState ?? (freshRun.alive ? "running" : "unknown");
          if (c.state === "delegated_running" || c.state === "background_waiting") {
            if (freshRun.alive && freshHealth === "running") {
              if (c.state !== "delegated_running") {
                cachedHealthBySession.delete(summary.resource);
              }
              return buildDelegatedRunningHealth(freshRun);
            }
            if (freshHealth === "dead") {
              cachedHealthBySession.delete(summary.resource);
              return {
                state: "stalled",
                label: "可能卡住（委派进程已退出）",
                detail: `关联的委派任务（${freshRun.runId}）${freshRun.stallReason || "进程已退出且未生成 summary.json"}，对话可能未收到完成通知。`,
                reasonCode: "agy_process_dead",
                stalledSeconds: freshRun.lastActivitySecondsAgo ?? null,
                canRetry: true,
                agyRun: freshRun,
              };
            }
            if (freshHealth === "stalled") {
              cachedHealthBySession.delete(summary.resource);
              return {
                state: "stalled",
                label: "可能卡住（委派任务停滞）",
                detail: `关联的委派任务（${freshRun.runId}）${freshRun.stallReason || "长时间无新进度"}，可能已挂起。`,
                reasonCode: "agy_stalled",
                stalledSeconds: freshRun.lastActivitySecondsAgo ?? null,
                canRetry: true,
                agyRun: freshRun,
              };
            }
            if (freshHealth === "unknown") {
              if (c.state === "delegated_running") {
                cachedHealthBySession.delete(summary.resource);
              }
              if (c.state === "background_waiting") {
                return { ...c, agyRun: freshRun };
              }
              const modMsUnknown = Date.parse(summary.modifiedAt || "");
              if (Number.isFinite(modMsUnknown) && nowMs - modMsUnknown >= stallMs) {
                const idleSecUnknown = Math.floor(Math.max(0, nowMs - modMsUnknown) / 1000);
                return {
                  state: "stalled",
                  label: "可能卡住",
                  detail: `已超过 ${formatMinutesLabel(idleSecUnknown)} 未更新（关联任务元数据暂不可用）`,
                  reasonCode: "silent_stall",
                  stalledSeconds: idleSecUnknown,
                  canRetry: true,
                  agyRun: freshRun,
                };
              }
              return {
                state: "healthy",
                label: "",
                detail: null,
                reasonCode: "none",
                agyRun: freshRun,
              };
            }
            // Terminal (completed / warning / failed): check post-finish stall vs grace window
            // uniformly for BOTH cached `delegated_running` and cached grace-window `background_waiting`.
            const agyFinishedMs = Date.parse(freshRun.updatedAt || freshRun.lastActivityAt || "");
            const modMs = Date.parse(summary.modifiedAt || "");
            const postRefMs = Math.max(
              Number.isFinite(modMs) ? modMs : 0,
              Number.isFinite(agyFinishedMs) ? agyFinishedMs : 0,
            );
            if (Number.isFinite(agyFinishedMs) && nowMs - postRefMs >= stallMs) {
              cachedHealthBySession.delete(summary.resource);
              const postSec = Math.floor((nowMs - postRefMs) / 1000);
              return {
                state: "stalled",
                label: "可能卡住（委派任务已结束但对话未继续）",
                detail: `关联的委派任务（${freshRun.runId}）已结束（${freshRun.status}），但超过 ${formatMinutesLabel(postSec)} 对话仍未继续，可能未收到后台完成通知。`,
                reasonCode: "agy_finished_chat_stalled",
                stalledSeconds: postSec,
                canRetry: true,
                agyRun: freshRun,
              };
            }
            if (c.state === "delegated_running") {
              cachedHealthBySession.delete(summary.resource);
            }
            return c.state === "background_waiting"
              ? { ...c, agyRun: freshRun }
              : {
                  state: "background_waiting",
                  label: "后台运行中",
                  detail: `委派任务（${freshRun.runId}）已结束（${freshRun.status}），正在等待对话接收完成通知。`,
                  reasonCode: "background_work_waiting",
                  stalledSeconds: null,
                  canRetry: false,
                  agyRun: freshRun,
                };
          }
          if (c.state === "stalled" && freshRun.alive && freshHealth === "running") {
            cachedHealthBySession.delete(summary.resource);
            return buildDelegatedRunningHealth(freshRun);
          }
          if (c.state === "stalled") {
            return { ...c, agyRun: freshRun };
          }
          if (
            c.state === "stalled_client_tool" ||
            c.state === "tool_running" ||
            c.state === "tool_long_running"
          ) {
            return { ...c, agyRun: freshRun };
          }
          if (c.state === "healthy" && nowMs - cached.updatedAtMs < stallMs) {
            return { ...c, agyRun: freshRun };
          }
        } else if (c.state === "delegated_running") {
          // Run disappeared from fresh scan / disk -> evict stale delegated_running cache
          cachedHealthBySession.delete(summary.resource);
        } else if (c.state === "stalled" || c.state === "background_waiting") {
          return c;
        }
      } else {
        if (agyLiveHealthy && matchedAgy && matchedIsExact) {
          return buildDelegatedRunningHealth(matchedAgy);
        }
        if (
          c.state === "stalled" ||
          c.state === "stalled_client_tool" ||
          c.state === "background_waiting" ||
          c.state === "tool_running" ||
          c.state === "tool_long_running"
        ) {
          return resolvedAgy ? { ...c, agyRun: resolvedAgy } : { ...c, agyRun: null };
        }
        if (c.state === "healthy" && nowMs - cached.updatedAtMs < stallMs) {
          return resolvedAgy ? { ...c, agyRun: resolvedAgy } : null;
        }
      }
    }
  }

  if (summary.statusKey === "error") {
    const defaultChat =
      summary.chats.find((ch) => ch.isDefault) ??
      (summary.chats.length === 1 ? summary.chats[0] : undefined);
    const anchorModifiedAt = defaultChat?.modifiedAt ?? summary.modifiedAt;
    const failureKey = computeSummaryErrorFailureKey(anchorModifiedAt);
    const acknowledged = isFailureAcknowledgedForSession(
      summary.resource,
      failureKey,
      summary.modifiedAt,
      {
        chatModifiedAt: defaultChat?.modifiedAt ?? null,
        defaultChatUri: summary.defaultChat ?? defaultChat?.resource ?? null,
      },
    );
    return {
      state: "interrupted",
      label: "已中断（出错）",
      detail: "对话执行出错，点开查看详情并可重试。",
      reasonCode: "session_error",
      canRetry: true,
      failureKey,
      acknowledged,
      agyRun: matchedIsExact ? matchedAgy : null,
    };
  }

  // Only EXACT matches (e.g. workspaceless --scratch session_origin_cwd) may promote an unprobed
  // summary directly to `delegated_running`; weak directory matches ride along as informational
  // `agyRun` hints and NEVER mask `stalled` or promote unrelated running sessions.
  if (
    agyLiveHealthy &&
    matchedAgy &&
    matchedIsExact &&
    (summary.statusKey === "running" || summary.statusKey === "idle")
  ) {
    return buildDelegatedRunningHealth(matchedAgy);
  }

  if (summary.statusKey === "running") {
    const modMs = Date.parse(summary.modifiedAt || "");
    const activeToolSubchat = summary.chats.find(
      (c) => !c.isDefault && !c.isArchived && c.originKind === "tool" && c.statusKey === "running",
    );
    if (activeToolSubchat) {
      const subModMs = Date.parse(activeToolSubchat.modifiedAt || "");
      const refMs = Number.isFinite(subModMs) ? subModMs : modMs;
      const idleMs = Number.isFinite(refMs) ? Math.max(0, nowMs - refMs) : 0;
      const idleSeconds = Math.floor(idleMs / 1000);
      const showToolNoticeMs = Math.min(DEFAULT_TOOL_RUNNING_LABEL_MS, stallMs);
      if (idleMs >= longToolMs) {
        return {
          state: "tool_long_running",
          label: formatToolRunningLabel(idleSeconds, true),
          detail: `后台子任务「${activeToolSubchat.title || "子代理"}」已持续运行 ${formatMinutesLabel(idleSeconds)}。`,
          reasonCode: "server_tool_long_running",
          stalledSeconds: null,
          stuckToolName: activeToolSubchat.title || null,
          canRetry: false,
          retryPrompt: null,
          agyRun: matchedAgy,
        };
      }
      if (idleMs >= showToolNoticeMs) {
        return {
          state: "tool_running",
          label: formatToolRunningLabel(idleSeconds, false),
          detail: `正在运行后台子任务「${activeToolSubchat.title || "子代理"}」（已运行 ${formatMinutesLabel(idleSeconds)}）。`,
          reasonCode: "server_tool_running",
          stalledSeconds: null,
          stuckToolName: activeToolSubchat.title || null,
          canRetry: false,
          retryPrompt: null,
          agyRun: matchedAgy,
        };
      }
      return matchedAgy
        ? { state: "healthy", label: "", detail: null, reasonCode: "none", agyRun: matchedAgy }
        : null;
    }

    if (Number.isFinite(modMs)) {
      const idleMs = Math.max(0, nowMs - modMs);
      if (idleMs >= stallMs) {
        const idleSeconds = Math.floor(idleMs / 1000);
        return {
          state: "stalled",
          label: "可能卡住",
          detail: `已超过 ${formatMinutesLabel(idleSeconds)} 未更新`,
          reasonCode: "silent_stall",
          stalledSeconds: idleSeconds,
          canRetry: true,
          agyRun: matchedAgy,
        };
      }
    }
  }

  // On list summaries, only surface non-live agyRun metadata if running or exact-matched
  if (matchedAgy && (summary.statusKey === "running" || matchedIsExact)) {
    return {
      state: "healthy",
      label: "",
      detail: null,
      agyRun: matchedAgy,
    };
  }

  return null;
}

function shortSessionId(resource: string): string {
  const idx = resource.lastIndexOf("/");
  const raw = idx >= 0 ? resource.slice(idx + 1) : resource;
  return raw.slice(0, 8) || "unknown";
}

/**
 * Map ANY raw push status or transport stderr strictly onto a fixed allow-listed
 * diagnostic category. NEVER echoes arbitrary transport stderr, tokens, titles,
 * bodies, or conversation text.
 */
export function sanitizePushStatus(status: string | undefined): SanitizedPushStatus | undefined {
  if (!status || !status.trim()) return undefined;
  const lower = status.trim().toLowerCase();
  if (lower === "pushed" || lower === "ok" || lower === "delivered") {
    return "pushed";
  }
  if (lower === "blocked:test-runner" || lower === "blocked:test_runner") {
    return "blocked:test_runner";
  }
  if (lower.startsWith("blocked:")) {
    return "blocked:other";
  }
  if (lower === "disabled" || lower === "skipped:disabled") {
    return "skipped:disabled";
  }
  if (lower.startsWith("skipped:")) {
    if (lower.includes("python")) return "skipped:python_missing";
    if (lower.includes("helper") || lower.includes("not configured") || lower.includes("not found")) {
      return "skipped:helper_missing";
    }
    return "skipped:other";
  }
  if (lower === "queued" || lower.startsWith("queued:")) {
    if (lower.includes("token")) return "queued:no_token";
    if (lower.includes("expo") || lower.includes("offline") || lower.includes("unreachable") || lower.includes("network")) {
      return "queued:expo_unreachable";
    }
    return "queued";
  }
  if (lower.startsWith("watchdog:")) {
    if (lower === "watchdog:host_unavailable") return "watchdog:host_unavailable";
    if (lower === "watchdog:timeout") return "watchdog:timeout";
    return "watchdog:fetch_error";
  }
  if (lower.includes("etimedout") || lower.includes("timeout")) {
    return "failed:timeout";
  }
  if (
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("econnreset") ||
    lower.includes("network")
  ) {
    return "failed:network";
  }
  if (lower.includes("no_running_host") || lower.includes("host unavailable")) {
    return "failed:host_unavailable";
  }
  if (lower.startsWith("failed") || lower.startsWith("error")) {
    return "failed:transport_error";
  }
  return "failed:unknown";
}

function classifyWatchdogError(err: unknown): SanitizedPushStatus {
  const code = typeof (err as { code?: unknown })?.code === "string"
    ? String((err as { code?: unknown }).code).toUpperCase()
    : "";
  if (
    code === "NO_RUNNING_HOST" ||
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "CONNECTION_CLOSED" ||
    code === "CONNECT_ERROR"
  ) {
    return "watchdog:host_unavailable";
  }
  if (code === "CONNECT_TIMEOUT" || code === "ETIMEDOUT") {
    return "watchdog:timeout";
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : "";
  if (msg.includes("timeout") || msg.includes("etimedout")) {
    return "watchdog:timeout";
  }
  if (msg.includes("not running") || msg.includes("econnrefused")) {
    return "watchdog:host_unavailable";
  }
  return "watchdog:fetch_error";
}

function recordDiagnostic(diag: HealthNotifyDiagnostic, perCallSink?: (d: HealthNotifyDiagnostic) => void): void {
  recentDiagnostics.push(diag);
  if (recentDiagnostics.length > MAX_DIAGNOSTIC_HISTORY) {
    recentDiagnostics.splice(0, recentDiagnostics.length - MAX_DIAGNOSTIC_HISTORY);
  }
  perCallSink?.(diag);
  diagnosticSink?.(diag);
  if (
    !diagnosticSink &&
    !isHermeticTestRuntime() &&
    (diag.decision === "push_failed" ||
      diag.decision === "suppressed_retry_exhausted" ||
      diag.decision === "push_skipped" ||
      diag.decision === "watchdog_check_error")
  ) {
    console.warn("[vscode-chat-bridge] notification diagnostic:", JSON.stringify(diag));
  }
}

function buildPrivacySafeDiagnostic(
  detail: SessionDetail,
  health: SessionHealth,
  channel: "health" | "input" | "complete",
  source: HealthNotifySource,
  decision: HealthNotifyDecision,
  nowMs: number,
  extra?: {
    pushStatus?: string;
    deliveryState?: PushDeliveryState;
    attempt?: number;
    inputKind?: string | null;
  },
): HealthNotifyDiagnostic {
  const lastTurn = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : undefined;
  const toolCalls = lastTurn?.toolCalls || [];
  const runningToolCount = toolCalls.filter((tc) => tc.status === "running" || tc.status === "streaming").length;
  const runningClientToolCount = toolCalls.filter(
    (tc) => (tc.status === "running" || tc.status === "streaming") && tc.contributorKind === "client",
  ).length;
  const failedToolCount = toolCalls.filter(
    (tc) => tc.status === "error" || tc.status === "failed" || tc.status === "cancelled" || Boolean(tc.errorMessage),
  ).length;
  const assistantChars =
    (lastTurn?.assistantParts || []).reduce((sum, p) => sum + p.length, 0) +
    (lastTurn?.finalAssistantText?.length || 0);
  const reasoningChars = (lastTurn?.reasoningParts || []).reduce((sum, p) => sum + p.length, 0);
  const reasonCode: HealthReasonCode =
    channel === "input"
      ? "waiting_input"
      : channel === "complete"
        ? "turn_complete"
        : (health.reasonCode as HealthReasonCode | undefined) ||
        (health.state === "stalled_client_tool"
          ? "client_tool_stall"
          : health.state === "stalled"
            ? "silent_stall"
            : health.state === "tool_long_running"
              ? "server_tool_long_running"
              : health.state === "tool_running"
                ? "server_tool_running"
                : health.state === "background_waiting"
                  ? "background_work_waiting"
                  : health.state === "interrupted"
                    ? "turn_error"
                    : health.state === "delegated_running"
                      ? "delegated_agy"
                      : "none");

  const safeStatus = sanitizePushStatus(extra?.pushStatus);
  return {
    timestamp: new Date(nowMs).toISOString(),
    channel,
    source,
    sessionIdShort: shortSessionId(detail.resource),
    healthState: health.state,
    reasonCode,
    statusKey: detail.statusKey,
    lastTurnId: lastTurn?.id ?? null,
    lastTurnState: lastTurn?.state ?? null,
    idleSeconds: typeof health.stalledSeconds === "number" ? health.stalledSeconds : null,
    assistantChars,
    reasoningChars,
    runningToolCount,
    runningClientToolCount,
    failedToolCount,
    inputNeededCount: detail.inputNeeded.length,
    ...(extra?.inputKind !== undefined ? { inputKind: extra.inputKind } : {}),
    decision,
    ...(extra?.deliveryState ? { deliveryState: extra.deliveryState } : {}),
    ...(typeof extra?.attempt === "number" ? { attempt: extra.attempt } : {}),
    ...(safeStatus ? { pushStatus: safeStatus } : {}),
  };
}

function pruneMapCap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function canPersistPhonePushLedger(): boolean {
  return !isHermeticTestRuntime() || Boolean(process.env.VSC_BRIDGE_STATE_DIR?.trim());
}

function persistPhonePushDelivery(
  dedupeKey: string,
  delivery: "delivered" | "queued",
  nowMs: number,
): void {
  if (!canPersistPhonePushLedger()) return;
  try {
    updateUiState({
      inputPushDelivery: {
        key: dedupeKey,
        record: {
          delivery,
          updatedAt: new Date(nowMs).toISOString(),
        },
      },
    });
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code || "unknown").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80)
        : err instanceof Error
          ? err.name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80)
          : "unknown";
    console.warn(`[vscode-chat-bridge] phone_push_ledger_write_error code=${code}`);
  }
}

async function attemptDeliveryTrackedPush(params: {
  dedupeKey: string;
  detail: SessionDetail;
  health: SessionHealth;
  channel: "health" | "input" | "complete";
  source: HealthNotifySource;
  stateText: string;
  inputKind?: string | null;
  nowMs: number;
  maxAttempts: number;
  retryCooldownMs: number;
  onDiagnostic?: (diag: HealthNotifyDiagnostic) => void;
}): Promise<HealthNotifyOutcome> {
  const {
    dedupeKey,
    detail,
    health,
    channel,
    source,
    stateText,
    inputKind,
    nowMs,
    maxAttempts,
    retryCooldownMs,
    onDiagnostic,
  } = params;

  const emit = (
    pushed: boolean,
    queued: boolean,
    decision: HealthNotifyDecision,
    extra?: { pushStatus?: string; deliveryState?: PushDeliveryState; attempt?: number; inFlightPromise?: Promise<HealthNotifyOutcome> },
  ): HealthNotifyOutcome => {
    const diagnostic = buildPrivacySafeDiagnostic(detail, health, channel, source, decision, nowMs, {
      pushStatus: extra?.pushStatus,
      deliveryState: extra?.deliveryState,
      attempt: extra?.attempt,
      ...(inputKind !== undefined ? { inputKind } : {}),
    });
    recordDiagnostic(diagnostic, onDiagnostic);
    return extra?.inFlightPromise
      ? { pushed, queued, diagnostic, inFlightPromise: extra.inFlightPromise }
      : { pushed, queued, diagnostic };
  };

  const priorDelivery = deliveredAlerts.get(dedupeKey);
  if (priorDelivery) {
    return emit(false, false, "suppressed_deduped", { deliveryState: priorDelivery });
  }
  if (canPersistPhonePushLedger()) {
    const persisted = readUiState().inputPushDeliveries?.[dedupeKey];
    if (persisted) {
      deliveredAlerts.set(dedupeKey, persisted.delivery);
      pruneMapCap(deliveredAlerts, 200);
      return emit(false, false, "suppressed_deduped", {
        deliveryState: persisted.delivery,
      });
    }
  }

  // Deduplicate concurrent in-flight attempts for the exact same alert key
  // (covering both health and input channels) before invoking the transport,
  // while exposing the owner's outcome promise for safe retry handoff.
  const activeInFlight = inFlightAlerts.get(dedupeKey);
  if (activeInFlight) {
    return emit(false, false, "suppressed_in_flight", { inFlightPromise: activeInFlight });
  }

  const prevFail = failedAlertAttempts.get(dedupeKey);
  if (prevFail) {
    if (prevFail.attempts >= maxAttempts) {
      return emit(false, false, "suppressed_retry_exhausted", {
        deliveryState: "failed",
        attempt: prevFail.attempts,
        pushStatus: prevFail.lastStatus,
      });
    }
    if (retryCooldownMs > 0 && nowMs - prevFail.lastAttemptMs < retryCooldownMs) {
      return emit(false, false, "suppressed_retry_backoff", {
        deliveryState: "failed",
        attempt: prevFail.attempts,
        pushStatus: prevFail.lastStatus,
      });
    }
  }

  const attemptNum = (prevFail?.attempts ?? 0) + 1;
  const notificationId = `vsc-${crypto.randomUUID()}`;
  const guideKind =
    channel === "input"
      ? (inputKind || "input")
      : channel === "complete"
        ? "done"
        : health.state;
  // Privacy boundary: NEVER transmit raw private conversation titles, folder paths,
  // or prompt/reply prose to third-party push relays (Expo / APNs / FCM).
  const safePushLabel = resolveSafePushSessionLabel(detail.resource);
  const maybeSendOptInPaseoDesktopNotification = async () => {
    if (!paseoPluginNotificationSender) return;
    const cfg = readConfig();
    if (cfg.enablePaseoDesktopNotifications !== true) return;
    try {
      await paseoPluginNotificationSender(
        buildPaseoNativeNotificationInput({
          title: safePushLabel,
          stateText,
          sessionUri: detail.resource,
          guideKind,
          dedupeKey,
          notificationId,
        }),
      );
    } catch {
      // Opt-in desktop/web notification errors must never disrupt phone push tracking.
    }
  };
  let runPromise: Promise<HealthNotifyOutcome> | null = null;
  runPromise = (async () => {
    try {
      const res = await sendPhonePush({
        title: safePushLabel,
        state: stateText,
        prefix: "【VS Code】",
        cwd: undefined,
        sessionUri: detail.resource,
        guideKind,
        notificationId,
      });
      const delivery: PushDeliveryState = res.delivery ?? classifyPushDelivery(res);
      const safeStatus = sanitizePushStatus(res.status);

      if (delivery === "delivered") {
        deliveredAlerts.set(dedupeKey, "delivered");
        persistPhonePushDelivery(dedupeKey, "delivered", nowMs);
        pruneMapCap(deliveredAlerts, 200);
        failedAlertAttempts.delete(dedupeKey);
        await maybeSendOptInPaseoDesktopNotification();
        return emit(true, false, "pushed", {
          deliveryState: "delivered",
          attempt: attemptNum,
          pushStatus: safeStatus ?? "pushed",
        });
      }

      if (delivery === "queued") {
        // Helper accepted the notification into its own persistent resend queue.
        // Record as handed off so we do not enqueue duplicates, while reporting
        // `queued_by_helper` distinctly from immediate Expo delivery.
        deliveredAlerts.set(dedupeKey, "queued");
        persistPhonePushDelivery(dedupeKey, "queued", nowMs);
        pruneMapCap(deliveredAlerts, 200);
        failedAlertAttempts.delete(dedupeKey);
        await maybeSendOptInPaseoDesktopNotification();
        return emit(false, true, "queued_by_helper", {
          deliveryState: "queued",
          attempt: attemptNum,
          pushStatus: safeStatus ?? "queued",
        });
      }

      if (delivery === "blocked") {
        return emit(false, false, "push_blocked", {
          deliveryState: "blocked",
          attempt: attemptNum,
          pushStatus: safeStatus ?? "blocked:other",
        });
      }

      if (delivery === "skipped") {
        return emit(false, false, "push_skipped", {
          deliveryState: "skipped",
          attempt: attemptNum,
          pushStatus: safeStatus ?? "skipped:other",
        });
      }

      // Actual delivery failure: DO NOT mark delivered; record bounded retry state.
      const failCode: SanitizedPushStatus = safeStatus ?? "failed:transport_error";
      failedAlertAttempts.set(dedupeKey, {
        attempts: attemptNum,
        lastAttemptMs: nowMs,
        lastStatus: failCode,
      });
      pruneMapCap(failedAlertAttempts, 200);
      return emit(false, false, "push_failed", {
        deliveryState: "failed",
        attempt: attemptNum,
        pushStatus: failCode,
      });
    } catch (err) {
      const errCode: SanitizedPushStatus =
        sanitizePushStatus(err instanceof Error ? err.message : String(err)) ?? "failed:transport_error";
      failedAlertAttempts.set(dedupeKey, {
        attempts: attemptNum,
        lastAttemptMs: nowMs,
        lastStatus: errCode,
      });
      pruneMapCap(failedAlertAttempts, 200);
      return emit(false, false, "push_failed", {
        deliveryState: "failed",
        attempt: attemptNum,
        pushStatus: errCode,
      });
    } finally {
      if (runPromise && inFlightAlerts.get(dedupeKey) === runPromise) {
        inFlightAlerts.delete(dedupeKey);
      }
    }
  })();

  inFlightAlerts.set(dedupeKey, runPromise);
  return runPromise;
}

/**
 * Optional, delivery-aware deduplicated phone push when a watched/triggered
 * turn stalls or dies. Respects `config.notifyOnStall` (default true) and
 * `VSC_DISABLE_STALL_PUSH=1`. Never marks failed/skipped attempts as delivered;
 * uses bounded retries and privacy-safe diagnostic fields.
 */
export async function notifyHealthTransitionWithDiagnostic(
  detail: SessionDetail,
  health: SessionHealth,
  opts: HealthNotifyOptions = {},
): Promise<HealthNotifyOutcome> {
  const source: HealthNotifySource = opts.source ?? "direct";
  const nowMs = opts.nowMs ?? Date.now();
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_PUSH_ATTEMPTS;
  const retryCooldownMs = opts.retryCooldownMs ?? DEFAULT_PUSH_RETRY_COOLDOWN_MS;

  const finish = (decision: HealthNotifyDecision) => {
    const diagnostic = buildPrivacySafeDiagnostic(detail, health, "health", source, decision, nowMs);
    recordDiagnostic(diagnostic, opts.onDiagnostic);
    return { pushed: false, queued: false, diagnostic };
  };

  if (process.env.VSC_DISABLE_PHONE_PUSH === "1" || process.env.VSC_DISABLE_STALL_PUSH === "1") {
    return finish("suppressed_disabled");
  }
  if (isDetailStageOrSubagentChat(detail)) {
    return finish("suppressed_stage_chat");
  }
  if (health.state !== "stalled" && health.state !== "stalled_client_tool" && health.state !== "interrupted") {
    return finish("suppressed_healthy");
  }

  const lastTurn = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : undefined;
  const hasPendingToolConfirmation = Boolean(
    lastTurn?.toolCalls.some(
      (tc) => tc.status === "pending-confirmation" || tc.status === "pending-result-confirmation",
    ),
  );
  if (detail.statusKey === "input" || detail.inputNeeded.length > 0 || hasPendingToolConfirmation) {
    return finish("suppressed_waiting_input");
  }

  // Opening an existing chat screen displays the health banner directly; do not
  // emit a push notification on the initial mount snapshot for pre-existing state.
  if (source === "live_initial") {
    return finish("suppressed_initial_historical");
  }

  const turnExplicitlyEnded =
    Boolean(lastTurn) &&
    (lastTurn!.state === "complete" || lastTurn!.state === "cancelled" || lastTurn!.state === "error");
  const hasActiveBackground = (detail.backgroundWork?.length ?? 0) > 0;
  const isActivelyRunning =
    lastTurn?.state === "running" || (detail.statusKey === "running" && !turnExplicitlyEnded);
  const isWaitingOnStalledAgy =
    (detail.statusKey === "running" || hasActiveBackground) &&
    (health.reasonCode === "agy_stalled" ||
      health.reasonCode === "agy_process_dead" ||
      health.reasonCode === "agy_finished_chat_stalled");

  if (health.state === "stalled" || health.state === "stalled_client_tool") {
    if (!isActivelyRunning && !isWaitingOnStalledAgy) {
      return finish("suppressed_not_running");
    }
  } else if (health.state === "interrupted") {
    if (health.acknowledged) {
      return finish("suppressed_healthy");
    }
    if (lastTurn?.state === "cancelled" && isRecentlyUserStopped(detail.resource, nowMs)) {
      return finish("suppressed_user_stopped");
    }
  }

  const cfg = readConfig();
  if (cfg.notifyOnStall === false) {
    return finish("suppressed_config");
  }

  const lastTurnId = lastTurn?.id || "none";
  const reasonTag = health.reasonCode || health.state;
  const dedupeKey =
    health.state === "stalled_client_tool"
      ? `${detail.resource}:${lastTurnId}:stalled_client_tool:${health.stuckToolName || ""}:${health.stuckClientId || ""}`
      : health.state === "stalled"
        ? `${detail.resource}:${lastTurnId}:stalled:${reasonTag}:${lastTurn ? turnProgressFingerprint(lastTurn) : "empty"}`
        : `${detail.resource}:${lastTurnId}:interrupted:${reasonTag}`;

  // Strictly fixed allow-listed status lines only — NEVER include progress.jsonl text,
  // says lines, warnings, commands, or conversation prose in push notifications.
  const stateText =
    health.state === "stalled_client_tool"
      ? "卡在客户端工具（可能已挂起）"
      : health.state === "stalled"
        ? health.reasonCode === "agy_process_dead"
          ? "委派任务进程已退出（对话未继续）"
          : health.reasonCode === "agy_stalled"
            ? "委派任务长时间无进展（可能卡住）"
            : health.reasonCode === "agy_finished_chat_stalled"
              ? "委派任务已完成但对话未继续（可能卡住）"
              : "长时间无进展（可能卡住）"
        : health.reasonCode === "tool_failed_empty"
          ? (health.label || "已中断（工具失败）")
          : health.reasonCode === "cancelled_empty"
            ? "已中断"
            : "已中断（执行出错）";

  return attemptDeliveryTrackedPush({
    dedupeKey,
    detail,
    health,
    channel: "health",
    source,
    stateText,
    nowMs,
    maxAttempts,
    retryCooldownMs,
    onDiagnostic: opts.onDiagnostic,
  });
}

export async function maybeNotifyHealthTransition(
  detail: SessionDetail,
  health: SessionHealth,
  opts: HealthNotifyOptions = {},
): Promise<boolean> {
  const { pushed } = await notifyHealthTransitionWithDiagnostic(detail, health, opts);
  return pushed;
}

/**
 * Delivery-aware phone push when a chat stops and waits for user input
 * (question or tool confirmation). Uses fixed privacy-safe status text only
 * (never conversation/question text), marks dedupe ONLY after confirmed delivery
 * or helper queueing, and logs privacy-safe failure diagnostics with bounded retries.
 */
export async function notifyInputNeededWithDiagnostic(
  detail: SessionDetail,
  opts: HealthNotifyOptions = {},
): Promise<HealthNotifyOutcome> {
  const source: HealthNotifySource = opts.source ?? "live_transition";
  const nowMs = opts.nowMs ?? Date.now();
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_PUSH_ATTEMPTS;
  const retryCooldownMs = opts.retryCooldownMs ?? DEFAULT_PUSH_RETRY_COOLDOWN_MS;
  const latestInput = detail.inputNeeded[detail.inputNeeded.length - 1];
  const inputKind = latestInput?.kind ?? null;
  const syntheticHealth: SessionHealth = detail.health ?? {
    state: "healthy",
    label: "",
    detail: null,
    reasonCode: "waiting_input",
  };

  const finish = (decision: HealthNotifyDecision) => {
    const diagnostic = buildPrivacySafeDiagnostic(detail, syntheticHealth, "input", source, decision, nowMs, {
      inputKind,
    });
    recordDiagnostic(diagnostic, opts.onDiagnostic);
    return { pushed: false, queued: false, diagnostic };
  };

  if (process.env.VSC_DISABLE_PHONE_PUSH === "1" || process.env.VSC_DISABLE_INPUT_PUSH === "1") {
    return finish("suppressed_disabled");
  }
  if (!latestInput || detail.inputNeeded.length === 0) {
    return finish("suppressed_healthy");
  }
  const lastTurnId = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1].id : "none";
  const pendingInputSig = detail.inputNeeded
    .map((item) => item.id || item.kind || "default")
    .join("+");
  const dedupeKey = `${detail.resource}:${lastTurnId}:input:${pendingInputSig}`;
  const stateText =
    inputKind === "toolConfirmation"
      ? "等待确认工具调用"
      : inputKind === "toolAuthentication"
        ? "需要电脑端工具授权"
        : "等待你的回答";

  return attemptDeliveryTrackedPush({
    dedupeKey,
    detail,
    health: syntheticHealth,
    channel: "input",
    source,
    stateText,
    inputKind,
    nowMs,
    maxAttempts,
    retryCooldownMs,
    onDiagnostic: opts.onDiagnostic,
  });
}

/**
 * Inspects non-archived secondary chats (subagent / stage / peer chats) on a session
 * to determine whether any live secondary chat is actively running or waiting for user input.
 * Archived subchats (`isArchived` or `SessionStatus.IsArchived`) are strictly ignored so
 * stale archived subchats never suppress root-turn completion pushes.
 */
export function inspectNonArchivedSubchatActivity(
  detail: Pick<SessionDetail, "chatUri" | "defaultChat" | "chats">,
): { hasRunningSubchat: boolean; hasInputSubchat: boolean } {
  let hasRunningSubchat = false;
  let hasInputSubchat = false;
  const primaryUri = detail.chatUri || detail.defaultChat || null;
  for (const c of detail.chats || []) {
    if (c.isDefault || (primaryUri && c.resource === primaryUri)) continue;
    if (c.isArchived || ((c.status ?? 0) & SessionStatus.IsArchived) !== 0) continue;
    const bits = Number(c.status) || 0;
    if (
      c.statusKey === "input" ||
      (bits & SessionStatus.InputNeeded) === SessionStatus.InputNeeded
    ) {
      hasInputSubchat = true;
    } else if (
      c.statusKey === "running" ||
      (bits & SessionStatus.InProgress) !== 0
    ) {
      hasRunningSubchat = true;
    }
  }
  return { hasRunningSubchat, hasInputSubchat };
}

/**
 * Final-answer-only completion push correlated strictly by `(sessionUri, turnId)`.
 *
 * Suppresses intermediate helper/verifier/subagent stage chats (`isDetailStageOrSubagentChat`),
 * intermediate pre-wakeup turns where `backgroundWork`, a live non-archived subchat, or a
 * delegated `agy` run is still alive, turns with queued messages still pending, and historical
 * initial mounts. Completed child stages (`alive === false`) never suppress root completion.
 */
export async function notifyFinalTurnCompleteWithDiagnostic(
  detail: SessionDetail,
  opts: HealthNotifyOptions = {},
): Promise<HealthNotifyOutcome> {
  const source: HealthNotifySource = opts.source ?? "live_transition";
  const nowMs = opts.nowMs ?? Date.now();
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_PUSH_ATTEMPTS;
  const retryCooldownMs = opts.retryCooldownMs ?? DEFAULT_PUSH_RETRY_COOLDOWN_MS;
  const syntheticHealth: SessionHealth = detail.health ?? {
    state: "healthy",
    label: "",
    detail: null,
    reasonCode: "turn_complete",
  };

  const finish = (decision: HealthNotifyDecision) => {
    const diagnostic = buildPrivacySafeDiagnostic(detail, syntheticHealth, "complete", source, decision, nowMs);
    recordDiagnostic(diagnostic, opts.onDiagnostic);
    return { pushed: false, queued: false, diagnostic };
  };

  if (process.env.VSC_DISABLE_PHONE_PUSH === "1" || process.env.VSC_DISABLE_COMPLETE_PUSH === "1") {
    return finish("suppressed_disabled");
  }
  if (isDetailStageOrSubagentChat(detail)) {
    return finish("suppressed_stage_chat");
  }
  if (source === "live_initial") {
    return finish("suppressed_initial_historical");
  }
  const subchatActivity = inspectNonArchivedSubchatActivity(detail);
  if (detail.statusKey === "input" || detail.inputNeeded.length > 0 || subchatActivity.hasInputSubchat) {
    return finish("suppressed_waiting_input");
  }
  const lastTurn = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : undefined;
  if (!lastTurn || !lastTurn.id || lastTurn.state !== "complete") {
    return finish("suppressed_not_running");
  }
  const hasAttachedBg = (detail.backgroundWork?.length ?? 0) > 0;
  const hasQueued = (detail.pendingMessages?.length ?? 0) > 0;
  const hasLiveDelegation =
    detail.health?.state === "delegated_running" ||
    detail.health?.state === "background_waiting" ||
    Boolean(detail.health?.agyRun?.alive);
  const isStillRunningSessionWithoutChatList =
    detail.chats.length === 0 && detail.statusKey === "running";
  if (
    hasAttachedBg ||
    hasQueued ||
    hasLiveDelegation ||
    subchatActivity.hasRunningSubchat ||
    isStillRunningSessionWithoutChatList
  ) {
    return finish("suppressed_intermediate_stage");
  }

  const cfg = readConfig();
  if (!opts.forceEnable && cfg.notifyOnComplete !== true) {
    return finish("suppressed_config");
  }

  const dedupeKey = `${detail.resource}:${lastTurn.id}:complete`;
  return attemptDeliveryTrackedPush({
    dedupeKey,
    detail,
    health: syntheticHealth,
    channel: "complete",
    source,
    stateText: "已完成回复",
    nowMs,
    maxAttempts,
    retryCooldownMs,
    onDiagnostic: opts.onDiagnostic,
  });
}

/**
 * Compute the next watchdog check delay for an active turn, or `null` when
 * monitoring for this turn should stop (turn ended, waiting for user input,
 * or terminal stall alert delivered/exhausted when completion notifications are off).
 * Honors configured thresholds beyond 6 minutes and rechecks after progress
 * (and across intermediate stages / long turns when completion notifications are enabled).
 */
export function computeNextWatchdogDelayMs(
  detail: SessionDetail,
  health: SessionHealth,
  decision: HealthNotifyDecision | undefined,
  nowMs: number,
  opts: TurnWatchdogOptions = {},
): number | null {
  const { stallMs, clientToolStallMs } = resolveThresholds({
    stallThresholdMs: opts.stallThresholdMs,
    clientToolStallMs: opts.clientToolStallMs,
  });
  const graceMs = opts.graceMs ?? DEFAULT_WATCHDOG_GRACE_MS;
  const minRecheckMs = opts.minRecheckMs ?? DEFAULT_WATCHDOG_MIN_RECHECK_MS;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_PUSH_RETRY_COOLDOWN_MS;
  const phonePushDisabled = process.env.VSC_DISABLE_PHONE_PUSH === "1";
  const cfg = readConfig();
  const completePushEnabled =
    !phonePushDisabled &&
    process.env.VSC_DISABLE_COMPLETE_PUSH !== "1" &&
    (opts.notifyOnComplete !== undefined ? opts.notifyOnComplete : cfg.notifyOnComplete === true);

  const lastTurn = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : undefined;
  const hasPendingToolConfirmation = Boolean(
    lastTurn?.toolCalls.some(
      (tc) => tc.status === "pending-confirmation" || tc.status === "pending-result-confirmation",
    ),
  );
  const subchatActivity = inspectNonArchivedSubchatActivity(detail);
  const waitingForUser =
    detail.statusKey === "input" ||
    detail.inputNeeded.length > 0 ||
    hasPendingToolConfirmation ||
    subchatActivity.hasInputSubchat;
  const turnExplicitlyEnded =
    Boolean(lastTurn) &&
    (lastTurn!.state === "complete" || lastTurn!.state === "cancelled" || lastTurn!.state === "error");
  const isRunning =
    !waitingForUser &&
    (lastTurn?.state === "running" || (detail.statusKey === "running" && !turnExplicitlyEnded));

  // Waiting for user input: retry if the input push failed transiently, or keep rechecking
  // calmly when primary turn already completed and only a peer subchat awaits user input
  if (waitingForUser) {
    if (decision === "push_failed" || decision === "suppressed_retry_backoff") {
      return Math.max(minRecheckMs, retryDelayMs);
    }
    if (
      completePushEnabled &&
      lastTurn?.state === "complete" &&
      detail.inputNeeded.length === 0 &&
      !hasPendingToolConfirmation &&
      subchatActivity.hasInputSubchat
    ) {
      return Math.max(minRecheckMs, Math.min(stallMs, 15_000));
    }
    return null;
  }

  // Turn ended (completed, cancelled, errored, or silent Turn #11 death)
  if (!isRunning) {
    if (
      (health.state === "interrupted" ||
        health.state === "stalled" ||
        lastTurn?.state === "complete") &&
      (decision === "push_failed" || decision === "suppressed_retry_backoff")
    ) {
      return Math.max(minRecheckMs, retryDelayMs);
    }
    const hasLiveAgy = Boolean(health.agyRun?.alive);
    if (
      (health.state === "background_waiting" || health.state === "delegated_running") &&
      (detail.statusKey === "running" ||
        (detail.backgroundWork?.length ?? 0) > 0 ||
        hasLiveAgy)
    ) {
      return Math.max(minRecheckMs, completePushEnabled ? Math.min(stallMs, 15_000) : stallMs);
    }
    if (
      completePushEnabled &&
      lastTurn?.state === "complete" &&
      (decision === "suppressed_intermediate_stage" ||
        subchatActivity.hasRunningSubchat ||
        (detail.pendingMessages?.length ?? 0) > 0 ||
        (detail.backgroundWork?.length ?? 0) > 0 ||
        hasLiveAgy)
    ) {
      return Math.max(minRecheckMs, Math.min(stallMs, 15_000));
    }
    return null;
  }

  // Turn is still running and already classified as stalled / client-tool stalled
  if (health.state === "stalled" || health.state === "stalled_client_tool") {
    if (decision === "push_failed" || decision === "suppressed_retry_backoff") {
      return Math.max(minRecheckMs, retryDelayMs);
    }
    if (completePushEnabled) {
      return Math.max(minRecheckMs, stallMs);
    }
    // Delivered, queued by helper, disabled, or retries exhausted -> stop polling
    return null;
  }

  // Turn is actively running a server tool, background work, or delegated background run: keep the
  // watchdog armed at a calm cadence (`stallMs`) so if the turn later stalls AFTER
  // the tool/delegation completes (or if the agy run stalls/dies), it is still caught without busy-polling.
  if (
    health.state === "tool_running" ||
    health.state === "tool_long_running" ||
    health.state === "background_waiting" ||
    health.state === "delegated_running"
  ) {
    return Math.max(minRecheckMs, stallMs);
  }

  // Turn is still running and healthy: compute exact remaining deadline based on
  // last observed activity so configured thresholds (>6 min) and progress-then-later-stall
  // are never missed.
  const tracked = sessionProgressMap.get(detail.resource);
  const trackedMs = tracked && lastTurn && tracked.turnId === lastTurn.id ? tracked.lastProgressMs : null;
  const modifiedMs = Date.parse(detail.modifiedAt || "");
  const startedMs = Date.parse(lastTurn?.startedAt || "");
  const candidates = [trackedMs, modifiedMs, startedMs].filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n),
  );
  const lastActivityMs = candidates.length > 0 ? Math.max(...candidates) : nowMs;
  const idleMs = Math.max(0, nowMs - lastActivityMs);

  const hasActiveClientTool = Boolean(
    lastTurn?.toolCalls.some(
      (tc) =>
        isActiveToolStatus(tc.status) &&
        tc.contributorKind === "client",
    ),
  );
  const targetThresholdMs = hasActiveClientTool ? Math.min(clientToolStallMs, stallMs) : stallMs;
  const remainingMs = targetThresholdMs - idleMs + graceMs;
  return Math.max(minRecheckMs, remainingMs);
}

/**
 * Per-turn self-stopping in-process watchdog for a single session triggered
 * from the phone: schedules checks at the configured stall / client-tool
 * deadlines, rechecks automatically if the turn made progress before the first
 * check, retries transiently failed push deliveries boundedly, and stops as
 * soon as the turn completes, is cancelled, alerts, or is disposed.
 * The turn watchdog is per-session and self-stopping; the separate lightweight
 * global attention watch reconstructs running/completed watches after reload
 * without an external process.
 */
export function scheduleTurnWatchdog(
  sessionUri: string,
  stepFn: () => Promise<{ nextDelayMs: number | null }>,
  opts: TurnWatchdogOptions = {},
): () => void {
  cancelTurnWatchdog(sessionUri);

  const now = opts.now ?? (() => Date.now());
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));
  const { stallMs, clientToolStallMs } = resolveThresholds({
    stallThresholdMs: opts.stallThresholdMs,
    clientToolStallMs: opts.clientToolStallMs,
  });
  const graceMs = opts.graceMs ?? DEFAULT_WATCHDOG_GRACE_MS;
  // Do NOT silently abandon live long-running turns after 24 checks or 2 hours:
  // default to unbounded lifetime while the owned turn remains active (resource
  // usage is strictly bounded to ONE timer per owned active sessionUri).
  const maxChecks = typeof opts.maxChecks === "number" ? opts.maxChecks : Infinity;
  const maxLifetimeMs = typeof opts.maxLifetimeMs === "number" ? opts.maxLifetimeMs : Infinity;
  const maxConsecutiveErrors =
    typeof opts.maxConsecutiveErrors === "number" && opts.maxConsecutiveErrors > 0
      ? opts.maxConsecutiveErrors
      : DEFAULT_WATCHDOG_MAX_CONSECUTIVE_ERRORS;
  const startedAtMs = now();

  // First check catches client-tool stalls (90s) and fast silent deaths early,
  // then rechecks at the full configured stall threshold (even > 6 min).
  const firstDelayMs =
    opts.initialDelayMs ?? Math.max(1, Math.min(stallMs, clientToolStallMs) + graceMs);

  const entry: ActiveWatchdogEntry = {
    handle: null,
    clearTimer,
    cancelled: false,
  };
  activeWatchdogEntries.set(sessionUri, entry);

  let checks = 0;
  let consecutiveErrors = 0;

  const recordWatchdogError = (err: unknown, attempt: number) => {
    const errCode = classifyWatchdogError(err);
    const diag: HealthNotifyDiagnostic = {
      timestamp: new Date(now()).toISOString(),
      channel: "health",
      source: "watchdog",
      sessionIdShort: shortSessionId(sessionUri),
      healthState: "healthy",
      reasonCode: "none",
      statusKey: "unknown",
      lastTurnId: null,
      lastTurnState: null,
      idleSeconds: null,
      assistantChars: 0,
      reasoningChars: 0,
      runningToolCount: 0,
      runningClientToolCount: 0,
      failedToolCount: 0,
      inputNeededCount: 0,
      decision: "watchdog_check_error",
      attempt,
      pushStatus: errCode,
    };
    recordDiagnostic(diag, opts.onDiagnostic);
  };

  const scheduleNext = (delayMs: number) => {
    if (entry.cancelled || activeWatchdogEntries.get(sessionUri) !== entry) return;
    if (checks >= maxChecks || now() - startedAtMs >= maxLifetimeMs) {
      cancelTurnWatchdog(sessionUri);
      return;
    }
    const handle = setTimer(() => {
      entry.handle = null;
      if (entry.cancelled || activeWatchdogEntries.get(sessionUri) !== entry) return;
      checks += 1;
      void stepFn()
        .then((res) => {
          if (entry.cancelled || activeWatchdogEntries.get(sessionUri) !== entry) return;
          consecutiveErrors = 0;
          if (typeof res?.nextDelayMs === "number" && Number.isFinite(res.nextDelayMs) && res.nextDelayMs > 0) {
            scheduleNext(res.nextDelayMs);
          } else {
            cancelTurnWatchdog(sessionUri);
          }
        })
        .catch((err) => {
          if (entry.cancelled || activeWatchdogEntries.get(sessionUri) !== entry) return;
          consecutiveErrors += 1;
          recordWatchdogError(err, consecutiveErrors);
          if (
            consecutiveErrors < maxConsecutiveErrors &&
            checks < maxChecks &&
            now() - startedAtMs < maxLifetimeMs
          ) {
            const baseRetry = opts.retryDelayMs ?? DEFAULT_PUSH_RETRY_COOLDOWN_MS;
            const backoff = Math.min(baseRetry * Math.pow(2, Math.min(consecutiveErrors - 1, 4)), 10 * 60_000);
            scheduleNext(backoff);
          } else {
            cancelTurnWatchdog(sessionUri);
          }
        });
    }, delayMs);
    (handle as { unref?: () => void })?.unref?.();
    entry.handle = handle;
  };

  scheduleNext(firstDelayMs);

  return () => {
    if (activeWatchdogEntries.get(sessionUri) === entry) {
      cancelTurnWatchdog(sessionUri);
    } else {
      entry.cancelled = true;
      if (entry.handle !== null) {
        entry.clearTimer(entry.handle);
        entry.handle = null;
      }
    }
  };
}

/**
 * Backward-compatible wrapper scheduling a single check function on the
 * per-turn watchdog. Prefer `scheduleTurnWatchdog` for rechecking active turns.
 */
export function scheduleOneShotTurnWatchdog(
  sessionUri: string,
  checkFn: () => Promise<void>,
  delayMs?: number,
): void {
  const { stallMs } = resolveThresholds();
  const waitMs = delayMs ?? stallMs + DEFAULT_WATCHDOG_GRACE_MS;
  scheduleTurnWatchdog(
    sessionUri,
    async () => {
      await checkFn();
      return { nextDelayMs: null };
    },
    { initialDelayMs: waitMs, maxChecks: 1 },
  );
}

export function cancelTurnWatchdog(sessionUri: string): void {
  const existing = activeWatchdogEntries.get(sessionUri);
  if (existing) {
    existing.cancelled = true;
    if (existing.handle !== null) {
      existing.clearTimer(existing.handle);
      existing.handle = null;
    }
    activeWatchdogEntries.delete(sessionUri);
  }
}

export function hasActiveTurnWatchdog(sessionUri: string): boolean {
  const entry = activeWatchdogEntries.get(sessionUri);
  return Boolean(entry && !entry.cancelled);
}
