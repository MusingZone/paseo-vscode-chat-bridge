import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { TextInput, type TextInputProps, type TextInput as NativeTextInput } from "react-native";

export interface ImeSafeTextInputHandle {
  focus(): void;
  blur(): void;
  clear(): void;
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
}

function extractNumericMaxHeight(style: unknown): number | null {
  if (!style) return null;
  if (Array.isArray(style)) {
    let found: number | null = null;
    for (const item of style) {
      const nested = extractNumericMaxHeight(item);
      if (nested !== null) found = nested;
    }
    return found;
  }
  if (typeof style === "object" && "maxHeight" in style) {
    const val = (style as { maxHeight?: unknown }).maxHeight;
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return val;
    }
  }
  return null;
}

function estimateInitialOverflow(text: string, maxHeight: number): boolean {
  if (!text) return false;
  const usableHeight = Math.max(24, maxHeight - 20);
  const maxVisibleLines = Math.max(3, Math.floor(usableHeight / 20));
  const lineCount = text.split("\n").length;
  if (lineCount >= maxVisibleLines) return true;
  return text.length > Math.floor(usableHeight * 1.35);
}

/**
 * Uncontrolled TextInput wrapper safe for iOS CJK IME composition and iOS
 * text-selection dragging.
 *
 * React Native controlled `TextInput` (`value={state}`) re-applies `text` to
 * UIKit on every keystroke, clearing iOS `markedTextRange` so Pinyin keyboards
 * emit raw Latin letters instead of Chinese candidates. Keeping the native
 * input uncontrolled (`defaultValue` + `onChangeText`, remounted only when
 * `resetRevision` changes) avoids fighting UIKit during composition while
 * still supporting reliable programmatic reset/hydration on Paper and Fabric.
 *
 * For multiline inputs with a numeric `maxHeight`, RN 0.81's `RCTUITextView`
 * defaults `scrollEnabled = YES` even when the text fits inside `maxHeight`,
 * letting UIKit's selection-handle edge auto-scroll shift text upward during
 * downward selection drags. Keeping `scrollEnabled = false` until content
 * actually overflows `maxHeight` — and never mutating `scrollEnabled` while a
 * text selection is active — keeps selection stable without breaking scrolling
 * for long messages.
 */
