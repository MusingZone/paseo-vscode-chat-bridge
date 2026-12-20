import type { ReadingPosition } from "../shared/contracts";
import { setBoundedMapEntry } from "../shared/formatters";

export const MAX_MEMORY_READING_POSITIONS = 200;
export const READING_POSITION_SAVE_DEBOUNCE_MS = 500;
export const PROGRAMMATIC_SCROLL_TIMEOUT_MS = 1500;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export type ScrollRestorePhase =
  | "awaiting_detail"
  | "restoring_bottom"
  | "restoring_offset"
  | "settled";

export type ProgrammaticScrollTarget = "bottom" | "top";

export interface ProgrammaticAnimatedScroll {
  target: ProgrammaticScrollTarget;
  startedAtMs: number;
  expiresAtMs: number;
  lastFrameY: number;
  observedFrame: boolean;
}

export interface ScrollRestoreState {
  phase: ScrollRestorePhase;
  targetOffsetY: number | null;
  targetContentHeight: number | null;
  targetHeaderCollapsed: boolean | null;
  /** Requested expanded history window (if > defaultTurns) that must arrive before settling. */
  targetMaxTurns: number | null;
  /**
   * Pre-expansion measured contentHeight captured when an expanded-history snapshot
   * commits over an already-measured smaller slice, so we wait for post-expansion
   * layout measurement before dispatching/settling `scrollTo`.
   */
  awaitingExpandedLayoutFromHeight: number | null;
  /**
   * Minimum expected post-expansion contentHeight when an expanded-history snapshot commits
   * over an unmeasured baseline slice (`lastMeasuredHeight === 0`), so a queued pre-expansion
   * `onContentSizeChange` from the smaller slice is promoted to `awaitingExpandedLayoutFromHeight`
   * instead of settling prematurely.
   */
  pendingUnmeasuredExpansionMinHeight: number | null;
  /** True while restoring an expanded-history snapshot that committed over an unmeasured slice. */
  unmeasuredExpansionArmed: boolean;
  /** True when an unmeasured expansion settled optimistically and has not yet seen a newer detail. */
  settledAfterUnmeasuredExpansion: boolean;
  /**
   * Outgoing chat's measured contentHeight retained across an intra-ScrollView chat switch
   * until a post-switch `onContentSizeChange` arrives. Enables immediate restoration when
   * target dimensions equal outgoing dimensions while allowing re-evaluation if height changes.
   */
  inheritedContentHeight: number | null;
  settledWithInheritedHeight: boolean;
  savedOutputSig: string | null;
  /** True only after an actual scroll command ran (or short content legitimately needed no scroll). */
  restored: boolean;
  /** Last offset dispatched during restoration so identical re-renders do not spam scrollTo. */
  lastDispatchedY: number | null;
  /** Last contentHeight at which scrollToEnd/scrollTo was dispatched. */
  lastDispatchedContentHeight: number;
  /** Last viewport layoutHeight at which restoring_bottom dispatched scrollToEnd. */
  lastDispatchedLayoutHeight: number;
  /** True once the user explicitly dragged, scrolled away after restore, jumped, or loaded older turns. */
  userInteracted: boolean;
}

export type ScrollRestoreCommand =
  | { kind: "none" }
  | { kind: "scrollToEnd"; animated: false }
  | { kind: "scrollTo"; y: number; animated: false };

export interface ScrollRestoreStepResult {
  command: ScrollRestoreCommand;
  nextState: ScrollRestoreState;
  nearBottom: boolean | null;
  headerCollapsed: boolean | null;
  settledNow: boolean;
  /** Non-null when restoration could not be performed honestly (never fabricate success). */
  impossibleReason: "unmeasured_content" | "unmeasured_layout" | "scroll_ref_unavailable" | null;
}

export function makeReadingPositionKey(sessionUri: string, selectedChatUri?: string | null): string {
  const s = sessionUri.trim();
  const c = selectedChatUri?.trim() || "";
  if (!c) return s;
  return `${s}\u0000${c}`;
}

export function doesDetailSatisfyTargetTurns(params: {
  turnsCount: number;
  turnOffset: number;
  totalTurns: number;
  targetMaxTurns: number | null;
  defaultTurns: number;
  maxLoadableTurns: number;
  requestedMaxTurns?: number | null;
}): boolean {
  const {
    turnsCount,
    turnOffset,
    totalTurns,
    targetMaxTurns,
    defaultTurns,
    maxLoadableTurns,
    requestedMaxTurns,
  } = params;
  if (targetMaxTurns === null || targetMaxTurns <= defaultTurns) {
    return true;
  }
  const effectiveTarget = Math.min(maxLoadableTurns, targetMaxTurns);
  if (turnsCount >= effectiveTarget) {
    return true;
  }
  // Short history: all existing turns are already loaded (nothing older exists on host).
  if (turnOffset <= 0 && totalTurns <= turnsCount) {
    return true;
  }
  // Compacted/truncated host history: this snapshot already came from a subscription
  // that requested >= effectiveTarget turns, so whatever turns the host returned is the
  // full retained window currently available on the host.
  if (
    typeof requestedMaxTurns === "number" &&
    Number.isFinite(requestedMaxTurns) &&
    requestedMaxTurns >= effectiveTarget
  ) {
    return true;
  }
  return false;
}

export function computeUnmeasuredExpansionMinHeight(params: {
  savedContentHeight: number | null;
  prevTurnCount: number;
  expandedTurnCount: number;
  targetMaxTurns: number | null;
}): number | null {
  const { savedContentHeight, prevTurnCount, expandedTurnCount, targetMaxTurns } = params;
  if (
    savedContentHeight === null ||
    !Number.isFinite(savedContentHeight) ||
    savedContentHeight <= 0 ||
    prevTurnCount <= 0 ||
    expandedTurnCount <= prevTurnCount
  ) {
    return null;
  }
  const expectedScale =
    targetMaxTurns !== null && targetMaxTurns > 0
      ? Math.min(1, expandedTurnCount / targetMaxTurns)
      : 1;
  const expectedExpandedHeight = savedContentHeight * expectedScale;
  const sliceFraction = prevTurnCount / expandedTurnCount;
  const thresholdFraction = Math.min(0.8, Math.max(0.45, (sliceFraction + 1) / 2));
  const minHeight = Math.round(expectedExpandedHeight * thresholdFraction);
  return minHeight > 0 ? minHeight : null;
}

