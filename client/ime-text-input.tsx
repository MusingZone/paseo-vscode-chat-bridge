import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  TextInput,
  useWindowDimensions,
  View,
  type TextInputProps,
  type TextInput as NativeTextInput,
} from "react-native";

export interface ImeSafeTextInputHandle {
  focus(): void;
  blur(): void;
  clear(): void;
  measureInWindow?(
    callback: (x: number, y: number, width: number, height: number) => void,
  ): void;
}

export const DEFAULT_TEXT_INPUT_ACTIVITY_GRACE_MS = 1_000;

export interface TextInputInteractionFence {
  isActiveNow(): boolean;
  markActivity(): void;
  endInteraction(): void;
  setCompositionActive(active: boolean): void;
}

/**
 * Protects text-entry gestures from unrelated live UI commits.
 *
 * The fence is deliberately ref/timer based so marking activity never adds a
 * parent render during the browser/native IME event itself. The most recent
 * deferred update is released after the quiet period or immediately on blur.
 */
export function useTextInputInteractionFence({
  graceMs = DEFAULT_TEXT_INPUT_ACTIVITY_GRACE_MS,
  onRelease,
}: {
  graceMs?: number;
  onRelease: () => void;
}): TextInputInteractionFence {
  const compositionCountRef = useRef(0);
  const protectedUntilRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onReleaseRef = useRef(onRelease);
  const mountedRef = useRef(true);
  const releaseWhenQuietRef = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    onReleaseRef.current = onRelease;
  }, [onRelease]);

  const clearTimer = useCallback(() => {
    if (timerRef.current === null) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const releaseWhenQuiet = useCallback(() => {
    timerRef.current = null;
    if (
      !mountedRef.current ||
      compositionCountRef.current > 0
    ) {
      return;
    }
    const remainingMs = protectedUntilRef.current - Date.now();
    if (remainingMs > 0) {
      timerRef.current = setTimeout(() => releaseWhenQuietRef.current(), remainingMs + 1);
      return;
    }
    onReleaseRef.current();
  }, []);
  useLayoutEffect(() => {
    releaseWhenQuietRef.current = releaseWhenQuiet;
  }, [releaseWhenQuiet]);

  const armRelease = useCallback(() => {
    clearTimer();
    if (compositionCountRef.current > 0) return;
    const remainingMs = Math.max(0, protectedUntilRef.current - Date.now()) + 1;
    timerRef.current = setTimeout(releaseWhenQuiet, remainingMs);
  }, [clearTimer, releaseWhenQuiet]);

  const markActivity = useCallback(() => {
    const safeGraceMs =
      Number.isFinite(graceMs) && graceMs >= 0 ? Math.round(graceMs) : DEFAULT_TEXT_INPUT_ACTIVITY_GRACE_MS;
    protectedUntilRef.current = Date.now() + safeGraceMs;
    armRelease();
  }, [armRelease, graceMs]);

  const endInteraction = useCallback(() => {
    protectedUntilRef.current = 0;
    compositionCountRef.current = 0;
    clearTimer();
    if (mountedRef.current) {
      onReleaseRef.current();
    }
  }, [clearTimer]);

  const setCompositionActive = useCallback(
    (active: boolean) => {
      if (active) {
        compositionCountRef.current += 1;
        clearTimer();
        return;
      }
      compositionCountRef.current = Math.max(0, compositionCountRef.current - 1);
      markActivity();
    },
    [clearTimer, markActivity],
  );

  const isActiveNow = useCallback(
    () =>
      compositionCountRef.current > 0 ||
      Date.now() < protectedUntilRef.current,
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
      compositionCountRef.current = 0;
      protectedUntilRef.current = 0;
    };
  }, [clearTimer]);

  return useMemo(
    () => ({
      isActiveNow,
      markActivity,
      endInteraction,
      setCompositionActive,
    }),
    [endInteraction, isActiveNow, markActivity, setCompositionActive],
  );
}

export interface MultilineAutoGrowInput {
  text: string;
  measuredContentHeight?: number | null;
  minHeight: number;
  maxHeight: number;
  lineHeight?: number;
  verticalPadding?: number;
  /** Available box width in logical pixels (from `onLayout` or viewport width). */
  availableWidth?: number | null;
  /** Font size in logical pixels (default 14). */
  fontSize?: number;
  /** Total horizontal padding + horizontal border width in logical pixels (default 22). */
  horizontalPadding?: number;
}

export interface MultilineAutoGrowState {
  /** Clamped visual height in logical pixels (`minHeight <= height <= maxHeight`). */
  height: number;
  /** Unclamped estimated or measured content height. */
  rawContentHeight: number;
  /** Whether content exceeds `maxHeight` and requires internal vertical scrolling. */
  isOverflowing: boolean;
  /**
   * Always `true` for multiline inputs so iOS UIKit `UITextView` keeps its internal
   * `UIScrollView` pan gesture and `scrollRangeToVisible` caret tracking active at
   * every line count (avoiding the RN 0.81 Fabric bug where `scrollEnabled={false}`
   * shifts line 3 above line 1 and permanently traps internal scrolling at `maxHeight`).
   */
  scrollEnabled: boolean;
}

export interface ImeSafeTextInputProps
  extends Omit<TextInputProps, "value" | "defaultValue" | "keyboardType" | "autoCorrect"> {
  /**
   * Initial text loaded when mounted or when `resetRevision` changes.
   * Never passed as React Native controlled `value` so iOS CJK IME marked-text
   * composition (Pinyin / Zhuyin / Japanese / Korean) is never interrupted.
   */
  initialValue?: string;
  /**
   * Increment only on programmatic resets (clear button, submit reset, draft
   * hydration) — NEVER during user typing.
   */
  resetRevision?: number;
  /**
   * Fires only when the user enters (`true`, `selection.start !== selection.end`)
   * or leaves (`false`, collapsed selection, blur, or unmount) an active text
   * selection range, so enclosing ScrollViews / streaming auto-scroll / layout
   * animations can pause cleanly without re-rendering per cursor move.
   */
  onSelectionActiveChange?: (active: boolean) => void;
  /** Informs the owning screen when a collapsed caret reaches a clipped edge. */
  onCaretEdgeChange?: (state: MultilineCaretRevealDecision) => void;
  /**
   * Optional observer invoked when computed multiline auto-grow height or overflow
   * state transitions (never fires redundantly on same-line keystrokes).
   */
  onAutoGrowMetricsChange?: (state: MultilineAutoGrowState) => void;
  /** Marks focus, typing, caret movement, and input scrolling without causing a parent render. */
  onInteractionActivity?: () => void;
  /** Releases any pending live-output deferral on an explicit reset or unmount. */
  onInteractionEnd?: () => void;
  /** Reports native/web marked-text composition transitions. */
  onCompositionActiveChange?: (active: boolean) => void;
}

interface ExtractedMultilineStyleMetrics {
  minHeight: number | null;
  maxHeight: number | null;
  lineHeight: number | null;
  fontSize: number | null;
  verticalPadding: number | null;
  horizontalPadding: number | null;
  borderRadius: number | null;
}

