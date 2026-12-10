import type { PendingMessage, SessionDetail } from "../shared/contracts";

/**
 * Elapsed threshold (ms) after which a still-in-flight RPC switches its badge copy
 * from "同步中" to "同步较慢". In-flight entries NEVER expire or vanish by clock time.
 */
export const OPTIMISTIC_SLOW_SYNC_MS = 8_000;
/** Backward-compatible alias for tests referencing the old constant name. */
export const OPTIMISTIC_PENDING_TTL_MS = OPTIMISTIC_SLOW_SYNC_MS;

/**
 * Post-confirm grace window (ms) after `vsc.chat.send` or `vsc.pending.remove` has
 * succeeded on the host, while waiting for the authoritative `vsc.chat.watch` snapshot
 * to include/drop the item. Unrelated streaming `ChatDelta` snapshots NEVER shorten
 * this grace window.
 */
export const OPTIMISTIC_POST_CONFIRM_GRACE_MS = 3_000;
/** Backward-compatible alias for tests referencing the old constant name. */
export const OPTIMISTIC_POST_CONFIRM_TTL_MS = OPTIMISTIC_POST_CONFIRM_GRACE_MS;

export interface OptimisticPendingAdd {
  clientRequestId: string;
  id: string;
  kind: "steering" | "queued";
  text: string;
  model?: string | null;
  thinking?: string | null;
  knownIdsBeforeSend: ReadonlySet<string>;
  /**
   * Deterministic pending ID derived from `clientRequestId` BEFORE `vsc.chat.send` resolves.
   * Allows exact 1:1 reconciliation when `vsc.chat.watch` delivers the new item ahead of
   * the RPC ack, preventing transient duplicate rows or inflated counts.
   */
  expectedServerPendingId?: string | null;
  /** Number of earlier still-optimistic queued items ahead of this add at send time. */
  priorOptimisticCount?: number;
  /** Authoritative pending ID returned by `vsc.chat.send` once RPC resolves (if queued/steering). */
  serverPendingId?: string | null;
  /**
   * True while the send RPC is still in-flight.
   * INVARIANT: An entry with `inFlight === true` is NEVER pruned by elapsed time/TTL
   * or by unrelated streaming/desktop snapshots — only by explicit RPC completion,
   * failure/cancellation, exact ID reconciliation, or explicit reset/disconnect.
   */
  inFlight?: boolean;
  /** Client epoch timestamp (ms) when optimistic entry was created. */
  createdAtMs?: number;
  /** Client epoch timestamp (ms) when `vsc.chat.send` resolved (`null` while in-flight). */
  confirmedAtMs?: number | null;
  /** Session `totalTurns` observed when send was dispatched. */
  turnCountAtSend?: number;
  /** Original authoritative pending item ID being replaced by this edited send, if any. */
  replacingOriginId?: string | null;
  /** @deprecated No longer used for queue reconciliation (streaming deltas must not clear queue items). */
  snapshotSeqAtConfirm?: number | null;
}

export interface OptimisticPendingRemove {
  id: string;
  /** True while removal RPC is still in-flight (NEVER expires by clock time). */
  inFlight?: boolean;
  createdAtMs: number;
  confirmedAtMs?: number | null;
  /** Distinguishes independent manual removal from edit-replace origin removal (Low-1). */
  source?: "manual" | "replace";
  /** Optimistic add ID replacing this item when part of an edit-replace operation. */
  replacedByOptimisticId?: string | null;
  /** @deprecated No longer used for queue reconciliation. */
  snapshotSeqAtConfirm?: number | null;
}

export interface PendingQueueMachineState {
  adding: OptimisticPendingAdd[];
  removing: OptimisticPendingRemove[];
}

export const EMPTY_PENDING_QUEUE_STATE: PendingQueueMachineState = {
  adding: [],
  removing: [],
};

export interface OptimisticPruneContext {
  serverItems: readonly PendingMessage[];
  statusKey?: SessionDetail["statusKey"] | null;
  totalTurns?: number | null;
  /** @deprecated Ignored by reconciliation — kept optional for call-site compatibility. */
  snapshotSeq?: number;
  nowMs?: number;
  forceClear?: boolean;
  postConfirmGraceMs?: number;
  /** @deprecated Mapped to `postConfirmGraceMs` ONLY for already-confirmed entries; never drops `inFlight === true`. */
  ttlMs?: number;
}

