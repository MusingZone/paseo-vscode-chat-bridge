import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginScreenProps,
  type PluginWorkspacePanelProps,
  useRpc,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getUsageDashboardRpc,
  type LocalModelUsageRow,
  type LocalWorkspaceUsageRow,
  type UsageDashboardSnapshot,
  type UsagePeriodFilter,
  type UsageQuotaWindow,
  type UsageSourceCard,
  type UsageSourceCategory,
  type UsageSourceStatus,
} from "../shared/contracts";
import { formatTimestamp } from "../shared/formatters";
import type { BackPressHandler } from "./dismiss-layer";
import { useBridgeTranslation } from "./i18n";
import { MIN_TOUCH_TARGET, MONO_FONT } from "./styles";

export type UsageSourceStatusFilter = "all" | "available" | "attention";
export type LocalBreakdownTab = "models" | "workspaces";

const PERIOD_OPTIONS: ReadonlyArray<{ id: UsagePeriodFilter; label: string }> = [
  { id: "today", label: "今日" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "all", label: "全部" },
];

export function formatUsageMetricNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (Math.abs(value) >= 10_000 && Number.isInteger(value)) {
    return value.toLocaleString("en-US");
  }
  if (Number.isInteger(value)) {
    return String(value);
  }
  return value.toFixed(2).replace(/\.?0+$/, "");
}

export function resolveSourceStatusColor(status: UsageSourceStatus, theme: PluginTheme): string {
  switch (status) {
    case "available":
      return theme.colors.statusSuccess;
    case "loading":
      return theme.colors.accent;
    case "stale":
    case "expired_auth":
    case "sso_required":
      return theme.colors.statusWarning;
    case "permission_denied":
    case "error":
      return theme.colors.statusDanger;
    case "empty":
    case "offline":
    case "unavailable":
    default:
      return theme.colors.foregroundMuted;
  }
}

function resolveWindowToneColor(
  tone: UsageQuotaWindow["tone"],
  theme: PluginTheme,
): string {
  switch (tone) {
    case "danger":
      return theme.colors.statusDanger;
    case "warning":
      return theme.colors.statusWarning;
    case "ok":
      return theme.colors.statusSuccess;
    case "default":
    default:
      return theme.colors.accent;
  }
}

function categoryBadgeLabel(category: UsageSourceCategory): string {
  switch (category) {
    case "allowance":
      return "配额窗口";
    case "gateway_budget":
      return "API 预算";
    case "enterprise_portal":
      return "企业门户";
    case "local_telemetry":
    default:
      return "本地观测";
  }
}

export function formatQuotaWindowMetricsText(win: UsageQuotaWindow): string {
  const unitSuffix = win.unit ? ` ${win.unit}` : "";
  const parts: string[] = [];
  if (win.used !== null && win.limit !== null) {
    parts.push(`已用 ${formatUsageMetricNumber(win.used)} / ${formatUsageMetricNumber(win.limit)}${unitSuffix}`);
  } else if (win.used !== null) {
    parts.push(`已用 ${formatUsageMetricNumber(win.used)}${unitSuffix}`);
  } else if (win.limit !== null) {
    parts.push(`总额 ${formatUsageMetricNumber(win.limit)}${unitSuffix}`);
  }
  if (win.remaining !== null) {
    parts.push(`剩余 ${formatUsageMetricNumber(win.remaining)}${unitSuffix}`);
  }
  if (win.percentUsed !== null && win.percentRemaining !== null) {
    parts.push(`已用 ${formatUsageMetricNumber(win.percentUsed)}% · 剩余 ${formatUsageMetricNumber(win.percentRemaining)}%`);
  } else if (win.percentUsed !== null) {
    parts.push(`已用 ${formatUsageMetricNumber(win.percentUsed)}%`);
  } else if (win.percentRemaining !== null) {
    parts.push(`剩余 ${formatUsageMetricNumber(win.percentRemaining)}%`);
  }
  return parts.join("  ·  ");
}

function isAttentionStatus(status: UsageSourceStatus): boolean {
  return status !== "available" && status !== "loading";
}

export interface UsageDashboardViewProps {
  theme: PluginTheme;
  compact: boolean;
  bottomInset?: number | null;
  workspaceDirectory?: string | null;
  onBack?: () => void;
  onRegisterBackHandler?: (fn: BackPressHandler | null) => void;
}