function extractMultilineStyleMetrics(style: unknown): ExtractedMultilineStyleMetrics {
  const out: ExtractedMultilineStyleMetrics = {
    minHeight: null,
    maxHeight: null,
    lineHeight: null,
    fontSize: null,
    verticalPadding: null,
    horizontalPadding: null,
    borderRadius: null,
  };
  let padTop: number | null = null;
  let padBottom: number | null = null;
  let padLeft: number | null = null;
  let padRight: number | null = null;
  let borderWidth = 0;

  const visit = (node: unknown): void => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (typeof rec.minHeight === "number" && Number.isFinite(rec.minHeight) && rec.minHeight > 0) {
      out.minHeight = rec.minHeight;
    }
    if (typeof rec.maxHeight === "number" && Number.isFinite(rec.maxHeight) && rec.maxHeight > 0) {
      out.maxHeight = rec.maxHeight;
    }
    if (typeof rec.lineHeight === "number" && Number.isFinite(rec.lineHeight) && rec.lineHeight > 0) {
      out.lineHeight = rec.lineHeight;
    }
    if (typeof rec.fontSize === "number" && Number.isFinite(rec.fontSize) && rec.fontSize > 0) {
      out.fontSize = rec.fontSize;
    }
    if (typeof rec.borderRadius === "number" && Number.isFinite(rec.borderRadius) && rec.borderRadius >= 0) {
      out.borderRadius = rec.borderRadius;
    }
    if (typeof rec.padding === "number" && Number.isFinite(rec.padding) && rec.padding >= 0) {
      padTop = rec.padding;
      padBottom = rec.padding;
      padLeft = rec.padding;
      padRight = rec.padding;
    }
    if (typeof rec.paddingVertical === "number" && Number.isFinite(rec.paddingVertical) && rec.paddingVertical >= 0) {
      padTop = rec.paddingVertical;
      padBottom = rec.paddingVertical;
    }
    if (typeof rec.paddingHorizontal === "number" && Number.isFinite(rec.paddingHorizontal) && rec.paddingHorizontal >= 0) {
      padLeft = rec.paddingHorizontal;
      padRight = rec.paddingHorizontal;
    }
    if (typeof rec.paddingTop === "number" && Number.isFinite(rec.paddingTop) && rec.paddingTop >= 0) {
      padTop = rec.paddingTop;
    }
    if (typeof rec.paddingBottom === "number" && Number.isFinite(rec.paddingBottom) && rec.paddingBottom >= 0) {
      padBottom = rec.paddingBottom;
    }
    if (typeof rec.paddingLeft === "number" && Number.isFinite(rec.paddingLeft) && rec.paddingLeft >= 0) {
      padLeft = rec.paddingLeft;
    }
    if (typeof rec.paddingRight === "number" && Number.isFinite(rec.paddingRight) && rec.paddingRight >= 0) {
      padRight = rec.paddingRight;
    }
    if (typeof rec.borderWidth === "number" && Number.isFinite(rec.borderWidth) && rec.borderWidth >= 0) {
      borderWidth = rec.borderWidth;
    }
  };

  visit(style);
  if (padTop !== null || padBottom !== null || borderWidth > 0) {
    out.verticalPadding = (padTop ?? 0) + (padBottom ?? 0) + borderWidth * 2;
  }
  if (padLeft !== null || padRight !== null || borderWidth > 0) {
    out.horizontalPadding = (padLeft ?? 0) + (padRight ?? 0) + borderWidth * 2;
  }
  return out;
}

const OUTER_LAYOUT_STYLE_KEYS = new Set([
  "flex",
  "flexGrow",
  "flexShrink",
  "flexBasis",
  "width",
  "minWidth",
  "maxWidth",
  "alignSelf",
  "margin",
  "marginVertical",
  "marginHorizontal",
  "marginTop",
  "marginBottom",
  "marginLeft",
  "marginRight",
]);

function extractOuterLayoutStyle(style: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const visit = (node: unknown): void => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== "object") return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (OUTER_LAYOUT_STYLE_KEYS.has(k) && v !== undefined) {
        out[k] = v;
      }
    }
  };
  visit(style);
  return out;
}

function stripKeysFromStyle(
  style: TextInputProps["style"],
  keys: Set<string>,
): TextInputProps["style"] {
  if (!style) return style;
  if (Array.isArray(style)) {
    let changed = false;
    const mapped = style.map((item) => {
      const cleaned = stripKeysFromStyle(item as TextInputProps["style"], keys);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return changed ? mapped : style;
  }
  if (typeof style === "object") {
    const rec = style as Record<string, unknown>;
    let hasAny = false;
    for (const k of keys) {
      if (k in rec) {
        hasAny = true;
        break;
      }
    }
    if (!hasAny) return style;
    const copy = { ...rec };
    for (const k of keys) delete copy[k];
    return copy as TextInputProps["style"];
  }
  return style;
}

const OVERFLOW_ONLY_KEYS = new Set(["overflow"]);
const NATIVE_INNER_STRIP_KEYS = new Set(["overflow", ...OUTER_LAYOUT_STYLE_KEYS]);

function stripOverflowFromStyle(style: TextInputProps["style"]): TextInputProps["style"] {
  return stripKeysFromStyle(style, OVERFLOW_ONLY_KEYS);
}

function isWideDisplayCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals, Ideographic & CJK Punctuation
    (cp >= 0x3040 && cp <= 0x33ff) || // Hiragana, Katakana, Bopomofo, CJK Compat
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ideographs Extension A
    (cp >= 0x4e00 && cp <= 0xa4cf) || // CJK Unified Ideographs + Yi
    (cp >= 0xa960 && cp <= 0xa97c) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Symbol Variants
    (cp >= 0x1f000 && cp <= 0x1fbff) || // Emoji / Pictographs
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Extensions B–G
  );
}

/**
 * Estimates visual display columns for a single line in half-width character
 * units: CJK/fullwidth/emoji count as 2 columns, tabs as 4, ASCII/half-width as 1.
 */
export function measureLineDisplayColumns(line: string): number {
  let cols = 0;
  for (const ch of line) {
    if (ch === "\t") {
      cols += 4;
      continue;
    }
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    cols += isWideDisplayCodePoint(cp) ? 2 : 1;
  }
  return cols;
}

/**
 * Computes clamped height, overflow, and scroll state for a multiline input.
 *
 * - Estimates soft-wrapping from actual available width & font size with
 *   full-width CJK/punctuation counted as 2 half-width columns (erring slightly
 *   taller rather than prematurely clipping the bottom line).
 * - Grows smoothly between `minHeight` and `maxHeight` as lines are added.
 * - Caps visual height at `maxHeight` and marks `isOverflowing = true` when
 *   content exceeds `maxHeight` while keeping internal scrolling active.
 * - Shrinks back cleanly toward `minHeight` when lines are deleted.
 * - Always keeps `scrollEnabled = true` so UIKit/UITextView internal pan
 *   gestures and caret auto-scroll (`scrollRangeToVisible`) stay functional
 *   and never jump line 3 above line 1.
 */