export function createInitialScrollRestoreState(
  saved: ReadingPosition | null,
  opts?: { inheritedContentHeight?: number | null },
): ScrollRestoreState {
  const inheritedContentHeight =
    typeof opts?.inheritedContentHeight === "number" &&
    Number.isFinite(opts.inheritedContentHeight) &&
    opts.inheritedContentHeight > 0
      ? opts.inheritedContentHeight
      : null;
  if (saved && saved.mode === "offset") {
    const targetMaxTurns =
      typeof saved.maxTurns === "number" && Number.isFinite(saved.maxTurns) && saved.maxTurns > 0
        ? Math.min(50, Math.round(saved.maxTurns))
        : null;
    const targetContentHeight =
      typeof saved.contentHeight === "number" &&
      Number.isFinite(saved.contentHeight) &&
      saved.contentHeight > 0
        ? Math.round(saved.contentHeight)
        : null;
    return {
      phase: "awaiting_detail",
      targetOffsetY: Math.max(0, Math.round(saved.offsetY)),
      targetContentHeight,
      targetHeaderCollapsed:
        typeof saved.headerCollapsed === "boolean" ? saved.headerCollapsed : null,
      targetMaxTurns,
      awaitingExpandedLayoutFromHeight: null,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      inheritedContentHeight,
      settledWithInheritedHeight: false,
      savedOutputSig: saved.outputSig ?? null,
      restored: false,
      lastDispatchedY: null,
      lastDispatchedContentHeight: 0,
      lastDispatchedLayoutHeight: 0,
      userInteracted: false,
    };
  }
  return {
    phase: "awaiting_detail",
    targetOffsetY: null,
    targetContentHeight: null,
    targetHeaderCollapsed: null,
    targetMaxTurns: null,
    awaitingExpandedLayoutFromHeight: null,
    pendingUnmeasuredExpansionMinHeight: null,
    unmeasuredExpansionArmed: false,
    settledAfterUnmeasuredExpansion: false,
    inheritedContentHeight,
    settledWithInheritedHeight: false,
    savedOutputSig: saved?.outputSig ?? null,
    restored: false,
    lastDispatchedY: null,
    lastDispatchedContentHeight: 0,
    lastDispatchedLayoutHeight: 0,
    userInteracted: false,
  };
}

/**
 * Transitions from `awaiting_detail` into the concrete restoration phase once the target
 * chat's `detail` snapshot has arrived. Returns `hasNewOutputWhileAway = true` when
 * reopening a history position and newer output arrived since the user left.
 */
export function activateScrollRestoreForDetail(
  state: ScrollRestoreState,
  currentOutputSig: string,
  opts?: {
    awaitingExpandedLayoutFromHeight?: number | null;
    pendingUnmeasuredExpansionMinHeight?: number | null;
    unmeasuredExpansionArmed?: boolean;
  },
): { nextState: ScrollRestoreState; hasNewOutputWhileAway: boolean } {
  if (state.userInteracted || state.phase === "settled") {
    return { nextState: state, hasNewOutputWhileAway: false };
  }
  if (state.targetOffsetY !== null) {
    const hasNewOutputWhileAway = Boolean(
      state.savedOutputSig && currentOutputSig && state.savedOutputSig !== currentOutputSig,
    );
    const awaitingExpandedLayoutFromHeight =
      typeof opts?.awaitingExpandedLayoutFromHeight === "number" &&
      Number.isFinite(opts.awaitingExpandedLayoutFromHeight) &&
      opts.awaitingExpandedLayoutFromHeight > 0
        ? opts.awaitingExpandedLayoutFromHeight
        : null;
    const pendingUnmeasuredExpansionMinHeight =
      awaitingExpandedLayoutFromHeight === null &&
      typeof opts?.pendingUnmeasuredExpansionMinHeight === "number" &&
      Number.isFinite(opts.pendingUnmeasuredExpansionMinHeight) &&
      opts.pendingUnmeasuredExpansionMinHeight > 0
        ? opts.pendingUnmeasuredExpansionMinHeight
        : null;
    return {
      nextState: {
        ...state,
        phase: "restoring_offset",
        awaitingExpandedLayoutFromHeight,
        pendingUnmeasuredExpansionMinHeight,
        unmeasuredExpansionArmed: Boolean(opts?.unmeasuredExpansionArmed),
        settledAfterUnmeasuredExpansion: false,
        settledWithInheritedHeight: false,
      },
      hasNewOutputWhileAway,
    };
  }
  return {
    nextState: {
      ...state,
      phase: "restoring_bottom",
      awaitingExpandedLayoutFromHeight: null,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      settledWithInheritedHeight: false,
    },
    hasNewOutputWhileAway: false,
  };
}

/**
 * Applies a late-arriving persisted reading position (e.g. after cold app relaunch)
 * only if the user has not already interacted with scrolling.
 */
