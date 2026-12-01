/**
 * Pure, React Native-safe viewport layout math for floating picker sheets and
 * collapsible dropdown panels across mobile and desktop viewports.
 *
 * Guarantees that dropdown lists (New Chat model picker, Follow-Up model picker,
 * stage drawers, and header overflow menus) always fit inside the live visible
 * container regardless of outer scroll offset, list length (0..50+ items),
 * compact phone widths (320..430px), or soft keyboard height.
 */

export interface OverlaySheetMetricsInput {
  /** Measured height of the enclosing overlay container from `onLayout` (> 0 when known). */
  containerHeight: number;
  /** Fallback window height from `useWindowDimensions` / `Dimensions`. */
  windowHeight: number;
  /** True when the soft keyboard or an inline search field inside the picker is active. */
  keyboardActive: boolean;
  /** True on phone / compact viewports. */
  compact: boolean;
  /** Number of rendered option rows (0 renders one empty-state row). */
  itemCount: number;
  /** Estimated height of one option row in px. */
  rowHeight: number;
  /** Combined height of non-list chrome inside the sheet (padding, header, search, chips, gaps). */
  chromeHeight: number;
  /** Vertical breathing margin reserved inside the container (default 16 closed / 8 keyboard). */
  verticalMargin?: number;
  /** Maximum fraction of container height the sheet may occupy when container is tall. */
  maxContainerFraction?: number;
  /** Upper bound on the scrollable list height itself (default 280). */
  maxListHeightCap?: number;
  /** Minimum height reserved for the scrollable list when space allows (default 56). */
  minListHeight?: number;
}

export interface OverlaySheetMetrics {
  /** Maximum total height for the floating sheet / picker container. */
  maxSheetHeight: number;
  /** Maximum height for the inner scrollable option list. */
  maxListHeight: number;
  /** Exact height for the inner scrollable option list (hugs short lists, clamps long ones). */
  listHeight: number;
  /** Safe `maxAnimatedHeight` for `AnimatedCollapsiblePanel` (always >= `maxSheetHeight`). */
  maxAnimatedHeight: number;
  /** True when vertical space is tight enough to hide verbose non-essential helper prose. */
  compactChrome: boolean;
}

/**
 * Determines whether vertical container space is tight enough to activate
 * single-row compact sheet chrome (merged search + close row, single-row
 * horizontal thinking chips, tighter sheet padding, hidden helper prose)
 * so the scrollable model list never collapses or clips on compact phone /
 * iOS Display Zoom viewports (`320x568`, `375x667`) with the soft keyboard open.
 */
export function resolveOverlayCompactChrome(params: {
  containerHeight: number;
  windowHeight: number;
  keyboardActive: boolean;
  compact: boolean;
}): boolean {
  const safeWindowH =
    Number.isFinite(params.windowHeight) && params.windowHeight > 0 ? params.windowHeight : 760;
  const fallbackContainerH = params.keyboardActive
    ? Math.max(150, Math.round(safeWindowH * 0.36))
    : Math.max(220, Math.round(safeWindowH - (params.compact ? 245 : 140)));
  const effectiveContainerH =
    Number.isFinite(params.containerHeight) && params.containerHeight > 60
      ? Math.round(params.containerHeight)
      : fallbackContainerH;
  return effectiveContainerH < 300 || (params.keyboardActive && effectiveContainerH < 380);
}

/**
 * Computes the bottom offset for a floating overlay sheet anchored inside a
 * full-height container (`vsc-new-body-wrap` or `vsc-kav-inner`):
 * - Stays tight (`4px`) while the soft keyboard is visible or ultra-short
 *   `compactChrome` is active above the keyboard.
 * - Uses standard spacing (`8px` / `14px`) when a footer bar below the container
 *   already absorbs the bottom safe-area inset.
 * - Clears the bottom safe-area / iOS Home Indicator cleanly when the container
 *   extends all the way to the physical screen bottom (e.g. `ChatDetail`'s
 *   `vsc-kav-inner` or `NewChatComposer` when the footer bar is hidden without
 *   a soft keyboard).
 */