export function computeMultilineAutoGrowState({
  text,
  measuredContentHeight,
  minHeight,
  maxHeight,
  lineHeight,
  verticalPadding,
  availableWidth,
  fontSize,
  horizontalPadding,
}: MultilineAutoGrowInput): MultilineAutoGrowState {
  const safeMin = Math.max(24, Number.isFinite(minHeight) && minHeight > 0 ? minHeight : 76);
  const safeMax = Math.max(safeMin, Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : safeMin);
  const safeLineH = typeof lineHeight === "number" && Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 20;
  const safePad =
    typeof verticalPadding === "number" && Number.isFinite(verticalPadding) && verticalPadding >= 0
      ? verticalPadding
      : 22;
  const safeFontSize = typeof fontSize === "number" && Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 14;
  const safeHorizPad =
    typeof horizontalPadding === "number" && Number.isFinite(horizontalPadding) && horizontalPadding >= 0
      ? horizontalPadding
      : 22;
  // Default conservatively to a narrow 360px phone minus 24px horizontal page padding
  // so initial renders before `onLayout` never under-estimate soft-wrapped CJK lines.
  const safeAvailWidth =
    typeof availableWidth === "number" && Number.isFinite(availableWidth) && availableWidth > 0
      ? availableWidth
      : 336;

  let rawContentHeight: number;
  if (
    typeof measuredContentHeight === "number" &&
    Number.isFinite(measuredContentHeight) &&
    measuredContentHeight > 0
  ) {
    rawContentHeight = Math.round(measuredContentHeight);
  } else if (!text) {
    rawContentHeight = safeMin;
  } else {
    const innerWidth = Math.max(safeFontSize * 4, safeAvailWidth - safeHorizPad);
    // Conservative half-width column advance (~0.56 * fontSize, so 1 CJK char ≈ 1.12 * fontSize)
    // to leave margin for proportional glyphs, word breaks, and scrollbars without clipping the last line.
    const columnsPerLine = Math.max(8, Math.floor(innerWidth / (safeFontSize * 0.56)));
    const lines = text.split("\n");
    let visualLines = 0;
    for (const line of lines) {
      const cols = measureLineDisplayColumns(line);
      visualLines += Math.max(1, Math.ceil(cols / columnsPerLine));
    }
    rawContentHeight = Math.round(visualLines * safeLineH + safePad);
  }

  const height = Math.max(safeMin, Math.min(safeMax, rawContentHeight));
  const isOverflowing = rawContentHeight > safeMax;
  return {
    height,
    rawContentHeight,
    isOverflowing,
    scrollEnabled: true,
  };
}

export interface MultilineCaretRevealInput {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  /** Visible height of the multiline input box in logical pixels. */
  viewportHeight: number;
  /** Latest measured content height from native `onContentSizeChange` / `onScroll`. */
  measuredContentHeight?: number | null;
  /** Latest inner vertical scroll offset (`contentOffset.y`) in logical pixels. */
  scrollOffsetY: number;
  minHeight?: number;
  maxHeight?: number;
  lineHeight?: number;
  verticalPadding?: number;
  availableWidth?: number | null;
  fontSize?: number;
  horizontalPadding?: number;
}

export interface MultilineCaretRevealDecision {
  shouldReveal: boolean;
  direction: "down" | "up" | null;
  caretLineIndex: number;
  totalVisualLines: number;
  caretTopY: number;
  caretBottomY: number;
  recommendedOffsetY: number;
}

/**
 * Pure UTF-16-safe caret visibility calculator for overflowing iOS multiline
 * `UITextView` inputs (including iOS spacebar trackpad downward/upward caret
 * motion across ASCII, CJK fullwidth glyphs, Emoji surrogate pairs, soft-wrapped
 * lines, and trailing newlines).
 *
 * On React Native 0.81 iOS Fabric, `RCTTextInputComponentView::textInputDidChangeSelection`
 * emits `onSelectionChange` without calling `scrollRangeToVisible`, and the spacebar
 * sits near the bottom bezel (~28pt downward thumb travel vs ~200pt upward travel).
 * When a collapsed caret moves into clipped bottom/top lines without UIKit scrolling
 * `contentOffset.y`, `ImeSafeTextInput` schedules a coalesced native `setSelection`
 * sync to invoke `scrollRangeToVisible` without touching `attributedText` or IME state.
 */
