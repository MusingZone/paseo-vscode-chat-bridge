import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginScreenProps,
  type PluginWorkspacePanelProps,
  useRpc,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  BackHandler,
  Pressable,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import {
  getComposeDraftRpc,
  listSessionsRpc,
  type LandscapeKeyboardMode,
  type MobileDensity,
  type SessionSummary,
} from "../shared/contracts";
import {
  sanitizeSessionUriParam,
  shortIdFromUri,
  type SessionFilterMode,
} from "../shared/formatters";
import { ChatDetail, clearPeerTabScrollMemoryForTests } from "./chat-detail";
import {
  isComposeDraftNonEmpty,
  recordComposeServerAckVersion,
} from "./chat-draft-store";
import { ChatList, resetChatListCacheForTests } from "./chat-list";
import { useBridgeTranslation } from "./i18n";
import { clearComposerPreferenceMemoryForTests } from "./composer-model-policy";
import { useMobileDensityPreference } from "./mobile-density";
import { useLandscapeKeyboardModePreference } from "./landscape-keyboard";
import { clearReadingPositionMemoryForTests } from "./reading-position";
import type { BackPressHandler } from "./dismiss-layer";
import {
  hasMemoryComposeDraft,
  NewChatComposer,
  syncMemoryComposeDraft,
  type CreatedChatInfo,
} from "./new-chat-modal";
import { useLatestRequestGuard } from "./request-guard";
import { MIN_TOUCH_TARGET } from "./styles";
import { UsageDashboardView } from "./usage-dashboard";

let pluginSettingsOpener: (() => void) | null = null;

export function setPluginSettingsOpener(opener: (() => void) | null): () => void {
  const prev = pluginSettingsOpener;
  pluginSettingsOpener = opener;
  return () => {
    if (pluginSettingsOpener === opener) {
      pluginSettingsOpener = prev;
    }
  };
}

export interface VscodeChatsShellProps {
  theme: PluginTheme;
  compact: boolean;
  platform?: "ios" | "android" | "web";
  bottomInset?: number | null;
  host?: PluginScreenProps["host"] | null;
  navigation?: PluginScreenProps["navigation"];
  workspaceDirectory?: string | null;
  initialSessionUri?: string | null;
  /** Distinct navigation token (e.g. notificationId from `params.notif`) so repeated push taps
   *  for the same session or repeated list-fallback notifications always trigger navigation. */
  initialNavigationKey?: string | null;
  initialListFilter?: SessionFilterMode | null;
  /** True when navigation explicitly targets the chat list (e.g. `params.list === "1"`,
   *  stripped/absent notification session, or invalid `params.session`) so the shell clears
   *  persisted detail/composer state instead of restoring an unrelated old session. */
  forceListNavigation?: boolean;
  openComposeOnMount?: boolean;
  openUsageOnMount?: boolean;
  mobileDensity?: MobileDensity;
  landscapeKeyboardMode?: LandscapeKeyboardMode;
  onOpenSettings?: () => void;
}