export type PendingQueueMachineEvent =
  | {
      type: "SEND_STARTED";
      optimisticAdd?: OptimisticPendingAdd | null;
      replacingOriginId?: string | null;
      nowMs: number;
    }
  | {
      type: "SEND_SUCCEEDED";
      optimisticId?: string | null;
      mode?: "turn" | "queued" | "steering";
      pendingId?: string | null;
      originId?: string | null;
      originOutcome?: "removed" | "not_removed" | "fallback_pending";
      serverItems: readonly PendingMessage[];
      nowMs: number;
    }
  | {
      type: "SEND_FAILED";
      optimisticId?: string | null;
      originId?: string | null;
    }
  | {
      type: "REMOVE_STARTED";
      id: string;
      nowMs: number;
    }
  | {
      type: "REMOVE_SUCCEEDED";
      id: string;
      removed: boolean;
      serverItems: readonly PendingMessage[];
      nowMs: number;
    }
  | {
      type: "REMOVE_FAILED";
      id: string;
    }
  | {
      type: "SNAPSHOT_APPLIED";
      serverItems: readonly PendingMessage[];
      statusKey?: SessionDetail["statusKey"] | null;
      totalTurns?: number | null;
      nowMs: number;
      forceClear?: boolean;
      postConfirmGraceMs?: number;
    }
  | {
      type: "TICK";
      serverItems: readonly PendingMessage[];
      statusKey?: SessionDetail["statusKey"] | null;
      totalTurns?: number | null;
      nowMs: number;
      postConfirmGraceMs?: number;
    }
  | {
      type: "CLEAR_CONFIRMED";
    }
  | {
      type: "RESET";
    };

export type PendingItemDisplayState = "stable" | "adding" | "removing" | "replacing";

export interface ReconciledPendingItem extends PendingMessage {
  /** Backward-compatible coarse optimistic tag ("adding" covers both plain adding and replacing). */
  optimisticState?: "adding" | "removing";
  /** Per-item explicit lifecycle state: stable | adding | removing | replacing. */
  displayState: PendingItemDisplayState;
  /** True when this item has an in-flight RPC open longer than `OPTIMISTIC_SLOW_SYNC_MS`. */
  slowSync?: boolean;
  /** For `replacing` items, the original server item ID being replaced. */
  replacingOriginId?: string | null;
  /** For `removing` items that are part of a replacement, the replacement optimistic item ID. */
  replacedByOptimisticId?: string | null;
}

export interface ReconciledPendingQueue {
  /** Authoritative deduplicated server list (keyed strictly by stable `id`, never by text). */
  authoritativeItems: PendingMessage[];
  /** Authoritative queue count from server. */
  authoritativeCount: number;
  /** Display rows: server items (tagged `stable`/`removing`) + optimistic adds (`adding`/`replacing`). */
  displayItems: ReconciledPendingItem[];
  /**
   * Effective active queue count: `Math.max(0, authoritativeCount - optimisticRemovingCount + optimisticAddingCount)`.
   * Replacement (1 removing + 1 adding) counts as 1 effective item, NEVER 2.
   */
  effectiveCount: number;
  /** Visible effective queue count (equals `effectiveCount`, always >= 0). */
  displayCount: number;
  optimisticAddingCount: number;
  optimisticRemovingCount: number;
  /** Number of active edit-replace pairs (both origin removing & replacement adding still visible). */
  optimisticReplacingCount: number;
  inFlightAddingCount: number;
  inFlightRemovingCount: number;
  /** True iff at least one in-flight adding/replacing item exceeded `OPTIMISTIC_SLOW_SYNC_MS`. */
  hasSlowAddingSync: boolean;
  /** True iff at least one in-flight removing item exceeded `OPTIMISTIC_SLOW_SYNC_MS`. */
  hasSlowRemovingSync: boolean;
  /** Convenience OR (`hasSlowAddingSync || hasSlowRemovingSync`). */
  hasSlowInFlightSync: boolean;
}

export interface PendingQueueSummaryDisplay {
  countBadgeText: string;
  countBadgeParts: string[];
  /** Independent adding/replacing sync status badge (NEVER conflates slow removals). */
  addingBadgeText: string | null;
  /** Independent removing status badge (NEVER swallowed by concurrent adding). */
  removingBadgeText: string | null;
  /** Combined summary of active sync/remove badges (for compact bar / accessibility / callers). */
  syncBadgeText: string | null;
  syncBadgeKind: "adding" | "removing" | "both" | null;
  accessibilityLabel: string;
  compactKeyboardLabel: string;
  hasSteeringPending: boolean;
}

function resolvePostConfirmGraceMs(ctx: { postConfirmGraceMs?: number; ttlMs?: number }): number {
  if (typeof ctx.postConfirmGraceMs === "number" && Number.isFinite(ctx.postConfirmGraceMs) && ctx.postConfirmGraceMs >= 0) {
    return ctx.postConfirmGraceMs;
  }
  if (typeof ctx.ttlMs === "number" && Number.isFinite(ctx.ttlMs) && ctx.ttlMs >= 0) {
    return Math.min(ctx.ttlMs, OPTIMISTIC_POST_CONFIRM_GRACE_MS);
  }
  return OPTIMISTIC_POST_CONFIRM_GRACE_MS;
}