export function computeMultilineCaretRevealDecision(
  input: MultilineCaretRevealInput,
): MultilineCaretRevealDecision {
  const text = typeof input.text === "string" ? input.text : "";
  const safeLineH =
    typeof input.lineHeight === "number" && Number.isFinite(input.lineHeight) && input.lineHeight > 0
      ? input.lineHeight
      : 20;
  const safePad =
    typeof input.verticalPadding === "number" &&
    Number.isFinite(input.verticalPadding) &&
    input.verticalPadding >= 0
      ? input.verticalPadding
      : 22;
  const safeFontSize =
    typeof input.fontSize === "number" && Number.isFinite(input.fontSize) && input.fontSize > 0
      ? input.fontSize
      : 14;
  const safeHorizPad =
    typeof input.horizontalPadding === "number" &&
    Number.isFinite(input.horizontalPadding) &&
    input.horizontalPadding >= 0
      ? input.horizontalPadding
      : 22;
  const safeAvailWidth =
    typeof input.availableWidth === "number" &&
    Number.isFinite(input.availableWidth) &&
    input.availableWidth > 0
      ? input.availableWidth
      : 336;
  const safeMax =
    typeof input.maxHeight === "number" && Number.isFinite(input.maxHeight) && input.maxHeight > 0
      ? input.maxHeight
      : 148;
  const effectiveViewportH =
    typeof input.viewportHeight === "number" &&
    Number.isFinite(input.viewportHeight) &&
    input.viewportHeight > 0
      ? input.viewportHeight
      : safeMax;

  let clampedOffset = Math.max(
    0,
    Math.min(text.length, Number.isFinite(input.selectionStart) ? Math.floor(input.selectionStart) : 0),
  );
  // Never split UTF-16 surrogate pairs (Emoji / CJK Extensions B–G)
  if (clampedOffset > 0 && clampedOffset < text.length) {
    const code = text.charCodeAt(clampedOffset);
    const prevCode = text.charCodeAt(clampedOffset - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prevCode >= 0xd800 && prevCode <= 0xdbff) {
      clampedOffset -= 1;
    }
  }

  const innerWidth = Math.max(safeFontSize * 4, safeAvailWidth - safeHorizPad);
  const columnsPerLine = Math.max(8, Math.floor(innerWidth / (safeFontSize * 0.56)));

  let visualLine = 0;
  let colInLine = 0;
  let caretLineIndex = 0;
  let foundCaret = clampedOffset <= 0;

  for (let i = 0; i < text.length; ) {
    if (!foundCaret && i >= clampedOffset) {
      caretLineIndex = visualLine;
      foundCaret = true;
    }
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (cp === 0x0d) {
      i += step;
      continue;
    }
    if (cp === 0x0a) {
      visualLine += 1;
      colInLine = 0;
      i += step;
      continue;
    }
    const w = cp === 0x09 ? 4 : isWideDisplayCodePoint(cp) ? 2 : 1;
    if (colInLine > 0 && colInLine + w > columnsPerLine) {
      visualLine += 1;
      colInLine = w;
      if (i === clampedOffset) {
        caretLineIndex = visualLine;
        foundCaret = true;
      }
    } else {
      colInLine += w;
    }
    i += step;
  }
  if (!foundCaret) {
    caretLineIndex = visualLine;
  }
  const totalVisualLines = visualLine + 1;

  const padHalf = safePad / 2;
  const estimatedContentH = totalVisualLines * safeLineH + safePad;
  const measuredH =
    typeof input.measuredContentHeight === "number" &&
    Number.isFinite(input.measuredContentHeight) &&
    input.measuredContentHeight > 0
      ? input.measuredContentHeight
      : null;
  const effectiveContentH = measuredH !== null ? measuredH : estimatedContentH;
  const innerTextH = Math.max(safeLineH, effectiveContentH - safePad);
  const effectiveLineH = totalVisualLines > 0 ? innerTextH / totalVisualLines : safeLineH;

  const caretTopY = padHalf + caretLineIndex * effectiveLineH;
  const caretBottomY = caretTopY + effectiveLineH;
  const maxScrollOffsetY = Math.max(0, effectiveContentH - effectiveViewportH);
  const clampedScrollY = Math.max(
    0,
    Math.min(
      maxScrollOffsetY,
      Number.isFinite(input.scrollOffsetY) ? input.scrollOffsetY : 0,
    ),
  );

  // Never auto-reveal during range selection handles or when content fits without scrolling
  if (
    input.selectionStart !== input.selectionEnd ||
    effectiveViewportH <= 0 ||
    maxScrollOffsetY <= 2
  ) {
    return {
      shouldReveal: false,
      direction: null,
      caretLineIndex,
      totalVisualLines,
      caretTopY,
      caretBottomY,
      recommendedOffsetY: clampedScrollY,
    };
  }

  const comfortPx = Math.min(padHalf + 4, Math.max(4, effectiveLineH * 0.35));
  const visibleTop = clampedScrollY + comfortPx;
  const visibleBottom = clampedScrollY + effectiveViewportH - comfortPx;

  if (caretBottomY > visibleBottom) {
    const recommendedOffsetY = Math.min(
      maxScrollOffsetY,
      Math.max(0, Math.round(caretBottomY + padHalf - effectiveViewportH)),
    );
    return {
      shouldReveal: recommendedOffsetY > clampedScrollY + 1,
      direction: recommendedOffsetY > clampedScrollY + 1 ? "down" : null,
      caretLineIndex,
      totalVisualLines,
      caretTopY,
      caretBottomY,
      recommendedOffsetY,
    };
  }

  if (caretTopY < visibleTop) {
    const recommendedOffsetY = Math.max(
      0,
      Math.min(maxScrollOffsetY, Math.round(caretTopY - padHalf)),
    );
    return {
      shouldReveal: recommendedOffsetY < clampedScrollY - 1,
      direction: recommendedOffsetY < clampedScrollY - 1 ? "up" : null,
      caretLineIndex,
      totalVisualLines,
      caretTopY,
      caretBottomY,
      recommendedOffsetY,
    };
  }

  return {
    shouldReveal: false,
    direction: null,
    caretLineIndex,
    totalVisualLines,
    caretTopY,
    caretBottomY,
    recommendedOffsetY: clampedScrollY,
  };
}

/**
 * Uncontrolled TextInput wrapper safe for iOS CJK IME composition, iOS
 * text-selection dragging, and reliable multiline internal scrolling.
 *
 * React Native controlled `TextInput` (`value={state}`) re-applies `text` to
 * UIKit on every keystroke, clearing iOS `markedTextRange` so Pinyin keyboards
 * emit raw Latin letters instead of Chinese candidates. Keeping the native
 * input uncontrolled (`defaultValue` + `onChangeText`, remounted only when
 * `resetRevision` changes) avoids fighting UIKit during composition while
 * still supporting reliable programmatic reset/hydration on Paper and Fabric.
 *
 * For multiline inputs, `scrollEnabled` MUST stay `true` (unless a caller
 * explicitly overrides it). On native iOS/Android, bounds clipping (`overflow:
 * "hidden"`) is applied on an outer wrapper `<View>` rather than on `<TextInput>`
 * itself, while on web (`Platform.OS === "web"`) no `overflow: "hidden"` is
 * applied so `<textarea>` keeps native mouse-wheel / drag scrolling when capped
 * at `maxHeight`. On RN 0.81 iOS Fabric, toggling `scrollEnabled = false` on a
 * `UITextView` with `minHeight`/`maxHeight` disables internal pan gestures and
 * caret `scrollRangeToVisible`, causing line 3+ to jump upward over sibling
 * controls and permanently locking scrolling once Yoga clamps height at
 * `maxHeight` (where `RCTTextInputComponentView` stops firing
 * `onContentSizeChange`).
 *
 * Selection stability is instead protected without disabling `UITextView`
 * scrolling: constant `minHeight`/`maxHeight`/`padding` across keyboard state,
 * contextual notices placed below the input, enclosing `ScrollView` paused via
 * `onSelectionActiveChange`, and no mid-selection `LayoutAnimation` / snapshot
 * churn.
 */
