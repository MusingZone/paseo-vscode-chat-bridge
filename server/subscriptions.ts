import type { SubscriptionEvent, SubscriptionInput } from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import {
  collectPendingInputs,
  connectWithVersionCheck,
  extractBackgroundWork,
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
} from "#bridge/format";
import {
  ActionType,
  classifyStatus,
  ROOT_CHANNEL,
  SessionStatus,
  type AhpActionEnvelope,
  type AhpChatSummary,
  type AhpClient,
} from "#bridge/protocol";
import { lookupSessionChatsReadOnly, readSdkTranscript, summarizeToolArgs } from "#bridge/store";
import type {
  AgyRunStatus,
  chatWatchSub,
  PendingMessage,
  SessionDetail,
  SessionSummary,
  sessionsWatchSub,
  ToolCall,
  Turn,
} from "../shared/contracts";
import {
  computeSessionUsage,
  describeInputNeeded,
  isHostUnavailableError,
  mapChatSummary,
  mapSessionDetail,
  mapSessionSummariesWithClaims,
  reconcileListWeakAgyMatches,
  safeErrorMessage,
} from "./bridge-handlers";
import {
  cancelTurnWatchdog,
  collectListExactAgyClaims,
  DEFAULT_CLIENT_TOOL_STALL_MS,
  DEFAULT_MAX_PUSH_ATTEMPTS,
  DEFAULT_PUSH_RETRY_COOLDOWN_MS,
  DEFAULT_STALL_THRESHOLD_MS,
  evaluateDetailHealth,
  getCachedSessionHealthAgeMs,
  getExcludedAgyRunIdsFromClaims,
  notifyHealthTransitionWithDiagnostic,
  notifyInputNeededWithDiagnostic,
  scanRecentAgyRuns,
  type HealthNotifyDiagnostic,
  type HealthNotifySource,
} from "./health-monitor";

const DELTA_THROTTLE_MS = 150;
const LIST_DEBOUNCE_MS = 320;
const RUNNING_HEALTH_TICK_MS = 30_000;
export const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [1500, 3000, 6000, 12000, 20000, 30000];
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 8;

export interface WatchRuntimeOptions {
  endpointOptions?: Record<string, unknown>;
  backoffMs?: readonly number[];
  maxReconnectAttempts?: number;
  healthTickMs?: number;
  stallThresholdMs?: number;
  clientToolStallMs?: number;
  inputRetryDelayMs?: number;
  inputMaxAttempts?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  onDiagnostic?: (diag: HealthNotifyDiagnostic) => void;
}

const activeClosers = new Set<() => void>();

