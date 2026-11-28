import { useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, Platform, type View } from "react-native";

/**
 * Fallback top offset on iOS compact (Paseo `CompactHeader` ~51px + Dynamic Island
 * / notch safe area ~54–59px ≈ 108–112px). Previously hardcoded to 64px, which left
 * the bottom button bar half-covered by the iOS keyboard.
 */
export const IOS_COMPACT_KEYBOARD_FALLBACK_OFFSET = 112;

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
  const fallbackOffset =
    Platform.OS === "ios" ? (compact ? IOS_COMPACT_KEYBOARD_FALLBACK_OFFSET : 0) : 0;
  const [measuredTop, setMeasuredTop] = useState<number | null>(() =>
    Platform.OS === "ios" && compact ? cachedIosCompactTopOffset : null,
  );
  const measuredTopRef = useRef<number | null>(measuredTop);
  measuredTopRef.current = measuredTop;
  const [keyboardVisible, setKeyboardVisible] = useState<boolean>(readInitialKeyboardVisible);
  const [keyboardHeight, setKeyboardHeight] = useState<number>(readInitialKeyboardHeight);
  const keyboardVisibleRef = useRef(keyboardVisible);
  keyboardVisibleRef.current = keyboardVisible;

  const measureTop = useCallback(() => {
    if (Platform.OS !== "ios") return;
    const node = containerRef.current as
      | (View & { measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void })
      | null;
    if (!node || typeof node.measureInWindow !== "function") return;
    try {
      node.measureInWindow((_x, y) => {
        if (typeof y === "number" && Number.isFinite(y) && y >= 20 && y <= 240) {
          const rounded = Math.round(y);
          if (compact) {
            cachedIosCompactTopOffset = rounded;
          }
          measuredTopRef.current = rounded;
          setMeasuredTop((prev) => (prev !== null && Math.abs(prev - rounded) < 2 ? prev : rounded));
        }
      });
    } catch {
      // Keep fallback offset if measureInWindow is unsupported in host environment
    }
  }, [compact]);

  // Avoid re-measuring the host header top offset on focus or keyboard accessory-bar
  // frame changes (e.g. iOS Copy/Cut/Paste bar during text selection) once a valid
  // top offset is already known. Orientation/container resizes still trigger `onContainerLayout`.
  const measureTopIfUnset = useCallback(() => {
    if (measuredTopRef.current !== null) return;
    measureTop();
  }, [measureTop]);

  // Post-mount re-measurement: on first entry to a screen, navigation transitions
  // frequently emit `onLayout` while `measureInWindow` still reports `y = 0`.
  // Measuring again after mount settles ensures `KeyboardAvoidingView` already has
  // the real host header offset BEFORE the first keyboard show event arrives.
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    measureTop();
    const rafId =
      typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => measureTop()) : null;
    const t1 = setTimeout(() => measureTop(), 120);
    const t2 = setTimeout(() => measureTop(), 320);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [measureTop]);

  useEffect(() => {
    if (typeof Keyboard?.addListener !== "function") return;
    const onShow = (e: any) => {
      setKeyboardVisible(true);
      measureTopIfUnset();
      const h = e?.endCoordinates?.height;
      if (typeof h === "number" && h > 0) {
        const roundedH = Math.round(h);
        setKeyboardHeight((prev) => (prev === roundedH ? prev : roundedH));
      }
    };
    const onHide = () => {
      setKeyboardVisible(false);
      setKeyboardHeight((prev) => (prev === 0 ? prev : 0));
    };
    const onFrameChange = () => {
      // Do NOT call setKeyboardHeight or re-measure top Y on every keyboardDidChangeFrame
      // while the keyboard is already visible: on iOS, entering text selection or showing
      // the Edit/Predictive bar fires keyboardDidChangeFrame and would force unnecessary
      // re-renders + layout churn mid-selection (KAV tracks native keyboard frame itself).
      if (keyboardVisibleRef.current) {
        measureTopIfUnset();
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
  }, [measureTopIfUnset]);

  const keyboardVerticalOffset =
    Platform.OS !== "ios"
      ? 0
      : measuredTop !== null
        ? Math.max(measuredTop, compact ? 96 : 0)
        : fallbackOffset;

  return {
    containerRef,
    onContainerLayout: measureTop,
    onInputFocus: measureTopIfUnset,
    keyboardVerticalOffset,
    keyboardVisible,
    keyboardHeight,
  };
}