export const ImeSafeTextInput = forwardRef<ImeSafeTextInputHandle, ImeSafeTextInputProps>(
  function ImeSafeTextInput(
    {
      initialValue = "",
      resetRevision = 0,
      onChange,
      onChangeText,
      onSelectionActiveChange,
      onCaretEdgeChange,
      onAutoGrowMetricsChange,
      onInteractionActivity,
      onInteractionEnd,
      onCompositionActiveChange,
      onSelectionChange,
      onContentSizeChange,
      onLayout,
      onScroll: onScrollProp,
      onFocus,
      onBlur,
      onKeyPress,
      onPressIn,
      onPressOut,
      blurOnSubmit,
      submitBehavior,
      multiline,
      scrollEnabled: scrollEnabledProp,
      style,
      ...rest
    },
    ref,
  ) {
    const inputRef = useRef<NativeTextInput>(null);
    const { width: windowWidth } = useWindowDimensions();
    const windowWidthRef = useRef(windowWidth);
    const measuredWidthRef = useRef<number | null>(null);
    const measuredHeightRef = useRef<number | null>(null);
    const scrollOffsetYRef = useRef<number>(0);
    const isFocusedRef = useRef<boolean>(false);
    const imeComposingRef = useRef<boolean>(false);
    const lastEditedLineIndexRef = useRef<number | null>(null);
    const lastSelectionRef = useRef<{ start: number; end: number } | null>(null);
    const lastTextEditAtRef = useRef<number>(0);
    const lastSyntheticRevealRef = useRef<{ start: number; end: number; atMs: number } | null>(
      null,
    );
    const caretRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const onCaretEdgeChangeRef = useRef(onCaretEdgeChange);
    const onChangeRef = useRef(onChange);
    const onChangeTextRef = useRef(onChangeText);
    const onSelectionChangeRef = useRef(onSelectionChange);
    const onContentSizeChangeRef = useRef(onContentSizeChange);
    const onLayoutRef = useRef(onLayout);
    const onScrollRef = useRef(onScrollProp);
    const onFocusRef = useRef(onFocus);
    const onBlurRef = useRef(onBlur);
    const onKeyPressRef = useRef(onKeyPress);
    const onPressInRef = useRef(onPressIn);
    const onPressOutRef = useRef(onPressOut);
    const onInteractionActivityRef = useRef(onInteractionActivity);
    const onInteractionEndRef = useRef(onInteractionEnd);
    const onCompositionActiveChangeRef = useRef(onCompositionActiveChange);
    useLayoutEffect(() => {
      onCaretEdgeChangeRef.current = onCaretEdgeChange;
      onChangeRef.current = onChange;
      onChangeTextRef.current = onChangeText;
      onSelectionChangeRef.current = onSelectionChange;
      onContentSizeChangeRef.current = onContentSizeChange;
      onLayoutRef.current = onLayout;
      onScrollRef.current = onScrollProp;
      onFocusRef.current = onFocus;
      onBlurRef.current = onBlur;
      onKeyPressRef.current = onKeyPress;
      onPressInRef.current = onPressIn;
      onPressOutRef.current = onPressOut;
      onInteractionActivityRef.current = onInteractionActivity;
      onInteractionEndRef.current = onInteractionEnd;
      onCompositionActiveChangeRef.current = onCompositionActiveChange;
    }, [
      onBlur,
      onCaretEdgeChange,
      onChange,
      onChangeText,
      onCompositionActiveChange,
      onContentSizeChange,
      onFocus,
      onInteractionActivity,
      onInteractionEnd,
      onKeyPress,
      onLayout,
      onPressIn,
      onPressOut,
      onScrollProp,
      onSelectionChange,
    ]);

    const cancelPendingCaretReveal = useCallback(() => {
      if (caretRevealTimerRef.current !== null) {
        clearTimeout(caretRevealTimerRef.current);
        caretRevealTimerRef.current = null;
      }
    }, []);

    // Capture `initialValue` purely when `resetRevision` changes (never during typing)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const defaultValueForRevision = useMemo(() => initialValue, [resetRevision]);
    const initialValueRef = useRef(initialValue);
    const previousResetRevisionRef = useRef(resetRevision);

    const metrics = useMemo(
      () => (multiline ? extractMultilineStyleMetrics(style) : null),
      [multiline, style],
    );
    const metricsRef = useRef(metrics);

    const selectionActiveRef = useRef(false);
    const latestContentHeightRef = useRef<number | null>(null);
    const latestTextRef = useRef<string>(initialValue);
    const onSelectionActiveChangeRef = useRef(onSelectionActiveChange);
    const onAutoGrowMetricsChangeRef = useRef(onAutoGrowMetricsChange);
    const lastEmittedAutoGrowRef = useRef<MultilineAutoGrowState | null>(null);

    useLayoutEffect(() => {
      windowWidthRef.current = windowWidth;
      initialValueRef.current = initialValue;
      metricsRef.current = metrics;
      onSelectionActiveChangeRef.current = onSelectionActiveChange;
      onAutoGrowMetricsChangeRef.current = onAutoGrowMetricsChange;
    }, [windowWidth, initialValue, metrics, onSelectionActiveChange, onAutoGrowMetricsChange]);

    const computeCurrentAutoGrow = useCallback((): MultilineAutoGrowState | null => {
      const m = metricsRef.current;
      if (!multiline || !m || (m.minHeight === null && m.maxHeight === null)) return null;
      const minH = m.minHeight ?? Math.min(76, m.maxHeight ?? 76);
      const maxH = m.maxHeight ?? Math.max(minH, 148);
      const fallbackWidth =
        typeof windowWidthRef.current === "number" &&
        Number.isFinite(windowWidthRef.current) &&
        windowWidthRef.current > 0
          ? Math.max(120, windowWidthRef.current - 24)
          : null;
      return computeMultilineAutoGrowState({
        text: latestTextRef.current,
        measuredContentHeight: latestContentHeightRef.current,
        minHeight: minH,
        maxHeight: maxH,
        lineHeight: m.lineHeight ?? undefined,
        verticalPadding: m.verticalPadding ?? undefined,
        availableWidth: measuredWidthRef.current ?? fallbackWidth,
        fontSize: m.fontSize ?? undefined,
        horizontalPadding: m.horizontalPadding ?? undefined,
      });
    }, [multiline]);

    // On web, HTML <textarea> needs an explicit clamped `height` to auto-grow
    // between `minHeight` and `maxHeight`. On native iOS/Android Fabric, Yoga
    // sizes `UITextView` / `EditText` natively from `minHeight`/`maxHeight`
    // (passing an explicit `height` on Fabric forces YGMeasureModeExactly and
    // prevents soft-wrapped CJK auto-grow).
    const [webAutoGrowHeight, setWebAutoGrowHeight] = useState<number | null>(() => {
      if (Platform.OS !== "web" || !multiline) return null;
      return computeCurrentAutoGrow()?.height ?? null;
    });

    const syncAutoGrowMetrics = useCallback(() => {
      const next = computeCurrentAutoGrow();
      if (!next) return;
      if (Platform.OS === "web") {
        setWebAutoGrowHeight((prev) => (prev === next.height ? prev : next.height));
      }
      const prev = lastEmittedAutoGrowRef.current;
      if (
        !prev ||
        prev.height !== next.height ||
        prev.isOverflowing !== next.isOverflowing ||
        prev.scrollEnabled !== next.scrollEnabled
      ) {
        lastEmittedAutoGrowRef.current = next;
        onAutoGrowMetricsChangeRef.current?.(next);
      }
    }, [computeCurrentAutoGrow]);

    useEffect(() => {
      if (multiline && measuredWidthRef.current === null) {
        syncAutoGrowMetrics();
      }
    }, [multiline, windowWidth, syncAutoGrowMetrics]);

    const updateSelectionActive = useCallback((next: boolean) => {
      const wasActive = selectionActiveRef.current;
      if (wasActive === next) return;
      selectionActiveRef.current = next;
      onSelectionActiveChangeRef.current?.(next);
    }, []);

    const updateCompositionActive = useCallback((active: boolean) => {
      if (imeComposingRef.current === active) return;
      imeComposingRef.current = active;
      onCompositionActiveChangeRef.current?.(active);
    }, []);

    useEffect(() => {
      return () => {
        cancelPendingCaretReveal();
        isFocusedRef.current = false;
        if (imeComposingRef.current) {
          imeComposingRef.current = false;
          onCompositionActiveChangeRef.current?.(false);
        }
        lastEditedLineIndexRef.current = null;
        if (selectionActiveRef.current) {
          selectionActiveRef.current = false;
          onSelectionActiveChangeRef.current?.(false);
        }
        onInteractionEndRef.current?.();
      };
    }, [cancelPendingCaretReveal]);

    useEffect(() => {
      const resetChanged = previousResetRevisionRef.current !== resetRevision;
      previousResetRevisionRef.current = resetRevision;
      // When `resetRevision` changes, the inner `<TextInput key={resetRevision}>`
      // remounts without firing `onBlur` or `onSelectionChange` on real RN 0.81
      // Fabric. Always release active selection state so enclosing ScrollViews
      // and streaming snapshots never remain locked.
      cancelPendingCaretReveal();
      isFocusedRef.current = false;
      if (imeComposingRef.current) {
        updateCompositionActive(false);
      }
      lastEditedLineIndexRef.current = null;
      if (selectionActiveRef.current) {
        selectionActiveRef.current = false;
        onSelectionActiveChangeRef.current?.(false);
      }
      latestContentHeightRef.current = null;
      scrollOffsetYRef.current = 0;
      lastSelectionRef.current = null;
      lastSyntheticRevealRef.current = null;
      latestTextRef.current = initialValueRef.current;
      syncAutoGrowMetrics();
      if (resetChanged) {
        onInteractionEndRef.current?.();
      }
    }, [resetRevision, syncAutoGrowMetrics, cancelPendingCaretReveal, updateCompositionActive]);

    const evaluateCaretReveal = useCallback(
      (selStart: number, selEnd: number): MultilineCaretRevealDecision | null => {
        const m = metricsRef.current;
        if (!multiline) return null;
        const fallbackWidth =
          typeof windowWidthRef.current === "number" &&
          Number.isFinite(windowWidthRef.current) &&
          windowWidthRef.current > 0
            ? Math.max(120, windowWidthRef.current - 24)
            : null;
        const viewportH =
          measuredHeightRef.current ??
          lastEmittedAutoGrowRef.current?.height ??
          m?.maxHeight ??
          148;
        return computeMultilineCaretRevealDecision({
          text: latestTextRef.current,
          selectionStart: selStart,
          selectionEnd: selEnd,
          viewportHeight: viewportH,
          measuredContentHeight: latestContentHeightRef.current,
          scrollOffsetY: scrollOffsetYRef.current,
          minHeight: m?.minHeight ?? undefined,
          maxHeight: m?.maxHeight ?? undefined,
          lineHeight: m?.lineHeight ?? undefined,
          verticalPadding: m?.verticalPadding ?? undefined,
          availableWidth: measuredWidthRef.current ?? fallbackWidth,
          fontSize: m?.fontSize ?? undefined,
          horizontalPadding: m?.horizontalPadding ?? undefined,
        });
      },
      [multiline],
    );

    const syncNativeCompositionFlags = useCallback((rawEvent: unknown): boolean => {
      const ne = (rawEvent as { nativeEvent?: Record<string, unknown> } | null | undefined)?.nativeEvent;
      if (!ne || typeof ne !== "object") return imeComposingRef.current;
      if (
        ne.isComposing === true ||
        (typeof ne.markedText === "string" && ne.markedText.length > 0) ||
        (ne.markedTextRange !== null && ne.markedTextRange !== undefined && ne.markedTextRange !== false)
      ) {
        updateCompositionActive(true);
      } else if (
        ne.isComposing === false ||
        ne.markedText === "" ||
        ne.markedTextRange === null
      ) {
        updateCompositionActive(false);
      }
      return imeComposingRef.current;
    }, [updateCompositionActive]);

    const handleNativeChange = useCallback<NonNullable<TextInputProps["onChange"]>>(
      (e) => {
        syncNativeCompositionFlags(e);
        onInteractionActivityRef.current?.();
        onChangeRef.current?.(e);
      },
      [syncNativeCompositionFlags],
    );

    const handleChangeText = useCallback(
      (text: string) => {
        // On iOS UIKit / RN 0.81 Fabric, moving the caret over CJK or Emoji with
        // the spacebar trackpad mutates `typingAttributes` (`NSOriginalFont`) and
        // emits `onChange` even though `.string` did not change. Ignore no-op
        // echoes so caret tracking never clears measured height, regenerates
        // request IDs, or triggers parent re-renders.
        const prevText = latestTextRef.current;
        if (text === prevText) {
          return;
        }
        lastTextEditAtRef.current = Date.now();
        onInteractionActivityRef.current?.();
        cancelPendingCaretReveal();
        // iOS Pinyin inserts U+2006 (SIX-PER-EM SPACE) between uncommitted syllables
        // while `markedTextRange` is active, removing it when the candidate commits.
        if (text.includes("\u2006")) {
          updateCompositionActive(true);
        } else if (imeComposingRef.current && !prevText.includes("\u2006")) {
          // Preserve explicit `markedTextRange` / `isComposing` flag if set via nativeEvent,
          // unless CJK characters just replaced uncommitted ASCII Pinyin syllables.
          let p = 0;
          while (p < prevText.length && p < text.length && prevText.charCodeAt(p) === text.charCodeAt(p)) {
            p += 1;
          }
          let s = 0;
          while (
            s < prevText.length - p &&
            s < text.length - p &&
            prevText.charCodeAt(prevText.length - 1 - s) === text.charCodeAt(text.length - 1 - s)
          ) {
            s += 1;
          }
          const inserted = text.slice(p, text.length - s);
          if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(inserted)) {
            updateCompositionActive(false);
          }
        } else {
          updateCompositionActive(false);
        }
        let p = 0;
        while (p < prevText.length && p < text.length && prevText.charCodeAt(p) === text.charCodeAt(p)) {
          p += 1;
        }
        let s = 0;
        while (
          s < prevText.length - p &&
          s < text.length - p &&
          prevText.charCodeAt(prevText.length - 1 - s) === text.charCodeAt(text.length - 1 - s)
        ) {
          s += 1;
        }
        const editEndOffset = Math.max(0, text.length - s);
        latestTextRef.current = text;
        // Invalidate previous content-size measurement when text changes so
        // auto-grow metrics reflect additions and deletions immediately until
        // the next native `onContentSizeChange` measurement arrives.
        latestContentHeightRef.current = null;
        if (multiline) {
          const editDecision = evaluateCaretReveal(editEndOffset, editEndOffset);
          lastEditedLineIndexRef.current = editDecision ? editDecision.caretLineIndex : null;
        }
        onChangeTextRef.current?.(text);
        syncAutoGrowMetrics();
      },
      [
        multiline,
        evaluateCaretReveal,
        syncAutoGrowMetrics,
        cancelPendingCaretReveal,
        updateCompositionActive,
      ],
    );

    const effectiveScrollEnabled =
      scrollEnabledProp !== undefined ? scrollEnabledProp : multiline ? true : undefined;

    const handleSelectionChange = useCallback<NonNullable<TextInputProps["onSelectionChange"]>>(
      (e) => {
        const composingNow = syncNativeCompositionFlags(e);
        const ne = e?.nativeEvent as
          | {
              selection?: { start?: number; end?: number };
              text?: unknown;
              contentOffset?: { y?: unknown };
              contentSize?: { height?: unknown };
              layoutMeasurement?: { height?: unknown };
            }
          | undefined;
        if (typeof ne?.contentOffset?.y === "number" && Number.isFinite(ne.contentOffset.y)) {
          scrollOffsetYRef.current = Math.max(0, ne.contentOffset.y);
        }
        if (typeof ne?.contentSize?.height === "number" && Number.isFinite(ne.contentSize.height) && ne.contentSize.height > 0) {
          latestContentHeightRef.current = ne.contentSize.height;
        }
        if (typeof ne?.layoutMeasurement?.height === "number" && Number.isFinite(ne.layoutMeasurement.height) && ne.layoutMeasurement.height > 0) {
          measuredHeightRef.current = ne.layoutMeasurement.height;
        }
        const sel = ne?.selection;
        if (sel && typeof sel.start === "number" && typeof sel.end === "number") {
          const isRange = sel.start !== sel.end;
          updateSelectionActive(isRange);

          const prevSel = lastSelectionRef.current;
          lastSelectionRef.current = { start: sel.start, end: sel.end };
          const selMoved = !prevSel || prevSel.start !== sel.start || prevSel.end !== sel.end;
          if (selMoved) {
            onInteractionActivityRef.current?.();
          }

          if (selMoved && !isRange && isFocusedRef.current && !composingNow) {
            const edgeDecision = evaluateCaretReveal(sel.start, sel.end);
            if (edgeDecision?.shouldReveal && edgeDecision.direction) {
              onCaretEdgeChangeRef.current?.(edgeDecision);
            }
          }

          if (isRange || !isFocusedRef.current || composingNow || latestTextRef.current.includes("\u2006")) {
            cancelPendingCaretReveal();
          } else if (
            Platform.OS === "ios" &&
            multiline &&
            effectiveScrollEnabled !== false &&
            selMoved
          ) {
            const nowMs = Date.now();
            const nativeText = ne?.text;
            const textMatchesCurrent =
              nativeText === undefined || nativeText === latestTextRef.current;
            const synth = lastSyntheticRevealRef.current;
            const isOwnEcho = Boolean(
              synth &&
                synth.start === sel.start &&
                synth.end === sel.end &&
                nowMs - synth.atMs < 96,
            );
            if (!isOwnEcho && textMatchesCurrent && nowMs - lastTextEditAtRef.current >= 80) {
              const preDecision = evaluateCaretReveal(sel.start, sel.end);
              cancelPendingCaretReveal();
              // Staying on the exact visual line just edited (e.g. pausing >80ms while
              // navigating CJK Pinyin candidates on that line) never invokes `setSelection`;
              // moving vertically onto another visual line clears `lastEditedLineIndexRef`.
              if (
                preDecision &&
                lastEditedLineIndexRef.current !== null &&
                preDecision.caretLineIndex !== lastEditedLineIndexRef.current
              ) {
                lastEditedLineIndexRef.current = null;
              }
              const onRecentlyEditedLine =
                preDecision !== null &&
                lastEditedLineIndexRef.current !== null &&
                preDecision.caretLineIndex === lastEditedLineIndexRef.current;
              if (preDecision?.shouldReveal && !onRecentlyEditedLine) {
                const targetStart = sel.start;
                const targetEnd = sel.end;
                caretRevealTimerRef.current = setTimeout(() => {
                  caretRevealTimerRef.current = null;
                  if (
                    Platform.OS !== "ios" ||
                    !multiline ||
                    !isFocusedRef.current ||
                    selectionActiveRef.current ||
                    imeComposingRef.current ||
                    latestTextRef.current.includes("\u2006")
                  ) {
                    return;
                  }
                  if (Date.now() - lastTextEditAtRef.current < 80) return;
                  const curSel = lastSelectionRef.current;
                  if (!curSel || curSel.start !== targetStart || curSel.end !== targetEnd) return;
                  const liveDecision = evaluateCaretReveal(targetStart, targetEnd);
                  if (!liveDecision?.shouldReveal) return;
                  if (
                    lastEditedLineIndexRef.current !== null &&
                    liveDecision.caretLineIndex === lastEditedLineIndexRef.current
                  ) {
                    return;
                  }
                  lastSyntheticRevealRef.current = {
                    start: targetStart,
                    end: targetEnd,
                    atMs: Date.now(),
                  };
                  // Do NOT optimistically overwrite `scrollOffsetYRef.current` before native
                  // `onScroll` confirms scrolling: on RN 0.81.5 iOS Fabric (`RCTTextInputComponentView.mm`),
                  // `setTextAndSelection` drops commands whenever `_mostRecentEventCount != eventCount`.
                  (
                    inputRef.current as unknown as {
                      setSelection?: (start: number, end: number) => void;
                    } | null
                  )?.setSelection?.(targetStart, targetEnd);
                }, 32);
              }
            }
          }
        }
        onSelectionChangeRef.current?.(e);
      },
      [
        syncNativeCompositionFlags,
        updateSelectionActive,
        cancelPendingCaretReveal,
        multiline,
        effectiveScrollEnabled,
        evaluateCaretReveal,
      ],
    );

    const handleFocus = useCallback<NonNullable<TextInputProps["onFocus"]>>(
      (e) => {
        isFocusedRef.current = true;
        onFocusRef.current?.(e);
      },
      [],
    );

    const handleBlur = useCallback<NonNullable<TextInputProps["onBlur"]>>(
      (e) => {
        isFocusedRef.current = false;
        updateCompositionActive(false);
        lastEditedLineIndexRef.current = null;
        cancelPendingCaretReveal();
        updateSelectionActive(false);
        onBlurRef.current?.(e);
        onInteractionActivityRef.current?.();
      },
      [updateSelectionActive, updateCompositionActive, cancelPendingCaretReveal],
    );

    const handleKeyPress = useCallback<NonNullable<TextInputProps["onKeyPress"]>>(
      (e) => {
        const key = (e?.nativeEvent as { key?: unknown } | undefined)?.key;
        if (multiline && (key === "Enter" || key === "Return")) {
          e.stopPropagation?.();
        }
        onInteractionActivityRef.current?.();
        onKeyPressRef.current?.(e);
      },
      [multiline],
    );
    const handlePressIn = useCallback<NonNullable<TextInputProps["onPressIn"]>>(
      (e) => {
        onInteractionActivityRef.current?.();
        onPressInRef.current?.(e);
      },
      [],
    );
    const handlePressOut = useCallback<NonNullable<TextInputProps["onPressOut"]>>(
      (e) => {
        onInteractionActivityRef.current?.();
        onPressOutRef.current?.(e);
      },
      [],
    );

    const handleContentSizeChange = useCallback<NonNullable<TextInputProps["onContentSizeChange"]>>(
      (e) => {
        onContentSizeChangeRef.current?.(e);
        const h = e?.nativeEvent?.contentSize?.height;
        if (typeof h === "number" && Number.isFinite(h) && h > 0) {
          latestContentHeightRef.current = h;
          syncAutoGrowMetrics();
        }
      },
      [syncAutoGrowMetrics],
    );

    const handleScroll = useCallback<NonNullable<TextInputProps["onScroll"]>>(
      (e) => {
        onScrollRef.current?.(e);
        const ne = e?.nativeEvent as
          | {
              contentOffset?: { y?: number };
              contentSize?: { height?: number };
              layoutMeasurement?: { height?: number };
            }
          | undefined;
        const y = ne?.contentOffset?.y;
        if (typeof y === "number" && Number.isFinite(y)) {
          const clampedY = Math.max(0, y);
          if (Math.abs(clampedY - scrollOffsetYRef.current) > 2) {
            onInteractionActivityRef.current?.();
            lastEditedLineIndexRef.current = null;
          }
          scrollOffsetYRef.current = clampedY;
        }
        const ch = ne?.contentSize?.height;
        if (typeof ch === "number" && Number.isFinite(ch) && ch > 0) {
          latestContentHeightRef.current = ch;
        }
        const lh = ne?.layoutMeasurement?.height;
        if (typeof lh === "number" && Number.isFinite(lh) && lh > 0) {
          measuredHeightRef.current = lh;
        }
      },
      [],
    );

    const handleLayout = useCallback<NonNullable<TextInputProps["onLayout"]>>(
      (e) => {
        onLayoutRef.current?.(e);
        const h = e?.nativeEvent?.layout?.height;
        if (typeof h === "number" && Number.isFinite(h) && h > 0) {
          measuredHeightRef.current = h;
        }
        const w = e?.nativeEvent?.layout?.width;
        if (typeof w === "number" && Number.isFinite(w) && w > 0 && measuredWidthRef.current !== w) {
          measuredWidthRef.current = w;
          syncAutoGrowMetrics();
        }
      },
      [syncAutoGrowMetrics],
    );

    const handleWebCompositionStart = useCallback(
      (_event: unknown) => {
        updateCompositionActive(true);
        onInteractionActivityRef.current?.();
      },
      [updateCompositionActive],
    );
    const handleWebCompositionUpdate = useCallback(
      (_event: unknown) => {
        updateCompositionActive(true);
        onInteractionActivityRef.current?.();
      },
      [updateCompositionActive],
    );
    const handleWebCompositionEnd = useCallback(
      (_event: unknown) => {
        updateCompositionActive(false);
        onInteractionActivityRef.current?.();
      },
      [updateCompositionActive],
    );

    const isNonEditable = rest.editable === false;
    const isNonEditableRef = useRef<boolean>(isNonEditable);
    useLayoutEffect(() => {
      isNonEditableRef.current = isNonEditable;
    }, [isNonEditable]);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          if (isNonEditableRef.current) return;
          inputRef.current?.focus?.();
        },
        blur: () => {
          isFocusedRef.current = false;
          updateCompositionActive(false);
          lastEditedLineIndexRef.current = null;
          cancelPendingCaretReveal();
          inputRef.current?.blur?.();
          onInteractionEndRef.current?.();
        },
        clear: () => {
          cancelPendingCaretReveal();
          updateCompositionActive(false);
          lastEditedLineIndexRef.current = null;
          inputRef.current?.clear?.();
          latestContentHeightRef.current = null;
          scrollOffsetYRef.current = 0;
          lastSelectionRef.current = null;
          lastSyntheticRevealRef.current = null;
          latestTextRef.current = "";
          if (selectionActiveRef.current) {
            selectionActiveRef.current = false;
            onSelectionActiveChangeRef.current?.(false);
          }
          syncAutoGrowMetrics();
          if (!isFocusedRef.current) {
            onInteractionEndRef.current?.();
          }
        },
        measureInWindow: (callback) => {
          (
            inputRef.current as unknown as {
              measureInWindow?: (
                cb: (x: number, y: number, width: number, height: number) => void,
              ) => void;
            } | null
          )?.measureInWindow?.(callback);
        },
      }),
      [syncAutoGrowMetrics, cancelPendingCaretReveal, updateCompositionActive],
    );

    const isWeb = Platform.OS === "web";
    const effectiveStyle = useMemo(() => {
      if (!multiline) {
        return isWeb ? [{ userSelect: "text" as const }, style] : style;
      }
      // Never apply `overflow: "hidden"` onto `<TextInput>` itself:
      // - On web, `<textarea>` must retain native wheel/drag scrolling once capped at `maxHeight`,
      //   and explicitly assert `userSelect: "text"` so ancestor RNW/GestureHandler containers
      //   cannot block caret placement or mouse text selection.
      // - On native iOS/Android, bounds clipping and outer flex/margin layout are applied on the
      //   outer wrapper `<View>` so flex rows/margins size accurately without double margins.
      const cleanStyle = isWeb
        ? stripOverflowFromStyle(style)
        : stripKeysFromStyle(style, NATIVE_INNER_STRIP_KEYS);
      if (isWeb) {
        return webAutoGrowHeight !== null
          ? [{ userSelect: "text" as const }, cleanStyle, { height: webAutoGrowHeight }]
          : [{ userSelect: "text" as const }, cleanStyle];
      }
      return cleanStyle;
    }, [multiline, style, isWeb, webAutoGrowHeight]);

    const nativeClipStyle = useMemo(
      () => ({
        ...extractOuterLayoutStyle(style),
        overflow: "hidden" as const,
        ...(metrics?.borderRadius !== null && metrics?.borderRadius !== undefined
          ? { borderRadius: metrics.borderRadius }
          : {}),
      }),
      [style, metrics?.borderRadius],
    );

    const inputElement = (
      <TextInput
        key={resetRevision}
        ref={inputRef}
        defaultValue={defaultValueForRevision}
        onChange={isNonEditable ? undefined : handleNativeChange}
        onChangeText={isNonEditable ? undefined : handleChangeText}
        onSelectionChange={isNonEditable ? undefined : handleSelectionChange}
        onFocus={isNonEditable ? undefined : handleFocus}
        onBlur={isNonEditable ? undefined : handleBlur}
        onKeyPress={isNonEditable ? undefined : handleKeyPress}
        onPressIn={isNonEditable ? undefined : handlePressIn}
        onPressOut={isNonEditable ? undefined : handlePressOut}
        onContentSizeChange={handleContentSizeChange}
        onLayout={handleLayout}
        {...(multiline || onScrollProp ? { onScroll: handleScroll } : {})}
        multiline={multiline}
        {...(
          blurOnSubmit !== undefined
            ? { blurOnSubmit }
            : multiline
              ? { blurOnSubmit: false }
              : {}
        )}
        {...(
          submitBehavior !== undefined
            ? { submitBehavior }
            : multiline
              ? { submitBehavior: "newline" as const }
              : {}
        )}
        style={effectiveStyle}
        {...(effectiveScrollEnabled !== undefined ? { scrollEnabled: effectiveScrollEnabled } : {})}
        {...rest}
        {...(isWeb
          ? {
              onCompositionStart: handleWebCompositionStart,
              onCompositionUpdate: handleWebCompositionUpdate,
              onCompositionEnd: handleWebCompositionEnd,
            }
          : {})}
      />
    );

    // Wrap multiline inputs in an outer clipping container ONLY on native iOS/Android
    // so UITextView content can never bleed outside bounds while web <textarea> stays scrollable.
    if (multiline && !isWeb) {
      return (
        <View
          style={nativeClipStyle}
          pointerEvents={isNonEditable ? "none" : undefined}
          accessible={isNonEditable ? false : undefined}
          accessibilityElementsHidden={isNonEditable ? true : undefined}
          importantForAccessibility={isNonEditable ? "no-hide-descendants" : undefined}
          testID={typeof rest.testID === "string" ? `${rest.testID}-clip` : undefined}
        >
          {inputElement}
        </View>
      );
    }

    return inputElement;
  },
);
