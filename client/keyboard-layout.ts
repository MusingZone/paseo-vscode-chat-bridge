import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Keyboard, Platform, type View } from "react-native";
import { useLatestRequestGuard } from "./request-guard";

/**
 * Fallback top offset on iOS compact (Paseo `CompactHeader` ~51px + Dynamic Island
 * / notch safe area ~54–59px ≈ 108–112px). Previously hardcoded to 64px, which left
 * the bottom button bar half-covered by the iOS keyboard.
 */
export const IOS_COMPACT_KEYBOARD_FALLBACK_OFFSET = 112;

/**
 * Determines whether mobile soft-keyboard layout adaptations (collapsing headers,
 * swapping action rows above the keyboard, shrinking bottom safe-area padding)
 * should activate.
 *
 * On native iOS/Android, focusing an input opens a virtual keyboard so focus acts
 * as an early signal alongside `Keyboard` show/hide events. On web/desktop
 * (`Platform.OS === "web"`), focusing a `<textarea>` or `<input>` does NOT raise
 * a soft keyboard; treating focus as soft-keyboard state shifts inputs downward
 * mid-click and unmounts submit/queue buttons on blur before `onPress` fires.
 */
export function resolveSoftKeyboardActive(opts: {
  keyboardVisible: boolean;
  inputFocused: boolean;
  platform?: string;
}): boolean {
  const os = opts.platform ?? Platform.OS;
  if (os === "web") {
    return opts.keyboardVisible;
  }
  return opts.keyboardVisible || opts.inputFocused;
}

/**
 * Resolves bottom footer padding dynamically using host-supplied safe-area insets when
 * available, collapsing to compact 8px while the soft keyboard is visible, and falling
 * back cleanly on older Paseo hosts that do not pass `layout.safeAreaInsets`.
 */
export function resolveBottomSafeAreaPadding(opts: {
  compact: boolean;
  keyboardActive: boolean;
  hostBottomInset?: number | null;
  platform?: string;
  fallbackCompact?: number;
  fallbackWide?: number;
}): number {
  if (opts.keyboardActive) return 8;
  const widePad = opts.fallbackWide ?? 12;
  if (
    typeof opts.hostBottomInset === "number" &&
    Number.isFinite(opts.hostBottomInset) &&
    opts.hostBottomInset >= 0
  ) {
    return Math.max(widePad, Math.round(opts.hostBottomInset));
  }
  if (!opts.compact) return widePad;
  const os = opts.platform ?? Platform.OS;
  if (os === "android") return Math.min(opts.fallbackCompact ?? 20, 16);
  if (os === "web") return widePad;
  return opts.fallbackCompact ?? 22;
}

export interface FocusedInputRevealLayout {
  inputTop: number;
  inputHeight: number;
  viewportTop: number;
  viewportHeight: number;
  currentScrollY: number;
  comfortTopPx?: number;
  comfortBottomPx?: number;
}

export function computeFocusedInputRevealScrollY(
  input: FocusedInputRevealLayout,
): number | null {
  const values = [
    input.inputTop,
    input.inputHeight,
    input.viewportTop,
    input.viewportHeight,
    input.currentScrollY,
  ];
  if (values.some((value) => !Number.isFinite(value))) return null;
  if (input.inputHeight <= 0 || input.viewportHeight <= 0) return null;

  const comfortTop = Math.max(0, input.comfortTopPx ?? 48);
  const comfortBottom = Math.max(0, input.comfortBottomPx ?? 64);
  const viewportBottom = input.viewportTop + input.viewportHeight;
  const safeTop = input.viewportTop + Math.min(comfortTop, input.viewportHeight / 3);
  const safeBottom =
    viewportBottom - Math.min(comfortBottom, input.viewportHeight / 3);
  const inputBottom = input.inputTop + input.inputHeight;
  let delta = 0;

  if (inputBottom > safeBottom) {
    delta = inputBottom - safeBottom;
  } else if (input.inputTop < safeTop) {
    delta = input.inputTop - safeTop;
  }
  if (Math.abs(delta) < 1) return null;

  return Math.max(0, Math.round(input.currentScrollY + delta));
}

interface WindowMeasurable {
  measureInWindow?: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
}

interface ScrollWindowMeasurable extends WindowMeasurable {
  scrollTo?: (options: { y: number; animated?: boolean }) => void;
}