function isAddSlowInFlight(add: OptimisticPendingAdd, nowMs: number | undefined, slowSyncMs: number): boolean {
  return (
    add.inFlight === true &&
    typeof nowMs === "number" &&
    typeof add.createdAtMs === "number" &&
    nowMs - add.createdAtMs >= slowSyncMs
  );
}

function isRemoveSlowInFlight(rem: OptimisticPendingRemove, nowMs: number | undefined, slowSyncMs: number): boolean {
  return (
    rem.inFlight === true &&
    typeof nowMs === "number" &&
    nowMs - rem.createdAtMs >= slowSyncMs
  );
}

function filterActiveOptimisticAdds(
  adding: readonly OptimisticPendingAdd[],
  serverIdSet: ReadonlySet<string>,
  ctx: {
    statusKey?: SessionDetail["statusKey"] | null;
    totalTurns?: number | null;
    nowMs?: number;
    forceClear?: boolean;
    postConfirmGraceMs?: number;
    ttlMs?: number;
  },
): OptimisticPendingAdd[] {
  if (adding.length === 0) return adding as OptimisticPendingAdd[];

  // Pass 1: claim server IDs already matched by exact keyed optimistic adds so
  // unkeyed fallback adds never double-consume those server IDs.
  const claimedServerIds = new Set<string>();
  for (const add of adding) {
    if (serverIdSet.has(add.id)) {
      claimedServerIds.add(add.id);
    }
    if (add.expectedServerPendingId && serverIdSet.has(add.expectedServerPendingId)) {
      claimedServerIds.add(add.expectedServerPendingId);
    }
    if (add.inFlight !== true && add.serverPendingId && serverIdSet.has(add.serverPendingId)) {
      claimedServerIds.add(add.serverPendingId);
    }
  }

  // Pass 2: evaluate adds in FIFO order.
  // - Exact `id` / `expectedServerPendingId` reconciles immediately (even while `inFlight === true`)
  //   so a watch snapshot arriving ahead of the RPC ack never creates a duplicate row.
  // - Otherwise `inFlight === true` NEVER drops on clock time, `forceClear`, unrelated desktop items,
  //   or streaming deltas.
  // - Unkeyed confirmed adds consume at most ONE unclaimed newly-appeared server ID each (1:1 FIFO),
  //   so a single arriving server item (`[p1]`) NEVER prunes a second queued optimistic add (`opt2`).
  const graceMs = resolvePostConfirmGraceMs(ctx);
  const remaining: OptimisticPendingAdd[] = [];

  for (const add of adding) {
    if (serverIdSet.has(add.id)) continue;
    if (add.expectedServerPendingId && serverIdSet.has(add.expectedServerPendingId)) continue;

    if (add.inFlight === true) {
      remaining.push(add);
      continue;
    }

    if (ctx.forceClear) continue;

    if (
      typeof ctx.nowMs === "number" &&
      typeof add.confirmedAtMs === "number" &&
      ctx.nowMs - add.confirmedAtMs >= graceMs
    ) {
      continue;
    }

    // Multi-queue turn-advance guard: count both server items AND earlier optimistic queued
    // items ahead of this entry so consuming an earlier item never prematurely prunes this one.
    const priorQueueDepth =
      add.kind === "steering"
        ? 0
        : add.knownIdsBeforeSend.size + Math.max(0, add.priorOptimisticCount ?? 0);

    if (add.serverPendingId) {
      if (serverIdSet.has(add.serverPendingId)) continue;
      if (typeof add.confirmedAtMs === "number") {
        if (ctx.statusKey === "idle") continue;
        if (
          typeof add.turnCountAtSend === "number" &&
          typeof ctx.totalTurns === "number" &&
          ctx.totalTurns > add.turnCountAtSend + priorQueueDepth
        ) {
          continue;
        }
      }
      remaining.push(add);
      continue;
    }

    // Confirmed without `serverPendingId` (older server / mock):
    if (typeof add.confirmedAtMs === "number") {
      if (ctx.statusKey === "idle") continue;
      if (
        typeof add.turnCountAtSend === "number" &&
        typeof ctx.totalTurns === "number" &&
        ctx.totalTurns > add.turnCountAtSend + priorQueueDepth
      ) {
        continue;
      }
    }

    let matchedUnclaimedSid: string | null = null;
    for (const sid of serverIdSet) {
      if (!add.knownIdsBeforeSend.has(sid) && !claimedServerIds.has(sid)) {
        matchedUnclaimedSid = sid;
        break;
      }
    }
    if (matchedUnclaimedSid !== null) {
      claimedServerIds.add(matchedUnclaimedSid);
      continue;
    }

    remaining.push(add);
  }

  return remaining.length === adding.length ? (adding as OptimisticPendingAdd[]) : remaining;
}

