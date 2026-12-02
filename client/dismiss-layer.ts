import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Pressable, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";

/**
 * Callback registered by child screens (`ChatDetail`, `NewChatComposer`) with
 * `VscodeChatsShell` so hardware/gesture Back dismisses open popovers, menus,
 * pickers, and confirmation cards before navigating away.
 * Returns `true` when the press was consumed.
 */
export type BackPressHandler = () => boolean;

export interface OverlayDismissRegionProps {
  /**
   * When `false` (normal editing/browsing), renders a plain `<View>` so
   * react-native-web `<Pressable disabled>` never injects `aria-disabled="true"`,
   * `pointer-events: none`, or `PressResponder` onto ancestor toolbars/inputs.
   * When `true` (a transient overlay is open), renders a dismissible `<Pressable>`.
   */
  active: boolean;
  onDismiss: () => void;
  style?: StyleProp<ViewStyle>;
  onLayout?: (event: LayoutChangeEvent) => void;
  /** Passed strictly to the inner `<View>` or `<Pressable>` so `testID` lookups resolve the real host container. */
  regionTestID?: string;
  children?: ReactNode;
}

export function OverlayDismissRegion({
  active,
  onDismiss,
  style,
  onLayout,
  regionTestID,
  children,
}: OverlayDismissRegionProps) {
  if (!active) {
    return createElement(View, { style, onLayout, testID: regionTestID }, children);
  }
  return createElement(
    Pressable,
    {
      accessible: false,
      disabled: false,
      onPress: onDismiss,
      style,
      onLayout,
      testID: regionTestID,
    },
    children,
  );
}

export interface DismissBackdropProps {
  visible: boolean;
  onDismiss: () => void;
  testID?: string;
  accessibilityLabel?: string;
  zIndex?: number;
  /** Optional subtle dimming scrim for viewport-anchored modal sheets (defaults to `"transparent"`). */
  backgroundColor?: string;
}

/**
 * Transparent full-area tap catcher placed inside a relative container whenever
 * a transient popover/dropdown/menu/drawer is open. Tapping anywhere outside
 * the active overlay immediately dismisses it without relying on browser/DOM
 * document listeners (100% React Native iOS/Android/Web safe).
 */
export function DismissBackdrop({
  visible,
  onDismiss,
  testID = "vsc-dismiss-backdrop",
  accessibilityLabel = "关闭当前弹层",
  zIndex = 20,
  backgroundColor = "transparent",
}: DismissBackdropProps) {
  if (!visible) return null;
  return createElement(Pressable, {
    accessibilityRole: "button",
    accessibilityLabel,
    testID,
    onPress: onDismiss,
    style: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      zIndex,
      backgroundColor,
    },
  });
}

export type OverlayPayloadMap = Record<string, unknown>;

export type ActiveOverlayEntry<M extends OverlayPayloadMap> = {
  [K in Extract<keyof M, string>]: { kind: K; payload: M[K] };
}[Extract<keyof M, string>];

export interface OverlayAvailabilityGuard<M extends OverlayPayloadMap> {
  /** Global gate (e.g. modal open / host connected). Default `true`. */
  enabled?: boolean;
  /**
   * Per-kind availability map (single source of truth shared between overlay state,
   * mounted UI, DismissBackdrop, and BackHandler). Any kind whose availability is
   * `false` is immediately treated as closed in render AND auto-cleared from state
   * so ghost backdrops and later resurrection are structurally impossible.
   */
  availability?: Partial<Record<Extract<keyof M, string>, boolean>>;
  /** Optional entry-level predicate (e.g. verifying a payload item still exists). */
  isEntryValid?: (entry: ActiveOverlayEntry<M>) => boolean;
  /** Subset of overlay kinds that mount a transparent full-area `<DismissBackdrop>`. */
  backdropKinds?:
    | ReadonlySet<Extract<keyof M, string>>
    | readonly Extract<keyof M, string>[];
}

