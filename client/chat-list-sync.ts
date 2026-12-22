import type { SessionDetail, SessionSummary } from "../shared/contracts";
import { computeSessionOngoing } from "../shared/formatters";

// SessionStatus bitmask constants matching protocol.mjs (InProgress = 1 << 3, InputNeeded = (1 << 3) | (1 << 4), IsRead = 1 << 5)
const SESSION_STATUS_IN_PROGRESS = 1 << 3;
const SESSION_STATUS_INPUT_NEEDED_BIT = 1 << 4;
const SESSION_STATUS_IS_READ = 1 << 5;

export interface CachedListSnapshot {
  sessions: SessionSummary[];
  totalCount: number;
  codeVersion: string | null;
  protocolVersion: string | null;
  fallback: boolean;
  versionWarning: string | null;
  updatedAt: string | null;
  disconnectedReason: string | null;
  reconnecting: boolean;
  retryAttempt: number | null;
  retryMaxAttempts: number | null;
  receivedOnce: boolean;
}

export interface ClientFailureAckRef {
  failureKey: string | null | undefined;
  summaryModifiedAt?: string | null;
  chatModifiedAt?: string | null;
}

export interface ClientLocalAckOverride extends ClientFailureAckRef {
  failureKey: string;
  acknowledged: boolean;
}

export interface ClientLocalReadOverride {
  isRead: boolean;
  modifiedAt?: string | null;
}

export type ClientListSyncEvent =
  | {
      kind: "ack_failure";
      sessionUri: string;
      failureKey: string;
      summaryModifiedAt?: string | null;
      chatModifiedAt?: string | null;
      acknowledged: boolean;
      rollback?: boolean;
    }
  | {
      kind: "read_state";
      sessionUri: string;
      isRead: boolean;
      modifiedAt?: string | null;
      inFlight?: boolean;
      rollback?: boolean;
    }
  | {
      kind: "input_resolved";
      sessionUri: string;
    };

/**
 * Module-level stale-while-revalidate snapshot cache so re-entering "VS Code 对话"
 * or navigating Back from a chat on compact mobile renders usable rows on frame 1
 * while `sessionsWatchSub` reconnects and streams fresh status.
 */
let cachedListSnapshot: CachedListSnapshot | null = null;
interface CachedConnectionFailureState {
  count: number;
  lastSignature: string | null;
}
const cachedConnectionFailures = new Map<string, CachedConnectionFailureState>();
const listSyncListeners = new Set<(event: ClientListSyncEvent) => void>();

export function getCachedListSnapshot(): CachedListSnapshot | null {
  return cachedListSnapshot;
}

export function setCachedListSnapshot(snapshot: CachedListSnapshot | null): void {
  cachedListSnapshot = snapshot;
}

export function resetCachedListSnapshotForTests(): void {
  cachedListSnapshot = null;
  cachedConnectionFailures.clear();
}

export function getCachedConnectionFailureCount(scopeKey: string): number {
  return cachedConnectionFailures.get(scopeKey)?.count ?? 0;
}

export function recordCachedConnectionFailure(
  scopeKey: string,
  event: {
    updatedAt: string;
    reason: string;
    reconnecting?: boolean;
    attempt?: number | null;
    kind?: string;
    unique?: boolean;
  },
): number {
  const state = cachedConnectionFailures.get(scopeKey) ?? { count: 0, lastSignature: null };
  const signature = [
    event.kind ?? "disconnected",
    event.updatedAt,
    event.reason,
    event.reconnecting ? "1" : "0",
    typeof event.attempt === "number" ? String(event.attempt) : "",
  ].join("\0");
  if (!event.unique && state.lastSignature === signature) return state.count;
  const next = {
    count: Math.max(
      state.count + 1,
      typeof event.attempt === "number" ? event.attempt : 0,
    ),
    lastSignature: signature,
  };
  cachedConnectionFailures.set(scopeKey, next);
  return next.count;
}

export function clearCachedConnectionFailures(scopeKey: string): void {
  cachedConnectionFailures.delete(scopeKey);
}

export function subscribeClientListSync(
  listener: (event: ClientListSyncEvent) => void,
): () => void {
  listSyncListeners.add(listener);
  return () => {
    listSyncListeners.delete(listener);
  };
}

function isErrorLikeFailureKey(key: string): boolean {
  return (
    key.startsWith("summary:") ||
    key.includes("|turn_error|") ||
    key.includes("|session_error|")
  );
}