function shouldKeepOptimisticRemove(
  rem: OptimisticPendingRemove,
  serverIdSet: ReadonlySet<string>,
  ctx: {
    nowMs?: number;
    forceClear?: boolean;
    postConfirmGraceMs?: number;
    ttlMs?: number;
  },
): boolean {
  // Authoritative snapshot confirmed the item is gone -> reconciled!
  if (!serverIdSet.has(rem.id)) return false;

  // In-flight remove RPC: NEVER drop by elapsed clock time or transient reconnect!
  if (rem.inFlight === true) {
    return true;
  }

  if (ctx.forceClear) return false;

  // Post-confirm grace window: if snapshot still contains the ID after grace expires,
  // drop the transient "移除中…" tag so UI reflects authoritative server state cleanly.
  const graceMs = resolvePostConfirmGraceMs(ctx);
  if (
    typeof ctx.nowMs === "number" &&
    typeof rem.confirmedAtMs === "number" &&
    ctx.nowMs - rem.confirmedAtMs >= graceMs
  ) {
    return false;
  }

  return true;
}

/**
 * Pure convergence function for optimistic pending-add entries.
 * - Never expires `inFlight === true` entries by TTL.
 * - Never uses unrelated `snapshotSeq` counters to clear entries during streaming deltas.
 */
export function pruneOptimisticPendingAdding(
  adding: readonly OptimisticPendingAdd[],
  ctx: OptimisticPruneContext,
): OptimisticPendingAdd[] {
  if (adding.length === 0) return adding as OptimisticPendingAdd[];
  const serverIdSet = new Set(ctx.serverItems.map((pm) => pm.id));
  return filterActiveOptimisticAdds(adding, serverIdSet, ctx);
}

/**
 * Pure convergence function for optimistic pending-remove entries.
 * - Never expires `inFlight === true` entries by TTL.
 * - Never uses unrelated `snapshotSeq` counters.
 */
export function pruneOptimisticPendingRemoving(
  removing: readonly OptimisticPendingRemove[],
  ctx: OptimisticPruneContext,
): OptimisticPendingRemove[] {
  if (removing.length === 0) return removing as OptimisticPendingRemove[];
  const serverIdSet = new Set(ctx.serverItems.map((pm) => pm.id));
  const remaining = removing.filter((rem) => shouldKeepOptimisticRemove(rem, serverIdSet, ctx));
  return remaining.length === removing.length ? (removing as OptimisticPendingRemove[]) : remaining;
}

/**
 * Pure state-machine reducer unifying ALL optimistic pending-queue lifecycle transitions.
 * Preserves object reference identity whenever state does not change (zero-commit safe).
 */