export function applyLatePersistedReadingPosition(
  state: ScrollRestoreState,
  saved: ReadingPosition | null,
  hasDetail: boolean,
  currentOutputSig: string,
  opts?: {
    detailSatisfiesTurns?: boolean;
    awaitingExpandedLayoutFromHeight?: number | null;
  },
): { nextState: ScrollRestoreState; applied: boolean; hasNewOutputWhileAway: boolean } {
  if (!saved || state.userInteracted) {
    return { nextState: state, applied: false, hasNewOutputWhileAway: false };
  }
  if (saved.mode !== "offset") {
    return { nextState: state, applied: false, hasNewOutputWhileAway: false };
  }
  const nextTargetY = Math.max(0, Math.round(saved.offsetY));
  const nextTargetMaxTurns =
    typeof saved.maxTurns === "number" && Number.isFinite(saved.maxTurns) && saved.maxTurns > 0
      ? Math.min(50, Math.round(saved.maxTurns))
      : null;
  const nextTargetContentHeight =
    typeof saved.contentHeight === "number" &&
    Number.isFinite(saved.contentHeight) &&
    saved.contentHeight > 0
      ? Math.round(saved.contentHeight)
      : null;
  if (
    state.targetOffsetY === nextTargetY &&
    state.targetMaxTurns === nextTargetMaxTurns &&
    (state.phase === "settled" || state.phase === "restoring_offset")
  ) {
    return { nextState: state, applied: false, hasNewOutputWhileAway: false };
  }
  const detailSatisfiesTurns = opts?.detailSatisfiesTurns ?? true;
  const readyForOffset = hasDetail && detailSatisfiesTurns;
  const awaitingExpandedLayoutFromHeight =
    readyForOffset &&
    typeof opts?.awaitingExpandedLayoutFromHeight === "number" &&
    Number.isFinite(opts.awaitingExpandedLayoutFromHeight) &&
    opts.awaitingExpandedLayoutFromHeight > 0
      ? opts.awaitingExpandedLayoutFromHeight
      : null;
  const hasNewOutputWhileAway = Boolean(
    hasDetail && saved.outputSig && currentOutputSig && saved.outputSig !== currentOutputSig,
  );
  return {
    nextState: {
      phase: readyForOffset ? "restoring_offset" : "awaiting_detail",
      targetOffsetY: nextTargetY,
      targetContentHeight: nextTargetContentHeight,
      targetHeaderCollapsed:
        typeof saved.headerCollapsed === "boolean" ? saved.headerCollapsed : null,
      targetMaxTurns: nextTargetMaxTurns,
      awaitingExpandedLayoutFromHeight,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      inheritedContentHeight: state.inheritedContentHeight,
      settledWithInheritedHeight: false,
      savedOutputSig: saved.outputSig ?? null,
      restored: false,
      lastDispatchedY: null,
      lastDispatchedContentHeight: 0,
      lastDispatchedLayoutHeight: 0,
      userInteracted: false,
    },
    applied: true,
    hasNewOutputWhileAway,
  };
}

export function buildReadingPositionSnapshot(params: {
  offsetY: number;
  contentHeight: number;
  layoutHeight: number;
  headerCollapsed: boolean;
  maxTurns: number;
  outputSig: string;
  nearBottomThresholdPx: number;
  shortContentMarginPx: number;
  nowIso?: string;
}): ReadingPosition | null {
  const {
    offsetY,
    contentHeight,
    layoutHeight,
    headerCollapsed,
    maxTurns,
    outputSig,
    nearBottomThresholdPx,
    shortContentMarginPx,
    nowIso = new Date().toISOString(),
  } = params;
  if (
    !Number.isFinite(contentHeight) ||
    !Number.isFinite(layoutHeight) ||
    contentHeight <= 0 ||
    layoutHeight <= 0
  ) {
    return null;
  }
  const safeOffsetY = Number.isFinite(offsetY) && offsetY >= 0 ? offsetY : 0;
  const maxScrollY = Math.max(0, contentHeight - layoutHeight);
  const clampedY = Math.min(safeOffsetY, maxScrollY);
  const distanceFromBottom = Math.max(0, maxScrollY - clampedY);
  const safeMaxTurns = Number.isInteger(maxTurns) && maxTurns > 0 ? Math.min(50, maxTurns) : undefined;
  const safeOutputSig = outputSig ? outputSig.slice(0, 256) : undefined;

  if (maxScrollY <= shortContentMarginPx) {
    return {
      mode: "bottom",
      offsetY: 0,
      contentHeight: Math.round(contentHeight),
      layoutHeight: Math.round(layoutHeight),
      headerCollapsed: false,
      ...(safeMaxTurns ? { maxTurns: safeMaxTurns } : {}),
      ...(safeOutputSig ? { outputSig: safeOutputSig } : {}),
      updatedAt: nowIso,
    };
  }

  if (distanceFromBottom <= nearBottomThresholdPx) {
    return {
      mode: "bottom",
      offsetY: Math.round(clampedY),
      contentHeight: Math.round(contentHeight),
      layoutHeight: Math.round(layoutHeight),
      headerCollapsed: Boolean(headerCollapsed),
      ...(safeMaxTurns ? { maxTurns: safeMaxTurns } : {}),
      ...(safeOutputSig ? { outputSig: safeOutputSig } : {}),
      updatedAt: nowIso,
    };
  }

  const roundedY = Math.round(clampedY);
  return {
    mode: "offset",
    offsetY: roundedY,
    contentHeight: Math.round(contentHeight),
    layoutHeight: Math.round(layoutHeight),
    headerCollapsed: roundedY <= 4 ? false : Boolean(headerCollapsed),
    ...(safeMaxTurns ? { maxTurns: safeMaxTurns } : {}),
    ...(safeOutputSig ? { outputSig: safeOutputSig } : {}),
    updatedAt: nowIso,
  };
}

/**
 * Pure step evaluator for initial bottom positioning and per-chat history offset
 * restoration across progressive async layout (`onLayout` / `onContentSizeChange`).
 *
 * Guarantees:
 * - Never fabricates success (`restored: true`) when `scrollTo` / `scrollToEnd` is
 *   unavailable or when layout/content has not yet grown enough to reach `targetOffsetY`.
 * - Short/empty chats stay at top with expanded header and `nearBottom: true` (no
 *   useless `scrollToEnd`), yet still scroll to bottom if late content grows past viewport.
 * - Identical re-renders / snapshots dispatch zero duplicate scroll commands.
 */