function parseIsoMs(ts: string | null | undefined): number {
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : 0;
}

function timestampsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const ta = a?.trim() || "";
  const tb = b?.trim() || "";
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  const ma = parseIsoMs(ta);
  const mb = parseIsoMs(tb);
  if (ma > 0 && mb > 0) {
    return Math.abs(ma - mb) <= 2000;
  }
  return false;
}

function extractSummaryFailureKeyTimestamp(failureKey: string): string | null {
  if (!failureKey.startsWith("summary:")) return null;
  const pipeIdx = failureKey.indexOf("|");
  const raw = (pipeIdx >= 0 ? failureKey.slice("summary:".length, pipeIdx) : failureKey.slice("summary:".length)).trim();
  if (!raw || raw === "unknown") return null;
  return raw;
}

export function extractSessionDefaultChatModifiedAt(session: SessionSummary): string | null {
  if (!Array.isArray(session.chats) || session.chats.length === 0) return null;
  const def =
    session.chats.find((c) => c.isDefault) ??
    (session.chats.length === 1 ? session.chats[0] : undefined);
  return def?.modifiedAt ?? null;
}

function normalizeFailureRef(
  input: string | ClientFailureAckRef | null | undefined,
): {
  failureKey: string;
  summaryModifiedAt: string | null;
  chatModifiedAt: string | null;
} {
  if (!input) {
    return { failureKey: "", summaryModifiedAt: null, chatModifiedAt: null };
  }
  if (typeof input === "string") {
    return {
      failureKey: input.trim(),
      summaryModifiedAt: null,
      chatModifiedAt: null,
    };
  }
  return {
    failureKey: input.failureKey?.trim() || "",
    summaryModifiedAt: input.summaryModifiedAt?.trim() || null,
    chatModifiedAt: input.chatModifiedAt?.trim() || null,
  };
}

/**
 * Timestamp-aware client failure-key reconciliation mirroring server-side
 * `doesAckRecordMatchFailure`.
 *
 * - Exact `failureKey` match is always authoritative.
 * - Bidirectional `summary:<ts>|session_error` <-> `turn:`/`mod:` error reconciliation
 *   REQUIRES agreeing authoritative timestamps (`chatModifiedAt` preferred, then
 *   `summaryModifiedAt` / `summary:<ts>` fallback), so acknowledging Turn 1 can NEVER
 *   hide a later Turn 2 failure or poison `cachedListSnapshot`.
 * - Two distinct detail-level keys (`turn:` vs `turn:`) never cross-match.
 */
export function doesClientFailureKeyMatch(
  existing: string | ClientFailureAckRef | null | undefined,
  event: string | ClientFailureAckRef | null | undefined,
): boolean {
  const ex = normalizeFailureRef(existing);
  const ev = normalizeFailureRef(event);
  if (!ex.failureKey || !ev.failureKey) return false;
  if (ex.failureKey === ev.failureKey) return true;

  const exIsSummary = ex.failureKey.startsWith("summary:");
  const evIsSummary = ev.failureKey.startsWith("summary:");
  if (!exIsSummary && !evIsSummary) return false;
  if (!isErrorLikeFailureKey(ex.failureKey) || !isErrorLikeFailureKey(ev.failureKey)) {
    return false;
  }

  const exFallbackTs = exIsSummary ? extractSummaryFailureKeyTimestamp(ex.failureKey) : null;
  const evFallbackTs = evIsSummary ? extractSummaryFailureKeyTimestamp(ev.failureKey) : null;

  if (ex.chatModifiedAt && ev.chatModifiedAt) {
    return timestampsMatch(ex.chatModifiedAt, ev.chatModifiedAt);
  }

  if (ex.chatModifiedAt) {
    if (ex.summaryModifiedAt && ev.summaryModifiedAt) {
      return timestampsMatch(ex.summaryModifiedAt, ev.summaryModifiedAt);
    }
    const evRef = ev.summaryModifiedAt ?? evFallbackTs;
    if (evRef) {
      return (
        timestampsMatch(ex.chatModifiedAt, evRef) ||
        (ex.summaryModifiedAt ? timestampsMatch(ex.summaryModifiedAt, evRef) : false)
      );
    }
    return false;
  }

  if (ev.chatModifiedAt) {
    if (ex.summaryModifiedAt && ev.summaryModifiedAt) {
      return timestampsMatch(ex.summaryModifiedAt, ev.summaryModifiedAt);
    }
    const exRef = ex.summaryModifiedAt ?? exFallbackTs;
    if (exRef) {
      return (
        timestampsMatch(ev.chatModifiedAt, exRef) ||
        (ev.summaryModifiedAt ? timestampsMatch(ev.summaryModifiedAt, exRef) : false)
      );
    }
    return false;
  }

  const exRef = ex.summaryModifiedAt ?? exFallbackTs;
  const evRef = ev.summaryModifiedAt ?? evFallbackTs;
  if (!exRef || !evRef) return false;
  return timestampsMatch(exRef, evRef);
}