export function reducePendingQueueState(
  state: PendingQueueMachineState,
  event: PendingQueueMachineEvent,
): PendingQueueMachineState {
  switch (event.type) {
    case "RESET": {
      if (state.adding.length === 0 && state.removing.length === 0) return state;
      return { adding: [], removing: [] };
    }

    case "CLEAR_CONFIRMED": {
      if (state.adding.length === 0 && state.removing.length === 0) return state;
      const nextAdding = state.adding.filter((item) => item.inFlight === true);
      const nextRemoving = state.removing.filter((item) => item.inFlight === true);
      if (nextAdding.length === state.adding.length && nextRemoving.length === state.removing.length) {
        return state;
      }
      return { adding: nextAdding, removing: nextRemoving };
    }

    case "SEND_STARTED": {
      let nextAdding = state.adding;
      let nextRemoving = state.removing;
      const replacingOriginId = event.replacingOriginId ?? event.optimisticAdd?.replacingOriginId ?? null;
      if (event.optimisticAdd) {
        const entry: OptimisticPendingAdd = {
          ...event.optimisticAdd,
          inFlight: true,
          createdAtMs: event.optimisticAdd.createdAtMs ?? event.nowMs,
          confirmedAtMs: null,
          serverPendingId: null,
          ...(replacingOriginId ? { replacingOriginId } : {}),
        };
        nextAdding = [...state.adding.filter((item) => item.id !== entry.id), entry];
      }
      if (replacingOriginId) {
        const origId = replacingOriginId;
        const existingManual = state.removing.find(
          (item) => item.id === origId && item.source === "manual",
        );
        if (existingManual) {
          // Low-1 (B6): Keep independent manual removal ownership intact so a later
          // edit-replace `SEND_FAILED` never rolls back the user's manual remove!
          nextRemoving = state.removing.map((item) =>
            item.id === origId
              ? {
                  ...item,
                  ...(event.optimisticAdd ? { replacedByOptimisticId: event.optimisticAdd.id } : {}),
                }
              : item,
          );
        } else {
          nextRemoving = [
            ...state.removing.filter((item) => item.id !== origId),
            {
              id: origId,
              inFlight: true,
              createdAtMs: event.nowMs,
              confirmedAtMs: null,
              source: "replace",
              ...(event.optimisticAdd ? { replacedByOptimisticId: event.optimisticAdd.id } : {}),
            },
          ];
        }
      }
      if (nextAdding === state.adding && nextRemoving === state.removing) return state;
      return { adding: nextAdding, removing: nextRemoving };
    }

    case "SEND_SUCCEEDED": {
      const serverIdSet = new Set(event.serverItems.map((pm) => pm.id));
      let nextAdding = state.adding;
      let nextRemoving = state.removing;

      if (event.optimisticId) {
        const optId = event.optimisticId;
        const returnedPendingId =
          typeof event.pendingId === "string" && event.pendingId.trim().length > 0
            ? event.pendingId.trim()
            : null;
        const directTurnOrNoQueueItem = event.mode === "turn" || event.pendingId === null;
        const alreadyInServerSnapshot = Boolean(
          returnedPendingId && serverIdSet.has(returnedPendingId),
        );
        if (directTurnOrNoQueueItem || alreadyInServerSnapshot) {
          const filtered = state.adding.filter((item) => item.id !== optId);
          if (filtered.length !== state.adding.length) nextAdding = filtered;
        } else if (state.adding.some((item) => item.id === optId)) {
          nextAdding = state.adding.map((item) =>
            item.id === optId
              ? {
                  ...item,
                  inFlight: false,
                  ...(returnedPendingId
                    ? { serverPendingId: returnedPendingId, expectedServerPendingId: returnedPendingId }
                    : {}),
                  ...(event.mode === "steering" || event.mode === "queued"
                    ? { kind: event.mode }
                    : {}),
                  confirmedAtMs: event.nowMs,
                }
              : item,
          );
        }
      }

      if (event.originId && event.originOutcome && event.originOutcome !== "fallback_pending") {
        const origId = event.originId;
        if (event.originOutcome === "not_removed" || !serverIdSet.has(origId)) {
          const filtered = state.removing.filter((item) => {
            if (item.id !== origId) return true;
            // Keep an independent still-in-flight manual remove if server still has the item.
            if (event.originOutcome === "not_removed" && item.source === "manual" && item.inFlight && serverIdSet.has(origId)) {
              return true;
            }
            return false;
          });
          if (filtered.length !== state.removing.length) nextRemoving = filtered;
        } else if (state.removing.some((item) => item.id === origId)) {
          nextRemoving = state.removing.map((item) =>
            item.id === origId
              ? { ...item, inFlight: false, confirmedAtMs: event.nowMs }
              : item,
          );
        }
      }

      if (nextAdding === state.adding && nextRemoving === state.removing) return state;
      return { adding: nextAdding, removing: nextRemoving };
    }

    case "SEND_FAILED": {
      const nextAdding = event.optimisticId
        ? state.adding.filter((item) => item.id !== event.optimisticId)
        : state.adding;
      const nextRemoving = event.originId
        ? state.removing.filter((item) => {
            if (item.id !== event.originId) return true;
            // Low-1 (B6): NEVER clear an independent manual remove when edit-replace fails.
            if (item.source === "manual") return true;
            if (
              event.optimisticId &&
              item.replacedByOptimisticId &&
              item.replacedByOptimisticId !== event.optimisticId
            ) {
              return true;
            }
            return false;
          })
        : state.removing;
      if (
        nextAdding.length === state.adding.length &&
        nextRemoving.length === state.removing.length
      ) {
        return state;
      }
      return { adding: nextAdding, removing: nextRemoving };
    }

    case "REMOVE_STARTED": {
      const nextRemoving = [
        ...state.removing.filter((item) => item.id !== event.id),
        {
          id: event.id,
          inFlight: true,
          createdAtMs: event.nowMs,
          confirmedAtMs: null,
          source: "manual" as const,
        },
      ];
      return { adding: state.adding, removing: nextRemoving };
    }

    case "REMOVE_SUCCEEDED": {
      const serverIdSet = new Set(event.serverItems.map((pm) => pm.id));
      if (!event.removed || !serverIdSet.has(event.id)) {
        const filtered = state.removing.filter((item) => item.id !== event.id);
        if (filtered.length === state.removing.length) return state;
        return { adding: state.adding, removing: filtered };
      }
      if (!state.removing.some((item) => item.id === event.id)) return state;
      const nextRemoving = state.removing.map((item) =>
        item.id === event.id
          ? { ...item, inFlight: false, confirmedAtMs: event.nowMs }
          : item,
      );
      return { adding: state.adding, removing: nextRemoving };
    }

    case "REMOVE_FAILED": {
      const filtered = state.removing.filter((item) => item.id !== event.id);
      if (filtered.length === state.removing.length) return state;
      return { adding: state.adding, removing: filtered };
    }

    case "SNAPSHOT_APPLIED":
    case "TICK": {
      if (state.adding.length === 0 && state.removing.length === 0) return state;
      const ctx: OptimisticPruneContext = {
        serverItems: event.serverItems,
        statusKey: event.statusKey,
        totalTurns: event.totalTurns,
        nowMs: event.nowMs,
        forceClear: event.type === "SNAPSHOT_APPLIED" ? event.forceClear : false,
        postConfirmGraceMs: event.postConfirmGraceMs,
      };
      const nextAdding = pruneOptimisticPendingAdding(state.adding, ctx);
      const nextRemoving = pruneOptimisticPendingRemoving(state.removing, ctx);
      if (nextAdding === state.adding && nextRemoving === state.removing) return state;
      return { adding: nextAdding, removing: nextRemoving };
    }
  }
}