export function computeOverlaySheetBottomOffset(params: {
  compact: boolean;
  keyboardVisible: boolean;
  compactChrome: boolean;
  bottomSafeAreaPx: number;
  footerPresentBelow: boolean;
}): number {
  if (params.keyboardVisible || params.compactChrome) return 4;
  if (params.footerPresentBelow) return params.compact ? 8 : 14;
  const safeBottom =
    Number.isFinite(params.bottomSafeAreaPx) && params.bottomSafeAreaPx > 0
      ? Math.round(params.bottomSafeAreaPx)
      : 0;
  return Math.max(params.compact ? 8 : 12, safeBottom);
}

export function computeOverlaySheetMetrics(input: OverlaySheetMetricsInput): OverlaySheetMetrics {
  const safeWindowH =
    Number.isFinite(input.windowHeight) && input.windowHeight > 0 ? input.windowHeight : 760;
  const fallbackContainerH = input.keyboardActive
    ? Math.max(150, Math.round(safeWindowH * 0.36))
    : Math.max(220, Math.round(safeWindowH - (input.compact ? 245 : 140)));
  const effectiveContainerH =
    Number.isFinite(input.containerHeight) && input.containerHeight > 60
      ? Math.round(input.containerHeight)
      : fallbackContainerH;

  const compactChrome = resolveOverlayCompactChrome({
    containerHeight: input.containerHeight,
    windowHeight: safeWindowH,
    keyboardActive: input.keyboardActive,
    compact: input.compact,
  });

  const requestedMargin =
    input.verticalMargin ?? (compactChrome || input.keyboardActive ? 8 : 16);
  const safeMargin = Math.max(
    0,
    Math.min(requestedMargin, Math.max(0, effectiveContainerH - 48)),
  );
  // Never exceed `effectiveContainerH - safeMargin` even on ultra-short containers
  // so the floating sheet never overflows its clipping parent at the top.
  const maxByContainer = Math.max(48, effectiveContainerH - safeMargin);
  const fraction =
    input.maxContainerFraction ??
    (compactChrome || input.keyboardActive ? 0.96 : effectiveContainerH < 460 ? 0.88 : 0.78);
  const fractionalCap = Math.floor(effectiveContainerH * fraction);
  // On short/keyboard viewports, never artificially shrink below 240px if the container has room.
  const maxSheetHeight = Math.min(maxByContainer, Math.max(240, fractionalCap));

  const safeChrome = Math.max(0, Math.round(input.chromeHeight));
  const listCap = Math.max(44, Math.round(input.maxListHeightCap ?? 280));
  // Clamp honestly to the actual vertical space remaining inside `maxSheetHeight`
  // so `safeChrome + listHeight <= maxSheetHeight` always holds and Flexbox never
  // crushes or clips the inner ScrollView.
  const rawAvailableList = Math.max(0, maxSheetHeight - safeChrome);
  const maxListHeight = Math.min(listCap, rawAvailableList);

  const safeCount = Math.max(1, Math.floor(Number.isFinite(input.itemCount) ? input.itemCount : 0));
  const safeRowH = Math.max(44, Math.round(input.rowHeight));
  const desiredListHeight = safeCount * safeRowH + 8;
  const listHeight = Math.min(desiredListHeight, maxListHeight);
  const settledSheetEstimate = Math.min(maxSheetHeight, safeChrome + listHeight);
  const maxAnimatedHeight = Math.max(maxSheetHeight + 24, settledSheetEstimate + 24);

  return {
    maxSheetHeight,
    maxListHeight,
    listHeight,
    maxAnimatedHeight,
    compactChrome,
  };
}

/**
 * Estimates thinking-chip rows height inside `ChatDetail`'s follow-up model picker
 * so the inner `ScrollView` never overflows `modelPickerBox` (`overflow: "hidden"`).
 * When `singleRow` is true (compact keyboard mode), chips render in a horizontal
 * single-row `ScrollView` (`44px` tall).
 */
export function computeThinkingChipsEstimatedHeight(params: {
  thinkingLevelsCount: number;
  viewportWidth: number;
  compact: boolean;
  singleRow?: boolean;
}): number {
  if (params.thinkingLevelsCount <= 0) return 0;
  if (params.singleRow) return 44;
  // "默认档" + each advertised level chip (~68px average per chip + 6px gap, minHeight 44px)
  const totalChips = params.thinkingLevelsCount + 1;
  const innerWidth = Math.max(220, Math.round((params.viewportWidth || 390) - (params.compact ? 44 : 60)));
  const chipsPerRow = Math.max(2, Math.floor((innerWidth + 6) / 74));
  const rows = Math.max(1, Math.ceil(totalChips / chipsPerRow));
  return rows * 44 + Math.max(0, rows - 1) * 6;
}