export function evaluateScrollRestoreStep(
  state: ScrollRestoreState,
  input: {
    hasDetail: boolean;
    contentHeight: number;
    layoutHeight: number;
    canScrollTo: boolean;
    canScrollToEnd: boolean;
    textSelecting: boolean;
    userDragging: boolean;
    momentumScrolling: boolean;
    nearBottomThresholdPx: number;
    shortContentMarginPx: number;
    headerCollapseMinYPx: number;
  },
): ScrollRestoreStepResult {
  if (
    state.phase === "settled" ||
    state.phase === "awaiting_detail" ||
    state.userInteracted ||
    !input.hasDetail ||
    input.textSelecting ||
    input.userDragging ||
    input.momentumScrolling
  ) {
    return {
      command: { kind: "none" },
      nextState: state,
      nearBottom: null,
      headerCollapsed: null,
      settledNow: false,
      impossibleReason: null,
    };
  }

  const contentHeight = Number.isFinite(input.contentHeight) ? input.contentHeight : 0;
  const layoutHeight = Number.isFinite(input.layoutHeight) ? input.layoutHeight : 0;

  if (contentHeight <= 0) {
    return {
      command: { kind: "none" },
      nextState: state,
      nearBottom: null,
      headerCollapsed: null,
      settledNow: false,
      impossibleReason: "unmeasured_content",
    };
  }

  if (state.phase === "restoring_bottom") {
    if (layoutHeight <= 0) {
      // On React Native Fabric / iOS, onContentSizeChange often fires before onLayout;
      // a scrollToEnd issued while viewport height is 0 may be ignored natively. We still
      // dispatch once for environments without onLayout, but intentionally keep
      // `restored: false` and `lastDispatchedLayoutHeight: 0` so the subsequent real
      // `onLayout(h > 0)` ALWAYS re-dispatches `scrollToEnd({ animated: false })`.
      if (!input.canScrollToEnd) {
        return {
          command: { kind: "none" },
          nextState: { ...state, restored: false },
          nearBottom: true,
          headerCollapsed: null,
          settledNow: false,
          impossibleReason: "scroll_ref_unavailable",
        };
      }
      if (
        state.lastDispatchedContentHeight === contentHeight &&
        state.lastDispatchedLayoutHeight === 0
      ) {
        return {
          command: { kind: "none" },
          nextState: state,
          nearBottom: true,
          headerCollapsed: null,
          settledNow: false,
          impossibleReason: null,
        };
      }
      return {
        command: { kind: "scrollToEnd", animated: false },
        nextState: {
          ...state,
          restored: false,
          lastDispatchedContentHeight: contentHeight,
          lastDispatchedLayoutHeight: 0,
        },
        nearBottom: true,
        headerCollapsed: null,
        settledNow: false,
        impossibleReason: null,
      };
    }

    if (contentHeight <= layoutHeight + input.shortContentMarginPx) {
      // Short/empty chat fits inside viewport: no scroll command needed, stay nearBottom
      // and keep phase = "restoring_bottom" so late async content growth still scrolls to bottom.
      return {
        command: { kind: "none" },
        nextState: {
          ...state,
          lastDispatchedContentHeight: contentHeight,
          lastDispatchedLayoutHeight: layoutHeight,
        },
        nearBottom: true,
        headerCollapsed: false,
        settledNow: false,
        impossibleReason: null,
      };
    }

    if (!input.canScrollToEnd) {
      return {
        command: { kind: "none" },
        nextState: { ...state, restored: false },
        nearBottom: true,
        headerCollapsed: null,
        settledNow: false,
        impossibleReason: "scroll_ref_unavailable",
      };
    }

    if (
      state.restored &&
      contentHeight === state.lastDispatchedContentHeight &&
      state.lastDispatchedLayoutHeight > 0 &&
      layoutHeight >= state.lastDispatchedLayoutHeight - 1
    ) {
      return {
        command: { kind: "none" },
        nextState: state,
        nearBottom: true,
        headerCollapsed: null,
        settledNow: false,
        impossibleReason: null,
      };
    }

    return {
      command: { kind: "scrollToEnd", animated: false },
      nextState: {
        ...state,
        restored: true,
        lastDispatchedContentHeight: contentHeight,
        lastDispatchedLayoutHeight: layoutHeight,
      },
      nearBottom: true,
      headerCollapsed: null,
      settledNow: false,
      impossibleReason: null,
    };
  }

  // phase === "restoring_offset"
  if (
    state.awaitingExpandedLayoutFromHeight !== null ||
    (state.pendingUnmeasuredExpansionMinHeight !== null &&
      contentHeight < state.pendingUnmeasuredExpansionMinHeight)
  ) {
    return {
      command: { kind: "none" },
      nextState: { ...state, restored: false },
      nearBottom: false,
      headerCollapsed: null,
      settledNow: false,
      impossibleReason: "unmeasured_content",
    };
  }

  const targetY = Math.max(0, state.targetOffsetY ?? 0);
  const usedInheritedHeight =
    state.inheritedContentHeight !== null &&
    Math.abs(contentHeight - state.inheritedContentHeight) <= 1;

  if (layoutHeight <= 0) {
    if (targetY === 0) {
      if (!input.canScrollTo) {
        return {
          command: { kind: "none" },
          nextState: { ...state, restored: false },
          nearBottom: false,
          headerCollapsed: false,
          settledNow: false,
          impossibleReason: "scroll_ref_unavailable",
        };
      }
      return {
        command: { kind: "scrollTo", y: 0, animated: false },
        nextState: {
          ...state,
          phase: "settled",
          restored: true,
          pendingUnmeasuredExpansionMinHeight: null,
          unmeasuredExpansionArmed: false,
          settledAfterUnmeasuredExpansion: state.unmeasuredExpansionArmed,
          settledWithInheritedHeight: usedInheritedHeight,
          lastDispatchedY: 0,
          lastDispatchedContentHeight: contentHeight,
        },
        nearBottom: false,
        headerCollapsed: false,
        settledNow: true,
        impossibleReason: null,
      };
    }
    return {
      command: { kind: "none" },
      nextState: { ...state, restored: false },
      nearBottom: false,
      headerCollapsed: null,
      settledNow: false,
      impossibleReason: "unmeasured_layout",
    };
  }

  const maxScrollY = Math.max(0, contentHeight - layoutHeight);

  if (targetY === 0) {
    if (maxScrollY <= input.shortContentMarginPx) {
      const savedFromLongChatStillMeasuring =
        state.targetContentHeight === null ||
        (state.targetContentHeight > layoutHeight + input.shortContentMarginPx &&
          contentHeight < state.targetContentHeight - input.shortContentMarginPx);
      if (savedFromLongChatStillMeasuring) {
        return {
          command:
            input.canScrollTo && state.lastDispatchedY !== 0
              ? { kind: "scrollTo", y: 0, animated: false }
              : { kind: "none" },
          nextState: {
            ...state,
            restored: false,
            pendingUnmeasuredExpansionMinHeight: null,
            settledWithInheritedHeight: false,
            lastDispatchedY: 0,
            lastDispatchedContentHeight: contentHeight,
          },
          nearBottom: false,
          headerCollapsed: false,
          settledNow: false,
          impossibleReason: "unmeasured_content",
        };
      }
      return {
        command: { kind: "none" },
        nextState: {
          ...state,
          phase: "settled",
          restored: true,
          pendingUnmeasuredExpansionMinHeight: null,
          unmeasuredExpansionArmed: false,
          settledAfterUnmeasuredExpansion: state.unmeasuredExpansionArmed,
          settledWithInheritedHeight: usedInheritedHeight,
          lastDispatchedY: 0,
          lastDispatchedContentHeight: contentHeight,
        },
        nearBottom: true,
        headerCollapsed: false,
        settledNow: true,
        impossibleReason: null,
      };
    }
    if (!input.canScrollTo) {
      return {
        command: { kind: "none" },
        nextState: { ...state, restored: false },
        nearBottom: false,
        headerCollapsed: false,
        settledNow: false,
        impossibleReason: "scroll_ref_unavailable",
      };
    }
    return {
      command: { kind: "scrollTo", y: 0, animated: false },
      nextState: {
        ...state,
        phase: "settled",
        restored: true,
        pendingUnmeasuredExpansionMinHeight: null,
        unmeasuredExpansionArmed: false,
        settledAfterUnmeasuredExpansion: state.unmeasuredExpansionArmed,
        settledWithInheritedHeight: usedInheritedHeight,
        lastDispatchedY: 0,
        lastDispatchedContentHeight: contentHeight,
      },
      nearBottom: false,
      headerCollapsed: false,
      settledNow: true,
      impossibleReason: null,
    };
  }

  if (maxScrollY <= 0) {
    // Content has not grown past viewport yet (async layout may still expand it).
    // Do NOT fabricate success; keep waiting without jumping to bottom.
    return {
      command: { kind: "none" },
      nextState: {
        ...state,
        restored: false,
      },
      nearBottom: false,
      headerCollapsed: false,
      settledNow: false,
      impossibleReason: "unmeasured_content",
    };
  }

  if (!input.canScrollTo) {
    return {
      command: { kind: "none" },
      nextState: { ...state, restored: false },
      nearBottom: false,
      headerCollapsed: null,
      settledNow: false,
      impossibleReason: "scroll_ref_unavailable",
    };
  }

  const clampedY = Math.round(Math.min(targetY, maxScrollY));
  const reachedTarget = maxScrollY >= targetY - 2;
  const shouldDispatch =
    state.lastDispatchedY !== clampedY || contentHeight !== state.lastDispatchedContentHeight;

  if (reachedTarget) {
    const distanceFromBottom = Math.max(0, maxScrollY - clampedY);
    const nearBottom = distanceFromBottom <= input.nearBottomThresholdPx;
    const headerCollapsed =
      clampedY <= 4
        ? false
        : state.targetHeaderCollapsed !== null
          ? state.targetHeaderCollapsed
          : clampedY >= input.headerCollapseMinYPx;
    return {
      command: shouldDispatch ? { kind: "scrollTo", y: clampedY, animated: false } : { kind: "none" },
      nextState: {
        ...state,
        phase: "settled",
        restored: true,
        pendingUnmeasuredExpansionMinHeight: null,
        unmeasuredExpansionArmed: false,
        settledAfterUnmeasuredExpansion: state.unmeasuredExpansionArmed,
        settledWithInheritedHeight: usedInheritedHeight,
        lastDispatchedY: clampedY,
        lastDispatchedContentHeight: contentHeight,
      },
      nearBottom,
      headerCollapsed,
      settledNow: true,
      impossibleReason: null,
    };
  }

  // Partial progress: scroll as far as current content allows, stay in `restoring_offset`
  // with `restored: false` so subsequent async layout growth finishes reaching `targetY`.
  return {
    command: shouldDispatch ? { kind: "scrollTo", y: clampedY, animated: false } : { kind: "none" },
    nextState: {
      ...state,
      restored: false,
      pendingUnmeasuredExpansionMinHeight: null,
      settledWithInheritedHeight: false,
      lastDispatchedY: clampedY,
      lastDispatchedContentHeight: contentHeight,
    },
    nearBottom: false,
    headerCollapsed: null,
    settledNow: false,
    impossibleReason: null,
  };
}

