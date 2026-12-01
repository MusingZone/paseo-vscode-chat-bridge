import {
  cloneElement,
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  TextInput,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";

export const HEADER_COLLAPSE_DURATION_MS = 180;
export const PANEL_OPEN_DURATION_MS = 160;
export const PANEL_CLOSE_DURATION_MS = 130;
export const HEADER_ANCHOR_ECHO_TTL_MS = 240;
export const MAX_HEADER_ANCHOR_PENDING_ECHOES = 24;
export const PROGRAMMATIC_HEADER_SCROLL_TIMEOUT_MS = 1500;

export interface HeaderAnchorExpectedEcho {
  y: number;
  expiresAtMs: number;
}

export interface HeaderScrollAnchorState {
  transitionId: number;
  /** Scroll Y right before this transition began anchoring. */
  originY: number;
  /** Cumulative applied scroll delta during this transition (`lastTargetY - originY`). */
  appliedDeltaH: number;
  /** Most recent target Y dispatched by header anchoring. */
  lastTargetY: number;
  /** Bounded set of dispatched target Ys (plus initial originY) awaiting native echo. */
  pendingEchoes: HeaderAnchorExpectedEcho[];
  /** Expiry timestamp for the anchor echo window after the most recent step. */
  expiresAtMs: number;
}

export interface HeaderAnchorStepInput {
  transitionId: number;
  deltaH: number;
  currentScrollY: number;
  minAnchoredY: number;
  maxScrollY: number;
  nowMs: number;
  echoTtlMs?: number;
}

export interface HeaderAnchorStepResult {
  dispatched: boolean;
  targetY: number;
  actualDeltaY: number;
  nextState: HeaderScrollAnchorState;
}

/**
 * Advances header-collapse/expand scroll anchoring for one animation height step.
 *
 * Anchors cumulatively from `originY + appliedDeltaH` (never from potentially delayed
 * native `onScroll` echoes), rebases cleanly on mid-flight reversals while retaining
 * unexpired echoes from the superseded transition, and maintains a bounded multi-frame
 * echo list instead of a single-slot ref so delayed, out-of-order, or coalesced native
 * echoes never cause backward jumps or anchoring drift.
 */
export function stepHeaderScrollAnchor(
  prev: HeaderScrollAnchorState | null,
  input: HeaderAnchorStepInput,
): HeaderAnchorStepResult {
  const ttl = input.echoTtlMs ?? HEADER_ANCHOR_ECHO_TTL_MS;
  const unexpiredPrev = prev && input.nowMs <= prev.expiresAtMs ? prev : null;
  const retainedEchoes = unexpiredPrev
    ? unexpiredPrev.pendingEchoes.filter((e) => input.nowMs <= e.expiresAtMs)
    : [];
  const sameTransition = unexpiredPrev !== null && unexpiredPrev.transitionId === input.transitionId;

  const originY = sameTransition
    ? unexpiredPrev.originY
    : unexpiredPrev
      ? unexpiredPrev.lastTargetY
      : input.currentScrollY;
  const prevTargetY = sameTransition ? unexpiredPrev.lastTargetY : originY;
  const prevApplied = sameTransition ? unexpiredPrev.appliedDeltaH : 0;

  const rawTargetY = originY + prevApplied + input.deltaH;
  const clampedTargetY = Math.round(
    Math.max(input.minAnchoredY, Math.min(input.maxScrollY, rawTargetY)),
  );
  const actualDeltaY = clampedTargetY - prevTargetY;
  const nextApplied = clampedTargetY - originY;
  const nextExpiresAtMs = input.nowMs + ttl;

  const nextEchoes: HeaderAnchorExpectedEcho[] = [...retainedEchoes];
  if (!unexpiredPrev && Math.abs(actualDeltaY) >= 1) {
    nextEchoes.push({ y: Math.round(originY), expiresAtMs: nextExpiresAtMs });
  }
  if (Math.abs(actualDeltaY) >= 1) {
    nextEchoes.push({ y: clampedTargetY, expiresAtMs: nextExpiresAtMs });
  }
  const trimmedEchoes =
    nextEchoes.length > MAX_HEADER_ANCHOR_PENDING_ECHOES
      ? nextEchoes.slice(nextEchoes.length - MAX_HEADER_ANCHOR_PENDING_ECHOES)
      : nextEchoes;

  return {
    dispatched: Math.abs(actualDeltaY) >= 1,
    targetY: clampedTargetY,
    actualDeltaY,
    nextState: {
      transitionId: input.transitionId,
      originY,
      appliedDeltaH: nextApplied,
      lastTargetY: clampedTargetY,
      pendingEchoes: trimmedEchoes,
      expiresAtMs: nextExpiresAtMs,
    },
  };
}

export type MatchHeaderAnchorEchoResult =
  | { kind: "inactive"; nextState: null }
  | { kind: "matched_echo"; nextState: HeaderScrollAnchorState }
  | { kind: "user_override"; nextState: null };

/**
 * Reconciles an incoming native `onScroll` offset against active header-anchor echoes.
 *
 * - Any user-driven gesture (`isUserDriven`) immediately clears anchoring (`user_override`).
 * - Delayed, out-of-order, or coalesced native echoes matching any unexpired dispatched
 *   target (within ±3px for Retina subpixel rounding) consume ONLY that matched entry so
 *   neither earlier nor later echoes are lost.
 * - Non-matching non-drag scrolls (e.g. desktop mouse wheel away from the anchor trajectory)
 *   immediately return `user_override` and clear state so real user scrolling is never suppressed.
 */
export function matchHeaderScrollAnchorEcho(
  state: HeaderScrollAnchorState | null,
  input: { y: number; isUserDriven: boolean; nowMs: number; tolerancePx?: number },
): MatchHeaderAnchorEchoResult {
  if (!state || input.nowMs > state.expiresAtMs) {
    return { kind: "inactive", nextState: null };
  }
  if (input.isUserDriven) {
    return { kind: "user_override", nextState: null };
  }
  const activeEchoes = state.pendingEchoes.filter((e) => input.nowMs <= e.expiresAtMs);
  const tol = input.tolerancePx ?? 3;
  const safeY = Number.isFinite(input.y) ? Math.max(0, input.y) : 0;

  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < activeEchoes.length; i += 1) {
    const dist = Math.abs(safeY - activeEchoes[i].y);
    if (dist <= tol && dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) {
    const remaining = [...activeEchoes.slice(0, bestIdx), ...activeEchoes.slice(bestIdx + 1)];
    return {
      kind: "matched_echo",
      nextState: {
        ...state,
        pendingEchoes: remaining,
      },
    };
  }

  if (Math.abs(safeY - state.lastTargetY) <= tol) {
    return {
      kind: "matched_echo",
      nextState: {
        ...state,
        pendingEchoes: activeEchoes,
      },
    };
  }

  return { kind: "user_override", nextState: null };
}

export interface ProgrammaticScrollTrack {
  target: "top" | "bottom";
  startedAtMs: number;
  expiresAtMs: number;
  lastFrameY: number;
  observedFrame: boolean;
}

export type ProgrammaticScrollStepResult =
  | { kind: "inactive" }
  | { kind: "in_progress"; nextTrack: ProgrammaticScrollTrack }
  | { kind: "completed"; target: "top" | "bottom" }
  | { kind: "interrupted"; interruptedAtY: number };

/**
 * Tracks an explicitly requested animated Return-to-Top or Jump-to-Latest scroll across
 * intermediate native `onScroll` frames while cancelling immediately on real user drag,
 * momentum, or opposite-direction wheel reversal.
 */
export function advanceProgrammaticScrollTrack(
  track: ProgrammaticScrollTrack | null,
  input: {
    contentOffsetY: number;
    contentHeight: number;
    layoutHeight: number;
    isUserDriven: boolean;
    nowMs: number;
    topThresholdPx: number;
    nearBottomThresholdPx: number;
  },
): ProgrammaticScrollStepResult {
  if (!track || input.nowMs > track.expiresAtMs) {
    return { kind: "inactive" };
  }
  if (input.isUserDriven) {
    return { kind: "interrupted", interruptedAtY: track.lastFrameY };
  }
  const y = Number.isFinite(input.contentOffsetY) ? Math.max(0, input.contentOffsetY) : 0;
  if (track.target === "top") {
    if (y <= input.topThresholdPx) {
      return { kind: "completed", target: "top" };
    }
    if (y <= track.lastFrameY + 2) {
      return {
        kind: "in_progress",
        nextTrack: {
          ...track,
          lastFrameY: Math.min(track.lastFrameY, y),
          observedFrame: true,
        },
      };
    }
    return { kind: "interrupted", interruptedAtY: track.lastFrameY };
  }

  const distanceFromBottom =
    input.layoutHeight > 0 && input.contentHeight > 0
      ? input.contentHeight - (y + input.layoutHeight)
      : 0;
  const nearNow = distanceFromBottom <= input.nearBottomThresholdPx;
  if (nearNow && distanceFromBottom <= 2) {
    return { kind: "completed", target: "bottom" };
  }
  if (y >= track.lastFrameY - 2) {
    return {
      kind: "in_progress",
      nextTrack: {
        ...track,
        lastFrameY: Math.max(track.lastFrameY, y),
        observedFrame: true,
      },
    };
  }
  return { kind: "interrupted", interruptedAtY: track.lastFrameY };
}

let cachedReduceMotion = false;
let globalListenerAttached = false;

function ensureGlobalReduceMotionSubscription(): void {
  if (globalListenerAttached) return;
  globalListenerAttached = true;
  try {
    if (typeof AccessibilityInfo?.isReduceMotionEnabled === "function") {
      void Promise.resolve(AccessibilityInfo.isReduceMotionEnabled())
        .then((enabled) => {
          cachedReduceMotion = Boolean(enabled);
        })
        .catch(() => {});
    }
    if (typeof AccessibilityInfo?.addEventListener === "function") {
      AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled: boolean) => {
        cachedReduceMotion = Boolean(enabled);
      });
    }
  } catch {
    // Ignore environments without AccessibilityInfo support
  }
}