/**
 * Computes the next wall-clock timestamp (ms) when a timer should wake up to either:
 * 1. Transition a slow in-flight RPC from "同步中" to "同步较慢" (at `createdAtMs + slowSyncMs`), OR
 * 2. Expire a confirmed entry's post-confirm grace window (at `confirmedAtMs + postConfirmGraceMs`).
 *
 * Returns `null` when NO timer is needed (zero idle timers; already-slow in-flight entries
 * do not schedule further wakeups).
 */
export function computeNextPendingQueueWakeupMs(
  state: PendingQueueMachineState,
  nowMs: number,
  opts?: { slowSyncMs?: number; postConfirmGraceMs?: number },
): number | null {
  const slowSyncMs = opts?.slowSyncMs ?? OPTIMISTIC_SLOW_SYNC_MS;
  const graceMs = opts?.postConfirmGraceMs ?? OPTIMISTIC_POST_CONFIRM_GRACE_MS;
  let nextWake = Infinity;

  for (const add of state.adding) {
    if (add.inFlight === true) {
      if (typeof add.createdAtMs === "number") {
        const slowAt = add.createdAtMs + slowSyncMs;
        if (slowAt > nowMs) {
          nextWake = Math.min(nextWake, slowAt);
        }
      }
    } else if (typeof add.confirmedAtMs === "number") {
      nextWake = Math.min(nextWake, add.confirmedAtMs + graceMs);
    }
  }

  for (const rem of state.removing) {
    if (rem.inFlight === true) {
      const slowAt = rem.createdAtMs + slowSyncMs;
      if (slowAt > nowMs) {
        nextWake = Math.min(nextWake, slowAt);
      }
    } else if (typeof rem.confirmedAtMs === "number") {
      nextWake = Math.min(nextWake, rem.confirmedAtMs + graceMs);
    }
  }

  return Number.isFinite(nextWake) ? nextWake : null;
}

/**
 * Reconciles authoritative host pending messages with client optimistic adds/removals.
 * - Deduplicates server rows strictly by stable `id` (two distinct IDs with identical text
 *   are preserved as two distinct queued entries).
 * - Assigns each item an explicit `displayState` (`stable` | `adding` | `removing` | `replacing`)
 *   and independent per-item `slowSync`.
 * - Guarantees `effectiveCount === displayCount === Math.max(0, authoritativeCount - optimisticRemovingCount + optimisticAddingCount)`.
 *   Edit-replacement of 1 item counts as 1 effective item (never 2).
 * - Splits `hasSlowAddingSync` vs `hasSlowRemovingSync` so slow removals never mislabel fresh adds.
 */