export interface PendingRestoreEcho {
  expectedY: number;
  preDispatchY: number | null;
  prependDeltaH: number;
  expiresAtMs: number;
}

export const MAX_PENDING_RESTORE_ECHOES = 16;

export function enqueuePendingRestoreEcho(
  queue: readonly PendingRestoreEcho[],
  entry: PendingRestoreEcho,
  nowMs: number,
): PendingRestoreEcho[] {
  const active = queue
    .filter((item) => nowMs <= item.expiresAtMs)
    .map((item) => ({
      ...item,
      expiresAtMs: Math.max(item.expiresAtMs, entry.expiresAtMs),
    }));
  active.push(entry);
  if (active.length > MAX_PENDING_RESTORE_ECHOES) {
    return active.slice(active.length - MAX_PENDING_RESTORE_ECHOES);
  }
  return active;
}

export type MatchPendingRestoreEchoResult =
  | { kind: "none"; nextQueue: PendingRestoreEcho[] }
  | { kind: "matched_echo"; nextQueue: PendingRestoreEcho[]; isFinal: boolean }
  | { kind: "matched_prepend_shift"; nextQueue: PendingRestoreEcho[] };

export function matchPendingRestoreEcho(
  queue: readonly PendingRestoreEcho[],
  input: {
    contentOffsetY: number;
    isUserDriven: boolean;
    nowMs: number;
  },
): MatchPendingRestoreEchoResult {
  if (queue.length === 0 || input.isUserDriven) {
    return { kind: "none", nextQueue: [] };
  }
  const active = queue.filter((item) => input.nowMs <= item.expiresAtMs);
  if (active.length === 0) {
    return { kind: "none", nextQueue: [] };
  }
  const rawY = Number.isFinite(input.contentOffsetY) ? input.contentOffsetY : 0;
  const safeY = Math.max(0, rawY);

  for (let i = 0; i < active.length; i += 1) {
    if (Math.abs(rawY - active[i].expectedY) <= 4) {
      const remaining = active.slice(i + 1);
      return {
        kind: "matched_echo",
        nextQueue: remaining,
        isFinal: remaining.length === 0,
      };
    }
  }

  for (let i = 0; i < active.length; i += 1) {
    const echo = active[i];
    if (
      echo.prependDeltaH > 0 &&
      ((echo.preDispatchY !== null &&
        Math.abs(safeY - (echo.preDispatchY + echo.prependDeltaH)) <= 48) ||
        Math.abs(safeY - (echo.expectedY + echo.prependDeltaH)) <= 48 ||
        Math.abs(safeY - echo.prependDeltaH) <= 48)
    ) {
      return {
        kind: "matched_prepend_shift",
        nextQueue: active,
      };
    }
  }

  return { kind: "none", nextQueue: active };
}

