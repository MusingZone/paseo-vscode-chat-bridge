import { randomUUID } from "node:crypto";
import type { SubscriptionEvent, SubscriptionInput } from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import {
  applySentTurnSelectionProvenance,
  collectPendingInputs,
  connectWithVersionCheck,
  enrichSessionSummaryModels,
  extractBackgroundWork,
  extractCurrentSessionModelSelection,
  extractModelSelectionThinking,
  extractModelSelectionThinkingSource,
  extractPendingMessages,
  fetchBridgeSessions,
  fetchSessionDetail,
  serializeSessionSummary,
  type InputNeededRecord,
} from "#bridge/commands";
import {
  extractAgyRunIdsFromValue,
  extractExplicitLaunchAgyRunIdsFromText,
  extractExplicitLaunchAgyRunIdsFromValue,
  extractStringOrMarkdown,
  extractTurnUsage,
  fullFolderForSession,
  isAgyCapableToolName,
  isAgyLaunchCommand,
  isDedicatedAgyLaunchToolName,
  normalizeAhpTurn,
  orderSessionsForList,
  resolveTurnSelection,
} from "#bridge/format";
import {
  ActionType,
  classifyStatus,
  fetchChatTurnWindow,
  ROOT_CHANNEL,
  SessionStatus,
  type AhpActionEnvelope,
  type AhpChatSummary,
  type AhpClient,
  type AhpSessionSummary,
} from "#bridge/protocol";
import {
  getInFlightReadMutation,
  isHermeticTestRuntime,
  promoteSentPendingSelection,
  readConfig,
  readNotificationWatchStates,
  readUiState,
  reconcileSentTurnSelectionsForSnapshot,
  reconcileHostPinStateOverrides,
  reconcileHostReadStateOverride,
  resolveStoredSessionPinState,
  writeNotificationWatchStates,
  type NotificationWatchRecord,
} from "#bridge/runtime";
import {
  extractToolDetail,
  extractToolFileTarget,
  lookupSessionChatsReadOnly,
  readSdkTranscript,
  readVscodeAgentPinnedSessionsReadOnly,
  selectSessionChatRowForTranscript,
  summarizeToolArgs,
} from "#bridge/store";
import { enrichSessionContentActivity } from "#bridge/session-recency";
import type {
  AgyRunStatus,
  ChatPreview,
  ChatWatchEvent,
  chatWatchSub,
  PendingMessage,
  SessionDetail,
  SessionSummary,
  sessionsWatchSub,
  ToolCall,
  Turn,
} from "../shared/contracts";
import {
  diffChatWindow,
  diffChatWindowPatched,
} from "../shared/chat-window";
import {
  computeSessionOngoing,
  resolveEffectiveSessionReadState,
} from "../shared/formatters";
import {
  computePeerSessionHealthContext,
  computeSessionUsage,
  describeInputNeeded,
  isHostUnavailableError,
  mapChatSummary,
  mapNormalizedTurn,
  mapNormalizedToolCall,
  mapSessionDetail,
  mapSessionSummariesWithClaims,
  reconcileSessionDetailTerminalStatus,
  reconcileListWeakAgyMatches,
  armPhoneWatchdog,
  safeErrorMessage,
} from "./bridge-handlers";
import {
  clearChatPreviews,
  findChatPreview,
  lastCompletedReply,
  projectChatPreview,
  rememberChatPreview,
  restoreChatPreviewFromSdk,
} from "./chat-preview";
import { rememberInputAttentionWatchEvent } from "./input-attention-cache";
import { updateSessionSearchCatalog } from "./session-search-index";
import {
  compactChatDetailForTransport,
  rememberLiveChatDetail,
} from "./live-detail-cache";
import {
  cancelTurnWatchdog,
  collectListExactAgyClaims,
  countSameFolderActiveSessions,
  DEFAULT_CLIENT_TOOL_STALL_MS,
  DEFAULT_MAX_PUSH_ATTEMPTS,
  DEFAULT_PUSH_RETRY_COOLDOWN_MS,
  DEFAULT_STALL_THRESHOLD_MS,
  emitReadStateChange,
  evaluateDetailHealth,
  getCachedSessionHealthAgeMs,
  getExcludedAgyRunIdsFromClaims,
  getObservedSameFolderActiveCount,
  inspectNonArchivedSubchatActivity,
  notifyFinalTurnCompleteWithDiagnostic,
  notifyHealthTransitionWithDiagnostic,
  notifyInputNeededWithDiagnostic,
  scanRecentAgyRuns,
  subscribeChatMutationChanges,
  subscribeFailureAckChanges,
  subscribePendingMessageChanges,
  subscribePinStateChanges,
  subscribeReadStateChanges,
  type ChatMutationChangeEvent,
  type HealthNotifyDiagnostic,
  type HealthNotifySource,
  type PendingMessageChangeEvent,
} from "./health-monitor";

const DELTA_THROTTLE_MS = 150;
const LIST_DEBOUNCE_MS = 320;
const RUNNING_HEALTH_TICK_MS = 30_000;
const PIN_SYNC_POLL_MS = 2_000;
const INPUT_ATTENTION_ACTION_TYPES = new Set<string>([
  ActionType.SessionReady,
  ActionType.SessionInputNeededSet,
  ActionType.SessionInputNeededRemoved,
  ActionType.SessionChatAdded,
  ActionType.SessionChatRemoved,
  ActionType.ChatInputRequested,
  ActionType.ChatInputCompleted,
  ActionType.ChatToolCallConfirmed,
  ActionType.ChatToolCallResultConfirmed,
  ActionType.ChatToolCallAuthRequired,
  ActionType.ChatToolCallAuthResolved,
  ActionType.ChatTurnComplete,
  ActionType.ChatTurnCancelled,
  ActionType.ChatError,
]);
const HIGH_VOLUME_LIST_ACTION_TYPES = new Set<string>([
  ActionType.ChatDelta,
  ActionType.ChatResponsePart,
  ActionType.ChatReasoning,
  ActionType.ChatUsage,
  ActionType.ChatActivityChanged,
  ActionType.ChatToolCallStart,
  ActionType.ChatToolCallDelta,
  ActionType.ChatToolCallReady,
  ActionType.ChatToolCallComplete,
]);
const LIST_OUTPUT_ONLY_ACTION_TYPES = new Set<string>([
  ActionType.ChatDelta,
  ActionType.ChatResponsePart,
  ActionType.ChatReasoning,
  ActionType.ChatUsage,
  ActionType.ChatActivityChanged,
  ActionType.ChatToolCallDelta,
]);
const LIST_PROGRESS_REFRESH_MS = 3_000;
const TERMINAL_LIST_SETTLE_DELAYS_MS = [900, 1_800, 4_000] as const;
const RUNNING_LIST_SAFETY_REFRESH_MS = 15_000;
const TERMINAL_LIST_EVIDENCE_TTL_MS = 30_000;
const SLOW_LIST_PHASE_WARN_MS = 500;
export const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [1500, 3000, 6000, 12000, 20000, 30000];
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 8;
const FAST_RECOVERY_RETRY_MS = 250;
const sharedSessionsListCache = new Map<
  string,
  {
    inFlight: Promise<AhpSessionSummary[]> | null;
  }
>();

function sharedSessionsListKey(endpointOptions?: Record<string, unknown>): string {
  try {
    return JSON.stringify(endpointOptions ?? {});
  } catch {
    return "unkeyed";
  }
}

async function listSessionsShared(
  client: AhpClient,
  endpointOptions?: Record<string, unknown>,
): Promise<AhpSessionSummary[]> {
  const key = sharedSessionsListKey(endpointOptions);
  let entry = sharedSessionsListCache.get(key);
  if (!entry) {
    entry = { inFlight: null };
    sharedSessionsListCache.set(key, entry);
    if (sharedSessionsListCache.size > 8) {
      const disposable = [...sharedSessionsListCache].find(
        ([entryKey, candidate]) => entryKey !== key && !candidate.inFlight,
      );
      if (disposable) sharedSessionsListCache.delete(disposable[0]);
    }
  }
  if (entry.inFlight) return entry.inFlight;
  const request = client.listSessions()
    .finally(() => {
      if (entry?.inFlight === request) {
        sharedSessionsListCache.delete(key);
      }
    });
  entry.inFlight = request;
  return request;
}

function reportSlowListPhase(phase: string, startedAtMs: number): void {
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  if (durationMs >= SLOW_LIST_PHASE_WARN_MS) {
    console.warn(
      `[vscode-chat-bridge] list_watch_slow phase=${phase} duration_ms=${durationMs}`,
    );
  }
}

export interface WatchRuntimeOptions {
  endpointOptions?: Record<string, unknown>;
  backoffMs?: readonly number[];
  maxReconnectAttempts?: number;
  healthTickMs?: number;
  stallThresholdMs?: number;
  clientToolStallMs?: number;
  inputRetryDelayMs?: number;
  inputMaxAttempts?: number;
  pinSyncTickMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  onDiagnostic?: (diag: HealthNotifyDiagnostic) => void;
  inputAttentionOnly?: boolean;
  persistNotificationWatchState?: boolean;
}

export function resolveSessionPinState(
  sessionUri: string,
  uiState: ReturnType<typeof readUiState> = readUiState(),
  hostPinnedSessions: ReadonlySet<string> = readVscodeAgentPinnedSessionsReadOnly(),
): { isPinned: boolean; pinSource: "local" | "vscode" | null } {
  return resolveStoredSessionPinState(sessionUri, hostPinnedSessions, uiState);
}

export function pinStateFingerprint(
  uiState: ReturnType<typeof readUiState>,
  hostPinnedSessions: ReadonlySet<string>,
): string {
  const local = Object.entries(uiState.pinStateOverrides ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([resource, record]) => [
      resource,
      record.isPinned,
      record.hostSynced === true ? 1 : 0,
      record.hostAcked === true ? 1 : 0,
      record.hostPinnedAtWrite === true
        ? 1
        : record.hostPinnedAtWrite === false
          ? 0
          : "unknown",
      record.updatedAt,
    ]);
  return JSON.stringify({
    local,
    vscode: [...hostPinnedSessions].sort(),
  });
}

const activeClosers = new Set<() => void>();

export function closeAllActiveSubscriptions(): void {
  clearChatPreviews();
  for (const close of [...activeClosers]) {
    try {
      close();
    } catch {
      // ignore teardown errors
    }
  }
  activeClosers.clear();
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null;
}

export interface LiveAhpActionEnvelope extends AhpActionEnvelope {
  serverSeq?: number;
  rejectionReason?: string;
}

export function shouldRefreshSessionsWatchForNotification(
  message: { method?: unknown; params?: unknown },
  inputAttentionOnly: boolean,
): boolean {
  const method = typeof message.method === "string" ? message.method : "";
  if (!method) return false;
  if (!inputAttentionOnly) {
    if (method === "action") {
      const actionType = asAhpActionEnvelope(message.params)?.action?.type;
      if (actionType && LIST_OUTPUT_ONLY_ACTION_TYPES.has(actionType)) return false;
    }
    return method.startsWith("root/") ||
      method === "action" ||
      method.startsWith("session");
  }
  if (method.startsWith("root/") || method.startsWith("session")) {
    return method === "session/added" ||
      method === "session/removed" ||
      method === "session/updated" ||
      method === "session/ready";
  }
  if (method !== "action") return false;
  const envelope = asAhpActionEnvelope(message.params);
  const actionType = envelope?.action?.type;
  if (actionType === ActionType.ChatToolCallReady) {
    return envelope?.action?.confirmed !== true;
  }
  if (actionType === ActionType.ChatToolCallComplete) {
    return envelope?.action?.requiresResultConfirmation === true;
  }
  if (actionType === ActionType.SessionChatUpdated) {
    return true;
  }
  return Boolean(actionType && INPUT_ATTENTION_ACTION_TYPES.has(actionType));
}

export function sessionListRefreshDelayForNotification(
  message: { method?: unknown; params?: unknown },
  inputAttentionOnly: boolean,
): number | null {
  if (!shouldRefreshSessionsWatchForNotification(message, inputAttentionOnly)) {
    return null;
  }
  if (inputAttentionOnly) return LIST_DEBOUNCE_MS;
  const envelope = asAhpActionEnvelope(message.params);
  const actionType = envelope?.action?.type;
  return actionType && HIGH_VOLUME_LIST_ACTION_TYPES.has(actionType)
    ? LIST_PROGRESS_REFRESH_MS
    : LIST_DEBOUNCE_MS;
}

export function terminalListProbeForNotification(
  message: { method?: unknown; params?: unknown },
): { chatUri: string; state: "complete" | "cancelled" | "error" } | null {
  if (message.method !== "action") return null;
  const envelope = asAhpActionEnvelope(message.params);
  const chatUri = envelope?.channel?.startsWith("ahp-chat:/")
    ? envelope.channel
    : null;
  const action = envelope?.action;
  if (!chatUri || !action) return null;
  if (action.type === ActionType.ChatTurnComplete) {
    return { chatUri, state: "complete" };
  }
  if (action.type === ActionType.ChatTurnCancelled) {
    return { chatUri, state: "cancelled" };
  }
  if (action.type === ActionType.ChatError) {
    return { chatUri, state: "error" };
  }
  const lowerActionType = action.type.toLowerCase();
  if (
    lowerActionType.startsWith("chat/backgroundwork") &&
    (lowerActionType.endsWith("removed") || lowerActionType.endsWith("completed"))
  ) {
    return { chatUri, state: "complete" };
  }
  return null;
}

function invalidatesTerminalListProbe(message: { method?: unknown; params?: unknown }): string | null {
  if (message.method !== "action") return null;
  const envelope = asAhpActionEnvelope(message.params);
  if (!envelope?.channel?.startsWith("ahp-chat:/")) return null;
  const action = envelope.action;
  if (!action) return null;
  if (
    action.type === ActionType.ChatTurnStarted ||
    action.type === ActionType.ChatInputRequested ||
    action.type === ActionType.ChatToolCallReady ||
    action.type === ActionType.ChatToolCallAuthRequired
  ) {
    return envelope.channel;
  }
  return null;
}

function asAhpActionEnvelope(params: unknown): LiveAhpActionEnvelope | null {
  if (!isRecord(params)) return null;
  const action = params.action;
  if (!isRecord(action) || typeof action.type !== "string") return null;
  const serverSeq =
    typeof params.serverSeq === "number" && Number.isFinite(params.serverSeq)
      ? params.serverSeq
      : typeof params.seq === "number" && Number.isFinite(params.seq)
        ? params.seq
        : undefined;
  const rejectionReason =
    typeof params.rejectionReason === "string" && params.rejectionReason.trim()
      ? params.rejectionReason.trim()
      : undefined;
  return {
    channel: typeof params.channel === "string" ? params.channel : undefined,
    seq: serverSeq,
    serverSeq,
    ...(rejectionReason ? { rejectionReason } : {}),
    action: { ...action, type: action.type },
  };
}

function asInputNeededRecord(val: unknown): InputNeededRecord | null {
  if (!isRecord(val) || typeof val.kind !== "string") return null;
  return { ...val, kind: val.kind };
}