/**
 * Estimates non-list chrome height for `NewChatComposer`'s model picker sheet
 * (including top/bottom sheet borders so Flexbox never shrinks the inner list).
 */
export function computeNewChatPickerChromeHeight(params: {
  showThinkingNote: boolean;
  compact: boolean;
  compactChrome?: boolean;
  viewportWidth?: number;
}): number {
  const borderV = 2;
  if (params.compactChrome) {
    // Compact single-row [search + close] bar, 6px vertical padding, 6px gap, no verbose note
    const paddingV = 12;
    const searchCloseRowH = 44;
    const gaps = 6;
    return borderV + paddingV + searchCloseRowH + gaps;
  }
  const paddingV = params.compact ? 20 : 24;
  const headerH = 44;
  const searchH = 44;
  const width =
    typeof params.viewportWidth === "number" && Number.isFinite(params.viewportWidth) && params.viewportWidth > 0
      ? params.viewportWidth
      : 390;
  // On narrow screens (< 360px), the Chinese unavailable-thinking prose wraps to 3 lines (~54px).
  const noteH = params.showThinkingNote ? (width < 360 ? 54 : 38) : 0;
  const gaps = params.showThinkingNote ? 24 : 16;
  return borderV + paddingV + headerH + searchH + noteH + gaps;
}

/**
 * Estimates non-list chrome height for `ChatDetail`'s follow-up model picker sheet
 * (including top/bottom sheet borders so Flexbox never shrinks the inner list).
 */
export function computeFollowUpPickerChromeHeight(params: {
  thinkingLevelsCount: number;
  showThinkingUnavailableNote: boolean;
  viewportWidth: number;
  compact: boolean;
  compactChrome?: boolean;
  hideThinkingChips?: boolean;
}): number {
  const borderV = 2;
  if (params.compactChrome) {
    const paddingV = 12;
    const searchCloseRowH = 44;
    const chipsH =
      params.hideThinkingChips || params.thinkingLevelsCount <= 0
        ? 0
        : computeThinkingChipsEstimatedHeight({
            thinkingLevelsCount: params.thinkingLevelsCount,
            viewportWidth: params.viewportWidth,
            compact: params.compact,
            singleRow: true,
          });
    const gaps = chipsH > 0 ? 10 : 5;
    return borderV + paddingV + searchCloseRowH + chipsH + gaps;
  }
  const paddingV = 20;
  const headerH = 44;
  const searchH = 44;
  const chipsH = computeThinkingChipsEstimatedHeight({
    thinkingLevelsCount: params.thinkingLevelsCount,
    viewportWidth: params.viewportWidth,
    compact: params.compact,
    singleRow: false,
  });
  const noteH = chipsH === 0 && params.showThinkingUnavailableNote ? 38 : 0;
  const extraBlock = chipsH > 0 ? chipsH : noteH;
  const gaps = extraBlock > 0 ? 24 : 16;
  return borderV + paddingV + headerH + searchH + extraBlock + gaps;
}

/**
 * Computes a safe bounded maxHeight for top-docked drawers/menus (`stagesDrawer`,
 * `toolbarMoreMenu`) so they stay scrollable and never cover the entire screen
 * when the keyboard is open or viewport height is compact.
 */
export function computeTopDrawerMaxHeight(params: {
  containerHeight: number;
  windowHeight: number;
  keyboardActive: boolean;
  capPx: number;
}): number {
  const safeWindowH =
    Number.isFinite(params.windowHeight) && params.windowHeight > 0 ? params.windowHeight : 760;
  const availH =
    Number.isFinite(params.containerHeight) && params.containerHeight > 60
      ? Math.round(params.containerHeight)
      : params.keyboardActive
        ? Math.max(160, Math.round(safeWindowH * 0.4))
        : Math.max(280, Math.round(safeWindowH - 140));
  const fraction = params.keyboardActive ? 0.62 : 0.52;
  return Math.max(96, Math.min(params.capPx, Math.floor(availH * fraction)));
}