export interface PendingBottomAck {
  prevObservedY: number | null;
  prevBottomY: number | null;
  prevLayoutHeight?: number | null;
  expiresAtMs: number;
}

/**
 * Merges an incoming bottom-acknowledgement window with an unexpired existing one
 * so multi-frame iOS keyboard/header viewport shrinks (e.g. `600 -> 450 -> 320` or
 * `<20px` per-frame animation steps) and intermediate rAF `scrollToEnd` dispatches
 * NEVER overwrite the original pre-shrink `prevLayoutHeight`, `prevBottomY`, or
 * `prevObservedY`, and never truncate an active acknowledgement window.
 */
export function mergePendingBottomAck(
  existing: PendingBottomAck | null,
  next: PendingBottomAck,
  nowMs: number,
): PendingBottomAck {
  if (!existing || nowMs > existing.expiresAtMs) {
    return next;
  }
  const existingLayoutH =
    typeof existing.prevLayoutHeight === "number" && existing.prevLayoutHeight > 0
      ? existing.prevLayoutHeight
      : 0;
  const nextLayoutH =
    typeof next.prevLayoutHeight === "number" && next.prevLayoutHeight > 0
      ? next.prevLayoutHeight
      : 0;
  const mergedLayoutH = Math.max(existingLayoutH, nextLayoutH);
  const mergedPrevBottomY =
    existing.prevBottomY !== null && next.prevBottomY !== null
      ? Math.min(existing.prevBottomY, next.prevBottomY)
      : (existing.prevBottomY ?? next.prevBottomY);
  const mergedPrevObservedY = existing.prevObservedY ?? next.prevObservedY;
  return {
    prevObservedY: mergedPrevObservedY,
    prevBottomY: mergedPrevBottomY,
    ...(mergedLayoutH > 0 ? { prevLayoutHeight: mergedLayoutH } : {}),
    expiresAtMs: Math.max(existing.expiresAtMs, next.expiresAtMs),
  };
}

export interface NonUserScrollInput {
  phase: ScrollRestorePhase;
  restored: boolean;
  wasNearBottom: boolean;
  nearNow: boolean;
  contentOffsetY: number;
  contentHeight: number;
  layoutHeight: number;
  prevContentHeight: number;
  prevLayoutHeight?: number;
  lastDispatchedContentHeight: number;
  lastDispatchedLayoutHeight?: number;
  lastScrolledHeight: number;
  lastObservedScrollY: number | null;
  hasPendingFollow: boolean;
  pendingBottomAck: PendingBottomAck | null;
  programmaticScroll?: ProgrammaticAnimatedScroll | null;
  nowMs: number;
  nearBottomThresholdPx: number;
  topThresholdPx: number;
}

export type NonUserScrollDisposition =
  | { kind: "ignore_awaiting_detail" }
  | { kind: "ignore_restoring_offset" }
  | {
      kind: "programmatic_animation";
      target: ProgrammaticScrollTarget;
      completed: boolean;
      nextLastFrameY: number;
      shouldScheduleFollow: boolean;
    }
  | { kind: "continue_restoring_bottom"; shouldStepRestore: boolean; recordObservedY: boolean }
  | { kind: "preserve_bottom_follow"; shouldScheduleFollow: boolean }
  | { kind: "process_normal"; markUserInteracted: boolean };

export function isIgnorableNativePassiveScrollReset(input: {
  platform: string;
  phase: ScrollRestorePhase;
  isUserDriven: boolean;
  contentOffsetY: number;
  lastObservedScrollY: number | null;
  topThresholdPx: number;
  hasActiveProgrammaticScroll: boolean;
}): boolean {
  return (
    input.platform !== "web" &&
    input.phase === "settled" &&
    !input.isUserDriven &&
    !input.hasActiveProgrammaticScroll &&
    input.contentOffsetY <= input.topThresholdPx &&
    typeof input.lastObservedScrollY === "number" &&
    input.lastObservedScrollY > Math.max(80, input.topThresholdPx + 12)
  );
}

/**
 * Classifies a non-drag, non-momentum `onScroll` event so layout growth, queued mount
 * echoes, intermediate animated programmatic frames, and pending streaming-follow updates
 * never falsely terminate bottom anchoring or overwrite persisted reading positions, while
 * genuine non-drag scrolls away from target (such as desktop web mouse-wheel scroll or
 * direction reversal mid-animation) still take control immediately.
 */
