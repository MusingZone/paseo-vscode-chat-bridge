import type { PluginTheme } from "@getpaseo/plugin";
import {
  openExternalUrl,
  useRpc,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { ImeSafeTextInput } from "./ime-text-input";
import { createClientRequestId } from "./styles";
import { useBridgeTranslation } from "./i18n";
import {
  autoTasksActionExecuteRpc,
  autoTasksActionPreviewRpc,
  autoTasksSnapshotRpc,
  type AutoTasksAction,
  type AutoTasksActionPreview,
  type AutoTasksActionResult,
  type AutoTasksAttentionItem,
  type AutoTasksHealth,
  type AutoTasksSnapshot,
  type AutoTasksSnapshotResult,
  type AutoTasksTask,
} from "../shared/auto-tasks";

type AutoTasksTab = "attention" | "all";
type AutoTasksRoute =
  | { kind: "home" }
  | { kind: "task"; taskId: string }
  | { kind: "item"; itemId: string }
  | { kind: "confirm"; preview: AutoTasksActionPreview }
  | { kind: "result"; result: AutoTasksActionResult };

type AutoTasksTranslate = ReturnType<typeof useBridgeTranslation>["t"];

function localizedActionLabel(
  t: AutoTasksTranslate,
  action: AutoTasksAction,
): string {
  switch (action.id) {
    case "post-reply": return t("autoTasks.actionPostReply");
    case "redraft": return t("autoTasks.actionRedraft");
    case "retry": return t("autoTasks.actionRetry");
    case "merge": return t("autoTasks.actionMerge");
    case "close": return t("autoTasks.actionClose");
    case "resolve": return t("autoTasks.actionResolve");
    case "ignore": return t("autoTasks.actionIgnore");
  }
}

function localizedActionImpact(
  t: AutoTasksTranslate,
  action: AutoTasksAction,
): string {
  switch (action.id) {
    case "post-reply": return t("autoTasks.impactPostReply");
    case "redraft": return t("autoTasks.impactRedraft");
    case "retry": return t("autoTasks.impactRetry");
    case "merge": return t("autoTasks.impactMerge");
    case "close": return t("autoTasks.impactClose");
    case "resolve": return t("autoTasks.impactResolve");
    case "ignore": return t("autoTasks.impactIgnore");
  }
}

type PluginOpenEventLike = {
  type: string;
  notificationId?: string;
  data?: Record<string, unknown>;
};

let rememberedTab: AutoTasksTab | null = null;

function sanitizeItemId(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = value.trim();
  if (
    cleaned.length < 3
    || cleaned.length > 320
    || /[\u0000-\u0020\u007f-\u009f]/.test(cleaned)
    || !/^[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9][A-Za-z0-9/_.#:@-]*$/.test(cleaned)
    || cleaned.includes("..")
  ) {
    return "";
  }
  return cleaned;
}

function sanitizeNotificationId(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = value.trim();
  return cleaned.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(cleaned)
    ? cleaned
    : "";
}

export function buildAutoTasksNotificationOpenScreenInput(
  event: PluginOpenEventLike,
): { screenId: string; params: Record<string, string> } | null {
  if (event.data?.module !== "auto-tasks") return null;
  const itemId = sanitizeItemId(event.data.itemId);
  if (!itemId) return null;
  const notification = sanitizeNotificationId(event.notificationId);
  return {
    screenId: "auto-tasks",
    params: {
      item: itemId,
      ...(notification ? { notif: notification } : {}),
    },
  };
}

function healthColor(health: AutoTasksHealth, theme: PluginTheme): string {
  switch (health) {
    case "ok":
      return theme.colors.statusSuccess;
    case "degraded":
      return theme.colors.statusWarning;
    case "error":
      return theme.colors.statusDanger;
    case "disabled":
    default:
      return theme.colors.foregroundMuted;
  }
}

function displayTime(value: string | null, compact: string): string {
  if (!value) return compact || "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function HealthPill({
  label,
  health,
  theme,
}: {
  label: string;
  health: AutoTasksHealth;
  theme: PluginTheme;
}) {
  const color = healthColor(health, theme);
  return (
    <View
      accessibilityLabel={`${label}: ${health}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 32,
        gap: 6,
        paddingHorizontal: 10,
        borderRadius: 16,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <View
        style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }}
      />
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

function ActionButton({
  label,
  theme,
  onPress,
  disabled = false,
  danger = false,
  testID,
  accessibilityLabel,
}: {
  label: string;
  theme: PluginTheme;
  onPress: () => void;
  disabled?: boolean;
  danger?: boolean;
  testID?: string;
  accessibilityLabel?: string;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 46,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 10,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: danger ? theme.colors.statusDanger : theme.colors.border,
        backgroundColor: disabled
          ? theme.colors.surface2
          : pressed
            ? theme.colors.surface2
            : theme.colors.surface1,
        opacity: disabled ? 0.6 : 1,
      })}
    >
      <Text
        style={{
          color: danger && !disabled ? theme.colors.statusDanger : theme.colors.foreground,
          fontSize: 14,
          fontWeight: "600",
          textAlign: "center",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function useAutoTasksSnapshot(themeHostId: string) {
  const fetchSnapshot = useRpc(autoTasksSnapshotRpc);
  return useQuery({
    queryKey: ["auto-tasks", themeHostId],
    queryFn: () => fetchSnapshot({ forceRefresh: false }),
    staleTime: 20_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function AutoTasksSidebarItem({
  theme,
  host,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { t } = useBridgeTranslation();
  const snapshotQuery = useAutoTasksSnapshot(host.id);
  const snapshot = snapshotQuery.data?.snapshot;
  const count = snapshot?.needsActionCount ?? 0;
  const health = snapshot?.health.overall ?? (
    snapshotQuery.isError || snapshotQuery.data?.sourceState === "unavailable"
      ? "error"
      : "disabled"
  );
  const open = useCallback(() => openScreen({ screenId: "auto-tasks" }), [openScreen]);
  return (
    <SidebarRow
      icon="ListChecks"
      label={t("app.autoTasksTitle")}
      active={currentScreen?.screenId === "auto-tasks"}
      onPress={open}
      trailing={
        <View
          accessibilityLabel={t("autoTasks.badgeA11y", { count, health })}
          style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingRight: 2 }}
        >
          {count > 0 && (
            <View
              style={{
                minWidth: 22,
                height: 22,
                borderRadius: 11,
                paddingHorizontal: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: theme.colors.statusWarning,
              }}
            >
              <Text style={{ color: theme.colors.surface0, fontSize: 12, fontWeight: "700" }}>
                {count}
              </Text>
            </View>
          )}
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: healthColor(health, theme),
            }}
          />
        </View>
      }
    />
  );
}

function TaskCard({
  task,
  theme,
  onOpen,
}: {
  task: AutoTasksTask;
  theme: PluginTheme;
  onOpen: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${task.name} ${task.state}`}
      onPress={onOpen}
      testID={`auto-tasks-task-${task.id}`}
      style={({ pressed }) => ({
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderLeftWidth: 3,
        borderLeftColor: healthColor(task.health, theme),
        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
        padding: 14,
        gap: 8,
        minHeight: 88,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700", flex: 1 }}>
          {task.name}
        </Text>
        <Text style={{ color: healthColor(task.health, theme), fontSize: 12 }}>
          {task.state}
        </Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
        {task.brief || task.warningSummary || task.digest[0] || "—"}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {task.lastRunShort || "—"} · {task.nextRunShort || "—"}
      </Text>
    </Pressable>
  );
}

function AttentionCard({
  item,
  theme,
  onOpen,
}: {
  item: AutoTasksAttentionItem;
  theme: PluginTheme;
  onOpen: () => void;
}) {
  const { t } = useBridgeTranslation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.title}, ${t("autoTasks.openItem")}`}
      onPress={onOpen}
      testID={`auto-tasks-item-${item.target.key.replace(/[^A-Za-z0-9-]/g, "-")}`}
      style={({ pressed }) => ({
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
        padding: 16,
        gap: 10,
        minHeight: 130,
      })}
    >
      <Text style={{ color: theme.colors.statusWarning, fontSize: 12, fontWeight: "700" }}>
        {t("autoTasks.ownerItem")} · {item.subtitle}
      </Text>
      <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
        {item.title}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
        {item.review.verdict} · {item.review.ci} · {t("autoTasks.majorCount", {
          count: item.review.majorFindings,
        })}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: "600", flex: 1 }}>
          {t("autoTasks.openItem")}
        </Text>
        <Icon name="ChevronRight" size={18} color={theme.colors.accent} />
      </View>
    </Pressable>
  );
}

interface AutoTasksViewProps {
  theme: PluginTheme;
  host: { id: string; label: string };
  layout: { compact: boolean; platform: "ios" | "android" | "web" };
  params?: Record<string, string>;
}

export function AutoTasksView({ theme, host, layout, params = {} }: AutoTasksViewProps) {
  const { t } = useBridgeTranslation();
  const queryClient = useQueryClient();
  const snapshotQuery = useAutoTasksSnapshot(host.id);
  const previewAction = useRpc(autoTasksActionPreviewRpc);
  const executeAction = useRpc(autoTasksActionExecuteRpc);
  const data = snapshotQuery.data;
  const snapshot = data?.snapshot ?? null;
  const [route, setRoute] = useState<AutoTasksRoute>({ kind: "home" });
  const [tab, setTab] = useState<AutoTasksTab>("all");
  const [tabInitialized, setTabInitialized] = useState(false);
  const [shelfExpanded, setShelfExpanded] = useState(false);
  const [moreActions, setMoreActions] = useState(false);
  const [redraftNote, setRedraftNote] = useState("");
  const [redraftInputOpen, setRedraftInputOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const handledDeepLinkRef = useRef("");

  const snapshotQueryKey = ["auto-tasks", host.id];

  useEffect(() => {
    if (!snapshot || tabInitialized) return;
    const linkedItem = sanitizeItemId(params.item);
    const deepLinkKey = `${linkedItem}:${sanitizeNotificationId(params.notif)}`;
    if (linkedItem && snapshot.attentionItems.some((item) => item.id === linkedItem)) {
      setRoute({ kind: "item", itemId: linkedItem });
      setTab(rememberedTab ?? (snapshot.needsActionCount > 0 ? "attention" : "all"));
      setTabInitialized(true);
      handledDeepLinkRef.current = deepLinkKey;
      return;
    }
    setTab(rememberedTab ?? (snapshot.needsActionCount > 0 ? "attention" : "all"));
    setTabInitialized(true);
  }, [params.item, snapshot, tabInitialized]);

  useEffect(() => {
    const linkedItem = sanitizeItemId(params.item);
    const deepLinkKey = `${linkedItem}:${sanitizeNotificationId(params.notif)}`;
    if (!linkedItem || !snapshot || handledDeepLinkRef.current === deepLinkKey) return;
    if (snapshot.attentionItems.some((item) => item.id === linkedItem)) {
      setRoute({ kind: "item", itemId: linkedItem });
      handledDeepLinkRef.current = deepLinkKey;
    }
  }, [params.item, params.notif, snapshot]);

  const selectedItem = route.kind === "item"
    ? snapshot?.attentionItems.find((item) => item.id === route.itemId)
    : null;
  const selectedTask = route.kind === "task"
    ? snapshot?.tasks.find((task) => task.id === route.taskId)
    : null;

  const previewMutation = useMutation({
    mutationFn: async ({ item, action }: { item: AutoTasksAttentionItem; action: AutoTasksAction }) => {
      setActionError(null);
      if (action.input?.required && !redraftNote.trim()) {
        throw new Error(t("autoTasks.noteRequired"));
      }
      if (!snapshot) throw new Error(t("autoTasks.unavailable"));
      const requestId = createClientRequestId("auto-tasks");
      return previewAction({
        requestId,
        itemId: item.id,
        actionId: action.id,
        expectedSnapshotRevision: snapshot.revision,
        expectedItemRevision: item.revision,
        note: action.id === "redraft" ? redraftNote : undefined,
      });
    },
    onSuccess(preview) {
      setRoute({ kind: "confirm", preview });
    },
    onError(error) {
      setActionError(error instanceof Error ? error.message : String(error));
    },
  });

  const executeMutation = useMutation({
    mutationFn: async (preview: AutoTasksActionPreview) =>
      executeAction({
        requestId: preview.requestId,
        confirmationToken: preview.confirmationToken,
        payloadHash: preview.payloadHash,
      }),
    onSuccess(result) {
      setRoute({ kind: "result", result });
      queryClient.invalidateQueries({ queryKey: snapshotQueryKey });
    },
    onError(error) {
      setActionError(error instanceof Error ? error.message : String(error));
    },
  });

  const handleRefresh = useCallback(async () => {
    await snapshotQuery.refetch();
  }, [snapshotQuery]);

  const switchTab = useCallback((next: AutoTasksTab) => {
    rememberedTab = next;
    setTab(next);
    setTabInitialized(true);
    setRoute({ kind: "home" });
  }, []);

  const pageStyle = useMemo(() => ({
    flex: 1,
    backgroundColor: theme.colors.surface0,
  }), [theme.colors.surface0]);

  if (route.kind === "confirm") {
    const preview = route.preview;
    const payloadBody = preview.payload.body
      || preview.payload.note
      || `${localizedActionLabel(t, preview.action)}\n${localizedActionImpact(t, preview.action)}`;
    return (
      <ScrollView
        testID="auto-tasks-confirm-screen"
        style={pageStyle}
        contentContainerStyle={{ padding: layout.compact ? 14 : 20, gap: 14, paddingBottom: 30 }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("autoTasks.back")}
          onPress={() => setRoute({ kind: "item", itemId: preview.itemId })}
          style={{ minHeight: 44, justifyContent: "center", flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Icon name="ChevronLeft" size={18} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.accent, fontSize: 14, flex: 1 }}>
            {t("autoTasks.itemDetails")}
          </Text>
        </Pressable>
        <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700" }}>
          {t("autoTasks.confirmActionLabel", { action: localizedActionLabel(t, preview.action) })}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          {localizedActionImpact(t, preview.action)}
        </Text>
        <View
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            padding: 14,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "700" }}>
            {t("autoTasks.exactPayload")}
          </Text>
          <Text
            selectable
            style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 21 }}
          >
            {payloadBody}
          </Text>
          {preview.payload.mergeMethod && (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              {preview.payload.mergeMethod} · {t("autoTasks.deleteBranch")}: {String(preview.payload.deleteBranch)}
            </Text>
          )}
          <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {preview.payloadHash}
          </Text>
        </View>
        {actionError && (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{actionError}</Text>
        )}
        <View style={{ gap: 10 }}>
          <ActionButton
            testID="auto-tasks-confirm-execute"
            label={executeMutation.isPending ? t("autoTasks.executing") : t("autoTasks.execute")}
            theme={theme}
            disabled={executeMutation.isPending}
            danger={preview.action.irreversible}
            onPress={() => {
              if (!executeMutation.isPending) executeMutation.mutate(preview);
            }}
          />
          <ActionButton
            testID="auto-tasks-confirm-cancel"
            label={t("autoTasks.cancel")}
            theme={theme}
            onPress={() => setRoute({ kind: "item", itemId: preview.itemId })}
          />
        </View>
      </ScrollView>
    );
  }

  if (route.kind === "result") {
    const result = route.result;
    const tone = result.status === "executed"
      ? "ok"
      : result.status === "deduplicated"
        ? "degraded"
        : result.status === "precondition_blocked"
          ? "degraded"
          : "error";
    return (
      <ScrollView
        testID="auto-tasks-action-result"
        style={pageStyle}
        contentContainerStyle={{ padding: 20, gap: 16, paddingBottom: 30 }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700" }}>
          {result.status === "executed"
            ? t("autoTasks.success")
            : result.status === "precondition_blocked"
              ? t("autoTasks.blocked")
              : t("autoTasks.failed")}
        </Text>
        <HealthPill label={t("autoTasks.resultState")} health={tone} theme={theme} />
        <Text style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 21 }}>
          {result.message}
        </Text>
        <View style={{ borderRadius: 12, backgroundColor: theme.colors.surface1, padding: 14, gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("autoTasks.requestId")} · {result.requestId}
          </Text>
          {result.auditId && (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("autoTasks.audit")} · {result.auditId}
            </Text>
          )}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("autoTasks.itemPresent")}: {String(result.postState.itemPresent)}
            {" · "}{t("autoTasks.revision")}: {result.postState.itemRevision || "—"}
          </Text>
        </View>
        <ActionButton
          testID="auto-tasks-result-back"
          label={t("autoTasks.back")}
          theme={theme}
          onPress={() => setRoute({ kind: "home" })}
        />
      </ScrollView>
    );
  }

  if (route.kind === "task" && selectedTask) {
    const task = selectedTask;
    return (
      <ScrollView
        testID="auto-tasks-task-detail"
        style={pageStyle}
        contentContainerStyle={{ padding: layout.compact ? 14 : 20, gap: 14, paddingBottom: 30 }}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => setRoute({ kind: "home" })}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 14 }}>{t("autoTasks.back")}</Text>
        </Pressable>
        <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700" }}>
          {task.name}
        </Text>
        <HealthPill label={task.state} health={task.health} theme={theme} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          {t("autoTasks.lastRun")}: {displayTime(task.lastRun, task.lastRunShort)}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          {t("autoTasks.nextRun")}: {displayTime(task.nextRun, task.nextRunShort)}
        </Text>
        {task.schedule && (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            {t("autoTasks.schedule")}: {task.schedule.name} · {task.schedule.state}
          </Text>
        )}
        {task.digest.map((line, index) => (
          <Text key={`${task.id}-digest-${index}`} style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}>
            {line}
          </Text>
        ))}
        {task.logSummary.length > 0 && (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
              {t("autoTasks.recentLogs")}
            </Text>
            {task.logSummary.map((line, index) => (
              <Text
                key={`${task.id}-log-${index}`}
                selectable
                style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}
              >
                {line}
              </Text>
            ))}
          </View>
        )}
        {task.incidents.length > 0 && (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
              {t("autoTasks.incidents")}
            </Text>
            {task.incidents.map((incident) => (
              <View key={incident.name} style={{ borderRadius: 10, backgroundColor: theme.colors.surface1, padding: 12, gap: 4 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {incident.name} · {incident.outcome}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
                  {incident.summary}
                </Text>
              </View>
            ))}
          </View>
        )}
      </ScrollView>
    );
  }

  if (route.kind === "item" && selectedItem) {
    const item = selectedItem;
    const primaryActions = item.actions.filter((action) =>
      action.id === "post-reply" || action.id === "redraft",
    );
    const overflowActions = item.actions.filter((action) =>
      action.id !== "post-reply" && action.id !== "redraft",
    );
    return (
      <ScrollView
        testID="auto-tasks-item-detail"
        style={pageStyle}
        contentContainerStyle={{ padding: layout.compact ? 14 : 20, gap: 14, paddingBottom: 36 }}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => setRoute({ kind: "home" })}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 14 }}>{t("autoTasks.back")}</Text>
        </Pressable>
        <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700" }}>
          {item.title}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          {item.subtitle}
        </Text>
        <ActionButton
          testID="auto-tasks-open-target"
          label={t("autoTasks.openGitHub")}
          theme={theme}
          onPress={() => {
            void openExternalUrl(item.target.url).catch((error) => {
              setActionError(error instanceof Error ? error.message : String(error));
            });
          }}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <HealthPill label={`${t("autoTasks.reviewVerdict")}: ${item.review.verdict}`} health={item.review.verdict === "merge" ? "ok" : "degraded"} theme={theme} />
          <HealthPill label={`${t("autoTasks.security")}: ${item.review.security}`} health={item.review.security === "clean" ? "ok" : "error"} theme={theme} />
          <HealthPill label={`${t("autoTasks.ci")}: ${item.review.ci}`} health={item.review.ci === "success" ? "ok" : "degraded"} theme={theme} />
        </View>
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
            {t("autoTasks.report")}
          </Text>
          <Text selectable style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 21 }}>
            {item.report.summary}
          </Text>
        </View>
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
            {t("autoTasks.findings")}
          </Text>
          {item.report.findings.map((finding, index) => (
            <View
              key={`${item.id}-finding-${index}`}
              style={{ borderRadius: 10, backgroundColor: theme.colors.surface1, padding: 12, gap: 4 }}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "700" }}>
                {finding.severity} · {finding.file}{finding.line ? `:${finding.line}` : ""}
              </Text>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 19 }}>
                {finding.detail}
              </Text>
            </View>
          ))}
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
            {t("autoTasks.checks")}
          </Text>
          {item.report.checks.map((check, index) => (
            <Text key={`${item.id}-check-${index}`} selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              {check.result} · {check.command} · {check.note}
            </Text>
          ))}
        </View>
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
            {t("autoTasks.replyDraft")}
          </Text>
          <Text selectable style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 21 }}>
            {item.reply.text}
          </Text>
        </View>
        <View style={{ gap: 10 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
            {t("autoTasks.actions")}
          </Text>
          {primaryActions.map((action) => (
            action.id === "redraft" ? (
              <View key={action.id} style={{ gap: 8 }}>
                {redraftInputOpen && (
                  <ImeSafeTextInput
                    testID="auto-tasks-redraft-input"
                    accessibilityLabel={t("autoTasks.noteLabel")}
                    placeholder={t("autoTasks.noteLabel")}
                    initialValue={redraftNote}
                    resetRevision={0}
                    multiline
                    maxLength={action.input?.maxLength ?? 2_000}
                    onChangeText={(value) => setRedraftNote(value)}
                    style={{
                      minHeight: 100,
                      maxHeight: 180,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      borderRadius: 10,
                      padding: 12,
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface1,
                      fontSize: 14,
                    }}
                    placeholderTextColor={theme.colors.foregroundMuted}
                  />
                )}
                <ActionButton
                  testID="auto-tasks-action-redraft"
                  label={localizedActionLabel(t, action)}
                  theme={theme}
                  disabled={previewMutation.isPending}
                  accessibilityLabel={t("autoTasks.actionA11y", { action: localizedActionLabel(t, action) })}
                  onPress={() => {
                    if (!redraftInputOpen) {
                      setRedraftInputOpen(true);
                      return;
                    }
                    previewMutation.mutate({ item, action });
                  }}
                />
              </View>
            ) : (
              <ActionButton
                key={action.id}
                testID={`auto-tasks-action-${action.id}`}
                label={localizedActionLabel(t, action)}
                theme={theme}
                disabled={!action.enabled || previewMutation.isPending}
                accessibilityLabel={action.disabledReason || t("autoTasks.actionA11y", { action: localizedActionLabel(t, action) })}
                onPress={() => previewMutation.mutate({ item, action })}
              />
            )
          ))}
          <ActionButton
            testID="auto-tasks-more-actions"
            label={moreActions ? t("autoTasks.lessActions") : t("autoTasks.moreActions")}
            theme={theme}
            onPress={() => setMoreActions((current) => !current)}
          />
          {moreActions && overflowActions.map((action) => (
            <View key={action.id} style={{ gap: 4 }}>
              <ActionButton
                testID={`auto-tasks-action-${action.id}`}
                label={action.enabled
                  ? localizedActionLabel(t, action)
                  : `${localizedActionLabel(t, action)} · ${t("autoTasks.disabled")}`}
                theme={theme}
                danger={action.irreversible}
                disabled={!action.enabled || previewMutation.isPending}
                accessibilityLabel={action.disabledReason || t("autoTasks.actionA11y", { action: localizedActionLabel(t, action) })}
                onPress={() => previewMutation.mutate({ item, action })}
              />
              {!action.enabled && action.disabledReason && (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingHorizontal: 4 }}>
                  {action.disabledReason}
                </Text>
              )}
            </View>
          ))}
          {actionError && (
            <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{actionError}</Text>
          )}
        </View>
      </ScrollView>
    );
  }

  if (!data && snapshotQuery.isPending) {
    return (
      <View
        testID="auto-tasks-loading"
        style={[pageStyle, { alignItems: "center", justifyContent: "center", padding: 20 }]}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
          {t("autoTasks.loading")}
        </Text>
      </View>
    );
  }

  if (!snapshot) {
    const message = data?.errorMessage
      || (snapshotQuery.error instanceof Error ? snapshotQuery.error.message : t("autoTasks.unavailable"));
    return (
      <View
        testID="auto-tasks-unavailable"
        style={[pageStyle, { padding: 20, gap: 16 }]}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>
          {t("autoTasks.unavailable")}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{message}</Text>
        <ActionButton label={t("autoTasks.retry")} theme={theme} onPress={() => void handleRefresh()} />
      </View>
    );
  }

  const attentionItems = snapshot.attentionItems;
  const tasks = snapshot.tasks;
  const mainTasks = tasks.filter((task) => task.placement === "main");
  const endedTasks = tasks.filter((task) => task.placement === "ended");
  const shelfTasks = tasks.filter((task) => task.placement === "shelf");

  return (
    <ScrollView
      testID="auto-tasks-home"
      style={pageStyle}
      contentContainerStyle={{ padding: layout.compact ? 12 : 20, gap: 14, paddingBottom: 32 }}
    >
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700", flex: 1 }}>
            {t("autoTasks.title")}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("autoTasks.refresh")}
            onPress={() => void handleRefresh()}
            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="RefreshCw" size={18} color={theme.colors.accent} />
          </Pressable>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {snapshot.host.displayName} · {displayTime(snapshot.generatedAt, "")}
          {data?.sourceState === "stale" ? ` · ${t("autoTasks.stale")}` : ""}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <HealthPill label={t("autoTasks.tasks")} health={snapshot.health.tasks} theme={theme} />
          <HealthPill label={t("autoTasks.presentation")} health={snapshot.health.presentation} theme={theme} />
          <HealthPill label={t("autoTasks.push")} health={snapshot.health.push} theme={theme} />
          <HealthPill label={t("autoTasks.watchdog")} health={snapshot.health.watchdog} theme={theme} />
        </View>
      </View>

      {(snapshot.health.presentation !== "ok" || snapshot.health.overall !== "ok" || data?.sourceState === "stale") && (
        <View
          testID="auto-tasks-health-banner"
          accessibilityLabel={t("autoTasks.degradedTitle")}
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface1,
            padding: 12,
            gap: 4,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: 14, fontWeight: "700" }}>
            {t("autoTasks.degradedTitle")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {data?.sourceState === "stale" ? data.errorMessage : t("autoTasks.availableData")}
          </Text>
        </View>
      )}

      <View
        style={{
          flexDirection: "row",
          minHeight: 46,
          borderRadius: 12,
          backgroundColor: theme.colors.surface1,
          padding: 4,
          gap: 4,
        }}
      >
        {([
          ["attention", `${t("autoTasks.needsAction")} (${attentionItems.length})`],
          ["all", `${t("autoTasks.allTasks")} (${tasks.length})`],
        ] as const).map(([id, label]) => (
          <Pressable
            key={id}
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === id }}
            onPress={() => switchTab(id)}
            testID={`auto-tasks-tab-${id}`}
            style={{
              flex: 1,
              minHeight: 44,
              borderRadius: 9,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: tab === id ? theme.colors.accent : "transparent",
            }}
          >
            <Text
              style={{
                color: tab === id ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                fontSize: 14,
                fontWeight: "700",
              }}
            >
              {label}
            </Text>
          </Pressable>
        ))}
      </View>

      {tab === "attention" ? (
        attentionItems.length > 0 ? (
          <View style={{ gap: 10 }}>
            {attentionItems.map((item) => (
              <AttentionCard
                key={item.id}
                item={item}
                theme={theme}
                onOpen={() => setRoute({ kind: "item", itemId: item.id })}
              />
            ))}
          </View>
        ) : (
          <View testID="auto-tasks-empty-attention" style={{ paddingVertical: 28, alignItems: "center" }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
              {t("autoTasks.noItems")}
            </Text>
          </View>
        )
      ) : (
        tasks.length > 0 ? (
          <View style={{ gap: 12 }}>
            {mainTasks.map((task) => (
              <TaskCard
                key={task.id}
                task={task}
                theme={theme}
                onOpen={() => setRoute({ kind: "task", taskId: task.id })}
              />
            ))}
            {endedTasks.length > 0 && (
              <View style={{ gap: 10 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "700" }}>
                  {t("autoTasks.allTasks")} · {endedTasks.length}
                </Text>
                {endedTasks.map((task) => (
                  <TaskCard key={task.id} task={task} theme={theme} onOpen={() => setRoute({ kind: "task", taskId: task.id })} />
                ))}
              </View>
            )}
            {shelfTasks.length > 0 && (
              <View style={{ gap: 8 }}>
                <ActionButton
                  testID="auto-tasks-shelf-toggle"
                  label={`${shelfExpanded ? "−" : "+"} ${shelfTasks.length}`}
                  theme={theme}
                  onPress={() => setShelfExpanded((current) => !current)}
                />
                {shelfExpanded && shelfTasks.map((task) => (
                  <TaskCard key={task.id} task={task} theme={theme} onOpen={() => setRoute({ kind: "task", taskId: task.id })} />
                ))}
              </View>
            )}
          </View>
        ) : (
          <Text testID="auto-tasks-empty-tasks" style={{ color: theme.colors.foregroundMuted, padding: 24 }}>
            {t("autoTasks.noTasks")}
          </Text>
        )
      )}
    </ScrollView>
  );
}

export function AutoTasksScreen(props: PluginScreenProps) {
  return <AutoTasksView {...props} />;
}

export function AutoTasksPanel(props: PluginWorkspacePanelProps) {
  return <AutoTasksView {...props} />;
}