ensureGlobalReduceMotionSubscription();

/**
 * Tracks OS reduced-motion preference (`AccessibilityInfo.isReduceMotionEnabled`
 * + `reduceMotionChanged`) so all header and panel animations snap in 0ms when
 * the user prefers reduced motion.
 */
export function useReducedMotion(): boolean {
  const [reduceMotion, setReduceMotion] = useState<boolean>(() => cachedReduceMotion);
  const reduceMotionRef = useRef(reduceMotion);

  useLayoutEffect(() => {
    reduceMotionRef.current = reduceMotion;
  }, [reduceMotion]);

  useEffect(() => {
    let alive = true;
    try {
      if (typeof AccessibilityInfo?.isReduceMotionEnabled === "function") {
        void Promise.resolve(AccessibilityInfo.isReduceMotionEnabled())
          .then((enabled) => {
            const next = Boolean(enabled);
            if (alive && reduceMotionRef.current !== next) {
              setReduceMotion(next);
            }
          })
          .catch(() => {});
      }
      if (typeof AccessibilityInfo?.addEventListener === "function") {
        const sub = AccessibilityInfo.addEventListener(
          "reduceMotionChanged",
          (enabled: boolean) => {
            const next = Boolean(enabled);
            if (alive && reduceMotionRef.current !== next) {
              setReduceMotion(next);
            }
          },
        );
        return () => {
          alive = false;
          sub?.remove?.();
        };
      }
    } catch {
      // Ignore unsupported host implementations
    }
    return () => {
      alive = false;
    };
  }, []);

  return reduceMotion;
}