export function classifyNonUserScrollEvent(
  input: NonUserScrollInput,
): NonUserScrollDisposition {
  if (input.phase === "awaiting_detail") {
    return { kind: "ignore_awaiting_detail" };
  }
  if (input.phase === "restoring_offset") {
    return { kind: "ignore_restoring_offset" };
  }

  const y = Number.isFinite(input.contentOffsetY) ? Math.max(0, input.contentOffsetY) : 0;
  const contentGrew =
    (input.prevContentHeight > 0 && input.contentHeight > input.prevContentHeight + 1) ||
    (input.phase === "restoring_bottom" &&
      input.lastDispatchedContentHeight > 0 &&
      input.contentHeight > input.lastDispatchedContentHeight + 1);

  const prog = input.programmaticScroll ?? null;
  if (prog && input.nowMs <= prog.expiresAtMs) {
    if (prog.target === "top") {
      if (y <= input.topThresholdPx) {
        return {
          kind: "programmatic_animation",
          target: "top",
          completed: true,
          nextLastFrameY: y,
          shouldScheduleFollow: false,
        };
      }
      if (y <= prog.lastFrameY + 2) {
        return {
          kind: "programmatic_animation",
          target: "top",
          completed: false,
          nextLastFrameY: Math.min(prog.lastFrameY, y),
          shouldScheduleFollow: false,
        };
      }
      // Downward reversal (e.g., web mouse wheel down) interrupts Return-to-Top immediately.
    } else {
      const grewPastScrolled =
        input.lastScrolledHeight > 0 && input.contentHeight > input.lastScrolledHeight + 1;
      const needsFollow = input.hasPendingFollow || contentGrew || grewPastScrolled;
      const reachedCurrentBottom =
        input.layoutHeight > 0 && input.contentHeight > 0
          ? input.contentHeight - (y + input.layoutHeight) <= 2
          : input.nearNow;
      const reachedPreGrowthBottom =
        contentGrew && input.layoutHeight > 0 && input.prevContentHeight > 0
          ? input.prevContentHeight - (y + input.layoutHeight) <= 2
          : false;
      if (input.nearNow && (reachedCurrentBottom || reachedPreGrowthBottom)) {
        return {
          kind: "programmatic_animation",
          target: "bottom",
          completed: true,
          nextLastFrameY: y,
          shouldScheduleFollow: needsFollow,
        };
      }
      if (y >= prog.lastFrameY - 2) {
        return {
          kind: "programmatic_animation",
          target: "bottom",
          completed: false,
          nextLastFrameY: Math.max(prog.lastFrameY, y),
          shouldScheduleFollow: needsFollow,
        };
      }
      // Upward reversal (e.g., web mouse wheel up) interrupts Jump-to-Latest immediately.
    }
  }

  if (input.nearNow) {
    return { kind: "process_normal", markUserInteracted: false };
  }

  const movedUpwardFromObserved =
    input.lastObservedScrollY !== null && y < input.lastObservedScrollY - 2;

  const nearPrevBottom =
    input.prevContentHeight > 0 &&
    input.layoutHeight > 0 &&
    input.prevContentHeight - (y + input.layoutHeight) <= input.nearBottomThresholdPx;
  const nearLastScrolledBottom =
    input.lastScrolledHeight > 0 &&
    input.layoutHeight > 0 &&
    input.lastScrolledHeight - (y + input.layoutHeight) <= input.nearBottomThresholdPx;
  const nearPriorBottom = nearPrevBottom || nearLastScrolledBottom;

  const ack = input.pendingBottomAck;
  const ackActive = ack !== null && input.nowMs <= ack.expiresAtMs;
  const prevLayoutH =
    typeof input.prevLayoutHeight === "number" && input.prevLayoutHeight > 0
      ? input.prevLayoutHeight
      : 0;
  const ackPrevLayoutH =
    ackActive && typeof ack.prevLayoutHeight === "number" && ack.prevLayoutHeight > 0
      ? ack.prevLayoutHeight
      : 0;
  const effectivePrevLayoutH = Math.max(prevLayoutH, ackPrevLayoutH);
  const viewportShrank =
    input.layoutHeight > 0 &&
    ((effectivePrevLayoutH > 0 && input.layoutHeight < effectivePrevLayoutH - 1) ||
      (typeof input.lastDispatchedLayoutHeight === "number" &&
        input.lastDispatchedLayoutHeight > 0 &&
        input.layoutHeight < input.lastDispatchedLayoutHeight - 1));
  const refContentHForShrink =
    input.prevContentHeight > 0
      ? input.prevContentHeight
      : input.lastScrolledHeight > 0
        ? input.lastScrolledHeight
        : input.contentHeight;
  const nearPrevViewportBottom =
    viewportShrank &&
    effectivePrevLayoutH > 0 &&
    refContentHForShrink > 0 &&
    refContentHForShrink - (y + effectivePrevLayoutH) <= input.nearBottomThresholdPx;

  const matchesPreScrollToEndY =
    ackActive &&
    ((ack.prevObservedY !== null && Math.abs(y - ack.prevObservedY) <= 4) ||
      (ack.prevBottomY !== null && Math.abs(y - ack.prevBottomY) <= 4) ||
      (ack.prevObservedY === null && y <= input.topThresholdPx));

  if (input.phase === "restoring_bottom") {
    if (!input.restored && y <= input.topThresholdPx) {
      return {
        kind: "continue_restoring_bottom",
        shouldStepRestore: true,
        recordObservedY: false,
      };
    }
    if (
      !movedUpwardFromObserved &&
      (contentGrew || viewportShrank) &&
      (nearPriorBottom || nearPrevViewportBottom || y <= input.topThresholdPx)
    ) {
      return {
        kind: "continue_restoring_bottom",
        shouldStepRestore: true,
        recordObservedY: y > input.topThresholdPx,
      };
    }
    if (input.lastObservedScrollY === null && y <= input.topThresholdPx) {
      const layoutChanged =
        input.layoutHeight > 0 &&
        typeof input.lastDispatchedLayoutHeight === "number" &&
        input.lastDispatchedLayoutHeight > 0 &&
        input.layoutHeight !== input.lastDispatchedLayoutHeight;
      return {
        kind: "continue_restoring_bottom",
        shouldStepRestore:
          !input.restored ||
          layoutChanged ||
          (input.contentHeight > 0 &&
            input.contentHeight !== input.lastDispatchedContentHeight),
        recordObservedY: false,
      };
    }
    if (!movedUpwardFromObserved && matchesPreScrollToEndY) {
      return {
        kind: "continue_restoring_bottom",
        shouldStepRestore: false,
        recordObservedY: y > input.topThresholdPx,
      };
    }
    return { kind: "process_normal", markUserInteracted: true };
  }

  // phase === "settled" and !nearNow
  if (
    input.wasNearBottom &&
    !movedUpwardFromObserved &&
    ((contentGrew && nearPriorBottom) ||
      (viewportShrank && nearPrevViewportBottom) ||
      (input.hasPendingFollow && (nearPriorBottom || nearPrevViewportBottom)) ||
      matchesPreScrollToEndY)
  ) {
    return {
      kind: "preserve_bottom_follow",
      shouldScheduleFollow:
        input.hasPendingFollow || (viewportShrank && nearPrevViewportBottom),
    };
  }

  return { kind: "process_normal", markUserInteracted: true };
}