function readHostBottomInset(layout: unknown): number | null {
  if (!layout || typeof layout !== "object") return null;
  const rec = layout as {
    safeAreaInsets?: { bottom?: unknown };
    insets?: { bottom?: unknown };
    bottomInset?: unknown;
  };
  const raw = rec.safeAreaInsets?.bottom ?? rec.insets?.bottom ?? rec.bottomInset;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

export interface PluginNotificationOpenEventLike {
  readonly type: "opened";
  readonly notificationId?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

let fallbackNotificationNavSeq = 0;

function nextFallbackNotificationNavKey(): string {
  fallbackNotificationNavSeq += 1;
  return `vsc-notif-fallback-${fallbackNotificationNavSeq}`;
}

function sanitizeNotificationIdParam(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return "";
  if (/[\u0000-\u0020\u007f-\u009f\s]/.test(trimmed)) return "";
  return trimmed;
}

export function buildNotificationOpenScreenInput(event: PluginNotificationOpenEventLike): {
  screenId: string;
  params: Record<string, string>;
} {
  const validSession = sanitizeSessionUriParam(event?.data?.session);
  const notifId = sanitizeNotificationIdParam(event?.notificationId) || nextFallbackNotificationNavKey();
  if (validSession) {
    return {
      screenId: "chats",
      params: { session: validSession, notif: notifId },
    };
  }
  return {
    screenId: "chats",
    params: { list: "1", notif: notifId },
  };
}

interface PersistedShellNavState {
  selectedSessionUri: string | null;
  selectedTitle: string | undefined;
  newChatOpen: boolean;
  listQuery: string;
  listFilter: SessionFilterMode;
  onlyWorkspaceFolder: boolean;
  splitListCollapsed: boolean;
}

/**
 * Module-level navigation mirror so if iOS native edge-swipe pops the Paseo
 * plugin route (Paseo 0.17.4's Stack.Screen does not expose `gestureEnabled: false`
 * to plugin screens), re-entering "VS Code 对话" lands directly back on the same
 * chat/composer with filters and drafts intact.
 */
let persistedNavState: PersistedShellNavState = {
  selectedSessionUri: null,
  selectedTitle: undefined,
  newChatOpen: false,
  listQuery: "",
  listFilter: "all",
  onlyWorkspaceFolder: false,
  splitListCollapsed: false,
};

export function resetShellNavigationStateForTests(): void {
  fallbackNotificationNavSeq = 0;
  clearComposerPreferenceMemoryForTests();
  clearReadingPositionMemoryForTests();
  clearPeerTabScrollMemoryForTests();
  resetChatListCacheForTests();
  persistedNavState = {
    selectedSessionUri: null,
    selectedTitle: undefined,
    newChatOpen: false,
    listQuery: "",
    listFilter: "all",
    onlyWorkspaceFolder: false,
    splitListCollapsed: false,
  };
}

export const MAX_DISMISSED_INPUT_KEYS = 50;

export function recordDismissedInputKey(
  keys: Set<string>,
  key: string,
  maxKeys = MAX_DISMISSED_INPUT_KEYS,
): void {
  // Refresh insertion order so capacity eviction drops the least-recently dismissed key.
  keys.delete(key);
  keys.add(key);
  while (keys.size > maxKeys) {
    const oldest = keys.values().next().value;
    if (oldest === undefined) break;
    keys.delete(oldest);
  }
}

function buildNeedsInputPromptKey(session: SessionSummary): string {
  return `${session.resource}:${session.modifiedAt || ""}:${session.status}:${session.chatCount}`;
}

export function VscodeChatsShell({
  theme,
  compact,
  platform = "web",
  bottomInset = null,
  host = null,
  navigation,
  workspaceDirectory,
  initialSessionUri,
  initialNavigationKey = null,
  initialListFilter = null,
  forceListNavigation = false,
  openComposeOnMount,
  openUsageOnMount,
  mobileDensity,
  landscapeKeyboardMode,
  onOpenSettings,
}: VscodeChatsShellProps) {
  const { t } = useBridgeTranslation();
  const effectiveWorkspaceDirectory = workspaceDirectory?.trim() || null;
  const effectiveOpenSettings = onOpenSettings ?? pluginSettingsOpener ?? undefined;
  const hasExplicitRawInitialSession = typeof initialSessionUri === "string";
  const safeInitialSessionUri = hasExplicitRawInitialSession
    ? sanitizeSessionUriParam(initialSessionUri)
    : null;
  const shouldForceList =
    forceListNavigation || (hasExplicitRawInitialSession && safeInitialSessionUri === null);
  const effectiveNavKey =
    initialNavigationKey ||
    (shouldForceList
      ? `list:${hasExplicitRawInitialSession ? initialSessionUri.slice(0, 64) : "1"}`
      : null);

  const [selectedSessionUri, setSelectedSessionUri] = useState<string | null>(() => {
    if (shouldForceList) {
      return null;
    }
    return safeInitialSessionUri || persistedNavState.selectedSessionUri;
  });
  const [selectedTitle, setSelectedTitle] = useState<string | undefined>(() =>
    shouldForceList
      ? undefined
      : safeInitialSessionUri && safeInitialSessionUri !== persistedNavState.selectedSessionUri
        ? undefined
        : persistedNavState.selectedTitle,
  );
  const [newChatOpen, setNewChatOpen] = useState<boolean>(() =>
    shouldForceList
      ? false
      : openComposeOnMount
        ? true
        : safeInitialSessionUri
          ? false
          : persistedNavState.newChatOpen,
  );
  const [usageOpen, setUsageOpen] = useState<boolean>(() =>
    shouldForceList || openComposeOnMount || Boolean(safeInitialSessionUri)
      ? false
      : Boolean(openUsageOnMount),
  );
  const [hasComposeDraft, setHasComposeDraft] = useState(() => hasMemoryComposeDraft());
  const [listRefreshNonce, setListRefreshNonce] = useState(0);
  // Lifted filter UI state so compact list -> detail -> back (or accidental unmount) preserves filters
  const [listQuery, setListQuery] = useState(() => persistedNavState.listQuery);
  const [listFilter, setListFilter] = useState<SessionFilterMode>(
    () => initialListFilter ?? persistedNavState.listFilter,
  );
  const [onlyWorkspaceFolder, setOnlyWorkspaceFolder] = useState(
    () => persistedNavState.onlyWorkspaceFolder,
  );
  const [splitListCollapsed, setSplitListCollapsed] = useState(
    () => persistedNavState.splitListCollapsed,
  );
  const [detailInputActive, setDetailInputActive] = useState(false);
  const [shellMeasuredWidth, setShellMeasuredWidth] = useState(0);
  const { width: shellWindowWidth, height: shellWindowHeight } = useWindowDimensions();
  const usableShellWidth =
    shellMeasuredWidth > 0
      ? shellMeasuredWidth
      : shellWindowWidth > 0
        ? shellWindowWidth
        : 960;
  const shortNativeLandscape =
    platform !== "web" &&
    !compact &&
    shellWindowHeight > 0 &&
    shellWindowHeight <= 480;
  const splitListWidth =
    shortNativeLandscape
      ? 300
      : usableShellWidth >= 720
        ? 360
        : Math.min(360, Math.max(300, Math.round(usableShellWidth * 0.42)));
  const nativeMobileSurface = platform !== "web";
  const canShowExpandedSplit =
    !nativeMobileSurface ||
    compact ||
    !selectedSessionUri ||
    usableShellWidth - splitListWidth >= 320;
  const effectiveSplitListCollapsed =
    !compact &&
    Boolean(selectedSessionUri) &&
    (splitListCollapsed ||
      !canShowExpandedSplit ||
      (shortNativeLandscape && detailInputActive));
  const forcedSplitListCollapse =
    effectiveSplitListCollapsed &&
    (!canShowExpandedSplit || (shortNativeLandscape && detailInputActive));
  const compactForegroundInputPrompt =
    Boolean(selectedSessionUri) &&
    (compact || effectiveSplitListCollapsed);
  const hideForegroundInputPromptBehindList =
    (!compact &&
      Boolean(selectedSessionUri) &&
      !effectiveSplitListCollapsed) ||
    (compact && !selectedSessionUri);
  const detailAvailableWidth = compact
    ? usableShellWidth
    : Math.max(
        1,
        usableShellWidth -
          (effectiveSplitListCollapsed ? 0 : splitListWidth),
      );
  const handleShellLayout = useCallback(
    (event: { nativeEvent?: { layout?: { width?: number } } }) => {
      const width = event?.nativeEvent?.layout?.width;
      if (typeof width !== "number" || !Number.isFinite(width) || width <= 0) return;
      const rounded = Math.round(width);
      setShellMeasuredWidth((previous) =>
        Math.abs(previous - rounded) < 1 ? previous : rounded,
      );
    },
    [],
  );
  const [foregroundInputPrompt, setForegroundInputPrompt] = useState<SessionSummary | null>(null);
  const foregroundInputPromptVisible = Boolean(
    foregroundInputPrompt &&
      (!selectedSessionUri ||
        foregroundInputPrompt.resource !== selectedSessionUri) &&
      !hideForegroundInputPromptBehindList &&
      !detailInputActive,
  );
  const dismissedInputKeysRef = useRef<Set<string>>(new Set());
  const childBackHandlerRef = useRef<BackPressHandler | null>(null);
  const registerChildBackHandler = useCallback((fn: BackPressHandler | null) => {
    childBackHandlerRef.current = fn;
  }, []);
  const requestGuard = useLatestRequestGuard(
    `${selectedSessionUri ?? ""}\0${newChatOpen ? "1" : "0"}`,
  );
  const selectedSessionUriRef = useRef(selectedSessionUri);

  const fetchSessions = useRpc(listSessionsRpc);
  const fetchSessionsRef = useRef(fetchSessions);
  const resolvedMobileDensity = useMobileDensityPreference(mobileDensity);
  const resolvedLandscapeKeyboardMode =
    useLandscapeKeyboardModePreference(landscapeKeyboardMode);

  useLayoutEffect(() => {
    selectedSessionUriRef.current = selectedSessionUri;
    fetchSessionsRef.current = fetchSessions;
  }, [selectedSessionUri, fetchSessions]);

  // On mount (when returning to a previously opened chat) and on AppState foreground
  // resume, check whether another VS Code session currently needs user input so the
  // user gets a 1-tap jump banner even when Paseo 0.17.4 push-tap cannot deep-link
  // straight into that chat. Tracks a bounded set of dismissed prompt keys so
  // dismissing one session never hides other waiting sessions, stale banners clear
  // once handled elsewhere, and dismissed sessions never re-pop while unchanged.
  const checkForegroundNeedsInput = useCallback(async () => {
    const activeUri = selectedSessionUriRef.current;
    const token = requestGuard.begin("foregroundNeedsInput", { activeUri });
    const res = await fetchSessionsRef.current({ active: true }).catch(() => null);
    if (!requestGuard.isLatest(token)) return;
    if (!res || !res.connected || !Array.isArray(res.sessions)) return;
    const currentUri = selectedSessionUriRef.current;
    if (currentUri !== token.snapshot.activeUri) return;

    // Prune dismissed keys for sessions that are no longer waiting for input
    // across the active session list so old keys do not accumulate or stick.
    const liveInputKeys = new Set<string>();
    for (const s of res.sessions) {
      if (s.statusKey === "input") {
        liveInputKeys.add(buildNeedsInputPromptKey(s));
      }
    }
    for (const dismissedKey of Array.from(dismissedInputKeysRef.current)) {
      if (!liveInputKeys.has(dismissedKey)) {
        dismissedInputKeysRef.current.delete(dismissedKey);
      }
    }

    const candidates = res.sessions
      .filter((s) => s.statusKey === "input" && (!currentUri || s.resource !== currentUri))
      .sort((a, b) => (Date.parse(b.modifiedAt || "") || 0) - (Date.parse(a.modifiedAt || "") || 0));

    const nextPrompt =
      candidates.find((s) => !dismissedInputKeysRef.current.has(buildNeedsInputPromptKey(s))) ?? null;
    setForegroundInputPrompt(nextPrompt);
  }, [requestGuard]);

  const checkForegroundNeedsInputRef = useRef(checkForegroundNeedsInput);
  useLayoutEffect(() => {
    checkForegroundNeedsInputRef.current = checkForegroundNeedsInput;
  }, [checkForegroundNeedsInput]);
  const foregroundInitialCheckScopeRef = useRef<string | null>(null);
  useEffect(() => {
    const nextScope = `${selectedSessionUri ?? ""}\0${newChatOpen ? "1" : "0"}`;
    if (foregroundInitialCheckScopeRef.current === nextScope) return;
    foregroundInitialCheckScopeRef.current = nextScope;
    void checkForegroundNeedsInputRef.current();
  }, [selectedSessionUri, newChatOpen]);

  useEffect(() => {
    const timer = setInterval(() => {
      void checkForegroundNeedsInputRef.current();
    }, 5_000);
    (timer as { unref?: () => void })?.unref?.();
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (typeof AppState?.addEventListener !== "function") return;
    let prev = AppState.currentState ?? "active";
    const sub = AppState.addEventListener("change", (next) => {
      if (!requestGuard.isMounted()) return;
      const resumed = (prev === "background" || prev === "inactive") && next === "active";
      prev = next;
      if (resumed) {
        // Keep dismissedInputKeysRef intact so pulling down Notification Center /
        // Control Center or copying text does NOT re-pop unchanged dismissed prompts.
        void checkForegroundNeedsInputRef.current();
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, [requestGuard]);

  // Sync in-plugin navigation mirror on every state change
  useEffect(() => {
    persistedNavState = {
      selectedSessionUri,
      selectedTitle,
      newChatOpen,
      listQuery,
      listFilter,
      onlyWorkspaceFolder,
      splitListCollapsed,
    };
  }, [
    selectedSessionUri,
    selectedTitle,
    newChatOpen,
    listQuery,
    listFilter,
    onlyWorkspaceFolder,
    splitListCollapsed,
  ]);

  // Intercept Android hardware back / system back gesture for in-plugin navigation.
  // Give the active child screen (NewChatComposer / ChatDetail) first priority so open
  // popovers, pickers, drawers, or confirm banners dismiss before popping the route.
  useEffect(() => {
    if (typeof BackHandler?.addEventListener !== "function") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (childBackHandlerRef.current?.()) {
        return true;
      }
      if (newChatOpen) {
        setNewChatOpen(false);
        return true;
      }
      if (usageOpen) {
        setUsageOpen(false);
        return true;
      }
      if (compact && selectedSessionUri) {
        setSelectedSessionUri(null);
        return true;
      }
      return false;
    });
    return () => {
      sub?.remove?.();
    };
  }, [newChatOpen, usageOpen, compact, selectedSessionUri]);

  const fetchDraft = useRpc(getComposeDraftRpc);
  const initialDraftQuery = useQuery({
    queryKey: ["vsc-compose-draft"],
    queryFn: () => fetchDraft({}).catch(() => ({ draft: null })),
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  // Hydrate initial compose draft presence at most once on cold mount when memory is empty.
  // Once NewChatComposer opens (or initial query settles), never re-seed from stale React
  // Query cache when closing the composer after submit or discard.
  const initialDraftHydratedRef = useRef(false);
  useEffect(() => {
    if (newChatOpen) {
      initialDraftHydratedRef.current = true;
      return;
    }
    if (initialDraftHydratedRef.current || initialDraftQuery.data === undefined) return;
    initialDraftHydratedRef.current = true;
    const diskDraft = initialDraftQuery.data?.draft ?? null;
    if (diskDraft) {
      const dataWithMeta = initialDraftQuery.data as {
        currentRevision?: number | null;
        currentUpdatedAt?: string | null;
      };
      recordComposeServerAckVersion({
        revision:
          dataWithMeta.currentRevision !== undefined
            ? dataWithMeta.currentRevision
            : (diskDraft.revision ?? null),
        updatedAt:
          dataWithMeta.currentUpdatedAt !== undefined
            ? dataWithMeta.currentUpdatedAt
            : (diskDraft.updatedAt ?? null),
      });
    }
    if (!hasMemoryComposeDraft() && isComposeDraftNonEmpty(diskDraft)) {
      syncMemoryComposeDraft(diskDraft);
      setHasComposeDraft(true);
    }
  }, [initialDraftQuery.data, newChatOpen]);

  const prevInitialSessionRef = useRef(safeInitialSessionUri);
  const prevInitialNavKeyRef = useRef(effectiveNavKey);
  const prevForceListRef = useRef(shouldForceList);
  useEffect(() => {
    const sessionChanged = prevInitialSessionRef.current !== safeInitialSessionUri;
    const navKeyChanged =
      Boolean(effectiveNavKey) && prevInitialNavKeyRef.current !== effectiveNavKey;
    const forceListBecameTrue = shouldForceList && !prevForceListRef.current;

    prevInitialSessionRef.current = safeInitialSessionUri;
    prevInitialNavKeyRef.current = effectiveNavKey;
    prevForceListRef.current = shouldForceList;

    if (shouldForceList) {
      if (forceListBecameTrue || navKeyChanged || sessionChanged) {
        persistedNavState = {
          ...persistedNavState,
          selectedSessionUri: null,
          selectedTitle: undefined,
          newChatOpen: false,
        };
        setSelectedSessionUri(null);
        setSelectedTitle(undefined);
        setNewChatOpen(false);
        setUsageOpen(false);
        setForegroundInputPrompt(null);
      }
      return;
    }

    if (safeInitialSessionUri && (sessionChanged || navKeyChanged)) {
      if (sessionChanged || selectedSessionUriRef.current !== safeInitialSessionUri) {
        setSelectedTitle(undefined);
      }
      setSelectedSessionUri(safeInitialSessionUri);
      if (!openComposeOnMount) {
        setNewChatOpen(false);
      }
      setUsageOpen(false);
      setForegroundInputPrompt((prev) => (prev?.resource === safeInitialSessionUri ? null : prev));
    }
  }, [safeInitialSessionUri, shouldForceList, effectiveNavKey, openComposeOnMount]);

  useEffect(() => {
    if (initialListFilter) {
      setListFilter(initialListFilter);
      setListQuery("");
      setOnlyWorkspaceFolder(false);
    }
  }, [initialListFilter, effectiveNavKey]);

  useEffect(() => {
    if (openComposeOnMount && !shouldForceList) {
      setNewChatOpen(true);
    }
  }, [openComposeOnMount, shouldForceList]);

  const handleSelectSession = useCallback((session: SessionSummary) => {
    setSelectedSessionUri(session.resource);
    setSelectedTitle(session.title);
  }, []);

  const handleRefreshList = useCallback(() => {
    setListRefreshNonce((n) => n + 1);
  }, []);

  // Avoid tearing down the live sessionsWatchSub in wide split-screen mode on every turn action;
  // root/* push notifications already update ChatList without restarting the AHP socket.
  const handleDetailListSync = useCallback(() => {
    if (compact) {
      setListRefreshNonce((n) => n + 1);
    }
  }, [compact]);

  const handleCreated = useCallback((created: CreatedChatInfo) => {
    setSelectedSessionUri(created.resource);
    setSelectedTitle(created.title);
    setListRefreshNonce((n) => n + 1);
  }, []);

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      },
      splitRow: {
        flex: 1,
        minHeight: 0,
        flexDirection: "row" as const,
      },
      listPane: {
        width: splitListWidth,
        borderRightWidth: 1,
        borderRightColor: theme.colors.border,
        minHeight: 0,
        overflow: "hidden" as const,
      },
      compactListPane: {
        width: "100%" as const,
        flex: 1,
      },
      detailPane: {
        flex: 1,
        minWidth: 0,
        minHeight: 0,
      },
      hiddenPane: {
        display: "none" as const,
      },
      emptyDetail: {
        flex: 1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        padding: 32,
        gap: 12,
      },
      emptyTitle: {
        color: theme.colors.foreground,
        fontSize: 17,
        fontWeight: "600" as const,
        textAlign: "center" as const,
      },
      emptyBody: {
        color: theme.colors.foregroundMuted,
        fontSize: 14,
        lineHeight: 20,
        textAlign: "center" as const,
        maxWidth: 340,
      },
      newBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 18,
        borderRadius: 10,
        backgroundColor: theme.colors.accent,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 8,
      },
      newBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      fgInputBanner: {
        paddingHorizontal: compact ? 12 : 16,
        paddingVertical: 10,
        borderBottomWidth: 1.5,
        borderBottomColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      fgInputBannerCompact: {
        minHeight: MIN_TOUCH_TARGET + 12,
        paddingHorizontal: 10,
        paddingVertical: 6,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      fgInputHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      fgInputTitle: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "700" as const,
      },
      fgInputActions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      fgInputActionsCompact: {
        flexWrap: "nowrap" as const,
        flexShrink: 0,
        gap: 6,
      },
      fgInputSwitchBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 10,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      fgInputDismissBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      fgInputDismissText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      fgInputCompactActionText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
    }),
    [
      theme,
      compact,
      splitListWidth,
    ],
  );

  return (
    <View
      style={styles.root}
      onLayout={handleShellLayout}
      testID={compact ? "vsc-shell-compact" : "vsc-shell-wide"}
    >
      {foregroundInputPromptVisible && foregroundInputPrompt ? (
        <View
          style={[
            styles.fgInputBanner,
            compactForegroundInputPrompt ? styles.fgInputBannerCompact : null,
          ]}
          testID="vsc-shell-needs-input-prompt"
          accessibilityLabel={
            compactForegroundInputPrompt
              ? `${foregroundInputPrompt.title} 需要回答或确认`
              : undefined
          }
          accessibilityRole="alert"
        >
          <View
            style={[
              styles.fgInputHeader,
              compactForegroundInputPrompt ? { minWidth: 0 } : null,
            ]}
          >
            <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
            <Text
              style={styles.fgInputTitle}
              numberOfLines={compactForegroundInputPrompt ? 1 : 2}
            >
              {compactForegroundInputPrompt
                ? `待处理 · ${foregroundInputPrompt.title}`
                : `有对话等待你的回答或工具确认：${foregroundInputPrompt.title}（${shortIdFromUri(foregroundInputPrompt.resource)}），是否切换过去？`}
            </Text>
          </View>
          <View
            style={[
              styles.fgInputActions,
              compactForegroundInputPrompt ? styles.fgInputActionsCompact : null,
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`立即切换处理 ${foregroundInputPrompt.title}`}
              testID="vsc-shell-switch-needs-input"
              style={styles.fgInputSwitchBtn}
              onPress={() => {
                const target = foregroundInputPrompt;
                setForegroundInputPrompt(null);
                setNewChatOpen(false);
                setUsageOpen(false);
                setSelectedSessionUri(target.resource);
                setSelectedTitle(target.title);
              }}
            >
              <Text style={[
                compactForegroundInputPrompt
                  ? styles.fgInputCompactActionText
                  : styles.newBtnText,
                compactForegroundInputPrompt
                  ? { color: theme.colors.accentForeground }
                  : null,
              ]}>
                {compactForegroundInputPrompt ? "切换" : "立即切换处理"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              testID="vsc-shell-dismiss-needs-input"
              style={styles.fgInputDismissBtn}
              onPress={() => {
                recordDismissedInputKey(
                  dismissedInputKeysRef.current,
                  buildNeedsInputPromptKey(foregroundInputPrompt),
                );
                setForegroundInputPrompt(null);
              }}
            >
              <Text
                style={
                  compactForegroundInputPrompt
                    ? styles.fgInputCompactActionText
                    : styles.fgInputDismissText
                }
              >
                稍后
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      {newChatOpen ? (
        <NewChatComposer
          open={newChatOpen}
          onOpenChange={setNewChatOpen}
          theme={theme}
          compact={compact}
          mobileDensity={resolvedMobileDensity}
          bottomInset={bottomInset}
          preferredFolder={effectiveWorkspaceDirectory}
          onCreated={handleCreated}
          onDraftPresenceChange={setHasComposeDraft}
          onRegisterBackHandler={registerChildBackHandler}
        />
      ) : usageOpen ? (
        <UsageDashboardView
          theme={theme}
          compact={compact}
          mobileDensity={resolvedMobileDensity}
          bottomInset={bottomInset}
          onBack={() => setUsageOpen(false)}
          onRegisterBackHandler={registerChildBackHandler}
        />
      ) : (
        <View style={styles.splitRow} testID="vsc-chat-master-detail">
          {(compact ? !selectedSessionUri : !selectedSessionUri || !effectiveSplitListCollapsed) ? (
          <View
            key="chat-list-pane"
            style={[
              styles.listPane,
              compact ? styles.compactListPane : null,
            ]}
            testID="vsc-chat-list-pane"
          >
            <ChatList
              key={`chat-list-${host?.id ?? "default"}`}
              theme={theme}
              compact={compact}
              mobileDensity={resolvedMobileDensity}
              splitPane={
                !compact &&
                Boolean(selectedSessionUri) &&
                (platform !== "web" || usableShellWidth <= 920)
              }
              selectedSessionUri={selectedSessionUri}
              workspaceDirectory={effectiveWorkspaceDirectory}
              refreshNonce={listRefreshNonce}
              connectionScopeKey={host?.id}
              hasDraft={hasComposeDraft}
              query={listQuery}
              onQueryChange={setListQuery}
              filter={listFilter}
              onFilterChange={setListFilter}
              onlyWorkspaceFolder={onlyWorkspaceFolder}
              onOnlyWorkspaceFolderChange={setOnlyWorkspaceFolder}
              onRequestRefresh={handleRefreshList}
              onSelectSession={handleSelectSession}
              onOpenNewChat={() => setNewChatOpen(true)}
              onOpenSettings={effectiveOpenSettings}
              onOpenUsage={() => setUsageOpen(true)}
            />
          </View>
          ) : null}
          <View
            key="chat-detail-pane"
            style={[
              styles.detailPane,
              compact && !selectedSessionUri ? styles.hiddenPane : null,
            ]}
            testID="vsc-chat-detail-pane"
          >
            {selectedSessionUri ? (
              <ChatDetail
                key={`chat-detail-${host?.id ?? "default"}`}
                theme={theme}
                compact={compact}
                mobileDensity={resolvedMobileDensity}
                landscapeKeyboardMode={resolvedLandscapeKeyboardMode}
                availableWidth={detailAvailableWidth}
                bottomInset={bottomInset}
                host={host}
                navigation={navigation}
                sessionUri={selectedSessionUri}
                initialTitle={selectedTitle}
                onBack={compact ? () => setSelectedSessionUri(null) : undefined}
                listPaneCollapsed={
                  compact ? null : effectiveSplitListCollapsed
                }
                listPaneToggleDisabled={forcedSplitListCollapse}
                onToggleListPane={
                  compact
                    ? undefined
                    : () => setSplitListCollapsed((value) => !value)
                }
                onListRefreshNeeded={handleDetailListSync}
                attentionPromptActive={foregroundInputPromptVisible}
                onInputInteractionActiveChange={setDetailInputActive}
                onRegisterBackHandler={registerChildBackHandler}
              />
            ) : (
              <View style={styles.emptyDetail} testID="vsc-detail-placeholder">
                <Icon name="MessageSquareCode" size={34} color={theme.colors.foregroundMuted} />
                <Text style={styles.emptyTitle}>{t("detail.emptyTitle")}</Text>
                <Text style={styles.emptyBody}>
                  {t("detail.emptyBody")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  style={styles.newBtn}
                  onPress={() => setNewChatOpen(true)}
                >
                  <Icon name="Plus" size={18} color={theme.colors.accentForeground} />
                  <Text style={styles.newBtnText}>
                    {hasComposeDraft
                      ? t("detail.emptyContinueDraft")
                      : t("detail.emptyStartNew")}
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
        </View>
      )}
    </View>
  );
}

export function VscodeChatsScreen({ theme, host, layout, navigation, params }: PluginScreenProps) {
  const safeParams = params ?? {};
  const hasExplicitSession = typeof safeParams.session === "string";
  const validSession = hasExplicitSession ? sanitizeSessionUriParam(safeParams.session) : null;
  const notifKey = sanitizeNotificationIdParam(safeParams.notif);
  const allowedFilters = new Set<SessionFilterMode>([
    "all",
    "active",
    "unread",
    "starred",
    "input",
    "archived",
  ]);
  const requestedFilter = allowedFilters.has(safeParams.filter as SessionFilterMode)
    ? (safeParams.filter as SessionFilterMode)
    : null;
  const explicitListNavigation =
    safeParams.list === "1" ||
    requestedFilter !== null ||
    (hasExplicitSession && validSession === null) ||
    (Boolean(notifKey) && validSession === null);
  const navigationKey =
    notifKey ||
    (explicitListNavigation
      ? `list:${requestedFilter ?? (hasExplicitSession ? String(safeParams.session).slice(0, 64) : "1")}`
      : null);

  return (
    <VscodeChatsShell
      theme={theme}
      compact={layout.compact}
      platform={layout.platform}
      bottomInset={readHostBottomInset(layout)}
      host={host}
      navigation={navigation}
      initialSessionUri={validSession}
      initialNavigationKey={navigationKey}
      forceListNavigation={explicitListNavigation}
      initialListFilter={requestedFilter}
      openComposeOnMount={explicitListNavigation ? false : safeParams.compose === "1"}
    />
  );
}

export function VscodeChatsPanel({ theme, host, layout, navigation, workspaceId }: PluginWorkspacePanelProps) {
  const workspaceDir = useWorkspace(workspaceId, (workspace) => workspace.directory);
  return (
    <VscodeChatsShell
      theme={theme}
      compact={layout.compact}
      platform={layout.platform}
      bottomInset={readHostBottomInset(layout)}
      host={host}
      navigation={navigation}
      workspaceDirectory={workspaceDir}
    />
  );
}