export interface ExclusiveOverlayOptions<M extends OverlayPayloadMap>
  extends OverlayAvailabilityGuard<M> {
  /** Called whenever the effective active overlay transitions (including via `resetKey` or availability guard). */
  onTransition?: (
    prev: ActiveOverlayEntry<M> | null,
    next: ActiveOverlayEntry<M> | null,
  ) => void;
}

/**
 * Pure availability-guard resolver: computes the effective mounted overlay and
 * whether a `<DismissBackdrop>` should be mounted.
 *
 * INVARIANT: `hasVisibleBackdrop === true` IMPLIES `active !== null` AND
 * `availability[active.kind] !== false` AND `enabled !== false`.
 */
export function resolveGuardedOverlayState<M extends OverlayPayloadMap>(
  rawActive: ActiveOverlayEntry<M> | null,
  guard?: OverlayAvailabilityGuard<M>,
): {
  active: ActiveOverlayEntry<M> | null;
  hasVisibleBackdrop: boolean;
} {
  if (!rawActive || guard?.enabled === false) {
    return { active: null, hasVisibleBackdrop: false };
  }
  if (guard?.availability && guard.availability[rawActive.kind] === false) {
    return { active: null, hasVisibleBackdrop: false };
  }
  if (guard?.isEntryValid && !guard.isEntryValid(rawActive)) {
    return { active: null, hasVisibleBackdrop: false };
  }
  const bk = guard?.backdropKinds;
  const hasVisibleBackdrop = Boolean(
    bk &&
      (Array.isArray(bk)
        ? bk.includes(rawActive.kind)
        : (bk as ReadonlySet<Extract<keyof M, string>>).has(rawActive.kind)),
  );
  return { active: rawActive, hasVisibleBackdrop };
}

export interface ExclusiveOverlayController<M extends OverlayPayloadMap> {
  /** Currently open AND available overlay entry, or `null` when none is mounted. */
  active: ActiveOverlayEntry<M> | null;
  /** Currently open AND available overlay kind, or `null`. */
  activeKind: Extract<keyof M, string> | null;
  /** True iff an available backdrop-bearing overlay is currently mounted. */
  hasVisibleBackdrop: boolean;
  /** True iff `active?.kind === kind` (guaranteed available & mounted). */
  isOpen: <K extends Extract<keyof M, string>>(kind: K) => boolean;
  /** Returns the typed payload when `active?.kind === kind`, otherwise `null`. */
  getPayload: <K extends Extract<keyof M, string>>(kind: K) => M[K] | null;
  /** Opens `kind` (automatically closing any previously open sibling overlay/confirm card). */
  open: <K extends Extract<keyof M, string>>(
    kind: K,
    ...args: M[K] extends void ? [] : [payload: M[K]]
  ) => void;
  /** Closes `kind` if currently active, or closes whatever is active when omitted. */
  close: (kind?: Extract<keyof M, string>) => void;
  /** Closes current overlay only when `predicate` matches its active entry. */
  dismissMatching: (predicate: (entry: ActiveOverlayEntry<M>) => boolean) => void;
  /** Toggles `kind`; opening automatically closes any sibling overlay/confirm card. */
  toggle: <K extends Extract<keyof M, string>>(
    kind: K,
    ...args: M[K] extends void ? [] : [payload: M[K]]
  ) => void;
  /** Unconditionally closes any active overlay or confirmation card. */
  dismissAll: () => void;
}

/**
 * Shared mutually-exclusive overlay & confirmation-card state machine with a
 * centralized availability guard.
 *
 * Guarantees:
 * 1. At most ONE managed overlay / popover / menu / drawer / inline confirmation
 *    card is active at a time.
 * 2. Any state change that makes the active overlay unavailable (fallback mode,
 *    disconnect, composer closed, keyboard/stage switch, item consumed, resetKey)
 *    IMMEDIATELY masks it to `null` in the same render AND clears raw state in an
 *    effect so it can never leave a ghost `<DismissBackdrop>`, eat Back, or
 *    resurrect later when availability returns.
 * 3. Action methods (`open`, `close`, `dismissMatching`, `toggle`, `dismissAll`)
 *    have permanently stable references (`[]`) so effects never spuriously re-run.
 */