export function reconcilePendingQueue(
  serverItems: readonly PendingMessage[],
  optimisticAdding: readonly OptimisticPendingAdd[],
  optimisticRemoving: ReadonlySet<string> | readonly OptimisticPendingRemove[],
  ctx?: {
    statusKey?: SessionDetail["statusKey"] | null;
    totalTurns?: number | null;
    snapshotSeq?: number;
    nowMs?: number;
    postConfirmGraceMs?: number;
    ttlMs?: number;
    slowSyncMs?: number;
  },
): ReconciledPendingQueue {
  const slowSyncMs = ctx?.slowSyncMs ?? OPTIMISTIC_SLOW_SYNC_MS;
  const authoritativeItems: PendingMessage[] = [];
  const indexById = new Map<string, number>();
  for (const pm of serverItems) {
    if (!pm || !pm.id) continue;
    const existingIdx = indexById.get(pm.id);
    if (existingIdx !== undefined) {
      authoritativeItems[existingIdx] = pm;
    } else {
      indexById.set(pm.id, authoritativeItems.length);
      authoritativeItems.push(pm);
    }
  }

  const serverIdSet = new Set(authoritativeItems.map((pm) => pm.id));
  const removingById = new Map<string, OptimisticPendingRemove | null>();
  if (Array.isArray(optimisticRemoving)) {
    for (const rem of optimisticRemoving) {
      if (shouldKeepOptimisticRemove(rem, serverIdSet, ctx ?? {})) {
        removingById.set(rem.id, rem);
      }
    }
  } else {
    for (const id of optimisticRemoving as ReadonlySet<string>) {
      if (serverIdSet.has(id)) {
        removingById.set(id, null);
      }
    }
  }

  // Filter active optimistic adds first (with 1:1 FIFO unkeyed reconciliation) so we can pair active replacements accurately.
  const activeAdds = filterActiveOptimisticAdds(optimisticAdding, serverIdSet, ctx ?? {});
  const activeAddIds = new Set<string>();
  const replacingByOriginId = new Map<string, string>();
  for (const add of activeAdds) {
    activeAddIds.add(add.id);
    if (add.replacingOriginId && removingById.has(add.replacingOriginId)) {
      replacingByOriginId.set(add.replacingOriginId, add.id);
    }
  }

  let optimisticRemovingCount = 0;
  let inFlightRemovingCount = 0;
  let hasSlowRemovingSync = false;

  const displayItems: ReconciledPendingItem[] = authoritativeItems.map((pm) => {
    if (removingById.has(pm.id)) {
      optimisticRemovingCount += 1;
      const remObj = removingById.get(pm.id);
      if (remObj?.inFlight === true) {
        inFlightRemovingCount += 1;
      }
      const slow = remObj ? isRemoveSlowInFlight(remObj, ctx?.nowMs, slowSyncMs) : false;
      if (slow) hasSlowRemovingSync = true;
      const pairedAddId =
        replacingByOriginId.get(pm.id) ??
        (remObj?.replacedByOptimisticId && activeAddIds.has(remObj.replacedByOptimisticId)
          ? remObj.replacedByOptimisticId
          : null);
      return {
        ...pm,
        optimisticState: "removing" as const,
        displayState: "removing" as const,
        ...(pairedAddId ? { replacedByOptimisticId: pairedAddId } : {}),
        ...(slow ? { slowSync: true } : {}),
      };
    }
    return {
      ...pm,
      displayState: "stable" as const,
    };
  });

  let optimisticAddingCount = 0;
  let inFlightAddingCount = 0;
  let hasSlowAddingSync = false;
  for (const add of activeAdds) {
    optimisticAddingCount += 1;
    if (add.inFlight === true) {
      inFlightAddingCount += 1;
    }
    const slow = isAddSlowInFlight(add, ctx?.nowMs, slowSyncMs);
    if (slow) hasSlowAddingSync = true;
    const isReplacingActiveOrigin = Boolean(
      add.replacingOriginId && removingById.has(add.replacingOriginId),
    );
    displayItems.push({
      id: add.id,
      kind: add.kind,
      text: add.text,
      model: add.model ?? null,
      thinking: add.thinking ?? null,
      optimisticState: "adding",
      displayState: isReplacingActiveOrigin ? "replacing" : "adding",
      ...(isReplacingActiveOrigin && add.replacingOriginId
        ? { replacingOriginId: add.replacingOriginId }
        : {}),
      ...(slow ? { slowSync: true } : {}),
    });
  }

  const authoritativeCount = authoritativeItems.length;
  const effectiveCount = Math.max(
    0,
    authoritativeCount - optimisticRemovingCount + optimisticAddingCount,
  );
  const displayCount = effectiveCount;
  const optimisticReplacingCount = replacingByOriginId.size;
  const hasSlowInFlightSync = hasSlowAddingSync || hasSlowRemovingSync;

  return {
    authoritativeItems,
    authoritativeCount,
    displayItems,
    effectiveCount,
    displayCount,
    optimisticAddingCount,
    optimisticRemovingCount,
    optimisticReplacingCount,
    inFlightAddingCount,
    inFlightRemovingCount,
    hasSlowAddingSync,
    hasSlowRemovingSync,
    hasSlowInFlightSync,
  };
}

/**
 * Pure display formatter for the pending queue summary bar & keyboard-compact bar.
 *
 * INVARIANTS:
 * - Returns `null` ONLY when `displayItems.length === 0`.
 * - `countBadgeText` ALWAYS reflects `effectiveCount = Math.max(0, auth - removing + adding)`:
 *   - When `effectiveCount > 0`: `"排队 N 条"` (plus `" · 含插队"` when active steering exists).
 *   - When `effectiveCount === 0` and only removals remain: `"移除中 N 条"` (NEVER `"排队 0 条"`!).
 * - `addingBadgeText` and `removingBadgeText` are computed INDEPENDENTLY using
 *   `hasSlowAddingSync` and `hasSlowRemovingSync` respectively — concurrent add + remove
 *   displays BOTH without swallowing either or misattributing slow state across them.
 */
