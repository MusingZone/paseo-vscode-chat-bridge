import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginScreenProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, copyText } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  chatWatchSub,
  getAgyRunProgressRpc,
  getChatDraftRpc,
  getChatToolDetailsRpc,
  getComposeOptionsRpc,
  getSessionDetailRpc,
  getUiStateRpc,
  listPcFilesRpc,
  releaseActiveClientRpc,
  renameSessionRpc,
  removePendingMessageRpc,
  saveChatDraftRpc,
  saveUiStateRpc,
  sendFollowUpRpc,
  setSessionArchivedRpc,
  setSessionPinnedRpc,
  setSessionReadRpc,
  stopChatRpc,
  type AgyRunProgress,
  type ChatDraft,
  type ChatPreview,
  type ChatSummary,
  type ChatWatchEvent,
  type InputNeededItem,
  type LandscapeKeyboardMode,
  type MessageAttachment,
  type MobileDensity,
  type ModelOption,
  type PcFileItem,
  type PendingMessage,
  type PendingMessageOrigin,
  type PreservedChatDraftSnapshot,
  type PreservedQueueEdit,
  type QuestionDraftState,
  type ReadingPosition,
  type SendReceipt,
  type SessionDetail,
  type SessionHealth,
  type SessionUsage,
  type ToolCall,
  type Turn,
  type TurnUsage,
} from "../shared/contracts";
import { applyChatWindowDelta } from "../shared/chat-window";
import {
  DEFAULT_BOUNDED_MAP_MAX,
  countGraphemes,
  deriveSubmissionIds,
  formatClockHm,
  formatCredits,
  formatDurationZh,
  formatModelAndThinkingDisplay,
  formatRelativeTimeZh,
  formatSessionUsageLine,
  formatTurnRuntimeStatus,
  formatTurnThinkingDetail,
  formatTurnIdentityWithThinking,
  formatTurnUsageLine,
  formatModelIdentityForDisplay,
  getTurnDisplayParts,
  hasMoreGraphemesThan,
  hashPendingMessageText,
  isPolicyBlockedModelId,
  isUncertainFollowUpSendError,
  partitionSessionChats,
  resolveCopilotTurnPromotion,
  resolveTurnModelMismatch,
  resolveTurnThinkingMismatch,
  setBoundedMapEntry,
  shortIdFromUri,
  sliceGraphemes,
  statusDisplayLabel,
  summarizeToolCallsZh,
  toolStatusDisplay,
  truncateGraphemes,
  type TurnRuntimeKind,
} from "../shared/formatters";
import {
  extractPromptFileLinks,
  fileBasenameCrossPlatform,
  formatLineRangeBadge,
  inferToolCallFileTarget,
  parseFileLinkTarget,
  parsePromptFileLinkSegments,
  type ParsedFileLinkRef,
} from "../shared/file-links";
import {
  areChatDraftContentsEquivalent,
  bumpChatPreservedEditEpoch,
  bumpChatPromptDraftEpoch,
  cancelDebouncedChatDraftSave,
  classifyDraftLoadError,
  cloneInputDrafts,
  createChatDraftSnapshot,
  DRAFT_LOAD_AUTO_RETRY_DELAYS_MS,
  enqueueSerializedChatDraftSave,
  flushDebouncedChatDraftSave,
  formatDraftLoadErrorMessage,
  getAcceptedSendClearFences,
  getChatDraftClearSeq,
  getChatInputDraftClearSeqs,
  getChatPreservedEditEpoch,
  getChatPreservedEditEpochs,
  getChatPromptDraftEpoch,
  getLatestUnsettledAcceptedSendClear,
  getMemoryChatDraft,
  getMemoryDraftSaveWarning,
  getServerAckDraftVersion,
  getTrackedSubmission,
  getTrackedSubmissionsForSession,
  getUncertainSubmissionsByTargetForSession,
  hasPendingOrInFlightChatDraftSave,
  isChatDraftNonEmpty,
  isDraftThinkingExplicit,
  isDraftUnchangedSinceSubmit,
  mergeConflictingChatDraftsLosslessly,
  nextUniqueSnapshotId,
  notifyChatDraftExternalClear,
  reconcileDiskDraftAgainstAcceptedSendClears,
  recordChatDraftClearSeq,
  recordChatInputDraftClearSeq,
  recordServerAckDraftVersion,
  recordTrackedSubmission,
  removeTrackedSubmission,
  scheduleDebouncedChatDraftSave,
  setMemoryChatDraft,
  setMemoryDraftSaveWarning,
  settleAcceptedSendClearsUpToClearSeq,
  shouldClearStaleDraftSaveWarningOnAuthoritativeGet,
  shouldDropStaleDraftGet,
  subscribeChatDraftExternalClear,
  subscribeChatDraftSaveSettled,
  subscribeMemoryDraftSaveWarning,
  subscribeTrackedSubmissions,
  updateTrackedSubmission,
  type AcceptedSendClearInput,
  type ChatDraftSaveWarning,
  type ClassifiedDraftLoadError,
  type DraftSaveRpcOutcome,
  type TrackedFollowUpSubmission,
} from "./chat-draft-store";
import { AgyTaskPanel } from "./agy-task-panel";
import {
  doesClientFailureKeyMatch,
  emitClientListSync,
  subscribeClientListSync,
  syncCachedListSnapshotFromPrimaryDetail,
  type ClientListSyncEvent,
  type ClientLocalAckOverride,
  type ClientLocalReadOverride,
} from "./chat-list-sync";
import { useBridgeTranslation } from "./i18n";
import {
  rememberedModelThinking,
  requiresLowRiskActionConfirmation,
  resolveFollowUpModelAndThinking,
} from "./composer-model-policy";
import { advertisedFusionStatus, advertisedRoutingTierLabel, buildModelPickerGroups, modelThinkingLabel } from "./model-picker";
import { DEFAULT_MOBILE_DENSITY } from "./mobile-density";
import {
  DEFAULT_LANDSCAPE_KEYBOARD_MODE,
  resolveLandscapeFollowUpMode,
  resolveLandscapeKeyboardBottomPadding,
} from "./landscape-keyboard";
import { ModelCatalogDisclosure } from "./model-catalog-status";
import {
  DismissBackdrop,
  OverlayDismissRegion,
  useExclusiveOverlay,
  type BackPressHandler,
} from "./dismiss-layer";
import {
  computeFollowUpPickerChromeHeight,
  computeOverlaySheetBottomOffset,
  computeOverlaySheetMetrics,
  computeTopDrawerMaxHeight,
  resolveOverlayCompactChrome,
} from "./dropdown-layout";
import {
  ImeSafeTextInput,
  type ImeSafeTextInputHandle,
  useTextInputInteractionFence,
} from "./ime-text-input";
import { useInlineActionConfirmation } from "./inline-action-confirmation";
import { AttachmentPicker, defaultAttachmentPrompt } from "./attachment-picker";
import { FilePreviewModal } from "./file-preview-modal";
import {
  PcChatFilesSheet,
  pcItemToPreviewTarget,
} from "./pc-files-screen";
import {
  InputRequestPanel,
  type AnswerKeyboardAction,
} from "./input-request-panel";
import { KeyboardDismissIcon } from "./keyboard-dismiss-icon";
import {
  resolveBottomSafeAreaPadding,
  resolveSoftKeyboardActive,
  useMeasuredKeyboardOffset,
} from "./keyboard-layout";
import { MarkdownView, type MarkdownDisplayMode } from "./markdown-view";
import {
  MODEL_CATALOG_DAILY_REFRESH_MS,
  summarizeModelCatalog,
  useModelCatalogAutoRefresh,
} from "./model-catalog-sync";
import { useOperationToast as useToast } from "./operation-toast";
import {
  OutputTextLayoutBoundary,
  SelectableOutputText,
} from "./selectable-output-text";
import {
  EMPTY_PENDING_QUEUE_STATE,
  OPTIMISTIC_PENDING_TTL_MS,
  OPTIMISTIC_POST_CONFIRM_GRACE_MS,
  OPTIMISTIC_POST_CONFIRM_TTL_MS,
  OPTIMISTIC_SLOW_SYNC_MS,
  computeNextPendingQueueWakeupMs,
  formatPendingQueueSummary,
  pruneOptimisticPendingAdding,
  pruneOptimisticPendingRemoving,
  reconcilePendingQueue,
  reducePendingQueueState,
  type OptimisticPendingAdd,
  type OptimisticPendingRemove,
  type OptimisticPruneContext,
  type PendingItemDisplayState,
  type PendingQueueMachineEvent,
  type PendingQueueMachineState,
  type PendingQueueSummaryDisplay,
  type ReconciledPendingItem,
  type ReconciledPendingQueue,
} from "./pending-queue-machine";
import {
  PROGRAMMATIC_SCROLL_TIMEOUT_MS,
  activateScrollRestoreForDetail,
  applyLatePersistedReadingPosition,
  buildReadingPositionSnapshot,
  classifyNonUserScrollEvent,
  computeUnmeasuredExpansionMinHeight,
  createInitialScrollRestoreState,
  doesDetailSatisfyTargetTurns,
  enqueuePendingRestoreEcho,
  evaluateScrollRestoreStep,
  flushDebouncedReadingPositionSave,
  hydrateReadingPositionFromServer,
  isIgnorableNativePassiveScrollReset,
  makeReadingPositionKey,
  matchPendingRestoreEcho,
  mergePendingBottomAck,
  peekMemoryReadingPosition,
  persistReadingPositionNow,
  scheduleDebouncedReadingPositionSave,
  type PendingBottomAck,
  type PendingRestoreEcho,
  type ProgrammaticAnimatedScroll,
  type ScrollRestoreState,
} from "./reading-position";
import { useLatestRequestGuard, type RequestToken } from "./request-guard";
import {
  AnimatedCollapsiblePanel,
  matchHeaderScrollAnchorEcho,
  stepHeaderScrollAnchor,
  useHeaderCollapseMotion,
  type HeaderScrollAnchorState,
} from "./mobile-motion";
import { createClientRequestId, MIN_TOUCH_TARGET, MONO_FONT, statusColor } from "./styles";

export {
  EMPTY_PENDING_QUEUE_STATE,
  OPTIMISTIC_PENDING_TTL_MS,
  OPTIMISTIC_POST_CONFIRM_GRACE_MS,
  OPTIMISTIC_POST_CONFIRM_TTL_MS,
  OPTIMISTIC_SLOW_SYNC_MS,
  computeNextPendingQueueWakeupMs,
  formatPendingQueueSummary,
  pruneOptimisticPendingAdding,
  pruneOptimisticPendingRemoving,
  reconcilePendingQueue,
  reducePendingQueueState,
};
export type {
  OptimisticPendingAdd,
  OptimisticPendingRemove,
  OptimisticPruneContext,
  PendingItemDisplayState,
  PendingQueueMachineEvent,
  PendingQueueMachineState,
  PendingQueueSummaryDisplay,
  ReconciledPendingItem,
  ReconciledPendingQueue,
};

export function formatQuestionDraftPreview(state: QuestionDraftState): string {
  const parts: string[] = [];
  if (state.selected) parts.push(`已选 ${state.selected}`);
  if (state.selectedMany?.length) parts.push(`已选 ${state.selectedMany.join("、")}`);
  if (state.freeform?.trim()) parts.push(state.freeform.trim());
  if (state.text?.trim() && state.text.trim() !== state.freeform?.trim()) {
    parts.push(state.text.trim());
  }
  if (typeof state.booleanValue === "boolean") {
    parts.push(state.booleanValue ? "已选 是" : "已选 否");
  }
  return parts.join(" · ");
}

export interface ChatDetailProps {
  theme: PluginTheme;
  compact: boolean;
  mobileDensity?: MobileDensity;
  landscapeKeyboardMode?: LandscapeKeyboardMode;
  availableWidth?: number | null;
  bottomInset?: number | null;
  host?: PluginScreenProps["host"] | null;
  navigation?: PluginScreenProps["navigation"];
  sessionUri: string;
  initialTitle?: string;
  onBack?: () => void;
  listPaneCollapsed?: boolean | null;
  listPaneToggleDisabled?: boolean;
  onToggleListPane?: () => void;
  onListRefreshNeeded?: () => void;
  attentionPromptActive?: boolean;
  onInputInteractionActiveChange?: (active: boolean) => void;
  onRegisterBackHandler?: (handler: BackPressHandler | null) => void;
}

const DEFAULT_TURNS = 8;
const TRANSIENT_CONNECTION_ERROR_GRACE_MS = 1_200;
export const MAX_LOADABLE_TURNS = 50;
const NEAR_BOTTOM_THRESHOLD_PX = 80;
const MOMENTUM_HANDOFF_GRACE_MS = 120;
const EMPTY_TURN_SNAPSHOT_GRACE_MS = 700;
const HEADER_TOP_EXPAND_THRESHOLD_PX = 4;
const HEADER_SHORT_CONTENT_MARGIN_PX = 16;
const MAX_MEMORY_PEER_TAB_SCROLL_POSITIONS = 100;
const memoryPeerTabScrollPositions = new Map<string, number>();

export function clearPeerTabScrollMemoryForTests(): void {
  memoryPeerTabScrollPositions.clear();
}

function peekPeerTabScrollPosition(sessionUri: string): number {
  return memoryPeerTabScrollPositions.get(sessionUri) ?? 0;
}

function rememberPeerTabScrollPosition(sessionUri: string, x: number): void {
  setBoundedMapEntry(
    memoryPeerTabScrollPositions,
    sessionUri,
    Math.max(0, Number.isFinite(x) ? x : 0),
    MAX_MEMORY_PEER_TAB_SCROLL_POSITIONS,
  );
}

export interface HeaderScrollInput {
  contentOffsetY: number;
  contentHeight: number;
  layoutHeight: number;
  prevY: number;
  anchorY: number;
  direction: "up" | "down" | null;
  currentlyCollapsed: boolean;
  userDragging: boolean;
  momentumScrolling: boolean;
  nowMs: number;
  cooldownUntilMs: number;
  /**
   * Extra viewport height gained while the header is collapsed (`expandedHeight - collapsedHeight`).
   * Evaluating short-content checks against the expanded viewport height prevents oscillation when
   * collapsing the header frees ~56-72px of ScrollView viewport height.
   */
  collapsedExtraViewportPx?: number;
}

export interface HeaderScrollDecision {
  nextCollapsed: boolean;
  changed: boolean;
  nextY: number;
  nextAnchorY: number;
  nextDirection: "up" | "down" | null;
  nextCooldownUntilMs: number;
}

/**
 * Pure scroll state machine for ChatDetail's collapsible header:
 * - Full header shows ONLY at the very top (`contentOffsetY <= 4`, including iOS negative bounce)
 *   or when the conversation is shorter than the expanded viewport (`expandedMaxScrollY <= 16`).
 * - Active downward drag past threshold collapses the header.
 * - Mid-page upward scrolling, momentum coasting, momentum end, and auto-follow bottom
 *   NEVER re-expand the full header.
 */
export function computeHeaderScrollTransition(input: HeaderScrollInput): HeaderScrollDecision {
  const {
    contentOffsetY,
    contentHeight,
    layoutHeight,
    prevY,
    anchorY,
    direction,
    currentlyCollapsed,
    userDragging,
    nowMs,
    cooldownUntilMs,
  } = input;

  const y = Math.max(0, contentOffsetY);
  const maxScrollY = Math.max(0, contentHeight - layoutHeight);
  const extraViewportWhenCollapsed = currentlyCollapsed
    ? Math.max(
        0,
        typeof input.collapsedExtraViewportPx === "number" &&
          Number.isFinite(input.collapsedExtraViewportPx)
          ? input.collapsedExtraViewportPx
          : 68,
      )
    : 0;
  const expandedEquivalentLayoutH = Math.max(1, layoutHeight - extraViewportWhenCollapsed);
  const expandedMaxScrollY = Math.max(0, contentHeight - expandedEquivalentLayoutH);

  // Content shorter than expanded viewport (empty / 1-screen chat): always keep full header.
  if (layoutHeight > 0 && contentHeight > 0 && expandedMaxScrollY <= HEADER_SHORT_CONTENT_MARGIN_PX) {
    return {
      nextCollapsed: false,
      changed: currentlyCollapsed,
      nextY: y,
      nextAnchorY: y,
      nextDirection: null,
      nextCooldownUntilMs: cooldownUntilMs,
    };
  }

  // Ignore bottom rubber-band overscroll.
  if (maxScrollY > 0 && contentOffsetY > maxScrollY + 4) {
    return {
      nextCollapsed: currentlyCollapsed,
      changed: false,
      nextY: prevY,
      nextAnchorY: anchorY,
      nextDirection: direction,
      nextCooldownUntilMs: cooldownUntilMs,
    };
  }

  const step = y - prevY;

  // At the very top (scrollY ≈ 0, including iOS negative overscroll):
  // ALWAYS expand whenever reaching the top — regardless of whether scroll was driven by
  // touch drag, momentum coast, iOS status-bar scroll-to-top, or Web wheel/trackpad.
  // (Keyboard-open collapse is enforced independently outside `scrollCollapsed` via `isKeyboardActive`.)
  if (contentOffsetY <= HEADER_TOP_EXPAND_THRESHOLD_PX) {
    if (currentlyCollapsed) {
      return {
        nextCollapsed: false,
        changed: true,
        nextY: y,
        nextAnchorY: y,
        nextDirection: null,
        nextCooldownUntilMs: nowMs + 350,
      };
    }
    return {
      nextCollapsed: false,
      changed: false,
      nextY: y,
      nextAnchorY: y,
      nextDirection: null,
      nextCooldownUntilMs: cooldownUntilMs,
    };
  }

  // Cooldown guard prevents rapid collapse oscillation right after an expand/back-to-top
  // or Jump-to-Latest, while preserving drag anchors so an ongoing downward drag collapses
  // cleanly once cooldown expires instead of losing its origin anchor.
  if (nowMs < cooldownUntilMs) {
    const nextDir = step > 0 ? "down" : step < 0 ? "up" : direction;
    const nextAnchor =
      step > 0
        ? direction !== "down"
          ? Math.max(0, y - step)
          : anchorY
        : step < 0
          ? direction !== "up"
            ? y - step
            : anchorY
          : anchorY;
    return {
      nextCollapsed: currentlyCollapsed,
      changed: false,
      nextY: y,
      nextAnchorY: nextAnchor,
      nextDirection: nextDir,
      nextCooldownUntilMs: cooldownUntilMs,
    };
  }

  // Non-user-driven scroll (auto-follow bottom, programmatic scroll, momentum mid-page):
  // strictly preserve current collapsed state.
  if (!userDragging) {
    return {
      nextCollapsed: currentlyCollapsed,
      changed: false,
      nextY: y,
      nextAnchorY: y,
      nextDirection: direction,
      nextCooldownUntilMs: cooldownUntilMs,
    };
  }

  // Active downward drag collapses header once past threshold.
  if (step > 0) {
    const nextDir = "down" as const;
    const nextAnchor = direction !== "down" ? Math.max(0, y - step) : anchorY;
    if (!currentlyCollapsed && y >= 40 && y - nextAnchor >= 28) {
      return {
        nextCollapsed: true,
        changed: true,
        nextY: y,
        nextAnchorY: y,
        nextDirection: nextDir,
        nextCooldownUntilMs: nowMs + 350,
      };
    }
    return {
      nextCollapsed: currentlyCollapsed,
      changed: false,
      nextY: y,
      nextAnchorY: nextAnchor,
      nextDirection: nextDir,
      nextCooldownUntilMs: cooldownUntilMs,
    };
  }

  // Active upward drag mid-page (contentOffsetY > 4): NEVER expand full header!
  if (step < 0) {
    const nextAnchor = direction !== "up" ? y - step : anchorY;
    return {
      nextCollapsed: currentlyCollapsed,
      changed: false,
      nextY: y,
      nextAnchorY: nextAnchor,
      nextDirection: "up",
      nextCooldownUntilMs: cooldownUntilMs,
    };
  }

  return {
    nextCollapsed: currentlyCollapsed,
    changed: false,
    nextY: y,
    nextAnchorY: anchorY,
    nextDirection: direction,
    nextCooldownUntilMs: cooldownUntilMs,
  };
}

export type CollapsedBadgeMode = "full" | "compact" | "dot";

export interface CollapsedHeaderLayoutInput {
  /** Measured inner width of `vsc-header-collapsed-bar` (or windowWidth - padding*2 pre-layout). */
  barWidth: number;
  hasBack: boolean;
  hasInputBadge: boolean;
  inputCount?: number;
  hasHealthAlert: boolean;
  healthLabel?: string | null;
  isTurnRunning: boolean;
  compact: boolean;
}

export interface CollapsedHeaderLayout {
  gap: number;
  showBackLabel: boolean;
  showExpandLabel: boolean;
  showStopLabel: boolean;
  badgeMode: CollapsedBadgeMode;
  estimatedFreeTitleWidth: number;
}

const MIN_COLLAPSED_TITLE_WIDTH_PX = 76;

/**
 * Pure priority-based layout planner for the single-row collapsed ChatDetail header.
 * Uses the measured bar width (never a hardcoded device-width threshold like `< 380`)
 * and degrades controls strictly in priority order so critical controls (`回顶` and
 * `停止`, both `flexShrink: 0` outside the title's `overflow: "hidden"` container)
 * are NEVER clipped and secondary badges NEVER truncate mid-word (e.g. `"可能停..."`).
 */
export function computeCollapsedHeaderLayout(
  input: CollapsedHeaderLayoutInput,
): CollapsedHeaderLayout {
  const safeBarWidth = Number.isFinite(input.barWidth) && input.barWidth > 0 ? input.barWidth : 366;
  const healthChars = countGraphemes((input.healthLabel ?? "").trim()) || 4;
  const inputDigits = String(Math.max(1, input.inputCount ?? 1)).length;

  const tiers: Array<{
    tight: boolean;
    showBackLabel: boolean;
    showExpandLabel: boolean;
    showStopLabel: boolean;
    badgeMode: CollapsedBadgeMode;
  }> = [
    // Tier 0: Full labels everywhere when room allows
    { tight: false, showBackLabel: true, showExpandLabel: true, showStopLabel: true, badgeMode: "full" },
    // Tier 1: Compact secondary badges ("待N" / "停滞"/"中断") — clean semantic words, zero truncation
    { tight: false, showBackLabel: true, showExpandLabel: true, showStopLabel: true, badgeMode: "compact" },
    // Tier 2: Icon/dot secondary badges while keeping full critical button labels
    { tight: true, showBackLabel: true, showExpandLabel: true, showStopLabel: true, badgeMode: "dot" },
    // Tier 3: Icon-only ▴ expand button (44px)
    { tight: true, showBackLabel: true, showExpandLabel: false, showStopLabel: true, badgeMode: "dot" },
    // Tier 4: Icon-only ‹ back button (44px), keeping full "■ 停止"
    { tight: true, showBackLabel: false, showExpandLabel: false, showStopLabel: true, badgeMode: "dot" },
    // Tier 5: Icon-only ■ stop button (44px) as last resort on ultra-narrow viewports
    { tight: true, showBackLabel: false, showExpandLabel: false, showStopLabel: false, badgeMode: "dot" },
  ];

  const evaluate = (tier: (typeof tiers)[number]): CollapsedHeaderLayout => {
    const gap = tier.tight ? 4 : 6;
    const backW = input.hasBack ? (tier.showBackLabel ? 64 : MIN_TOUCH_TARGET) : 0;
    const expandW = tier.showExpandLabel ? 62 : MIN_TOUCH_TARGET;
    const stopW = input.isTurnRunning ? (tier.showStopLabel ? 66 : MIN_TOUCH_TARGET) : 0;
    const rightAuxW = input.compact ? MIN_TOUCH_TARGET : MIN_TOUCH_TARGET * 3 + gap * 2;
    const inputW = input.hasInputBadge
      ? tier.badgeMode === "full"
        ? 56 + inputDigits * 8
        : tier.badgeMode === "compact"
          ? 28 + inputDigits * 8
          : 22 + inputDigits * 6
      : 0;
    const healthW = input.hasHealthAlert
      ? tier.badgeMode === "full"
        ? Math.max(66, healthChars * 13 + 18)
        : tier.badgeMode === "compact"
          ? 42
          : 26
      : 0;
    const dotAndInnerGaps =
      7 + gap + (input.hasInputBadge ? gap : 0) + (input.hasHealthAlert ? gap : 0);
    const outerGaps =
      (input.hasBack ? gap : 0) +
      gap + // between middle expand-toggle and dedicated expand button
      gap + // between dedicated expand button and right toolbar actions
      (input.isTurnRunning ? gap : 0);
    const fixedTotal = backW + expandW + stopW + rightAuxW + inputW + healthW + dotAndInnerGaps + outerGaps;
    return {
      gap,
      showBackLabel: tier.showBackLabel,
      showExpandLabel: tier.showExpandLabel,
      showStopLabel: tier.showStopLabel,
      badgeMode: tier.badgeMode,
      estimatedFreeTitleWidth: safeBarWidth - fixedTotal,
    };
  };

  let fallbackLayout: CollapsedHeaderLayout | null = null;
  for (const tier of tiers) {
    const evaluated = evaluate(tier);
    fallbackLayout = evaluated;
    if (evaluated.estimatedFreeTitleWidth >= MIN_COLLAPSED_TITLE_WIDTH_PX) {
      return evaluated;
    }
  }
  return fallbackLayout!;
}

function buildPendingOrigin(pm: PendingMessage): PendingMessageOrigin {
  const preview = sliceGraphemes(pm.text.trim(), 80);
  return {
    id: pm.id,
    kind: pm.kind,
    originalTextHash: hashPendingMessageText(pm.text),
    ...(preview ? { originalTextPreview: preview } : {}),
  };
}

export function computeDetailOutputSignature(detail: SessionDetail): string {
  const last = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : null;
  const lastParts = last ? getTurnDisplayParts(last) : null;
  const replyLen = lastParts ? lastParts.reply.length : 0;
  const reasoningLen = lastParts ? lastParts.reasoning.length : 0;
  return [
    detail.chatUri ?? "",
    detail.totalTurns,
    last?.id ?? "",
    last?.turnNumber ?? 0,
    last?.state ?? "",
    replyLen,
    reasoningLen,
    lastParts?.intermediate.length ?? 0,
    lastParts?.final.length ?? 0,
    last?.toolCalls.length ?? 0,
    last?.errors.length ?? 0,
    last?.inputRequests.length ?? 0,
    detail.inputNeeded.map((x) => x.id).join(","),
  ].join("|");
}

function areStringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i += 1) {
    if (a![i] !== b![i]) return false;
  }
  return true;
}

function areToolCallsEqual(a: readonly ToolCall[], b: readonly ToolCall[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.displayName !== y.displayName ||
      x.arg !== y.arg ||
      x.status !== y.status ||
      (x.contributorKind ?? null) !== (y.contributorKind ?? null) ||
      (x.contributorClientId ?? null) !== (y.contributorClientId ?? null) ||
      (x.errorMessage ?? null) !== (y.errorMessage ?? null) ||
      (x.filePath ?? null) !== (y.filePath ?? null) ||
      !areStringArraysEqual(x.filePaths, y.filePaths) ||
      (x.lineStart ?? null) !== (y.lineStart ?? null) ||
      (x.lineEnd ?? null) !== (y.lineEnd ?? null) ||
      (x.detailsOmitted ?? false) !== (y.detailsOmitted ?? false) ||
      (x.detail ?? null) !== (y.detail ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function areTurnUsageEqual(a: TurnUsage | null | undefined, b: TurnUsage | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return (
    a.model === b.model &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.credits === b.credits &&
    a.sessionCredits === b.sessionCredits &&
    a.cost === b.cost &&
    a.durationMs === b.durationMs &&
    a.outputTokensPerSecond === b.outputTokensPerSecond &&
    (a.modelCallCount ?? null) === (b.modelCallCount ?? null) &&
    areStringArraysEqual(a.models, b.models)
  );
}

function mergeHydratedToolCalls(
  hydrated: ToolCall[] | undefined,
  live: readonly ToolCall[],
): ToolCall[] {
  if (!hydrated) return [...live];
  const byId = new Map(
    hydrated
      .filter((tool) => tool.id)
      .map((tool) => [tool.id, tool] as const),
  );
  return live.map((tool, index) => {
    const full = (tool.id ? byId.get(tool.id) : undefined) ?? hydrated[index];
    if (!full) return tool;
    return {
      ...full,
      status: tool.status,
      contributorKind: tool.contributorKind ?? full.contributorKind,
      contributorClientId: tool.contributorClientId ?? full.contributorClientId,
      errorMessage: tool.errorMessage ?? full.errorMessage,
      filePath: tool.filePath ?? full.filePath,
      filePaths: tool.filePaths ?? full.filePaths,
      lineStart: tool.lineStart ?? full.lineStart,
      lineEnd: tool.lineEnd ?? full.lineEnd,
      ...(tool.detailsOmitted
        ? {}
        : {
            arg: tool.arg,
            detail: tool.detail,
            detailsOmitted: tool.detailsOmitted,
          }),
    };
  });
}

export function areTurnsEqual(a: Turn, b: Turn): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.turnNumber === b.turnNumber &&
    a.startedAt === b.startedAt &&
    (a.completedAt ?? null) === (b.completedAt ?? null) &&
    (a.requestedModel ?? null) === (b.requestedModel ?? null) &&
    (a.requestedThinking ?? null) === (b.requestedThinking ?? null) &&
    (a.requestedThinkingSource ?? null) === (b.requestedThinkingSource ?? null) &&
    a.userText === b.userText &&
    a.model === b.model &&
    (a.thinking ?? null) === (b.thinking ?? null) &&
    (a.thinkingSource ?? "host_unexposed") === (b.thinkingSource ?? "host_unexposed") &&
    a.finalAssistantText === b.finalAssistantText &&
    a.state === b.state &&
    areTurnUsageEqual(a.usage, b.usage) &&
    areToolCallsEqual(a.toolCalls, b.toolCalls) &&
    areStringArraysEqual(a.assistantParts, b.assistantParts) &&
    areStringArraysEqual(a.reasoningParts, b.reasoningParts) &&
    areStringArraysEqual(a.agyRunIds, b.agyRunIds) &&
    areStringArraysEqual(a.inputRequests, b.inputRequests) &&
    areStringArraysEqual(a.errors, b.errors)
  );
}

function mergeStableTurns(prev: Turn[], next: Turn[]): Turn[] {
  if (prev === next) return prev;
  if (prev.length === 0) return next;
  const prevByKey = new Map<string, Turn>();
  for (let i = 0; i < prev.length; i += 1) {
    const t = prev[i];
    prevByKey.set(t.id || `idx:${i}`, t);
  }
  let allSame = prev.length === next.length;
  const merged = next.map((t, i) => {
    const key = t.id || `idx:${i}`;
    const existing = prevByKey.get(key);
    if (existing && areTurnsEqual(existing, t)) {
      if (allSame && prev[i] !== existing) allSame = false;
      return existing;
    }
    allSame = false;
    return t;
  });
  return allSame ? prev : merged;
}

function areChatsEqual(a: readonly ChatSummary[], b: readonly ChatSummary[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.resource !== y.resource ||
      x.title !== y.title ||
      x.status !== y.status ||
      x.statusKey !== y.statusKey ||
      x.statusLabel !== y.statusLabel ||
      x.modifiedAt !== y.modifiedAt ||
      Boolean(x.isDefault) !== Boolean(y.isDefault) ||
      (x.interactivity ?? null) !== (y.interactivity ?? null) ||
      (x.originKind ?? null) !== (y.originKind ?? null) ||
      (x.parentChat ?? null) !== (y.parentChat ?? null) ||
      (x.toolCallId ?? null) !== (y.toolCallId ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function arePendingMessagesEqual(
  a: readonly PendingMessage[] | undefined,
  b: readonly PendingMessage[] | undefined,
): boolean {
  if (a === b) return true;
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i += 1) {
    const x = a![i];
    const y = b![i];
    if (
      x.id !== y.id ||
      x.kind !== y.kind ||
      x.text !== y.text ||
      (x.model ?? null) !== (y.model ?? null) ||
      (x.thinking ?? null) !== (y.thinking ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function areInputNeededEqual(a: readonly InputNeededItem[], b: readonly InputNeededItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function areBackgroundWorkEqual(
  a: SessionDetail["backgroundWork"],
  b: SessionDetail["backgroundWork"],
): boolean {
  if (a === b) return true;
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i += 1) {
    const x = a![i];
    const y = b![i];
    if (
      x.id !== y.id ||
      x.kind !== y.kind ||
      (x.label ?? null) !== (y.label ?? null) ||
      (x.command ?? null) !== (y.command ?? null) ||
      (x.startedAt ?? null) !== (y.startedAt ?? null) ||
      (x.shellId ?? null) !== (y.shellId ?? null) ||
      (x.attachment ?? null) !== (y.attachment ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function areActiveClientsEqual(
  a: SessionDetail["activeClients"],
  b: SessionDetail["activeClients"],
): boolean {
  if (a === b) return true;
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i += 1) {
    const x = a![i];
    const y = b![i];
    if (x.clientId !== y.clientId || x.toolsCount !== y.toolsCount) {
      return false;
    }
  }
  return true;
}

function normalizeNonAlertHealthDetail(detail: string | null | undefined): string | null {
  if (!detail) return null;
  // Strip only volatile elapsed-duration numbers (e.g. "已运行 45 秒" / "已持续运行 2 分钟")
  // so routine heartbeat ticks don't churn the UI while real text transitions
  // (different tool name, custom grace-window message, different runId/lastLine) ALWAYS propagate.
  return detail.replace(/已(?:持续)?运行\s*\d+\s*(?:秒|分钟?)/g, "已运行");
}

function stripVolatileHealthTimestamps(h: SessionHealth | null | undefined): string {
  if (!h) return "";
  const agy = h.agyRun
    ? {
        runId: h.agyRun.runId,
        alive: h.agyRun.alive,
        status: h.agyRun.status,
        model: h.agyRun.model,
        requestedModel: h.agyRun.requestedModel ?? null,
        conversationId: h.agyRun.conversationId ?? null,
        conversationState: h.agyRun.conversationState ?? null,
        steps: h.agyRun.steps ?? null,
        toolSteps: h.agyRun.toolSteps ?? null,
        activeActivity: h.agyRun.activeActivity ?? null,
        changesSummary: h.agyRun.changesSummary ?? null,
        warnings: h.agyRun.warnings ?? [],
        errorMessage: h.agyRun.errorMessage ?? null,
        finishedReason: h.agyRun.finishedReason ?? null,
        healthState: h.agyRun.healthState ?? null,
        stallReason: h.agyRun.stallReason ?? null,
        lastLine: h.agyRun.lastLine ?? null,
        matchConfidence: h.agyRun.matchConfidence ?? null,
      }
    : null;
  const isAlert = h.state === "stalled" || h.state === "stalled_client_tool" || h.state === "interrupted";
  return JSON.stringify({
    state: h.state,
    label: h.label,
    detail: isAlert ? (h.detail ?? null) : normalizeNonAlertHealthDetail(h.detail),
    reasonCode: h.reasonCode ?? null,
    stuckToolName: h.stuckToolName ?? null,
    stuckClientId: h.stuckClientId ?? null,
    canRetry: Boolean(h.canRetry),
    retryPrompt: h.retryPrompt ?? null,
    failureKey: h.failureKey ?? null,
    acknowledged: Boolean(h.acknowledged),
    agy,
  });
}

function areSessionUsageEqual(
  a: SessionUsage | null | undefined,
  b: SessionUsage | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return (
    a.totalCredits === b.totalCredits &&
    a.totalInputTokens === b.totalInputTokens &&
    a.totalOutputTokens === b.totalOutputTokens &&
    a.totalCacheReadTokens === b.totalCacheReadTokens &&
    a.totalCost === b.totalCost &&
    a.hasCredits === b.hasCredits
  );
}

/**
 * Structurally shares unchanged subtrees (`turns`, `chats`, `inputNeeded`,
 * `pendingMessages`, `backgroundWork`, `activeClients`, `health`, `sessionUsage`)
 * across incoming `vsc.chat.watch` snapshots, returning the exact `prev`
 * `SessionDetail` reference when nothing semantically visible changed so React
 * skips re-rendering `ChatDetail` and memoized `TurnCard` / `InputRequestPanel`
 * children (eliminating idle jitter).
 */
export function mergeStableDetail(
  prev: SessionDetail | null,
  incoming: SessionDetail,
): SessionDetail {
  if (!prev) return incoming;
  if (prev === incoming) return prev;

  const turns = mergeStableTurns(prev.turns, incoming.turns);
  const chats = areChatsEqual(prev.chats, incoming.chats) ? prev.chats : incoming.chats;
  const inputNeeded = areInputNeededEqual(prev.inputNeeded, incoming.inputNeeded)
    ? prev.inputNeeded
    : incoming.inputNeeded;
  const pendingMessages = arePendingMessagesEqual(prev.pendingMessages, incoming.pendingMessages)
    ? prev.pendingMessages
    : incoming.pendingMessages;
  const backgroundWork = areBackgroundWorkEqual(prev.backgroundWork, incoming.backgroundWork)
    ? prev.backgroundWork
    : incoming.backgroundWork;
  const activeClients = areActiveClientsEqual(prev.activeClients, incoming.activeClients)
    ? prev.activeClients
    : incoming.activeClients;
  const health =
    stripVolatileHealthTimestamps(prev.health) === stripVolatileHealthTimestamps(incoming.health)
      ? prev.health
      : incoming.health;
  const sessionUsage = areSessionUsageEqual(prev.sessionUsage, incoming.sessionUsage)
    ? prev.sessionUsage
    : incoming.sessionUsage;

  const modifiedAtEquivalent =
    prev.modifiedAt === incoming.modifiedAt ||
    formatRelativeTimeZh(prev.modifiedAt) === formatRelativeTimeZh(incoming.modifiedAt);

  if (
    prev.resource === incoming.resource &&
    (prev.defaultChat ?? null) === (incoming.defaultChat ?? null) &&
    prev.chatUri === incoming.chatUri &&
    prev.title === incoming.title &&
    prev.provider === incoming.provider &&
    prev.status === incoming.status &&
    prev.statusKey === incoming.statusKey &&
    prev.statusLabel === incoming.statusLabel &&
    Boolean(prev.active) === Boolean(incoming.active) &&
    (prev.isRead !== false) === (incoming.isRead !== false) &&
    Boolean(prev.isArchived) === Boolean(incoming.isArchived) &&
    Boolean(prev.isPinned) === Boolean(incoming.isPinned) &&
    (prev.pinSource ?? null) === (incoming.pinSource ?? null) &&
    prev.folder === incoming.folder &&
    prev.folderName === incoming.folderName &&
    prev.workspaceless === incoming.workspaceless &&
    prev.model === incoming.model &&
    (prev.thinking ?? null) === (incoming.thinking ?? null) &&
    (prev.thinkingSource ?? "host_unexposed") === (incoming.thinkingSource ?? "host_unexposed") &&
    modifiedAtEquivalent &&
    prev.createdAt === incoming.createdAt &&
    prev.totalTurns === incoming.totalTurns &&
    prev.turnOffset === incoming.turnOffset &&
    Boolean(prev.historyHasMore) === Boolean(incoming.historyHasMore) &&
    (prev.historyLoadError ?? null) === (incoming.historyLoadError ?? null) &&
    prev.source === incoming.source &&
    prev.activity === incoming.activity &&
    turns === prev.turns &&
    chats === prev.chats &&
    inputNeeded === prev.inputNeeded &&
    pendingMessages === prev.pendingMessages &&
    backgroundWork === prev.backgroundWork &&
    activeClients === prev.activeClients &&
    health === prev.health &&
    sessionUsage === prev.sessionUsage
  ) {
    return prev;
  }

  return {
    ...incoming,
    turns,
    chats,
    inputNeeded,
    pendingMessages,
    backgroundWork,
    activeClients,
    health,
    sessionUsage,
  };
}

export function isStableControlSurfaceDuringTextInput(
  previous: SessionDetail,
  next: SessionDetail,
): boolean {
  if (
    previous.resource !== next.resource ||
    previous.chatUri !== next.chatUri ||
    previous.status !== next.status ||
    previous.statusKey !== next.statusKey ||
    previous.statusLabel !== next.statusLabel ||
    Boolean(previous.active) !== Boolean(next.active) ||
    (previous.isRead !== false) !== (next.isRead !== false) ||
    Boolean(previous.isArchived) !== Boolean(next.isArchived) ||
    Boolean(previous.isPinned) !== Boolean(next.isPinned) ||
    previous.title !== next.title ||
    previous.totalTurns !== next.totalTurns ||
    previous.turnOffset !== next.turnOffset ||
    Boolean(previous.historyHasMore) !== Boolean(next.historyHasMore) ||
    (previous.historyLoadError ?? null) !== (next.historyLoadError ?? null) ||
    previous.turns.length !== next.turns.length ||
    !areChatsEqual(previous.chats, next.chats) ||
    !areInputNeededEqual(previous.inputNeeded, next.inputNeeded) ||
    !arePendingMessagesEqual(previous.pendingMessages, next.pendingMessages) ||
    !areBackgroundWorkEqual(previous.backgroundWork, next.backgroundWork) ||
    !areActiveClientsEqual(previous.activeClients, next.activeClients) ||
    stripVolatileHealthTimestamps(previous.health) !==
      stripVolatileHealthTimestamps(next.health) ||
    !areSessionUsageEqual(previous.sessionUsage, next.sessionUsage)
  ) {
    return false;
  }
  for (let index = 0; index < previous.turns.length; index += 1) {
    const before = previous.turns[index];
    const after = next.turns[index];
    if (
      before.id !== after.id ||
      before.turnNumber !== after.turnNumber ||
      before.state !== after.state ||
      before.errors.length !== after.errors.length ||
      before.inputRequests.length !== after.inputRequests.length ||
      Boolean(before.completedAt) !== Boolean(after.completedAt)
    ) {
      return false;
    }
  }
  return true;
}

function agyProgressVisualFingerprint(p: AgyRunProgress | null): string {
  if (!p) return "";
  const elapsedMinutes =
    typeof p.elapsedSeconds === "number" && Number.isFinite(p.elapsedSeconds)
      ? Math.floor(p.elapsedSeconds / 60)
      : null;
  const lastActivityMinutes =
    typeof p.lastActivitySecondsAgo === "number" && Number.isFinite(p.lastActivitySecondsAgo)
      ? Math.floor(p.lastActivitySecondsAgo / 60)
      : null;
  return JSON.stringify({
    runId: p.runId,
    alive: p.alive,
    status: p.status,
    healthState: p.healthState,
    model: p.model,
    requestedModel: p.requestedModel ?? null,
    conversationId: p.conversationId ?? null,
    conversationState: p.conversationState ?? null,
    elapsedMinutes,
    lastActivityMinutes,
    steps: p.steps,
    toolSteps: p.toolSteps,
    activeActivity: p.activeActivity,
    changesSummary: p.changesSummary,
    finishedReason: p.finishedReason,
    warnings: p.warnings,
    errorMessage: p.errorMessage,
    stallReason: p.stallReason ?? null,
    entries: p.entries.map((e) => [e.seq, e.kind, e.summary, e.elapsedSeconds]),
  });
}

interface DetailStreamState {
  detail: SessionDetail | null;
  fallback: boolean;
  versionWarning: string | null;
  disconnectedReason: string | null;
  reconnecting: boolean;
  retryAttempt: number | null;
  retryMaxAttempts: number | null;
  updatedAt: string | null;
  snapshotSeq?: number | null;
  receivedOnce: boolean;
  requestedMaxTurns: number | null;
}

const INITIAL_DETAIL_STATE: DetailStreamState = {
  detail: null,
  fallback: false,
  versionWarning: null,
  disconnectedReason: null,
  reconnecting: false,
  retryAttempt: null,
  retryMaxAttempts: null,
  updatedAt: null,
  snapshotSeq: null,
  receivedOnce: false,
  requestedMaxTurns: null,
};

export function shouldAcceptedSendOwnComposerUi(params: {
  sentComposerMountId?: string;
  currentComposerMountId: string;
  sentComposerInteractionEpoch?: number;
  currentComposerInteractionEpoch: number;
  compositionActive: boolean;
}): boolean {
  if (params.compositionActive) return false;
  const sentFromAnotherMount =
    params.sentComposerMountId !== undefined &&
    params.sentComposerMountId !== params.currentComposerMountId;
  if (sentFromAnotherMount) return true;
  return (
    params.sentComposerInteractionEpoch === undefined ||
    params.sentComposerInteractionEpoch === params.currentComposerInteractionEpoch
  );
}

// ─── Memoized Turn Card (prevents completed turns from re-rendering on deltas)

interface TurnCardProps {
  sessionUri: string;
  chatUri: string | null;
  fetchToolCalls: (sessionUri: string, chatUri: string | null, turnId: string) => Promise<ToolCall[]>;
  turn: Turn;
  idx: number;
  turnNumber: number;
  turnNumberRelative?: boolean;
  provider: string;
  routingTierLabel?: string;
  fusionRouter?: boolean;
  viewMode: MarkdownDisplayMode;
  toolsOpen: boolean;
  promptExpanded: boolean;
  hasGlobalPendingInput: boolean;
  runtimeKind: TurnRuntimeKind;
  liveActivity: string | null;
  linkedStages: ChatSummary[];
  theme: PluginTheme;
  compact: boolean;
  reasoningExpanded: boolean;
  onToggleReasoning: (turnId: string) => void;
  onToggleTools: (turnId: string) => void;
  onTogglePrompt: (turnId: string) => void;
  onCopyReply: (text: string, label: string) => void;
  onQuoteReply?: (text: string) => void;
  onSelectionActiveChange?: (active: boolean) => void;
  onOpenFileLink?: (ref: ParsedFileLinkRef) => void;
  onOpenStageChat: (chatUri: string) => void;
}

export const INITIAL_VISIBLE_TOOL_CALLS = 48;
const TOOL_CALL_PAGE_SIZE = 48;

const TurnCard = memo(function TurnCard({
  sessionUri,
  chatUri,
  fetchToolCalls,
  turn,
  idx,
  turnNumber,
  turnNumberRelative,
  provider,
  routingTierLabel,
  fusionRouter,
  viewMode,
  toolsOpen,
  promptExpanded,
  reasoningExpanded,
  hasGlobalPendingInput,
  runtimeKind,
  liveActivity,
  linkedStages,
  theme,
  compact,
  onToggleReasoning,
  onToggleTools,
  onTogglePrompt,
  onCopyReply,
  onQuoteReply,
  onSelectionActiveChange,
  onOpenFileLink,
  onOpenStageChat,
}: TurnCardProps) {
  const [expandedToolDetails, setExpandedToolDetails] = useState<Record<string, boolean>>({});
  const [visibleToolCallCount, setVisibleToolCallCount] = useState(INITIAL_VISIBLE_TOOL_CALLS);
  const [usageDetailsHovered, setUsageDetailsHovered] = useState(false);
  const [usageDetailsPinned, setUsageDetailsPinned] = useState(false);
  const {
    reply: replyText,
    reasoning: reasoningText,
    intermediate: intermediateText,
    final: finalReplyText,
  } = getTurnDisplayParts(turn);
  const hasIntermediateFinalSplit = Boolean(intermediateText && finalReplyText);
  const displayedReplyText = hasIntermediateFinalSplit ? finalReplyText : replyText;
  const needsToolDetails = turn.toolCalls.some((tool) => tool.detailsOmitted);
  const toolDetailsQuery = useQuery({
    queryKey: [
      "vsc-chat-tool-details",
      sessionUri,
      chatUri,
      turn.id,
      turn.toolCalls.length,
    ],
    queryFn: () => fetchToolCalls(sessionUri, chatUri, turn.id),
    enabled: toolsOpen && needsToolDetails,
    staleTime: 5_000,
    retry: false,
  });
  const displayedToolCalls = useMemo(
    () => mergeHydratedToolCalls(toolDetailsQuery.data, turn.toolCalls),
    [toolDetailsQuery.data, turn.toolCalls],
  );
  const visibleToolStart = Math.max(0, displayedToolCalls.length - visibleToolCallCount);
  const promptLines = turn.userText ? turn.userText.split("\n") : [];
  const promptIsLong = promptLines.length > 6 || hasMoreGraphemesThan(turn.userText, 360);
  const shownPrompt =
    promptIsLong && !promptExpanded
      ? sliceGraphemes(promptLines.slice(0, 5).join("\n"), 320) + "…"
      : turn.userText;
  const promptParsed = useMemo(
    () => (onOpenFileLink && shownPrompt ? parsePromptFileLinkSegments(shownPrompt) : null),
    [onOpenFileLink, shownPrompt],
  );
  const promptFileChips = useMemo(() => {
    if (!onOpenFileLink || !turn.userText) return [];
    if (!promptIsLong || promptExpanded) {
      return promptParsed?.fileRefs ?? [];
    }
    return extractPromptFileLinks(turn.userText);
  }, [onOpenFileLink, turn.userText, promptIsLong, promptExpanded, promptParsed]);

  const runningTool = displayedToolCalls.find(
    (tc) =>
      tc.status === "running" ||
      tc.status === "streaming" ||
      tc.status === "pending-confirmation" ||
      tc.status === "pending-result-confirmation",
  );
  const failedTools = displayedToolCalls.filter(
    (tc) => tc.status === "error" || tc.status === "failed" || Boolean(tc.errorMessage),
  );
  const toolGroupSummary = useMemo(
    () => (displayedToolCalls.length > 0 ? summarizeToolCallsZh(displayedToolCalls) : ""),
    [displayedToolCalls],
  );

  const turnStateLabel =
    turn.state === "running"
      ? "生成中"
      : turn.state === "error"
        ? "出错"
        : turn.state === "cancelled"
          ? "已中断"
          : "";

  const [runtimeNowMs, setRuntimeNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (
      turn.state !== "running" ||
      runtimeKind === "disconnected" ||
      runtimeKind === "input"
    ) {
      return undefined;
    }
    setRuntimeNowMs(Date.now());
    const timer = setInterval(() => setRuntimeNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [turn.id, turn.state, runtimeKind]);
  const effectiveRuntimeKind: TurnRuntimeKind =
    runtimeKind === "disconnected"
      ? "disconnected"
      : hasGlobalPendingInput
        ? "input"
        : runningTool
          ? "tool"
          : runtimeKind;
  const runtimeStatus = formatTurnRuntimeStatus(turn, {
    nowMs: runtimeNowMs,
    kind: effectiveRuntimeKind,
  });
  const runtimeActivity =
    runtimeStatus &&
    liveActivity &&
    effectiveRuntimeKind !== "model" &&
    effectiveRuntimeKind !== "disconnected"
      ? `${runtimeStatus} · ${liveActivity}`
      : runtimeStatus || liveActivity || "模型正在生成回复，请稍候…";

  const turnThinkingDetail = formatTurnThinkingDetail(turn);
  const promotion = resolveCopilotTurnPromotion(turn, provider, { fusionRouter });
  const turnIdentityLine = formatTurnIdentityWithThinking(turn, provider, {
    includeActualModel: false,
    thinkingLabel: routingTierLabel,
    fusionRouter,
  });
  const fullTurnIdentity = formatTurnIdentityWithThinking(turn, provider, { thinkingLabel: routingTierLabel, fusionRouter });
  const routedModelDetail =
    turnIdentityLine !== fullTurnIdentity
      ? `实际模型 ${formatModelIdentityForDisplay(turn.usage?.model || turn.model || "")}`
      : "";
  const usageModels = turn.usage?.models ?? [];
  const multiModelDetail = usageModels.length > 1
    ? `本轮涉及 ${usageModels.map(formatModelIdentityForDisplay).join("、")}；${
        typeof turn.usage?.credits === "number"
          ? "credits 为整轮合计，无法按模型拆分。"
          : "未提供按模型拆分的 credits。"
      }`
    : "";
  const usageDetailLine = [
    routedModelDetail,
    turnThinkingDetail,
    formatTurnUsageLine(turn.usage, {
      includeDuration: false,
    }),
  ].filter(Boolean).join(" · ");
  const creditValue =
    formatCredits(turn.usage?.credits) ||
    (typeof turn.usage?.cost === "number" && turn.usage.cost > 0
      ? `${turn.usage.cost}x`
      : "");
  const creditLine =
    creditValue && usageModels.length > 1 && typeof turn.usage?.credits === "number"
      ? `总 ${creditValue}`
      : creditValue;
  const completedClock = turn.state === "running" || !turn.completedAt
    ? ""
    : formatClockHm(turn.completedAt);
  const turnFooterLine = [turnIdentityLine, creditLine, completedClock]
    .filter(Boolean)
    .join(" · ");
  const modelMismatch = resolveTurnModelMismatch(turn, { fusionRouter });
  const thinkingMismatch = resolveTurnThinkingMismatch(turn);
  const hasUsageDetails = Boolean(usageDetailLine || multiModelDetail || promotion);
  const showUsageDetails = hasUsageDetails && (usageDetailsHovered || usageDetailsPinned);

  return (
    <View
      style={{
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 16,
        gap: 12,
      }}
      testID={`vsc-turn-${idx}`}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          paddingBottom: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <SelectableOutputText
            text={turnNumberRelative ? `近期第 ${turnNumber} 轮` : `第 ${turnNumber} 轮`}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onSelectionActiveChange}
            style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}
          />
          {turn.startedAt ? (
            <SelectableOutputText
              text={formatClockHm(turn.startedAt)}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
            />
          ) : null}
          {turnStateLabel ? (
            <SelectableOutputText
              text={turnStateLabel}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={{
                fontSize: 12,
                fontWeight: "600",
                color:
                  turn.state === "error"
                    ? theme.colors.statusDanger
                    : turn.state === "running"
                      ? theme.colors.accent
                      : theme.colors.statusWarning,
              }}
            />
          ) : null}
        </View>
        {turn.model ? (
          <SelectableOutputText
            text={formatTurnIdentityWithThinking(turn, provider, { thinkingLabel: routingTierLabel, fusionRouter })}
            testID={`vsc-turn-model-${idx}`}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onSelectionActiveChange}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}
            numberOfLines={1}
          />
        ) : null}
      </View>
      {modelMismatch ? (
        <View
          testID={`vsc-turn-model-mismatch-${idx}`}
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 8,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            backgroundColor: theme.colors.surface2,
            borderLeftWidth: 3,
            borderLeftColor: theme.colors.statusWarning,
          }}
        >
          <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
          <Text style={{ flex: 1, color: theme.colors.statusWarning, fontSize: 12, lineHeight: 17 }}>
            模型未按选择执行：请求{" "}
            <Text style={{ fontWeight: "700" }}>
              {formatModelIdentityForDisplay(modelMismatch.requestedModel)}
            </Text>
            ，宿主实际运行{" "}
            <Text style={{ fontWeight: "700" }}>
              {formatModelIdentityForDisplay(modelMismatch.actualModel)}
            </Text>
            。结果不应被视为指定模型产出。
          </Text>
        </View>
      ) : null}
      {thinkingMismatch ? (
        <View
          testID={`vsc-turn-thinking-mismatch-${idx}`}
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 8,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            backgroundColor: theme.colors.surface2,
            borderLeftWidth: 3,
            borderLeftColor: theme.colors.statusWarning,
          }}
        >
          <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
          <Text style={{ flex: 1, color: theme.colors.statusWarning, fontSize: 12, lineHeight: 17 }}>
            档位未按选择执行：请求{" "}
            <Text style={{ fontWeight: "700" }}>{thinkingMismatch.requestedThinking}</Text>
            ，宿主实际回显{" "}
            <Text style={{ fontWeight: "700" }}>{thinkingMismatch.actualThinking}</Text>
            。结果不应被视为指定档位产出。
          </Text>
        </View>
      ) : null}

      <View
        style={{
          backgroundColor: theme.colors.surface2,
          borderRadius: 10,
          padding: compact ? 10 : 12,
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
            提示词
          </Text>
          {turn.userText ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制提示词"
              testID={`vsc-copy-prompt-${idx}`}
              style={{
                minHeight: MIN_TOUCH_TARGET,
                minWidth: MIN_TOUCH_TARGET,
                paddingHorizontal: 10,
                borderRadius: 8,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
              }}
              onPress={() => onCopyReply(turn.userText, "提示词")}
            >
              <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                复制
              </Text>
            </Pressable>
          ) : null}
        </View>
        {Platform.OS === "ios" ? (
          <SelectableOutputText
            text={shownPrompt || "(空提示)"}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onSelectionActiveChange}
            testID={`vsc-prompt-text-${idx}`}
            style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}
          />
        ) : (
          <Text
            selectable
            testID={`vsc-prompt-text-${idx}`}
            style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}
          >
            {promptParsed?.hasFileLink && onOpenFileLink
            ? promptParsed.segments.map((seg, sIdx) =>
                seg.kind === "file-link" ? (
                  <Text
                    key={`pl-${sIdx}`}
                    accessibilityRole="link"
                    accessibilityLabel={`预览文件 ${seg.ref.displayLabel}`}
                    testID={`vsc-prompt-filelink-${idx}-${sIdx}`}
                    style={{
                      color: theme.colors.accent,
                      textDecorationLine: "underline",
                      fontWeight: "600",
                      ...(seg.isCode ? { fontFamily: MONO_FONT, fontSize: 13 } : {}),
                    }}
                    onPress={() => onOpenFileLink(seg.ref)}
                  >
                    {seg.text}
                  </Text>
                ) : (
                  <Text key={`pt-${sIdx}`}>{seg.text}</Text>
                ),
              )
              : shownPrompt || "(空提示)"}
          </Text>
        )}
        {promptFileChips.length > 0 && onOpenFileLink ? (
          <View
            style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingTop: 2 }}
            testID={`vsc-prompt-file-chips-${idx}`}
          >
            {promptFileChips.slice(0, 8).map((ref, fIdx) => {
              const base = fileBasenameCrossPlatform(ref.path) || ref.displayLabel;
              const lineBadge = formatLineRangeBadge(ref.lineStart, ref.lineEnd);
              return (
                <Pressable
                  key={`pchip-${fIdx}-${ref.path}-${ref.lineStart ?? ""}`}
                  accessibilityRole="button"
                  accessibilityLabel={`预览文件 ${base}${lineBadge ? ` ${lineBadge}` : ""}`}
                  testID={`vsc-prompt-file-chip-${idx}-${fIdx}`}
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    maxWidth: "100%",
                    flexShrink: 1,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                  }}
                  onPress={() => onOpenFileLink(ref)}
                >
                  <Icon name="FileText" size={13} color={theme.colors.accent} />
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1 }}
                    numberOfLines={1}
                  >
                    {base}
                  </Text>
                  {lineBadge ? (
                    <Text
                      style={{
                        color: theme.colors.accent,
                        fontFamily: MONO_FONT,
                        fontSize: 11,
                        fontWeight: "600",
                      }}
                    >
                      {lineBadge}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}
        {promptIsLong ? (
          <Pressable
            accessibilityRole="button"
            style={{ minHeight: MIN_TOUCH_TARGET, justifyContent: "center", alignSelf: "flex-start" }}
            onPress={() => onTogglePrompt(turn.id)}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
              {promptExpanded ? "收起提示词" : "展开完整提示词"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {turn.toolCalls.length > 0 ? (
        <View style={{ gap: 8 }}>
          <View
            style={{
              minHeight: MIN_TOUCH_TARGET,
              paddingLeft: 12,
              paddingVertical: 4,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: failedTools.length > 0 && !replyText ? theme.colors.statusDanger : theme.colors.border,
              backgroundColor: theme.colors.surface2,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <Icon name="Wrench" size={15} color={theme.colors.foregroundMuted} />
              <SelectableOutputText
                text={`工具调用 (${turn.toolCalls.length})${
                  runningTool
                    ? ` · ${runningTool.displayName}`
                    : failedTools.length > 0
                      ? ` · ${failedTools.length} 项失败`
                      : toolGroupSummary
                        ? ` · ${toolGroupSummary}`
                        : ""
                }`}
                selectionColor={theme.colors.accent}
                onSelectionActiveChange={onSelectionActiveChange}
                style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}
                numberOfLines={1}
              />
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: toolsOpen }}
              accessibilityLabel={toolsOpen ? "收起工具详情" : "展开工具详情"}
              testID={`vsc-tools-toggle-${idx}`}
              style={{
                minWidth: MIN_TOUCH_TARGET,
                minHeight: MIN_TOUCH_TARGET,
                paddingHorizontal: 10,
                alignItems: "center",
                justifyContent: "center",
              }}
              onPress={() => onToggleTools(turn.id)}
            >
              <Icon
                name={toolsOpen ? "ChevronDown" : "ChevronRight"}
                size={18}
                color={theme.colors.foregroundMuted}
              />
            </Pressable>
          </View>

          {toolsOpen ? (
            <View style={{ gap: 6, paddingLeft: 4 }} testID={`vsc-tools-list-${idx}`}>
              {visibleToolStart > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  testID={`vsc-tools-show-older-${idx}`}
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                    paddingHorizontal: 10,
                  }}
                  onPress={() =>
                    setVisibleToolCallCount((count) => count + TOOL_CALL_PAGE_SIZE)
                  }
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                    显示更早的工具调用（还有 {visibleToolStart} 条）
                  </Text>
                </Pressable>
              ) : null}
              {toolDetailsQuery.isFetching ? (
                <Text
                  testID={`vsc-tools-loading-${idx}`}
                  style={{ color: theme.colors.foregroundMuted, fontSize: 12, padding: 8 }}
                >
                  正在加载完整工具参数…
                </Text>
              ) : null}
              {toolDetailsQuery.isError ? (
                <Pressable
                  accessibilityRole="button"
                  testID={`vsc-tools-retry-${idx}`}
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: theme.colors.surface2,
                  }}
                  onPress={() => void toolDetailsQuery.refetch()}
                >
                  <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                    完整工具参数加载失败，点击重试
                  </Text>
                </Pressable>
              ) : null}
              {displayedToolCalls.slice(visibleToolStart).map((tc, visibleIdx) => {
                const tIdx = visibleToolStart + visibleIdx;
                const st = toolStatusDisplay(tc.status);
                const symColor =
                  st.tone === "error"
                    ? theme.colors.statusDanger
                    : st.tone === "warn"
                      ? theme.colors.statusWarning
                      : st.tone === "active"
                        ? theme.colors.accent
                        : theme.colors.statusSuccess;
                const toolFileRefs = onOpenFileLink
                  ? [
                      inferToolCallFileTarget(tc),
                      ...(tc.filePaths || [])
                        .map((raw) => parseFileLinkTarget(raw, { explicitLink: true }))
                        .filter((ref): ref is ParsedFileLinkRef => ref !== null),
                    ].filter((ref): ref is ParsedFileLinkRef => ref !== null)
                    .filter(
                      (ref, index, list) =>
                        list.findIndex(
                          (candidate) =>
                            candidate.path === ref.path,
                        ) === index,
                    )
                  : [];
                const detailKey = `${tc.id || tc.name}-${tIdx}`;
                const hasMoreDetail = Boolean(tc.detail && tc.detail !== tc.arg);
                const detailOpen = Boolean(expandedToolDetails[detailKey]);
                const shownArg = detailOpen && tc.detail ? tc.detail : tc.arg || tc.detail || "";
                return (
                  <View
                    key={detailKey}
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 8,
                      paddingVertical: 6,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      backgroundColor: theme.colors.surface0,
                      borderWidth: 1,
                      borderColor: tc.errorMessage ? theme.colors.statusDanger : theme.colors.border,
                    }}
                  >
                    <Text style={{ fontFamily: MONO_FONT, fontSize: 13, fontWeight: "700", marginTop: 1, color: symColor }}>
                      {st.symbol}
                    </Text>
                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <SelectableOutputText
                        text={`${tc.displayName || tc.name} · ${st.label}`}
                        selectionColor={theme.colors.accent}
                        onSelectionActiveChange={onSelectionActiveChange}
                        style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}
                      />
                      {shownArg ? (
                        <SelectableOutputText
                          text={shownArg}
                          selectionColor={theme.colors.accent}
                          onSelectionActiveChange={onSelectionActiveChange}
                          testID={detailOpen ? `vsc-tool-detail-${idx}-${tIdx}` : undefined}
                          style={{ color: theme.colors.foregroundMuted, fontFamily: MONO_FONT, fontSize: 11, lineHeight: 16 }}
                          numberOfLines={detailOpen ? undefined : 2}
                        />
                      ) : null}
                      {tc.errorMessage ? (
                        <SelectableOutputText
                          text={tc.errorMessage}
                          selectionColor={theme.colors.statusDanger}
                          onSelectionActiveChange={onSelectionActiveChange}
                          style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 17 }}
                        />
                      ) : null}
                      {toolFileRefs.length > 0 || hasMoreDetail ? (
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
                          {toolFileRefs.map((toolFileRef, fileIdx) => {
                            const toolFileBadge = formatLineRangeBadge(
                              toolFileRef.lineStart,
                              toolFileRef.lineEnd,
                            );
                            return (
                            <Pressable
                              key={`${toolFileRef.path}-${fileIdx}`}
                              accessibilityRole="button"
                              accessibilityLabel={`预览文件 ${fileBasenameCrossPlatform(toolFileRef.path)}`}
                              testID={`vsc-tool-file-${idx}-${tIdx}-${fileIdx}`}
                              style={{
                                minHeight: MIN_TOUCH_TARGET,
                                maxWidth: "100%",
                                flexShrink: 1,
                                paddingHorizontal: 10,
                                paddingVertical: 6,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 5,
                              }}
                              onPress={() => onOpenFileLink?.(toolFileRef)}
                            >
                              <Icon name="FileText" size={12} color={theme.colors.accent} />
                              <Text
                                style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600", flexShrink: 1 }}
                                numberOfLines={1}
                              >
                                预览 {fileBasenameCrossPlatform(toolFileRef.path)}
                                {toolFileBadge ? ` (${toolFileBadge})` : ""}
                              </Text>
                            </Pressable>
                            );
                          })}
                          {hasMoreDetail ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityState={{ expanded: detailOpen }}
                              testID={`vsc-tool-detail-toggle-${idx}-${tIdx}`}
                              style={{
                                minHeight: MIN_TOUCH_TARGET,
                                paddingHorizontal: 10,
                                paddingVertical: 6,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                                justifyContent: "center",
                              }}
                              onPress={() =>
                                setExpandedToolDetails((prev) => ({
                                  ...prev,
                                  [detailKey]: !prev[detailKey],
                                }))
                              }
                            >
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                                {detailOpen ? "收起详情" : "展开详情"}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      {linkedStages.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }} testID={`vsc-turn-stages-${idx}`}>
          {linkedStages.map((sc) => (
            <Pressable
              key={sc.resource}
              accessibilityRole="button"
              testID={`vsc-turn-stage-btn-${shortIdFromUri(sc.resource)}`}
              style={{
                minHeight: MIN_TOUCH_TARGET,
                maxWidth: "100%",
                flexShrink: 1,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
              onPress={() => onOpenStageChat(sc.resource)}
            >
              <Icon name="GitBranch" size={13} color={theme.colors.accent} />
              <Text
                style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1 }}
                numberOfLines={1}
              >
                查看子阶段：{sc.title}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {turn.inputRequests.length > 0 && !hasGlobalPendingInput
        ? turn.inputRequests.map((req, rIdx) => (
            <View
              key={`req-${rIdx}`}
              style={{
                padding: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.statusWarning,
                backgroundColor: theme.colors.surface0,
                gap: 4,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>等待输入</Text>
              <SelectableOutputText
                text={req}
                selectionColor={theme.colors.accent}
                onSelectionActiveChange={onSelectionActiveChange}
                style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
              />
            </View>
          ))
        : null}

      {turn.errors.map((errMsg, eIdx) => (
        <View
          key={`err-${eIdx}`}
          style={{
            padding: 10,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface0,
            gap: 4,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>执行出错</Text>
          <SelectableOutputText
            text={errMsg}
            selectionColor={theme.colors.statusDanger}
            onSelectionActiveChange={onSelectionActiveChange}
            style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 18 }}
          />
        </View>
      ))}

      {/* Reasoning / thinking section — collapsible, hidden by default unless streaming */}
      {reasoningText ? (
        <View style={{ gap: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={reasoningExpanded ? "收起思考过程" : "查看思考过程"}
            accessibilityState={{ expanded: reasoningExpanded }}
            testID={`vsc-reasoning-toggle-${idx}`}
            style={{
              minHeight: MIN_TOUCH_TARGET,
              paddingHorizontal: 10,
              borderRadius: 8,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              backgroundColor: theme.colors.surface2,
            }}
            onPress={() => onToggleReasoning(turn.id)}
          >
            <Icon
              name="Sparkles"
              size={14}
              color={turn.state === "running" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600", flex: 1 }}>
              {turn.state === "running" ? "💭 正在思考…" : "💭 思考过程"}
            </Text>
            <Icon
              name={reasoningExpanded ? "ChevronUp" : "ChevronDown"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>
          {reasoningExpanded ? (
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderLeftWidth: 3,
                borderLeftColor: theme.colors.accent,
              }}
            >
              <MarkdownView
                markdown={reasoningText}
                mode={viewMode}
                theme={theme}
                compact={true}
                allowNativeHeightFit
                testID={`vsc-reasoning-md-${idx}`}
                onOpenFileLink={onOpenFileLink}
                onSelectionActiveChange={onSelectionActiveChange}
                showFileChips={false}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        {hasIntermediateFinalSplit ? (
          <>
            <View
              testID={`vsc-turn-intermediate-${idx}`}
              style={{
                padding: compact ? 10 : 12,
                borderRadius: 10,
                borderLeftWidth: 3,
                borderLeftColor: theme.colors.foregroundMuted,
                backgroundColor: theme.colors.surface2,
                gap: 8,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "700",
                }}
              >
                中间过程
              </Text>
              <MarkdownView
                markdown={intermediateText}
                mode={viewMode}
                theme={theme}
                compact={compact}
                allowNativeHeightFit
                testID={`vsc-turn-intermediate-md-${idx}`}
                onOpenFileLink={onOpenFileLink}
                onSelectionActiveChange={onSelectionActiveChange}
              />
            </View>
            <View
              testID={`vsc-turn-result-divider-${idx}`}
              style={{
                minHeight: 32,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingVertical: 4,
              }}
            >
              <View
                style={{
                  flex: 1,
                  height: 1,
                  backgroundColor: theme.colors.border,
                }}
              />
              <Text
                style={{
                  color: theme.colors.accent,
                  fontSize: 12,
                  fontWeight: "700",
                }}
              >
                最终结果
              </Text>
              <View
                style={{
                  flex: 1,
                  height: 1,
                  backgroundColor: theme.colors.border,
                }}
              />
            </View>
          </>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
            {hasIntermediateFinalSplit ? "结果与总结" : "助手回复"} (
            {viewMode === "preview" ? "Markdown 预览" : "原始源码"})
          </Text>
          {replyText ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              {onQuoteReply ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="引用回复到追问"
                  testID={`vsc-quote-reply-${idx}`}
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    paddingHorizontal: 8,
                    borderRadius: 8,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                  }}
                  onPress={() => onQuoteReply(displayedReplyText)}
                >
                  <Icon name="CornerDownLeft" size={13} color={theme.colors.foregroundMuted} />
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>引用</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="复制回复内容"
                testID={`vsc-copy-reply-${idx}`}
                style={{
                  minHeight: MIN_TOUCH_TARGET,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 5,
                }}
                onPress={() =>
                  onCopyReply(
                    displayedReplyText,
                    hasIntermediateFinalSplit ? "最终结果" : "回复内容",
                  )
                }
              >
                <Icon name="Copy" size={14} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>复制</Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        {displayedReplyText ? (
          <MarkdownView
            markdown={displayedReplyText}
            mode={viewMode}
            theme={theme}
            compact={compact}
            allowNativeHeightFit
            testID={`vsc-turn-md-${idx}`}
            onOpenFileLink={onOpenFileLink}
            onSelectionActiveChange={onSelectionActiveChange}
          />
        ) : turn.state === "running" ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              padding: 10,
              borderRadius: 10,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.accent,
            }}
            testID={`vsc-turn-runtime-${idx}`}
          >
            <Icon name="Clock" size={15} color={theme.colors.accent} />
            <SelectableOutputText
              text={runtimeActivity}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={{ flex: 1, color: theme.colors.foreground, fontSize: 13 }}
            />
          </View>
        ) : failedTools.length > 0 && failedTools[failedTools.length - 1].errorMessage ? (
          <View
            style={{
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
              backgroundColor: theme.colors.surface0,
              gap: 4,
            }}
          >
            <SelectableOutputText
              text="本轮因工具异常终止（无回复内容）"
              selectionColor={theme.colors.statusDanger}
              onSelectionActiveChange={onSelectionActiveChange}
              style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "700" }}
            />
            <SelectableOutputText
              text={failedTools[failedTools.length - 1].errorMessage!}
              selectionColor={theme.colors.statusDanger}
              onSelectionActiveChange={onSelectionActiveChange}
              style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}
            />
          </View>
        ) : (
          <SelectableOutputText
            text={turn.state === "cancelled" ? "(本轮已中断，未生成文本回复)" : "(本轮暂无文本回复)"}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onSelectionActiveChange}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
          />
        )}

        {replyText && turn.state === "running" && runtimeStatus ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
            }}
            testID={`vsc-turn-runtime-${idx}`}
          >
            <Icon name="Clock" size={13} color={theme.colors.accent} />
            <SelectableOutputText
              text={runtimeActivity}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 12 }}
              numberOfLines={1}
            />
          </View>
        ) : null}
      </View>

      {turnFooterLine || hasUsageDetails ? (
        <View
          testID={`vsc-turn-usage-${idx}`}
          style={{
            paddingTop: 6,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            gap: 0,
          }}
        >
          {turnFooterLine || hasUsageDetails ? (
            <View
              style={{
                position: "relative",
                minHeight: 20,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              {turnFooterLine ? (
                <SelectableOutputText
                  text={turnFooterLine}
                  selectionColor={theme.colors.accent}
                  onSelectionActiveChange={onSelectionActiveChange}
                  testID={`vsc-turn-usage-identity-${idx}`}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: theme.colors.foregroundMuted,
                    fontFamily: MONO_FONT,
                    fontSize: 11,
                    lineHeight: 16,
                  }}
                  numberOfLines={1}
                />
              ) : (
                <View style={{ flex: 1 }} />
              )}
              {hasUsageDetails ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={promotion ? "查看本轮用量和优惠说明" : "查看本轮档位、Token 与调用详情"}
                  accessibilityState={{ expanded: showUsageDetails }}
                  accessibilityHint="桌面悬停查看；手机点按固定或收起"
                  testID={`vsc-turn-usage-details-trigger-${idx}`}
                  hitSlop={6}
                  onHoverIn={() => setUsageDetailsHovered(true)}
                  onHoverOut={() => setUsageDetailsHovered(false)}
                  onFocus={() => setUsageDetailsHovered(true)}
                  onBlur={() => setUsageDetailsHovered(false)}
                  onPress={() => setUsageDetailsPinned((value) => !value)}
                  style={{
                    minWidth: 24,
                    minHeight: 24,
                    borderRadius: 12,
                    paddingHorizontal: promotion ? 5 : 0,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {promotion ? (
                    <Text
                      testID={`vsc-turn-promotion-${idx}`}
                      style={{ color: theme.colors.accent, fontSize: 11 }}
                    >
                      {promotion.badge}
                    </Text>
                  ) : (
                    <Icon
                      name="Info"
                      size={13}
                      color={
                        showUsageDetails
                          ? theme.colors.accent
                          : theme.colors.foregroundMuted
                      }
                    />
                  )}
                </Pressable>
              ) : null}
              {showUsageDetails ? (
                <View
                  testID={`vsc-turn-usage-details-${idx}`}
                  style={{
                    position: "absolute",
                    right: 0,
                    bottom: 28,
                    zIndex: 20,
                    width: compact ? 260 : 320,
                    maxWidth: "90%",
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    gap: 5,
                  }}
                >
                  {usageDetailLine ? (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontFamily: MONO_FONT,
                        fontSize: 11,
                        lineHeight: 17,
                      }}
                    >
                      {usageDetailLine}
                    </Text>
                  ) : null}
                  {multiModelDetail ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 17 }}>
                      {multiModelDetail}
                    </Text>
                  ) : null}
                  {promotion ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 17 }}>
                      {promotion.details.join("\n")}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

type ChatDetailOverlayMap = {
  modelPicker: void;
  toolbarMore: void;
  stagesDrawer: void;
  confirmSend: "send" | "steer" | "queue";
  confirmStop: void;
  confirmRemovePending: PendingMessage;
  confirmDraftOverwrite: void;
  confirmCancelInput: string;
};

const FLOATING_OVERLAY_KINDS = new Set<keyof ChatDetailOverlayMap>([
  "modelPicker",
  "toolbarMore",
  "stagesDrawer",
]);

const LOAD_OLDER_TIMEOUT_MS = 10_000;
const DRAFT_RECONNECT_RETRY_COOLDOWN_MS = 30_000;
const DRAFT_LOAD_RECONNECT_RETRY_COOLDOWN_MS = 5_000;
const DEFERRED_SCROLL_QUIET_MS = 240;

interface ChatDetailScope {
  sessionUri: string;
  chatUri: string | null;
}

const sameChatDetailScope = (a: ChatDetailScope, b: ChatDetailScope): boolean =>
  a.sessionUri === b.sessionUri && a.chatUri === b.chatUri;

const isSameSessionScope = (cur: ChatDetailScope, tok: ChatDetailScope): boolean =>
  cur.sessionUri === tok.sessionUri;

// ─── Main ChatDetail component ──────────────────────────────────────────────

export function ChatDetail({
  theme,
  compact,
  mobileDensity = DEFAULT_MOBILE_DENSITY,
  landscapeKeyboardMode = DEFAULT_LANDSCAPE_KEYBOARD_MODE,
  availableWidth = null,
  bottomInset = null,
  host = null,
  navigation,
  sessionUri,
  initialTitle,
  onBack,
  listPaneCollapsed = null,
  listPaneToggleDisabled = false,
  onToggleListPane,
  onListRefreshNeeded,
  attentionPromptActive = false,
  onInputInteractionActiveChange,
  onRegisterBackHandler,
}: ChatDetailProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const {
    containerRef,
    onContainerLayout,
    onInputFocus,
    keyboardVerticalOffset,
    keyboardVisible,
    keyboardHeight,
  } =
    useMeasuredKeyboardOffset(compact);

  const stopChat = useRpc(stopChatRpc);
  const sendFollowUp = useRpc(sendFollowUpRpc);
  const removePendingRpc = useRpc(removePendingMessageRpc);
  const releaseClientRpc = useRpc(releaseActiveClientRpc);
  const fetchComposeOptions = useRpc(getComposeOptionsRpc);
  const fetchChatDraft = useRpc(getChatDraftRpc);
  const saveChatDraft = useRpc(saveChatDraftRpc);
  const fetchUiState = useRpc(getUiStateRpc);
  const saveUiState = useRpc(saveUiStateRpc);
  const setSessionRead = useRpc(setSessionReadRpc);
  const renameSession = useRpc(renameSessionRpc);
  const setSessionPinned = useRpc(setSessionPinnedRpc);
  const setSessionArchived = useRpc(setSessionArchivedRpc);
  const fetchAgyRunProgress = useRpc(getAgyRunProgressRpc);
  const fetchChatToolDetails = useRpc(getChatToolDetailsRpc);
  const fetchPcFiles = useRpc(listPcFilesRpc);
  const fetchSessionDetailRpc = useRpc(getSessionDetailRpc);
  const fetchSessionDetailRpcRef = useRef(fetchSessionDetailRpc);
  const fetchToolCalls = useCallback(
    async (sessionUri: string, chatUri: string | null, turnId: string) => {
      const result = await fetchChatToolDetails({ sessionUri, chatUri, turnId });
      return result.toolCalls;
    },
    [fetchChatToolDetails],
  );
  const [appStateActive, setAppStateActive] = useState(
    () => (AppState?.currentState ?? "active") === "active",
  );

  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const safeWindowWidth =
    typeof availableWidth === "number" && availableWidth > 0
      ? availableWidth
      : windowWidth > 0
        ? windowWidth
        : 390;
  const safeWindowHeight = Math.max(320, windowHeight || 844);
  const [kavViewportHeight, setKavViewportHeight] = useState(0);
  const handleKavLayout = useCallback((e: LayoutChangeEvent) => {
    const h = e?.nativeEvent?.layout?.height;
    if (typeof h === "number" && Number.isFinite(h) && h > 0) {
      const rounded = Math.round(h);
      setKavViewportHeight((prev) => (Math.abs(prev - rounded) < 1 ? prev : rounded));
    }
  }, []);
  const [chatSelection, setChatSelection] = useState<{
    sessionUri: string;
    chatUri: string | null;
  }>(() => ({ sessionUri, chatUri: null }));
  const selectedChatUri =
    chatSelection.sessionUri === sessionUri ? chatSelection.chatUri : null;
  const setSelectedChatUri = useCallback(
    (nextChatUri: string | null) => {
      setChatSelection({ sessionUri, chatUri: nextChatUri });
    },
    [sessionUri],
  );
  const peerChatsScrollRef = useRef<NativeScrollView>(null);
  const restorePeerChatsScroll = useCallback(() => {
    const x = peekPeerTabScrollPosition(sessionUri);
    if (x <= 0) return;
    peerChatsScrollRef.current?.scrollTo?.({ x, y: 0, animated: false });
  }, [sessionUri]);
  const handlePeerChatsScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      rememberPeerTabScrollPosition(sessionUri, event.nativeEvent.contentOffset.x);
    },
    [sessionUri],
  );
  const [chatFilesSheetOpen, setChatFilesSheetOpen] = useState(false);
  const [chatFilesSearchQuery, setChatFilesSearchQuery] = useState("");
  const [chatFilesRpcQuery, setChatFilesRpcQuery] = useState("");
  useEffect(() => {
    if (!chatFilesSheetOpen) {
      setChatFilesSearchQuery("");
      setChatFilesRpcQuery("");
      return;
    }
    const nextQuery = chatFilesSearchQuery.trim();
    const timer = setTimeout(() => {
      setChatFilesRpcQuery((current) => (current === nextQuery ? current : nextQuery));
    }, 180);
    (timer as { unref?: () => void })?.unref?.();
    return () => clearTimeout(timer);
  }, [chatFilesSheetOpen, chatFilesSearchQuery]);
  const chatFilesQuery = useQuery({
    queryKey: ["vsc-chat-files", sessionUri, selectedChatUri, chatFilesRpcQuery],
    queryFn: () =>
      fetchPcFiles({
        sessionUri,
        chatUri: selectedChatUri,
        limit: 200,
        ...(chatFilesRpcQuery ? { query: chatFilesRpcQuery } : {}),
      }),
    staleTime: 0,
    refetchOnMount: "always",
    enabled: chatFilesSheetOpen,
    placeholderData: (previousData) => previousData,
  });
  const initialReadingKey = makeReadingPositionKey(sessionUri, null);
  const initialSavedReadingPos = peekMemoryReadingPosition(initialReadingKey);
  const scrollRef = useRef<NativeScrollView>(null);
  const scrollRestoreRef = useRef<ScrollRestoreState>(
    createInitialScrollRestoreState(initialSavedReadingPos),
  );
  const restoredProgrammaticEchoRef = useRef<PendingRestoreEcho[]>([]);
  const pendingPrependDeltaHRef = useRef(0);
  const expandedLayoutFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const programmaticScrollRef = useRef<ProgrammaticAnimatedScroll | null>(null);
  const expandedHistoryBaselineRef = useRef<{
    prevTurnCount: number;
    prevTurnOffset: number;
    prevMeasuredHeight: number | null;
  } | null>(null);
  const lastObservedScrollYRef = useRef<number | null>(null);
  const pendingBottomAckRef = useRef<PendingBottomAck | null>(null);
  const nearBottomRef = useRef(initialSavedReadingPos?.mode !== "offset");
  const userDraggingRef = useRef(false);
  const momentumScrollingRef = useRef(false);
  const pendingMomentumUntilMsRef = useRef(0);
  const scrollGestureHandoffTimerRef =
    useRef<ReturnType<typeof setTimeout> | null>(null);
  const acceptedMutationFlushTimerRef =
    useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollEventAtMsRef = useRef(0);
  const scrollGestureActiveRef = useRef(false);
  const pendingInitialScrollRef = useRef(true);
  const pendingScrollModeRef = useRef<"none" | "initial" | "follow">("none");
  const lastMeasuredHeightRef = useRef(0);
  const lastScrolledHeightRef = useRef(0);
  const lastLayoutHeightRef = useRef(0);
  const suppressAutoFollowRef = useRef(false);
  const lastOutputSigRef = useRef("");
  const onListRefreshNeededRef = useRef(onListRefreshNeeded);
  const prevStagesByTurnIdRef = useRef<Record<string, ChatSummary[]>>({});
  const prevAgyProgressRef = useRef<{ fp: string; value: AgyRunProgress | null }>({
    fp: "",
    value: null,
  });
  const agyProgressCacheRef = useRef<{
    runId: string;
    response: Awaited<ReturnType<typeof fetchAgyRunProgress>>;
  } | null>(null);
  const agyProgressDeferredDuringScrollRef = useRef(false);
  const agyManualRefreshRef = useRef(false);
  const agyProgressRefetchRef = useRef<(() => Promise<unknown>) | null>(null);
  const currentAgyRunIdRef = useRef<string | null>(null);
  // Deferred snapshot: during scroll, buffer the latest snapshot and apply
  // on scroll-end to prevent mid-scroll layout shifts (content height changes
  // in streaming turns cause visible jitter on iOS).
  const deferredSnapshotRef = useRef<{
    state: DetailStreamState;
    arrivedWithoutInFlightRead: boolean;
  } | null>(null);
  const flushDeferredAfterGestureRef = useRef<() => void>(() => {});
  const scheduleDeferredScrollReleaseRef = useRef<() => void>(() => {});
  const lastAppliedSnapshotMetaRef = useRef<{
    resource: string;
    chatUri: string | null;
    requestedMaxTurns: number | null;
    snapshotSeq: number | null;
    updatedAtMs: number | null;
  } | null>(null);
  const pendingResyncProbedIdsRef = useRef<Set<string>>(new Set());
  const currentSessionUriRef = useRef(sessionUri);
  const readingKey = makeReadingPositionKey(sessionUri, selectedChatUri);
  const readingKeyRef = useRef(readingKey);
  const fetchUiStateRef = useRef(fetchUiState);
  const saveUiStateRef = useRef(saveUiState);
  const setSessionReadRef = useRef(setSessionRead);
  const { t } = useBridgeTranslation();
  const [localReadOverrideState, setLocalReadOverrideState] = useState<{
    sessionUri: string;
    isRead: boolean;
    modifiedAt: string | null;
  } | null>(null);
  const localReadOverrideStateRef = useRef<{
    sessionUri: string;
    isRead: boolean;
    modifiedAt: string | null;
  } | null>(null);
  const explicitUnreadInVisitRef = useRef<Set<string>>(new Set());
  const explicitUnreadRevisionRef = useRef<Map<string, string | null>>(new Map());
  const initialReadCheckedVisitRef = useRef<Set<string>>(new Set());
  const autoMarkedReadVisitRef = useRef<Set<string>>(new Set());
  const autoReadFailedVisitRef = useRef<Set<string>>(new Set());
  const readToggleSeqRef = useRef<Record<string, number>>({});
  const inFlightReadToggleSeqRef = useRef<Record<string, number>>({});
  const emittingOwnReadSyncRef = useRef(false);
  const [aliasEditorOpen, setAliasEditorOpen] = useState(false);
  const [aliasInputText, setAliasInputText] = useState("");
  const [aliasResetRev, setAliasResetRev] = useState(0);
  const [savedSessionAlias, setSavedSessionAlias] = useState<string>("");
  const [sessionMetadataBusy, setSessionMetadataBusy] = useState(false);
  const [renameEditorOpen, setRenameEditorOpen] = useState(false);
  const [renameInputText, setRenameInputText] = useState("");
  const [renameResetRev, setRenameResetRev] = useState(0);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [toolbarMoreDetailsOpen, setToolbarMoreDetailsOpen] = useState(false);
  const [uiStateSettledKey, setUiStateSettledKey] = useState<string | null>(() =>
    initialSavedReadingPos ? initialReadingKey : null,
  );
  const flushReadingPositionRef = useRef<
    (opts?: { keyOverride?: string; immediate?: boolean; maxTurnsOverride?: number }) => void
  >(() => {});

  const initialMemDraft = getMemoryChatDraft(sessionUri);
  const initialActivePreserved = initialMemDraft?.activePreservedEditId
    ? (initialMemDraft.preservedEdits ?? []).find((p) => p.id === initialMemDraft.activePreservedEditId) ?? null
    : null;

  const requestGuard = useLatestRequestGuard<ChatDetailScope>(
    { sessionUri, chatUri: selectedChatUri },
    sameChatDetailScope,
  );
  const cancelExpandedLayoutFallback = useCallback(() => {
    requestGuard.invalidateChannel("expandedLayoutFallback");
    if (expandedLayoutFallbackTimerRef.current !== null) {
      clearTimeout(expandedLayoutFallbackTimerRef.current);
      expandedLayoutFallbackTimerRef.current = null;
    }
  }, [requestGuard]);
  useEffect(() => {
    return () => {
      cancelExpandedLayoutFallback();
    };
  }, [cancelExpandedLayoutFallback]);
  const [switchingChat, setSwitchingChat] = useState(false);
  const switchingChatRef = useRef(false);
  const [pendingListExpanded, setPendingListExpanded] = useState(false);
  const currentSavedReadingPos = peekMemoryReadingPosition(readingKey);
  const defaultMaxTurnsForReadingKey =
    currentSavedReadingPos?.mode === "offset" &&
    typeof currentSavedReadingPos.maxTurns === "number"
      ? Math.max(DEFAULT_TURNS, Math.min(MAX_LOADABLE_TURNS, currentSavedReadingPos.maxTurns))
      : DEFAULT_TURNS;
  const [maxTurnsState, setMaxTurnsState] = useState<{
    readingKey: string;
    value: number;
  }>(() => ({
    readingKey: initialReadingKey,
    value:
      initialSavedReadingPos?.mode === "offset" && typeof initialSavedReadingPos.maxTurns === "number"
        ? Math.max(DEFAULT_TURNS, Math.min(MAX_LOADABLE_TURNS, initialSavedReadingPos.maxTurns))
        : DEFAULT_TURNS,
  }));
  const maxTurns =
    maxTurnsState.readingKey === readingKey
      ? maxTurnsState.value
      : defaultMaxTurnsForReadingKey;
  const setMaxTurns = useCallback(
    (nextValue: number) => {
      setMaxTurnsState({ readingKey, value: nextValue });
    },
    [readingKey],
  );
  const maxTurnsRef = useRef(maxTurns);
  const committedMaxTurnsRef = useRef(maxTurns);
  const activeSubMaxTurnsRef = useRef(maxTurns);
  const [loadingOlderTurns, setLoadingOlderTurns] = useState(false);
  const [loadOlderFailed, setLoadOlderFailed] = useState(false);
  const loadOlderRetryNonceRef = useRef<number | null>(null);
  const loadingOlderRef = useRef<{
    targetMaxTurns: number;
    prevTurnOffset: number;
    prevTurnCount: number;
  } | null>(null);
  const [nonce, setNonce] = useState(0);
  const nonceRef = useRef(0);
  const retryDraftAfterReconnectRef = useRef(false);
  const lastDraftReconnectRetryAtRef = useRef(0);
  const retryDraftLoadAfterReconnectRef = useRef(false);
  const lastDraftLoadReconnectRetryAtRef = useRef(0);
  const draftLoadRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftLoadInFlightRef = useRef(false);
  const loadedDiskDraftRef = useRef<ChatDraft | null>(null);
  const draftLoadErrorRef = useRef<ClassifiedDraftLoadError | null>(null);
  const fetchChatDraftRef = useRef(fetchChatDraft);
  const followUpModelRef = useRef<string | null>(null);
  const followUpModelExplicitRef = useRef<boolean>(false);
  const blockedModelsRef = useRef<string[] | undefined>(undefined);
  const subscriptionStatusRef = useRef<string>("connecting");
  const runChatDraftLoadRef = useRef<
    (targetSessionUri: string, opts?: { allowAutoRetry?: boolean; manual?: boolean }) => void
  >(() => {});
  const bumpNonce = useCallback((isLoadOlderRetry = false) => {
    const next = nonceRef.current + 1;
    nonceRef.current = next;
    if (isLoadOlderRetry) {
      loadOlderRetryNonceRef.current = next;
    }
    setNonce(next);
  }, []);
  const [viewMode, setViewMode] = useState<MarkdownDisplayMode>("preview");
  const [streamState, setStreamState] = useState<DetailStreamState>(INITIAL_DETAIL_STATE);
  const streamStateRef = useRef<DetailStreamState>(INITIAL_DETAIL_STATE);
  const [openingPreview, setOpeningPreview] = useState<{ watchId: string; preview: ChatPreview } | null>(null);
  const [slowOpening, setSlowOpening] = useState(false);
  const wireSnapshotRef = useRef<Extract<ChatWatchEvent, { type: "snapshot" }> | null>(null);
  const recoveringWireRef = useRef<string | null>(null);
  const [wireRecovering, setWireRecovering] = useState(false);
  const [settledEmptyTurnsKey, setSettledEmptyTurnsKey] = useState<string | null>(null);
  const [hasUnreadOutput, setHasUnreadOutput] = useState(false);
  const [isNearBottom, setIsNearBottom] = useState(() => initialSavedReadingPos?.mode !== "offset");
  const [scrollGestureActive, setScrollGestureActive] = useState(false);
  const [collapsedBarWidth, setCollapsedBarWidth] = useState<number | null>(null);

  // Per-turn UI toggles & in-chat file preview / search
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({});
  const [expandedReasoning, setExpandedReasoning] = useState<Record<string, boolean>>({});
  const [filePreviewTarget, setFilePreviewTarget] = useState<ParsedFileLinkRef | null>(null);
  const [pcReaderFile, setPcReaderFile] = useState<PcFileItem | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResetRev, setSearchResetRev] = useState(0);
  const [searchMatchIndex, setSearchMatchIndex] = useState(0);
  const searchTurnLayoutYsRef = useRef<Map<string, number>>(new Map());
  const pendingSearchScrollTurnIdRef = useRef<string | null>(null);
  const searchScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filePreviewOpenRef = useRef(false);
  const pcReaderOpenRef = useRef(false);
  const chatFilesSheetOpenRef = useRef(false);
  const searchOpenRef = useRef(false);
  useLayoutEffect(() => {
    filePreviewOpenRef.current = filePreviewTarget !== null;
    pcReaderOpenRef.current = pcReaderFile !== null;
    chatFilesSheetOpenRef.current = chatFilesSheetOpen;
    searchOpenRef.current = searchOpen;
  }, [chatFilesSheetOpen, filePreviewTarget, pcReaderFile, searchOpen]);
  useEffect(() => {
    return () => {
      if (searchScrollTimerRef.current !== null) {
        clearTimeout(searchScrollTimerRef.current);
        searchScrollTimerRef.current = null;
      }
    };
  }, []);

  // Follow-up / Steer / Queue composer state + per-chat draft persistence
  const [composerOpen, setComposerOpen] = useState(() =>
    Boolean(
      initialActivePreserved?.text.trim() ||
        initialMemDraft?.prompt?.trim(),
    ),
  );
  const composerOpenRef = useRef(false);
  const composerMountId = useId();
  const composerInteractionEpochRef = useRef(0);
  const followUpCompositionActiveRef = useRef(false);
  useLayoutEffect(() => {
    if (composerOpen && !composerOpenRef.current) {
      composerInteractionEpochRef.current += 1;
    }
    composerOpenRef.current = composerOpen;
  }, [composerOpen]);
  const [followUpPrompt, setFollowUpPrompt] = useState(
    () => initialActivePreserved?.text ?? initialMemDraft?.prompt ?? "",
  );
  const [followUpImageAttachments, setFollowUpImageAttachments] = useState<MessageAttachment[]>([]);
  useEffect(() => {
    setFollowUpImageAttachments([]);
  }, [sessionUri]);
  const [followUpModel, setFollowUpModel] = useState<string | null>(() =>
    initialActivePreserved ? (initialActivePreserved.model ?? null) : (initialMemDraft?.model ?? null),
  );
  // Track whether the model was explicitly chosen by the user (vs inherited from
  // the chat's last turn).  When the user picks a model on mobile Paseo and the
  // bridge sends it, the explicit flag must survive send-completion draft clears
  // and the model-overwrite useEffect so the next follow-up still carries the
  // user's intent — even if Copilot silently rerouted the last turn.
  const [followUpModelExplicit, setFollowUpModelExplicit] = useState<boolean>(() =>
    Boolean(initialActivePreserved?.model ?? initialMemDraft?.model),
  );
  const [followUpThinking, setFollowUpThinking] = useState<string | null>(() =>
    initialActivePreserved ? (initialActivePreserved.thinking ?? null) : (initialMemDraft?.thinking ?? null),
  );
  const [followUpThinkingExplicit, setFollowUpThinkingExplicit] = useState<boolean>(() =>
    isDraftThinkingExplicit(initialActivePreserved ?? initialMemDraft),
  );
  const [inputDrafts, setInputDrafts] = useState<Record<string, Record<string, QuestionDraftState>>>(
    () => initialMemDraft?.inputDrafts ?? {},
  );
  const [savedInputDraftsExpanded, setSavedInputDraftsExpanded] = useState(false);
  const [draftRestoredNotice, setDraftRestoredNotice] = useState(() =>
    Boolean(
      initialActivePreserved?.text.trim() ||
        initialMemDraft?.prompt?.trim(),
    ),
  );
  const [followUpResetRev, setFollowUpResetRev] = useState(0);
  const [modelQuery, setModelQuery] = useState("");
  const [modelQueryRev, setModelQueryRev] = useState(0);

  // Unified pure-function optimistic pending-queue state machine:
  const [pendingQueueState, setPendingQueueState] = useState<PendingQueueMachineState>(
    EMPTY_PENDING_QUEUE_STATE,
  );
  const pendingQueueStateRef = useRef<PendingQueueMachineState>(EMPTY_PENDING_QUEUE_STATE);
  const [queueClockMs, setQueueClockMs] = useState<number>(() => Date.now());
  const [queueTimerTick, setQueueTimerTick] = useState(0);
  const dispatchPendingQueue = useCallback((event: PendingQueueMachineEvent) => {
    const prev = pendingQueueStateRef.current;
    const next = reducePendingQueueState(prev, event);
    if (next === prev) return;
    pendingQueueStateRef.current = next;
    setPendingQueueState(next);
    setQueueClockMs(Date.now());
  }, []);

  const [editingPending, setEditingPending] = useState<PendingMessage | null>(null);
  const [draftSaveWarning, setDraftSaveWarning] = useState<ChatDraftSaveWarning | null>(() =>
    getMemoryDraftSaveWarning(sessionUri),
  );
  const [draftLoadError, setDraftLoadError] = useState<ClassifiedDraftLoadError | null>(null);
  const [draftLoadRetrying, setDraftLoadRetrying] = useState(false);

  // Derive session detail & chat topology BEFORE `useExclusiveOverlay` so every overlay's
  // availability guard is 100% isomorphic with its JSX mount condition (zero ghost backdrops).
  const detail = streamState.detail;
  const knownChatFileCount = useMemo(() => {
    const paths = new Set<string>();
    for (const turn of detail?.turns ?? []) {
      for (const tool of turn.toolCalls) {
        if (tool.filePath) paths.add(tool.filePath);
        for (const filePath of tool.filePaths ?? []) paths.add(filePath);
      }
    }
    return paths.size;
  }, [detail?.turns]);
  const loadedChatFileCount =
    chatFilesQuery.data?.groups?.reduce(
      (sum, group) => sum + (Array.isArray(group.items) ? group.items.length : 0),
      0,
    ) ?? 0;
  const chatFileCount = Math.max(knownChatFileCount, loadedChatFileCount);
  const chatFileCountLabel = chatFilesQuery.data
    ? String(loadedChatFileCount)
    : chatFileCount > 0
      ? "…"
      : "";
  const readOnlyDetail = streamState.fallback || wireRecovering;
  useEffect(() => {
    if (!readOnlyDetail) return;
    setRenameEditorOpen(false);
    setArchiveConfirmOpen(false);
  }, [readOnlyDetail]);
  const detailTurnCount = detail?.turns.length ?? -1;
  useEffect(() => {
    if (detailTurnCount !== 0 || switchingChat) {
      setSettledEmptyTurnsKey((previous) => (previous === null ? previous : null));
      return;
    }
    const targetKey = readingKey;
    const timer = setTimeout(() => {
      setSettledEmptyTurnsKey(targetKey);
    }, EMPTY_TURN_SNAPSHOT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [detailTurnCount, readingKey, switchingChat]);
  const awaitingInitialTurnSnapshot =
    detailTurnCount === 0 &&
    settledEmptyTurnsKey !== readingKey &&
    !streamState.disconnectedReason;
  const recoverableInputDraftGroups = useMemo(() => {
    const activeRequestIds = new Set(
      (detail?.inputNeeded ?? [])
        .map((item) => item.requestId)
        .filter((value): value is string => Boolean(value)),
    );
    return Object.entries(inputDrafts)
      .filter(([requestId]) => !activeRequestIds.has(requestId))
      .map(([requestId, questions]) => ({
        requestId,
        questions: Object.entries(questions ?? {})
          .map(([questionId, state]) => ({
            questionId,
            preview: formatQuestionDraftPreview(state),
          }))
          .filter((item) => Boolean(item.preview)),
      }))
      .filter((group) => group.questions.length > 0);
  }, [detail?.inputNeeded, inputDrafts]);
  const isTurnRunning =
    detail?.statusKey === "running" ||
    detail?.statusKey === "input" ||
    Boolean(detail?.turns.some((t) => t.state === "running"));
  const inlineOutboundConfirmation = useInlineActionConfirmation<"send">({
    resetKey: [
      sessionUri,
      selectedChatUri ?? "",
      composerOpen ? "composer-open" : "composer-closed",
      isTurnRunning ? "turn-running" : "turn-idle",
      editingPending?.id ?? "",
      followUpPrompt,
      followUpModel ?? "",
      followUpThinking ?? "",
      followUpImageAttachments.map((attachment) => attachment.id).join(","),
    ].join("\0"),
  });

  // Partition main/peer chats vs read-only subagent/stage passes (Item 8!)
  // Structurally preserve per-turn `stagesByTurnId[turnId]` array references so
  // completed TurnCard instances remain memoized when the active turn streams.
  // Pure during render: commits `prevStagesByTurnIdRef` in `useLayoutEffect`.
  const partitionedChats = useMemo(() => {
    if (!detail) {
      return { defaultChat: null, peerChats: [], stageChats: [], stagesByTurnId: {} as Record<string, ChatSummary[]> };
    }
    const raw = partitionSessionChats(detail.chats, detail.defaultChat, detail.turns);
    const prevMap = prevStagesByTurnIdRef.current;
    const stableStagesByTurnId: Record<string, ChatSummary[]> = {};
    for (const [turnId, list] of Object.entries(raw.stagesByTurnId)) {
      const prevList = prevMap[turnId];
      if (
        prevList &&
        prevList.length === list.length &&
        prevList.every((item, idx) => item === list[idx])
      ) {
        stableStagesByTurnId[turnId] = prevList;
      } else {
        stableStagesByTurnId[turnId] = list;
      }
    }
    return {
      ...raw,
      stagesByTurnId: stableStagesByTurnId,
    };
  }, [detail?.chats, detail?.defaultChat, detail?.turns]);
  useLayoutEffect(() => {
    prevStagesByTurnIdRef.current = partitionedChats.stagesByTurnId;
  }, [partitionedChats.stagesByTurnId]);

  const currentChatMeta = useMemo(() => {
    if (!detail) return null;
    return detail.chats.find((c) => c.resource === detail.chatUri) ?? null;
  }, [detail?.chats, detail?.chatUri]);

  const isViewingStageChat = Boolean(
    detail &&
      currentChatMeta &&
      partitionedChats.defaultChat &&
      currentChatMeta.resource !== partitionedChats.defaultChat.resource &&
      (currentChatMeta.originKind === "tool" || currentChatMeta.interactivity === "read-only"),
  );

  // Unified mutually-exclusive overlay & confirmation controller with centralized
  // availability guards: if ANY precondition becomes false (e.g. `streamState.fallback`,
  // `!composerOpen`, `isViewingStageChat`, `!isTurnRunning`, consumed pending/input item,
  // or session/chat switch), `overlay.active` and `overlay.hasVisibleBackdrop` flip to
  // `null`/`false` synchronously in the SAME render AND clean up `rawActive` so later
  // recovery can NEVER resurrect a stale overlay or leave a ghost `DismissBackdrop`.
  const compactRef = useRef(compact);
  const overlayAvailability = useMemo<Record<keyof ChatDetailOverlayMap, boolean>>(
    () => ({
      modelPicker: Boolean(detail) && !readOnlyDetail && !isViewingStageChat && composerOpen,
      toolbarMore: true,
      stagesDrawer: Boolean(detail) && partitionedChats.stageChats.length > 0,
      confirmSend:
        Boolean(detail) &&
        !readOnlyDetail &&
        !isViewingStageChat &&
        composerOpen &&
        !editingPending,
      confirmStop: Boolean(detail) && !readOnlyDetail && isTurnRunning,
      confirmRemovePending:
        Boolean(detail) &&
        !readOnlyDetail &&
        !isViewingStageChat &&
        (detail?.pendingMessages?.length ?? 0) > 0,
      confirmDraftOverwrite:
        Boolean(detail) &&
        !readOnlyDetail &&
        !isViewingStageChat &&
        Boolean(draftSaveWarning && draftSaveWarning.kind !== "error"),
      confirmCancelInput:
        Boolean(detail) && !readOnlyDetail && (detail?.inputNeeded?.length ?? 0) > 0,
    }),
    [
      detail,
      readOnlyDetail,
      isViewingStageChat,
      composerOpen,
      compact,
      partitionedChats.stageChats.length,
      editingPending,
      isTurnRunning,
      draftSaveWarning,
    ],
  );
  const [inputFocused, setInputFocused] = useState(false);
  const [answerInputFocused, setAnswerInputFocused] = useState(false);
  const [answerKeyboardAction, setAnswerKeyboardAction] =
    useState<AnswerKeyboardAction | null>(null);
  const [modelSearchFocused, setModelSearchFocused] = useState(false);
  const inputFocusedRef = useRef(false);
  const answerInputFocusedRef = useRef(false);
  const focusedAnswerInputRef = useRef<ImeSafeTextInputHandle | null>(null);
  const answerRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modelSearchFocusedRef = useRef(false);
  const keyboardVisibleRef = useRef(keyboardVisible);
  const modelPickerKeyboardDismissedRef = useRef(false);
  const modelPickerOpenRef = useRef(false);
  useLayoutEffect(() => {
    keyboardVisibleRef.current = keyboardVisible;
  }, [keyboardVisible]);

  const dismissModelPickerKeyboardIfNeeded = useCallback(() => {
    if (inputFocusedRef.current || answerInputFocusedRef.current) return;
    const hadSearchFocus = modelSearchFocusedRef.current;
    if (hadSearchFocus) {
      modelSearchFocusedRef.current = false;
      setModelSearchFocused(false);
    }
    if (hadSearchFocus || keyboardVisibleRef.current) {
      modelPickerKeyboardDismissedRef.current = true;
      Keyboard.dismiss();
    }
  }, []);

  const overlay = useExclusiveOverlay<ChatDetailOverlayMap>(
    `${sessionUri}\0${selectedChatUri ?? ""}`,
    {
      availability: overlayAvailability,
      backdropKinds: FLOATING_OVERLAY_KINDS,
      isEntryValid: (entry) => {
        if (entry.kind === "confirmRemovePending") {
          return Boolean(detail?.pendingMessages?.some((pm) => pm.id === entry.payload.id));
        }
        if (entry.kind === "confirmCancelInput") {
          return Boolean(
            detail?.inputNeeded?.some((it) => (it.requestId || it.id) === entry.payload),
          );
        }
        return true;
      },
      onTransition: (prev, next) => {
        if (next?.kind === "modelPicker" && prev?.kind !== "modelPicker") {
          modelPickerKeyboardDismissedRef.current = false;
        }
        if (prev?.kind === "modelPicker" && next?.kind !== "modelPicker") {
          const hadSearchFocus = modelSearchFocusedRef.current;
          modelSearchFocusedRef.current = false;
          setModelSearchFocused(false);
          setModelQuery("");
          setModelQueryRev((n) => n + 1);
          const alreadyDismissed = modelPickerKeyboardDismissedRef.current;
          modelPickerKeyboardDismissedRef.current = false;
          if (
            !alreadyDismissed &&
            !inputFocusedRef.current &&
            !answerInputFocusedRef.current &&
            (hadSearchFocus || keyboardVisibleRef.current)
          ) {
            Keyboard.dismiss();
          }
        }
        if (
          next &&
          (next.kind === "modelPicker" ||
            next.kind === "toolbarMore" ||
            (compactRef.current && next.kind === "stagesDrawer"))
        ) {
          setPendingListExpanded(false);
        }
      },
    },
  );
  const {
    open: openOverlay,
    close: closeOverlay,
    dismissMatching: dismissOverlaysMatching,
    dismissAll: dismissAllOverlays,
  } = overlay;
  const isModelPickerActive = overlay.isOpen("modelPicker");
  useLayoutEffect(() => {
    modelPickerOpenRef.current = isModelPickerActive;
  }, [isModelPickerActive]);

  const closeModelPicker = useCallback(() => {
    if (modelPickerOpenRef.current) {
      dismissModelPickerKeyboardIfNeeded();
    }
    closeOverlay("modelPicker");
  }, [closeOverlay, dismissModelPickerKeyboardIfNeeded]);

  const dismissFloatingOverlays = useCallback(() => {
    if (modelPickerOpenRef.current) {
      dismissModelPickerKeyboardIfNeeded();
    }
    dismissOverlaysMatching((entry) => FLOATING_OVERLAY_KINDS.has(entry.kind));
  }, [dismissOverlaysMatching, dismissModelPickerKeyboardIfNeeded]);

  const dismissAllTransientOverlays = dismissFloatingOverlays;

  const handleConfirmingCancelInputChange = useCallback(
    (itemId: string, open: boolean) => {
      if (open) {
        openOverlay("confirmCancelInput", itemId);
      } else {
        dismissOverlaysMatching(
          (entry) => entry.kind === "confirmCancelInput" && entry.payload === itemId,
        );
      }
    },
    [openOverlay, dismissOverlaysMatching],
  );

  const [removeRequestId, setRemoveRequestId] = useState<string>(() => createClientRequestId("rmq"));
  // Medium-4: Pure read in useState initializer (no Map.delete/set during render).
  const [removedPendingRecords, setRemovedPendingRecords] = useState<RemovedPendingRecord[]>(() =>
    peekActiveRemovedPendingRecords(sessionUri),
  );
  const [removedPendingExpanded, setRemovedPendingExpanded] = useState(false);
  const [removedAutoRevealedIds, setRemovedAutoRevealedIds] = useState<Record<string, boolean>>({});
  const [preservedListExpanded, setPreservedListExpanded] = useState(false);
  const [preservedBannerActionsOpen, setPreservedBannerActionsOpen] = useState(false);
  const [confirmDiscardPreservedId, setConfirmDiscardPreservedId] = useState<string | null>(null);
  const [sourcePending, setSourcePending] = useState<PendingMessageOrigin | null>(
    () => initialMemDraft?.sourcePending ?? null,
  );
  const [preservedEdits, setPreservedEdits] = useState<PreservedQueueEdit[]>(
    () => initialMemDraft?.preservedEdits ?? [],
  );
  const [conflictSnapshots, setConflictSnapshots] = useState<PreservedChatDraftSnapshot[]>(
    () => initialMemDraft?.conflictSnapshots ?? [],
  );
  const [activePreservedEditId, setActivePreservedEditId] = useState<string | null>(
    () => initialActivePreserved?.id ?? null,
  );
  const [convertedEditNotice, setConvertedEditNotice] = useState<{
    kind: "still_queued" | "consumed";
    pendingId: string;
    pendingKind: "steering" | "queued";
    message: string;
  } | null>(null);
  const [duplicateExecutionWarning, setDuplicateExecutionWarning] = useState<string | null>(null);
  useEffect(
    () => () => {
      dismissAutoRemovedPendingRecords(sessionUri);
    },
    [sessionUri],
  );
  const [isFollowUpSelecting, setIsFollowUpSelecting] = useState(false);
  const [isInnerInputSelecting, setIsInnerInputSelecting] = useState(false);
  const [isInnerOutputSelecting, setIsInnerOutputSelecting] = useState(false);
  const followUpSelectingRef = useRef(false);
  const innerInputSelectingRef = useRef(false);
  const innerOutputSelectingCountRef = useRef(0);
  const textSelectingRef = useRef(false);
  const recomputeTextSelectingRef = useCallback((): boolean => {
    const active =
      followUpSelectingRef.current ||
      innerInputSelectingRef.current ||
      innerOutputSelectingCountRef.current > 0;
    textSelectingRef.current = active;
    return active;
  }, []);
  const handleFollowUpSelectionActiveChange = useCallback(
    (active: boolean) => {
      followUpSelectingRef.current = active;
      const stillSelecting = recomputeTextSelectingRef();
      setIsFollowUpSelecting(active);
      if (!active && !stillSelecting) {
        flushDeferredAfterGestureRef.current();
      }
    },
    [recomputeTextSelectingRef],
  );
  const handleInnerInputSelectionActiveChange = useCallback(
    (active: boolean) => {
      innerInputSelectingRef.current = active;
      const stillSelecting = recomputeTextSelectingRef();
      setIsInnerInputSelecting(active);
      if (!active && !stillSelecting) {
        flushDeferredAfterGestureRef.current();
      }
    },
    [recomputeTextSelectingRef],
  );
  const handleInnerOutputSelectionActiveChange = useCallback(
    (active: boolean) => {
      innerOutputSelectingCountRef.current = active
        ? innerOutputSelectingCountRef.current + 1
        : Math.max(0, innerOutputSelectingCountRef.current - 1);
      setIsInnerOutputSelecting(innerOutputSelectingCountRef.current > 0);
      const stillSelecting = recomputeTextSelectingRef();
      if (!active && !stillSelecting) {
        flushDeferredAfterGestureRef.current();
      }
    },
    [recomputeTextSelectingRef],
  );
  const {
    isActiveNow: isTextInputInteractionActiveNow,
    markActivity: markTextInputInteractionActivity,
    endInteraction: endTextInputInteraction,
    setCompositionActive: setTextInputCompositionActive,
  } = useTextInputInteractionFence({
    onRelease: () => {
      flushDeferredAfterGestureRef.current();
    },
  });
  const textInputInteractionProps = useMemo(
    () => ({
      onInteractionActivity: markTextInputInteractionActivity,
      onInteractionEnd: endTextInputInteraction,
      onCompositionActiveChange: setTextInputCompositionActive,
    }),
    [
      endTextInputInteraction,
      markTextInputInteractionActivity,
      setTextInputCompositionActive,
    ],
  );
  const markFollowUpInputActivity = useCallback(() => {
    composerInteractionEpochRef.current += 1;
    markTextInputInteractionActivity();
  }, [markTextInputInteractionActivity]);
  const markFollowUpCompositionActive = useCallback(
    (active: boolean) => {
      followUpCompositionActiveRef.current = active;
      if (active) {
        composerInteractionEpochRef.current += 1;
      }
      setTextInputCompositionActive(active);
    },
    [setTextInputCompositionActive],
  );
  const followUpTextInputInteractionProps = useMemo(
    () => ({
      ...textInputInteractionProps,
      onInteractionActivity: markFollowUpInputActivity,
      onCompositionActiveChange: markFollowUpCompositionActive,
    }),
    [
      markFollowUpInputActivity,
      markFollowUpCompositionActive,
      textInputInteractionProps,
    ],
  );
  const isTextInputScrollGuardActiveNow = useCallback(
    () =>
      isTextInputInteractionActiveNow() ||
      inputFocusedRef.current ||
      answerInputFocusedRef.current ||
      modelSearchFocusedRef.current,
    [isTextInputInteractionActiveNow],
  );
  const clearScrollGestureHandoffTimer = useCallback(() => {
    if (scrollGestureHandoffTimerRef.current !== null) {
      clearTimeout(scrollGestureHandoffTimerRef.current);
      scrollGestureHandoffTimerRef.current = null;
    }
  }, []);
  const clearAcceptedMutationFlushTimer = useCallback(() => {
    if (acceptedMutationFlushTimerRef.current !== null) {
      clearTimeout(acceptedMutationFlushTimerRef.current);
      acceptedMutationFlushTimerRef.current = null;
    }
  }, []);
  const setScrollGestureActiveNow = useCallback((active: boolean) => {
    scrollGestureActiveRef.current = active;
    setScrollGestureActive((previous) => (previous === active ? previous : active));
  }, []);
  const isScrollInteractionActiveNow = useCallback(
    () =>
      scrollGestureActiveRef.current ||
      userDraggingRef.current ||
      momentumScrollingRef.current ||
      Date.now() < pendingMomentumUntilMsRef.current,
    [],
  );
  useEffect(
    () => () => {
      clearScrollGestureHandoffTimer();
      clearAcceptedMutationFlushTimer();
      scrollGestureActiveRef.current = false;
    },
    [clearAcceptedMutationFlushTimer, clearScrollGestureHandoffTimer],
  );
  const prevKeyboardVisibleRef = useRef(keyboardVisible);
  useEffect(() => {
    const wasVisible = prevKeyboardVisibleRef.current;
    prevKeyboardVisibleRef.current = keyboardVisible;
    // On Android/iOS, dismissing the soft keyboard via system button or drag often
    // hides the keyboard without firing TextInput.onBlur; reset focus flags so the
    // header, compact banners, and BackHandler never stay stuck in keyboard mode.
    if (wasVisible && !keyboardVisible) {
      inputFocusedRef.current = false;
      answerInputFocusedRef.current = false;
      focusedAnswerInputRef.current = null;
      modelSearchFocusedRef.current = false;
      setInputFocused(false);
      setAnswerInputFocused(false);
      setModelSearchFocused(false);
      endTextInputInteraction();
    }
  }, [endTextInputInteraction, keyboardVisible]);
  const anyInputFocused = inputFocused || answerInputFocused || modelSearchFocused;
  const isKeyboardActive = resolveSoftKeyboardActive({
    keyboardVisible,
    inputFocused: anyInputFocused,
  });
  const composerRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleKeepRecentOutputVisible = useCallback((delayMs = 0) => {
    if (composerRevealTimerRef.current !== null) {
      clearTimeout(composerRevealTimerRef.current);
    }
    composerRevealTimerRef.current = setTimeout(() => {
      composerRevealTimerRef.current = null;
      if (
        !nearBottomRef.current ||
        answerInputFocusedRef.current ||
        textSelectingRef.current ||
        isScrollInteractionActiveNow() ||
        isTextInputScrollGuardActiveNow()
      ) {
        return;
      }
      scrollRef.current?.scrollToEnd?.({ animated: true });
    }, Math.max(0, delayMs));
  }, [isScrollInteractionActiveNow, isTextInputScrollGuardActiveNow]);
  useEffect(() => {
    if (isKeyboardActive && inputFocused && composerOpen) {
      scheduleKeepRecentOutputVisible(120);
    }
  }, [
    composerOpen,
    inputFocused,
    isKeyboardActive,
    kavViewportHeight,
    scheduleKeepRecentOutputVisible,
  ]);
  useEffect(() => {
    return () => {
      if (composerRevealTimerRef.current !== null) {
        clearTimeout(composerRevealTimerRef.current);
        composerRevealTimerRef.current = null;
      }
    };
  }, []);
  const onInputInteractionActiveChangeRef = useRef(onInputInteractionActiveChange);
  const isInputInteractionActive =
    isKeyboardActive || isFollowUpSelecting || isInnerInputSelecting;
  useEffect(() => {
    onInputInteractionActiveChangeRef.current?.(isInputInteractionActive);
  }, [isInputInteractionActive]);
  useEffect(() => {
    return () => {
      onInputInteractionActiveChangeRef.current?.(false);
    };
  }, []);
  const sendTargetKey = `${sessionUri}\0${selectedChatUri ?? ""}`;
  const [sendRequestIdsByTarget, setSendRequestIdsByTarget] = useState<Record<string, string>>(
    () => ({
      [`${sessionUri}\0`]: createClientRequestId("send"),
    }),
  );
  const sendRequestIdsByTargetRef = useRef<Record<string, string>>(sendRequestIdsByTarget);
  const [sendError, setSendError] = useState<string | null>(null);
  type UncertainSendRecord = Omit<TrackedFollowUpSubmission, "phase"> & {
    token?: RequestToken<ChatDetailScope, { sentRawPrompt: string }>;
    phase: "checking" | "unconfirmed";
  };
  const [uncertainSendsByTarget, setUncertainSendsByTarget] = useState<
    Record<string, UncertainSendRecord>
  >(() => getUncertainSubmissionsByTargetForSession(sessionUri) as Record<string, UncertainSendRecord>);
  const uncertainSendsByTargetRef = useRef<Record<string, UncertainSendRecord>>(
    uncertainSendsByTarget,
  );
  const reconciledUncertainReqIdsRef = useRef<Set<string>>(new Set());
  const uncertainSend = uncertainSendsByTarget[sendTargetKey] ?? null;
  const isUncertainSendBlockingCurrentDraft = Boolean(uncertainSend);

  const rotateSendRequestIdForTarget = useCallback(
    (targetKey: string, onlyIfBaseMatches?: string) => {
      const current = sendRequestIdsByTargetRef.current;
      if (onlyIfBaseMatches !== undefined && current[targetKey] !== onlyIfBaseMatches) {
        return;
      }
      const nextId = createClientRequestId("send");
      const protectedKeys = new Set(Object.keys(uncertainSendsByTargetRef.current));
      const nextRef: Record<string, string> = { ...current, [targetKey]: nextId };
      const refKeys = Object.keys(nextRef);
      if (refKeys.length > 32) {
        const trimmed: Record<string, string> = {};
        let kept = 0;
        for (let i = refKeys.length - 1; i >= 0; i -= 1) {
          const k = refKeys[i];
          if (k === targetKey || protectedKeys.has(k) || kept < 32) {
            trimmed[k] = nextRef[k];
            kept += 1;
          }
        }
        sendRequestIdsByTargetRef.current = trimmed;
      } else {
        sendRequestIdsByTargetRef.current = nextRef;
      }
      setSendRequestIdsByTarget((prev) => {
        if (onlyIfBaseMatches !== undefined && prev[targetKey] !== onlyIfBaseMatches) {
          return prev;
        }
        const merged: Record<string, string> = { ...prev, [targetKey]: nextId };
        const keys = Object.keys(merged);
        if (keys.length <= 32) return merged;
        const bounded: Record<string, string> = {};
        let count = 0;
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const k = keys[i];
          if (k === targetKey || protectedKeys.has(k) || count < 32) {
            bounded[k] = merged[k];
            count += 1;
          }
        }
        return bounded;
      });
    },
    [],
  );

  const ensureSendRequestIdForTarget = useCallback((targetKey: string): string => {
    const existing = sendRequestIdsByTargetRef.current[targetKey];
    if (existing) return existing;
    const fresh = createClientRequestId("send");
    sendRequestIdsByTargetRef.current = {
      ...sendRequestIdsByTargetRef.current,
      [targetKey]: fresh,
    };
    setSendRequestIdsByTarget((prev) =>
      prev[targetKey] ? prev : { ...prev, [targetKey]: fresh },
    );
    return fresh;
  }, []);

  const setUncertainSendForTarget = useCallback(
    (
      targetKey: string,
      nextEntry: UncertainSendRecord | null,
      onlyIfRequestId?: string,
    ) => {
      const curRef = uncertainSendsByTargetRef.current;
      if (nextEntry === null) {
        const existing = curRef[targetKey];
        if (!existing) {
          if (onlyIfRequestId) {
            const targetSessionFromKey = targetKey.split("\0")[0];
            if (targetSessionFromKey) {
              removeTrackedSubmission(targetSessionFromKey, onlyIfRequestId);
            }
          }
          return;
        }
        if (onlyIfRequestId !== undefined && existing.requestId !== onlyIfRequestId) return;
        removeTrackedSubmission(existing.targetSessionUri, existing.requestId);
        const nextRef: Record<string, UncertainSendRecord> = {};
        for (const k of Object.keys(curRef)) {
          if (k !== targetKey) nextRef[k] = curRef[k];
        }
        uncertainSendsByTargetRef.current = nextRef;
        setUncertainSendsByTarget((prev) => {
          const prevEntry = prev[targetKey];
          if (!prevEntry) return prev;
          if (onlyIfRequestId !== undefined && prevEntry.requestId !== onlyIfRequestId) {
            return prev;
          }
          const copy: Record<string, UncertainSendRecord> = {};
          for (const k of Object.keys(prev)) {
            if (k !== targetKey) copy[k] = prev[k];
          }
          return copy;
        });
        return;
      }
      const { token: _discardToken, ...persistedSub } = nextEntry;
      recordTrackedSubmission(persistedSub);
      const nextRef: Record<string, UncertainSendRecord> = {
        ...curRef,
        [targetKey]: nextEntry,
      };
      const refKeys = Object.keys(nextRef);
      if (refKeys.length > 24) {
        const boundedRef: Record<string, UncertainSendRecord> = {};
        for (let i = Math.max(0, refKeys.length - 24); i < refKeys.length; i += 1) {
          boundedRef[refKeys[i]] = nextRef[refKeys[i]];
        }
        uncertainSendsByTargetRef.current = boundedRef;
      } else {
        uncertainSendsByTargetRef.current = nextRef;
      }
      setUncertainSendsByTarget((prev) => {
        const merged: Record<string, UncertainSendRecord> = {
          ...prev,
          [targetKey]: nextEntry,
        };
        const keys = Object.keys(merged);
        if (keys.length <= 24) return merged;
        const bounded: Record<string, UncertainSendRecord> = {};
        for (let i = Math.max(0, keys.length - 24); i < keys.length; i += 1) {
          bounded[keys[i]] = merged[keys[i]];
        }
        return bounded;
      });
    },
    [],
  );

  const followUpPromptRef = useRef(followUpPrompt);
  const editingPendingRef = useRef(editingPending);
  const activePreservedEditIdRef = useRef(activePreservedEditId);
  const inputDraftsRef = useRef(inputDrafts);

  // Derived overlay visibility & confirmation states (strict single source of truth from guarded `overlay`):
  const isModelPickerVisible = overlay.isOpen("modelPicker");
  const isToolbarMoreVisible = overlay.isOpen("toolbarMore");
  const isStagesDrawerVisible = overlay.isOpen("stagesDrawer");
  useEffect(() => {
    if (!isToolbarMoreVisible) {
      setToolbarMoreDetailsOpen(false);
      setRenameEditorOpen(false);
      setArchiveConfirmOpen(false);
      setAliasEditorOpen(false);
    }
  }, [isToolbarMoreVisible]);
  const confirmingSendMode = overlay.getPayload("confirmSend");
  const confirmingStop = overlay.isOpen("confirmStop");
  const confirmingRemovePending = overlay.getPayload("confirmRemovePending");
  const confirmingDraftOverwrite = overlay.isOpen("confirmDraftOverwrite");
  const confirmingCancelInputItemId = overlay.getPayload("confirmCancelInput");
  // Strictly derived from guarded `overlay.hasVisibleBackdrop` — ghost backdrops are structurally impossible.
  const hasActiveTransientOverlay = overlay.hasVisibleBackdrop;

  useEffect(() => {
    const syncUncertainFromStore = () => {
      if (!requestGuard.isMounted()) return;
      const fromStore = getUncertainSubmissionsByTargetForSession(
        sessionUri,
      ) as Record<string, UncertainSendRecord>;
      const curRef = uncertainSendsByTargetRef.current;
      const merged: Record<string, UncertainSendRecord> = {};
      for (const [k, v] of Object.entries(curRef)) {
        if (v.targetSessionUri !== sessionUri) {
          merged[k] = v;
        }
      }
      for (const [k, v] of Object.entries(fromStore)) {
        const existing = curRef[k];
        merged[k] = existing && existing.requestId === v.requestId ? { ...v, token: existing.token } : v;
      }
      const prevKeys = Object.keys(curRef);
      const nextKeys = Object.keys(merged);
      const changed =
        prevKeys.length !== nextKeys.length ||
        nextKeys.some(
          (k) =>
            curRef[k]?.requestId !== merged[k]?.requestId ||
            curRef[k]?.phase !== merged[k]?.phase ||
            curRef[k]?.draftCleared !== merged[k]?.draftCleared,
        );
      if (!changed) return;
      uncertainSendsByTargetRef.current = merged;
      setUncertainSendsByTarget(merged);
    };
    syncUncertainFromStore();
    return subscribeTrackedSubmissions(sessionUri, syncUncertainFromStore);
  }, [sessionUri, requestGuard]);

  useEffect(() => {
    const initialWarning = getMemoryDraftSaveWarning(sessionUri);
    setDraftSaveWarning(initialWarning);
    if (initialWarning?.kind === "error" && initialWarning.retryAfterReconnect) {
      retryDraftAfterReconnectRef.current = true;
    }
    closeOverlay("confirmDraftOverwrite");
    return subscribeMemoryDraftSaveWarning(sessionUri, (nextWarn) => {
      if (!requestGuard.isMounted()) return;
      setDraftSaveWarning(nextWarn);
      if (nextWarn?.kind === "error" && nextWarn.retryAfterReconnect) {
        retryDraftAfterReconnectRef.current = true;
      }
      closeOverlay("confirmDraftOverwrite");
    });
  }, [sessionUri, closeOverlay, requestGuard]);

  // If an earlier unmounted ChatDetail's slow send / answer / remove succeeds while
  // this remounted instance still displays the exact unchanged draft, sync UI cleanly;
  // if the user already typed a newer draft (epoch changed), ignore completely.
  useEffect(() => {
    return subscribeChatDraftExternalClear(sessionUri, (info) => {
      if (!requestGuard.isMounted()) return;
      if (info.kind === "input_draft" && info.inputRequestId) {
        const reqId = info.inputRequestId;
        if (Object.prototype.hasOwnProperty.call(inputDraftsRef.current, reqId)) {
          const next = { ...inputDraftsRef.current };
          delete next[reqId];
          inputDraftsRef.current = next;
          setInputDrafts(next);
        }
        return;
      }
      if (info.kind === "source_pending" && info.removedPendingId) {
        const rmId = info.removedPendingId;
        setSourcePending((prev) => (prev?.id === rmId ? null : prev));
        setPreservedEdits((prev) =>
          prev.some((p) => p.id === rmId && p.originalTextHash)
            ? prev.map((p) =>
                p.id === rmId
                  ? { ...p, originalTextHash: undefined, originalTextPreview: undefined }
                  : p,
              )
            : prev,
        );
        if (preEditNormalDraftRef.current?.sourcePending?.id === rmId) {
          preEditNormalDraftRef.current = {
            ...preEditNormalDraftRef.current,
            sourcePending: null,
          };
        }
        return;
      }
      if (info.kind === "prompt") {
        if (
          info.clearedEpoch !== undefined &&
          getChatPromptDraftEpoch(sessionUri) !== info.clearedEpoch
        ) {
          return;
        }
        // Medium-3 (B5): Even while `editingPending` is active, clear the sent normal prompt
        // from `preEditNormalDraftRef` so clicking "取消编辑" NEVER resurrects sent draft A!
        if (
          preEditNormalDraftRef.current &&
          (info.clearedEpoch === undefined ||
            preEditNormalDraftRef.current.promptEpoch === info.clearedEpoch) &&
          (!info.sentRawPrompt || preEditNormalDraftRef.current.prompt === info.sentRawPrompt)
        ) {
          preEditNormalDraftRef.current = {
            ...preEditNormalDraftRef.current,
            prompt: "",
            model: null,
            thinking: null,
            thinkingExplicit: false,
            sourcePending: null,
          };
        }
        if (
          editingPendingRef.current !== null ||
          activePreservedEditIdRef.current !== null
        ) {
          return;
        }
        followUpPromptRef.current = "";
        userTouchedFollowUpRef.current = false;
        userTouchedThinkingRef.current = false;
        setFollowUpPrompt("");
        setFollowUpImageAttachments([]);
        setFollowUpModel(null);
        setFollowUpModelExplicit(false);
        setFollowUpThinking(null);
        setFollowUpThinkingExplicit(false);
        setSourcePending(null);
        setComposerOpen(false);
        setDraftRestoredNotice(false);
        setConvertedEditNotice(null);
        setFollowUpResetRev((n) => n + 1);
        closeOverlay("confirmSend");
      } else if (info.kind === "preserved_edit" && info.preservedEditId) {
        if (
          info.clearedEpoch !== undefined &&
          getChatPreservedEditEpoch(sessionUri, info.preservedEditId) !== info.clearedEpoch
        ) {
          return;
        }
        const peId = info.preservedEditId;
        setPreservedEdits((prev) => prev.filter((p) => p.id !== peId));
        if (preEditNormalDraftRef.current) {
          preEditNormalDraftRef.current = {
            ...preEditNormalDraftRef.current,
            preservedEdits: preEditNormalDraftRef.current.preservedEdits.filter((p) => p.id !== peId),
          };
        }
        if (activePreservedEditIdRef.current === peId && editingPendingRef.current === null) {
          const latest = getMemoryChatDraft(sessionUri);
          const untouchedPrompt = latest?.prompt ?? "";
          const latestExplicit = isDraftThinkingExplicit(latest);
          activePreservedEditIdRef.current = null;
          followUpPromptRef.current = untouchedPrompt;
          userTouchedFollowUpRef.current = untouchedPrompt.length > 0;
          userTouchedThinkingRef.current = latestExplicit;
          setActivePreservedEditId(null);
          setSourcePending(latest?.sourcePending ?? null);
          setFollowUpPrompt(untouchedPrompt);
          setFollowUpModel(latest?.model ?? null);
          setFollowUpModelExplicit(Boolean(latest?.model));
          setFollowUpThinking(latest?.thinking ?? null);
          setFollowUpThinkingExplicit(latestExplicit);
          setComposerOpen(false);
          setDraftRestoredNotice(false);
          setConvertedEditNotice(null);
          setFollowUpResetRev((n) => n + 1);
          closeOverlay("confirmSend");
        }
      }
    });
  }, [sessionUri, closeOverlay, requestGuard]);

  const userTouchedFollowUpRef = useRef(false);
  const userTouchedThinkingRef = useRef(
    isDraftThinkingExplicit(initialActivePreserved ?? initialMemDraft),
  );
  const latestPendingIdsRef = useRef<Set<string>>(new Set());
  const latestPendingMessagesRef = useRef<PendingMessage[]>([]);
  // Low-3: Set tracks concurrent in-flight removals without overwriting each other.
  const userRemovingIdsRef = useRef<Set<string>>(new Set());
  const preEditNormalDraftRef = useRef<{
    prompt: string;
    promptEpoch: number;
    model: string | null;
    thinking: string | null;
    thinkingExplicit: boolean;
    sourcePending: PendingMessageOrigin | null;
    preservedEdits: PreservedQueueEdit[];
  } | null>(null);
  const saveChatDraftRef = useRef(saveChatDraft);
  const removePendingRpcRef = useRef(removePendingRpc);

  const dispatchSerializedChatDraft = useCallback(
    (
      uri: string,
      clean: ChatDraft | null,
      explicitExpected?: { revision?: number | null; updatedAt?: string | null },
      onSettled?: (res: DraftSaveRpcOutcome<ChatDraft>) => void,
      discardRecoverySnapshotIds?: string[],
      options?: {
        skipSessionClearSeq?: boolean;
        acceptedSendClear?: AcceptedSendClearInput;
      },
    ) => {
      enqueueSerializedChatDraftSave({
        sessionUri: uri,
        draft: clean,
        explicitExpected,
        discardRecoverySnapshotIds,
        skipSessionClearSeq: options?.skipSessionClearSeq,
        acceptedSendClear: options?.acceptedSendClear,
        saveRpc: (payload) => saveChatDraftRef.current(payload),
        onSettled,
      });
    },
    [],
  );

  const flushPendingChatDraft = useCallback((uriOverride?: string) => {
    flushDebouncedChatDraftSave(uriOverride || currentSessionUriRef.current);
  }, []);

  const persistChatDraftNow = useCallback(
    (
      uri: string,
      nextDraft: ChatDraft | null,
      explicitExpected?: { revision?: number | null; updatedAt?: string | null },
      onSettled?: (res: DraftSaveRpcOutcome<ChatDraft>) => void,
      discardRecoverySnapshotIds?: string[],
      options?: {
        skipSessionClearSeq?: boolean;
        acceptedSendClear?: AcceptedSendClearInput;
      },
    ) => {
      // High-2 (B2): Cancel any cross-mount 350ms debounced timer for this `uri` before
      // updating memory & enqueuing the immediate write so stale closures NEVER win.
      cancelDebouncedChatDraftSave(uri);
      const clean = nextDraft && isChatDraftNonEmpty(nextDraft) ? nextDraft : null;
      if (!clean && !options?.skipSessionClearSeq) {
        recordChatDraftClearSeq(uri);
      }
      // Local memory mirror only — NEVER call queryClient.setQueryData, which would
      // masquerade as an authoritative server response and corrupt CAS bases.
      setMemoryChatDraft(uri, clean);
      dispatchSerializedChatDraft(
        uri,
        clean,
        explicitExpected,
        onSettled,
        discardRecoverySnapshotIds,
        options,
      );
    },
    [dispatchSerializedChatDraft],
  );

  const scheduleChatDraftSave = useCallback((uri: string, nextDraft: ChatDraft | null) => {
    // High-2 (B2): Module-level per-session debounced save reads latest memory mirror
    // when firing and is cancelled atomically by any cross-mount `persistChatDraftNow`.
    scheduleDebouncedChatDraftSave({
      sessionUri: uri,
      draft: nextDraft,
      saveRpc: (payload) => saveChatDraftRef.current(payload),
    });
  }, []);

  const flushPendingChatDraftRef = useRef(flushPendingChatDraft);

  // Sync non-reactive refs in `useLayoutEffect` (zero render-phase ref writes).
  useLayoutEffect(() => {
    onListRefreshNeededRef.current = onListRefreshNeeded;
    currentSessionUriRef.current = sessionUri;
    readingKeyRef.current = readingKey;
    maxTurnsRef.current = maxTurns;
    fetchUiStateRef.current = fetchUiState;
    saveUiStateRef.current = saveUiState;
    setSessionReadRef.current = setSessionRead;
    fetchSessionDetailRpcRef.current = fetchSessionDetailRpc;
    switchingChatRef.current = switchingChat;
    compactRef.current = compact;
    onInputInteractionActiveChangeRef.current = onInputInteractionActiveChange;
    saveChatDraftRef.current = saveChatDraft;
    fetchChatDraftRef.current = fetchChatDraft;
    removePendingRpcRef.current = removePendingRpc;
    flushPendingChatDraftRef.current = flushPendingChatDraft;
    followUpPromptRef.current = followUpPrompt;
    followUpModelRef.current = followUpModel;
    followUpModelExplicitRef.current = followUpModelExplicit;
    userTouchedThinkingRef.current = followUpThinkingExplicit;
    editingPendingRef.current = editingPending;
    activePreservedEditIdRef.current = activePreservedEditId;
    inputDraftsRef.current = inputDrafts;
    nonceRef.current = nonce;
    draftLoadErrorRef.current = draftLoadError;
  });

  useEffect(() => {
    return () => {
      flushPendingChatDraft();
      flushReadingPositionRef.current({ immediate: true });
      flushDebouncedReadingPositionSave();
    };
  }, [flushPendingChatDraft]);

  // Reset per-session state cleanly ONLY when switching to a DIFFERENT sessionUri
  const prevSessionUriRef = useRef(sessionUri);
  useEffect(() => {
    if (prevSessionUriRef.current === sessionUri) return;
    const outgoingReadingKey = makeReadingPositionKey(
      prevSessionUriRef.current,
      prevChatUriRef.current,
    );
    flushReadingPositionRef.current({
      keyOverride: outgoingReadingKey,
      maxTurnsOverride: committedMaxTurnsRef.current,
      immediate: true,
    });
    flushDebouncedReadingPositionSave(outgoingReadingKey);
    flushPendingChatDraft(prevSessionUriRef.current);
    prevSessionUriRef.current = sessionUri;
    prevChatUriRef.current = null;
    cancelExpandedLayoutFallback();
    programmaticScrollRef.current = null;
    expandedHistoryBaselineRef.current = null;
    pendingPrependDeltaHRef.current = 0;
    restoredProgrammaticEchoRef.current = [];
    lastObservedScrollYRef.current = null;
    pendingBottomAckRef.current = null;
    requestGuard.invalidateChannel("agyProgress");
    requestGuard.invalidateChannel("agyManualRefresh");
    requestGuard.invalidateChannel("draftConversion");
    requestGuard.invalidateChannel("rafScroll");
    requestGuard.invalidateChannel("loadOlder");
    requestGuard.invalidateChannel("uiState");
    requestGuard.invalidateChannel("uncertainSendProbe");
    requestGuard.invalidateChannel("pendingQueueResync");
    requestGuard.invalidateChannel("chatDraftLoad");
    if (draftLoadRetryTimerRef.current) {
      clearTimeout(draftLoadRetryTimerRef.current);
      draftLoadRetryTimerRef.current = null;
    }
    draftLoadInFlightRef.current = false;
    retryDraftLoadAfterReconnectRef.current = false;
    lastDraftLoadReconnectRetryAtRef.current = 0;
    loadedDiskDraftRef.current = null;
    draftLoadErrorRef.current = null;
    setDraftLoadError(null);
    setDraftLoadRetrying(false);

    const mem = getMemoryChatDraft(sessionUri);
    const activePe = mem?.activePreservedEditId
      ? (mem.preservedEdits ?? []).find((p) => p.id === mem.activePreservedEditId) ?? null
      : null;
    const nextReadingKey = makeReadingPositionKey(sessionUri, null);
    const nextSavedReadingPos = peekMemoryReadingPosition(nextReadingKey);
    const nextMaxTurns =
      nextSavedReadingPos?.mode === "offset" && typeof nextSavedReadingPos.maxTurns === "number"
        ? Math.max(DEFAULT_TURNS, Math.min(MAX_LOADABLE_TURNS, nextSavedReadingPos.maxTurns))
        : DEFAULT_TURNS;
    const nextThinkingExplicit = isDraftThinkingExplicit(activePe ?? mem);
    setUiStateSettledKey(nextSavedReadingPos ? nextReadingKey : null);
    userTouchedFollowUpRef.current = false;
    userTouchedThinkingRef.current = nextThinkingExplicit;
    latestPendingIdsRef.current = new Set();
    latestPendingMessagesRef.current = [];
    lastAppliedSnapshotMetaRef.current = null;
    pendingResyncProbedIdsRef.current.clear();
    userRemovingIdsRef.current.clear();
    preEditNormalDraftRef.current = null;
    setChatSelection({ sessionUri, chatUri: null });
    recoveringWireRef.current = null;
    setWireRecovering(false);
    switchingChatRef.current = false;
    setSwitchingChat(false);
    dismissAllOverlays();
    setPendingListExpanded(false);
    momentumScrollingRef.current = false;
    userDraggingRef.current = false;
    pendingMomentumUntilMsRef.current = 0;
    lastScrollEventAtMsRef.current = 0;
    clearScrollGestureHandoffTimer();
    clearAcceptedMutationFlushTimer();
    setScrollGestureActiveNow(false);
    deferredSnapshotRef.current = null;
    endTextInputInteraction();
    agyProgressCacheRef.current = null;
    agyProgressDeferredDuringScrollRef.current = false;
    agyManualRefreshRef.current = false;
    prevStagesByTurnIdRef.current = {};
    maxTurnsRef.current = nextMaxTurns;
    committedMaxTurnsRef.current = nextMaxTurns;
    setMaxTurnsState({ readingKey: nextReadingKey, value: nextMaxTurns });
    loadingOlderRef.current = null;
    loadOlderRetryNonceRef.current = null;
    setLoadingOlderTurns(false);
    setLoadOlderFailed(false);
    setCollapsedBarWidth(null);
    streamStateRef.current = INITIAL_DETAIL_STATE;
    setStreamState(INITIAL_DETAIL_STATE);
    setExpandedTools({});
    setExpandedPrompts({});
    setExpandedReasoning({});
    setFilePreviewTarget(null);
    setChatFilesSheetOpen(false);
    setSearchOpen(false);
    setSearchQuery("");
    setSearchMatchIndex(0);
    if (searchScrollTimerRef.current !== null) {
      clearTimeout(searchScrollTimerRef.current);
      searchScrollTimerRef.current = null;
    }
    pendingSearchScrollTurnIdRef.current = null;
    searchTurnLayoutYsRef.current.clear();
    peerChatsScrollRef.current?.scrollTo?.({
      x: peekPeerTabScrollPosition(sessionUri),
      y: 0,
      animated: false,
    });
    setSearchResetRev((n) => n + 1);
    dispatchPendingQueue({ type: "RESET" });
    editingPendingRef.current = null;
    setEditingPending(null);
    setRemoveRequestId(createClientRequestId("rmq"));
    setRemovedPendingRecords(getActiveRemovedPendingRecords(sessionUri));
    setRemovedPendingExpanded(false);
    setSourcePending(mem?.sourcePending ?? null);
    setPreservedEdits(mem?.preservedEdits ?? []);
    setConflictSnapshots(mem?.conflictSnapshots ?? []);
    activePreservedEditIdRef.current = activePe?.id ?? null;
    setActivePreservedEditId(activePe?.id ?? null);
    setConvertedEditNotice(null);
    setDuplicateExecutionWarning(null);
    inputFocusedRef.current = false;
    answerInputFocusedRef.current = false;
    focusedAnswerInputRef.current = null;
    modelSearchFocusedRef.current = false;
    setInputFocused(false);
    setAnswerInputFocused(false);
    setModelSearchFocused(false);
    followUpSelectingRef.current = false;
    innerInputSelectingRef.current = false;
    innerOutputSelectingCountRef.current = 0;
    setIsInnerOutputSelecting(false);
    textSelectingRef.current = false;
    setIsFollowUpSelecting(false);
    setIsInnerInputSelecting(false);
    setScrollCollapsed(false);
    scrollCollapsedRef.current = false;
    headerAnchorStateRef.current = null;
    cancelledAnchorTransitionIdRef.current = null;
    pendingMomentumUntilMsRef.current = 0;
    setHeaderManualExpand(false);
    setDraftSaveWarning(getMemoryDraftSaveWarning(sessionUri));
    setComposerOpen(Boolean(activePe?.text.trim() || mem?.prompt?.trim()));
    const nextPrompt = activePe?.text ?? mem?.prompt ?? "";
    followUpPromptRef.current = nextPrompt;
    setFollowUpPrompt(nextPrompt);
    setFollowUpModel(activePe ? (activePe.model ?? null) : (mem?.model ?? null));
    setFollowUpModelExplicit(Boolean(activePe?.model ?? mem?.model));
    setFollowUpThinking(activePe ? (activePe.thinking ?? null) : (mem?.thinking ?? null));
    setFollowUpThinkingExplicit(nextThinkingExplicit);
    const nextInputs = mem?.inputDrafts ?? {};
    inputDraftsRef.current = nextInputs;
    setInputDrafts(nextInputs);
    setSavedInputDraftsExpanded(false);
    setDraftRestoredNotice(Boolean(activePe?.text.trim() || mem?.prompt?.trim()));
    setFollowUpResetRev((n) => n + 1);
    setModelQuery("");
    setModelQueryRev((n) => n + 1);
    setSendError(null);
    const nextSessionTargetKey = `${sessionUri}\0`;
    if (!uncertainSendsByTargetRef.current[nextSessionTargetKey]) {
      rotateSendRequestIdForTarget(nextSessionTargetKey);
    }
    scrollRestoreRef.current = createInitialScrollRestoreState(nextSavedReadingPos, {
      inheritedContentHeight:
        lastMeasuredHeightRef.current > 0 ? lastMeasuredHeightRef.current : null,
    });
    pendingInitialScrollRef.current = true;
    pendingScrollModeRef.current = "none";
    lastScrolledHeightRef.current = 0;
    lastScrollYRef.current = 0;
    scrollAnchorYRef.current = 0;
    scrollDirectionRef.current = null;
    nearBottomRef.current = nextSavedReadingPos?.mode !== "offset";
    setIsNearBottom(nextSavedReadingPos?.mode !== "offset");
    suppressAutoFollowRef.current = false;
    lastOutputSigRef.current = "";
    setHasUnreadOutput(false);
  }, [
    sessionUri,
    flushPendingChatDraft,
    dismissAllOverlays,
    dispatchPendingQueue,
    requestGuard,
    cancelExpandedLayoutFallback,
    rotateSendRequestIdForTarget,
    clearScrollGestureHandoffTimer,
    clearAcceptedMutationFlushTimer,
    endTextInputInteraction,
    setScrollGestureActiveNow,
  ]);

  // When switching between main chat and a stage chat inside the SAME session,
  // NEVER wipe streamState (avoids unmounting ScrollView & flashing loading screen!)
  const prevChatUriRef = useRef<string | null>(selectedChatUri);
  useEffect(() => {
    if (prevChatUriRef.current === selectedChatUri) return;
    const outgoingReadingKey = makeReadingPositionKey(sessionUri, prevChatUriRef.current);
    flushReadingPositionRef.current({
      keyOverride: outgoingReadingKey,
      maxTurnsOverride: committedMaxTurnsRef.current,
      immediate: true,
    });
    flushDebouncedReadingPositionSave(outgoingReadingKey);
    prevChatUriRef.current = selectedChatUri;
    cancelExpandedLayoutFallback();
    programmaticScrollRef.current = null;
    expandedHistoryBaselineRef.current = null;
    pendingPrependDeltaHRef.current = 0;
    restoredProgrammaticEchoRef.current = [];
    lastObservedScrollYRef.current = null;
    pendingBottomAckRef.current = null;
    const nextStageReadingKey = makeReadingPositionKey(sessionUri, selectedChatUri);
    const nextSavedReadingPos = peekMemoryReadingPosition(nextStageReadingKey);
    const nextMaxTurns =
      nextSavedReadingPos?.mode === "offset" && typeof nextSavedReadingPos.maxTurns === "number"
        ? Math.max(DEFAULT_TURNS, Math.min(MAX_LOADABLE_TURNS, nextSavedReadingPos.maxTurns))
        : DEFAULT_TURNS;
    requestGuard.invalidateChannel("rafScroll");
    requestGuard.invalidateChannel("loadOlder");
    requestGuard.invalidateChannel("uiState");
    requestGuard.invalidateChannel("uncertainSendProbe");
    requestGuard.invalidateChannel("pendingQueueResync");
    setSendError(null);
    const nextChatTargetKey = `${sessionUri}\0${selectedChatUri ?? ""}`;
    if (!uncertainSendsByTargetRef.current[nextChatTargetKey]) {
      rotateSendRequestIdForTarget(nextChatTargetKey);
    }
    setUiStateSettledKey(nextSavedReadingPos ? nextStageReadingKey : null);
    switchingChatRef.current = true;
    setSwitchingChat(true);
    maxTurnsRef.current = nextMaxTurns;
    committedMaxTurnsRef.current = nextMaxTurns;
    setMaxTurnsState({ readingKey: nextStageReadingKey, value: nextMaxTurns });
    dismissAllOverlays();
    setChatFilesSheetOpen(false);
    setSearchMatchIndex(0);
    if (searchScrollTimerRef.current !== null) {
      clearTimeout(searchScrollTimerRef.current);
      searchScrollTimerRef.current = null;
    }
    pendingSearchScrollTurnIdRef.current = null;
    searchTurnLayoutYsRef.current.clear();
    setPendingListExpanded(false);
    loadingOlderRef.current = null;
    loadOlderRetryNonceRef.current = null;
    setLoadingOlderTurns(false);
    setLoadOlderFailed(false);
    latestPendingIdsRef.current = new Set();
    latestPendingMessagesRef.current = [];
    lastAppliedSnapshotMetaRef.current = null;
    pendingResyncProbedIdsRef.current.clear();
    dispatchPendingQueue({ type: "RESET" });
    userDraggingRef.current = false;
    momentumScrollingRef.current = false;
    pendingMomentumUntilMsRef.current = 0;
    lastScrollEventAtMsRef.current = 0;
    clearScrollGestureHandoffTimer();
    clearAcceptedMutationFlushTimer();
    setScrollGestureActiveNow(false);
    deferredSnapshotRef.current = null;
    endTextInputInteraction();
    answerInputFocusedRef.current = false;
    focusedAnswerInputRef.current = null;
    modelSearchFocusedRef.current = false;
    setAnswerInputFocused(false);
    setModelSearchFocused(false);
    innerInputSelectingRef.current = false;
    innerOutputSelectingCountRef.current = 0;
    setIsInnerOutputSelecting(false);
    recomputeTextSelectingRef();
    setIsInnerInputSelecting(false);
    setScrollCollapsed(false);
    scrollCollapsedRef.current = false;
    headerAnchorStateRef.current = null;
    cancelledAnchorTransitionIdRef.current = null;
    pendingMomentumUntilMsRef.current = 0;
    setHeaderManualExpand(false);
    scrollRestoreRef.current = createInitialScrollRestoreState(nextSavedReadingPos, {
      inheritedContentHeight:
        lastMeasuredHeightRef.current > 0 ? lastMeasuredHeightRef.current : null,
    });
    pendingInitialScrollRef.current = true;
    pendingScrollModeRef.current = "none";
    lastScrolledHeightRef.current = 0;
    lastScrollYRef.current = 0;
    scrollAnchorYRef.current = 0;
    scrollDirectionRef.current = null;
    nearBottomRef.current = nextSavedReadingPos?.mode !== "offset";
    setIsNearBottom(nextSavedReadingPos?.mode !== "offset");
    suppressAutoFollowRef.current = false;
    lastOutputSigRef.current = "";
    setHasUnreadOutput(false);
  }, [
    sessionUri,
    selectedChatUri,
    dismissAllOverlays,
    dispatchPendingQueue,
    requestGuard,
    cancelExpandedLayoutFallback,
    rotateSendRequestIdForTarget,
    recomputeTextSelectingRef,
    clearScrollGestureHandoffTimer,
    clearAcceptedMutationFlushTimer,
    endTextInputInteraction,
    setScrollGestureActiveNow,
  ]);

  // Keep committedMaxTurnsRef in sync AFTER prevSessionUriRef / prevChatUriRef flush effects
  // so outgoing chat flushes always preserve the outgoing chat's own maxTurns (never the
  // incoming chat's render-derived maxTurns).
  useEffect(() => {
    committedMaxTurnsRef.current = maxTurns;
  }, [maxTurns]);

  // Hydrate per-chat draft ONLY from genuine authoritative server GET responses via a
  // deterministic, requestGuard-epoch-isolated loader (no uncoordinated background
  // refetchOnWindowFocus / refetchOnReconnect failures). Classifies transport vs corrupt
  // vs disk I/O errors accurately, performs bounded auto-retry for transient transport/lock
  // blips, isolates cross-session & late-settling older failures, and auto-recovers on
  // reconnect, foreground resume, or subsequent authoritative save.
  const cancelDraftLoadRetryTimer = useCallback(() => {
    if (draftLoadRetryTimerRef.current) {
      clearTimeout(draftLoadRetryTimerRef.current);
      draftLoadRetryTimerRef.current = null;
    }
  }, []);

  const applyAuthoritativeChatDraftGet = useCallback(
    (
      targetSessionUri: string,
      res: Awaited<ReturnType<typeof fetchChatDraft>>,
      fetchStartClearSeq: number,
      fetchStartInputClearSeqs: Record<string, number>,
    ) => {
      let disk = res.draft ?? null;
      if (disk && disk.sessionUri !== targetSessionUri) return;
      loadedDiskDraftRef.current = disk;

      const serverRev: number | null =
        res.currentRevision !== undefined
          ? res.currentRevision
          : typeof disk?.revision === "number"
            ? disk.revision
            : disk
              ? null
              : 0;
      const serverTs: string | null =
        res.currentUpdatedAt !== undefined
          ? res.currentUpdatedAt
          : (disk?.updatedAt ?? null);

      // High-2: Strip any individual `inputDrafts[reqId]` answered/cleared locally after this
      // GET began, without dropping the session's follow-up prompt or other pending questions.
      if (disk?.inputDrafts && Object.keys(disk.inputDrafts).length > 0) {
        const curInputSeqs = getChatInputDraftClearSeqs(targetSessionUri);
        let stripped = false;
        const filteredInputs: Record<string, Record<string, QuestionDraftState>> = {};
        for (const [reqId, val] of Object.entries(disk.inputDrafts)) {
          if ((curInputSeqs[reqId] ?? 0) > (fetchStartInputClearSeqs[reqId] ?? 0)) {
            stripped = true;
          } else {
            filteredInputs[reqId] = val;
          }
        }
        if (stripped) {
          disk = { ...disk, inputDrafts: filteredInputs };
        }
      }

      const existingAck = getServerAckDraftVersion(targetSessionUri);
      const hasPendingSave = hasPendingOrInFlightChatDraftSave(targetSessionUri);
      const currentClearSeq = getChatDraftClearSeq(targetSessionUri);
      const reconciled = reconcileDiskDraftAgainstAcceptedSendClears({
        disk,
        serverRevision: serverRev,
        fetchStartClearSeq,
        currentClearSeq,
        fences: getAcceptedSendClearFences(targetSessionUri),
        currentPromptEditEpoch: getChatPromptDraftEpoch(targetSessionUri),
        currentPreservedEditEpochs: getChatPreservedEditEpochs(targetSessionUri),
      });
      disk = reconciled.draft;
      const mem = getMemoryChatDraft(targetSessionUri);
      const isDiskEmpty = !disk || !isChatDraftNonEmpty(disk);
      const isMemoryEmpty = !isChatDraftNonEmpty(mem);
      const isEquivalent =
        !isDiskEmpty && !isMemoryEmpty && disk !== null && mem !== null
          ? areChatDraftContentsEquivalent(mem, disk)
          : false;

      if (reconciled.matchedUnsettledFence && !hasPendingSave && serverRev !== null) {
        const fence = reconciled.matchedUnsettledFence;
        const {
          settledRevision: _ignored,
          invalidatedByNewerEdit: _inv,
          ...clearSpec
        } = fence;
        const clearTargetDraft =
          disk && isChatDraftNonEmpty(disk)
            ? disk
            : mem && isChatDraftNonEmpty(mem)
              ? mem
              : null;
        persistChatDraftNow(
          targetSessionUri,
          clearTargetDraft,
          { revision: serverRev, updatedAt: serverTs },
          undefined,
          undefined,
          { skipSessionClearSeq: true, acceptedSendClear: clearSpec },
        );
        return;
      }

      if (reconciled.stripped && (hasPendingSave || isDiskEmpty)) {
        return;
      }

      // High-1 / High-2 (Batch A conservative monotonic guard): ignore stale GETs
      // with `serverRev <= existingAck.revision` — EXCEPT when an authoritative GET
      // at the exact acknowledged revision proves disk already matches memory (or both
      // are empty) with no pending save, in which case clear any stale save-error warning.
      if (
        shouldDropStaleDraftGet({
          hasPendingOrInFlightSave: hasPendingSave,
          fetchStartClearSeq,
          currentClearSeq,
          existingAck,
          serverRevision: serverRev,
        })
      ) {
        const currentDraftWarning = getMemoryDraftSaveWarning(targetSessionUri);
        if (
          shouldClearStaleDraftSaveWarningOnAuthoritativeGet({
            warningKind: currentDraftWarning?.kind,
            hasPendingOrInFlightSave: hasPendingSave,
            fetchStartClearSeq,
            currentClearSeq,
            existingAck,
            serverRevision: serverRev,
            isDiskEmpty,
            isMemoryEmpty,
            isContentEquivalent: isEquivalent,
          })
        ) {
          setMemoryDraftSaveWarning(targetSessionUri, null);
        }
        return;
      }

      // Never regress to an older GET revision than an active conflict/stale warning already observed.
      const preHydrationWarning = getMemoryDraftSaveWarning(targetSessionUri);
      if (
        preHydrationWarning &&
        (preHydrationWarning.kind === "conflict" || preHydrationWarning.kind === "stale") &&
        typeof preHydrationWarning.serverRevision === "number" &&
        serverRev !== null &&
        serverRev < preHydrationWarning.serverRevision
      ) {
        return;
      }

      // Case 1: Server slot is empty (gen 0) or tombstoned (gen N > 0, draft: null)
      if (isDiskEmpty || !disk) {
        if (!hasPendingSave && serverRev !== null) {
          settleAcceptedSendClearsUpToClearSeq(targetSessionUri, fetchStartClearSeq, serverRev);
        }
        const currentDraftWarning = getMemoryDraftSaveWarning(targetSessionUri);
        const supersededEmptyConflict =
          Boolean(
            currentDraftWarning &&
              (currentDraftWarning.kind === "conflict" || currentDraftWarning.kind === "stale") &&
              !hasPendingSave &&
              isMemoryEmpty &&
              !userTouchedFollowUpRef.current &&
              typeof currentDraftWarning.serverRevision === "number" &&
              serverRev !== null &&
              serverRev > currentDraftWarning.serverRevision,
          );
        if (
          supersededEmptyConflict ||
          shouldClearStaleDraftSaveWarningOnAuthoritativeGet({
            warningKind: currentDraftWarning?.kind,
            hasPendingOrInFlightSave: hasPendingSave,
            fetchStartClearSeq,
            currentClearSeq,
            existingAck,
            serverRevision: serverRev,
            isDiskEmpty: true,
            isMemoryEmpty,
            isContentEquivalent: false,
          })
        ) {
          setMemoryDraftSaveWarning(targetSessionUri, null);
        }
        if (!userTouchedFollowUpRef.current || !existingAck || serverRev === 0) {
          recordServerAckDraftVersion(targetSessionUri, {
            revision: serverRev,
            updatedAt: serverTs,
          });
        }
        return;
      }

      // Case 2: Authoritative server response contains a non-empty remote draft.
      const localHasEdits = !isMemoryEmpty;
      const divergentFromDisk =
        localHasEdits && mem
          ? !areChatDraftContentsEquivalent(mem, disk)
          : userTouchedFollowUpRef.current;

      if (divergentFromDisk) {
        // NEVER advance serverAckVersion over unobserved remote text!
        setMemoryDraftSaveWarning(targetSessionUri, {
          kind: "conflict",
          message:
            "检测到另一端已有未发送的追问草稿，当前修改尚未写入磁盘（未发送内容暂存在内存中）。请选择「保留两份草稿」，或明确确认覆盖。",
          serverDraft: disk,
          serverRevision: serverRev,
          serverUpdatedAt: serverTs,
        });
        return;
      }

      // Clean hydration: no divergent local edits, safe to adopt server draft & ACK.
      if (!hasPendingSave && !reconciled.stripped && serverRev !== null) {
        settleAcceptedSendClearsUpToClearSeq(targetSessionUri, fetchStartClearSeq, serverRev);
      }
      recordServerAckDraftVersion(targetSessionUri, {
        revision: serverRev,
        updatedAt: serverTs,
      });
      setMemoryChatDraft(targetSessionUri, disk);
      const currentDraftWarning = getMemoryDraftSaveWarning(targetSessionUri);
      const adoptedDraft = getMemoryChatDraft(targetSessionUri);
      const resolvedConflictViaCleanHydration = Boolean(
        currentDraftWarning &&
          (currentDraftWarning.kind === "conflict" || currentDraftWarning.kind === "stale") &&
          !hasPendingSave &&
          (isMemoryEmpty || isEquivalent) &&
          !userTouchedFollowUpRef.current &&
          (typeof currentDraftWarning.serverRevision !== "number" ||
            (serverRev !== null && serverRev >= currentDraftWarning.serverRevision)),
      );
      if (
        resolvedConflictViaCleanHydration ||
        shouldClearStaleDraftSaveWarningOnAuthoritativeGet({
          warningKind: currentDraftWarning?.kind,
          hasPendingOrInFlightSave: hasPendingSave,
          fetchStartClearSeq,
          currentClearSeq,
          existingAck,
          serverRevision: serverRev,
          isDiskEmpty: false,
          isMemoryEmpty: !isChatDraftNonEmpty(adoptedDraft),
          isContentEquivalent: Boolean(adoptedDraft && areChatDraftContentsEquivalent(disk, adoptedDraft)),
        })
      ) {
        setMemoryDraftSaveWarning(targetSessionUri, null);
      }

      const diskPreserved =
        disk.preservedEdits && disk.preservedEdits.length > 0
          ? disk.preservedEdits.filter((p) => p.text.length > 0)
          : [];
      if (diskPreserved.length > 0) {
        setPreservedEdits(diskPreserved);
      }
      if (disk.conflictSnapshots && disk.conflictSnapshots.length > 0) {
        setConflictSnapshots(disk.conflictSnapshots);
      }
      setSourcePending(disk.sourcePending ?? null);

      const livePrompt = followUpPromptRef.current;
      const liveModel = followUpModelRef.current;
      const blocked = blockedModelsRef.current;
      const matchedActivePe = disk.activePreservedEditId
        ? diskPreserved.find((p) => p.id === disk.activePreservedEditId) ?? null
        : null;
      if (matchedActivePe && !livePrompt) {
        setActivePreservedEditId(matchedActivePe.id);
        followUpPromptRef.current = matchedActivePe.text;
        setFollowUpPrompt(matchedActivePe.text);
        const peModelBlocked = Boolean(
          matchedActivePe.model && isPolicyBlockedModelId(matchedActivePe.model, blocked),
        );
        if (matchedActivePe.model && !peModelBlocked) {
          setFollowUpModel(matchedActivePe.model);
          setFollowUpModelExplicit(true);
        }
        if (!peModelBlocked && isDraftThinkingExplicit(matchedActivePe)) {
          setFollowUpThinking(matchedActivePe.thinking ?? null);
          setFollowUpThinkingExplicit(true);
          userTouchedThinkingRef.current = true;
        }
        setFollowUpResetRev((n) => n + 1);
        setComposerOpen(true);
        setDraftRestoredNotice(true);
        setConvertedEditNotice({
          kind: latestPendingIdsRef.current.has(matchedActivePe.id) ? "still_queued" : "consumed",
          pendingId: matchedActivePe.id,
          pendingKind: matchedActivePe.kind,
          message:
            matchedActivePe.reason ??
            "已恢复之前编辑中的排队草稿（未覆盖原追问草稿，未自动发送）。",
        });
      } else {
        if (disk.prompt.length > 0 && !livePrompt) {
          followUpPromptRef.current = disk.prompt;
          setFollowUpPrompt(disk.prompt);
          setFollowUpResetRev((n) => n + 1);
          setComposerOpen(true);
          setDraftRestoredNotice(true);
          if (disk.sourcePending) {
            const stillQueued = latestPendingIdsRef.current.has(disk.sourcePending.id);
            setConvertedEditNotice({
              kind: stillQueued ? "still_queued" : "consumed",
              pendingId: disk.sourcePending.id,
              pendingKind: disk.sourcePending.kind,
              message: stillQueued
                ? "已恢复来自原排队项的编辑草稿：发送成功后将自动移除未改动的原排队项。"
                : "已恢复来自原排队项的编辑草稿（原排队项已不在队列中，发送前请注意避免重复）。",
            });
          }
        }
        const diskModelBlocked = Boolean(
          disk.model && isPolicyBlockedModelId(disk.model, blocked),
        );
        if (disk.model && !liveModel && !diskModelBlocked) {
          setFollowUpModel(disk.model);
          setFollowUpModelExplicit(true);
        }
        if (!diskModelBlocked && !userTouchedThinkingRef.current && isDraftThinkingExplicit(disk)) {
          setFollowUpThinking(disk.thinking ?? null);
          setFollowUpThinkingExplicit(true);
          userTouchedThinkingRef.current = true;
        }
      }
      if (disk.inputDrafts && Object.keys(disk.inputDrafts).length > 0) {
        setInputDrafts((prev) => (Object.keys(prev).length > 0 ? prev : disk.inputDrafts ?? {}));
      }
    },
    [persistChatDraftNow],
  );

  const runChatDraftLoad = useCallback(
    (
      targetSessionUri: string,
      opts?: { allowAutoRetry?: boolean; manual?: boolean },
    ) => {
      cancelDraftLoadRetryTimer();
      const allowAutoRetry = opts?.allowAutoRetry ?? true;
      const isManual = Boolean(opts?.manual);
      const token = requestGuard.begin("chatDraftLoad", { sessionUri: targetSessionUri });
      draftLoadInFlightRef.current = true;
      if (isManual) {
        setDraftLoadRetrying(true);
      }

      const executeAttempt = (attempt: number) => {
        if (
          !requestGuard.matchesScope(token, isSameSessionScope) ||
          !requestGuard.isLatestInChannel(token)
        ) {
          return;
        }
        draftLoadInFlightRef.current = true;
        const fetchStartClearSeq = getChatDraftClearSeq(targetSessionUri);
        const fetchStartInputClearSeqs = getChatInputDraftClearSeqs(targetSessionUri);
        void Promise.resolve(fetchChatDraftRef.current({ sessionUri: targetSessionUri })).then(
          (res) => {
            if (
              !requestGuard.matchesScope(token, isSameSessionScope) ||
              !requestGuard.isLatestInChannel(token)
            ) {
              return;
            }
            cancelDraftLoadRetryTimer();
            draftLoadInFlightRef.current = false;
            retryDraftLoadAfterReconnectRef.current = false;
            draftLoadErrorRef.current = null;
            setDraftLoadError(null);
            setDraftLoadRetrying(false);
            applyAuthoritativeChatDraftGet(
              targetSessionUri,
              res,
              fetchStartClearSeq,
              fetchStartInputClearSeqs,
            );
          },
          (err) => {
            if (
              !requestGuard.matchesScope(token, isSameSessionScope) ||
              !requestGuard.isLatestInChannel(token)
            ) {
              return;
            }
            const classified = classifyDraftLoadError(err);
            if (
              allowAutoRetry &&
              classified.retryable &&
              attempt < DRAFT_LOAD_AUTO_RETRY_DELAYS_MS.length
            ) {
              const delayMs = DRAFT_LOAD_AUTO_RETRY_DELAYS_MS[attempt];
              draftLoadRetryTimerRef.current = setTimeout(() => {
                draftLoadRetryTimerRef.current = null;
                executeAttempt(attempt + 1);
              }, delayMs);
              return;
            }
            draftLoadInFlightRef.current = false;
            draftLoadErrorRef.current = classified;
            setDraftLoadError(classified);
            setDraftLoadRetrying(false);
            if (classified.retryAfterReconnect) {
              retryDraftLoadAfterReconnectRef.current = true;
            } else {
              retryDraftLoadAfterReconnectRef.current = false;
            }
          },
        );
      };

      executeAttempt(0);
    },
    [applyAuthoritativeChatDraftGet, cancelDraftLoadRetryTimer, requestGuard],
  );

  useLayoutEffect(() => {
    runChatDraftLoadRef.current = runChatDraftLoad;
  }, [runChatDraftLoad]);

  // Trigger strictly 1 authoritative draft GET per mount or wide session switch.
  useEffect(() => {
    cancelDraftLoadRetryTimer();
    draftLoadErrorRef.current = null;
    setDraftLoadError(null);
    setDraftLoadRetrying(false);
    retryDraftLoadAfterReconnectRef.current = false;
    lastDraftLoadReconnectRetryAtRef.current = 0;
    runChatDraftLoad(sessionUri, { allowAutoRetry: true });
    return () => {
      cancelDraftLoadRetryTimer();
      draftLoadInFlightRef.current = false;
      requestGuard.invalidateChannel("chatDraftLoad");
    };
  }, [sessionUri, runChatDraftLoad, cancelDraftLoadRetryTimer, requestGuard]);

  // Once a draft save settles authoritatively (either `saved: true` or a server-returned
  // `conflict`/`stale` snapshot), storage is confirmed readable — clear any stale load error
  // and fence any older in-flight GET from resurrecting it.
  useEffect(() => {
    return subscribeChatDraftSaveSettled(sessionUri, (outcome) => {
      if (!requestGuard.isMounted()) return;
      if (currentSessionUriRef.current !== sessionUri) return;
      if (outcome.saved || outcome.reason === "conflict" || outcome.reason === "stale") {
        cancelDraftLoadRetryTimer();
        draftLoadInFlightRef.current = false;
        retryDraftLoadAfterReconnectRef.current = false;
        requestGuard.invalidateChannel("chatDraftLoad");
        if (outcome.currentDraft && outcome.currentDraft.sessionUri === sessionUri) {
          loadedDiskDraftRef.current = outcome.currentDraft;
        }
        draftLoadErrorRef.current = null;
        setDraftLoadError(null);
        setDraftLoadRetrying(false);
      }
    });
  }, [sessionUri, cancelDraftLoadRetryTimer, requestGuard]);

  // Routing tier labels come from the host, including on an unopened composer.
  const composeOptionsQuery = useQuery({
    queryKey: ["vsc-compose-options", "existing-chat"],
    queryFn: () => fetchComposeOptions({ includeFolders: false }),
    enabled:
      composerOpen ||
      Boolean(editingPending) ||
      detail?.provider?.toLowerCase() === "copilotcli",
    staleTime: 30_000,
    retry: false,
    refetchInterval: MODEL_CATALOG_DAILY_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
  useModelCatalogAutoRefresh({
    enabled:
      composerOpen ||
      Boolean(editingPending) ||
      detail?.provider?.toLowerCase() === "copilotcli",
    refetch: composeOptionsQuery.refetch,
  });
  const modelCatalogSummary = useMemo(() => {
    const catalog = composeOptionsQuery.data?.modelCatalog;
    if (!catalog) return null;
    return summarizeModelCatalog(catalog);
  }, [composeOptionsQuery.data?.modelCatalog]);
  const modelCatalogNote = useMemo(() => {
    const summary = modelCatalogSummary;
    if (!summary) return null;
    return t("modelCatalog.note", {
      observedAt: summary.observedAt,
      providerCount: summary.providerCount,
      advertisedCount: summary.advertisedCount,
      policyBlockedCount: summary.policyBlockedCount,
      blockedExamples: summary.blockedExamples
        ? t("modelCatalog.blockedExamples", {
            examples: summary.blockedExamples,
          })
        : "",
    });
  }, [modelCatalogSummary, t]);
  const compactModelCatalogNote = modelCatalogSummary
    ? t("modelCatalog.compact", modelCatalogSummary)
    : null;
  const modelCatalogChipLabel = modelCatalogSummary
    ? t("modelCatalog.chip", modelCatalogSummary)
    : t("modelCatalog.infoChip");

  const blockedModels = composeOptionsQuery.data?.blockedModels ?? [];
  useLayoutEffect(() => {
    blockedModelsRef.current = composeOptionsQuery.data?.blockedModels;
  }, [composeOptionsQuery.data?.blockedModels]);
  const eligibleModels = useMemo(() => {
    const raw = composeOptionsQuery.data?.models ?? [];
    return raw.filter((m) => !isPolicyBlockedModelId(m.id, blockedModels, m.name));
  }, [composeOptionsQuery.data, blockedModels]);

  useEffect(() => {
    if (blockedModels.length === 0 || !followUpModel) return;
    if (isPolicyBlockedModelId(followUpModel, blockedModels)) {
      setFollowUpModel(null);
      setFollowUpModelExplicit(false);
      setFollowUpThinking(null);
      setFollowUpThinkingExplicit(false);
      userTouchedThinkingRef.current = false;
    }
  }, [blockedModels, followUpModel]);

  const modelGroups = useMemo(
    () => buildModelPickerGroups(eligibleModels, composeOptionsQuery.data?.recentModels ?? [], modelQuery),
    [eligibleModels, composeOptionsQuery.data?.recentModels, modelQuery],
  );
  const filteredModels = useMemo(() => modelGroups.flatMap((group) => group.models), [modelGroups]);

  const applyDetailSnapshot = useCallback(
    (
      next: DetailStreamState,
      forcePruneOptimistic = false,
      arrivedWithoutInFlightRead = false,
    ) => {
      const cur = streamStateRef.current;
      const controlStable = Boolean(
        cur.detail &&
        next.detail &&
        isStableControlSurfaceDuringTextInput(cur.detail, next.detail),
      );
      if (
        isTextInputInteractionActiveNow() &&
        (Boolean(next.disconnectedReason) ||
          (controlStable &&
            cur.fallback === next.fallback &&
            (cur.versionWarning ?? null) === (next.versionWarning ?? null)))
      ) {
        deferredSnapshotRef.current = { state: next, arrivedWithoutInFlightRead };
        return;
      }
      const nowMs = Date.now();
      if (
        next.disconnectedReason &&
        (
          cur.disconnectedReason !== next.disconnectedReason ||
          cur.reconnecting !== next.reconnecting ||
          cur.retryAttempt !== next.retryAttempt ||
          cur.retryMaxAttempts !== next.retryMaxAttempts
        )
      ) {
        lastAppliedSnapshotMetaRef.current = null;
        deferredSnapshotRef.current = null;
        if (switchingChatRef.current) {
          switchingChatRef.current = false;
          setSwitchingChat(false);
        }
        if (loadingOlderRef.current) {
          loadingOlderRef.current = null;
          setLoadingOlderTurns(false);
          setLoadOlderFailed(true);
        }
        dispatchPendingQueue({ type: "CLEAR_CONFIRMED" });
      }
      const wasDisconnected = forcePruneOptimistic || Boolean(cur.disconnectedReason);
      const recoveredConnection = Boolean(cur.disconnectedReason) && !next.fallback && Boolean(next.detail);

      // Guard against out-of-order / stale snapshots regressing live state (such as
      // dropping a newly queued 2nd follow-up back to 1 item) on the same session/chat
      // stream when not recovering from a disconnect or fallback transition.
      if (
        next.detail &&
        !forcePruneOptimistic &&
        !wasDisconnected &&
        !cur.fallback &&
        !next.fallback &&
        cur.detail &&
        cur.detail.resource === next.detail.resource &&
        cur.detail.chatUri === next.detail.chatUri &&
        cur.requestedMaxTurns === next.requestedMaxTurns
      ) {
        const prevMeta = lastAppliedSnapshotMetaRef.current;
        if (
          prevMeta &&
          prevMeta.resource === next.detail.resource &&
          prevMeta.chatUri === next.detail.chatUri &&
          prevMeta.requestedMaxTurns === next.requestedMaxTurns
        ) {
          const incomingSeq =
            typeof next.snapshotSeq === "number" && Number.isFinite(next.snapshotSeq)
              ? next.snapshotSeq
              : null;
          if (incomingSeq !== null && prevMeta.snapshotSeq !== null) {
            if (incomingSeq < prevMeta.snapshotSeq) {
              return;
            }
          } else {
            const incomingUpdatedMs = next.updatedAt ? Date.parse(next.updatedAt) : NaN;
            const curPendingLen = cur.detail.pendingMessages?.length ?? 0;
            const nextPendingLen = next.detail.pendingMessages?.length ?? 0;
            const regressesPendingWithoutTurnOrStatusProgress =
              curPendingLen > 0 &&
              nextPendingLen < curPendingLen &&
              next.detail.statusKey === cur.detail.statusKey &&
              next.detail.totalTurns <= cur.detail.totalTurns;
            if (
              Number.isFinite(incomingUpdatedMs) &&
              prevMeta.updatedAtMs !== null &&
              incomingUpdatedMs < prevMeta.updatedAtMs &&
              regressesPendingWithoutTurnOrStatusProgress
            ) {
              return;
            }
          }
        }
      }

      if (switchingChatRef.current) {
        switchingChatRef.current = false;
        setSwitchingChat(false);
      }

      if (next.detail) {
        const incomingSeq =
          typeof next.snapshotSeq === "number" && Number.isFinite(next.snapshotSeq)
            ? next.snapshotSeq
            : null;
        const incomingUpdatedMs = next.updatedAt ? Date.parse(next.updatedAt) : NaN;
        lastAppliedSnapshotMetaRef.current = {
          resource: next.detail.resource,
          chatUri: next.detail.chatUri,
          requestedMaxTurns: next.requestedMaxTurns,
          snapshotSeq: incomingSeq,
          updatedAtMs: Number.isFinite(incomingUpdatedMs) ? incomingUpdatedMs : null,
        };
        const serverPending = next.detail.pendingMessages ?? [];
        latestPendingMessagesRef.current = serverPending;
        latestPendingIdsRef.current = new Set(serverPending.map((pm) => pm.id));
        for (const pm of serverPending) {
          pendingResyncProbedIdsRef.current.delete(`add:${pm.id}`);
        }

        // Reconcile / prune optimistic pending add & remove entries ATOMICALLY with the
        // applied snapshot through the pure state machine (zero React commits when empty
        // or unchanged; never clears `inFlight === true` entries on streaming deltas).
        if (
          pendingQueueStateRef.current.adding.length > 0 ||
          pendingQueueStateRef.current.removing.length > 0
        ) {
          dispatchPendingQueue({
            type: "SNAPSHOT_APPLIED",
            serverItems: serverPending,
            statusKey: next.detail.statusKey,
            totalTurns: next.detail.totalTurns,
            nowMs,
            forceClear: wasDisconnected,
          });
        }

        if (loadingOlderRef.current) {
          const pendingOlder = loadingOlderRef.current;
          if (next.detail.historyLoadError) {
            loadingOlderRef.current = null;
            setLoadingOlderTurns(false);
            setLoadOlderFailed(true);
          } else if (
            next.detail.turnOffset < pendingOlder.prevTurnOffset ||
            next.detail.turns.length > pendingOlder.prevTurnCount ||
            next.detail.turnOffset === 0 ||
            next.detail.turns.length >= pendingOlder.targetMaxTurns ||
            next.detail.turns.length >= MAX_LOADABLE_TURNS
          ) {
            loadingOlderRef.current = null;
            setLoadingOlderTurns(false);
            setLoadOlderFailed(false);
          }
        }

        const shouldRetryDraftAfterReconnect =
          (recoveredConnection || retryDraftAfterReconnectRef.current) &&
          !next.fallback &&
          Boolean(next.detail) &&
          !draftLoadInFlightRef.current &&
          nowMs - lastDraftReconnectRetryAtRef.current >= DRAFT_RECONNECT_RETRY_COOLDOWN_MS;
        if (shouldRetryDraftAfterReconnect) {
          retryDraftAfterReconnectRef.current = false;
        }
        if (shouldRetryDraftAfterReconnect && !hasPendingOrInFlightChatDraftSave(sessionUri)) {
          const warning = getMemoryDraftSaveWarning(sessionUri);
          if (warning?.kind === "error" && warning.retryAfterReconnect) {
            lastDraftReconnectRetryAtRef.current = nowMs;
            const unsettledClear = getLatestUnsettledAcceptedSendClear(sessionUri);
            persistChatDraftNow(
              sessionUri,
              getMemoryChatDraft(sessionUri) ?? null,
              undefined,
              undefined,
              undefined,
              unsettledClear ? { acceptedSendClear: unsettledClear } : undefined,
            );
          }
        }

        const curLoadErr = draftLoadErrorRef.current;
        const shouldRetryDraftLoadAfterReconnect =
          Boolean(curLoadErr?.retryAfterReconnect) &&
          !next.fallback &&
          Boolean(next.detail) &&
          !draftLoadInFlightRef.current &&
          (recoveredConnection ||
            (retryDraftLoadAfterReconnectRef.current &&
              nowMs - lastDraftLoadReconnectRetryAtRef.current >= DRAFT_LOAD_RECONNECT_RETRY_COOLDOWN_MS));
        if (shouldRetryDraftLoadAfterReconnect) {
          retryDraftLoadAfterReconnectRef.current = false;
          lastDraftLoadReconnectRetryAtRef.current = nowMs;
          runChatDraftLoadRef.current(sessionUri, { allowAutoRetry: false });
        }
      }

      // Once any local read mutation has settled (`arrivedWithoutInFlightRead`), a fresh
      // server snapshot is authoritative even if `mergedDetail === cur.detail` (e.g. when
      // initial `detail.isRead` was `false`, auto-read settled without an intervening `true`
      // snapshot, and native VS Code subsequently emitted `isRead: false`).
      if (
        arrivedWithoutInFlightRead &&
        next.detail &&
        !inFlightReadToggleSeqRef.current[next.detail.resource]
      ) {
        const incomingUri = next.detail.resource;
        const incomingRevisionMs = Date.parse(
          next.detail.sessionModifiedAt ?? next.detail.modifiedAt ?? "",
        );
        const unreadRevisionMs = Date.parse(
          explicitUnreadRevisionRef.current.get(incomingUri) ?? "",
        );
        const revisionAdvanced =
          Number.isFinite(incomingRevisionMs) &&
          Number.isFinite(unreadRevisionMs) &&
          incomingRevisionMs > unreadRevisionMs + 1000;
        const preserveExplicitUnread =
          next.detail.isRead !== false &&
          explicitUnreadInVisitRef.current.has(incomingUri) &&
          !revisionAdvanced;
        if (preserveExplicitUnread) {
          setVisitLocalReadOverride(
            incomingUri,
            false,
            explicitUnreadRevisionRef.current.get(incomingUri) ?? null,
          );
        } else if (next.detail.isRead !== false) {
          explicitUnreadInVisitRef.current.delete(incomingUri);
          explicitUnreadRevisionRef.current.delete(incomingUri);
        }
        if (
          !preserveExplicitUnread &&
          localReadOverrideStateRef.current?.sessionUri === incomingUri
        ) {
          localReadOverrideStateRef.current = null;
          setLocalReadOverrideState(null);
        }
      }

      const mergedDetail = next.detail ? mergeStableDetail(cur.detail, next.detail) : null;
      if (recoveringWireRef.current) {
        recoveringWireRef.current = null;
        setWireRecovering(false);
      }
      if (
        cur.receivedOnce &&
        mergedDetail === cur.detail &&
        cur.requestedMaxTurns === next.requestedMaxTurns &&
        cur.fallback === next.fallback &&
        cur.versionWarning === next.versionWarning &&
        cur.disconnectedReason === null &&
        next.disconnectedReason === null &&
        !cur.reconnecting &&
        !next.reconnecting &&
        cur.retryAttempt === null &&
        cur.retryMaxAttempts === null &&
        next.retryAttempt === null &&
        next.retryMaxAttempts === null
      ) {
        // Semantically identical snapshot — skip enqueuing any React state update
        // so ChatDetail, TurnCard, MarkdownView, and InputRequestPanel do 0 work.
        return;
      }
      const resolved: DetailStreamState = {
        ...next,
        detail: mergedDetail,
      };
      streamStateRef.current = resolved;
      setStreamState(resolved);
    },
    [
      dispatchPendingQueue,
      persistChatDraftNow,
      sessionUri,
      isTextInputInteractionActiveNow,
    ],
  );

  const subInput = useMemo(
    () => ({
      sessionUri,
      chatUri: selectedChatUri,
      maxTurns,
      nonce,
      delivery: "progressive-v2" as const,
      watchId: createClientRequestId("watch"),
    }),
    [sessionUri, selectedChatUri, maxTurns, nonce],
  );
  const handleEvent = useCallback(
    (incoming: ChatWatchEvent) => {
      if (!requestGuard.isMounted()) return;
      // The SDK calls the latest handler even for an event from the prior subscription.
      // Untagged legacy snapshots are still accepted during a rolling update.
      const sequenced = incoming.type === "preview" || incoming.type === "delta" ||
        (incoming.type === "snapshot" && !!incoming.streamId);
      if ((incoming.watchId || sequenced) && incoming.watchId !== subInput.watchId) return;
      if (recoveringWireRef.current === subInput.watchId) return;
      if (incoming.type === "preview") {
        if (
          incoming.preview.sessionUri === sessionUri &&
          (!selectedChatUri || selectedChatUri === incoming.preview.chatUri) &&
          !wireSnapshotRef.current &&
          !streamStateRef.current.detail
        ) {
          setOpeningPreview({ watchId: subInput.watchId, preview: incoming.preview });
        }
        return;
      }
      let event: Extract<ChatWatchEvent, { type: "snapshot" | "disconnected" }>;
      if (incoming.type === "delta") {
        if (incoming.meta.resource !== sessionUri) return;
        const base = wireSnapshotRef.current;
        if (
          base?.streamId === incoming.streamId &&
          (base.snapshotSeq ?? 0) >= incoming.snapshotSeq
        ) return;
        const detail =
          base?.streamId === incoming.streamId &&
          base.snapshotSeq === incoming.baseSeq &&
          incoming.snapshotSeq === incoming.baseSeq + 1
            ? applyChatWindowDelta(base.detail, incoming)
            : null;
        if (!detail || !base) {
          // Retain the last good UI and ask for one new baseline per broken stream.
          if (!recoveringWireRef.current) {
            recoveringWireRef.current = subInput.watchId;
            deferredSnapshotRef.current = null;
            setWireRecovering(true);
            bumpNonce(Boolean(loadingOlderRef.current));
          }
          return;
        }
        event = { ...base, detail, updatedAt: incoming.updatedAt, snapshotSeq: incoming.snapshotSeq };
      } else {
        event = incoming;
      }
      if (event.type === "snapshot") {
        if (event.detail.resource !== sessionUri) return;
        const base = wireSnapshotRef.current;
        if (event.streamId && base?.streamId === event.streamId &&
          (base.snapshotSeq ?? 0) >= (event.snapshotSeq ?? 0)) return;
        wireSnapshotRef.current = event;
        const next: DetailStreamState = {
          detail: event.detail,
          fallback: event.fallback,
          versionWarning: event.versionWarning,
          disconnectedReason: null,
          reconnecting: false,
          retryAttempt: null,
          retryMaxAttempts: null,
          updatedAt: event.updatedAt,
          snapshotSeq: event.snapshotSeq ?? null,
          receivedOnce: true,
          requestedMaxTurns: activeSubMaxTurnsRef.current,
        };
        const arrivedWithoutInFlightRead = !inFlightReadToggleSeqRef.current[event.detail.resource];
        // During active scroll/drag, momentum coast, or text-selection drag, defer snapshot
        // AND optimistic reconciliation atomically until gesture end to prevent mid-gesture
        // layout shifts or optimistic-item flicker.
        if (isScrollInteractionActiveNow() || textSelectingRef.current) {
          deferredSnapshotRef.current = { state: next, arrivedWithoutInFlightRead };
          if (!textSelectingRef.current) {
            scheduleDeferredScrollReleaseRef.current();
          }
          return;
        }
        applyDetailSnapshot(next, false, arrivedWithoutInFlightRead);
      } else {
        wireSnapshotRef.current = null;
        const deferredState = deferredSnapshotRef.current?.state;
        const prev =
          deferredState?.detail &&
          deferredState.detail.resource === sessionUri
            ? deferredState
            : streamStateRef.current;
        const nextReconnecting = Boolean(event.reconnecting);
        const nextAttempt = typeof event.attempt === "number" ? event.attempt : null;
        const nextMax = typeof event.maxAttempts === "number" ? event.maxAttempts : null;
        if (
          prev.receivedOnce &&
          prev.disconnectedReason === event.reason &&
          prev.reconnecting === nextReconnecting &&
          prev.retryAttempt === nextAttempt &&
          prev.retryMaxAttempts === nextMax
        ) {
          return;
        }
        const resolved: DetailStreamState = {
          ...prev,
          disconnectedReason: event.reason,
          reconnecting: nextReconnecting,
          retryAttempt: nextAttempt,
          retryMaxAttempts: nextMax,
          updatedAt: event.updatedAt,
          receivedOnce: true,
        };
        applyDetailSnapshot(resolved, false, false);
      }
    },
    [
      applyDetailSnapshot,
      bumpNonce,
      dispatchPendingQueue,
      isScrollInteractionActiveNow,
      isTextInputInteractionActiveNow,
      requestGuard,
      selectedChatUri,
      sessionUri,
      subInput.watchId,
    ],
  );
  // Keep `activeSubMaxTurnsRef` synchronized strictly at the passive-effect boundary
  // immediately before `useSubscription` re-subscribes so every snapshot carries the exact
  // `maxTurns` requested by the subscription that produced it (even for synchronous emits).
  useEffect(() => {
    activeSubMaxTurnsRef.current = subInput.maxTurns;
    wireSnapshotRef.current = null;
  }, [subInput]);
  const subscription = useSubscription(chatWatchSub, subInput, handleEvent);
  useLayoutEffect(() => {
    subscriptionStatusRef.current = subscription.status;
  }, [subscription.status]);

  const waitingForFirstDetail = !detail && !streamState.disconnectedReason &&
    subscription.status !== "error" && subscription.status !== "closed";
  useEffect(() => {
    setSlowOpening(false);
    if (!waitingForFirstDetail) return;
    const timer = setTimeout(() => setSlowOpening(true), 3500);
    return () => clearTimeout(timer);
  }, [subInput.watchId, waitingForFirstDetail]);

  // Clear stale confirmed optimistic placeholders on explicit reconnect (`nonce` bump)
  // or subscription transport error/close, while preserving in-flight RPCs and allowing
  // `handleLoadOlder` retries at the 50-turn cap to bump `nonce` without self-cancelling.
  const prevNonceRef = useRef(nonce);
  useEffect(() => {
    if (prevNonceRef.current === nonce) return;
    prevNonceRef.current = nonce;
    lastAppliedSnapshotMetaRef.current = null;
    dispatchPendingQueue({ type: "CLEAR_CONFIRMED" });
    if (loadOlderRetryNonceRef.current === nonce) {
      loadOlderRetryNonceRef.current = null;
      return;
    }
    if (loadingOlderRef.current) {
      loadingOlderRef.current = null;
      setLoadingOlderTurns(false);
    }
    setLoadOlderFailed(false);
  }, [nonce, dispatchPendingQueue]);

  useEffect(() => {
    if (subscription.status === "error" || subscription.status === "closed") {
      lastAppliedSnapshotMetaRef.current = null;
      if (switchingChatRef.current) {
        switchingChatRef.current = false;
        setSwitchingChat(false);
      }
      if (loadingOlderRef.current) {
        loadingOlderRef.current = null;
        setLoadingOlderTurns(false);
        setLoadOlderFailed(true);
      }
      dispatchPendingQueue({ type: "CLEAR_CONFIRMED" });
    }
  }, [subscription.status, dispatchPendingQueue]);

  // Event-driven wakeup timer for the pending-queue state machine:
  // 1. At `createdAtMs + 8s` for `inFlight === true`: flips copy to "同步较慢"/"移除较慢" (NEVER drops!).
  // 2. At `confirmedAtMs + 3s` for confirmed entries: expires post-confirm grace cleanly.
  // 3. If JS timer fires early (premature wakeup), `queueTimerTick` re-arms accurately.
  // Runs ZERO timers when idle or once all in-flight items are already marked slow.
  useEffect(() => {
    if (pendingQueueState.adding.length === 0 && pendingQueueState.removing.length === 0) return;
    const nowMs = Date.now();
    const nextWakeAt = computeNextPendingQueueWakeupMs(pendingQueueState, nowMs);
    if (nextWakeAt === null) return;
    const timerScopeGen = requestGuard.getScopeGen();
    const delayMs = Math.max(16, nextWakeAt - nowMs + 16);
    const timer = setTimeout(() => {
      if (!requestGuard.isMounted() || requestGuard.getScopeGen() !== timerScopeGen) return;
      const tickNow = Date.now();
      setQueueClockMs(tickNow);
      const curDetail = streamStateRef.current.detail;
      const serverItems = curDetail?.pendingMessages ?? [];
      const serverIdSet = new Set(serverItems.map((pm) => pm.id));
      const curQueue = pendingQueueStateRef.current;
      const missingConfirmedKeys: string[] = [];
      if (curDetail && curDetail.statusKey !== "idle") {
        for (const add of curQueue.adding) {
          if (
            add.inFlight !== true &&
            typeof add.confirmedAtMs === "number" &&
            tickNow - add.confirmedAtMs >= OPTIMISTIC_POST_CONFIRM_GRACE_MS &&
            add.serverPendingId &&
            !serverIdSet.has(add.serverPendingId)
          ) {
            const key = `add:${add.serverPendingId}`;
            if (!pendingResyncProbedIdsRef.current.has(key)) {
              missingConfirmedKeys.push(key);
            }
          }
        }
        for (const rem of curQueue.removing) {
          if (
            rem.inFlight !== true &&
            typeof rem.confirmedAtMs === "number" &&
            tickNow - rem.confirmedAtMs >= OPTIMISTIC_POST_CONFIRM_GRACE_MS &&
            serverIdSet.has(rem.id)
          ) {
            const key = `rm:${rem.id}`;
            if (!pendingResyncProbedIdsRef.current.has(key)) {
              missingConfirmedKeys.push(key);
            }
          }
        }
      }
      dispatchPendingQueue({
        type: "TICK",
        serverItems,
        statusKey: curDetail?.statusKey ?? null,
        totalTurns: curDetail?.totalTurns ?? null,
        nowMs: tickNow,
      });
      if (missingConfirmedKeys.length > 0 && curDetail) {
        for (const key of missingConfirmedKeys) {
          pendingResyncProbedIdsRef.current.add(key);
        }
        const probeToken = requestGuard.begin("pendingQueueResync");
        const probeSessionUri = curDetail.resource;
        const probeChatUri = curDetail.chatUri;
        void fetchSessionDetailRpcRef
          .current({
            sessionUri: probeSessionUri,
            chatUri: probeChatUri,
            turns: Math.min(20, maxTurnsRef.current),
            compactToolDetails: true,
          })
          .then((res) => {
            if (!requestGuard.isLatest(probeToken) || !res?.detail || recoveringWireRef.current) return;
            const liveCur = streamStateRef.current;
            if (
              !liveCur.detail ||
              liveCur.detail.resource !== res.detail.resource ||
              (probeChatUri && res.detail.chatUri && res.detail.chatUri !== probeChatUri)
            ) {
              return;
            }
            const probeState: DetailStreamState = {
              ...liveCur,
              detail: res.detail,
              fallback: Boolean(res.fallback),
              versionWarning: res.versionWarning ?? null,
              updatedAt: liveCur.updatedAt ?? new Date().toISOString(),
              snapshotSeq:
                typeof liveCur.snapshotSeq === "number" ? liveCur.snapshotSeq : null,
              receivedOnce: true,
            };
            if (isScrollInteractionActiveNow() || textSelectingRef.current) {
              deferredSnapshotRef.current = {
                state: probeState,
                arrivedWithoutInFlightRead: !inFlightReadToggleSeqRef.current[res.detail.resource],
              };
              if (!textSelectingRef.current) {
                scheduleDeferredScrollReleaseRef.current();
              }
              return;
            }
            applyDetailSnapshot(
              probeState,
              false,
              !inFlightReadToggleSeqRef.current[res.detail.resource],
            );
          })
          .catch(() => {
            // Best-effort read-only reconciliation fallback
          });
      }
      if (computeNextPendingQueueWakeupMs(pendingQueueStateRef.current, tickNow) !== null) {
        setQueueTimerTick((n) => n + 1);
      }
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [
    pendingQueueState,
    queueTimerTick,
    dispatchPendingQueue,
    requestGuard,
    applyDetailSnapshot,
    isScrollInteractionActiveNow,
  ]);

  // Safety timeout for `loadingOlderTurns` so weak/stalled streams unlock retry clearly.
  useEffect(() => {
    if (!loadingOlderTurns) return;
    const token = requestGuard.begin("loadOlder");
    const timer = setTimeout(() => {
      if (!requestGuard.isLatest(token)) return;
      loadingOlderRef.current = null;
      setLoadingOlderTurns(false);
      setLoadOlderFailed(true);
    }, LOAD_OLDER_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [loadingOlderTurns, requestGuard]);

  useEffect(() => {
    if (typeof AppState?.addEventListener !== "function") return;
    let prev = AppState.currentState ?? "active";
    const sub = AppState.addEventListener("change", (next) => {
      if (!requestGuard.isMounted()) return;
      setAppStateActive(next === "active");
      if (next === "background" || next === "inactive") {
        flushPendingChatDraftRef.current();
        flushReadingPositionRef.current({ immediate: true });
        flushDebouncedReadingPositionSave();
      }
      const resumed = (prev === "background" || prev === "inactive") && next === "active";
      prev = next;
      if (resumed) {
        endTextInputInteraction();
        const activeSessionUri = currentSessionUriRef.current;
        const warning = getMemoryDraftSaveWarning(activeSessionUri);
        if (warning?.kind === "error" && warning.retryAfterReconnect) {
          retryDraftAfterReconnectRef.current = true;
        }
        const curStream = streamStateRef.current;
        const streamUnhealthy = Boolean(
          curStream.disconnectedReason ||
            curStream.fallback ||
            subscriptionStatusRef.current === "error" ||
            subscriptionStatusRef.current === "closed",
        );
        if (draftLoadErrorRef.current?.retryAfterReconnect) {
          if (streamUnhealthy) {
            retryDraftLoadAfterReconnectRef.current = true;
          } else if (!draftLoadInFlightRef.current) {
            lastDraftLoadReconnectRetryAtRef.current = Date.now();
            runChatDraftLoadRef.current(activeSessionUri, { allowAutoRetry: false });
          }
        }
        bumpNonce();
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, [bumpNonce, endTextInputInteraction, requestGuard]);

  const hasInputNeeded = Boolean(detail && detail.inputNeeded.length > 0);
  useEffect(() => {
    if (!hasInputNeeded) {
      answerInputFocusedRef.current = false;
      focusedAnswerInputRef.current = null;
      if (answerRevealTimerRef.current) {
        clearTimeout(answerRevealTimerRef.current);
        answerRevealTimerRef.current = null;
      }
      setAnswerInputFocused(false);
      setAnswerKeyboardAction(null);
      if (innerInputSelectingRef.current) {
        innerInputSelectingRef.current = false;
        const stillSelecting = recomputeTextSelectingRef();
        setIsInnerInputSelecting(false);
        if (!stillSelecting) {
          flushDeferredAfterGestureRef.current();
        }
      }
    }
  }, [hasInputNeeded, recomputeTextSelectingRef]);

  const handleAnswerKeyboardActionChange = useCallback(
    (itemId: string, action: AnswerKeyboardAction | null) => {
      setAnswerKeyboardAction((current) => {
        if (action) {
          return action;
        }
        return current?.itemId === itemId ? null : current;
      });
    },
    [],
  );

  // If the pending message being edited was consumed by the running turn
  // (removed from detail.pendingMessages by a snapshot), transition smoothly
  // out of pending-edit mode while preserving the user's unsent text as a
  // normal per-chat draft (never discarding it, never auto-sending it, never
  // recreating the consumed queue item).
  const editingPendingStillExists = useMemo(() => {
    if (!editingPending || !detail?.pendingMessages) return false;
    return detail.pendingMessages.some((pm) => pm.id === editingPending.id);
  }, [editingPending, detail?.pendingMessages]);

  const resolvedFollowUp = useMemo(() => {
    const data = composeOptionsQuery.data;
    if (data?.connected && data.models.length > 0) {
      return resolveFollowUpModelAndThinking({
        draftModel: followUpModelExplicit || editingPending || activePreservedEditId
          ? followUpModel
          : null,
        draftThinking: followUpThinkingExplicit || editingPending ? followUpThinking : null,
        userTouchedThinking: followUpThinkingExplicit,
        editingPending: Boolean(editingPending),
        chatModel: detail?.model ?? null,
        chatThinking: detail?.thinking ?? null,
        chatThinkingSource: detail?.thinkingSource ?? "host_unexposed",
        models: data.models,
        blockedModels,
        defaultModel: data.defaultModel,
        defaultModelConfigured: data.defaultModelConfigured,
        recommendedDefaultModel: data.recommendedDefaultModel,
        defaultThinking: data.defaultThinking,
      });
    }
    return null;
  }, [
    composeOptionsQuery.data,
    blockedModels,
    followUpModel,
    followUpModelExplicit,
    followUpThinking,
    followUpThinkingExplicit,
    editingPending,
    activePreservedEditId,
    detail?.model,
    detail?.thinking,
    detail?.thinkingSource,
  ]);

  const effectiveFollowUpModelId = useMemo(() => {
    if (resolvedFollowUp?.model) {
      return resolvedFollowUp.model.id;
    }
    return (
      followUpModel ||
      (detail?.model && !isPolicyBlockedModelId(detail.model, blockedModels) ? detail.model : null) ||
      (composeOptionsQuery.data?.defaultModel &&
      !isPolicyBlockedModelId(composeOptionsQuery.data.defaultModel, blockedModels)
        ? composeOptionsQuery.data.defaultModel
        : null) ||
      null
    );
  }, [resolvedFollowUp, followUpModel, detail?.model, blockedModels, composeOptionsQuery.data]);

  const selectedModelObj: ModelOption | null = useMemo(() => {
    if (resolvedFollowUp?.model) return resolvedFollowUp.model;
    if (!effectiveFollowUpModelId) return null;
    return (
      eligibleModels.find(
        (m) => m.id.toLowerCase() === effectiveFollowUpModelId.toLowerCase(),
      ) ?? null
    );
  }, [resolvedFollowUp, eligibleModels, effectiveFollowUpModelId]);

  const detailThinkingFallback =
    detail?.thinking &&
    detail.thinkingSource !== "host_unexposed" &&
    (!effectiveFollowUpModelId ||
      !detail.model ||
      effectiveFollowUpModelId.toLowerCase() === detail.model.toLowerCase())
      ? detail.thinking
      : null;
  const visibleFollowUpThinking =
    followUpThinkingExplicit || editingPending
      ? followUpThinking
      : resolvedFollowUp?.thinking ??
        detailThinkingFallback ??
        followUpThinking;

  const followUpModelStatusNote = useMemo(() => {
    if (!resolvedFollowUp || !resolvedFollowUp.model) return null;
    if (resolvedFollowUp.fellBackFrom) {
      const reason =
        resolvedFollowUp.fellBackReason === "blocked"
          ? "已被屏蔽规则拦截"
          : resolvedFollowUp.fellBackReason === "hidden"
            ? "已在 VS Code 中隐藏"
            : "当前在 VS Code 中不可用";
      return `原模型「${resolvedFollowUp.fellBackFrom}」${reason}，已回退为 ${resolvedFollowUp.model.id}。`;
    }
    if (resolvedFollowUp.thinkingStatus === "tier_unsupported" && resolvedFollowUp.fellBackThinkingFrom) {
      return `上次思考档位「${resolvedFollowUp.fellBackThinkingFrom}」不受 ${resolvedFollowUp.model.id} 支持，已回退为模型默认档位。`;
    }
    if (resolvedFollowUp.source === "chat") {
      if (resolvedFollowUp.thinkingStatus === "inherited_explicit" && resolvedFollowUp.thinking) {
        return `已沿用本对话上次思考档位：${resolvedFollowUp.thinking}`;
      }
      if (resolvedFollowUp.thinkingStatus === "inherited_default" && resolvedFollowUp.thinking) {
        return `已沿用本对话上次思考档位：${resolvedFollowUp.thinking}（模型默认）`;
      }
      if (resolvedFollowUp.thinkingStatus === "host_unexposed") {
        return "VS Code Host 未暴露本对话上次思考档位，将按模型原生默认档位执行。";
      }
    }
    return null;
  }, [resolvedFollowUp]);

  // Synchronize follow-up model & reasoning tier whenever compose options or this
  // specific conversation's last-used model/tier settle. Intentional per-chat user
  // choices are never overwritten; unavailable/blocked models fall back cleanly.
  useEffect(() => {
    const data = composeOptionsQuery.data;
    if (!data?.connected || !resolvedFollowUp) return;

    const matched = resolvedFollowUp.model;
    if (!matched) {
      if (followUpThinking) {
        setFollowUpThinking(null);
      }
      return;
    }

    // If an explicit per-chat draft model was unavailable/blocked, normalize to resolved fallback.
    // BUT: never overwrite a model that the user explicitly selected (from mobile Paseo or
    // the model picker) just because the last turn was silently rerouted by Copilot.
    if (followUpModel && resolvedFollowUp.source !== "draft") {
      if (followUpModelExplicit) {
        // User explicitly chose this model — keep it as long as it's still eligible.
        // Only fall back if it's actually blocked or truly unavailable (which the
        // resolver would catch by setting source to something other than "draft").
        if (isPolicyBlockedModelId(followUpModel, blockedModels)) {
          setFollowUpModel(matched.id);
          setFollowUpModelExplicit(false);
          if (followUpThinking !== resolvedFollowUp.thinking) {
            setFollowUpThinking(resolvedFollowUp.thinking);
          }
          setFollowUpThinkingExplicit(false);
          userTouchedThinkingRef.current = false;
        }
        // Otherwise: the user's explicit model survives. Don't overwrite.
      } else {
        setFollowUpModel(matched.id);
        if (followUpThinking !== resolvedFollowUp.thinking) {
          setFollowUpThinking(resolvedFollowUp.thinking);
        }
        setFollowUpThinkingExplicit(false);
        userTouchedThinkingRef.current = false;
      }
      return;
    }

    // When followUpModel is inherited (not explicit), keep it in sync with the
    // resolved model.  When explicit, don't silently change it.
    if (followUpModel && followUpModel !== matched.id && !followUpModelExplicit) {
      setFollowUpModel(matched.id);
    }

    if (followUpThinking && !matched.thinkingLevels.includes(followUpThinking)) {
      setFollowUpThinking(resolvedFollowUp.thinking);
      return;
    }

    // When the user hasn't manually overridden thinking on this chat draft, keep
    // followUpThinking faithfully matched to this conversation's resolved tier
    // (including setting inherited tier OR clearing to null when host_unexposed).
    if (!followUpThinkingExplicit && !editingPending) {
      const nextInherited =
        resolvedFollowUp.thinking && matched.thinkingLevels.includes(resolvedFollowUp.thinking)
          ? resolvedFollowUp.thinking
          : null;
      if (followUpThinking !== nextInherited) {
        setFollowUpThinking(nextInherited);
      }
    }
  }, [
    composeOptionsQuery.data,
    resolvedFollowUp,
    followUpModel,
    followUpModelExplicit,
    followUpThinking,
    followUpThinkingExplicit,
    editingPending,
  ]);

  // Base every draft write on the latest memory mirror so a prompt edit and a question-answer
  // edit landing in the same tick never overwrite each other with stale closure state.
  // Monotonic write metadata (`revision`, `clientId`, `updatedAt`) and server-ACK CAS are
  // assigned exclusively by `enqueueSerializedChatDraftSave` when dispatching the RPC.
  const buildChatDraft = useCallback(
    (overrides?: Partial<ChatDraft>): ChatDraft => {
      const latest = getMemoryChatDraft(sessionUri);
      const nextPreserved =
        overrides && "preservedEdits" in overrides
          ? overrides.preservedEdits
          : (latest?.preservedEdits ?? preservedEdits);
      const cleanPreserved =
        Array.isArray(nextPreserved) && nextPreserved.length > 0
          ? nextPreserved.filter((item) => item.text.length > 0)
          : undefined;
      const nextSnapshots =
        overrides && "conflictSnapshots" in overrides
          ? overrides.conflictSnapshots
          : (latest?.conflictSnapshots ?? conflictSnapshots);
      const cleanSnapshots =
        Array.isArray(nextSnapshots) && nextSnapshots.length > 0 ? nextSnapshots : undefined;
      const nextOrigin =
        overrides && "sourcePending" in overrides
          ? overrides.sourcePending
          : (latest?.sourcePending ?? sourcePending);
      const nextActivePreservedId =
        overrides && "activePreservedEditId" in overrides
          ? overrides.activePreservedEditId
          : (latest?.activePreservedEditId ?? activePreservedEditId);
      const nextThinkingExplicit =
        overrides && "thinkingExplicit" in overrides
          ? Boolean(overrides.thinkingExplicit)
          : overrides && "thinking" in overrides
            ? Boolean(overrides.thinking)
            : latest !== null
              ? isDraftThinkingExplicit(latest)
              : followUpThinkingExplicit;
      const nextThinking =
        overrides && "thinking" in overrides
          ? (overrides.thinking ?? null)
          : latest !== null
            ? (latest.thinking ?? null)
            : nextThinkingExplicit
              ? followUpThinking
              : null;
      return {
        sessionUri,
        prompt: overrides && "prompt" in overrides ? (overrides.prompt ?? "") : (latest?.prompt ?? followUpPromptRef.current),
        model: overrides && "model" in overrides
          ? (overrides.model ?? null)
          : (latest?.model ?? (followUpModelExplicit ? followUpModel : null)),
        thinking: nextThinking,
        ...(nextThinkingExplicit ? { thinkingExplicit: true } : {}),
        mode: overrides && "mode" in overrides ? overrides.mode : latest?.mode,
        ...(nextOrigin ? { sourcePending: nextOrigin } : {}),
        ...(nextActivePreservedId ? { activePreservedEditId: nextActivePreservedId } : {}),
        inputDrafts: overrides?.inputDrafts ?? latest?.inputDrafts ?? inputDrafts,
        preservedEdits: cleanPreserved,
        ...(cleanSnapshots ? { conflictSnapshots: cleanSnapshots } : {}),
        updatedAt: new Date().toISOString(),
      };
    },
    [
      sessionUri,
      followUpPrompt,
      followUpModel,
      followUpModelExplicit,
      followUpThinking,
      followUpThinkingExplicit,
      sourcePending,
      activePreservedEditId,
      inputDrafts,
      preservedEdits,
      conflictSnapshots,
    ],
  );

  // Auto-save edits while modifying a queued message so navigating Back, unmounting,
  // or switching apps NEVER discards unsent edits or their source-pending origin.
  const schedulePendingEditAutoSave = useCallback(
    (
      pm: PendingMessage,
      nextText: string,
      nextModel: string | null,
      nextThinking: string | null,
      nextThinkingExplicit?: boolean,
    ) => {
      const origin = buildPendingOrigin(pm);
      const base = preEditNormalDraftRef.current;
      const entryThinkingExplicit =
        nextThinkingExplicit !== undefined ? nextThinkingExplicit : Boolean(nextThinking);
      const hasDistinctNormal = Boolean(
        base?.prompt.trim() && base.prompt.trim() !== nextText.trim(),
      );
      if (hasDistinctNormal && base) {
        bumpChatPreservedEditEpoch(sessionUri, pm.id);
        if (!nextText.length) {
          scheduleChatDraftSave(
            sessionUri,
            buildChatDraft({
              prompt: base.prompt,
              model: base.model,
              thinking: base.thinking,
              thinkingExplicit: base.thinkingExplicit,
              sourcePending: base.sourcePending,
              preservedEdits: base.preservedEdits,
              activePreservedEditId: null,
            }),
          );
          return;
        }
        const entry: PreservedQueueEdit = {
          id: pm.id,
          kind: pm.kind,
          text: nextText,
          model: nextModel,
          thinking: nextThinking,
          ...(entryThinkingExplicit ? { thinkingExplicit: true } : {}),
          originalTextHash: origin.originalTextHash,
          ...(origin.originalTextPreview ? { originalTextPreview: origin.originalTextPreview } : {}),
          savedAt: new Date().toISOString(),
          reason: "已自动保存编辑中的排队草稿（未覆盖原追问草稿，未自动发送）。",
        };
        const nextPreserved = [entry, ...base.preservedEdits.filter((p) => p.id !== pm.id)];
        scheduleChatDraftSave(
          sessionUri,
          buildChatDraft({
            prompt: base.prompt,
            model: base.model,
            thinking: base.thinking,
            thinkingExplicit: base.thinkingExplicit,
            sourcePending: base.sourcePending,
            preservedEdits: nextPreserved,
            activePreservedEditId: pm.id,
          }),
        );
        return;
      }

      bumpChatPromptDraftEpoch(sessionUri);
      if (!nextText.length) {
        setSourcePending(null);
        scheduleChatDraftSave(
          sessionUri,
          buildChatDraft({
            prompt: "",
            model: nextModel,
            thinking: nextThinking,
            thinkingExplicit: entryThinkingExplicit,
            sourcePending: null,
            activePreservedEditId: null,
          }),
        );
        return;
      }
      setSourcePending(origin);
      scheduleChatDraftSave(
        sessionUri,
        buildChatDraft({
          prompt: nextText,
          model: nextModel,
          thinking: nextThinking,
          thinkingExplicit: entryThinkingExplicit,
          sourcePending: origin,
          activePreservedEditId: null,
        }),
      );
    },
    [sessionUri, buildChatDraft, scheduleChatDraftSave],
  );

  /**
   * Safe fail-closed pending-edit conversion:
   * Installed VS Code AHP 1.2 `chat/pendingMessageSet` is an unconditional upsert
   * without server-enforced CAS, so the UI NEVER dispatches `vsc.pending.edit`
   * and NEVER auto-sends. Instead, edited text is converted into a recoverable
   * follow-up draft (preserving any pre-existing ordinary draft distinctly and
   * recording sourcePending ID + originalTextHash for safe post-send dedup) with
   * a clear notice stating whether the original queued message is still queued
   * (unmodified) or already consumed.
   */
  const convertPendingEditToDraft = useCallback(
    (
      itemId: string,
      itemKind: "steering" | "queued",
      unsentPrompt: string,
      statusAtConversion: "still_queued" | "consumed",
      customNotice?: string,
      originOverride?: PendingMessageOrigin | null,
    ) => {
      const trimmed = unsentPrompt.trim();
      const diskDraft =
        loadedDiskDraftRef.current?.sessionUri === sessionUri ? loadedDiskDraftRef.current : null;
      const latest = getMemoryChatDraft(sessionUri) ?? diskDraft;
      const preEdit = preEditNormalDraftRef.current;
      preEditNormalDraftRef.current = null;
      const existingNormalPrompt = preEdit !== null ? preEdit.prompt : (latest?.prompt ?? "");
      const existingNormalModel = preEdit !== null ? preEdit.model : (latest?.model ?? null);
      const existingNormalThinking = preEdit !== null ? preEdit.thinking : (latest?.thinking ?? null);
      const existingNormalThinkingExplicit =
        preEdit !== null ? preEdit.thinkingExplicit : isDraftThinkingExplicit(latest);
      const existingNormalOrigin = preEdit !== null ? preEdit.sourcePending : (latest?.sourcePending ?? null);
      const existingPreserved = preEdit !== null ? preEdit.preservedEdits : (latest?.preservedEdits ?? preservedEdits);
      const origin: PendingMessageOrigin | null =
        originOverride !== undefined
          ? originOverride
          : editingPending && editingPending.id === itemId
            ? buildPendingOrigin(editingPending)
            : null;

      setEditingPending(null);
      dismissAllOverlays();
      setSendError(null);

      if (!trimmed) {
        setActivePreservedEditId(null);
        setConvertedEditNotice(null);
        setSourcePending(existingNormalOrigin);
        followUpPromptRef.current = existingNormalPrompt;
        setFollowUpPrompt(existingNormalPrompt);
        setFollowUpModel(existingNormalModel);
        setFollowUpModelExplicit(Boolean(existingNormalModel));
        setFollowUpThinking(existingNormalThinking);
        setFollowUpThinkingExplicit(existingNormalThinkingExplicit);
        userTouchedThinkingRef.current = existingNormalThinkingExplicit;
        setFollowUpResetRev((n) => n + 1);
        setComposerOpen(Boolean(existingNormalPrompt.trim()));
        if (preEdit !== null) {
          const restored = buildChatDraft({
            prompt: existingNormalPrompt,
            model: existingNormalModel,
            thinking: existingNormalThinking,
            thinkingExplicit: existingNormalThinkingExplicit,
            sourcePending: existingNormalOrigin,
            preservedEdits: existingPreserved,
            activePreservedEditId: null,
          });
          persistChatDraftNow(sessionUri, isChatDraftNonEmpty(restored) ? restored : null);
        }
        toast.show(
          statusAtConversion === "still_queued" ? "已退出编辑；原排队消息内容未改动。" : "原排队消息已被对话消费。",
          { variant: "info" },
        );
        return;
      }

      const validThinking =
        selectedModelObj &&
        visibleFollowUpThinking &&
        selectedModelObj.thinkingLevels.includes(visibleFollowUpThinking)
          ? visibleFollowUpThinking
          : null;
      const convertedThinkingExplicit = followUpThinkingExplicit;

      // Case 1: No competing ordinary follow-up draft exists — convert directly
      // into the chat's normal follow-up draft without disrupting IME typing.
      // Notice stays truthful ("正在保存到本地…") until the async disk save settles.
      const convToken = requestGuard.begin("draftConversion", { pendingId: itemId });
      const handleConversionSaveSettled = (res: DraftSaveRpcOutcome<ChatDraft>) => {
        if (!requestGuard.isLatest(convToken)) return;
        setConvertedEditNotice((prev) => {
          if (!prev || prev.pendingId !== itemId) return prev;
          if (res.saved) {
            return {
              ...prev,
              message: prev.message.replace("正在保存到本地", "已保存到本地"),
            };
          }
          return {
            ...prev,
            message: prev.message.replace(
              "正在保存到本地",
              "暂存在内存中（本地保存失败，请查看下方警告）",
            ),
          };
        });
      };

      if (!existingNormalPrompt.trim() || existingNormalPrompt.trim() === trimmed) {
        bumpChatPromptDraftEpoch(sessionUri);
        const notice =
          customNotice ||
          (statusAtConversion === "still_queued"
            ? "原排队消息仍在队列中，不会被修改，仍将按原内容执行（新追问发送成功后将自动移除原排队项，避免重复）。已将你的修改转为追问草稿，正在保存到本地（未自动发送），可继续编辑后手动确认发送。"
            : "原排队消息已被对话消费；已将你的修改转为追问草稿，正在保存到本地（未自动发送），可继续编辑后手动确认发送。");
        activePreservedEditIdRef.current = null;
        followUpPromptRef.current = unsentPrompt;
        setActivePreservedEditId(null);
        setSourcePending(origin);
        setComposerOpen(true);
        setFollowUpPrompt(unsentPrompt);
        setDraftRestoredNotice(false);
        setConvertedEditNotice({
          kind: statusAtConversion,
          pendingId: itemId,
          pendingKind: itemKind,
          message: notice,
        });
        persistChatDraftNow(
          sessionUri,
          buildChatDraft({
            prompt: unsentPrompt,
            model: followUpModel,
            thinking: validThinking,
            thinkingExplicit: convertedThinkingExplicit,
            sourcePending: origin,
            activePreservedEditId: null,
            preservedEdits: existingPreserved,
          }),
          undefined,
          handleConversionSaveSettled,
        );
        toast.show(notice, { variant: "info" });
        return;
      }

      // Case 2: An ordinary follow-up draft ALREADY exists!
      // Preserve BOTH distinctly: keep `draft.prompt` untouched as the ordinary
      // draft, and store the edited text under `draft.preservedEdits` (no truncation!)
      // while keeping the composer open on the recovered edit (zero IME disruption).
      bumpChatPreservedEditEpoch(sessionUri, itemId);
      const notice =
        customNotice ||
        (statusAtConversion === "still_queued"
          ? "原排队消息仍在队列中，不会被修改，仍将按原内容执行（新追问发送成功后将自动移除原排队项，避免重复）。已将你的修改转为独立追问草稿（未覆盖原有追问草稿），正在保存到本地（均未自动发送）。"
          : "原排队消息已被对话消费；已将你的修改转为独立追问草稿（未覆盖原有追问草稿），正在保存到本地（均未自动发送）。");
      const entry: PreservedQueueEdit = {
        id: itemId,
        kind: itemKind,
        text: unsentPrompt,
        model: followUpModel,
        thinking: validThinking,
        ...(convertedThinkingExplicit ? { thinkingExplicit: true } : {}),
        ...(origin?.originalTextHash ? { originalTextHash: origin.originalTextHash } : {}),
        ...(origin?.originalTextPreview ? { originalTextPreview: origin.originalTextPreview } : {}),
        savedAt: new Date().toISOString(),
        reason: notice,
      };
      const nextPreserved = [
        entry,
        ...existingPreserved.filter((p) => p.id !== itemId),
      ];

      setPreservedEdits(nextPreserved);
      activePreservedEditIdRef.current = itemId;
      followUpPromptRef.current = unsentPrompt;
      setActivePreservedEditId(itemId);
      setComposerOpen(true);
      setFollowUpPrompt(unsentPrompt);
      setDraftRestoredNotice(false);
      setConvertedEditNotice({
        kind: statusAtConversion,
        pendingId: itemId,
        pendingKind: itemKind,
        message: notice,
      });
      persistChatDraftNow(
        sessionUri,
        buildChatDraft({
          prompt: existingNormalPrompt,
          model: existingNormalModel,
          thinking: existingNormalThinking,
          thinkingExplicit: existingNormalThinkingExplicit,
          sourcePending: existingNormalOrigin,
          activePreservedEditId: itemId,
          preservedEdits: nextPreserved,
        }),
        undefined,
        handleConversionSaveSettled,
      );
      toast.show(notice, { variant: "info" });
    },
    [
      sessionUri,
      editingPending,
      preservedEdits,
      selectedModelObj,
      followUpModel,
      followUpThinking,
      followUpThinkingExplicit,
      buildChatDraft,
      persistChatDraftNow,
      toast,
      dismissAllOverlays,
      requestGuard,
    ],
  );

  // Shared lossless exit from pending-edit mode when unmodified (used by fallback
  // degradation, realtime snapshot removal, removePending RPC success, and cancel button).
  const restorePreEditNormalDraft = useCallback(
    (targetUri: string, opts?: { closeComposerIfEmpty?: boolean }) => {
      const preEdit = preEditNormalDraftRef.current;
      preEditNormalDraftRef.current = null;
      editingPendingRef.current = null;
      setEditingPending(null);
      activePreservedEditIdRef.current = null;
      setActivePreservedEditId(null);
      setConvertedEditNotice(null);
      setDraftRestoredNotice(false);
      const mem = getMemoryChatDraft(targetUri);
      const restoredPrompt = preEdit !== null ? preEdit.prompt : (mem?.prompt ?? "");
      const restoredModel = preEdit !== null ? preEdit.model : (mem?.model ?? null);
      const restoredThinking = preEdit !== null ? preEdit.thinking : (mem?.thinking ?? null);
      const restoredThinkingExplicit =
        preEdit !== null ? preEdit.thinkingExplicit : isDraftThinkingExplicit(mem);
      const restoredOrigin = preEdit !== null ? preEdit.sourcePending : (mem?.sourcePending ?? null);
      const restoredPreserved =
        preEdit !== null ? preEdit.preservedEdits : (mem?.preservedEdits ?? []);
      setSourcePending(restoredOrigin);
      setPreservedEdits(restoredPreserved);
      followUpPromptRef.current = restoredPrompt;
      setFollowUpPrompt(restoredPrompt);
      setFollowUpModel(restoredModel);
      setFollowUpModelExplicit(Boolean(restoredModel));
      setFollowUpThinking(restoredThinking);
      setFollowUpThinkingExplicit(restoredThinkingExplicit);
      userTouchedThinkingRef.current = restoredThinkingExplicit;
      setFollowUpResetRev((n) => n + 1);
      if (opts?.closeComposerIfEmpty) {
        setComposerOpen(Boolean(restoredPrompt.trim()));
      }
      if (preEdit !== null) {
        if (restoredPrompt !== (mem?.prompt ?? "")) {
          bumpChatPromptDraftEpoch(targetUri);
        }
        const restoredDraft = buildChatDraft({
          prompt: restoredPrompt,
          model: restoredModel,
          thinking: restoredThinking,
          thinkingExplicit: restoredThinkingExplicit,
          sourcePending: restoredOrigin,
          preservedEdits: restoredPreserved,
          activePreservedEditId: null,
        });
        persistChatDraftNow(
          targetUri,
          isChatDraftNonEmpty(restoredDraft) ? restoredDraft : null,
        );
      }
    },
    [buildChatDraft, persistChatDraftNow],
  );

  // Low-2: When stream degrades into read-only fallback mode while editing a pending item,
  // auto-exit pending-edit mode losslessly so the `"编辑中"` badge in `vsc-pending-summary-bar`
  // never gets stranded without a cancel button and modified text is preserved as a local draft.
  useEffect(() => {
    if (!streamState.fallback || !editingPending) return;
    const modified = Boolean(
      followUpPrompt.trim() && followUpPrompt.trim() !== editingPending.text.trim(),
    );
    if (modified) {
      convertPendingEditToDraft(
        editingPending.id,
        editingPending.kind,
        followUpPrompt,
        latestPendingIdsRef.current.has(editingPending.id) ? "still_queued" : "consumed",
        "连接已降级为只读快照，已自动退出排队编辑并将你的修改保留为本地追问草稿（未自动发送）。",
        buildPendingOrigin(editingPending),
      );
      return;
    }
    restorePreEditNormalDraft(sessionUri, { closeComposerIfEmpty: true });
  }, [
    streamState.fallback,
    editingPending,
    followUpPrompt,
    sessionUri,
    convertPendingEditToDraft,
    restorePreEditNormalDraft,
  ]);

  // Convert unsent editing text into a follow-up draft immediately whenever the pending message disappears
  useEffect(() => {
    if (!editingPending || !detail?.pendingMessages || editingPendingStillExists) return;
    if (userRemovingIdsRef.current.has(editingPending.id)) {
      userRemovingIdsRef.current.delete(editingPending.id);
      const modified = Boolean(
        followUpPrompt.trim() && followUpPrompt.trim() !== editingPending.text.trim(),
      );
      if (modified) {
        convertPendingEditToDraft(
          editingPending.id,
          editingPending.kind,
          followUpPrompt,
          "consumed",
          "原排队消息已移除，已将你修改中的文本保留为追问草稿（未自动发送）。",
          null,
        );
      } else {
        // Low-3 (B9): Align with removePendingMutation.onSuccess by restoring preservedEdits
        // and persisting the restored draft immediately when snapshot wins the race.
        restorePreEditNormalDraft(sessionUri, { closeComposerIfEmpty: true });
      }
      return;
    }
    convertPendingEditToDraft(
      editingPending.id,
      editingPending.kind,
      followUpPrompt,
      "consumed",
      undefined,
      buildPendingOrigin(editingPending),
    );
  }, [
    editingPending,
    editingPendingStillExists,
    detail?.pendingMessages,
    followUpPrompt,
    sessionUri,
    convertPendingEditToDraft,
    restorePreEditNormalDraft,
  ]);

  // Late transition: if the user converted a still-queued edit into a follow-up
  // draft and the original queued item subsequently leaves the queue, update the
  // notice truthfully without discarding or auto-sending the draft.
  useEffect(() => {
    if (!convertedEditNotice || convertedEditNotice.kind !== "still_queued" || !detail?.pendingMessages) {
      return;
    }
    const stillPresent = detail.pendingMessages.some((pm) => pm.id === convertedEditNotice.pendingId);
    if (!stillPresent) {
      setConvertedEditNotice((prev) =>
        prev && prev.kind === "still_queued"
          ? {
              ...prev,
              kind: "consumed",
              message:
                "原排队消息现已从队列移除（可能已按原内容执行）；你的编辑内容仍作为追问草稿完整保留（未自动发送），可继续修改后手动确认发送。",
            }
          : prev,
      );
    }
  }, [convertedEditNotice, detail?.pendingMessages]);

  // NOTE: Stale `confirmRemovePending` dismissal is enforced synchronously inside
  // `useExclusiveOverlay`'s `isEntryValid` guard (no delayed band-aid effect needed).

  const flushDeferredAfterGesture = useCallback(() => {
    if (
      isScrollInteractionActiveNow() ||
      textSelectingRef.current ||
      isTextInputInteractionActiveNow()
    ) {
      return;
    }
    const deferred = deferredSnapshotRef.current;
    if (deferred) {
      deferredSnapshotRef.current = null;
      applyDetailSnapshot(deferred.state, false, deferred.arrivedWithoutInFlightRead);
    }
    if (agyProgressDeferredDuringScrollRef.current) {
      agyProgressDeferredDuringScrollRef.current = false;
      void agyProgressRefetchRef.current?.();
    }
  }, [
    applyDetailSnapshot,
    isScrollInteractionActiveNow,
    isTextInputInteractionActiveNow,
  ]);

  useLayoutEffect(() => {
    flushDeferredAfterGestureRef.current = flushDeferredAfterGesture;
  }, [flushDeferredAfterGesture]);

  const scheduleDeferredScrollRelease = useCallback(() => {
    clearAcceptedMutationFlushTimer();
    const scopeGen = requestGuard.getScopeGen();
    const settle = () => {
      clearAcceptedMutationFlushTimer();
      if (!requestGuard.isMounted() || requestGuard.getScopeGen() !== scopeGen) return;
      const scrollStillActive =
        userDraggingRef.current ||
        momentumScrollingRef.current ||
        scrollGestureActiveRef.current ||
        Date.now() < pendingMomentumUntilMsRef.current;
      const lastEventAt = lastScrollEventAtMsRef.current;
      const quietForMs =
        lastEventAt > 0 ? Date.now() - lastEventAt : Number.POSITIVE_INFINITY;
      if (scrollStillActive && quietForMs < DEFERRED_SCROLL_QUIET_MS) {
        acceptedMutationFlushTimerRef.current = setTimeout(
          settle,
          DEFERRED_SCROLL_QUIET_MS - quietForMs + 16,
        );
        return;
      }
      if (scrollStillActive) {
        userDraggingRef.current = false;
        momentumScrollingRef.current = false;
        pendingMomentumUntilMsRef.current = 0;
        setScrollGestureActiveNow(false);
      }
      flushDeferredAfterGestureRef.current();
    };
    acceptedMutationFlushTimerRef.current = setTimeout(settle, 0);
  }, [
    clearAcceptedMutationFlushTimer,
    requestGuard,
    setScrollGestureActiveNow,
  ]);

  useLayoutEffect(() => {
    scheduleDeferredScrollReleaseRef.current = scheduleDeferredScrollRelease;
  }, [scheduleDeferredScrollRelease]);

  const flushDeferredAfterAcceptedMutation = useCallback(() => {
    clearAcceptedMutationFlushTimer();
    if (followUpSelectingRef.current) {
      followUpSelectingRef.current = false;
      setIsFollowUpSelecting(false);
    }
    if (innerInputSelectingRef.current) {
      innerInputSelectingRef.current = false;
      setIsInnerInputSelecting(false);
    }
    recomputeTextSelectingRef();
    endTextInputInteraction();

    if (
      userDraggingRef.current ||
      momentumScrollingRef.current ||
      scrollGestureActiveRef.current ||
      Date.now() < pendingMomentumUntilMsRef.current
    ) {
      scheduleDeferredScrollRelease();
      return;
    }
    flushDeferredAfterGestureRef.current();
  }, [
    clearAcceptedMutationFlushTimer,
    endTextInputInteraction,
    recomputeTextSelectingRef,
    scheduleDeferredScrollRelease,
  ]);

  // Flush snapshots and deferred Gemini progress ticks once text selection completes.
  useEffect(() => {
    if (isFollowUpSelecting || isInnerInputSelecting || isInnerOutputSelecting) return;
    flushDeferredAfterGesture();
  }, [
    isFollowUpSelecting,
    isInnerInputSelecting,
    isInnerOutputSelecting,
    flushDeferredAfterGesture,
  ]);

  const handleRestoreRemovedPending = useCallback(
    (rec: RemovedPendingRecord) => {
      flushPendingChatDraft();
      userTouchedFollowUpRef.current = true;
      const latest = getMemoryChatDraft(sessionUri);
      const preEdit = preEditNormalDraftRef.current;

      // Lossless protection across ALL active modes (normal draft, preserved edit,
      // and pending-item edit mode where the ordinary draft was stashed in
      // `preEditNormalDraftRef`): archive every distinct displaced unsent draft
      // into `conflictSnapshots` without silent truncation.
      const existingSnapshots = [...(latest?.conflictSnapshots ?? conflictSnapshots)];
      const existingIds = existingSnapshots.map((s) => s.id);
      const addedSnapshots: PreservedChatDraftSnapshot[] = [];
      const seenPrompts = new Set<string>([rec.text.trim()]);

      const ordinaryDraft = editingPending
        ? preEdit !== null
          ? {
              prompt: preEdit.prompt,
              model: preEdit.model,
              thinking: preEdit.thinking,
              sourcePending: preEdit.sourcePending,
            }
          : {
              prompt: latest?.prompt ?? "",
              model: latest?.model ?? null,
              thinking: latest?.thinking ?? null,
              sourcePending: latest?.sourcePending ?? null,
            }
        : activePreservedEditId
          ? {
              prompt: latest?.prompt ?? "",
              model: latest?.model ?? null,
              thinking: latest?.thinking ?? null,
              sourcePending: latest?.sourcePending ?? null,
            }
          : {
              prompt: followUpPrompt,
              model: followUpModel,
              thinking: followUpThinking,
              sourcePending,
            };

      if (ordinaryDraft.prompt.trim() && !seenPrompts.has(ordinaryDraft.prompt.trim())) {
        seenPrompts.add(ordinaryDraft.prompt.trim());
        const id = nextUniqueSnapshotId("remprev", existingIds);
        existingIds.push(id);
        addedSnapshots.push(
          createChatDraftSnapshot(
            {
              prompt: ordinaryDraft.prompt,
              model: ordinaryDraft.model,
              thinking: ordinaryDraft.thinking,
              sourcePending: ordinaryDraft.sourcePending,
            },
            {
              id,
              reason: "恢复已移除排队消息前自动保留的原追问草稿",
            },
          ),
        );
      }

      if (
        editingPending &&
        followUpPrompt.trim() &&
        followUpPrompt.trim() !== editingPending.text.trim() &&
        !seenPrompts.has(followUpPrompt.trim())
      ) {
        seenPrompts.add(followUpPrompt.trim());
        const id = nextUniqueSnapshotId("remedit", existingIds);
        existingIds.push(id);
        addedSnapshots.push(
          createChatDraftSnapshot(
            {
              prompt: followUpPrompt,
              model: followUpModel,
              thinking: followUpThinking,
              thinkingExplicit: followUpThinkingExplicit,
              sourcePending: buildPendingOrigin(editingPending),
            },
            {
              id,
              reason: "恢复已移除排队消息前自动保留的排队编辑草稿",
            },
          ),
        );
      }

      const nextSnapshots =
        addedSnapshots.length > 0 ? [...addedSnapshots, ...existingSnapshots] : existingSnapshots;
      if (addedSnapshots.length > 0) {
        setConflictSnapshots(nextSnapshots);
      }

      const recHasSafeModel = Boolean(rec.model && !isPolicyBlockedModelId(rec.model, blockedModels));
      const safeModel = recHasSafeModel ? rec.model! : followUpModel;
      const safeThinking = recHasSafeModel ? (rec.thinking ?? null) : followUpThinking;
      const safeThinkingExplicit = recHasSafeModel ? Boolean(rec.thinking) : followUpThinkingExplicit;

      preEditNormalDraftRef.current = null;
      editingPendingRef.current = null;
      activePreservedEditIdRef.current = null;
      followUpPromptRef.current = rec.text;
      bumpChatPromptDraftEpoch(sessionUri);
      setEditingPending(null);
      setActivePreservedEditId(null);
      setConvertedEditNotice(null);
      setDuplicateExecutionWarning(null);
      dismissAllOverlays();
      setSendError(null);
      // Already removed from host queue: clear sourcePending so manual re-submit
      // does not attempt to auto-remove the already-removed item.
      setSourcePending(null);
      setFollowUpPrompt(rec.text);
      setFollowUpModel(safeModel);
      setFollowUpModelExplicit(Boolean(safeModel));
      setFollowUpThinking(safeThinking);
      setFollowUpThinkingExplicit(safeThinkingExplicit);
      userTouchedThinkingRef.current = safeThinkingExplicit;
      setFollowUpResetRev((n) => n + 1);
      setComposerOpen(true);
      setDraftRestoredNotice(false);
      rotateSendRequestIdForTarget(sendTargetKey);

      const nextRemoved = dismissRemovedPendingRecord(sessionUri, rec.id, rec.removedAtMs);
      setRemovedPendingRecords(nextRemoved);

      persistChatDraftNow(
        sessionUri,
        buildChatDraft({
          prompt: rec.text,
          model: safeModel,
          thinking: safeThinking,
          thinkingExplicit: safeThinkingExplicit,
          sourcePending: null,
          activePreservedEditId: null,
          conflictSnapshots: nextSnapshots,
        }),
      );
      toast.show("已将原排队消息放回追问草稿（未自动发送），可编辑后手动提交。", {
        variant: "success",
      });
    },
    [
      sessionUri,
      editingPending,
      activePreservedEditId,
      followUpPrompt,
      followUpModel,
      followUpThinking,
      followUpThinkingExplicit,
      sourcePending,
      conflictSnapshots,
      flushPendingChatDraft,
      buildChatDraft,
      persistChatDraftNow,
      toast,
      dismissAllOverlays,
      sendTargetKey,
      rotateSendRequestIdForTarget,
    ],
  );

  const handleDismissRemovedPending = useCallback(
    (rec: RemovedPendingRecord) => {
      dismissFloatingOverlays();
      const next = dismissRemovedPendingRecord(sessionUri, rec.id, rec.removedAtMs);
      setRemovedPendingRecords(next);
    },
    [sessionUri, dismissFloatingOverlays],
  );

  // High-2: Pure event handler with ZERO side effects inside setState updaters.
  // Explicitly keyed by `targetSessionUri` so cross-session and post-unmount answer
  // clears NEVER read another session's React state or contaminate its stored draft.
  const handleInputDraftChange = useCallback(
    (reqId: string, qDrafts: Record<string, QuestionDraftState> | null, targetSessionUri?: string) => {
      const targetUri = targetSessionUri || currentSessionUriRef.current;
      const isSameSession =
        requestGuard.isMounted() && targetUri === currentSessionUriRef.current;
      const isClearing = !qDrafts || Object.keys(qDrafts).length === 0;

      const targetMem = getMemoryChatDraft(targetUri);
      const baseInputs = isSameSession
        ? (targetMem?.inputDrafts ?? inputDraftsRef.current)
        : (targetMem?.inputDrafts ?? {});
      const hadLocalInputDraft = Object.prototype.hasOwnProperty.call(baseInputs, reqId);
      if (isClearing) {
        // High-2: Track per-reqId input clear seq (NEVER bump whole-session clearSeq).
        recordChatInputDraftClearSeq(targetUri, reqId);
        if (!hadLocalInputDraft) {
          return;
        }
      }
      const nextInputs: Record<string, Record<string, QuestionDraftState>> = { ...baseInputs };
      if (isClearing) {
        delete nextInputs[reqId];
      } else {
        nextInputs[reqId] = qDrafts!;
      }

      if (isSameSession) {
        inputDraftsRef.current = nextInputs;
        setInputDrafts(nextInputs);
      }

      const nextDraft: ChatDraft = isSameSession
        ? buildChatDraft({ inputDrafts: nextInputs })
        : targetMem
          ? {
              ...targetMem,
              sessionUri: targetUri,
              inputDrafts: nextInputs,
              updatedAt: new Date().toISOString(),
            }
          : {
              sessionUri: targetUri,
              prompt: "",
              model: null,
              thinking: null,
              inputDrafts: nextInputs,
              updatedAt: new Date().toISOString(),
            };

      if (!isSameSession || isClearing) {
        const clean = isChatDraftNonEmpty(nextDraft) ? nextDraft : null;
        if (isClearing && !clean && getServerAckDraftVersion(targetUri) === null) {
          // High-2: Cold start not yet hydrated — clear local memory/debounce only and
          // NEVER blind-write `save(null)` over an unobserved server follow-up draft.
          cancelDebouncedChatDraftSave(targetUri);
          setMemoryChatDraft(targetUri, null);
        } else {
          persistChatDraftNow(
            targetUri,
            clean,
            undefined,
            undefined,
            undefined,
            isClearing ? { skipSessionClearSeq: true } : undefined,
          );
        }
        if (isClearing && !isSameSession) {
          notifyChatDraftExternalClear(targetUri, {
            kind: "input_draft",
            inputRequestId: reqId,
          });
        }
      } else {
        scheduleChatDraftSave(targetUri, nextDraft);
      }
    },
    [buildChatDraft, persistChatDraftNow, scheduleChatDraftSave, requestGuard],
  );

  const stopMutation = useMutation({
    mutationFn: (payload: {
      token: RequestToken<ChatDetailScope, undefined>;
      requestId: string;
      targetSessionUri: string;
      targetChatUri: string | null;
    }) =>
      stopChat({
        sessionUri: payload.targetSessionUri,
        chatUri: payload.targetChatUri,
      }),
    onSuccess: (res, variables) => {
      if (requestGuard.isScopeCurrent(variables.token)) {
        overlay.close("confirmStop");
      }
      if (requestGuard.isMounted()) {
        toast.show(res.message, { variant: "success" });
      }
      flushDeferredAfterAcceptedMutation();
      onListRefreshNeededRef.current?.();
    },
    onError: (err) => {
      if (requestGuard.isMounted()) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    onSettled: (_data, _err, variables) => {
      requestGuard.release(variables.token);
    },
  });

  const applyAcceptedSendDraftClear = useCallback(
    (params: {
      targetSessionUri: string;
      sameSession: boolean;
      sentRawPrompt: string;
      sentPromptDraftEpoch: number;
      sentPreservedEditEpoch: number;
      sentComposerMountId?: string;
      sentComposerInteractionEpoch?: number;
      consumedPreservedEditId?: string | null;
      preSendFallbackDraft?: {
        model: string | null;
        thinking: string | null;
        inputDrafts: Record<string, Record<string, QuestionDraftState>>;
        preservedEdits: PreservedQueueEdit[];
        conflictSnapshots: PreservedChatDraftSnapshot[];
      };
    }): boolean => {
      // High-1: Clear memory/disk/UI draft ONLY if the user has NOT modified the draft
      // since this send began (epoch AND raw text snapshot unchanged). If the user typed
      // a newer draft (same mount, after unmount+re-enter, or after session switch),
      // preserve the newer draft 100% untouched and only mark the old send complete.
      const latestForTarget = getMemoryChatDraft(params.targetSessionUri);
      const fallbackMeta = params.preSendFallbackDraft;
      let clearedActiveComposerDraft = false;
      const composerUiStillOwnedBySend = shouldAcceptedSendOwnComposerUi({
        sentComposerMountId: params.sentComposerMountId,
        currentComposerMountId: composerMountId,
        sentComposerInteractionEpoch: params.sentComposerInteractionEpoch,
        currentComposerInteractionEpoch: composerInteractionEpochRef.current,
        compositionActive: followUpCompositionActiveRef.current,
      });

      if (params.consumedPreservedEditId) {
        const peId = params.consumedPreservedEditId;
        const currentPeEpoch = getChatPreservedEditEpoch(params.targetSessionUri, peId);
        const currentPeEntry =
          latestForTarget?.preservedEdits?.find((p) => p.id === peId) ?? null;
        const editingSamePeInUi =
          params.sameSession &&
          activePreservedEditIdRef.current === peId &&
          editingPendingRef.current === null;
        const preservedUnchanged = isDraftUnchangedSinceSubmit({
          sentPrompt: params.sentRawPrompt,
          sentEditEpoch: params.sentPreservedEditEpoch,
          currentEditEpoch: currentPeEpoch,
          memoryPrompt: currentPeEntry?.text,
          livePrompt: followUpPromptRef.current,
          checkLiveUi: editingSamePeInUi,
        });

        if (preservedUnchanged) {
          const clearSeq = recordChatDraftClearSeq(params.targetSessionUri);
          const basePreserved =
            latestForTarget?.preservedEdits ?? fallbackMeta?.preservedEdits ?? [];
          const nextPreserved = basePreserved.filter((p) => p.id !== peId);
          const keepSnapshots =
            latestForTarget?.conflictSnapshots ?? fallbackMeta?.conflictSnapshots;
          const keepInputs = latestForTarget?.inputDrafts ?? fallbackMeta?.inputDrafts ?? {};
          const untouchedNormalPrompt = latestForTarget?.prompt ?? "";
          const keepActivePeId =
            latestForTarget?.activePreservedEditId &&
            latestForTarget.activePreservedEditId !== peId
              ? latestForTarget.activePreservedEditId
              : undefined;
          const nextNormalExplicit = isDraftThinkingExplicit(latestForTarget);
          const nextDraft: ChatDraft = {
            sessionUri: params.targetSessionUri,
            prompt: untouchedNormalPrompt,
            model: latestForTarget?.model ?? null,
            thinking: latestForTarget?.thinking ?? null,
            ...(nextNormalExplicit ? { thinkingExplicit: true } : {}),
            mode: latestForTarget?.mode,
            ...(latestForTarget?.sourcePending
              ? { sourcePending: latestForTarget.sourcePending }
              : {}),
            ...(keepActivePeId ? { activePreservedEditId: keepActivePeId } : {}),
            inputDrafts: keepInputs,
            ...(nextPreserved.length > 0 ? { preservedEdits: nextPreserved } : {}),
            ...(keepSnapshots && keepSnapshots.length > 0
              ? { conflictSnapshots: keepSnapshots }
              : {}),
            updatedAt: new Date().toISOString(),
          };
          persistChatDraftNow(
            params.targetSessionUri,
            isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
            undefined,
            undefined,
            undefined,
            {
              skipSessionClearSeq: true,
              acceptedSendClear: {
                kind: "preserved_edit",
                sentRawPrompt: params.sentRawPrompt,
                sentEditEpoch: params.sentPreservedEditEpoch,
                preservedEditId: peId,
                clearSeq,
              },
            },
          );
          if (params.sameSession) {
            setPreservedEdits(nextPreserved);
            if (preEditNormalDraftRef.current) {
              preEditNormalDraftRef.current = {
                ...preEditNormalDraftRef.current,
                preservedEdits: preEditNormalDraftRef.current.preservedEdits.filter((p) => p.id !== peId),
              };
            }
            if (editingSamePeInUi && composerUiStillOwnedBySend) {
              clearedActiveComposerDraft = true;
              activePreservedEditIdRef.current = null;
              followUpPromptRef.current = untouchedNormalPrompt;
              userTouchedFollowUpRef.current = untouchedNormalPrompt.length > 0;
              userTouchedThinkingRef.current = nextNormalExplicit;
              setActivePreservedEditId(null);
              setSourcePending(latestForTarget?.sourcePending ?? null);
              setFollowUpPrompt(untouchedNormalPrompt);
              setFollowUpModel(latestForTarget?.model ?? null);
              setFollowUpModelExplicit(Boolean(latestForTarget?.model));
              setFollowUpThinking(latestForTarget?.thinking ?? null);
              setFollowUpThinkingExplicit(nextNormalExplicit);
              setDraftRestoredNotice(false);
              setFollowUpResetRev((n) => n + 1);
              inputFocusedRef.current = false;
              setInputFocused(false);
              if (followUpSelectingRef.current) {
                followUpSelectingRef.current = false;
                setIsFollowUpSelecting(false);
              }
              recomputeTextSelectingRef();
              setComposerOpen(false);
              flushDeferredAfterGestureRef.current();
            }
          } else {
            notifyChatDraftExternalClear(params.targetSessionUri, {
              kind: "preserved_edit",
              clearedEpoch: params.sentPreservedEditEpoch,
              preservedEditId: peId,
            });
          }
        }
      } else {
        const currentPromptEpoch = getChatPromptDraftEpoch(params.targetSessionUri);
        const editingOtherModeInUi =
          params.sameSession &&
          (editingPendingRef.current !== null || activePreservedEditIdRef.current !== null);
        const checkLiveUi = params.sameSession && !editingOtherModeInUi;
        const preEditMatches =
          !editingOtherModeInUi ||
          !preEditNormalDraftRef.current ||
          preEditNormalDraftRef.current.prompt === "" ||
          preEditNormalDraftRef.current.prompt === params.sentRawPrompt;
        const promptUnchanged =
          preEditMatches &&
          isDraftUnchangedSinceSubmit({
            sentPrompt: params.sentRawPrompt,
            sentEditEpoch: params.sentPromptDraftEpoch,
            currentEditEpoch: currentPromptEpoch,
            memoryPrompt: latestForTarget?.prompt,
            livePrompt: followUpPromptRef.current,
            checkLiveUi,
          });

        if (promptUnchanged) {
          const clearSeq = recordChatDraftClearSeq(params.targetSessionUri);
          const keepPreservedRaw =
            latestForTarget?.preservedEdits ?? fallbackMeta?.preservedEdits;
          const cleanPreserved =
            Array.isArray(keepPreservedRaw) && keepPreservedRaw.length > 0
              ? keepPreservedRaw.filter((item) => item.text.length > 0)
              : undefined;
          const keepSnapshots =
            latestForTarget?.conflictSnapshots ?? fallbackMeta?.conflictSnapshots;
          const keepInputs = latestForTarget?.inputDrafts ?? fallbackMeta?.inputDrafts ?? {};
          // Per-send model/tier overrides belong only to the sent prompt: clear them so
          // subsequent follow-ups default to this conversation's latest turn.
          const nextDraft: ChatDraft = {
            sessionUri: params.targetSessionUri,
            prompt: "",
            model: null,
            thinking: null,
            inputDrafts: keepInputs,
            ...(cleanPreserved ? { preservedEdits: cleanPreserved } : {}),
            ...(keepSnapshots && keepSnapshots.length > 0
              ? { conflictSnapshots: keepSnapshots }
              : {}),
            updatedAt: new Date().toISOString(),
          };
          persistChatDraftNow(
            params.targetSessionUri,
            isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
            undefined,
            undefined,
            undefined,
            {
              skipSessionClearSeq: true,
              acceptedSendClear: {
                kind: "prompt",
                sentRawPrompt: params.sentRawPrompt,
                sentEditEpoch: params.sentPromptDraftEpoch,
                clearSeq,
              },
            },
          );
          if (params.sameSession && !editingOtherModeInUi) {
            if (composerUiStillOwnedBySend) {
              clearedActiveComposerDraft = true;
              followUpPromptRef.current = "";
              activePreservedEditIdRef.current = null;
              userTouchedFollowUpRef.current = false;
              userTouchedThinkingRef.current = false;
              inputFocusedRef.current = false;
              setInputFocused(false);
              if (followUpSelectingRef.current) {
                followUpSelectingRef.current = false;
                setIsFollowUpSelecting(false);
              }
              recomputeTextSelectingRef();
              setComposerOpen(false);
              setDraftRestoredNotice(false);
              flushDeferredAfterGestureRef.current();
              setFollowUpPrompt("");
              setFollowUpImageAttachments([]);
              setFollowUpModel(null);
              setFollowUpModelExplicit(false);
              setFollowUpThinking(null);
              setFollowUpThinkingExplicit(false);
              setSourcePending(null);
              setActivePreservedEditId(null);
              setFollowUpResetRev((n) => n + 1);
            }
          } else if (params.sameSession) {
            // Medium-3 (B5): User entered pending-edit mode while send A was in-flight;
            // clear sent draft A from `preEditNormalDraftRef` without disrupting the active edit!
            if (
              preEditNormalDraftRef.current &&
              (preEditNormalDraftRef.current.prompt === params.sentRawPrompt ||
                preEditNormalDraftRef.current.promptEpoch === params.sentPromptDraftEpoch)
            ) {
              preEditNormalDraftRef.current = {
                ...preEditNormalDraftRef.current,
                prompt: "",
                model: null,
                thinking: null,
                thinkingExplicit: false,
                sourcePending: null,
              };
            }
          } else {
            notifyChatDraftExternalClear(params.targetSessionUri, {
              kind: "prompt",
              clearedEpoch: params.sentPromptDraftEpoch,
              sentRawPrompt: params.sentRawPrompt,
            });
          }
        }
      }

      return clearedActiveComposerDraft;
    },
    [persistChatDraftNow, recomputeTextSelectingRef],
  );

  const reconcileReplacedOriginAfterAcceptedSend = useCallback(
    (params: {
      token?: RequestToken<ChatDetailScope, { sentRawPrompt: string }>;
      targetScopeKey?: string;
      targetSessionUri: string;
      targetChatUri: string | null;
      sameSession: boolean;
      sameTargetChat?: boolean;
      origin?: PendingMessageOrigin | null;
      sourcePendingSnapshot?: PendingMessage | null;
      replacedPending?: SendReceipt["replacedPending"];
      authoritativePendingMessages?: readonly PendingMessage[] | null;
    }) => {
      const origin = params.origin;
      if (!origin || !origin.id || !origin.originalTextHash) return;

      const allowUiStateUpdate = params.sameTargetChat ?? params.sameSession;
      const isStillSameSessionNow = () =>
        params.token
          ? requestGuard.matchesScope(params.token, isSameSessionScope)
          : requestGuard.isMounted() && currentSessionUriRef.current === params.targetSessionUri;
      const isStillSameTargetChatNow = () => {
        if (params.token) {
          return requestGuard.matchesScope(params.token, sameChatDetailScope);
        }
        if (!requestGuard.isMounted()) return false;
        const curScope = requestGuard.getScope();
        if (params.targetScopeKey) {
          return `${curScope.sessionUri}\0${curScope.chatUri ?? ""}` === params.targetScopeKey;
        }
        return curScope.sessionUri === params.targetSessionUri;
      };

      const finishFallbackOriginRemove = (removed: boolean) => {
        if (!origin.id || !isStillSameTargetChatNow()) return;
        dispatchPendingQueue({
          type: "REMOVE_SUCCEEDED",
          id: origin.id,
          removed,
          serverItems: latestPendingMessagesRef.current,
          nowMs: Date.now(),
        });
      };
      const recordAutoRemovedUndo = (snap: PendingMessage | null | undefined) => {
        if (!isStillSameSessionNow()) return;
        const undoText = snap?.text || origin.originalTextPreview || "";
        if (!undoText.trim()) return;
        const nextRemoved = recordRemovedPending(params.targetSessionUri, {
          id: origin.id,
          kind: origin.kind,
          text: undoText,
          model: snap?.model ?? null,
          thinking: snap?.thinking ?? null,
          removedAtMs: Date.now(),
          source: "auto_after_edit",
        });
        if (isStillSameSessionNow()) {
          setRemovedPendingRecords(nextRemoved);
        }
      };

      if (params.replacedPending) {
        const rp = params.replacedPending;
        if (rp.status === "already_consumed") {
          const warnMsg = "原排队项已被执行，请注意重复。";
          if (allowUiStateUpdate) setDuplicateExecutionWarning(warnMsg);
          if (requestGuard.isMounted()) toast.show(warnMsg, { variant: "warning" });
        } else if (rp.status === "content_mismatch") {
          const warnMsg = "原排队项内容已变化，未自动移除，请检查队列。";
          if (allowUiStateUpdate) setDuplicateExecutionWarning(warnMsg);
          if (requestGuard.isMounted()) toast.show(warnMsg, { variant: "warning" });
        } else if (rp.status === "remove_failed") {
          const warnMsg = "新消息已发送，但自动移除原排队项失败，请检查队列避免重复。";
          if (allowUiStateUpdate) setDuplicateExecutionWarning(warnMsg);
          if (requestGuard.isMounted()) toast.show(warnMsg, { variant: "warning" });
        } else if (rp.removed) {
          recordAutoRemovedUndo(params.sourcePendingSnapshot);
          if (requestGuard.isMounted()) {
            toast.show("已自动移除原排队项，避免重复执行（可点提示条找回原排队消息）。", {
              variant: "info",
            });
          }
        }
        return;
      }

      const liveMatch = Array.isArray(params.authoritativePendingMessages)
        ? params.authoritativePendingMessages.find(
            (pm) => pm.id === origin.id && pm.kind === origin.kind,
          )
        : (params.sourcePendingSnapshot ??
          (isStillSameTargetChatNow()
            ? latestPendingMessagesRef.current.find(
                (pm) => pm.id === origin.id && pm.kind === origin.kind,
              )
            : undefined));

      if (!liveMatch) {
        finishFallbackOriginRemove(false);
        const warnMsg = "原排队项已被执行，请注意重复。";
        if (allowUiStateUpdate) setDuplicateExecutionWarning(warnMsg);
        if (requestGuard.isMounted()) toast.show(warnMsg, { variant: "warning" });
      } else if (hashPendingMessageText(liveMatch.text) !== origin.originalTextHash) {
        finishFallbackOriginRemove(false);
        const warnMsg = "原排队项内容已变化，未自动移除，请检查队列。";
        if (allowUiStateUpdate) setDuplicateExecutionWarning(warnMsg);
        if (requestGuard.isMounted()) toast.show(warnMsg, { variant: "warning" });
      } else {
        const removedSnapshot: PendingMessage = {
          id: liveMatch.id,
          kind: liveMatch.kind,
          text: liveMatch.text,
          model: liveMatch.model ?? null,
          thinking: liveMatch.thinking ?? null,
        };
        void removePendingRpcRef
          .current({
            requestId: createClientRequestId("autormq"),
            sessionUri: params.targetSessionUri,
            chatUri: params.targetChatUri,
            id: origin.id,
            kind: origin.kind,
            expectedTextHash: origin.originalTextHash,
          })
          .then((rmRes) => {
            if (rmRes.status === "already_consumed") {
              finishFallbackOriginRemove(false);
              const warnMsg = "原排队项已被执行，请注意重复。";
              if (isStillSameTargetChatNow()) {
                setDuplicateExecutionWarning(warnMsg);
              }
              if (requestGuard.isMounted()) {
                toast.show(warnMsg, { variant: "warning" });
              }
            } else if (rmRes.status === "content_mismatch") {
              finishFallbackOriginRemove(false);
              const warnMsg = "原排队项内容已变化，未自动移除，请检查队列。";
              if (isStillSameTargetChatNow()) {
                setDuplicateExecutionWarning(warnMsg);
              }
              if (requestGuard.isMounted()) {
                toast.show(warnMsg, { variant: "warning" });
              }
            } else if (rmRes.removed !== false) {
              finishFallbackOriginRemove(true);
              recordAutoRemovedUndo(removedSnapshot);
              if (requestGuard.isMounted()) {
                toast.show("已自动移除原排队项，避免重复执行（可点提示条找回原排队消息）。", {
                  variant: "info",
                });
              }
            } else {
              finishFallbackOriginRemove(false);
            }
          })
          .catch(() => {
            finishFallbackOriginRemove(false);
            const warnMsg = "新消息已发送，但自动移除原排队项失败，请检查队列避免重复。";
            if (isStillSameTargetChatNow()) {
              setDuplicateExecutionWarning(warnMsg);
            }
            if (requestGuard.isMounted()) {
              toast.show(warnMsg, { variant: "warning" });
            }
          });
      }
    },
    [requestGuard, dispatchPendingQueue, toast],
  );

  const sendMutation = useMutation({
    mutationFn: (payload: {
      token: RequestToken<ChatDetailScope, { sentRawPrompt: string }>;
      targetScopeKey: string;
      targetSessionUri: string;
      targetChatUri: string | null;
      prompt: string;
      sentRawPrompt: string;
      sentPromptDraftEpoch: number;
      sentPreservedEditEpoch: number;
      sentComposerMountId: string;
      sentComposerInteractionEpoch: number;
      model?: string;
      thinking?: string | null;
      thinkingExplicit?: boolean;
      attachments?: MessageAttachment[];
      mode: "send" | "steer" | "queue";
      baseRequestId: string;
      requestId: string;
      consumedPreservedEditId?: string | null;
      sourcePendingOrigin?: PendingMessageOrigin | null;
      sourcePendingSnapshot?: PendingMessage | null;
      editingPendingId?: string | null;
      optimisticId?: string | null;
      preSendFallbackDraft?: {
        model: string | null;
        thinking: string | null;
        inputDrafts: Record<string, Record<string, QuestionDraftState>>;
        preservedEdits: PreservedQueueEdit[];
        conflictSnapshots: PreservedChatDraftSnapshot[];
      };
    }) => {
      const subIds = deriveSubmissionIds(payload.requestId);
      return sendFollowUp({
        requestId: payload.requestId,
        clientTurnId: subIds.turnId,
        clientPendingId: subIds.pendingId,
        sessionUri: payload.targetSessionUri,
        chatUri: payload.targetChatUri,
        prompt: payload.prompt,
        model: payload.model,
        thinking: payload.thinking,
        thinkingExplicit: payload.thinkingExplicit,
        attachments: payload.attachments,
        mode: payload.mode,
        ...(payload.sourcePendingOrigin &&
        payload.sourcePendingOrigin.id &&
        payload.sourcePendingOrigin.originalTextHash
          ? {
              replacePending: {
                id: payload.sourcePendingOrigin.id,
                kind: payload.sourcePendingOrigin.kind,
                expectedTextHash: payload.sourcePendingOrigin.originalTextHash,
              },
            }
          : {}),
      });
    },
    onSuccess: (res, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["vsc-compose-options"] });
      const sameSession = requestGuard.matchesScope(variables.token, isSameSessionScope);
      const isSameTargetChat = requestGuard.matchesScope(variables.token, sameChatDetailScope);
      if (isSameTargetChat) {
        requestGuard.invalidateChannel("uncertainSendProbe");
      }
      const trackedSub = getTrackedSubmission(variables.targetSessionUri, variables.requestId);
      const alreadyClearedBySnapshot = Boolean(trackedSub?.draftCleared);
      removeTrackedSubmission(variables.targetSessionUri, variables.requestId);
      setUncertainSendForTarget(variables.targetScopeKey, null, variables.requestId);
      rotateSendRequestIdForTarget(variables.targetScopeKey, variables.baseRequestId);

      // Clear the exact accepted sent draft across main, peer, and read-only stage views
      // (protected by edit epoch + raw text check; never disturb an active Peer B confirmSend
      // card or a genuinely newer draft typed in the meantime).
      const skipForActivePeerConfirm =
        sameSession && !isSameTargetChat && overlay.isOpen("confirmSend");
      const clearedActiveComposerDraft =
        !alreadyClearedBySnapshot && !skipForActivePeerConfirm
          ? applyAcceptedSendDraftClear({
              targetSessionUri: variables.targetSessionUri,
              sameSession,
              sentRawPrompt: variables.sentRawPrompt,
              sentPromptDraftEpoch: variables.sentPromptDraftEpoch,
              sentPreservedEditEpoch: variables.sentPreservedEditEpoch,
              sentComposerMountId: variables.sentComposerMountId,
              sentComposerInteractionEpoch: variables.sentComposerInteractionEpoch,
              consumedPreservedEditId: variables.consumedPreservedEditId,
              preSendFallbackDraft: variables.preSendFallbackDraft,
            })
          : false;
      if (clearedActiveComposerDraft && sameSession && !isSameTargetChat) {
        setDraftRestoredNotice(false);
        setConvertedEditNotice(null);
      }
      if (
        isSameTargetChat &&
        variables.editingPendingId &&
        editingPendingRef.current?.id === variables.editingPendingId
      ) {
        restorePreEditNormalDraft(variables.targetSessionUri, { closeComposerIfEmpty: true });
      }

      const origin = variables.sourcePendingOrigin;
      const originOutcome: "removed" | "not_removed" | "fallback_pending" | undefined =
        origin && origin.id && origin.originalTextHash
          ? res.replacedPending
            ? res.replacedPending.removed &&
              res.replacedPending.status !== "already_consumed" &&
              res.replacedPending.status !== "content_mismatch" &&
              res.replacedPending.status !== "remove_failed"
              ? "removed"
              : "not_removed"
            : "fallback_pending"
          : undefined;

      if (isSameTargetChat) {
        if (clearedActiveComposerDraft) {
          overlay.dismissAll();
          setDraftRestoredNotice(false);
          setConvertedEditNotice(null);
          setDuplicateExecutionWarning(null);
          setSendError(null);
          rotateSendRequestIdForTarget(variables.targetScopeKey);
        } else {
          // Medium-2 (B4): User already moved on to a newer draft (or pending edit) — NEVER
          // close `confirmSend` belonging to the newer draft! Only clear stale error if latest.
          if (requestGuard.isLatest(variables.token)) {
            setSendError(null);
          }
        }
        scrollRestoreRef.current = {
          ...scrollRestoreRef.current,
          phase: "settled",
          userInteracted: true,
        };
        nearBottomRef.current = true;
        setIsNearBottom(true);
        pendingScrollModeRef.current = "follow";
        setHasUnreadOutput(false);

        flushDeferredAfterAcceptedMutation();
        if (res.mode === "turn") {
          bumpNonce();
        }
        if (variables.optimisticId || (origin?.id && originOutcome)) {
          dispatchPendingQueue({
            type: "SEND_SUCCEEDED",
            optimisticId: variables.optimisticId ?? null,
            mode: res.mode,
            pendingId: res.pendingId,
            originId: origin?.id ?? null,
            originOutcome,
            serverItems: latestPendingMessagesRef.current,
            nowMs: Date.now(),
          });
        }
      }

      const label = res.deduplicated
        ? "已提交（去重保护）"
        : res.mode === "steering"
          ? "已插队"
          : res.mode === "queued"
            ? "已排队"
            : "已发送";
      if (requestGuard.isMounted()) {
        toast.show(
          res.modelPreferencesWarning ? `${label}。${res.modelPreferencesWarning}` : label,
          {
            variant: res.modelPreferencesWarning ? "warning" : "success",
            ...(res.modelPreferencesWarning ? {} : { durationMs: 1600 }),
          },
        );
      }

      reconcileReplacedOriginAfterAcceptedSend({
        token: variables.token,
        targetSessionUri: variables.targetSessionUri,
        targetChatUri: variables.targetChatUri,
        sameSession,
        sameTargetChat: isSameTargetChat,
        origin,
        sourcePendingSnapshot: variables.sourcePendingSnapshot,
        replacedPending: res.replacedPending,
      });

      onListRefreshNeededRef.current?.();
    },
    onError: (err, variables) => {
      const msg = err instanceof Error ? err.message : String(err);
      const isSameTargetChat = requestGuard.matchesScope(variables.token, sameChatDetailScope);
      if (isUncertainFollowUpSendError(err)) {
        const subIds = deriveSubmissionIds(variables.requestId);
        const prevTracked = getTrackedSubmission(variables.targetSessionUri, variables.requestId);
        const nextUncertain: UncertainSendRecord = {
          token: variables.token,
          targetScopeKey: variables.targetScopeKey,
          targetSessionUri: variables.targetSessionUri,
          targetChatUri: variables.targetChatUri,
          baseRequestId: variables.baseRequestId,
          requestId: variables.requestId,
          clientTurnId: subIds.turnId,
          clientPendingId: subIds.pendingId,
          mode: variables.mode,
          sentRawPrompt: variables.sentRawPrompt,
          sentPromptDraftEpoch: variables.sentPromptDraftEpoch,
          sentPreservedEditEpoch: variables.sentPreservedEditEpoch,
          composerMountId: variables.sentComposerMountId,
          composerInteractionEpoch: variables.sentComposerInteractionEpoch,
          consumedPreservedEditId: variables.consumedPreservedEditId,
          sourcePendingOrigin: variables.sourcePendingOrigin,
          sourcePendingSnapshot: variables.sourcePendingSnapshot ?? null,
          editingPendingId: variables.editingPendingId ?? null,
          optimisticId: variables.optimisticId,
          preSendFallbackDraft: variables.preSendFallbackDraft,
          phase: "checking" as const,
          startedAtMs: prevTracked?.startedAtMs ?? Date.now(),
          ...(prevTracked?.draftCleared ? { draftCleared: true } : {}),
        };
        // Persist in module store even if this ChatDetail already unmounted so re-entry
        // automatically probes `checkSendRequestId` and reconciles accepted drafts cleanly.
        const { token: _discardToken, ...persistedUncertain } = nextUncertain;
        recordTrackedSubmission(persistedUncertain);
        if (requestGuard.isMounted()) {
          setUncertainSendForTarget(variables.targetScopeKey, nextUncertain);
        }
        if (isSameTargetChat) {
          dispatchPendingQueue({
            type: "SEND_FAILED",
            optimisticId: variables.optimisticId ?? null,
            originId: variables.sourcePendingOrigin?.id ?? null,
          });
          setSendError(null);
          if (requestGuard.isMounted()) {
            toast.show(
              "发送回执中断：正在核对 VS Code 是否已接收（草稿已安全保留，未自动重发）。",
              { variant: "warning" },
            );
          }
        }
        return;
      }
      removeTrackedSubmission(variables.targetSessionUri, variables.requestId);
      setUncertainSendForTarget(variables.targetScopeKey, null, variables.requestId);
      if (isSameTargetChat) {
        dispatchPendingQueue({
          type: "SEND_FAILED",
          optimisticId: variables.optimisticId ?? null,
          originId: variables.sourcePendingOrigin?.id ?? null,
        });
        const draftUnchanged = variables.consumedPreservedEditId
          ? getChatPreservedEditEpoch(
              variables.targetSessionUri,
              variables.consumedPreservedEditId,
            ) === variables.sentPreservedEditEpoch
          : getChatPromptDraftEpoch(variables.targetSessionUri) ===
            variables.sentPromptDraftEpoch;
        if (requestGuard.isLatest(variables.token) && draftUnchanged) {
          setSendError(msg);
        }
        if (requestGuard.isMounted()) {
          toast.error(msg);
        }
      }
    },
    onSettled: (_data, _err, variables) => {
      requestGuard.release(variables.token);
    },
  });

  const reconcileAcceptedUncertainSend = useCallback(
    (
      target: UncertainSendRecord,
      reconcileCtx?: {
        replacedPending?: SendReceipt["replacedPending"];
        authoritativePendingMessages?: readonly PendingMessage[] | null;
      },
    ) => {
      if (reconciledUncertainReqIdsRef.current.has(target.requestId)) return;
      reconciledUncertainReqIdsRef.current.add(target.requestId);
      while (reconciledUncertainReqIdsRef.current.size > 64) {
        const oldest = reconciledUncertainReqIdsRef.current.values().next().value;
        if (oldest === undefined) break;
        reconciledUncertainReqIdsRef.current.delete(oldest);
      }

      const sameSession = target.token
        ? requestGuard.matchesScope(target.token, isSameSessionScope)
        : requestGuard.isMounted() && currentSessionUriRef.current === target.targetSessionUri;
      const curScope = requestGuard.getScope();
      const isSameTargetChat = target.token
        ? requestGuard.matchesScope(target.token, sameChatDetailScope)
        : requestGuard.isMounted() &&
          `${curScope.sessionUri}\0${curScope.chatUri ?? ""}` === target.targetScopeKey;
      if (isSameTargetChat) {
        requestGuard.invalidateChannel("uncertainSendProbe");
      }
      const trackedSub = getTrackedSubmission(target.targetSessionUri, target.requestId);
      const alreadyClearedBySnapshot = Boolean(trackedSub?.draftCleared || target.draftCleared);
      removeTrackedSubmission(target.targetSessionUri, target.requestId);
      setUncertainSendForTarget(target.targetScopeKey, null, target.requestId);
      rotateSendRequestIdForTarget(target.targetScopeKey, target.baseRequestId);

      const skipForActivePeerConfirm =
        sameSession && !isSameTargetChat && overlay.isOpen("confirmSend");
      const clearedActiveComposerDraft =
        !alreadyClearedBySnapshot && !skipForActivePeerConfirm
          ? applyAcceptedSendDraftClear({
              targetSessionUri: target.targetSessionUri,
              sameSession,
              sentRawPrompt: target.sentRawPrompt,
              sentPromptDraftEpoch: target.sentPromptDraftEpoch,
              sentPreservedEditEpoch: target.sentPreservedEditEpoch,
              sentComposerMountId: target.composerMountId,
              sentComposerInteractionEpoch: target.composerInteractionEpoch,
              consumedPreservedEditId: target.consumedPreservedEditId,
              preSendFallbackDraft: target.preSendFallbackDraft,
            })
          : false;
      if (clearedActiveComposerDraft && sameSession && !isSameTargetChat) {
        setDraftRestoredNotice(false);
        setConvertedEditNotice(null);
      }
      if (
        isSameTargetChat &&
        target.editingPendingId &&
        editingPendingRef.current?.id === target.editingPendingId
      ) {
        restorePreEditNormalDraft(target.targetSessionUri, { closeComposerIfEmpty: true });
      }

      const origin = target.sourcePendingOrigin;
      const receiptReplaced = reconcileCtx?.replacedPending;
      const originOutcome: "removed" | "not_removed" | "fallback_pending" | undefined =
        origin && origin.id && origin.originalTextHash
          ? receiptReplaced
            ? receiptReplaced.removed &&
              receiptReplaced.status !== "already_consumed" &&
              receiptReplaced.status !== "content_mismatch" &&
              receiptReplaced.status !== "remove_failed"
              ? "removed"
              : "not_removed"
            : "fallback_pending"
          : undefined;

      if (isSameTargetChat) {
        if (clearedActiveComposerDraft) {
          dismissAllOverlays();
          setDraftRestoredNotice(false);
          setConvertedEditNotice(null);
          setDuplicateExecutionWarning(null);
          setSendError(null);
          rotateSendRequestIdForTarget(target.targetScopeKey);
        } else {
          setSendError(null);
        }
        scrollRestoreRef.current = {
          ...scrollRestoreRef.current,
          phase: "settled",
          userInteracted: true,
        };
        nearBottomRef.current = true;
        setIsNearBottom(true);
        pendingScrollModeRef.current = "follow";
        setHasUnreadOutput(false);

        flushDeferredAfterAcceptedMutation();
        if (target.mode === "send") {
          bumpNonce();
        }
        if (target.optimisticId || (origin?.id && originOutcome)) {
          dispatchPendingQueue({
            type: "SEND_SUCCEEDED",
            optimisticId: target.optimisticId ?? null,
            mode:
              target.mode === "steer"
                ? "steering"
                : target.mode === "queue"
                  ? "queued"
                  : "turn",
            pendingId:
              target.mode === "steer" || target.mode === "queue"
                ? target.clientPendingId
                : null,
            originId: origin?.id ?? null,
            originOutcome,
            serverItems:
              reconcileCtx?.authoritativePendingMessages != null
                ? [...reconcileCtx.authoritativePendingMessages]
                : latestPendingMessagesRef.current,
            nowMs: Date.now(),
          });
        }
      }
      if (requestGuard.isMounted()) {
        toast.show("已确认 VS Code 接收该追问", { variant: "success" });
      }

      reconcileReplacedOriginAfterAcceptedSend({
        token: target.token,
        targetScopeKey: target.targetScopeKey,
        targetSessionUri: target.targetSessionUri,
        targetChatUri: target.targetChatUri,
        sameSession,
        sameTargetChat: isSameTargetChat,
        origin,
        sourcePendingSnapshot: target.sourcePendingSnapshot ?? null,
        replacedPending: receiptReplaced,
        authoritativePendingMessages:
          reconcileCtx?.authoritativePendingMessages ??
          (isSameTargetChat ? latestPendingMessagesRef.current : undefined),
      });

      onListRefreshNeededRef.current?.();
    },
    [
      requestGuard,
      applyAcceptedSendDraftClear,
      dismissAllOverlays,
      dispatchPendingQueue,
      flushDeferredAfterAcceptedMutation,
      reconcileReplacedOriginAfterAcceptedSend,
      restorePreEditNormalDraft,
      rotateSendRequestIdForTarget,
      setUncertainSendForTarget,
      toast,
    ],
  );

  const handleCancelUncertainSend = useCallback(() => {
    requestGuard.invalidateChannel("uncertainSendProbe");
    closeOverlay("confirmSend");
    const curTarget = uncertainSendsByTargetRef.current[sendTargetKey] ?? null;
    setUncertainSendForTarget(sendTargetKey, null);
    if (curTarget?.baseRequestId) {
      rotateSendRequestIdForTarget(sendTargetKey, curTarget.baseRequestId);
    }
  }, [
    requestGuard,
    closeOverlay,
    sendTargetKey,
    setUncertainSendForTarget,
    rotateSendRequestIdForTarget,
  ]);

  // Authoritative stream reconciliation: match ONLY exact `clientTurnId` or `clientPendingId`
  // on the exact target session/chat (never foreign turns that happen to share `userText`).
  // Handles BOTH in-flight submissions (snapshot arriving BEFORE RPC ack, including after
  // unmount/remount) AND uncertain submissions waiting for confirmation.
  useEffect(() => {
    if (!detail) return;
    const trackedList = getTrackedSubmissionsForSession(detail.resource);
    const candidates: Array<{
      sub: TrackedFollowUpSubmission;
      uncertainRecord?: UncertainSendRecord;
    }> = [];
    const seenReqIds = new Set<string>();
    if (uncertainSend && uncertainSend.targetSessionUri === detail.resource) {
      seenReqIds.add(uncertainSend.requestId);
      candidates.push({ sub: uncertainSend, uncertainRecord: uncertainSend });
    }
    for (const sub of trackedList) {
      if (seenReqIds.has(sub.requestId)) continue;
      seenReqIds.add(sub.requestId);
      candidates.push({ sub });
    }
    if (candidates.length === 0) return;

    const curScope = requestGuard.getScope();
    const curScopeKey = `${curScope.sessionUri}\0${curScope.chatUri ?? ""}`;
    for (const { sub, uncertainRecord } of candidates) {
      if (detail.resource !== sub.targetSessionUri) continue;
      const watchChatMatches = sub.targetChatUri
        ? detail.chatUri === sub.targetChatUri
        : !detail.defaultChat || !detail.chatUri || detail.chatUri === detail.defaultChat;
      if (!watchChatMatches) continue;
      const matchedTurn = detail.turns.some((t) => t.id === sub.clientTurnId);
      const matchedPending =
        Array.isArray(detail.pendingMessages) &&
        detail.pendingMessages.some((pm) => pm.id === sub.clientPendingId);
      if (!matchedTurn && !matchedPending) continue;

      if (sub.phase === "checking" || sub.phase === "unconfirmed") {
        reconcileAcceptedUncertainSend(
          uncertainRecord ?? (sub as UncertainSendRecord),
          {
            authoritativePendingMessages: detail.pendingMessages ?? [],
          },
        );
        continue;
      }

      // In-flight submission already confirmed by VS Code in an authoritative watch snapshot
      // BEFORE the RPC ack arrives: clear the exact unchanged draft immediately so leaving
      // or re-entering right after seeing the queued item never resurrects the sent text.
      if (!sub.draftCleared) {
        updateTrackedSubmission(sub.targetSessionUri, sub.requestId, { draftCleared: true });
        const sameSession =
          requestGuard.isMounted() && currentSessionUriRef.current === sub.targetSessionUri;
        const isSameTargetChat = sameSession && curScopeKey === sub.targetScopeKey;
        const skipForActivePeerConfirm =
          sameSession && !isSameTargetChat && overlay.isOpen("confirmSend");
        if (!skipForActivePeerConfirm) {
          const cleared = applyAcceptedSendDraftClear({
            targetSessionUri: sub.targetSessionUri,
            sameSession,
            sentRawPrompt: sub.sentRawPrompt,
            sentPromptDraftEpoch: sub.sentPromptDraftEpoch,
            sentPreservedEditEpoch: sub.sentPreservedEditEpoch,
            sentComposerMountId: sub.composerMountId,
            sentComposerInteractionEpoch: sub.composerInteractionEpoch,
            consumedPreservedEditId: sub.consumedPreservedEditId,
            preSendFallbackDraft: sub.preSendFallbackDraft,
          });
          if (cleared && sameSession) {
            setDraftRestoredNotice(false);
            setConvertedEditNotice(null);
            if (isSameTargetChat) {
              dismissAllOverlays();
              setDuplicateExecutionWarning(null);
              setSendError(null);
              rotateSendRequestIdForTarget(sub.targetScopeKey);
            }
          }
          if (
            isSameTargetChat &&
            sub.editingPendingId &&
            editingPendingRef.current?.id === sub.editingPendingId
          ) {
            restorePreEditNormalDraft(sub.targetSessionUri, { closeComposerIfEmpty: true });
          }
        }
      }
    }
  }, [
    detail,
    uncertainSend,
    requestGuard,
    reconcileAcceptedUncertainSend,
    applyAcceptedSendDraftClear,
    dismissAllOverlays,
    rotateSendRequestIdForTarget,
    restorePreEditNormalDraft,
    overlay,
  ]);

  // Bounded read-only probe + timeout transition: queries `vsc.session.detail` with
  // `checkSendRequestId` (never resending) on entry and on watch reconnect, and transitions
  // from "checking" to "unconfirmed" strictly 15s after `startedAtMs` (without resetting on reconnect churn).
  useEffect(() => {
    if (!uncertainSend) return;
    const target = uncertainSend;
    const probeToken = requestGuard.begin("uncertainSendProbe", {
      requestId: target.requestId,
      targetScopeKey: target.targetScopeKey,
    });
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchSessionDetailRpcRef.current({
          sessionUri: target.targetSessionUri,
          chatUri: target.targetChatUri,
          turns: Math.min(20, maxTurnsRef.current),
          checkSendRequestId: target.requestId,
          compactToolDetails: true,
        });
        if (!requestGuard.isMounted()) return;
        const receiptMatchesTarget =
          res.sendReceipt?.status === "accepted" &&
          (!res.sendReceipt.requestId || res.sendReceipt.requestId === target.requestId) &&
          (!res.sendReceipt.sessionUri || res.sendReceipt.sessionUri === target.targetSessionUri) &&
          (!target.targetChatUri ||
            !res.sendReceipt.chatUri ||
            res.sendReceipt.chatUri === target.targetChatUri);
        const detailMatchesTarget =
          res.detail?.resource === target.targetSessionUri &&
          (target.targetChatUri
            ? res.detail.chatUri === target.targetChatUri
            : !res.detail.defaultChat ||
              !res.detail.chatUri ||
              res.detail.chatUri === res.detail.defaultChat);
        const acceptedInDetail =
          detailMatchesTarget &&
          (res.detail.turns.some((t) => t.id === target.clientTurnId) ||
            (Array.isArray(res.detail.pendingMessages) &&
              res.detail.pendingMessages.some((pm) => pm.id === target.clientPendingId)));
        if (receiptMatchesTarget || acceptedInDetail) {
          // Even if the user switched chats while this read-only probe was in-flight,
          // resolve ONLY `target`'s own uncertain state (never modifying the active peer chat!).
          reconcileAcceptedUncertainSend(target, {
            replacedPending: res.sendReceipt?.replacedPending,
            authoritativePendingMessages: detailMatchesTarget
              ? (res.detail.pendingMessages ?? [])
              : undefined,
          });
        } else if (cancelled || !requestGuard.isLatest(probeToken)) {
          return;
        }
      } catch {
        // Keep uncertain banner & draft intact without automatic resend.
      }
    })();

    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    if (target.phase === "checking") {
      const elapsedMs = Math.max(0, Date.now() - target.startedAtMs);
      const remainingMs = Math.max(0, 15_000 - elapsedMs);
      expiryTimer = setTimeout(() => {
        if (cancelled || !requestGuard.isMounted()) return;
        const cur = uncertainSendsByTargetRef.current[target.targetScopeKey];
        if (cur && cur.requestId === target.requestId && cur.phase === "checking") {
          setUncertainSendForTarget(
            target.targetScopeKey,
            { ...cur, phase: "unconfirmed" },
          );
        }
      }, remainingMs);
      (expiryTimer as unknown as { unref?: () => void })?.unref?.();
    }

    return () => {
      cancelled = true;
      if (expiryTimer !== null) clearTimeout(expiryTimer);
    };
  }, [
    uncertainSend?.requestId,
    uncertainSend?.targetScopeKey,
    streamState.disconnectedReason,
    requestGuard,
    reconcileAcceptedUncertainSend,
    setUncertainSendForTarget,
  ]);

  const removePendingMutation = useMutation({
    mutationFn: (payload: {
      token: RequestToken<ChatDetailScope, { itemId: string }>;
      item: PendingMessage;
      targetSessionUri: string;
      targetChatUri: string | null;
      requestId: string;
    }) => {
      userRemovingIdsRef.current.add(payload.item.id);
      return removePendingRpc({
        requestId: payload.requestId,
        sessionUri: payload.targetSessionUri,
        chatUri: payload.targetChatUri,
        id: payload.item.id,
        kind: payload.item.kind,
        expectedTextHash: hashPendingMessageText(payload.item.text),
      });
    },
    onSuccess: (res, variables) => {
      userRemovingIdsRef.current.delete(res.id);
      const isSameSession = requestGuard.matchesScope(variables.token, isSameSessionScope);
      const isCurrentScope = requestGuard.isScopeCurrent(variables.token);

      if (res.status === "already_consumed") {
        const warnMsg = "该排队消息已被宿主开始执行，未能移除，请注意避免重复发送。";
        if (isCurrentScope) {
          dispatchPendingQueue({
            type: "REMOVE_SUCCEEDED",
            id: res.id,
            removed: false,
            serverItems: latestPendingMessagesRef.current,
            nowMs: Date.now(),
          });
          overlay.dismissMatching(
            (entry) => entry.kind === "confirmRemovePending" && entry.payload.id === res.id,
          );
        }
        if (isSameSession) {
          setDuplicateExecutionWarning(warnMsg);
        }
        if (requestGuard.isMounted()) {
          toast.show(warnMsg, { variant: "warning" });
        }
        return;
      }

      if (res.status === "content_mismatch") {
        const warnMsg = "该排队消息内容已变化，未执行移除，请核对最新队列。";
        if (isCurrentScope) {
          dispatchPendingQueue({
            type: "REMOVE_SUCCEEDED",
            id: res.id,
            removed: false,
            serverItems: latestPendingMessagesRef.current,
            nowMs: Date.now(),
          });
          overlay.dismissMatching(
            (entry) => entry.kind === "confirmRemovePending" && entry.payload.id === res.id,
          );
        }
        if (isSameSession) {
          setDuplicateExecutionWarning(warnMsg);
        }
        if (requestGuard.isMounted()) {
          toast.show(warnMsg, { variant: "warning" });
        }
        return;
      }

      if (res.removed === false) {
        if (isCurrentScope) {
          dispatchPendingQueue({
            type: "REMOVE_SUCCEEDED",
            id: res.id,
            removed: false,
            serverItems: latestPendingMessagesRef.current,
            nowMs: Date.now(),
          });
          overlay.dismissMatching(
            (entry) => entry.kind === "confirmRemovePending" && entry.payload.id === res.id,
          );
        }
        if (requestGuard.isMounted()) {
          toast.show(res.message || "未能移除该排队消息，请检查最新队列。", { variant: "warning" });
        }
        return;
      }

      // Genuinely removed: keep the removed message text recoverable for at least
      // 10 minutes under the originating session URI (never cross-writing into a
      // newly switched session).
      const nextRemoved = variables.item.text.trim()
        ? recordRemovedPending(variables.targetSessionUri, {
            id: variables.item.id,
            kind: variables.item.kind,
            text: variables.item.text,
            model: variables.item.model ?? null,
            thinking: variables.item.thinking ?? null,
            removedAtMs: Date.now(),
            source: "manual",
          })
        : null;

      // ALWAYS strip origin linkage (`sourcePending` & `preservedEdits.originalTextHash`)
      // on the originating session's stored draft even if the user switched sessions or
      // unmounted while `removePending` was in-flight, so future submits never falsely warn.
      const targetMem = getMemoryChatDraft(variables.targetSessionUri);
      let cleanedMemPreserved: PreservedQueueEdit[] | undefined;
      if (targetMem) {
        const clearSource = targetMem.sourcePending?.id === res.id;
        const hasLinkedPreserved = Boolean(
          targetMem.preservedEdits?.some((p) => p.id === res.id && p.originalTextHash),
        );
        if (clearSource || hasLinkedPreserved) {
          cleanedMemPreserved = hasLinkedPreserved
            ? targetMem.preservedEdits!.map((p) =>
                p.id === res.id
                  ? { ...p, originalTextHash: undefined, originalTextPreview: undefined }
                  : p,
              )
            : targetMem.preservedEdits;
          const nextStored: ChatDraft = {
            ...targetMem,
            ...(clearSource ? { sourcePending: undefined } : {}),
            ...(cleanedMemPreserved ? { preservedEdits: cleanedMemPreserved } : {}),
            updatedAt: new Date().toISOString(),
          };
          if (clearSource) delete nextStored.sourcePending;
          persistChatDraftNow(
            variables.targetSessionUri,
            isChatDraftNonEmpty(nextStored) ? nextStored : null,
          );
          if (!isSameSession) {
            notifyChatDraftExternalClear(variables.targetSessionUri, {
              kind: "source_pending",
              removedPendingId: res.id,
            });
          }
        }
      }

      if (!isSameSession) {
        if (requestGuard.isMounted()) {
          toast.show(res.message, { variant: "success" });
        }
        return;
      }

      if (isCurrentScope) {
        flushDeferredAfterGestureRef.current();
        dispatchPendingQueue({
          type: "REMOVE_SUCCEEDED",
          id: res.id,
          removed: true,
          serverItems: latestPendingMessagesRef.current,
          nowMs: Date.now(),
        });

        overlay.dismissMatching(
          (entry) => entry.kind === "confirmRemovePending" && entry.payload.id === res.id,
        );
      }
      if (nextRemoved) {
        setRemovedPendingRecords(nextRemoved);
      }

      if (sourcePending?.id === res.id) {
        setSourcePending(null);
      }
      if (preservedEdits.some((p) => p.id === res.id && p.originalTextHash)) {
        const cleaned =
          cleanedMemPreserved ??
          preservedEdits.map((p) =>
            p.id === res.id
              ? { ...p, originalTextHash: undefined, originalTextPreview: undefined }
              : p,
          );
        setPreservedEdits(cleaned);
        if (!targetMem) {
          persistChatDraftNow(variables.targetSessionUri, buildChatDraft({ preservedEdits: cleaned }));
        }
      }
      if (editingPending?.id === res.id) {
        const modified = Boolean(
          followUpPrompt.trim() && followUpPrompt.trim() !== editingPending.text.trim(),
        );
        if (modified) {
          convertPendingEditToDraft(
            editingPending.id,
            editingPending.kind,
            followUpPrompt,
            "consumed",
            "原排队消息已移除，已将你修改中的文本保留为追问草稿（未自动发送）。",
            null,
          );
        } else {
          restorePreEditNormalDraft(variables.targetSessionUri, { closeComposerIfEmpty: true });
        }
      }
      if (requestGuard.isMounted()) {
        toast.show(res.message, { variant: "success" });
      }
    },
    onError: (err, variables) => {
      userRemovingIdsRef.current.delete(variables.item.id);
      if (requestGuard.isScopeCurrent(variables.token)) {
        dispatchPendingQueue({
          type: "REMOVE_FAILED",
          id: variables.item.id,
        });
      }
      if (requestGuard.isMounted()) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    onSettled: (_data, _err, variables) => {
      requestGuard.release(variables.token);
    },
  });

  const releaseClientMutation = useMutation({
    mutationFn: (payload: {
      token: RequestToken<ChatDetailScope, { clientId: string }>;
      targetSessionUri: string;
      clientId: string;
    }) =>
      releaseClientRpc({
        sessionUri: payload.targetSessionUri,
        clientId: payload.clientId,
      }),
    onSuccess: (res, variables) => {
      if (requestGuard.isMounted()) {
        toast.show(res.message, { variant: "success" });
      }
      if (requestGuard.matchesScope(variables.token, isSameSessionScope)) {
        bumpNonce();
      }
    },
    onError: (err, variables) => {
      if (requestGuard.matchesScope(variables.token, isSameSessionScope)) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    onSettled: (_data, _err, variables) => {
      requestGuard.release(variables.token);
    },
  });

  // Low-2 (B8): Reset mutation observers on BOTH sessionUri AND selectedChatUri switch
  // so an in-flight RPC on one session or peer chat never grays out controls on another.
  const removePendingResetRef = useRef(removePendingMutation.reset);
  const sendResetRef = useRef(sendMutation.reset);
  const stopResetRef = useRef(stopMutation.reset);
  const releaseClientResetRef = useRef(releaseClientMutation.reset);
  useLayoutEffect(() => {
    removePendingResetRef.current = removePendingMutation.reset;
    sendResetRef.current = sendMutation.reset;
    stopResetRef.current = stopMutation.reset;
    releaseClientResetRef.current = releaseClientMutation.reset;
  }, [
    removePendingMutation.reset,
    sendMutation.reset,
    stopMutation.reset,
    releaseClientMutation.reset,
  ]);
  const mutationScopeKey = `${sessionUri}\0${selectedChatUri ?? ""}`;
  const prevRemoveResetScopeRef = useRef(mutationScopeKey);
  useEffect(() => {
    if (prevRemoveResetScopeRef.current === mutationScopeKey) return;
    prevRemoveResetScopeRef.current = mutationScopeKey;
    removePendingResetRef.current();
    sendResetRef.current();
    stopResetRef.current();
    releaseClientResetRef.current();
  }, [mutationScopeKey]);

  const handleConfirmRemovePending = () => {
    if (readOnlyDetail || !confirmingRemovePending) return;
    if (requestGuard.isLocked("removePending") || removePendingMutation.isPending) return;
    const token = requestGuard.begin(
      "removePending",
      { itemId: confirmingRemovePending.id },
      { lock: true },
    );
    const targetId = confirmingRemovePending.id;
    userRemovingIdsRef.current.add(targetId);
    dispatchPendingQueue({
      type: "REMOVE_STARTED",
      id: targetId,
      nowMs: Date.now(),
    });
    removePendingMutation.mutate({
      token,
      item: confirmingRemovePending,
      targetSessionUri: sessionUri,
      targetChatUri: streamState.detail?.chatUri ?? selectedChatUri,
      requestId: removeRequestId,
    });
  };

  const handleCopy = useCallback(
    async (text: string, label: string) => {
      try {
        await copyText(text);
        if (requestGuard.isMounted()) {
          toast.show(`已复制${label}`, { variant: "success" });
        }
      } catch {
        if (requestGuard.isMounted()) {
          toast.error("复制失败，请长按文本手动复制。");
        }
      }
    },
    [toast, requestGuard],
  );

  // NOTE: Stale `confirmStop` dismissal when `isTurnRunning` becomes false is enforced
  // synchronously inside `useExclusiveOverlay`'s `availability.confirmStop` guard.

  // rAF handle to batch rapid scroll-to-end calls during streaming, avoiding
  // iOS layout races that cause visible jitter / displacement.
  const rAFScrollHandleRef = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);

  const cancelQueuedRafScroll = useCallback(() => {
    if (rAFScrollHandleRef.current) {
      cancelAnimationFrame(rAFScrollHandleRef.current);
      rAFScrollHandleRef.current = null;
    }
  }, []);

  // Shared rAF-batched scroll-to-end: during rapid streaming, multiple scroll
  // requests arrive from both the useEffect detail watcher *and* the
  // onContentSizeChange handler.  Without batching they race with iOS layout
  // and cause visible jitter/displacement.  Firing only the last request per
  // animation frame eliminates the race.
  const scheduleRafScrollToEnd = useCallback(() => {
    if (
      textSelectingRef.current ||
      isTextInputScrollGuardActiveNow() ||
      answerInputFocusedRef.current ||
      isScrollInteractionActiveNow() ||
      !nearBottomRef.current
    ) {
      return;
    }
    if (
      lastLayoutHeightRef.current > 0 &&
      lastMeasuredHeightRef.current > 0 &&
      lastMeasuredHeightRef.current <= lastLayoutHeightRef.current
    ) {
      lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
      return;
    }
    const rafAvailable = typeof requestAnimationFrame === "function";
    if (!rafAvailable) {
      const nowMs = Date.now();
      const prevBottomY =
        lastLayoutHeightRef.current > 0 && lastScrolledHeightRef.current > 0
          ? Math.max(0, lastScrolledHeightRef.current - lastLayoutHeightRef.current)
          : null;
      pendingBottomAckRef.current = mergePendingBottomAck(
        pendingBottomAckRef.current,
        {
          prevObservedY: lastObservedScrollYRef.current,
          prevBottomY,
          prevLayoutHeight:
            lastLayoutHeightRef.current > 0 ? lastLayoutHeightRef.current : null,
          expiresAtMs: nowMs + 300,
        },
        nowMs,
      );
      lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
      if (lastLayoutHeightRef.current > 0) {
        lastScrollYRef.current = Math.max(
          0,
          lastMeasuredHeightRef.current - lastLayoutHeightRef.current,
        );
      }
      scrollRef.current?.scrollToEnd({ animated: false });
      return;
    }
    if (rAFScrollHandleRef.current) {
      cancelAnimationFrame(rAFScrollHandleRef.current);
    }
    const rafToken = requestGuard.begin("rafScroll");
    rAFScrollHandleRef.current = requestAnimationFrame(() => {
      rAFScrollHandleRef.current = null;
      if (!requestGuard.isLatest(rafToken)) {
        return;
      }
      if (
        textSelectingRef.current ||
        isTextInputScrollGuardActiveNow() ||
        answerInputFocusedRef.current ||
        isScrollInteractionActiveNow() ||
        !nearBottomRef.current
      ) {
        return;
      }
      if (
        lastLayoutHeightRef.current > 0 &&
        lastMeasuredHeightRef.current > 0 &&
        lastMeasuredHeightRef.current <= lastLayoutHeightRef.current
      ) {
        lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
        return;
      }
      // Re-read: during streaming the content height may have grown since the
      // rAF was scheduled. Preserve any active shrink's pre-shrink prevLayoutHeight.
      const nowMs = Date.now();
      const prevBottomY =
        lastLayoutHeightRef.current > 0 && lastScrolledHeightRef.current > 0
          ? Math.max(0, lastScrolledHeightRef.current - lastLayoutHeightRef.current)
          : null;
      pendingBottomAckRef.current = mergePendingBottomAck(
        pendingBottomAckRef.current,
        {
          prevObservedY: lastObservedScrollYRef.current,
          prevBottomY,
          prevLayoutHeight:
            lastLayoutHeightRef.current > 0 ? lastLayoutHeightRef.current : null,
          expiresAtMs: nowMs + 300,
        },
        nowMs,
      );
      lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
      if (lastLayoutHeightRef.current > 0) {
        lastScrollYRef.current = Math.max(
          0,
          lastMeasuredHeightRef.current - lastLayoutHeightRef.current,
        );
      }
      scrollRef.current?.scrollToEnd({ animated: false });
    });
  }, [
    requestGuard,
    isScrollInteractionActiveNow,
    isTextInputScrollGuardActiveNow,
  ]);

  useEffect(() => {
    return () => {
      cancelQueuedRafScroll();
    };
  }, [cancelQueuedRafScroll]);

  const [scrollCollapsed, setScrollCollapsed] = useState(false);
  const [headerManualExpand, setHeaderManualExpand] = useState(false);
  const [snapHeaderMotion, setSnapHeaderMotion] = useState(false);
  const shortWideViewport =
    !compact && safeWindowHeight > 0 && safeWindowHeight <= 480;
  const shortWideKeyboard =
    shortWideViewport && isKeyboardActive;
  const landscapeFollowUpKeyboardMode = resolveLandscapeFollowUpMode({
    preference: landscapeKeyboardMode,
    shortWideViewport,
    keyboardActive: isKeyboardActive,
    composerOpen,
    inputFocused,
  });
  const landscapeFocusComposer =
    landscapeFollowUpKeyboardMode === "focus";
  const landscapeCompactComposer =
    landscapeFollowUpKeyboardMode === "compact";
  const landscapeAdaptiveKeyboard =
    landscapeFocusComposer || landscapeCompactComposer;
  const landscapeKeyboardBottomPadding =
    resolveLandscapeKeyboardBottomPadding({
      mode: landscapeFollowUpKeyboardMode,
      keyboardVisible,
      keyboardHeight,
    });
  const headerCollapsed =
    shortWideKeyboard ||
    (!headerManualExpand &&
      (
        shortWideViewport ||
        scrollCollapsed ||
        isKeyboardActive ||
        (compact && attentionPromptActive)
      ));
  const lastScrollYRef = useRef(0);
  const scrollAnchorYRef = useRef(0);
  const scrollDirectionRef = useRef<"up" | "down" | null>(null);
  const headerToggleCooldownUntilRef = useRef(0);
  const prevKeyboardActiveRef = useRef(isKeyboardActive);
  const scrollCollapsedRef = useRef(false);
  const headerAnchorStateRef = useRef<HeaderScrollAnchorState | null>(null);
  const cancelledAnchorTransitionIdRef = useRef<number | null>(null);
  const getActiveHeaderTransitionIdRef = useRef<() => number>(() => 0);

  const handleHeaderAnimatedHeightStep = useCallback(
    (_curH: number, deltaH: number, transitionId: number) => {
      const nowMs = Date.now();
      // NEVER issue programmatic scrollTo corrections during active touch drag,
      // momentum coasting, or the brief drag-release velocity handoff window.
      if (isScrollInteractionActiveNow()) {
        cancelledAnchorTransitionIdRef.current = transitionId;
        headerAnchorStateRef.current = null;
        return;
      }
      if (cancelledAnchorTransitionIdRef.current === transitionId) {
        return;
      }
      const activeProg =
        programmaticScrollRef.current && nowMs <= programmaticScrollRef.current.expiresAtMs
          ? programmaticScrollRef.current
          : null;
      if (
        activeProg ||
        switchingChatRef.current ||
        scrollRestoreRef.current.phase !== "settled" ||
        textSelectingRef.current
      ) {
        cancelledAnchorTransitionIdRef.current = transitionId;
        headerAnchorStateRef.current = null;
        return;
      }
      const layoutH = lastLayoutHeightRef.current;
      const contentH = lastMeasuredHeightRef.current;
      if (layoutH <= 0 || contentH <= layoutH + HEADER_SHORT_CONTENT_MARGIN_PX) {
        return;
      }
      const existingAnchor =
        headerAnchorStateRef.current && nowMs <= headerAnchorStateRef.current.expiresAtMs
          ? headerAnchorStateRef.current
          : null;
      const baseY = existingAnchor ? existingAnchor.lastTargetY : lastScrollYRef.current;
      if (!existingAnchor && baseY <= HEADER_TOP_EXPAND_THRESHOLD_PX) {
        return;
      }
      const maxScrollY = Math.max(0, contentH - layoutH);
      if (!existingAnchor && nearBottomRef.current && maxScrollY - baseY <= 4) {
        return;
      }
      const minAnchoredY = scrollCollapsedRef.current ? HEADER_TOP_EXPAND_THRESHOLD_PX + 4 : 0;
      const step = stepHeaderScrollAnchor(headerAnchorStateRef.current, {
        transitionId,
        deltaH,
        currentScrollY: baseY,
        minAnchoredY,
        maxScrollY,
        nowMs,
      });
      headerAnchorStateRef.current = step.nextState;
      if (!step.dispatched) {
        return;
      }
      lastObservedScrollYRef.current = step.targetY;
      lastScrollYRef.current = step.targetY;
      scrollAnchorYRef.current = Math.max(minAnchoredY, scrollAnchorYRef.current + step.actualDeltaY);
      scrollRef.current?.scrollTo?.({ y: step.targetY, animated: false });
    },
    [isScrollInteractionActiveNow],
  );

  const headerMotion = useHeaderCollapseMotion({
    collapsed: headerCollapsed,
    compact,
    disabled:
      isFollowUpSelecting ||
      isInnerInputSelecting ||
      isInnerOutputSelecting ||
      scrollGestureActive ||
      snapHeaderMotion,
    onAnimatedHeightStep: handleHeaderAnimatedHeightStep,
  });
  useEffect(() => {
    if (snapHeaderMotion) {
      setSnapHeaderMotion(false);
    }
  }, [snapHeaderMotion, scrollCollapsed]);
  const headerDeltaPxRef = useRef(headerMotion.headerDeltaPx);
  useLayoutEffect(() => {
    scrollCollapsedRef.current = scrollCollapsed;
    headerDeltaPxRef.current = headerMotion.headerDeltaPx;
    getActiveHeaderTransitionIdRef.current = headerMotion.getActiveTransitionId;
  }, [scrollCollapsed, headerMotion.headerDeltaPx, headerMotion.getActiveTransitionId]);

  const recordCurrentReadingPosition = useCallback(
    (opts?: {
      immediate?: boolean;
      force?: boolean;
      keyOverride?: string;
      offsetYOverride?: number;
      headerCollapsedOverride?: boolean;
      maxTurnsOverride?: number;
    }) => {
      if (!streamStateRef.current.detail) return;
      if (switchingChatRef.current && !opts?.force) return;
      const st = scrollRestoreRef.current;
      // Never write a local reading position before genuine user interaction (unless forced
      // by an explicit user action like Jump-to-Latest / Scroll-to-Top / Load-Older), so
      // initial default scrollToEnd snapshots never stamp localWriteTimestampByKey or
      // suppress a late-arriving persisted position on cold start.
      if (!opts?.force && !st.userInteracted) {
        return;
      }
      const nowMs = Date.now();
      const activeProg =
        programmaticScrollRef.current && nowMs <= programmaticScrollRef.current.expiresAtMs
          ? programmaticScrollRef.current
          : null;
      const activeBottomAck =
        pendingBottomAckRef.current && nowMs <= pendingBottomAckRef.current.expiresAtMs
          ? pendingBottomAckRef.current
          : null;
      const currentBottomY =
        lastLayoutHeightRef.current > 0 && lastMeasuredHeightRef.current > 0
          ? Math.max(0, lastMeasuredHeightRef.current - lastLayoutHeightRef.current)
          : lastScrollYRef.current;
      const effectiveOffsetY =
        opts?.offsetYOverride !== undefined
          ? opts.offsetYOverride
          : activeProg?.target === "top"
            ? 0
            : activeProg?.target === "bottom"
              ? currentBottomY
              : nearBottomRef.current &&
                  (pendingScrollModeRef.current === "follow" ||
                    rAFScrollHandleRef.current !== null ||
                    activeBottomAck !== null)
                ? currentBottomY
                : lastScrollYRef.current;
      const effectiveHeaderCollapsed =
        opts?.headerCollapsedOverride !== undefined
          ? opts.headerCollapsedOverride
          : activeProg?.target === "top"
            ? false
            : scrollCollapsedRef.current;
      const effectiveOutputSig =
        !st.userInteracted && !nearBottomRef.current && st.savedOutputSig
          ? st.savedOutputSig
          : lastOutputSigRef.current;
      const pos = buildReadingPositionSnapshot({
        offsetY: effectiveOffsetY,
        contentHeight: lastMeasuredHeightRef.current,
        layoutHeight: lastLayoutHeightRef.current,
        headerCollapsed: effectiveHeaderCollapsed,
        maxTurns: opts?.maxTurnsOverride ?? maxTurnsRef.current,
        outputSig: effectiveOutputSig,
        nearBottomThresholdPx: NEAR_BOTTOM_THRESHOLD_PX,
        shortContentMarginPx: HEADER_SHORT_CONTENT_MARGIN_PX,
      });
      if (!pos) return;
      const key = opts?.keyOverride || readingKeyRef.current;
      if (opts?.immediate) {
        persistReadingPositionNow({
          key,
          position: pos,
          saveRpc: (payload) => saveUiStateRef.current(payload),
        });
      } else {
        scheduleDebouncedReadingPositionSave({
          key,
          position: pos,
          saveRpc: (payload) => saveUiStateRef.current(payload),
        });
      }
    },
    [],
  );

  useLayoutEffect(() => {
    flushReadingPositionRef.current = (opts) => {
      recordCurrentReadingPosition({
        immediate: opts?.immediate ?? true,
        keyOverride: opts?.keyOverride,
        maxTurnsOverride: opts?.maxTurnsOverride,
      });
    };
  }, [recordCurrentReadingPosition]);

  const runScrollRestoreStep = useCallback(() => {
    const res = evaluateScrollRestoreStep(scrollRestoreRef.current, {
      hasDetail: Boolean(streamStateRef.current.detail) && !switchingChatRef.current,
      contentHeight: lastMeasuredHeightRef.current,
      layoutHeight: lastLayoutHeightRef.current,
      canScrollTo: typeof scrollRef.current?.scrollTo === "function",
      canScrollToEnd: typeof scrollRef.current?.scrollToEnd === "function",
      textSelecting:
        textSelectingRef.current || isTextInputScrollGuardActiveNow(),
      userDragging: userDraggingRef.current,
      momentumScrolling:
        momentumScrollingRef.current ||
        Date.now() < pendingMomentumUntilMsRef.current,
      nearBottomThresholdPx: NEAR_BOTTOM_THRESHOLD_PX,
      shortContentMarginPx: HEADER_SHORT_CONTENT_MARGIN_PX,
      headerCollapseMinYPx: 36,
    });
    scrollRestoreRef.current = res.nextState;
    if (res.nearBottom !== null) {
      nearBottomRef.current = res.nearBottom;
      setIsNearBottom((prev) => (prev === res.nearBottom ? prev : res.nearBottom!));
    }
    if (res.headerCollapsed !== null && res.headerCollapsed !== scrollCollapsedRef.current) {
      setSnapHeaderMotion(true);
      scrollCollapsedRef.current = res.headerCollapsed;
      setScrollCollapsed(res.headerCollapsed);
      if (res.headerCollapsed) {
        setHeaderManualExpand(false);
      }
    }
    if (res.command.kind === "scrollToEnd") {
      const nowMs = Date.now();
      const prevBottomY =
        lastLayoutHeightRef.current > 0 && lastScrolledHeightRef.current > 0
          ? Math.max(0, lastScrolledHeightRef.current - lastLayoutHeightRef.current)
          : 0;
      pendingBottomAckRef.current = mergePendingBottomAck(
        pendingBottomAckRef.current,
        {
          prevObservedY: lastObservedScrollYRef.current,
          prevBottomY,
          prevLayoutHeight:
            lastLayoutHeightRef.current > 0 ? lastLayoutHeightRef.current : null,
          expiresAtMs: nowMs + 300,
        },
        nowMs,
      );
      lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
      if (lastLayoutHeightRef.current > 0) {
        lastScrollYRef.current = Math.max(
          0,
          lastMeasuredHeightRef.current - lastLayoutHeightRef.current,
        );
      }
      scrollRef.current?.scrollToEnd({ animated: false });
    } else if (res.command.kind === "scrollTo") {
      const nowMs = Date.now();
      const preDispatchY = lastObservedScrollYRef.current;
      const prependDeltaH = pendingPrependDeltaHRef.current;
      pendingPrependDeltaHRef.current = 0;
      pendingBottomAckRef.current = null;
      lastObservedScrollYRef.current = res.command.y;
      lastScrollYRef.current = res.command.y;
      scrollAnchorYRef.current = res.command.y;
      scrollDirectionRef.current = null;
      headerToggleCooldownUntilRef.current = nowMs + 250;
      restoredProgrammaticEchoRef.current = enqueuePendingRestoreEcho(
        restoredProgrammaticEchoRef.current,
        {
          expectedY: res.command.y,
          preDispatchY,
          prependDeltaH,
          expiresAtMs: nowMs + 300,
        },
        nowMs,
      );
      scrollRef.current?.scrollTo({ y: res.command.y, animated: false });
    }
  }, [isTextInputScrollGuardActiveNow]);

  const armExpandedLayoutFallback = useCallback(() => {
    cancelExpandedLayoutFallback();
    const token = requestGuard.begin("expandedLayoutFallback");
    expandedLayoutFallbackTimerRef.current = setTimeout(() => {
      expandedLayoutFallbackTimerRef.current = null;
      if (!requestGuard.isLatest(token)) return;
      const cur = scrollRestoreRef.current;
      if (
        cur.userInteracted ||
        cur.phase !== "restoring_offset" ||
        cur.awaitingExpandedLayoutFromHeight === null
      ) {
        return;
      }
      scrollRestoreRef.current = {
        ...cur,
        awaitingExpandedLayoutFromHeight: null,
        pendingUnmeasuredExpansionMinHeight: null,
        inheritedContentHeight: null,
        settledWithInheritedHeight: false,
      };
      runScrollRestoreStep();
    }, 300);
  }, [cancelExpandedLayoutFallback, requestGuard, runScrollRestoreStep]);

  // Hydrate persisted reading position (and composer preferences) from daemon ui-state.json
  // on cold app relaunch / chat switch. Uses a requestGuard-tracked microtask-settling effect
  // so cold starts wait cleanly for persisted history offsets before defaulting to bottom,
  // without TanStack Query's macrotask timer lag or stale cross-chat overwrites.
  const hasKnownMemoryReadingPos = peekMemoryReadingPosition(readingKey) !== null;
  const awaitingInitialUiState =
    Boolean(readingKey) &&
    !hasKnownMemoryReadingPos &&
    uiStateSettledKey !== readingKey;

  useEffect(() => {
    if (!readingKey) return;
    const token = requestGuard.begin("uiState");
    let cancelled = false;
    void (async () => {
      let res: Awaited<ReturnType<typeof fetchUiState>> | null = null;
      try {
        res = await fetchUiStateRef.current({ sessionKey: readingKey });
      } catch {
        res = null;
      }
      if (cancelled || !requestGuard.isLatest(token)) return;
      if (res && res.ok) {
        const serverPos = res.readingPosition ?? null;
        if (serverPos) {
          const hydrated = hydrateReadingPositionFromServer(readingKey, serverPos);
          const curDetail = streamStateRef.current.detail;
          const hasDetail = Boolean(curDetail) && !switchingChatRef.current;
          const currentSig =
            hasDetail && curDetail
              ? computeDetailOutputSignature(curDetail)
              : lastOutputSigRef.current;
          const targetMaxTurns =
            hydrated?.mode === "offset" &&
            typeof hydrated.maxTurns === "number" &&
            hydrated.maxTurns > 0
              ? Math.min(MAX_LOADABLE_TURNS, Math.round(hydrated.maxTurns))
              : null;
          const detailSatisfiesTurns =
            hasDetail && curDetail
              ? doesDetailSatisfyTargetTurns({
                  turnsCount: curDetail.turns.length,
                  turnOffset: curDetail.turnOffset,
                  totalTurns: curDetail.totalTurns,
                  targetMaxTurns,
                  defaultTurns: DEFAULT_TURNS,
                  maxLoadableTurns: MAX_LOADABLE_TURNS,
                  requestedMaxTurns: streamStateRef.current.requestedMaxTurns,
                })
              : false;
          const applied = applyLatePersistedReadingPosition(
            scrollRestoreRef.current,
            hydrated,
            hasDetail,
            currentSig,
            { detailSatisfiesTurns },
          );
          if (applied.applied) {
            scrollRestoreRef.current = applied.nextState;
            nearBottomRef.current = false;
            setIsNearBottom(false);
            if (applied.hasNewOutputWhileAway) {
              setHasUnreadOutput(true);
            }
            if (
              targetMaxTurns !== null &&
              targetMaxTurns > maxTurnsRef.current &&
              (!hasDetail || !detailSatisfiesTurns)
            ) {
              maxTurnsRef.current = targetMaxTurns;
              setMaxTurnsState({ readingKey, value: targetMaxTurns });
            }
            if (hasDetail && detailSatisfiesTurns) {
              pendingInitialScrollRef.current = false;
              lastOutputSigRef.current = currentSig;
              pendingScrollModeRef.current = "none";
              expandedHistoryBaselineRef.current = null;
              runScrollRestoreStep();
            } else {
              // Wait for the full requested expanded-history snapshot & layout before settling.
              pendingInitialScrollRef.current = true;
              pendingScrollModeRef.current = "none";
              if (hasDetail && curDetail) {
                expandedHistoryBaselineRef.current = {
                  prevTurnCount: curDetail.turns.length,
                  prevTurnOffset: curDetail.turnOffset,
                  prevMeasuredHeight:
                    lastMeasuredHeightRef.current > 0 &&
                    scrollRestoreRef.current.inheritedContentHeight === null
                      ? lastMeasuredHeightRef.current
                      : null,
                };
                lastOutputSigRef.current = currentSig;
              }
            }
          }
        }
      }
      setUiStateSettledKey(readingKey);
    })();
    return () => {
      cancelled = true;
    };
  }, [readingKey, requestGuard, runScrollRestoreStep]);

  // Resume deferred restoration if text selection paused it
  useEffect(() => {
    if (
      !isFollowUpSelecting &&
      !isInnerInputSelecting &&
      !isInnerOutputSelecting
    ) {
      const phase = scrollRestoreRef.current.phase;
      if (phase === "restoring_bottom" || phase === "restoring_offset") {
        runScrollRestoreStep();
      }
    }
  }, [
    isFollowUpSelecting,
    isInnerInputSelecting,
    isInnerOutputSelecting,
    runScrollRestoreStep,
  ]);

  // Decide initial reading position restoration (first visit -> bottom; reopen -> saved offset)
  // vs non-jittering streaming follow vs unread badge
  useEffect(() => {
    if (
      !detail ||
      streamStateRef.current.detail !== detail ||
      switchingChat ||
      switchingChatRef.current
    ) {
      return;
    }
    const sig = computeDetailOutputSignature(detail);
    if (pendingInitialScrollRef.current) {
      // Wait for initial cold-start ui-state hydration before defaulting to bottom so a
      // persisted history reading position is never raced or overwritten on app relaunch.
      if (awaitingInitialUiState) {
        return;
      }
      const curRestore = scrollRestoreRef.current;
      const satisfiesTurns = doesDetailSatisfyTargetTurns({
        turnsCount: detail.turns.length,
        turnOffset: detail.turnOffset,
        totalTurns: detail.totalTurns,
        targetMaxTurns: curRestore.targetMaxTurns,
        defaultTurns: DEFAULT_TURNS,
        maxLoadableTurns: MAX_LOADABLE_TURNS,
        requestedMaxTurns: streamStateRef.current.requestedMaxTurns,
      });
      if (!satisfiesTurns) {
        if (!expandedHistoryBaselineRef.current) {
          expandedHistoryBaselineRef.current = {
            prevTurnCount: detail.turns.length,
            prevTurnOffset: detail.turnOffset,
            prevMeasuredHeight:
              lastMeasuredHeightRef.current > 0 && curRestore.inheritedContentHeight === null
                ? lastMeasuredHeightRef.current
                : null,
          };
        } else if (
          expandedHistoryBaselineRef.current.prevMeasuredHeight === null &&
          detail.turns.length === expandedHistoryBaselineRef.current.prevTurnCount &&
          lastMeasuredHeightRef.current > 0 &&
          curRestore.inheritedContentHeight === null
        ) {
          expandedHistoryBaselineRef.current = {
            ...expandedHistoryBaselineRef.current,
            prevMeasuredHeight: lastMeasuredHeightRef.current,
          };
        }
        if (
          curRestore.targetMaxTurns !== null &&
          curRestore.targetMaxTurns > maxTurnsRef.current
        ) {
          const capped = Math.min(MAX_LOADABLE_TURNS, curRestore.targetMaxTurns);
          maxTurnsRef.current = capped;
          setMaxTurnsState({ readingKey, value: capped });
        }
        nearBottomRef.current = false;
        setIsNearBottom(false);
        lastOutputSigRef.current = sig;
        return;
      }
      const baseline = expandedHistoryBaselineRef.current;
      expandedHistoryBaselineRef.current = null;
      const turnsExpanded = Boolean(baseline && detail.turns.length > baseline.prevTurnCount);
      const baselineMeasuredH = baseline?.prevMeasuredHeight ?? null;
      const expandedHeightAlreadyMeasured = Boolean(
        turnsExpanded &&
          baselineMeasuredH !== null &&
          lastMeasuredHeightRef.current > 0 &&
          Math.abs(lastMeasuredHeightRef.current - baselineMeasuredH) > 1,
      );
      if (expandedHeightAlreadyMeasured && baselineMeasuredH !== null) {
        pendingPrependDeltaHRef.current = Math.max(
          0,
          lastMeasuredHeightRef.current - baselineMeasuredH,
        );
      }
      const turnsExpandedOverMeasuredSlice = Boolean(
        turnsExpanded && baselineMeasuredH !== null && !expandedHeightAlreadyMeasured,
      );
      const turnsExpandedOverUnmeasuredSlice = Boolean(
        turnsExpanded && baselineMeasuredH === null,
      );
      const unmeasuredMinHeight =
        turnsExpandedOverUnmeasuredSlice && baseline
          ? computeUnmeasuredExpansionMinHeight({
              savedContentHeight: curRestore.targetContentHeight,
              prevTurnCount: baseline.prevTurnCount,
              expandedTurnCount: detail.turns.length,
              targetMaxTurns: curRestore.targetMaxTurns,
            })
          : null;
      const earlySmallHeightBeforeEffect = Boolean(
        turnsExpandedOverUnmeasuredSlice &&
          unmeasuredMinHeight !== null &&
          lastMeasuredHeightRef.current > 0 &&
          lastMeasuredHeightRef.current < unmeasuredMinHeight,
      );
      const warmInheritedHeightMismatch = Boolean(
        !turnsExpanded &&
          curRestore.inheritedContentHeight !== null &&
          curRestore.targetOffsetY !== null &&
          curRestore.targetContentHeight !== null &&
          curRestore.targetContentHeight > curRestore.inheritedContentHeight + 1 &&
          lastMeasuredHeightRef.current > 0 &&
          Math.abs(lastMeasuredHeightRef.current - curRestore.inheritedContentHeight) <= 1,
      );
      pendingInitialScrollRef.current = false;
      lastOutputSigRef.current = sig;
      const baseStateForActivation = turnsExpandedOverUnmeasuredSlice
        ? {
            ...scrollRestoreRef.current,
            inheritedContentHeight: null,
            settledWithInheritedHeight: false,
          }
        : scrollRestoreRef.current;
      const act = activateScrollRestoreForDetail(baseStateForActivation, sig, {
        awaitingExpandedLayoutFromHeight: turnsExpandedOverMeasuredSlice
          ? baselineMeasuredH
          : earlySmallHeightBeforeEffect
            ? lastMeasuredHeightRef.current
            : warmInheritedHeightMismatch
              ? curRestore.inheritedContentHeight
              : null,
        pendingUnmeasuredExpansionMinHeight:
          turnsExpandedOverUnmeasuredSlice && lastMeasuredHeightRef.current <= 0
            ? unmeasuredMinHeight
            : null,
        unmeasuredExpansionArmed: turnsExpandedOverUnmeasuredSlice,
      });
      scrollRestoreRef.current = act.nextState;
      if (earlySmallHeightBeforeEffect || warmInheritedHeightMismatch) {
        armExpandedLayoutFallback();
      }
      if (act.nextState.phase === "restoring_offset") {
        nearBottomRef.current = false;
        setIsNearBottom(false);
        setHasUnreadOutput(act.hasNewOutputWhileAway);
      } else if (act.nextState.phase === "restoring_bottom") {
        nearBottomRef.current = true;
        setIsNearBottom(true);
        setHasUnreadOutput(false);
      }
      pendingScrollModeRef.current = "none";
      runScrollRestoreStep();
      return;
    }
    if (suppressAutoFollowRef.current) {
      suppressAutoFollowRef.current = false;
      lastOutputSigRef.current = sig;
      return;
    }
    if (sig !== lastOutputSigRef.current) {
      lastOutputSigRef.current = sig;
      if (scrollRestoreRef.current.settledAfterUnmeasuredExpansion) {
        scrollRestoreRef.current = {
          ...scrollRestoreRef.current,
          settledAfterUnmeasuredExpansion: false,
          unmeasuredExpansionArmed: false,
        };
      }
      if (scrollRestoreRef.current.phase === "restoring_offset") {
        setHasUnreadOutput(true);
      } else if (
        nearBottomRef.current &&
        !isScrollInteractionActiveNow() &&
        !textSelectingRef.current &&
        !isTextInputScrollGuardActiveNow()
      ) {
        if (
          lastMeasuredHeightRef.current > 0 &&
          lastMeasuredHeightRef.current > lastScrolledHeightRef.current
        ) {
          pendingScrollModeRef.current = "none";
          scheduleRafScrollToEnd();
        } else {
          pendingScrollModeRef.current = "follow";
        }
      } else {
        setHasUnreadOutput(true);
      }
    }
  }, [
    detail,
    streamState.requestedMaxTurns,
    switchingChat,
    awaitingInitialUiState,
    readingKey,
    armExpandedLayoutFallback,
    scheduleRafScrollToEnd,
    runScrollRestoreStep,
    isScrollInteractionActiveNow,
    isTextInputScrollGuardActiveNow,
  ]);

  // Collapse header by default whenever the keyboard opens or composer focuses,
  // and clear manual override once keyboard closes so headerManualExpand never lingers.
  // Smooth transition is driven by `useHeaderCollapseMotion` without global LayoutAnimation.
  useEffect(() => {
    const wasActive = prevKeyboardActiveRef.current;
    prevKeyboardActiveRef.current = isKeyboardActive;
    if (!wasActive && isKeyboardActive) {
      setHeaderManualExpand(false);
    } else if (wasActive && !isKeyboardActive) {
      setHeaderManualExpand(false);
    }
  }, [isKeyboardActive]);

  // Close compact "More" menu & stages drawer when header transitions from expanded -> collapsed
  // (while still allowing the user to deliberately open ⋯ from the collapsed single-row bar).
  const prevHeaderCollapsedRef = useRef(headerCollapsed);
  useEffect(() => {
    const wasCollapsed = prevHeaderCollapsedRef.current;
    prevHeaderCollapsedRef.current = headerCollapsed;
    if (!wasCollapsed && headerCollapsed) {
      dismissOverlaysMatching(
        (entry) => entry.kind === "toolbarMore" || entry.kind === "stagesDrawer",
      );
    }
  }, [headerCollapsed, dismissOverlaysMatching]);

  const handleDismissKeyboard = useCallback(() => {
    flushPendingChatDraft();
    inputFocusedRef.current = false;
    answerInputFocusedRef.current = false;
    focusedAnswerInputRef.current = null;
    modelSearchFocusedRef.current = false;
    setInputFocused(false);
    setAnswerInputFocused(false);
    setModelSearchFocused(false);
    Keyboard.dismiss();
  }, [flushPendingChatDraft]);

  // iOS status-bar tap (`scrollsToTop` -> `onScrollToTop`) reaches y=0 without firing
  // `onScrollBeginDrag`/`onMomentumScrollBegin`; always restore full header cleanly.
  const handleScrollToTop = useCallback(() => {
    cancelQueuedRafScroll();
    cancelExpandedLayoutFallback();
    userDraggingRef.current = false;
    momentumScrollingRef.current = false;
    clearScrollGestureHandoffTimer();
    setScrollGestureActiveNow(false);
    pendingScrollModeRef.current = "none";
    pendingBottomAckRef.current = null;
    programmaticScrollRef.current = null;
    headerAnchorStateRef.current = null;
    pendingMomentumUntilMsRef.current = 0;
    restoredProgrammaticEchoRef.current = [];
    pendingInitialScrollRef.current = false;
    expandedHistoryBaselineRef.current = null;
    pendingPrependDeltaHRef.current = 0;
    suppressAutoFollowRef.current = false;
    scrollRestoreRef.current = {
      ...scrollRestoreRef.current,
      phase: "settled",
      userInteracted: true,
      awaitingExpandedLayoutFromHeight: null,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      inheritedContentHeight: null,
      settledWithInheritedHeight: false,
    };
    dismissFloatingOverlays();
    if (
      lastLayoutHeightRef.current > 0 &&
      lastMeasuredHeightRef.current > lastLayoutHeightRef.current + NEAR_BOTTOM_THRESHOLD_PX
    ) {
      nearBottomRef.current = false;
      setIsNearBottom(false);
    }
    scrollCollapsedRef.current = false;
    lastObservedScrollYRef.current = 0;
    lastScrollYRef.current = 0;
    scrollAnchorYRef.current = 0;
    scrollDirectionRef.current = null;
    headerToggleCooldownUntilRef.current = Date.now() + 350;
    setScrollCollapsed(false);
    flushDeferredAfterGesture();
    recordCurrentReadingPosition({
      immediate: true,
      force: true,
      offsetYOverride: 0,
      headerCollapsedOverride: false,
    });
  }, [
    cancelQueuedRafScroll,
    cancelExpandedLayoutFallback,
    dismissFloatingOverlays,
    clearScrollGestureHandoffTimer,
    setScrollGestureActiveNow,
    flushDeferredAfterGesture,
    recordCurrentReadingPosition,
  ]);

  const handleExpandHeaderInPlace = useCallback(() => {
    dismissAllTransientOverlays();
    setHeaderManualExpand(true);
  }, [dismissAllTransientOverlays]);

  const handleExpandHeaderToTop = useCallback(() => {
    const nowMs = Date.now();
    const activeProg =
      programmaticScrollRef.current && nowMs <= programmaticScrollRef.current.expiresAtMs
        ? programmaticScrollRef.current
        : null;
    const startY =
      activeProg?.lastFrameY ??
      lastObservedScrollYRef.current ??
      lastScrollYRef.current;
    cancelQueuedRafScroll();
    cancelExpandedLayoutFallback();
    userDraggingRef.current = false;
    momentumScrollingRef.current = false;
    clearScrollGestureHandoffTimer();
    setScrollGestureActiveNow(false);
    pendingScrollModeRef.current = "none";
    pendingBottomAckRef.current = null;
    headerAnchorStateRef.current = null;
    pendingMomentumUntilMsRef.current = 0;
    restoredProgrammaticEchoRef.current = [];
    pendingInitialScrollRef.current = false;
    expandedHistoryBaselineRef.current = null;
    pendingPrependDeltaHRef.current = 0;
    suppressAutoFollowRef.current = false;
    scrollRestoreRef.current = {
      ...scrollRestoreRef.current,
      phase: "settled",
      userInteracted: true,
      awaitingExpandedLayoutFromHeight: null,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      inheritedContentHeight: null,
      settledWithInheritedHeight: false,
    };
    dismissAllTransientOverlays();
    if (
      lastLayoutHeightRef.current > 0 &&
      lastMeasuredHeightRef.current > lastLayoutHeightRef.current + NEAR_BOTTOM_THRESHOLD_PX
    ) {
      nearBottomRef.current = false;
      setIsNearBottom(false);
    }
    const kbWasActive = isKeyboardActive;
    if (kbWasActive) {
      handleDismissKeyboard();
    }
    scrollCollapsedRef.current = false;
    if (startY > HEADER_TOP_EXPAND_THRESHOLD_PX) {
      programmaticScrollRef.current = {
        target: "top",
        startedAtMs: nowMs,
        expiresAtMs: nowMs + PROGRAMMATIC_SCROLL_TIMEOUT_MS,
        lastFrameY: startY,
        observedFrame: false,
      };
    } else {
      programmaticScrollRef.current = null;
      lastObservedScrollYRef.current = 0;
    }
    lastScrollYRef.current = 0;
    scrollAnchorYRef.current = 0;
    scrollDirectionRef.current = null;
    headerToggleCooldownUntilRef.current = nowMs + 450;
    setScrollCollapsed(false);
    setHeaderManualExpand(kbWasActive || attentionPromptActive);
    flushDeferredAfterGesture();
    scrollRef.current?.scrollTo?.({ y: 0, animated: true });
    recordCurrentReadingPosition({
      immediate: true,
      force: true,
      offsetYOverride: 0,
      headerCollapsedOverride: false,
    });
  }, [
    cancelQueuedRafScroll,
    cancelExpandedLayoutFallback,
    clearScrollGestureHandoffTimer,
    setScrollGestureActiveNow,
    dismissAllTransientOverlays,
    isKeyboardActive,
    attentionPromptActive,
    handleDismissKeyboard,
    flushDeferredAfterGesture,
    recordCurrentReadingPosition,
  ]);

  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      lastScrollEventAtMsRef.current = Date.now();
      const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
      const prevContentHeight = lastMeasuredHeightRef.current;
      const prevLayoutHeight = lastLayoutHeightRef.current;
      if (layoutMeasurement?.height > 0) {
        lastLayoutHeightRef.current = layoutMeasurement.height;
      }
      if (contentSize?.height > 0) {
        lastMeasuredHeightRef.current = contentSize.height;
        const curSt = scrollRestoreRef.current;
        if (
          curSt.settledWithInheritedHeight &&
          !curSt.userInteracted &&
          !switchingChatRef.current &&
          streamStateRef.current.detail &&
          curSt.targetOffsetY !== null &&
          Math.abs(contentSize.height - curSt.lastDispatchedContentHeight) > 1
        ) {
          pendingPrependDeltaHRef.current = Math.max(
            0,
            contentSize.height - curSt.lastDispatchedContentHeight,
          );
          scrollRestoreRef.current = {
            ...curSt,
            phase: "restoring_offset",
            restored: false,
            inheritedContentHeight: null,
            settledWithInheritedHeight: false,
          };
          runScrollRestoreStep();
          return;
        }
        if (
          curSt.settledAfterUnmeasuredExpansion &&
          !curSt.userInteracted &&
          !isScrollInteractionActiveNow() &&
          !switchingChatRef.current &&
          streamStateRef.current.detail &&
          curSt.targetOffsetY !== null &&
          contentSize.height > curSt.lastDispatchedContentHeight + 1
        ) {
          pendingPrependDeltaHRef.current = Math.max(
            0,
            contentSize.height - curSt.lastDispatchedContentHeight,
          );
          scrollRestoreRef.current = {
            ...curSt,
            phase: "restoring_offset",
            restored: false,
            unmeasuredExpansionArmed: false,
            settledAfterUnmeasuredExpansion: false,
            inheritedContentHeight: null,
            settledWithInheritedHeight: false,
          };
          runScrollRestoreStep();
          return;
        }
        if (
          curSt.inheritedContentHeight !== null &&
          !switchingChatRef.current &&
          streamStateRef.current.detail &&
          Math.abs(contentSize.height - curSt.inheritedContentHeight) > 1
        ) {
          scrollRestoreRef.current = {
            ...curSt,
            inheritedContentHeight: null,
            settledWithInheritedHeight: false,
          };
        }
      }
      const safeY = Math.max(0, contentOffset.y);
      const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
      const near = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
      const st = scrollRestoreRef.current;
      const isUserDriven = isScrollInteractionActiveNow();
      const nowMs = Date.now();
      if (isUserDriven) {
        lastScrollEventAtMsRef.current = nowMs;
      }
      const hasActiveProgrammaticScroll = Boolean(
        programmaticScrollRef.current &&
          nowMs <= programmaticScrollRef.current.expiresAtMs,
      );

      if (
        isIgnorableNativePassiveScrollReset({
          platform: Platform.OS,
          phase: st.phase,
          isUserDriven,
          contentOffsetY: safeY,
          lastObservedScrollY: lastObservedScrollYRef.current,
          topThresholdPx: HEADER_TOP_EXPAND_THRESHOLD_PX,
          hasActiveProgrammaticScroll,
        })
      ) {
        return;
      }

      // Guard 1b: Consume FIFO native echoes of our own programmatic restore scrollTo calls
      // (and ignore queued maintainVisibleContentPosition prepend shifts arriving before them)
      // so multi-step restore echoes never mark userInteracted or overwrite saved reading positions.
      const echoMatch = matchPendingRestoreEcho(restoredProgrammaticEchoRef.current, {
        contentOffsetY: contentOffset.y,
        isUserDriven,
        nowMs,
      });
      restoredProgrammaticEchoRef.current = echoMatch.nextQueue;
      if (echoMatch.kind === "matched_echo") {
        if (echoMatch.isFinal) {
          lastObservedScrollYRef.current = safeY;
          lastScrollYRef.current = safeY;
        }
        return;
      }
      if (echoMatch.kind === "matched_prepend_shift") {
        return;
      }
      const anchorEcho = matchHeaderScrollAnchorEcho(headerAnchorStateRef.current, {
        y: safeY,
        isUserDriven,
        nowMs,
      });
      headerAnchorStateRef.current = anchorEcho.nextState;
      if (anchorEcho.kind === "matched_echo") {
        return;
      }
      if (anchorEcho.kind === "user_override") {
        const activeTid = getActiveHeaderTransitionIdRef.current();
        if (activeTid > 0) {
          cancelledAnchorTransitionIdRef.current = activeTid;
        }
      }

      // Non-user scroll classification: handles cold-start awaiting_detail, restoring_offset,
      // intermediate animated programmatic frames (Jump-to-Latest / Return-to-Top),
      // progressive async layout & mount echoes during restoring_bottom, and >80px streaming /
      // collapsible content growth while following bottom — while still letting genuine
      // non-drag scrolls (e.g. desktop web mouse wheel or direction reversal) take control.
      if (!isUserDriven) {
        const disposition = classifyNonUserScrollEvent({
          phase: st.phase,
          restored: st.restored,
          wasNearBottom: nearBottomRef.current,
          nearNow: near,
          contentOffsetY: contentOffset.y,
          contentHeight: contentSize.height,
          layoutHeight: layoutMeasurement.height,
          prevContentHeight,
          prevLayoutHeight,
          lastDispatchedContentHeight: st.lastDispatchedContentHeight,
          lastDispatchedLayoutHeight: st.lastDispatchedLayoutHeight,
          lastScrolledHeight: lastScrolledHeightRef.current,
          lastObservedScrollY: lastObservedScrollYRef.current,
          hasPendingFollow:
            pendingScrollModeRef.current === "follow" || rAFScrollHandleRef.current !== null,
          pendingBottomAck: pendingBottomAckRef.current,
          programmaticScroll: programmaticScrollRef.current,
          nowMs,
          nearBottomThresholdPx: NEAR_BOTTOM_THRESHOLD_PX,
          topThresholdPx: HEADER_TOP_EXPAND_THRESHOLD_PX,
        });

        if (disposition.kind === "ignore_awaiting_detail") {
          return;
        }
        if (disposition.kind === "ignore_restoring_offset") {
          lastObservedScrollYRef.current = safeY;
          lastScrollYRef.current = safeY;
          if (st.pendingUnmeasuredExpansionMinHeight !== null && contentSize.height > 0) {
            if (contentSize.height < st.pendingUnmeasuredExpansionMinHeight) {
              scrollRestoreRef.current = {
                ...st,
                pendingUnmeasuredExpansionMinHeight: null,
                awaitingExpandedLayoutFromHeight: contentSize.height,
                inheritedContentHeight: null,
                settledWithInheritedHeight: false,
              };
              armExpandedLayoutFallback();
            } else {
              scrollRestoreRef.current = {
                ...st,
                pendingUnmeasuredExpansionMinHeight: null,
                inheritedContentHeight: null,
                settledWithInheritedHeight: false,
              };
              runScrollRestoreStep();
            }
            return;
          }
          if (
            st.awaitingExpandedLayoutFromHeight !== null &&
            contentSize.height > 0 &&
            Math.abs(contentSize.height - st.awaitingExpandedLayoutFromHeight) > 1
          ) {
            cancelExpandedLayoutFallback();
            pendingPrependDeltaHRef.current = Math.max(
              0,
              contentSize.height - st.awaitingExpandedLayoutFromHeight,
            );
            scrollRestoreRef.current = {
              ...st,
              awaitingExpandedLayoutFromHeight: null,
              pendingUnmeasuredExpansionMinHeight: null,
              unmeasuredExpansionArmed: false,
              settledAfterUnmeasuredExpansion: false,
              inheritedContentHeight: null,
              settledWithInheritedHeight: false,
            };
            runScrollRestoreStep();
          } else if (
            st.awaitingExpandedLayoutFromHeight === null &&
            contentSize.height > 0 &&
            Math.abs(contentSize.height - prevContentHeight) > 1
          ) {
            runScrollRestoreStep();
          }
          return;
        }
        if (disposition.kind === "programmatic_animation") {
          const activeProg = programmaticScrollRef.current;
          if (disposition.completed) {
            programmaticScrollRef.current = null;
            lastObservedScrollYRef.current = safeY;
            lastScrollYRef.current = safeY;
            scrollAnchorYRef.current = safeY;
            scrollDirectionRef.current = null;
            if (disposition.target === "bottom") {
              pendingBottomAckRef.current = null;
              nearBottomRef.current = true;
              setIsNearBottom(true);
              setHasUnreadOutput(false);
              const needsFollowScroll =
                disposition.shouldScheduleFollow &&
                contentSize.height > lastScrolledHeightRef.current &&
                !textSelectingRef.current;
              if (needsFollowScroll) {
                pendingScrollModeRef.current = "none";
                scheduleRafScrollToEnd();
              } else if (
                distanceFromBottom <= 2 &&
                contentSize.height > lastScrolledHeightRef.current
              ) {
                lastScrolledHeightRef.current = contentSize.height;
              }
              recordCurrentReadingPosition({
                offsetYOverride: needsFollowScroll ? undefined : safeY,
              });
            } else {
              scrollCollapsedRef.current = false;
              setScrollCollapsed(false);
              const isShort =
                layoutMeasurement.height > 0 &&
                contentSize.height <= layoutMeasurement.height + HEADER_SHORT_CONTENT_MARGIN_PX;
              nearBottomRef.current = isShort;
              setIsNearBottom(isShort);
            }
          } else if (activeProg) {
            programmaticScrollRef.current = {
              ...activeProg,
              lastFrameY: disposition.nextLastFrameY,
              observedFrame: true,
            };
            lastObservedScrollYRef.current = safeY;
            if (
              disposition.target === "bottom" &&
              disposition.shouldScheduleFollow &&
              contentSize.height > lastScrolledHeightRef.current &&
              !textSelectingRef.current
            ) {
              pendingScrollModeRef.current = "none";
              scheduleRafScrollToEnd();
            }
          }
          return;
        }
        if (programmaticScrollRef.current) {
          const prevProg = programmaticScrollRef.current;
          programmaticScrollRef.current = null;
          if (nowMs <= prevProg.expiresAtMs) {
            lastScrollYRef.current = prevProg.lastFrameY;
            scrollAnchorYRef.current = prevProg.lastFrameY;
          }
        }
        if (disposition.kind === "continue_restoring_bottom") {
          if (disposition.recordObservedY) {
            lastObservedScrollYRef.current = safeY;
            lastScrollYRef.current = safeY;
          }
          if (disposition.shouldStepRestore) {
            runScrollRestoreStep();
          }
          return;
        }
        if (disposition.kind === "preserve_bottom_follow") {
          lastObservedScrollYRef.current = safeY;
          lastScrollYRef.current = safeY;
          const shrankFromPrev =
            prevLayoutHeight > 0 &&
            layoutMeasurement.height > 0 &&
            layoutMeasurement.height < prevLayoutHeight - 1;
          if (shrankFromPrev) {
            pendingBottomAckRef.current = mergePendingBottomAck(
              pendingBottomAckRef.current,
              {
                prevObservedY: safeY,
                prevBottomY: Math.max(0, contentSize.height - prevLayoutHeight),
                prevLayoutHeight,
                expiresAtMs: nowMs + 900,
              },
              nowMs,
            );
          }
          if (
            disposition.shouldScheduleFollow &&
            !textSelectingRef.current &&
            (shrankFromPrev ||
              (pendingScrollModeRef.current === "follow" &&
                contentSize.height > lastScrolledHeightRef.current) ||
              (pendingBottomAckRef.current !== null &&
                nowMs <= pendingBottomAckRef.current.expiresAtMs &&
                typeof pendingBottomAckRef.current.prevLayoutHeight === "number" &&
                layoutMeasurement.height > 0 &&
                layoutMeasurement.height < pendingBottomAckRef.current.prevLayoutHeight - 1))
          ) {
            pendingScrollModeRef.current = "follow";
            scheduleRafScrollToEnd();
          }
          return;
        }
      }

      restoredProgrammaticEchoRef.current = [];
      lastObservedScrollYRef.current = safeY;
      const shrankOnPassiveScroll =
        !isUserDriven &&
        prevLayoutHeight > 0 &&
        layoutMeasurement.height > 0 &&
        layoutMeasurement.height < prevLayoutHeight - 1;
      if (shrankOnPassiveScroll && near && nearBottomRef.current && distanceFromBottom > 2) {
        // Multi-frame `<20px` iOS shrink arriving via onScroll before onLayout: capture the
        // pre-shrink high-water layoutHeight while still within NEAR_BOTTOM_THRESHOLD_PX so
        // later frames never forget the original layout height.
        pendingBottomAckRef.current = mergePendingBottomAck(
          pendingBottomAckRef.current,
          {
            prevObservedY: safeY,
            prevBottomY: Math.max(0, contentSize.height - prevLayoutHeight),
            prevLayoutHeight,
            expiresAtMs: nowMs + 900,
          },
          nowMs,
        );
        if (!textSelectingRef.current) {
          pendingScrollModeRef.current = "follow";
          scheduleRafScrollToEnd();
        }
      }
      const hasActiveShrinkAck =
        pendingBottomAckRef.current !== null &&
        nowMs <= pendingBottomAckRef.current.expiresAtMs &&
        typeof pendingBottomAckRef.current.prevLayoutHeight === "number" &&
        layoutMeasurement.height > 0 &&
        layoutMeasurement.height < pendingBottomAckRef.current.prevLayoutHeight - 1;
      if (
        isUserDriven ||
        (near && !shrankOnPassiveScroll && (!hasActiveShrinkAck || distanceFromBottom <= 2))
      ) {
        pendingBottomAckRef.current = null;
      }

      // Any scroll away from bottom after initial restore (touch drag, momentum, or web wheel)
      // marks deliberate history reading and settles restoration.
      if (!near || isUserDriven) {
        cancelExpandedLayoutFallback();
        if (st.phase !== "settled" || !st.userInteracted) {
          scrollRestoreRef.current = {
            ...st,
            phase: "settled",
            userInteracted: true,
            awaitingExpandedLayoutFromHeight: null,
            pendingUnmeasuredExpansionMinHeight: null,
            unmeasuredExpansionArmed: false,
            settledAfterUnmeasuredExpansion: false,
            inheritedContentHeight: null,
            settledWithInheritedHeight: false,
          };
        }
      }

      nearBottomRef.current = near;
      setIsNearBottom((prev) => (prev === near ? prev : near));
      if (near) {
        setHasUnreadOutput(false);
      } else {
        // Once the user scrolls away from bottom, immediately cancel any pending
        // follow scroll so an in-flight rAF can never snap them back down.
        cancelQueuedRafScroll();
        if (pendingScrollModeRef.current === "follow") {
          pendingScrollModeRef.current = "none";
        }
      }

      const decision = computeHeaderScrollTransition({
        contentOffsetY: contentOffset.y,
        contentHeight: contentSize.height,
        layoutHeight: layoutMeasurement.height,
        prevY: lastScrollYRef.current,
        anchorY: scrollAnchorYRef.current,
        direction: scrollDirectionRef.current,
        currentlyCollapsed: scrollCollapsedRef.current,
        userDragging: userDraggingRef.current,
        momentumScrolling: momentumScrollingRef.current,
        nowMs,
        cooldownUntilMs: headerToggleCooldownUntilRef.current,
        collapsedExtraViewportPx: headerDeltaPxRef.current,
      });
      lastScrollYRef.current = decision.nextY;
      scrollAnchorYRef.current = decision.nextAnchorY;
      scrollDirectionRef.current = decision.nextDirection;
      headerToggleCooldownUntilRef.current = decision.nextCooldownUntilMs;

      if (decision.changed) {
        // Do NOT call global LayoutAnimation.configureNext during active scroll drag:
        // animating the ScrollView frame mid-scroll produces visible jumping on iOS.
        setSnapHeaderMotion(true);
        scrollCollapsedRef.current = decision.nextCollapsed;
        setScrollCollapsed(decision.nextCollapsed);
        if (decision.nextCollapsed) {
          setHeaderManualExpand(false);
        }
      }

      recordCurrentReadingPosition({
        offsetYOverride: safeY,
        headerCollapsedOverride: decision.nextCollapsed,
      });
    },
    [
      armExpandedLayoutFallback,
      cancelExpandedLayoutFallback,
      cancelQueuedRafScroll,
      isScrollInteractionActiveNow,
      runScrollRestoreStep,
      scheduleRafScrollToEnd,
      recordCurrentReadingPosition,
    ],
  );

  const handleScrollBeginDrag = useCallback(() => {
    const nowMs = Date.now();
    lastScrollEventAtMsRef.current = nowMs;
    clearScrollGestureHandoffTimer();
    setScrollGestureActiveNow(true);
    const rawProg = programmaticScrollRef.current;
    const activeProg = rawProg && nowMs <= rawProg.expiresAtMs ? rawProg : null;
    programmaticScrollRef.current = null;
    headerAnchorStateRef.current = null;
    pendingMomentumUntilMsRef.current = 0;
    const activeHeaderTid = getActiveHeaderTransitionIdRef.current();
    if (activeHeaderTid > 0) {
      cancelledAnchorTransitionIdRef.current = activeHeaderTid;
    }
    userDraggingRef.current = true;
    cancelExpandedLayoutFallback();
    pendingBottomAckRef.current = null;
    restoredProgrammaticEchoRef.current = [];
    pendingInitialScrollRef.current = false;
    expandedHistoryBaselineRef.current = null;
    pendingPrependDeltaHRef.current = 0;
    scrollRestoreRef.current = {
      ...scrollRestoreRef.current,
      phase: "settled",
      userInteracted: true,
      awaitingExpandedLayoutFromHeight: null,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      inheritedContentHeight: null,
      settledWithInheritedHeight: false,
    };
    cancelQueuedRafScroll();
    pendingScrollModeRef.current = "none";
    scrollDirectionRef.current = null;
    if (activeProg) {
      lastObservedScrollYRef.current = activeProg.lastFrameY;
      lastScrollYRef.current = activeProg.lastFrameY;
      scrollAnchorYRef.current = activeProg.lastFrameY;
      if (lastLayoutHeightRef.current > 0 && lastMeasuredHeightRef.current > 0) {
        const nearAtInterrupt =
          lastMeasuredHeightRef.current - (activeProg.lastFrameY + lastLayoutHeightRef.current) <=
          NEAR_BOTTOM_THRESHOLD_PX;
        nearBottomRef.current = nearAtInterrupt;
        setIsNearBottom(nearAtInterrupt);
      } else {
        nearBottomRef.current = false;
        setIsNearBottom(false);
      }
      recordCurrentReadingPosition({
        immediate: true,
        force: true,
        offsetYOverride: activeProg.lastFrameY,
      });
    } else {
      scrollAnchorYRef.current = lastScrollYRef.current;
    }
    dismissAllTransientOverlays();
  }, [
    clearScrollGestureHandoffTimer,
    setScrollGestureActiveNow,
    cancelExpandedLayoutFallback,
    cancelQueuedRafScroll,
    dismissAllTransientOverlays,
    recordCurrentReadingPosition,
  ]);

  const handleScrollEndDrag = useCallback(
    (e?: NativeSyntheticEvent<NativeScrollEvent>) => {
      lastScrollEventAtMsRef.current = Date.now();
      userDraggingRef.current = false;
      const velY = e?.nativeEvent?.velocity?.y;
      if (typeof velY === "number" && Number.isFinite(velY) && Math.abs(velY) > 0.05) {
        clearScrollGestureHandoffTimer();
        pendingMomentumUntilMsRef.current = Date.now() + MOMENTUM_HANDOFF_GRACE_MS;
        scrollGestureHandoffTimerRef.current = setTimeout(() => {
          scrollGestureHandoffTimerRef.current = null;
          if (userDraggingRef.current || momentumScrollingRef.current) return;
          pendingMomentumUntilMsRef.current = 0;
          setScrollGestureActiveNow(false);
          flushDeferredAfterGesture();
        }, MOMENTUM_HANDOFF_GRACE_MS + 20);
        headerAnchorStateRef.current = null;
        const activeHeaderTid = getActiveHeaderTransitionIdRef.current();
        if (activeHeaderTid > 0) {
          cancelledAnchorTransitionIdRef.current = activeHeaderTid;
        }
        return;
      }
      pendingMomentumUntilMsRef.current = 0;
      clearScrollGestureHandoffTimer();
      setScrollGestureActiveNow(false);
      flushDeferredAfterGesture();
    },
    [
      clearScrollGestureHandoffTimer,
      flushDeferredAfterGesture,
      setScrollGestureActiveNow,
    ],
  );

  const handleMomentumScrollBegin = useCallback(() => {
    const nowMs = Date.now();
    lastScrollEventAtMsRef.current = nowMs;
    clearScrollGestureHandoffTimer();
    setScrollGestureActiveNow(true);
    const rawProg = programmaticScrollRef.current;
    const activeProg = rawProg && nowMs <= rawProg.expiresAtMs ? rawProg : null;
    programmaticScrollRef.current = null;
    headerAnchorStateRef.current = null;
    pendingMomentumUntilMsRef.current = 0;
    const activeHeaderTid = getActiveHeaderTransitionIdRef.current();
    if (activeHeaderTid > 0) {
      cancelledAnchorTransitionIdRef.current = activeHeaderTid;
    }
    momentumScrollingRef.current = true;
    cancelExpandedLayoutFallback();
    pendingBottomAckRef.current = null;
    restoredProgrammaticEchoRef.current = [];
    pendingInitialScrollRef.current = false;
    expandedHistoryBaselineRef.current = null;
    pendingPrependDeltaHRef.current = 0;
    scrollRestoreRef.current = {
      ...scrollRestoreRef.current,
      phase: "settled",
      userInteracted: true,
      awaitingExpandedLayoutFromHeight: null,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      inheritedContentHeight: null,
      settledWithInheritedHeight: false,
    };
    if (activeProg) {
      lastObservedScrollYRef.current = activeProg.lastFrameY;
      lastScrollYRef.current = activeProg.lastFrameY;
      scrollAnchorYRef.current = activeProg.lastFrameY;
      if (lastLayoutHeightRef.current > 0 && lastMeasuredHeightRef.current > 0) {
        const nearAtInterrupt =
          lastMeasuredHeightRef.current - (activeProg.lastFrameY + lastLayoutHeightRef.current) <=
          NEAR_BOTTOM_THRESHOLD_PX;
        nearBottomRef.current = nearAtInterrupt;
        setIsNearBottom(nearAtInterrupt);
      } else {
        nearBottomRef.current = false;
        setIsNearBottom(false);
      }
      recordCurrentReadingPosition({
        immediate: true,
        force: true,
        offsetYOverride: activeProg.lastFrameY,
      });
    }
    cancelQueuedRafScroll();
    pendingScrollModeRef.current = "none";
  }, [
    cancelExpandedLayoutFallback,
    cancelQueuedRafScroll,
    clearScrollGestureHandoffTimer,
    recordCurrentReadingPosition,
    setScrollGestureActiveNow,
  ]);

  const handleMomentumScrollEnd = useCallback(() => {
    lastScrollEventAtMsRef.current = Date.now();
    clearAcceptedMutationFlushTimer();
    clearScrollGestureHandoffTimer();
    momentumScrollingRef.current = false;
    pendingMomentumUntilMsRef.current = 0;
    setScrollGestureActiveNow(false);
    flushDeferredAfterGesture();
  }, [
    clearAcceptedMutationFlushTimer,
    clearScrollGestureHandoffTimer,
    flushDeferredAfterGesture,
    setScrollGestureActiveNow,
  ]);

  const ensureShortContentExpanded = useCallback(() => {
    const effectiveExpandedLayoutH = scrollCollapsedRef.current
      ? Math.max(1, lastLayoutHeightRef.current - headerDeltaPxRef.current)
      : lastLayoutHeightRef.current;
    if (
      lastLayoutHeightRef.current > 0 &&
      lastMeasuredHeightRef.current > 0 &&
      lastMeasuredHeightRef.current <= effectiveExpandedLayoutH + HEADER_SHORT_CONTENT_MARGIN_PX &&
      scrollCollapsedRef.current
    ) {
      setSnapHeaderMotion(true);
      scrollCollapsedRef.current = false;
      setScrollCollapsed(false);
    }
  }, []);

  const scheduleAnswerReveal = useCallback((delayMs = 80) => {
    if (Platform.OS === "web") return;
    if (answerRevealTimerRef.current) clearTimeout(answerRevealTimerRef.current);
    const settleAttempt = (attempt: number) => {
      answerRevealTimerRef.current = null;
      const input = focusedAnswerInputRef.current;
      const scroll = scrollRef.current;
      const nativeViewport = scroll?.getNativeScrollRef?.();
      const directViewport = scroll as unknown as {
        measureInWindow?: (
          callback: (x: number, y: number, width: number, height: number) => void,
        ) => void;
      } | null;
      const viewport =
        directViewport &&
        typeof directViewport.measureInWindow === "function"
          ? directViewport
          : nativeViewport;
      const retry = () => {
        if (
          attempt >= 3 ||
          !answerInputFocusedRef.current ||
          textSelectingRef.current ||
          isScrollInteractionActiveNow()
        ) {
          return;
        }
        answerRevealTimerRef.current = setTimeout(() => {
          settleAttempt(attempt + 1);
        }, 120);
      };
      if (!input?.measureInWindow || !scroll || !viewport?.measureInWindow || !answerInputFocusedRef.current ||
          textSelectingRef.current || isScrollInteractionActiveNow()) return;
      viewport.measureInWindow((_x, viewportTop, _width, viewportHeight) => {
        input.measureInWindow?.((_ix, inputTop, _iw, inputHeight) => {
          if (focusedAnswerInputRef.current !== input || !answerInputFocusedRef.current ||
              textSelectingRef.current || isScrollInteractionActiveNow() ||
              viewportHeight <= 0 || inputHeight <= 0) return;
          const margin = 12;
          const actionReserve = Math.min(76, Math.max(48, viewportHeight * 0.2));
          const availableHeight = Math.max(0, viewportHeight - margin * 2);
          const visibleTop = viewportTop + margin;
          const visibleBottom = viewportTop + viewportHeight - margin;
          const desiredInputBottom = Math.max(
            visibleTop,
            visibleBottom - actionReserve,
          );
          const inputBottom = inputTop + inputHeight;
          const delta = inputHeight > availableHeight
            ? inputBottom - visibleBottom
            : inputTop < visibleTop
              ? inputTop - visibleTop
              : Math.abs(inputBottom - desiredInputBottom) > 1
                ? inputBottom - desiredInputBottom
                : 0;
          if (Math.abs(delta) < 1) {
            retry();
            return;
          }
          const maxY = lastMeasuredHeightRef.current > 0
            ? Math.max(0, lastMeasuredHeightRef.current - viewportHeight)
            : Number.POSITIVE_INFINITY;
          const targetY = Math.min(maxY, Math.max(0, lastScrollYRef.current + delta));
          if (Math.abs(targetY - lastScrollYRef.current) < 1) {
            retry();
            return;
          }
          const nowMs = Date.now();
          restoredProgrammaticEchoRef.current = enqueuePendingRestoreEcho(
            restoredProgrammaticEchoRef.current,
            {
              expectedY: targetY,
              preDispatchY: lastObservedScrollYRef.current,
              prependDeltaH: 0,
              expiresAtMs: nowMs + 300,
            },
            nowMs,
          );
          pendingScrollModeRef.current = "none";
          pendingBottomAckRef.current = null;
          lastObservedScrollYRef.current = targetY;
          lastScrollYRef.current = targetY;
          scrollAnchorYRef.current = targetY;
          scrollDirectionRef.current = null;
          headerToggleCooldownUntilRef.current = nowMs + 250;
          scroll.scrollTo({ y: targetY, animated: false });
          retry();
        });
      });
    };
    answerRevealTimerRef.current = setTimeout(() => settleAttempt(0), delayMs);
  }, [isScrollInteractionActiveNow]);

  const handleAnswerInputFocus = useCallback((input: ImeSafeTextInputHandle | null) => {
    answerInputFocusedRef.current = true;
    focusedAnswerInputRef.current = input;
    setAnswerInputFocused(true);
    cancelQueuedRafScroll();
    pendingScrollModeRef.current = "none";
    dismissFloatingOverlays();
    onInputFocus();
    scheduleAnswerReveal();
  }, [cancelQueuedRafScroll, dismissFloatingOverlays, onInputFocus, scheduleAnswerReveal]);

  const handleAnswerInputBlur = useCallback((input: ImeSafeTextInputHandle | null) => {
    if (input && focusedAnswerInputRef.current && input !== focusedAnswerInputRef.current) return;
    answerInputFocusedRef.current = false;
    focusedAnswerInputRef.current = null;
    if (answerRevealTimerRef.current) {
      clearTimeout(answerRevealTimerRef.current);
      answerRevealTimerRef.current = null;
    }
    setAnswerInputFocused(false);
  }, []);

  const handleAnswerInputLayoutChange = useCallback((input: ImeSafeTextInputHandle | null) => {
    if (input && input === focusedAnswerInputRef.current) scheduleAnswerReveal();
  }, [scheduleAnswerReveal]);

  useEffect(() => {
    if (answerInputFocused && isKeyboardActive) scheduleAnswerReveal();
  }, [answerInputFocused, isKeyboardActive, scheduleAnswerReveal]);

  useEffect(() => () => {
    if (answerRevealTimerRef.current) clearTimeout(answerRevealTimerRef.current);
  }, []);

  const handleScrollLayout = useCallback(
    (e: { nativeEvent?: { layout?: { height?: number } } }) => {
      const h = e?.nativeEvent?.layout?.height;
      if (typeof h === "number" && Number.isFinite(h) && h > 0) {
        const prevLayoutH = lastLayoutHeightRef.current;
        const shouldFollowShrink =
          (scrollRestoreRef.current.phase === "settled" ||
            (scrollRestoreRef.current.phase === "restoring_bottom" &&
              scrollRestoreRef.current.restored)) &&
          nearBottomRef.current &&
          !answerInputFocusedRef.current &&
          prevLayoutH > 0 &&
          h < prevLayoutH - 1 &&
          !isScrollInteractionActiveNow() &&
          !textSelectingRef.current &&
          lastMeasuredHeightRef.current > h + HEADER_SHORT_CONTENT_MARGIN_PX;
        lastLayoutHeightRef.current = h;
        ensureShortContentExpanded();
        if (shouldFollowShrink) {
          // Arm / merge BEFORE `runScrollRestoreStep` so even a synchronous native `scrollToEnd`
          // echo or multi-frame iOS keyboard shrink (`600 -> 450 -> 320` / `<20px` per-frame steps)
          // preserves the original high-water `prevLayoutHeight`.
          const nowMs = Date.now();
          pendingBottomAckRef.current = mergePendingBottomAck(
            pendingBottomAckRef.current,
            {
              prevObservedY: lastObservedScrollYRef.current ?? lastScrollYRef.current,
              prevBottomY: Math.max(0, lastMeasuredHeightRef.current - prevLayoutH),
              prevLayoutHeight: prevLayoutH,
              expiresAtMs: nowMs + 900,
            },
            nowMs,
          );
        }
        runScrollRestoreStep();
        if (shouldFollowShrink) {
          pendingScrollModeRef.current = "follow";
          scheduleRafScrollToEnd();
        }
        if (answerInputFocusedRef.current) scheduleAnswerReveal();
      }
    },
    [
      ensureShortContentExpanded,
      isScrollInteractionActiveNow,
      runScrollRestoreStep,
      scheduleAnswerReveal,
      scheduleRafScrollToEnd,
    ],
  );

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      if (height <= 0) return;
      const prevHeight = lastMeasuredHeightRef.current;
      lastMeasuredHeightRef.current = height;
      if (answerInputFocusedRef.current) scheduleAnswerReveal();
      ensureShortContentExpanded();
      const baseline = expandedHistoryBaselineRef.current;
      const curDetailForBaseline = streamStateRef.current.detail;
      if (
        pendingInitialScrollRef.current &&
        baseline &&
        curDetailForBaseline &&
        !switchingChatRef.current &&
        curDetailForBaseline.turns.length === baseline.prevTurnCount
      ) {
        expandedHistoryBaselineRef.current = {
          ...baseline,
          prevMeasuredHeight: height,
        };
      }
      const st = scrollRestoreRef.current;
      if (st.pendingUnmeasuredExpansionMinHeight !== null) {
        if (height < st.pendingUnmeasuredExpansionMinHeight) {
          scrollRestoreRef.current = {
            ...st,
            pendingUnmeasuredExpansionMinHeight: null,
            awaitingExpandedLayoutFromHeight: height,
            inheritedContentHeight: null,
            settledWithInheritedHeight: false,
          };
          armExpandedLayoutFallback();
          return;
        }
        scrollRestoreRef.current = {
          ...st,
          pendingUnmeasuredExpansionMinHeight: null,
          inheritedContentHeight: null,
          settledWithInheritedHeight: false,
        };
        runScrollRestoreStep();
        return;
      }
      if (st.awaitingExpandedLayoutFromHeight !== null) {
        if (Math.abs(height - st.awaitingExpandedLayoutFromHeight) <= 1) {
          return;
        }
        cancelExpandedLayoutFallback();
        pendingPrependDeltaHRef.current = Math.max(
          0,
          height - st.awaitingExpandedLayoutFromHeight,
        );
        scrollRestoreRef.current = {
          ...st,
          awaitingExpandedLayoutFromHeight: null,
          pendingUnmeasuredExpansionMinHeight: null,
          unmeasuredExpansionArmed: false,
          settledAfterUnmeasuredExpansion: false,
          inheritedContentHeight: null,
          settledWithInheritedHeight: false,
        };
        runScrollRestoreStep();
        return;
      }
      if (
        st.settledWithInheritedHeight &&
        !st.userInteracted &&
        st.targetOffsetY !== null &&
        Math.abs(height - st.lastDispatchedContentHeight) > 1
      ) {
        pendingPrependDeltaHRef.current = Math.max(
          0,
          height - st.lastDispatchedContentHeight,
        );
        scrollRestoreRef.current = {
          ...st,
          phase: "restoring_offset",
          restored: false,
          inheritedContentHeight: null,
          settledWithInheritedHeight: false,
        };
        runScrollRestoreStep();
        return;
      }
      if (
        st.settledAfterUnmeasuredExpansion &&
        !st.userInteracted &&
        st.targetOffsetY !== null &&
        height > st.lastDispatchedContentHeight + 1
      ) {
        pendingPrependDeltaHRef.current = Math.max(
          0,
          height - st.lastDispatchedContentHeight,
        );
        scrollRestoreRef.current = {
          ...st,
          phase: "restoring_offset",
          restored: false,
          unmeasuredExpansionArmed: false,
          settledAfterUnmeasuredExpansion: false,
          inheritedContentHeight: null,
          settledWithInheritedHeight: false,
        };
        runScrollRestoreStep();
        return;
      }
      if (
        st.inheritedContentHeight !== null &&
        !switchingChatRef.current &&
        streamStateRef.current.detail
      ) {
        scrollRestoreRef.current = {
          ...st,
          inheritedContentHeight: null,
          settledWithInheritedHeight: false,
        };
      }
      const phase = scrollRestoreRef.current.phase;
      if (phase === "restoring_bottom" || phase === "restoring_offset") {
        runScrollRestoreStep();
        return;
      }
      const mode = pendingScrollModeRef.current;
      const activeBottomAnim =
        programmaticScrollRef.current !== null &&
        programmaticScrollRef.current.target === "bottom" &&
        Date.now() <= programmaticScrollRef.current.expiresAtMs;
      if (mode === "follow" || activeBottomAnim) {
        if (mode === "follow") {
          pendingScrollModeRef.current = "none";
        }
        if (
          nearBottomRef.current &&
          !isScrollInteractionActiveNow() &&
          !textSelectingRef.current &&
          !isTextInputScrollGuardActiveNow() &&
          (height > prevHeight || height > lastScrolledHeightRef.current)
        ) {
          scheduleRafScrollToEnd();
        }
      }
    },
    [
      armExpandedLayoutFallback,
      cancelExpandedLayoutFallback,
      isScrollInteractionActiveNow,
      scheduleAnswerReveal,
      scheduleRafScrollToEnd,
      ensureShortContentExpanded,
      runScrollRestoreStep,
      isTextInputScrollGuardActiveNow,
    ],
  );

  const handleJumpToLatest = useCallback(() => {
    const nowMs = Date.now();
    const activeProg =
      programmaticScrollRef.current && nowMs <= programmaticScrollRef.current.expiresAtMs
        ? programmaticScrollRef.current
        : null;
    const startY =
      activeProg?.lastFrameY ??
      lastObservedScrollYRef.current ??
      lastScrollYRef.current;
    cancelQueuedRafScroll();
    cancelExpandedLayoutFallback();
    userDraggingRef.current = false;
    momentumScrollingRef.current = false;
    clearScrollGestureHandoffTimer();
    setScrollGestureActiveNow(false);
    suppressAutoFollowRef.current = false;
    pendingBottomAckRef.current = null;
    headerAnchorStateRef.current = null;
    pendingMomentumUntilMsRef.current = 0;
    restoredProgrammaticEchoRef.current = [];
    pendingInitialScrollRef.current = false;
    expandedHistoryBaselineRef.current = null;
    pendingPrependDeltaHRef.current = 0;
    scrollRestoreRef.current = {
      ...scrollRestoreRef.current,
      phase: "settled",
      userInteracted: true,
      awaitingExpandedLayoutFromHeight: null,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      inheritedContentHeight: null,
      settledWithInheritedHeight: false,
    };
    nearBottomRef.current = true;
    setIsNearBottom(true);
    pendingScrollModeRef.current = "none";
    let bottomY = lastScrollYRef.current;
    if (lastMeasuredHeightRef.current > 0) {
      lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
      if (lastLayoutHeightRef.current > 0) {
        bottomY = Math.max(0, lastMeasuredHeightRef.current - lastLayoutHeightRef.current);
        lastScrollYRef.current = bottomY;
      }
    }
    if (lastLayoutHeightRef.current <= 0 || startY < bottomY - 2) {
      programmaticScrollRef.current = {
        target: "bottom",
        startedAtMs: nowMs,
        expiresAtMs: nowMs + PROGRAMMATIC_SCROLL_TIMEOUT_MS,
        lastFrameY: startY,
        observedFrame: false,
      };
    } else {
      programmaticScrollRef.current = null;
    }
    setHasUnreadOutput(false);
    flushDeferredAfterGesture();
    scrollRef.current?.scrollToEnd({ animated: true });
    recordCurrentReadingPosition({
      immediate: true,
      force: true,
      offsetYOverride: bottomY,
    });
  }, [
    cancelQueuedRafScroll,
    cancelExpandedLayoutFallback,
    clearScrollGestureHandoffTimer,
    setScrollGestureActiveNow,
    flushDeferredAfterGesture,
    recordCurrentReadingPosition,
  ]);

  const handleLoadOlder = useCallback(() => {
    if (loadingOlderRef.current) return;
    const curDetail = streamStateRef.current.detail;
    const nextMaxTurns = Math.min(MAX_LOADABLE_TURNS, maxTurns + 10);
    const hasUnloadedWithinCap = Boolean(
      curDetail &&
        (Boolean(curDetail.historyHasMore) ||
          curDetail.turnOffset > 0 ||
          curDetail.totalTurns > curDetail.turns.length) &&
        curDetail.turns.length < maxTurns,
    );
    const canRetryAtCurrentMax =
      loadOlderFailed ||
      Boolean(curDetail?.historyLoadError) ||
      hasUnloadedWithinCap;
    if (nextMaxTurns === maxTurns && !canRetryAtCurrentMax) return;
    loadingOlderRef.current = {
      targetMaxTurns: nextMaxTurns,
      prevTurnOffset: curDetail?.turnOffset ?? 0,
      prevTurnCount: curDetail?.turns.length ?? 0,
    };
    setLoadingOlderTurns(true);
    setLoadOlderFailed(false);
    suppressAutoFollowRef.current = true;
    cancelExpandedLayoutFallback();
    programmaticScrollRef.current = null;
    restoredProgrammaticEchoRef.current = [];
    pendingInitialScrollRef.current = false;
    expandedHistoryBaselineRef.current = null;
    pendingPrependDeltaHRef.current = 0;
    scrollRestoreRef.current = {
      ...scrollRestoreRef.current,
      phase: "settled",
      userInteracted: true,
      awaitingExpandedLayoutFromHeight: null,
      pendingUnmeasuredExpansionMinHeight: null,
      unmeasuredExpansionArmed: false,
      settledAfterUnmeasuredExpansion: false,
      inheritedContentHeight: null,
      settledWithInheritedHeight: false,
    };
    nearBottomRef.current = false;
    setIsNearBottom(false);
    pendingScrollModeRef.current = "none";
    recordCurrentReadingPosition({
      immediate: true,
      force: true,
      maxTurnsOverride: nextMaxTurns,
    });
    if (nextMaxTurns > maxTurns) {
      setMaxTurns(nextMaxTurns);
    } else {
      bumpNonce(true);
    }
  }, [
    maxTurns,
    loadOlderFailed,
    bumpNonce,
    setMaxTurns,
    cancelExpandedLayoutFallback,
    recordCurrentReadingPosition,
  ]);

  const toggleTools = useCallback((turnId: string) => {
    setExpandedTools((prev) => ({ ...prev, [turnId]: !prev[turnId] }));
  }, []);

  const togglePrompt = useCallback((turnId: string) => {
    setExpandedPrompts((prev) => ({ ...prev, [turnId]: !prev[turnId] }));
  }, []);

  const toggleReasoning = useCallback((turnId: string) => {
    setExpandedReasoning((prev) => ({ ...prev, [turnId]: !prev[turnId] }));
  }, []);

  const handleOpenStageChat = useCallback((chatUri: string) => {
    dismissAllOverlays();
    setSelectedChatUri(chatUri);
  }, [dismissAllOverlays, setSelectedChatUri]);

  const handleOpenFileLink = useCallback(
    (ref: ParsedFileLinkRef) => {
      dismissFloatingOverlays();
      setFilePreviewTarget(ref);
    },
    [dismissFloatingOverlays],
  );

  const handleCloseFilePreview = useCallback(() => {
    setFilePreviewTarget(null);
  }, []);

  const handleOpenChatFile = useCallback(
    (item: PcFileItem) => {
      setChatFilesSheetOpen(false);
      setFilePreviewTarget(null);
      setPcReaderFile(item);
      void saveUiStateRef.current({ pcRecentlyOpenedFile: { path: item.path } })
        .then(() => chatFilesQuery.refetch())
        .catch(() => {});
    },
    [chatFilesQuery],
  );

  const handleTogglePcFilePin = useCallback(
    (targetPath: string, pinned: boolean) => {
      void saveUiStateRef.current({ pcPinnedFile: { path: targetPath, pinned } })
        .then(() => chatFilesQuery.refetch())
        .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
    },
    [chatFilesQuery, toast],
  );

  const handleInsertToComposer = useCallback(
    (snippet: string) => {
      const trimmed = snippet.trim();
      if (!trimmed) return;
      if (isViewingStageChat || streamState.fallback) {
        void handleCopy(trimmed, "引用内容");
        return;
      }
      userTouchedFollowUpRef.current = true;
      const prev = followUpPromptRef.current;
      const nextText = prev.trim().length > 0 ? `${prev.replace(/\s+$/, "")}\n\n${trimmed}` : trimmed;
      followUpPromptRef.current = nextText;
      setFollowUpPrompt(nextText);
      setFollowUpResetRev((n) => n + 1);
      setComposerOpen(true);
      setDraftRestoredNotice(false);
      dismissFloatingOverlays();
      rotateSendRequestIdForTarget(sendTargetKey);
      if (editingPendingRef.current) {
        const validThink =
          selectedModelObj &&
          visibleFollowUpThinking &&
          selectedModelObj.thinkingLevels.includes(visibleFollowUpThinking)
            ? visibleFollowUpThinking
            : null;
        schedulePendingEditAutoSave(
          editingPendingRef.current,
          nextText,
          followUpModel,
          validThink,
          followUpThinkingExplicit,
        );
        return;
      }
      if (activePreservedEditIdRef.current) {
        const peId = activePreservedEditIdRef.current;
        bumpChatPreservedEditEpoch(sessionUri, peId);
        const latest = getMemoryChatDraft(sessionUri);
        const nextPreserved = preservedEdits.map((pe) =>
          pe.id === peId ? { ...pe, text: nextText, savedAt: new Date().toISOString() } : pe,
        );
        setPreservedEdits(nextPreserved);
        scheduleChatDraftSave(
          sessionUri,
          buildChatDraft({
            prompt: latest?.prompt ?? "",
            preservedEdits: nextPreserved,
            activePreservedEditId: peId,
          }),
        );
        return;
      }
      bumpChatPromptDraftEpoch(sessionUri);
      scheduleChatDraftSave(sessionUri, buildChatDraft({ prompt: nextText }));
    },
    [
      isViewingStageChat,
      streamState.fallback,
      handleCopy,
      dismissFloatingOverlays,
      rotateSendRequestIdForTarget,
      sendTargetKey,
      selectedModelObj,
      visibleFollowUpThinking,
      followUpThinkingExplicit,
      followUpModel,
      schedulePendingEditAutoSave,
      sessionUri,
      preservedEdits,
      scheduleChatDraftSave,
      buildChatDraft,
    ],
  );

  const handleInsertToComposerRef = useRef(handleInsertToComposer);
  const toastForQuoteRef = useRef(toast);
  useLayoutEffect(() => {
    handleInsertToComposerRef.current = handleInsertToComposer;
    toastForQuoteRef.current = toast;
  }, [handleInsertToComposer, toast]);

  // Keep onQuoteReply referentially stable across follow-up composer keystrokes
  // so React.memo(TurnCard) never re-renders completed turns while typing!
  const handleQuoteReply = useCallback((replyText: string) => {
    const cleaned = replyText.replace(/\r\n/g, "\n").trim();
    if (!cleaned) return;
    const excerpt = truncateGraphemes(cleaned, 180);
    const quoted = excerpt
      .split("\n")
      .slice(0, 4)
      .map((line) => `> ${line}`)
      .join("\n");
    handleInsertToComposerRef.current(quoted);
    toastForQuoteRef.current.show("已引用到追问输入框", { variant: "success", durationMs: 1600 });
  }, []);

  const normalizedSearchQuery = searchOpen ? searchQuery.trim().toLowerCase() : "";
  const searchChatUri = detail?.chatUri ?? selectedChatUri ?? null;
  const searchCompactTurnIds = useMemo(
    () =>
      normalizedSearchQuery
        ? (detail?.turns ?? [])
            .filter((turn) => turn.toolCalls.some((tool) => tool.detailsOmitted))
            .map((turn) => turn.id)
        : [],
    [detail?.turns, normalizedSearchQuery],
  );
  const searchToolDetailsQuery = useQuery({
    queryKey: [
      "vsc-chat-search-tools",
      sessionUri,
      searchChatUri,
      searchCompactTurnIds.join(","),
    ],
    queryFn: async () => {
      const pairs = await Promise.all(
        searchCompactTurnIds.map(async (turnId) => {
          const toolCalls = await fetchToolCalls(sessionUri, searchChatUri, turnId);
          const toolCount =
            detail?.turns.find((turn) => turn.id === turnId)?.toolCalls.length ?? toolCalls.length;
          queryClient.setQueryData(
            [
              "vsc-chat-tool-details",
              sessionUri,
              searchChatUri,
              turnId,
              toolCount,
            ],
            toolCalls,
          );
          return [turnId, toolCalls] as const;
        }),
      );
      return Object.fromEntries(pairs) as Record<string, ToolCall[]>;
    },
    enabled:
      searchOpen &&
      Boolean(normalizedSearchQuery) &&
      searchCompactTurnIds.length > 0,
    staleTime: 5_000,
    retry: false,
  });
  const filteredTurnEntries = useMemo(() => {
    const turns = detail?.turns ?? [];
    const baseOffset = detail?.turnOffset ?? 0;
    const relativeNumbering = Boolean(detail?.historyHasMore);
    const rawQuery = normalizedSearchQuery;
    const entries = turns.map((turn, idx) => ({
      turn,
      idx,
      turnNumber: relativeNumbering
        ? idx + 1
        : turn.turnNumber || baseOffset + idx + 1,
    }));
    if (!rawQuery) return entries;
    return entries.filter(({ turn }) => {
      if ((turn.userText || "").toLowerCase().includes(rawQuery)) return true;
      if ((turn.finalAssistantText || "").toLowerCase().includes(rawQuery)) return true;
      if (turn.assistantParts.some((p) => p.toLowerCase().includes(rawQuery))) return true;
      if ((turn.reasoningParts ?? []).some((p) => p.toLowerCase().includes(rawQuery))) return true;
      const searchableTools =
        searchToolDetailsQuery.data?.[turn.id] ?? turn.toolCalls;
      if (
        searchableTools.some(
          (tc) =>
            (tc.name || "").toLowerCase().includes(rawQuery) ||
            (tc.displayName || "").toLowerCase().includes(rawQuery) ||
            (tc.arg || "").toLowerCase().includes(rawQuery) ||
            (tc.filePath || "").toLowerCase().includes(rawQuery) ||
            (tc.detail || "").toLowerCase().includes(rawQuery),
        )
      ) {
        return true;
      }
      return false;
    });
  }, [
    detail?.turns,
    detail?.turnOffset,
    detail?.historyHasMore,
    normalizedSearchQuery,
    searchToolDetailsQuery.data,
  ]);
  const filteredTurnEntriesRef = useRef(filteredTurnEntries);
  useLayoutEffect(() => {
    filteredTurnEntriesRef.current = filteredTurnEntries;
  }, [filteredTurnEntries]);
  const searchResultKey = useMemo(
    () =>
      normalizedSearchQuery
        ? `${normalizedSearchQuery}\u0000${filteredTurnEntries
            .map((entry) => entry.turn.id)
            .join("\u0000")}`
        : "",
    [filteredTurnEntries, normalizedSearchQuery],
  );
  const scrollToSearchMatch = useCallback(
    (index: number) => {
      const next = filteredTurnEntriesRef.current[index];
      if (!next) return;
      pendingSearchScrollTurnIdRef.current = next.turn.id;
      const y = searchTurnLayoutYsRef.current.get(next.turn.id);
      if (typeof y !== "number") return;
      pendingSearchScrollTurnIdRef.current = null;
      scrollRestoreRef.current = {
        ...scrollRestoreRef.current,
        phase: "settled",
        userInteracted: true,
      };
      nearBottomRef.current = false;
      setIsNearBottom(false);
      pendingScrollModeRef.current = "none";
      cancelQueuedRafScroll();
      scrollRef.current?.scrollTo?.({
        y: Math.max(0, y - 12),
        animated: true,
      });
    },
    [cancelQueuedRafScroll],
  );
  const navigateSearchMatch = useCallback(
    (direction: -1 | 1) => {
      const count = filteredTurnEntriesRef.current.length;
      if (count === 0) return;
      if (searchScrollTimerRef.current !== null) {
        clearTimeout(searchScrollTimerRef.current);
        searchScrollTimerRef.current = null;
      }
      const next = count <= 1 ? 0 : (searchMatchIndex + direction + count) % count;
      setSearchMatchIndex(next);
      scrollToSearchMatch(next);
    },
    [searchMatchIndex, scrollToSearchMatch],
  );
  const recordSearchTurnLayout = useCallback(
    (turnId: string, y: number) => {
      if (!Number.isFinite(y)) return;
      searchTurnLayoutYsRef.current.set(turnId, y);
      if (pendingSearchScrollTurnIdRef.current === turnId) {
        const index = filteredTurnEntriesRef.current.findIndex(
          (entry) => entry.turn.id === turnId,
        );
        if (index >= 0) scrollToSearchMatch(index);
      }
    },
    [scrollToSearchMatch],
  );

  useEffect(() => {
    if (!searchOpen || !searchResultKey) {
      if (searchScrollTimerRef.current !== null) {
        clearTimeout(searchScrollTimerRef.current);
        searchScrollTimerRef.current = null;
      }
      pendingSearchScrollTurnIdRef.current = null;
      return;
    }
    const count = filteredTurnEntries.length;
    if (count === 0) {
      setSearchMatchIndex(0);
      pendingSearchScrollTurnIdRef.current = null;
      return;
    }
    const nextIndex = Math.min(searchMatchIndex, count - 1);
    if (nextIndex !== searchMatchIndex) setSearchMatchIndex(nextIndex);
    if (searchScrollTimerRef.current !== null) {
      clearTimeout(searchScrollTimerRef.current);
    }
    searchScrollTimerRef.current = setTimeout(() => {
      searchScrollTimerRef.current = null;
      scrollToSearchMatch(nextIndex);
    }, 0);
    return () => {
      if (searchScrollTimerRef.current !== null) {
        clearTimeout(searchScrollTimerRef.current);
        searchScrollTimerRef.current = null;
      }
    };
  }, [
    normalizedSearchQuery,
    searchResultKey,
    scrollToSearchMatch,
    searchMatchIndex,
    searchOpen,
  ]);

  const handleReturnMainChat = useCallback(() => {
    dismissAllOverlays();
    setSelectedChatUri(null);
  }, [dismissAllOverlays, setSelectedChatUri]);

  const handlePrefillRetry = useCallback(
    (retryPrompt: string) => {
      userTouchedFollowUpRef.current = true;
      bumpChatPromptDraftEpoch(sessionUri);
      editingPendingRef.current = null;
      activePreservedEditIdRef.current = null;
      followUpPromptRef.current = retryPrompt;
      setEditingPending(null);
      setActivePreservedEditId(null);
      setFollowUpPrompt(retryPrompt);
      setFollowUpResetRev((n) => n + 1);
      setComposerOpen(true);
      dismissAllOverlays();
      setSendError(null);
      rotateSendRequestIdForTarget(sendTargetKey);
      scheduleChatDraftSave(sessionUri, buildChatDraft({ prompt: retryPrompt }));
    },
    [sessionUri, buildChatDraft, scheduleChatDraftSave, dismissAllOverlays, sendTargetKey, rotateSendRequestIdForTarget],
  );

  /**
   * Safe save-time pending-edit handler: checks the latest known pending state
   * so the user notice distinguishes still-queued (original unmodified) vs
   * already-consumed, and converts edited text into a follow-up draft.
   * NEVER dispatches `chat/pendingMessageSet` (`vsc.pending.edit`) and NEVER auto-sends.
   */
  const handleSavePendingEditAsDraft = () => {
    if (!editingPending) return;
    const trimmed = followUpPrompt.trim();
    if (!trimmed) return;
    const stillQueued = latestPendingIdsRef.current.has(editingPending.id);
    convertPendingEditToDraft(
      editingPending.id,
      editingPending.kind,
      followUpPrompt,
      stillQueued ? "still_queued" : "consumed",
      undefined,
      buildPendingOrigin(editingPending),
    );
  };

  // Retry ONLY transient storage/network errors with the unchanged observed server ACK.
  // NEVER used to silently overwrite a conflicting remote draft.
  const handleRetryDraftSave = useCallback(() => {
    dismissFloatingOverlays();
    const latest = getMemoryChatDraft(sessionUri);
    const nextDraft = latest
      ? buildChatDraft({
          prompt: latest.prompt,
          model: latest.model,
          thinking: latest.thinking,
          thinkingExplicit: isDraftThinkingExplicit(latest),
          mode: latest.mode,
          sourcePending: latest.sourcePending ?? null,
          activePreservedEditId: latest.activePreservedEditId ?? null,
          inputDrafts: latest.inputDrafts,
          preservedEdits: latest.preservedEdits,
          conflictSnapshots: latest.conflictSnapshots,
        })
      : null;
    const unsettledClear = getLatestUnsettledAcceptedSendClear(sessionUri);
    persistChatDraftNow(
      sessionUri,
      nextDraft,
      undefined,
      undefined,
      undefined,
      unsettledClear ? { acceptedSendClear: unsettledClear } : undefined,
    );
  }, [sessionUri, buildChatDraft, persistChatDraftNow, dismissFloatingOverlays]);

  // Safe non-overwriting conflict resolution: keeps the local active draft 100% untouched
  // and stores the differing remote draft as a distinct, exact, restorable whole snapshot
  // in `conflictSnapshots` (preserving exact whitespace, model, thinking, mode, structured
  // `inputDrafts`, and exact `preservedEdits`), saved atomically with explicit server CAS.
  const handleKeepBothConflictingDrafts = useCallback(() => {
    const serverDraft = draftSaveWarning?.serverDraft;
    const serverRev =
      draftSaveWarning?.serverRevision !== undefined
        ? draftSaveWarning.serverRevision
        : (serverDraft?.revision ?? null);
    const serverTs =
      draftSaveWarning?.serverUpdatedAt !== undefined
        ? draftSaveWarning.serverUpdatedAt
        : (serverDraft?.updatedAt ?? null);
    const localMem = getMemoryChatDraft(sessionUri);
    const localPrompt = localMem?.prompt ?? (activePreservedEditId ? "" : followUpPrompt);
    const localThinkingExplicit =
      localMem !== null ? isDraftThinkingExplicit(localMem) : followUpThinkingExplicit;
    const merged = mergeConflictingChatDraftsLosslessly(
      {
        prompt: localPrompt,
        model: localMem?.model ?? followUpModel,
        thinking: localMem?.thinking ?? followUpThinking,
        thinkingExplicit: localThinkingExplicit,
        mode: localMem?.mode,
        sourcePending: localMem?.sourcePending ?? sourcePending,
        inputDrafts: localMem?.inputDrafts ?? inputDrafts,
        preservedEdits: localMem?.preservedEdits ?? preservedEdits,
        conflictSnapshots: localMem?.conflictSnapshots ?? conflictSnapshots,
      },
      serverDraft,
      serverRev,
    );
    setPreservedEdits(merged.preservedEdits);
    setInputDrafts(merged.inputDrafts);
    setConflictSnapshots(merged.conflictSnapshots);
    dismissAllOverlays();
    const nextDraft = buildChatDraft({
      prompt: merged.prompt,
      model: merged.model,
      thinking: merged.thinking,
      thinkingExplicit: isDraftThinkingExplicit(merged),
      mode: merged.mode,
      sourcePending: merged.sourcePending ?? null,
      inputDrafts: merged.inputDrafts,
      preservedEdits: merged.preservedEdits,
      conflictSnapshots: merged.conflictSnapshots,
    });
    persistChatDraftNow(
      sessionUri,
      nextDraft,
      serverRev !== null || serverTs !== null
        ? { revision: serverRev, updatedAt: serverTs }
        : undefined,
    );
  }, [
    sessionUri,
    draftSaveWarning,
    activePreservedEditId,
    followUpPrompt,
    sourcePending,
    preservedEdits,
    conflictSnapshots,
    followUpModel,
    followUpThinking,
    followUpThinkingExplicit,
    inputDrafts,
    buildChatDraft,
    persistChatDraftNow,
    dismissAllOverlays,
  ]);

  // Destructive overwrite ONLY after explicit two-step user confirmation.
  const handleConfirmedOverwriteServerDraft = useCallback(() => {
    const serverRev =
      draftSaveWarning?.serverRevision !== undefined
        ? draftSaveWarning.serverRevision
        : (draftSaveWarning?.serverDraft?.revision ?? null);
    const serverTs =
      draftSaveWarning?.serverUpdatedAt !== undefined
        ? draftSaveWarning.serverUpdatedAt
        : (draftSaveWarning?.serverDraft?.updatedAt ?? null);
    closeOverlay("confirmDraftOverwrite");
    const latest = getMemoryChatDraft(sessionUri);
    const nextDraft = latest
      ? buildChatDraft({
          prompt: latest.prompt,
          model: latest.model,
          thinking: latest.thinking,
          thinkingExplicit: isDraftThinkingExplicit(latest),
          mode: latest.mode,
          sourcePending: latest.sourcePending ?? null,
          activePreservedEditId: latest.activePreservedEditId ?? null,
          inputDrafts: latest.inputDrafts,
          preservedEdits: latest.preservedEdits,
          conflictSnapshots: latest.conflictSnapshots,
        })
      : null;
    persistChatDraftNow(
      sessionUri,
      nextDraft,
      serverRev !== null || serverTs !== null
        ? { revision: serverRev, updatedAt: serverTs }
        : undefined,
    );
  }, [sessionUri, draftSaveWarning, buildChatDraft, persistChatDraftNow, closeOverlay]);

  // Non-destructively restore a whole conflict snapshot into the active editor:
  // swaps any non-empty differing current active draft into `conflictSnapshots` first
  // so neither draft is lost, and NEVER auto-sends.
  const handleRestoreChatConflictSnapshot = useCallback(
    (snap: PreservedChatDraftSnapshot) => {
      flushPendingChatDraft();
      userTouchedFollowUpRef.current = true;
      const latest = getMemoryChatDraft(sessionUri);
      const curPrompt = latest?.prompt ?? (activePreservedEditId ? "" : followUpPrompt);
      const curModel = latest?.model ?? followUpModel;
      const curThinking = latest?.thinking ?? followUpThinking;
      const curThinkingExplicit =
        latest !== null ? isDraftThinkingExplicit(latest) : followUpThinkingExplicit;
      const curMode = latest?.mode;
      const curOrigin = latest?.sourcePending ?? sourcePending;
      const curInputs = latest?.inputDrafts ?? inputDrafts;
      const curEdits = latest?.preservedEdits ?? preservedEdits;
      const remaining = (latest?.conflictSnapshots ?? conflictSnapshots).filter((s) => s.id !== snap.id);

      const curHasContent =
        curPrompt.length > 0 ||
        Object.keys(curInputs).length > 0 ||
        curEdits.some((e) => e.text.length > 0);
      if (curHasContent) {
        const swapId = nextUniqueSnapshotId(
          "chat-swap",
          [snap.id, ...remaining.map((s) => s.id)],
        );
        const swapSnap = createChatDraftSnapshot(
          {
            prompt: curPrompt,
            model: curModel,
            thinking: curThinking,
            thinkingExplicit: curThinkingExplicit,
            mode: curMode,
            sourcePending: curOrigin,
            inputDrafts: curInputs,
            preservedEdits: curEdits,
          },
          {
            id: swapId,
            reason: "切出保留：切换快照前正在编辑的草稿完整快照（未自动发送）",
          },
        );
        remaining.unshift(swapSnap);
      }

      const restoredInputs = cloneInputDrafts(snap.inputDrafts) ?? {};
      const restoredEdits = snap.preservedEdits ? snap.preservedEdits.map((e) => ({ ...e })) : [];
      const snapThinkingExplicit = isDraftThinkingExplicit(snap);
      bumpChatPromptDraftEpoch(sessionUri);
      preEditNormalDraftRef.current = null;
      editingPendingRef.current = null;
      activePreservedEditIdRef.current = null;
      followUpPromptRef.current = snap.prompt;
      inputDraftsRef.current = restoredInputs;
      setEditingPending(null);
      setActivePreservedEditId(null);
      setSourcePending(snap.sourcePending ?? null);
      setConvertedEditNotice(null);
      dismissAllOverlays();
      setSendError(null);
      setFollowUpPrompt(snap.prompt);
      setFollowUpModel(snap.model ?? null);
      setFollowUpModelExplicit(Boolean(snap.model));
      setFollowUpThinking(snap.thinking ?? null);
      setFollowUpThinkingExplicit(snapThinkingExplicit);
      userTouchedThinkingRef.current = snapThinkingExplicit;
      setInputDrafts(restoredInputs);
      setPreservedEdits(restoredEdits);
      setConflictSnapshots(remaining);
      setFollowUpResetRev((n) => n + 1);
      setComposerOpen(snap.prompt.length > 0);
      setDraftRestoredNotice(false);

      const nextDraft = buildChatDraft({
        prompt: snap.prompt,
        model: snap.model ?? null,
        thinking: snap.thinking ?? null,
        thinkingExplicit: snapThinkingExplicit,
        mode: snap.mode,
        sourcePending: snap.sourcePending ?? null,
        activePreservedEditId: null,
        inputDrafts: restoredInputs,
        preservedEdits: restoredEdits,
        conflictSnapshots: remaining,
      });
      persistChatDraftNow(
        sessionUri,
        isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
        undefined,
        undefined,
        [snap.id],
      );
      toast.show("已恢复该草稿快照到编辑器（未自动发送）", { variant: "info" });
    },
    [
      sessionUri,
      activePreservedEditId,
      followUpPrompt,
      followUpModel,
      followUpThinking,
      followUpThinkingExplicit,
      sourcePending,
      inputDrafts,
      preservedEdits,
      conflictSnapshots,
      flushPendingChatDraft,
      buildChatDraft,
      persistChatDraftNow,
      toast,
      dismissAllOverlays,
    ],
  );

  const handleDiscardChatConflictSnapshot = useCallback(
    (snapId: string) => {
      dismissFloatingOverlays();
      const latest = getMemoryChatDraft(sessionUri);
      const next = (latest?.conflictSnapshots ?? conflictSnapshots).filter((s) => s.id !== snapId);
      setConflictSnapshots(next);
      const nextDraft = buildChatDraft({
        prompt: latest?.prompt ?? (activePreservedEditId ? "" : followUpPrompt),
        conflictSnapshots: next,
      });
      persistChatDraftNow(
        sessionUri,
        isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
        undefined,
        undefined,
        [snapId],
      );
    },
    [
      sessionUri,
      conflictSnapshots,
      activePreservedEditId,
      followUpPrompt,
      buildChatDraft,
      persistChatDraftNow,
      dismissFloatingOverlays,
    ],
  );

  const handleDispatchSend = (mode: "send" | "steer" | "queue") => {
    if (readOnlyDetail) return;
    inlineOutboundConfirmation.clear();
    if (mode === "queue") {
      dismissFloatingOverlays();
    }
    const rawPrompt = followUpPrompt;
    const trimmed =
      rawPrompt.trim() ||
      defaultAttachmentPrompt(followUpImageAttachments);
    if (!trimmed) return;
    if (editingPending && mode !== "queue") {
      handleSavePendingEditAsDraft();
      return;
    }
    if (
      requestGuard.isLocked("send") ||
      sendMutation.isPending ||
      Boolean(uncertainSendsByTargetRef.current[sendTargetKey]) ||
      isUncertainSendBlockingCurrentDraft
    ) {
      return;
    }
    const activeBaseReqId = ensureSendRequestIdForTarget(sendTargetKey);
    const effectiveReqId = mode === "send" ? activeBaseReqId : `${activeBaseReqId}:${mode}`;
    const resolvedTargetChatUri =
      selectedChatUri ??
      (streamState.detail?.resource === sessionUri
        ? (streamState.detail.defaultChat ?? (switchingChat ? null : streamState.detail.chatUri))
        : null);
    const sentPromptDraftEpoch = getChatPromptDraftEpoch(sessionUri);
    const latestMemAtSend = getMemoryChatDraft(sessionUri);
    const editingPendingStoredAsPreserved = Boolean(
      editingPending &&
        (latestMemAtSend?.activePreservedEditId === editingPending.id ||
          (preEditNormalDraftRef.current?.prompt.trim() &&
            preEditNormalDraftRef.current.prompt.trim() !== rawPrompt.trim())),
    );
    const effectiveConsumedPreservedEditId =
      activePreservedEditId ?? (editingPendingStoredAsPreserved ? editingPending!.id : null);
    const sentPreservedEditEpoch = effectiveConsumedPreservedEditId
      ? getChatPreservedEditEpoch(sessionUri, effectiveConsumedPreservedEditId)
      : 0;
    const token = requestGuard.begin("send", { sentRawPrompt: rawPrompt }, { lock: true });
    setSendError(null);

    // NEVER defer model inheritance to the server when the user explicitly chose a
    // model (even if the VS Code model-picker state is stale because the selection
    // came from mobile Paseo through the bridge).  The explicit choice must always
    // survive through follow-ups even when Copilot silently reroutes the last turn.
    const shouldDeferInheritanceToServer =
      !selectedModelObj && !userTouchedFollowUpRef.current && !followUpModel && !followUpModelExplicit;
    const chosenModel = shouldDeferInheritanceToServer
      ? undefined
      : selectedModelObj?.id ||
        (followUpModelExplicit && followUpModel &&
         !isPolicyBlockedModelId(followUpModel, blockedModels)
          ? followUpModel
          : null) ||
        (effectiveFollowUpModelId && !isPolicyBlockedModelId(effectiveFollowUpModelId, blockedModels)
          ? effectiveFollowUpModelId
          : undefined);
    const effectiveThinkingForSend =
      followUpThinkingExplicit || editingPending
        ? followUpThinking
        : (resolvedFollowUp?.thinking ?? followUpThinking);
    const selectedModelMatchesCurrentChat = Boolean(
      selectedModelObj?.id &&
      detail?.model &&
      selectedModelObj.id.trim().toLowerCase() ===
        detail.model.trim().toLowerCase(),
    );
    const chosenThinking: string | null | undefined = selectedModelObj
      ? effectiveThinkingForSend && selectedModelObj.thinkingLevels.includes(effectiveThinkingForSend)
        ? effectiveThinkingForSend
        : selectedModelObj.thinkingLevels.length === 0 ||
          followUpThinkingExplicit ||
          editingPending ||
          !selectedModelMatchesCurrentChat
          ? null
          : undefined
      : !followUpThinkingExplicit && !followUpModel
        ? undefined
        : followUpThinking;
    const chosenThinkingExplicit =
      followUpThinkingExplicit ||
      Boolean(editingPending) ||
      resolvedFollowUp?.thinkingStatus === "inherited_explicit";

    let activeOrigin: PendingMessageOrigin | null = null;
    if (editingPending) {
      activeOrigin = buildPendingOrigin(editingPending);
    } else if (activePreservedEditId) {
      const matchedPe = preservedEdits.find((pe) => pe.id === activePreservedEditId);
      if (matchedPe?.originalTextHash) {
        activeOrigin = {
          id: matchedPe.id,
          kind: matchedPe.kind,
          originalTextHash: matchedPe.originalTextHash,
          ...(matchedPe.originalTextPreview ? { originalTextPreview: matchedPe.originalTextPreview } : {}),
        };
      }
    } else if (sourcePending) {
      activeOrigin = sourcePending;
    }

    const sourcePendingSnapshot = activeOrigin
      ? (latestPendingMessagesRef.current.find(
          (pm) => pm.id === activeOrigin!.id && pm.kind === activeOrigin!.kind,
        ) ?? null)
      : null;

    const nowMs = Date.now();
    let optimisticId: string | null = null;
    let optimisticAddEntry: OptimisticPendingAdd | null = null;
    if (mode === "queue" || mode === "steer") {
      const subIds = deriveSubmissionIds(effectiveReqId);
      optimisticId = `opt:${effectiveReqId}`;
      const knownIds = new Set(latestPendingIdsRef.current);
      let priorOptimisticCount = 0;
      for (const priorAdd of pendingQueueStateRef.current.adding) {
        if (priorAdd.id === optimisticId) continue;
        const priorKnownId = priorAdd.serverPendingId || priorAdd.expectedServerPendingId || null;
        if (priorKnownId) {
          knownIds.add(priorKnownId);
        } else if (priorAdd.kind === "queued") {
          priorOptimisticCount += 1;
        }
      }
      const turnCountAtSend = streamStateRef.current.detail?.totalTurns ?? 0;
      optimisticAddEntry = {
        clientRequestId: effectiveReqId,
        id: optimisticId,
        kind: mode === "steer" ? "steering" : "queued",
        text: trimmed,
        model: chosenModel ?? null,
        thinking: chosenThinking ?? null,
        knownIdsBeforeSend: knownIds,
        expectedServerPendingId: subIds.pendingId,
        priorOptimisticCount,
        inFlight: true,
        createdAtMs: nowMs,
        confirmedAtMs: null,
        turnCountAtSend,
      };
    }
    if (optimisticAddEntry || activeOrigin?.id) {
      dispatchPendingQueue({
        type: "SEND_STARTED",
        optimisticAdd: optimisticAddEntry,
        replacingOriginId: activeOrigin?.id ?? null,
        nowMs,
      });
    }

    const sendSubIds = deriveSubmissionIds(effectiveReqId);
    const preSendFallbackDraft = {
      model: followUpModel,
      thinking: followUpThinking,
      inputDrafts,
      preservedEdits,
      conflictSnapshots,
    };
    recordTrackedSubmission({
      requestId: effectiveReqId,
      baseRequestId: activeBaseReqId,
      targetScopeKey: sendTargetKey,
      targetSessionUri: sessionUri,
      targetChatUri: resolvedTargetChatUri,
      clientTurnId: sendSubIds.turnId,
      clientPendingId: sendSubIds.pendingId,
      mode,
      sentRawPrompt: rawPrompt,
      sentPromptDraftEpoch,
      sentPreservedEditEpoch,
      composerMountId,
      composerInteractionEpoch: composerInteractionEpochRef.current,
      consumedPreservedEditId: effectiveConsumedPreservedEditId,
      sourcePendingOrigin: activeOrigin,
      sourcePendingSnapshot,
      editingPendingId: editingPending?.id ?? null,
      optimisticId,
      preSendFallbackDraft,
      phase: "in_flight",
      startedAtMs: nowMs,
      draftCleared: false,
    });

    sendMutation.mutate({
      token,
      targetScopeKey: sendTargetKey,
      targetSessionUri: sessionUri,
      targetChatUri: resolvedTargetChatUri,
      prompt: trimmed,
      sentRawPrompt: rawPrompt,
      sentPromptDraftEpoch,
      sentPreservedEditEpoch,
      sentComposerMountId: composerMountId,
      sentComposerInteractionEpoch: composerInteractionEpochRef.current,
      model: chosenModel,
      thinking: chosenThinking,
      thinkingExplicit: chosenThinkingExplicit,
      attachments: followUpImageAttachments,
      mode,
      baseRequestId: activeBaseReqId,
      requestId: effectiveReqId,
      consumedPreservedEditId: effectiveConsumedPreservedEditId,
      sourcePendingOrigin: activeOrigin,
      sourcePendingSnapshot,
      editingPendingId: editingPending?.id ?? null,
      optimisticId,
      preSendFallbackDraft,
    });
  };
  const hasFollowUpContent = Boolean(
    followUpPrompt.trim() || followUpImageAttachments.length > 0,
  );
  const handleOutboundActionPress = (mode: "send" | "queue") => {
    if (!hasFollowUpContent || isUncertainSendBlockingCurrentDraft) return;
    setSendError(null);
    if (mode === "queue") {
      handleDispatchSend("queue");
      return;
    }
    if (requiresLowRiskActionConfirmation(composeOptionsQuery.data?.confirmationPolicy)) {
      inlineOutboundConfirmation.clear();
      overlay.open("confirmSend", mode);
      return;
    }
    if (inlineOutboundConfirmation.request(mode)) {
      handleDispatchSend(mode);
    }
  };

  // Register unified Android/system BackHandler with parent shell so visibly open
  // overlays, confirmation cards, or keyboard dismiss strictly in order before
  // popping back (derived strictly from the guarded `overlay` state machine).
  const backPressRef = useRef<BackPressHandler>(() => false);
  useLayoutEffect(() => {
    backPressRef.current = () => {
      if (filePreviewOpenRef.current) {
        setFilePreviewTarget(null);
        return true;
      }
      if (pcReaderOpenRef.current) {
        setPcReaderFile(null);
        return true;
      }
      if (chatFilesSheetOpenRef.current) {
        if (isKeyboardActive) {
          handleDismissKeyboard();
        } else {
          setChatFilesSheetOpen(false);
        }
        return true;
      }
      if (overlay.hasVisibleBackdrop) {
        dismissFloatingOverlays();
        return true;
      }
      if (overlay.active !== null) {
        overlay.dismissAll();
        return true;
      }
      if (searchOpenRef.current) {
        setSearchOpen(false);
        setSearchQuery("");
        setSearchMatchIndex(0);
        if (searchScrollTimerRef.current !== null) {
          clearTimeout(searchScrollTimerRef.current);
          searchScrollTimerRef.current = null;
        }
        pendingSearchScrollTurnIdRef.current = null;
        searchTurnLayoutYsRef.current.clear();
        setSearchResetRev((n) => n + 1);
        Keyboard.dismiss();
        return true;
      }
      if (isKeyboardActive) {
        handleDismissKeyboard();
        return true;
      }
      return false;
    };
  });
  useEffect(() => {
    if (!onRegisterBackHandler) return;
    const handler: BackPressHandler = () => backPressRef.current();
    onRegisterBackHandler(handler);
    return () => {
      onRegisterBackHandler(null);
    };
  }, [onRegisterBackHandler]);

  const styles = useMemo(() => {
    const pad = compact ? 12 : 18;
    return {
      container: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      },
      kav: {
        flex: 1,
        minHeight: 0,
      },
      kavInner: {
        flex: 1,
        minHeight: 0,
        position: "relative" as const,
        overflow: "hidden" as const,
      },
      headerShell: {
        backgroundColor: theme.colors.surface0,
        position: "relative" as const,
      },
      headerBottomHairline: {
        position: "absolute" as const,
        left: 0,
        right: 0,
        bottom: 0,
        height: 1,
        backgroundColor: theme.colors.border,
      },
      header: {
        paddingHorizontal: pad,
        paddingTop: 12,
        paddingBottom: compact ? 11 : 10,
        gap: compact ? 10 : 8,
        backgroundColor: theme.colors.surface0,
      },
      headerCollapsed: {
        paddingTop: compact ? 7 : 8,
        paddingBottom: 7,
        gap: 0,
      },
      headerExpandedContent: {
        gap: compact ? 10 : 6,
      },
      headerTop: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      backBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
        flexShrink: 0,
      },
      backText: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      titleWrap: {
        flex: 1,
        minWidth: 48,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: compact ? 15 : 18,
        fontWeight: "700" as const,
      },
      titleCollapsed: {
        fontSize: 14,
      },
      modeRawBadge: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        flexShrink: 0,
      },
      modeRawBadgeText: {
        color: theme.colors.accent,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      metaRow: {
        flexDirection: "row" as const,
        flexWrap: compact ? ("nowrap" as const) : ("wrap" as const),
        alignItems: "center" as const,
        gap: compact ? 8 : 6,
        minHeight: 26,
      },
      metaRowScroll: {
        flexGrow: 0,
        minHeight: 26,
      },
      metaText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      metaTextInline: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        flexShrink: 0,
      },
      idChip: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        flexShrink: 0,
      },
      idChipText: {
        color: theme.colors.foregroundMuted,
        fontFamily: MONO_FONT,
        fontSize: 11,
      },
      statusBadge: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        flexShrink: 0,
      },
      statusDot: {
        width: 7,
        height: 7,
        borderRadius: 4,
      },
      statusBadgeText: {
        fontSize: 12,
        fontWeight: "600" as const,
      },
      toolbar: {
        flexDirection: "row" as const,
        flexWrap: "nowrap" as const,
        overflow: "hidden" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: compact ? 6 : 8,
      },
      segmented: {
        flexDirection: "row" as const,
        flexShrink: 0,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      segBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: compact ? 10 : 14,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: compact ? 4 : 6,
      },
      segBtnActive: {
        backgroundColor: theme.colors.accent,
      },
      segText: {
        color: theme.colors.foreground,
        fontSize: compact ? 12 : 13,
        fontWeight: "600" as const,
      },
      segTextActive: {
        color: theme.colors.accentForeground,
      },
      toolActions: {
        flexDirection: "row" as const,
        flexWrap: "nowrap" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 6,
        flexShrink: 1,
        minWidth: 0,
      },
      compactToolbarBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: MIN_TOUCH_TARGET,
        paddingHorizontal: 9,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
        flexShrink: 0,
      },
      moreIconText: {
        color: theme.colors.foreground,
        fontSize: 18,
        lineHeight: 20,
        fontWeight: "700" as const,
      },
      toolbarMoreMenu: {
        marginHorizontal: Math.min(8, pad),
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 12,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      toolbarMoreContent: {
        paddingHorizontal: pad,
        paddingVertical: 9,
        gap: 8,
      },
      toolbarMoreModeRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      toolbarMoreModeLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      toolbarMoreActionsRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        paddingTop: 8,
      },
      toolbarMoreMenuItem: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: 72,
        flexGrow: 1,
        paddingHorizontal: 6,
        paddingVertical: 5,
        borderRadius: 10,
        borderWidth: 0,
        borderColor: "transparent",
        backgroundColor: theme.colors.surface0,
        flexDirection: "column" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 3,
      },
      toolbarMoreItemLabel: {
        color: theme.colors.foreground,
        fontSize: 11,
        lineHeight: 14,
        fontWeight: "600" as const,
        textAlign: "center" as const,
      },
      toolbarMoreSecondaryToggle: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 8,
        borderRadius: 9,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        backgroundColor: theme.colors.surface0,
      },
      toolbarMoreSecondaryRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      chatSearchBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: pad,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      chatSearchInput: {
        flex: 1,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      chatSearchCount: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      chatSearchNavBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: MIN_TOUCH_TARGET,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      btn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      btnDanger: {
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
      },
      btnDangerFill: {
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.statusDanger,
      },
      btnPrimary: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      btnWarn: {
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
      },
      btnDisabled: {
        opacity: 0.5,
      },
      btnText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      btnDangerText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      btnPrimaryText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      stageBanner: {
        paddingHorizontal: pad,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      stageDrawer: {
        padding: pad,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      stageItem: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      stageItemActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      nestedScroll: {
        flexGrow: 0,
      },
      nestedRow: {
        flexDirection: "row" as const,
        gap: 8,
      },
      nestedChip: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        justifyContent: "center" as const,
      },
      nestedChipActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      bodyWrap: {
        flex: 1,
        minHeight: 0,
        position: "relative" as const,
        overflow: "hidden" as const,
      },
      dockedBannersWrap: {
        flexShrink: 0,
        zIndex: 1,
        backgroundColor: theme.colors.surface1,
      },
      scroll: {
        flex: 1,
        minHeight: 0,
      },
      scrollContent: {
        padding: pad,
        paddingBottom: compact ? 36 : 28,
        gap: 14,
      },
      openingScroll: {
        flex: 1,
        minHeight: 0,
      },
      openingContent: {
        flexGrow: 1,
        padding: compact ? 14 : pad,
        paddingTop: compact ? 18 : 24,
        paddingBottom: compact ? 32 : 28,
      },
      openingSurface: {
        width: "100%" as const,
        maxWidth: 720,
        alignSelf: "center" as const,
        gap: 14,
      },
      openingEyebrow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 2,
      },
      openingEyebrowDot: {
        width: 7,
        height: 7,
        borderRadius: 999,
        backgroundColor: theme.colors.accent,
      },
      openingEyebrowText: {
        flex: 1,
        color: theme.colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
        lineHeight: 18,
        textAlign: "left" as const,
      },
      openingCard: {
        overflow: "hidden" as const,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      openingCardHeader: {
        paddingHorizontal: 16,
        paddingTop: 16,
        paddingBottom: 13,
        gap: 5,
      },
      openingCardTitle: {
        color: theme.colors.foreground,
        fontSize: 17,
        lineHeight: 23,
        fontWeight: "700" as const,
        textAlign: "left" as const,
      },
      openingCardMeta: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
        textAlign: "left" as const,
      },
      openingPrompt: {
        paddingHorizontal: 16,
        paddingVertical: 13,
        gap: 6,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      openingSectionLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 16,
        fontWeight: "600" as const,
        textAlign: "left" as const,
      },
      openingPromptText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 20,
        textAlign: "left" as const,
      },
      openingReply: {
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: 16,
        gap: 8,
      },
      openingReplyText: {
        color: theme.colors.foreground,
        fontSize: 15,
        lineHeight: 23,
        textAlign: "left" as const,
      },
      openingStatus: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 9,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      openingStatusText: {
        flex: 1,
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
        textAlign: "left" as const,
      },
      openingLoadingHeader: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 12,
      },
      openingLoadingIcon: {
        width: 40,
        height: 40,
        borderRadius: 12,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      openingLoadingCopy: {
        flex: 1,
        minWidth: 0,
        gap: 5,
      },
      openingSkeleton: {
        gap: 8,
        paddingTop: 3,
      },
      openingSkeletonLine: {
        height: 8,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
      },
      unreadJumpPill: {
        position: "absolute" as const,
        bottom: 12,
        alignSelf: "center" as const,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 16,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      inputJumpPill: {
        position: "absolute" as const,
        bottom: 12,
        alignSelf: "center" as const,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 16,
        borderRadius: 999,
        borderWidth: 1.5,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      inputJumpPillText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "700" as const,
      },
      alertCard: {
        minHeight: MIN_TOUCH_TARGET,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        justifyContent: "center" as const,
        gap: 6,
      },
      alertDangerCard: {
        padding: 12,
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      alertInfoCard: {
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        gap: 6,
      },
      alertHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      alertTitle: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "700" as const,
        flexShrink: 1,
      },
      alertText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
      },
      confirmRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 2,
      },
      pendingBar: {
        paddingHorizontal: pad,
        paddingVertical: 6,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 6,
      },
      pendingSummaryBar: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        flexWrap: "nowrap" as const,
        alignItems: "center" as const,
        gap: 8,
        overflow: "hidden" as const,
      },
      pendingSummaryPreview: {
        flex: 1,
        minWidth: 0,
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      pendingListScroll: {
        flexGrow: 0,
      },
      pendingListScrollContent: {
        gap: 6,
        paddingBottom: 2,
      },
      pendingRow: {
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 6,
      },
      pendingTop: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      pendingBadge: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
      },
      pendingActionsRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 14,
        marginTop: 4,
      },
      pendingEditBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: 64,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      pendingRemoveBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: 64,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      pendingRemoveConfirmCard: {
        padding: 14,
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      },
      pendingRemoveConfirmTitle: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "700" as const,
      },
      pendingRemoveConfirmPreview: {
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 19,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      removedPendingBanner: {
        paddingHorizontal: pad,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderTopColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      removedPendingItem: {
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 8,
      },
      footerBar: {
        flexShrink: 0,
        zIndex: 2,
        paddingHorizontal: pad,
        paddingTop: 8,
        paddingBottom: resolveBottomSafeAreaPadding({
          compact,
          keyboardActive: isKeyboardActive,
          hostBottomInset: bottomInset,
          fallbackCompact: safeWindowHeight >= 800 ? 34 : 22,
        }),
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 8,
      },
      answerKeyboardDock: {
        flexShrink: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        paddingHorizontal: pad,
        paddingTop: 4,
        paddingBottom: 8,
        gap: 8,
      },
      composerInputWrap: {
        borderRadius: 10,
        // Clip only on native iOS/Android so web <textarea> wheel/drag scrolling is never blocked.
        ...(Platform.OS !== "web" ? { overflow: "hidden" as const } : {}),
      },
      composerInput: {
        // Keep height & padding strictly constant whether keyboard/focus is active
        // or not so iOS UIKit never mutates UITextView frame/textContainerInset mid-gesture.
        // Native overflow clipping is applied on the outer wrapper container rather than
        // on TextInput itself so web <textarea> remains freely scrollable when capped.
        minHeight: compact ? 76 : 88,
        maxHeight: compact ? 148 : 168,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 14,
        lineHeight: 20,
        padding: 10,
        textAlignVertical: "top" as const,
      },
      compactActionBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
      },
      dismissKbBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      collapsedBar: {
        flexDirection: "row" as const,
        flexWrap: "nowrap" as const,
        overflow: "hidden" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      collapsedBackBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 2,
        flexShrink: 0,
      },
      collapsedExpandBtn: {
        flex: 1,
        minHeight: MIN_TOUCH_TARGET,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        minWidth: 0,
      },
      collapsedExpandHint: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 3,
        paddingHorizontal: 8,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        flexShrink: 0,
      },
      collapsedExpandHintText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      modelRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        minWidth: 0,
        overflow: "hidden" as const,
      },
      modelChip: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexShrink: 1,
        flexGrow: 0,
        minWidth: 0,
        overflow: "hidden" as const,
      },
      modelTierBadge: {
        flexShrink: 0,
        paddingHorizontal: 5,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.accent,
        fontSize: 11,
        lineHeight: 14,
        fontWeight: "700" as const,
      },
      followupOverlaySheetAnchor: {
        position: "absolute" as const,
        left: pad,
        right: pad,
        bottom: compact ? 8 : 12,
        zIndex: 35,
      },
      modelPickerBox: {
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: 10,
        gap: 8,
        overflow: "hidden" as const,
      },
      modelPickerHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      modelPickerCloseBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      modelSearchInput: {
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 13,
        paddingHorizontal: 10,
        paddingVertical: 6,
      },
      modelItem: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        justifyContent: "center" as const,
      },
      thinkingRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      thinkingRowHorizontal: {
        flexDirection: "row" as const,
        flexWrap: "nowrap" as const,
        gap: 6,
        alignItems: "center" as const,
      },
      thinkingChip: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      thinkingChipActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      refusalNote: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      centerState: {
        flex: 1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        padding: 24,
        gap: 12,
      },
      centerTitle: {
        color: theme.colors.foreground,
        fontSize: 16,
        fontWeight: "600" as const,
        textAlign: "center" as const,
      },
      centerBody: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 20,
        textAlign: "center" as const,
      },
    };
  }, [theme, compact, isKeyboardActive, bottomInset, safeWindowHeight]);

  const title = detail?.title || initialTitle || "VS Code 对话";
  const statusKey = detail?.statusKey || "unknown";
  const toneColor = statusColor(statusKey, theme);
  const shortId = shortIdFromUri(sessionUri);
  const subError = subscription.status === "error" ? subscription.error.message
    : subscription.status === "closed" ? "实时订阅已关闭。" : null;
  const rawConnectionError = streamState.disconnectedReason || subError;
  const [visibleConnectionError, setVisibleConnectionError] = useState<string | null>(null);
  useEffect(() => {
    if (!rawConnectionError) {
      setVisibleConnectionError(null);
      return;
    }
    if (!isTextInputScrollGuardActiveNow()) {
      setVisibleConnectionError(rawConnectionError);
      return;
    }
    const timer = setTimeout(() => {
      if (isTextInputScrollGuardActiveNow()) return;
      setVisibleConnectionError(rawConnectionError);
    }, TRANSIENT_CONNECTION_ERROR_GRACE_MS);
    return () => clearTimeout(timer);
  }, [
    isTextInputScrollGuardActiveNow,
    rawConnectionError,
  ]);
  const displayConnectionError =
    rawConnectionError && visibleConnectionError === rawConnectionError
      ? visibleConnectionError
      : null;
  const isDetailScrollMounted =
    !(!detail && !streamState.receivedOnce && subscription.status === "connecting") &&
    !(!detail && displayConnectionError);
  useEffect(() => {
    if (!isDetailScrollMounted) {
      cancelExpandedLayoutFallback();
      lastMeasuredHeightRef.current = 0;
      lastLayoutHeightRef.current = 0;
      scrollRestoreRef.current = {
        ...scrollRestoreRef.current,
        inheritedContentHeight: null,
        settledWithInheritedHeight: false,
      };
    }
  }, [isDetailScrollMounted, cancelExpandedLayoutFallback]);
  const sessionUsageLine = formatSessionUsageLine(detail?.sessionUsage);
  const health = detail?.health ?? null;
  const agyRun = health?.agyRun ?? null;
  const agyRunId = agyRun?.runId ?? null;
  const agyRunAlive = Boolean(agyRun?.alive);

  useLayoutEffect(() => {
    currentAgyRunIdRef.current = agyRunId;
  }, [agyRunId]);

  useEffect(() => {
    requestGuard.invalidateChannel("agyProgress");
    agyProgressCacheRef.current = null;
    agyProgressDeferredDuringScrollRef.current = false;
  }, [agyRunId, requestGuard]);

  // Only reactive React state controls whether the 15s polling timer is active.
  // Never read non-reactive refs (e.g. userDraggingRef / momentumScrollingRef) inside
  // `refetchInterval`, because TanStack Query clears the interval on mid-drag re-render
  // and does not recreate it when refs flip back to false on finger lift.
  const agyPollingEnabled = Boolean(
    agyRunId &&
      agyRunAlive &&
      appStateActive &&
      !isFollowUpSelecting &&
      !isInnerInputSelecting &&
      !isInnerOutputSelecting,
  );
  const agyProgressQuery = useQuery({
    queryKey: ["vsc-agy-progress", agyRunId],
    queryFn: async () => {
      const runId = agyRunId!;
      const cached = agyProgressCacheRef.current;
      // Pause network churn during active touch drag / momentum / text selection by
      // returning the cached response inside queryFn and catching up on gesture end,
      // keeping TanStack Query's 15s interval alive across scrolls.
      if (
        !agyManualRefreshRef.current &&
        cached &&
        cached.runId === runId &&
        (
          isScrollInteractionActiveNow() ||
          textSelectingRef.current ||
          isTextInputInteractionActiveNow()
        )
      ) {
        agyProgressDeferredDuringScrollRef.current = true;
        return cached.response;
      }
      agyProgressDeferredDuringScrollRef.current = false;
      const token = requestGuard.begin("agyProgress", { runId });
      const res = await fetchAgyRunProgress({ runId, maxEntries: 8 });
      if (requestGuard.isLatest(token) && currentAgyRunIdRef.current === runId) {
        agyProgressCacheRef.current = { runId, response: res };
      }
      return res;
    },
    enabled: Boolean(agyRunId),
    staleTime: 5_000,
    retry: false,
    refetchInterval: (query) => {
      if (!agyPollingEnabled) {
        return false;
      }
      const latest = query.state.data;
      if (latest && latest.found && latest.run && latest.run.runId === agyRunId && !latest.run.alive) {
        return false;
      }
      return 15_000;
    },
  });
  const rawAgyProgress = agyProgressQuery.data?.found ? (agyProgressQuery.data.run ?? null) : null;
  const agyProgressMemo = useMemo(() => {
    const fp = agyProgressVisualFingerprint(rawAgyProgress);
    if (fp === prevAgyProgressRef.current.fp) {
      return prevAgyProgressRef.current;
    }
    return { fp, value: rawAgyProgress };
  }, [rawAgyProgress]);
  useLayoutEffect(() => {
    prevAgyProgressRef.current = agyProgressMemo;
  }, [agyProgressMemo]);
  const agyProgress = agyProgressMemo.value;

  useLayoutEffect(() => {
    agyProgressRefetchRef.current = agyProgressQuery.refetch;
  }, [agyProgressQuery.refetch]);
  const handleAgyRefresh = useCallback(() => {
    const token = requestGuard.begin("agyManualRefresh");
    agyManualRefreshRef.current = true;
    const req = agyProgressRefetchRef.current?.();
    if (req && typeof req.finally === "function") {
      void req.finally(() => {
        if (requestGuard.isLatestInChannel(token)) {
          agyManualRefreshRef.current = false;
        }
      });
    } else if (requestGuard.isLatestInChannel(token)) {
      agyManualRefreshRef.current = false;
    }
  }, [requestGuard]);

  const handleInputResolved = useCallback(() => {
    scrollRestoreRef.current = {
      ...scrollRestoreRef.current,
      phase: "settled",
      userInteracted: true,
    };
    nearBottomRef.current = true;
    setIsNearBottom(true);
    pendingScrollModeRef.current = "follow";
    inputFocusedRef.current = false;
    answerInputFocusedRef.current = false;
    focusedAnswerInputRef.current = null;
    setInputFocused(false);
    setAnswerInputFocused(false);
    flushDeferredAfterAcceptedMutation();
    const curDetail = streamStateRef.current.detail;
    if (!curDetail || curDetail.inputNeeded.length <= 1) {
      emitClientListSync({
        kind: "input_resolved",
        sessionUri: currentSessionUriRef.current,
      });
    }
    onListRefreshNeededRef.current?.();
  }, [flushDeferredAfterAcceptedMutation]);

  const pendingQueue = useMemo(
    () =>
      reconcilePendingQueue(
        detail?.pendingMessages ?? [],
        pendingQueueState.adding,
        pendingQueueState.removing,
        {
          statusKey: detail?.statusKey ?? null,
          totalTurns: detail?.totalTurns ?? null,
          nowMs: queueClockMs,
        },
      ),
    [
      detail?.pendingMessages,
      detail?.statusKey,
      detail?.totalTurns,
      pendingQueueState.adding,
      pendingQueueState.removing,
      queueClockMs,
    ],
  );
  const pendingDisplayItems = pendingQueue.displayItems;
  const pendingListMaxHeight =
    composerOpen || Boolean(editingPending)
      ? Math.min(Math.round(safeWindowHeight * 0.24), 180)
      : Math.min(Math.round(safeWindowHeight * 0.4), 280);
  const pendingListHeight = Math.min(
    Math.max(112, pendingDisplayItems.length * 116 + 10),
    pendingListMaxHeight,
  );
  const dockedBannerItemCount =
    pendingDisplayItems.length +
    removedPendingRecords.length +
    (!activePreservedEditId ? preservedEdits.length : 0) +
    conflictSnapshots.length;
  useEffect(() => {
    // Reset expanded state whenever visible queue becomes empty (covers both authoritative
    // N -> 0 AND optimistic-only 1 -> 0 rollback/consumption!) so future items start compact.
    if (pendingDisplayItems.length === 0 && pendingListExpanded) {
      setPendingListExpanded(false);
    }
  }, [pendingDisplayItems.length, pendingListExpanded]);

  useEffect(() => {
    if (removedPendingRecords.length <= 1 && removedPendingExpanded) {
      setRemovedPendingExpanded(false);
    }
  }, [removedPendingRecords.length, removedPendingExpanded]);

  // Medium-1 (B7) + Low-4: Single earliest-expiry timer bound strictly to `sessionUri`
  // and the record's expiry timestamp — NEVER killed by visiting a stage chat (`scopeGen`).
  useEffect(() => {
    if (removedPendingRecords.length === 0) return;
    const capturedSessionUri = sessionUri;
    const nowMs = Date.now();
    let earliestExpiryMs = Infinity;
    for (const rec of removedPendingRecords) {
      const exp = rec.removedAtMs + REMOVED_PENDING_RETENTION_MS;
      if (exp < earliestExpiryMs) earliestExpiryMs = exp;
    }
    const delayMs = Math.max(16, earliestExpiryMs - nowMs + 16);
    const timer = setTimeout(() => {
      if (!requestGuard.isMounted() || currentSessionUriRef.current !== capturedSessionUri) return;
      const next = getActiveRemovedPendingRecords(capturedSessionUri, Date.now());
      setRemovedPendingRecords((prev) =>
        prev.length === next.length &&
        prev.every((p, i) => p.id === next[i]?.id && p.removedAtMs === next[i]?.removedAtMs)
          ? prev
          : next,
      );
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [sessionUri, removedPendingRecords, requestGuard]);

  const stageBannerLabel = useMemo(() => {
    if (!isViewingStageChat || !currentChatMeta) return "";
    const matched = partitionedChats.stageChats.find((s) => s.chat.resource === currentChatMeta.resource);
    const turnPrefix = matched?.turnNumber ? `第 ${matched.turnNumber} 轮 · ` : "";
    return `${turnPrefix}${currentChatMeta.title}`;
  }, [isViewingStageChat, currentChatMeta, partitionedChats.stageChats]);

  const defaultChatUriForDetail =
    detail?.defaultChat ||
    detail?.chats?.find((c) => c.isDefault)?.resource ||
    null;
  const activeDetailChatUri = detail?.chatUri ?? selectedChatUri ?? null;
  const isViewingPrimaryChat =
    !defaultChatUriForDetail ||
    !activeDetailChatUri ||
    activeDetailChatUri === defaultChatUriForDetail;
  const failureAckChatUri = isViewingPrimaryChat ? null : activeDetailChatUri;
  const failureAckScopeKey = isViewingPrimaryChat
    ? sessionUri
    : makeReadingPositionKey(sessionUri, activeDetailChatUri);

  const [localAckOverrides, setLocalAckOverrides] = useState<
    Record<string, ClientLocalAckOverride>
  >({});
  const [ackSaving, setAckSaving] = useState(false);

  const currentFailureKey = health?.state === "interrupted" ? (health.failureKey ?? null) : null;
  const currentDetailSummaryModAt = isViewingPrimaryChat
    ? (detail?.sessionModifiedAt ?? detail?.modifiedAt ?? null)
    : null;
  const currentDetailChatModAt = detail?.modifiedAt ?? null;
  const localAckOverride = localAckOverrides[failureAckScopeKey];
  const matchedLocalAckOverride =
    localAckOverride &&
    currentFailureKey &&
    doesClientFailureKeyMatch(
      {
        failureKey: currentFailureKey,
        summaryModifiedAt: currentDetailSummaryModAt,
        chatModifiedAt: currentDetailChatModAt,
      },
      localAckOverride,
    )
      ? localAckOverride
      : null;
  const isFailureAcknowledged = Boolean(
    health?.state === "interrupted" &&
      (matchedLocalAckOverride ? matchedLocalAckOverride.acknowledged : health.acknowledged),
  );

  // Prune stale local ack overrides as soon as an authoritative detail snapshot
  // arrives (e.g. failure cleared, server caught up, or a newer error generation arrived).
  useEffect(() => {
    if (!detail || detail.resource !== sessionUri) return;
    setLocalAckOverrides((prev) => {
      const entry = prev[failureAckScopeKey];
      if (!entry) return prev;
      const h = detail.health;
      const matchesCurrent =
        h?.state === "interrupted" &&
        Boolean(h.failureKey) &&
        doesClientFailureKeyMatch(
          {
            failureKey: h.failureKey,
            summaryModifiedAt: isViewingPrimaryChat
              ? (detail.sessionModifiedAt ?? detail.modifiedAt ?? null)
              : null,
            chatModifiedAt: detail.modifiedAt ?? null,
          },
          entry,
        );
      if (matchesCurrent && Boolean(h?.acknowledged) !== entry.acknowledged) {
        return prev;
      }
      const next = { ...prev };
      delete next[failureAckScopeKey];
      return next;
    });
  }, [detail, sessionUri, failureAckScopeKey, isViewingPrimaryChat]);

  const emitDetailReadSync = useCallback(
    (event: Extract<ClientListSyncEvent, { kind: "read_state" }>) => {
      emittingOwnReadSyncRef.current = true;
      try {
        emitClientListSync(event);
      } finally {
        emittingOwnReadSyncRef.current = false;
      }
    },
    [],
  );

  const setVisitLocalReadOverride = useCallback(
    (targetUri: string, isRead: boolean | null, modifiedAt: string | null = null) => {
      const prev = localReadOverrideStateRef.current;
      let next: { sessionUri: string; isRead: boolean; modifiedAt: string | null } | null;
      if (currentSessionUriRef.current !== targetUri || isRead === null) {
        next = prev && prev.sessionUri === targetUri ? null : prev;
      } else if (
        prev &&
        prev.sessionUri === targetUri &&
        prev.isRead === isRead &&
        prev.modifiedAt === modifiedAt
      ) {
        next = prev;
      } else {
        next = { sessionUri: targetUri, isRead, modifiedAt };
      }
      if (next === prev) return;
      localReadOverrideStateRef.current = next;
      setLocalReadOverrideState(next);
    },
    [],
  );

  useLayoutEffect(() => {
    explicitUnreadInVisitRef.current.clear();
    explicitUnreadRevisionRef.current.clear();
    initialReadCheckedVisitRef.current.clear();
    autoMarkedReadVisitRef.current.clear();
    autoReadFailedVisitRef.current.clear();
    if (localReadOverrideStateRef.current && localReadOverrideStateRef.current.sessionUri !== sessionUri) {
      localReadOverrideStateRef.current = null;
      setLocalReadOverrideState(null);
    }
  }, [sessionUri]);

  useEffect(() => {
    setRemovedAutoRevealedIds({});
    setPreservedListExpanded(false);
    setPreservedBannerActionsOpen(false);
    setConfirmDiscardPreservedId(null);
    setAliasEditorOpen(false);
    setRenameEditorOpen(false);
    setArchiveConfirmOpen(false);
    setSessionMetadataBusy(false);
    let cancelled = false;
    void Promise.resolve(fetchUiStateRef.current({}))
      .then((res) => {
        if (cancelled || !requestGuard.isMounted()) return;
        const alias = res?.state?.sessionAliases?.[sessionUri]?.alias ?? "";
        setSavedSessionAlias(alias);
        setAliasInputText(alias);
        setAliasResetRev((n) => n + 1);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionUri, requestGuard]);

  const activeLocalReadOverride =
    localReadOverrideState?.sessionUri === sessionUri
      ? localReadOverrideState.isRead
      : undefined;

  const effectiveIsRead =
    activeLocalReadOverride !== undefined
      ? activeLocalReadOverride
      : detail && detail.resource === sessionUri
        ? detail.isRead !== false
        : true;

  const matchedLocalReadOverride: ClientLocalReadOverride | null =
    activeLocalReadOverride !== undefined
      ? {
          isRead: activeLocalReadOverride,
          modifiedAt: localReadOverrideState?.modifiedAt ?? null,
        }
      : null;

  // Opening an unread conversation marks it as read automatically ONCE upon initial visit load,
  // while allowing subsequent live host / cross-pane changes (both Read -> Unread and Unread -> Read)
  // to converge cleanly without being undone or clobbered.
  useEffect(() => {
    if (readOnlyDetail || !detail || detail.resource !== sessionUri || !isViewingPrimaryChat) return;
    const hasInFlightToggle = Boolean(inFlightReadToggleSeqRef.current[sessionUri]);

    if (detail.isRead !== false) {
      initialReadCheckedVisitRef.current.add(sessionUri);
      if (
        explicitUnreadInVisitRef.current.has(sessionUri) &&
        explicitUnreadRevisionRef.current.has(sessionUri)
      ) {
        const currentRevisionMs = Date.parse(
          detail.sessionModifiedAt ?? detail.modifiedAt ?? "",
        );
        const unreadRevisionMs = Date.parse(
          explicitUnreadRevisionRef.current.get(sessionUri) ?? "",
        );
        const revisionAdvanced =
          Number.isFinite(currentRevisionMs) &&
          Number.isFinite(unreadRevisionMs) &&
          currentRevisionMs > unreadRevisionMs + 1000;
        if (!revisionAdvanced) {
          return;
        }
        explicitUnreadInVisitRef.current.delete(sessionUri);
        explicitUnreadRevisionRef.current.delete(sessionUri);
      }
      if (!hasInFlightToggle) {
        explicitUnreadInVisitRef.current.delete(sessionUri);
        explicitUnreadRevisionRef.current.delete(sessionUri);
        if (localReadOverrideStateRef.current?.sessionUri === sessionUri) {
          localReadOverrideStateRef.current = null;
          setLocalReadOverrideState(null);
        }
      }
      return;
    }

    if (localReadOverrideState?.sessionUri === sessionUri && localReadOverrideState.isRead === false) {
      initialReadCheckedVisitRef.current.add(sessionUri);
      if (!hasInFlightToggle) {
        // Server snapshot caught up with explicit unread; clear local override so any later
        // native VS Code read (`detail.isRead !== false`) converges immediately.
        localReadOverrideStateRef.current = null;
        setLocalReadOverrideState(null);
      }
      return;
    }

    if (
      initialReadCheckedVisitRef.current.has(sessionUri) ||
      explicitUnreadInVisitRef.current.has(sessionUri) ||
      autoMarkedReadVisitRef.current.has(sessionUri) ||
      autoReadFailedVisitRef.current.has(sessionUri)
    ) {
      return;
    }

    initialReadCheckedVisitRef.current.add(sessionUri);
    autoMarkedReadVisitRef.current.add(sessionUri);
    const targetUri = sessionUri;
    const modAt = detail.sessionModifiedAt ?? detail.modifiedAt ?? null;
    const seq = (readToggleSeqRef.current[targetUri] ?? 0) + 1;
    readToggleSeqRef.current[targetUri] = seq;
    inFlightReadToggleSeqRef.current[targetUri] = seq;
    setVisitLocalReadOverride(targetUri, true, modAt);
    emitDetailReadSync({
      kind: "read_state",
      sessionUri: targetUri,
      isRead: true,
      modifiedAt: modAt,
      inFlight: true,
    });
    const rollbackAutoRead = () => {
      if (inFlightReadToggleSeqRef.current[targetUri] === seq) {
        delete inFlightReadToggleSeqRef.current[targetUri];
      }
      if (!requestGuard.isMounted()) return;
      if (readToggleSeqRef.current[targetUri] !== seq) return;
      autoMarkedReadVisitRef.current.delete(targetUri);
      if (currentSessionUriRef.current === targetUri) {
        autoReadFailedVisitRef.current.add(targetUri);
      }
      setVisitLocalReadOverride(targetUri, null);
      emitDetailReadSync({
        kind: "read_state",
        sessionUri: targetUri,
        isRead: false,
        modifiedAt: modAt,
        inFlight: false,
        rollback: true,
      });
    };
    void Promise.resolve(
      setSessionReadRef.current({
        requestId: `detail-autoread-${seq}-${Date.now()}`,
        sessionUri: targetUri,
        isRead: true,
        hostModifiedAt: modAt,
      }),
    )
      .then((res) => {
        if (inFlightReadToggleSeqRef.current[targetUri] === seq) {
          delete inFlightReadToggleSeqRef.current[targetUri];
        }
        if (!requestGuard.isMounted()) return;
        if (readToggleSeqRef.current[targetUri] !== seq) return;
        if (!res || !res.ok) {
          rollbackAutoRead();
          return;
        }
        if (
          streamStateRef.current.detail?.resource === targetUri &&
          streamStateRef.current.detail.isRead !== false
        ) {
          setVisitLocalReadOverride(targetUri, null);
        }
        emitDetailReadSync({
          kind: "read_state",
          sessionUri: targetUri,
          isRead: true,
          modifiedAt: modAt,
          inFlight: false,
        });
        onListRefreshNeededRef.current?.();
      })
      .catch(() => {
        rollbackAutoRead();
      });
  }, [
    detail,
    sessionUri,
    isViewingPrimaryChat,
    localReadOverrideState,
    readOnlyDetail,
    requestGuard,
    setVisitLocalReadOverride,
    emitDetailReadSync,
  ]);

  const handleToggleReadState = useCallback(() => {
    if (readOnlyDetail) return;
    const targetUri = sessionUri;
    const prevIsRead = effectiveIsRead;
    const nextIsRead = !prevIsRead;
    const modAt = detail?.sessionModifiedAt ?? detail?.modifiedAt ?? null;
    const seq = (readToggleSeqRef.current[targetUri] ?? 0) + 1;
    readToggleSeqRef.current[targetUri] = seq;
    inFlightReadToggleSeqRef.current[targetUri] = seq;
    initialReadCheckedVisitRef.current.add(targetUri);

    if (!nextIsRead) {
      explicitUnreadInVisitRef.current.add(targetUri);
      explicitUnreadRevisionRef.current.set(targetUri, modAt);
      autoReadFailedVisitRef.current.delete(targetUri);
    } else {
      explicitUnreadInVisitRef.current.delete(targetUri);
      explicitUnreadRevisionRef.current.delete(targetUri);
      autoMarkedReadVisitRef.current.add(targetUri);
      autoReadFailedVisitRef.current.delete(targetUri);
    }

    setVisitLocalReadOverride(targetUri, nextIsRead, modAt);
    emitDetailReadSync({
      kind: "read_state",
      sessionUri: targetUri,
      isRead: nextIsRead,
      modifiedAt: modAt,
      inFlight: true,
    });

    const rollbackManualToggle = (errMsg?: string | null) => {
      if (inFlightReadToggleSeqRef.current[targetUri] === seq) {
        delete inFlightReadToggleSeqRef.current[targetUri];
      }
      if (!requestGuard.isMounted()) return;
      if (readToggleSeqRef.current[targetUri] !== seq) return;
      if (currentSessionUriRef.current === targetUri) {
        if (!nextIsRead) {
          explicitUnreadInVisitRef.current.delete(targetUri);
          explicitUnreadRevisionRef.current.delete(targetUri);
        } else if (!prevIsRead) {
          autoMarkedReadVisitRef.current.delete(targetUri);
          autoReadFailedVisitRef.current.add(targetUri);
        }
      }
      setVisitLocalReadOverride(targetUri, prevIsRead, modAt);
      emitDetailReadSync({
        kind: "read_state",
        sessionUri: targetUri,
        isRead: prevIsRead,
        modifiedAt: modAt,
        inFlight: false,
        rollback: true,
      });
      toast.error(errMsg || "保存已读状态失败");
    };

    void Promise.resolve(
      setSessionReadRef.current({
        requestId: `detail-read-${seq}-${Date.now()}`,
        sessionUri: targetUri,
        isRead: nextIsRead,
        hostModifiedAt: modAt,
      }),
    )
      .then((res) => {
        if (inFlightReadToggleSeqRef.current[targetUri] === seq) {
          delete inFlightReadToggleSeqRef.current[targetUri];
        }
        if (!requestGuard.isMounted()) return;
        if (readToggleSeqRef.current[targetUri] !== seq) return;
        if (!res || !res.ok) {
          rollbackManualToggle(res?.error);
          return;
        }
        if (
          streamStateRef.current.detail?.resource === targetUri &&
          (streamStateRef.current.detail.isRead !== false) === nextIsRead
        ) {
          setVisitLocalReadOverride(targetUri, null);
        }
        emitDetailReadSync({
          kind: "read_state",
          sessionUri: targetUri,
          isRead: nextIsRead,
          modifiedAt: modAt,
          inFlight: false,
        });
        toast.show(nextIsRead ? t("list.markedReadToast") : t("list.markedUnreadToast"), {
          variant: "info",
        });
        onListRefreshNeededRef.current?.();
      })
      .catch(() => {
        rollbackManualToggle();
      });
  }, [
    sessionUri,
    effectiveIsRead,
    detail?.sessionModifiedAt,
    detail?.modifiedAt,
    requestGuard,
    t,
    toast,
    readOnlyDetail,
    setVisitLocalReadOverride,
    emitDetailReadSync,
  ]);

  const handleRenameSession = useCallback(() => {
    if (readOnlyDetail) return;
    const targetUri = sessionUri;
    const nextTitle = renameInputText.replace(/[\r\n\t]+/g, " ").trim().slice(0, 160);
    if (!nextTitle || nextTitle === detail?.title || sessionMetadataBusy) return;
    setSessionMetadataBusy(true);
    void Promise.resolve(
      renameSession({
        requestId: `detail-rename-${Date.now()}`,
        sessionUri: targetUri,
        title: nextTitle,
      }),
    )
      .then((res) => {
        if (!requestGuard.isMounted() || currentSessionUriRef.current !== targetUri) return;
        if (!res?.ok) {
          toast.error(res?.error || "重命名失败");
          return;
        }
        setRenameEditorOpen(false);
        toast.show(`已重命名为「${res.title}」`, { variant: "info" });
        onListRefreshNeededRef.current?.();
        bumpNonce();
      })
      .catch(() => {
        if (requestGuard.isMounted()) toast.error("重命名失败");
      })
      .finally(() => {
        if (requestGuard.isMounted()) setSessionMetadataBusy(false);
      });
  }, [bumpNonce, detail?.title, readOnlyDetail, renameInputText, renameSession, requestGuard, sessionMetadataBusy, sessionUri, toast]);

  const handleToggleSessionPinned = useCallback(() => {
    if (readOnlyDetail) return;
    const targetUri = sessionUri;
    if (!detail || sessionMetadataBusy) return;
    const nextIsPinned = !detail.isPinned;
    setSessionMetadataBusy(true);
    void Promise.resolve(
      setSessionPinned({
        requestId: `detail-pin-${Date.now()}`,
        sessionUri: targetUri,
        isPinned: nextIsPinned,
      }),
    )
      .then((res) => {
        if (!requestGuard.isMounted() || currentSessionUriRef.current !== targetUri) return;
        if (!res?.ok) {
          toast.error(res?.error || "保存星标状态失败");
          return;
        }
        toast.show(
          res.hostSynced
            ? (nextIsPinned ? "已在 VS Code 星标" : "已在 VS Code 取消星标")
            : (nextIsPinned
                ? "已加入 Paseo 星标；VS Code 联动扩展未响应"
                : "已取消 Paseo 星标；VS Code 联动扩展未响应"),
          { variant: "info" },
        );
        onListRefreshNeededRef.current?.();
        bumpNonce();
      })
      .catch(() => {
        if (requestGuard.isMounted()) toast.error("保存星标状态失败");
      })
      .finally(() => {
        if (requestGuard.isMounted()) setSessionMetadataBusy(false);
      });
  }, [bumpNonce, detail, readOnlyDetail, requestGuard, sessionMetadataBusy, sessionUri, setSessionPinned, toast]);

  const handleSetSessionArchived = useCallback(() => {
    if (readOnlyDetail) return;
    const targetUri = sessionUri;
    if (!detail || sessionMetadataBusy) return;
    const nextIsArchived = !detail.isArchived;
    setSessionMetadataBusy(true);
    void Promise.resolve(
      setSessionArchived({
        requestId: `detail-archive-${Date.now()}`,
        sessionUri: targetUri,
        isArchived: nextIsArchived,
      }),
    )
      .then((res) => {
        if (!requestGuard.isMounted() || currentSessionUriRef.current !== targetUri) return;
        if (!res?.ok) {
          toast.error(res?.error || "保存归档状态失败");
          return;
        }
        setArchiveConfirmOpen(false);
        toast.show(nextIsArchived ? "已归档，并同步到 VS Code" : "已从归档恢复", {
          variant: "info",
        });
        onListRefreshNeededRef.current?.();
        bumpNonce();
      })
      .catch(() => {
        if (requestGuard.isMounted()) toast.error("保存归档状态失败");
      })
      .finally(() => {
        if (requestGuard.isMounted()) setSessionMetadataBusy(false);
      });
  }, [bumpNonce, detail, readOnlyDetail, requestGuard, sessionMetadataBusy, sessionUri, setSessionArchived, toast]);

  const handleSaveSessionAlias = useCallback(
    (nextAliasRaw: string | null) => {
      const targetUri = sessionUri;
      const cleaned =
        typeof nextAliasRaw === "string"
          ? nextAliasRaw.replace(/[\r\n\t]+/g, " ").trim().slice(0, 28)
          : "";
      void Promise.resolve(
        saveUiStateRef.current({
          sessionAlias: {
            sessionUri: targetUri,
            alias: cleaned || null,
          },
        }),
      )
        .then((res) => {
          if (!requestGuard.isMounted() || currentSessionUriRef.current !== targetUri) return;
          if (res && res.saved === false) {
            toast.error(res.error || "保存推送别名失败");
            return;
          }
          setSavedSessionAlias(cleaned);
          setAliasInputText(cleaned);
          setAliasResetRev((n) => n + 1);
          setAliasEditorOpen(false);
          toast.show(cleaned ? `已设置手机推送代号「${cleaned}」` : "已清除推送代号（仅显示短 ID）", {
            variant: "info",
          });
        })
        .catch(() => {
          if (requestGuard.isMounted()) {
            toast.error("保存推送别名失败");
          }
        });
    },
    [sessionUri, requestGuard, toast],
  );

  useEffect(() => {
    if (!detail || detail.resource !== sessionUri || !isViewingPrimaryChat) return;
    syncCachedListSnapshotFromPrimaryDetail(
      detail,
      matchedLocalAckOverride,
      matchedLocalReadOverride,
    );
  }, [detail, sessionUri, isViewingPrimaryChat, matchedLocalAckOverride, matchedLocalReadOverride]);

  useEffect(() => {
    return subscribeClientListSync((ev) => {
      if (!requestGuard.isMounted()) return;
      if (ev.kind === "read_state") {
        if (emittingOwnReadSyncRef.current) return;
        if (ev.sessionUri !== currentSessionUriRef.current) {
          explicitUnreadInVisitRef.current.delete(ev.sessionUri);
          explicitUnreadRevisionRef.current.delete(ev.sessionUri);
          initialReadCheckedVisitRef.current.delete(ev.sessionUri);
          autoMarkedReadVisitRef.current.delete(ev.sessionUri);
          autoReadFailedVisitRef.current.delete(ev.sessionUri);
          delete inFlightReadToggleSeqRef.current[ev.sessionUri];
          if (localReadOverrideStateRef.current?.sessionUri === ev.sessionUri) {
            localReadOverrideStateRef.current = null;
            setLocalReadOverrideState(null);
          }
          return;
        }
        if (ev.inFlight === false && !ev.rollback) {
          delete inFlightReadToggleSeqRef.current[ev.sessionUri];
          if (
            streamStateRef.current.detail?.resource === ev.sessionUri &&
            (streamStateRef.current.detail.isRead !== false) === ev.isRead
          ) {
            setVisitLocalReadOverride(ev.sessionUri, null);
          }
          return;
        }
        const nextSeq = (readToggleSeqRef.current[ev.sessionUri] ?? 0) + 1;
        readToggleSeqRef.current[ev.sessionUri] = nextSeq;
        if (ev.inFlight) {
          inFlightReadToggleSeqRef.current[ev.sessionUri] = nextSeq;
        } else {
          delete inFlightReadToggleSeqRef.current[ev.sessionUri];
        }
        initialReadCheckedVisitRef.current.add(ev.sessionUri);
        if (ev.rollback) {
          if (ev.isRead) {
            explicitUnreadInVisitRef.current.delete(ev.sessionUri);
            explicitUnreadRevisionRef.current.delete(ev.sessionUri);
          } else {
            autoMarkedReadVisitRef.current.delete(ev.sessionUri);
            autoReadFailedVisitRef.current.add(ev.sessionUri);
          }
          setVisitLocalReadOverride(ev.sessionUri, ev.isRead, ev.modifiedAt ?? null);
          return;
        }
        if (!ev.isRead) {
          explicitUnreadInVisitRef.current.add(ev.sessionUri);
          explicitUnreadRevisionRef.current.set(ev.sessionUri, ev.modifiedAt ?? null);
          autoReadFailedVisitRef.current.delete(ev.sessionUri);
        } else {
          explicitUnreadInVisitRef.current.delete(ev.sessionUri);
          explicitUnreadRevisionRef.current.delete(ev.sessionUri);
          autoMarkedReadVisitRef.current.add(ev.sessionUri);
          autoReadFailedVisitRef.current.delete(ev.sessionUri);
        }
        setVisitLocalReadOverride(ev.sessionUri, ev.isRead, ev.modifiedAt ?? null);
        return;
      }
      if (ev.sessionUri !== currentSessionUriRef.current) return;
      if (ev.kind !== "ack_failure") return;
      setLocalAckOverrides((prev) => {
        const existing = prev[ev.sessionUri];
        if (
          existing &&
          existing.failureKey === ev.failureKey &&
          existing.acknowledged === ev.acknowledged &&
          (existing.summaryModifiedAt ?? null) === (ev.summaryModifiedAt ?? null) &&
          (existing.chatModifiedAt ?? null) === (ev.chatModifiedAt ?? null)
        ) {
          return prev;
        }
        return {
          ...prev,
          [ev.sessionUri]: {
            failureKey: ev.failureKey,
            summaryModifiedAt: ev.summaryModifiedAt ?? null,
            chatModifiedAt: ev.chatModifiedAt ?? null,
            acknowledged: ev.acknowledged,
          },
        };
      });
    });
  }, [requestGuard]);

  const handleToggleFailureAck = useCallback(
    (nextAck: boolean) => {
      if (!currentFailureKey || ackSaving) return;
      const targetSessionUri = sessionUri;
      const targetChatUri = failureAckChatUri;
      const targetScopeKey = failureAckScopeKey;
      const targetIsPrimary = isViewingPrimaryChat;
      const targetFailureKey = currentFailureKey;
      const targetChatModAt = detail?.modifiedAt ?? null;
      const targetSummaryModAt = targetIsPrimary
        ? (detail?.sessionModifiedAt ?? detail?.modifiedAt ?? null)
        : null;
      setLocalAckOverrides((prev) => ({
        ...prev,
        [targetScopeKey]: {
          failureKey: targetFailureKey,
          summaryModifiedAt: targetSummaryModAt,
          chatModifiedAt: targetChatModAt,
          acknowledged: nextAck,
        },
      }));
      if (targetIsPrimary) {
        emitClientListSync({
          kind: "ack_failure",
          sessionUri: targetSessionUri,
          failureKey: targetFailureKey,
          summaryModifiedAt: targetSummaryModAt,
          chatModifiedAt: targetChatModAt,
          acknowledged: nextAck,
        });
      }
      setAckSaving(true);
      void Promise.resolve(
        saveUiStateRef.current({
          acknowledgedFailure: {
            sessionUri: targetSessionUri,
            ...(targetChatUri ? { chatUri: targetChatUri } : {}),
            record: nextAck
              ? {
                  failureKey: targetFailureKey,
                  summaryModifiedAt: targetSummaryModAt,
                  chatModifiedAt: targetChatModAt,
                  acknowledgedAt: new Date().toISOString(),
                }
              : null,
          },
        }),
      )
        .then((res) => {
          if (!requestGuard.isMounted()) return;
          if (res && res.saved === false) {
            setLocalAckOverrides((prev) => ({
              ...prev,
              [targetScopeKey]: {
                failureKey: targetFailureKey,
                summaryModifiedAt: targetSummaryModAt,
                chatModifiedAt: targetChatModAt,
                acknowledged: !nextAck,
              },
            }));
            if (targetIsPrimary) {
              emitClientListSync({
                kind: "ack_failure",
                sessionUri: targetSessionUri,
                failureKey: targetFailureKey,
                summaryModifiedAt: targetSummaryModAt,
                chatModifiedAt: targetChatModAt,
                acknowledged: !nextAck,
                rollback: true,
              });
            }
            toast.error(res.error || "保存确认状态失败");
          } else {
            toast.show(
              nextAck ? "已消除历史错误红标（新错误仍会提醒）" : "已恢复历史错误红标提示",
              { variant: "info" },
            );
            if (targetIsPrimary) {
              onListRefreshNeededRef.current?.();
            }
          }
        })
        .catch(() => {
          if (!requestGuard.isMounted()) return;
          setLocalAckOverrides((prev) => ({
            ...prev,
            [targetScopeKey]: {
              failureKey: targetFailureKey,
              summaryModifiedAt: targetSummaryModAt,
              chatModifiedAt: targetChatModAt,
              acknowledged: !nextAck,
            },
          }));
          if (targetIsPrimary) {
            emitClientListSync({
              kind: "ack_failure",
              sessionUri: targetSessionUri,
              failureKey: targetFailureKey,
              summaryModifiedAt: targetSummaryModAt,
              chatModifiedAt: targetChatModAt,
              acknowledged: !nextAck,
              rollback: true,
            });
          }
          toast.error("保存确认状态失败");
        })
        .finally(() => {
          if (requestGuard.isMounted()) setAckSaving(false);
        });
    },
    [
      ackSaving,
      currentFailureKey,
      detail?.modifiedAt,
      detail?.sessionModifiedAt,
      failureAckChatUri,
      failureAckScopeKey,
      isViewingPrimaryChat,
      requestGuard,
      sessionUri,
      toast,
    ],
  );

  const effectiveToneColor =
    statusKey === "error" && isFailureAcknowledged ? theme.colors.foregroundMuted : toneColor;

  const isHealthAlert = Boolean(
    health &&
      (health.state === "stalled" ||
        health.state === "stalled_client_tool" ||
        (health.state === "interrupted" && !isFailureAcknowledged)),
  );
  const isHealthToolNeutral = Boolean(
    health &&
      (health.state === "tool_running" ||
        health.state === "tool_long_running" ||
        health.state === "background_waiting" ||
        health.state === "delegated_running") &&
      health.label,
  );
  const showHealthToolCard = Boolean(
    health &&
      (health.state === "tool_running" ||
        health.state === "tool_long_running" ||
        health.state === "background_waiting") &&
      health.label,
  );

  const uncertainSendBannerNode = uncertainSend ? (
    <View style={styles.alertInfoCard} testID="vsc-send-uncertain-banner">
      <Text style={styles.alertTitle}>
        {uncertainSend.phase === "checking"
          ? "发送状态待确认（正在核对宿主回执）"
          : "发送状态未确认（未自动重发，草稿已保留）"}
      </Text>
      <Text style={styles.alertText}>
        {uncertainSend.phase === "checking"
          ? "连接波动导致发送回执中断，正在只读核对 VS Code 是否已接收该追问；草稿已安全保留，不会自动重发。"
          : "暂未观察到 VS Code 接收回执；为避免重复发送，系统未自动重发，草稿已完整保留。若对话中尚未出现该消息，可结束核对后手动重发。"}
      </Text>
      <View style={styles.confirmRow}>
        <Pressable
          accessibilityRole="button"
          testID="vsc-send-uncertain-cancel"
          style={styles.btn}
          onPress={handleCancelUncertainSend}
        >
          <Text style={styles.btnText}>结束核对（保留草稿）</Text>
        </Pressable>
      </View>
    </View>
  ) : null;

  const headerPadPx = compact ? 12 : 18;
  const effectiveCollapsedBarWidth =
    collapsedBarWidth !== null && collapsedBarWidth > 0
      ? collapsedBarWidth
      : Math.max(240, safeWindowWidth - headerPadPx * 2);
  const collapsedLayout = useMemo(
    () =>
      computeCollapsedHeaderLayout({
        barWidth: effectiveCollapsedBarWidth,
        hasBack: Boolean(onBack || onToggleListPane),
        hasInputBadge: Boolean(detail && detail.inputNeeded.length > 0),
        inputCount: detail?.inputNeeded.length ?? 0,
        hasHealthAlert: Boolean(isHealthAlert && health),
        healthLabel: health?.label ?? null,
        isTurnRunning,
        compact,
      }),
    [
      effectiveCollapsedBarWidth,
      onBack,
      onToggleListPane,
      detail?.inputNeeded.length,
      isHealthAlert,
      health?.label,
      isTurnRunning,
      compact,
    ],
  );
  const handleCollapsedBarLayout = useCallback(
    (e: { nativeEvent?: { layout?: { width?: number } } }) => {
      const w = e?.nativeEvent?.layout?.width;
      if (typeof w === "number" && Number.isFinite(w) && w > 0) {
        setCollapsedBarWidth((prev) => (prev !== null && Math.abs(prev - w) < 1 ? prev : w));
      }
    },
    [],
  );

  // On mobile (`compact`), collapse the entire low-frequency action row (Preview/Source,
  // Stages, Refresh, Jump-to-Bottom) into `⋯` so the expanded header stays spacious and
  // uncluttered at all phone widths (320..430px), keeping only Back, Title, running Stop, and `⋯`.
  const showInlineStagesToggle = !compact && partitionedChats.stageChats.length > 0;
  const showExpandedBackLabel = !(compact && isTurnRunning && Boolean(onBack) && safeWindowWidth < 350);
  const moreMenuAccessibilityLabel =
    compact && partitionedChats.stageChats.length > 0
      ? viewMode === "raw"
        ? `更多操作（当前：源码模式，含 ${partitionedChats.stageChats.length} 个子阶段）`
        : `更多操作（当前：预览模式，含 ${partitionedChats.stageChats.length} 个子阶段）`
      : viewMode === "raw"
        ? "更多操作（当前：源码模式）"
        : "更多操作（当前：预览模式）";

  const followUpThinkingCount = selectedModelObj?.thinkingLevels.length ?? 0;
  const followUpCompactChrome = resolveOverlayCompactChrome({
    containerHeight: kavViewportHeight,
    windowHeight: safeWindowHeight,
    keyboardActive: isKeyboardActive,
    compact,
  });
  // In extreme landscape/ultra-short keyboard containers (< ~164px) where single-row
  // thinking chips would leave < 50px for model options, temporarily hide thinking chips
  // so at least one full model row remains visible and tappable.
  const hideFollowUpThinkingChipsForSpace =
    followUpCompactChrome &&
    kavViewportHeight > 60 &&
    followUpThinkingCount > 0 &&
    kavViewportHeight -
      8 -
      computeFollowUpPickerChromeHeight({
        thinkingLevelsCount: followUpThinkingCount,
        showThinkingUnavailableNote: false,
        viewportWidth: safeWindowWidth,
        compact,
        compactChrome: true,
      }) <
      50;
  const showFollowUpThinkingUnavailableNote =
    Boolean(selectedModelObj && followUpThinkingCount === 0) &&
    mobileDensity === "conservative" &&
    !followUpCompactChrome &&
    !(compact && kavViewportHeight > 60 && kavViewportHeight < 420);
  const followUpSheetBottomOffset = computeOverlaySheetBottomOffset({
    compact,
    keyboardVisible,
    compactChrome: followUpCompactChrome,
    bottomSafeAreaPx: resolveBottomSafeAreaPadding({
      compact,
      keyboardActive: keyboardVisible,
      hostBottomInset: bottomInset,
      fallbackCompact: safeWindowHeight >= 800 ? 34 : 14,
    }),
    footerPresentBelow: false,
  });
  const followUpRowHeight =
    mobileDensity === "compact"
      ? 46
      : followUpCompactChrome
        ? 46
        : mobileDensity === "balanced"
          ? 52
          : 54;
  const followupModelMetrics = useMemo(
    () =>
      computeOverlaySheetMetrics({
        containerHeight: kavViewportHeight,
        windowHeight: safeWindowHeight,
        keyboardActive: isKeyboardActive,
        compact,
        itemCount:
          filteredModels.length +
          (followUpCompactChrome ? 0 : modelGroups.length) +
          (mobileDensity === "conservative" &&
          composeOptionsQuery.data?.modelPreferencesWarning
            ? 1
            : 0),
        rowHeight: followUpRowHeight,
        chromeHeight: computeFollowUpPickerChromeHeight({
          thinkingLevelsCount: followUpThinkingCount,
          showThinkingUnavailableNote: showFollowUpThinkingUnavailableNote,
          viewportWidth: safeWindowWidth,
          compact,
          compactChrome: followUpCompactChrome,
          hideThinkingChips: hideFollowUpThinkingChipsForSpace,
        }),
        verticalMargin:
          followUpCompactChrome || keyboardVisible
            ? 8
            : Math.max(18, followUpSheetBottomOffset + 10),
        maxListHeightCap: compact ? (isKeyboardActive ? 240 : 320) : 340,
      }),
    [
      kavViewportHeight,
      safeWindowHeight,
      safeWindowWidth,
      isKeyboardActive,
      keyboardVisible,
      compact,
      filteredModels.length,
      modelGroups.length,
      composeOptionsQuery.data?.modelPreferencesWarning,
      mobileDensity,
      followUpRowHeight,
      followUpThinkingCount,
      followUpCompactChrome,
      hideFollowUpThinkingChipsForSpace,
      showFollowUpThinkingUnavailableNote,
      followUpSheetBottomOffset,
    ],
  );
  const isFollowUpListScrollable =
    (filteredModels.length + (followUpCompactChrome ? 0 : modelGroups.length) +
      (mobileDensity === "conservative" &&
      composeOptionsQuery.data?.modelPreferencesWarning
        ? 1
        : 0)) *
      followUpRowHeight > followupModelMetrics.listHeight;
  const stagesDrawerMaxHeight = useMemo(
    () =>
      computeTopDrawerMaxHeight({
        containerHeight: kavViewportHeight,
        windowHeight: safeWindowHeight,
        keyboardActive: isKeyboardActive,
        capPx: 240,
      }),
    [kavViewportHeight, safeWindowHeight, isKeyboardActive],
  );
  const toolbarMoreMaxHeight = useMemo(
    () =>
      computeTopDrawerMaxHeight({
        containerHeight: kavViewportHeight,
        windowHeight: safeWindowHeight,
        keyboardActive: isKeyboardActive,
        capPx: 260,
      }),
    [kavViewportHeight, safeWindowHeight, isKeyboardActive],
  );

  return (
    <View ref={containerRef} onLayout={onContainerLayout} style={styles.container} testID="vsc-chat-detail">
      <Animated.View
        testID="vsc-header-motion-shell"
        style={
          headerMotion.shellAnimatedStyle
            ? [
                styles.headerShell,
                headerMotion.shellAnimatedStyle,
                landscapeFocusComposer ? { display: "none" } : null,
              ]
            : [
                styles.headerShell,
                landscapeFocusComposer ? { display: "none" } : null,
              ]
        }
      >
      <OverlayDismissRegion
        active={hasActiveTransientOverlay}
        onDismiss={dismissFloatingOverlays}
        onLayout={headerCollapsed ? headerMotion.onCollapsedLayout : headerMotion.onExpandedLayout}
        regionTestID="vsc-header-dismiss-area"
        style={[styles.header, headerCollapsed ? styles.headerCollapsed : null]}
      >
        <Animated.View
          style={[
            !headerCollapsed ? styles.headerExpandedContent : null,
            headerMotion.contentAnimatedStyle ?? undefined,
          ]}
        >
        {headerCollapsed ? (
          <View
            onLayout={handleCollapsedBarLayout}
            style={[styles.collapsedBar, { gap: collapsedLayout.gap }]}
            testID="vsc-header-collapsed-bar"
          >
            {!compact && onToggleListPane && listPaneCollapsed !== null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  listPaneToggleDisabled
                    ? "当前宽度不足以展开对话列表"
                    : listPaneCollapsed
                      ? "展开对话列表"
                      : "收起对话列表"
                }
                accessibilityState={{
                  expanded: !listPaneCollapsed,
                  disabled: listPaneToggleDisabled,
                }}
                testID={
                  listPaneCollapsed
                    ? "vsc-chat-list-expand"
                    : "vsc-chat-list-collapse"
                }
                disabled={listPaneToggleDisabled}
                style={[
                  styles.collapsedBackBtn,
                  { paddingHorizontal: 0 },
                  listPaneToggleDisabled ? styles.btnDisabled : null,
                ]}
                onPress={onToggleListPane}
              >
                <Icon
                  name={listPaneCollapsed ? "ChevronRight" : "ChevronLeft"}
                  size={16}
                  color={theme.colors.foreground}
                />
              </Pressable>
            ) : null}
            {onBack ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回对话列表"
                testID="vsc-detail-back"
                style={[
                  styles.collapsedBackBtn,
                  !collapsedLayout.showBackLabel ? { paddingHorizontal: 0 } : null,
                ]}
                onPress={() => {
                  flushReadingPositionRef.current({ immediate: true });
                  flushPendingChatDraft();
                  onBack();
                }}
              >
                <Icon name="ChevronLeft" size={16} color={theme.colors.foreground} />
                {collapsedLayout.showBackLabel ? <Text style={styles.backText}>列表</Text> : null}
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                shortWideKeyboard
                  ? "输入中，先收起键盘可展开标题"
                  : shortWideViewport
                    ? `${title}；展开完整标题，不移动阅读位置`
                  : "回到顶部并展开顶部详情栏"
              }
              accessibilityState={{
                expanded: false,
                disabled: shortWideKeyboard,
              }}
              disabled={shortWideKeyboard}
              testID="vsc-header-expand-toggle"
              style={[
                styles.collapsedExpandBtn,
                { overflow: "hidden", gap: collapsedLayout.gap },
                shortWideKeyboard ? { opacity: 0.72 } : null,
              ]}
              onPress={
                shortWideViewport
                  ? handleExpandHeaderInPlace
                  : handleExpandHeaderToTop
              }
            >
              <View style={[styles.statusDot, { backgroundColor: effectiveToneColor, flexShrink: 0 }]} />
              {shortWideViewport ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    minWidth: 0,
                  }}
                >
                  <Text
                    style={[
                      styles.collapsedExpandHintText,
                      { color: theme.colors.foregroundMuted },
                    ]}
                    numberOfLines={1}
                  >
                    {isKeyboardActive ? "输入中" : "展开标题"}
                  </Text>
                  {!isKeyboardActive ? (
                    <Icon name="ChevronUp" size={13} color={theme.colors.foregroundMuted} />
                  ) : null}
                </View>
              ) : (
                <Text
                  style={[styles.title, styles.titleCollapsed, { flex: 1, minWidth: 44 }]}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                >
                  {title}
                </Text>
              )}
              {detail && detail.inputNeeded.length > 0 ? (
                <View
                  testID="vsc-header-collapsed-input-badge"
                  accessibilityLabel={`有 ${detail.inputNeeded.length} 项待处理`}
                  style={[
                    styles.statusBadge,
                    {
                      borderColor: theme.colors.statusWarning,
                      flexShrink: 0,
                      paddingHorizontal:
                        collapsedLayout.badgeMode === "full"
                          ? 7
                          : collapsedLayout.badgeMode === "compact"
                            ? 5
                            : 5,
                    },
                  ]}
                >
                  {collapsedLayout.badgeMode === "dot" ? (
                    <Text
                      style={[
                        styles.statusBadgeText,
                        { color: theme.colors.statusWarning, fontSize: 11 },
                      ]}
                      numberOfLines={1}
                    >
                      {detail.inputNeeded.length}
                    </Text>
                  ) : (
                    <Text
                      style={[styles.statusBadgeText, { color: theme.colors.statusWarning }]}
                      numberOfLines={1}
                    >
                      {collapsedLayout.badgeMode === "compact"
                        ? `待${detail.inputNeeded.length}`
                        : `需处理 ${detail.inputNeeded.length}`}
                    </Text>
                  )}
                </View>
              ) : null}
              {isHealthAlert && health ? (
                <View
                  testID="vsc-header-health-badge"
                  accessibilityLabel={health.label}
                  style={[
                    styles.statusBadge,
                    {
                      borderColor:
                        health.state === "interrupted"
                          ? theme.colors.statusDanger
                          : theme.colors.statusWarning,
                      flexShrink: 0,
                      paddingHorizontal:
                        collapsedLayout.badgeMode === "full"
                          ? 7
                          : collapsedLayout.badgeMode === "compact"
                            ? 5
                            : 5,
                    },
                  ]}
                >
                  {collapsedLayout.badgeMode === "dot" ? (
                    <Icon
                      name="AlertTriangle"
                      size={12}
                      color={
                        health.state === "interrupted"
                          ? theme.colors.statusDanger
                          : theme.colors.statusWarning
                      }
                    />
                  ) : (
                    <Text
                      style={[
                        styles.statusBadgeText,
                        {
                          color:
                            health.state === "interrupted"
                              ? theme.colors.statusDanger
                              : theme.colors.statusWarning,
                        },
                      ]}
                      numberOfLines={1}
                    >
                      {collapsedLayout.badgeMode === "compact"
                        ? health.state === "interrupted"
                          ? "中断"
                          : "停滞"
                        : health.label}
                    </Text>
                  )}
                </View>
              ) : null}
            </Pressable>
            {!landscapeAdaptiveKeyboard ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="回到顶部并展开顶部详情栏"
                accessibilityState={{ expanded: false }}
                style={[
                  styles.collapsedExpandHint,
                  !collapsedLayout.showExpandLabel ? { paddingHorizontal: 0 } : null,
                ]}
                testID="vsc-header-expand-btn"
                onPress={handleExpandHeaderToTop}
              >
                <Icon name="ChevronUp" size={15} color={theme.colors.foregroundMuted} />
                {collapsedLayout.showExpandLabel ? (
                  <Text style={styles.collapsedExpandHintText} numberOfLines={1}>
                    回顶
                  </Text>
                ) : null}
              </Pressable>
            ) : null}
            <View
              style={[styles.toolActions, { flexShrink: 0, gap: collapsedLayout.gap }]}
              testID="vsc-collapsed-toolbar-actions"
            >
              {shortWideKeyboard &&
              !confirmingRemovePending &&
              dockedBannerItemCount > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`收起键盘并查看 ${dockedBannerItemCount} 项排队或恢复内容`}
                  testID="vsc-short-landscape-pending"
                  style={[
                    styles.compactToolbarBtn,
                    {
                      minWidth: MIN_TOUCH_TARGET,
                      minHeight: MIN_TOUCH_TARGET,
                      flexDirection: "row",
                      gap: 3,
                    },
                  ]}
                  onPress={() => {
                    handleDismissKeyboard();
                    if (pendingDisplayItems.length > 0) {
                      setPendingListExpanded(true);
                    }
                  }}
                >
                  <Icon name="ListPlus" size={15} color={theme.colors.accent} />
                  <Text
                    style={{
                      color: theme.colors.accent,
                      fontSize: 11,
                      fontWeight: "700",
                    }}
                  >
                    {dockedBannerItemCount}
                  </Text>
                </Pressable>
              ) : null}
              {isKeyboardActive ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="收起键盘"
                  testID="vsc-detail-dismiss-keyboard"
                  style={[styles.compactToolbarBtn, { minWidth: MIN_TOUCH_TARGET }]}
                  onPress={handleDismissKeyboard}
                >
                  <KeyboardDismissIcon color={theme.colors.foreground} />
                </Pressable>
              ) : null}
              {chatFileCount > 0 && !landscapeAdaptiveKeyboard ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    chatFilesQuery.data
                      ? t("detail.filesButton", { count: loadedChatFileCount })
                      : "查看本对话文件"
                  }
                  testID="vsc-chat-files-chip"
                  style={[
                    styles.compactToolbarBtn,
                    { paddingHorizontal: 7, gap: 3, flexDirection: "row", alignItems: "center" },
                  ]}
                  onPress={() => setChatFilesSheetOpen(true)}
                >
                  <Icon name="Paperclip" size={14} color={theme.colors.foreground} />
                  <Text style={styles.btnText} numberOfLines={1}>{chatFileCountLabel}</Text>
                </Pressable>
              ) : null}
              {!readOnlyDetail && isTurnRunning ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="停止当前回复"
                  testID="vsc-detail-stop"
                  style={[
                    styles.compactToolbarBtn,
                    styles.btnDanger,
                    !collapsedLayout.showStopLabel
                      ? { paddingHorizontal: 0, minWidth: MIN_TOUCH_TARGET }
                      : null,
                  ]}
                  onPress={() => {
                    overlay.open("confirmStop");
                  }}
                >
                  <Icon name="Square" size={13} color={theme.colors.statusDanger} />
                  {collapsedLayout.showStopLabel ? (
                    <Text style={styles.btnDangerText} numberOfLines={1}>停止</Text>
                  ) : null}
                </Pressable>
              ) : null}
              {!compact && !shortWideViewport ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="刷新对话详情"
                    testID="vsc-detail-refresh"
                    style={styles.compactToolbarBtn}
                    onPress={() => {
                      dismissFloatingOverlays();
                      bumpNonce();
                    }}
                  >
                    <Icon name="RefreshCw" size={15} color={theme.colors.foreground} />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="滚动到最新回复"
                    testID="vsc-detail-scroll-bottom"
                    style={styles.compactToolbarBtn}
                    onPress={() => {
                      dismissFloatingOverlays();
                      handleJumpToLatest();
                    }}
                  >
                    <Icon name="ChevronDown" size={15} color={theme.colors.foreground} />
                  </Pressable>
                </>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={moreMenuAccessibilityLabel}
                accessibilityHint="切换预览或源码模式及其他操作"
                accessibilityState={{ expanded: isToolbarMoreVisible }}
                testID="vsc-toolbar-more"
                style={[
                  styles.compactToolbarBtn,
                  isToolbarMoreVisible ? styles.nestedChipActive : null,
                ]}
                onPress={() => {
                  if (!isToolbarMoreVisible) {
                    setPendingListExpanded(false);
                  }
                  overlay.toggle("toolbarMore");
                }}
              >
                <Text style={styles.moreIconText} numberOfLines={1}>⋯</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <>
            <View style={styles.headerTop} testID="vsc-detail-header-top">
              {!compact && onToggleListPane && listPaneCollapsed !== null ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    listPaneToggleDisabled
                      ? "当前宽度不足以展开对话列表"
                      : listPaneCollapsed
                        ? "展开对话列表"
                        : "收起对话列表"
                  }
                  accessibilityState={{
                    expanded: !listPaneCollapsed,
                    disabled: listPaneToggleDisabled,
                  }}
                  testID={
                    listPaneCollapsed
                      ? "vsc-chat-list-expand"
                      : "vsc-chat-list-collapse"
                  }
                  disabled={listPaneToggleDisabled}
                  style={[
                    styles.backBtn,
                    { paddingHorizontal: 0 },
                    listPaneToggleDisabled ? styles.btnDisabled : null,
                  ]}
                  onPress={onToggleListPane}
                >
                  <Icon
                    name={listPaneCollapsed ? "ChevronRight" : "ChevronLeft"}
                    size={18}
                    color={theme.colors.foreground}
                  />
                </Pressable>
              ) : null}
              {onBack ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="返回对话列表"
                  testID="vsc-detail-back"
                  style={[
                    styles.backBtn,
                    !showExpandedBackLabel ? { paddingHorizontal: 0 } : null,
                  ]}
                  onPress={() => {
                    flushReadingPositionRef.current({ immediate: true });
                    flushPendingChatDraft();
                    onBack();
                  }}
                >
                  <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
                  {showExpandedBackLabel ? <Text style={styles.backText}>列表</Text> : null}
                </Pressable>
              ) : null}
              {shortWideViewport && headerManualExpand ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="收起完整标题"
                  testID="vsc-header-collapse-title"
                  style={[styles.backBtn, { paddingHorizontal: 8 }]}
                  onPress={() => setHeaderManualExpand(false)}
                >
                  <Icon name="ChevronDown" size={17} color={theme.colors.foreground} />
                  <Text style={styles.backText}>收起标题</Text>
                </Pressable>
              ) : null}
              <View style={styles.titleWrap}>
                <SelectableOutputText
                  text={title}
                  selectionColor={theme.colors.accent}
                  onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                  style={styles.title}
                  numberOfLines={2}
                />
              </View>
              <View style={[styles.toolActions, { flexShrink: 0 }]} testID="vsc-detail-toolbar-actions">
                {chatFileCount > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      chatFilesQuery.data
                        ? t("detail.filesButton", { count: loadedChatFileCount })
                        : "查看本对话文件"
                    }
                    testID="vsc-chat-files-chip"
                    style={[
                      compact ? styles.compactToolbarBtn : styles.btn,
                      { paddingHorizontal: 8, flexDirection: "row", alignItems: "center", gap: 4 },
                    ]}
                    onPress={() => setChatFilesSheetOpen(true)}
                  >
                    <Icon name="Paperclip" size={14} color={theme.colors.foreground} />
                    <Text style={styles.btnText} numberOfLines={1}>{chatFileCountLabel}</Text>
                  </Pressable>
                ) : null}
                {showInlineStagesToggle ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`查看子阶段记录 (${partitionedChats.stageChats.length})`}
                    accessibilityState={{ expanded: isStagesDrawerVisible }}
                    testID="vsc-stages-toggle"
                    style={[
                      styles.btn,
                      isStagesDrawerVisible ? styles.nestedChipActive : null,
                    ]}
                    onPress={() => {
                      overlay.toggle("stagesDrawer");
                    }}
                  >
                    <Icon name="GitBranch" size={15} color={theme.colors.foreground} />
                    <Text style={styles.btnText} numberOfLines={1}>
                      {`阶段 (${partitionedChats.stageChats.length})`}
                    </Text>
                  </Pressable>
                ) : null}

                {!compact ? (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={effectiveIsRead ? "将本对话标为未读" : "将本对话标为已读"}
                      testID="vsc-detail-toggle-read"
                      disabled={readOnlyDetail}
                      style={[styles.btn, readOnlyDetail ? styles.btnDisabled : null]}
                      onPress={() => {
                        dismissFloatingOverlays();
                        handleToggleReadState();
                      }}
                    >
                      <Icon
                        name={effectiveIsRead ? "Mail" : "MailOpen"}
                        size={15}
                        color={effectiveIsRead ? theme.colors.foreground : theme.colors.accent}
                      />
                      <Text
                        style={[
                          styles.btnText,
                          !effectiveIsRead ? { color: theme.colors.accent } : null,
                        ]}
                        numberOfLines={1}
                      >
                        {effectiveIsRead ? t("detail.markUnread") : t("detail.markRead")}
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="刷新对话详情"
                      testID="vsc-detail-refresh"
                      style={styles.btn}
                      onPress={() => {
                        dismissFloatingOverlays();
                        bumpNonce();
                      }}
                    >
                      <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
                      <Text style={styles.btnText} numberOfLines={1}>刷新</Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="滚动到最新回复"
                      testID="vsc-detail-scroll-bottom"
                      style={styles.btn}
                      onPress={() => {
                        dismissFloatingOverlays();
                        handleJumpToLatest();
                      }}
                    >
                      <Icon name="ChevronDown" size={16} color={theme.colors.foreground} />
                      <Text style={styles.btnText} numberOfLines={1}>底部</Text>
                    </Pressable>
                  </>
                ) : null}

                {!readOnlyDetail && isTurnRunning ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="停止当前回复"
                    testID="vsc-detail-stop"
                    style={[compact ? styles.compactToolbarBtn : styles.btn, styles.btnDanger]}
                    onPress={() => {
                      overlay.open("confirmStop");
                    }}
                  >
                    <Icon name="Square" size={13} color={theme.colors.statusDanger} />
                    <Text style={styles.btnDangerText} numberOfLines={1}>停止</Text>
                  </Pressable>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={moreMenuAccessibilityLabel}
                  accessibilityHint="切换预览或源码模式及其他操作"
                  accessibilityState={{ expanded: isToolbarMoreVisible }}
                  testID="vsc-toolbar-more"
                  style={[
                    styles.compactToolbarBtn,
                    isToolbarMoreVisible ? styles.nestedChipActive : null,
                  ]}
                  onPress={() => {
                    if (!isToolbarMoreVisible) {
                      setPendingListExpanded(false);
                    }
                    overlay.toggle("toolbarMore");
                  }}
                >
                  <Text style={styles.moreIconText} numberOfLines={1}>⋯</Text>
                </Pressable>
              </View>
            </View>

            {(() => {
              const metaChildren = (
                <>
                  {detail ? (
                    <View style={[styles.statusBadge, { borderColor: effectiveToneColor }]}>
                      <View style={[styles.statusDot, { backgroundColor: effectiveToneColor }]} />
                      <Text style={[styles.statusBadgeText, { color: effectiveToneColor }]} numberOfLines={1}>
                        {detail.statusKey === "error" && isFailureAcknowledged
                          ? "异常（已阅）"
                          : statusDisplayLabel(detail.statusKey)}
                      </Text>
                    </View>
                  ) : null}
                  {!effectiveIsRead ? (
                    <View
                      style={[styles.statusBadge, { borderColor: theme.colors.accent }]}
                      testID="vsc-detail-unread-badge"
                      accessibilityLabel="当前标记为未读"
                    >
                      <View style={[styles.statusDot, { backgroundColor: theme.colors.accent }]} />
                      <Text
                        style={[styles.statusBadgeText, { color: theme.colors.accent }]}
                        numberOfLines={1}
                      >
                        {t("detail.unreadBadge")}
                      </Text>
                    </View>
                  ) : null}
                  {detail?.isPinned ? (
                    <View
                      style={[styles.statusBadge, { borderColor: theme.colors.accent }]}
                      testID="vsc-detail-pinned-badge"
                      accessibilityLabel="当前对话已星标"
                    >
                      <Icon name="Star" size={11} color={theme.colors.accent} />
                      <Text
                        style={[styles.statusBadgeText, { color: theme.colors.accent }]}
                        numberOfLines={1}
                      >
                        {detail.pinSource === "vscode" ? "VS Code 星标" : "已星标"}
                      </Text>
                    </View>
                  ) : null}
                  {detail?.isArchived ? (
                    <View
                      style={[styles.statusBadge, { borderColor: theme.colors.foregroundMuted }]}
                      testID="vsc-detail-archived-badge"
                      accessibilityLabel="当前对话已归档"
                    >
                      <Icon name="Archive" size={11} color={theme.colors.foregroundMuted} />
                      <Text
                        style={[styles.statusBadgeText, { color: theme.colors.foregroundMuted }]}
                        numberOfLines={1}
                      >
                        已归档
                      </Text>
                    </View>
                  ) : null}
                  {viewMode === "raw" ? (
                    <View
                      style={styles.modeRawBadge}
                      testID="vsc-mode-raw-badge"
                      accessibilityLabel="当前为源码模式"
                    >
                      <Icon name="Code" size={11} color={theme.colors.accent} />
                      <Text style={styles.modeRawBadgeText} numberOfLines={1}>
                        源码
                      </Text>
                    </View>
                  ) : null}
                  {isHealthAlert && health ? (
                    <View
                      testID="vsc-header-health-badge"
                      style={[
                        styles.statusBadge,
                        {
                          borderColor:
                            health.state === "interrupted"
                              ? theme.colors.statusDanger
                              : theme.colors.statusWarning,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.statusBadgeText,
                          {
                            color:
                              health.state === "interrupted"
                                ? theme.colors.statusDanger
                                : theme.colors.statusWarning,
                          },
                        ]}
                        numberOfLines={1}
                      >
                        {health.label}
                      </Text>
                    </View>
                  ) : isHealthToolNeutral && health ? (
                    <View
                      testID="vsc-header-tool-running-badge"
                      style={[
                        styles.statusBadge,
                        {
                          borderColor:
                            health.state === "tool_long_running" ||
                            health.state === "background_waiting" ||
                            health.state === "delegated_running"
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.statusBadgeText,
                          {
                            color:
                              health.state === "tool_long_running" ||
                              health.state === "background_waiting" ||
                              health.state === "delegated_running"
                                ? theme.colors.accent
                                : theme.colors.foregroundMuted,
                          },
                        ]}
                        numberOfLines={1}
                      >
                        {health.label}
                      </Text>
                    </View>
                  ) : null}
                  {switchingChat ? (
                    <Text style={compact ? styles.metaTextInline : styles.metaText} numberOfLines={1}>切换中…</Text>
                  ) : null}
                  {streamState.fallback ? (
                    <View style={[styles.statusBadge, { borderColor: theme.colors.statusWarning }]}>
                      <Text style={[styles.statusBadgeText, { color: theme.colors.statusWarning }]} numberOfLines={1}>
                        非实时快照
                      </Text>
                    </View>
                  ) : null}
                  {detail?.model ? (
                    <SelectableOutputText
                      text={formatModelAndThinkingDisplay(
                        detail.model,
                        detail.thinking,
                        detail.provider,
                        {
                          fusionRouter: advertisedFusionStatus(composeOptionsQuery.data?.models, detail.model),
                          thinkingLabel: advertisedRoutingTierLabel(
                            composeOptionsQuery.data?.models,
                            detail.model,
                            detail.thinking,
                          ),
                        },
                      )}
                      testID="vsc-detail-model"
                      selectionColor={theme.colors.accent}
                      onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                      style={compact ? styles.metaTextInline : styles.metaText}
                      numberOfLines={1}
                    />
                  ) : null}
                  {detail ? (
                    <SelectableOutputText
                      text={detail.workspaceless ? "无工作区" : (detail.folderName || detail.folder)}
                      testID="vsc-detail-folder"
                      selectionColor={theme.colors.accent}
                      onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                      style={compact ? styles.metaTextInline : styles.metaText}
                      numberOfLines={1}
                    />
                  ) : null}
                  {detail?.modifiedAt ? (
                    <SelectableOutputText
                      text={formatRelativeTimeZh(detail.modifiedAt)}
                      testID="vsc-detail-modified"
                      selectionColor={theme.colors.accent}
                      onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                      style={compact ? styles.metaTextInline : styles.metaText}
                      numberOfLines={1}
                    />
                  ) : null}
                  <View style={styles.idChip} testID="vsc-session-id">
                    <SelectableOutputText
                      text={`#${shortId}`}
                      selectionColor={theme.colors.accent}
                      onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                      style={styles.idChipText}
                      numberOfLines={1}
                    />
                  </View>
                  {sessionUsageLine ? (
                    <View style={styles.idChip} testID="vsc-session-usage">
                      <SelectableOutputText
                        text={sessionUsageLine}
                        selectionColor={theme.colors.accent}
                        onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                        style={styles.idChipText}
                        numberOfLines={1}
                      />
                    </View>
                  ) : null}
                </>
              );
              return compact ? (
                <ScrollView
                  horizontal
                  keyboardShouldPersistTaps="handled"
                  scrollEnabled={!isInnerInputSelecting}
                  showsHorizontalScrollIndicator={false}
                  style={styles.metaRowScroll}
                  contentContainerStyle={styles.metaRow}
                  testID="vsc-header-meta-row"
                >
                  {metaChildren}
                </ScrollView>
              ) : (
                <View style={styles.metaRow} testID="vsc-header-meta-row">
                  {metaChildren}
                </View>
              );
            })()}

            {partitionedChats.peerChats.length > 1 ? (
              <ScrollView
                ref={peerChatsScrollRef}
                horizontal
                keyboardShouldPersistTaps="handled"
                showsHorizontalScrollIndicator={false}
                style={styles.nestedScroll}
                contentContainerStyle={styles.nestedRow}
                testID="vsc-peer-chats-bar"
                onLayout={restorePeerChatsScroll}
                onScroll={handlePeerChatsScroll}
                scrollEventThrottle={16}
              >
                {partitionedChats.peerChats.map((c, idx) => {
                  const active = c.resource === detail?.chatUri;
                  return (
                    <Pressable
                      key={c.resource}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      style={[styles.nestedChip, active ? styles.nestedChipActive : null]}
                      onPress={() => {
                        dismissFloatingOverlays();
                        setSelectedChatUri(c.resource === detail?.defaultChat ? null : c.resource);
                      }}
                    >
                      <Text style={styles.btnText} numberOfLines={1}>
                        {c.isDefault ? "主对话" : `对话 ${idx + 1}: ${c.title}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}
          </>
        )}
        </Animated.View>
      </OverlayDismissRegion>
      <View
        pointerEvents="none"
        testID="vsc-header-bottom-border"
        style={styles.headerBottomHairline}
      />
      </Animated.View>

        <AnimatedCollapsiblePanel
          open={isToolbarMoreVisible}
          estimatedHeight={116}
          maxAnimatedHeight={toolbarMoreMaxHeight + 24}
          disabled
          testID="vsc-toolbar-more-motion"
        >
          <View
            style={[styles.toolbarMoreMenu, { maxHeight: toolbarMoreMaxHeight }]}
            testID="vsc-toolbar-more-menu"
            accessibilityLabel="更多操作菜单"
          >
            <ScrollView
              bounces={false}
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.toolbarMoreContent}
            >
            <View style={styles.toolbarMoreModeRow} testID="vsc-more-mode-group">
              <Text style={styles.toolbarMoreModeLabel}>显示模式</Text>
              <View
                style={styles.segmented}
                testID="vsc-markdown-toggle"
                accessibilityLabel="消息显示模式"
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Markdown 预览模式"
                  accessibilityState={{ selected: viewMode === "preview" }}
                  testID="vsc-mode-preview"
                  style={[styles.segBtn, viewMode === "preview" ? styles.segBtnActive : null]}
                  onPress={() => {
                    overlay.close("toolbarMore");
                    setViewMode("preview");
                  }}
                >
                  <Icon
                    name="Eye"
                    size={compact ? 14 : 15}
                    color={viewMode === "preview" ? theme.colors.accentForeground : theme.colors.foreground}
                  />
                  <Text
                    style={[styles.segText, viewMode === "preview" ? styles.segTextActive : null]}
                    numberOfLines={1}
                  >
                    预览
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Markdown 源码模式"
                  accessibilityState={{ selected: viewMode === "raw" }}
                  testID="vsc-mode-raw"
                  style={[styles.segBtn, viewMode === "raw" ? styles.segBtnActive : null]}
                  onPress={() => {
                    overlay.close("toolbarMore");
                    setViewMode("raw");
                  }}
                >
                  <Icon
                    name="Code"
                    size={compact ? 14 : 15}
                    color={viewMode === "raw" ? theme.colors.accentForeground : theme.colors.foreground}
                  />
                  <Text
                    style={[styles.segText, viewMode === "raw" ? styles.segTextActive : null]}
                    numberOfLines={1}
                  >
                    源码
                  </Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.toolbarMoreActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={detail?.isPinned ? "取消本对话星标" : "为本对话加星标"}
                accessibilityState={{ disabled: sessionMetadataBusy || readOnlyDetail }}
                testID="vsc-detail-toggle-pin"
                disabled={sessionMetadataBusy || readOnlyDetail || !detail}
                style={[
                  styles.toolbarMoreMenuItem,
                  detail?.isPinned ? styles.nestedChipActive : null,
                  sessionMetadataBusy || readOnlyDetail ? { opacity: 0.55 } : null,
                ]}
                onPress={handleToggleSessionPinned}
              >
                <Icon
                  name={detail?.isPinned ? "StarOff" : "Star"}
                  size={15}
                  color={detail?.isPinned ? theme.colors.accent : theme.colors.foreground}
                />
                <Text style={styles.toolbarMoreItemLabel}>
                  {detail?.isPinned ? "取消星标" : "加入星标"}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重命名本对话"
                accessibilityState={{ expanded: renameEditorOpen }}
                testID="vsc-detail-rename"
                disabled={sessionMetadataBusy || readOnlyDetail || !detail}
                style={[
                  styles.toolbarMoreMenuItem,
                  renameEditorOpen ? styles.nestedChipActive : null,
                  readOnlyDetail ? { opacity: 0.55 } : null,
                ]}
                onPress={() => {
                  setArchiveConfirmOpen(false);
                  setAliasEditorOpen(false);
                  setRenameInputText(detail?.title ?? title);
                  setRenameResetRev((n) => n + 1);
                  setRenameEditorOpen((prev) => !prev);
                }}
              >
                <Icon name="Pencil" size={15} color={theme.colors.foreground} />
                <Text style={styles.toolbarMoreItemLabel}>重命名</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={detail?.isArchived ? "恢复本对话" : "归档本对话"}
                accessibilityState={{ expanded: archiveConfirmOpen }}
                testID="vsc-detail-archive"
                disabled={sessionMetadataBusy || readOnlyDetail || !detail}
                style={[
                  styles.toolbarMoreMenuItem,
                  archiveConfirmOpen ? styles.nestedChipActive : null,
                  readOnlyDetail ? { opacity: 0.55 } : null,
                ]}
                onPress={() => {
                  setRenameEditorOpen(false);
                  setAliasEditorOpen(false);
                  setArchiveConfirmOpen((prev) => !prev);
                }}
              >
                <Icon
                  name={detail?.isArchived ? "ArchiveRestore" : "Archive"}
                  size={15}
                  color={theme.colors.foreground}
                />
                <Text style={styles.toolbarMoreItemLabel}>{detail?.isArchived ? "恢复" : "归档"}</Text>
              </Pressable>

              {compact || headerCollapsed ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={effectiveIsRead ? "将本对话标为未读" : "将本对话标为已读"}
                  testID="vsc-detail-toggle-read"
                  disabled={readOnlyDetail}
                  style={[
                    styles.toolbarMoreMenuItem,
                    !effectiveIsRead ? styles.nestedChipActive : null,
                    readOnlyDetail ? { opacity: 0.55 } : null,
                  ]}
                  onPress={() => {
                    overlay.close("toolbarMore");
                    handleToggleReadState();
                  }}
                >
                  <Icon
                    name={effectiveIsRead ? "Mail" : "MailOpen"}
                    size={15}
                    color={!effectiveIsRead ? theme.colors.accent : theme.colors.foreground}
                  />
                  <Text style={styles.toolbarMoreItemLabel}>
                    {effectiveIsRead ? t("detail.markUnread") : t("detail.markRead")}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: toolbarMoreDetailsOpen }}
              testID="vsc-toolbar-more-details"
              style={styles.toolbarMoreSecondaryToggle}
              onPress={() => setToolbarMoreDetailsOpen((prev) => !prev)}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="MoreHorizontal" size={15} color={theme.colors.foregroundMuted} />
                <Text style={styles.toolbarMoreItemLabel}>其他操作</Text>
              </View>
              <Icon
                name={toolbarMoreDetailsOpen ? "ChevronUp" : "ChevronDown"}
                size={15}
                color={theme.colors.foregroundMuted}
              />
            </Pressable>

            <View
              style={[
                styles.toolbarMoreSecondaryRow,
                !toolbarMoreDetailsOpen ? { display: "none" } : null,
              ]}
              testID="vsc-toolbar-more-secondary"
              accessibilityElementsHidden={!toolbarMoreDetailsOpen}
              importantForAccessibility={toolbarMoreDetailsOpen ? "yes" : "no-hide-descendants"}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="复制 VS Code Agent Host 会话链接"
                testID="vsc-detail-copy-session-link"
                style={styles.toolbarMoreMenuItem}
                onPress={() => {
                  overlay.close("toolbarMore");
                  void handleCopy(sessionUri, "VS Code 会话链接");
                }}
              >
                <Icon name="Link" size={15} color={theme.colors.foreground} />
                <Text style={styles.toolbarMoreItemLabel}>复制链接</Text>
              </Pressable>

              {recoverableInputDraftGroups.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`查看已结束问题草稿，共 ${recoverableInputDraftGroups.length} 组`}
                  testID="vsc-more-saved-input-drafts"
                  style={styles.toolbarMoreMenuItem}
                  onPress={() => {
                    overlay.close("toolbarMore");
                    setPendingListExpanded(false);
                    setSavedInputDraftsExpanded(true);
                  }}
                >
                  <Icon name="History" size={15} color={theme.colors.foreground} />
                  <Text style={styles.toolbarMoreItemLabel}>
                    已结束问题草稿 ({recoverableInputDraftGroups.length})
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={searchOpen ? "关闭对话内搜索" : "搜索本对话"}
                testID="vsc-toolbar-search"
                style={[styles.toolbarMoreMenuItem, searchOpen ? styles.nestedChipActive : null]}
                onPress={() => {
                  overlay.close("toolbarMore");
                  setSearchOpen((prev) => {
                    if (prev) {
                      setSearchQuery("");
                      setSearchResetRev((n) => n + 1);
                      return false;
                    }
                    return true;
                  });
                }}
              >
                <Icon
                  name="Search"
                  size={15}
                  color={searchOpen ? theme.colors.accent : theme.colors.foreground}
                />
                <Text style={styles.toolbarMoreItemLabel}>{searchOpen ? "关闭搜索" : "搜索"}</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="查看本对话文件与输出"
                testID="vsc-toolbar-chat-files"
                style={styles.toolbarMoreMenuItem}
                onPress={() => {
                  overlay.close("toolbarMore");
                  setChatFilesSheetOpen(true);
                }}
              >
                <Icon name="Paperclip" size={15} color={theme.colors.foreground} />
                <Text style={styles.toolbarMoreItemLabel}>
                  文件{chatFilesQuery.data ? ` (${loadedChatFileCount})` : ""}
                </Text>
              </Pressable>

              {partitionedChats.stageChats.length > 0 && (headerCollapsed || !showInlineStagesToggle) ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`查看子阶段记录 (${partitionedChats.stageChats.length})`}
                    testID="vsc-more-stages"
                    style={styles.toolbarMoreMenuItem}
                    onPress={() => {
                      if (compact) setPendingListExpanded(false);
                      overlay.open("stagesDrawer");
                    }}
                  >
                    <Icon name="GitBranch" size={15} color={theme.colors.foreground} />
                    <Text style={styles.toolbarMoreItemLabel}>
                      阶段 ({partitionedChats.stageChats.length})
                    </Text>
                  </Pressable>
                ) : null}

                {headerCollapsed ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="回到顶部并展开头部"
                    testID="vsc-more-scroll-top"
                    style={styles.toolbarMoreMenuItem}
                    onPress={handleExpandHeaderToTop}
                  >
                    <Icon name="ChevronUp" size={16} color={theme.colors.foreground} />
                    <Text style={styles.toolbarMoreItemLabel}>回到顶部</Text>
                  </Pressable>
                ) : null}

                {compact ? (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="刷新对话详情"
                      testID="vsc-detail-refresh"
                      style={styles.toolbarMoreMenuItem}
                      onPress={() => {
                        overlay.close("toolbarMore");
                        bumpNonce();
                      }}
                    >
                      <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
                      <Text style={styles.toolbarMoreItemLabel}>刷新</Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="滚动到最新回复"
                      testID="vsc-detail-scroll-bottom"
                      style={styles.toolbarMoreMenuItem}
                      onPress={() => {
                        overlay.close("toolbarMore");
                        handleJumpToLatest();
                      }}
                    >
                      <Icon name="ChevronDown" size={16} color={theme.colors.foreground} />
                      <Text style={styles.toolbarMoreItemLabel}>到底部</Text>
                    </Pressable>
                  </>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="设置手机推送脱敏别名"
                  testID="vsc-more-push-alias"
                  style={[
                    styles.toolbarMoreMenuItem,
                    aliasEditorOpen || Boolean(savedSessionAlias) ? styles.nestedChipActive : null,
                  ]}
                  onPress={() => {
                    setRenameEditorOpen(false);
                    setArchiveConfirmOpen(false);
                    setAliasEditorOpen((prev) => !prev);
                  }}
                >
                  <Icon
                    name="Bell"
                    size={15}
                    color={savedSessionAlias ? theme.colors.accent : theme.colors.foreground}
                  />
                  <Text style={styles.toolbarMoreItemLabel} numberOfLines={1}>
                    {savedSessionAlias ? "已设别名" : "推送别名"}
                  </Text>
                </Pressable>
            </View>
            {renameEditorOpen ? (
              <View
                testID="vsc-session-rename-editor"
                style={{
                  marginTop: 6,
                  padding: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  gap: 8,
                }}
              >
                <Text style={styles.metaText}>名称会直接同步到 VS Code Agents 窗口。</Text>
                <ImeSafeTextInput
                  {...textInputInteractionProps}
                  testID="vsc-session-rename-input"
                  accessibilityLabel="对话新名称"
                  style={[
                    styles.chatSearchInput,
                    {
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      borderRadius: 8,
                      paddingHorizontal: 10,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                  initialValue={renameInputText}
                  resetRevision={renameResetRev}
                  maxLength={160}
                  onChangeText={setRenameInputText}
                  onSubmitEditing={handleRenameSession}
                />
                <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: sessionMetadataBusy || !renameInputText.trim() }}
                    testID="vsc-session-rename-save"
                    disabled={sessionMetadataBusy || !renameInputText.trim()}
                    style={[
                      styles.btn,
                      sessionMetadataBusy || !renameInputText.trim() ? { opacity: 0.55 } : null,
                    ]}
                    onPress={handleRenameSession}
                  >
                    <Text style={styles.btnText}>{sessionMetadataBusy ? "保存中…" : "保存名称"}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-rename-cancel"
                    style={styles.btn}
                    onPress={() => setRenameEditorOpen(false)}
                  >
                    <Text style={styles.btnText}>取消</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
            {archiveConfirmOpen ? (
              <View
                testID="vsc-session-archive-confirm"
                accessibilityRole="alert"
                style={{
                  marginTop: 6,
                  padding: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface0,
                  gap: 8,
                }}
              >
                <Text style={styles.metaText}>
                  {detail?.isArchived
                    ? "从 VS Code 归档恢复这个对话？"
                    : "确认归档？对话仍保留，可从「已归档」筛选恢复。"}
                </Text>
                <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-archive-confirm-submit"
                    disabled={sessionMetadataBusy}
                    style={[styles.btn, sessionMetadataBusy ? { opacity: 0.55 } : null]}
                    onPress={handleSetSessionArchived}
                  >
                    <Text style={styles.btnText}>
                      {detail?.isArchived ? "确认恢复" : "确认归档"}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-archive-confirm-cancel"
                    style={styles.btn}
                    onPress={() => setArchiveConfirmOpen(false)}
                  >
                    <Text style={styles.btnText}>取消</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
            {aliasEditorOpen ? (
              <View
                testID="vsc-push-alias-editor"
                style={{
                  marginTop: 6,
                  padding: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  gap: 8,
                }}
              >
                <Text style={styles.metaText}>{t("detail.aliasHint")}</Text>
                <ImeSafeTextInput
                  {...textInputInteractionProps}
                  testID="vsc-push-alias-input"
                  accessibilityLabel={t("detail.aliasTitle")}
                  style={[
                    styles.chatSearchInput,
                    {
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      borderRadius: 8,
                      paddingHorizontal: 10,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                  placeholder={t("detail.aliasPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  initialValue={aliasInputText}
                  resetRevision={aliasResetRev}
                  onChangeText={setAliasInputText}
                />
                <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-push-alias-save"
                    style={styles.btn}
                    onPress={() => handleSaveSessionAlias(aliasInputText)}
                  >
                    <Text style={styles.btnText}>{t("detail.aliasSave")}</Text>
                  </Pressable>
                  {savedSessionAlias ? (
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-push-alias-clear"
                      style={styles.btn}
                      onPress={() => handleSaveSessionAlias(null)}
                    >
                      <Text style={styles.btnText}>{t("detail.aliasClear")}</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ) : null}
            </ScrollView>
          </View>
        </AnimatedCollapsiblePanel>

        {isViewingStageChat ? (
          <View style={styles.stageBanner} testID="vsc-stage-banner">
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.alertTitle} numberOfLines={1}>
                正在查看只读子阶段：{stageBannerLabel}
              </Text>
              <Text style={styles.metaText}>
                此处仅为该轮内部推理/评审阶段记录，并非最新主对话。
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              testID="vsc-stage-return-main"
              style={[styles.btn, styles.btnPrimary]}
              onPress={handleReturnMainChat}
            >
              <Text style={styles.btnPrimaryText}>返回主对话</Text>
            </Pressable>
          </View>
        ) : null}

        <AnimatedCollapsiblePanel
          open={isStagesDrawerVisible}
          estimatedHeight={180}
          maxAnimatedHeight={stagesDrawerMaxHeight + 80}
          disabled={
            isFollowUpSelecting ||
            isInnerInputSelecting ||
            isInnerOutputSelecting ||
            scrollGestureActive
          }
          testID="vsc-stages-drawer-motion"
        >
          <View style={styles.stageDrawer} testID="vsc-stages-drawer">
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={styles.alertTitle}>内部子阶段记录（按轮次从新到旧）</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="收起子阶段记录"
                testID="vsc-stages-close"
                style={{
                  minHeight: MIN_TOUCH_TARGET,
                  minWidth: MIN_TOUCH_TARGET,
                  paddingHorizontal: 10,
                  justifyContent: "center",
                  alignItems: "center",
                }}
                onPress={() => overlay.close("stagesDrawer")}
              >
                <Text style={styles.metaText}>收起</Text>
              </Pressable>
            </View>
            <ScrollView
              nestedScrollEnabled
              scrollEnabled
              showsVerticalScrollIndicator
              keyboardShouldPersistTaps="handled"
              style={{ maxHeight: stagesDrawerMaxHeight }}
              contentContainerStyle={{ gap: 8 }}
            >
              {isViewingStageChat ? (
                <Pressable
                  accessibilityRole="button"
                  style={[styles.stageItem, styles.stageItemActive]}
                  onPress={handleReturnMainChat}
                >
                  <Text style={styles.btnText}>主对话（最新回复）</Text>
                  <Text style={styles.metaText}>切换回主线</Text>
                </Pressable>
              ) : null}
              {partitionedChats.stageChats.slice(0, 12).map(({ chat: sc, turnNumber }) => {
                const active = sc.resource === detail?.chatUri;
                return (
                  <Pressable
                    key={sc.resource}
                    accessibilityRole="button"
                    testID={`vsc-stage-item-${sc.resource}`}
                    style={[styles.stageItem, active ? styles.stageItemActive : null]}
                    onPress={() => handleOpenStageChat(sc.resource)}
                  >
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.btnText} numberOfLines={1}>
                        {turnNumber ? `第 ${turnNumber} 轮 · ` : "历史轮次 · "}
                        {sc.title}
                      </Text>
                      <Text style={styles.metaText}>
                        只读阶段 · {statusDisplayLabel(sc.statusKey)}
                        {sc.modifiedAt ? ` · ${formatClockHm(sc.modifiedAt)}` : ""}
                      </Text>
                    </View>
                    <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </AnimatedCollapsiblePanel>

        <KeyboardAvoidingView
          testID="vsc-chat-kav"
          style={[
            styles.kav,
            landscapeAdaptiveKeyboard && landscapeKeyboardBottomPadding > 0
              ? { paddingBottom: landscapeKeyboardBottomPadding }
              : null,
          ]}
          behavior={
            landscapeAdaptiveKeyboard
              ? undefined
              : Platform.OS === "ios"
                ? "padding"
                : undefined
          }
          keyboardVerticalOffset={
            landscapeAdaptiveKeyboard ? 0 : keyboardVerticalOffset
          }
        >
        <View style={styles.kavInner} onLayout={handleKavLayout} testID="vsc-kav-inner">
        {waitingForFirstDetail ? (
          <View
            testID="vsc-detail-body"
            style={[
              styles.bodyWrap,
              landscapeFocusComposer ? { display: "none" } : null,
            ]}
          >
            {openingPreview?.watchId === subInput.watchId ? (
              <ScrollView
                testID="vsc-detail-preview"
                style={styles.openingScroll}
                contentContainerStyle={styles.openingContent}
              >
                <View style={styles.openingSurface}>
                  <View style={styles.openingEyebrow}>
                    <View style={styles.openingEyebrowDot} />
                    <Text style={styles.openingEyebrowText}>先同步最近内容，完整会话仍在恢复</Text>
                  </View>
                  <View style={styles.openingCard} testID="vsc-detail-preview-card">
                    <View style={styles.openingCardHeader}>
                      <Text style={styles.openingCardTitle}>
                        {openingPreview.preview.cached ? "上次同步的回复" : "最近完成的回复"}
                      </Text>
                      <Text style={styles.openingCardMeta}>
                        {openingPreview.preview.truncated ? "只读节选" : "只读预览"} · 发送与确认会在完整连接后开放
                      </Text>
                    </View>
                    {openingPreview.preview.prompt ? (
                      <View style={styles.openingPrompt} testID="vsc-detail-preview-prompt">
                        <Text style={styles.openingSectionLabel}>上一轮提问</Text>
                        <Text selectable style={styles.openingPromptText}>
                          {openingPreview.preview.prompt}
                        </Text>
                      </View>
                    ) : null}
                    <View style={styles.openingReply}>
                      <Text style={styles.openingSectionLabel}>最近回复</Text>
                      <Text selectable style={styles.openingReplyText} testID="vsc-detail-preview-reply">
                        {openingPreview.preview.reply}
                      </Text>
                    </View>
                    <View style={styles.openingStatus} testID="vsc-detail-preview-status">
                      <Icon name="RefreshCw" size={15} color={theme.colors.foregroundMuted} />
                      <Text style={styles.openingStatusText}>
                        {slowOpening ? "VS Code 仍在恢复完整会话，可继续等待。" : "正在同步完整会话与实时状态…"}
                      </Text>
                      {slowOpening ? (
                        <Pressable
                          accessibilityRole="button"
                          style={styles.btn}
                          onPress={() => bumpNonce()}
                        >
                          <Text style={styles.btnText}>重新连接</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                </View>
              </ScrollView>
            ) : (
              <ScrollView
                testID="vsc-detail-loading"
                style={styles.openingScroll}
                contentContainerStyle={styles.openingContent}
              >
                <View style={styles.openingSurface}>
                  <View style={styles.openingEyebrow}>
                    <View style={styles.openingEyebrowDot} />
                    <Text style={styles.openingEyebrowText}>VS Code 对话</Text>
                  </View>
                  <View style={styles.openingCard} testID="vsc-detail-loading-card">
                    <View style={[styles.openingCardHeader, styles.openingLoadingHeader]}>
                      <View style={styles.openingLoadingIcon}>
                        <Icon name="MessageSquare" size={19} color={theme.colors.accent} />
                      </View>
                      <View style={styles.openingLoadingCopy}>
                        <Text style={styles.openingCardTitle} testID="vsc-detail-loading-title">
                          {slowOpening ? "VS Code 仍在恢复会话…" : "正在打开对话"}
                        </Text>
                        <Text style={styles.openingCardMeta}>
                          {slowOpening
                            ? "这次冷启动稍慢，已保留连接并继续等待。"
                            : "先建立连接，再同步最近轮次与实时状态。"}
                        </Text>
                      </View>
                    </View>
                    <View style={[styles.openingReply, styles.openingSkeleton]}>
                      <View style={[styles.openingSkeletonLine, { width: "88%" }]} />
                      <View style={[styles.openingSkeletonLine, { width: "72%" }]} />
                      <View style={[styles.openingSkeletonLine, { width: "58%" }]} />
                    </View>
                    <View style={styles.openingStatus}>
                      <Icon name="RefreshCw" size={15} color={theme.colors.foregroundMuted} />
                      <Text style={styles.openingStatusText}>连接与恢复过程不会触发聊天操作。</Text>
                      {slowOpening ? (
                        <Pressable
                          accessibilityRole="button"
                          style={styles.btn}
                          onPress={() => bumpNonce()}
                        >
                          <Text style={styles.btnText}>重新连接</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                </View>
              </ScrollView>
            )}
          </View>
        ) : !detail && displayConnectionError ? (
          <View style={styles.bodyWrap}>
            <View style={styles.centerState} testID="vsc-detail-error">
              <Icon name="WifiOff" size={28} color={theme.colors.statusWarning} />
              <Text style={styles.centerTitle}>
                {streamState.reconnecting ? "连接已断开 · 正在自动重连…" : "无法读取该对话"}
              </Text>
              <Text style={styles.centerBody}>
                {displayConnectionError}
                {streamState.reconnecting && streamState.retryAttempt && streamState.retryMaxAttempts
                  ? `\n正在退避重连（第 ${streamState.retryAttempt}/${streamState.retryMaxAttempts} 次），也可手动立即重试。`
                  : ""}
              </Text>
              <Pressable
                accessibilityRole="button"
                style={styles.btn}
                onPress={() => {
                  dismissFloatingOverlays();
                  bumpNonce();
                }}
              >
                <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
                <Text style={styles.btnText}>{streamState.reconnecting ? "立即重连" : "重试"}</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <>
            <View
              testID="vsc-detail-body"
              style={[
                styles.bodyWrap,
                landscapeFocusComposer ? { display: "none" } : null,
              ]}
            >
            {searchOpen ? (
              <View style={styles.chatSearchBar} testID="vsc-chat-search-bar">
                <Icon name="Search" size={15} color={theme.colors.foregroundMuted} />
                <ImeSafeTextInput
                  {...textInputInteractionProps}
                  testID="vsc-chat-search-input"
                  accessibilityLabel="在当前对话轮次中搜索关键词"
                  placeholder="搜索已加载轮次（提问 / 回复 / 文件 / 工具）…"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  initialValue={searchQuery}
                  resetRevision={searchResetRev}
                  onChangeText={(value) => {
                    if (searchScrollTimerRef.current !== null) {
                      clearTimeout(searchScrollTimerRef.current);
                      searchScrollTimerRef.current = null;
                    }
                    setSearchQuery(value);
                    setSearchMatchIndex(0);
                    pendingSearchScrollTurnIdRef.current = null;
                  }}
                  style={styles.chatSearchInput}
                />
                {searchQuery.trim() ? (
                  <Text style={styles.chatSearchCount} testID="vsc-chat-search-count">
                    {filteredTurnEntries.length > 0
                      ? `${Math.min(searchMatchIndex + 1, filteredTurnEntries.length)}/${filteredTurnEntries.length}`
                      : "0"}
                  </Text>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="上一个匹配"
                  accessibilityState={{ disabled: filteredTurnEntries.length <= 1 }}
                  testID="vsc-chat-search-prev"
                  disabled={filteredTurnEntries.length <= 1}
                  style={[
                    styles.chatSearchNavBtn,
                    filteredTurnEntries.length <= 1 ? { opacity: 0.45 } : null,
                  ]}
                  onPress={() => navigateSearchMatch(-1)}
                >
                  <Icon name="ChevronUp" size={17} color={theme.colors.foreground} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="下一个匹配"
                  accessibilityState={{ disabled: filteredTurnEntries.length <= 1 }}
                  testID="vsc-chat-search-next"
                  disabled={filteredTurnEntries.length <= 1}
                  style={[
                    styles.chatSearchNavBtn,
                    filteredTurnEntries.length <= 1 ? { opacity: 0.45 } : null,
                  ]}
                  onPress={() => navigateSearchMatch(1)}
                >
                  <Icon name="ChevronDown" size={17} color={theme.colors.foreground} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="关闭对话搜索"
                  testID="vsc-chat-search-close"
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    minWidth: MIN_TOUCH_TARGET,
                    paddingHorizontal: 8,
                    borderRadius: 8,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                  onPress={() => {
                    if (searchScrollTimerRef.current !== null) {
                      clearTimeout(searchScrollTimerRef.current);
                      searchScrollTimerRef.current = null;
                    }
                    setSearchOpen(false);
                    setSearchQuery("");
                    setSearchMatchIndex(0);
                    pendingSearchScrollTurnIdRef.current = null;
                    searchTurnLayoutYsRef.current.clear();
                    setSearchResetRev((n) => n + 1);
                    Keyboard.dismiss();
                  }}
                >
                  <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
            ) : null}
            <OutputTextLayoutBoundary
              frozen={scrollGestureActive || isInnerOutputSelecting}
            >
            <ScrollView
              ref={scrollRef}
              testID="vsc-detail-scroll"
              style={styles.scroll}
              contentContainerStyle={styles.scrollContent}
              scrollEnabled={!isInnerInputSelecting}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode={answerInputFocused ? "none" : "on-drag"}
              maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
              scrollEventThrottle={16}
              onLayout={handleScrollLayout}
              onScroll={handleScroll}
              onScrollToTop={handleScrollToTop}
              onScrollBeginDrag={handleScrollBeginDrag}
              onScrollEndDrag={handleScrollEndDrag}
              onMomentumScrollBegin={handleMomentumScrollBegin}
              onMomentumScrollEnd={handleMomentumScrollEnd}
              onContentSizeChange={handleContentSizeChange}
            >
              {wireRecovering ? (
                <View style={styles.alertCard} testID="vsc-detail-resync" accessibilityRole="alert">
                  <Text style={styles.alertTitle}>正在重新同步 · 暂时只读</Text>
                  <Pressable accessibilityRole="button" style={styles.btn} onPress={() => bumpNonce()}>
                    <Text style={styles.btnText}>重新连接</Text>
                  </Pressable>
                </View>
              ) : null}
              {streamState.fallback || streamState.versionWarning ? (
                <View style={styles.alertCard} testID="vsc-detail-fallback-banner">
                  <Text style={styles.alertTitle}>
                    {streamState.fallback ? "单次只读快照（非实时流式）" : "协议版本提示"}
                  </Text>
                  <Text style={styles.alertText}>
                    {streamState.fallback
                      ? `当前处于降级只读模式，不会自动实时流式更新；请点击上方“刷新”手动重新拉取。${streamState.versionWarning ? `（${streamState.versionWarning}）` : ""}`
                      : streamState.versionWarning}
                  </Text>
                </View>
              ) : null}

              {displayConnectionError ? (
                <View style={styles.alertCard} testID="vsc-detail-disconnected-banner" accessibilityRole="alert">
                  <Text style={styles.alertTitle}>
                    {streamState.reconnecting ? "实时订阅已断开 · 正在自动重连" : "实时订阅已断开"}
                  </Text>
                  <Text style={styles.alertText}>
                    {displayConnectionError}
                    {streamState.reconnecting && streamState.retryAttempt && streamState.retryMaxAttempts
                      ? `（第 ${streamState.retryAttempt}/${streamState.retryMaxAttempts} 次退避重试）`
                      : !streamState.reconnecting && !subError
                        ? "（自动重试已暂停，请点击下方手动重连）"
                        : ""}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    style={[styles.btn, { alignSelf: "flex-start" }]}
                    onPress={() => bumpNonce()}
                  >
                    <Icon name="RefreshCw" size={15} color={theme.colors.foreground} />
                    <Text style={styles.btnText}>{streamState.reconnecting ? "立即重连" : "重新连接"}</Text>
                  </Pressable>
                </View>
              ) : null}

              {detail &&
              detail.inputNeeded.length > 0 &&
              !(answerInputFocused && isKeyboardActive) ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="跳转到待处理问题或确认区"
                  testID="vsc-detail-input-jump-banner"
                  style={styles.alertCard}
                  onPress={handleJumpToLatest}
                >
                  <View style={styles.alertHeader}>
                    <Icon name="AlertTriangle" size={18} color={theme.colors.statusWarning} />
                    <Text style={styles.alertTitle}>
                      有 {detail.inputNeeded.length} 项待处理 · 点击直达底部操作
                    </Text>
                  </View>
                </Pressable>
              ) : null}

              {detail
                ? (() => {
                    const hasUnloadedOlderTurns =
                      Boolean(detail.historyHasMore) ||
                      detail.turnOffset > 0 ||
                      detail.totalTurns > detail.turns.length ||
                      (detail.totalTurns === 0 &&
                        detail.turns.length >= maxTurns &&
                        maxTurns < MAX_LOADABLE_TURNS);
                    if (!hasUnloadedOlderTurns) return null;
                    const reachedLoadOlderCap =
                      maxTurns >= MAX_LOADABLE_TURNS &&
                      detail.turns.length >= MAX_LOADABLE_TURNS &&
                      !loadingOlderTurns &&
                      !loadOlderFailed;
                    if (reachedLoadOlderCap) {
                      return (
                        <View
                          testID="vsc-load-older-cap-notice"
                          style={[
                            styles.refusalNote,
                            { alignSelf: "center", justifyContent: "center" },
                          ]}
                        >
                          <Icon name="Info" size={15} color={theme.colors.foregroundMuted} />
                          <Text style={styles.metaText}>
                            {detail.totalTurns > detail.turns.length
                              ? `已达加载上限（最近 ${detail.turns.length} 轮 / 共 ${detail.totalTurns} 轮，更早轮次请在 VS Code 查看）`
                              : `已达加载上限（最近 ${MAX_LOADABLE_TURNS} 轮，更早轮次请在 VS Code 查看）`}
                          </Text>
                        </View>
                      );
                    }
                    return (
                      <View style={{ alignItems: "center", gap: 6 }}>
                        {detail.historyLoadError ? (
                          <Text
                            testID="vsc-load-older-error"
                            style={styles.metaText}
                          >
                            旧轮次分页未完整：{detail.historyLoadError}
                          </Text>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ busy: loadingOlderTurns, disabled: loadingOlderTurns }}
                          disabled={loadingOlderTurns}
                          testID="vsc-load-older"
                          style={[
                            styles.btn,
                            { alignSelf: "center" },
                            loadingOlderTurns ? styles.btnDisabled : null,
                          ]}
                          onPress={handleLoadOlder}
                        >
                          <Text style={styles.btnText}>
                            {loadingOlderTurns
                              ? "正在加载更早的轮次…"
                              : loadOlderFailed || detail.historyLoadError
                                ? "旧轮次加载不完整，点击重试"
                                : detail.historyHasMore
                                  ? `加载更早的轮次（已显示最近 ${detail.turns.length} 轮，较早轮次仍未加载）`
                                  : detail.totalTurns > detail.turns.length
                                    ? `加载更早的轮次（当前第 ${detail.turnOffset + 1}–${detail.turnOffset + detail.turns.length} 轮 / 共 ${detail.totalTurns} 轮）`
                                    : `加载更早的轮次（当前显示最近 ${maxTurns} 轮）`}
                          </Text>
                        </Pressable>
                      </View>
                    );
                  })()
                : null}

              {detail && detail.turns.length > 0 ? (
                filteredTurnEntries.length > 0 ? (
                  filteredTurnEntries.map(({ turn, idx, turnNumber }) => (
                    <View
                      key={turn.id || `turn-${turnNumber}`}
                      testID={`vsc-turn-search-layout-${turn.id}`}
                      onLayout={(event) =>
                        recordSearchTurnLayout(
                          turn.id,
                          event.nativeEvent.layout.y,
                        )
                      }
                    >
                      <TurnCard
                        sessionUri={sessionUri}
                        chatUri={detail.chatUri}
                        fetchToolCalls={fetchToolCalls}
                        turn={turn}
                        idx={idx}
                        turnNumber={turnNumber}
                        turnNumberRelative={Boolean(detail.historyHasMore)}
                        provider={detail.provider}
                        fusionRouter={advertisedFusionStatus(composeOptionsQuery.data?.models, turn.requestedModel)}
                        routingTierLabel={advertisedRoutingTierLabel(
                          composeOptionsQuery.data?.models,
                          turn.requestedModel,
                          turn.requestedThinking || turn.thinking,
                        )}
                        viewMode={viewMode}
                        toolsOpen={Boolean(expandedTools[turn.id])}
                        promptExpanded={Boolean(expandedPrompts[turn.id])}
                        reasoningExpanded={Boolean(expandedReasoning[turn.id])}
                        hasGlobalPendingInput={detail.inputNeeded.length > 0}
                        runtimeKind={
                          streamState.disconnectedReason || streamState.fallback
                            ? "disconnected"
                            : detail.inputNeeded.length > 0
                              ? "input"
                              : detail.health?.state === "tool_running" ||
                                  detail.health?.state === "tool_long_running" ||
                                  detail.health?.state === "stalled_client_tool"
                                ? "tool"
                                : detail.health?.state === "background_waiting" ||
                                    detail.health?.state === "delegated_running" ||
                                    Boolean(detail.backgroundWork?.length)
                                  ? "background"
                                  : "model"
                        }
                        liveActivity={turn.state === "running" ? detail.activity : null}
                        linkedStages={partitionedChats.stagesByTurnId[turn.id] ?? EMPTY_STAGES}
                        theme={theme}
                        compact={compact}
                        onToggleReasoning={toggleReasoning}
                        onToggleTools={toggleTools}
                        onTogglePrompt={togglePrompt}
                        onCopyReply={handleCopy}
                        onQuoteReply={!isViewingStageChat && !readOnlyDetail ? handleQuoteReply : undefined}
                        onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                        onOpenFileLink={handleOpenFileLink}
                        onOpenStageChat={handleOpenStageChat}
                      />
                    </View>
                  ))
                ) : (
                  <View style={styles.centerState} testID="vsc-chat-search-empty">
                    <Text style={styles.centerTitle}>未在已加载轮次中找到匹配内容</Text>
                    <Text style={styles.centerBody}>
                      关键词「{searchQuery.trim()}」没有命中当前显示的 {detail.turns.length} 轮对话。
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-chat-search-clear"
                      style={styles.btn}
                      onPress={() => {
                        setSearchQuery("");
                        setSearchResetRev((n) => n + 1);
                      }}
                    >
                      <Text style={styles.btnText}>清除搜索词</Text>
                    </Pressable>
                  </View>
                )
              ) : awaitingInitialTurnSnapshot ? (
                <View style={styles.centerState} testID="vsc-detail-loading-turns">
                  <Icon name="RefreshCw" size={24} color={theme.colors.foregroundMuted} />
                  <Text style={styles.centerTitle}>正在加载已保存的对话轮次…</Text>
                  <Text style={styles.centerBody}>已连上对话，正在补齐首个历史快照。</Text>
                </View>
              ) : (
                <View style={styles.centerState}>
                  <Text style={styles.centerTitle}>暂无已加载的对话轮次</Text>
                  <Text style={styles.centerBody}>点右上角刷新可重新拉取快照。</Text>
                </View>
              )}

              {agyRun ? (
                <AgyTaskPanel
                  theme={theme}
                  agyRun={agyRun}
                  progress={agyProgress}
                  isFetching={agyProgressQuery.isFetching}
                  onRefresh={handleAgyRefresh}
                  onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                />
              ) : null}

              {showHealthToolCard && health ? (
                <View style={styles.alertInfoCard} testID="vsc-health-tool-running">
                  <View style={styles.alertHeader}>
                    <Icon name="Terminal" size={17} color={theme.colors.accent} />
                    <Text style={styles.alertTitle}>{health.label}</Text>
                  </View>
                  {health.detail ? <Text style={styles.alertText}>{health.detail}</Text> : null}
                </View>
              ) : null}

              {isHealthAlert && health ? (
                <View
                  style={health.state === "interrupted" ? styles.alertDangerCard : styles.alertCard}
                  testID="vsc-health-alert"
                  accessibilityRole="alert"
                >
                  <View style={styles.alertHeader}>
                    <Icon
                      name="AlertTriangle"
                      size={18}
                      color={
                        health.state === "interrupted"
                          ? theme.colors.statusDanger
                          : theme.colors.statusWarning
                      }
                    />
                    <Text style={styles.alertTitle}>{health.label}</Text>
                  </View>
                  {health.detail ? <Text style={styles.alertText}>{health.detail}</Text> : null}
                  {!readOnlyDetail || (!wireRecovering && health.state === "interrupted" && currentFailureKey) ? (
                    <View style={styles.confirmRow}>
                      {!readOnlyDetail &&
                      health.state === "stalled_client_tool" &&
                      health.stuckClientId ? (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-health-release-client"
                          disabled={releaseClientMutation.isPending}
                          style={[styles.btn, styles.btnWarn, releaseClientMutation.isPending ? styles.btnDisabled : null]}
                          onPress={() => {
                            if (requestGuard.isLocked("releaseClient") || releaseClientMutation.isPending) return;
                            dismissFloatingOverlays();
                            const token = requestGuard.begin(
                              "releaseClient",
                              { clientId: health.stuckClientId! },
                              { lock: true },
                            );
                            releaseClientMutation.mutate({
                              token,
                              targetSessionUri: sessionUri,
                              clientId: health.stuckClientId!,
                            });
                          }}
                        >
                          <Text style={styles.btnText}>
                            {releaseClientMutation.isPending ? "解绑中…" : "解绑无响应客户端"}
                          </Text>
                        </Pressable>
                      ) : null}
                      {!readOnlyDetail && isTurnRunning ? (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-health-stop"
                          style={[styles.btn, styles.btnDanger]}
                          onPress={() => overlay.open("confirmStop")}
                        >
                          <Text style={styles.btnDangerText}>停止当前轮</Text>
                        </Pressable>
                      ) : null}
                      {!readOnlyDetail && health.canRetry && health.retryPrompt ? (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-health-retry"
                          style={[styles.btn, styles.btnPrimary]}
                          onPress={() => handlePrefillRetry(health.retryPrompt!)}
                        >
                          <Icon name="RefreshCw" size={14} color={theme.colors.accentForeground} />
                          <Text style={styles.btnPrimaryText}>重试上一条</Text>
                        </Pressable>
                      ) : null}
                      {health.state === "interrupted" && currentFailureKey ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="已知晓此历史错误并消除红标"
                          testID="vsc-health-acknowledge"
                          disabled={ackSaving}
                          style={[styles.btn, ackSaving ? styles.btnDisabled : null]}
                          onPress={() => handleToggleFailureAck(true)}
                        >
                          <Icon name="Check" size={14} color={theme.colors.foreground} />
                          <Text style={styles.btnText}>已知晓</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : health?.state === "interrupted" && isFailureAcknowledged ? (
                <View
                  testID="vsc-health-acknowledged-note"
                  style={[
                    styles.refusalNote,
                    { justifyContent: "space-between", flexWrap: "wrap", gap: 8 },
                  ]}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
                    <Icon name="Check" size={14} color={theme.colors.foregroundMuted} />
                    <Text style={styles.metaText}>已确认该历史异常（记录保留，新错误仍会提醒）</Text>
                  </View>
                  {currentFailureKey ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="恢复该历史错误的红标提醒"
                      testID="vsc-health-unacknowledge"
                      disabled={ackSaving}
                      style={[
                        styles.btn,
                        { minHeight: 34, paddingHorizontal: 10 },
                        ackSaving ? styles.btnDisabled : null,
                      ]}
                      onPress={() => handleToggleFailureAck(false)}
                    >
                      <Text style={styles.btnText}>恢复红标</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {detail && detail.inputNeeded.length > 0 ? (
                <InputRequestPanel
                  theme={theme}
                  compact={compact || shortWideViewport}
                  sessionUri={sessionUri}
                  chatUri={detail.chatUri ?? selectedChatUri}
                  items={detail.inputNeeded}
                  fallback={readOnlyDetail}
                  savedInputDrafts={inputDrafts}
                  isAnswerInputFocused={answerInputFocused}
                  confirmingCancelItemId={confirmingCancelInputItemId}
                  onConfirmingCancelChange={handleConfirmingCancelInputChange}
                  onDismissFloatingOverlays={dismissFloatingOverlays}
                  onInputDraftChange={handleInputDraftChange}
                  onInputSelectionActiveChange={handleInnerInputSelectionActiveChange}
                  onOutputSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                  onInputInteractionActivity={markTextInputInteractionActivity}
                  onInputInteractionEnd={endTextInputInteraction}
                  onInputCompositionActiveChange={setTextInputCompositionActive}
                  onInputFocus={handleAnswerInputFocus}
                  onInputBlur={handleAnswerInputBlur}
                  onInputLayoutChange={handleAnswerInputLayoutChange}
                  onKeyboardActionChange={handleAnswerKeyboardActionChange}
                  onOpenFileLink={handleOpenFileLink}
                  onResolved={handleInputResolved}
                />
              ) : null}
            </ScrollView>
            </OutputTextLayoutBoundary>

            {detail &&
            !readOnlyDetail &&
            detail.inputNeeded.length > 0 &&
            !answerInputFocused &&
            !isKeyboardActive &&
            !isNearBottom ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="跳转到待处理问题或工具确认"
                testID="vsc-input-jump-pill"
                style={styles.inputJumpPill}
                onPress={handleJumpToLatest}
              >
                <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
                <Text style={styles.inputJumpPillText}>
                  有 {detail.inputNeeded.length} 项待处理 · 点击操作
                </Text>
              </Pressable>
            ) : hasUnreadOutput ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="有新输出，回到底部"
                testID="vsc-unread-jump"
                style={styles.unreadJumpPill}
                onPress={handleJumpToLatest}
              >
                <Icon name="ChevronDown" size={16} color={theme.colors.accentForeground} />
                <Text style={styles.btnPrimaryText}>有新输出 · 回到底部</Text>
              </Pressable>
            ) : null}
          </View>

          <View
            style={styles.dockedBannersWrap}
            testID="vsc-docked-banners"
          >
            {(() => {
              if (!detail || wireRecovering || isViewingStageChat) return null;
              const secondaryBannerItemCount = dockedBannerItemCount;
              const extraDraftBannerCount = secondaryBannerItemCount - pendingDisplayItems.length;
              const pendingQueueSummary = formatPendingQueueSummary(pendingQueue, {
                expanded: pendingListExpanded,
                extraDraftBannerCount,
              });
              const collapseSecondaryBannersForKeyboard =
                compact &&
                isKeyboardActive &&
                !confirmingRemovePending &&
                secondaryBannerItemCount > 0;
              if (
                shortWideKeyboard &&
                !confirmingRemovePending &&
                secondaryBannerItemCount > 0
              ) {
                return null;
              }
              if (collapseSecondaryBannersForKeyboard) {
                const summaryLabel =
                  pendingQueueSummary?.compactKeyboardLabel ??
                  `待发队列 / 恢复草稿共 ${secondaryBannerItemCount} 项（收起键盘查看）`;
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={summaryLabel}
                    testID="vsc-compact-banners-summary"
                    style={[styles.pendingBar, { minHeight: MIN_TOUCH_TARGET, justifyContent: "center" }]}
                    onPress={handleDismissKeyboard}
                  >
                    <View style={styles.pendingTop}>
                      <Text style={[styles.metaText, { flex: 1 }]} numberOfLines={1}>
                        {summaryLabel}
                      </Text>
                      <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
                    </View>
                  </Pressable>
                );
              }
              const visibleRemovedRecords = removedPendingExpanded
                ? removedPendingRecords
                : removedPendingRecords.slice(0, 1);
              const previewPendingItem =
                pendingDisplayItems.find((pm) => pm.displayState !== "removing") ??
                pendingDisplayItems[0] ??
                null;
              const firstPendingPreview = previewPendingItem
                ? previewPendingItem.text.replace(/\s+/g, " ").trim()
                : "";
              const hasSteeringPending = pendingQueueSummary?.hasSteeringPending ?? false;
              return (
                <>
            {pendingQueueSummary ? (
              <View style={styles.pendingBar} testID="vsc-pending-messages">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={pendingQueueSummary.accessibilityLabel}
                  accessibilityState={{ expanded: pendingListExpanded }}
                  testID="vsc-pending-summary-bar"
                  style={styles.pendingSummaryBar}
                  onPress={() => {
                    const next = !pendingListExpanded;
                    if (next) {
                      dismissFloatingOverlays();
                    }
                    setPendingListExpanded(next);
                  }}
                >
                  <View
                    style={[
                      styles.pendingBadge,
                      {
                        borderColor: hasSteeringPending ? theme.colors.statusWarning : theme.colors.accent,
                        flexShrink: 0,
                      },
                    ]}
                  >
                    <Text
                      testID="vsc-pending-count-badge"
                      style={{
                        fontSize: 11,
                        fontWeight: "700",
                        color: hasSteeringPending ? theme.colors.statusWarning : theme.colors.accent,
                      }}
                      numberOfLines={1}
                    >
                      {pendingQueueSummary.countBadgeParts}
                    </Text>
                  </View>
                  {pendingQueueSummary.addingBadgeText ? (
                    <Text
                      testID="vsc-pending-syncing-badge"
                      style={{
                        fontSize: 11,
                        fontWeight: "600",
                        color: theme.colors.statusWarning,
                        flexShrink: 0,
                      }}
                      numberOfLines={1}
                    >
                      {pendingQueueSummary.addingBadgeText}
                    </Text>
                  ) : null}
                  {pendingQueueSummary.removingBadgeText ? (
                    <Text
                      testID="vsc-pending-removing-badge"
                      style={{
                        fontSize: 11,
                        fontWeight: "600",
                        color: theme.colors.statusWarning,
                        flexShrink: 0,
                      }}
                      numberOfLines={1}
                    >
                      {pendingQueueSummary.removingBadgeText}
                    </Text>
                  ) : null}
                  {editingPending && !readOnlyDetail && !pendingListExpanded ? (
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: "600",
                        color: theme.colors.accent,
                        flexShrink: 0,
                      }}
                      numberOfLines={1}
                    >
                      编辑中
                    </Text>
                  ) : null}
                  <Text
                    style={styles.pendingSummaryPreview}
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    testID="vsc-pending-summary-preview"
                  >
                    {firstPendingPreview || "（空内容）"}
                  </Text>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 3,
                      flexShrink: 0,
                    }}
                  >
                    <Text
                      testID="vsc-pending-toggle-label"
                      style={{
                        fontSize: 12,
                        fontWeight: "600",
                        color: theme.colors.accent,
                      }}
                      numberOfLines={1}
                    >
                      {pendingListExpanded ? "收起" : "展开"}
                    </Text>
                    <Icon
                      name={pendingListExpanded ? "ChevronUp" : "ChevronDown"}
                      size={16}
                      color={theme.colors.accent}
                    />
                  </View>
                </Pressable>

                <AnimatedCollapsiblePanel
                  open={
                    pendingListExpanded &&
                    !(compact && isKeyboardActive) &&
                    !(compact && confirmingRemovePending)
                  }
                  estimatedHeight={pendingListHeight}
                  maxAnimatedHeight={pendingListMaxHeight + 16}
                  slideOffsetPx={4}
                  disabled={
                    isFollowUpSelecting ||
                    isInnerInputSelecting ||
                    isInnerOutputSelecting ||
                    scrollGestureActive
                  }
                  testID="vsc-pending-list-motion"
                >
                  <ScrollView
                    testID="vsc-pending-list-scroll"
                    nestedScrollEnabled
                    scrollEnabled
                    showsVerticalScrollIndicator
                    bounces
                    directionalLockEnabled
                    keyboardShouldPersistTaps="handled"
                    style={[
                      styles.pendingListScroll,
                      { height: pendingListHeight, maxHeight: pendingListMaxHeight },
                    ]}
                    contentContainerStyle={styles.pendingListScrollContent}
                  >
                    {pendingDisplayItems.map((pm, idx) => {
                      const isOptimisticReplacing = pm.displayState === "replacing";
                      const isOptimisticAdd = pm.displayState === "adding" || isOptimisticReplacing;
                      const isOptimisticRemoving = pm.displayState === "removing";
                      return (
                      <View
                        key={pm.id}
                        style={[
                          styles.pendingRow,
                          isOptimisticAdd || isOptimisticRemoving ? { opacity: 0.78 } : null,
                        ]}
                        testID={`vsc-pending-item-${pm.id}`}
                      >
                        <View style={styles.pendingTop}>
                          <View
                            style={[
                              styles.pendingBadge,
                              {
                                borderColor: pm.kind === "steering" ? theme.colors.statusWarning : theme.colors.accent,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                fontSize: 11,
                                fontWeight: "700",
                                color: pm.kind === "steering" ? theme.colors.statusWarning : theme.colors.accent,
                              }}
                              numberOfLines={1}
                            >
                              {pm.kind === "steering" ? "插队中 (Steer)" : `排队 #${idx + 1}`}
                            </Text>
                          </View>
                          {isOptimisticReplacing ? (
                            <Text
                              testID={`vsc-pending-optimistic-tag-${pm.id}`}
                              style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusWarning }}
                              numberOfLines={1}
                            >
                              {pm.slowSync ? "替换同步较慢" : "替换同步中"}
                            </Text>
                          ) : isOptimisticAdd ? (
                            <Text
                              testID={`vsc-pending-optimistic-tag-${pm.id}`}
                              style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusWarning }}
                              numberOfLines={1}
                            >
                              {pm.slowSync ? "同步较慢" : "同步中"}
                            </Text>
                          ) : isOptimisticRemoving ? (
                            <Text
                              testID={`vsc-pending-optimistic-tag-${pm.id}`}
                              style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusWarning }}
                              numberOfLines={1}
                            >
                              {pm.slowSync ? "移除较慢" : "移除中…"}
                            </Text>
                          ) : null}
                        </View>
                        <Text style={styles.alertText} numberOfLines={2} ellipsizeMode="tail">
                          {pm.text}
                        </Text>
                        {!isOptimisticAdd ? (
                        <View style={styles.pendingActionsRow} testID={`vsc-pending-actions-${pm.id}`}>
                          {pm.kind === "queued" ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`编辑排队消息 #${idx + 1}`}
                              testID={`vsc-pending-edit-${pm.id}`}
                              disabled={isOptimisticRemoving}
                              style={[
                                styles.pendingEditBtn,
                                isOptimisticRemoving ? styles.btnDisabled : null,
                              ]}
                              onPress={() => {
                                // Flush any debounced ordinary draft save BEFORE loading queued text
                                // and snapshot the pre-edit ordinary draft so auto-saving edits during
                                // pending-edit mode never clobbers a distinct pre-existing draft.
                                flushPendingChatDraft();
                                const latest = getMemoryChatDraft(sessionUri);
                                preEditNormalDraftRef.current = {
                                  prompt: latest?.prompt ?? (activePreservedEditId ? "" : followUpPrompt),
                                  promptEpoch: getChatPromptDraftEpoch(sessionUri),
                                  model: latest?.model ?? followUpModel,
                                  thinking: latest?.thinking ?? followUpThinking,
                                  thinkingExplicit:
                                    latest !== null
                                      ? isDraftThinkingExplicit(latest)
                                      : followUpThinkingExplicit,
                                  sourcePending: latest?.sourcePending ?? sourcePending,
                                  preservedEdits: [...(latest?.preservedEdits ?? preservedEdits)],
                                };
                                const pmThinkingExplicit = Boolean(pm.thinking);
                                userTouchedFollowUpRef.current = true;
                                userTouchedThinkingRef.current = pmThinkingExplicit;
                                overlay.dismissAll();
                                activePreservedEditIdRef.current = null;
                                editingPendingRef.current = pm;
                                followUpPromptRef.current = pm.text;
                                setActivePreservedEditId(null);
                                setConvertedEditNotice(null);
                                setDuplicateExecutionWarning(null);
                                setEditingPending(pm);
                                setFollowUpPrompt(pm.text);
                                setFollowUpModel(pm.model ?? null);
                                setFollowUpModelExplicit(Boolean(pm.model));
                                setFollowUpThinking(pm.thinking ?? null);
                                setFollowUpThinkingExplicit(pmThinkingExplicit);
                                setFollowUpResetRev((n) => n + 1);
                                setPendingListExpanded(false);
                                setComposerOpen(true);
                                setSendError(null);
                              }}
                            >
                              <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
                                编辑
                              </Text>
                            </Pressable>
                          ) : null}
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={
                              pm.kind === "steering" ? `撤回插队消息 #${idx + 1}` : `移除排队消息 #${idx + 1}`
                            }
                            testID={`vsc-pending-remove-${pm.id}`}
                                    disabled={readOnlyDetail || removePendingMutation.isPending || isOptimisticRemoving}
                            style={[
                              styles.pendingRemoveBtn,
                                      readOnlyDetail || removePendingMutation.isPending || isOptimisticRemoving ? styles.btnDisabled : null,
                            ]}
                            onPress={() => {
                              setRemoveRequestId(createClientRequestId("rmq"));
                              overlay.open("confirmRemovePending", pm);
                            }}
                          >
                            <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
                              {pm.kind === "steering" ? "撤回" : "移除"}
                            </Text>
                          </Pressable>
                        </View>
                        ) : null}
                      </View>
                      );
                    })}
                  </ScrollView>
                </AnimatedCollapsiblePanel>
                {confirmingRemovePending ? (
                  <View style={styles.pendingRemoveConfirmCard} testID="vsc-pending-remove-confirm">
                    <Text style={styles.pendingRemoveConfirmTitle}>
                      {confirmingRemovePending.kind === "steering"
                        ? "确认撤回这条插队消息？"
                        : "确认移除这条排队消息？"}
                    </Text>
                    <Text style={styles.pendingRemoveConfirmPreview} testID="vsc-pending-remove-preview">
                      {formatPendingPreview80(confirmingRemovePending.text)}
                    </Text>
                    <Text style={styles.alertText}>
                      移除后原文仍会在当前对话保留至少 10 分钟，可随时点「撤销 / 放回草稿」找回，不会自动发送。
                    </Text>
                    <View style={styles.confirmRow}>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-pending-remove-confirm-yes"
                        disabled={removePendingMutation.isPending}
                        style={[
                          styles.btn,
                          styles.btnDangerFill,
                          removePendingMutation.isPending ? styles.btnDisabled : null,
                        ]}
                        onPress={handleConfirmRemovePending}
                      >
                        <Text style={styles.btnPrimaryText}>
                          {removePendingMutation.isPending
                            ? "移除中…"
                            : confirmingRemovePending.kind === "steering"
                              ? "确认撤回"
                              : "确认移除"}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-pending-remove-confirm-no"
                        disabled={removePendingMutation.isPending}
                        style={[styles.btn, removePendingMutation.isPending ? styles.btnDisabled : null]}
                        onPress={() => overlay.close("confirmRemovePending")}
                      >
                        <Text style={styles.btnText}>取消</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}
            {removedPendingRecords.length > 0 ? (
              <View
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  gap: 6,
                }}
                testID="vsc-removed-pending-banner"
              >
                {visibleRemovedRecords.map((rec) => {
                  const isAutoAfterEdit = rec.source === "auto_after_edit";
                  const isAutoRevealed = Boolean(removedAutoRevealedIds[rec.id]);
                  return (
                    <View
                      key={`${rec.id}-${rec.removedAtMs}`}
                      style={{ gap: 4 }}
                      testID={`vsc-removed-pending-item-${rec.id}`}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap",
                        }}
                      >
                        <Text
                          style={{
                            flex: 1,
                            minWidth: 140,
                            color: theme.colors.foregroundMuted,
                            fontSize: 12,
                          }}
                          numberOfLines={1}
                        >
                          {isAutoAfterEdit
                            ? "已自动移除原排队消息（保留 10 分钟）"
                            : rec.kind === "steering"
                              ? `已撤回插队：${formatPendingPreview80(rec.text)}`
                              : `已移除排队：${formatPendingPreview80(rec.text)}`}
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                          {isAutoAfterEdit && !isAutoRevealed ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel="展开原排队消息恢复选项"
                              testID={`vsc-removed-pending-auto-reveal-${rec.id}`}
                              style={{
                                minHeight: MIN_TOUCH_TARGET,
                                paddingHorizontal: 8,
                                justifyContent: "center",
                              }}
                              onPress={() => {
                                dismissFloatingOverlays();
                                setRemovedAutoRevealedIds((prev) => ({
                                  ...prev,
                                  [rec.id]: true,
                                }));
                              }}
                            >
                              <Text
                                style={{
                                  color: theme.colors.foregroundMuted,
                                  fontSize: 12,
                                  fontWeight: "600",
                                }}
                              >
                                更多…
                              </Text>
                            </Pressable>
                          ) : (
                            <Pressable
                              accessibilityRole="button"
                              testID={`vsc-restore-removed-pending-${rec.id}`}
                              style={{
                                minHeight: MIN_TOUCH_TARGET,
                                paddingHorizontal: 10,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                                justifyContent: "center",
                              }}
                              onPress={() => handleRestoreRemovedPending(rec)}
                            >
                              <Text
                                style={{
                                  color: theme.colors.foregroundMuted,
                                  fontSize: 12,
                                  fontWeight: "600",
                                }}
                              >
                                {isAutoAfterEdit ? "找回原排队消息" : "撤销 / 放回草稿"}
                              </Text>
                            </Pressable>
                          )}
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="关闭已移除消息提示"
                            testID={`vsc-dismiss-removed-pending-${rec.id}`}
                            style={{
                              minWidth: MIN_TOUCH_TARGET,
                              minHeight: MIN_TOUCH_TARGET,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                            onPress={() => handleDismissRemovedPending(rec)}
                          >
                            <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
                          </Pressable>
                        </View>
                      </View>
                      {isAutoAfterEdit && isAutoRevealed ? (
                        <Text style={styles.metaText} numberOfLines={2}>
                          {formatPendingPreview80(rec.text)}
                        </Text>
                      ) : null}
                    </View>
                  );
                })}
                {removedPendingRecords.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-removed-pending-expand-toggle"
                    style={{
                      minHeight: MIN_TOUCH_TARGET,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      alignSelf: "flex-start",
                    }}
                    onPress={() => {
                      dismissFloatingOverlays();
                      setRemovedPendingExpanded((v) => !v);
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                      {removedPendingExpanded
                        ? "收起更多已移除消息"
                        : `展开其余 ${removedPendingRecords.length - 1} 条已移除消息`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {recoverableInputDraftGroups.length > 0 && savedInputDraftsExpanded ? (
              <View
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  gap: 6,
                }}
                testID="vsc-saved-input-drafts"
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text style={styles.metaText} numberOfLines={1}>
                      已保存 {recoverableInputDraftGroups.length} 组已结束问题草稿
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: savedInputDraftsExpanded }}
                    testID="vsc-saved-input-drafts-toggle"
                    style={{
                      minHeight: MIN_TOUCH_TARGET,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                    }}
                    onPress={() => {
                      dismissFloatingOverlays();
                      setSavedInputDraftsExpanded(false);
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: "600",
                      }}
                    >
                      收起
                    </Text>
                  </Pressable>
                </View>
                {recoverableInputDraftGroups.map((group) => {
                      const readable = group.questions
                        .map((question) => `${question.questionId}: ${question.preview}`)
                        .join("\n");
                      return (
                        <View
                          key={group.requestId}
                          style={styles.pendingRow}
                          testID={`vsc-saved-input-draft-${group.requestId}`}
                        >
                          <View style={styles.pendingTop}>
                            <Text
                              style={{
                                flex: 1,
                                color: theme.colors.foregroundMuted,
                                fontSize: 12,
                                fontWeight: "600",
                              }}
                              numberOfLines={1}
                            >
                              原问题 #{group.requestId.slice(0, 10)}
                            </Text>
                            <View style={{ flexDirection: "row", alignItems: "center" }}>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel="删除这组已结束问题草稿"
                                testID={`vsc-delete-input-draft-${group.requestId}`}
                                style={{
                                  minHeight: MIN_TOUCH_TARGET,
                                  paddingHorizontal: 10,
                                  justifyContent: "center",
                                }}
                                onPress={() => {
                                  dismissFloatingOverlays();
                                  handleInputDraftChange(group.requestId, null);
                                }}
                              >
                                <Text
                                  style={{
                                    color: theme.colors.statusDanger,
                                    fontSize: 12,
                                    fontWeight: "600",
                                  }}
                                >
                                  删除
                                </Text>
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                testID={`vsc-copy-input-draft-${group.requestId}`}
                                style={{
                                  minHeight: MIN_TOUCH_TARGET,
                                  paddingHorizontal: 10,
                                  justifyContent: "center",
                                }}
                                onPress={() => {
                                  dismissFloatingOverlays();
                                  void handleCopy(readable, "问答草稿");
                                }}
                              >
                                <Text
                                  style={{
                                    color: theme.colors.accent,
                                    fontSize: 12,
                                    fontWeight: "600",
                                  }}
                                >
                                  复制
                                </Text>
                              </Pressable>
                            </View>
                          </View>
                          <SelectableOutputText
                            text={readable}
                            selectionColor={theme.colors.accent}
                            onSelectionActiveChange={handleInnerOutputSelectionActiveChange}
                            style={styles.alertText}
                          />
                        </View>
                      );
                    })}
              </View>
            ) : null}
            {preservedEdits.length > 0 && !activePreservedEditId ? (
              <View
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  gap: 6,
                }}
                testID="vsc-preserved-edits-list"
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text style={styles.metaText} numberOfLines={1}>
                    已另存 {preservedEdits.length} 条未发送编辑草稿
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: preservedListExpanded }}
                    testID="vsc-preserved-edits-list-toggle"
                    style={{
                      minHeight: MIN_TOUCH_TARGET,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                    }}
                    onPress={() => {
                      dismissFloatingOverlays();
                      setPreservedListExpanded((v) => !v);
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: "600",
                      }}
                    >
                      {preservedListExpanded ? "收起" : "查看"}
                    </Text>
                  </Pressable>
                </View>
                {preservedListExpanded
                  ? preservedEdits.map((pe) => (
                      <View key={pe.id} style={styles.pendingRow} testID={`vsc-preserved-edit-${pe.id}`}>
                        <View style={styles.pendingTop}>
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                            恢复草稿 · {pe.kind === "steering" ? "原插队" : "原排队"}
                          </Text>
                          <View style={{ flexDirection: "row", gap: 8 }}>
                            <Pressable
                              accessibilityRole="button"
                              testID={`vsc-load-preserved-${pe.id}`}
                              style={{ minHeight: MIN_TOUCH_TARGET, paddingHorizontal: 10, justifyContent: "center" }}
                              onPress={() => {
                                flushPendingChatDraft();
                                const peExplicit = isDraftThinkingExplicit(pe);
                                userTouchedFollowUpRef.current = true;
                                userTouchedThinkingRef.current = peExplicit;
                                overlay.dismissAll();
                                editingPendingRef.current = null;
                                activePreservedEditIdRef.current = pe.id;
                                followUpPromptRef.current = pe.text;
                                setEditingPending(null);
                                setActivePreservedEditId(pe.id);
                                setPreservedBannerActionsOpen(false);
                                setConfirmDiscardPreservedId(null);
                                setFollowUpPrompt(pe.text);
                                setFollowUpModel(pe.model ?? null);
                                setFollowUpModelExplicit(Boolean(pe.model));
                                setFollowUpThinking(pe.thinking ?? null);
                                setFollowUpThinkingExplicit(peExplicit);
                                setFollowUpResetRev((n) => n + 1);
                                setComposerOpen(true);
                                setSendError(null);
                                setConvertedEditNotice({
                                  kind: latestPendingIdsRef.current.has(pe.id) ? "still_queued" : "consumed",
                                  pendingId: pe.id,
                                  pendingKind: pe.kind,
                                  message: pe.reason ?? "正在编辑已保留的追问草稿（未覆盖原追问草稿，未自动发送）。",
                                });
                              }}
                            >
                              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                                加载编辑
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              testID={`vsc-copy-preserved-${pe.id}`}
                              style={{ minHeight: MIN_TOUCH_TARGET, paddingHorizontal: 10, justifyContent: "center" }}
                              onPress={() => {
                                dismissFloatingOverlays();
                                void handleCopy(pe.text, "恢复草稿");
                              }}
                            >
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                                复制
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              testID={`vsc-remove-preserved-${pe.id}`}
                              style={{ minHeight: MIN_TOUCH_TARGET, paddingHorizontal: 10, justifyContent: "center" }}
                              onPress={() => {
                                dismissFloatingOverlays();
                                bumpChatPreservedEditEpoch(sessionUri, pe.id);
                                const next = preservedEdits.filter((item) => item.id !== pe.id);
                                setPreservedEdits(next);
                                const latest = getMemoryChatDraft(sessionUri);
                                const nextDraft = buildChatDraft({
                                  prompt: latest?.prompt ?? "",
                                  preservedEdits: next,
                                });
                                persistChatDraftNow(
                                  sessionUri,
                                  isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
                                );
                              }}
                            >
                              <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "600" }}>
                                丢弃
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                        <Text style={styles.alertText} numberOfLines={2}>
                          {pe.text}
                        </Text>
                      </View>
                    ))
                  : null}
              </View>
            ) : null}
            {conflictSnapshots.length > 0 ? (
              <View style={styles.pendingBar} testID="vsc-chat-conflict-snapshots">
                <Text style={styles.metaText}>
                  冲突保留的另一端草稿完整快照（与当前草稿独立保存，发送或清空当前草稿不会删除）
                </Text>
                {conflictSnapshots.map((snap) => {
                  const qCount = Object.values(snap.inputDrafts ?? {}).reduce(
                    (sum, m) => sum + Object.keys(m ?? {}).length,
                    0,
                  );
                  const editCount = snap.preservedEdits?.length ?? 0;
                  return (
                    <View key={snap.id} style={styles.pendingRow} testID={`vsc-chat-conflict-snap-${snap.id}`}>
                      <View style={styles.pendingTop}>
                        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
                          完整快照
                          {snap.model ? ` · ${snap.model}` : ""}
                          {snap.thinking ? ` (${snap.thinking})` : ""}
                          {qCount > 0 ? ` · ${qCount} 项问题回答` : ""}
                          {editCount > 0 ? ` · ${editCount} 条排队编辑` : ""}
                        </Text>
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          <Pressable
                            accessibilityRole="button"
                            testID={`vsc-restore-chat-snap-${snap.id}`}
                            style={{ minHeight: MIN_TOUCH_TARGET, paddingHorizontal: 10, justifyContent: "center" }}
                            onPress={() => handleRestoreChatConflictSnapshot(snap)}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                              恢复到编辑器
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID={`vsc-discard-chat-snap-${snap.id}`}
                            style={{ minHeight: MIN_TOUCH_TARGET, paddingHorizontal: 10, justifyContent: "center" }}
                            onPress={() => handleDiscardChatConflictSnapshot(snap.id)}
                          >
                            <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "600" }}>
                              丢弃快照
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                      <Text style={styles.alertText} numberOfLines={3}>
                        {snap.prompt.length > 0 ? snap.prompt : "（无追问文本，仅含问题回答或排队编辑快照）"}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
                </>
              );
            })()}
          </View>

        {detail ? (
          <>
          <View
            style={[
              styles.footerBar,
              landscapeAdaptiveKeyboard
                ? {
                    paddingTop: 4,
                    paddingBottom: 4,
                    gap: 6,
                  }
                : null,
              answerInputFocused && isKeyboardActive ? { display: "none" } : null,
            ]}
            testID="vsc-followup-bar"
          >
            {duplicateExecutionWarning && !landscapeAdaptiveKeyboard ? (
              <View
                style={styles.alertCard}
                testID="vsc-pending-already-executed-notice"
                accessibilityRole="alert"
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <View style={[styles.alertHeader, { flex: 1 }]}>
                    <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
                    <Text style={styles.alertTitle}>{duplicateExecutionWarning}</Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-dismiss-duplicate-warning"
                    style={{ minHeight: MIN_TOUCH_TARGET, paddingHorizontal: 10, justifyContent: "center" }}
                    onPress={() => {
                      dismissFloatingOverlays();
                      setDuplicateExecutionWarning(null);
                    }}
                  >
                    <Text style={styles.metaText}>知道了</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
            {confirmingStop && !readOnlyDetail && isTurnRunning ? (
              <View style={{ gap: 8 }} testID="vsc-stop-confirm">
                <View style={styles.alertHeader}>
                  <Icon name="AlertTriangle" size={18} color={theme.colors.statusDanger} />
                  <Text style={styles.alertTitle}>确认停止当前回复？</Text>
                </View>
                <Text style={styles.alertText}>
                  将仅取消“{title}”正在进行的这一轮回复，不会删除对话记录。
                </Text>
                <View style={styles.confirmRow}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-stop-confirm-yes"
                    disabled={stopMutation.isPending}
                    style={[styles.btn, styles.btnDangerFill, stopMutation.isPending ? styles.btnDisabled : null]}
                    onPress={() => {
                      if (readOnlyDetail || requestGuard.isLocked("stop") || stopMutation.isPending) return;
                      const reqId = createClientRequestId("stop");
                      const token = requestGuard.begin("stop", undefined, { lock: true });
                      stopMutation.mutate({
                        token,
                        requestId: reqId,
                        targetSessionUri: sessionUri,
                        targetChatUri: streamState.detail?.chatUri ?? selectedChatUri,
                      });
                    }}
                  >
                    <Text style={styles.btnPrimaryText}>
                      {stopMutation.isPending ? "正在停止…" : "确认停止"}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-stop-confirm-no"
                    disabled={stopMutation.isPending}
                    style={styles.btn}
                    onPress={() => overlay.close("confirmStop")}
                  >
                    <Text style={styles.btnText}>取消</Text>
                  </Pressable>
                </View>
              </View>
            ) : readOnlyDetail ? (
              <View style={styles.refusalNote} testID="vsc-followup-fallback-refused">
                <Icon name="CircleAlert" size={16} color={theme.colors.statusWarning} />
                <Text style={styles.metaText}>
                  {wireRecovering ? "正在重新同步，暂不支持发送追问。" : "当前为单次降级只读快照（非实时），暂不支持发送追问。"}
                </Text>
              </View>
            ) : isViewingStageChat ? (
              <Pressable
                accessibilityRole="button"
                style={[styles.btn, styles.btnPrimary]}
                onPress={handleReturnMainChat}
              >
                <Icon name="ChevronLeft" size={16} color={theme.colors.accentForeground} />
                <Text style={styles.btnPrimaryText}>返回主对话继续输入</Text>
              </Pressable>
            ) : !composerOpen ? (
              <View style={{ gap: 8 }}>
                {draftLoadError && !landscapeAdaptiveKeyboard ? (
                  <View style={styles.alertInfoCard} testID="vsc-draft-load-error" accessibilityRole="alert">
                    <Text style={styles.btnDangerText}>
                      {formatDraftLoadErrorMessage(draftLoadError, "chat")}
                    </Text>
                    <View style={styles.confirmRow}>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-draft-load-retry"
                        style={styles.btn}
                        onPress={() => {
                          dismissFloatingOverlays();
                          runChatDraftLoad(sessionUri, { allowAutoRetry: false, manual: true });
                        }}
                      >
                        <Text style={styles.btnText}>
                          {draftLoadRetrying ? "正在重试读取…" : "重试读取草稿"}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
                {draftSaveWarning && !landscapeAdaptiveKeyboard ? (
                  <View style={styles.alertInfoCard} testID="vsc-draft-save-warning">
                    <Text style={styles.btnDangerText}>{draftSaveWarning.message}</Text>
                    {draftSaveWarning.serverDraft ? (
                      <Text style={styles.metaText} numberOfLines={2} testID="vsc-draft-conflict-preview">
                        服务端草稿预览：
                        {draftSaveWarning.serverDraft.prompt?.trim()
                          ? draftSaveWarning.serverDraft.prompt.trim()
                          : draftSaveWarning.serverDraft.preservedEdits?.length
                            ? `（${draftSaveWarning.serverDraft.preservedEdits.length} 条保留草稿）`
                            : "（含待回答问题草稿）"}
                      </Text>
                    ) : null}
                    {draftSaveWarning.kind === "error" ? (
                      <View style={styles.confirmRow}>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-draft-retry-save"
                          style={styles.btn}
                          onPress={handleRetryDraftSave}
                        >
                          <Text style={styles.btnText}>重试保存</Text>
                        </Pressable>
                      </View>
                    ) : confirmingDraftOverwrite ? (
                      <View style={{ gap: 6 }} testID="vsc-draft-overwrite-confirm">
                        <Text style={styles.btnDangerText}>
                          {draftSaveWarning.serverDraft
                            ? "确认用当前本地草稿覆盖服务端草稿？另一端未发送的草稿内容将被永久丢弃，无法恢复。"
                            : "确认以当前本地草稿重新写入磁盘？另一端此前已清空该草稿。"}
                        </Text>
                        <View style={styles.confirmRow}>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-overwrite-yes"
                            style={[styles.btn, styles.btnDangerFill]}
                            onPress={handleConfirmedOverwriteServerDraft}
                          >
                            <Text style={styles.btnPrimaryText}>确认覆盖（丢弃另一端）</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-overwrite-cancel"
                            style={styles.btn}
                            onPress={() => overlay.close("confirmDraftOverwrite")}
                          >
                            <Text style={styles.btnText}>取消</Text>
                          </Pressable>
                        </View>
                      </View>
                    ) : (
                      <View style={styles.confirmRow}>
                        {draftSaveWarning.serverDraft ? (
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-keep-both"
                            style={[styles.btn, styles.btnPrimary]}
                            onPress={handleKeepBothConflictingDrafts}
                          >
                            <Text style={styles.btnPrimaryText}>保留两份草稿</Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-draft-overwrite-ask"
                          style={[styles.btn, styles.btnDanger]}
                          onPress={() => overlay.open("confirmDraftOverwrite")}
                        >
                          <Text style={styles.btnDangerText}>覆盖服务端草稿…</Text>
                        </Pressable>
                      </View>
                    )}
                  </View>
                ) : null}
                {uncertainSendBannerNode}
                {isKeyboardActive ? (
                  <View
                    style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                    testID="vsc-footer-keyboard-row"
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={isTurnRunning ? "打开插队或排队输入框" : "打开追问输入框"}
                      testID="vsc-open-followup"
                      style={[styles.btn, styles.btnPrimary, { flex: 1 }]}
                      onPress={() => {
                        dismissFloatingOverlays();
                        overlay.close("confirmSend");
                        setComposerOpen(true);
                        setSendError(null);
                      }}
                    >
                      <Icon name="Send" size={15} color={theme.colors.accentForeground} />
                      <Text style={styles.btnPrimaryText} numberOfLines={1}>
                        {followUpPrompt.trim()
                          ? "继续编辑草稿"
                          : isTurnRunning
                            ? "插队 / 排队"
                            : "继续追问"}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="收起键盘"
                      testID="vsc-footer-dismiss-keyboard"
                      style={[styles.btn, { paddingHorizontal: 12, flexShrink: 0 }]}
                      onPress={handleDismissKeyboard}
                    >
                      <KeyboardDismissIcon color={theme.colors.foreground} size={17} />
                      <Text style={styles.btnText} numberOfLines={1}>收起键盘</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={isTurnRunning ? "打开插队或排队输入框" : "打开追问输入框"}
                    testID="vsc-open-followup"
                    style={[styles.btn, styles.btnPrimary]}
                    onPress={() => {
                      dismissFloatingOverlays();
                      overlay.close("confirmSend");
                      setComposerOpen(true);
                      setSendError(null);
                    }}
                  >
                    <Icon name="Send" size={16} color={theme.colors.accentForeground} />
                    <Text style={styles.btnPrimaryText}>
                      {followUpPrompt.trim()
                        ? isTurnRunning
                          ? "继续编辑草稿（可插队 / 排队）"
                          : "继续编辑追问草稿"
                        : isTurnRunning
                          ? "输入新消息（插队 Steer / 排队 Queue）"
                          : "继续追问"}
                    </Text>
                  </Pressable>
                )}
              </View>
            ) : confirmingSendMode !== null && !editingPending ? (
              <View style={{ gap: 8 }} testID="vsc-followup-confirm">
                <Text style={styles.alertTitle} testID="vsc-followup-confirm-title">
                  {isTurnRunning
                    ? confirmingSendMode === "steer"
                      ? "当前轮次运行中：确认以「插队 (Steer)」发送？"
                      : confirmingSendMode === "queue"
                        ? "当前轮次运行中：确认以「排队 (Queue)」加入队列？"
                        : "当前轮次正在运行（非空闲）：请选择插队或排队发送"
                    : "确认向该 VS Code 对话发送追问？"}
                </Text>
                <Text style={styles.alertText} numberOfLines={4}>
                  {followUpPrompt.trim()}
                </Text>
                {effectiveFollowUpModelId ? (
                  <Text style={styles.metaText} testID="vsc-followup-confirm-model">
                    模型：{selectedModelObj?.id || effectiveFollowUpModelId}
                    {selectedModelObj && selectedModelObj.thinkingLevels.length === 0
                      ? " · Host 未暴露可调思考档位（按模型默认）"
                      : visibleFollowUpThinking
                        ? ` · thinking: ${
                            selectedModelObj
                              ? modelThinkingLabel(selectedModelObj, visibleFollowUpThinking)
                              : visibleFollowUpThinking
                          }`
                        : selectedModelObj?.defaultThinking
                          ? ` · 模型默认档位 (${selectedModelObj.defaultThinking})`
                          : " · 模型默认档位"}
                  </Text>
                ) : null}
                {followUpModelStatusNote ? (
                  <Text style={styles.metaText} testID="vsc-followup-confirm-model-note">
                    {followUpModelStatusNote}
                  </Text>
                ) : null}
                {sendError ? <Text style={styles.btnDangerText}>{sendError}</Text> : null}
                {landscapeAdaptiveKeyboard &&
                (draftLoadError || draftSaveWarning || duplicateExecutionWarning) ? (
                  <Text
                    style={styles.btnDangerText}
                    numberOfLines={1}
                    testID="vsc-landscape-composer-warning"
                  >
                    有草稿或同步警告，收起键盘后查看详情
                  </Text>
                ) : null}
                {landscapeAdaptiveKeyboard && uncertainSend ? (
                  <Text
                    style={styles.btnDangerText}
                    numberOfLines={1}
                    testID="vsc-landscape-send-uncertain"
                  >
                    上一次发送仍需确认，收起键盘查看
                  </Text>
                ) : null}
                {landscapeAdaptiveKeyboard ? null : uncertainSendBannerNode}
                <View style={styles.confirmRow}>
                  {isTurnRunning && confirmingSendMode === "send" ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-followup-confirm-steer"
                        disabled={sendMutation.isPending || isUncertainSendBlockingCurrentDraft}
                        style={[
                          styles.btn,
                          styles.btnWarn,
                          sendMutation.isPending || isUncertainSendBlockingCurrentDraft
                            ? styles.btnDisabled
                            : null,
                        ]}
                        onPress={() => handleDispatchSend("steer")}
                      >
                        <Text style={styles.btnText}>
                          {sendMutation.isPending ? "正在发送…" : "插队 (Steer)"}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-followup-confirm-queue"
                        disabled={sendMutation.isPending || isUncertainSendBlockingCurrentDraft}
                        style={[
                          styles.btn,
                          styles.btnPrimary,
                          sendMutation.isPending || isUncertainSendBlockingCurrentDraft
                            ? styles.btnDisabled
                            : null,
                        ]}
                        onPress={() => handleDispatchSend("queue")}
                      >
                        <Text style={styles.btnPrimaryText}>
                          {sendMutation.isPending ? "正在发送…" : "排队 (Queue)"}
                        </Text>
                      </Pressable>
                    </>
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-followup-confirm-yes"
                      disabled={sendMutation.isPending || isUncertainSendBlockingCurrentDraft}
                      style={[
                        styles.btn,
                        isTurnRunning && confirmingSendMode === "steer" ? styles.btnWarn : styles.btnPrimary,
                        sendMutation.isPending || isUncertainSendBlockingCurrentDraft
                          ? styles.btnDisabled
                          : null,
                      ]}
                      onPress={() =>
                        handleDispatchSend(
                          isTurnRunning
                            ? confirmingSendMode === "steer"
                              ? "steer"
                              : "queue"
                            : "send",
                        )
                      }
                    >
                      <Text
                        style={
                          isTurnRunning && confirmingSendMode === "steer"
                            ? styles.btnText
                            : styles.btnPrimaryText
                        }
                      >
                        {sendMutation.isPending
                          ? "正在发送…"
                          : isTurnRunning
                            ? confirmingSendMode === "steer"
                              ? "确认插队发送"
                              : "确认加入队列"
                            : "确认发送"}
                      </Text>
                    </Pressable>
                  )}
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-followup-confirm-back"
                    disabled={sendMutation.isPending}
                    style={styles.btn}
                    onPress={() => overlay.close("confirmSend")}
                  >
                    <Text style={styles.btnText}>返回修改</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View
                style={{
                  gap: landscapeAdaptiveKeyboard ? 6 : 8,
                  ...(landscapeFocusComposer
                    ? {
                        flexDirection: "row-reverse" as const,
                        alignItems: "center" as const,
                        minWidth: 0,
                      }
                    : {}),
                }}
                testID="vsc-followup-editor"
              >
                {/* Top bar above input: when keyboard is open/focused, collapses model into a small chip
                    and places submit/save buttons + dismiss-keyboard (⌄) directly above the input so
                    the keyboard can NEVER cover submit controls. */}
                <View
                  style={[
                    styles.modelRow,
                    landscapeFocusComposer
                      ? {
                          flexShrink: 0,
                          gap: 4,
                        }
                      : null,
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${
                      isModelPickerVisible ? "收起" : "展开"
                    }模型选择列表，当前 ${
                      selectedModelObj?.name || effectiveFollowUpModelId || "默认模型"
                    }${visibleFollowUpThinking ? `，档位 ${visibleFollowUpThinking}` : ""}`}
                    accessibilityState={{ expanded: isModelPickerVisible }}
                    testID="vsc-followup-model-toggle"
                    style={[
                      styles.modelChip,
                      landscapeFocusComposer
                        ? { paddingHorizontal: 8, maxWidth: 128 }
                        : isKeyboardActive
                        ? { paddingHorizontal: 8, maxWidth: "48%" }
                        : { maxWidth: "100%" },
                    ]}
                    onPress={() => {
                      if (isModelPickerVisible) {
                        closeModelPicker();
                        return;
                      }
                      // Mutually collapse expanded queue list & sibling overlays via unified controller.
                      setPendingListExpanded(false);
                      if (isKeyboardActive) {
                        inputFocusedRef.current = false;
                        answerInputFocusedRef.current = false;
                        focusedAnswerInputRef.current = null;
                        modelSearchFocusedRef.current = false;
                        setInputFocused(false);
                        setAnswerInputFocused(false);
                        setModelSearchFocused(false);
                        Keyboard.dismiss();
                      }
                      void composeOptionsQuery.refetch();
                      overlay.open("modelPicker");
                    }}
                  >
                    <View style={{ flexShrink: 0 }}>
                      <Icon name="Sparkles" size={14} color={theme.colors.accent} />
                    </View>
                    <Text
                      testID="vsc-followup-model-label"
                      style={[styles.btnText, { flexShrink: 1, minWidth: 0 }]}
                      numberOfLines={1}
                      ellipsizeMode="tail"
                    >
                      {selectedModelObj?.name || effectiveFollowUpModelId || "默认模型"}
                    </Text>
                    {visibleFollowUpThinking ? (
                      <Text
                        testID="vsc-followup-model-tier"
                        style={styles.modelTierBadge}
                        numberOfLines={1}
                      >
                        {selectedModelObj
                          ? modelThinkingLabel(selectedModelObj, visibleFollowUpThinking)
                          : visibleFollowUpThinking}
                      </Text>
                    ) : null}
                    <View style={{ flexShrink: 0 }}>
                      <Icon
                        name={isModelPickerVisible ? "ChevronUp" : "ChevronDown"}
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                    </View>
                  </Pressable>

                  {isKeyboardActive ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {landscapeAdaptiveKeyboard ? (
                        <AttachmentPicker
                          workspaceFolder={
                            streamState.detail && !streamState.detail.workspaceless
                              ? streamState.detail.folder
                              : null
                          }
                          attachments={followUpImageAttachments}
                          onChange={(next) => {
                            bumpChatPromptDraftEpoch(sessionUri);
                            setFollowUpImageAttachments(next);
                            rotateSendRequestIdForTarget(sendTargetKey);
                          }}
                          theme={theme}
                          compact
                          triggerVariant="icon"
                          hideSelectedChips
                          onInputInteractionActivity={markTextInputInteractionActivity}
                          onInputInteractionEnd={endTextInputInteraction}
                          onInputCompositionActiveChange={setTextInputCompositionActive}
                        />
                      ) : null}
                      {editingPending ? (
                        <>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-followup-queue"
                            disabled={
                              !followUpPrompt.trim() ||
                              sendMutation.isPending ||
                              isUncertainSendBlockingCurrentDraft
                            }
                            style={[
                              styles.compactActionBtn,
                              styles.btnPrimary,
                              !followUpPrompt.trim() ||
                              sendMutation.isPending ||
                              isUncertainSendBlockingCurrentDraft
                                ? styles.btnDisabled
                                : null,
                            ]}
                            onPress={() => handleOutboundActionPress("queue")}
                          >
                            <Text style={styles.btnPrimaryText}>
                              {sendMutation.isPending ? "排队中…" : "排队修改"}
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-pending-save-edit"
                            disabled={!followUpPrompt.trim()}
                            style={[
                              styles.compactActionBtn,
                              !followUpPrompt.trim() ? styles.btnDisabled : null,
                            ]}
                            onPress={handleSavePendingEditAsDraft}
                          >
                            <Text style={styles.btnText}>存草稿</Text>
                          </Pressable>
                        </>
                      ) : isTurnRunning ? (
                        <>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-followup-steer"
                            disabled={
                              !hasFollowUpContent ||
                              sendMutation.isPending ||
                              isUncertainSendBlockingCurrentDraft
                            }
                            style={[
                              styles.compactActionBtn,
                              styles.btnWarn,
                              !hasFollowUpContent ||
                              sendMutation.isPending ||
                              isUncertainSendBlockingCurrentDraft
                                ? styles.btnDisabled
                                : null,
                            ]}
                            onPress={() => {
                              if (!hasFollowUpContent || isUncertainSendBlockingCurrentDraft) return;
                              setSendError(null);
                              overlay.open("confirmSend", "steer");
                            }}
                          >
                            <Text style={styles.btnText}>插队</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-followup-queue"
                            disabled={
                              !hasFollowUpContent ||
                              sendMutation.isPending ||
                              isUncertainSendBlockingCurrentDraft
                            }
                            style={[
                              styles.compactActionBtn,
                              styles.btnPrimary,
                              !hasFollowUpContent ||
                              sendMutation.isPending ||
                              isUncertainSendBlockingCurrentDraft
                                ? styles.btnDisabled
                                : null,
                            ]}
                            onPress={() => {
                              if (!hasFollowUpContent || isUncertainSendBlockingCurrentDraft) return;
                              handleOutboundActionPress("queue");
                            }}
                          >
                            <Text style={styles.btnPrimaryText}>
                              {sendMutation.isPending ? "排队中…" : "排队"}
                            </Text>
                          </Pressable>
                        </>
                      ) : (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-next"
                          accessibilityState={{
                            selected: inlineOutboundConfirmation.isArmed("send"),
                          }}
                          disabled={!hasFollowUpContent || isUncertainSendBlockingCurrentDraft}
                          style={[
                            styles.compactActionBtn,
                            styles.btnPrimary,
                            !hasFollowUpContent || isUncertainSendBlockingCurrentDraft
                              ? styles.btnDisabled
                              : null,
                          ]}
                          onPress={() => {
                            if (!hasFollowUpContent || isUncertainSendBlockingCurrentDraft) return;
                            handleOutboundActionPress("send");
                          }}
                        >
                          <Icon name="Send" size={13} color={theme.colors.accentForeground} />
                          <Text style={styles.btnPrimaryText}>
                            {inlineOutboundConfirmation.isArmed("send") ? "再点发送" : "发送"}
                          </Text>
                        </Pressable>
                      )}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="收起键盘"
                        testID="vsc-followup-dismiss-keyboard"
                        style={styles.dismissKbBtn}
                        onPress={handleDismissKeyboard}
                      >
                        <KeyboardDismissIcon color={theme.colors.foregroundMuted} size={17} />
                      </Pressable>
                    </View>
                  ) : (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {editingPending ? (
                        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                          正在编辑排队消息
                        </Text>
                      ) : draftRestoredNotice && followUpPrompt.trim() ? (
                        <Text style={styles.metaText} testID="vsc-followup-draft-restored">
                          已恢复草稿
                        </Text>
                      ) : null}
                      {Platform.OS !== "web" ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel="收起键盘"
                          testID="vsc-followup-dismiss-keyboard"
                          style={styles.dismissKbBtn}
                          onPress={handleDismissKeyboard}
                        >
                          <KeyboardDismissIcon color={theme.colors.foregroundMuted} size={17} />
                        </Pressable>
                      ) : null}
                    </View>
                  )}
                </View>

                {draftLoadError && !landscapeAdaptiveKeyboard ? (
                  <View style={styles.alertInfoCard} testID="vsc-draft-load-error" accessibilityRole="alert">
                    <Text style={styles.btnDangerText}>
                      {formatDraftLoadErrorMessage(draftLoadError, "chat")}
                    </Text>
                    <View style={styles.confirmRow}>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-draft-load-retry"
                        style={styles.btn}
                        onPress={() => {
                          dismissFloatingOverlays();
                          runChatDraftLoad(sessionUri, { allowAutoRetry: false, manual: true });
                        }}
                      >
                        <Text style={styles.btnText}>
                          {draftLoadRetrying ? "正在重试读取…" : "重试读取草稿"}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}

                {draftSaveWarning && !landscapeAdaptiveKeyboard ? (
                  <View style={styles.alertInfoCard} testID="vsc-draft-save-warning">
                    <Text style={styles.btnDangerText}>{draftSaveWarning.message}</Text>
                    {draftSaveWarning.serverDraft ? (
                      <Text style={styles.metaText} numberOfLines={2} testID="vsc-draft-conflict-preview">
                        服务端草稿预览：
                        {draftSaveWarning.serverDraft.prompt?.trim()
                          ? draftSaveWarning.serverDraft.prompt.trim()
                          : draftSaveWarning.serverDraft.preservedEdits?.length
                            ? `（${draftSaveWarning.serverDraft.preservedEdits.length} 条保留草稿）`
                            : "（含待回答问题草稿）"}
                      </Text>
                    ) : null}
                    {draftSaveWarning.kind === "error" ? (
                      <View style={styles.confirmRow}>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-draft-retry-save"
                          style={styles.btn}
                          onPress={handleRetryDraftSave}
                        >
                          <Text style={styles.btnText}>重试保存</Text>
                        </Pressable>
                      </View>
                    ) : confirmingDraftOverwrite ? (
                      <View style={{ gap: 6 }} testID="vsc-draft-overwrite-confirm">
                        <Text style={styles.btnDangerText}>
                          {draftSaveWarning.serverDraft
                            ? "确认用当前本地草稿覆盖服务端草稿？另一端未发送的草稿内容将被永久丢弃，无法恢复。"
                            : "确认以当前本地草稿重新写入磁盘？另一端此前已清空该草稿。"}
                        </Text>
                        <View style={styles.confirmRow}>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-overwrite-yes"
                            style={[styles.btn, styles.btnDangerFill]}
                            onPress={handleConfirmedOverwriteServerDraft}
                          >
                            <Text style={styles.btnPrimaryText}>确认覆盖（丢弃另一端）</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-overwrite-cancel"
                            style={styles.btn}
                            onPress={() => overlay.close("confirmDraftOverwrite")}
                          >
                            <Text style={styles.btnText}>取消</Text>
                          </Pressable>
                        </View>
                      </View>
                    ) : (
                      <View style={styles.confirmRow}>
                        {draftSaveWarning.serverDraft ? (
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-keep-both"
                            style={[styles.btn, styles.btnPrimary]}
                            onPress={handleKeepBothConflictingDrafts}
                          >
                            <Text style={styles.btnPrimaryText}>保留两份草稿</Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-draft-overwrite-ask"
                          style={[styles.btn, styles.btnDanger]}
                          onPress={() => overlay.open("confirmDraftOverwrite")}
                        >
                          <Text style={styles.btnDangerText}>覆盖服务端草稿…</Text>
                        </Pressable>
                      </View>
                    )}
                  </View>
                ) : null}

                <View
                  style={[
                    styles.composerInputWrap,
                    landscapeFocusComposer
                      ? { flex: 1, minWidth: 120 }
                      : null,
                  ]}
                  testID="vsc-followup-input-wrap"
                >
                  <ImeSafeTextInput
                    {...followUpTextInputInteractionProps}
                    accessibilityLabel="输入追问内容"
                    testID="vsc-followup-input"
                    style={[
                      styles.composerInput,
                      landscapeAdaptiveKeyboard
                        ? {
                            minHeight: 52,
                            maxHeight: 76,
                            padding: 8,
                            lineHeight: 18,
                          }
                        : null,
                    ]}
                    multiline
                    placeholder={
                      editingPending
                        ? "修改排队消息内容（已自动保存）…"
                        : isTurnRunning
                          ? "当前轮次运行中：输入后可选择「插队」或「排队」…"
                          : "输入要继续发送给 VS Code 对话的内容…"
                    }
                    placeholderTextColor={theme.colors.foregroundMuted}
                    initialValue={followUpPrompt}
                    resetRevision={followUpResetRev}
                    onSelectionActiveChange={handleFollowUpSelectionActiveChange}
                    onFocus={() => {
                      // Mark composer focused BEFORE dismissing overlays so transferring focus
                      // from modelPicker search directly to the composer never dismisses the keyboard.
                      inputFocusedRef.current = true;
                      setInputFocused(true);
                      // Dismiss any open floating popover or unconfirmed pending-removal card
                      // when user shifts focus to the composer.
                      overlay.dismissMatching(
                        (entry) =>
                          FLOATING_OVERLAY_KINDS.has(entry.kind) ||
                          entry.kind === "confirmRemovePending",
                      );
                      onInputFocus();
                      scheduleKeepRecentOutputVisible(80);
                    }}
                    onBlur={() => {
                      inputFocusedRef.current = false;
                      setInputFocused(false);
                    }}
                    onAutoGrowMetricsChange={() => {
                      if (inputFocusedRef.current) {
                        scheduleKeepRecentOutputVisible();
                      }
                    }}
                    onChangeText={(text) => {
                      userTouchedFollowUpRef.current = true;
                      followUpPromptRef.current = text;
                      setFollowUpPrompt(text);
                      setDraftRestoredNotice(false);
                      rotateSendRequestIdForTarget(sendTargetKey);
                      if (editingPending) {
                        const validThink =
                          selectedModelObj && followUpThinking && selectedModelObj.thinkingLevels.includes(followUpThinking)
                            ? followUpThinking
                            : null;
                        schedulePendingEditAutoSave(
                          editingPending,
                          text,
                          followUpModel,
                          visibleFollowUpThinking,
                          followUpThinkingExplicit,
                        );
                        return;
                      }
                      if (activePreservedEditId) {
                        bumpChatPreservedEditEpoch(sessionUri, activePreservedEditId);
                        const latest = getMemoryChatDraft(sessionUri);
                        const nextPreserved = preservedEdits.map((pe) =>
                          pe.id === activePreservedEditId
                            ? { ...pe, text, savedAt: new Date().toISOString() }
                            : pe,
                        );
                        setPreservedEdits(nextPreserved);
                        scheduleChatDraftSave(
                          sessionUri,
                          buildChatDraft({
                            prompt: latest?.prompt ?? "",
                            preservedEdits: nextPreserved,
                            activePreservedEditId,
                          }),
                        );
                        return;
                      }
                      bumpChatPromptDraftEpoch(sessionUri);
                      if (text.trim().length === 0 && sourcePending) {
                        setSourcePending(null);
                        setConvertedEditNotice(null);
                        scheduleChatDraftSave(sessionUri, buildChatDraft({ prompt: text, sourcePending: null }));
                        return;
                      }
                      scheduleChatDraftSave(sessionUri, buildChatDraft({ prompt: text }));
                    }}
                  />
                </View>
                {!editingPending &&
                !activePreservedEditId &&
                !landscapeAdaptiveKeyboard ? (
                  <AttachmentPicker
                    workspaceFolder={
                      streamState.detail && !streamState.detail.workspaceless
                        ? streamState.detail.folder
                        : null
                    }
                    attachments={followUpImageAttachments}
                    onChange={(next) => {
                      bumpChatPromptDraftEpoch(sessionUri);
                      setFollowUpImageAttachments(next);
                      rotateSendRequestIdForTarget(sendTargetKey);
                    }}
                    theme={theme}
                    compact={compact}
                    onInputInteractionActivity={markTextInputInteractionActivity}
                    onInputInteractionEnd={endTextInputInteraction}
                    onInputCompositionActiveChange={setTextInputCompositionActive}
                  />
                ) : null}
                {!landscapeFocusComposer && sendError ? (
                  <Text style={styles.btnDangerText}>{sendError}</Text>
                ) : null}
                {landscapeCompactComposer &&
                (draftLoadError || draftSaveWarning || duplicateExecutionWarning) ? (
                  <Text
                    style={styles.btnDangerText}
                    numberOfLines={1}
                    testID="vsc-landscape-composer-warning"
                  >
                    有草稿或同步警告，收起键盘后查看详情
                  </Text>
                ) : null}
                {landscapeCompactComposer && uncertainSend ? (
                  <Text
                    style={styles.btnDangerText}
                    numberOfLines={1}
                    testID="vsc-landscape-send-uncertain"
                  >
                    上一次发送仍需确认，收起键盘查看
                  </Text>
                ) : null}
                {landscapeAdaptiveKeyboard ? null : uncertainSendBannerNode}

                {/* Place non-keyboard contextual notices BELOW the TextInput so focusing or
                    long-pressing the input never shifts the TextInput's Y coordinate upward. */}
                {editingPending && !isKeyboardActive ? (
                  <Text style={styles.metaText} testID="vsc-pending-non-atomic-hint">
                    提示：VS Code AHP 1.2 不支持安全原子改写排队消息。保存时不会直接修改原排队项，而是将你的编辑转为追问草稿（自动保存，未自动发送）；若原消息仍在队列中，新追问发送成功后将自动移除原排队项。
                  </Text>
                ) : null}

                {activePreservedEditId && !editingPending && !isKeyboardActive ? (
                  <View
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      gap: 4,
                    }}
                    testID="vsc-preserved-edits-banner"
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <Text
                        style={{
                          flex: 1,
                          color: theme.colors.foregroundMuted,
                          fontSize: 12,
                        }}
                        numberOfLines={preservedBannerActionsOpen ? 3 : 1}
                        testID={
                          convertedEditNotice
                            ? convertedEditNotice.kind === "still_queued"
                              ? "vsc-pending-still-queued-notice"
                              : "vsc-pending-consumed-notice"
                            : undefined
                        }
                      >
                        {convertedEditNotice
                          ? convertedEditNotice.message
                          : "正在编辑独立保存的追问草稿（原追问草稿未覆盖）"}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="展开或收起恢复草稿切换选项"
                        accessibilityState={{ expanded: preservedBannerActionsOpen }}
                        testID="vsc-preserved-edits-overflow-toggle"
                        style={{
                          minHeight: MIN_TOUCH_TARGET,
                          paddingHorizontal: 8,
                          justifyContent: "center",
                        }}
                        onPress={() => {
                          dismissFloatingOverlays();
                          setConfirmDiscardPreservedId(null);
                          setPreservedBannerActionsOpen((v) => !v);
                        }}
                      >
                        <Text
                          style={{
                            color: theme.colors.foregroundMuted,
                            fontSize: 12,
                            fontWeight: "600",
                          }}
                        >
                          {preservedBannerActionsOpen ? "收起" : "草稿选项 ⋯"}
                        </Text>
                      </Pressable>
                    </View>
                    {preservedBannerActionsOpen ? (
                      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", paddingBottom: 4 }}>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-switch-normal-draft"
                          style={styles.btn}
                          onPress={() => {
                            dismissFloatingOverlays();
                            setPreservedBannerActionsOpen(false);
                            setConfirmDiscardPreservedId(null);
                            const latest = getMemoryChatDraft(sessionUri);
                            const normalPrompt = latest?.prompt ?? "";
                            const latestExplicit = isDraftThinkingExplicit(latest);
                            activePreservedEditIdRef.current = null;
                            followUpPromptRef.current = normalPrompt;
                            userTouchedThinkingRef.current = latestExplicit;
                            setActivePreservedEditId(null);
                            setSourcePending(latest?.sourcePending ?? null);
                            setConvertedEditNotice(null);
                            setFollowUpPrompt(normalPrompt);
                            setFollowUpModel(latest?.model ?? null);
                            setFollowUpModelExplicit(Boolean(latest?.model));
                            setFollowUpThinking(latest?.thinking ?? null);
                            setFollowUpThinkingExplicit(latestExplicit);
                            setFollowUpResetRev((n) => n + 1);
                            persistChatDraftNow(sessionUri, buildChatDraft({ activePreservedEditId: null }));
                          }}
                        >
                          <Text style={styles.btnText}>切回原追问草稿</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-discard-active-preserved"
                          style={[styles.btn, confirmDiscardPreservedId === activePreservedEditId ? styles.btnDanger : null]}
                          onPress={() => {
                            dismissFloatingOverlays();
                            if (confirmDiscardPreservedId !== activePreservedEditId) {
                              setConfirmDiscardPreservedId(activePreservedEditId);
                              return;
                            }
                            setConfirmDiscardPreservedId(null);
                            setPreservedBannerActionsOpen(false);
                            const removedId = activePreservedEditId;
                            if (removedId) {
                              bumpChatPreservedEditEpoch(sessionUri, removedId);
                            }
                            const next = preservedEdits.filter((item) => item.id !== removedId);
                            const latest = getMemoryChatDraft(sessionUri);
                            const nextNormalPrompt = latest?.prompt ?? "";
                            const latestExplicit = isDraftThinkingExplicit(latest);
                            activePreservedEditIdRef.current = null;
                            followUpPromptRef.current = nextNormalPrompt;
                            userTouchedThinkingRef.current = latestExplicit;
                            setPreservedEdits(next);
                            setActivePreservedEditId(null);
                            setSourcePending(latest?.sourcePending ?? null);
                            setConvertedEditNotice(null);
                            setFollowUpPrompt(nextNormalPrompt);
                            setFollowUpModel(latest?.model ?? null);
                            setFollowUpModelExplicit(Boolean(latest?.model));
                            setFollowUpThinking(latest?.thinking ?? null);
                            setFollowUpThinkingExplicit(latestExplicit);
                            setFollowUpResetRev((n) => n + 1);
                            const nextDraft = buildChatDraft({
                              prompt: nextNormalPrompt,
                              preservedEdits: next,
                              activePreservedEditId: null,
                            });
                            persistChatDraftNow(
                              sessionUri,
                              isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
                            );
                          }}
                        >
                          <Text
                            style={
                              confirmDiscardPreservedId === activePreservedEditId
                                ? styles.btnDangerText
                                : styles.btnText
                            }
                          >
                            {confirmDiscardPreservedId === activePreservedEditId
                              ? "再次点击确认丢弃"
                              : "丢弃此恢复草稿"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                ) : convertedEditNotice && !editingPending && !isKeyboardActive ? (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 2,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    }}
                    testID={
                      convertedEditNotice.kind === "still_queued"
                        ? "vsc-pending-still-queued-notice"
                        : "vsc-pending-consumed-notice"
                    }
                  >
                    <Text
                      style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 12 }}
                      numberOfLines={2}
                    >
                      {convertedEditNotice.message}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="关闭转换草稿提示"
                      testID="vsc-converted-notice-dismiss"
                      style={{
                        minWidth: MIN_TOUCH_TARGET,
                        minHeight: MIN_TOUCH_TARGET,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      onPress={() => setConvertedEditNotice(null)}
                    >
                      <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  </View>
                ) : null}

                {!isKeyboardActive ? (
                  <View style={styles.confirmRow}>
                    {editingPending ? (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-queue"
                          disabled={
                            !hasFollowUpContent ||
                            sendMutation.isPending ||
                            isUncertainSendBlockingCurrentDraft
                          }
                          style={[
                            styles.btn,
                            styles.btnPrimary,
                            { flex: 1 },
                            !hasFollowUpContent ||
                            sendMutation.isPending ||
                            isUncertainSendBlockingCurrentDraft
                              ? styles.btnDisabled
                              : null,
                          ]}
                          onPress={() => handleOutboundActionPress("queue")}
                        >
                          <Icon name="ListPlus" size={14} color={theme.colors.accentForeground} />
                          <Text style={styles.btnPrimaryText}>
                            {sendMutation.isPending ? "排队中…" : "排队修改"}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-pending-save-edit"
                          disabled={!followUpPrompt.trim()}
                          style={[
                            styles.btn,
                            styles.btnPrimary,
                            !followUpPrompt.trim() ? styles.btnDisabled : null,
                          ]}
                          onPress={handleSavePendingEditAsDraft}
                        >
                          <Text style={styles.btnText}>存为草稿</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-pending-cancel-edit"
                          style={styles.btn}
                          onPress={() => {
                            dismissAllOverlays();
                            restorePreEditNormalDraft(sessionUri, { closeComposerIfEmpty: false });
                          }}
                        >
                          <Text style={styles.btnText}>取消编辑</Text>
                        </Pressable>
                      </>
                    ) : isTurnRunning ? (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-steer"
                          disabled={
                            !hasFollowUpContent ||
                            sendMutation.isPending ||
                            isUncertainSendBlockingCurrentDraft
                          }
                          style={[
                            styles.btn,
                            styles.btnWarn,
                            { flex: 1 },
                            !hasFollowUpContent ||
                            sendMutation.isPending ||
                            isUncertainSendBlockingCurrentDraft
                              ? styles.btnDisabled
                              : null,
                          ]}
                          onPress={() => {
                            if (!hasFollowUpContent || isUncertainSendBlockingCurrentDraft) return;
                            setSendError(null);
                            overlay.open("confirmSend", "steer");
                          }}
                        >
                          <Icon name="Zap" size={14} color={theme.colors.statusWarning} />
                          <Text style={styles.btnText}>
                            {sendMutation.isPending ? "发送中…" : "插队 (Steer)"}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-queue"
                          disabled={
                            !hasFollowUpContent ||
                            sendMutation.isPending ||
                            isUncertainSendBlockingCurrentDraft
                          }
                          style={[
                            styles.btn,
                            styles.btnPrimary,
                            { flex: 1 },
                            !hasFollowUpContent ||
                            sendMutation.isPending ||
                            isUncertainSendBlockingCurrentDraft
                              ? styles.btnDisabled
                              : null,
                          ]}
                          onPress={() => {
                            if (!hasFollowUpContent || isUncertainSendBlockingCurrentDraft) return;
                            handleOutboundActionPress("queue");
                          }}
                        >
                          <Icon name="ListPlus" size={14} color={theme.colors.accentForeground} />
                          <Text style={styles.btnPrimaryText}>
                            {sendMutation.isPending
                              ? "排队中…"
                              : "排队 (Queue)"}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-collapse"
                          style={styles.btn}
                          onPress={() => {
                            setComposerOpen(false);
                            overlay.dismissAll();
                            setSendError(null);
                          }}
                        >
                          <Text style={styles.btnText}>收起</Text>
                        </Pressable>
                      </>
                    ) : (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-next"
                          accessibilityState={{
                            selected: inlineOutboundConfirmation.isArmed("send"),
                          }}
                          disabled={!hasFollowUpContent || isUncertainSendBlockingCurrentDraft}
                          style={[
                            styles.btn,
                            styles.btnPrimary,
                            { flex: 1 },
                            !hasFollowUpContent || isUncertainSendBlockingCurrentDraft
                              ? styles.btnDisabled
                              : null,
                          ]}
                          onPress={() => {
                            if (!hasFollowUpContent || isUncertainSendBlockingCurrentDraft) return;
                            handleOutboundActionPress("send");
                          }}
                        >
                          <Text style={styles.btnPrimaryText}>
                            {inlineOutboundConfirmation.isArmed("send")
                              ? "再点一次确认发送"
                              : "发送追问"}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-collapse"
                          style={styles.btn}
                          onPress={() => {
                            setComposerOpen(false);
                            overlay.dismissAll();
                            setSendError(null);
                          }}
                        >
                          <Text style={styles.btnText}>收起</Text>
                        </Pressable>
                      </>
                    )}
                  </View>
                ) : null}
              </View>
            )}
          </View>
          {answerInputFocused && isKeyboardActive ? (
            <View
              style={styles.answerKeyboardDock}
              testID="vsc-answer-keyboard-dock"
            >
              {answerKeyboardAction ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={answerKeyboardAction.label}
                  accessibilityState={{
                    disabled:
                      answerKeyboardAction.pending ||
                      answerKeyboardAction.submitted,
                    busy: answerKeyboardAction.pending,
                  }}
                  testID="vsc-answer-keyboard-submit"
                  disabled={
                    answerKeyboardAction.pending ||
                    answerKeyboardAction.submitted
                  }
                  style={[
                    styles.btn,
                    styles.btnPrimary,
                    answerKeyboardAction.pending ||
                    answerKeyboardAction.submitted
                      ? styles.btnDisabled
                      : null,
                    { flex: 1 },
                  ]}
                  onPress={answerKeyboardAction.submit}
                >
                  <Icon
                    name="Send"
                    size={15}
                    color={theme.colors.accentForeground}
                  />
                  <Text style={styles.btnPrimaryText}>
                    {answerKeyboardAction.label}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="收起键盘"
                testID="vsc-answer-dismiss-keyboard"
                style={[styles.btn, { minHeight: MIN_TOUCH_TARGET }]}
                onPress={handleDismissKeyboard}
              >
                <KeyboardDismissIcon color={theme.colors.foreground} size={17} />
                <Text style={styles.btnText}>收起键盘</Text>
              </Pressable>
            </View>
          ) : null}
          </>
        ) : null}
          </>
        )}

        {hasActiveTransientOverlay ? (
          <DismissBackdrop
            visible
            onDismiss={dismissFloatingOverlays}
            testID="vsc-dismiss-backdrop"
            accessibilityLabel="收起已展开的菜单或列表"
            zIndex={30}
            backgroundColor={isModelPickerVisible ? "rgba(0,0,0,0.28)" : "transparent"}
          />
        ) : null}

        <View
          pointerEvents="box-none"
          style={[
            styles.followupOverlaySheetAnchor,
            { bottom: followUpSheetBottomOffset },
          ]}
          testID="vsc-followup-overlay-sheet"
        >
          <AnimatedCollapsiblePanel
            open={isModelPickerVisible}
            estimatedHeight={Math.min(followupModelMetrics.maxSheetHeight, 220)}
            maxAnimatedHeight={followupModelMetrics.maxAnimatedHeight}
            slideOffsetPx={8}
            disabled={
              isFollowUpSelecting ||
              isInnerInputSelecting ||
              isInnerOutputSelecting ||
              scrollGestureActive
            }
            testID="vsc-followup-model-motion"
          >
            <View
              style={[
                styles.modelPickerBox,
                followUpCompactChrome ? { paddingVertical: 6, paddingHorizontal: 10, gap: 5 } : null,
                { maxHeight: followupModelMetrics.maxSheetHeight },
              ]}
              testID="vsc-followup-model-picker"
            >
              {!followUpCompactChrome ? (
                <View style={[styles.modelPickerHeader, { flexShrink: 0 }]}>
                  <Text style={styles.metaText} numberOfLines={1}>
                    {`选择模型（${filteredModels.length} 项${
                      isFollowUpListScrollable ? " · 可滑动" : ""
                    }）`}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="收起模型选择列表"
                    testID="vsc-followup-model-close"
                    style={styles.modelPickerCloseBtn}
                    onPress={closeModelPicker}
                  >
                    <Text style={styles.btnText}>收起</Text>
                  </Pressable>
                </View>
              ) : null}
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                <ImeSafeTextInput
                  {...textInputInteractionProps}
                  accessibilityLabel="搜索追问模型"
                  testID="vsc-followup-model-search"
                  style={[styles.modelSearchInput, { flex: 1, minWidth: 0 }]}
                  placeholder={
                    followUpCompactChrome
                      ? `搜索模型（${filteredModels.length} 项）…`
                      : "搜索模型名称或 ID…"
                  }
                  placeholderTextColor={theme.colors.foregroundMuted}
                  initialValue={modelQuery}
                  resetRevision={modelQueryRev}
                  onFocus={() => {
                    modelSearchFocusedRef.current = true;
                    setModelSearchFocused(true);
                    onInputFocus();
                  }}
                  onBlur={() => {
                    modelSearchFocusedRef.current = false;
                    setModelSearchFocused(false);
                  }}
                  onChangeText={setModelQuery}
                />
                {mobileDensity !== "conservative" &&
                (modelCatalogSummary ||
                  composeOptionsQuery.data?.modelPreferencesWarning ||
                  (selectedModelObj && selectedModelObj.thinkingLevels.length === 0)) ? (
                  <ModelCatalogDisclosure
                    density={mobileDensity}
                    theme={theme}
                    compactLabel={modelCatalogChipLabel}
                    details={[
                      modelCatalogNote,
                      selectedModelObj && followUpThinkingCount === 0
                        ? "当前模型未暴露可调思考档位，将按模型默认配置运行。"
                        : null,
                    ].filter(Boolean).join(" ")}
                    warning={composeOptionsQuery.data?.modelPreferencesWarning}
                    testID="vsc-followup-model-catalog-disclosure"
                  />
                ) : null}
                {followUpCompactChrome ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="收起模型选择列表"
                    testID="vsc-followup-model-close"
                    style={[styles.modelPickerCloseBtn, { flexShrink: 0 }]}
                    onPress={closeModelPicker}
                  >
                    <Text style={styles.btnText}>收起</Text>
                  </Pressable>
                ) : null}
              </View>
              {selectedModelObj &&
              selectedModelObj.thinkingLevels.length > 0 &&
              !hideFollowUpThinkingChipsForSpace ? (
                (() => {
                  const thinkingChipsContent = (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ selected: !visibleFollowUpThinking }}
                        testID="vsc-followup-think-default"
                        style={[
                          styles.thinkingChip,
                          !visibleFollowUpThinking ? styles.thinkingChipActive : null,
                        ]}
                        onPress={() => {
                          userTouchedFollowUpRef.current = true;
                          userTouchedThinkingRef.current = true;
                          setFollowUpThinkingExplicit(true);
                          setFollowUpThinking(null);
                          rotateSendRequestIdForTarget(sendTargetKey);
                          if (editingPending) {
                            schedulePendingEditAutoSave(
                              editingPending,
                              followUpPrompt,
                              followUpModel,
                              null,
                              true,
                            );
                          } else if (activePreservedEditId) {
                            bumpChatPreservedEditEpoch(sessionUri, activePreservedEditId);
                            const latest = getMemoryChatDraft(sessionUri);
                            const nextPreserved = preservedEdits.map((pe) =>
                              pe.id === activePreservedEditId
                                ? {
                                    ...pe,
                                    thinking: null,
                                    thinkingExplicit: true,
                                    savedAt: new Date().toISOString(),
                                  }
                                : pe,
                            );
                            setPreservedEdits(nextPreserved);
                            scheduleChatDraftSave(
                              sessionUri,
                              buildChatDraft({ prompt: latest?.prompt ?? "", preservedEdits: nextPreserved }),
                            );
                          } else {
                            bumpChatPromptDraftEpoch(sessionUri);
                            scheduleChatDraftSave(
                              sessionUri,
                              buildChatDraft({ thinking: null, thinkingExplicit: true }),
                            );
                          }
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: "600",
                            color: !visibleFollowUpThinking
                              ? theme.colors.accentForeground
                              : theme.colors.foreground,
                          }}
                        >
                          {selectedModelObj.defaultThinking
                            ? `默认档 (${modelThinkingLabel(selectedModelObj, selectedModelObj.defaultThinking)})`
                            : "默认档"}
                        </Text>
                      </Pressable>
                      {selectedModelObj.thinkingLevels.map((lvl) => {
                        const active = visibleFollowUpThinking === lvl;
                        return (
                          <Pressable
                            key={lvl}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            testID={`vsc-followup-think-${lvl}`}
                            style={[styles.thinkingChip, active ? styles.thinkingChipActive : null]}
                            onPress={() => {
                              userTouchedFollowUpRef.current = true;
                              userTouchedThinkingRef.current = true;
                              setFollowUpThinkingExplicit(true);
                              setFollowUpThinking(lvl);
                              rotateSendRequestIdForTarget(sendTargetKey);
                              if (editingPending) {
                                schedulePendingEditAutoSave(
                                  editingPending,
                                  followUpPrompt,
                                  followUpModel,
                                  lvl,
                                  true,
                                );
                              } else if (activePreservedEditId) {
                                bumpChatPreservedEditEpoch(sessionUri, activePreservedEditId);
                                const latest = getMemoryChatDraft(sessionUri);
                                const nextPreserved = preservedEdits.map((pe) =>
                                  pe.id === activePreservedEditId
                                    ? {
                                        ...pe,
                                        thinking: lvl,
                                        thinkingExplicit: true,
                                        savedAt: new Date().toISOString(),
                                      }
                                    : pe,
                                );
                                setPreservedEdits(nextPreserved);
                                scheduleChatDraftSave(
                                  sessionUri,
                                  buildChatDraft({
                                    prompt: latest?.prompt ?? "",
                                    preservedEdits: nextPreserved,
                                  }),
                                );
                              } else {
                                bumpChatPromptDraftEpoch(sessionUri);
                                scheduleChatDraftSave(
                                  sessionUri,
                                  buildChatDraft({ thinking: lvl, thinkingExplicit: true }),
                                );
                              }
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 12,
                                fontWeight: "600",
                                color: active
                                  ? theme.colors.accentForeground
                                  : theme.colors.foreground,
                              }}
                            >
                              {modelThinkingLabel(selectedModelObj, lvl)}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </>
                  );
                  return followUpCompactChrome ? (
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      keyboardShouldPersistTaps="handled"
                      style={{ flexGrow: 0, flexShrink: 0 }}
                      contentContainerStyle={styles.thinkingRowHorizontal}
                      testID="vsc-followup-thinking-chips"
                    >
                      {thinkingChipsContent}
                    </ScrollView>
                  ) : (
                    <View
                      style={[styles.thinkingRow, { flexShrink: 0 }]}
                      testID="vsc-followup-thinking-chips"
                    >
                      {thinkingChipsContent}
                    </View>
                  );
                })()
              ) : showFollowUpThinkingUnavailableNote ? (
                <Text style={[styles.metaText, { flexShrink: 0 }]} testID="vsc-followup-thinking-unavailable">
                  当前模型未通过 VS Code Host 暴露可调思考档位（按模型默认执行）。
                </Text>
              ) : null}
              {followUpModelStatusNote && !followUpCompactChrome ? (
                <Text style={[styles.metaText, { flexShrink: 0 }]} testID="vsc-followup-model-status-note">
                  {followUpModelStatusNote}
                </Text>
              ) : null}
              <ScrollView
                testID="vsc-followup-model-scroll"
                scrollEnabled
                nestedScrollEnabled
                persistentScrollbar
                showsVerticalScrollIndicator
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                contentContainerStyle={{ paddingBottom: 6 }}
                style={{
                  flexShrink: 1,
                  height: followupModelMetrics.listHeight,
                  maxHeight: followupModelMetrics.maxListHeight,
                }}
              >
                {compactModelCatalogNote && mobileDensity === "conservative" ? (
                  <Text
                    style={[styles.metaText, { paddingHorizontal: 10, paddingVertical: 8 }]}
                    testID="vsc-followup-model-catalog-status"
                  >
                    {compactModelCatalogNote}
                  </Text>
                ) : null}
                {composeOptionsQuery.data?.modelPreferencesWarning &&
                mobileDensity === "conservative" &&
                !followUpCompactChrome ? (
                  <Text
                    style={[styles.metaText, { paddingHorizontal: 10, paddingVertical: 8 }]}
                    testID="vsc-followup-model-preferences-warning"
                  >
                    {composeOptionsQuery.data.modelPreferencesWarning}
                  </Text>
                ) : null}
                {filteredModels.length === 0 ? (
                  <View
                    style={[styles.modelItem, followUpCompactChrome ? { paddingVertical: 5 } : null]}
                    testID="vsc-followup-model-empty"
                  >
                    <Text style={styles.metaText}>
                      {modelQuery.trim() ? "无匹配模型，请清除搜索词重试。" : "VS Code 中没有可见的可用模型。"}
                    </Text>
                  </View>
                ) : (
                  modelGroups.map((group) => (
                    <View key={group.label}>
                      {!followUpCompactChrome ? (
                        <Text
                          style={[styles.metaText, { paddingHorizontal: 10, paddingTop: 8, paddingBottom: 2, fontWeight: "700" }]}
                          testID={`vsc-followup-model-group-${group.label}`}
                        >
                          {group.label}
                        </Text>
                      ) : null}
                      {group.models.map((m, index) => {
                        const active = m.id.toLowerCase() === (effectiveFollowUpModelId || "").toLowerCase();
                        const isRecentShortcut = group.label === "最近使用";
                        return (
                          <Pressable
                            key={`${group.label}:${m.id}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            testID={`vsc-followup-model-opt-${isRecentShortcut ? "recent-" : ""}${m.id}`}
                            style={[
                              styles.modelItem,
                              {
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                              },
                              mobileDensity === "compact"
                                ? { paddingVertical: 5, gap: 0 }
                                : followUpCompactChrome
                                  ? { paddingVertical: 5 }
                                  : null,
                              active ? { backgroundColor: theme.colors.surface2 } : null,
                            ]}
                            onPress={() => {
                              userTouchedFollowUpRef.current = true;
                              let nextThink: string | null = null;
                              let nextThinkingExplicit = false;
                              if (m.thinkingLevels.length > 0) {
                                const sameCurrent = m.id.toLowerCase() ===
                                  (effectiveFollowUpModelId || "").toLowerCase();
                                if (sameCurrent && followUpThinkingExplicit) {
                                  nextThink = followUpThinking;
                                  nextThinkingExplicit = true;
                                } else if (
                                  detail?.model &&
                                  m.id.toLowerCase() === detail.model.toLowerCase() &&
                                  detail.thinking &&
                                  detail.thinkingSource !== "host_unexposed" &&
                                  m.thinkingLevels.includes(detail.thinking)
                                ) {
                                  nextThink = detail.thinking;
                                  nextThinkingExplicit = false;
                                } else if (!sameCurrent) {
                                  const remembered = rememberedModelThinking(
                                    m,
                                    composeOptionsQuery.data?.thinkingByModel,
                                  );
                                  if (remembered.found) {
                                    nextThink = remembered.thinking;
                                    nextThinkingExplicit = true;
                                  }
                                }
                              }
                              const draftThinking = nextThinkingExplicit ? nextThink : null;
                              userTouchedThinkingRef.current = nextThinkingExplicit;
                              setFollowUpModel(m.id);
                              setFollowUpModelExplicit(true);
                              setFollowUpThinking(nextThink);
                              setFollowUpThinkingExplicit(nextThinkingExplicit);
                              rotateSendRequestIdForTarget(sendTargetKey);
                              closeModelPicker();
                              if (editingPending) {
                                schedulePendingEditAutoSave(
                                  editingPending,
                                  followUpPrompt,
                                  m.id,
                                  draftThinking,
                                  nextThinkingExplicit,
                                );
                              } else if (activePreservedEditId) {
                                bumpChatPreservedEditEpoch(sessionUri, activePreservedEditId);
                                const latest = getMemoryChatDraft(sessionUri);
                                const nextPreserved = preservedEdits.map((pe) => {
                                  if (pe.id !== activePreservedEditId) return pe;
                                  const updated: PreservedQueueEdit = {
                                    ...pe,
                                    model: m.id,
                                    thinking: draftThinking,
                                    savedAt: new Date().toISOString(),
                                  };
                                  if (nextThinkingExplicit) {
                                    updated.thinkingExplicit = true;
                                  } else {
                                    delete updated.thinkingExplicit;
                                  }
                                  return updated;
                                });
                                setPreservedEdits(nextPreserved);
                                scheduleChatDraftSave(
                                  sessionUri,
                                  buildChatDraft({ prompt: latest?.prompt ?? "", preservedEdits: nextPreserved }),
                                );
                              } else {
                                bumpChatPromptDraftEpoch(sessionUri);
                                scheduleChatDraftSave(
                                  sessionUri,
                                  buildChatDraft({
                                    model: m.id,
                                    thinking: draftThinking,
                                    thinkingExplicit: nextThinkingExplicit,
                                  }),
                                );
                              }
                            }}
                          >
                            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                              <Text style={styles.btnText} numberOfLines={1}>
                                {m.name} {m.isDefault ? "· 默认" : ""}
                              </Text>
                              {mobileDensity !== "compact" ? (
                                <Text style={styles.idChipText} numberOfLines={1}>
                                  {followUpCompactChrome && index === 0 ? `${group.label} · ` : ""}
                                  {mobileDensity === "conservative" ? `${m.id} · ` : ""}
                                  {m.thinkingLevels.length > 0
                                    ? m.thinkingLevels.map((level) => modelThinkingLabel(m, level)).join(" / ")
                                    : "按模型默认配置"}
                                </Text>
                              ) : null}
                            </View>
                            {active ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
                          </Pressable>
                        );
                      })}
                    </View>
                  ))
                )}
                {composeOptionsQuery.data?.modelPreferencesWarning &&
                mobileDensity === "conservative" &&
                followUpCompactChrome ? (
                  <Text
                    style={[styles.metaText, { paddingHorizontal: 10, paddingVertical: 8 }]}
                    testID="vsc-followup-model-preferences-warning"
                  >
                    {composeOptionsQuery.data.modelPreferencesWarning}
                  </Text>
                ) : null}
              </ScrollView>
            </View>
          </AnimatedCollapsiblePanel>
        </View>
        </View>
        </KeyboardAvoidingView>
        <PcChatFilesSheet
          open={chatFilesSheetOpen}
          result={chatFilesQuery.data ?? null}
          theme={theme}
          compact={compact}
          query={chatFilesSearchQuery}
          onQueryChange={setChatFilesSearchQuery}
          searching={
            chatFilesSearchQuery.trim() !== chatFilesRpcQuery.trim() ||
            chatFilesQuery.isFetching
          }
          serverSearch
          keyboardVisible={keyboardVisible}
          keyboardHeight={keyboardHeight}
          onClose={() => setChatFilesSheetOpen(false)}
          onOpen={handleOpenChatFile}
        />
        <FilePreviewModal
          open={filePreviewTarget !== null}
          onClose={handleCloseFilePreview}
          target={filePreviewTarget}
          sessionUri={sessionUri}
          chatUri={detail?.chatUri ?? selectedChatUri}
          workspaceFolder={detail?.folder ?? null}
          host={host ?? null}
          navigation={navigation}
          theme={theme}
          compact={compact}
          availableWidth={availableWidth}
          listPaneCollapsed={listPaneCollapsed}
          listPaneToggleDisabled={listPaneToggleDisabled}
          onToggleListPane={onToggleListPane}
          onInsertToComposer={!isViewingStageChat && !readOnlyDetail ? handleInsertToComposer : undefined}
        />
        <FilePreviewModal
          open={pcReaderFile !== null}
          onClose={() => setPcReaderFile(null)}
          target={pcReaderFile ? pcItemToPreviewTarget(pcReaderFile) : null}
          sessionUri="pc-files:global"
          host={host ?? null}
          navigation={navigation}
          theme={theme}
          compact={compact}
          availableWidth={availableWidth}
          listPaneCollapsed={listPaneCollapsed}
          listPaneToggleDisabled={listPaneToggleDisabled}
          onToggleListPane={onToggleListPane}
          pcFile={pcReaderFile}
          pinnedPcPaths={chatFilesQuery.data?.pinned?.map((item) => item.path) ?? []}
          onTogglePcPin={handleTogglePcFilePin}
          onOpenSourceChat={() => setPcReaderFile(null)}
        />
    </View>
  );
}

const EMPTY_STAGES: ChatSummary[] = [];

export const REMOVED_PENDING_RETENTION_MS = 10 * 60_000;
const MAX_REMOVED_PENDING_PER_SESSION = 5;

export interface RemovedPendingRecord {
  id: string;
  kind: "steering" | "queued";
  text: string;
  model: string | null;
  thinking: string | null;
  removedAtMs: number;
  source: "manual" | "auto_after_edit";
}

const removedPendingBySession = new Map<string, RemovedPendingRecord[]>();

export function formatPendingPreview80(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  return truncateGraphemes(normalized, 80);
}

function sweepExpiredRemovedPendingSessions(nowMs: number): void {
  for (const [uri, records] of removedPendingBySession.entries()) {
    const active = records.filter((rec) => nowMs - rec.removedAtMs < REMOVED_PENDING_RETENTION_MS);
    if (active.length === 0) {
      removedPendingBySession.delete(uri);
    } else if (active.length !== records.length) {
      removedPendingBySession.set(uri, active);
    }
  }
}

/** Pure read (no Map mutation) safe for React `useState` initializers & render paths. */
function peekActiveRemovedPendingRecords(
  sessionUri: string,
  nowMs = Date.now(),
): RemovedPendingRecord[] {
  const existing = removedPendingBySession.get(sessionUri);
  if (!existing || existing.length === 0) return [];
  return existing.filter((rec) => nowMs - rec.removedAtMs < REMOVED_PENDING_RETENTION_MS);
}

function getActiveRemovedPendingRecords(sessionUri: string, nowMs = Date.now()): RemovedPendingRecord[] {
  const existing = removedPendingBySession.get(sessionUri);
  if (!existing || existing.length === 0) return [];
  const active = existing.filter((rec) => nowMs - rec.removedAtMs < REMOVED_PENDING_RETENTION_MS);
  if (active.length === 0) {
    removedPendingBySession.delete(sessionUri);
    return [];
  }
  if (active.length !== existing.length) {
    removedPendingBySession.set(sessionUri, active);
  }
  return active;
}

function recordRemovedPending(sessionUri: string, record: RemovedPendingRecord): RemovedPendingRecord[] {
  sweepExpiredRemovedPendingSessions(record.removedAtMs);
  const active = getActiveRemovedPendingRecords(sessionUri, record.removedAtMs);
  const next = [
    record,
    ...active.filter((r) => !(r.id === record.id && r.removedAtMs === record.removedAtMs)),
  ].slice(0, MAX_REMOVED_PENDING_PER_SESSION);
  setBoundedMapEntry(removedPendingBySession, sessionUri, next, DEFAULT_BOUNDED_MAP_MAX);
  return next;
}

function dismissRemovedPendingRecord(
  sessionUri: string,
  id: string,
  removedAtMs: number,
): RemovedPendingRecord[] {
  const active = getActiveRemovedPendingRecords(sessionUri);
  const next = active.filter((r) => !(r.id === id && r.removedAtMs === removedAtMs));
  if (next.length === 0) {
    removedPendingBySession.delete(sessionUri);
  } else {
    setBoundedMapEntry(removedPendingBySession, sessionUri, next, DEFAULT_BOUNDED_MAP_MAX);
  }
  return next;
}

function dismissAutoRemovedPendingRecords(sessionUri: string): RemovedPendingRecord[] {
  const active = getActiveRemovedPendingRecords(sessionUri);
  const next = active.filter((record) => record.source !== "auto_after_edit");
  if (next.length === 0) {
    removedPendingBySession.delete(sessionUri);
  } else if (next.length !== active.length) {
    setBoundedMapEntry(removedPendingBySession, sessionUri, next, DEFAULT_BOUNDED_MAP_MAX);
  }
  return next;
}

export function clearRemovedPendingRecoveryForTests(): void {
  removedPendingBySession.clear();
}

export function getActiveRemovedPendingRecordsForTests(
  sessionUri: string,
  nowMs?: number,
): RemovedPendingRecord[] {
  return getActiveRemovedPendingRecords(sessionUri, nowMs);
}

export function recordRemovedPendingForTests(
  sessionUri: string,
  record: RemovedPendingRecord,
): RemovedPendingRecord[] {
  return recordRemovedPending(sessionUri, record);
}

export function getRemovedPendingSessionCountForTests(): number {
  return removedPendingBySession.size;
}