export function useExclusiveOverlay<M extends OverlayPayloadMap>(
  resetKey?: string | number | boolean | null,
  options?: ExclusiveOverlayOptions<M>,
): ExclusiveOverlayController<M> {
  const [rawActive, setRawActive] = useState<ActiveOverlayEntry<M> | null>(null);
  const onTransitionRef = useRef(options?.onTransition);
  useLayoutEffect(() => {
    onTransitionRef.current = options?.onTransition;
  }, [options?.onTransition]);
  const prevEffectiveRef = useRef<ActiveOverlayEntry<M> | null>(null);

  const prevResetKeyRef = useRef(resetKey);
  const resetKeyChanged = prevResetKeyRef.current !== resetKey;
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    setRawActive(null);
  }, [resetKey]);

  const { active, hasVisibleBackdrop } = resolveGuardedOverlayState(
    resetKeyChanged ? null : rawActive,
    options,
  );

  // Auto-clear underlying rawActive whenever availability guard rejected it so the
  // overlay NEVER resurrects later if availability flips back to true.
  const shouldClearStaleRaw = rawActive !== null && active === null && !resetKeyChanged;
  useEffect(() => {
    if (shouldClearStaleRaw) {
      setRawActive(null);
    }
  }, [shouldClearStaleRaw]);

  useEffect(() => {
    const prev = prevEffectiveRef.current;
    if (prev !== active) {
      prevEffectiveRef.current = active;
      onTransitionRef.current?.(prev, active);
    }
  }, [active]);

  const activeKind = active ? active.kind : null;

  const isOpen = useCallback(
    <K extends Extract<keyof M, string>>(kind: K): boolean => active?.kind === kind,
    [active],
  );

  const getPayload = useCallback(
    <K extends Extract<keyof M, string>>(kind: K): M[K] | null =>
      active && active.kind === kind ? (active.payload as M[K]) : null,
    [active],
  );

  const open = useCallback(
    <K extends Extract<keyof M, string>>(
      kind: K,
      ...args: M[K] extends void ? [] : [payload: M[K]]
    ) => {
      const payload = (args.length > 0 ? args[0] : undefined) as M[K];
      setRawActive({ kind, payload } as ActiveOverlayEntry<M>);
    },
    [],
  );

  const close = useCallback((kind?: Extract<keyof M, string>) => {
    setRawActive((prev) => {
      if (prev === null) return null;
      if (kind === undefined) return null;
      return prev.kind === kind ? null : prev;
    });
  }, []);

  const dismissMatching = useCallback(
    (predicate: (entry: ActiveOverlayEntry<M>) => boolean) => {
      setRawActive((prev) => (prev && predicate(prev) ? null : prev));
    },
    [],
  );

  const toggle = useCallback(
    <K extends Extract<keyof M, string>>(
      kind: K,
      ...args: M[K] extends void ? [] : [payload: M[K]]
    ) => {
      const payload = (args.length > 0 ? args[0] : undefined) as M[K];
      setRawActive((prev) =>
        prev && prev.kind === kind ? null : ({ kind, payload } as ActiveOverlayEntry<M>),
      );
    },
    [],
  );

  const dismissAll = useCallback(() => setRawActive(null), []);

  return useMemo(
    () => ({
      active,
      activeKind,
      hasVisibleBackdrop,
      isOpen,
      getPayload,
      open,
      close,
      dismissMatching,
      toggle,
      dismissAll,
    }),
    [
      active,
      activeKind,
      hasVisibleBackdrop,
      isOpen,
      getPayload,
      open,
      close,
      dismissMatching,
      toggle,
      dismissAll,
    ],
  );
}