export function formatPendingQueueSummary(
  queue: ReconciledPendingQueue,
  opts?: { expanded?: boolean; extraDraftBannerCount?: number },
): PendingQueueSummaryDisplay | null {
  if (queue.displayItems.length === 0) {
    return null;
  }

  const expanded = Boolean(opts?.expanded);
  const extraDraftBannerCount = Math.max(0, opts?.extraDraftBannerCount ?? 0);
  const activeItems = queue.displayItems.filter((pm) => pm.displayState !== "removing");
  const hasSteeringPending = (activeItems.length > 0 ? activeItems : queue.displayItems).some(
    (pm) => pm.kind === "steering",
  );

  const stableAuthoritativeCount = Math.max(
    0,
    queue.authoritativeCount - queue.optimisticRemovingCount,
  );

  let countBadgeParts: string[];
  let addingBadgeText: string | null = null;
  let removingBadgeText: string | null = null;

  if (queue.effectiveCount > 0) {
    countBadgeParts = [
      "排队 ",
      String(queue.effectiveCount),
      " 条",
      ...(hasSteeringPending ? [" · 含插队"] : []),
    ];

    if (queue.optimisticAddingCount > 0) {
      const addWord = queue.hasSlowAddingSync ? "同步较慢" : "同步中";
      addingBadgeText =
        stableAuthoritativeCount === 0
          ? queue.optimisticAddingCount > 1
            ? `${queue.optimisticAddingCount} 条${addWord}`
            : addWord
          : `含 ${queue.optimisticAddingCount} 条${addWord}`;
    }

    if (queue.optimisticRemovingCount > 0) {
      const remWord = queue.hasSlowRemovingSync ? "移除较慢" : "移除中…";
      removingBadgeText =
        queue.optimisticAddingCount > 0 || queue.optimisticRemovingCount > 1
          ? `${queue.optimisticRemovingCount} 条${remWord}`
          : remWord;
    }
  } else {
    // Only removing items remain in `displayItems` (effectiveCount === 0):
    // display "移除中 N 条" rather than "排队 0 条", and avoid duplicating "移除中…"
    // beside "移除中 N 条" unless the removal has actually become slow (>8s, Low-5).
    const removingTotal = Math.max(1, queue.optimisticRemovingCount || queue.displayItems.length);
    countBadgeParts = ["移除中 ", String(removingTotal), " 条"];
    removingBadgeText = queue.hasSlowRemovingSync ? "移除较慢" : null;
  }

  const countBadgeText = countBadgeParts.join("");
  const badgeParts = [addingBadgeText, removingBadgeText].filter((s): s is string => Boolean(s));
  const syncBadgeText = badgeParts.length > 0 ? badgeParts.join(" · ") : null;
  const syncBadgeKind: "adding" | "removing" | "both" | null =
    addingBadgeText && removingBadgeText
      ? "both"
      : addingBadgeText
        ? "adding"
        : removingBadgeText
          ? "removing"
          : null;

  const normalizedSyncText = syncBadgeText ? syncBadgeText.replace(/…/g, "") : "";
  const a11ySyncSuffix = normalizedSyncText ? `，${normalizedSyncText}` : "";
  const compactSyncSuffix = normalizedSyncText ? `（${normalizedSyncText}）` : "";

  const accessibilityLabel =
    queue.effectiveCount > 0
      ? `${expanded ? "收起" : "展开"}排队消息列表（共 ${queue.effectiveCount} 条${a11ySyncSuffix}）`
      : `${expanded ? "收起" : "展开"}排队消息列表（${countBadgeText}${queue.hasSlowRemovingSync ? "，移除较慢" : ""}）`;

  const compactKeyboardLabel =
    queue.effectiveCount > 0
      ? `排队 ${queue.effectiveCount} 条${compactSyncSuffix}${extraDraftBannerCount > 0 ? ` · 另 ${extraDraftBannerCount} 项草稿` : ""}（收起键盘查看）`
      : `${countBadgeText}${queue.hasSlowRemovingSync ? "（移除较慢）" : ""}${extraDraftBannerCount > 0 ? ` · 另 ${extraDraftBannerCount} 项草稿` : ""}（收起键盘查看）`;

  return {
    countBadgeText,
    countBadgeParts,
    addingBadgeText,
    removingBadgeText,
    syncBadgeText,
    syncBadgeKind,
    accessibilityLabel,
    compactKeyboardLabel,
    hasSteeringPending,
  };
}
