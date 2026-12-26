import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginScreenProps,
  type PluginWorkspacePanelProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getUsageDashboardRpc,
  type MobileDensity,
  type UsageBreakdown,
  type UsageDashboardSnapshot,
  type UsageQuotaWindow,
  type UsageSourceCard,
  type UsageSourceStatus,
} from "../shared/contracts";
import {
  formatDurationZh,
  formatRelativeTimeZh,
  formatTimestamp,
} from "../shared/formatters";
import type { BackPressHandler } from "./dismiss-layer";
import { useBridgeTranslation } from "./i18n";
import { useOperationToast as useToast } from "./operation-toast";
import { MIN_TOUCH_TARGET, MONO_FONT } from "./styles";
import { DEFAULT_MOBILE_DENSITY, useMobileDensityPreference } from "./mobile-density";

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
    case "partial":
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

const BREAKDOWN_COLLAPSED_ROWS = 5;

export function parseUsagePercentage(value: string): number | null {
  const match = String(value || "").match(/(-?\d+(?:\.\d+)?)\s*%/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : null;
}

/** Ranked bar list for a source card breakdown (e.g. sibling teams, cost by model). */
export function UsageBreakdownBlock({
  breakdown,
  cardId,
  theme,
  mobileDensity = DEFAULT_MOBILE_DENSITY,
}: {
  breakdown: UsageBreakdown;
  cardId: string;
  theme: PluginTheme;
  mobileDensity?: MobileDensity;
}) {
  const [expanded, setExpanded] = useState(false);
  const showRowSublabel =
    breakdown.id === "budget" || breakdown.id.startsWith("avg-copilot-");
  const isCopilotComparison = breakdown.id.startsWith("avg-copilot-");
  const collapsedRows = breakdown.collapsedRows ?? BREAKDOWN_COLLAPSED_ROWS;
  const canCollapse = breakdown.rows.length > collapsedRows;
  const rows = expanded || !canCollapse ? breakdown.rows : breakdown.rows.slice(0, collapsedRows);
  const testId = `vsc-usage-breakdown-${cardId}-${breakdown.id}`;
  const barHeight = mobileDensity === "compact" ? 4 : isCopilotComparison ? 6 : 5;
  const maxNumericValue = Math.max(
    0,
    ...breakdown.rows.map((row) =>
      typeof row.value === "number" && Number.isFinite(row.value)
        ? Math.abs(row.value)
        : 0,
    ),
  );
  return (
    <View
      testID={testId}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 12,
        borderRadius: 12,
        backgroundColor: theme.colors.surface0,
        gap: 10,
      }}
    >
      <View style={{ gap: 2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600", letterSpacing: 0.2 }}>
          {breakdown.title}
        </Text>
      </View>
      {rows.map((row) => {
        const visibleSublabel = isCopilotComparison
          ? row.sublabel?.replace(/^\s*Copa\s*·\s*/i, "") ?? row.sublabel
          : row.sublabel;
        const percentageMatch = row.valueLabel?.match(/(-?\d+(?:\.\d+)?)\s*%/);
        const inferredPercentage =
          percentageMatch && Number.isFinite(Number(percentageMatch[1]))
            ? Number(percentageMatch[1]) / 100
            : null;
        const inferredRelative =
          isCopilotComparison &&
          typeof row.value === "number" &&
          Number.isFinite(row.value) &&
          maxNumericValue > 0
            ? Math.abs(row.value) / maxNumericValue
            : null;
        const rawShare =
          typeof row.share === "number"
            ? row.share
            : inferredPercentage ?? inferredRelative;
        const share =
          typeof rawShare === "number" && Number.isFinite(rawShare)
            ? Math.min(1, Math.max(0, rawShare))
            : null;
        const barColor = row.highlight
          ? theme.colors.accent
          : row.tone && row.tone !== "default"
            ? resolveWindowToneColor(row.tone, theme)
            : theme.colors.foregroundMuted;
        return (
          <View key={row.id} style={{ gap: 4 }} testID={`${testId}-row-${row.id}`}>
            <View
              style={{
                flexDirection: "row",
                alignItems: showRowSublabel && visibleSublabel ? "center" : "baseline",
                gap: 8,
              }}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    color: row.highlight ? theme.colors.accent : theme.colors.foreground,
                    fontSize: 13,
                    fontWeight: row.highlight ? "700" : "500",
                  }}
                >
                  {row.label}
                </Text>
                {showRowSublabel &&
                visibleSublabel &&
                mobileDensity !== "compact" ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {visibleSublabel}
                  </Text>
                ) : null}
              </View>
              <Text
                style={{
                  flexShrink: 0,
                  color: row.highlight ? theme.colors.accent : theme.colors.foreground,
                  fontSize: 13,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {row.valueLabel}
              </Text>
            </View>
            {share !== null ? (
              <View
                style={{
                  height: barHeight,
                  borderRadius: 999,
                  backgroundColor: theme.colors.surface2,
                  overflow: "hidden",
                }}
              >
                <View
                  style={{
                    height: "100%",
                    width: `${Math.max(share * 100, share > 0 ? 2 : 0)}%`,
                    backgroundColor: barColor,
                    opacity: row.highlight ? 1 : 0.45,
                    borderRadius: 999,
                  }}
                />
              </View>
            ) : null}
          </View>
        );
      })}
      {canCollapse ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          testID={`${testId}-toggle`}
          onPress={() => setExpanded((v) => !v)}
          style={{
            minHeight: MIN_TOUCH_TARGET,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {expanded ? "收起" : `展开全部 ${breakdown.rows.length} 项`}
          </Text>
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>
      ) : null}
    </View>
  );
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

/** Human amount for a quota window value: `$1,234.56` for USD, `12.5%` for percentages, else number + unit. */
export function formatWindowAmount(value: number, unit: string | null | undefined): string {
  if (!Number.isFinite(value)) return "—";
  if (unit === "USD") {
    const digits = Number.isInteger(value) || Math.abs(value) >= 1000 ? 0 : 2;
    return `$${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }
  if (unit === "%") return `${formatUsageMetricNumber(Math.round(value * 10) / 10)}%`;
  return `${formatUsageMetricNumber(value)}${unit ? ` ${unit}` : ""}`;
}

/** Unique, trimmed limitation notes across all cards, in card order (shown once at the bottom). */
export function collectUsageNotes(sources: ReadonlyArray<UsageSourceCard>): string[] {
  const seen = new Set<string>();
  const limitations: string[] = [];
  const alerts: string[] = [];
  const breakdowns: string[] = [];
  const addLimitation = (raw: string | null | undefined) => {
    const note = raw?.trim();
    if (note && !seen.has(note)) {
      seen.add(note);
      limitations.push(note);
    }
  };
  const addAlert = (raw: string | null | undefined) => {
    const note = raw?.trim();
    if (note && !seen.has(note)) {
      seen.add(note);
      alerts.push(note);
    }
  };
  const addBreakdown = (raw: string | null | undefined) => {
    const note = raw?.trim();
    if (note && !seen.has(note)) {
      seen.add(note);
      breakdowns.push(note);
    }
  };
  for (const card of sources) {
    for (const raw of card.limitations) {
      addLimitation(raw);
    }
    for (const win of card.windows) {
      if (win.tone && win.tone !== "default") {
        addAlert(win.note);
      }
    }
    for (const breakdown of card.breakdowns ?? []) {
      addBreakdown(breakdown.note);
    }
  }
  // Limitations (up to 5) + all alert notes + up to 1 breakdown contextual note
  return [...limitations.slice(0, 5), ...alerts, ...breakdowns.slice(0, 1)];
}

export function formatUsageMonthLabel(iso: string | null | undefined, nowMs: number = Date.now()): string {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  const d = new Date(Number.isFinite(parsed) ? parsed : nowMs);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
}

function formatClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDataCutoff(iso: string | null | undefined): string {
  if (!iso) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  return formatTimestamp(iso);
}

function formatQuotaResetCaption(
  iso: string | null | undefined,
  nowMs: number,
): string | null {
  if (!iso) return null;
  const resetsMs = Date.parse(iso);
  if (!Number.isFinite(resetsMs)) return `${formatTimestamp(iso)} 重置`;
  const remainingSeconds = Math.ceil((resetsMs - nowMs) / 1000);
  if (remainingSeconds <= 0) {
    return `${formatTimestamp(iso)} 重置时刻已到`;
  }
  return `${formatTimestamp(iso)} 重置 · 约 ${formatDurationZh(remainingSeconds)}后`;
}

function formatRefreshInterval(seconds: number | null | undefined): string | null {
  if (
    typeof seconds !== "number" ||
    !Number.isFinite(seconds) ||
    seconds <= 0
  ) {
    return null;
  }
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  return `${Math.max(1, Math.round(seconds / 60))} 分钟`;
}

export function resolveUsageDataLagDays(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
  timeZone?: string,
): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso?.trim() ?? "");
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const observedDate = new Date(Date.UTC(year, month, day));
  if (
    observedDate.getUTCFullYear() !== year ||
    observedDate.getUTCMonth() !== month ||
    observedDate.getUTCDate() !== day
  ) {
    return null;
  }
  const observedDay = observedDate.getTime();
  const now = new Date(nowMs);
  if (!Number.isFinite(now.getTime())) return null;
  let currentYear = now.getFullYear();
  let currentMonth = now.getMonth();
  let currentDate = now.getDate();
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(now);
      const byType = new Map(parts.map((part) => [part.type, part.value]));
      const tzYear = Number(byType.get("year"));
      const tzMonth = Number(byType.get("month"));
      const tzDay = Number(byType.get("day"));
      if (
        Number.isFinite(tzYear) &&
        Number.isFinite(tzMonth) &&
        Number.isFinite(tzDay)
      ) {
        currentYear = tzYear;
        currentMonth = tzMonth - 1;
        currentDate = tzDay;
      }
    } catch {
      // Fall back to the host calendar if a platform lacks this IANA zone.
    }
  }
  const currentDay = Date.UTC(currentYear, currentMonth, currentDate);
  const lagDays = Math.floor((currentDay - observedDay) / 86_400_000);
  return lagDays > 0 ? lagDays : null;
}

function factToneColor(tone: UsageQuotaWindow["tone"], theme: PluginTheme): string {
  switch (tone) {
    case "danger":
      return theme.colors.statusDanger;
    case "warning":
      return theme.colors.statusWarning;
    case "ok":
      return theme.colors.statusSuccess;
    default:
      return theme.colors.foreground;
  }
}

const DEFAULT_MAX_AUTO_CONTINUE_PASSES = 8;
const DEFAULT_AUTO_CONTINUE_INTERVAL_MS = 750;
const REFRESHING_SOURCE_AUTO_CONTINUE_INTERVAL_MS = 2_000;
// Covers the server's helper lifetime plus its external-lock grace window.
const REFRESHING_SOURCE_AUTO_CONTINUE_WINDOW_MS = 180_000;
const REFRESHING_SOURCE_MAX_AUTO_CONTINUE_PASSES =
  REFRESHING_SOURCE_AUTO_CONTINUE_WINDOW_MS / REFRESHING_SOURCE_AUTO_CONTINUE_INTERVAL_MS;
const DASHBOARD_QUERY_KEY = ["vsc-usage-dashboard", "current-month"] as const;

export function resolveUsageAutoContinuePolicy(
  snapshot: UsageDashboardSnapshot | null | undefined,
): { maxPasses: number; intervalMs: number } | null {
  if (!snapshot || snapshot.sourcesCompleteness !== "partial") return null;
  const hasRefreshingSource = snapshot.sources.some(
    (source) => source.refreshState === "refreshing",
  );
  return hasRefreshingSource
    ? {
        maxPasses: REFRESHING_SOURCE_MAX_AUTO_CONTINUE_PASSES,
        intervalMs: REFRESHING_SOURCE_AUTO_CONTINUE_INTERVAL_MS,
      }
    : {
        maxPasses: DEFAULT_MAX_AUTO_CONTINUE_PASSES,
        intervalMs: DEFAULT_AUTO_CONTINUE_INTERVAL_MS,
      };
}

type UsageRefreshFeedback =
  | { kind: "running"; message: string }
  | { kind: "updated"; message: string }
  | { kind: "unchanged"; message: string }
  | { kind: "stale"; message: string }
  | { kind: "failed"; message: string };

function usageSourcesSignature(snapshot: UsageDashboardSnapshot | null): string {
  if (!snapshot) return "";
  return JSON.stringify(
    snapshot.sources.map((source) => ({
      id: source.id,
      status: source.status,
      observedAt: source.observedAt,
      windows: source.windows,
      facts: source.facts,
      breakdowns: source.breakdowns ?? null,
    })),
  );
}

export interface UsageDashboardViewProps {
  theme: PluginTheme;
  compact: boolean;
  mobileDensity?: MobileDensity;
  bottomInset?: number | null;
  onBack?: () => void;
  onRegisterBackHandler?: (fn: BackPressHandler | null) => void;
}

export function UsageDashboardView({
  theme,
  compact,
  mobileDensity = DEFAULT_MOBILE_DENSITY,
  bottomInset = null,
  onBack,
  onRegisterBackHandler,
}: UsageDashboardViewProps) {
  const { t } = useBridgeTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchDashboard = useRpc(getUsageDashboardRpc);

  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [manualRefreshCycleActive, setManualRefreshCycleActive] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [autoContinueExhausted, setAutoContinueExhausted] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshFeedback, setRefreshFeedback] = useState<UsageRefreshFeedback | null>(null);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [runtimeNowMs, setRuntimeNowMs] = useState(() => Date.now());
  const mountedRef = useRef(true);
  const requestEpochRef = useRef(0);
  const passCountRef = useRef(0);
  const manualRefreshCycleRef = useRef(false);
  const manualRefreshBaselineRef = useRef<string>("");

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
      manualRefreshCycleRef.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setRuntimeNowMs(Date.now()), 30_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!onRegisterBackHandler) return;
    if (!onBack) {
      onRegisterBackHandler(null);
      return;
    }
    onRegisterBackHandler(() => {
      onBack();
      return true;
    });
    return () => onRegisterBackHandler(null);
  }, [onBack, onRegisterBackHandler]);

  const handleRootLayout = useCallback((ev: { nativeEvent?: { layout?: { width?: number } } }) => {
    const w = ev?.nativeEvent?.layout?.width;
    if (typeof w === "number" && Number.isFinite(w) && w > 0) {
      setContainerWidth((prev) => (prev !== null && Math.abs(prev - w) < 1 ? prev : w));
    }
  }, []);

  const dashboardQuery = useQuery({
    queryKey: DASHBOARD_QUERY_KEY,
    queryFn: () => fetchDashboard({ forceRefresh: false, includeLocalTelemetry: false }),
    staleTime: 20_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: false,
  });

  const load = useCallback(
    async (forceRefresh: boolean) => {
      const epoch = requestEpochRef.current + 1;
      requestEpochRef.current = epoch;
      if (forceRefresh) {
        passCountRef.current = 0;
        manualRefreshCycleRef.current = true;
        manualRefreshBaselineRef.current = usageSourcesSignature(
          queryClient.getQueryData<UsageDashboardSnapshot>(DASHBOARD_QUERY_KEY) ?? null,
        );
        setManualRefreshCycleActive(true);
        setManualRefreshing(true);
        setAutoContinueExhausted(false);
        setRefreshError(null);
        setRefreshFeedback({
          kind: "running",
          message: "正在刷新实时额度；完成前继续显示现有数据",
        });
      } else {
        setContinuing(true);
      }
      try {
        const next = await fetchDashboard({ forceRefresh, includeLocalTelemetry: false });
        if (!mountedRef.current || requestEpochRef.current !== epoch) return;
        setRefreshError(null);
        queryClient.setQueryData(DASHBOARD_QUERY_KEY, next);
        if (manualRefreshCycleRef.current) {
          if (next.sourcesCompleteness === "partial") {
            setRefreshFeedback({
              kind: "running",
              message:
                next.pendingSourcesMessage ||
                "部分额度来源仍在同步；当前保留上一份可用数据",
            });
          } else {
            manualRefreshCycleRef.current = false;
            setManualRefreshCycleActive(false);
            if (next.sourcesCompleteness === "stale" || next.sourcesCompleteness === "error") {
              setRefreshFeedback({
                kind: next.sourcesCompleteness === "error" ? "failed" : "stale",
                message:
                  next.pendingSourcesMessage ||
                  "刷新未完成，当前仍显示上一份旧数据",
              });
            } else {
              const changed =
                usageSourcesSignature(next) !== manualRefreshBaselineRef.current;
              const nowLabel = formatClock(next.updatedAt) || "刚刚";
              setRefreshFeedback(
                changed
                  ? { kind: "updated", message: `已刷新 ${nowLabel}` }
                  : {
                      kind: "unchanged",
                      message: "刷新请求已完成；来源数据时间和数值没有变化",
                    },
              );
              toast.show(
                changed ? "用量与额度已刷新" : "刷新已完成，当前来源未返回更新",
                { variant: changed ? "success" : "info" },
              );
            }
          }
        }
      } catch (err) {
        if (!mountedRef.current || requestEpochRef.current !== epoch) return;
        const message = (err instanceof Error ? err.message : String(err)).trim() || "请稍后重试";
        setRefreshError(message);
        if (forceRefresh || manualRefreshCycleRef.current) {
          manualRefreshCycleRef.current = false;
          setManualRefreshCycleActive(false);
          setRefreshFeedback({ kind: "failed", message: `刷新失败：${message}` });
          toast.error(`刷新用量看板失败：${message}`);
        }
      } finally {
        if (mountedRef.current && requestEpochRef.current === epoch) {
          setManualRefreshing(false);
          setContinuing(false);
        }
      }
    },
    [fetchDashboard, queryClient, toast],
  );

  const handleManualRefresh = useCallback(() => {
    if (manualRefreshing || manualRefreshCycleRef.current) return;
    void load(true);
  }, [load, manualRefreshing]);

  const snapshot: UsageDashboardSnapshot | null = dashboardQuery.data ?? null;
  const sources = snapshot?.sources ?? [];
  const notes = useMemo(() => collectUsageNotes(sources), [sources]);

  // While Paseo's provider quota is still arriving, quietly re-ask a few times.
  useEffect(() => {
    const continuePolicy = resolveUsageAutoContinuePolicy(snapshot);
    if (!continuePolicy) {
      passCountRef.current = 0;
      if (autoContinueExhausted) {
        setAutoContinueExhausted(false);
      }
      return;
    }
    if (
      passCountRef.current >= continuePolicy.maxPasses &&
      !manualRefreshing &&
      !continuing
    ) {
      if (!autoContinueExhausted) {
        setAutoContinueExhausted(true);
        if (manualRefreshCycleRef.current) {
          manualRefreshCycleRef.current = false;
          setManualRefreshCycleActive(false);
        }
        setRefreshFeedback({
          kind: "stale",
          message: "自动同步仍未完成；当前保留上一份数据，可点击右侧重试",
        });
      }
      return;
    }
    if (
      dashboardQuery.isFetching ||
      manualRefreshing ||
      continuing ||
      refreshError !== null ||
      passCountRef.current >= continuePolicy.maxPasses
    ) {
      return;
    }
    const timer = setTimeout(() => {
      if (!mountedRef.current) return;
      passCountRef.current += 1;
      void load(false);
    }, continuePolicy.intervalMs);
    return () => clearTimeout(timer);
  }, [
    snapshot,
    dashboardQuery.isFetching,
    manualRefreshing,
    continuing,
    autoContinueExhausted,
    refreshError,
    load,
  ]);

  const effectiveCompact = compact || (containerWidth !== null && containerWidth < 540);
  const twoColumnCards = !effectiveCompact && containerWidth !== null && containerWidth >= 740 && sources.length > 1;
  const activeRefreshError =
    refreshError ??
    (dashboardQuery.isError && snapshot
      ? dashboardQuery.error instanceof Error
        ? dashboardQuery.error.message
        : String(dashboardQuery.error)
      : null);
  const bottomPad = Math.max(24, (bottomInset ?? 0) + 16);
  const pad = effectiveCompact ? 12 : 20;

  const styles = useMemo(
    () => ({
      root: { flex: 1, minHeight: 0, minWidth: 0, backgroundColor: theme.colors.surface0 },
      header: {
        paddingHorizontal: pad,
        paddingVertical: effectiveCompact ? 8 : 12,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      iconBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 10,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      headerTitles: { flex: 1, minWidth: 0, gap: 2 },
      title: { color: theme.colors.foreground, fontSize: effectiveCompact ? 17 : 19, fontWeight: "700" as const },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      btnText: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      outlineBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      scrollContent: { paddingHorizontal: pad, paddingTop: 12, paddingBottom: bottomPad, gap: 12 },
      banner: {
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      bannerHeader: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      bannerTitle: { flex: 1, color: theme.colors.foreground, fontSize: 13, fontWeight: "700" as const },
      bannerText: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
      bannerActions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      stateBox: {
        padding: 20,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        gap: 10,
      },
      cardsGrid: {
        flexDirection: twoColumnCards ? ("row" as const) : ("column" as const),
        flexWrap: twoColumnCards ? ("wrap" as const) : ("nowrap" as const),
        gap: 12,
      },
      card: {
        flexGrow: 1,
        flexBasis: twoColumnCards ? ("48%" as unknown as number) : undefined,
        minWidth: twoColumnCards ? 320 : 0,
        maxWidth: "100%" as const,
        padding: effectiveCompact ? (mobileDensity === "compact" ? 11 : 14) : 18,
        borderRadius: 18,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: mobileDensity === "compact" ? 10 : 14,
      },
      cardHeader: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 10 },
      cardAccent: { width: 3, alignSelf: "stretch" as const, borderRadius: 2, backgroundColor: theme.colors.accent },
      cardTitles: { flex: 1, minWidth: 0, gap: 3 },
      cardTitle: { color: theme.colors.foreground, fontSize: 17, fontWeight: "700" as const, letterSpacing: -0.2 },
      statusPill: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
      },
      statusDot: { width: 7, height: 7, borderRadius: 4 },
      statusText: { fontSize: 12, fontWeight: "700" as const },
      windowBox: { gap: 8 },
      windowLabel: { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" as const, letterSpacing: 0.2 },
      heroRow: {
        flexDirection: "row" as const,
        alignItems: "baseline" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      heroLeft: { flexDirection: "row" as const, alignItems: "baseline" as const, flexWrap: "wrap" as const, gap: 6, flexShrink: 1 },
      heroValue: {
        color: theme.colors.foreground,
        fontSize: effectiveCompact ? 28 : 32,
        fontWeight: "700" as const,
        letterSpacing: -0.6,
        fontVariant: ["tabular-nums" as const],
      },
      heroLimit: { color: theme.colors.foregroundMuted, fontSize: 14, fontWeight: "500" as const, fontVariant: ["tabular-nums" as const] },
      heroPct: { fontSize: 15, fontWeight: "700" as const, fontVariant: ["tabular-nums" as const] },
      progressTrack: { height: 6, borderRadius: 999, backgroundColor: theme.colors.surface2, overflow: "hidden" as const },
      factsList: { borderRadius: 12, backgroundColor: theme.colors.surface0, paddingHorizontal: 12 },
      factRow: {
        flexDirection: "row" as const,
        alignItems: "baseline" as const,
        justifyContent: "space-between" as const,
        gap: 12,
        paddingVertical: 10,
      },
      factDivider: { borderTopWidth: 1, borderTopColor: theme.colors.border },
      factLabel: { color: theme.colors.foregroundMuted, fontSize: 12, flexShrink: 0, maxWidth: "45%" as const },
      factValue: { flex: 1, textAlign: "right" as const, fontSize: 13, fontWeight: "600" as const, lineHeight: 18, fontVariant: ["tabular-nums" as const] },
      messageBox: {
        padding: 10,
        borderRadius: 10,
        backgroundColor: theme.colors.surface0,
        gap: 4,
      },
      messageText: { color: theme.colors.foreground, fontSize: 12, lineHeight: 18 },
      footnote: { color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 15 },
      notesToggle: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 4,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      notesBox: { paddingHorizontal: 4, gap: 6 },
    }),
    [theme, effectiveCompact, pad, bottomPad, twoColumnCards, mobileDensity],
  );

  const autoContinuePending =
    snapshot?.sourcesCompleteness === "partial" &&
    !autoContinueExhausted &&
    refreshError === null;
  const refreshBusy =
    (dashboardQuery.isPending && !snapshot) ||
    manualRefreshing ||
    manualRefreshCycleActive ||
    autoContinuePending;
  const refreshNeedsRetry =
    !refreshBusy &&
    Boolean(
      activeRefreshError ||
        snapshot?.sourcesCompleteness === "stale" ||
        snapshot?.sourcesCompleteness === "error" ||
        autoContinueExhausted,
    );
  const refreshButtonLabel = refreshBusy ? "同步中…" : refreshNeedsRetry ? "重试" : "刷新";
  const headerSubtitle = snapshot
    ? `${formatUsageMonthLabel(snapshot.updatedAt)} · ${
        activeRefreshError
          ? "刷新失败，仍显示上一份数据"
          : refreshFeedback?.message ??
            (snapshot.sourcesCompleteness === "partial"
              ? autoContinueExhausted
                ? "自动同步未完成，可点击右侧重试"
                : "自动同步中…"
              : snapshot.sourcesCompleteness === "stale" ||
                  snapshot.sourcesCompleteness === "error"
                ? "数据未更新，可点击右侧重试"
                : `刷新于 ${formatClock(snapshot.updatedAt) || formatTimestamp(snapshot.updatedAt)}`)
      }`
    : `${formatUsageMonthLabel(null)} · 读取中…`;

  const renderWindow = (card: UsageSourceCard, win: UsageQuotaWindow) => {
    const rawPct = win.percentUsed;
    const pct = rawPct !== null ? Math.min(100, Math.max(0, rawPct)) : null;
    const toneColor = resolveWindowToneColor(win.tone, theme);
    const amountBased = win.used !== null && win.limit !== null && win.unit !== "%";
    const heroText = amountBased
      ? formatWindowAmount(win.used as number, win.unit)
      : rawPct !== null
        ? formatWindowAmount(rawPct, "%")
        : win.used !== null
          ? formatWindowAmount(win.used, win.unit)
          : "—";
    const heroSuffix = amountBased ? `/ ${formatWindowAmount(win.limit as number, win.unit)}` : pct !== null ? "已用" : null;
    const caption = [
      win.observedAt ? `探测 ${formatRelativeTimeZh(win.observedAt, runtimeNowMs)}` : null,
      amountBased && win.remaining !== null ? `剩余 ${formatWindowAmount(win.remaining, win.unit)}` : null,
      !amountBased && win.percentRemaining !== null ? `剩余 ${formatWindowAmount(win.percentRemaining, "%")}` : null,
      formatQuotaResetCaption(win.resetsAt, runtimeNowMs) ?? win.periodLabel ?? null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <View key={win.id} style={styles.windowBox} testID={`vsc-usage-window-${card.id}-${win.id}`}>
        <Text style={styles.windowLabel} numberOfLines={1}>
          {win.label}
        </Text>
        <View style={styles.heroRow}>
          <View style={styles.heroLeft}>
            <Text style={styles.heroValue} testID={`vsc-usage-window-metrics-${card.id}-${win.id}`}>
              {heroText}
            </Text>
            {heroSuffix ? <Text style={styles.heroLimit}>{heroSuffix}</Text> : null}
          </View>
          {amountBased && pct !== null ? (
            <Text style={[styles.heroPct, { color: toneColor }]}>{formatWindowAmount(win.percentUsed as number, "%")}</Text>
          ) : null}
        </View>
        {pct !== null ? (
          <View style={styles.progressTrack} testID={`vsc-usage-window-bar-${card.id}-${win.id}`}>
            <View
              style={{
                height: "100%",
                width: `${Math.max(pct, pct > 0 ? 1.5 : 0)}%`,
                backgroundColor: toneColor,
                borderRadius: 999,
              }}
            />
          </View>
        ) : null}
        {caption ? <Text style={styles.footnote}>{caption}</Text> : null}
      </View>
    );
  };

  const renderCard = (card: UsageSourceCard) => {
    const primaryFacts = card.facts.filter((fact) => fact.prominence !== "secondary");
    const isEnterpriseCard =
      card.category === "enterprise_portal" &&
      (card.id.endsWith(":copilot-budget") ||
        card.id.endsWith(":team") ||
        card.id.endsWith(":antigravity"));
    const observedDateTimeZone = isEnterpriseCard ? "America/Los_Angeles" : undefined;
    const rawLagDays =
      card.status === "available"
        ? resolveUsageDataLagDays(card.observedAt, Date.now(), observedDateTimeZone)
        : null;
    // Tokens billing is naturally 1 day behind; only flag when truly stale.
    const upstreamLagDays =
      rawLagDays !== null && rawLagDays > 1 ? rawLagDays : null;
    const statusTone =
      upstreamLagDays !== null
        ? theme.colors.statusWarning
        : resolveSourceStatusColor(card.status, theme);
    const sampled = formatDataCutoff(card.observedAt);
    const refreshedAt = card.refreshedAt ?? null;
    const refreshInterval = formatRefreshInterval(card.refreshIntervalSeconds);
    return (
      <View key={card.id} style={styles.card} testID={`vsc-usage-source-${card.id}`}>
        <View style={styles.cardHeader}>
          <View style={styles.cardAccent} />
          <View style={styles.cardTitles}>
            <Text style={styles.cardTitle}>{card.title}</Text>
            {card.subtitle && mobileDensity !== "compact" ? (
              <Text style={styles.muted}>{card.subtitle}</Text>
            ) : null}
          </View>
          {card.status !== "available" || upstreamLagDays !== null ? (
            <View style={[styles.statusPill, { borderColor: statusTone }]} testID={`vsc-usage-source-status-${card.id}`}>
              <View style={[styles.statusDot, { backgroundColor: statusTone }]} />
              <Text style={[styles.statusText, { color: statusTone }]}>
                {upstreamLagDays !== null ? `上游晚 ${upstreamLagDays} 天` : card.statusLabel}
              </Text>
            </View>
          ) : null}
        </View>

        {card.windows.map((win) => renderWindow(card, win))}

        {primaryFacts.length > 0 ? (
          <View style={styles.factsList} testID={`vsc-usage-facts-${card.id}`}>
            {primaryFacts.map((fact, i) => (
              <View
                key={fact.id}
                style={i > 0 ? styles.factDivider : undefined}
              >
                <View style={styles.factRow}>
                  <Text style={styles.factLabel}>{fact.label}</Text>
                  <Text style={[styles.factValue, { color: factToneColor(fact.tone, theme) }]}>
                    {fact.value}
                  </Text>
                </View>
                {parseUsagePercentage(fact.value) !== null ? (
                  <View
                    style={[styles.progressTrack, { marginBottom: 9, height: mobileDensity === "compact" ? 4 : 5 }]}
                    testID={`vsc-usage-fact-bar-${card.id}-${fact.id}`}
                  >
                    <View
                      style={{
                        height: "100%",
                        width: `${parseUsagePercentage(fact.value) ?? 0}%`,
                        backgroundColor: factToneColor(fact.tone, theme),
                        borderRadius: 999,
                      }}
                    />
                  </View>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}

        {card.breakdowns?.map((breakdown) => (
          <UsageBreakdownBlock
            key={breakdown.id}
            breakdown={breakdown}
            cardId={card.id}
            theme={theme}
            mobileDensity={mobileDensity}
          />
        ))}

        {card.statusMessage || card.actionHint ? (
          <View style={styles.messageBox} testID={`vsc-usage-source-message-${card.id}`}>
            {card.statusMessage ? <Text style={styles.messageText}>{card.statusMessage}</Text> : null}
            {card.actionHint ? <Text style={styles.footnote}>{card.actionHint}</Text> : null}
          </View>
        ) : null}

        {mobileDensity !== "compact" ||
        refreshedAt ||
        refreshInterval ||
        sampled ||
        upstreamLagDays !== null ? (
          <Text style={styles.footnote} testID={`vsc-usage-source-provenance-${card.id}`}>
            {mobileDensity === "conservative" ? card.sourceLabel : ""}
            {mobileDensity === "conservative" && (refreshedAt || sampled) ? " · " : ""}
            {refreshedAt
              ? `本地探针 ${formatRelativeTimeZh(refreshedAt, runtimeNowMs)}`
              : ""}
            {refreshInterval
              ? `${refreshedAt ? " · " : ""}周期 ${refreshInterval}`
              : ""}
            {(refreshedAt || refreshInterval) && sampled ? " · " : ""}
            {sampled ? `业务数据截至 ${sampled}` : ""}
            {upstreamLagDays !== null ? ` · 本地已刷新，门户数据滞后 ${upstreamLagDays} 天` : ""}
          </Text>
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.root} onLayout={handleRootLayout} testID="vsc-usage-dashboard">
      <View style={styles.header}>
        {onBack ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回 VS Code 对话"
            testID="vsc-usage-back"
            style={styles.iconBtn}
            onPress={onBack}
          >
            <Icon name="ChevronLeft" size={20} color={theme.colors.foreground} />
          </Pressable>
        ) : null}
        <View style={styles.headerTitles}>
          <Text style={styles.title} numberOfLines={1}>
            {t("app.usageTitle")}
          </Text>
          <Text
            style={styles.muted}
            testID="vsc-usage-freshness"
            numberOfLines={1}
            accessibilityLiveRegion="polite"
          >
            {headerSubtitle}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={refreshNeedsRetry ? "重试刷新用量与额度" : "刷新用量与额度"}
          accessibilityState={{ disabled: refreshBusy, busy: refreshBusy }}
          testID="vsc-usage-refresh"
          disabled={refreshBusy}
          style={[styles.iconBtn, refreshBusy ? { opacity: 0.72 } : null]}
          onPress={handleManualRefresh}
        >
          <Icon name="RefreshCw" size={18} color={refreshBusy ? theme.colors.accent : theme.colors.foreground} />
          <Text style={styles.btnText}>{refreshButtonLabel}</Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent} testID="vsc-usage-scroll">
        {dashboardQuery.isPending && !snapshot ? (
          <View style={styles.stateBox} testID="vsc-usage-loading">
            <Loading />
            <Text style={styles.muted}>正在读取额度与用量…</Text>
          </View>
        ) : dashboardQuery.isError && !snapshot ? (
          <View style={styles.stateBox} testID="vsc-usage-error" accessibilityRole="alert">
            <Icon name="AlertTriangle" size={22} color={theme.colors.statusDanger} />
            <Text style={styles.cardTitle}>读取用量看板失败</Text>
            <Text style={styles.bannerText}>
              {dashboardQuery.error instanceof Error ? dashboardQuery.error.message : String(dashboardQuery.error)}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试读取用量看板"
              testID="vsc-usage-retry"
              style={styles.outlineBtn}
              onPress={handleManualRefresh}
            >
              <Text style={styles.btnText}>重试</Text>
            </Pressable>
          </View>
        ) : snapshot ? (
          <>
            {activeRefreshError ? (
              <View
                style={[styles.banner, { borderColor: theme.colors.statusDanger }]}
                testID="vsc-usage-refresh-error"
                accessibilityRole="alert"
              >
                <View style={styles.bannerHeader}>
                  <Icon name="AlertTriangle" size={18} color={theme.colors.statusDanger} />
                  <Text style={styles.bannerTitle}>刷新失败，下面是上次的数据</Text>
                </View>
                <Text style={styles.bannerText}>{activeRefreshError}</Text>
                <View style={styles.bannerActions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="重试刷新用量看板"
                    testID="vsc-usage-refresh-retry"
                    style={styles.outlineBtn}
                    onPress={handleManualRefresh}
                  >
                    <Text style={styles.btnText}>重试</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="关闭刷新错误提示"
                    testID="vsc-usage-refresh-dismiss"
                    style={styles.outlineBtn}
                    onPress={() => {
                      setRefreshError(null);
                      if (refreshFeedback?.kind === "failed") {
                        setRefreshFeedback(null);
                      }
                    }}
                  >
                    <Text style={styles.btnText}>知道了</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {sources.length === 0 ? (
              <View style={styles.stateBox} testID="vsc-usage-sources-empty">
                <Text style={styles.bannerText}>
                  还没有额度来源。可在 Paseo 登录模型提供方，或在本机状态目录配置 usage-sources.json。
                </Text>
              </View>
            ) : (
              <View style={styles.cardsGrid} testID="vsc-usage-sources-section">
                {sources.map(renderCard)}
              </View>
            )}

            {notes.length > 0 || snapshot.configHintPath ? (
              <View testID="vsc-usage-notes">
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: notesExpanded }}
                  accessibilityLabel="数据说明"
                  testID="vsc-usage-notes-toggle"
                  style={styles.notesToggle}
                  onPress={() => setNotesExpanded((v) => !v)}
                >
                  <Text style={styles.muted}>说明{notes.length > 0 ? `（${notes.length}）` : ""}</Text>
                  <Icon
                    name={notesExpanded ? "ChevronUp" : "ChevronDown"}
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                </Pressable>
                {notesExpanded ? (
                  <View style={styles.notesBox} testID="vsc-usage-notes-list">
                    {notes.map((note, idx) => (
                      <Text key={idx} style={styles.footnote}>
                        • {note}
                      </Text>
                    ))}
                    {snapshot.configHintPath ? (
                      <Text style={styles.footnote}>
                        • 额度来源配置：本机状态目录/{snapshot.configHintPath}（密钥只从本机读取，不上传）。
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
  const mobileDensity = useMobileDensityPreference();
  return (
    <UsageDashboardView
      theme={theme}
      compact={layout.compact}
      mobileDensity={mobileDensity}
      bottomInset={readLayoutBottomInset(layout)}
    />
  );
}

export function UsageDashboardPanel({ theme, layout }: PluginWorkspacePanelProps) {
  const mobileDensity = useMobileDensityPreference();
  return (
    <UsageDashboardView
      theme={theme}
      compact={layout.compact}
      mobileDensity={mobileDensity}
      bottomInset={readLayoutBottomInset(layout)}
    />
  );
}
