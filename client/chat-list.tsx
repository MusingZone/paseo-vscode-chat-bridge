import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  AppState,
  FlatList,
  Keyboard,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import {
  deleteSessionRpc,
  saveUiStateRpc,
  searchSessionsRpc,
  renameSessionRpc,
  setSessionArchivedRpc,
  sessionsWatchSub,
  setSessionPinnedRpc,
  setSessionReadRpc,
  type SessionSearchMatch,
  type MobileDensity,
  type SessionSummary,
  type SessionsWatchEvent,
} from "../shared/contracts";

import { launchVscodeRpc } from "../shared/vscode-launch-contract";
import {
  filterSessionSummaries,
  formatModelAndThinkingDisplay,
  formatModelIdentityForDisplay,
  formatRelativeTimeZh,
  isSessionUnread,
  normalizePathForMatch,
  orderSessionSummariesForList,
  sessionContentActivityAt,
  shortIdFromUri,
  statusDisplayLabel,
  type SessionFilterMode,
} from "../shared/formatters";
import { hasMemoryChatDraft } from "./chat-draft-store";
import {
  applyAckPatchToSessions,
  applyInputResolvedPatchToSessions,
  applyReadStatePatchToSessions,
  doesClientFailureKeyMatch,
  emitClientListSync,
  extractSessionDefaultChatModifiedAt,
  getCachedListSnapshot,
  getCachedConnectionFailureCount,
  recordCachedConnectionFailure,
  clearCachedConnectionFailures,
  resetCachedListSnapshotForTests,
  setCachedListSnapshot,
  subscribeClientListSync,
  type CachedListSnapshot,
  type ClientLocalAckOverride,
} from "./chat-list-sync";
import {
  ImeSafeTextInput,
  type ImeSafeTextInputHandle,
  useTextInputInteractionFence,
} from "./ime-text-input";
import { useBridgeTranslation } from "./i18n";
import { useOperationToast as useToast } from "./operation-toast";
import { useLatestRequestGuard } from "./request-guard";
import { DEFAULT_MOBILE_DENSITY } from "./mobile-density";
import { KeyboardDismissIcon } from "./keyboard-dismiss-icon";
import { MIN_TOUCH_TARGET, MONO_FONT, statusColor } from "./styles";

const VSCODE_LAUNCH_AFTER_FAILED_RETRIES = 7;

export interface ChatListProps {
  theme: PluginTheme;
  compact: boolean;
  splitPane?: boolean;
  mobileDensity?: MobileDensity;
  selectedSessionUri: string | null;
  workspaceDirectory?: string | null;
  refreshNonce: number;
  connectionScopeKey?: string | null;
  hasDraft?: boolean;
  query?: string;
  onQueryChange?: (value: string) => void;
  filter?: SessionFilterMode;
  onFilterChange?: (value: SessionFilterMode) => void;
  onlyWorkspaceFolder?: boolean;
  onOnlyWorkspaceFolderChange?: (value: boolean) => void;
  onRequestRefresh: () => void;
  onSelectSession: (session: SessionSummary) => void;
  onOpenNewChat: () => void;
  onOpenSettings?: () => void;
  onOpenUsage?: () => void;
}

type SnapshotState = CachedListSnapshot;

const INITIAL_STATE: SnapshotState = {
  sessions: [],
  totalCount: 0,
  codeVersion: null,
  protocolVersion: null,
  fallback: false,
  versionWarning: null,
  updatedAt: null,
  disconnectedReason: null,
  reconnecting: false,
  retryAttempt: null,
  retryMaxAttempts: null,
  receivedOnce: false,
};

interface ContentSearchState {
  query: string;
  scopes: Array<"prompt" | "reply">;
  matches: SessionSearchMatch[];
  indexedSessions: number;
  totalSessions: number;
  warming: boolean;
  error: boolean;
}

export function shouldSearchSessionPromptHistory(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(trimmed)) {
    return [...trimmed].length >= 1;
  }
  return [...trimmed].length >= 2;
}

export type ChatSearchField =
  | "title"
  | "folder"
  | "model"
  | "prompt"
  | "reply";
export type ChatSearchScope = ChatSearchField | "all";

export interface ChatSearchPlan {
  sessions: SessionSummary[];
  matchByResource: Map<string, SessionSearchMatch>;
  counts: Record<ChatSearchField, number>;
  selectedCount: number;
  totalCount: number;
}

function metadataFieldScore(value: string, query: string, weight: number): number {
  const normalizedValue = value.trim().toLocaleLowerCase();
  if (!normalizedValue || !query) return 0;
  if (normalizedValue === query) return weight + 300;
  if (normalizedValue.startsWith(query)) return weight + 190;
  if (normalizedValue.includes(query)) return weight + 90;
  return 0;
}

export function scoreSessionMetadataMatch(
  session: SessionSummary,
  query: string,
): number {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return 0;
  return Math.max(
    metadataFieldScore(session.title || "", normalizedQuery, 700),
    metadataFieldScore(session.folderName || "", normalizedQuery, 560),
    metadataFieldScore(session.folder || "", normalizedQuery, 520),
    metadataFieldScore(session.model || "", normalizedQuery, 320),
  );
}

function metadataMatchesForSession(
  session: SessionSummary,
  query: string,
): SessionSearchMatch[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [];
  const values: Array<[ChatSearchField, string, number]> = [
    ["title", session.title || "", 700],
    ["folder", session.folderName || session.folder || "", 560],
    ["model", session.model || "", 320],
  ];
  const matches: SessionSearchMatch[] = [];
  for (const [field, value, weight] of values) {
    const score = metadataFieldScore(value, normalizedQuery, weight);
    if (score > 0) {
      matches.push({
        sessionUri: session.resource,
        score,
        field,
        snippet: value,
        matchedAt: null,
      });
    }
  }
  return matches;
}

export function buildChatSearchPlan(
  sessions: readonly SessionSummary[],
  query: string,
  scope: ChatSearchScope,
  contentMatches: readonly SessionSearchMatch[],
): ChatSearchPlan {
  const normalizedQuery = query.trim();
  const emptyCounts: Record<ChatSearchField, number> = {
    title: 0,
    folder: 0,
    model: 0,
    prompt: 0,
    reply: 0,
  };
  if (!normalizedQuery) {
    return {
      sessions: [...sessions],
      matchByResource: new Map(),
      counts: emptyCounts,
      selectedCount: 0,
      totalCount: sessions.length,
    };
  }

  const byResource = new Map(sessions.map((session) => [session.resource, session]));
  const matchesByResource = new Map<
    string,
    Map<ChatSearchField, SessionSearchMatch>
  >();
  const recordMatch = (match: SessionSearchMatch) => {
    if (
      !byResource.has(match.sessionUri) ||
      match.field === "prompt" && scope !== "all" && scope !== "prompt" ||
      match.field === "reply" && scope !== "all" && scope !== "reply"
    ) {
      return;
    }
    const perField = matchesByResource.get(match.sessionUri) ?? new Map();
    const previous = perField.get(match.field);
    if (!previous || match.score > previous.score) {
      perField.set(match.field, match);
      matchesByResource.set(match.sessionUri, perField);
    }
  };

  for (const session of sessions) {
    for (const match of metadataMatchesForSession(session, normalizedQuery)) {
      recordMatch(match);
    }
  }

  for (const match of contentMatches) {
    if (match.field !== "prompt" && match.field !== "reply") continue;
    recordMatch(match);
  }

  const counts = { ...emptyCounts };
  for (const perField of matchesByResource.values()) {
    for (const field of perField.keys()) counts[field] += 1;
  }

  const fieldPriority: Record<ChatSearchField, number> = {
    title: 5,
    folder: 4,
    model: 3,
    prompt: 2,
    reply: 1,
  };
  const matchByResource = new Map<string, SessionSearchMatch>();
  for (const [resource, perField] of matchesByResource) {
    const candidates = [...perField.values()].filter(
      (match) => scope === "all" || match.field === scope,
    );
    const best = candidates.sort(
      (left, right) =>
        (fieldPriority[right.field] - fieldPriority[left.field]) ||
        (right.score - left.score),
    )[0];
    if (best) matchByResource.set(resource, best);
  }

  const selectedSessions = sessions.filter((session) => matchByResource.has(session.resource));
  selectedSessions.sort((left, right) => {
    const leftMatch = matchByResource.get(left.resource);
    const rightMatch = matchByResource.get(right.resource);
    const leftPriority = leftMatch ? fieldPriority[leftMatch.field] : 0;
    const rightPriority = rightMatch ? fieldPriority[rightMatch.field] : 0;
    if (leftPriority !== rightPriority) return rightPriority - leftPriority;
    if ((leftMatch?.score ?? 0) !== (rightMatch?.score ?? 0)) {
      return (rightMatch?.score ?? 0) - (leftMatch?.score ?? 0);
    }
    if (left.statusKey === "input" && right.statusKey !== "input") return -1;
    if (right.statusKey === "input" && left.statusKey !== "input") return 1;
    const runningDelta =
      (left.statusKey === "running" ? 0 : 1) -
      (right.statusKey === "running" ? 0 : 1);
    if (runningDelta !== 0) return runningDelta;
    return (
      (Date.parse(sessionContentActivityAt(right) || "") || 0) -
      (Date.parse(sessionContentActivityAt(left) || "") || 0)
    );
  });

  return {
    sessions: selectedSessions,
    matchByResource,
    counts,
    selectedCount: selectedSessions.length,
    totalCount: matchesByResource.size,
  };
}

export function resetChatListCacheForTests(): void {
  resetCachedListSnapshotForTests();
}

function sessionRowEqual(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.resource === b.resource &&
    a.title === b.title &&
    a.status === b.status &&
    a.statusKey === b.statusKey &&
    a.statusLabel === b.statusLabel &&
    a.active === b.active &&
    a.isRead === b.isRead &&
    a.isArchived === b.isArchived &&
    a.isPinned === b.isPinned &&
    (a.pinSource ?? null) === (b.pinSource ?? null) &&
    a.modifiedAt === b.modifiedAt &&
    (a.contentActivityAt ?? null) === (b.contentActivityAt ?? null) &&
    a.model === b.model &&
    a.modelSource === b.modelSource &&
    a.chatCount === b.chatCount &&
    a.folder === b.folder &&
    a.folderName === b.folderName &&
    a.workspaceless === b.workspaceless &&
    (a.health?.state ?? "") === (b.health?.state ?? "") &&
    (a.health?.label ?? "") === (b.health?.label ?? "") &&
    (a.health?.failureKey ?? "") === (b.health?.failureKey ?? "") &&
    Boolean(a.health?.acknowledged) === Boolean(b.health?.acknowledged) &&
    (a.health?.agyRun?.runId ?? "") === (b.health?.agyRun?.runId ?? "") &&
    Boolean(a.health?.agyRun?.alive) === Boolean(b.health?.agyRun?.alive) &&
    (a.health?.agyRun?.status ?? "") === (b.health?.agyRun?.status ?? "") &&
    (a.health?.agyRun?.healthState ?? "") === (b.health?.agyRun?.healthState ?? "") &&
    (a.health?.agyRun?.conversationId ?? "") === (b.health?.agyRun?.conversationId ?? "") &&
    (a.health?.agyRun?.conversationState ?? "") === (b.health?.agyRun?.conversationState ?? "") &&
    (a.health?.agyRun?.activeStage ?? "") === (b.health?.agyRun?.activeStage ?? "") &&
    (a.health?.agyRun?.steps ?? null) === (b.health?.agyRun?.steps ?? null) &&
    (a.health?.agyRun?.toolSteps ?? null) === (b.health?.agyRun?.toolSteps ?? null)
  );
}

/**
 * Reuses existing `SessionSummary` object references for unchanged rows so
 * memoized `SessionRow` cards never flicker during background AHP events.
 */
function mergeStableSessions(
  prev: readonly SessionSummary[],
  incoming: readonly SessionSummary[],
): SessionSummary[] {
  if (prev.length === 0) return [...incoming];
  const prevByUri = new Map(prev.map((s) => [s.resource, s]));
  let allSame = prev.length === incoming.length;
  const merged = incoming.map((s, idx) => {
    const old = prevByUri.get(s.resource);
    if (old && sessionRowEqual(old, s)) {
      if (prev[idx] !== old) allSame = false;
      return old;
    }
    allSame = false;
    return s;
  });
  return allSame ? (prev as SessionSummary[]) : merged;
}

export type ChatRowSwipeAction = "toggle-read" | "toggle-pin" | null;
const NATIVE_EDGE_GESTURE_GUARD_PX = 28;

export function resolveChatRowSwipe(
  dx: number,
  dy: number,
  threshold = 56,
): ChatRowSwipeAction {
  if (
    !Number.isFinite(dx) ||
    !Number.isFinite(dy) ||
    Math.abs(dx) < threshold ||
    Math.abs(dx) <= Math.abs(dy) * 1.35
  ) {
    return null;
  }
  return dx > 0 ? "toggle-read" : "toggle-pin";
}