function asChatSummary(val: unknown): AhpChatSummary | null {
  if (!isRecord(val) || typeof val.resource !== "string") return null;
  const origin = isRecord(val.origin) ? val.origin : undefined;
  return {
    resource: val.resource,
    title: typeof val.title === "string" ? val.title : undefined,
    status: typeof val.status === "number" ? val.status : undefined,
    createdAt: typeof val.createdAt === "string" ? val.createdAt : undefined,
    modifiedAt: typeof val.modifiedAt === "string" ? val.modifiedAt : undefined,
    interactivity: typeof val.interactivity === "string" ? val.interactivity : undefined,
    origin: origin
      ? {
          kind: typeof origin.kind === "string" ? origin.kind : undefined,
          chat: typeof origin.chat === "string" ? origin.chat : undefined,
          parentChat: typeof origin.parentChat === "string" ? origin.parentChat : undefined,
          toolCallId: typeof origin.toolCallId === "string" ? origin.toolCallId : undefined,
        }
      : undefined,
  };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveWatchOptions(options?: WatchRuntimeOptions): {
  endpointOptions: Record<string, unknown> | undefined;
  backoffMs: readonly number[];
  maxAttempts: number;
} {
  return {
    endpointOptions: options?.endpointOptions,
    backoffMs:
      options?.backoffMs && options.backoffMs.length > 0
        ? options.backoffMs
        : DEFAULT_RECONNECT_BACKOFF_MS,
    maxAttempts:
      typeof options?.maxReconnectAttempts === "number" && options.maxReconnectAttempts >= 0
        ? options.maxReconnectAttempts
        : DEFAULT_MAX_RECONNECT_ATTEMPTS,
  };
}

function waitingInputSignature(detail: SessionDetail): string {
  return detail.inputNeeded.map((item) => item.id || item.kind || "default").join("|");
}

interface InputPushRetryCoordinator {
  trigger: (source: HealthNotifySource, expectedSignature?: string) => void;
  cancel: () => void;
}

function createInputPushRetryCoordinator(options: {
  resolveDetail: () => Promise<SessionDetail | null>;
  isCancelled: () => boolean;
  nowMs: () => number;
  setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  retryCooldownMs: number;
  maxAttempts: number;
  onDiagnostic?: (diag: HealthNotifyDiagnostic) => void;
  onSettled?: (decision: HealthNotifyDiagnostic["decision"]) => void;
}): InputPushRetryCoordinator {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  const clearTimer = () => {
    if (timer !== null) {
      options.clearTimer(timer);
      timer = null;
    }
  };

  const cancel = () => {
    generation += 1;
    clearTimer();
  };

  const shouldRetry = (decision: HealthNotifyDiagnostic["decision"], attempts: number) =>
    (decision === "push_failed" || decision === "suppressed_retry_backoff") &&
    attempts < options.maxAttempts;

  const run = (
    source: HealthNotifySource,
    expectedSignature: string | undefined,
    token: number,
    resolveFailures = 0,
  ) => {
    if (options.isCancelled() || token !== generation) return;
    void options.resolveDetail()
      .then(async (detail): Promise<void> => {
        if (options.isCancelled() || token !== generation) return;
        if (!detail) throw new Error("input detail unavailable");
        if (detail.isArchived || detail.statusKey !== "input" || detail.inputNeeded.length === 0) {
          options.onSettled?.("suppressed_healthy");
          return;
        }
        const currentSignature = waitingInputSignature(detail);
        if (expectedSignature && currentSignature !== expectedSignature) {
          options.onSettled?.("suppressed_healthy");
          return;
        }

        const result = await notifyInputNeededWithDiagnostic(detail, {
          source,
          nowMs: options.nowMs(),
          maxAttempts: options.maxAttempts,
          retryCooldownMs: options.retryCooldownMs,
          onDiagnostic: options.onDiagnostic,
        });
        const ownerResult =
          result.diagnostic.decision === "suppressed_in_flight" && result.inFlightPromise
            ? await result.inFlightPromise
            : result;
        if (options.isCancelled() || token !== generation) return;
        const attempts = ownerResult.diagnostic.attempt ?? 1;
        if (shouldRetry(ownerResult.diagnostic.decision, attempts)) {
          clearTimer();
          timer = options.setTimer(() => {
            timer = null;
            run("live_tick", currentSignature, token);
          }, options.retryCooldownMs);
          (timer as { unref?: () => void })?.unref?.();
          return;
        }
        options.onSettled?.(ownerResult.diagnostic.decision);
      })
      .catch(() => {
        if (options.isCancelled() || token !== generation) return;
        if (resolveFailures + 1 < options.maxAttempts) {
          clearTimer();
          timer = options.setTimer(() => {
            timer = null;
            run("live_tick", expectedSignature, token, resolveFailures + 1);
          }, options.retryCooldownMs);
          (timer as { unref?: () => void })?.unref?.();
          return;
        }
        console.warn(
          "[vscode-chat-bridge] input_notification_probe_failed after bounded retries",
        );
        options.onSettled?.("push_failed");
      });
  };

  return {
    trigger(source, expectedSignature) {
      cancel();
      run(source, expectedSignature, generation);
    },
    cancel,
  };
}

function sessionsFingerprint(sessions: readonly SessionSummary[]): string {
  return sessions
    .map((s) =>
      [
        s.resource,
        s.title,
        s.status,
        s.statusKey,
        s.active ? "1" : "0",
        s.isRead === false ? "0" : "1",
        s.isArchived ? "1" : "0",
        s.isPinned ? "1" : "0",
        s.pinSource ?? "",
        s.folder,
        s.workspaceless ? "1" : "0",
        s.modifiedAt ?? "",
        s.contentActivityAt ?? "",
        s.model ?? "",
        s.modelSource ?? "",
        s.chatCount,
        s.health?.state ?? "",
        s.health?.label ?? "",
        s.health?.failureKey ?? "",
        s.health?.acknowledged ? "1" : "0",
        s.health?.agyRun?.runId ?? "",
        s.health?.agyRun?.alive ? "1" : "0",
        s.health?.agyRun?.status ?? "",
        s.health?.agyRun?.healthState ?? "",
        s.health?.agyRun?.activeStage ?? "",
        s.health?.agyRun?.steps ?? "",
        s.health?.agyRun?.toolSteps ?? "",
        (s.chats ?? [])
          .map((chat) =>
            [
              chat.resource,
              chat.status,
              chat.statusKey,
              chat.modifiedAt ?? "",
            ].join(":"),
          )
          .join(","),
      ].join("~"),
    )
    .join("|");
}

export function diffSessionInputTransitions(
  previous: ReadonlyMap<string, string>,
  sessions: readonly SessionSummary[],
): { next: Map<string, string>; changed: string[] } {
  const next = new Map<string, string>();
  const changed: string[] = [];
  for (const session of sessions) {
    if (session.isArchived || session.statusKey !== "input") continue;
    const signature = `${session.status}:${session.modifiedAt ?? ""}:${session.defaultChat ?? ""}`;
    next.set(session.resource, signature);
    if (previous.get(session.resource) !== signature) changed.push(session.resource);
  }
  return { next, changed };
}

export function diffSessionNotificationWatchStates(
  previous: Readonly<Record<string, NotificationWatchRecord>>,
  sessions: readonly SessionSummary[],
  nowIso = new Date().toISOString(),
): {
  next: Record<string, NotificationWatchRecord>;
  running: string[];
  completionPending: string[];
} {
  const next: Record<string, NotificationWatchRecord> = {};
  const running: string[] = [];
  const completionPending: string[] = [];

  for (const session of sessions) {
    if (session.isArchived) continue;
    const prior = previous[session.resource];
    const lastKnownModifiedAt = session.modifiedAt || prior?.lastKnownModifiedAt || null;
    if (session.statusKey === "running") {
      next[session.resource] = {
        phase: "running",
        observedAt: nowIso,
        lastKnownModifiedAt,
        attempts: prior?.phase === "running" ? prior.attempts : 0,
        lastAttemptAt: prior?.phase === "running" ? prior.lastAttemptAt : null,
      };
      running.push(session.resource);
      continue;
    }

    if (session.statusKey === "input") {
      continue;
    }

    if (prior?.phase === "running") {
      next[session.resource] = {
        phase: "completion_pending",
        observedAt: nowIso,
        lastKnownModifiedAt,
        attempts: 0,
        lastAttemptAt: null,
      };
      completionPending.push(session.resource);
      continue;
    }

    if (prior?.phase === "completion_pending") {
      next[session.resource] = {
        ...prior,
        lastKnownModifiedAt,
      };
      completionPending.push(session.resource);
    }
  }

  return { next, running, completionPending };
}

function normalizeNonAlertHealthDetail(detail: string | null | undefined): string {
  if (!detail) return "";
  // Strip only volatile elapsed-duration numbers (e.g. "已运行 45 秒" / "已持续运行 2 分钟")
  // so routine heartbeat ticks don't spam snapshots while genuine tool/task/detail
  // transitions always emit immediately.
  return detail.replace(/已(?:持续)?运行\s*\d+\s*(?:秒|分钟?)/g, "已运行");
}

function healthFingerprint(detail: SessionDetail): string {
  const h = detail.health;
  if (!h) return "";
  const isAlert =
    h.state === "stalled" ||
    h.state === "stalled_client_tool" ||
    h.state === "interrupted";
  return [
    h.state,
    h.label,
    isAlert ? (h.detail ?? "") : normalizeNonAlertHealthDetail(h.detail),
    h.reasonCode ?? "",
    h.stuckToolName ?? "",
    h.stuckClientId ?? "",
    h.canRetry ? "1" : "0",
    h.retryPrompt ?? "",
    h.failureKey ?? "",
    h.acknowledged ? "1" : "0",
    h.agyRun?.runId ?? "",
    h.agyRun?.alive ? "1" : "0",
    h.agyRun?.status ?? "",
    h.agyRun?.healthState ?? "",
    h.agyRun?.model ?? "",
    h.agyRun?.matchConfidence ?? "",
    h.agyRun?.activeStage ?? "",
    h.agyRun?.activeChildRunId ?? "",
    h.agyRun?.steps ?? "",
    h.agyRun?.toolSteps ?? "",
    h.agyRun?.activeActivity ?? "",
    h.agyRun?.changesSummary ?? "",
    h.agyRun?.finishedReason ?? "",
    (h.agyRun?.warnings ?? []).join("\u0001"),
    h.agyRun?.errorMessage ?? "",
    h.agyRun?.stallReason ?? "",
    h.agyRun?.lastLine ?? "",
  ].join("|");
}

const completedTurnFpCache = new WeakMap<Turn, string>();

function turnFingerprint(t: Turn): string {
  if (t.state !== "running") {
    const cached = completedTurnFpCache.get(t);
    if (cached !== undefined) return cached;
  }
  const fp = [
    t.id,
    t.turnNumber,
    t.startedAt ?? "",
    t.state,
    t.model ?? "",
    t.requestedModel ?? "",
    t.requestedThinking ?? "",
    t.requestedThinkingSource ?? "",
    t.thinking ?? "",
    t.thinkingSource ?? "",
    t.userText,
    t.finalAssistantText,
    t.assistantParts.join("\u0001"),
    (t.reasoningParts ?? []).join("\u0001"),
    (t.agyRunIds ?? []).join(","),
    t.toolCalls
      .map((tc) =>
        [
          tc.id,
          tc.name,
          tc.displayName,
          tc.status,
          tc.arg,
          tc.contributorKind ?? "",
          tc.contributorClientId ?? "",
          tc.errorMessage ?? "",
          tc.filePath ?? "",
          tc.lineStart ?? "",
          tc.lineEnd ?? "",
          tc.detail ?? "",
        ].join("\u0005"),
      )
      .join("\u0002"),
    t.inputRequests.join("\u0002"),
    t.errors.join("\u0002"),
    t.usage ? JSON.stringify(t.usage) : "",
  ].join("\u0003");
  if (t.state !== "running") {
    completedTurnFpCache.set(t, fp);
  }
  return fp;
}

export function detailSnapshotFingerprint(
  detail: SessionDetail,
  fallback: boolean,
  versionWarning: string | null,
): string {
  const turnsFp = detail.turns.map(turnFingerprint).join("\u0004");
  const chatsFp = detail.chats
    .map(
      (c) =>
        `${c.resource}:${c.title}:${c.status}:${c.statusKey}:${c.modifiedAt ?? ""}:${c.isDefault ? "1" : "0"}:${c.interactivity ?? ""}:${c.originKind ?? ""}:${c.parentChat ?? ""}:${c.toolCallId ?? ""}`,
    )
    .join("\u0002");
  const pendingFp = (detail.pendingMessages ?? [])
    .map((p) => `${p.id}:${p.kind}:${p.model ?? ""}:${p.thinking ?? ""}:${p.text}`)
    .join("\u0002");
  const bgFp = (detail.backgroundWork ?? [])
    .map(
      (b) =>
        `${b.id}:${b.kind}:${b.label ?? ""}:${b.command ?? ""}:${b.startedAt ?? ""}:${b.shellId ?? ""}:${b.attachment ?? ""}`,
    )
    .join("\u0002");
  const clientsFp = (detail.activeClients ?? [])
    .map((c) => `${c.clientId}:${c.toolsCount}`)
    .join(",");
  return [
    detail.resource,
    detail.defaultChat ?? "",
    detail.chatUri ?? "",
    detail.title,
    detail.provider,
    detail.status,
    detail.statusKey,
    detail.active ? "1" : "0",
    detail.isRead === false ? "0" : "1",
    detail.isArchived ? "1" : "0",
    detail.isPinned ? "1" : "0",
    detail.pinSource ?? "",
    detail.model ?? "",
    detail.thinking ?? "",
    detail.thinkingSource ?? "",
    detail.folder,
    detail.workspaceless ? "1" : "0",
    detail.totalTurns,
    detail.turnOffset,
    detail.source,
    detail.activity ?? "",
    fallback ? "1" : "0",
    versionWarning ?? "",
    chatsFp,
    JSON.stringify(detail.inputNeeded),
    pendingFp,
    bgFp,
    clientsFp,
    detail.sessionUsage ? JSON.stringify(detail.sessionUsage) : "",
    healthFingerprint(detail),
    turnsFp,
  ].join("\u0005");
}

// ─── Pure live AHP action reducer for SessionDetail (structural sharing!) ────

export interface ReducerOutcome {
  changed: boolean;
  immediate: boolean;
  needsResync: boolean;
}

function cloneTurn(t: Turn, cloneToolCalls = true): Turn {
  return {
    ...t,
    toolCalls: cloneToolCalls ? t.toolCalls.map((tc) => ({ ...tc })) : t.toolCalls,
    assistantParts: [...t.assistantParts],
    reasoningParts: t.reasoningParts ? [...t.reasoningParts] : undefined,
    agyRunIds: t.agyRunIds ? [...t.agyRunIds] : undefined,
    inputRequests: [...t.inputRequests],
    errors: [...t.errors],
  };
}

const confirmedAgyLaunchToolCalls = new Map<string, { dedicated: boolean; hasUntruncatedInput: boolean }>();
const MAX_CONFIRMED_LAUNCH_TOOL_KEYS = 256;

function recordConfirmedAgyLaunchToolCall(
  sessionUri: string,
  turnId: string,
  toolCallId: string,
  info: { dedicated: boolean; hasUntruncatedInput: boolean },
): void {
  if (!toolCallId) return;
  const key = `${sessionUri}:${turnId}:${toolCallId}`;
  confirmedAgyLaunchToolCalls.delete(key);
  confirmedAgyLaunchToolCalls.set(key, info);
  while (confirmedAgyLaunchToolCalls.size > MAX_CONFIRMED_LAUNCH_TOOL_KEYS) {
    const first = confirmedAgyLaunchToolCalls.keys().next().value;
    if (first === undefined) break;
    confirmedAgyLaunchToolCalls.delete(first);
  }
}

function appendTurnAgyRunIdList(turn: Turn, ids: readonly string[]): void {
  if (!ids || ids.length === 0) return;
  const list = turn.agyRunIds ? [...turn.agyRunIds] : [];
  for (const id of ids) {
    const idx = list.indexOf(id);
    if (idx >= 0) list.splice(idx, 1);
    list.push(id);
  }
  turn.agyRunIds = list.slice(-8);
}

function appendTurnAgyRunIds(turn: Turn, raw: unknown, explicitLaunchOnly = false): void {
  if (!raw) return;
  const ids = explicitLaunchOnly
    ? typeof raw === "string"
      ? extractExplicitLaunchAgyRunIdsFromValue(raw)
      : extractExplicitLaunchAgyRunIdsFromValue(raw)
    : extractAgyRunIdsFromValue(raw);
  appendTurnAgyRunIdList(turn, ids);
}

/**
 * Ensures the target running turn exists in `detail.turns`, cloning ONLY that
 * mutated turn so earlier completed turns preserve exact object references
 * (preventing unnecessary React.memo / Markdown re-renders while streaming).
 */
function cloneMutableRunningTurn(
  detail: SessionDetail,
  turnId: string | undefined,
  opts?: { cloneToolCalls?: boolean },
): Turn {
  const cloneToolCalls = opts?.cloneToolCalls ?? true;
  const turns = detail.turns.slice();
  if (turnId) {
    const foundIdx = turns.findIndex((t) => t.id === turnId);
    if (foundIdx >= 0) {
      const cloned = cloneTurn(turns[foundIdx], cloneToolCalls);
      turns[foundIdx] = cloned;
      detail.turns = turns;
      return cloned;
    }
  }
  const lastIdx = turns.length - 1;
  const last = lastIdx >= 0 ? turns[lastIdx] : undefined;
  if (last && last.state === "running") {
    const cloned = cloneTurn(last, cloneToolCalls);
    turns[lastIdx] = cloned;
    detail.turns = turns;
    return cloned;
  }
  const nextTurnNumber = Math.max(detail.totalTurns, detail.turnOffset + turns.length) + 1;
  detail.totalTurns = nextTurnNumber;
  const created: Turn = {
    id: turnId || `live-${Date.now()}`,
    turnNumber: nextTurnNumber,
    startedAt: new Date().toISOString(),
    userText: "",
    model: detail.model,
    thinking: detail.thinking ?? null,
    thinkingSource: detail.thinkingSource ?? "host_unexposed",
    usage: null,
    toolCalls: [],
    assistantParts: [],
    reasoningParts: [],
    finalAssistantText: "",
    inputRequests: [],
    errors: [],
    state: "running",
  };
  turns.push(created);
  detail.turns = turns;
  return created;
}

function clearLastTurnInputRequests(detail: SessionDetail): void {
  if (detail.turns.length === 0) return;
  const lastIdx = detail.turns.length - 1;
  const last = detail.turns[lastIdx];
  if (!last || last.inputRequests.length === 0) return;
  const turns = detail.turns.slice();
  turns[lastIdx] = { ...last, inputRequests: [] };
  detail.turns = turns;
}

function setDetailStatus(detail: SessionDetail, bits: number, chatChannelUri?: string | null): void {
  const st = classifyStatus(bits);
  detail.status = bits;
  detail.statusKey = st.key;
  detail.statusLabel = st.word;
  if (chatChannelUri && detail.chats.length > 0) {
    const idx = detail.chats.findIndex((c) => c.resource === chatChannelUri);
    if (idx >= 0) {
      const prev = detail.chats[idx];
      const preservedChatFlags =
        (prev.status ?? 0) & (SessionStatus.IsRead | SessionStatus.IsArchived);
      const activityBits = bits & ~(SessionStatus.IsRead | SessionStatus.IsArchived);
      const nextChatBits = preservedChatFlags | activityBits;
      const nextChatSt = classifyStatus(nextChatBits);
      if (prev.status !== nextChatBits || prev.statusKey !== nextChatSt.key) {
        const cloned = detail.chats.slice();
        cloned[idx] = {
          ...prev,
          status: nextChatBits,
          statusKey: nextChatSt.key,
          statusLabel: nextChatSt.word,
        };
        detail.chats = cloned;
      }
    }
  }
}

function preservedStatusFlags(status: number): number {
  return status & (SessionStatus.IsRead | SessionStatus.IsArchived);
}

function recomputeAssistantFinal(turn: Turn): void {
  // Join trailing non-empty parts after the last tool-call boundary ("" sentinel),
  // falling back to the latest non-empty part so pre-tool intro text isn't wiped.
  let lastBoundary = -1;
  for (let i = turn.assistantParts.length - 1; i >= 0; i -= 1) {
    if (turn.assistantParts[i] === "") {
      lastBoundary = i;
      break;
    }
  }
  const trailing = turn.assistantParts
    .slice(lastBoundary + 1)
    .map((p) => p.replace(/\r\n/g, "\n").trim())
    .filter(Boolean);
  if (trailing.length > 0) {
    turn.finalAssistantText = trailing.join("\n\n");
    return;
  }
  for (let i = turn.assistantParts.length - 1; i >= 0; i -= 1) {
    const t = turn.assistantParts[i].replace(/\r\n/g, "\n").trim();
    if (t) {
      turn.finalAssistantText = t;
      return;
    }
  }
  turn.finalAssistantText = "";
}

function isTerminalTurnState(state: Turn["state"] | undefined): boolean {
  return state === "complete" || state === "cancelled" || state === "error";
}

function mergeTerminalTextParts(
  previous: readonly string[],
  incoming: readonly string[],
): string[] {
  if (previous.length === 0) return [...incoming];
  if (incoming.length === 0) return [...previous];
  const previousText = previous.join("\n\n").trim();
  const incomingText = incoming.join("\n\n").trim();
  if (!previousText) return [...incoming];
  if (!incomingText) return [...previous];
  if (incomingText === previousText || incomingText.startsWith(previousText)) {
    return [...incoming];
  }
  if (
    previousText.endsWith(incomingText) ||
    previousText.length >= incomingText.length
  ) {
    return [...previous];
  }
  return [...incoming];
}

function mergeTerminalToolCalls(
  previous: readonly ToolCall[],
  incoming: readonly ToolCall[],
): ToolCall[] {
  const incomingById = new Map(incoming.map((tool) => [tool.id, tool]));
  const merged: ToolCall[] = [];
  const seen = new Set<string>();
  for (const previousTool of previous) {
    const incomingTool = incomingById.get(previousTool.id);
    const nextTool = incomingTool
      ? {
          ...previousTool,
          ...incomingTool,
          arg: incomingTool.arg || previousTool.arg,
          detail: incomingTool.detail ?? previousTool.detail,
          errorMessage: incomingTool.errorMessage ?? previousTool.errorMessage,
          filePath: incomingTool.filePath ?? previousTool.filePath,
          filePaths:
            incomingTool.filePaths && incomingTool.filePaths.length > 0
              ? incomingTool.filePaths
              : previousTool.filePaths,
          lineStart: incomingTool.lineStart ?? previousTool.lineStart,
          lineEnd: incomingTool.lineEnd ?? previousTool.lineEnd,
        }
      : { ...previousTool };
    merged.push(nextTool);
    if (nextTool.id) seen.add(nextTool.id);
  }
  for (const incomingTool of incoming) {
    if (incomingTool.id && seen.has(incomingTool.id)) continue;
    merged.push({ ...incomingTool });
    if (incomingTool.id) seen.add(incomingTool.id);
  }
  return merged;
}

function mergeTerminalTurn(previous: Turn, incoming: Turn): Turn {
  if (!isTerminalTurnState(previous.state)) return incoming;
  if (incoming.id !== previous.id) return incoming;
  const incomingTerminal = isTerminalTurnState(incoming.state);
  const requestedModel = previous.requestedModel ?? incoming.requestedModel;
  const matchesRequested = (model: string | null | undefined) =>
    !requestedModel || !model || requestedModel.toLowerCase() === model.toLowerCase();
  const usePreviousThinking = matchesRequested(previous.requestedModel ?? previous.model);
  const useIncomingThinking = matchesRequested(incoming.requestedModel ?? incoming.model);
  const requestedThinking =
    (useIncomingThinking ? incoming.requestedThinking : null) ??
    (usePreviousThinking ? previous.requestedThinking : null);
  const requestedThinkingSource = useIncomingThinking && incoming.requestedThinking
    ? incoming.requestedThinkingSource
    : usePreviousThinking ? previous.requestedThinkingSource : undefined;
  const thinking =
    (useIncomingThinking ? incoming.thinking : null) ??
    (usePreviousThinking ? previous.thinking : null);
  const thinkingSource = useIncomingThinking && incoming.thinking
    ? incoming.thinkingSource
    : usePreviousThinking ? previous.thinkingSource : undefined;
  return {
    ...previous,
    ...incoming,
    startedAt: incoming.startedAt ?? previous.startedAt,
    completedAt: incoming.completedAt ?? previous.completedAt,
    userText: incoming.userText || previous.userText,
    model: incoming.model ?? previous.model,
    requestedModel,
    requestedThinking,
    requestedThinkingSource,
    thinking,
    thinkingSource,
    usage: incoming.usage ?? previous.usage,
    toolCalls: mergeTerminalToolCalls(previous.toolCalls, incoming.toolCalls),
    assistantParts: mergeTerminalTextParts(
      previous.assistantParts,
      incoming.assistantParts,
    ),
    reasoningParts: mergeTerminalTextParts(
      previous.reasoningParts ?? [],
      incoming.reasoningParts ?? [],
    ),
    finalAssistantText:
      incoming.finalAssistantText || previous.finalAssistantText,
    inputRequests: [
      ...new Set([...previous.inputRequests, ...incoming.inputRequests]),
    ],
    errors: [...new Set([...previous.errors, ...incoming.errors])],
    state: incomingTerminal ? incoming.state : previous.state,
  };
}

export function mergeAuthoritativeResyncDetail(
  previous: SessionDetail,
  incoming: SessionDetail,
): SessionDetail {
  const previousTerminal = previous.turns.filter((turn) =>
    isTerminalTurnState(turn.state),
  );
  const previousById = new Map(previousTerminal.map((turn) => [turn.id, turn]));
  const incomingIds = new Set(incoming.turns.map((turn) => turn.id));
  let mergedTurns = incoming.turns.map((turn) => {
    const prior = previousById.get(turn.id);
    return prior ? mergeTerminalTurn(prior, turn) : turn;
  });
  if (incoming.historyHasMore) {
    for (const previousTurn of previousTerminal) {
      if (!incomingIds.has(previousTurn.id)) {
        mergedTurns.unshift(previousTurn);
      }
    }
    const seen = new Set<string>();
    for (let index = mergedTurns.length - 1; index >= 0; index -= 1) {
      if (seen.has(mergedTurns[index].id)) {
        mergedTurns.splice(index, 1);
      } else {
        seen.add(mergedTurns[index].id);
      }
    }
  }
  const previousLast = previous.turns[previous.turns.length - 1];
  if (
    previousLast &&
    isTerminalTurnState(previousLast.state) &&
    !incomingIds.has(previousLast.id) &&
    !mergedTurns.some((turn) => turn.id === previousLast.id)
  ) {
    mergedTurns.push(previousLast);
  }
  mergedTurns.sort((a, b) => a.turnNumber - b.turnNumber);
  if (incoming.historyHasMore) {
    mergedTurns = mergedTurns.map((turn, index) =>
      turn.turnNumber === index + 1
        ? turn
        : { ...turn, turnNumber: index + 1 },
    );
  }

  const latestSelection = [...mergedTurns]
    .reverse()
    .map(resolveTurnSelection)
    .find((selection) => selection.model);
  return reconcileSessionDetailTerminalStatus({
    ...incoming,
    turns: mergedTurns,
    totalTurns: Math.max(incoming.totalTurns, previous.totalTurns, mergedTurns.length),
    turnOffset: incoming.historyHasMore
      ? Math.min(incoming.turnOffset, previous.turnOffset)
      : incoming.turnOffset,
    historyHasMore: incoming.historyHasMore ?? previous.historyHasMore,
    historyLoadError:
      incoming.historyLoadError === undefined
        ? previous.historyLoadError
        : incoming.historyLoadError,
    model: latestSelection?.model ?? incoming.model ?? previous.model,
    thinking: latestSelection ? latestSelection.thinking : incoming.thinking ?? previous.thinking,
    thinkingSource: latestSelection
      ? latestSelection.thinkingSource
      : incoming.thinkingSource ?? previous.thinkingSource,
  });
}

function upsertInputNeeded(list: SessionDetail["inputNeeded"], item: SessionDetail["inputNeeded"][number]): void {
  const idx = list.findIndex((x) => {
    if (x.id === item.id) return true;
    if (item.kind === "chatInput" && x.kind === "chatInput" && item.requestId && x.requestId === item.requestId) {
      return true;
    }
    if (
      item.kind === "toolConfirmation" &&
      x.kind === "toolConfirmation" &&
      item.toolCallId &&
      x.toolCallId === item.toolCallId
    ) {
      return true;
    }
    if (
      item.kind === "toolAuthentication" &&
      x.kind === "toolAuthentication" &&
      item.toolCallId &&
      x.toolCallId === item.toolCallId
    ) {
      return true;
    }
    return false;
  });
  if (idx >= 0) {
    list[idx] = item;
  } else {
    list.push(item);
  }
}

function findOrCreateToolCall(turn: Turn, toolCallId: string, fallbackName: string): ToolCall {
  if (toolCallId) {
    const found = turn.toolCalls.find((tc) => tc.id === toolCallId);
    if (found) return found;
  }
  const created: ToolCall = {
    id: toolCallId,
    name: fallbackName || "tool",
    displayName: fallbackName || "tool",
    arg: "",
    status: "running",
    contributorKind: null,
    contributorClientId: null,
    errorMessage: null,
  };
  turn.toolCalls = [...turn.toolCalls, created];
  return created;
}

function applyStreamingToolCallMetadata(
  tc: ToolCall,
  opts: {
    toolInput?: unknown;
    commandLine?: unknown;
    invocationMessage?: unknown;
    intention?: unknown;
    pastTenseMessage?: unknown;
    preferStructured?: boolean;
  },
): void {
  const inv = extractStringOrMarkdown(opts.invocationMessage);
  const intention = typeof opts.intention === "string" ? opts.intention.trim() : "";
  const past = extractStringOrMarkdown(opts.pastTenseMessage);
  const hasToolInput =
    (typeof opts.toolInput === "string" && opts.toolInput.trim().length > 0) ||
    Boolean(opts.toolInput && typeof opts.toolInput === "object" && !Array.isArray(opts.toolInput));
  const cmdLine = typeof opts.commandLine === "string" ? opts.commandLine.trim() : "";
  const structuredInput: unknown = hasToolInput
    ? opts.toolInput
    : cmdLine
      ? { command: cmdLine }
      : null;
  const fallbackMsg = inv || intention || past || "";
  const preferStructured = Boolean(opts.preferStructured && structuredInput);

  const candidateArg = structuredInput
    ? summarizeToolArgs(structuredInput)
    : fallbackMsg
      ? summarizeToolArgs(fallbackMsg)
      : "";
  if (candidateArg && (!tc.arg || preferStructured)) {
    tc.arg = candidateArg;
  }

  const target = extractToolFileTarget(structuredInput, inv || past || intention || "");
  if (target.filePath && (!tc.filePath || preferStructured)) {
    tc.filePath = target.filePath;
  }
  if (typeof target.lineStart === "number" && (tc.lineStart == null || preferStructured)) {
    tc.lineStart = target.lineStart;
    if (typeof target.lineEnd === "number") {
      tc.lineEnd = target.lineEnd;
    } else if (preferStructured) {
      delete tc.lineEnd;
    }
  } else if (
    typeof target.lineEnd === "number" &&
    typeof tc.lineStart === "number" &&
    target.lineEnd >= tc.lineStart &&
    (tc.lineEnd == null || preferStructured)
  ) {
    tc.lineEnd = target.lineEnd;
  }

  const nextDetail = extractToolDetail(structuredInput, fallbackMsg);
  if (nextDetail && nextDetail !== tc.arg) {
    if (!tc.detail || preferStructured) {
      tc.detail = nextDetail;
    }
  } else if (preferStructured && tc.detail && nextDetail === tc.arg) {
    delete tc.detail;
  }
}

function reconcileDetailStatusFromSubchatsWhenPrimaryIdle(detail: SessionDetail): void {
  const lastTurn = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : undefined;
  const primaryRunning = lastTurn?.state === "running";
  const primaryHasInput = detail.inputNeeded.length > 0;
  if (primaryRunning || primaryHasInput) return;

  const subchats = inspectNonArchivedSubchatActivity(detail);
  const keepRunningForBg =
    (detail.backgroundWork?.length ?? 0) > 0 || subchats.hasRunningSubchat;
  if (subchats.hasInputSubchat) {
    setDetailStatus(detail, preservedStatusFlags(detail.status) | SessionStatus.InputNeeded);
  } else if (keepRunningForBg) {
    setDetailStatus(detail, preservedStatusFlags(detail.status) | SessionStatus.InProgress);
  } else if (
    lastTurn?.state === "complete" &&
    (detail.statusKey === "input" || detail.statusKey === "running")
  ) {
    setDetailStatus(detail, preservedStatusFlags(detail.status) | SessionStatus.Idle);
  }
}

export function applyPendingMessageChangeToDetail(
  current: SessionDetail,
  event: PendingMessageChangeEvent,
): { detail: SessionDetail; changed: boolean } {
  if (event.sessionUri !== current.resource) {
    return { detail: current, changed: false };
  }
  if (event.chatUri && current.chatUri && event.chatUri !== current.chatUri) {
    return { detail: current, changed: false };
  }
  const prevList = current.pendingMessages || [];
  if (event.action === "upsert") {
    const item = event.item;
    if (!item.id) return { detail: current, changed: false };
    const list: PendingMessage[] = [];
    const seenIds = new Set<string>();
    for (const existing of prevList) {
      if (!existing.id || seenIds.has(existing.id)) continue;
      seenIds.add(existing.id);
      list.push(existing);
    }
    const existingIdx = list.findIndex((x) => x.id === item.id);
    if (existingIdx >= 0) {
      const prevItem = list[existingIdx];
      if (
        prevItem.kind === item.kind &&
        prevItem.text === item.text &&
        (prevItem.model ?? null) === (item.model ?? null) &&
        (prevItem.thinking ?? null) === (item.thinking ?? null) &&
        list.length === prevList.length
      ) {
        return { detail: current, changed: false };
      }
      list[existingIdx] = item;
    } else if (item.kind === "steering") {
      list.unshift(item);
    } else {
      list.push(item);
    }
    return {
      detail: {
        ...current,
        pendingMessages: list,
        modifiedAt: new Date().toISOString(),
      },
      changed: true,
    };
  }

  const removeId = event.id.trim();
  const removeKind = event.kind ?? null;
  if (!removeId) return { detail: current, changed: false };
  const filtered = prevList.filter((x) => !(x.id === removeId && (!removeKind || x.kind === removeKind)));
  if (filtered.length === prevList.length) {
    return { detail: current, changed: false };
  }
  return {
    detail: {
      ...current,
      pendingMessages: filtered,
      modifiedAt: new Date().toISOString(),
    },
    changed: true,
  };
}

export function applyChatMutationChangeToDetail(
  current: SessionDetail,
  event: ChatMutationChangeEvent,
): { detail: SessionDetail; changed: boolean } {
  if (event.sessionUri !== current.resource) {
    return { detail: current, changed: false };
  }
  if (event.chatUri && current.chatUri && event.chatUri !== current.chatUri) {
    return { detail: current, changed: false };
  }
  if (event.kind === "refresh") {
    return { detail: current, changed: false };
  }
  if (event.kind === "turn-started") {
    if (current.turns.some((turn) => turn.id === event.turnId)) {
      return { detail: current, changed: false };
    }
    const { detail, outcome } = applyAhpActionToDetail(current, {
      channel: event.chatUri ?? current.chatUri ?? undefined,
      action: {
        type: ActionType.ChatTurnStarted,
        turnId: event.turnId,
        startedAt: new Date().toISOString(),
        message: {
          text: event.prompt,
          origin: { kind: "user" },
          ...(event.model
            ? {
                model: {
                  id: event.model,
                  ...(event.thinking
                    ? { config: { thinkingLevel: event.thinking } }
                    : {}),
                },
              }
            : {}),
        },
      },
    });
    return { detail, changed: outcome.changed };
  }
  if (event.kind === "tool-confirmed") {
    const hasMatchingInput = current.inputNeeded.some(
      (item) =>
        item.kind === "toolConfirmation" &&
        (item.toolCallId === event.toolCallId ||
          !event.toolCallId),
    );
    const targetTool = current.turns
      .find((turn) => turn.id === event.turnId)
      ?.toolCalls.find((tool) => tool.id === event.toolCallId);
    const alreadyApplied =
      !hasMatchingInput &&
      (!targetTool ||
        (event.isResultConfirmation
          ? targetTool.status !== "pending-confirmation"
          : targetTool.status !== "pending-confirmation" &&
            (event.approved
              ? targetTool.status !== "cancelled"
              : targetTool.status === "cancelled")));
    if (alreadyApplied) {
      return { detail: current, changed: false };
    }
    const { detail, outcome } = applyAhpActionToDetail(current, {
      channel: event.chatUri ?? current.chatUri ?? undefined,
      action: {
        type: event.isResultConfirmation
          ? ActionType.ChatToolCallResultConfirmed
          : ActionType.ChatToolCallConfirmed,
        turnId: event.turnId,
        toolCallId: event.toolCallId,
        approved: event.approved,
      },
    });
    return { detail, changed: outcome.changed };
  }
  if (
    !current.inputNeeded.some(
      (item) =>
        item.kind === "chatInput" &&
        item.requestId === event.inputRequestId,
    )
  ) {
    return { detail: current, changed: false };
  }
  const { detail, outcome } = applyAhpActionToDetail(current, {
    channel: event.chatUri ?? current.chatUri ?? undefined,
    action: {
      type: ActionType.ChatInputCompleted,
      requestId: event.inputRequestId,
    },
  });
  return { detail, changed: outcome.changed };
}

/**
 * Purely applies an AHP `action` envelope onto a structurally shared `SessionDetail`.
 * Preserves object identity for unchanged turns so memoized UI rows never flicker.
 */
export function applyAhpActionToDetail(
  current: SessionDetail,
  envelope: LiveAhpActionEnvelope,
): { detail: SessionDetail; outcome: ReducerOutcome } {
  const action = envelope.action;
  if (!action || typeof action.type !== "string") {
    return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
  }

  const channel = envelope.channel;
  const isSessionChannel = channel === current.resource;
  const isChatChannel = Boolean(current.chatUri && channel === current.chatUri);
  if (!isSessionChannel && !isChatChannel) {
    return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
  }

  // VS Code broadcasts rejected client actions with `rejectionReason` as normal
  // `action` notifications. Never apply a rejected action to local state; request
  // an authoritative resync instead so counts/queues never drift from the host.
  if (envelope.rejectionReason) {
    return { detail: current, outcome: { changed: false, immediate: false, needsResync: true } };
  }

  const next: SessionDetail = {
    ...current,
    chats: current.chats,
    inputNeeded: current.inputNeeded,
    pendingMessages: current.pendingMessages ? [...current.pendingMessages] : [],
    turns: current.turns,
  };

  const nowIso = new Date().toISOString();

  if (isSessionChannel) {
    switch (action.type) {
      case ActionType.SessionTitleChanged: {
        const title = typeof action.title === "string" ? action.title.trim() : "";
        if (title && title !== current.title) {
          next.title = title;
          next.modifiedAt = nowIso;
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
        }
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      case ActionType.SessionIsReadChanged: {
        if (typeof action.isRead !== "boolean") {
          return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
        }
        const baseBits = current.status === 0 && !action.isRead ? SessionStatus.Idle : current.status;
        const nextBits = action.isRead
          ? (baseBits | SessionStatus.IsRead)
          : (baseBits & ~SessionStatus.IsRead);
        if (nextBits === current.status && current.isRead === action.isRead) {
          return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
        }
        setDetailStatus(next, nextBits);
        next.isRead = action.isRead;
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
      }
      case ActionType.SessionIsArchivedChanged: {
        if (typeof action.isArchived !== "boolean") {
          return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
        }
        const nextBits = action.isArchived
          ? (current.status | SessionStatus.IsArchived)
          : (current.status & ~SessionStatus.IsArchived);
        if (nextBits === current.status && current.isArchived === action.isArchived) {
          return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
        }
        setDetailStatus(next, nextBits);
        next.isArchived = action.isArchived;
        if (action.isArchived) {
          next.isRead = true;
        }
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
      }
      case ActionType.SessionActivityChanged: {
        const nextActivity =
          typeof action.activity === "string" && action.activity.trim() ? action.activity.trim() : null;
        if (nextActivity === current.activity) {
          return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
        }
        next.activity = nextActivity;
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
      }
      case ActionType.SessionActiveClientSet: {
        // Support nested `{ client: { clientId, tools|toolsCount } }`, flat
        // `{ clientId, tools|toolsCount }`, full `{ activeClients: [...] }`, and
        // fail open with `needsResync: true` if the payload shape cannot be parsed
        // with certainty so server state never drifts from AHP.
        const clientRec = isRecord(action.client) ? action.client : null;
        const cid =
          typeof clientRec?.clientId === "string" && clientRec.clientId.trim()
            ? clientRec.clientId.trim()
            : typeof action.clientId === "string" && action.clientId.trim()
              ? action.clientId.trim()
              : "";
        if (!cid && Array.isArray(action.activeClients)) {
          const mappedClients = action.activeClients
            .map((entry) => {
              const rec = isRecord(entry) ? entry : null;
              const id = typeof rec?.clientId === "string" ? rec.clientId.trim() : "";
              const count = Array.isArray(rec?.tools)
                ? rec.tools.length
                : typeof rec?.toolsCount === "number" && Number.isFinite(rec.toolsCount)
                  ? rec.toolsCount
                  : 0;
              return id ? { clientId: id, toolsCount: count } : null;
            })
            .filter((entry): entry is { clientId: string; toolsCount: number } => Boolean(entry));
          const prevClients = current.activeClients ?? [];
          const sameList =
            prevClients.length === mappedClients.length &&
            prevClients.every(
              (p, idx) =>
                p.clientId === mappedClients[idx].clientId &&
                p.toolsCount === mappedClients[idx].toolsCount,
            );
          if (sameList) {
            return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
          }
          next.activeClients = mappedClients;
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
        }
        if (!cid) {
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
        }
        const rawTools = Array.isArray(clientRec?.tools)
          ? clientRec.tools
          : Array.isArray(action.tools)
            ? action.tools
            : null;
        const rawToolsCount =
          typeof clientRec?.toolsCount === "number" && Number.isFinite(clientRec.toolsCount)
            ? clientRec.toolsCount
            : typeof action.toolsCount === "number" && Number.isFinite(action.toolsCount)
              ? action.toolsCount
              : rawTools
                ? rawTools.length
                : null;
        const prevClients = Array.isArray(current.activeClients) ? current.activeClients : [];
        const existingIdx = prevClients.findIndex((c) => c.clientId === cid);
        const nextToolsCount =
          rawToolsCount !== null
            ? rawToolsCount
            : existingIdx >= 0
              ? prevClients[existingIdx].toolsCount
              : 0;
        if (
          existingIdx >= 0 &&
          prevClients[existingIdx].toolsCount === nextToolsCount &&
          rawToolsCount !== null
        ) {
          return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
        }
        const updatedClients = [...prevClients];
        const nextEntry = { clientId: cid, toolsCount: nextToolsCount };
        if (existingIdx >= 0) {
          updatedClients[existingIdx] = nextEntry;
        } else {
          updatedClients.push(nextEntry);
        }
        next.activeClients = updatedClients;
        return {
          detail: next,
          outcome: { changed: true, immediate: true, needsResync: rawToolsCount === null },
        };
      }
      case ActionType.SessionActiveClientRemoved: {
        const cid =
          typeof action.clientId === "string" && action.clientId.trim()
            ? action.clientId.trim()
            : isRecord(action.client) &&
                typeof action.client.clientId === "string" &&
                action.client.clientId.trim()
              ? action.client.clientId.trim()
              : "";
        if (!cid || !Array.isArray(current.activeClients)) {
          // Cannot verify local client membership -> fail open to authoritative resync.
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
        }
        const existed = current.activeClients.some((c) => c.clientId === cid);
        if (existed) {
          next.activeClients = current.activeClients.filter((c) => c.clientId !== cid);
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
        }
        const matchesStuckClient = current.health?.stuckClientId === cid;
        const matchesActiveClientTool = current.turns.some(
          (t) =>
            t.state === "running" &&
            t.toolCalls.some(
              (tc) =>
                tc.contributorClientId === cid &&
                (tc.status === "running" ||
                  tc.status === "streaming" ||
                  tc.status === "in-progress" ||
                  tc.status === "executing"),
            ),
        );
        if (matchesStuckClient || matchesActiveClientTool || current.statusKey === "running") {
          // Even if an earlier attach raced with subscription setup, NEVER swallow a
          // client removal while running or holding a stuck/active client tool.
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
        }
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      case ActionType.SessionInputNeededSet: {
        const req = asInputNeededRecord(action.request);
        if (req && req.kind !== "toolClientExecution") {
          const item = describeInputNeeded(req, next.chatUri);
          const nextInputNeeded = [...current.inputNeeded];
          upsertInputNeeded(nextInputNeeded, item);
          const nextStatusBits = preservedStatusFlags(next.status) | SessionStatus.InputNeeded;
          if (
            nextStatusBits === current.status &&
            nextInputNeeded.length === current.inputNeeded.length &&
            JSON.stringify(nextInputNeeded) === JSON.stringify(current.inputNeeded)
          ) {
            return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
          }
          next.inputNeeded = nextInputNeeded;
          setDetailStatus(next, nextStatusBits);
          next.modifiedAt = nowIso;
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
        }
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      case ActionType.SessionInputNeededRemoved: {
        const removedId = typeof action.id === "string" ? action.id : null;
        next.inputNeeded = removedId
          ? current.inputNeeded.filter((x) => x.id !== removedId)
          : [];
        if (next.inputNeeded.length === 0) {
          clearLastTurnInputRequests(next);
          if (next.statusKey === "input") {
            setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InProgress);
          }
        }
        next.modifiedAt = nowIso;
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
      }
      case ActionType.SessionChatAdded:
      case ActionType.SessionChatUpdated: {
        const sum = asChatSummary(action.summary);
        if (sum) {
          const mapped = mapChatSummary(sum, next.defaultChat ?? null);
          const idx = current.chats.findIndex((c) => c.resource === mapped.resource);
          if (idx >= 0) {
            const prevChat = current.chats[idx];
            if (
              prevChat.title === mapped.title &&
              prevChat.status === mapped.status &&
              prevChat.statusKey === mapped.statusKey &&
              Boolean(prevChat.isArchived) === Boolean(mapped.isArchived) &&
              prevChat.modifiedAt === mapped.modifiedAt &&
              Boolean(prevChat.isDefault) === Boolean(mapped.isDefault) &&
              (prevChat.interactivity ?? null) === (mapped.interactivity ?? null) &&
              (prevChat.originKind ?? null) === (mapped.originKind ?? null) &&
              (prevChat.parentChat ?? null) === (mapped.parentChat ?? null) &&
              (prevChat.toolCallId ?? null) === (mapped.toolCallId ?? null)
            ) {
              return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
            }
          }
          next.chats = [...current.chats];
          if (idx >= 0) next.chats[idx] = mapped;
          else next.chats.push(mapped);
          reconcileDetailStatusFromSubchatsWhenPrimaryIdle(next);
          next.modifiedAt = nowIso;
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
        }
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      case ActionType.SessionChatRemoved: {
        const removedUri =
          typeof action.chat === "string"
            ? action.chat
            : typeof action.resource === "string"
              ? action.resource
              : typeof action.chatUri === "string"
                ? action.chatUri
                : "";
        if (!removedUri) {
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
        }
        if (!current.chats.some((c) => c.resource === removedUri)) {
          return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
        }
        next.chats = current.chats.filter((c) => c.resource !== removedUri);
        reconcileDetailStatusFromSubchatsWhenPrimaryIdle(next);
        next.modifiedAt = nowIso;
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
      }
      case ActionType.SessionReady: {
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
      }
      default:
        if (
          action.type.startsWith("session/backgroundWork") ||
          action.type.startsWith("session/activeClient")
        ) {
          next.modifiedAt = nowIso;
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
        }
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
    }
  }

  // Chat channel actions
  const turnId = typeof action.turnId === "string" ? action.turnId : undefined;
  switch (action.type) {
    case ActionType.ChatPendingMessageSet: {
      const id = typeof action.id === "string" ? action.id.trim() : "";
      const kind: "steering" | "queued" | null =
        action.kind === "steering"
          ? "steering"
          : action.kind === "queued" || action.kind === undefined
            ? "queued"
            : null;
      const msg = isRecord(action.message) ? action.message : null;
      if (!id || !kind || !msg) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const modelObj = isRecord(msg.model) ? msg.model : null;
      const cfgObj = modelObj && isRecord(modelObj.config) ? modelObj.config : null;
      const rawPendingThinking =
        (typeof cfgObj?.thinkingLevel === "string" && cfgObj.thinkingLevel.trim()) ||
        (typeof cfgObj?.reasoningEffort === "string" && cfgObj.reasoningEffort.trim()) ||
        (typeof cfgObj?.tier === "string" && cfgObj.tier.trim()) ||
        (typeof cfgObj?.autoTier === "string" && cfgObj.autoTier.trim()) ||
        null;
      const item: PendingMessage = {
        id,
        kind,
        text: typeof msg.text === "string" ? msg.text : "",
        model: typeof modelObj?.id === "string" ? modelObj.id : null,
        thinking: rawPendingThinking ? rawPendingThinking.trim().toLowerCase() : null,
      };
      // Deduplicate existing entries strictly by stable `id` (never by text),
      // matching VS Code AHP 1.2's ID-keyed upsert across both steering & queued items.
      const list: PendingMessage[] = [];
      const seenIds = new Set<string>();
      for (const existing of current.pendingMessages || []) {
        if (!existing.id || seenIds.has(existing.id)) continue;
        seenIds.add(existing.id);
        list.push(existing);
      }
      const existingIdx = list.findIndex((x) => x.id === id);
      if (existingIdx >= 0) {
        const prevItem = list[existingIdx];
        if (
          prevItem.kind === item.kind &&
          prevItem.text === item.text &&
          (prevItem.model ?? null) === (item.model ?? null) &&
          (prevItem.thinking ?? null) === (item.thinking ?? null) &&
          list.length === (current.pendingMessages || []).length
        ) {
          return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
        }
        list[existingIdx] = item;
      } else if (kind === "steering") {
        list.unshift(item);
      } else {
        list.push(item);
      }
      next.pendingMessages = list;
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatPendingMessageRemoved: {
      const id = typeof action.id === "string" ? action.id.trim() : "";
      const kind = action.kind === "steering" || action.kind === "queued" ? action.kind : null;
      const prevList = current.pendingMessages || [];
      const list = prevList.filter((x) => {
        if (id) {
          // Match VS Code AHP 1.2 reducer: remove only when id matches AND kind matches (if supplied).
          if (x.id === id && (!kind || x.kind === kind)) return false;
          return true;
        }
        if (kind && x.kind === kind) return false;
        return true;
      });
      if (list.length === prevList.length) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      next.pendingMessages = list;
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatQueuedMessagesReordered: {
      const order = Array.isArray(action.order) ? action.order.filter((x): x is string => typeof x === "string") : [];
      if (order.length === 0) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const steering = (current.pendingMessages || []).filter((x) => x.kind === "steering");
      const queuedMap = new Map(
        (current.pendingMessages || []).filter((x) => x.kind === "queued").map((x) => [x.id, x]),
      );
      const reordered: PendingMessage[] = [];
      for (const id of order) {
        const item = queuedMap.get(id);
        if (item) {
          reordered.push(item);
          queuedMap.delete(id);
        }
      }
      for (const rest of queuedMap.values()) reordered.push(rest);
      next.pendingMessages = [...steering, ...reordered];
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatTurnStarted: {
      const message = action.message as { text?: string; model?: { id?: string; config?: Record<string, unknown> } } | undefined;
      const modelId = message?.model?.id || next.model;
      const queuedMessageId = typeof action.queuedMessageId === "string" ? action.queuedMessageId : null;
      if (queuedMessageId && turnId) {
        promoteSentPendingSelection({
          sessionUri: current.resource,
          chatUri: channel ?? current.chatUri,
          turnId,
          pendingId: queuedMessageId,
        });
      }
      const startedAt = typeof action.startedAt === "string" ? action.startedAt : nowIso;
      const normalized = normalizeAhpTurn({
        id: turnId,
        startedAt,
        message,
      }, { active: true });
      normalized.model = normalized.model || modelId;
      const selectedTurn = applySentTurnSelectionProvenance(
        current.resource,
        normalized,
        channel ?? current.chatUri,
      );
      const selection = resolveTurnSelection(selectedTurn);
      if (selection.model) next.model = selection.model;
      next.thinking = selection.thinking;
      next.thinkingSource = selection.thinkingSource;
      if (queuedMessageId && next.pendingMessages && next.pendingMessages.length > 0) {
        next.pendingMessages = next.pendingMessages.filter((x) => x.id !== queuedMessageId);
      }
      const existing = turnId ? current.turns.find((t) => t.id === turnId) : undefined;
      if (!existing) {
        const nextTurnNumber = Math.max(next.totalTurns, next.turnOffset + current.turns.length) + 1;
        next.totalTurns = nextTurnNumber;
        next.turns = [
          ...current.turns,
          {
            id: turnId || `live-${Date.now()}`,
            turnNumber: nextTurnNumber,
            startedAt,
            userText: String(message?.text || "").replace(/\r\n/g, "\n"),
            model: modelId,
            requestedModel: selectedTurn.requestedModel,
            requestedThinking: selectedTurn.requestedThinking,
            requestedThinkingSource: selectedTurn.requestedThinkingSource,
            thinking: selectedTurn.thinking,
            thinkingSource: selectedTurn.thinkingSource,
            usage: null,
            toolCalls: [],
            assistantParts: [],
            finalAssistantText: "",
            inputRequests: [],
            errors: [],
            state: "running",
          },
        ];
      } else if (
        (selectedTurn.requestedModel && existing.requestedModel !== selectedTurn.requestedModel) ||
        (selectedTurn.requestedThinking && existing.requestedThinking !== selectedTurn.requestedThinking)
      ) {
        next.turns = current.turns.map((turn) => {
          if (turn.id !== existing.id) return turn;
          const sameModel = !turn.requestedModel || !selectedTurn.requestedModel ||
            turn.requestedModel.toLowerCase() === selectedTurn.requestedModel.toLowerCase();
          return {
            ...turn,
            requestedModel: selectedTurn.requestedModel ?? turn.requestedModel,
            requestedThinking: selectedTurn.requestedThinking ?? (sameModel ? turn.requestedThinking : null),
            requestedThinkingSource: selectedTurn.requestedThinkingSource ?? (sameModel ? turn.requestedThinkingSource : undefined),
            thinking: sameModel ? turn.thinking ?? selectedTurn.thinking : selectedTurn.thinking,
            thinkingSource: sameModel ? turn.thinkingSource ?? selectedTurn.thinkingSource : selectedTurn.thinkingSource,
          };
        });
      }
      next.activity = "正在思考…";
      setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InProgress, channel);
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatDelta: {
      const content = typeof action.content === "string" ? action.content : "";
      if (!content) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const turn = cloneMutableRunningTurn(next, turnId, { cloneToolCalls: false });
      if (turn.assistantParts.length === 0) {
        turn.assistantParts.push(content);
      } else {
        turn.assistantParts[turn.assistantParts.length - 1] += content;
      }
      recomputeAssistantFinal(turn);
      if (next.statusKey !== "running" && next.statusKey !== "input") {
        setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InProgress);
      }
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: false, needsResync: false } };
    }

    case ActionType.ChatReasoning: {
      // DeepSeek and some other models surface thinking/reasoning content
      // through dedicated chat/reasoning actions separate from chat/delta.
      const content = typeof action.content === "string" ? action.content : "";
      if (!content) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const turn = cloneMutableRunningTurn(next, turnId, { cloneToolCalls: false });
      const rp = turn.reasoningParts || [];
      if (rp.length === 0) {
        rp.push(content);
      } else {
        rp[rp.length - 1] += content;
      }
      turn.reasoningParts = rp;
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: false, needsResync: false } };
    }

    case ActionType.ChatResponsePart: {
      const part = action.part as { kind?: string; content?: string } | undefined;
      // "reasoning" parts from the response stream are also captured separately
      // so they never appear mixed into the visible content.
      if (part?.kind === "reasoning" && typeof part.content === "string" && part.content.trim()) {
        const turn = cloneMutableRunningTurn(next, turnId);
        const rp = turn.reasoningParts || [];
        rp.push(part.content);
        turn.reasoningParts = rp;
        next.modifiedAt = nowIso;
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
      }
      if (part?.kind === "markdown" && typeof part.content === "string" && part.content.trim()) {
        const turn = cloneMutableRunningTurn(next, turnId);
        turn.assistantParts.push(part.content);
        recomputeAssistantFinal(turn);
        next.modifiedAt = nowIso;
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
      }
      return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
    }

    case ActionType.ChatUsage: {
      const parsedUsage = extractTurnUsage(action.usage);
      if (!parsedUsage) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const turn = cloneMutableRunningTurn(next, turnId);
      turn.usage = {
        ...parsedUsage,
        ...(!parsedUsage.models && turn.usage?.models ? { models: turn.usage.models } : {}),
      };
      if (parsedUsage.model) {
        turn.model = parsedUsage.model;
        if (next.turns[next.turns.length - 1]?.id === turn.id) {
          const selection = resolveTurnSelection(turn);
          next.model = selection.model;
          next.thinking = selection.thinking;
          next.thinkingSource = selection.thinkingSource;
        }
      }
      next.sessionUsage = computeSessionUsage(next.turns);
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: false, needsResync: false } };
    }

    case ActionType.ChatToolCallDelta: {
      const id = typeof action.toolCallId === "string" ? action.toolCallId : "";
      if (!id) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const targetTurn =
        (turnId ? current.turns.find((t) => t.id === turnId) : undefined) ??
        (current.turns.length > 0 && current.turns[current.turns.length - 1].state === "running"
          ? current.turns[current.turns.length - 1]
          : undefined);
      const existingTc = targetTurn?.toolCalls.find((x) => x.id === id);
      if (!existingTc || existingTc.status === "streaming") {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const turn = cloneMutableRunningTurn(next, turnId);
      const tc = turn.toolCalls.find((x) => x.id === id);
      if (tc) {
        tc.status = "streaming";
      }
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: false, needsResync: false } };
    }

    case ActionType.ChatToolCallStart: {
      const turn = cloneMutableRunningTurn(next, turnId);
      const id = typeof action.toolCallId === "string" ? action.toolCallId : "";
      const name = String(action.toolName || action.displayName || "tool");
      const tc = findOrCreateToolCall(turn, id, name);
      tc.displayName = String(action.displayName || name);
      tc.status = "running";
      const contrib = isRecord(action.contributor) ? action.contributor : null;
      if (contrib) {
        tc.contributorKind = typeof contrib.kind === "string" ? contrib.kind : tc.contributorKind ?? null;
        tc.contributorClientId = typeof contrib.clientId === "string" ? contrib.clientId : tc.contributorClientId ?? null;
      }
      applyStreamingToolCallMetadata(tc, {
        toolInput: action.toolInput,
        commandLine: action.commandLine,
        invocationMessage: action.invocationMessage,
        intention: action.intention,
        preferStructured: false,
      });
      // Start a fresh assistant text part after a tool call so CLI `finalAssistantText` separates cleanly
      if (turn.assistantParts.length > 0 && turn.assistantParts[turn.assistantParts.length - 1] !== "") {
        turn.assistantParts.push("");
      }
      next.activity = `调用工具：${tc.displayName}`;
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatToolCallReady: {
      const turn = cloneMutableRunningTurn(next, turnId);
      const id = typeof action.toolCallId === "string" ? action.toolCallId : "";
      const name = String(action.toolName || action.displayName || "tool");
      const tc = findOrCreateToolCall(turn, id, name);
      if (typeof action.displayName === "string" && action.displayName.trim()) {
        tc.displayName = action.displayName.trim();
      }
      const contrib = isRecord(action.contributor) ? action.contributor : null;
      if (contrib) {
        tc.contributorKind = typeof contrib.kind === "string" ? contrib.kind : tc.contributorKind ?? null;
        tc.contributorClientId = typeof contrib.clientId === "string" ? contrib.clientId : tc.contributorClientId ?? null;
      }
      const inv = extractStringOrMarkdown(action.invocationMessage);
      const dedicatedLaunch =
        isDedicatedAgyLaunchToolName(tc.name) || isDedicatedAgyLaunchToolName(tc.displayName);
      const agyCapable =
        dedicatedLaunch || isAgyCapableToolName(tc.name) || isAgyCapableToolName(tc.displayName);
      if (agyCapable) {
        const hasToolInput =
          (typeof action.toolInput === "string" && action.toolInput.trim().length > 0) ||
          Boolean(action.toolInput && typeof action.toolInput === "object");
        const hasCommandLine =
          typeof action.commandLine === "string" && action.commandLine.trim().length > 0;
        const hasUntruncatedInput = hasToolInput || hasCommandLine;
        const isShellLaunch =
          !dedicatedLaunch &&
          (isAgyLaunchCommand(action.toolInput) ||
            isAgyLaunchCommand(action.commandLine) ||
            (!hasUntruncatedInput && isAgyLaunchCommand(inv)));
        if (dedicatedLaunch) {
          recordConfirmedAgyLaunchToolCall(next.resource, turn.id, tc.id, {
            dedicated: true,
            hasUntruncatedInput,
          });
          appendTurnAgyRunIds(turn, action.toolInput);
          appendTurnAgyRunIds(turn, action.commandLine);
          if (!hasUntruncatedInput) {
            appendTurnAgyRunIds(turn, inv);
          }
        } else if (isShellLaunch) {
          recordConfirmedAgyLaunchToolCall(next.resource, turn.id, tc.id, {
            dedicated: false,
            hasUntruncatedInput,
          });
          appendTurnAgyRunIds(turn, action.toolInput, true);
          appendTurnAgyRunIds(turn, action.commandLine, true);
          if (!hasUntruncatedInput && inv) {
            appendTurnAgyRunIdList(turn, extractExplicitLaunchAgyRunIdsFromText(inv));
          }
        }
      }
      applyStreamingToolCallMetadata(tc, {
        toolInput: action.toolInput,
        commandLine: action.commandLine,
        invocationMessage: action.invocationMessage,
        preferStructured: true,
      });
      if (!action.confirmed) {
        tc.status = "pending-confirmation";
        const item = describeInputNeeded(
          {
            id: `toolConfirmation:${next.chatUri || ""}:${turn.id}:${id || tc.name}`,
            kind: "toolConfirmation",
            chat: next.chatUri,
            turnId: turn.id,
            toolCall: {
              toolCallId: id || tc.id,
              toolName: tc.name,
              displayName: tc.displayName,
              status: "pending-confirmation",
              confirmationTitle: action.confirmationTitle,
              confirmationMessage: action.confirmationMessage,
              invocationMessage: action.invocationMessage,
              disclaimer: action.disclaimer,
              riskAssessment: action.riskAssessment,
              commandLine: action.commandLine,
              toolInput: action.toolInput,
              options: Array.isArray(action.options) ? action.options : undefined,
            },
          },
          next.chatUri,
        );
        if (!turn.inputRequests.includes(item.label)) turn.inputRequests.push(item.label);
        next.inputNeeded = [...current.inputNeeded];
        upsertInputNeeded(next.inputNeeded, item);
        setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InputNeeded);
        next.activity = item.label;
      } else {
        tc.status = "running";
      }
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatToolCallConfirmed:
    case ActionType.ChatToolCallResultConfirmed: {
      const turn = cloneMutableRunningTurn(next, turnId);
      const id = typeof action.toolCallId === "string" ? action.toolCallId : "";
      const isResult = action.type === ActionType.ChatToolCallResultConfirmed;
      if (id) {
        const tc = turn.toolCalls.find((x) => x.id === id);
        if (tc) {
          tc.status = action.approved === false ? "cancelled" : isResult ? "completed" : "running";
        }
        next.inputNeeded = current.inputNeeded.filter((x) => x.toolCallId !== id);
      } else {
        next.inputNeeded = current.inputNeeded.filter((x) => x.kind !== "toolConfirmation");
      }
      if (next.inputNeeded.length === 0) {
        turn.inputRequests = [];
        setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InProgress);
        next.activity = null;
      }
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatToolCallComplete: {
      const turn = cloneMutableRunningTurn(next, turnId);
      const id = typeof action.toolCallId === "string" ? action.toolCallId : "";
      const result = action.result as { success?: boolean; pastTenseMessage?: unknown; content?: unknown; error?: { message?: string } } | undefined;
      const tc = id ? turn.toolCalls.find((x) => x.id === id) : turn.toolCalls[turn.toolCalls.length - 1];
      if (tc && (isAgyCapableToolName(tc.name) || isAgyCapableToolName(tc.displayName))) {
        const key = tc.id ? `${next.resource}:${turn.id}:${tc.id}` : "";
        const recorded = key ? confirmedAgyLaunchToolCalls.get(key) : undefined;
        if (key && recorded) confirmedAgyLaunchToolCalls.delete(key);
        const dedicatedLaunch =
          Boolean(recorded?.dedicated) ||
          isDedicatedAgyLaunchToolName(tc.name) ||
          isDedicatedAgyLaunchToolName(tc.displayName);
        const confirmedLaunch =
          dedicatedLaunch || Boolean(recorded) || isAgyLaunchCommand(tc.arg);
        if (confirmedLaunch) {
          appendTurnAgyRunIds(turn, result?.content);
          if (dedicatedLaunch && !recorded?.hasUntruncatedInput) {
            appendTurnAgyRunIds(turn, extractStringOrMarkdown(result?.pastTenseMessage));
          }
        }
      }
      if (action.requiresResultConfirmation === true) {
        if (tc) {
          tc.status = "pending-result-confirmation";
          applyStreamingToolCallMetadata(tc, {
            pastTenseMessage: result?.pastTenseMessage,
            preferStructured: false,
          });
        }
        const item = describeInputNeeded(
          {
            id: `toolConfirmation:${next.chatUri || ""}:${turn.id}:${id || tc?.name || "tool"}`,
            kind: "toolConfirmation",
            chat: next.chatUri,
            turnId: turn.id,
            toolCall: {
              toolCallId: id || tc?.id || "",
              toolName: tc?.name || "tool",
              displayName: tc?.displayName || tc?.name || "工具",
              status: "pending-result-confirmation",
              invocationMessage: result?.pastTenseMessage,
            },
          },
          next.chatUri,
        );
        next.inputNeeded = [...current.inputNeeded];
        upsertInputNeeded(next.inputNeeded, item);
        setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InputNeeded);
        next.activity = item.label;
      } else if (tc) {
        tc.status = result?.success === false ? "error" : "completed";
        if (result?.error?.message) {
          tc.errorMessage = String(result.error.message);
        }
        applyStreamingToolCallMetadata(tc, {
          pastTenseMessage: result?.pastTenseMessage,
          preferStructured: false,
        });
      }
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatToolCallAuthRequired: {
      const turn = cloneMutableRunningTurn(next, turnId);
      const id = typeof action.toolCallId === "string" ? action.toolCallId : "";
      const tc = id ? turn.toolCalls.find((x) => x.id === id) : undefined;
      const item = describeInputNeeded(
        {
          id: `toolAuthentication:${next.chatUri || ""}:${turn.id}:${id || "mcp"}`,
          kind: "toolAuthentication",
          chat: next.chatUri,
          turnId: turn.id,
          toolCall: tc
            ? { toolCallId: tc.id, toolName: tc.name, displayName: tc.displayName }
            : id
              ? { toolCallId: id }
              : undefined,
        },
        next.chatUri,
      );
      if (!turn.inputRequests.includes(item.label)) turn.inputRequests.push(item.label);
      next.inputNeeded = [...current.inputNeeded];
      upsertInputNeeded(next.inputNeeded, item);
      setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InputNeeded);
      next.activity = item.label;
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatToolCallAuthResolved: {
      const id = typeof action.toolCallId === "string" ? action.toolCallId : "";
      next.inputNeeded = id
        ? current.inputNeeded.filter((x) => !(x.kind === "toolAuthentication" && x.toolCallId === id))
        : current.inputNeeded.filter((x) => x.kind !== "toolAuthentication");
      if (next.inputNeeded.length === 0 && next.statusKey === "input") {
        setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InProgress);
      }
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
    }

    case ActionType.ChatInputRequested: {
      const turn = cloneMutableRunningTurn(next, turnId);
      const req = isRecord(action.request) ? action.request : {};
      const item = describeInputNeeded(
        {
          id: `chatInput:${next.chatUri || ""}:${typeof req.id === "string" ? req.id : Date.now()}`,
          kind: "chatInput",
          chat: next.chatUri,
          request: req as InputNeededRecord["request"],
        },
        next.chatUri,
      );
      if (!turn.inputRequests.includes(item.label)) turn.inputRequests.push(item.label);
      next.inputNeeded = [...current.inputNeeded];
      upsertInputNeeded(next.inputNeeded, item);
      setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InputNeeded);
      next.activity = item.label;
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatInputCompleted: {
      const reqId = typeof action.requestId === "string" ? action.requestId : null;
      next.inputNeeded = reqId
        ? current.inputNeeded.filter((x) => !(x.kind === "chatInput" && x.requestId === reqId))
        : current.inputNeeded.filter((x) => x.kind !== "chatInput");
      if (next.inputNeeded.length === 0) {
        clearLastTurnInputRequests(next);
        setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InProgress);
        next.activity = null;
      }
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
    }

    case ActionType.ChatActivityChanged: {
      const nextActivity =
        typeof action.activity === "string" && action.activity.trim() ? action.activity.trim() : null;
      if (nextActivity === current.activity) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      next.activity = nextActivity;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatIsReadChanged: {
      if (typeof action.isRead !== "boolean") {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const nextChats = current.chats.map((c) => {
        if (c.resource !== channel) return c;
        const nextBits = action.isRead
          ? (c.status | SessionStatus.IsRead)
          : (c.status & ~SessionStatus.IsRead);
        return { ...c, status: nextBits, isRead: Boolean(action.isRead) };
      });
      next.chats = nextChats;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatTurnComplete: {
      const turn = cloneMutableRunningTurn(next, turnId);
      turn.state = "complete";
      recomputeAssistantFinal(turn);
      next.inputNeeded = [];
      next.activity = null;
      const subchats = inspectNonArchivedSubchatActivity(next);
      const keepRunningForBg =
        (next.backgroundWork?.length ?? 0) > 0 || subchats.hasRunningSubchat;
      const keepInputForSubchat = subchats.hasInputSubchat;
      setDetailStatus(
        next,
        preservedStatusFlags(next.status) |
          (keepInputForSubchat
            ? SessionStatus.InputNeeded
            : keepRunningForBg
              ? SessionStatus.InProgress
              : SessionStatus.Idle),
      );
      if (channel && next.chats.length > 0) {
        const idx = next.chats.findIndex((c) => c.resource === channel);
        if (idx >= 0) {
          const prev = next.chats[idx];
          const primaryChatBits =
            ((prev.status ?? 0) & (SessionStatus.IsRead | SessionStatus.IsArchived)) |
            ((next.backgroundWork?.length ?? 0) > 0 ? SessionStatus.InProgress : SessionStatus.Idle);
          const primaryChatSt = classifyStatus(primaryChatBits);
          if (prev.status !== primaryChatBits || prev.statusKey !== primaryChatSt.key) {
            const cloned = next.chats.slice();
            cloned[idx] = {
              ...prev,
              status: primaryChatBits,
              statusKey: primaryChatSt.key,
              statusLabel: primaryChatSt.word,
            };
            next.chats = cloned;
          }
        }
      }
      next.modifiedAt = nowIso;
      if (!next.chatUri || !next.defaultChat || next.chatUri === next.defaultChat) {
        next.sessionModifiedAt = nowIso;
      }
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
    }

    case ActionType.ChatTurnCancelled: {
      const turn = cloneMutableRunningTurn(next, turnId);
      turn.state = "cancelled";
      recomputeAssistantFinal(turn);
      next.inputNeeded = [];
      next.activity = null;
      setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.Idle, channel);
      next.modifiedAt = nowIso;
      if (!next.chatUri || !next.defaultChat || next.chatUri === next.defaultChat) {
        next.sessionModifiedAt = nowIso;
      }
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
    }

    case ActionType.ChatError: {
      const turn = cloneMutableRunningTurn(next, turnId);
      const part = action.part as { error?: { message?: string; errorType?: string } } | undefined;
      const msg = part?.error?.message || part?.error?.errorType || "对话执行出错";
      if (!turn.errors.includes(msg)) turn.errors.push(msg);
      turn.state = "error";
      turn.inputRequests = [];
      next.inputNeeded = [];
      next.activity = null;
      setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.Error, channel);
      next.modifiedAt = nowIso;
      if (!next.chatUri || !next.defaultChat || next.chatUri === next.defaultChat) {
        next.sessionModifiedAt = nowIso;
      }
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
    }

    default:
      if (action.type.startsWith("chat/backgroundWork")) {
        const lowerType = action.type.toLowerCase();
        const itemRec = isRecord(action.item)
          ? action.item
          : isRecord(action.work)
            ? action.work
            : action;
        const rawId =
          typeof itemRec.id === "string" && itemRec.id.trim()
            ? itemRec.id.trim()
            : typeof action.id === "string" && action.id.trim()
              ? action.id.trim()
              : "";
        const prevBg = current.backgroundWork ?? [];
        if (lowerType.endsWith("removed") || lowerType.endsWith("completed")) {
          if (rawId) {
            const filtered = prevBg.filter((bw) => bw.id !== rawId);
            next.backgroundWork = filtered.length > 0 ? filtered : undefined;
          }
        } else {
          const metaRec = isRecord(itemRec._meta) ? itemRec._meta : null;
          const id = rawId || `live-bg-${prevBg.length + 1}`;
          const kind =
            typeof itemRec.kind === "string" && itemRec.kind.trim()
              ? itemRec.kind.trim()
              : "background";
          const label =
            typeof itemRec.label === "string" && itemRec.label.trim()
              ? itemRec.label.trim().slice(0, 200)
              : null;
          const command =
            typeof itemRec.command === "string" && itemRec.command.trim()
              ? itemRec.command.trim().slice(0, 2000)
              : null;
          const startedAt =
            typeof itemRec.startedAt === "string" && itemRec.startedAt.trim()
              ? itemRec.startedAt.trim()
              : nowIso;
          const shellId =
            typeof metaRec?.["vscode.copilot.shellId"] === "string" &&
            metaRec["vscode.copilot.shellId"].trim()
              ? metaRec["vscode.copilot.shellId"].trim()
              : null;
          const attachment =
            typeof metaRec?.["vscode.copilot.shellAttachment"] === "string" &&
            metaRec["vscode.copilot.shellAttachment"].trim()
              ? metaRec["vscode.copilot.shellAttachment"].trim()
              : null;
          const nextBg = [...prevBg];
          const existingIdx = nextBg.findIndex((bw) => bw.id === id);
          const bgItem = {
            id,
            kind,
            label,
            command,
            startedAt,
            shellId,
            attachment,
          };
          if (existingIdx >= 0) {
            nextBg[existingIdx] = bgItem;
          } else {
            nextBg.push(bgItem);
          }
          next.backgroundWork = nextBg;
        }
        next.modifiedAt = nowIso;
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
      }
      return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
  }
}