export function applyAckPatchToSessions(
  sessions: readonly SessionSummary[],
  event: Extract<ClientListSyncEvent, { kind: "ack_failure" }>,
): SessionSummary[] {
  let changed = false;
  const next = sessions.map((s) => {
    if (s.resource !== event.sessionUri) return s;
    if (s.health?.state !== "interrupted") return s;
    if (
      !doesClientFailureKeyMatch(
        {
          failureKey: s.health.failureKey,
          summaryModifiedAt: s.modifiedAt ?? null,
          chatModifiedAt: extractSessionDefaultChatModifiedAt(s),
        },
        {
          failureKey: event.failureKey,
          summaryModifiedAt: event.summaryModifiedAt ?? null,
          chatModifiedAt: event.chatModifiedAt ?? null,
        },
      )
    ) {
      return s;
    }
    if (Boolean(s.health.acknowledged) === event.acknowledged) return s;
    changed = true;
    return {
      ...s,
      health: {
        ...s.health,
        acknowledged: event.acknowledged,
      },
    };
  });
  return changed ? next : (sessions as SessionSummary[]);
}

export function applyInputResolvedPatchToSessions(
  sessions: readonly SessionSummary[],
  sessionUri: string,
): SessionSummary[] {
  let changed = false;
  const next = sessions.map((s) => {
    if (s.resource !== sessionUri || s.statusKey !== "input") return s;
    changed = true;
    const clearedStatus =
      (s.status & ~SESSION_STATUS_INPUT_NEEDED_BIT) | SESSION_STATUS_IN_PROGRESS;
    return {
      ...s,
      status: clearedStatus,
      statusKey: "running" as const,
      statusLabel: "running",
      active: true,
    };
  });
  return changed ? next : (sessions as SessionSummary[]);
}

export function applyReadStatePatchToSessions(
  sessions: readonly SessionSummary[],
  event: Extract<ClientListSyncEvent, { kind: "read_state" }>,
): SessionSummary[] {
  let changed = false;
  const next = sessions.map((s) => {
    if (s.resource !== event.sessionUri) return s;
    const nextBits = event.isRead
      ? (s.status | SESSION_STATUS_IS_READ)
      : (s.status & ~SESSION_STATUS_IS_READ);
    if (s.isRead === event.isRead && s.status === nextBits) {
      return s;
    }
    changed = true;
    return {
      ...s,
      status: nextBits,
      isRead: event.isRead,
    };
  });
  return changed ? next : (sessions as SessionSummary[]);
}

/**
 * Patches the warm list snapshot cache immediately (preventing stale red error
 * or `需要输入` banner flashes on compact Back navigation) and notifies mounted
 * `ChatList` / `ChatDetail` panes (keeping wide split-view in sync without
 * tearing down live AHP subscriptions).
 */
export function emitClientListSync(event: ClientListSyncEvent): void {
  if (cachedListSnapshot && cachedListSnapshot.sessions.length > 0) {
    const patched =
      event.kind === "ack_failure"
        ? applyAckPatchToSessions(cachedListSnapshot.sessions, event)
        : event.kind === "read_state"
          ? applyReadStatePatchToSessions(cachedListSnapshot.sessions, event)
          : applyInputResolvedPatchToSessions(cachedListSnapshot.sessions, event.sessionUri);
    if (patched !== cachedListSnapshot.sessions) {
      cachedListSnapshot = {
        ...cachedListSnapshot,
        sessions: patched,
      };
    }
  }
  for (const listener of [...listSyncListeners]) {
    try {
      listener(event);
    } catch {
      // isolate subscriber failures
    }
  }
}

