import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type {
  AgyConversationState,
  AgyProgressEntry,
  AgyRunHealthState,
  AgyRunProgress,
  AgyRunStatus,
} from "../shared/contracts";
import {
  formatClockHm,
  formatDurationZh,
  formatRelativeTimeZh,
  sliceCodePoints,
} from "../shared/formatters";
import { MIN_TOUCH_TARGET, MONO_FONT } from "./styles";
import { AnimatedCollapsiblePanel } from "./mobile-motion";
import {
  OutputTextLayoutBoundary,
  SelectableOutputText,
  useOutputTextScrollFreeze,
} from "./selectable-output-text";

export interface AgyTaskPanelProps {
  theme: PluginTheme;
  agyRun: AgyRunStatus;
  progress: AgyRunProgress | null;
  isFetching: boolean;
  onRefresh: () => void;
  onSelectionActiveChange?: (active: boolean) => void;
}

function formatElapsedClock(seconds: number | null | undefined, ts: string | null | undefined): string {
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) {
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const mm = String(mins).padStart(2, "0");
    const ss = String(secs).padStart(2, "0");
    if (hrs > 0) {
      return `${hrs}:${mm}:${ss}`;
    }
    return `${mm}:${ss}`;
  }
  return formatClockHm(ts) || "--:--";
}

function progressKindLabel(kind: string): string {
  switch (kind) {
    case "says":
      return "进展";
    case "cmd_start":
      return "命令";
    case "cmd_done":
      return "完成";
    case "cmd_failed":
      return "失败";
    case "command_result":
      return "指令";
    case "tool":
    case "tool_done":
    case "file_write":
      return "工具";
    case "subagent_start":
    case "subagent_finish":
      return "子代理";
    case "workflow_start":
    case "workflow_finish":
      return "工作流";
    case "swarm":
    case "swarm_starting":
    case "swarm_start":
    case "swarm_status":
    case "swarm_finish":
      return "协作";
    case "heartbeat":
      return "心跳";
    case "warning":
    case "warn":
      return "告警";
    case "step_error":
    case "error":
      return "错误";
    case "timeout":
      return "超时";
    case "done":
      return "结束";
    case "init":
    case "start":
      return "启动";
    default:
      return kind || "事件";
  }
}

function statusMetaForAgy(
  healthState: AgyRunHealthState,
  rawStatus: string,
  alive: boolean,
  theme: PluginTheme,
): { label: string; color: string; icon: "Cpu" | "CheckCircle2" | "AlertTriangle" | "XCircle" | "HelpCircle" } {
  switch (healthState) {
    case "running":
      return { label: "运行中", color: theme.colors.accent, icon: "Cpu" };
    case "completed":
      return { label: "已完成", color: theme.colors.foregroundMuted, icon: "CheckCircle2" };
    case "warning":
      return { label: "已完成 · 有告警", color: theme.colors.statusWarning, icon: "AlertTriangle" };
    case "failed":
      return { label: `失败（${rawStatus}）`, color: theme.colors.statusDanger, icon: "XCircle" };
    case "stalled":
      return { label: "可能停滞", color: theme.colors.statusWarning, icon: "AlertTriangle" };
    case "dead":
      return { label: "进程已退出", color: theme.colors.statusDanger, icon: "XCircle" };
    default:
      if (alive) return { label: "运行中", color: theme.colors.accent, icon: "Cpu" };
      return {
        label: rawStatus && rawStatus !== "unknown" ? rawStatus : "状态未知",
        color: theme.colors.foregroundMuted,
        icon: "HelpCircle",
      };
  }
}

function formatLastActivityAgo(
  secondsAgo: number | null | undefined,
  iso: string | null | undefined,
): string {
  if (typeof secondsAgo === "number" && Number.isFinite(secondsAgo) && secondsAgo >= 0) {
    if (secondsAgo < 15) return "刚刚";
    return `${formatDurationZh(secondsAgo)}前`;
  }
  return formatRelativeTimeZh(iso);
}

/**
 * Compact, strictly read-only mobile panel for a linked delegated background task.
 * Pure React Native (no Node/DOM APIs), never triggers cancel/modify actions.
 */