export interface HeaderCollapseMotionInput {
  collapsed: boolean;
  compact: boolean;
  /** Disable animation (e.g., while dragging iOS text-selection handles). */
  disabled?: boolean;
  /**
   * Invoked on intermediate/final animated height steps `(currentHeight, deltaHeight, transitionId)`
   * so callers can compensate `ScrollView` `contentOffset.y` when stationary without fighting
   * user gestures or losing track of transition boundaries.
   */
  onAnimatedHeightStep?: (currentHeight: number, deltaHeight: number, transitionId: number) => void;
}

export interface HeaderCollapseMotionResult {
  isAnimating: boolean;
  expandedHeight: number;
  collapsedHeight: number;
  headerDeltaPx: number;
  shellAnimatedStyle: Animated.WithAnimatedObject<ViewStyle> | null;
  contentAnimatedStyle: Animated.WithAnimatedObject<ViewStyle> | null;
  onExpandedLayout: (e: LayoutChangeEvent) => void;
  onCollapsedLayout: (e: LayoutChangeEvent) => void;
  /** Returns the current monotonic header animation transition ID (for gesture cancellation). */
  getActiveTransitionId: () => number;
}

/**
 * Interruption-safe, reduced-motion-aware height & content-reveal motion for
 * `ChatDetail`'s top header.
 *
 * - Animates smoothly between measured `expandedHeight` and `collapsedHeight`
 *   using `Easing.out(Easing.cubic)`.
 * - Reverses mid-flight from the exact live interpolated value with proportional
 *   remaining duration when scroll/back-to-top interrupts an active transition.
 * - Releases explicit `height` once settled so dynamic title wrapping or peer
 *   chat rows never clip.
 * - Stops active animations cleanly on unmount.
 */