const MAX_LIST_HEALTH_PROBES = 6;
const LIST_HEALTH_CACHE_FRESH_MS = 20_000;

/**
 * Probes active turns for quiet running sessions in the list view so long-running
 * server tools (`powershell`, `read_powershell`, background tasks, subagents) are
 * classified as neutral `tool_running` / `tool_long_running` instead of false yellow
 * "可能卡住" badges, while stuck client tools are caught accurately.
 */
async function enrichRunningSessionsHealthOnClient(
  client: AhpClient,
  sessions: SessionSummary[],
  agyRuns: AgyRunStatus[],
  opts?: {
    stallThresholdMs?: number;
    clientToolStallMs?: number;
    nowMs?: number;
    forceProbeChatUris?: ReadonlySet<string>;
  },
): Promise<SessionSummary[]> {
  const nowMs = opts?.nowMs ?? Date.now();
  const minProbeIdleMs = Math.min(
    opts?.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
    opts?.clientToolStallMs ?? DEFAULT_CLIENT_TOOL_STALL_MS,
  );
  const hasLiveAgy = agyRuns.some((r) => r.alive);
  const candidates: Array<{ idx: number; session: SessionSummary; chatUri: string }> = [];
  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i];
    if (s.statusKey !== "running") continue;
    const forcedChatUri =
      (s.defaultChat && opts?.forceProbeChatUris?.has(s.defaultChat)
        ? s.defaultChat
        : null) ||
      s.chats.find((chat) => opts?.forceProbeChatUris?.has(chat.resource))?.resource ||
      null;
    const chatUri =
      forcedChatUri ||
      s.defaultChat ||
      s.chats.find((c) => c.isDefault)?.resource ||
      s.chats[0]?.resource ||
      null;
    if (!chatUri) continue;
    const cacheAge = getCachedSessionHealthAgeMs(s.resource, nowMs);
    if (
      !forcedChatUri &&
      s.health?.state === "delegated_running" &&
      s.health?.agyRun?.matchConfidence === "exact" &&
      cacheAge !== null &&
      cacheAge < LIST_HEALTH_CACHE_FRESH_MS
    ) {
      continue;
    }
    const modMs = Date.parse(s.modifiedAt || "");
    const idleMs = Number.isFinite(modMs) ? Math.max(0, nowMs - modMs) : 0;
    const hasWeakAgy = Boolean(s.health?.agyRun && s.health.agyRun.matchConfidence !== "exact");
    const needsProbe =
      Boolean(forcedChatUri) ||
      s.health?.state === "stalled" ||
      (s.health?.state === "background_waiting" && (cacheAge === null || cacheAge >= LIST_HEALTH_CACHE_FRESH_MS)) ||
      (hasWeakAgy && (cacheAge === null || cacheAge >= LIST_HEALTH_CACHE_FRESH_MS)) ||
      (hasLiveAgy && s.health?.agyRun?.matchConfidence !== "exact" && (cacheAge === null || cacheAge >= LIST_HEALTH_CACHE_FRESH_MS)) ||
      (idleMs >= minProbeIdleMs && (cacheAge === null || cacheAge >= LIST_HEALTH_CACHE_FRESH_MS));
    if (!needsProbe) continue;
    candidates.push({ idx: i, session: s, chatUri });
    if (candidates.length >= MAX_LIST_HEALTH_PROBES) break;
  }

  if (candidates.length === 0) return reconcileListWeakAgyMatches(sessions, agyRuns, nowMs);
  const enriched = [...sessions];

  const probedSnapshots = await Promise.all(
    candidates.map(async (cand) => {
      if (client.closed) return { cand, chatState: null };
      try {
        const chatSub = await client.subscribe(cand.chatUri, { view: { turns: 1 } });
        try {
          const chatState = chatSub?.snapshot?.state as
            | {
                modifiedAt?: string;
                turns?: Array<Record<string, unknown>>;
                activeTurn?: Record<string, unknown>;
                backgroundWork?: unknown[];
              }
            | undefined;
          return { cand, chatState: chatState ?? null };
        } finally {
          try {
            client.unsubscribe(cand.chatUri);
          } catch {
            // ignore unsubscribe failure on transient probe
          }
        }
      } catch {
        return { cand, chatState: null };
      }
    }),
  );

  for (const { cand: { idx, session, chatUri }, chatState } of probedSnapshots) {
    if (!chatState) continue;
    try {
      const backgroundWork = extractBackgroundWork(chatState as Record<string, unknown>);
      const turns: Turn[] = [];
      const rawTurns = Array.isArray(chatState.turns) ? chatState.turns : [];
      if (chatState.activeTurn) {
        const norm = normalizeAhpTurn(chatState.activeTurn, { active: true });
        turns.push({
          id: norm.id,
          turnNumber: 1,
          startedAt: norm.startedAt ?? null,
          userText: norm.userText || "",
          model: norm.model ?? null,
          usage: norm.usage ?? null,
          toolCalls: (norm.toolCalls || []).map(mapNormalizedToolCall),
          assistantParts: norm.assistantParts || [],
          reasoningParts: norm.reasoningParts && norm.reasoningParts.length > 0 ? norm.reasoningParts : undefined,
          agyRunIds: norm.agyRunIds && norm.agyRunIds.length > 0 ? norm.agyRunIds : undefined,
          finalAssistantText: norm.finalAssistantText || "",
          inputRequests: norm.inputRequests || [],
          errors: norm.errors || [],
          state: norm.state || "running",
        });
      } else if (rawTurns.length > 0) {
        const norm = normalizeAhpTurn(rawTurns[rawTurns.length - 1], { active: false });
        turns.push({
          id: norm.id,
          turnNumber: 1,
          startedAt: norm.startedAt ?? null,
          userText: norm.userText || "",
          model: norm.model ?? null,
          usage: norm.usage ?? null,
          toolCalls: (norm.toolCalls || []).map(mapNormalizedToolCall),
          assistantParts: norm.assistantParts || [],
          reasoningParts: norm.reasoningParts && norm.reasoningParts.length > 0 ? norm.reasoningParts : undefined,
          agyRunIds: norm.agyRunIds && norm.agyRunIds.length > 0 ? norm.agyRunIds : undefined,
          finalAssistantText: norm.finalAssistantText || "",
          inputRequests: norm.inputRequests || [],
          errors: norm.errors || [],
          state: norm.state || "complete",
        });
      }
      const probeDetail: SessionDetail = {
        resource: session.resource,
        defaultChat: session.defaultChat,
        chatUri,
        title: session.title,
        provider: session.provider,
        status: session.status,
        statusKey: session.statusKey,
        statusLabel: session.statusLabel,
        folder: session.folder,
        folderName: session.folderName,
        workspaceless: session.workspaceless,
        model: session.model,
        modifiedAt: chatState.modifiedAt ?? session.modifiedAt,
        sessionModifiedAt: session.modifiedAt,
        createdAt: session.createdAt,
        chats: session.chats,
        inputNeeded: [],
        backgroundWork: backgroundWork.length > 0 ? backgroundWork : undefined,
        turns,
        totalTurns: turns.length,
        turnOffset: 0,
        source: "ahp",
        activity: null,
      };
      const claims = collectListExactAgyClaims(enriched, agyRuns, nowMs);
      const excludedAgyRunIds = getExcludedAgyRunIdsFromClaims(claims, session.resource);
      const sameFolderActiveSessionCount = countSameFolderActiveSessions(enriched, session);
      const h = evaluateDetailHealth(probeDetail, {
        nowMs,
        agyRuns,
        excludedAgyRunIds,
        sameFolderActiveSessionCount,
        allowDirectDiskLookup: true,
        ...(typeof opts?.stallThresholdMs === "number" ? { stallThresholdMs: opts.stallThresholdMs } : {}),
        ...(typeof opts?.clientToolStallMs === "number" ? { clientToolStallMs: opts.clientToolStallMs } : {}),
      });
      const nextHealth = h.state === "healthy" && !h.agyRun ? null : h;
      const nextActive = computeSessionOngoing({
        statusKey: session.statusKey,
        chats: session.chats,
        health: nextHealth,
        hasBackgroundWork: backgroundWork.length > 0,
        authoritativePrimaryChat: {
          chatUri,
          hasActiveTurn: Boolean(chatState.activeTurn),
          lastTurnState: turns.length > 0 ? turns[turns.length - 1].state : null,
        },
      });
      const reconciled = reconcileSessionDetailTerminalStatus({
        ...probeDetail,
        active: nextActive,
        health: nextHealth,
      });
      enriched[idx] = {
        ...session,
        status: reconciled.status,
        statusKey: reconciled.statusKey,
        statusLabel: reconciled.statusLabel,
        active: Boolean(reconciled.active),
        chats: reconciled.chats,
        modifiedAt: reconciled.modifiedAt,
        health: reconciled.health,
      };
    } catch {
      // Best-effort probe: keep summary-level health if evaluation fails
    }
  }
  return reconcileListWeakAgyMatches(enriched, agyRuns, nowMs);
}