// ─── Module-level memory store & debounced persistence ──────────────────────

const memoryReadingPositions = new Map<string, ReadingPosition>();
const localWriteTimestampByKey = new Map<string, number>();

interface DebouncedReadingPositionSave {
  timer: ReturnType<typeof setTimeout>;
  key: string;
  saveRpc: (payload: {
    readingPosition: { key: string; position: ReadingPosition };
  }) => Promise<unknown>;
}

const debouncedReadingSaves = new Map<string, DebouncedReadingPositionSave>();

/** Pure read-only lookup (safe inside useState initializers / render). */
export function peekMemoryReadingPosition(key: string): ReadingPosition | null {
  if (!key || FORBIDDEN_KEYS.has(key)) return null;
  const pos = memoryReadingPositions.get(key);
  return pos ? { ...pos } : null;
}

export function setMemoryReadingPosition(
  key: string,
  position: ReadingPosition,
  opts?: { userInitiated?: boolean },
): void {
  if (!key || FORBIDDEN_KEYS.has(key)) return;
  if (opts?.userInitiated !== false) {
    const ts = Date.parse(position.updatedAt || "") || Date.now();
    localWriteTimestampByKey.set(key, ts);
  }
  setBoundedMapEntry(
    memoryReadingPositions,
    key,
    { ...position },
    MAX_MEMORY_READING_POSITIONS,
    (candidateKey) => !debouncedReadingSaves.has(candidateKey),
    (evictedKey) => {
      localWriteTimestampByKey.delete(evictedKey);
    },
  );
}

export function hydrateReadingPositionFromServer(
  key: string,
  serverPosition: ReadingPosition | null,
): ReadingPosition | null {
  if (!key || FORBIDDEN_KEYS.has(key)) return null;
  const existing = memoryReadingPositions.get(key) ?? null;
  if (!serverPosition) return existing ? { ...existing } : null;
  const serverTs = Date.parse(serverPosition.updatedAt || "") || 0;
  const localTs = localWriteTimestampByKey.get(key) ?? -1;
  if (existing && localTs >= serverTs) {
    return { ...existing };
  }
  setBoundedMapEntry(
    memoryReadingPositions,
    key,
    { ...serverPosition },
    MAX_MEMORY_READING_POSITIONS,
    (candidateKey) => !debouncedReadingSaves.has(candidateKey),
    (evictedKey) => {
      localWriteTimestampByKey.delete(evictedKey);
    },
  );
  return { ...serverPosition };
}

export function cancelDebouncedReadingPositionSave(key?: string): void {
  if (key) {
    const entry = debouncedReadingSaves.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      debouncedReadingSaves.delete(key);
    }
    return;
  }
  for (const entry of debouncedReadingSaves.values()) {
    clearTimeout(entry.timer);
  }
  debouncedReadingSaves.clear();
}

export function scheduleDebouncedReadingPositionSave(params: {
  key: string;
  position: ReadingPosition;
  saveRpc: (payload: {
    readingPosition: { key: string; position: ReadingPosition };
  }) => Promise<unknown>;
  delayMs?: number;
}): void {
  const { key, position, saveRpc, delayMs = READING_POSITION_SAVE_DEBOUNCE_MS } = params;
  if (!key || FORBIDDEN_KEYS.has(key)) return;
  setMemoryReadingPosition(key, position);
  cancelDebouncedReadingPositionSave(key);
  const timer = setTimeout(() => {
    debouncedReadingSaves.delete(key);
    const latest = memoryReadingPositions.get(key);
    if (!latest) return;
    void Promise.resolve(saveRpc({ readingPosition: { key, position: latest } })).catch(() => {});
  }, delayMs);
  debouncedReadingSaves.set(key, { timer, key, saveRpc });
}

export function flushDebouncedReadingPositionSave(key?: string): void {
  const keys = key ? [key] : [...debouncedReadingSaves.keys()];
  for (const k of keys) {
    const entry = debouncedReadingSaves.get(k);
    if (!entry) continue;
    clearTimeout(entry.timer);
    debouncedReadingSaves.delete(k);
    const latest = memoryReadingPositions.get(k);
    if (latest) {
      void Promise.resolve(entry.saveRpc({ readingPosition: { key: k, position: latest } })).catch(
        () => {},
      );
    }
  }
}

export function persistReadingPositionNow(params: {
  key: string;
  position: ReadingPosition;
  saveRpc: (payload: {
    readingPosition: { key: string; position: ReadingPosition };
  }) => Promise<unknown>;
}): void {
  const { key, position, saveRpc } = params;
  if (!key || FORBIDDEN_KEYS.has(key)) return;
  cancelDebouncedReadingPositionSave(key);
  setMemoryReadingPosition(key, position);
  void Promise.resolve(saveRpc({ readingPosition: { key, position } })).catch(() => {});
}

export function clearReadingPositionMemoryForTests(): void {
  cancelDebouncedReadingPositionSave();
  memoryReadingPositions.clear();
  localWriteTimestampByKey.clear();
}
