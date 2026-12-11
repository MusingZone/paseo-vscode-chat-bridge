import type { NativeSyntheticEvent, TextInputSelectionChangeEventData, TextStyle } from "react-native";
import { Dimensions, Platform, Text, TextInput, type StyleProp } from "react-native";
import {
  Children,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

export interface SelectableOutputTextProps {
  text: string;
  style?: StyleProp<TextStyle>;
  testID?: string;
  accessibilityLabel?: string;
  numberOfLines?: number;
  selectionColor?: string;
  /** Lines never wrap (e.g. inside a horizontal ScrollView); height follows explicit newlines only. */
  noWrap?: boolean;
  /** Stable, completed output may shrink an overestimated frame from an actual native measurement. */
  allowNativeHeightFit?: boolean;
  children?: ReactNode;
  onSelectionActiveChange?: (active: boolean) => void;
}

const OutputTextLayoutFreezeContext = createContext(false);

export function OutputTextLayoutBoundary({
  frozen,
  children,
}: {
  frozen: boolean;
  children: ReactNode;
}) {
  return (
    <OutputTextLayoutFreezeContext.Provider value={frozen}>
      {children}
    </OutputTextLayoutFreezeContext.Provider>
  );
}

interface OutputTextScrollEndEvent {
  nativeEvent?: {
    velocity?: {
      x?: number;
      y?: number;
    };
  };
}

/** Keeps read-only text geometry frozen for one complete drag and momentum cycle. */
export function useOutputTextScrollFreeze(graceMs = 160) {
  const [active, setActive] = useState(false);
  const handoffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearHandoffTimer = useCallback(() => {
    if (handoffTimerRef.current !== null) {
      clearTimeout(handoffTimerRef.current);
      handoffTimerRef.current = null;
    }
  }, []);
  const beginDrag = useCallback(() => {
    clearHandoffTimer();
    setActive(true);
  }, [clearHandoffTimer]);
  const endDrag = useCallback(
    (event?: OutputTextScrollEndEvent) => {
      clearHandoffTimer();
      const velocity = event?.nativeEvent?.velocity;
      const magnitude = Math.max(
        Math.abs(velocity?.x ?? 0),
        Math.abs(velocity?.y ?? 0),
      );
      if (magnitude > 0.05) {
        handoffTimerRef.current = setTimeout(() => {
          handoffTimerRef.current = null;
          setActive(false);
        }, graceMs);
        return;
      }
      setActive(false);
    },
    [clearHandoffTimer, graceMs],
  );
  const beginMomentum = useCallback(() => {
    clearHandoffTimer();
    setActive(true);
  }, [clearHandoffTimer]);
  const endMomentum = useCallback(() => {
    clearHandoffTimer();
    setActive(false);
  }, [clearHandoffTimer]);
  useEffect(
    () => () => {
      clearHandoffTimer();
    },
    [clearHandoffTimer],
  );
  const reset = useCallback(() => {
    clearHandoffTimer();
    setActive(false);
  }, [clearHandoffTimer]);

  return {
    active,
    onScrollBeginDrag: beginDrag,
    onScrollEndDrag: endDrag,
    onMomentumScrollBegin: beginMomentum,
    onMomentumScrollEnd: endMomentum,
    reset,
  };
}

function resolveTextMetrics(style: StyleProp<TextStyle>): { fontSize: number; lineHeight: number } {
  const flatten = (value: unknown): TextStyle => {
    if (Array.isArray(value)) {
      return value.reduce<TextStyle>(
        (acc, item) => Object.assign(acc, item ? flatten(item) : {}),
        {},
      );
    }
    return value && typeof value === "object" ? (value as TextStyle) : {};
  };
  const flat = flatten(style);
  const fontSize = typeof flat.fontSize === "number" && flat.fontSize > 0 ? flat.fontSize : 14;
  const lineHeight =
    typeof flat.lineHeight === "number" && flat.lineHeight > 0
      ? flat.lineHeight
      : Math.ceil(fontSize * 1.45);
  return { fontSize, lineHeight };
}

function countExplicitLines(text: string): number {
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function estimateWrappedLineCount(
  text: string,
  availableWidth: number,
  fontSize: number,
): number {
  const safeWidth = Math.max(120, availableWidth);
  let lines = 1;
  let usedWidth = 0;
  for (const char of text) {
    if (char === "\n") {
      lines += 1;
      usedWidth = 0;
      continue;
    }
    const codePoint = char.codePointAt(0) ?? 0;
    const charWidth =
      char === "\t"
        ? fontSize * 2.4
        : codePoint >= 0x2e80
          ? fontSize * 1.05
          : char === " "
            ? fontSize * 0.38
            : fontSize * 0.62;
    if (usedWidth > 0 && usedWidth + charWidth > safeWidth) {
      lines += 1;
      usedWidth = charWidth;
    } else {
      usedWidth += charWidth;
    }
  }
  return Math.max(1, lines);
}

interface SelectableChildProps {
  accessibilityRole?: string;
  children?: ReactNode;
  onLongPress?: unknown;
  onPress?: unknown;
}

function hasInteractiveChildren(node: ReactNode): boolean {
  return Children.toArray(node).some((child) => {
    if (!isValidElement<SelectableChildProps>(child)) return false;
    const role = child.props.accessibilityRole;
    if (
      typeof child.props.onPress === "function" ||
      typeof child.props.onLongPress === "function" ||
      role === "button" ||
      role === "link"
    ) {
      return true;
    }
    return hasInteractiveChildren(child.props.children);
  });
}

/**
 * Range selection for read-only output on iOS.
 *
 * React Native's iOS `Text selectable` installs a long-press copy menu whose
 * native `copy:` action copies the whole attributed paragraph; it does not
 * expose selection handles. A read-only TextInput uses UITextView selection
 * instead, preserving range/caret drag selection without showing a keyboard.
 * Rich lines with interactive descendants must remain `Text`: TextInput only
 * accepts a flat value and would silently discard nested links and their taps.
 */
export const SelectableOutputText = memo(function SelectableOutputText({
  text,
  style,
  testID,
  accessibilityLabel,
  numberOfLines,
  selectionColor,
  noWrap = false,
  allowNativeHeightFit = false,
  onSelectionActiveChange,
  children,
}: SelectableOutputTextProps) {
  const { fontSize, lineHeight } = useMemo(() => resolveTextMetrics(style), [style]);
  const fallbackWidth = Math.max(120, Dimensions.get("window").width - 48);
  const [measuredWidth, setMeasuredWidth] = useState(fallbackWidth);
  const multiline = numberOfLines !== 1;
  const widthAffectsEstimate = multiline && !noWrap;
  const estimatedLines = Math.min(
    Math.max(1, numberOfLines ?? Number.POSITIVE_INFINITY),
    noWrap
      ? countExplicitLines(text)
      : estimateWrappedLineCount(text, measuredWidth, fontSize),
  );
  const estimatedHeight = Math.ceil(
    lineHeight * Math.max(1, estimatedLines),
  );
  const layoutFrozen = useContext(OutputTextLayoutFreezeContext);
  const pendingMeasuredWidthRef = useRef<number | null>(null);
  const pendingNativeTextHeightRef = useRef<{
    text: string;
    width: number;
    value: number;
  } | null>(null);
  const metricsFrameRef = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);
  const [nativeTextHeight, setNativeTextHeight] = useState<{
    text: string;
    width: number;
    value: number;
  } | null>(null);
  const latestWidthRef = useRef(measuredWidth);
  const latestTextRef = useRef(text);
  const latestLayoutFrozenRef = useRef(layoutFrozen);
  useLayoutEffect(() => {
    latestTextRef.current = text;
    latestWidthRef.current = measuredWidth;
    latestLayoutFrozenRef.current = layoutFrozen;
  }, [text, measuredWidth, layoutFrozen]);
  const contentHeight =
    allowNativeHeightFit &&
    nativeTextHeight &&
    nativeTextHeight.text === text &&
    Math.abs(nativeTextHeight.width - measuredWidth) < 1
      ? Math.max(
          lineHeight * countExplicitLines(text),
          Math.min(estimatedHeight, nativeTextHeight.value),
        )
      : estimatedHeight;
  const selectionActiveRef = useRef(false);
  const preserveInteractiveChildren =
    Platform.OS === "ios" && children !== undefined && hasInteractiveChildren(children);

  const flushPendingMetrics = useCallback(() => {
    metricsFrameRef.current = null;
    if (latestLayoutFrozenRef.current) return;
    const pendingWidth = pendingMeasuredWidthRef.current;
    pendingMeasuredWidthRef.current = null;
    if (pendingWidth !== null) {
      setMeasuredWidth((previous) =>
        Math.abs(previous - pendingWidth) < 1 ? previous : pendingWidth,
      );
    }
    const pendingHeight = pendingNativeTextHeightRef.current;
    if (pendingHeight) {
      pendingNativeTextHeightRef.current = null;
      if (
        pendingHeight.text === latestTextRef.current &&
        Math.abs(pendingHeight.width - latestWidthRef.current) < 1
      ) {
        setNativeTextHeight((previous) => {
          if (
            previous?.text === pendingHeight.text &&
            Math.abs(previous.width - pendingHeight.width) < 1 &&
            previous.value === pendingHeight.value
          ) {
            return previous;
          }
          return pendingHeight;
        });
      }
    }
  }, []);

  const scheduleMetricsFrame = useCallback(() => {
    if (metricsFrameRef.current !== null) return;
    if (typeof requestAnimationFrame !== "function") {
      flushPendingMetrics();
      return;
    }
    metricsFrameRef.current = requestAnimationFrame(flushPendingMetrics);
  }, [flushPendingMetrics]);

  useEffect(
    () => () => {
      if (
        metricsFrameRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(metricsFrameRef.current);
      }
      metricsFrameRef.current = null;
      pendingMeasuredWidthRef.current = null;
      pendingNativeTextHeightRef.current = null;
    },
    [],
  );

  useLayoutEffect(() => {
    latestLayoutFrozenRef.current = layoutFrozen;
    if (layoutFrozen) {
      if (
        metricsFrameRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(metricsFrameRef.current);
        metricsFrameRef.current = null;
      }
      return;
    }
    if (pendingMeasuredWidthRef.current !== null) {
      scheduleMetricsFrame();
    }
    if (pendingNativeTextHeightRef.current !== null) {
      scheduleMetricsFrame();
    }
  }, [layoutFrozen, scheduleMetricsFrame]);

  useEffect(
    () => () => {
      if (selectionActiveRef.current) {
        selectionActiveRef.current = false;
        onSelectionActiveChange?.(false);
      }
    },
    [onSelectionActiveChange],
  );

  useEffect(() => {
    if (!preserveInteractiveChildren || !selectionActiveRef.current) return;
    selectionActiveRef.current = false;
    onSelectionActiveChange?.(false);
  }, [preserveInteractiveChildren, onSelectionActiveChange]);

  if (Platform.OS !== "ios") {
    return (
      <Text
        selectable
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        numberOfLines={numberOfLines}
        selectionColor={selectionColor}
        style={[style, { userSelect: "text" as const }]}
      >
        {children ?? text}
      </Text>
    );
  }

  if (preserveInteractiveChildren) {
    return (
      <Text
        selectable
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        numberOfLines={numberOfLines}
        style={[style, { userSelect: "text" as const }]}
      >
        {children ?? text}
      </Text>
    );
  }

  const reportSelection = (
    event: NativeSyntheticEvent<TextInputSelectionChangeEventData>,
  ) => {
    const { start, end } = event.nativeEvent.selection;
    const active = Number.isFinite(start) && Number.isFinite(end) && start !== end;
    if (selectionActiveRef.current === active) return;
    selectionActiveRef.current = active;
    onSelectionActiveChange?.(active);
  };

  const clearSelection = () => {
    if (!selectionActiveRef.current) return;
    selectionActiveRef.current = false;
    onSelectionActiveChange?.(false);
  };

  const nativeTextInput = (
    <TextInput
      accessibilityLabel={accessibilityLabel}
      testID={testID}
      value={text}
      readOnly
      editable={false}
      multiline={multiline}
      numberOfLines={numberOfLines}
      scrollEnabled={false}
      caretHidden
      showSoftInputOnFocus={false}
      selectTextOnFocus={false}
      contextMenuHidden={false}
      autoCorrect={false}
      spellCheck={false}
      selectionColor={selectionColor}
      onLayout={
        widthAffectsEstimate
          ? (event) => {
              const width = event.nativeEvent.layout.width;
              if (!Number.isFinite(width) || width <= 0) return;
              pendingMeasuredWidthRef.current = width;
              latestWidthRef.current = width;
              if (latestLayoutFrozenRef.current) return;
              scheduleMetricsFrame();
            }
          : undefined
      }
      onSelectionChange={reportSelection}
      // Idle text must yield UIKit pan ownership; only an active range owns the responder.
      onResponderTerminationRequest={() => !selectionActiveRef.current}
      onBlur={clearSelection}
      style={[
        style,
        {
          padding: 0,
          paddingHorizontal: 0,
          paddingVertical: 0,
          margin: 0,
          borderWidth: 0,
          borderColor: "transparent",
          backgroundColor: "transparent",
          textAlignVertical: "top",
          minHeight: lineHeight,
          height: Math.max(lineHeight, contentHeight),
          fontSize,
          userSelect: "text",
        },
      ]}
    />
  );

  if (!allowNativeHeightFit || !widthAffectsEstimate) {
    return nativeTextInput;
  }

  const flatStyle = Array.isArray(style)
    ? style.reduce<TextStyle>(
        (acc, item) =>
          item && typeof item === "object"
            ? Object.assign(acc, item)
            : acc,
        {},
      )
    : style && typeof style === "object"
      ? (style as TextStyle)
      : {};
  return (
    <>
      <Text
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        testID={testID ? `${testID}-native-measure` : undefined}
        onLayout={(event) => {
          const height = Math.ceil(event.nativeEvent.layout.height);
          if (!Number.isFinite(height) || height <= 0) return;
          pendingNativeTextHeightRef.current = {
            text,
            width: latestWidthRef.current,
            value: height,
          };
          if (!latestLayoutFrozenRef.current) scheduleMetricsFrame();
        }}
        style={[
          {
            position: "absolute",
            opacity: 0,
            width: measuredWidth,
            color: flatStyle.color,
            padding: 0,
            margin: 0,
          },
          {
            fontFamily: flatStyle.fontFamily,
            fontSize,
            lineHeight,
            fontWeight: flatStyle.fontWeight,
            fontStyle: flatStyle.fontStyle,
            letterSpacing: flatStyle.letterSpacing,
            textAlign: flatStyle.textAlign,
            textTransform: flatStyle.textTransform,
          },
        ]}
      >
        {text}
      </Text>
      {nativeTextInput}
    </>
  );
});