export function UsageDashboardView({
  theme,
  compact,
  bottomInset = null,
  workspaceDirectory = null,
  onBack,
  onRegisterBackHandler,
}: UsageDashboardViewProps) {
  const { t } = useBridgeTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchDashboard = useRpc(getUsageDashboardRpc);

  const [period, setPeriod] = useState<UsagePeriodFilter>("30d");
  const [statusFilter, setStatusFilter] = useState<UsageSourceStatusFilter>("all");
  const [onlyCurrentWorkspace, setOnlyCurrentWorkspace] = useState<boolean>(false);
  const [breakdownTab, setBreakdownTab] = useState<LocalBreakdownTab>("models");
  const [selectionEpoch, setSelectionEpoch] = useState<number>(0);
  const [manualRefreshingState, setManualRefreshingState] = useState<{
    selectionKey: string;
    selectionEpoch: number;
    requestEpoch: number;
  } | null>(null);
  const [continuingSelectionState, setContinuingSelectionState] = useState<{
    selectionKey: string;
    selectionEpoch: number;
    requestEpoch: number;
  } | null>(null);
  const [refreshErrorState, setRefreshErrorState] = useState<{
    selectionKey: string;
    message: string;
  } | null>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [expandedLimitsById, setExpandedLimitsById] = useState<Record<string, boolean>>({});
  const progressivePassCountRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const activeSelectionKeyRef = useRef<string>("");
  const requestEpochRef = useRef<number>(0);
  const activeContinuationIdRef = useRef<number>(0);
  const activeManualRefreshIdRef = useRef<number>(0);

  const handleRootLayout = useCallback(
    (ev: { nativeEvent?: { layout?: { width?: number } } }) => {
      const w = ev?.nativeEvent?.layout?.width;
      if (typeof w === "number" && Number.isFinite(w) && w > 0) {
        setContainerWidth((prev) => (prev !== null && Math.abs(prev - w) < 1 ? prev : w));
      }
    },
    [],
  );

  const normalizedWorkspaceDir = workspaceDirectory?.trim() || null;
  const effectiveWorkspacePath =
    onlyCurrentWorkspace && normalizedWorkspaceDir ? normalizedWorkspaceDir : null;
  const selectionKey = `${period}::${effectiveWorkspacePath ?? "__all__"}`;
  const manualRefreshing =
    manualRefreshingState !== null &&
    manualRefreshingState.selectionKey === selectionKey &&
    manualRefreshingState.selectionEpoch === selectionEpoch;
  const progressiveContinuing =
    continuingSelectionState !== null &&
    continuingSelectionState.selectionKey === selectionKey &&
    continuingSelectionState.selectionEpoch === selectionEpoch;
  const refreshError =
    refreshErrorState?.selectionKey === selectionKey ? refreshErrorState.message : null;

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
      activeContinuationIdRef.current += 1;
      activeManualRefreshIdRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    if (activeSelectionKeyRef.current !== selectionKey) {
      const hadPriorSelection = activeSelectionKeyRef.current !== "";
      activeSelectionKeyRef.current = selectionKey;
      requestEpochRef.current += 1;
      activeContinuationIdRef.current += 1;
      activeManualRefreshIdRef.current += 1;
      progressivePassCountRef.current = 0;
      if (hadPriorSelection) {
        setSelectionEpoch((prev) => prev + 1);
        setContinuingSelectionState(null);
        setManualRefreshingState(null);
      }
    }
  }, [selectionKey]);

  const handleSelectPeriod = useCallback(
    (nextPeriod: UsagePeriodFilter) => {
      if (nextPeriod === period) return;
      const nextKey = `${nextPeriod}::${effectiveWorkspacePath ?? "__all__"}`;
      activeSelectionKeyRef.current = nextKey;
      requestEpochRef.current += 1;
      activeContinuationIdRef.current += 1;
      activeManualRefreshIdRef.current += 1;
      progressivePassCountRef.current = 0;
      setSelectionEpoch((prev) => prev + 1);
      setContinuingSelectionState(null);
      setManualRefreshingState(null);
      setPeriod(nextPeriod);
    },
    [effectiveWorkspacePath, period],
  );

  const handleToggleWorkspaceScope = useCallback(() => {
    const nextOnly = !onlyCurrentWorkspace;
    const nextWs = nextOnly && normalizedWorkspaceDir ? normalizedWorkspaceDir : null;
    const nextKey = `${period}::${nextWs ?? "__all__"}`;
    if (nextKey === selectionKey) {
      setOnlyCurrentWorkspace(nextOnly);
      return;
    }
    activeSelectionKeyRef.current = nextKey;
    requestEpochRef.current += 1;
    activeContinuationIdRef.current += 1;
    activeManualRefreshIdRef.current += 1;
    progressivePassCountRef.current = 0;
    setSelectionEpoch((prev) => prev + 1);
    setContinuingSelectionState(null);
    setManualRefreshingState(null);
    setOnlyCurrentWorkspace(nextOnly);
  }, [normalizedWorkspaceDir, onlyCurrentWorkspace, period, selectionKey]);

  useEffect(() => {
    if (!onRegisterBackHandler) return;
    if (!onBack) {
      onRegisterBackHandler(null);
      return;
    }
    const handleBack: BackPressHandler = () => {
      onBack();
      return true;
    };
    onRegisterBackHandler(handleBack);
    return () => {
      onRegisterBackHandler(null);
    };
  }, [onBack, onRegisterBackHandler]);

  const queryKey = useMemo(
    () => ["vsc-usage-dashboard", period, effectiveWorkspacePath ?? "__all__"] as const,
    [period, effectiveWorkspacePath],
  );

  const dashboardQuery = useQuery({
    queryKey,
    queryFn: () =>
      fetchDashboard({
        period,
        workspacePath: effectiveWorkspacePath,
        forceRefresh: false,
      }),
    staleTime: 20_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: false,
  });

  useEffect(() => {
    if (dashboardQuery.dataUpdatedAt > 0 && !dashboardQuery.isError) {
      setRefreshErrorState((prev) => (prev?.selectionKey === selectionKey ? null : prev));
    }
  }, [dashboardQuery.dataUpdatedAt, dashboardQuery.isError, selectionKey]);

  const handleContinueProgressiveScan = useCallback(async () => {
    if (manualRefreshing || progressiveContinuing) return;
    const reqSelectionKey = selectionKey;
    const reqSelectionEpoch = selectionEpoch;
    if (activeSelectionKeyRef.current !== "" && activeSelectionKeyRef.current !== reqSelectionKey) {
      return;
    }
    const reqPeriod = period;
    const reqWorkspacePath = effectiveWorkspacePath;
    const reqQueryKey = queryKey;
    const reqEpoch = requestEpochRef.current;
    const contId = activeContinuationIdRef.current + 1;
    activeContinuationIdRef.current = contId;
    setContinuingSelectionState({
      selectionKey: reqSelectionKey,
      selectionEpoch: reqSelectionEpoch,
      requestEpoch: reqEpoch,
    });
    try {
      const next = await fetchDashboard({
        period: reqPeriod,
        workspacePath: reqWorkspacePath,
        forceRefresh: false,
      });
      if (
        !mountedRef.current ||
        activeSelectionKeyRef.current !== reqSelectionKey ||
        requestEpochRef.current !== reqEpoch
      ) {
        return;
      }
      if (next.period !== reqPeriod) {
        return;
      }
      setRefreshErrorState((prev) => (prev?.selectionKey === reqSelectionKey ? null : prev));
      queryClient.setQueryData(reqQueryKey, next);
    } catch (err) {
      if (
        !mountedRef.current ||
        activeSelectionKeyRef.current !== reqSelectionKey ||
        requestEpochRef.current !== reqEpoch
      ) {
        return;
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      setRefreshErrorState({
        selectionKey: reqSelectionKey,
        message: rawMsg.trim() || "增量补齐失败，请点击继续重试",
      });
    } finally {
      if (mountedRef.current && activeContinuationIdRef.current === contId) {
        setContinuingSelectionState((cur) => (cur?.requestEpoch === reqEpoch ? null : cur));
      }
    }
  }, [
    effectiveWorkspacePath,
    fetchDashboard,
    manualRefreshing,
    period,
    progressiveContinuing,
    queryClient,
    queryKey,
    selectionEpoch,
    selectionKey,
  ]);

  useEffect(() => {
    const tel = dashboardQuery.data?.localTelemetry;
    const isTelemetryPartial = tel?.completeness === "partial" && (tel.deferredSessions ?? 0) > 0;
    const isSourcesPartial = dashboardQuery.data?.sourcesCompleteness === "partial";
    if (!isTelemetryPartial && !isSourcesPartial) {
      progressivePassCountRef.current = 0;
      return;
    }
    if (
      dashboardQuery.isFetching ||
      manualRefreshing ||
      progressiveContinuing ||
      refreshError !== null ||
      progressivePassCountRef.current >= 8
    ) {
      return;
    }
    let cancelled = false;
    const scheduledSelectionKey = selectionKey;
    const scheduledEpoch = requestEpochRef.current;
    const timer = setTimeout(() => {
      if (
        cancelled ||
        !mountedRef.current ||
        activeSelectionKeyRef.current !== scheduledSelectionKey ||
        requestEpochRef.current !== scheduledEpoch
      ) {
        return;
      }
      progressivePassCountRef.current += 1;
      void handleContinueProgressiveScan();
    }, 80);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    dashboardQuery.data,
    dashboardQuery.isFetching,
    handleContinueProgressiveScan,
    manualRefreshing,
    progressiveContinuing,
    refreshError,
    selectionEpoch,
    selectionKey,
  ]);

  const handleManualRefresh = useCallback(async () => {
    if (manualRefreshing) return;
    const reqSelectionKey = selectionKey;
    const reqSelectionEpoch = selectionEpoch;
    if (activeSelectionKeyRef.current !== "" && activeSelectionKeyRef.current !== reqSelectionKey) {
      return;
    }
    const reqPeriod = period;
    const reqWorkspacePath = effectiveWorkspacePath;
    const reqQueryKey = queryKey;
    const reqEpoch = requestEpochRef.current + 1;
    requestEpochRef.current = reqEpoch;
    activeContinuationIdRef.current += 1;
    const manualId = activeManualRefreshIdRef.current + 1;
    activeManualRefreshIdRef.current = manualId;
    progressivePassCountRef.current = 0;
    setContinuingSelectionState(null);
    setManualRefreshingState({
      selectionKey: reqSelectionKey,
      selectionEpoch: reqSelectionEpoch,
      requestEpoch: reqEpoch,
    });
    try {
      const fresh = await fetchDashboard({
        period: reqPeriod,
        workspacePath: reqWorkspacePath,
        forceRefresh: true,
      });
      if (
        !mountedRef.current ||
        activeSelectionKeyRef.current !== reqSelectionKey ||
        requestEpochRef.current !== reqEpoch
      ) {
        return;
      }
      if (fresh.period !== reqPeriod) {
        return;
      }
      setRefreshErrorState((prev) => (prev?.selectionKey === reqSelectionKey ? null : prev));
      queryClient.setQueryData(reqQueryKey, fresh);
    } catch (err) {
      if (
        !mountedRef.current ||
        activeSelectionKeyRef.current !== reqSelectionKey ||
        requestEpochRef.current !== reqEpoch
      ) {
        return;
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const cleanMsg = rawMsg.trim() || "请稍后重试";
      setRefreshErrorState({
        selectionKey: reqSelectionKey,
        message: cleanMsg,
      });
      toast.error(`刷新用量看板失败：${cleanMsg}`);
    } finally {
      if (mountedRef.current && activeManualRefreshIdRef.current === manualId) {
        setManualRefreshingState((cur) => (cur?.requestEpoch === reqEpoch ? null : cur));
      }
    }
  }, [
    effectiveWorkspacePath,
    fetchDashboard,
    manualRefreshing,
    period,
    queryClient,
    queryKey,
    selectionEpoch,
    selectionKey,
    toast,
  ]);

  const toggleSourceLimitations = useCallback((card: UsageSourceCard) => {
    setExpandedLimitsById((prev) => {
      const defaultExpanded = card.status !== "available";
      const current = prev[card.id] !== undefined ? prev[card.id] : defaultExpanded;
      return {
        ...prev,
        [card.id]: !current,
      };
    });
  }, []);

  const snapshot: UsageDashboardSnapshot | null = dashboardQuery.data ?? null;
  const allSources = snapshot?.sources ?? [];
  const availableCount = useMemo(
    () => allSources.filter((s) => s.status === "available").length,
    [allSources],
  );
  const attentionCount = useMemo(
    () => allSources.filter((s) => isAttentionStatus(s.status)).length,
    [allSources],
  );
  const filteredSources = useMemo(() => {
    if (statusFilter === "available") {
      return allSources.filter((s) => s.status === "available");
    }
    if (statusFilter === "attention") {
      return allSources.filter((s) => isAttentionStatus(s.status));
    }
    return allSources;
  }, [allSources, statusFilter]);

  const effectiveCompact = compact || (containerWidth !== null && containerWidth < 540);
  const useTwoColumnCards =
    !effectiveCompact &&
    containerWidth !== null &&
    containerWidth >= 740 &&
    filteredSources.length > 1;
  const kpiMinWidth =
    containerWidth !== null && containerWidth < 340
      ? 0
      : effectiveCompact
        ? 130
        : 160;
  const activeRefreshError =
    refreshError ??
    (dashboardQuery.isError && snapshot
      ? dashboardQuery.error instanceof Error
        ? dashboardQuery.error.message
        : String(dashboardQuery.error)
      : null);
  const bottomPad = Math.max(24, (bottomInset ?? 0) + 16);

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        backgroundColor: theme.colors.surface0,
      },
      header: {
        paddingHorizontal: effectiveCompact ? 14 : 20,
        paddingVertical: effectiveCompact ? 10 : 14,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 10,
      },
      headerLeft: {
        flex: 1,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      backBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
      },
      headerTitles: {
        flex: 1,
        minWidth: 0,
        gap: 2,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: effectiveCompact ? 17 : 19,
        fontWeight: "700" as const,
      },
      freshnessText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      refreshBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: effectiveCompact ? 12 : 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      btnText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      scrollContent: {
        paddingHorizontal: effectiveCompact ? 12 : 20,
        paddingTop: effectiveCompact ? 12 : 16,
        paddingBottom: bottomPad,
        gap: effectiveCompact ? 14 : 18,
      },
      filterCard: {
        padding: effectiveCompact ? 10 : 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      },
      filterGroupRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      filterGroupLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "600" as const,
        marginRight: 2,
      },
      chip: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      chipActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      chipText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      chipTextActive: {
        color: theme.colors.accent,
        fontSize: 13,
        fontWeight: "700" as const,
      },
      sectionHeaderRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      sectionTitle: {
        color: theme.colors.foreground,
        fontSize: effectiveCompact ? 15 : 16,
        fontWeight: "700" as const,
      },
      sectionHint: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
      cardsGrid: {
        flexDirection: useTwoColumnCards ? ("row" as const) : ("column" as const),
        flexWrap: useTwoColumnCards ? ("wrap" as const) : ("nowrap" as const),
        minWidth: 0,
        gap: 12,
      },
      sourceCard: {
        flexGrow: 1,
        flexBasis: useTwoColumnCards ? ("48%" as unknown as number) : undefined,
        minWidth: useTwoColumnCards ? 320 : 0,
        maxWidth: "100%" as const,
        padding: effectiveCompact ? 12 : 16,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      },
      sourceHeaderRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        justifyContent: "space-between" as const,
        gap: 10,
      },
      sourceTitleCol: {
        flex: 1,
        minWidth: 0,
        gap: 3,
      },
      sourceTitleRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      sourceTitle: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "700" as const,
      },
      categoryPill: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      categoryPillText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      sourceSubtitle: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      statusPill: {
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
      },
      statusDot: {
        width: 7,
        height: 7,
        borderRadius: 4,
      },
      statusPillText: {
        fontSize: 12,
        fontWeight: "700" as const,
      },
      windowBox: {
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 7,
      },
      windowTopRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 6,
      },
      windowLabelRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      windowLabel: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      periodBadge: {
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 5,
        backgroundColor: theme.colors.surface2,
      },
      periodBadgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      resetText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      progressTrack: {
        height: 8,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden" as const,
      },
      metricsText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontFamily: MONO_FONT,
        lineHeight: 19,
      },
      windowNote: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      factsGrid: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      factChip: {
        paddingHorizontal: 9,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 2,
      },
      factLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      factValue: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      messageBox: {
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 5,
      },
      messageText: {
        color: theme.colors.foreground,
        fontSize: 12,
        lineHeight: 18,
      },
      actionHintText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
      provenanceRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 6,
      },
      provenanceText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 16,
      },
      limitsToggleBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      limitsBox: {
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.surface0,
        gap: 4,
      },
      limitLine: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      telemetryCard: {
        padding: effectiveCompact ? 12 : 16,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        minWidth: 0,
        maxWidth: "100%" as const,
        gap: 12,
      },
      kpiRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        minWidth: 0,
        gap: 10,
      },
      kpiTile: {
        flexGrow: 1,
        minWidth: kpiMinWidth,
        maxWidth: "100%" as const,
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 3,
      },
      kpiLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      kpiValue: {
        color: theme.colors.foreground,
        fontSize: 17,
        fontWeight: "700" as const,
        fontFamily: MONO_FONT,
      },
      kpiSub: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      breakdownTabsRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      breakdownRow: {
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 6,
      },
      breakdownTop: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 6,
      },
      breakdownName: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "700" as const,
      },
      breakdownMeta: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontFamily: MONO_FONT,
      },
      stateBox: {
        padding: 20,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 10,
      },
      refreshErrorBanner: {
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      refreshErrorHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      refreshErrorTitle: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "700" as const,
      },
      refreshErrorActions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
      },
    }),
    [theme, effectiveCompact, bottomPad, useTwoColumnCards, kpiMinWidth],
  );

  const renderModelRow = (row: LocalModelUsageRow, maxTurns: number, idx: number) => {
    const pct = maxTurns > 0 ? Math.min(100, Math.max(4, Math.round((row.turnCount / maxTurns) * 100))) : 0;
    const extraMetrics: string[] = [];
    if (row.credits !== null) {
      extraMetrics.push(`${formatUsageMetricNumber(row.credits)} credits`);
    }
    if (row.inputTokens !== null || row.outputTokens !== null) {
      const inStr = row.inputTokens !== null ? formatUsageMetricNumber(row.inputTokens) : "—";
      const outStr = row.outputTokens !== null ? formatUsageMetricNumber(row.outputTokens) : "—";
      extraMetrics.push(`输入 ${inStr} / 输出 ${outStr} tokens`);
    }
    if (row.cacheReadTokens !== null && row.cacheReadTokens > 0) {
      extraMetrics.push(`缓存命中 ${formatUsageMetricNumber(row.cacheReadTokens)}`);
    }

    return (
      <View
        key={`${row.provider}:${row.model}:${idx}`}
        style={styles.breakdownRow}
        testID={`vsc-usage-model-row-${idx}`}
      >
        <View style={styles.breakdownTop}>
          <Text style={styles.breakdownName}>
            {row.model} ({row.provider})
          </Text>
          <Text style={styles.breakdownMeta}>
            {row.turnCount} 轮 · {row.sessionCount} 个会话
          </Text>
        </View>
        {row.turnCount > 0 ? (
          <View style={styles.progressTrack}>
            <View
              style={{
                height: "100%",
                width: `${pct}%`,
                backgroundColor: theme.colors.accent,
                borderRadius: 999,
              }}
            />
          </View>
        ) : null}
        {extraMetrics.length > 0 ? (
          <Text style={styles.breakdownMeta}>{extraMetrics.join("  ·  ")}</Text>
        ) : null}
        {row.lastUsedAt ? (
          <Text style={styles.provenanceText}>最近活跃：{formatTimestamp(row.lastUsedAt)}</Text>
        ) : null}
      </View>
    );
  };

  const renderWorkspaceRow = (row: LocalWorkspaceUsageRow, maxTurns: number, idx: number) => {
    const pct = maxTurns > 0 ? Math.min(100, Math.max(4, Math.round((row.turnCount / maxTurns) * 100))) : 0;
    const extraMetrics: string[] = [];
    if (row.activeCount > 0) {
      extraMetrics.push(`进行中 ${row.activeCount}`);
    }
    if (row.credits !== null) {
      extraMetrics.push(`${formatUsageMetricNumber(row.credits)} credits`);
    }
    if (row.inputTokens !== null || row.outputTokens !== null) {
      const inStr = row.inputTokens !== null ? formatUsageMetricNumber(row.inputTokens) : "—";
      const outStr = row.outputTokens !== null ? formatUsageMetricNumber(row.outputTokens) : "—";
      extraMetrics.push(`输入 ${inStr} / 输出 ${outStr} tokens`);
    }

    return (
      <View
        key={`${row.workspaceLabel}:${idx}`}
        style={styles.breakdownRow}
        testID={`vsc-usage-workspace-row-${idx}`}
      >
        <View style={styles.breakdownTop}>
          <Text style={styles.breakdownName}>{row.workspaceLabel}</Text>
          <Text style={styles.breakdownMeta}>
            {row.turnCount} 轮 · {row.sessionCount} 个会话
          </Text>
        </View>
        {row.turnCount > 0 ? (
          <View style={styles.progressTrack}>
            <View
              style={{
                height: "100%",
                width: `${pct}%`,
                backgroundColor: theme.colors.accent,
                borderRadius: 999,
              }}
            />
          </View>
        ) : null}
        {extraMetrics.length > 0 ? (
          <Text style={styles.breakdownMeta}>{extraMetrics.join("  ·  ")}</Text>
        ) : null}
        {row.lastUsedAt ? (
          <Text style={styles.provenanceText}>最近活跃：{formatTimestamp(row.lastUsedAt)}</Text>
        ) : null}
      </View>
    );
  };

  const localTel = snapshot?.localTelemetry ?? null;
  const maxModelTurns = useMemo(
    () => (localTel ? localTel.byModel.reduce((m, r) => Math.max(m, r.turnCount), 0) : 0),
    [localTel],
  );
  const maxWorkspaceTurns = useMemo(
    () => (localTel ? localTel.byWorkspace.reduce((m, r) => Math.max(m, r.turnCount), 0) : 0),
    [localTel],
  );

  return (
    <View style={styles.root} onLayout={handleRootLayout} testID="vsc-usage-dashboard">
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          {onBack ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="返回 VS Code 对话"
              testID="vsc-usage-back"
              style={styles.backBtn}
              onPress={onBack}
            >
              <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
              {!effectiveCompact ? <Text style={styles.btnText}>返回</Text> : null}
            </Pressable>
          ) : null}
          <View style={styles.headerTitles}>
            <Text style={styles.title} numberOfLines={1}>
              {t("app.usageTitle")}
            </Text>
            <Text style={styles.freshnessText} testID="vsc-usage-freshness" numberOfLines={1}>
              {snapshot
                ? snapshot.sourcesCompleteness === "stale"
                  ? `部分配额显示历史快照（采样：${formatTimestamp(snapshot.updatedAt)}，刷新未成功）`
                  : snapshot.sourcesCompleteness === "error"
                    ? `部分配额来源读取异常 · 观测时间：${formatTimestamp(snapshot.updatedAt)}`
                    : snapshot.sourcesCompleteness === "partial"
                      ? `正在同步实时配额… · 当前采样：${formatTimestamp(snapshot.updatedAt)}`
                      : `最后观测：${formatTimestamp(snapshot.updatedAt)}（仅打开或手动刷新时拉取）`
                : "正在按需读取可用配额与本机观测数据…"}
            </Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="手动刷新用量与额度"
          testID="vsc-usage-refresh"
          style={styles.refreshBtn}
          onPress={() => {
            void handleManualRefresh();
          }}
        >
          <Icon
            name="RefreshCw"
            size={16}
            color={manualRefreshing ? theme.colors.accent : theme.colors.foreground}
          />
          <Text style={styles.btnText}>{manualRefreshing ? "刷新中…" : "刷新"}</Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent} testID="vsc-usage-scroll">
        <View style={styles.filterCard} testID="vsc-usage-filters">
          <View style={styles.filterGroupRow}>
            <Text style={styles.filterGroupLabel}>本地会话周期：</Text>
            {PERIOD_OPTIONS.map((opt) => {
              const active = period === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`本地会话周期 ${opt.label}`}
                  testID={`vsc-usage-period-${opt.id}`}
                  style={[styles.chip, active ? styles.chipActive : null]}
                  onPress={() => handleSelectPeriod(opt.id)}
                >
                  <Text style={active ? styles.chipTextActive : styles.chipText}>{opt.label}</Text>
                </Pressable>
              );
            })}
            {normalizedWorkspaceDir ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: onlyCurrentWorkspace }}
                accessibilityLabel={
                  onlyCurrentWorkspace ? "切换为全部工作区会话统计" : "切换为仅当前工作区会话统计"
                }
                testID="vsc-usage-workspace-scope"
                style={[styles.chip, onlyCurrentWorkspace ? styles.chipActive : null]}
                onPress={handleToggleWorkspaceScope}
              >
                <Icon
                  name="Folder"
                  size={14}
                  color={onlyCurrentWorkspace ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text style={onlyCurrentWorkspace ? styles.chipTextActive : styles.chipText}>
                  {onlyCurrentWorkspace ? "当前工作区" : "全部工作区"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <View style={styles.filterGroupRow}>
            <Text style={styles.filterGroupLabel}>配额来源筛选：</Text>
            {(
              [
                { id: "all" as const, label: `全部来源 (${allSources.length})` },
                { id: "available" as const, label: `已就绪 (${availableCount})` },
                { id: "attention" as const, label: `受限/待认证 (${attentionCount})` },
              ] as const
            ).map((opt) => {
              const active = statusFilter === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`配额来源筛选 ${opt.label}`}
                  testID={`vsc-usage-status-filter-${opt.id}`}
                  style={[styles.chip, active ? styles.chipActive : null]}
                  onPress={() => setStatusFilter(opt.id)}
                >
                  <Text style={active ? styles.chipTextActive : styles.chipText}>{opt.label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {dashboardQuery.isPending && !snapshot ? (
          <View style={styles.stateBox} testID="vsc-usage-loading">
            <Loading />
            <Text style={styles.sectionHint}>正在读取宿主配额、API 预算及本机会话分布…</Text>
          </View>
        ) : dashboardQuery.isError && !snapshot ? (
          <View style={styles.stateBox} testID="vsc-usage-error" accessibilityRole="alert">
            <Icon name="AlertTriangle" size={22} color={theme.colors.statusDanger} />
            <Text style={styles.sourceTitle}>读取用量看板失败</Text>
            <Text style={styles.sectionHint}>
              {dashboardQuery.error instanceof Error
                ? dashboardQuery.error.message
                : String(dashboardQuery.error)}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试读取用量看板"
              testID="vsc-usage-retry"
              style={styles.refreshBtn}
              onPress={() => {
                void handleManualRefresh();
              }}
            >
              <Text style={styles.btnText}>重试</Text>
            </Pressable>
          </View>
        ) : snapshot ? (
          <>
            {activeRefreshError ? (
              <View
                style={styles.refreshErrorBanner}
                testID="vsc-usage-refresh-error"
                accessibilityRole="alert"
              >
                <View style={styles.refreshErrorHeader}>
                  <Icon name="AlertTriangle" size={18} color={theme.colors.statusDanger} />
                  <Text style={styles.refreshErrorTitle}>刷新用量看板失败（当前显示缓存快照）</Text>
                </View>
                <Text style={styles.sectionHint}>{activeRefreshError}</Text>
                <View style={styles.refreshErrorActions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="重试刷新用量看板"
                    testID="vsc-usage-refresh-retry"
                    style={styles.refreshBtn}
                    onPress={() => {
                      void handleManualRefresh();
                    }}
                  >
                    <Text style={styles.btnText}>重试</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="关闭刷新错误提示"
                    testID="vsc-usage-refresh-dismiss"
                    style={styles.refreshBtn}
                    onPress={() =>
                      setRefreshErrorState((prev) =>
                        prev?.selectionKey === selectionKey ? null : prev,
                      )
                    }
                  >
                    <Text style={styles.btnText}>知道了</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            <View style={{ gap: 10 }} testID="vsc-usage-sources-section">
              <View style={styles.sectionHeaderRow}>
                <Text style={styles.sectionTitle}>外部服务与预算来源</Text>
                <Text style={styles.freshnessText}>按各来源自身计费周期展示</Text>
              </View>
              <Text style={styles.sectionHint}>
                仅展示各数据源实际返回的数值、单位、周期与重置时间；未提供或需单独认证的字段绝不凭空估算。
              </Text>

              {snapshot.sourcesCompleteness === "partial" ? (
                <View
                  style={styles.messageBox}
                  testID="vsc-usage-sources-progress"
                  accessibilityLiveRegion="polite"
                >
                  <Text style={styles.messageText}>
                    {snapshot.pendingSourcesMessage ||
                      "正在等待 Paseo 宿主返回已登录模型提供方实时配额，完成后将自动补齐…"}
                  </Text>
                  <View style={styles.refreshErrorActions}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="继续同步宿主提供方配额"
                      testID="vsc-usage-continue-sources"
                      style={styles.refreshBtn}
                      onPress={() => {
                        progressivePassCountRef.current = 0;
                        void handleContinueProgressiveScan();
                      }}
                    >
                      <Text style={styles.btnText}>
                        {progressiveContinuing ? "正在同步…" : "继续同步提供方配额"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : snapshot.sourcesCompleteness === "stale" ||
                snapshot.sourcesCompleteness === "error" ? (
                <View
                  style={[
                    styles.refreshErrorBanner,
                    {
                      borderColor:
                        snapshot.sourcesCompleteness === "stale"
                          ? theme.colors.statusWarning
                          : theme.colors.statusDanger,
                    },
                  ]}
                  testID="vsc-usage-sources-stale-banner"
                  accessibilityRole="alert"
                >
                  <View style={styles.refreshErrorHeader}>
                    <Icon
                      name="AlertTriangle"
                      size={18}
                      color={
                        snapshot.sourcesCompleteness === "stale"
                          ? theme.colors.statusWarning
                          : theme.colors.statusDanger
                      }
                    />
                    <Text style={styles.refreshErrorTitle}>
                      {snapshot.sourcesCompleteness === "stale"
                        ? "宿主配额刷新未成功（下方保留较早采样的缓存快照）"
                        : "宿主提供方配额读取失败"}
                    </Text>
                  </View>
                  <Text style={styles.sectionHint}>
                    {snapshot.pendingSourcesMessage ||
                      "未能从 Paseo 宿主获取最新实时配额，请点击刷新重试。"}
                  </Text>
                  <View style={styles.refreshErrorActions}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="重新拉取宿主提供方最新配额"
                      testID="vsc-usage-sources-retry"
                      style={styles.refreshBtn}
                      onPress={() => {
                        void handleManualRefresh();
                      }}
                    >
                      <Text style={styles.btnText}>
                        {manualRefreshing ? "刷新中…" : "重新拉取最新配额"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}

              {filteredSources.length === 0 ? (
                <View style={styles.stateBox} testID="vsc-usage-sources-empty">
                  <Text style={styles.sectionHint}>
                    {allSources.length === 0
                      ? "当前未检测到外部配额来源。可在 Paseo 登录模型提供方，或在本机状态目录配置 usage-sources.json。"
                      : "当前筛选条件下没有匹配的配额来源。"}
                  </Text>
                </View>
              ) : (
                <View style={styles.cardsGrid}>
                  {filteredSources.map((card) => {
                    const statusTone = resolveSourceStatusColor(card.status, theme);
                    const defaultExpanded = card.status !== "available";
                    const limitsExpanded =
                      expandedLimitsById[card.id] !== undefined
                        ? expandedLimitsById[card.id]
                        : defaultExpanded;

                    return (
                      <View
                        key={card.id}
                        style={styles.sourceCard}
                        testID={`vsc-usage-source-${card.id}`}
                      >
                        <View style={styles.sourceHeaderRow}>
                          <View style={styles.sourceTitleCol}>
                            <View style={styles.sourceTitleRow}>
                              <Text style={styles.sourceTitle}>{card.title}</Text>
                              <View style={styles.categoryPill}>
                                <Text style={styles.categoryPillText}>
                                  {categoryBadgeLabel(card.category)}
                                </Text>
                              </View>
                            </View>
                            {card.subtitle ? (
                              <Text style={styles.sourceSubtitle}>{card.subtitle}</Text>
                            ) : null}
                          </View>

                          <View
                            style={[styles.statusPill, { borderColor: statusTone }]}
                            testID={`vsc-usage-source-status-${card.id}`}
                          >
                            <View style={[styles.statusDot, { backgroundColor: statusTone }]} />
                            <Text style={[styles.statusPillText, { color: statusTone }]}>
                              {card.statusLabel}
                            </Text>
                          </View>
                        </View>

                        {card.windows.map((win) => {
                          const metricsText = formatQuotaWindowMetricsText(win);
                          const barColor = resolveWindowToneColor(win.tone, theme);
                          const clampedPct =
                            win.percentUsed !== null
                              ? Math.min(100, Math.max(0, win.percentUsed))
                              : null;
                          return (
                            <View
                              key={win.id}
                              style={styles.windowBox}
                              testID={`vsc-usage-window-${card.id}-${win.id}`}
                            >
                              <View style={styles.windowTopRow}>
                                <View style={styles.windowLabelRow}>
                                  <Text style={styles.windowLabel}>{win.label}</Text>
                                  {win.periodLabel ? (
                                    <View style={styles.periodBadge}>
                                      <Text style={styles.periodBadgeText}>{win.periodLabel}</Text>
                                    </View>
                                  ) : null}
                                </View>
                                {win.resetsAt ? (
                                  <Text style={styles.resetText}>
                                    重置：{formatTimestamp(win.resetsAt)}
                                  </Text>
                                ) : null}
                              </View>

                              {clampedPct !== null ? (
                                <View
                                  style={styles.progressTrack}
                                  testID={`vsc-usage-window-bar-${card.id}-${win.id}`}
                                >
                                  <View
                                    style={{
                                      height: "100%",
                                      width: `${clampedPct}%`,
                                      backgroundColor: barColor,
                                      borderRadius: 999,
                                    }}
                                  />
                                </View>
                              ) : null}

                              {metricsText ? (
                                <Text
                                  style={styles.metricsText}
                                  testID={`vsc-usage-window-metrics-${card.id}-${win.id}`}
                                >
                                  {metricsText}
                                </Text>
                              ) : null}

                              {win.note ? <Text style={styles.windowNote}>{win.note}</Text> : null}
                            </View>
                          );
                        })}

                        {card.facts.length > 0 ? (
                          <View style={styles.factsGrid} testID={`vsc-usage-facts-${card.id}`}>
                            {card.facts.map((fact) => {
                              const valueColor =
                                fact.tone === "danger"
                                  ? theme.colors.statusDanger
                                  : fact.tone === "warning"
                                    ? theme.colors.statusWarning
                                    : fact.tone === "ok"
                                      ? theme.colors.statusSuccess
                                      : theme.colors.foreground;
                              return (
                                <View key={fact.id} style={styles.factChip}>
                                  <Text style={styles.factLabel}>{fact.label}</Text>
                                  <Text style={[styles.factValue, { color: valueColor }]}>
                                    {fact.value}
                                  </Text>
                                </View>
                              );
                            })}
                          </View>
                        ) : null}

                        {card.statusMessage || card.actionHint ? (
                          <View
                            style={styles.messageBox}
                            testID={`vsc-usage-source-message-${card.id}`}
                          >
                            {card.statusMessage ? (
                              <Text style={styles.messageText}>{card.statusMessage}</Text>
                            ) : null}
                            {card.actionHint ? (
                              <Text style={styles.actionHintText}>{card.actionHint}</Text>
                            ) : null}
                          </View>
                        ) : null}

                        <View style={styles.provenanceRow}>
                          <Text style={styles.provenanceText}>
                            来源：{card.sourceLabel}
                            {card.observedAt ? `  ·  采样：${formatTimestamp(card.observedAt)}` : ""}
                          </Text>
                        </View>

                        {card.limitations.length > 0 ? (
                          <>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityState={{ expanded: limitsExpanded }}
                              accessibilityLabel={`${card.title} 说明与限制`}
                              testID={`vsc-usage-source-limits-toggle-${card.id}`}
                              style={styles.limitsToggleBtn}
                              onPress={() => toggleSourceLimitations(card)}
                            >
                              <Text style={styles.provenanceText}>
                                口径与限制说明 ({card.limitations.length})
                              </Text>
                              <Icon
                                name={limitsExpanded ? "ChevronUp" : "ChevronDown"}
                                size={14}
                                color={theme.colors.foregroundMuted}
                              />
                            </Pressable>
                            {limitsExpanded ? (
                              <View
                                style={styles.limitsBox}
                                testID={`vsc-usage-source-limits-${card.id}`}
                              >
                                {card.limitations.map((lim, idx) => (
                                  <Text key={idx} style={styles.limitLine}>
                                    • {lim}
                                  </Text>
                                ))}
                              </View>
                            ) : null}
                          </>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              )}
            </View>

            {localTel ? (
              <View style={styles.telemetryCard} testID="vsc-usage-local-telemetry">
                <View style={styles.sourceHeaderRow}>
                  <View style={styles.sourceTitleCol}>
                    <Text style={styles.sectionTitle}>
                      本机 VS Code 会话观测（{localTel.periodLabel}）
                    </Text>
                    <Text style={styles.sectionHint}>
                      汇总本机已记录会话的模型与工作区分布（观测指标，不代表云端账单扣费总额）。
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.statusPill,
                      {
                        borderColor: !localTel.hostConnected
                          ? theme.colors.foregroundMuted
                          : localTel.completeness === "partial" || localTel.fallbackMode
                            ? theme.colors.statusWarning
                            : theme.colors.statusSuccess,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.statusPillText,
                        {
                          color: !localTel.hostConnected
                            ? theme.colors.foregroundMuted
                            : localTel.completeness === "partial" || localTel.fallbackMode
                              ? theme.colors.statusWarning
                              : theme.colors.statusSuccess,
                        },
                      ]}
                    >
                      {!localTel.hostConnected
                        ? "宿主离线"
                        : localTel.completeness === "partial"
                          ? `增量补齐中 (${localTel.scannedSessions}/${localTel.targetSessions ?? localTel.scannedSessions + (localTel.deferredSessions ?? 0)})`
                          : localTel.fallbackMode
                            ? "本地转录回退"
                            : "完整已就绪"}
                    </Text>
                  </View>
                </View>

                {localTel.completeness === "partial" && (localTel.deferredSessions ?? 0) > 0 ? (
                  <View
                    style={styles.messageBox}
                    testID="vsc-usage-telemetry-progress"
                    accessibilityLiveRegion="polite"
                  >
                    <Text style={styles.messageText}>
                      已完整扫描最近 {localTel.scannedSessions} /{" "}
                      {localTel.targetSessions ??
                        localTel.scannedSessions + (localTel.deferredSessions ?? 0)}{" "}
                      个会话，剩余 {localTel.deferredSessions} 个较早会话正在前台分段补齐（不阻塞界面，绝不静默截断）。
                    </Text>
                    {localTel.coveredRangeStartAt && localTel.coveredRangeEndAt ? (
                      <Text style={styles.provenanceText}>
                        当前已覆盖会话修改时间范围：{formatTimestamp(localTel.coveredRangeStartAt)} —{" "}
                        {formatTimestamp(localTel.coveredRangeEndAt)}
                      </Text>
                    ) : null}
                    <View style={styles.refreshErrorActions}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="继续补齐剩余历史会话统计"
                        testID="vsc-usage-continue-scan"
                        style={styles.refreshBtn}
                        onPress={() => {
                          progressivePassCountRef.current = 0;
                          void handleContinueProgressiveScan();
                        }}
                      >
                        <Text style={styles.btnText}>
                          {progressiveContinuing ? "正在补齐…" : "继续补齐剩余会话"}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}

                <View style={styles.kpiRow}>
                  <View style={styles.kpiTile} testID="vsc-usage-kpi-sessions">
                    <Text style={styles.kpiLabel}>匹配会话数</Text>
                    <Text style={styles.kpiValue}>
                      {formatUsageMetricNumber(localTel.matchedSessions)}
                    </Text>
                    <Text style={styles.kpiSub}>
                      {localTel.activeSessions > 0
                        ? `当前进行中 ${localTel.activeSessions} · 扫描 ${localTel.scannedSessions}`
                        : `扫描最近 ${localTel.scannedSessions} 个会话`}
                    </Text>
                  </View>

                  <View style={styles.kpiTile} testID="vsc-usage-kpi-turns">
                    <Text style={styles.kpiLabel}>观测轮次数</Text>
                    <Text style={styles.kpiValue}>
                      {formatUsageMetricNumber(localTel.totalTurns)}
                    </Text>
                    <Text style={styles.kpiSub}>周期：{localTel.periodLabel}</Text>
                  </View>

                  {localTel.totalCredits !== null ? (
                    <View style={styles.kpiTile} testID="vsc-usage-kpi-credits">
                      <Text style={styles.kpiLabel}>事件上报 Credits</Text>
                      <Text style={styles.kpiValue}>
                        {formatUsageMetricNumber(localTel.totalCredits)}
                      </Text>
                      <Text style={styles.kpiSub}>仅含已上报轮次</Text>
                    </View>
                  ) : null}

                  {localTel.totalInputTokens !== null ||
                  localTel.totalOutputTokens !== null ||
                  localTel.totalCacheReadTokens !== null ? (
                    <View style={styles.kpiTile} testID="vsc-usage-kpi-tokens">
                      <Text style={styles.kpiLabel}>事件上报 Tokens</Text>
                      <Text style={styles.kpiValue}>
                        {localTel.totalInputTokens !== null
                          ? formatUsageMetricNumber(localTel.totalInputTokens)
                          : "—"}{" "}
                        /{" "}
                        {localTel.totalOutputTokens !== null
                          ? formatUsageMetricNumber(localTel.totalOutputTokens)
                          : "—"}
                      </Text>
                      <Text style={styles.kpiSub}>
                        输入 / 输出
                        {localTel.totalCacheReadTokens !== null && localTel.totalCacheReadTokens > 0
                          ? `（缓存 ${formatUsageMetricNumber(localTel.totalCacheReadTokens)}）`
                          : ""}
                      </Text>
                    </View>
                  ) : null}
                </View>

                {localTel.totalCredits === null &&
                localTel.totalInputTokens === null &&
                localTel.totalOutputTokens === null &&
                localTel.totalCacheReadTokens === null ? (
                  <Text style={styles.provenanceText} testID="vsc-usage-no-token-fields-note">
                    注：当前周期内的本机会话事件未携带 credits 或 token 字段，仅展示准确的会话数与轮次数，不伪造金额或 token 估算。
                  </Text>
                ) : null}

                <View style={styles.breakdownTabsRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: breakdownTab === "models" }}
                    testID="vsc-usage-tab-models"
                    style={[styles.chip, breakdownTab === "models" ? styles.chipActive : null]}
                    onPress={() => setBreakdownTab("models")}
                  >
                    <Text
                      style={
                        breakdownTab === "models" ? styles.chipTextActive : styles.chipText
                      }
                    >
                      按模型 ({localTel.byModel.length})
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: breakdownTab === "workspaces" }}
                    testID="vsc-usage-tab-workspaces"
                    style={[styles.chip, breakdownTab === "workspaces" ? styles.chipActive : null]}
                    onPress={() => setBreakdownTab("workspaces")}
                  >
                    <Text
                      style={
                        breakdownTab === "workspaces" ? styles.chipTextActive : styles.chipText
                      }
                    >
                      按工作区 ({localTel.byWorkspace.length})
                    </Text>
                  </Pressable>
                </View>

                {breakdownTab === "models" ? (
                  localTel.byModel.length === 0 ? (
                    <Text style={styles.sectionHint} testID="vsc-usage-models-empty">
                      所选周期内暂无匹配的本机模型会话记录。
                    </Text>
                  ) : (
                    <View style={{ gap: 8 }}>
                      {localTel.byModel.map((row, idx) => renderModelRow(row, maxModelTurns, idx))}
                    </View>
                  )
                ) : localTel.byWorkspace.length === 0 ? (
                  <Text style={styles.sectionHint} testID="vsc-usage-workspaces-empty">
                    所选周期内暂无匹配的工作区会话记录。
                  </Text>
                ) : (
                  <View style={{ gap: 8 }}>
                    {localTel.byWorkspace.map((row, idx) =>
                      renderWorkspaceRow(row, maxWorkspaceTurns, idx),
                    )}
                  </View>
                )}

                {localTel.limitations.length > 0 ? (
                  <View style={styles.limitsBox}>
                    {localTel.limitations.map((lim, idx) => (
                      <Text key={idx} style={styles.limitLine}>
                        • {lim}
                      </Text>
                    ))}
                    {snapshot.configHintPath ? (
                      <Text style={styles.limitLine}>
                        • 自定义外部配额配置：本机状态目录/{snapshot.configHintPath}（密钥仅从本机文件或环境变量读取，绝不上传或写入仓库）。
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}

function readLayoutBottomInset(layout: unknown): number | null {
  if (!layout || typeof layout !== "object") return null;
  const rec = layout as {
    safeAreaInsets?: { bottom?: unknown };
    insets?: { bottom?: unknown };
    bottomInset?: unknown;
  };
  const raw = rec.safeAreaInsets?.bottom ?? rec.insets?.bottom ?? rec.bottomInset;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

export function UsageDashboardScreen({ theme, layout }: PluginScreenProps) {
  return (
    <UsageDashboardView
      theme={theme}
      compact={layout.compact}
      bottomInset={readLayoutBottomInset(layout)}
    />
  );
}

export function UsageDashboardPanel({ theme, layout, workspaceId }: PluginWorkspacePanelProps) {
  const workspaceDir = useWorkspace(workspaceId, (workspace) => workspace.directory);
  return (
    <UsageDashboardView
      theme={theme}
      compact={layout.compact}
      bottomInset={readLayoutBottomInset(layout)}
      workspaceDirectory={workspaceDir}
    />
  );
}