export function closeAllActiveSubscriptions(): void {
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

function asAhpActionEnvelope(params: unknown): AhpActionEnvelope | null {
  if (!isRecord(params)) return null;
  const action = params.action;
  if (!isRecord(action) || typeof action.type !== "string") return null;
  return {
    channel: typeof params.channel === "string" ? params.channel : undefined,
    seq: typeof params.seq === "number" ? params.seq : undefined,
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

function sessionsFingerprint(sessions: readonly SessionSummary[]): string {
  return sessions
    .map((s) =>
      [
        s.resource,
        s.title,
        s.status,
        s.modifiedAt ?? "",
        s.model ?? "",
        s.chatCount,
        s.health?.state ?? "",
        s.health?.label ?? "",
        s.health?.agyRun?.runId ?? "",
        s.health?.agyRun?.alive ? "1" : "0",
        s.health?.agyRun?.status ?? "",
        s.health?.agyRun?.healthState ?? "",
      ].join("~"),
    )
    .join("|");
}

function healthFingerprint(detail: SessionDetail): string {
  const h = detail.health;
  if (!h) return "";
  return [
    h.state,
    h.label,
    h.detail ?? "",
    h.reasonCode ?? "",
    h.agyRun?.runId ?? "",
    h.agyRun?.alive ? "1" : "0",
    h.agyRun?.status ?? "",
    h.agyRun?.healthState ?? "",
    h.agyRun?.updatedAt ?? "",
    h.agyRun?.steps ?? "",
    h.agyRun?.toolSteps ?? "",
    h.agyRun?.warnings?.length ?? 0,
    h.agyRun?.lastLine ?? "",
  ].join("|");
}

// ─── Pure live AHP action reducer for SessionDetail (structural sharing!) ────

export interface ReducerOutcome {
  changed: boolean;
  immediate: boolean;
  needsResync: boolean;
}

function cloneTurn(t: Turn): Turn {
  return {
    ...t,
    toolCalls: t.toolCalls.map((tc) => ({ ...tc })),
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
function cloneMutableRunningTurn(detail: SessionDetail, turnId: string | undefined): Turn {
  const turns = detail.turns.slice();
  const lastIdx = turns.length - 1;
  const last = lastIdx >= 0 ? turns[lastIdx] : undefined;
  if (last && (last.state === "running" || (turnId && last.id === turnId))) {
    const cloned = cloneTurn(last);
    turns[lastIdx] = cloned;
    detail.turns = turns;
    return cloned;
  }
  if (turnId) {
    const foundIdx = turns.findIndex((t) => t.id === turnId);
    if (foundIdx >= 0) {
      const cloned = cloneTurn(turns[foundIdx]);
      turns[foundIdx] = cloned;
      detail.turns = turns;
      return cloned;
    }
  }
  const nextTurnNumber = Math.max(detail.totalTurns, detail.turnOffset + turns.length) + 1;
  detail.totalTurns = nextTurnNumber;
  const created: Turn = {
    id: turnId || `live-${Date.now()}`,
    turnNumber: nextTurnNumber,
    startedAt: new Date().toISOString(),
    userText: "",
    model: detail.model,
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

function setDetailStatus(detail: SessionDetail, bits: number): void {
  const st = classifyStatus(bits);
  detail.status = bits;
  detail.statusKey = st.key;
  detail.statusLabel = st.word;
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

/**
 * Purely applies an AHP `action` envelope onto a structurally shared `SessionDetail`.
 * Preserves object identity for unchanged turns so memoized UI rows never flicker.
 */
export function applyAhpActionToDetail(
  current: SessionDetail,
  envelope: AhpActionEnvelope,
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
        if (title) {
          next.title = title;
          next.modifiedAt = nowIso;
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
        }
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      case ActionType.SessionActivityChanged: {
        next.activity = typeof action.activity === "string" && action.activity.trim() ? action.activity.trim() : null;
        return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
      }
      case ActionType.SessionActiveClientRemoved: {
        const cid = typeof action.clientId === "string" ? action.clientId : "";
        if (cid && Array.isArray(current.activeClients)) {
          next.activeClients = current.activeClients.filter((c) => c.clientId !== cid);
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
        }
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      case ActionType.SessionInputNeededSet: {
        const req = asInputNeededRecord(action.request);
        if (req && req.kind !== "toolClientExecution") {
          const item = describeInputNeeded(req, next.chatUri);
          next.inputNeeded = [...current.inputNeeded];
          upsertInputNeeded(next.inputNeeded, item);
          setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.InputNeeded);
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
          if (next.turns.length > 0) {
            const last = cloneMutableRunningTurn(next, undefined);
            last.inputRequests = [];
          }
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
          next.chats = [...current.chats];
          const idx = next.chats.findIndex((c) => c.resource === mapped.resource);
          if (idx >= 0) next.chats[idx] = mapped;
          else next.chats.push(mapped);
          next.modifiedAt = nowIso;
          return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
        }
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      default:
        if (action.type.startsWith("session/backgroundWork")) {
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
      const id = typeof action.id === "string" ? action.id : "";
      const kind = action.kind === "steering" || action.kind === "queued" ? action.kind : null;
      const msg = isRecord(action.message) ? action.message : null;
      if (!id || !kind || !msg) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const modelObj = isRecord(msg.model) ? msg.model : null;
      const cfgObj = modelObj && isRecord(modelObj.config) ? modelObj.config : null;
      const item: PendingMessage = {
        id,
        kind,
        text: typeof msg.text === "string" ? msg.text : "",
        model: typeof modelObj?.id === "string" ? modelObj.id : null,
        thinking: typeof cfgObj?.thinkingLevel === "string" ? cfgObj.thinkingLevel : null,
      };
      const list = (current.pendingMessages || []).filter((x) => x.id !== id || x.kind === kind);
      if (kind === "steering") {
        const idx = list.findIndex((x) => x.kind === "steering");
        if (idx >= 0) list[idx] = item;
        else list.unshift(item);
      } else {
        const idx = list.findIndex((x) => x.id === id);
        if (idx >= 0) list[idx] = item;
        else list.push(item);
      }
      next.pendingMessages = list;
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatPendingMessageRemoved: {
      const id = typeof action.id === "string" ? action.id : "";
      const kind = action.kind === "steering" || action.kind === "queued" ? action.kind : null;
      const list = (current.pendingMessages || []).filter((x) => {
        if (id && x.id === id) return false;
        if (!id && kind && x.kind === kind) return false;
        return true;
      });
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
      const message = action.message as { text?: string; model?: { id?: string } } | undefined;
      const modelId = message?.model?.id || next.model;
      if (modelId) next.model = modelId;
      const queuedMessageId = typeof action.queuedMessageId === "string" ? action.queuedMessageId : null;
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
            startedAt: typeof action.startedAt === "string" ? action.startedAt : nowIso,
            userText: String(message?.text || "").replace(/\r\n/g, "\n"),
            model: modelId,
            usage: null,
            toolCalls: [],
            assistantParts: [],
            finalAssistantText: "",
            inputRequests: [],
            errors: [],
            state: "running",
          },
        ];
      }
      next.activity = "正在思考…";
      setDetailStatus(next, (next.status & SessionStatus.IsRead) | SessionStatus.InProgress);
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatDelta: {
      const content = typeof action.content === "string" ? action.content : "";
      if (!content) {
        return { detail: current, outcome: { changed: false, immediate: false, needsResync: false } };
      }
      const turn = cloneMutableRunningTurn(next, turnId);
      if (turn.assistantParts.length === 0) {
        turn.assistantParts.push(content);
      } else {
        turn.assistantParts[turn.assistantParts.length - 1] += content;
      }
      recomputeAssistantFinal(turn);
      if (next.statusKey !== "running" && next.statusKey !== "input") {
        setDetailStatus(next, (next.status & SessionStatus.IsRead) | SessionStatus.InProgress);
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
      const turn = cloneMutableRunningTurn(next, turnId);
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
      turn.usage = parsedUsage;
      if (parsedUsage.model) {
        turn.model = parsedUsage.model;
        next.model = parsedUsage.model;
      }
      next.sessionUsage = computeSessionUsage(next.turns);
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: false, needsResync: false } };
    }

    case ActionType.ChatToolCallDelta: {
      const turn = cloneMutableRunningTurn(next, turnId);
      const id = typeof action.toolCallId === "string" ? action.toolCallId : "";
      if (id) {
        const tc = turn.toolCalls.find((x) => x.id === id);
        if (tc) {
          tc.status = "streaming";
        }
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
      if (typeof action.intention === "string" && action.intention.trim()) {
        tc.arg = summarizeToolArgs(action.intention);
      }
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
      if (typeof action.toolInput === "string" && action.toolInput.trim() && !tc.arg) {
        tc.arg = summarizeToolArgs(action.toolInput);
      } else if (inv && !tc.arg) {
        tc.arg = summarizeToolArgs(inv);
      }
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
        if (tc) tc.status = "pending-result-confirmation";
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
        setDetailStatus(next, (next.status & SessionStatus.IsRead) | SessionStatus.InputNeeded);
        next.activity = item.label;
      } else if (tc) {
        tc.status = result?.success === false ? "error" : "completed";
        if (result?.error?.message) {
          tc.errorMessage = String(result.error.message);
        }
        const past = extractStringOrMarkdown(result?.pastTenseMessage);
        if (past && !tc.arg) tc.arg = summarizeToolArgs(past);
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
      setDetailStatus(next, (next.status & SessionStatus.IsRead) | SessionStatus.InputNeeded);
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
        if (next.turns.length > 0) {
          const last = cloneMutableRunningTurn(next, undefined);
          last.inputRequests = [];
        }
        setDetailStatus(next, (next.status & SessionStatus.IsRead) | SessionStatus.InProgress);
        next.activity = null;
      }
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
    }

    case ActionType.ChatActivityChanged: {
      next.activity = typeof action.activity === "string" && action.activity.trim() ? action.activity.trim() : null;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: false } };
    }

    case ActionType.ChatTurnComplete: {
      const turn = cloneMutableRunningTurn(next, turnId);
      turn.state = "complete";
      recomputeAssistantFinal(turn);
      next.inputNeeded = [];
      next.activity = null;
      setDetailStatus(next, (next.status & SessionStatus.IsRead) | SessionStatus.Idle);
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
    }

    case ActionType.ChatTurnCancelled: {
      const turn = cloneMutableRunningTurn(next, turnId);
      turn.state = "cancelled";
      recomputeAssistantFinal(turn);
      next.inputNeeded = [];
      next.activity = null;
      setDetailStatus(next, (next.status & SessionStatus.IsRead) | SessionStatus.Idle);
      next.modifiedAt = nowIso;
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
      setDetailStatus(next, preservedStatusFlags(next.status) | SessionStatus.Error);
      next.modifiedAt = nowIso;
      return { detail: next, outcome: { changed: true, immediate: true, needsResync: true } };
    }

    default:
      if (action.type.startsWith("chat/backgroundWork")) {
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
    const chatUri = s.defaultChat || s.chats.find((c) => c.isDefault)?.resource || s.chats[0]?.resource || null;
    if (!chatUri) continue;
    const cacheAge = getCachedSessionHealthAgeMs(s.resource, nowMs);
    if (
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

  for (const { idx, session, chatUri } of candidates) {
    if (client.closed) break;
    try {
      const chatSub = await client.subscribe(chatUri, { view: { turns: 1 } });
      try {
        const chatState = chatSub?.snapshot?.state as
          | {
              modifiedAt?: string;
              turns?: Array<Record<string, unknown>>;
              activeTurn?: Record<string, unknown>;
              backgroundWork?: unknown[];
            }
          | undefined;
        if (!chatState) continue;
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
            toolCalls: (norm.toolCalls || []).map((tc) => ({
              id: tc.id || "",
              name: tc.name || "tool",
              displayName: tc.displayName || tc.name || "tool",
              arg: tc.arg || "",
              status: tc.status || "completed",
              contributorKind: tc.contributorKind ?? null,
              contributorClientId: tc.contributorClientId ?? null,
              errorMessage: tc.errorMessage ?? null,
            })),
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
            toolCalls: (norm.toolCalls || []).map((tc) => ({
              id: tc.id || "",
              name: tc.name || "tool",
              displayName: tc.displayName || tc.name || "tool",
              arg: tc.arg || "",
              status: tc.status || "completed",
              contributorKind: tc.contributorKind ?? null,
              contributorClientId: tc.contributorClientId ?? null,
              errorMessage: tc.errorMessage ?? null,
            })),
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
        const h = evaluateDetailHealth(probeDetail, {
          nowMs,
          agyRuns,
          excludedAgyRunIds,
          allowDirectDiskLookup: true,
          ...(typeof opts?.stallThresholdMs === "number" ? { stallThresholdMs: opts.stallThresholdMs } : {}),
          ...(typeof opts?.clientToolStallMs === "number" ? { clientToolStallMs: opts.clientToolStallMs } : {}),
        });
        enriched[idx] = {
          ...session,
          health: h.state === "healthy" && !h.agyRun ? null : h,
        };
      } finally {
        try {
          client.unsubscribe(chatUri);
        } catch {
          // ignore unsubscribe failure on transient probe
        }
      }
    } catch {
      // Best-effort probe: keep summary-level health if subscribing to a single chat fails
    }
  }
  return reconcileListWeakAgyMatches(enriched, agyRuns, nowMs);
}

// ─── Subscription 1: Live VS Code sessions list (mounted-only) ──────────────

export async function handleSessionsWatch(
  _input: SubscriptionInput<typeof sessionsWatchSub>,
  { push, signal }: PluginSubscriptionContext<SubscriptionEvent<typeof sessionsWatchSub>>,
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
        const res = await fetchBridgeSessions({ all: true, updateLastLs: false, endpointOptions });
        if (!signal.aborted) {
          const nowMs = options?.now ? options.now() : Date.now();
          const agyRuns = scanRecentAgyRuns(nowMs);
          await push({
            type: "snapshot",
            codeVersion: res.codeVersion,
            protocolVersion: res.protocolVersion,
            fallback: true,
            versionWarning: res.versionWarning,
            totalCount: res.totalCount,
            sessions: mapSessionSummariesWithClaims(res.sessions, agyRuns, nowMs),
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
      let attemptClosed = false;
      let listFetchSeq = 0;
      let lastPushedFingerprint: string | null = null;

      const closeAttempt = () => {
        if (attemptClosed) return;
        attemptClosed = true;
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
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
        const raw = await client.listSessions();
        if (attemptClosed || signal.aborted || seq !== listFetchSeq) return false;
        const ordered = orderSessionsForList(raw);
        const nowMs = options?.now ? options.now() : Date.now();
        const agyRuns = scanRecentAgyRuns(nowMs);
        const baseMapped = mapSessionSummariesWithClaims(
          ordered.map((s, i) => serializeSessionSummary(s, i)),
          agyRuns,
          nowMs,
        );
        const mapped = await enrichRunningSessionsHealthOnClient(client, baseMapped, agyRuns, {
          ...(typeof options?.stallThresholdMs === "number" ? { stallThresholdMs: options.stallThresholdMs } : {}),
          ...(typeof options?.clientToolStallMs === "number" ? { clientToolStallMs: options.clientToolStallMs } : {}),
          nowMs,
        });
        if (attemptClosed || signal.aborted || seq !== listFetchSeq) return false;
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

      let disconnectReason: string | null = null;
      let closedEarly = false;
      const offEarlyClose = client.onClose(() => {
        closedEarly = true;
      });
      try {
        const pushed = await pushFreshList(true);
        if (!pushed || signal.aborted) {
          closeAttempt();
          return;
        }
        consecutiveFailures = 0;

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
            offNotif();
            offClose();
            signal.removeEventListener("abort", onAbort);
            resolve(reason);
          };
          const onAbort = () => finish(null);
          const scheduleRefresh = () => {
            if (attemptClosed || signal.aborted) return;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
              debounceTimer = null;
              void pushFreshList(false).catch((err) => {
                if (!attemptClosed && !signal.aborted) {
                  finish(safeErrorMessage(err));
                }
              });
            }, LIST_DEBOUNCE_MS);
          };
          const offNotif = client.onNotification((msg) => {
            if (msg.method.startsWith("root/") || msg.method === "action") {
              scheduleRefresh();
            }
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
        offEarlyClose();
        closeAttempt();
        activeCleanup = null;
      }

      if (signal.aborted) return;

      consecutiveFailures += 1;
      const reason = disconnectReason || "与 VS Code Agent Host 的连接已断开";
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
      const delayMs = backoffMs[Math.min(consecutiveFailures - 1, backoffMs.length - 1)];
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

// ─── Subscription 2: Live single chat detail (mounted-only) ─────────────────

async function buildDetailSnapshotOnClient(
  client: AhpClient,
  sessionUri: string,
  requestedChatUri: string | null | undefined,
  maxTurns: number,
): Promise<{ detail: SessionDetail; subscribedChatUri: string | null }> {
  const sessions = await client.listSessions();
  const summary = sessions.find((s) => s.resource === sessionUri);
  if (!summary) {
    throw new Error(`未找到 VS Code 对话：${sessionUri}`);
  }

  const sessSub = await client.subscribe(summary.resource);
  const sessState = (sessSub?.snapshot?.state || {}) as {
    title?: string;
    status?: number;
    defaultChat?: string;
    chats?: AhpChatSummary[];
    activeClients?: Array<{ clientId?: string; tools?: unknown[] }>;
    inputNeeded?: InputNeededRecord[];
  };

  const chats = Array.isArray(sessState.chats) && sessState.chats.length > 0
    ? sessState.chats
    : (summary.chats || []);
  const defaultChat = sessState.defaultChat || summary.defaultChat || chats[0]?.resource || null;
  const targetChat =
    (requestedChatUri && chats.some((c) => c.resource === requestedChatUri) ? requestedChatUri : null) ||
    requestedChatUri ||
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
    modifiedAt: summary.modifiedAt,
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
  });

  if (targetChat) {
    const chatSub = await client.subscribe(targetChat, { view: { turns: maxTurns } });
    const chatState = chatSub?.snapshot?.state as {
      modifiedAt?: string;
      turns?: Array<Record<string, unknown>>;
      activeTurn?: Record<string, unknown>;
      totalTurns?: number;
      totalTurnCount?: number;
      turnCount?: number;
      turnOffset?: number;
      turnsOffset?: number;
      status?: number;
      steeringMessage?: unknown;
      queuedMessages?: unknown[];
    } | undefined;
    if (chatState) {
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
      const rawTurns = allRawTurns.slice(-maxTurns);
      const normalized = rawTurns.map((t) => normalizeAhpTurn(t, { active: false }));
      if (chatState.activeTurn) {
        normalized.push(normalizeAhpTurn(chatState.activeTurn, { active: true }));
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
      const totalTurns = Math.max(hostTotal ?? 0, allRawTurns.length + activeCount, normalized.length);
      const hostOffset =
        typeof chatState.turnOffset === "number"
          ? chatState.turnOffset
          : typeof chatState.turnsOffset === "number"
            ? chatState.turnsOffset
            : null;
      const turnOffset =
        hostOffset !== null ? Math.max(0, hostOffset) : Math.max(0, totalTurns - normalized.length);

      const mappedTurns: Turn[] = normalized.map((t, idx) => ({
        id: t.id,
        turnNumber: turnOffset + idx + 1,
        startedAt: t.startedAt ?? null,
        userText: t.userText || "",
        model: t.model ?? null,
        usage: t.usage ?? null,
        toolCalls: (t.toolCalls || []).map((tc) => ({
          id: tc.id || "",
          name: tc.name || "tool",
          displayName: tc.displayName || tc.name || "tool",
          arg: tc.arg || "",
          status: tc.status || "completed",
          contributorKind: tc.contributorKind ?? null,
          contributorClientId: tc.contributorClientId ?? null,
          errorMessage: tc.errorMessage ?? null,
        })),
        assistantParts: t.assistantParts || [],
        reasoningParts: t.reasoningParts && t.reasoningParts.length > 0 ? t.reasoningParts : undefined,
        agyRunIds: t.agyRunIds && t.agyRunIds.length > 0 ? t.agyRunIds : undefined,
        finalAssistantText: t.finalAssistantText || "",
        inputRequests: t.inputRequests || [],
        errors: t.errors || [],
        state: t.state || "complete",
      }));

      detail = {
        ...detail,
        pendingMessages,
        backgroundWork: backgroundWork.length > 0 ? backgroundWork : undefined,
        totalTurns,
        turnOffset,
        turns: mappedTurns,
        sessionUsage: computeSessionUsage(mappedTurns),
      };
      for (let i = detail.turns.length - 1; i >= 0; i -= 1) {
        if (detail.turns[i].model) {
          detail.model = detail.turns[i].model;
          break;
        }
      }
    }
  }

  // Strictly read-only enrichment/fallback if turns or model missing
  if (detail.turns.length === 0 || !detail.model) {
    const dbRows = await lookupSessionChatsReadOnly(summary.resource);
    if (dbRows.length > 0) {
      const primaryRow = (targetChat && dbRows.find((r) => r.chatUri === targetChat)) || dbRows[0];
      if (!detail.model && primaryRow.modelId) detail.model = primaryRow.modelId;
      if (detail.turns.length === 0) {
        const transcript = readSdkTranscript(primaryRow.sdkSessionId, { maxTurns });
        if (transcript) {
          if (!detail.model && transcript.model) detail.model = transcript.model;
          if (transcript.turns.length > 0) {
            const totalTurns =
              typeof transcript.totalTurns === "number"
                ? Math.max(transcript.totalTurns, transcript.turns.length)
                : transcript.turns.length;
            const turnOffset = Math.max(0, totalTurns - transcript.turns.length);
            detail = {
              ...detail,
              source: "events.jsonl",
              totalTurns,
              turnOffset,
              turns: transcript.turns.map((t, idx) => ({
                id: t.id,
                turnNumber: turnOffset + idx + 1,
                startedAt: t.startedAt ?? null,
                userText: t.userText || "",
                model: t.model ?? null,
                usage: null,
                toolCalls: (t.toolCalls || []).map((tc) => ({
                  id: tc.id || "",
                  name: tc.name || "tool",
                  displayName: tc.displayName || tc.name || "tool",
                  arg: tc.arg || "",
                  status: tc.status || "completed",
                })),
                assistantParts: t.assistantParts || [],
                agyRunIds: t.agyRunIds && t.agyRunIds.length > 0 ? t.agyRunIds : undefined,
                finalAssistantText: t.finalAssistantText || "",
                inputRequests: t.inputRequests || [],
                errors: t.errors || [],
                state: t.state || "complete",
              })),
            };
          }
        }
      }
    }
  }

  detail = { ...detail, health: evaluateDetailHealth(detail) };
  return { detail, subscribedChatUri: targetChat };
}

export async function handleChatWatch(
  input: SubscriptionInput<typeof chatWatchSub>,
  { push, signal }: PluginSubscriptionContext<SubscriptionEvent<typeof chatWatchSub>>,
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
          await push({
            type: "snapshot",
            detail: mapSessionDetail(res.detail),
            fallback: true,
            versionWarning: res.versionWarning,
            updatedAt: new Date().toISOString(),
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
      let inputRetryTimer: ReturnType<typeof setTimeout> | null = null;
      let attemptClosed = false;
      let closedEarly = false;
      let liveMutationSeq = 0;
      let activeInputNotifySig = "";

      const clearInputRetryTimer = () => {
        if (inputRetryTimer !== null) {
          clearWatchTimer(inputRetryTimer);
          inputRetryTimer = null;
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
        clearInputRetryTimer();
        if (subscribedChatUri) {
          try { client.unsubscribe(subscribedChatUri); } catch {}
        }
        try { client.unsubscribe(input.sessionUri); } catch {}
        try { client.close(); } catch {}
      };
      activeCleanup = closeAttempt;

      let disconnectReason: string | null = null;
      const bufferedEnvelopes: AhpActionEnvelope[] = [];
      let liveReady = false;
      let handleLiveEnvelope: ((env: AhpActionEnvelope) => void) | null = null;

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

      try {
        const initial = await buildDetailSnapshotOnClient(client, input.sessionUri, input.chatUri, input.maxTurns);
        if (signal.aborted) {
          closeAttempt();
          return;
        }

        consecutiveFailures = 0;
        let liveDetail = initial.detail;
        subscribedChatUri = initial.subscribedChatUri;

        // Replay any action notifications that arrived while building the initial snapshot
        for (const env of bufferedEnvelopes.splice(0, bufferedEnvelopes.length)) {
          const { detail: nextDetail, outcome } = applyAhpActionToDetail(liveDetail, env);
          if (outcome.changed) {
            liveDetail = nextDetail;
          }
        }

        const refreshHealthTickBinding = () => {
          const needsTick =
            liveDetail.statusKey === "running" ||
            liveDetail.health?.state === "delegated_running" ||
            liveDetail.health?.state === "background_waiting";
          if (needsTick && !healthTickTimer && !attemptClosed && !signal.aborted) {
            healthTickTimer = setInterval(() => {
              if (attemptClosed || signal.aborted) return;
              const prevFp = healthFingerprint(liveDetail);
              const nextHealth = evaluateDetailHealth(liveDetail, {
                ...healthEvalOpts,
                nowMs: nowFn(),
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

        const triggerInputNeededPush = (source: HealthNotifySource, expectedSig: string) => {
          clearInputRetryTimer();
          if (attemptClosed || signal.aborted) return;
          if (liveDetail.statusKey !== "input" || liveDetail.inputNeeded.length === 0) return;
          const curSig = liveDetail.inputNeeded.map((item) => item.id).join("|");
          if (curSig !== expectedSig) return;

          const scheduleRetryIfStillWaiting = (
            decision: HealthNotifyDiagnostic["decision"],
            attempts: number,
          ) => {
            if (attemptClosed || signal.aborted) return;
            if (liveDetail.statusKey !== "input" || liveDetail.inputNeeded.length === 0) return;
            const latestSig = liveDetail.inputNeeded.map((item) => item.id).join("|");
            if (latestSig !== expectedSig) return;
            // Schedule bounded retry on transient push failure while the session
            // remains static waiting for input (stops on success, queued_by_helper,
            // exhaustion, input resolution, disconnect, or abort/disposal).
            if (
              (decision === "push_failed" || decision === "suppressed_retry_backoff") &&
              attempts < inputMaxAttempts
            ) {
              clearInputRetryTimer();
              const handle = setWatchTimer(() => {
                inputRetryTimer = null;
                triggerInputNeededPush("live_tick", expectedSig);
              }, inputRetryDelayMs);
              (handle as { unref?: () => void })?.unref?.();
              inputRetryTimer = handle;
            }
          };

          void notifyInputNeededWithDiagnostic(liveDetail, {
            source,
            nowMs: nowFn(),
            maxAttempts: inputMaxAttempts,
            retryCooldownMs: inputRetryDelayMs,
            onDiagnostic: options?.onDiagnostic,
          }).then((res) => {
            if (attemptClosed || signal.aborted) return;
            if (res.diagnostic.decision === "suppressed_in_flight" && res.inFlightPromise) {
              // Another subscriber owns the in-flight push; observe its settlement so if
              // that owner closes before a failed transport completes, this still-open
              // subscriber takes over the bounded retry without duplicating sends.
              void res.inFlightPromise.then((ownerRes) => {
                scheduleRetryIfStillWaiting(
                  ownerRes.diagnostic.decision,
                  ownerRes.diagnostic.attempt ?? 0,
                );
              });
              return;
            }
            scheduleRetryIfStillWaiting(res.diagnostic.decision, res.diagnostic.attempt ?? 0);
          });
        };

        const emitSnapshot = (reevalHealth = true) => {
          if (attemptClosed || signal.aborted) return;
          const notifySource: HealthNotifySource = hasEmittedInitialSnapshot ? "live_transition" : "live_initial";
          if (reevalHealth) {
            const nextHealth = evaluateDetailHealth(liveDetail, {
              ...healthEvalOpts,
              nowMs: nowFn(),
            });
            liveDetail = { ...liveDetail, health: nextHealth };
            // Cancel watchdog when the chat is no longer running (unless still waiting on attached background work)
            const lastTurn = liveDetail.turns.length > 0 ? liveDetail.turns[liveDetail.turns.length - 1] : undefined;
            const hasAttachedBg = (liveDetail.backgroundWork?.length ?? 0) > 0;
            if (liveDetail.statusKey !== "running" || (lastTurn?.state !== "running" && !hasAttachedBg)) {
              cancelTurnWatchdog(liveDetail.resource);
            }
            if (
              nextHealth.state === "stalled" ||
              nextHealth.state === "stalled_client_tool" ||
              nextHealth.state === "interrupted"
            ) {
              void notifyHealthTransitionWithDiagnostic(liveDetail, nextHealth, {
                source: notifySource,
                nowMs: nowFn(),
                onDiagnostic: options?.onDiagnostic,
              });
            }
          }
          // Push phone notification when a chat transitions into waiting-for-input
          // with bounded subscription-scoped retries on transient push failure.
          // Initial mount NEVER emits a historical push.
          if (liveDetail.statusKey === "input" && liveDetail.inputNeeded.length > 0) {
            const inputSig = liveDetail.inputNeeded.map((item) => item.id).join("|");
            if (notifySource === "live_initial") {
              // Record pre-existing historical input so follow-up resyncs do not push it either.
              activeInputNotifySig = inputSig;
            } else if (inputSig !== activeInputNotifySig) {
              activeInputNotifySig = inputSig;
              triggerInputNeededPush("live_transition", inputSig);
            }
          } else {
            activeInputNotifySig = "";
            clearInputRetryTimer();
          }
          hasEmittedInitialSnapshot = true;
          refreshHealthTickBinding();
          void push({
            type: "snapshot",
            detail: liveDetail,
            fallback: false,
            versionWarning: null,
            updatedAt: new Date(nowFn()).toISOString(),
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

        const scheduleAuthoritativeResync = () => {
          if (attemptClosed || signal.aborted || !resyncNeeded) return;
          if (resyncTimer) {
            clearTimeout(resyncTimer);
            resyncTimer = null;
          }
          resyncTimer = setTimeout(() => {
            resyncTimer = null;
            if (attemptClosed || signal.aborted || !resyncNeeded) return;
            const startedSeq = liveMutationSeq;
            resyncNeeded = false;
            const prevChatUri = subscribedChatUri;
            void buildDetailSnapshotOnClient(client, input.sessionUri, liveDetail.chatUri, input.maxTurns)
              .then((fresh) => {
                if (attemptClosed || signal.aborted) return;
                if (liveMutationSeq !== startedSeq) {
                  if (resyncNeeded) {
                    scheduleAuthoritativeResync();
                  }
                  return;
                }
                const keepActivity =
                  fresh.detail.statusKey === "running" || fresh.detail.statusKey === "input"
                    ? (fresh.detail.activity ?? liveDetail.activity)
                    : null;
                if (prevChatUri && fresh.subscribedChatUri && prevChatUri !== fresh.subscribedChatUri) {
                  try { client.unsubscribe(prevChatUri); } catch {}
                }
                liveDetail = { ...fresh.detail, activity: keepActivity };
                subscribedChatUri = fresh.subscribedChatUri;
                emitSnapshot(false);
              })
              .catch(() => {
                // Keep existing live state if resync races with close
              });
          }, 180);
          resyncTimer.unref?.();
        };

        handleLiveEnvelope = (env: AhpActionEnvelope) => {
          const { detail: nextDetail, outcome } = applyAhpActionToDetail(liveDetail, env);
          if (!outcome.changed) return;
          liveMutationSeq += 1;
          liveDetail = nextDetail;
          if (outcome.immediate) {
            if (deltaTimer) {
              clearTimeout(deltaTimer);
              deltaTimer = null;
            }
            emitSnapshot(true);
          } else {
            scheduleDeltaEmit();
          }
          if (outcome.needsResync) {
            resyncNeeded = true;
          }
          if (resyncNeeded) {
            scheduleAuthoritativeResync();
          }
        };
        liveReady = true;

        emitSnapshot(true);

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
            offClose();
            signal.removeEventListener("abort", onAbort);
            resolve(reason);
          };
          const onAbort = () => finish(null);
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
        closeAttempt();
        activeCleanup = null;
      }

      if (signal.aborted) return;

      consecutiveFailures += 1;
      const reason = disconnectReason || "与 VS Code Agent Host 的连接已断开";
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
      const delayMs = backoffMs[Math.min(consecutiveFailures - 1, backoffMs.length - 1)];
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