export function revealFocusedInputInScrollView(params: {
  input: WindowMeasurable | null;
  scrollView: ScrollWindowMeasurable | null;
  currentScrollY: () => number;
  comfortTopPx?: number;
  comfortBottomPx?: number;
  animated?: boolean;
}): void {
  const input = params.input;
  const scrollView = params.scrollView;
  if (
    !input ||
    !scrollView ||
    typeof input.measureInWindow !== "function" ||
    typeof scrollView.measureInWindow !== "function" ||
    typeof scrollView.scrollTo !== "function"
  ) {
    return;
  }

  input.measureInWindow((_inputX, inputY, _inputWidth, inputHeight) => {
    scrollView.measureInWindow?.(
      (_scrollX, viewportY, _viewportWidth, viewportHeight) => {
        const targetY = computeFocusedInputRevealScrollY({
          inputTop: inputY,
          inputHeight,
          viewportTop: viewportY,
          viewportHeight,
          currentScrollY: params.currentScrollY(),
          comfortTopPx: params.comfortTopPx,
          comfortBottomPx: params.comfortBottomPx,
        });
        if (targetY === null) return;
        scrollView.scrollTo?.({ y: targetY, animated: params.animated !== false });
      },
    );
  });
}

// Persist the last valid measured host header offset across detail/compose mounts so
// first-entry keyboard avoidance starts accurate even if the initial transition frame
// transiently reports `y = 0`.
let cachedIosCompactTopOffset: number | null = null;

export function resetMeasuredKeyboardOffsetCacheForTests(): void {
  cachedIosCompactTopOffset = null;
}

export interface MeasuredKeyboardLayout {
  containerRef: React.RefObject<View | null>;
  onContainerLayout: () => void;
  onInputFocus: () => void;
  keyboardVerticalOffset: number;
  keyboardVisible: boolean;
  /** Approximate keyboard height in px (0 when hidden). For pushing up a footer bar outside KAV. */
  keyboardHeight: number;
}

function readInitialKeyboardVisible(): boolean {
  try {
    const kb = Keyboard as unknown as { isVisible?: () => boolean };
    return typeof kb?.isVisible === "function" ? Boolean(kb.isVisible()) : false;
  } catch {
    return false;
  }
}

function readInitialKeyboardHeight(): number {
  try {
    const kb = Keyboard as unknown as { metrics?: () => { height?: number } | undefined };
    const m = typeof kb?.metrics === "function" ? kb.metrics() : undefined;
    return typeof m?.height === "number" && m.height > 0 ? m.height : 0;
  } catch {
    return 0;
  }
}

/**
 * Measures the plugin container's real window Y coordinate (`measureInWindow`) so
 * `KeyboardAvoidingView` always offsets accurately below Paseo's host header &
 * iOS safe-area top inset across iPhone SE / Notch / Dynamic Island models.
 *
 * Re-measures after mount (rAF + 120ms + 320ms) and on focus/keyboard events so
 * first-entry navigation transitions (which transiently report `y = 0` during
 * initial layout) settle cleanly before the user taps into an input.
 */