export const AgyTaskPanel = memo(function AgyTaskPanel({
  theme,
  agyRun,
  progress,
  isFetching,
  onRefresh,
  onSelectionActiveChange,
}: AgyTaskPanelProps) {
  const [entriesExpanded, setEntriesExpanded] = useState(true);
  const outputScrollFreeze = useOutputTextScrollFreeze();
  const resetOutputScrollFreeze = outputScrollFreeze.reset;
  useEffect(() => {
    if (!entriesExpanded) resetOutputScrollFreeze();
  }, [entriesExpanded, resetOutputScrollFreeze]);

  const runId = progress?.runId || agyRun.runId;
  useEffect(() => {
    setEntriesExpanded(true);
  }, [runId]);
  const alive = progress ? progress.alive : agyRun.alive;
  const status = progress?.status || agyRun.status;
  const healthState: AgyRunHealthState =
    progress?.healthState ?? agyRun.healthState ?? (alive ? "running" : "unknown");
  const model = progress?.model ?? agyRun.model ?? progress?.requestedModel ?? agyRun.requestedModel ?? null;
  const elapsedSeconds = progress?.elapsedSeconds ?? agyRun.elapsedSeconds;
  const lastActivityAt = progress?.lastActivityAt ?? agyRun.lastActivityAt ?? agyRun.updatedAt;
  const lastActivitySecondsAgo = progress?.lastActivitySecondsAgo ?? agyRun.lastActivitySecondsAgo ?? null;
  const steps = progress?.steps ?? agyRun.steps ?? null;
  const toolSteps = progress?.toolSteps ?? agyRun.toolSteps ?? null;
  const activeStage = progress?.activeStage ?? agyRun.activeStage ?? null;
  const conversationId = progress?.conversationId ?? agyRun.conversationId ?? null;
  const conversationState: AgyConversationState | null =
    progress?.conversationState ??
    agyRun.conversationState ??
    (conversationId ? "ready" : alive ? "initializing" : null);
  const convChipLabel =
    conversationState === "ready" && conversationId
      ? `会话 ${conversationId.slice(-8)}`
      : conversationState === "initializing"
        ? "会话初始化中"
        : conversationState === "not_found"
          ? "未找到指定会话 ID"
          : conversationState === "missing" && !alive
            ? "未生成会话 ID"
            : null;
  const activeActivity = progress?.activeActivity ?? agyRun.activeActivity ?? null;
  const changesSummary = progress?.changesSummary ?? agyRun.changesSummary ?? null;
  const warnings = progress?.warnings ?? agyRun.warnings ?? [];
  const errorMessage = progress?.errorMessage ?? agyRun.errorMessage ?? null;
  const finishedReason = progress?.finishedReason ?? agyRun.finishedReason ?? null;
  const stallReason = progress?.stallReason ?? agyRun.stallReason ?? null;
  const entries: readonly AgyProgressEntry[] = progress?.entries ?? [];

  const statusMeta = statusMetaForAgy(healthState, status, alive, theme);
  const lastActivityLabel = formatLastActivityAgo(lastActivitySecondsAgo, lastActivityAt);
  const elapsedLabel =
    typeof elapsedSeconds === "number" && Number.isFinite(elapsedSeconds)
      ? `${alive ? "已运行" : "耗时"} ${formatDurationZh(elapsedSeconds)}`
      : "";

  const styles = useMemo(
    () => ({
      card: {
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor:
          healthState === "failed" || healthState === "dead"
            ? theme.colors.statusDanger
            : healthState === "warning" || healthState === "stalled"
              ? theme.colors.statusWarning
              : healthState === "running"
                ? theme.colors.accent
                : theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      headerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      headerLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flex: 1,
        minWidth: 0,
        flexWrap: "wrap" as const,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "700" as const,
      },
      statusPill: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        backgroundColor: theme.colors.surface0,
      },
      statusPillText: {
        fontSize: 11,
        fontWeight: "700" as const,
      },
      headerActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      miniBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
        minWidth: 58,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      miniBtnDisabled: {
        opacity: 0.5,
      },
      miniBtnText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      metaRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      runIdChip: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      runIdText: {
        color: theme.colors.foreground,
        fontFamily: MONO_FONT,
        fontSize: 11,
      },
      weakTag: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      weakTagText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      metaText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
      activeLine: {
        color: theme.colors.foreground,
        fontSize: 12,
        lineHeight: 18,
        minHeight: 18,
      },
      summaryBox: {
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 4,
      },
      summaryText: {
        color: theme.colors.foreground,
        fontSize: 12,
        lineHeight: 18,
      },
      warnText: {
        color: theme.colors.statusWarning,
        fontSize: 12,
        lineHeight: 17,
      },
      errText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
        lineHeight: 17,
      },
      entriesBox: {
        paddingTop: 6,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        maxHeight: 168,
        minHeight: alive ? 72 : 0,
      },
      entriesContent: {
        gap: 5,
      },
      entryRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 6,
      },
      entryClock: {
        color: theme.colors.foregroundMuted,
        fontFamily: MONO_FONT,
        fontSize: 11,
        lineHeight: 16,
      },
      entryKind: {
        color: theme.colors.accent,
        fontSize: 11,
        fontWeight: "600" as const,
        lineHeight: 16,
      },
      entryKindWarn: {
        color: theme.colors.statusWarning,
        fontSize: 11,
        fontWeight: "600" as const,
        lineHeight: 16,
      },
      entryKindErr: {
        color: theme.colors.statusDanger,
        fontSize: 11,
        fontWeight: "600" as const,
        lineHeight: 16,
      },
      entrySummary: {
        flex: 1,
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
    }),
    [theme, healthState, alive],
  );

  const statParts: string[] = [];
  if (model) statParts.push(model);
  if (elapsedLabel) statParts.push(elapsedLabel);
  if (lastActivityLabel) statParts.push(`最后活动 ${lastActivityLabel}`);
  if (typeof steps === "number") statParts.push(`${steps} 步`);
  if (typeof toolSteps === "number") statParts.push(`${toolSteps} 工具`);
  if (changesSummary) statParts.push(`改动 ${changesSummary}`);

  const showSummaryBox = !alive || warnings.length > 0 || Boolean(errorMessage) || Boolean(stallReason);

  return (
    <View style={styles.card} testID="vsc-agy-run-card">
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Icon name={statusMeta.icon} size={16} color={statusMeta.color} />
          <SelectableOutputText
            text="后台委派任务"
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onSelectionActiveChange}
            style={styles.title}
          />
          <View
            testID="vsc-agy-status-pill"
            style={[styles.statusPill, { borderColor: statusMeta.color }]}
          >
            <SelectableOutputText
              text={statusMeta.label}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={[styles.statusPillText, { color: statusMeta.color }]}
            />
          </View>
        </View>
        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新后台委派任务进度"
            accessibilityState={{ disabled: isFetching, busy: isFetching }}
            testID="vsc-agy-refresh"
            disabled={isFetching}
            onPress={onRefresh}
            style={[styles.miniBtn, isFetching ? styles.miniBtnDisabled : null]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
            <Text style={styles.miniBtnText}>{isFetching ? "刷新中" : "刷新"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={entriesExpanded ? "收起最近进度" : "展开最近进度"}
            accessibilityState={{ expanded: entriesExpanded }}
            testID="vsc-agy-toggle-progress"
            onPress={() => setEntriesExpanded((v) => !v)}
            style={styles.miniBtn}
          >
            <Text style={styles.miniBtnText}>{entriesExpanded ? "收起" : "进度"}</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.metaRow} testID="vsc-agy-meta">
        <View style={styles.runIdChip}>
          <SelectableOutputText
            text={runId}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onSelectionActiveChange}
            style={styles.runIdText}
          />
        </View>
        {convChipLabel ? (
          <View style={styles.weakTag} testID="vsc-agy-conv-chip">
            <SelectableOutputText
              text={convChipLabel}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={
                conversationState === "not_found"
                  ? styles.errText
                  : styles.weakTagText
              }
            />
          </View>
        ) : null}
        {activeStage ? (
          <View style={styles.weakTag} testID="vsc-agy-stage-chip">
            <SelectableOutputText
              text={`阶段: ${activeStage}`}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={styles.weakTagText}
            />
          </View>
        ) : null}
        {agyRun.matchConfidence === "weak" ? (
          <View style={styles.weakTag} testID="vsc-agy-weak-match">
            <SelectableOutputText
              text="按目录关联"
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={styles.weakTagText}
            />
          </View>
        ) : null}
      </View>

      {statParts.length > 0 ? (
        <SelectableOutputText
          text={statParts.join(" · ")}
          selectionColor={theme.colors.accent}
          onSelectionActiveChange={onSelectionActiveChange}
          style={styles.metaText}
          testID="vsc-agy-stats"
        />
      ) : null}

      {alive ? (
        <SelectableOutputText
          text={`当前：${activeActivity || "后台运行中…"}`}
          selectionColor={theme.colors.accent}
          onSelectionActiveChange={onSelectionActiveChange}
          style={styles.activeLine}
          numberOfLines={1}
          testID="vsc-agy-active"
        />
      ) : null}

      {showSummaryBox ? (
        <View style={styles.summaryBox} testID="vsc-agy-summary-status">
          {!alive ? (
            <SelectableOutputText
              text={`结果状态：${status}${finishedReason ? `（${finishedReason}）` : ""}`}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={styles.summaryText}
            />
          ) : null}
          {stallReason ? (
            <SelectableOutputText
              text={`诊断：${stallReason}`}
              selectionColor={theme.colors.statusWarning}
              onSelectionActiveChange={onSelectionActiveChange}
              style={styles.warnText}
              testID="vsc-agy-stall-reason"
            />
          ) : null}
          {errorMessage ? (
            <SelectableOutputText
              text={`错误：${errorMessage}`}
              selectionColor={theme.colors.statusDanger}
              onSelectionActiveChange={onSelectionActiveChange}
              style={styles.errText}
              testID="vsc-agy-error"
            />
          ) : null}
          {warnings.length > 0 ? (
            <View testID="vsc-agy-warnings" style={{ gap: 2 }}>
              <SelectableOutputText
                text={`告警（${warnings.length}）：`}
                selectionColor={theme.colors.statusWarning}
                onSelectionActiveChange={onSelectionActiveChange}
                style={styles.warnText}
              />
              {warnings.map((w, idx) => (
                <SelectableOutputText
                  key={`${idx}-${sliceCodePoints(w, 24)}`}
                  text={`· ${w}`}
                  selectionColor={theme.colors.statusWarning}
                  onSelectionActiveChange={onSelectionActiveChange}
                  style={styles.warnText}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      <AnimatedCollapsiblePanel
        open={entriesExpanded && (entries.length > 0 || Boolean(agyRun.lastLine))}
        estimatedHeight={116}
        maxAnimatedHeight={190}
        testID="vsc-agy-progress-motion"
      >
        {entries.length > 0 ? (
          <OutputTextLayoutBoundary frozen={outputScrollFreeze.active}>
          <ScrollView
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            style={styles.entriesBox}
            contentContainerStyle={styles.entriesContent}
            testID="vsc-agy-progress-list"
            onScrollBeginDrag={outputScrollFreeze.onScrollBeginDrag}
            onScrollEndDrag={outputScrollFreeze.onScrollEndDrag}
            onMomentumScrollBegin={outputScrollFreeze.onMomentumScrollBegin}
            onMomentumScrollEnd={outputScrollFreeze.onMomentumScrollEnd}
          >
            {entries.map((ent, idx) => {
              const kindStyle =
                ent.kind === "cmd_failed" ||
                ent.kind === "error" ||
                ent.kind === "step_error" ||
                ent.kind === "timeout"
                  ? styles.entryKindErr
                  : ent.kind === "warning" || ent.kind === "warn"
                    ? styles.entryKindWarn
                    : styles.entryKind;
              return (
                <View key={`${ent.seq ?? idx}-${ent.ts ?? idx}`} style={styles.entryRow}>
                  <SelectableOutputText
                    text={formatElapsedClock(ent.elapsedSeconds, ent.ts)}
                    selectionColor={theme.colors.accent}
                    onSelectionActiveChange={onSelectionActiveChange}
                    style={styles.entryClock}
                  />
                  <SelectableOutputText
                    text={progressKindLabel(ent.kind)}
                    selectionColor={theme.colors.accent}
                    onSelectionActiveChange={onSelectionActiveChange}
                    style={kindStyle}
                  />
                  <SelectableOutputText
                    text={ent.summary}
                    selectionColor={theme.colors.accent}
                    onSelectionActiveChange={onSelectionActiveChange}
                    style={styles.entrySummary}
                    numberOfLines={2}
                  />
                </View>
              );
            })}
          </ScrollView>
          </OutputTextLayoutBoundary>
        ) : agyRun.lastLine ? (
          <SelectableOutputText
            text={`最新进度：${agyRun.lastLine}`}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onSelectionActiveChange}
            style={styles.metaText}
            numberOfLines={2}
            testID="vsc-agy-last-line"
          />
        ) : null}
      </AnimatedCollapsiblePanel>
    </View>
  );
});