export const ImeSafeTextInput = forwardRef<ImeSafeTextInputHandle, ImeSafeTextInputProps>(
  function ImeSafeTextInput(
    {
      initialValue = "",
      resetRevision = 0,
      onChangeText,
      onSelectionActiveChange,
      onSelectionChange,
      onContentSizeChange,
      onBlur,
      multiline,
      scrollEnabled: scrollEnabledProp,
      style,
      ...rest
    },
    ref,
  ) {
    const inputRef = useRef<NativeTextInput>(null);
    // Capture `initialValue` purely when `resetRevision` changes (never during typing)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const defaultValueForRevision = useMemo(() => initialValue, [resetRevision]);
    const initialValueRef = useRef(initialValue);
    initialValueRef.current = initialValue;

    const maxHeight = multiline ? extractNumericMaxHeight(style) : null;
    const maxHeightRef = useRef<number | null>(maxHeight);
    maxHeightRef.current = maxHeight;
    const scrollEnabledPropRef = useRef(scrollEnabledProp);
    scrollEnabledPropRef.current = scrollEnabledProp;

    const selectionActiveRef = useRef(false);
    const latestContentHeightRef = useRef<number | null>(null);
    const latestTextRef = useRef<string>(initialValue);
    const onSelectionActiveChangeRef = useRef(onSelectionActiveChange);
    onSelectionActiveChangeRef.current = onSelectionActiveChange;

    const [contentOverflows, setContentOverflows] = useState<boolean>(() =>
      maxHeight !== null ? estimateInitialOverflow(initialValue, maxHeight) : true,
    );

    const syncOverflowFromLatest = useCallback(() => {
      const targetMaxH = maxHeightRef.current;
      if (targetMaxH === null || scrollEnabledPropRef.current !== undefined) return;
      const h = latestContentHeightRef.current;
      if (h !== null && Number.isFinite(h)) {
        setContentOverflows((prev) => (prev ? h >= targetMaxH - 18 : h > targetMaxH - 4));
        return;
      }
      setContentOverflows(estimateInitialOverflow(latestTextRef.current, targetMaxH));
    }, []);

    const updateSelectionActive = useCallback(
      (next: boolean) => {
        const wasActive = selectionActiveRef.current;
        if (wasActive === next) return;
        selectionActiveRef.current = next;
        onSelectionActiveChangeRef.current?.(next);
        // When selection collapses or blurs (e.g. after pasting long text over a
        // selected range on iOS Fabric where onContentSizeChange arrives BEFORE
        // onSelectionChange and Yoga height stays clamped at maxHeight), flush the
        // cached overflow state immediately so scrollEnabled never sticks at false.
        if (wasActive && !next) {
          syncOverflowFromLatest();
        }
      },
      [syncOverflowFromLatest],
    );

    useEffect(() => {
      return () => {
        if (selectionActiveRef.current) {
          selectionActiveRef.current = false;
          onSelectionActiveChangeRef.current?.(false);
        }
      };
    }, []);

    useEffect(() => {
      // When `resetRevision` changes, the inner `<TextInput key={resetRevision}>`
      // remounts without firing `onBlur` or `onSelectionChange` on real RN 0.81
      // Fabric. Always release active selection state BEFORE recomputing overflow
      // so enclosing ScrollViews, streaming snapshots, and scrollEnabled never lock.
      if (selectionActiveRef.current) {
        selectionActiveRef.current = false;
        onSelectionActiveChangeRef.current?.(false);
      }
      latestContentHeightRef.current = null;
      latestTextRef.current = initialValueRef.current;
      if (maxHeight === null) {
        setContentOverflows(true);
        return;
      }
      setContentOverflows(estimateInitialOverflow(initialValueRef.current, maxHeight));
    }, [resetRevision, maxHeight]);

    const handleChangeText = useCallback(
      (text: string) => {
        latestTextRef.current = text;
        if (text.length === 0) {
          latestContentHeightRef.current = null;
        }
        onChangeText?.(text);
        const targetMaxH = maxHeightRef.current;
        if (targetMaxH === null || scrollEnabledPropRef.current !== undefined) return;
        // Pure selection-handle dragging never emits onChangeText; content changes
        // (typing, deleting, pasting over selection) can immediately enable scroll
        // if text now overflows maxHeight so the cursor stays reachable even if no
        // follow-up onSelectionChange or onContentSizeChange fires.
        if (selectionActiveRef.current) {
          const h = latestContentHeightRef.current;
          if (
            (h !== null && Number.isFinite(h) && h > targetMaxH - 4) ||
            estimateInitialOverflow(text, targetMaxH)
          ) {
            setContentOverflows(true);
          }
          return;
        }
        if (text.length === 0) {
          setContentOverflows(false);
          return;
        }
        if (latestContentHeightRef.current === null && estimateInitialOverflow(text, targetMaxH)) {
          setContentOverflows(true);
        }
      },
      [onChangeText],
    );

    const handleSelectionChange = useCallback<NonNullable<TextInputProps["onSelectionChange"]>>(
      (e) => {
        const sel = e?.nativeEvent?.selection;
        if (sel && typeof sel.start === "number" && typeof sel.end === "number") {
          updateSelectionActive(sel.start !== sel.end);
        }
        onSelectionChange?.(e);
      },
      [onSelectionChange, updateSelectionActive],
    );

    const handleBlur = useCallback<NonNullable<TextInputProps["onBlur"]>>(
      (e) => {
        updateSelectionActive(false);
        onBlur?.(e);
      },
      [onBlur, updateSelectionActive],
    );

    const handleContentSizeChange = useCallback<NonNullable<TextInputProps["onContentSizeChange"]>>(
      (e) => {
        onContentSizeChange?.(e);
        const h = e?.nativeEvent?.contentSize?.height;
        if (typeof h === "number" && Number.isFinite(h)) {
          latestContentHeightRef.current = h;
        }
        if (maxHeightRef.current === null || scrollEnabledPropRef.current !== undefined) return;
        // Never flip scrollEnabled or trigger React setState during active selection drag;
        // latestContentHeightRef retains the height and flushes when selection ends/blurs.
        if (selectionActiveRef.current) return;
        syncOverflowFromLatest();
      },
      [onContentSizeChange, syncOverflowFromLatest],
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => inputRef.current?.focus?.(),
        blur: () => inputRef.current?.blur?.(),
        clear: () => {
          inputRef.current?.clear?.();
          latestContentHeightRef.current = null;
          latestTextRef.current = "";
          if (selectionActiveRef.current) {
            selectionActiveRef.current = false;
            onSelectionActiveChangeRef.current?.(false);
          }
          if (maxHeightRef.current !== null && scrollEnabledPropRef.current === undefined) {
            setContentOverflows(false);
          }
        },
      }),
      [],
    );

    const effectiveScrollEnabled =
      scrollEnabledProp !== undefined
        ? scrollEnabledProp
        : multiline && maxHeight !== null
          ? contentOverflows
          : undefined;

    return (
      <TextInput
        key={resetRevision}
        ref={inputRef}
        defaultValue={defaultValueForRevision}
        onChangeText={handleChangeText}
        onSelectionChange={handleSelectionChange}
        onBlur={handleBlur}
        onContentSizeChange={handleContentSizeChange}
        multiline={multiline}
        style={style}
        {...(effectiveScrollEnabled !== undefined ? { scrollEnabled: effectiveScrollEnabled } : {})}
        {...rest}
      />
    );
  },
);