export function useMeasuredKeyboardOffset(compact: boolean): MeasuredKeyboardLayout {
  const containerRef = useRef<View | null>(null);
  const requestGuard = useLatestRequestGuard(compact ? "compact" : "wide");
  const fallbackOffset =
    Platform.OS === "ios" ? (compact ? IOS_COMPACT_KEYBOARD_FALLBACK_OFFSET : 0) : 0;
  const [measuredTop, setMeasuredTop] = useState<number | null>(() =>
    Platform.OS === "ios" && compact ? cachedIosCompactTopOffset : null,
  );
  const measuredTopRef = useRef<number | null>(measuredTop);
  const prevCompactRef = useRef(compact);
  useEffect(() => {
    if (prevCompactRef.current === compact) return;
    prevCompactRef.current = compact;
    const nextInit = Platform.OS === "ios" && compact ? cachedIosCompactTopOffset : null;
    measuredTopRef.current = nextInit;
    setMeasuredTop(nextInit);
  }, [compact]);
  const [keyboardVisible, setKeyboardVisible] = useState<boolean>(readInitialKeyboardVisible);
  const [keyboardHeight, setKeyboardHeight] = useState<number>(readInitialKeyboardHeight);
  const keyboardVisibleRef = useRef(keyboardVisible);

  useLayoutEffect(() => {
    measuredTopRef.current = measuredTop;
    keyboardVisibleRef.current = keyboardVisible;
  }, [measuredTop, keyboardVisible]);

  const measureTop = useCallback(() => {
    if (Platform.OS !== "ios") return;
    const node = containerRef.current as
      | (View & { measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void })
      | null;
    if (!node || typeof node.measureInWindow !== "function") return;
    const token = requestGuard.begin("measureTop", { compact });
    try {
      node.measureInWindow((_x, y) => {
        if (!requestGuard.isLatest(token)) return;
        // Accept up to 360px so a temporary top banner (e.g. fgInputBanner above
        // ChatDetail on Dynamic Island iPhones) is accurately offset instead of rejected,
        // while caching into module-level `cachedIosCompactTopOffset` ONLY in the
        // banner-free host-header range (<= 160px) so temporary banners never poison
        // subsequent mounts like NewChatComposer.
        if (typeof y === "number" && Number.isFinite(y) && y >= 20 && y <= 360) {
          const rounded = Math.round(y);
          if (token.snapshot.compact && rounded <= 160) {
            cachedIosCompactTopOffset = rounded;
          }
          measuredTopRef.current = rounded;
          setMeasuredTop((prev) => (prev !== null && Math.abs(prev - rounded) < 2 ? prev : rounded));
        }
      });
    } catch {
      // Keep fallback offset if measureInWindow is unsupported in host environment
    }
  }, [compact, requestGuard]);

  // Avoid re-measuring the host header top offset on focus or keyboard accessory-bar
  // frame changes (e.g. iOS Copy/Cut/Paste bar during text selection) once a valid
  // banner-free top offset (<= 160px) is known. However, when a temporary top banner
  // (e.g. fgInputBanner above ChatDetail, y > 160px) was pushing the container down,
  // focusing an input hides that banner on the same frame — immediately re-measure
  // (and once more on next rAF) so KAV never over-compensates by ~95px on frame 1!
  const focusRafRef = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);
  useEffect(() => {
    return () => {
      if (focusRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
    };
  }, []);

  const measureTopIfUnsetOrBannerShifted = useCallback(() => {
    const cur = measuredTopRef.current;
    if (cur !== null && cur <= 160) return;
    if (cur !== null && cur > 160 && compact && cachedIosCompactTopOffset !== null) {
      // Snap optimistically toward the known banner-free host offset before the
      // native re-measure completes, eliminating first-frame ~95px KAV jump.
      measuredTopRef.current = cachedIosCompactTopOffset;
      setMeasuredTop(cachedIosCompactTopOffset);
    }
    measureTop();
    if (typeof requestAnimationFrame === "function") {
      if (focusRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(focusRafRef.current);
      }
      const rafToken = requestGuard.begin("focusRaf");
      focusRafRef.current = requestAnimationFrame(() => {
        focusRafRef.current = null;
        if (!requestGuard.isLatest(rafToken)) return;
        measureTop();
      });
    }
  }, [compact, measureTop, requestGuard]);

  // Post-mount re-measurement: on first entry to a screen, navigation transitions
  // frequently emit `onLayout` while `measureInWindow` still reports `y = 0`.
  // Measuring again after mount settles ensures `KeyboardAvoidingView` already has
  // the real host header offset BEFORE the first keyboard show event arrives.
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    const mountToken = requestGuard.begin("mountMeasure");
    measureTop();
    const rafId =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            if (requestGuard.isScopeCurrent(mountToken)) measureTop();
          })
        : null;
    const t1 = setTimeout(() => {
      if (requestGuard.isScopeCurrent(mountToken)) measureTop();
    }, 120);
    const t2 = setTimeout(() => {
      if (requestGuard.isScopeCurrent(mountToken)) measureTop();
    }, 320);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [measureTop, requestGuard]);

  useEffect(() => {
    if (typeof Keyboard?.addListener !== "function") return;
    const onShow = (e: any) => {
      if (!requestGuard.isMounted()) return;
      setKeyboardVisible(true);
      measureTopIfUnsetOrBannerShifted();
      const h = e?.endCoordinates?.height;
      if (typeof h === "number" && h > 0) {
        const roundedH = Math.round(h);
        setKeyboardHeight((prev) => (prev === roundedH ? prev : roundedH));
      }
    };
    const onHide = () => {
      if (!requestGuard.isMounted()) return;
      setKeyboardVisible(false);
      setKeyboardHeight((prev) => (prev === 0 ? prev : 0));
    };
    const onFrameChange = () => {
      if (!requestGuard.isMounted()) return;
      // Do NOT call setKeyboardHeight or re-measure top Y on every keyboardDidChangeFrame
      // while the keyboard is already visible: on iOS, entering text selection or showing
      // the Edit/Predictive bar fires keyboardDidChangeFrame and would force unnecessary
      // re-renders + layout churn mid-selection (KAV tracks native keyboard frame itself).
      if (keyboardVisibleRef.current && measuredTopRef.current === null) {
        measureTop();
      }
    };

    const subs = [
      ...(Platform.OS === "ios"
        ? [
            Keyboard.addListener("keyboardWillShow", onShow),
            Keyboard.addListener("keyboardWillHide", onHide),
            Keyboard.addListener("keyboardDidChangeFrame", onFrameChange),
          ]
        : []),
      Keyboard.addListener("keyboardDidShow", onShow),
      Keyboard.addListener("keyboardDidHide", onHide),
    ];

    return () => {
      for (const sub of subs) {
        sub?.remove?.();
      }
    };
  }, [measureTop, measureTopIfUnsetOrBannerShifted, requestGuard]);

  const keyboardVerticalOffset =
    Platform.OS !== "ios"
      ? 0
      : measuredTop !== null
        ? Math.max(measuredTop, compact ? 64 : 0)
        : fallbackOffset;

  return {
    containerRef,
    onContainerLayout: measureTop,
    onInputFocus: measureTopIfUnsetOrBannerShifted,
    keyboardVerticalOffset,
    keyboardVisible,
    keyboardHeight,
  };
}