// ─── Subscription 1: Live VS Code sessions list ─────────────────────────────

export async function handleSessionsWatch(
  _input: SubscriptionInput<typeof sessionsWatchSub>,
  { push, signal }: PluginSubscriptionContext<SubscriptionEvent<typeof sessionsWatchSub>>,
  options?: WatchRuntimeOptions,
): Promise<void> {
  const { endpointOptions, backoffMs, maxAttempts } = resolveWatchOptions(options);
  const nowFn = options?.now ?? (() => Date.now());
  const setWatchTimer = options?.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearWatchTimer = options?.clearTimer ?? ((h: ReturnType<typeof setTimeout>) => clearTimeout(h));
  const inputRetryDelayMs =
    typeof options?.inputRetryDelayMs === "number" && options.inputRetryDelayMs > 0
      ? options.inputRetryDelayMs
      : DEFAULT_PUSH_RETRY_COOLDOWN_MS;
  const inputMaxAttempts =
    typeof options?.inputMaxAttempts === "number" && options.inputMaxAttempts > 0
      ? options.inputMaxAttempts
      : DEFAULT_MAX_PUSH_ATTEMPTS;
  let inputBaselineEstablished = false;
  let lastInputStateBySession = new Map<string, string>();
  let notificationWatchBaselineEstablished = false;
  let notificationWatchPersistenceBlocked = false;
  let notificationWatchStates: Record<string, NotificationWatchRecord> = {};
  const globallyArmedWatchdogs = new Set<string>();
  const globalAttentionWatch = options?.inputAttentionOnly === true;
  const notificationWatchPersistenceEnabled =
    globalAttentionWatch &&
    (!isHermeticTestRuntime() || options?.persistNotificationWatchState === true);
  if (notificationWatchPersistenceEnabled) {
    try {
      notificationWatchStates = readNotificationWatchStates();
    } catch (err) {
      notificationWatchPersistenceBlocked = true;
      console.warn(
        "[vscode-chat-bridge] notification_watch_state_read_error code=" +
          (err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code || "unknown").slice(0, 80)
            : "unknown"),
      );
    }
  }
  let activeCleanup: (() => void) | null = null;

  const abortAll = () => {
    activeCleanup?.();
    activeCleanup = null;
  };

  activeClosers.add(abortAll);
  signal.addEventListener("abort", abortAll, { once: true });

  let consecutiveFailures = 0;
  let hasEmittedInitialSnapshot = false;

  const persistNotificationWatchStates = (
    next: Record<string, NotificationWatchRecord>,
  ) => {
    notificationWatchStates = next;
    if (!notificationWatchPersistenceEnabled || notificationWatchPersistenceBlocked) return;
    try {
      writeNotificationWatchStates(next);
    } catch (err) {
      notificationWatchPersistenceBlocked = true;
      console.warn(
        "[vscode-chat-bridge] notification_watch_state_write_error code=" +
          (err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code || "unknown").slice(0, 80)
            : "unknown"),
      );
    }
  };

  const settleNotificationWatchState = (
    sessionUri: string,
    diagnostic: HealthNotifyDiagnostic,
  ) => {
    options?.onDiagnostic?.(diagnostic);
    const terminalDecisions = new Set<HealthNotifyDiagnostic["decision"]>([
      "pushed",
      "queued_by_helper",
      "suppressed_deduped",
      "suppressed_disabled",
      "suppressed_config",
      "suppressed_stage_chat",
      "suppressed_waiting_input",
      "suppressed_user_stopped",
      "suppressed_not_running",
    ]);
    if (!terminalDecisions.has(diagnostic.decision)) return;
    const current = notificationWatchStates[sessionUri];
    if (!current) return;
    if (
      current.phase === "running" &&
      diagnostic.channel === "health" &&
      diagnostic.healthState !== "interrupted" &&
      diagnostic.decision !== "suppressed_user_stopped" &&
      diagnostic.decision !== "suppressed_disabled"
    ) {
      return;
    }
    const next = { ...notificationWatchStates };
    delete next[sessionUri];
    persistNotificationWatchStates(next);
    globallyArmedWatchdogs.delete(sessionUri);
  };

  try {
    while (!signal.aborted) {
      let ctx;
      try {
        ctx = await connectWithVersionCheck({
          requireKnownForWrite: false,
          initialSubscriptions: [ROOT_CHANNEL],
          endpointOptions,
        });
      } catch (err) {
        if (!isHostUnavailableError(err)) {
          throw err;
        }
        if (signal.aborted) return;
        consecutiveFailures += 1;
        if (consecutiveFailures > maxAttempts) {
          await push({
            type: "disconnected",
            reason: safeErrorMessage(err),
            reconnecting: false,
            attempt: maxAttempts,
            maxAttempts,
            updatedAt: new Date().toISOString(),
          });
          await waitForAbort(signal);
          return;
        }
        const delayMs = backoffMs[Math.min(consecutiveFailures - 1, backoffMs.length - 1)];
        if (hasEmittedInitialSnapshot && consecutiveFailures === 1) {
          const slept = await sleepWithAbort(
            Math.min(FAST_RECOVERY_RETRY_MS, delayMs),
            signal,
          );
          if (!slept) return;
          continue;
        }
        await push({
          type: "disconnected",
          reason: safeErrorMessage(err),
          reconnecting: true,
          retryInMs: delayMs,
          attempt: consecutiveFailures,
          maxAttempts,
          updatedAt: new Date().toISOString(),
        });
        const slept = await sleepWithAbort(delayMs, signal);
        if (!slept) return;
        continue;
      }

      if (signal.aborted) {
        ctx.client?.close();
        return;
      }

      if (ctx.fallback || !ctx.client) {
        ctx.client?.close();
        const res = await fetchBridgeSessions({
          all: true,
          includeArchived: true,
          updateLastLs: false,
          prioritizePinned: false,
          endpointOptions,
        });
        if (!signal.aborted) {
          const nowMs = options?.now ? options.now() : Date.now();
          const agyRuns = scanRecentAgyRuns(nowMs);
          const sessions = mapSessionSummariesWithClaims(
            res.sessions,
            agyRuns,
            nowMs,
            { authoritativeHost: false },
          );
          updateSessionSearchCatalog(sessions);
          await push({
            type: "snapshot",
            codeVersion: res.codeVersion,
            protocolVersion: res.protocolVersion,
            fallback: true,
            versionWarning: res.versionWarning,
            totalCount: res.totalCount,
            sessions,
            updatedAt: new Date().toISOString(),
          });
        }
        await waitForAbort(signal);
        return;
      }

      const client: AhpClient = ctx.client;
      const codeVersion = ctx.codeVersion?.version ?? null;
      const protocolVersion = ctx.endpoint.protocolVersion;
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;
      let debounceDueAtMs = 0;
      let pinSyncTimer: ReturnType<typeof setInterval> | null = null;
      let terminalSettleTimer: ReturnType<typeof setTimeout> | null = null;
      let runningSafetyTimer: ReturnType<typeof setTimeout> | null = null;
      let attemptClosed = false;
      let listFetchSeq = 0;
      let listRefreshInFlight = false;
      let listRefreshQueued = false;
      let lastPushedFingerprint: string | null = null;
      let lastPinFingerprint: string | null = null;
      const inputPushCoordinators = new Map<string, InputPushRetryCoordinator>();
      const pendingTerminalProbes = new Map<
        string,
        {
          state: "complete" | "cancelled" | "error";
          observedAtMs: number;
          attempts: number;
        }
      >();

      const closeAttempt = () => {
        if (attemptClosed) return;
        attemptClosed = true;
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
          debounceDueAtMs = 0;
        }
        if (pinSyncTimer) {
          clearInterval(pinSyncTimer);
          pinSyncTimer = null;
        }
        if (terminalSettleTimer !== null) {
          clearWatchTimer(terminalSettleTimer);
          terminalSettleTimer = null;
        }
        if (runningSafetyTimer !== null) {
          clearWatchTimer(runningSafetyTimer);
          runningSafetyTimer = null;
        }
        for (const coordinator of inputPushCoordinators.values()) {
          coordinator.cancel();
        }
        inputPushCoordinators.clear();
        try {
          client.close();
        } catch {
          // ignore close errors
        }
      };
      activeCleanup = closeAttempt;

      const pushFreshList = async (force = false): Promise<boolean> => {
        if (attemptClosed || signal.aborted) return false;
        const seq = ++listFetchSeq;
        let phaseStartedAtMs = Date.now();
        const raw = await listSessionsShared(client, endpointOptions);
        reportSlowListPhase("ahp", phaseStartedAtMs);
        if (attemptClosed || signal.aborted || seq !== listFetchSeq) return false;
        phaseStartedAtMs = Date.now();
        const hostPinnedSessions = readVscodeAgentPinnedSessionsReadOnly();
        reportSlowListPhase("pins", phaseStartedAtMs);
        reconcileHostPinStateOverrides(hostPinnedSessions);
        phaseStartedAtMs = Date.now();
        const uiState = readUiState();
        lastPinFingerprint = pinStateFingerprint(uiState, hostPinnedSessions);
        const rawWithPins =
          raw.map((session) => {
            const pinState = resolveSessionPinState(
              session.resource,
              uiState,
              hostPinnedSessions,
            );
            return {
              ...session,
              isPinned: pinState.isPinned,
              pinSource: pinState.pinSource,
            };
          });
        reportSlowListPhase("serialize-order", phaseStartedAtMs);
        const nowMs = nowFn();
        phaseStartedAtMs = Date.now();
        const agyRuns = options?.inputAttentionOnly ? [] : scanRecentAgyRuns(nowMs);
        reportSlowListPhase("agy-scan", phaseStartedAtMs);
        const serialized = rawWithPins.map((s, i) =>
          serializeSessionSummary(s, i, uiState, { authoritativeHost: true }),
        );
        phaseStartedAtMs = Date.now();
        const withModels = options?.inputAttentionOnly
          ? serialized
          : await enrichSessionSummaryModels(serialized, {
              allowPythonFallback: false,
            });
        const withContentActivity = options?.inputAttentionOnly
          ? withModels
          : await enrichSessionContentActivity(withModels);
        const ordered = orderSessionsForList(withContentActivity, {
          prioritizePinned: false,
        });
        reportSlowListPhase("models", phaseStartedAtMs);
        if (attemptClosed || signal.aborted || seq !== listFetchSeq) return false;
        phaseStartedAtMs = Date.now();
        const baseMapped = mapSessionSummariesWithClaims(
          ordered,
          agyRuns,
          nowMs,
          { authoritativeHost: true },
        );
        reportSlowListPhase("map-claims", phaseStartedAtMs);
        phaseStartedAtMs = Date.now();
        const nowTerminalProbeAtMs = nowFn();
        for (const [chatUri, probe] of pendingTerminalProbes) {
          if (nowTerminalProbeAtMs - probe.observedAtMs > TERMINAL_LIST_EVIDENCE_TTL_MS) {
            pendingTerminalProbes.delete(chatUri);
          }
        }
        const forceProbeChatUris = options?.inputAttentionOnly
          ? undefined
          : new Set(pendingTerminalProbes.keys());
        const mapped = options?.inputAttentionOnly
          ? baseMapped
          : await enrichRunningSessionsHealthOnClient(client, baseMapped, agyRuns, {
              ...(typeof options?.stallThresholdMs === "number" ? { stallThresholdMs: options.stallThresholdMs } : {}),
              ...(typeof options?.clientToolStallMs === "number" ? { clientToolStallMs: options.clientToolStallMs } : {}),
              nowMs,
              forceProbeChatUris,
            });
        reportSlowListPhase("health", phaseStartedAtMs);
        if (attemptClosed || signal.aborted || seq !== listFetchSeq) return false;
        updateSessionSearchCatalog(mapped);
        if (globalAttentionWatch) {
          const summaryByUri = new Map(mapped.map((session) => [session.resource, session]));
          const priorNotificationWatchStates = notificationWatchStates;
          const notificationDiff = diffSessionNotificationWatchStates(
            priorNotificationWatchStates,
            mapped,
            new Date(nowFn()).toISOString(),
          );
          persistNotificationWatchStates(notificationDiff.next);

          const armGlobalWatchdog = (
            sessionUri: string,
            initialDelayMs?: number,
          ) => {
            const summary = summaryByUri.get(sessionUri);
            if (!summary || globallyArmedWatchdogs.has(sessionUri)) return;
            globallyArmedWatchdogs.add(sessionUri);
            armPhoneWatchdog(
              sessionUri,
              summary.defaultChat ?? null,
              endpointOptions,
              {
                ...(initialDelayMs === undefined ? {} : { initialDelayMs }),
                persistNotificationWatchState: false,
                stallThresholdMs: options?.stallThresholdMs,
                clientToolStallMs: options?.clientToolStallMs,
                retryDelayMs: inputRetryDelayMs,
                now: nowFn,
                setTimer: setWatchTimer,
                clearTimer: clearWatchTimer,
                onDiagnostic: (diag) => settleNotificationWatchState(sessionUri, diag),
              },
            );
          };

          const firstNotificationSnapshot = !notificationWatchBaselineEstablished;
          for (const sessionUri of notificationDiff.running) {
            const prior = priorNotificationWatchStates[sessionUri];
            if (firstNotificationSnapshot || prior?.phase !== "running") {
              armGlobalWatchdog(sessionUri);
            }
          }
          for (const sessionUri of notificationDiff.completionPending) {
            const prior = priorNotificationWatchStates[sessionUri];
            if (firstNotificationSnapshot || prior?.phase !== "completion_pending") {
              globallyArmedWatchdogs.delete(sessionUri);
              armGlobalWatchdog(sessionUri, 250);
            }
          }
          notificationWatchBaselineEstablished = true;
        }
        const inputDiff = diffSessionInputTransitions(lastInputStateBySession, mapped);
        if (inputBaselineEstablished || options?.inputAttentionOnly) {
          for (const sessionUri of inputDiff.changed) {
            inputPushCoordinators.get(sessionUri)?.cancel();
            let coordinator: InputPushRetryCoordinator;
            coordinator = createInputPushRetryCoordinator({
              resolveDetail: async () => {
                const resolved = await buildDetailSnapshotOnClient(
                  client,
                  sessionUri,
                  null,
                  5,
                  { nowMs: nowFn() },
                );
                return resolved.detail;
              },
              isCancelled: () =>
                attemptClosed ||
                signal.aborted ||
                inputPushCoordinators.get(sessionUri) !== coordinator,
              nowMs: nowFn,
              setTimer: setWatchTimer,
              clearTimer: clearWatchTimer,
              retryCooldownMs: inputRetryDelayMs,
              maxAttempts: inputMaxAttempts,
              onDiagnostic: options?.onDiagnostic,
              onSettled: () => {
                if (inputPushCoordinators.get(sessionUri) === coordinator) {
                  inputPushCoordinators.delete(sessionUri);
                }
              },
            });
            inputPushCoordinators.set(sessionUri, coordinator);
            coordinator.trigger(
              inputBaselineEstablished ? "live_transition" : "live_initial",
            );
          }
        }
        for (const [sessionUri, coordinator] of inputPushCoordinators) {
          if (!inputDiff.next.has(sessionUri)) {
            coordinator.cancel();
            inputPushCoordinators.delete(sessionUri);
          }
        }
        inputBaselineEstablished = true;
        lastInputStateBySession = inputDiff.next;
        if (!options?.inputAttentionOnly) {
          const pendingByChatUri = new Map<string, SessionSummary>();
          for (const session of mapped) {
            for (const chat of session.chats) {
              if (pendingTerminalProbes.has(chat.resource)) {
                pendingByChatUri.set(chat.resource, session);
              }
            }
          }
          for (const chatUri of [...pendingTerminalProbes.keys()]) {
            const session = pendingByChatUri.get(chatUri);
            const chat = session?.chats.find((candidate) => candidate.resource === chatUri);
            if (!session || !chat || chat.statusKey !== "running") {
              pendingTerminalProbes.delete(chatUri);
            }
          }
          const hasRunning =
            mapped.some((session) =>
              session.active ||
              session.statusKey === "running" ||
              session.chats.some((chat) => chat.statusKey === "running"),
            );
          if (hasRunning && runningSafetyTimer === null) {
            const handle = setWatchTimer(() => {
              runningSafetyTimer = null;
              void requestFreshList(false).catch((err) => {
                if (!attemptClosed && !signal.aborted) {
                  finishRef?.(safeErrorMessage(err));
                }
              });
            }, RUNNING_LIST_SAFETY_REFRESH_MS);
            (handle as { unref?: () => void })?.unref?.();
            runningSafetyTimer = handle;
          } else if (!hasRunning && runningSafetyTimer !== null) {
            clearWatchTimer(runningSafetyTimer);
            runningSafetyTimer = null;
          }
        }
        const fp = sessionsFingerprint(mapped);
        if (!force && fp === lastPushedFingerprint) {
          return true;
        }
        lastPushedFingerprint = fp;
        await push({
          type: "snapshot",
          codeVersion,
          protocolVersion,
          fallback: false,
          versionWarning: null,
          totalCount: mapped.length,
          sessions: mapped,
          updatedAt: new Date().toISOString(),
        });
        return true;
      };

      const requestFreshList = async (force = false): Promise<boolean> => {
        if (attemptClosed || signal.aborted) return false;
        if (listRefreshInFlight) {
          listRefreshQueued = true;
          return true;
        }
        listRefreshInFlight = true;
        try {
          let shouldForce = force;
          do {
            listRefreshQueued = false;
            const pushed = await pushFreshList(shouldForce);
            shouldForce = false;
            if (!pushed || attemptClosed || signal.aborted) return false;
          } while (listRefreshQueued);
          return true;
        } finally {
          listRefreshInFlight = false;
        }
      };

      let disconnectReason: string | null = null;
      let closedEarly = false;
      let finishRef: ((reason: string | null) => void) | null = null;
      const offEarlyClose = client.onClose(() => {
        closedEarly = true;
      });
      try {
        if (options?.inputAttentionOnly) {
          inputBaselineEstablished = false;
          lastInputStateBySession = new Map();
        }
        const pushed = await requestFreshList(true);
        if (!pushed || signal.aborted) {
          closeAttempt();
          return;
        }
        consecutiveFailures = 0;
        hasEmittedInitialSnapshot = true;

        disconnectReason = await new Promise<string | null>((resolve) => {
          if (attemptClosed || signal.aborted) {
            resolve(null);
            return;
          }
          if (closedEarly || client.closed) {
            resolve("与 VS Code Agent Host 的连接已断开");
            return;
          }
          let settled = false;
          const finish = (reason: string | null) => {
            if (settled) return;
            settled = true;
            offAck();
            offRead();
            offPin();
            offNotif();
            offClose();
            signal.removeEventListener("abort", onAbort);
            resolve(reason);
          };
          const onAbort = () => finish(null);
          const scheduleRefresh = (delayMs = LIST_DEBOUNCE_MS) => {
            if (attemptClosed || signal.aborted) return;
            const nextDueAtMs = Date.now() + delayMs;
            if (debounceTimer && debounceDueAtMs <= nextDueAtMs) return;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceDueAtMs = nextDueAtMs;
            debounceTimer = setTimeout(() => {
              debounceTimer = null;
              debounceDueAtMs = 0;
              void requestFreshList(false).catch((err) => {
                if (!attemptClosed && !signal.aborted) {
                  finish(safeErrorMessage(err));
                }
              });
            }, delayMs);
          };
          const scheduleTerminalSettleRefresh = () => {
            if (
              attemptClosed ||
              signal.aborted ||
              pendingTerminalProbes.size === 0 ||
              terminalSettleTimer !== null
            ) {
              return;
            }
            let delayIndex = 0;
            for (const probe of pendingTerminalProbes.values()) {
              delayIndex = Math.max(delayIndex, probe.attempts);
            }
            const delayMs =
              TERMINAL_LIST_SETTLE_DELAYS_MS[
                Math.min(delayIndex, TERMINAL_LIST_SETTLE_DELAYS_MS.length - 1)
              ];
            terminalSettleTimer = setWatchTimer(() => {
              terminalSettleTimer = null;
              for (const probe of pendingTerminalProbes.values()) {
                probe.attempts = Math.min(
                  probe.attempts + 1,
                  TERMINAL_LIST_SETTLE_DELAYS_MS.length,
                );
              }
              void requestFreshList(false)
                .then(() => {
                  if (
                    pendingTerminalProbes.size > 0 &&
                    [...pendingTerminalProbes.values()].some(
                      (probe) => probe.attempts < TERMINAL_LIST_SETTLE_DELAYS_MS.length,
                    )
                  ) {
                    scheduleTerminalSettleRefresh();
                  }
                })
                .catch((err) => {
                  if (!attemptClosed && !signal.aborted) {
                    finish(safeErrorMessage(err));
                  }
                });
            }, delayMs);
            (terminalSettleTimer as { unref?: () => void })?.unref?.();
          };
          finishRef = finish;
          const offAck = subscribeFailureAckChanges(() => {
            if (attemptClosed || signal.aborted) return;
            void requestFreshList(false).catch((err) => {
              if (!attemptClosed && !signal.aborted) {
                finish(safeErrorMessage(err));
              }
            });
          });
          const offRead = subscribeReadStateChanges(() => {
            if (attemptClosed || signal.aborted) return;
            void requestFreshList(false).catch((err) => {
              if (!attemptClosed && !signal.aborted) {
                finish(safeErrorMessage(err));
              }
            });
          });
          const offPin = subscribePinStateChanges(() => {
            if (attemptClosed || signal.aborted) return;
            void requestFreshList(false).catch((err) => {
              if (!attemptClosed && !signal.aborted) {
                finish(safeErrorMessage(err));
              }
            });
          });
          const offNotif = client.onNotification((msg) => {
            const terminal = options?.inputAttentionOnly
              ? null
              : terminalListProbeForNotification(msg);
            if (terminal) {
              const existing = pendingTerminalProbes.get(terminal.chatUri);
              if (!existing || existing.state !== terminal.state) {
                pendingTerminalProbes.set(terminal.chatUri, {
                  state: terminal.state,
                  observedAtMs: nowFn(),
                  attempts: 0,
                });
              }
            } else if (!options?.inputAttentionOnly) {
              const invalidatedChatUri = invalidatesTerminalListProbe(msg);
              if (invalidatedChatUri) {
                pendingTerminalProbes.delete(invalidatedChatUri);
              }
            }
            const delayMs = sessionListRefreshDelayForNotification(
              msg,
              Boolean(options?.inputAttentionOnly),
            );
            if (delayMs !== null) scheduleRefresh(delayMs);
            if (terminal) scheduleTerminalSettleRefresh();
          });
          const offClose = client.onClose(() => {
            finish(signal.aborted ? null : "与 VS Code Agent Host 的连接已断开");
          });
          if (!options?.inputAttentionOnly) {
            pinSyncTimer = setInterval(() => {
              if (attemptClosed || signal.aborted) return;
              const hostPinnedSessions = readVscodeAgentPinnedSessionsReadOnly();
              reconcileHostPinStateOverrides(hostPinnedSessions);
              const nextPinFingerprint = pinStateFingerprint(
                readUiState(),
                hostPinnedSessions,
              );
              if (nextPinFingerprint !== lastPinFingerprint) {
                lastPinFingerprint = nextPinFingerprint;
                scheduleRefresh();
              }
            }, Math.max(10, options?.pinSyncTickMs ?? PIN_SYNC_POLL_MS));
            pinSyncTimer.unref?.();
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
      } catch (err) {
        closeAttempt();
        activeCleanup = null;
        if (!isHostUnavailableError(err)) {
          throw err;
        }
        disconnectReason = safeErrorMessage(err);
      } finally {
        finishRef = null;
        offEarlyClose();
        closeAttempt();
        activeCleanup = null;
      }

      if (signal.aborted) return;

      consecutiveFailures += 1;
      const reason = disconnectReason || "与 VS Code Agent Host 的连接已断开";
      const nextDelayMs = backoffMs[Math.min(consecutiveFailures - 1, backoffMs.length - 1)];
      if (hasEmittedInitialSnapshot && consecutiveFailures === 1) {
        const slept = await sleepWithAbort(
          Math.min(FAST_RECOVERY_RETRY_MS, nextDelayMs),
          signal,
        );
        if (!slept) return;
        continue;
      }
      if (consecutiveFailures > maxAttempts) {
        await push({
          type: "disconnected",
          reason,
          reconnecting: false,
          attempt: maxAttempts,
          maxAttempts,
          updatedAt: new Date().toISOString(),
        });
        await waitForAbort(signal);
        return;
      }
      const delayMs = nextDelayMs;
      await push({
        type: "disconnected",
        reason,
        reconnecting: true,
        retryInMs: delayMs,
        attempt: consecutiveFailures,
        maxAttempts,
        updatedAt: new Date().toISOString(),
      });
      const slept = await sleepWithAbort(delayMs, signal);
      if (!slept) return;
    }
  } finally {
    abortAll();
    signal.removeEventListener("abort", abortAll);
    activeClosers.delete(abortAll);
  }
}

export function startInputAttentionWatch(
  options?: Omit<WatchRuntimeOptions, "inputAttentionOnly">,
): () => void {
  const cfg = readConfig();
  const inputDisabled = process.env.VSC_DISABLE_INPUT_PUSH === "1";
  const completeDisabled =
    process.env.VSC_DISABLE_COMPLETE_PUSH === "1" ||
    cfg.notifyOnComplete !== true;
  const stallDisabled =
    process.env.VSC_DISABLE_STALL_PUSH === "1" ||
    cfg.notifyOnStall === false;
  if (
    isHermeticTestRuntime() ||
    process.env.VSC_DISABLE_PHONE_PUSH === "1" ||
    (inputDisabled && completeDisabled && stallDisabled)
  ) {
    return () => {};
  }

  const controller = new AbortController();
  void handleSessionsWatch(
    { nonce: 0 },
    {
      paseo: {} as never,
      signal: controller.signal,
      push: async (event) => {
        rememberInputAttentionWatchEvent(event);
      },
    },
    {
      ...options,
      inputAttentionOnly: true,
      maxReconnectAttempts: Number.POSITIVE_INFINITY,
    },
  ).catch((err: unknown) => {
    if (!controller.signal.aborted) {
      console.warn(
        "[vscode-chat-bridge] input_attention_watch_error code=" +
          (err instanceof Error ? err.name.replace(/[^A-Za-z0-9_.-]/g, "") : "unknown"),
      );
    }
  });
  return () => controller.abort();
}

// ─── Subscription 2: Live single chat detail (mounted-only) ─────────────────

async function buildDetailSnapshotOnClient(
  client: AhpClient,
  sessionUri: string,
  requestedChatUri: string | null | undefined,
  maxTurns: number,
  evalHealthOpts?: { nowMs?: number; stallThresholdMs?: number; clientToolStallMs?: number },
  progressive?: {
    onSummary: (summary: AhpSessionSummary) => void | Promise<void>;
    onPreview: (preview: ChatPreview) => void;
  },
): Promise<{
  detail: SessionDetail;
  subscribedChatUri: string | null;
  chatSnapshotServerSeq: number | null;
  sessionSnapshotServerSeq: number | null;
  sameFolderActiveSessionCount: number;
  excludedAgyRunIds: Set<string>;
}> {
  const sessions = await client.listSessions();
  const summary = sessions.find((s) => s.resource === sessionUri);
  if (!summary) {
    throw new Error(`未找到 VS Code 对话：${sessionUri}`);
  }
  const summaryPreview = progressive?.onSummary(summary);
  if (summaryPreview) {
    void Promise.resolve(summaryPreview).catch((error) => {
      console.warn(
        "[vscode-chat-bridge] Bounded cold reply preview failed:",
        error instanceof Error ? error.name : "unknown",
      );
    });
  }

  const summaryChats = Array.isArray(summary.chats) ? summary.chats : [];
  const speculativeChatUri =
    (requestedChatUri &&
      (summaryChats.length === 0 || summaryChats.some((chat) => chat.resource === requestedChatUri))
      ? requestedChatUri
      : null) ||
    summary.defaultChat ||
    summaryChats[0]?.resource ||
    null;
  const sessionSubscribe = client.subscribe(summary.resource);
  const speculativeChatSubscribe = speculativeChatUri
    ? client.subscribe(speculativeChatUri, { view: { turns: maxTurns } })
        .then((subscription) => ({ subscription, error: null as Error | null }))
        .catch((error: unknown) => ({
          subscription: null,
          error: error instanceof Error ? error : new Error(String(error)),
        }))
    : Promise.resolve({ subscription: null, error: null as Error | null });
  const [sessSub, speculativeChat] = await Promise.all([sessionSubscribe, speculativeChatSubscribe]);
  const sessionSnapshotServerSeq = snapshotSequence(sessSub?.snapshot);
  const sessState = (sessSub?.snapshot?.state || {}) as {
    title?: string;
    status?: number;
    defaultChat?: string;
    chats?: AhpChatSummary[];
    activeClients?: Array<{ clientId?: string; tools?: unknown[] }>;
    inputNeeded?: InputNeededRecord[];
    config?: unknown;
  };

  const chats = Array.isArray(sessState.chats) && sessState.chats.length > 0
    ? sessState.chats
    : (summary.chats || []);
  const defaultChat = sessState.defaultChat || summary.defaultChat || chats[0]?.resource || null;
  const targetChat =
    (requestedChatUri && chats.some((c) => c.resource === requestedChatUri) ? requestedChatUri : null) ||
    (chats.length === 0 ? requestedChatUri : null) ||
    defaultChat;

  const activeClients = Array.isArray(sessState.activeClients)
    ? sessState.activeClients
        .map((c) => ({
          clientId: String(c?.clientId || ""),
          toolsCount: Array.isArray(c?.tools) ? c.tools.length : 0,
        }))
        .filter((c) => c.clientId)
    : [];

  const statusBits = typeof sessState.status === "number" ? sessState.status : (summary.status ?? 0);
  const pinState = resolveSessionPinState(summary.resource);
  let detail: SessionDetail = mapSessionDetail({
    resource: summary.resource,
    defaultChat,
    chatUri: targetChat,
    title: sessState.title || summary.title || "",
    provider: summary.provider,
    status: statusBits,
    statusLabel: classifyStatus(statusBits).word,
    folder: fullFolderForSession(summary),
    workspaceless: Boolean(summary._meta?.workspaceless),
    model: summary._meta?.["vscode.promptCache"]?.modelId || null,
    thinking: null,
    thinkingSource: "host_unexposed",
    modifiedAt: summary.modifiedAt,
    sessionModifiedAt: summary.modifiedAt ?? null,
    createdAt: summary.createdAt,
    chats,
    activeClients,
    inputNeeded: Array.isArray(sessState.inputNeeded)
      ? sessState.inputNeeded.filter((r) => r.kind !== "toolClientExecution")
      : [],
    pendingMessages: [],
    turns: [],
    totalTurns: 0,
    turnOffset: 0,
    source: "ahp",
    isPinned: pinState.isPinned,
    pinSource: pinState.pinSource,
  });

  let chatSnapshotServerSeq: number | null = null;
  if (targetChat) {
    let chatSub =
      targetChat === speculativeChatUri ? speculativeChat.subscription : undefined;
    if (!chatSub && speculativeChat.subscription && speculativeChatUri) {
      try { client.unsubscribe(speculativeChatUri); } catch {}
    }
    if (!chatSub) {
      // A host may reject a chat subscription that races its session restore. Once the
      // validated session subscription is ready, retry on the authoritative chat.
      chatSub = await client.subscribe(targetChat, { view: { turns: maxTurns } });
    }
    chatSnapshotServerSeq = snapshotSequence(chatSub?.snapshot);
    let chatState = chatSub?.snapshot?.state as {
      modifiedAt?: string;
      turns?: Array<Record<string, unknown>>;
      activeTurn?: Record<string, unknown>;
      totalTurns?: number;
      totalTurnCount?: number;
      turnCount?: number;
      turnOffset?: number;
      turnsOffset?: number;
      turnsNextCursor?: string;
      status?: number;
      steeringMessage?: unknown;
      queuedMessages?: unknown[];
    } | undefined;
    if (chatState) {
      const paged = await fetchChatTurnWindow(
        client,
        targetChat,
        chatState,
        maxTurns,
      );
      chatState = paged.state as typeof chatState;
      detail = {
        ...detail,
        historyHasMore: paged.historyHasMore,
        historyLoadError: paged.historyLoadError,
      };
      const mergedPending = collectPendingInputs(
        sessState as Record<string, unknown>,
        chatState as Record<string, unknown>,
        targetChat,
      );
      if (mergedPending.length > 0) {
        detail = {
          ...detail,
          inputNeeded: mergedPending.map((item) => describeInputNeeded(item, targetChat)),
        };
      }
      const pendingMessages = extractPendingMessages(chatState as Record<string, unknown>);
      const backgroundWork = extractBackgroundWork(chatState as Record<string, unknown>);
      if (chatState.modifiedAt) detail.modifiedAt = chatState.modifiedAt;
      const allRawTurns = Array.isArray(chatState.turns) ? chatState.turns : [];
      reconcileSentTurnSelectionsForSnapshot({
        sessionUri: summary.resource,
        chatUri: targetChat,
        chatState,
        maxTurns,
      });
      const rawTurns = allRawTurns.slice(-maxTurns);
      const normalized = rawTurns.map((turn) =>
        applySentTurnSelectionProvenance(
          summary.resource,
          normalizeAhpTurn(turn, { active: false }),
          targetChat,
        ),
      );
      if (chatState.activeTurn) {
        normalized.push(
          applySentTurnSelectionProvenance(
            summary.resource,
            normalizeAhpTurn(chatState.activeTurn, { active: true }),
            targetChat,
          ),
        );
      }
      const activeCount = chatState.activeTurn ? 1 : 0;
      const hostTotal =
        typeof chatState.totalTurns === "number"
          ? chatState.totalTurns
          : typeof chatState.totalTurnCount === "number"
            ? chatState.totalTurnCount
            : typeof chatState.turnCount === "number"
              ? chatState.turnCount
              : null;
      const totalTurns = Math.max(
        hostTotal ?? 0,
        paged.knownTurnCount + activeCount + (
          chatState.turnsNextCursor ? 1 : 0
        ),
        normalized.length,
      );
      const hostOffset =
        typeof chatState.turnOffset === "number"
          ? chatState.turnOffset
          : typeof chatState.turnsOffset === "number"
            ? chatState.turnsOffset
            : null;
      const turnOffset =
        hostOffset !== null ? Math.max(0, hostOffset) : Math.max(0, totalTurns - normalized.length);

      const mappedTurns = normalized.map((turn, idx) =>
        mapNormalizedTurn(detail.resource, detail.chatUri, turn, turnOffset + idx + 1),
      );

      detail = {
        ...detail,
        pendingMessages,
        backgroundWork: backgroundWork.length > 0 ? backgroundWork : undefined,
        totalTurns,
        turnOffset,
        turns: mappedTurns,
        sessionUsage: computeSessionUsage(mappedTurns),
      };
      const sessionModelSelection = extractCurrentSessionModelSelection(
        sessState,
        targetChat,
      );
      for (let i = detail.turns.length - 1; i >= 0; i -= 1) {
        const selection = resolveTurnSelection(detail.turns[i]);
        if (selection.model) {
          const sessionThinking =
            sessionModelSelection?.id &&
            sessionModelSelection.id.trim().toLowerCase() ===
              selection.model.trim().toLowerCase()
              ? extractModelSelectionThinking(sessionModelSelection)
              : null;
          detail.model = selection.model;
          detail.thinking = selection.thinking || sessionThinking || null;
          detail.thinkingSource =
            selection.thinking
              ? selection.thinkingSource
              : sessionThinking
                ? extractModelSelectionThinkingSource(sessionModelSelection)
                : selection.thinkingSource;
          break;
        }
      }
    }
  }

  if (progressive && (!requestedChatUri || detail.chatUri === requestedChatUri)) {
    const preview = projectChatPreview(detail);
    if (preview) progressive.onPreview(preview);
  }

  // Strictly read-only enrichment/fallback if turns or model missing
  if (detail.turns.length === 0 || !detail.model) {
    const dbRows = await lookupSessionChatsReadOnly(summary.resource);
    if (dbRows.length > 0) {
      const primaryRow = selectSessionChatRowForTranscript(
        dbRows,
        targetChat,
        detail.defaultChat,
      );
      if (primaryRow) {
        if (!detail.model && primaryRow.modelId) {
          detail.model = primaryRow.modelId;
          detail.thinking = null;
          detail.thinkingSource = "host_unexposed";
        }
        if (detail.turns.length === 0) {
          const transcript = readSdkTranscript(primaryRow.sdkSessionId, { maxTurns });
          if (transcript) {
            if (!detail.model && transcript.model) {
              detail.model = transcript.model;
              detail.thinking = transcript.thinking ?? null;
              detail.thinkingSource = transcript.thinkingSource ?? "host_unexposed";
            }
            if (transcript.turns.length > 0) {
              const totalTurns =
                typeof transcript.totalTurns === "number"
                  ? Math.max(transcript.totalTurns, transcript.turns.length)
                  : transcript.turns.length;
              const turnOffset = Math.max(0, totalTurns - transcript.turns.length);
              const fallbackTurns = transcript.turns.map((turn, idx) =>
                mapNormalizedTurn(detail.resource, detail.chatUri, turn, turnOffset + idx + 1),
              );
              detail = {
                ...detail,
                source: "events.jsonl",
                totalTurns,
                turnOffset,
                historyHasMore: false,
                historyLoadError: null,
                turns: fallbackTurns,
              };
              for (let i = fallbackTurns.length - 1; i >= 0; i -= 1) {
                const selection = resolveTurnSelection(fallbackTurns[i]);
                if (selection.model) {
                  detail.model = selection.model;
                  detail.thinking = selection.thinking;
                  detail.thinkingSource = selection.thinkingSource;
                  break;
                }
              }
            }
          }
        }
      }
    }
  }

  const snapNowMs = evalHealthOpts?.nowMs ?? Date.now();
  const snapUiState = readUiState();
  const peerCtx = computePeerSessionHealthContext(
    sessions.map((s, i) =>
      serializeSessionSummary(s, i, snapUiState, { authoritativeHost: true }),
    ),
    {
      resource: detail.resource,
      folder: detail.folder,
      workspaceless: detail.workspaceless,
    },
    snapNowMs,
    { ...evalHealthOpts, authoritativeHost: true },
  );
  detail = {
    ...detail,
    health: evaluateDetailHealth(detail, {
      ...evalHealthOpts,
      nowMs: snapNowMs,
      agyRuns: peerCtx.agyRuns,
      allowDirectDiskLookup: true,
      excludedAgyRunIds: peerCtx.excludedAgyRunIds,
      sameFolderActiveSessionCount: peerCtx.sameFolderActiveSessionCount,
    }),
  };
  return {
    detail,
    subscribedChatUri: targetChat,
    chatSnapshotServerSeq,
    sessionSnapshotServerSeq,
    sameFolderActiveSessionCount: peerCtx.sameFolderActiveSessionCount,
    excludedAgyRunIds: peerCtx.excludedAgyRunIds,
  };
}

function snapshotSequence(snapshot?: { fromSeq?: number; serverSeq?: number }): number | null {
  const seq = snapshot?.fromSeq ?? snapshot?.serverSeq;
  return typeof seq === "number" && Number.isSafeInteger(seq) ? seq : null;
}

export async function handleChatWatch(
  input: SubscriptionInput<typeof chatWatchSub>,
  { push: pushEvent, signal }: PluginSubscriptionContext<SubscriptionEvent<typeof chatWatchSub>>,
  options?: WatchRuntimeOptions,
): Promise<void> {
  const { endpointOptions, backoffMs, maxAttempts } = resolveWatchOptions(options);
  let activeCleanup: (() => void) | null = null;

  const abortAll = () => {
    activeCleanup?.();
    activeCleanup = null;
  };

  activeClosers.add(abortAll);
  signal.addEventListener("abort", abortAll, { once: true });

  let consecutiveFailures = 0;
  let hasEmittedInitialSnapshot = false;
  let activeInputNotifySig = "";
  const progressiveDelivery =
    input.delivery === "progressive-v1" ||
    input.delivery === "progressive-v2";
  const watchId = progressiveDelivery ? input.watchId : undefined;
  const push = (frame: ChatWatchEvent) => pushEvent(watchId ? { ...frame, watchId } : frame);
  const nowFn = options?.now ?? (() => Date.now());
  const setWatchTimer = options?.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearWatchTimer = options?.clearTimer ?? ((h: ReturnType<typeof setTimeout>) => clearTimeout(h));
  const inputRetryDelayMs =
    typeof options?.inputRetryDelayMs === "number" && options.inputRetryDelayMs > 0
      ? options.inputRetryDelayMs
      : DEFAULT_PUSH_RETRY_COOLDOWN_MS;
  const inputMaxAttempts =
    typeof options?.inputMaxAttempts === "number" && options.inputMaxAttempts > 0
      ? options.inputMaxAttempts
      : DEFAULT_MAX_PUSH_ATTEMPTS;
  const healthTickMs =
    typeof options?.healthTickMs === "number" && options.healthTickMs > 0
      ? options.healthTickMs
      : RUNNING_HEALTH_TICK_MS;
  const healthEvalOpts = {
    ...(typeof options?.stallThresholdMs === "number" ? { stallThresholdMs: options.stallThresholdMs } : {}),
    ...(typeof options?.clientToolStallMs === "number" ? { clientToolStallMs: options.clientToolStallMs } : {}),
  };

  try {
    while (!signal.aborted) {
      let ctx;
      try {
        ctx = await connectWithVersionCheck({
          requireKnownForWrite: false,
          initialSubscriptions: [],
          includeCodeVersion: false,
          endpointOptions,
        });
      } catch (err) {
        if (!isHostUnavailableError(err)) {
          throw err;
        }
        if (signal.aborted) return;
        consecutiveFailures += 1;
        if (consecutiveFailures > maxAttempts) {
          await push({
            type: "disconnected",
            reason: safeErrorMessage(err),
            reconnecting: false,
            attempt: maxAttempts,
            maxAttempts,
            updatedAt: new Date().toISOString(),
          });
          await waitForAbort(signal);
          return;
        }
        const delayMs = backoffMs[Math.min(consecutiveFailures - 1, backoffMs.length - 1)];
        if (
          hasEmittedInitialSnapshot &&
          consecutiveFailures === 1 &&
          maxAttempts >= 1
        ) {
          const slept = await sleepWithAbort(
            Math.min(FAST_RECOVERY_RETRY_MS, delayMs),
            signal,
          );
          if (!slept) return;
          continue;
        }
        await push({
          type: "disconnected",
          reason: safeErrorMessage(err),
          reconnecting: true,
          retryInMs: delayMs,
          attempt: consecutiveFailures,
          maxAttempts,
          updatedAt: new Date().toISOString(),
        });
        const slept = await sleepWithAbort(delayMs, signal);
        if (!slept) return;
        continue;
      }

      if (signal.aborted) {
        ctx.client?.close();
        return;
      }

      if (ctx.fallback || !ctx.client) {
        ctx.client?.close();
        const res = await fetchSessionDetail(input.sessionUri, {
          turns: input.maxTurns,
          chat: input.chatUri ?? undefined,
          endpointOptions,
        });
        if (!signal.aborted) {
          const fbNowMs = nowFn();
          const fbPeerCtx = computePeerSessionHealthContext(
            res.sessions,
            {
              resource: res.detail.resource,
              folder: res.detail.folder,
              workspaceless: res.detail.workspaceless,
            },
            fbNowMs,
            { ...healthEvalOpts, authoritativeHost: false },
          );
          const fullDetail = mapSessionDetail(res.detail, null, {
            ...healthEvalOpts,
            nowMs: fbNowMs,
            authoritativeHost: false,
            agyRuns: fbPeerCtx.agyRuns,
            allowDirectDiskLookup: true,
            excludedAgyRunIds: fbPeerCtx.excludedAgyRunIds,
            sameFolderActiveSessionCount: fbPeerCtx.sameFolderActiveSessionCount,
          });
          rememberLiveChatDetail(fullDetail, fbNowMs);
          await push({
            type: "snapshot",
            detail:
              input.delivery === "progressive-v2"
                ? compactChatDetailForTransport(fullDetail)
                : fullDetail,
            fallback: true,
            versionWarning: res.versionWarning,
            updatedAt: new Date(fbNowMs).toISOString(),
          });
        }
        await waitForAbort(signal);
        return;
      }

      const client: AhpClient = ctx.client;
      let subscribedChatUri: string | null = null;
      let deltaTimer: ReturnType<typeof setTimeout> | null = null;
      let resyncTimer: ReturnType<typeof setTimeout> | null = null;
      let resyncNeeded = false;
      let healthTickTimer: ReturnType<typeof setInterval> | null = null;
      let pinSyncTimer: ReturnType<typeof setInterval> | null = null;
      let inputPushRetryCoordinator: InputPushRetryCoordinator | null = null;
      let completeRetryTimer: ReturnType<typeof setTimeout> | null = null;
      let attemptClosed = false;
      let closedEarly = false;
      let liveMutationSeq = 0;
      let snapshotSeq = 0;
      let resyncRetriesInBurst = 0;
      const streamId = progressiveDelivery ? randomUUID() : undefined;
      let sentDetail: SessionDetail | null = null;
      let queuedFrame: Extract<ChatWatchEvent, { type: "snapshot" }> | null = null;
      let previewDelivery: Promise<void> | undefined;
      let frameDelivery: Promise<void> | undefined;
      let lastPreviewRevision: string | null | undefined;
      let lastPreviewTurn: Turn | undefined;

      const clearInputRetryTimer = () => {
        inputPushRetryCoordinator?.cancel();
      };

      const clearCompleteRetryTimer = () => {
        if (completeRetryTimer !== null) {
          clearWatchTimer(completeRetryTimer);
          completeRetryTimer = null;
        }
      };

      const closeAttempt = () => {
        if (attemptClosed) return;
        attemptClosed = true;
        if (deltaTimer) {
          clearTimeout(deltaTimer);
          deltaTimer = null;
        }
        if (resyncTimer) {
          clearTimeout(resyncTimer);
          resyncTimer = null;
        }
        resyncNeeded = false;
        if (healthTickTimer) {
          clearInterval(healthTickTimer);
          healthTickTimer = null;
        }
        if (pinSyncTimer) {
          clearInterval(pinSyncTimer);
          pinSyncTimer = null;
        }
        clearInputRetryTimer();
        clearCompleteRetryTimer();
        if (subscribedChatUri) {
          try { client.unsubscribe(subscribedChatUri); } catch {}
        }
        try { client.unsubscribe(input.sessionUri); } catch {}
        try { client.close(); } catch {}
      };
      activeCleanup = closeAttempt;

      // Coalesce updates behind an in-flight write; derive each delta from the
      // last delivered state, not from an intermediate state we skipped.
      const sendQueuedFrame = async () => {
        try {
          if (previewDelivery) await previewDelivery;
          while (queuedFrame && !attemptClosed && !signal.aborted) {
            const frame = queuedFrame;
            queuedFrame = null;
            const delta =
              sentDetail && streamId
                ? input.delivery === "progressive-v2"
                  ? diffChatWindowPatched(sentDetail, frame.detail)
                  : diffChatWindow(sentDetail, frame.detail)
                : null;
            const nextSeq = snapshotSeq + 1;
            try {
              await push(delta && streamId ? {
                type: "delta",
                streamId,
                baseSeq: snapshotSeq,
                snapshotSeq: nextSeq,
                updatedAt: frame.updatedAt,
                ...delta,
              } : { ...frame, snapshotSeq: nextSeq, streamId });
              sentDetail = frame.detail;
              snapshotSeq = nextSeq;
            } catch (error) {
              if (!attemptClosed && !signal.aborted) {
                console.warn("[vscode-chat-bridge] Chat stream frame delivery failed:", error instanceof Error ? error.name : "unknown");
                closeAttempt();
              }
            }
          }
        } finally {
          frameDelivery = undefined;
        }
      };

      let disconnectReason: string | null = null;
      const bufferedEnvelopes: LiveAhpActionEnvelope[] = [];
      const bufferedMutationEvents: ChatMutationChangeEvent[] = [];
      let liveReady = false;
      let mutationReady = false;
      let handleLiveEnvelope: ((env: LiveAhpActionEnvelope) => void) | null = null;
      let handleMutationChange: ((event: ChatMutationChangeEvent) => void) | null = null;

      const offEarlyClose = client.onClose(() => {
        closedEarly = true;
      });
      const offNotif = client.onNotification((msg) => {
        if (msg.method !== "action" || !msg.params) return;
        const env = asAhpActionEnvelope(msg.params);
        if (!env) return;
        if (!liveReady) {
          bufferedEnvelopes.push(env);
        } else {
          handleLiveEnvelope?.(env);
        }
      });
      const offMutation = subscribeChatMutationChanges((event) => {
        if (event.sessionUri !== input.sessionUri) return;
        if (!mutationReady) {
          bufferedMutationEvents.push(event);
          if (bufferedMutationEvents.length > 64) {
            bufferedMutationEvents.shift();
          }
          return;
        }
        handleMutationChange?.(event);
      });

      try {
        let previewSent = false;
        const emitPreview = (preview: ChatPreview) => {
          if (previewSent || hasEmittedInitialSnapshot || attemptClosed || signal.aborted) return;
          previewSent = true;
          previewDelivery = push({ type: "preview", preview }).catch((error: unknown) => {
            if (!attemptClosed && !signal.aborted) {
              console.warn("[vscode-chat-bridge] Chat preview delivery failed:", error instanceof Error ? error.name : "unknown");
            }
          });
        };
        const initial = await buildDetailSnapshotOnClient(
          client,
          input.sessionUri,
          input.chatUri,
          input.maxTurns,
          { ...healthEvalOpts, nowMs: nowFn() },
          progressiveDelivery ? {
            onSummary: async (summary) => {
              if (classifyStatus(summary.status).isArchived) return;
              const preview =
                findChatPreview(ctx.endpoint, summary, input.chatUri, nowFn()) ??
                await restoreChatPreviewFromSdk(
                  ctx.endpoint,
                  summary,
                  input.chatUri,
                  nowFn(),
                );
              if (preview) emitPreview(preview);
            },
            onPreview: emitPreview,
          } : undefined,
        );
        if (signal.aborted) {
          closeAttempt();
          return;
        }

        consecutiveFailures = 0;
        let liveDetail = initial.detail;
        subscribedChatUri = initial.subscribedChatUri;
        let liveSameFolderActiveCount = initial.sameFolderActiveSessionCount;
        let liveExcludedAgyRunIds = initial.excludedAgyRunIds;
        let livePeerContextAtMs = nowFn();

        const resolveEffectiveSameFolderCount = (atMs: number): number => {
          const observed = getObservedSameFolderActiveCount(
            liveDetail.folder,
            liveDetail.workspaceless,
            livePeerContextAtMs,
            atMs,
          );
          return observed ?? liveSameFolderActiveCount;
        };

        const resolveEffectiveReadAfterHostEvent = (
          detail: SessionDetail,
          hostIsRead: boolean,
        ): boolean => {
          const uiState = readUiState();
          const inFlight = getInFlightReadMutation(detail.resource);
          const hostStatus = hostIsRead
            ? (detail.status | SessionStatus.IsRead)
            : (detail.status & ~SessionStatus.IsRead);
          return resolveEffectiveSessionReadState({
            hostStatusBits: hostStatus,
            modifiedAt: detail.sessionModifiedAt ?? detail.modifiedAt ?? null,
            override: uiState?.readStateOverrides?.[detail.resource] ?? null,
            authoritativeHost: detail.source === "ahp",
            inFlightIsRead: inFlight ? inFlight.targetIsRead : null,
          });
        };

        const withEffectiveReadState = (
          detail: SessionDetail,
          isRead: boolean,
        ): SessionDetail => ({
          ...detail,
          isRead,
          status: isRead
            ? detail.status | SessionStatus.IsRead
            : detail.status & ~SessionStatus.IsRead,
        });

        // Replay any action notifications that arrived while building the initial snapshot,
        // skipping envelopes already incorporated in the snapshot's serverSeq so text deltas
        // cannot be duplicated on connect.
        let bufferedNeedsResync = false;
        for (const env of bufferedEnvelopes.splice(0, bufferedEnvelopes.length)) {
          if (typeof env.serverSeq === "number") {
            if (
              env.channel === liveDetail.chatUri &&
              initial.chatSnapshotServerSeq !== null &&
              env.serverSeq <= initial.chatSnapshotServerSeq
            ) {
              continue;
            }
            if (
              env.channel === liveDetail.resource &&
              initial.sessionSnapshotServerSeq !== null &&
              env.serverSeq <= initial.sessionSnapshotServerSeq
            ) {
              continue;
            }
          }
          if (
            env.channel === liveDetail.resource &&
            env.action?.type === ActionType.SessionIsReadChanged &&
            typeof env.action.isRead === "boolean" &&
            !getInFlightReadMutation(liveDetail.resource)
          ) {
            reconcileHostReadStateOverride(
              liveDetail.resource,
              env.action.isRead,
              liveDetail.sessionModifiedAt ?? liveDetail.modifiedAt ?? null,
            );
          }
          const { detail: appliedDetail, outcome } = applyAhpActionToDetail(liveDetail, env);
          const nextDetail =
            env.channel === liveDetail.resource &&
            env.action?.type === ActionType.SessionIsReadChanged &&
            typeof env.action.isRead === "boolean"
              ? withEffectiveReadState(
                  appliedDetail,
                  resolveEffectiveReadAfterHostEvent(liveDetail, env.action.isRead),
                )
              : appliedDetail;
          if (outcome.changed) {
            liveDetail = nextDetail;
          }
          if (outcome.needsResync) {
            bufferedNeedsResync = true;
          }
        }

        let lastPushedSnapshotFp: string | null = null;
        const initialLastTurn =
          liveDetail.turns.length > 0 ? liveDetail.turns[liveDetail.turns.length - 1] : undefined;
        const initialCompletedTurnId: string | null =
          initialLastTurn && initialLastTurn.state === "complete" ? initialLastTurn.id : null;
        let observedRunningTurnId: string | null =
          initialLastTurn && initialLastTurn.state === "running" ? initialLastTurn.id : null;
        let awaitingPostIntermediateTurn = false;
        let suppressedIntermediateTurnId: string | null = null;
        let inFlightCompleteTurnId: string | null = null;

        const refreshHealthTickBinding = () => {
          const needsTick =
            liveDetail.statusKey !== "input" &&
            (liveDetail.statusKey === "running" ||
              liveDetail.health?.state === "delegated_running" ||
              liveDetail.health?.state === "background_waiting");
          if (needsTick && !healthTickTimer && !attemptClosed && !signal.aborted) {
            healthTickTimer = setInterval(() => {
              if (attemptClosed || signal.aborted) return;
              const tickNowMs = nowFn();
              const prevFp = healthFingerprint(liveDetail);
              const nextHealth = evaluateDetailHealth(liveDetail, {
                ...healthEvalOpts,
                nowMs: tickNowMs,
                excludedAgyRunIds: liveExcludedAgyRunIds,
                sameFolderActiveSessionCount: resolveEffectiveSameFolderCount(tickNowMs),
              });
              const candidate = { ...liveDetail, health: nextHealth };
              if (healthFingerprint(candidate) !== prevFp) {
                liveDetail = candidate;
                if (
                  nextHealth.state === "stalled" ||
                  nextHealth.state === "stalled_client_tool" ||
                  nextHealth.state === "interrupted"
                ) {
                  void notifyHealthTransitionWithDiagnostic(liveDetail, nextHealth, {
                    source: "live_tick",
                    nowMs: nowFn(),
                    onDiagnostic: options?.onDiagnostic,
                  });
                }
                emitSnapshot(false);
              } else if (
                nextHealth.state === "stalled" ||
                nextHealth.state === "stalled_client_tool" ||
                nextHealth.state === "interrupted"
              ) {
                // Allow bounded retry if a previous delivery attempt failed transiently;
                // already-delivered/queued alerts return suppressed_deduped in O(1).
                void notifyHealthTransitionWithDiagnostic(liveDetail, nextHealth, {
                  source: "live_tick",
                  nowMs: nowFn(),
                  onDiagnostic: options?.onDiagnostic,
                });
              }
            }, healthTickMs);
            healthTickTimer.unref?.();
          } else if (!needsTick && healthTickTimer) {
            clearInterval(healthTickTimer);
            healthTickTimer = null;
          }
        };

        inputPushRetryCoordinator = createInputPushRetryCoordinator({
          resolveDetail: async () => liveDetail,
          isCancelled: () => attemptClosed || signal.aborted,
          nowMs: nowFn,
          setTimer: setWatchTimer,
          clearTimer: clearWatchTimer,
          retryCooldownMs: inputRetryDelayMs,
          maxAttempts: inputMaxAttempts,
          onDiagnostic: options?.onDiagnostic,
        });

        const triggerTurnCompletePush = (source: HealthNotifySource, expectedTurnId: string) => {
          clearCompleteRetryTimer();
          if (attemptClosed || signal.aborted || resyncNeeded) return;
          const curLastTurn =
            liveDetail.turns.length > 0 ? liveDetail.turns[liveDetail.turns.length - 1] : undefined;
          if (!curLastTurn || curLastTurn.id !== expectedTurnId || curLastTurn.state !== "complete") {
            return;
          }
          if (inFlightCompleteTurnId === expectedTurnId) return;
          inFlightCompleteTurnId = expectedTurnId;

          const settleCompleteOutcome = (
            decision: HealthNotifyDiagnostic["decision"],
            attempts: number,
          ) => {
            if (inFlightCompleteTurnId === expectedTurnId) {
              inFlightCompleteTurnId = null;
            }
            if (attemptClosed || signal.aborted) return;
            const latestTurn =
              liveDetail.turns.length > 0 ? liveDetail.turns[liveDetail.turns.length - 1] : undefined;
            if (!latestTurn || latestTurn.id !== expectedTurnId || latestTurn.state !== "complete") {
              return;
            }
            if (
              decision === "suppressed_intermediate_stage" ||
              decision === "suppressed_waiting_input" ||
              decision === "suppressed_not_running"
            ) {
              // Keep observedRunningTurnId and arm post-intermediate wakeup tracking so the
              // true final turn (or subchat input/work drain without a new root turn) still notifies reliably.
              awaitingPostIntermediateTurn = true;
              suppressedIntermediateTurnId = expectedTurnId;
              return;
            }
            if (
              (decision === "push_failed" || decision === "suppressed_retry_backoff") &&
              attempts < inputMaxAttempts
            ) {
              clearCompleteRetryTimer();
              const handle = setWatchTimer(() => {
                completeRetryTimer = null;
                triggerTurnCompletePush("live_tick", expectedTurnId);
              }, inputRetryDelayMs);
              (handle as { unref?: () => void })?.unref?.();
              completeRetryTimer = handle;
              return;
            }
            if (observedRunningTurnId === expectedTurnId) {
              observedRunningTurnId = null;
            }
            awaitingPostIntermediateTurn = false;
            suppressedIntermediateTurnId = null;
          };

          void notifyFinalTurnCompleteWithDiagnostic(liveDetail, {
            source,
            nowMs: nowFn(),
            maxAttempts: inputMaxAttempts,
            retryCooldownMs: inputRetryDelayMs,
            onDiagnostic: options?.onDiagnostic,
          }).then((res) => {
            if (attemptClosed || signal.aborted) {
              if (inFlightCompleteTurnId === expectedTurnId) {
                inFlightCompleteTurnId = null;
              }
              return;
            }
            if (res.diagnostic.decision === "suppressed_in_flight" && res.inFlightPromise) {
              void res.inFlightPromise.then((ownerRes) => {
                settleCompleteOutcome(
                  ownerRes.diagnostic.decision,
                  ownerRes.diagnostic.attempt ?? 0,
                );
              });
              return;
            }
            settleCompleteOutcome(res.diagnostic.decision, res.diagnostic.attempt ?? 0);
          });
        };

        const emitSnapshot = (reevalHealth = true, force = false, suppressNotify = false) => {
          if (attemptClosed || signal.aborted) return;
          const notifySource: HealthNotifySource = hasEmittedInitialSnapshot ? "live_transition" : "live_initial";
          const uiState = readUiState();
          const inFlightRead = getInFlightReadMutation(liveDetail.resource);
          const effectiveIsRead = resolveEffectiveSessionReadState({
            hostStatusBits: liveDetail.status,
            modifiedAt: liveDetail.sessionModifiedAt ?? liveDetail.modifiedAt ?? null,
            override: uiState?.readStateOverrides?.[liveDetail.resource] ?? null,
            authoritativeHost: liveDetail.source === "ahp",
            inFlightIsRead: inFlightRead ? inFlightRead.targetIsRead : null,
          });
          liveDetail = withEffectiveReadState(liveDetail, effectiveIsRead);
          if (reevalHealth) {
            const evalNowMs = nowFn();
            const nextHealth = evaluateDetailHealth(liveDetail, {
              ...healthEvalOpts,
              nowMs: evalNowMs,
              excludedAgyRunIds: liveExcludedAgyRunIds,
              sameFolderActiveSessionCount: resolveEffectiveSameFolderCount(evalNowMs),
            });
            const isPrimary =
              !liveDetail.defaultChat || !liveDetail.chatUri || liveDetail.chatUri === liveDetail.defaultChat;
            const nextActive = computeSessionOngoing({
              statusKey: liveDetail.statusKey,
              chats: liveDetail.chats,
              health: nextHealth,
              hasPendingInput: liveDetail.inputNeeded.length > 0,
              hasBackgroundWork: (liveDetail.backgroundWork?.length ?? 0) > 0,
              authoritativePrimaryChat: isPrimary
                ? {
                    chatUri: liveDetail.chatUri,
                    hasActiveTurn: liveDetail.turns.some((t) => t.state === "running"),
                    lastTurnState:
                      liveDetail.turns.length > 0
                        ? liveDetail.turns[liveDetail.turns.length - 1].state
                        : null,
                  }
                : null,
            });
            liveDetail = reconcileSessionDetailTerminalStatus({
              ...liveDetail,
              active: nextActive,
              health: nextHealth,
            });
            // Cancel watchdog when the chat is no longer running (unless resync is pending or still waiting on attached background/delegated work)
            const lastTurn = liveDetail.turns.length > 0 ? liveDetail.turns[liveDetail.turns.length - 1] : undefined;
            if (lastTurn?.state === "running") {
              observedRunningTurnId = lastTurn.id;
              suppressedIntermediateTurnId = null;
              inFlightCompleteTurnId = null;
              clearCompleteRetryTimer();
            } else if (lastTurn?.state === "error" || lastTurn?.state === "cancelled") {
              observedRunningTurnId = null;
              awaitingPostIntermediateTurn = false;
              suppressedIntermediateTurnId = null;
              inFlightCompleteTurnId = null;
              clearCompleteRetryTimer();
            }
            const hasAttachedBg = (liveDetail.backgroundWork?.length ?? 0) > 0;
            const hasQueuedPending = (liveDetail.pendingMessages?.length ?? 0) > 0;
            const subchatActivity = inspectNonArchivedSubchatActivity(liveDetail);
            const hasLiveDelegation =
              nextHealth.state === "delegated_running" ||
              nextHealth.state === "background_waiting" ||
              Boolean(nextHealth.agyRun?.alive);
            if (
              !resyncNeeded &&
              !hasAttachedBg &&
              !hasQueuedPending &&
              !hasLiveDelegation &&
              !subchatActivity.hasRunningSubchat &&
              !subchatActivity.hasInputSubchat &&
              (liveDetail.statusKey !== "running" || lastTurn?.state !== "running")
            ) {
              cancelTurnWatchdog(liveDetail.resource);
            }
            if (
              !suppressNotify &&
              (nextHealth.state === "stalled" ||
                nextHealth.state === "stalled_client_tool" ||
                nextHealth.state === "interrupted")
            ) {
              void notifyHealthTransitionWithDiagnostic(liveDetail, nextHealth, {
                source: notifySource,
                nowMs: nowFn(),
                onDiagnostic: options?.onDiagnostic,
              });
            } else if (
              !suppressNotify &&
              notifySource === "live_transition" &&
              !resyncNeeded &&
              lastTurn?.state === "complete" &&
              (observedRunningTurnId === lastTurn.id ||
                (awaitingPostIntermediateTurn && lastTurn.id !== initialCompletedTurnId))
            ) {
              const isStillRunningSessionWithoutChatList =
                liveDetail.chats.length === 0 && liveDetail.statusKey === "running";
              const stillIntermediate =
                hasAttachedBg ||
                hasQueuedPending ||
                hasLiveDelegation ||
                subchatActivity.hasRunningSubchat ||
                subchatActivity.hasInputSubchat ||
                liveDetail.statusKey === "input" ||
                liveDetail.inputNeeded.length > 0 ||
                isStillRunningSessionWithoutChatList;
              if (!stillIntermediate || suppressedIntermediateTurnId !== lastTurn.id) {
                if (!stillIntermediate && suppressedIntermediateTurnId === lastTurn.id) {
                  suppressedIntermediateTurnId = null;
                }
                triggerTurnCompletePush("live_transition", lastTurn.id);
              }
            }
          } else if (liveDetail.isRead !== effectiveIsRead) {
            liveDetail = { ...liveDetail, isRead: effectiveIsRead };
          }
          // Push phone notification when a chat transitions into waiting-for-input
          // with bounded subscription-scoped retries on transient push failure.
          // Initial mount NEVER emits a historical push.
          if (liveDetail.statusKey === "input" && liveDetail.inputNeeded.length > 0) {
            const inputSig = waitingInputSignature(liveDetail);
            if (notifySource === "live_initial") {
              // The in-process attention watch and detail mount recover a missed initial
              // transition; persisted delivery keys suppress only exact repeats.
              activeInputNotifySig = inputSig;
              inputPushRetryCoordinator?.trigger("live_initial", inputSig);
            } else if (inputSig !== activeInputNotifySig) {
              activeInputNotifySig = inputSig;
              inputPushRetryCoordinator?.trigger("live_transition", inputSig);
            }
          } else {
            activeInputNotifySig = "";
            clearInputRetryTimer();
          }
          hasEmittedInitialSnapshot = true;
          refreshHealthTickBinding();
          const snapFp = detailSnapshotFingerprint(liveDetail, false, null);
          if (!force && lastPushedSnapshotFp !== null && snapFp === lastPushedSnapshotFp) {
            return;
          }
          lastPushedSnapshotFp = snapFp;
          rememberLiveChatDetail(liveDetail, nowFn());
          const completedReply = lastCompletedReply(liveDetail.turns);
          if (lastPreviewTurn !== completedReply || lastPreviewRevision !== liveDetail.sessionModifiedAt || liveDetail.isArchived) {
            lastPreviewTurn = completedReply;
            lastPreviewRevision = liveDetail.sessionModifiedAt;
            rememberChatPreview(ctx.endpoint, liveDetail, projectChatPreview(liveDetail, completedReply), nowFn());
          }
          const frame = {
            type: "snapshot",
            detail:
              input.delivery === "progressive-v2"
                ? compactChatDetailForTransport(liveDetail)
                : liveDetail,
            fallback: false,
            versionWarning: null,
            updatedAt: new Date(nowFn()).toISOString(),
          } as const;
          if (streamId) {
            queuedFrame = frame;
            frameDelivery ??= Promise.resolve().then(sendQueuedFrame);
            return;
          }
          snapshotSeq += 1;
          void push({
            ...frame,
            snapshotSeq,
          }).catch(() => {
            // Ignore push error if subscription aborted concurrently
          });
        };

        const scheduleDeltaEmit = () => {
          if (deltaTimer || attemptClosed || signal.aborted) return;
          deltaTimer = setTimeout(() => {
            deltaTimer = null;
            emitSnapshot(true);
          }, DELTA_THROTTLE_MS);
        };

        const scheduleAuthoritativeResync = (fromRetry = false) => {
          if (attemptClosed || signal.aborted || !resyncNeeded) return;
          if (!fromRetry) {
            resyncRetriesInBurst = 0;
          }
          if (resyncTimer) {
            clearTimeout(resyncTimer);
            resyncTimer = null;
          }
          const lastLiveTurn =
            liveDetail.turns.length > 0 ? liveDetail.turns[liveDetail.turns.length - 1] : undefined;
          const resyncDelayMs = fromRetry
            ? 240
            : lastLiveTurn?.state === "complete"
              ? 40
              : 180;
          resyncTimer = setTimeout(() => {
            resyncTimer = null;
            if (attemptClosed || signal.aborted || !resyncNeeded) return;
            const startedSeq = liveMutationSeq;
            resyncNeeded = false;
            const prevChatUri = subscribedChatUri;
            void buildDetailSnapshotOnClient(
              client,
              input.sessionUri,
              liveDetail.chatUri,
              input.maxTurns,
              { ...healthEvalOpts, nowMs: nowFn() },
            )
              .then((fresh) => {
                if (attemptClosed || signal.aborted) return;
                if (liveMutationSeq !== startedSeq) {
                  // A live mutation raced with the resync fetch; retry once settled
                  // (bounded per burst) instead of silently dropping reconciliation.
                  if (resyncNeeded || resyncRetriesInBurst < 3) {
                    resyncNeeded = true;
                    resyncRetriesInBurst += 1;
                    scheduleAuthoritativeResync(true);
                  }
                  return;
                }
                resyncRetriesInBurst = 0;
                const keepActivity =
                  fresh.detail.statusKey === "running" || fresh.detail.statusKey === "input"
                    ? (fresh.detail.activity ?? liveDetail.activity)
                    : null;
                if (prevChatUri && fresh.subscribedChatUri && prevChatUri !== fresh.subscribedChatUri) {
                  try { client.unsubscribe(prevChatUri); } catch {}
                }
                liveDetail = {
                  ...mergeAuthoritativeResyncDetail(liveDetail, fresh.detail),
                  activity: keepActivity,
                };
                subscribedChatUri = fresh.subscribedChatUri;
                liveSameFolderActiveCount = fresh.sameFolderActiveSessionCount;
                liveExcludedAgyRunIds = fresh.excludedAgyRunIds;
                livePeerContextAtMs = nowFn();
                emitSnapshot(true);
              })
              .catch((error) => {
                if (attemptClosed || signal.aborted) return;
                if (resyncRetriesInBurst < 3) {
                  resyncNeeded = true;
                  resyncRetriesInBurst += 1;
                  scheduleAuthoritativeResync(true);
                } else {
                  console.warn(
                    "[vscode-chat-bridge] Authoritative chat resync failed after retry budget:",
                    error instanceof Error ? error.name : "unknown",
                  );
                }
              });
          }, resyncDelayMs);
          resyncTimer.unref?.();
        };

        handleLiveEnvelope = (env: LiveAhpActionEnvelope) => {
          let hostReadChanged: boolean | null = null;
          if (
            env.channel === liveDetail.resource &&
            env.action?.type === ActionType.SessionIsReadChanged &&
            typeof env.action.isRead === "boolean" &&
            !env.rejectionReason &&
            !getInFlightReadMutation(liveDetail.resource)
          ) {
            hostReadChanged = env.action.isRead;
            reconcileHostReadStateOverride(
              liveDetail.resource,
              env.action.isRead,
              liveDetail.sessionModifiedAt ?? liveDetail.modifiedAt ?? null,
            );
          }
          const { detail: appliedDetail, outcome } = applyAhpActionToDetail(liveDetail, env);
          const nextDetail =
            hostReadChanged !== null
              ? withEffectiveReadState(
                  appliedDetail,
                  (hostReadChanged = resolveEffectiveReadAfterHostEvent(
                    liveDetail,
                    hostReadChanged,
                  )),
                )
              : appliedDetail;
          if (hostReadChanged !== null) {
            emitReadStateChange({
              sessionUri: liveDetail.resource,
              isRead: hostReadChanged,
              hostSynced: true,
            });
          }
          if (!outcome.changed) {
            if (hostReadChanged !== null && liveDetail.isRead !== hostReadChanged) {
              liveDetail = withEffectiveReadState(liveDetail, hostReadChanged);
              emitSnapshot(false, true, true);
            }
            if (outcome.needsResync) {
              resyncNeeded = true;
              scheduleAuthoritativeResync();
            }
            return;
          }
          liveMutationSeq += 1;
          liveDetail = nextDetail;
          if (outcome.needsResync) {
            resyncNeeded = true;
          }
          if (outcome.immediate) {
            if (deltaTimer) {
              clearTimeout(deltaTimer);
              deltaTimer = null;
            }
            emitSnapshot(true);
          } else {
            scheduleDeltaEmit();
          }
          if (resyncNeeded) {
            scheduleAuthoritativeResync();
          }
        };
        liveReady = true;

        const applyLiveMutation = (
          event: ChatMutationChangeEvent,
          emitChange: boolean,
        ) => {
          if (attemptClosed || signal.aborted) return;
          if (
            event.sessionUri !== liveDetail.resource ||
            (event.chatUri && liveDetail.chatUri && event.chatUri !== liveDetail.chatUri)
          ) {
            return;
          }
          liveMutationSeq += 1;
          const { detail: nextDetail, changed } = applyChatMutationChangeToDetail(
            liveDetail,
            event,
          );
          if (changed) {
            liveDetail = nextDetail;
            if (deltaTimer) {
              clearTimeout(deltaTimer);
              deltaTimer = null;
            }
            if (emitChange) {
              emitSnapshot(true, false, true);
            }
          }
          resyncNeeded = true;
          if (emitChange) {
            scheduleAuthoritativeResync();
          }
        };
        handleMutationChange = (event) => applyLiveMutation(event, true);
        mutationReady = true;
        for (const event of bufferedMutationEvents.splice(0)) {
          applyLiveMutation(event, false);
        }

        if (bufferedNeedsResync) {
          resyncNeeded = true;
        }
        emitSnapshot(true, true);
        if (resyncNeeded) {
          scheduleAuthoritativeResync();
        }
        pinSyncTimer = setInterval(() => {
          if (attemptClosed || signal.aborted) return;
          const hostPinnedSessions = readVscodeAgentPinnedSessionsReadOnly();
          reconcileHostPinStateOverrides(hostPinnedSessions);
          const pinState = resolveSessionPinState(
            liveDetail.resource,
            readUiState(),
            hostPinnedSessions,
          );
          if (
            pinState.isPinned === liveDetail.isPinned &&
            pinState.pinSource === liveDetail.pinSource
          ) {
            return;
          }
          liveDetail = {
            ...liveDetail,
            isPinned: pinState.isPinned,
            pinSource: pinState.pinSource,
          };
          emitSnapshot(false, false, true);
        }, Math.max(10, options?.pinSyncTickMs ?? PIN_SYNC_POLL_MS));
        pinSyncTimer.unref?.();

        disconnectReason = await new Promise<string | null>((resolve) => {
          if (attemptClosed || signal.aborted) {
            resolve(null);
            return;
          }
          if (closedEarly || client.closed) {
            resolve("与 VS Code Agent Host 的连接已断开");
            return;
          }
          let settled = false;
          const finish = (reason: string | null) => {
            if (settled) return;
            settled = true;
            offAck();
            offRead();
            offPin();
            offPending();
            mutationReady = false;
            handleMutationChange = null;
            offMutation();
            offClose();
            signal.removeEventListener("abort", onAbort);
            resolve(reason);
          };
          const onAbort = () => finish(null);
          const offPending = subscribePendingMessageChanges((ev) => {
            if (attemptClosed || signal.aborted) return;
            const { detail: nextDetail, changed } = applyPendingMessageChangeToDetail(liveDetail, ev);
            if (!changed) return;
            liveMutationSeq += 1;
            liveDetail = nextDetail;
            if (deltaTimer) {
              clearTimeout(deltaTimer);
              deltaTimer = null;
            }
            emitSnapshot(true);
          });
          const offAck = subscribeFailureAckChanges((ev) => {
            if (attemptClosed || signal.aborted) return;
            if (ev.sessionUri !== liveDetail.resource) return;
            emitSnapshot(true, false, true);
          });
          const offRead = subscribeReadStateChanges((ev) => {
            if (attemptClosed || signal.aborted) return;
            if (ev.sessionUri !== liveDetail.resource) return;
            if (
              ev.hostSynced === true &&
              typeof ev.isRead === "boolean" &&
              liveDetail.source === "ahp"
            ) {
              const baseBits =
                liveDetail.status === 0 && !ev.isRead ? SessionStatus.Idle : liveDetail.status;
              const nextBits = ev.isRead
                ? (baseBits | SessionStatus.IsRead)
                : (baseBits & ~SessionStatus.IsRead);
              if (nextBits !== liveDetail.status || liveDetail.isRead !== ev.isRead) {
                const next = { ...liveDetail };
                setDetailStatus(next, nextBits);
                next.isRead = ev.isRead;
                liveDetail = next;
              }
            }
            emitSnapshot(false, false, true);
          });
          const offPin = subscribePinStateChanges((ev) => {
            if (attemptClosed || signal.aborted) return;
            if (ev.sessionUri !== liveDetail.resource) return;
            const nextPinSource = ev.pinSource;
            liveDetail = {
              ...liveDetail,
              isPinned: ev.isPinned,
              pinSource: nextPinSource,
            };
            emitSnapshot(false, false, true);
          });
          const offClose = client.onClose(() => {
            finish(signal.aborted ? null : "与 VS Code Agent Host 的连接已断开");
          });
          signal.addEventListener("abort", onAbort, { once: true });
        });
      } catch (err) {
        closeAttempt();
        activeCleanup = null;
        if (!isHostUnavailableError(err)) {
          throw err;
        }
        disconnectReason = safeErrorMessage(err);
      } finally {
        offNotif();
        offEarlyClose();
        offMutation();
        closeAttempt();
        activeCleanup = null;
      }

      if (signal.aborted) return;

      // Close the previous delivery before announcing a disconnect or opening a new stream.
      await (frameDelivery ?? previewDelivery);
      if (signal.aborted) return;

      consecutiveFailures += 1;
      const reason = disconnectReason || "与 VS Code Agent Host 的连接已断开";
      const nextDelayMs = backoffMs[Math.min(consecutiveFailures - 1, backoffMs.length - 1)];
      if (
        hasEmittedInitialSnapshot &&
        consecutiveFailures === 1 &&
        maxAttempts >= 1
      ) {
        const slept = await sleepWithAbort(
          Math.min(FAST_RECOVERY_RETRY_MS, nextDelayMs),
          signal,
        );
        if (!slept) return;
        continue;
      }
      if (consecutiveFailures > maxAttempts) {
        await push({
          type: "disconnected",
          reason,
          reconnecting: false,
          attempt: maxAttempts,
          maxAttempts,
          updatedAt: new Date().toISOString(),
        });
        await waitForAbort(signal);
        return;
      }
      const delayMs = nextDelayMs;
      await push({
        type: "disconnected",
        reason,
        reconnecting: true,
        retryInMs: delayMs,
        attempt: consecutiveFailures,
        maxAttempts,
        updatedAt: new Date().toISOString(),
      });
      const slept = await sleepWithAbort(delayMs, signal);
      if (!slept) return;
    }
  } finally {
    abortAll();
    signal.removeEventListener("abort", abortAll);
    activeClosers.delete(abortAll);
  }
}