/**
 * Keeps the unmounted compact warm list cache aligned with the latest authoritative
 * primary-chat `SessionDetail` snapshot (e.g. when a pending input prompt was
 * answered, a turn finished/errored, read state toggled, or an error's acknowledgement
 * state changed while inside `ChatDetail`).
 */
export function syncCachedListSnapshotFromPrimaryDetail(
  detail: SessionDetail,
  ackOverride?: ClientLocalAckOverride | null,
  readOverride?: ClientLocalReadOverride | null,
): void {
  if (!cachedListSnapshot || cachedListSnapshot.sessions.length === 0) return;
  let changed = false;
  const detailSummaryModAt = detail.sessionModifiedAt ?? detail.modifiedAt ?? null;
  const detailChatModAt = detail.modifiedAt ?? null;
  const nextSessions = cachedListSnapshot.sessions.map((s) => {
    if (s.resource !== detail.resource) return s;
    let nextHealth = detail.health ?? null;
    if (nextHealth && nextHealth.state === "healthy" && !nextHealth.agyRun) {
      nextHealth = null;
    } else if (
      nextHealth &&
      nextHealth.state === "interrupted" &&
      ackOverride &&
      doesClientFailureKeyMatch(
        {
          failureKey: nextHealth.failureKey,
          summaryModifiedAt: detailSummaryModAt,
          chatModifiedAt: detailChatModAt,
        },
        ackOverride,
      ) &&
      Boolean(nextHealth.acknowledged) !== ackOverride.acknowledged
    ) {
      nextHealth = {
        ...nextHealth,
        acknowledged: ackOverride.acknowledged,
      };
    }
    const nextActive =
      typeof detail.active === "boolean"
        ? detail.active
        : computeSessionOngoing({
            statusKey: detail.statusKey,
            chats: detail.chats,
            health: nextHealth,
            hasPendingInput: detail.inputNeeded.length > 0,
            hasBackgroundWork: (detail.backgroundWork?.length ?? 0) > 0,
            authoritativePrimaryChat: {
              chatUri: detail.chatUri,
              hasActiveTurn: detail.turns.some((t) => t.state === "running"),
              lastTurnState:
                detail.turns.length > 0 ? detail.turns[detail.turns.length - 1].state : null,
            },
          });
    const nextIsRead =
      readOverride !== undefined && readOverride !== null
        ? readOverride.isRead
        : typeof detail.isRead === "boolean"
          ? detail.isRead
          : (s.isRead ?? ((detail.status & SESSION_STATUS_IS_READ) !== 0));
    const nextStatus = nextIsRead
      ? (detail.status | SESSION_STATUS_IS_READ)
      : (detail.status & ~SESSION_STATUS_IS_READ);
    const nextModifiedAt = detailSummaryModAt ?? s.modifiedAt;
    const nextContentActivityAt = detail.contentActivityAt ?? s.contentActivityAt ?? null;
    const sameRow =
      s.title === detail.title &&
      s.status === nextStatus &&
      s.statusKey === detail.statusKey &&
      s.statusLabel === detail.statusLabel &&
      s.active === nextActive &&
      s.isRead === nextIsRead &&
      s.isArchived === detail.isArchived &&
      s.isPinned === detail.isPinned &&
      (s.pinSource ?? null) === (detail.pinSource ?? null) &&
      s.modifiedAt === nextModifiedAt &&
      (s.contentActivityAt ?? null) === nextContentActivityAt &&
      (s.health?.state ?? "") === (nextHealth?.state ?? "") &&
      (s.health?.failureKey ?? "") === (nextHealth?.failureKey ?? "") &&
      Boolean(s.health?.acknowledged) === Boolean(nextHealth?.acknowledged);
    if (sameRow) return s;
    changed = true;
    return {
      ...s,
      title: detail.title,
      status: nextStatus,
      statusKey: detail.statusKey,
      statusLabel: detail.statusLabel,
      active: nextActive,
      isRead: nextIsRead,
      isArchived: detail.isArchived,
      isPinned: detail.isPinned,
      pinSource: detail.pinSource ?? null,
      chats: detail.chats.length > 0 ? detail.chats : s.chats,
      chatCount: detail.chats.length > 0 ? detail.chats.length : s.chatCount,
      modifiedAt: nextModifiedAt,
      contentActivityAt: nextContentActivityAt,
      health: nextHealth,
    };
  });
  if (changed) {
    cachedListSnapshot = {
      ...cachedListSnapshot,
      sessions: nextSessions,
    };
  }
}