export function canCaptureChatRowSwipe(
  x0: number,
  dx: number,
  dy: number,
  capture = false,
): boolean {
  return (
    x0 > NATIVE_EDGE_GESTURE_GUARD_PX &&
    Math.abs(dx) > (capture ? 18 : 12) &&
    Math.abs(dx) > Math.abs(dy) * (capture ? 1.6 : 1.35)
  );
}

interface SessionRowProps {
  item: SessionSummary;
  selected: boolean;
  emphasized?: boolean;
  hasChatDraft: boolean;
  locallyAcknowledged?: boolean;
  locallyIsRead?: boolean;
  searchMatch?: SessionSearchMatch;
  theme: PluginTheme;
  compact: boolean;
  onSelect: (session: SessionSummary) => void;
  onAcknowledgeFailure?: (session: SessionSummary, failureKey: string) => void;
  onToggleReadState?: (session: SessionSummary, nextIsRead: boolean) => void;
  onTogglePinned?: (session: SessionSummary, nextIsPinned: boolean) => void;
  onOpenActions?: (session: SessionSummary) => void;
}

const SessionRow = memo(function SessionRow({
  item,
  selected,
  emphasized,
  hasChatDraft,
  locallyAcknowledged,
  locallyIsRead,
  searchMatch,
  theme,
  compact,
  onSelect,
  onAcknowledgeFailure,
  onToggleReadState,
  onTogglePinned,
  onOpenActions,
}: SessionRowProps) {
  const { t } = useBridgeTranslation();
  const swipeX = useRef(new Animated.Value(0)).current;
  const suppressPressUntilRef = useRef(0);
  const health = item.health;
  const isUnread = locallyIsRead !== undefined ? !locallyIsRead : isSessionUnread(item);
  const isFailureAcknowledged = Boolean(
    health?.state === "interrupted" &&
      (locallyAcknowledged !== undefined ? locallyAcknowledged : health.acknowledged),
  );
  const isUnacknowledgedInterrupted = health?.state === "interrupted" && !isFailureAcknowledged;
  const toneColor =
    item.statusKey === "error" && isFailureAcknowledged
      ? theme.colors.foregroundMuted
      : statusColor(item.statusKey, theme);
  const statusText =
    item.statusKey === "error" && isFailureAcknowledged
      ? "异常（已阅）"
      : statusDisplayLabel(item.statusKey);
  const ago = formatRelativeTimeZh(sessionContentActivityAt(item));
  const shortId = shortIdFromUri(item.resource);
  const searchFieldLabel = searchMatch
    ? searchMatch.field === "title"
      ? t("list.searchScopeTitle")
      : searchMatch.field === "folder"
        ? t("list.searchScopeWorkspace")
        : searchMatch.field === "model"
          ? t("list.searchScopeModel")
          : searchMatch.field === "prompt"
            ? t("list.searchScopePrompt")
            : t("list.searchScopeReply")
    : null;
  const healthTone =
    isUnacknowledgedInterrupted
      ? theme.colors.statusDanger
      : health?.state === "stalled" || health?.state === "stalled_client_tool"
        ? theme.colors.statusWarning
        : health?.state === "delegated_running" ||
            health?.state === "background_waiting" ||
            health?.state === "tool_long_running"
          ? theme.colors.accent
          : health?.state === "tool_running"
            ? theme.colors.foregroundMuted
            : null;
  const showHealthPill = Boolean(healthTone && health?.label);

  const cardBorder = selected
    ? theme.colors.accent
    : item.isPinned && !item.isArchived
      ? theme.colors.accent
    : isUnacknowledgedInterrupted
      ? theme.colors.statusDanger
      : item.statusKey === "input" || health?.state === "stalled" || health?.state === "stalled_client_tool"
        ? theme.colors.statusWarning
        : theme.colors.border;

  const canQuickAck = Boolean(
    isUnacknowledgedInterrupted &&
      health?.failureKey &&
      typeof onAcknowledgeFailure === "function",
  );

  const swipeResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_event, gesture) =>
          canCaptureChatRowSwipe(gesture.x0, gesture.dx, gesture.dy) &&
          Boolean(onToggleReadState || onTogglePinned),
        // Let child controls and native text selection win first. Row swipes
        // should only claim a gesture after the child declines the responder.
        onMoveShouldSetPanResponderCapture: () => false,
        onPanResponderMove: (_event, gesture) => {
          const bounded = Math.max(-96, Math.min(96, gesture.dx));
          swipeX.setValue(bounded);
        },
        onPanResponderRelease: (_event, gesture) => {
          const action = resolveChatRowSwipe(gesture.dx, gesture.dy);
          if (action === "toggle-read" && onToggleReadState) {
            suppressPressUntilRef.current = Date.now() + 350;
            onToggleReadState(item, isUnread);
          } else if (action === "toggle-pin" && onTogglePinned) {
            suppressPressUntilRef.current = Date.now() + 350;
            onTogglePinned(item, !item.isPinned);
          }
          Animated.spring(swipeX, {
            toValue: 0,
            speed: 24,
            bounciness: 7,
            useNativeDriver: true,
          }).start();
        },
        onPanResponderTerminate: () => {
          Animated.spring(swipeX, {
            toValue: 0,
            speed: 24,
            bounciness: 7,
            useNativeDriver: true,
          }).start();
        },
        onPanResponderTerminationRequest: () => true,
        onShouldBlockNativeResponder: () => false,
      }),
    [isUnread, item, onTogglePinned, onToggleReadState, swipeX],
  );

  const rowCard = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.isPinned ? "已星标，" : ""}${isUnread ? "未读，" : ""}${item.title}，${statusText}${showHealthPill ? `，${health?.label}` : ""}`}
      accessibilityHint="长按显示完整操作；右滑切换已读状态，左滑切换星标"
      accessibilityState={{ selected }}
      testID={`vsc-session-row-${shortId}`}
      onPress={() => {
        if (Date.now() < suppressPressUntilRef.current) {
          return;
        }
        onSelect(item);
      }}
      onLongPress={() => onOpenActions?.(item)}
      delayLongPress={420}
      style={{
        minHeight: 72,
        padding: compact ? 12 : 14,
        borderRadius: 12,
        borderWidth: emphasized ? 2 : 1,
        borderColor: cardBorder,
        backgroundColor:
          selected || emphasized || (item.isPinned && !item.isArchived)
            ? theme.colors.surface2
            : theme.colors.surface1,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
          {item.isPinned ? (
            <Icon name="Star" size={13} color={theme.colors.accent} />
          ) : null}
          {item.isPinned ? (
            <View
              testID={`vsc-session-pinned-badge-${shortId}`}
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.accent,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.accent }}>
                {item.pinSource === "vscode" ? "VS Code 星标" : "已星标"}
              </Text>
            </View>
          ) : null}

          {item.isArchived ? (
            <View
              testID={`vsc-session-archived-badge-${shortId}`}
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.foregroundMuted,
              }}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>已归档</Text>
            </View>
          ) : null}

          {isUnread ? (
            <View
              testID={`vsc-session-unread-dot-${shortId}`}
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: theme.colors.accent,
                flexShrink: 0,
              }}
            />
          ) : null}
          <Text
            style={{
              flex: 1,
              color: theme.colors.foreground,
              fontSize: 15,
              fontWeight: isUnread ? "700" : "600",
              lineHeight: 20,
            }}
            numberOfLines={2}
          >
            {item.title}
          </Text>
        </View>
        {ago ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginTop: 2 }}>
            {ago}
          </Text>
        ) : null}
      </View>

      {searchFieldLabel ? (
        <View
          testID={`vsc-session-search-field-${shortId}`}
          style={{
            alignSelf: "flex-start",
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "700" }}>
            {searchFieldLabel}
          </Text>
        </View>
      ) : null}

      {(searchMatch?.field === "prompt" || searchMatch?.field === "reply") ? (
        <Text
          testID={`vsc-session-search-snippet-${shortId}`}
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            lineHeight: 17,
          }}
          numberOfLines={2}
        >
          {searchMatch.snippet}
        </Text>
      ) : null}

      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: toneColor,
          }}
        >
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: toneColor }} />
          <Text style={{ fontSize: 12, fontWeight: "600", color: toneColor }}>
            {statusText}
          </Text>
        </View>

        {showHealthPill && healthTone ? (
          <View
            testID={`vsc-session-health-${shortId}`}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 3,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: healthTone,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: "700", color: healthTone }}>
              {health?.label}
              {health?.state === "delegated_running" && health?.agyRun?.activeStage
                ? ` · 阶段 ${health.agyRun.activeStage}`
                : ""}
            </Text>
          </View>
        ) : null}

        {isUnread ? (
          <View
            testID={`vsc-session-unread-badge-${shortId}`}
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: "700", color: theme.colors.accent }}>
              未读
            </Text>
          </View>
        ) : null}

        {hasChatDraft ? (
          <View
            testID={`vsc-session-draft-badge-${shortId}`}
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
              草稿
            </Text>
          </View>
        ) : null}

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            maxWidth: compact ? 200 : 220,
          }}
        >
          <Icon name="Folder" size={13} color={theme.colors.foregroundMuted} />
          <Text
            style={{ color: theme.colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}
            numberOfLines={1}
          >
            {item.workspaceless ? "无工作区" : (item.folderName || item.folder)}
          </Text>
        </View>

        {item.model ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
            {item.modelSource === "stored" ? "上次所选 · " : ""}
            {formatModelAndThinkingDisplay(formatModelIdentityForDisplay(item.model), null, item.provider)}
          </Text>
        ) : null}

        <Text style={{ color: theme.colors.foregroundMuted, fontFamily: MONO_FONT, fontSize: 11 }}>
          #{shortId}
        </Text>
      </View>
    </Pressable>
  );

  const swipeRow = (
    <View style={{ position: "relative", overflow: "hidden", borderRadius: 12 }}>
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 18,
          backgroundColor: theme.colors.surface2,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name={isUnread ? "MailOpen" : "Mail"} size={16} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
            {isUnread ? "标为已读" : "标为未读"}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
            {item.isPinned ? "取消星标" : "星标"}
          </Text>
          <Icon name={item.isPinned ? "StarOff" : "Star"} size={16} color={theme.colors.accent} />
        </View>
      </View>
      <Animated.View
        testID={`vsc-session-swipe-${shortId}`}
        {...swipeResponder.panHandlers}
        style={{ transform: [{ translateX: swipeX }] }}
      >
        {rowCard}
      </Animated.View>
    </View>
  );
  if (!canQuickAck) return swipeRow;
  return (
    <View style={{ gap: 4 }}>
      {swipeRow}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`已知晓「${item.title}」的历史错误并消除红标`}
        testID={`vsc-session-ack-${shortId}`}
        onPress={() => onAcknowledgeFailure?.(item, health!.failureKey!)}
        style={{
          minHeight: MIN_TOUCH_TARGET,
          paddingHorizontal: 10,
          alignSelf: "flex-end",
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        }}
      >
        <Icon name="Check" size={13} color={theme.colors.foregroundMuted} />
        <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foregroundMuted }}>
          已知晓 · 消除红标
        </Text>
      </Pressable>
    </View>
  );
});

export function ChatList({
  theme,
  compact,
  splitPane = false,
  mobileDensity = DEFAULT_MOBILE_DENSITY,
  selectedSessionUri,
  workspaceDirectory,
  refreshNonce,
  connectionScopeKey,
  hasDraft,
  query: controlledQuery,
  onQueryChange,
  filter: controlledFilter,
  onFilterChange,
  onlyWorkspaceFolder: controlledOnlyWorkspaceFolder,
  onOnlyWorkspaceFolderChange,
  onRequestRefresh,
  onSelectSession,
  onOpenNewChat,
  onOpenSettings,
  onOpenUsage,
}: ChatListProps) {
  const { t } = useBridgeTranslation();
  const toast = useToast();
  const [state, setState] = useState<SnapshotState>(() => {
    const cached = getCachedListSnapshot();
    return cached && cached.receivedOnce && cached.sessions.length > 0
      ? {
          ...cached,
          disconnectedReason: null,
          reconnecting: false,
          retryAttempt: null,
          retryMaxAttempts: null,
        }
      : INITIAL_STATE;
  });
  const [isWarmCachePendingLive, setIsWarmCachePendingLive] = useState<boolean>(() => {
    const cached = getCachedListSnapshot();
    return Boolean(cached && cached.receivedOnce && cached.sessions.length > 0);
  });
  const failureScopeKey = connectionScopeKey || "default";
  const [disconnectFailureCount, setDisconnectFailureCount] = useState(() =>
    getCachedConnectionFailureCount(failureScopeKey),
  );
  const countedSubscriptionFailureRef = useRef(false);
  const [localAckBySession, setLocalAckBySession] = useState<
    Record<string, ClientLocalAckOverride>
  >({});
  const [localReadBySession, setLocalReadBySession] = useState<
    Record<string, { isRead: boolean; inFlight: boolean; modifiedAt: string | null }>
  >({});
  const [pinInFlightBySession, setPinInFlightBySession] = useState<Record<string, boolean>>({});
  const [actionMenuSession, setActionMenuSession] = useState<SessionSummary | null>(null);
  const [actionMenuMode, setActionMenuMode] = useState<"actions" | "rename" | "delete">(
    "actions",
  );
  const [actionRenameDraft, setActionRenameDraft] = useState("");
  const [actionRenameRev, setActionRenameRev] = useState(0);
  const [actionMenuBusy, setActionMenuBusy] = useState(false);
  const deleteSessionInFlightRef = useRef(false);
  const readMutSeqBySessionRef = useRef<Record<string, number>>({});
  const emittingOwnReadSyncRef = useRef(false);
  const saveUiState = useRpc(saveUiStateRpc);
  const saveUiStateRef = useRef(saveUiState);
  const setSessionRead = useRpc(setSessionReadRpc);
  const setSessionPinned = useRpc(setSessionPinnedRpc);
  const setSessionArchived = useRpc(setSessionArchivedRpc);
  const deleteSession = useRpc(deleteSessionRpc);
  const renameSession = useRpc(renameSessionRpc);
  const searchSessions = useRpc(searchSessionsRpc);
  const setSessionReadRef = useRef(setSessionRead);
  const setSessionPinnedRef = useRef(setSessionPinned);
  useLayoutEffect(() => {
    saveUiStateRef.current = saveUiState;
    setSessionReadRef.current = setSessionRead;
    setSessionPinnedRef.current = setSessionPinned;
  }, [saveUiState, setSessionPinned, setSessionRead]);
  const [localQuery, setLocalQuery] = useState("");
  const [searchResetRev, setSearchResetRev] = useState(0);
  const [searchFocused, setSearchFocused] = useState(false);
  const searchInputRef = useRef<ImeSafeTextInputHandle>(null);
  const searchFocusedRef = useRef(false);
  const [localFilter, setLocalFilter] = useState<SessionFilterMode>("all");
  const [splitOptionsOpen, setSplitOptionsOpen] = useState(false);
  const compactHeader = splitPane || (compact && mobileDensity !== "conservative");
  useEffect(() => {
    if (!compactHeader) setSplitOptionsOpen(false);
  }, [compactHeader]);
  const [localOnlyWorkspaceFolder, setLocalOnlyWorkspaceFolder] = useState(false);
  const [searchScope, setSearchScope] = useState<ChatSearchScope>("title");
  const [contentSearch, setContentSearch] = useState<ContentSearchState | null>(null);
  const [contentSearchPending, setContentSearchPending] = useState(false);
  const searchRequestSeqRef = useRef(0);
  const searchSessionsRef = useRef(searchSessions);

  const query = controlledQuery ?? localQuery;
  const setQuery = onQueryChange ?? setLocalQuery;
  const filter = controlledFilter ?? localFilter;
  const setFilter = onFilterChange ?? setLocalFilter;
  const onlyWorkspaceFolder = controlledOnlyWorkspaceFolder ?? localOnlyWorkspaceFolder;
  const setOnlyWorkspaceFolder = onOnlyWorkspaceFolderChange ?? setLocalOnlyWorkspaceFolder;
  const contentSearchScopes =
    searchScope === "all"
      ? (["prompt", "reply"] as const)
      : searchScope === "prompt" || searchScope === "reply"
        ? ([searchScope] as const)
        : [];
  const promptSearchEnabled =
    contentSearchScopes.length > 0 &&
    shouldSearchSessionPromptHistory(query);
  useLayoutEffect(() => {
    searchSessionsRef.current = searchSessions;
  }, [searchSessions]);

  useEffect(() => {
    if (!query.trim()) setSearchScope("title");
  }, [query]);

  useEffect(() => {
    const normalized = query.trim();
    const sequence = searchRequestSeqRef.current + 1;
    searchRequestSeqRef.current = sequence;
    if (!promptSearchEnabled) {
      setContentSearch(null);
      setContentSearchPending(false);
      return;
    }

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    setContentSearch((current) => current?.query === normalized ? current : null);
    setContentSearchPending(true);
    const run = async (attempt: number) => {
      if (cancelled || searchRequestSeqRef.current !== sequence) return;
      try {
        const results = await Promise.all(
          contentSearchScopes.map((scope) =>
            searchSessionsRef.current({
              query: normalized,
              limit: 80,
              scope,
            }),
          ),
        );
        if (cancelled || searchRequestSeqRef.current !== sequence) return;
        const matches = results.flatMap((result) =>
          Array.isArray(result.matches) ? result.matches : [],
        );
        const warming = results.some((result) => result.warming === true);
        setContentSearch({
          query: normalized,
          scopes: [...contentSearchScopes],
          matches,
          indexedSessions: Math.max(
            0,
            ...results.map((result) => Number(result.indexedSessions) || 0),
          ),
          totalSessions: Math.max(
            0,
            ...results.map((result) => Number(result.totalSessions) || 0),
          ),
          warming,
          error: false,
        });
        setContentSearchPending(warming && attempt < 120);
        if (warming && attempt < 120) {
          pollTimer = setTimeout(() => {
            void run(attempt + 1);
          }, attempt < 10 ? 900 : 1_500);
        }
      } catch {
        if (cancelled || searchRequestSeqRef.current !== sequence) return;
        setContentSearch({
          query: normalized,
          scopes: [],
          matches: [],
          indexedSessions: 0,
          totalSessions: 0,
          warming: false,
          error: true,
        });
        setContentSearchPending(false);
      }
    };
    debounceTimer = setTimeout(() => {
      void run(0);
    }, 180);
    return () => {
      cancelled = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [query, promptSearchEnabled, searchScope]);

  const clearSearch = useCallback(() => {
    setQuery("");
    setSearchScope("title");
    if (searchInputRef.current) {
      searchInputRef.current.clear();
    } else {
      setSearchResetRev((n) => n + 1);
    }
  }, [setQuery]);
  const dismissSearchKeyboard = useCallback(() => {
    searchInputRef.current?.blur();
    Keyboard.dismiss();
    searchFocusedRef.current = false;
    setSearchFocused(false);
  }, []);

  const requestGuard = useLatestRequestGuard(refreshNonce);
  const deferredSessionsEventRef = useRef<SessionsWatchEvent | null>(null);
  const handleSessionsEventRef = useRef<(event: SessionsWatchEvent) => void>(() => {});
  const {
    isActiveNow: isTextInputInteractionActiveNow,
    markActivity: markTextInputInteractionActivity,
    endInteraction: endTextInputInteraction,
    setCompositionActive: setTextInputCompositionActive,
  } = useTextInputInteractionFence({
    onRelease: () => {
      const deferred = deferredSessionsEventRef.current;
      if (!deferred) return;
      deferredSessionsEventRef.current = null;
      handleSessionsEventRef.current(deferred);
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

  useEffect(() => {
    if (state.receivedOnce && state.disconnectedReason === null && !state.reconnecting) {
      setCachedListSnapshot(state);
    }
  }, [state]);

  useEffect(() => {
    return subscribeClientListSync((ev) => {
      if (!requestGuard.isMounted()) return;
      if (ev.kind === "ack_failure") {
        setLocalAckBySession((prev) => {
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
        setState((prev) => {
          const nextSessions = applyAckPatchToSessions(prev.sessions, ev);
          return nextSessions === prev.sessions ? prev : { ...prev, sessions: nextSessions };
        });
      } else if (ev.kind === "read_state") {
        if (!emittingOwnReadSyncRef.current && ev.inFlight !== false) {
          readMutSeqBySessionRef.current[ev.sessionUri] =
            (readMutSeqBySessionRef.current[ev.sessionUri] ?? 0) + 1;
        }
        const nextInFlight = ev.rollback ? false : ev.inFlight !== false;
        setLocalReadBySession((prev) => {
          const cur = prev[ev.sessionUri];
          if (
            cur &&
            cur.isRead === ev.isRead &&
            cur.inFlight === nextInFlight &&
            cur.modifiedAt === (ev.modifiedAt ?? null)
          ) return prev;
          return {
            ...prev,
            [ev.sessionUri]: {
              isRead: ev.isRead,
              inFlight: nextInFlight,
              modifiedAt: ev.modifiedAt ?? cur?.modifiedAt ?? null,
            },
          };
        });
        setState((prev) => {
          const nextSessions = applyReadStatePatchToSessions(prev.sessions, ev);
          return nextSessions === prev.sessions ? prev : { ...prev, sessions: nextSessions };
        });
      } else if (ev.kind === "input_resolved") {
        setState((prev) => {
          const nextSessions = applyInputResolvedPatchToSessions(prev.sessions, ev.sessionUri);
          return nextSessions === prev.sessions ? prev : { ...prev, sessions: nextSessions };
        });
      }
    });
  }, [requestGuard]);

  const handleEvent = useCallback((event: SessionsWatchEvent) => {
    if (!requestGuard.isMounted()) return;
    if (isTextInputInteractionActiveNow()) {
      deferredSessionsEventRef.current = event;
      return;
    }
    deferredSessionsEventRef.current = null;
    setIsWarmCachePendingLive(false);
    if (event.type === "snapshot") {
      clearCachedConnectionFailures(failureScopeKey);
      countedSubscriptionFailureRef.current = false;
      setDisconnectFailureCount(0);
      setLocalAckBySession((prev) => {
        const keys = Object.keys(prev);
        if (keys.length === 0) return prev;
        const byUri = new Map(event.sessions.map((s) => [s.resource, s]));
        let changed = false;
        const next: Record<string, ClientLocalAckOverride> = {};
        for (const uri of keys) {
          const entry = prev[uri];
          const row = byUri.get(uri);
          if (
            !row ||
            row.health?.state !== "interrupted" ||
            !doesClientFailureKeyMatch(
              {
                failureKey: row.health.failureKey,
                summaryModifiedAt: row.modifiedAt ?? null,
                chatModifiedAt: extractSessionDefaultChatModifiedAt(row),
              },
              entry,
            ) ||
            Boolean(row.health.acknowledged) === entry.acknowledged
          ) {
            changed = true;
            continue;
          }
          next[uri] = entry;
        }
        return changed ? next : prev;
      });
      setLocalReadBySession((prev) => {
        const keys = Object.keys(prev);
        if (keys.length === 0) return prev;
        const byUri = new Map(event.sessions.map((s) => [s.resource, s]));
        let changed = false;
        const next: Record<string, { isRead: boolean; inFlight: boolean; modifiedAt: string | null }> = {};
        for (const uri of keys) {
          const entry = prev[uri];
          const row = byUri.get(uri);
          if (!row) {
            changed = true;
            continue;
          }
          const rowIsRead = !isSessionUnread(row);
          const rowRevisionMs = Date.parse(row.modifiedAt ?? "");
          const overrideRevisionMs = Date.parse(entry.modifiedAt ?? "");
          const revisionAdvanced =
            Number.isFinite(rowRevisionMs) &&
            Number.isFinite(overrideRevisionMs) &&
            rowRevisionMs > overrideRevisionMs + 1000;
          const sameRevisionHostReadEcho =
            !entry.isRead && rowIsRead && !revisionAdvanced;
          if (sameRevisionHostReadEcho) {
            next[uri] = entry;
            continue;
          }
          if (!entry.inFlight || rowIsRead === entry.isRead) {
            changed = true;
            continue;
          }
          next[uri] = entry;
        }
        return changed ? next : prev;
      });
      setState((prev) => {
        const nextSessions = mergeStableSessions(prev.sessions, event.sessions);
        if (
          prev.receivedOnce &&
          prev.sessions === nextSessions &&
          prev.totalCount === event.totalCount &&
          prev.fallback === event.fallback &&
          prev.versionWarning === event.versionWarning &&
          prev.disconnectedReason === null &&
          !prev.reconnecting
        ) {
          return prev;
        }
        return {
          sessions: nextSessions,
          totalCount: event.totalCount,
          codeVersion: event.codeVersion,
          protocolVersion: event.protocolVersion,
          fallback: event.fallback,
          versionWarning: event.versionWarning,
          updatedAt: event.updatedAt,
          disconnectedReason: null,
          reconnecting: false,
          retryAttempt: null,
          retryMaxAttempts: null,
          receivedOnce: true,
        };
      });
    } else {
      setDisconnectFailureCount(recordCachedConnectionFailure(failureScopeKey, {
        updatedAt: event.updatedAt,
        reason: event.reason,
        reconnecting: Boolean(event.reconnecting),
        attempt: event.attempt,
      }));
      setState((prev) => ({
        ...prev,
        disconnectedReason: event.reason,
        reconnecting: Boolean(event.reconnecting),
        retryAttempt: typeof event.attempt === "number" ? event.attempt : null,
        retryMaxAttempts: typeof event.maxAttempts === "number" ? event.maxAttempts : null,
        updatedAt: event.updatedAt,
        receivedOnce: true,
      }));
    }
  }, [failureScopeKey, isTextInputInteractionActiveNow, requestGuard]);
  useLayoutEffect(() => {
    handleSessionsEventRef.current = handleEvent;
  }, [handleEvent]);

  const safeRefreshNonce =
    typeof refreshNonce === "number" && Number.isFinite(refreshNonce) && refreshNonce >= 0
      ? Math.floor(refreshNonce)
      : 0;
  const subInput = useMemo(() => ({ nonce: safeRefreshNonce }), [safeRefreshNonce]);
  const subscription = useSubscription(sessionsWatchSub, subInput, handleEvent);
  useEffect(() => {
    const failed = subscription.status === "error" || subscription.status === "closed";
    if (!failed) {
      countedSubscriptionFailureRef.current = false;
      return;
    }
    if (countedSubscriptionFailureRef.current) return;
    countedSubscriptionFailureRef.current = true;
    setDisconnectFailureCount(recordCachedConnectionFailure(failureScopeKey, {
      kind: `subscription-${subscription.status}`,
      updatedAt: new Date().toISOString(),
      reason: subscription.status === "error"
        ? subscription.error.message
        : "plugin subscription closed",
      unique: true,
    }));
  }, [failureScopeKey, subscription.status, subscription.status === "error" ? subscription.error.message : ""]);

  const flatListRef = useRef<FlatList<SessionSummary>>(null);
  const [focusedInputUri, setFocusedInputUri] = useState<string | null>(null);
  const pendingFocusOnInputRef = useRef(true);
  useEffect(() => {
    if (typeof Keyboard?.addListener !== "function") return;
    const onHide = () => {
      if (!requestGuard.isMounted()) return;
      searchFocusedRef.current = false;
      setSearchFocused(false);
      endTextInputInteraction();
    };
    const subs = [
      ...(Platform.OS === "ios" ? [Keyboard.addListener("keyboardWillHide", onHide)] : []),
      Keyboard.addListener("keyboardDidHide", onHide),
    ];
    return () => {
      for (const sub of subs) {
        sub?.remove?.();
      }
    };
  }, [endTextInputInteraction, requestGuard]);
  const queryRef = useRef(query);
  const listScrollOffsetYRef = useRef(0);
  const lastAutoScrolledInputKeyRef = useRef<string | null>(null);

  const needsResumeRetry = Boolean(
    state.disconnectedReason ||
      state.fallback ||
      subscription.status === "error" ||
      subscription.status === "closed",
  );
  const needsResumeRetryRef = useRef(needsResumeRetry);
  const onRequestRefreshRef = useRef(onRequestRefresh);

  const sessionsWithLocalRead = useMemo(() => {
    const readKeys = Object.keys(localReadBySession);
    if (readKeys.length === 0) return state.sessions;
    return state.sessions.map((s) => {
      const ov = localReadBySession[s.resource];
      if (ov === undefined || s.isRead === ov.isRead) return s;
      return { ...s, isRead: ov.isRead };
    });
  }, [state.sessions, localReadBySession]);

  const activeCount = useMemo(
    () => sessionsWithLocalRead.filter((s) => !s.isArchived && s.active).length,
    [sessionsWithLocalRead],
  );
  const unreadCount = useMemo(
    () => sessionsWithLocalRead.filter((s) => !s.isArchived && isSessionUnread(s)).length,
    [sessionsWithLocalRead],
  );
  const starredCount = useMemo(
    () => sessionsWithLocalRead.filter((s) => !s.isArchived && s.isPinned).length,
    [sessionsWithLocalRead],
  );
  const availableSessionCount = useMemo(
    () => sessionsWithLocalRead.filter((s) => !s.isArchived).length,
    [sessionsWithLocalRead],
  );
  const archivedCount = useMemo(
    () => sessionsWithLocalRead.filter((s) => s.isArchived).length,
    [sessionsWithLocalRead],
  );
  const inputSessions = useMemo(
    () =>
      state.sessions
        .filter((s) => !s.isArchived && s.statusKey === "input")
        .sort(
          (a, b) =>
            (Date.parse(sessionContentActivityAt(b) || "") || 0) -
            (Date.parse(sessionContentActivityAt(a) || "") || 0),
        ),
    [state.sessions],
  );
  const inputCount = inputSessions.length;
  const latestInputSession = inputSessions[0] ?? null;
  const latestInputKey = latestInputSession
    ? `${latestInputSession.resource}:${latestInputSession.modifiedAt || ""}:${latestInputSession.status}`
    : null;
  const latestInputUriRef = useRef<string | null>(latestInputSession?.resource ?? null);
  const latestInputKeyRef = useRef<string | null>(latestInputKey);

  useLayoutEffect(() => {
    queryRef.current = query;
    needsResumeRetryRef.current = needsResumeRetry;
    onRequestRefreshRef.current = onRequestRefresh;
    latestInputUriRef.current = latestInputSession?.resource ?? null;
    latestInputKeyRef.current = latestInputKey;
  }, [query, needsResumeRetry, onRequestRefresh, latestInputSession, latestInputKey]);

  const launchVscode = useRpc(launchVscodeRpc);
  const [launchingVscode, setLaunchingVscode] = useState(false);
  const launchingVscodeRef = useRef(false);
  const launchRetryTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => {
    for (const timer of launchRetryTimersRef.current) clearTimeout(timer);
    launchRetryTimersRef.current = [];
  }, []);
  const onLaunchVscode = useCallback(async () => {
    if (launchingVscodeRef.current) return;
    launchingVscodeRef.current = true;
    setLaunchingVscode(true);
    try {
      const result = await launchVscode({});
      if (!requestGuard.isMounted()) return;
      if (result.status === "failed" || result.status === "unsupported") {
        toast.error(result.message);
        return;
      }
      toast.show(result.message);
      for (const timer of launchRetryTimersRef.current) clearTimeout(timer);
      launchRetryTimersRef.current = [3_000, 12_000, 25_000].map((ms) =>
        setTimeout(() => onRequestRefreshRef.current?.(), ms),
      );
    } catch (error) {
      if (requestGuard.isMounted()) {
        toast.error(`启动 VS Code 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      launchingVscodeRef.current = false;
      if (requestGuard.isMounted()) setLaunchingVscode(false);
    }
  }, [launchVscode, requestGuard, toast]);
  const renderLaunchVscodeButton = () => {
    const observedFailureCount = Math.max(
      disconnectFailureCount,
      typeof state.retryAttempt === "number" ? state.retryAttempt : 0,
    );
    if (observedFailureCount < VSCODE_LAUNCH_AFTER_FAILED_RETRIES) return null;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityHint="连续连接失败后才允许从手机启动电脑端 VS Code"
        accessibilityState={{ disabled: launchingVscode, busy: launchingVscode }}
        disabled={launchingVscode}
        style={[styles.secondaryBtn, launchingVscode ? { opacity: 0.6 } : null]}
        onPress={() => void onLaunchVscode()}
        testID="vsc-launch-vscode"
      >
        <Icon name="Play" size={16} color={theme.colors.foreground} />
        <Text style={styles.secondaryBtnText}>{launchingVscode ? "正在启动…" : "启动 VS Code"}</Text>
      </Pressable>
    );
  };

  const tryAutoScrollToTopForInput = useCallback((key: string | null) => {
    if (!key) return;
    // Never yank scroll position while the user is typing in search, filtering
    // by a search query, deliberately browsing lower in the list, or when we
    // already scrolled to top for this exact unchanged needs-input prompt.
    if (searchFocusedRef.current) return;
    if (queryRef.current.trim().length > 0) return;
    if (listScrollOffsetYRef.current > 40) return;
    if (lastAutoScrolledInputKeyRef.current === key) return;
    lastAutoScrolledInputKeyRef.current = key;
    try {
      flatListRef.current?.scrollToOffset?.({ offset: 0, animated: false });
    } catch {
      // ignore if list is not scrolled/mounted
    }
  }, []);

  // On mount and when returning from background with a new/updated needs-input
  // chat, highlight and scroll to the top pinned chat — without disrupting active
  // search typing or lower-list browsing.
  useEffect(() => {
    if (!latestInputSession) {
      setFocusedInputUri(null);
      return;
    }
    if (pendingFocusOnInputRef.current || lastAutoScrolledInputKeyRef.current !== latestInputKey) {
      pendingFocusOnInputRef.current = false;
      setFocusedInputUri(latestInputSession.resource);
      tryAutoScrollToTopForInput(latestInputKey);
      return;
    }
    if (focusedInputUri && !inputSessions.some((s) => s.resource === focusedInputUri)) {
      setFocusedInputUri(null);
    }
  }, [latestInputSession, latestInputKey, inputSessions, focusedInputUri, tryAutoScrollToTopForInput]);

  useEffect(() => {
    if (typeof AppState?.addEventListener !== "function") return;
    let prev = AppState.currentState ?? "active";
    const sub = AppState.addEventListener("change", (next) => {
      if (!requestGuard.isMounted()) return;
      const resumed = (prev === "background" || prev === "inactive") && next === "active";
      prev = next;
      if (resumed) {
        if (latestInputUriRef.current && latestInputKeyRef.current) {
          if (lastAutoScrolledInputKeyRef.current !== latestInputKeyRef.current) {
            setFocusedInputUri(latestInputUriRef.current);
          }
          tryAutoScrollToTopForInput(latestInputKeyRef.current);
        }
        if (needsResumeRetryRef.current) {
          onRequestRefreshRef.current();
        }
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, [tryAutoScrollToTopForInput, requestGuard]);

  const workspaceHasChats = useMemo(() => {
    if (!workspaceDirectory) return false;
    const norm = normalizePathForMatch(workspaceDirectory);
    return state.sessions.some(
      (s) => !s.isArchived && !s.workspaceless && normalizePathForMatch(s.folder) === norm,
    );
  }, [state.sessions, workspaceDirectory]);

  // Keep actionable needs-input sessions first, but do not promote Starred sessions:
  // Star is a filter/state in Paseo, while VS Code Agents retains its native pin behavior.
  const structuralSessions = useMemo(
    () =>
      filterSessionSummaries(sessionsWithLocalRead, {
        query: "",
        filter,
        folderPath: onlyWorkspaceFolder ? workspaceDirectory : null,
      }),
    [
      sessionsWithLocalRead,
      filter,
      onlyWorkspaceFolder,
      workspaceDirectory,
    ],
  );

  const searchPlan = useMemo(() => {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) {
      return buildChatSearchPlan(structuralSessions, "", searchScope, []);
    }
    const promptMatches =
      contentSearch?.query === normalizedQuery
        ? contentSearch.matches
        : [];
    return buildChatSearchPlan(
      structuralSessions,
      normalizedQuery,
      searchScope,
      promptMatches,
    );
  }, [contentSearch, query, searchScope, structuralSessions]);
  const filteredSessions = query.trim()
    ? searchPlan.sessions
    : orderSessionSummariesForList(structuralSessions);
  const searchMatchByResource = searchPlan.matchByResource;
  const loadedContentScopes =
    contentSearch?.query === query.trim()
      ? new Set(contentSearch.scopes)
      : new Set<"prompt" | "reply">();
  const allContentLoaded =
    loadedContentScopes.has("prompt") && loadedContentScopes.has("reply");
  const contentSearchLabel =
    searchScope === "prompt"
      ? t("list.searchScopePrompt")
      : searchScope === "reply"
        ? t("list.searchScopeReply")
        : `${t("list.searchScopePrompt")} + ${t("list.searchScopeReply")}`;

  const styles = useMemo(() => {
    const pad = compact ? 12 : 16;
    return {
      container: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      },
      header: {
        paddingHorizontal: compactHeader ? 8 : pad,
        paddingTop: compactHeader ? 8 : pad,
        paddingBottom: compactHeader ? 7 : 10,
        gap: compactHeader ? 6 : 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      topRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      splitTopRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
      },
      splitSearchRow: {
        flex: 1,
        minWidth: 0,
        minHeight: MIN_TOUCH_TARGET,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 8,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      splitHeaderActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 2,
        flexShrink: 0,
      },
      splitActionBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      splitPrimaryBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: hasDraft && mobileDensity !== "compact" ? 10 : 0,
        borderRadius: 9,
        backgroundColor: theme.colors.accent,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: hasDraft && mobileDensity !== "compact" ? 5 : 0,
      },
      titleBlock: {
        flex: 1,
        minWidth: 0,
        gap: 2,
      },
      heading: {
        color: theme.colors.foreground,
        fontSize: compact ? 18 : 19,
        fontWeight: "700" as const,
      },
      liveRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      liveDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
      },
      liveText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        flexShrink: 1,
      },
      headerActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      iconBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexDirection: "row" as const,
        gap: 6,
      },
      primaryBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 10,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexDirection: "row" as const,
        gap: 6,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      searchRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: 10,
        gap: 8,
      },
      searchInput: {
        flex: 1,
        minHeight: MIN_TOUCH_TARGET,
        backgroundColor: "transparent",
        borderWidth: 0,
        color: theme.colors.foreground,
        fontSize: 14,
        paddingVertical: 8,
      },
      clearBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      chipsScroll: {
        flexGrow: 0,
      },
      chipsContent: {
        flexDirection: "row" as const,
        gap: 8,
        paddingVertical: 2,
      },
      chip: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 22,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexDirection: "row" as const,
        gap: 6,
      },
      chipActive: {
        backgroundColor: theme.colors.accent,
        borderColor: theme.colors.accent,
      },
      chipWarnBorder: {
        borderColor: theme.colors.statusWarning,
      },
      chipText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      chipTextActive: {
        color: theme.colors.accentForeground,
        fontWeight: "600" as const,
      },
      bannerWarn: {
        marginHorizontal: pad,
        marginTop: 10,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 4,
      },
      pinnedInputBanner: {
        marginHorizontal: pad,
        marginTop: 10,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      pinnedInputBannerCompact: {
        marginHorizontal: 8,
        marginTop: 8,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      pinnedInputCompactTitle: {
        flex: 1,
        minWidth: 0,
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      pinnedInputTop: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      pinnedInputTitleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flex: 1,
        minWidth: 0,
      },
      pinnedInputBadge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface2,
      },
      pinnedInputBadgeText: {
        color: theme.colors.statusWarning,
        fontSize: 11,
        fontWeight: "700" as const,
      },
      pinnedInputActions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      pinnedInputCta: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 10,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexDirection: "row" as const,
        gap: 6,
      },
      bannerError: {
        marginHorizontal: pad,
        marginTop: 10,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      bannerTitle: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      bannerBody: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 18,
      },
      listContent: {
        padding: pad,
        paddingBottom: compact ? 32 : 24,
        gap: 10,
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
        maxWidth: 320,
      },
      secondaryBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 18,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexDirection: "row" as const,
        gap: 8,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      actionSheetHeader: {
        paddingHorizontal: 2,
        paddingBottom: 2,
        gap: 5,
      },
      actionSheetTitle: {
        color: theme.colors.foreground,
        fontSize: 16,
        fontWeight: "700" as const,
        lineHeight: 21,
      },
      actionSheetMeta: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      actionGrid: {
        flexDirection: "row" as const,
        gap: 8,
      },
      actionTile: {
        flex: 1,
        minWidth: 0,
        minHeight: 78,
        paddingHorizontal: 6,
        paddingVertical: 10,
        borderRadius: 11,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 5,
      },
      actionTileIcon: {
        width: 32,
        height: 32,
        borderRadius: 10,
        backgroundColor: theme.colors.surface2,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      actionTileText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        textAlign: "center" as const,
      },
      actionGroup: {
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      actionGroupRow: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 13,
        paddingVertical: 9,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      actionGroupRowText: {
        flex: 1,
        minWidth: 0,
        gap: 1,
      },
      actionGroupTitle: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      actionGroupHint: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 15,
      },
      deleteWarning: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 10,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
      },
      deleteWarningTitle: {
        color: theme.colors.statusDanger,
        fontSize: 14,
        fontWeight: "700" as const,
      },
      deleteWarningBody: {
        color: theme.colors.foreground,
        fontSize: 12,
        lineHeight: 18,
      },
      deleteBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 10,
        backgroundColor: theme.colors.statusDanger,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexDirection: "row" as const,
        gap: 6,
      },
      deleteBtnDisabled: {
        opacity: 0.5,
      },
      deleteBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "700" as const,
      },
    };
  }, [theme, compact, compactHeader, hasDraft, mobileDensity]);

  const liveBadge = useMemo(() => {
    if (subscription.status === "error") {
      return { color: theme.colors.statusDanger, label: "订阅出错" };
    }
    if (state.disconnectedReason) {
      return {
        color: theme.colors.statusWarning,
        label: state.reconnecting
          ? state.retryAttempt && state.retryMaxAttempts
            ? `自动重连中 (${state.retryAttempt}/${state.retryMaxAttempts})…`
            : "VS Code 未连接 · 自动重连中…"
          : "VS Code 未连接（点刷新重连）",
      };
    }
    if (isWarmCachePendingLive && state.sessions.length > 0) {
      return {
        color: theme.colors.accent,
        label: `同步最新状态中… · ${state.totalCount} 个对话`,
      };
    }
    if (subscription.status === "connecting" && !state.receivedOnce) {
      return { color: theme.colors.foregroundMuted, label: "正在连接…" };
    }
    if (state.fallback) {
      return {
        color: theme.colors.statusWarning,
        label: `单次快照（非实时）· ${state.totalCount} 个对话`,
      };
    }
    if (subscription.status === "live") {
      return {
        color: theme.colors.statusSuccess,
        label: `实时同步 · ${state.totalCount} 个对话`,
      };
    }
    return { color: theme.colors.foregroundMuted, label: "已暂停，点刷新重连" };
  }, [
    subscription.status,
    state.disconnectedReason,
    state.reconnecting,
    state.retryAttempt,
    state.retryMaxAttempts,
    state.receivedOnce,
    state.fallback,
    state.totalCount,
    state.sessions.length,
    isWarmCachePendingLive,
    theme,
  ]);

  const handleAcknowledgeFailureRow = useCallback(
    (session: SessionSummary, failureKey: string) => {
      if (!failureKey) return;
      const defaultChat =
        session.chats.find((c) => c.isDefault) ??
        (session.chats.length === 1 ? session.chats[0] : undefined);
      const summaryModifiedAt = session.modifiedAt ?? null;
      const chatModifiedAt = defaultChat?.modifiedAt ?? null;
      emitClientListSync({
        kind: "ack_failure",
        sessionUri: session.resource,
        failureKey,
        summaryModifiedAt,
        chatModifiedAt,
        acknowledged: true,
      });
      void Promise.resolve(
        saveUiStateRef.current({
          acknowledgedFailure: {
            sessionUri: session.resource,
            record: {
              failureKey,
              summaryModifiedAt,
              chatModifiedAt,
              acknowledgedAt: new Date().toISOString(),
            },
          },
        }),
      )
        .then((res) => {
          if (!requestGuard.isMounted()) return;
          if (res && res.saved === false) {
            emitClientListSync({
              kind: "ack_failure",
              sessionUri: session.resource,
              failureKey,
              summaryModifiedAt,
              chatModifiedAt,
              acknowledged: false,
              rollback: true,
            });
            toast.error(res.error || "保存确认状态失败");
          } else {
            onRequestRefreshRef.current();
          }
        })
        .catch(() => {
          if (!requestGuard.isMounted()) return;
          emitClientListSync({
            kind: "ack_failure",
            sessionUri: session.resource,
            failureKey,
            summaryModifiedAt,
            chatModifiedAt,
            acknowledged: false,
            rollback: true,
          });
          toast.error("保存确认状态失败");
        });
    },
    [requestGuard, toast],
  );

  const handleToggleSessionReadRow = useCallback(
    (session: SessionSummary, nextIsRead: boolean) => {
      const targetUri = session.resource;
      const prevIsRead =
        localReadBySession[targetUri] !== undefined
          ? localReadBySession[targetUri].isRead
          : !isSessionUnread(session);
      const seq = (readMutSeqBySessionRef.current[targetUri] ?? 0) + 1;
      readMutSeqBySessionRef.current[targetUri] = seq;

      setLocalReadBySession((prev) => ({
        ...prev,
        [targetUri]: {
          isRead: nextIsRead,
          inFlight: true,
          modifiedAt: session.modifiedAt ?? null,
        },
      }));
      emittingOwnReadSyncRef.current = true;
      try {
        emitClientListSync({
          kind: "read_state",
          sessionUri: targetUri,
          isRead: nextIsRead,
          modifiedAt: session.modifiedAt ?? null,
          inFlight: true,
        });
      } finally {
        emittingOwnReadSyncRef.current = false;
      }

      void Promise.resolve(
        setSessionReadRef.current({
          requestId: `list-read-${seq}-${Date.now()}`,
          sessionUri: targetUri,
          isRead: nextIsRead,
          hostModifiedAt: session.modifiedAt ?? null,
        }),
      )
        .then((res) => {
          if (!requestGuard.isMounted()) return;
          if (readMutSeqBySessionRef.current[targetUri] !== seq) return;
          if (!res || !res.ok) {
            setLocalReadBySession((prev) => ({
              ...prev,
              [targetUri]: {
                isRead: prevIsRead,
                inFlight: false,
                modifiedAt: session.modifiedAt ?? null,
              },
            }));
            emittingOwnReadSyncRef.current = true;
            try {
              emitClientListSync({
                kind: "read_state",
                sessionUri: targetUri,
                isRead: prevIsRead,
                modifiedAt: session.modifiedAt ?? null,
                inFlight: false,
                rollback: true,
              });
            } finally {
              emittingOwnReadSyncRef.current = false;
            }
            toast.error(res?.error || "保存已读状态失败");
            return;
          }
          setLocalReadBySession((prev) => {
            const cur = prev[targetUri];
            if (!cur || !cur.inFlight) return prev;
            return {
              ...prev,
              [targetUri]: {
                isRead: nextIsRead,
                inFlight: false,
                modifiedAt: session.modifiedAt ?? null,
              },
            };
          });
          emittingOwnReadSyncRef.current = true;
          try {
            emitClientListSync({
              kind: "read_state",
              sessionUri: targetUri,
              isRead: nextIsRead,
              modifiedAt: session.modifiedAt ?? null,
              inFlight: false,
            });
          } finally {
            emittingOwnReadSyncRef.current = false;
          }
          toast.show(nextIsRead ? t("list.markedReadToast") : t("list.markedUnreadToast"), {
            variant: "info",
          });
          onRequestRefreshRef.current();
        })
        .catch(() => {
          if (!requestGuard.isMounted()) return;
          if (readMutSeqBySessionRef.current[targetUri] !== seq) return;
          setLocalReadBySession((prev) => ({
            ...prev,
            [targetUri]: {
              isRead: prevIsRead,
              inFlight: false,
              modifiedAt: session.modifiedAt ?? null,
            },
          }));
          emittingOwnReadSyncRef.current = true;
          try {
            emitClientListSync({
              kind: "read_state",
              sessionUri: targetUri,
              isRead: prevIsRead,
              modifiedAt: session.modifiedAt ?? null,
              inFlight: false,
              rollback: true,
            });
          } finally {
            emittingOwnReadSyncRef.current = false;
          }
          toast.error("保存已读状态失败");
        });
    },
    [localReadBySession, requestGuard, t, toast],
  );

  const handleToggleSessionPinnedRow = useCallback(
    (session: SessionSummary, nextIsPinned: boolean) => {
      const targetUri = session.resource;
      if (pinInFlightBySession[targetUri]) return;
      setPinInFlightBySession((prev) => ({ ...prev, [targetUri]: true }));
      void Promise.resolve(
        setSessionPinnedRef.current({
          requestId: `list-pin-${Date.now()}`,
          sessionUri: targetUri,
          isPinned: nextIsPinned,
        }),
      )
        .then((res) => {
          if (!requestGuard.isMounted()) return;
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
          onRequestRefreshRef.current();
        })
        .catch(() => {
          if (!requestGuard.isMounted()) return;
          toast.error("保存星标状态失败");
        })
        .finally(() => {
          if (!requestGuard.isMounted()) return;
          setPinInFlightBySession((prev) => {
            const next = { ...prev };
            delete next[targetUri];
            return next;
          });
        });
    },
    [pinInFlightBySession, requestGuard, toast],
  );

  const openSessionActions = useCallback((session: SessionSummary) => {
    setActionMenuSession(session);
    setActionMenuMode("actions");
    setActionRenameDraft(session.title);
    setActionRenameRev((rev) => rev + 1);
  }, []);

  const handleSetSessionArchivedRow = useCallback(
    async (session: SessionSummary, nextIsArchived: boolean) => {
      setActionMenuBusy(true);
      try {
        const res = await setSessionArchived({
          requestId: `list-archive-${Date.now()}`,
          sessionUri: session.resource,
          isArchived: nextIsArchived,
        });
        if (!res?.ok) {
          toast.error(res?.error || "保存归档状态失败");
          return;
        }
        toast.show(nextIsArchived ? "已归档并同步到 VS Code" : "已从 VS Code 归档恢复", {
          variant: "info",
        });
        setActionMenuSession(null);
        onRequestRefreshRef.current();
      } finally {
        if (requestGuard.isMounted()) setActionMenuBusy(false);
      }
    },
    [requestGuard, setSessionArchived, toast],
  );

  const handleRenameSessionRow = useCallback(
    async (session: SessionSummary) => {
      const title = actionRenameDraft.trim();
      if (!title || title === session.title) return;
      setActionMenuBusy(true);
      try {
        const res = await renameSession({
          requestId: `list-rename-${Date.now()}`,
          sessionUri: session.resource,
          title,
        });
        if (!res?.ok) {
          toast.error(res?.error || "重命名对话失败");
          return;
        }
        toast.show(res.hostSynced ? "已重命名并同步到 VS Code" : "已在 Paseo 重命名", {
          variant: "info",
        });
        setActionMenuSession(null);
        onRequestRefreshRef.current();
      } finally {
        if (requestGuard.isMounted()) setActionMenuBusy(false);
      }
    },
    [actionRenameDraft, renameSession, requestGuard, toast],
  );

  const handleDeleteSessionRow = useCallback(
    async (session: SessionSummary) => {
      if (deleteSessionInFlightRef.current) return;
      if (session.active) {
        toast.error("对话仍在运行，请先停止当前轮次后再删除");
        return;
      }
      deleteSessionInFlightRef.current = true;
      setActionMenuBusy(true);
      try {
        const res = await deleteSession({
          requestId: `list-delete-${Date.now()}`,
          sessionUri: session.resource,
        });
        if (!requestGuard.isMounted()) return;
        if (!res?.ok) {
          toast.error(
            res?.uncertain
              ? `删除结果未确认，请先刷新列表核实，暂勿重复删除。${res.error || ""}`
              : res?.error || "删除对话失败",
          );
          if (res?.uncertain) {
            setActionMenuSession(null);
            onRequestRefreshRef.current();
          }
          return;
        }
        if (res.deleted) {
          toast.show("已删除对话", { variant: "info" });
          setActionMenuSession(null);
          onRequestRefreshRef.current();
        } else if (res.requestAccepted && res.requiresHostConfirmation) {
          toast.show("请在电脑端 VS Code 完成删除确认", { variant: "info" });
          setActionMenuSession(null);
        } else {
          toast.error("无法确认删除结果，请刷新列表后检查");
          setActionMenuSession(null);
          onRequestRefreshRef.current();
        }
      } catch (err) {
        if (!requestGuard.isMounted()) return;
        toast.error(
          `删除结果未确认，请先刷新列表核实，暂勿重复删除。${err instanceof Error ? err.message : ""}`,
        );
        setActionMenuSession(null);
        onRequestRefreshRef.current();
      } finally {
        deleteSessionInFlightRef.current = false;
        if (requestGuard.isMounted()) setActionMenuBusy(false);
      }
    },
    [deleteSession, requestGuard, toast],
  );

  const handleSelectSessionRow = useCallback(
    (session: SessionSummary) => {
      setFocusedInputUri((prev) => (prev === session.resource ? null : prev));
      onSelectSession(session);
    },
    [onSelectSession],
  );

  const renderItem = useCallback(
    ({ item }: { item: SessionSummary }) => {
      const localAckEntry = localAckBySession[item.resource];
      const locallyAcknowledged =
        localAckEntry &&
        doesClientFailureKeyMatch(
          {
            failureKey: item.health?.failureKey,
            summaryModifiedAt: item.modifiedAt ?? null,
            chatModifiedAt: extractSessionDefaultChatModifiedAt(item),
          },
          localAckEntry,
        )
          ? localAckEntry.acknowledged
          : undefined;
      return (
        <View style={{ gap: 10 }}>
        <SessionRow
          item={item}
          selected={item.resource === selectedSessionUri}
          emphasized={item.resource === focusedInputUri}
          hasChatDraft={hasMemoryChatDraft(item.resource)}
          searchMatch={searchMatchByResource.get(item.resource)}
          locallyAcknowledged={locallyAcknowledged}
          locallyIsRead={localReadBySession[item.resource]?.isRead}
          theme={theme}
          compact={compact}
          onSelect={handleSelectSessionRow}
          onAcknowledgeFailure={handleAcknowledgeFailureRow}
          onToggleReadState={handleToggleSessionReadRow}
          onTogglePinned={handleToggleSessionPinnedRow}
          onOpenActions={openSessionActions}
        />
        </View>
      );
    },
    [
      selectedSessionUri,
      focusedInputUri,
      localAckBySession,
      localReadBySession,
      theme,
      compact,
      handleSelectSessionRow,
      handleAcknowledgeFailureRow,
      handleToggleSessionReadRow,
      handleToggleSessionPinnedRow,
      openSessionActions,
      pinInFlightBySession,
      searchMatchByResource,
    ],
  );

  const keyExtractor = useCallback((item: SessionSummary) => item.resource, []);

  const isLoading = !state.receivedOnce && subscription.status === "connecting";
  const isDisconnected = Boolean(state.disconnectedReason) && state.sessions.length === 0;
  const subError = subscription.status === "error"
    ? subscription.error.message
    : subscription.status === "closed"
      ? "实时订阅已关闭，请重新连接。"
      : null;
  const actionMenuIsUnread = actionMenuSession
    ? localReadBySession[actionMenuSession.resource]
      ? !localReadBySession[actionMenuSession.resource].isRead
      : isSessionUnread(actionMenuSession)
    : false;
  const actionMenuIsPinned = actionMenuSession
    ? Boolean(actionMenuSession.isPinned)
    : false;
  const actionFailureKey =
    actionMenuSession?.health?.state === "interrupted"
      ? actionMenuSession.health.failureKey
      : null;

  return (
    <View style={styles.container} testID="vsc-chat-list">
      {actionMenuSession ? (
        <Modal
          open
          title={
            actionMenuMode === "rename"
              ? "重命名对话"
              : actionMenuMode === "delete"
                ? "删除对话"
                : "对话操作"
          }
          icon={
            <Icon
              name={
                actionMenuMode === "rename"
                  ? "Pencil"
                  : actionMenuMode === "delete"
                    ? "Trash2"
                    : "MoreHorizontal"
              }
              size={18}
              color={
                actionMenuMode === "delete" ? theme.colors.statusDanger : theme.colors.accent
              }
            />
          }
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !actionMenuBusy) {
              setActionMenuSession(null);
              setActionMenuMode("actions");
            }
          }}
        >
          <Modal.Content scrollable>
            {actionMenuMode === "delete" ? (
              <View testID="vsc-session-delete-confirm" style={{ gap: 12 }}>
                <View style={styles.actionSheetHeader}>
                  <Text style={styles.actionSheetTitle} numberOfLines={2}>
                    {actionMenuSession.title}
                  </Text>
                  <Text style={styles.actionSheetMeta} numberOfLines={2}>
                    {actionMenuSession.folderName || actionMenuSession.folder || "无工作区"}
                  </Text>
                </View>
                <View style={styles.deleteWarning}>
                  <Icon name="AlertTriangle" size={18} color={theme.colors.statusDanger} />
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={styles.deleteWarningTitle}>永久删除此对话？</Text>
                    <Text style={styles.deleteWarningBody}>
                      所有聊天记录将被删除，无法撤销。关联的隔离工作区也可能被 VS Code 清理，请先检查其中的修改。
                      {actionMenuSession.active
                        ? " 当前对话正在运行，请先停止当前轮次。"
                        : ""}
                    </Text>
                  </View>
                </View>
                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-delete-cancel"
                    style={styles.secondaryBtn}
                    disabled={actionMenuBusy}
                    onPress={() => setActionMenuMode("actions")}
                  >
                    <Text style={styles.secondaryBtnText}>返回</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-delete-yes"
                    style={[
                      styles.deleteBtn,
                      (actionMenuBusy || actionMenuSession.active) && styles.deleteBtnDisabled,
                    ]}
                    disabled={actionMenuBusy || actionMenuSession.active}
                    onPress={() => {
                      void handleDeleteSessionRow(actionMenuSession);
                    }}
                  >
                    <Icon
                      name="Trash2"
                      size={16}
                      color={theme.colors.accentForeground}
                    />
                    <Text style={styles.deleteBtnText}>
                      {actionMenuBusy ? "正在删除…" : "确认删除"}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : actionMenuMode === "rename" ? (
              <View testID="vsc-session-rename-editor" style={{ gap: 12 }}>
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-session-action-rename-back"
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    alignSelf: "flex-start",
                    paddingHorizontal: 4,
                  }}
                  onPress={() => {
                    setActionRenameDraft(actionMenuSession.title);
                    setActionMenuMode("actions");
                  }}
                >
                  <Icon name="ChevronLeft" size={16} color={theme.colors.foregroundMuted} />
                  <Text style={styles.actionSheetMeta}>返回对话操作</Text>
                </Pressable>
                <ImeSafeTextInput
                  ref={searchInputRef}
                  {...textInputInteractionProps}
                  accessibilityLabel="重命名对话"
                  testID="vsc-session-action-rename-input"
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    paddingHorizontal: 10,
                    borderRadius: 9,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    color: theme.colors.foreground,
                    fontSize: 14,
                  }}
                  initialValue={actionRenameDraft}
                  resetRevision={actionRenameRev}
                  onChangeText={setActionRenameDraft}
                />
                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-action-rename-cancel"
                    style={styles.secondaryBtn}
                    disabled={actionMenuBusy}
                    onPress={() => {
                      setActionRenameDraft(actionMenuSession.title);
                      setActionMenuMode("actions");
                    }}
                  >
                    <Text style={styles.secondaryBtnText}>取消</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-action-rename-save"
                    style={[
                      styles.secondaryBtn,
                      { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
                    ]}
                    disabled={actionMenuBusy || !actionRenameDraft.trim()}
                    onPress={() => {
                      void handleRenameSessionRow(actionMenuSession);
                    }}
                  >
                    <Icon name="Check" size={16} color={theme.colors.accent} />
                    <Text style={[styles.secondaryBtnText, { color: theme.colors.accent }]}>
                      保存到 VS Code
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View testID="vsc-session-actions-menu" style={{ gap: 12 }}>
                <View style={styles.actionSheetHeader}>
                  <Text style={styles.actionSheetTitle} numberOfLines={2}>
                    {actionMenuSession.title}
                  </Text>
                  <Text style={styles.actionSheetMeta} numberOfLines={2}>
                    {actionMenuSession.folderName || actionMenuSession.folder || "无工作区"}
                    {actionMenuSession.model
                      ? ` · ${actionMenuSession.modelSource === "stored" ? "上次所选 " : ""}${formatModelAndThinkingDisplay(formatModelIdentityForDisplay(actionMenuSession.model), null, actionMenuSession.provider)}`
                      : ""}
                  </Text>
                </View>

                <View style={styles.actionGrid}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={actionMenuIsUnread ? "标为已读" : "标为未读"}
                    testID="vsc-session-action-read"
                    style={styles.actionTile}
                    disabled={actionMenuBusy}
                    onPress={() => {
                      const target = actionMenuSession;
                      setActionMenuSession(null);
                      handleToggleSessionReadRow(target, actionMenuIsUnread);
                    }}
                  >
                    <View style={styles.actionTileIcon}>
                      <Icon
                        name={actionMenuIsUnread ? "MailOpen" : "Mail"}
                        size={18}
                        color={theme.colors.foreground}
                      />
                    </View>
                    <Text style={styles.actionTileText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
                      {actionMenuIsUnread ? "标为已读" : "标为未读"}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={actionMenuIsPinned ? "取消星标" : "加入星标"}
                    testID="vsc-session-action-star"
                    style={styles.actionTile}
                    disabled={actionMenuBusy || pinInFlightBySession[actionMenuSession.resource]}
                    onPress={() => {
                      const target = actionMenuSession;
                      setActionMenuSession(null);
                      handleToggleSessionPinnedRow(target, !actionMenuIsPinned);
                    }}
                  >
                    <View style={styles.actionTileIcon}>
                      <Icon
                        name={actionMenuIsPinned ? "StarOff" : "Star"}
                        size={18}
                        color={theme.colors.accent}
                      />
                    </View>
                    <Text style={styles.actionTileText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
                      {actionMenuIsPinned ? "取消星标" : "加入星标"}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="重命名"
                    testID="vsc-session-action-rename"
                    style={styles.actionTile}
                    onPress={() => {
                      setActionRenameDraft(actionMenuSession.title);
                      setActionRenameRev((rev) => rev + 1);
                      setActionMenuMode("rename");
                    }}
                  >
                    <View style={styles.actionTileIcon}>
                      <Icon name="Pencil" size={18} color={theme.colors.foreground} />
                    </View>
                    <Text style={styles.actionTileText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
                      重命名
                    </Text>
                  </Pressable>
                </View>

                <View style={styles.actionGroup}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-action-archive"
                    style={[styles.actionGroupRow, { borderTopWidth: 0 }]}
                    disabled={actionMenuBusy}
                    onPress={() => {
                      void handleSetSessionArchivedRow(
                        actionMenuSession,
                        !Boolean(actionMenuSession.isArchived),
                      );
                    }}
                  >
                    <Icon
                      name={actionMenuSession.isArchived ? "ArchiveRestore" : "Archive"}
                      size={17}
                      color={theme.colors.foreground}
                    />
                    <View style={styles.actionGroupRowText}>
                      <Text style={styles.actionGroupTitle}>
                        {actionMenuSession.isArchived ? "恢复对话" : "移至已归档"}
                      </Text>
                      <Text style={styles.actionGroupHint}>与 VS Code 原生归档状态同步</Text>
                    </View>
                    <Icon name="ChevronRight" size={15} color={theme.colors.foregroundMuted} />
                  </Pressable>

                  {actionFailureKey ? (
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-session-action-ack"
                      style={styles.actionGroupRow}
                      disabled={actionMenuBusy}
                      onPress={() => {
                        const target = actionMenuSession;
                        setActionMenuSession(null);
                        handleAcknowledgeFailureRow(target, actionFailureKey);
                      }}
                    >
                      <Icon name="Check" size={17} color={theme.colors.foreground} />
                      <View style={styles.actionGroupRowText}>
                        <Text style={styles.actionGroupTitle}>已知晓异常</Text>
                        <Text style={styles.actionGroupHint}>只消除历史红标，不删除对话记录</Text>
                      </View>
                      <Icon name="ChevronRight" size={15} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  ) : null}

                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-session-action-delete"
                    style={styles.actionGroupRow}
                    disabled={actionMenuBusy}
                    onPress={() => setActionMenuMode("delete")}
                  >
                    <Icon name="Trash2" size={17} color={theme.colors.statusDanger} />
                    <View style={styles.actionGroupRowText}>
                      <Text style={[styles.actionGroupTitle, { color: theme.colors.statusDanger }]}>
                        删除对话…
                      </Text>
                      <Text style={styles.actionGroupHint}>
                        {actionMenuSession.active
                          ? "运行中不可删除；先停止当前轮次"
                          : "永久删除，操作前会再次确认"}
                      </Text>
                    </View>
                    <Icon name="ChevronRight" size={15} color={theme.colors.statusDanger} />
                  </Pressable>
                </View>
              </View>
            )}
          </Modal.Content>
        </Modal>
      ) : null}
      {compactHeader && splitOptionsOpen ? (
        <Modal
          open
          title="对话筛选与列表操作"
          icon={<Icon name="ListFilter" size={18} color={theme.colors.accent} />}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setSplitOptionsOpen(false);
          }}
        >
          <Modal.Content>
            <View style={styles.actionSheetHeader}>
              <Text style={styles.actionSheetTitle}>筛选对话</Text>
              <Text style={styles.actionSheetMeta}>保持当前搜索，只切换列表范围。</Text>
            </View>
            <View style={styles.actionGroup}>
              {([
                ["all", `全部 (${availableSessionCount})`],
                ["starred", `已星标 (${starredCount})`],
                ["active", `进行中 (${activeCount})`],
                ["unread", t("list.filterUnread", { count: unreadCount })],
                ["input", `需输入 (${inputCount})`],
              ] as const).map(([key, label], index) => (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityState={{ selected: filter === key }}
                  testID={`vsc-split-filter-${key}`}
                  style={[
                    styles.actionGroupRow,
                    index === 0 ? { borderTopWidth: 0 } : null,
                  ]}
                  onPress={() => {
                    setFilter(key);
                    setSplitOptionsOpen(false);
                  }}
                >
                  <Icon
                    name={filter === key ? "Check" : key === "starred" ? "Star" : "List"}
                    size={16}
                    color={filter === key ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <View style={styles.actionGroupRowText}>
                    <Text style={styles.actionGroupTitle}>{label}</Text>
                  </View>
                </Pressable>
              ))}
              {workspaceDirectory ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: onlyWorkspaceFolder }}
                  testID="vsc-split-filter-workspace"
                  style={styles.actionGroupRow}
                  onPress={() => {
                    setOnlyWorkspaceFolder(!onlyWorkspaceFolder);
                    setSplitOptionsOpen(false);
                  }}
                >
                  <Icon
                    name={onlyWorkspaceFolder ? "Check" : "Folder"}
                    size={16}
                    color={onlyWorkspaceFolder ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <View style={styles.actionGroupRowText}>
                    <Text style={styles.actionGroupTitle}>
                      仅显示当前工作区
                    </Text>
                  </View>
                </Pressable>
              ) : null}
              {filter === "archived" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: true }}
                  testID="vsc-split-filter-archived"
                  style={styles.actionGroupRow}
                  onPress={() => {
                    setFilter("all");
                    setSplitOptionsOpen(false);
                  }}
                >
                  <Icon name="Archive" size={16} color={theme.colors.accent} />
                  <View style={styles.actionGroupRowText}>
                    <Text style={styles.actionGroupTitle}>
                      已归档 ({archivedCount}) · 点按返回全部
                    </Text>
                  </View>
                </Pressable>
              ) : null}
            </View>
            <View style={styles.actionGroup}>
              {onOpenUsage ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-list-usage"
                  style={[styles.actionGroupRow, { borderTopWidth: 0 }]}
                  onPress={() => {
                    setSplitOptionsOpen(false);
                    onOpenUsage();
                  }}
                >
                  <Icon name="BarChart3" size={16} color={theme.colors.foreground} />
                  <View style={styles.actionGroupRowText}>
                    <Text style={styles.actionGroupTitle}>用量与额度</Text>
                  </View>
                </Pressable>
              ) : null}
              {onOpenSettings ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-list-settings"
                  style={styles.actionGroupRow}
                  onPress={() => {
                    setSplitOptionsOpen(false);
                    onOpenSettings();
                  }}
                >
                  <Icon name="SlidersHorizontal" size={16} color={theme.colors.foreground} />
                  <View style={styles.actionGroupRowText}>
                    <Text style={styles.actionGroupTitle}>VS Code 对话设置</Text>
                  </View>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                testID="vsc-list-refresh"
                style={styles.actionGroupRow}
                onPress={() => {
                  setSplitOptionsOpen(false);
                  onRequestRefresh();
                }}
              >
                <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
                <View style={styles.actionGroupRowText}>
                  <Text style={styles.actionGroupTitle}>刷新对话列表</Text>
                </View>
              </Pressable>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
      <View style={styles.header} testID="vsc-chat-list-header">
        {compactHeader ? (
          <View
            style={styles.splitTopRow}
            testID={splitPane ? "vsc-chat-list-split-top-row" : "vsc-chat-list-compact-top-row"}
          >
            <View style={styles.splitSearchRow}>
              <Icon name="Search" size={15} color={theme.colors.foregroundMuted} />
              {mobileDensity === "balanced" && !splitPane ? (
                <View
                  style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: liveBadge.color }}
                  accessibilityLabel={liveBadge.label}
                  testID="vsc-chat-list-live-dot"
                />
              ) : null}
              <ImeSafeTextInput
                {...textInputInteractionProps}
                accessibilityLabel="按标题、工作区、模型、我的提问或模型回复搜索"
                testID="vsc-list-search"
                style={[styles.searchInput, { minHeight: MIN_TOUCH_TARGET - 2, paddingVertical: 6 }]}
                placeholder={
                  mobileDensity === "compact"
                    ? t("list.searchPlaceholderShort")
                    : t("list.searchPlaceholderCompact")
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                initialValue={query}
                resetRevision={searchResetRev}
                onFocus={() => {
                  searchFocusedRef.current = true;
                  setSearchFocused(true);
                }}
                onBlur={() => {
                  searchFocusedRef.current = false;
                  setSearchFocused(false);
                }}
                onChangeText={setQuery}
              />
              {query ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="清除搜索"
                  testID="vsc-list-search-clear"
                  style={{ minWidth: MIN_TOUCH_TARGET, minHeight: MIN_TOUCH_TARGET, alignItems: "center", justifyContent: "center" }}
                  onPress={clearSearch}
                >
                  <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
                </Pressable>
              ) : null}
              {searchFocused ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="收起键盘"
                  testID="vsc-list-dismiss-keyboard"
                  style={styles.clearBtn}
                  onPress={dismissSearchKeyboard}
                >
                  <KeyboardDismissIcon color={theme.colors.foregroundMuted} size={18} />
                </Pressable>
              ) : null}
            </View>
            <View style={styles.splitHeaderActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="筛选对话和列表操作"
                accessibilityHint={
                  filter === "all" && !onlyWorkspaceFolder
                    ? "当前显示全部对话"
                    : "当前已应用列表筛选"
                }
                accessibilityState={{ expanded: splitOptionsOpen }}
                testID="vsc-list-split-options"
                style={styles.splitActionBtn}
                onPress={() => setSplitOptionsOpen(true)}
              >
                <Icon
                  name="ListFilter"
                  size={18}
                  color={
                    filter === "all" && !onlyWorkspaceFolder
                      ? theme.colors.foreground
                      : theme.colors.accent
                  }
                />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={hasDraft ? "继续编辑新建草稿" : "新建 VS Code 对话"}
                testID="vsc-list-new-chat"
                style={styles.splitPrimaryBtn}
                onPress={onOpenNewChat}
              >
                <Icon name={hasDraft ? "FileText" : "Plus"} size={18} color={theme.colors.accentForeground} />
                {hasDraft && mobileDensity !== "compact" ? (
                  <Text style={[styles.chipText, { color: theme.colors.accentForeground }]}>
                    草稿
                  </Text>
                ) : null}
              </Pressable>
            </View>
          </View>
        ) : (
          <>
        <View style={styles.topRow} testID="vsc-chat-list-full-top-row">
          <View style={styles.titleBlock}>
            <Text style={styles.heading} accessibilityRole="header">
              {t("app.title")}
            </Text>
            <View style={styles.liveRow}>
              <View style={[styles.liveDot, { backgroundColor: liveBadge.color }]} />
              <Text style={styles.liveText} numberOfLines={1}>
                {liveBadge.label}
              </Text>
            </View>
          </View>
          <View style={styles.headerActions}>
            {onOpenUsage ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("list.usageA11y")}
                testID="vsc-list-usage"
                style={styles.iconBtn}
                onPress={onOpenUsage}
              >
                <Icon name="BarChart3" size={18} color={theme.colors.foreground} />
              </Pressable>
            ) : null}
            {onOpenSettings ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("list.settingsA11y")}
                testID="vsc-list-settings"
                style={styles.iconBtn}
                onPress={onOpenSettings}
              >
                <Icon name="SlidersHorizontal" size={18} color={theme.colors.foreground} />
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新对话列表"
              testID="vsc-list-refresh"
              style={styles.iconBtn}
              onPress={onRequestRefresh}
            >
              <Icon name="RefreshCw" size={18} color={theme.colors.foreground} />
              {!compact ? <Text style={styles.chipText}>刷新</Text> : null}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={hasDraft ? "继续编辑新建草稿" : "新建 VS Code 对话"}
              testID="vsc-list-new-chat"
              style={styles.primaryBtn}
              onPress={onOpenNewChat}
            >
              <Icon name={hasDraft ? "FileText" : "Plus"} size={18} color={theme.colors.accentForeground} />
              <Text style={styles.primaryBtnText}>{hasDraft ? "草稿" : "新建"}</Text>
            </Pressable>
          </View>
        </View>

        <View style={styles.searchRow}>
          <Icon name="Search" size={16} color={theme.colors.foregroundMuted} />
          <ImeSafeTextInput
            ref={searchInputRef}
            {...textInputInteractionProps}
            accessibilityLabel="按标题、工作区、模型、我的提问或模型回复搜索"
            testID="vsc-list-search"
            style={styles.searchInput}
            placeholder={t("list.searchPlaceholderFull")}
            placeholderTextColor={theme.colors.foregroundMuted}
            initialValue={query}
            resetRevision={searchResetRev}
            onFocus={() => {
              searchFocusedRef.current = true;
              setSearchFocused(true);
            }}
            onBlur={() => {
              searchFocusedRef.current = false;
              setSearchFocused(false);
            }}
            onChangeText={setQuery}
          />
          {query ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清除搜索"
              testID="vsc-list-search-clear"
              style={styles.clearBtn}
              onPress={clearSearch}
            >
              <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
          {searchFocused ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="收起键盘"
              testID="vsc-list-dismiss-keyboard"
              style={styles.clearBtn}
              onPress={dismissSearchKeyboard}
            >
              <KeyboardDismissIcon color={theme.colors.foregroundMuted} size={18} />
            </Pressable>
          ) : null}
        </View>
          </>
        )}
        {query.trim() ? (
          <ScrollView
            horizontal
            accessibilityRole="toolbar"
            testID="vsc-list-search-scope"
            keyboardShouldPersistTaps="handled"
            showsHorizontalScrollIndicator={false}
            style={{ marginTop: 7 }}
            contentContainerStyle={{ gap: 6, paddingRight: 2 }}
          >
            {([
              [
                "title",
                t("list.searchScopeTitle"),
                searchPlan.counts.title,
              ],
              [
                "folder",
                t("list.searchScopeWorkspace"),
                searchPlan.counts.folder,
              ],
              [
                "model",
                t("list.searchScopeModel"),
                searchPlan.counts.model,
              ],
              [
                "prompt",
                t("list.searchScopePrompt"),
                loadedContentScopes.has("prompt")
                  ? searchPlan.counts.prompt
                  : "…",
              ],
              [
                "reply",
                t("list.searchScopeReply"),
                loadedContentScopes.has("reply")
                  ? searchPlan.counts.reply
                  : "…",
              ],
              [
                "all",
                t("list.searchScopeAll"),
                allContentLoaded ? searchPlan.totalCount : "…",
              ],
            ] as const).map(([scope, label, count]) => {
              const selected = searchScope === scope;
              return (
                <Pressable
                  key={scope}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${label} ${count}`}
                  testID={`vsc-list-search-scope-${scope}`}
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    paddingHorizontal: 10,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                    backgroundColor: selected
                      ? theme.colors.surface2
                      : theme.colors.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                  }}
                  onPress={() => setSearchScope(scope)}
                >
                  <Text
                    style={{
                      color: selected ? theme.colors.accent : theme.colors.foreground,
                      fontSize: 12,
                      fontWeight: selected ? "700" : "600",
                    }}
                  >
                    {label}
                  </Text>
                  <Text
                    style={{
                      color: selected
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted,
                      fontSize: 11,
                    }}
                  >
                    {count}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
        {promptSearchEnabled && contentSearch ? (
          <Text
            testID="vsc-list-search-status"
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              lineHeight: 16,
              marginTop: -4,
            }}
          >
            {contentSearch.error
              ? `${contentSearchLabel}搜索暂时不可用；仍可搜索标题、工作区和模型。`
              : contentSearchPending || contentSearch.warming
                ? `正在搜索${contentSearchLabel} · ${contentSearch.indexedSessions}/${contentSearch.totalSessions} 个对话`
                : `已搜索${contentSearchLabel} · ${contentSearch.totalSessions} 个对话`}
          </Text>
        ) : promptSearchEnabled && contentSearchPending ? (
          <Text
            testID="vsc-list-search-status"
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              lineHeight: 16,
              marginTop: -4,
            }}
          >
            {`正在搜索${contentSearchLabel}…`}
          </Text>
        ) : null}

        {!splitPane && mobileDensity !== "compact" ? (
        <ScrollView
          horizontal
          testID="vsc-chat-list-filters"
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          style={styles.chipsScroll}
          contentContainerStyle={styles.chipsContent}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: filter === "all" }}
            testID="vsc-filter-all"
            style={[styles.chip, filter === "all" ? styles.chipActive : null]}
            onPress={() => setFilter("all")}
          >
            <Text style={[styles.chipText, filter === "all" ? styles.chipTextActive : null]}>
              全部 ({availableSessionCount})
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: filter === "starred" }}
            testID="vsc-filter-starred"
            style={[styles.chip, filter === "starred" ? styles.chipActive : null]}
            onPress={() => setFilter("starred")}
          >
            <Icon
              name="Star"
              size={14}
              color={
                filter === "starred"
                  ? theme.colors.accentForeground
                  : theme.colors.foregroundMuted
              }
            />
            <Text style={[styles.chipText, filter === "starred" ? styles.chipTextActive : null]}>
              已星标 ({starredCount})
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: filter === "active" }}
            testID="vsc-filter-active"
            style={[styles.chip, filter === "active" ? styles.chipActive : null]}
            onPress={() => setFilter("active")}
          >
            <Text style={[styles.chipText, filter === "active" ? styles.chipTextActive : null]}>
              进行中 ({activeCount})
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: filter === "unread" }}
            testID="vsc-filter-unread"
            style={[styles.chip, filter === "unread" ? styles.chipActive : null]}
            onPress={() => setFilter("unread")}
          >
            <Text style={[styles.chipText, filter === "unread" ? styles.chipTextActive : null]}>
              {t("list.filterUnread", { count: unreadCount })}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: filter === "input" }}
            testID="vsc-filter-input"
            style={[
              styles.chip,
              inputCount > 0 && filter !== "input" ? styles.chipWarnBorder : null,
              filter === "input" ? styles.chipActive : null,
            ]}
            onPress={() => setFilter("input")}
          >
            <Text style={[styles.chipText, filter === "input" ? styles.chipTextActive : null]}>
              需输入 ({inputCount})
            </Text>
          </Pressable>
          {workspaceDirectory ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: onlyWorkspaceFolder }}
              testID="vsc-filter-workspace"
              style={[styles.chip, onlyWorkspaceFolder ? styles.chipActive : null]}
              onPress={() => setOnlyWorkspaceFolder(!onlyWorkspaceFolder)}
            >
              <Icon
                name="Folder"
                size={14}
                color={onlyWorkspaceFolder ? theme.colors.accentForeground : theme.colors.foregroundMuted}
              />
              <Text style={[styles.chipText, onlyWorkspaceFolder ? styles.chipTextActive : null]}>
                当前工作区{workspaceHasChats ? "" : " (0)"}
              </Text>
            </Pressable>
          ) : null}
          {filter === "archived" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: true }}
              testID="vsc-filter-archived-active"
              style={[styles.chip, styles.chipActive]}
              onPress={() => setFilter("all")}
              accessibilityLabel="当前为已归档列表，点按返回全部对话"
            >
              <Icon name="Archive" size={14} color={theme.colors.accentForeground} />
              <Text style={[styles.chipText, styles.chipTextActive]}>
                已归档 ({archivedCount})
              </Text>
              <Icon name="X" size={13} color={theme.colors.accentForeground} />
            </Pressable>
          ) : null}
        </ScrollView>
        ) : null}
      </View>

      {latestInputSession && splitPane ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`立即处理 ${latestInputSession.title}`}
          testID="vsc-needs-input-banner"
          style={styles.pinnedInputBannerCompact}
          onPress={() => handleSelectSessionRow(latestInputSession)}
        >
          <View testID="vsc-needs-input-banner-compact">
            <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
          </View>
          <Text style={styles.pinnedInputCompactTitle} numberOfLines={1}>
            待处理 {inputCount} · {latestInputSession.title}
          </Text>
          <Text
            style={{
              color: theme.colors.statusWarning,
              fontSize: 12,
              fontWeight: "700",
              flexShrink: 0,
            }}
          >
            处理
          </Text>
          <Icon name="ChevronRight" size={14} color={theme.colors.statusWarning} />
        </Pressable>
      ) : latestInputSession ? (
        <View style={styles.pinnedInputBanner} testID="vsc-needs-input-banner" accessibilityRole="alert">
          <View style={styles.pinnedInputTop}>
            <View style={styles.pinnedInputTitleRow}>
              <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
              <Text style={styles.bannerTitle} numberOfLines={1}>
                需要输入（{inputCount} 个对话等待处理）
              </Text>
            </View>
            {focusedInputUri === latestInputSession.resource ? (
              <View style={styles.pinnedInputBadge} testID="vsc-needs-input-focused-badge">
                <Text style={styles.pinnedInputBadgeText}>最新待处理</Text>
              </View>
            ) : null}
          </View>
          <Text style={styles.bannerBody} numberOfLines={2}>
            {latestInputSession.title}
            {" · "}
            {shortIdFromUri(latestInputSession.resource)}
            {formatRelativeTimeZh(latestInputSession.modifiedAt)
              ? ` · ${formatRelativeTimeZh(latestInputSession.modifiedAt)}`
              : ""}
          </Text>
          <View style={styles.pinnedInputActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`立即处理 ${latestInputSession.title}`}
              testID="vsc-needs-input-open-latest"
              style={styles.pinnedInputCta}
              onPress={() => handleSelectSessionRow(latestInputSession)}
            >
              <Text style={styles.primaryBtnText}>立即处理</Text>
            </Pressable>
            {inputCount > 1 || filter !== "input" || Boolean(query.trim()) ? (
              <Pressable
                accessibilityRole="button"
                testID="vsc-needs-input-filter-all"
                style={styles.secondaryBtn}
                onPress={() => {
                  clearSearch();
                  setFilter("input");
                  setOnlyWorkspaceFolder(false);
                  try {
                    flatListRef.current?.scrollToOffset?.({ offset: 0, animated: false });
                  } catch {
                    // ignore
                  }
                }}
              >
                <Text style={styles.secondaryBtnText}>仅看需输入 ({inputCount})</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {state.fallback || state.versionWarning ? (
        <View style={styles.bannerWarn} testID="vsc-list-fallback-banner">
          <Text style={styles.bannerTitle}>
            {state.fallback ? "单次降级快照（非实时同步）" : "协议版本提示"}
          </Text>
          <Text style={styles.bannerBody}>
            {state.fallback
              ? `当前已降级为只读单次快照，不会自动流式更新；请点击“刷新”手动获取最新列表。${state.versionWarning ? `（${state.versionWarning}）` : ""}`
              : state.versionWarning}
          </Text>
          {state.fallback ? (
            <Pressable accessibilityRole="button" style={styles.secondaryBtn} onPress={onRequestRefresh}>
              <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
              <Text style={styles.secondaryBtnText}>手动刷新快照</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {subError ? (
        <View style={styles.bannerError} testID="vsc-list-error" accessibilityRole="alert">
          <Text style={styles.bannerTitle}>连接订阅失败</Text>
          <Text style={styles.bannerBody}>{subError}</Text>
          <Pressable accessibilityRole="button" style={styles.secondaryBtn} onPress={onRequestRefresh}>
            <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
            <Text style={styles.secondaryBtnText}>重试连接</Text>
          </Pressable>
          {renderLaunchVscodeButton()}
        </View>
      ) : null}

      {state.disconnectedReason && state.sessions.length > 0 ? (
        <View style={styles.bannerWarn} testID="vsc-list-disconnected-banner">
          <Text style={styles.bannerTitle}>
            {state.reconnecting ? "实时连接已断开 · 正在自动重连" : "实时连接已断开"}
          </Text>
          <Text style={styles.bannerBody}>
            {state.disconnectedReason}
            {state.reconnecting && state.retryAttempt && state.retryMaxAttempts
              ? `（第 ${state.retryAttempt}/${state.retryMaxAttempts} 次退避重试）`
              : state.reconnecting
                ? "（页面打开期间将自动重连）"
                : "（自动重试已暂停，请确认 VS Code 已启动后手动重试）"}
          </Text>
          <Pressable accessibilityRole="button" style={styles.secondaryBtn} onPress={onRequestRefresh}>
            <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
            <Text style={styles.secondaryBtnText}>{state.reconnecting ? "立即重连" : "重新连接"}</Text>
          </Pressable>
          {renderLaunchVscodeButton()}
        </View>
      ) : null}

      {isLoading ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          <View style={styles.centerState} testID="vsc-list-loading">
            <Icon name="RefreshCw" size={28} color={theme.colors.foregroundMuted} />
            <Text style={styles.centerTitle}>正在连接 VS Code…</Text>
            <Text style={styles.centerBody}>正在通过本机 Agent Host 管道读取对话列表。</Text>
          </View>
        </ScrollView>
      ) : isDisconnected ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          <View style={styles.centerState} testID="vsc-list-disconnected">
            <Icon name="WifiOff" size={30} color={theme.colors.statusWarning} />
            <Text style={styles.centerTitle}>
              {state.reconnecting ? "VS Code 未连接 · 正在自动重连…" : "VS Code 未运行或未连接"}
            </Text>
            <Text style={styles.centerBody}>
              {state.disconnectedReason || "请先在电脑端打开 VS Code，然后点击下方重试。"}
              {state.reconnecting && state.retryAttempt && state.retryMaxAttempts
                ? `\n正在退避重连（第 ${state.retryAttempt}/${state.retryMaxAttempts} 次），也可手动立即重试。`
                : !state.reconnecting
                  ? "\n自动重连已暂停，请在电脑端启动 VS Code 后点击重新连接。"
                  : ""}
            </Text>
            <Pressable accessibilityRole="button" style={styles.secondaryBtn} onPress={onRequestRefresh}>
              <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
              <Text style={styles.secondaryBtnText}>{state.reconnecting ? "立即重连" : "重新连接"}</Text>
            </Pressable>
            {renderLaunchVscodeButton()}
          </View>
        </ScrollView>
      ) : subError && state.sessions.length === 0 ? null : filteredSessions.length === 0 ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          <View style={styles.centerState} testID="vsc-list-empty">
            <Icon name="MessageSquareCode" size={28} color={theme.colors.foregroundMuted} />
            <Text style={styles.centerTitle}>没有匹配的对话</Text>
            <Text style={styles.centerBody}>
              {query || filter !== "all" || onlyWorkspaceFolder
                ? searchScope === "title" || searchScope === "folder" || searchScope === "model"
                  ? "所选对话字段没有匹配。可切换标题、工作区或模型，也可查我的提问和模型回复。"
                  : contentSearchPending || contentSearch?.warming
                    ? "正在继续搜索对话内容，已有匹配会即时显示。"
                    : searchScope === "prompt"
                      ? "没有匹配的用户提问。可切换到模型回复或其他范围。"
                      : searchScope === "reply"
                      ? "没有匹配的模型回复。可切换到我的提问或其他范围。"
                      : "尝试换个关键词，或清空搜索和筛选条件。"
                : "目前没有可显示的 VS Code 对话，可以点右上角“新建”。"}
            </Text>
            {query || filter !== "all" || onlyWorkspaceFolder ? (
              <Pressable
                accessibilityRole="button"
                style={styles.secondaryBtn}
                onPress={() => {
                  clearSearch();
                  setFilter("all");
                  setOnlyWorkspaceFolder(false);
                }}
              >
                <Text style={styles.secondaryBtnText}>清除筛选</Text>
              </Pressable>
            ) : null}
          </View>
        </ScrollView>
      ) : (
        <FlatList
          ref={flatListRef}
          testID="vsc-chat-flatlist"
          data={filteredSessions}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          scrollEventThrottle={64}
          onScroll={(e) => {
            const y = e?.nativeEvent?.contentOffset?.y;
            if (typeof y === "number" && Number.isFinite(y)) {
              listScrollOffsetYRef.current = Math.max(0, y);
            }
          }}
        />
      )}
    </View>
  );
}