export function useHeaderCollapseMotion({
  collapsed,
  compact,
  disabled = false,
  onAnimatedHeightStep,
}: HeaderCollapseMotionInput): HeaderCollapseMotionResult {
  const reduceMotion = useReducedMotion();
  const skipMotion = reduceMotion || disabled;

  const defaultExpanded = compact ? 112 : 124;
  const defaultCollapsed = compact ? 56 : 60;

  const [expandedHeight, setExpandedHeight] = useState<number>(defaultExpanded);
  const [collapsedHeight, setCollapsedHeight] = useState<number>(defaultCollapsed);
  const [isAnimating, setIsAnimating] = useState<boolean>(false);

  const progress = useRef(new Animated.Value(collapsed ? 1 : 0)).current;
  const reveal = useRef(new Animated.Value(1)).current;
  const liveProgressRef = useRef<number>(collapsed ? 1 : 0);
  const prevCollapsedRef = useRef<boolean>(collapsed);
  const activeAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const isAnimatingRef = useRef<boolean>(false);
  const expandedHeightRef = useRef<number>(defaultExpanded);
  const collapsedHeightRef = useRef<number>(defaultCollapsed);
  const lastStepHeightRef = useRef<number | null>(null);
  const transitionIdRef = useRef<number>(0);
  const onAnimatedHeightStepRef = useRef(onAnimatedHeightStep);

  useLayoutEffect(() => {
    expandedHeightRef.current = Math.max(collapsedHeight + 8, expandedHeight);
    collapsedHeightRef.current = collapsedHeight;
    onAnimatedHeightStepRef.current = onAnimatedHeightStep;
  }, [expandedHeight, collapsedHeight, onAnimatedHeightStep]);

  const emitHeightStepForProgress = useCallback((rawProgress: number) => {
    if (!isAnimatingRef.current) return;
    const expH = expandedHeightRef.current;
    const colH = collapsedHeightRef.current;
    const clamped = Math.max(0, Math.min(1, rawProgress));
    const curH = Math.round(expH - clamped * (expH - colH));
    const prevH = lastStepHeightRef.current;
    if (prevH === null) {
      lastStepHeightRef.current = curH;
      return;
    }
    const deltaH = curH - prevH;
    if (deltaH !== 0) {
      lastStepHeightRef.current = curH;
      onAnimatedHeightStepRef.current?.(curH, deltaH, transitionIdRef.current);
    }
  }, []);

  useEffect(() => {
    const anyProg = progress as unknown as {
      addListener?: (cb: (ev: { value: number }) => void) => string;
      removeListener?: (id: string) => void;
      _subscribe?: (fn: (val: number) => void) => () => void;
    };
    if (typeof anyProg.addListener === "function" && typeof anyProg.removeListener === "function") {
      const id = anyProg.addListener(({ value }) => {
        if (typeof value === "number" && Number.isFinite(value)) {
          liveProgressRef.current = value;
          emitHeightStepForProgress(value);
        }
      });
      return () => {
        anyProg.removeListener?.(id);
      };
    }
    if (typeof anyProg._subscribe === "function") {
      return anyProg._subscribe((value) => {
        if (typeof value === "number" && Number.isFinite(value)) {
          liveProgressRef.current = value;
          emitHeightStepForProgress(value);
        }
      });
    }
    return undefined;
  }, [progress, emitHeightStepForProgress]);

  const stopActiveAnimation = useCallback((): number => {
    let sampled = liveProgressRef.current;
    try {
      progress.stopAnimation((val: number) => {
        if (typeof val === "number" && Number.isFinite(val)) {
          sampled = val;
        }
      });
    } catch {
      // Ignore stopAnimation errors
    }
    if (activeAnimRef.current) {
      const anim = activeAnimRef.current;
      activeAnimRef.current = null;
      anim.stop();
    }
    liveProgressRef.current = sampled;
    return sampled;
  }, [progress]);

  useLayoutEffect(() => {
    const toValue = collapsed ? 1 : 0;
    const targetChanged = prevCollapsedRef.current !== collapsed;
    prevCollapsedRef.current = collapsed;

    if (skipMotion) {
      stopActiveAnimation();
      isAnimatingRef.current = false;
      lastStepHeightRef.current = null;
      liveProgressRef.current = toValue;
      progress.setValue(toValue);
      reveal.setValue(1);
      setIsAnimating((prev) => (prev === false ? prev : false));
      return;
    }

    if (!targetChanged) {
      return;
    }

    const fromValue = stopActiveAnimation();
    const distance = Math.abs(toValue - fromValue);
    if (distance <= 0.005) {
      isAnimatingRef.current = false;
      lastStepHeightRef.current = null;
      liveProgressRef.current = toValue;
      progress.setValue(toValue);
      reveal.setValue(1);
      setIsAnimating((prev) => (prev === false ? prev : false));
      return;
    }

    const expH = Math.max(collapsedHeightRef.current + 8, expandedHeightRef.current);
    const colH = collapsedHeightRef.current;
    transitionIdRef.current += 1;
    lastStepHeightRef.current = Math.round(expH - Math.max(0, Math.min(1, fromValue)) * (expH - colH));
    isAnimatingRef.current = true;
    progress.setValue(fromValue);
    const startOpacity = Math.max(0.78, 1 - distance * 0.22);
    reveal.setValue(startOpacity);
    const duration = Math.max(48, Math.round(HEADER_COLLAPSE_DURATION_MS * distance));
    setIsAnimating((prev) => (prev === true ? prev : true));

    const anim = Animated.parallel([
      Animated.timing(progress, {
        toValue,
        duration,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: false,
      }),
      Animated.timing(reveal, {
        toValue: 1,
        duration,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: false,
      }),
    ]);
    activeAnimRef.current = anim;
    anim.start(({ finished }) => {
      if (activeAnimRef.current === anim) {
        activeAnimRef.current = null;
        if (finished) {
          emitHeightStepForProgress(toValue);
          isAnimatingRef.current = false;
          lastStepHeightRef.current = null;
          liveProgressRef.current = toValue;
          setIsAnimating((prev) => (prev === false ? prev : false));
        }
      }
    });
  }, [collapsed, skipMotion, progress, reveal, stopActiveAnimation, emitHeightStepForProgress]);

  useEffect(() => {
    return () => {
      if (activeAnimRef.current) {
        const anim = activeAnimRef.current;
        activeAnimRef.current = null;
        anim.stop();
      }
    };
  }, []);

  const onExpandedLayout = useCallback((e: LayoutChangeEvent) => {
    const h = e?.nativeEvent?.layout?.height;
    if (typeof h === "number" && Number.isFinite(h) && h >= 44) {
      setExpandedHeight((prev) => (Math.abs(prev - h) < 1 ? prev : Math.round(h)));
    }
  }, []);

  const onCollapsedLayout = useCallback((e: LayoutChangeEvent) => {
    const h = e?.nativeEvent?.layout?.height;
    if (typeof h === "number" && Number.isFinite(h) && h >= 32) {
      setCollapsedHeight((prev) => (Math.abs(prev - h) < 1 ? prev : Math.round(h)));
    }
  }, []);

  const safeExpanded = Math.max(collapsedHeight + 8, expandedHeight);
  const headerDeltaPx = Math.max(0, safeExpanded - collapsedHeight);

  const shellAnimatedStyle = useMemo(() => {
    if (!isAnimating || skipMotion) return null;
    return {
      height: progress.interpolate({
        inputRange: [0, 1],
        outputRange: [safeExpanded, collapsedHeight],
        extrapolate: "clamp",
      }),
      overflow: "hidden" as const,
    };
  }, [isAnimating, skipMotion, progress, safeExpanded, collapsedHeight]);

  const contentAnimatedStyle = useMemo(() => {
    if (!isAnimating || skipMotion) return null;
    const slideFrom = collapsed ? 4 : -4;
    return {
      opacity: reveal,
      transform: [
        {
          translateY: reveal.interpolate({
            inputRange: [0.78, 1],
            outputRange: [slideFrom, 0],
            extrapolate: "clamp",
          }),
        },
      ],
    };
  }, [isAnimating, skipMotion, collapsed, reveal]);

  const getActiveTransitionId = useCallback(() => transitionIdRef.current, []);

  return {
    isAnimating: isAnimating && !skipMotion,
    expandedHeight: safeExpanded,
    collapsedHeight,
    headerDeltaPx,
    shellAnimatedStyle,
    contentAnimatedStyle,
    onExpandedLayout,
    onCollapsedLayout,
    getActiveTransitionId,
  };
}

export interface AnimatedCollapsiblePanelProps {
  open: boolean;
  /** Estimated height before first layout measurement (default 160). */
  estimatedHeight?: number;
  /** Max animated height cap during opening transition (default 360). */
  maxAnimatedHeight?: number;
  /** Initial Y offset when revealing (`-4` from top, `+4` from bottom; default `-4`). */
  slideOffsetPx?: number;
  /** Disable animation (e.g., during active text selection). */
  disabled?: boolean;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

type PanelMotionPhase = "closed" | "opening" | "open" | "closing";

function isInputLikeElement(
  el: ReactElement<Record<string, unknown>>,
  props: Record<string, unknown>,
): boolean {
  if (el.type === TextInput) return true;
  const t = el.type as {
    displayName?: unknown;
    name?: unknown;
    render?: { displayName?: unknown; name?: unknown };
  } | null;
  const typeName =
    (typeof t?.displayName === "string" && t.displayName) ||
    (typeof t?.name === "string" && t.name) ||
    (typeof t?.render?.displayName === "string" && t.render.displayName) ||
    (typeof t?.render?.name === "string" && t.render.name) ||
    "";
  if (/TextInput/i.test(typeName)) return true;
  return (
    typeof props.onChangeText === "function" ||
    typeof props.onSubmitEditing === "function" ||
    typeof props.onEndEditing === "function" ||
    typeof props.onKeyPress === "function" ||
    typeof props.onSelectionChange === "function" ||
    typeof props.onSelectionActiveChange === "function" ||
    props.editable !== undefined ||
    props.initialValue !== undefined ||
    props.placeholder !== undefined
  );
}

function cloneInertForClosing(node: ReactNode): ReactNode {
  if (!isValidElement(node)) {
    return node;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  const props = el.props ?? {};
  const overrides: Record<string, unknown> = {};
  if ((el as { ref?: unknown }).ref != null || props.ref != null) {
    overrides.ref = null;
  }
  if (props.testID !== undefined) {
    overrides.testID = undefined;
  }
  if (typeof props.onPress === "function") {
    overrides.onPress = undefined;
    overrides.disabled = true;
  }
  if (typeof props.onPressIn === "function") {
    overrides.onPressIn = undefined;
  }
  if (typeof props.onPressOut === "function") {
    overrides.onPressOut = undefined;
  }
  if (typeof props.onLongPress === "function") {
    overrides.onLongPress = undefined;
  }
  if (typeof props.onFocus === "function") {
    overrides.onFocus = undefined;
  }
  if (typeof props.onBlur === "function") {
    overrides.onBlur = undefined;
  }
  if (typeof props.onChange === "function") {
    overrides.onChange = undefined;
  }
  if (typeof props.onChangeText === "function") {
    overrides.onChangeText = undefined;
  }
  if (typeof props.onSubmitEditing === "function") {
    overrides.onSubmitEditing = undefined;
  }
  if (typeof props.onEndEditing === "function") {
    overrides.onEndEditing = undefined;
  }
  if (typeof props.onKeyPress === "function") {
    overrides.onKeyPress = undefined;
  }
  if (typeof props.onSelectionChange === "function") {
    overrides.onSelectionChange = undefined;
  }
  if (typeof props.onSelectionActiveChange === "function") {
    overrides.onSelectionActiveChange = undefined;
  }
  if (typeof props.onAutoGrowMetricsChange === "function") {
    overrides.onAutoGrowMetricsChange = undefined;
  }
  const inputLike = isInputLikeElement(el, props);
  if (inputLike) {
    overrides.editable = false;
    overrides.autoFocus = false;
    overrides.selectTextOnFocus = false;
    overrides.focusable = false;
    overrides.pointerEvents = "none";
  }
  if (
    inputLike ||
    props.accessible !== undefined ||
    props.accessibilityRole !== undefined ||
    props.accessibilityLabel !== undefined ||
    props.accessibilityHint !== undefined ||
    props.accessibilityState !== undefined
  ) {
    overrides.accessible = false;
    overrides.accessibilityElementsHidden = true;
    overrides.importantForAccessibility = "no-hide-descendants";
    overrides.accessibilityLabel = undefined;
    overrides.accessibilityHint = undefined;
    overrides.accessibilityRole = undefined;
    overrides.accessibilityState = undefined;
  }
  if (props.children !== undefined) {
    overrides.children = Children.map(props.children as ReactNode, cloneInertForClosing);
  }
  return cloneElement(el, overrides);
}

/**
 * Shared interruption-safe, reduced-motion-aware collapsible container for
 * mobile popovers, drawers, pending-queue lists, and progress panels.
 *
 * - Measures natural unclipped content height on an inner wrapper `<View>` so
 *   intermediate clipped animation frames never corrupt `measuredHeight` on
 *   mid-flight open <-> close reversals.
 * - Animates `height` proportionally against the panel's actual target height
 *   (releasing explicit `height` once settled in `open` so nested `ScrollView`s
 *   scroll freely) and keeps an inert visual snapshot (`pointerEvents="none"`,
 *   stripped `testID`s/press handlers) mounted during the `130ms` closing
 *   transition so panels never collapse an empty hole.
 */
export function AnimatedCollapsiblePanel({
  open,
  estimatedHeight = 160,
  maxAnimatedHeight = 360,
  slideOffsetPx = -4,
  disabled = false,
  testID,
  style,
  children,
}: AnimatedCollapsiblePanelProps) {
  const reduceMotion = useReducedMotion();
  const skipMotion = reduceMotion || disabled;

  const initialHeight = Math.min(maxAnimatedHeight, Math.max(36, estimatedHeight));
  const [phase, setPhase] = useState<PanelMotionPhase>(() => (open ? "open" : "closed"));
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
  const phaseRef = useRef<PanelMotionPhase>(open ? "open" : "closed");
  const progress = useRef(new Animated.Value(open ? 1 : 0)).current;
  const liveProgressRef = useRef<number>(open ? 1 : 0);
  const prevOpenRef = useRef<boolean>(open);
  const measuredHeightRef = useRef<number>(initialHeight);
  const activeAnimRef = useRef<Animated.CompositeAnimation | null>(null);

  useLayoutEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const stopActiveAnimation = useCallback((): number => {
    let sampled = liveProgressRef.current;
    try {
      progress.stopAnimation((val: number) => {
        if (typeof val === "number" && Number.isFinite(val)) {
          sampled = val;
        }
      });
    } catch {
      // Ignore stopAnimation errors
    }
    if (activeAnimRef.current) {
      const anim = activeAnimRef.current;
      activeAnimRef.current = null;
      anim.stop();
    }
    liveProgressRef.current = sampled;
    return sampled;
  }, [progress]);

  useLayoutEffect(() => {
    const toValue = open ? 1 : 0;
    const targetChanged = prevOpenRef.current !== open;
    prevOpenRef.current = open;

    if (skipMotion) {
      stopActiveAnimation();
      liveProgressRef.current = toValue;
      progress.setValue(toValue);
      const nextPhase = open ? "open" : "closed";
      phaseRef.current = nextPhase;
      setPhase((prev) => (prev === nextPhase ? prev : nextPhase));
      return;
    }

    if (!targetChanged) {
      return;
    }

    const fromValue = stopActiveAnimation();
    const distance = Math.abs(toValue - fromValue);
    if (distance <= 0.005) {
      liveProgressRef.current = toValue;
      progress.setValue(toValue);
      const nextPhase = open ? "open" : "closed";
      phaseRef.current = nextPhase;
      setPhase((prev) => (prev === nextPhase ? prev : nextPhase));
      return;
    }

    progress.setValue(fromValue);
    const baseDuration = open ? PANEL_OPEN_DURATION_MS : PANEL_CLOSE_DURATION_MS;
    const duration = Math.max(36, Math.round(baseDuration * distance));
    const activePhase = open ? "opening" : "closing";
    phaseRef.current = activePhase;
    setPhase((prev) => (prev === activePhase ? prev : activePhase));

    const anim = Animated.timing(progress, {
      toValue,
      duration,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    });
    activeAnimRef.current = anim;
    anim.start(({ finished }) => {
      if (activeAnimRef.current === anim) {
        activeAnimRef.current = null;
        if (finished) {
          liveProgressRef.current = toValue;
          const settledPhase = toValue === 1 ? "open" : "closed";
          phaseRef.current = settledPhase;
          setPhase((prev) => (prev === settledPhase ? prev : settledPhase));
        }
      }
    });
  }, [open, skipMotion, progress, stopActiveAnimation]);

  useEffect(() => {
    return () => {
      if (activeAnimRef.current) {
        const anim = activeAnimRef.current;
        activeAnimRef.current = null;
        anim.stop();
      }
    };
  }, []);

  const recordUnclippedHeight = useCallback((rawHeight: unknown) => {
    if (typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight > 8) {
      const next = Math.round(rawHeight);
      measuredHeightRef.current = next;
      setMeasuredHeight((prev) => (prev !== null && Math.abs(prev - next) < 1 ? prev : next));
    }
  }, []);

  const handleInnerContentLayout = useCallback(
    (e: LayoutChangeEvent) => {
      recordUnclippedHeight(e?.nativeEvent?.layout?.height);
    },
    [recordUnclippedHeight],
  );

  // Outer `<Animated.View>` is height-clipped during `opening` / `closing`; only
  // accept direct outer `onLayout` measurements when settled in unclipped `open`.
  const handleOuterSettledLayout = useCallback(
    (e: LayoutChangeEvent) => {
      if (phaseRef.current !== "open") return;
      recordUnclippedHeight(e?.nativeEvent?.layout?.height);
    },
    [recordUnclippedHeight],
  );

  if (!open && (phase === "closed" || skipMotion)) {
    return null;
  }

  const targetHeight = Math.min(
    maxAnimatedHeight,
    Math.max(24, measuredHeight ?? measuredHeightRef.current),
  );

  if (!open && phase === "closing") {
    return (
      <Animated.View
        testID={testID}
        pointerEvents="none"
        accessible={false}
        accessibilityElementsHidden={true}
        importantForAccessibility="no-hide-descendants"
        style={[
          style,
          {
            height: progress.interpolate({
              inputRange: [0, 1],
              outputRange: [0, targetHeight],
              extrapolate: "clamp",
            }),
            opacity: progress,
            transform: [
              {
                translateY: progress.interpolate({
                  inputRange: [0, 1],
                  outputRange: [slideOffsetPx, 0],
                  extrapolate: "clamp",
                }),
              },
            ],
            overflow: "hidden",
          },
        ]}
      >
        <View
          key="closing-snapshot"
          pointerEvents="none"
          accessible={false}
          accessibilityElementsHidden={true}
          importantForAccessibility="no-hide-descendants"
        >
          {cloneInertForClosing(children)}
        </View>
      </Animated.View>
    );
  }

  const openingStyle =
    phase === "opening" && !skipMotion
      ? {
          height: progress.interpolate({
            inputRange: [0, 1],
            outputRange: [0, targetHeight],
            extrapolate: "clamp",
          }),
          opacity: progress,
          transform: [
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [slideOffsetPx, 0],
                extrapolate: "clamp",
              }),
            },
          ],
          overflow: "hidden" as const,
        }
      : null;

  return (
    <Animated.View
      testID={testID}
      onLayout={handleOuterSettledLayout}
      style={openingStyle ? [style, openingStyle] : style}
    >
      <View
        key="active-content"
        collapsable={false}
        onLayout={handleInnerContentLayout}
        testID={testID ? `${testID}-content` : undefined}
      >
        {children}
      </View>
    </Animated.View>
  );
}
