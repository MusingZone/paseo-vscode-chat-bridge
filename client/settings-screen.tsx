import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  getBridgeSettingsRpc,
  getUiStateRpc,
  saveBridgeSettingsRpc,
  saveUiStateRpc,
  type BridgeSettingsSnapshot,
  type LandscapeKeyboardMode,
  type MobileDensity,
  type ModelOption,
} from "../shared/contracts";
import { findHostDefaultEligibleModel, isPolicyBlockedModelId } from "../shared/formatters";
import { useBridgeTranslation } from "./i18n";
import { isVisibleStandaloneTierDuplicate, modelThinkingLabel } from "./model-picker";
import { DEFAULT_MOBILE_DENSITY, normalizeMobileDensity } from "./mobile-density";
import {
  DEFAULT_LANDSCAPE_KEYBOARD_MODE,
  normalizeLandscapeKeyboardMode,
} from "./landscape-keyboard";
import {
  MODEL_CATALOG_DAILY_REFRESH_MS,
  summarizeModelCatalog,
  useModelCatalogAutoRefresh,
} from "./model-catalog-sync";
import { useOperationToast as useToast } from "./operation-toast";

const AUTO_MODEL_VALUE = "__auto__";
const NATIVE_THINKING_VALUE = "__native__";

let archivedChatsOpener: (() => void) | null = null;

export function setArchivedChatsOpener(opener: (() => void) | null): () => void {
  const previous = archivedChatsOpener;
  archivedChatsOpener = opener;
  return () => {
    if (archivedChatsOpener === opener) archivedChatsOpener = previous;
  };
}

export function parseBlockedModelsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function VscodeBridgeSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useBridgeTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchSettings = useRpc(getBridgeSettingsRpc);
  const saveSettingsRpc = useRpc(saveBridgeSettingsRpc);
  const fetchUiState = useRpc(getUiStateRpc);
  const saveUiState = useRpc(saveUiStateRpc);

  const settingsQuery = useQuery({
    queryKey: ["vsc-bridge-settings"],
    queryFn: () => fetchSettings({}),
    staleTime: 10_000,
    retry: false,
    refetchInterval: MODEL_CATALOG_DAILY_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
  useModelCatalogAutoRefresh({
    enabled: true,
    refetch: settingsQuery.refetch,
  });
  const uiStateQuery = useQuery({
    queryKey: ["vsc-mobile-ui-preferences"],
    queryFn: () => fetchUiState({}),
    staleTime: 60_000,
    retry: false,
  });

  const [selectedModelVal, setSelectedModelVal] = useState<string>(AUTO_MODEL_VALUE);
  const [selectedThinkingVal, setSelectedThinkingVal] = useState<string>(NATIVE_THINKING_VALUE);
  const [selectedMobileDensity, setSelectedMobileDensity] =
    useState<MobileDensity>(DEFAULT_MOBILE_DENSITY);
  const [mobileDensityDirty, setMobileDensityDirty] = useState(false);
  const [selectedLandscapeKeyboardMode, setSelectedLandscapeKeyboardMode] =
    useState<LandscapeKeyboardMode>(DEFAULT_LANDSCAPE_KEYBOARD_MODE);
  const [landscapeKeyboardDirty, setLandscapeKeyboardDirty] = useState(false);
  const [blockedModelsText, setBlockedModelsText] = useState<string>("");
  const [notifyOnStall, setNotifyOnStall] = useState<boolean>(true);
  const [notifyOnComplete, setNotifyOnComplete] = useState<boolean>(false);
  const [enableDesktopNotifications, setEnableDesktopNotifications] = useState<boolean>(false);
  const [dirty, setDirty] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const blockedInputRef = useRef<SettingsInputHandle | null>(null);
  const hydratedStampRef = useRef<number>(0);
  const hydratedDensityRef = useRef(false);
  const hydratedLandscapeKeyboardRef = useRef(false);

  const applySnapshotToForm = useCallback((snap: BridgeSettingsSnapshot) => {
    setSelectedModelVal(snap.defaultModel ?? AUTO_MODEL_VALUE);
    setSelectedThinkingVal(snap.defaultThinking ?? NATIVE_THINKING_VALUE);
    const joinedBlocked = snap.blockedModels.join(", ");
    setBlockedModelsText(joinedBlocked);
    blockedInputRef.current?.replaceText?.(joinedBlocked);
    setNotifyOnStall(snap.notifyOnStall);
    setNotifyOnComplete(snap.notifyOnComplete === true);
    setEnableDesktopNotifications(snap.enablePaseoDesktopNotifications);
    setDirty(false);
    setSaveError(null);
  }, []);

  useEffect(() => {
    const data = settingsQuery.data;
    if (!data) return;
    const stamp = settingsQuery.dataUpdatedAt || 1;
    if (hydratedStampRef.current === stamp || (hydratedStampRef.current > 0 && dirty)) {
      return;
    }
    hydratedStampRef.current = stamp;
    applySnapshotToForm(data);
  }, [settingsQuery.data, settingsQuery.dataUpdatedAt, dirty, applySnapshotToForm]);
  useEffect(() => {
    if (!uiStateQuery.data || hydratedDensityRef.current || mobileDensityDirty) return;
    hydratedDensityRef.current = true;
    setSelectedMobileDensity(normalizeMobileDensity(uiStateQuery.data.state?.mobileDensity));
  }, [uiStateQuery.data, mobileDensityDirty]);
  useEffect(() => {
    if (
      !uiStateQuery.data ||
      hydratedLandscapeKeyboardRef.current ||
      landscapeKeyboardDirty
    ) {
      return;
    }
    hydratedLandscapeKeyboardRef.current = true;
    setSelectedLandscapeKeyboardMode(
      normalizeLandscapeKeyboardMode(
        uiStateQuery.data.state?.landscapeKeyboardMode,
      ),
    );
  }, [uiStateQuery.data, landscapeKeyboardDirty]);

  const snapshot = settingsQuery.data ?? null;
  const modelCatalogHint = useMemo(() => {
    if (!snapshot?.modelCatalog) return t("settings.refreshHint");
    const summary = summarizeModelCatalog(snapshot.modelCatalog);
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
  }, [snapshot?.modelCatalog, t]);
  const parsedBlocked = useMemo(
    () => parseBlockedModelsInput(blockedModelsText),
    [blockedModelsText],
  );
  const activeBlockedRules = useMemo(
    () =>
      snapshot?.blockedModelsEnvOverride
        ? snapshot.effectiveBlockedModels
        : parsedBlocked,
    [snapshot?.blockedModelsEnvOverride, snapshot?.effectiveBlockedModels, parsedBlocked],
  );

  const eligibleModels: ModelOption[] = useMemo(() => {
    const all = snapshot?.models ?? [];
    return all.filter((m) => !isPolicyBlockedModelId(m.id, activeBlockedRules, m.name));
  }, [snapshot?.models, activeBlockedRules]);

  const visibleEligibleModels = useMemo(
    () => eligibleModels.filter((model) => !model.hiddenInVscode),
    [eligibleModels],
  );

  const liveAutoDefaultModel = useMemo(() => {
    const serverDefaultId =
      snapshot?.automaticDefaultModel?.trim().toLowerCase() ||
      snapshot?.defaultModelEnvOverride?.trim().toLowerCase() ||
      snapshot?.hostDefaultModel?.trim().toLowerCase() ||
      "";
    if (serverDefaultId) {
      const matched = visibleEligibleModels.find((m) => m.id.toLowerCase() === serverDefaultId);
      if (matched) return matched;
    }
    const hostDefaultId = snapshot?.hostDefaultModel?.trim().toLowerCase();
    const hostDefault = visibleEligibleModels.find((m) => m.id.toLowerCase() === hostDefaultId);
    return hostDefault ?? findHostDefaultEligibleModel(visibleEligibleModels, activeBlockedRules);
  }, [
    snapshot?.automaticDefaultModel,
    snapshot?.defaultModelEnvOverride,
    snapshot?.hostDefaultModel,
    visibleEligibleModels,
    activeBlockedRules,
  ]);

  const rawSelectedModelObj: ModelOption | null = useMemo(() => {
    if (selectedModelVal === AUTO_MODEL_VALUE) return null;
    const lower = selectedModelVal.toLowerCase();
    return (snapshot?.models ?? []).find((m) => m.id.toLowerCase() === lower) ?? null;
  }, [selectedModelVal, snapshot?.models]);

  const effectiveSelectedModelObj: ModelOption | null = useMemo(() => {
    if (selectedModelVal === AUTO_MODEL_VALUE) {
      return liveAutoDefaultModel;
    }
    const lower = selectedModelVal.toLowerCase();
    return eligibleModels.find((m) => m.id.toLowerCase() === lower) ?? null;
  }, [selectedModelVal, liveAutoDefaultModel, eligibleModels]);

  const modelWarning = useMemo(() => {
    if (selectedModelVal === AUTO_MODEL_VALUE) return null;
    if (isPolicyBlockedModelId(selectedModelVal, activeBlockedRules, rawSelectedModelObj?.name ?? "")) {
      return t("settings.defaultModelBlocked", { model: selectedModelVal });
    }
    if (snapshot?.connected && !effectiveSelectedModelObj) {
      return t("settings.defaultModelUnavailable", { model: selectedModelVal });
    }
    return null;
  }, [selectedModelVal, activeBlockedRules, rawSelectedModelObj?.name, snapshot?.connected, effectiveSelectedModelObj, t]);

  const modelOptions = useMemo(() => {
    const autoLabel = liveAutoDefaultModel
      ? t("settings.defaultModelAutoWithValue", { model: liveAutoDefaultModel.id })
      : t("settings.defaultModelAutoPlain");
    const opts: Array<{ label: string; value: string }> = [
      { label: autoLabel, value: AUTO_MODEL_VALUE },
    ];
    const seen = new Set<string>([AUTO_MODEL_VALUE]);
    for (const m of eligibleModels) {
      const key = m.id.toLowerCase();
      if (
        (m.hiddenInVscode || isVisibleStandaloneTierDuplicate(m, eligibleModels)) &&
        key !== selectedModelVal.toLowerCase()
      ) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      const label = m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id;
      opts.push({ label, value: m.id });
    }
    if (
      selectedModelVal !== AUTO_MODEL_VALUE &&
      !seen.has(selectedModelVal.toLowerCase())
    ) {
      opts.push({ label: selectedModelVal, value: selectedModelVal });
    }
    return opts;
  }, [eligibleModels, liveAutoDefaultModel, selectedModelVal, t]);

  const thinkingOptions = useMemo(() => {
    const automaticModelId = snapshot?.automaticDefaultModel?.trim().toLowerCase();
    const automaticModelMatches = !automaticModelId ||
      automaticModelId === effectiveSelectedModelObj?.id.toLowerCase();
    const nativeTier =
      selectedModelVal === AUTO_MODEL_VALUE && automaticModelMatches
        ? (snapshot?.automaticDefaultThinking ??
           snapshot?.effectiveDefaultThinking ??
           effectiveSelectedModelObj?.defaultThinking ??
           null)
        : (effectiveSelectedModelObj?.defaultThinking ?? null);
    const nativeLabel = nativeTier
      ? t("settings.defaultThinkingNativeWithValue", {
          tier: effectiveSelectedModelObj
            ? modelThinkingLabel(effectiveSelectedModelObj, nativeTier)
            : nativeTier,
        })
      : t("settings.defaultThinkingNativePlain");
    const opts: Array<{ label: string; value: string }> = [
      { label: nativeLabel, value: NATIVE_THINKING_VALUE },
    ];
    const levels = effectiveSelectedModelObj?.thinkingLevels ?? [];
    for (const lvl of levels) {
      opts.push({ label: effectiveSelectedModelObj ? modelThinkingLabel(effectiveSelectedModelObj, lvl) : lvl, value: lvl });
    }
    if (
      selectedThinkingVal !== NATIVE_THINKING_VALUE &&
      levels.length > 0 &&
      !levels.includes(selectedThinkingVal)
    ) {
      opts.push({ label: selectedThinkingVal, value: selectedThinkingVal });
    }
    return opts;
  }, [
    effectiveSelectedModelObj,
    selectedModelVal,
    selectedThinkingVal,
    snapshot?.automaticDefaultModel,
    snapshot?.automaticDefaultThinking,
    snapshot?.effectiveDefaultThinking,
    t,
  ]);

  const thinkingError = useMemo(() => {
    if (selectedThinkingVal === NATIVE_THINKING_VALUE) return null;
    if (!effectiveSelectedModelObj) return null;
    if (
      effectiveSelectedModelObj.thinkingLevels.length === 0 ||
      !effectiveSelectedModelObj.thinkingLevels.includes(selectedThinkingVal)
    ) {
      return t("settings.validationUnsupportedTier", {
        tier: selectedThinkingVal,
        model: effectiveSelectedModelObj.id,
      });
    }
    return null;
  }, [selectedThinkingVal, effectiveSelectedModelObj, t]);

  const saveMutation = useMutation({
    mutationFn: async (payload: {
      defaultModel: string | null;
      defaultThinking: string | null;
      blockedModels: string[];
      notifyOnStall: boolean;
      notifyOnComplete?: boolean;
      enablePaseoDesktopNotifications: boolean;
      mobileDensity: MobileDensity;
      landscapeKeyboardMode: LandscapeKeyboardMode;
    }) => {
      const { mobileDensity, landscapeKeyboardMode, ...settingsPayload } = payload;
      const [settingsResult, densityResult] = await Promise.all([
        saveSettingsRpc(settingsPayload),
        saveUiState({ mobileDensity, landscapeKeyboardMode }),
      ]);
      if (!densityResult.saved) {
        throw new Error(densityResult.error || "Failed to save interface density");
      }
      queryClient.setQueryData(
        ["vsc-mobile-ui-preferences"],
        (previous: Awaited<ReturnType<typeof fetchUiState>> | undefined) =>
          previous
            ? {
                ...previous,
                state: {
                  ...previous.state,
                  mobileDensity,
                  landscapeKeyboardMode,
                },
              }
            : previous,
      );
      return settingsResult;
    },
    onSuccess: (res) => {
      if (!res.saved) {
        setSaveError(res.error || "Failed to save settings");
        toast.error(res.error || "Failed to save settings");
        return;
      }
      if (res.settings) {
        hydratedStampRef.current = Date.now();
        applySnapshotToForm(res.settings);
        queryClient.setQueryData(["vsc-bridge-settings"], res.settings);
      } else {
        setDirty(false);
        setSaveError(null);
      }
      setMobileDensityDirty(false);
      setLandscapeKeyboardDirty(false);
      void queryClient.invalidateQueries({ queryKey: ["vsc-compose-options"] });
      toast.show(t("settings.savedToast"), { variant: "success" });
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setSaveError(msg);
      toast.error(msg);
    },
  });

  const handleSave = useCallback(() => {
    const nextDefaultModel = selectedModelVal === AUTO_MODEL_VALUE ? null : selectedModelVal.trim();
    const nextDefaultThinking =
      selectedThinkingVal === NATIVE_THINKING_VALUE ? null : selectedThinkingVal.trim().toLowerCase();

    if (
      nextDefaultModel &&
      isPolicyBlockedModelId(nextDefaultModel, activeBlockedRules, rawSelectedModelObj?.name ?? "")
    ) {
      setSaveError(t("settings.validationBlockedDefault", { model: nextDefaultModel }));
      return;
    }
    if (
      nextDefaultThinking &&
      effectiveSelectedModelObj &&
      !effectiveSelectedModelObj.thinkingLevels.includes(nextDefaultThinking)
    ) {
      setSaveError(
        t("settings.validationUnsupportedTier", {
          tier: nextDefaultThinking,
          model: effectiveSelectedModelObj.id,
        }),
      );
      return;
    }

    setSaveError(null);
    saveMutation.mutate({
      defaultModel: nextDefaultModel,
      defaultThinking: nextDefaultThinking,
      blockedModels: parsedBlocked,
      notifyOnStall,
      notifyOnComplete,
      enablePaseoDesktopNotifications: enableDesktopNotifications,
      mobileDensity: selectedMobileDensity,
      landscapeKeyboardMode: selectedLandscapeKeyboardMode,
    });
  }, [
    selectedModelVal,
    selectedThinkingVal,
    activeBlockedRules,
    rawSelectedModelObj?.name,
    effectiveSelectedModelObj,
    parsedBlocked,
    notifyOnStall,
    notifyOnComplete,
    enableDesktopNotifications,
    selectedMobileDensity,
    selectedLandscapeKeyboardMode,
    saveMutation,
    t,
  ]);

  const handleResetToHostDefault = useCallback(() => {
    setSelectedModelVal(AUTO_MODEL_VALUE);
    setSelectedThinkingVal(NATIVE_THINKING_VALUE);
    setSaveError(null);
    saveMutation.mutate({
      defaultModel: null,
      defaultThinking: null,
      blockedModels: parsedBlocked,
      notifyOnStall,
      notifyOnComplete,
      enablePaseoDesktopNotifications: enableDesktopNotifications,
      mobileDensity: selectedMobileDensity,
      landscapeKeyboardMode: selectedLandscapeKeyboardMode,
    });
  }, [
    parsedBlocked,
    notifyOnStall,
    notifyOnComplete,
    enableDesktopNotifications,
    selectedMobileDensity,
    selectedLandscapeKeyboardMode,
    saveMutation,
  ]);

  if (settingsQuery.isLoading && !snapshot) {
    return (
      <View style={{ flex: 1, padding: 16 }} testID="vsc-settings-loading">
        <Loading />
      </View>
    );
  }

  if (settingsQuery.isError && !snapshot) {
    const msg =
      settingsQuery.error instanceof Error
        ? settingsQuery.error.message
        : String(settingsQuery.error || "Unknown error");
    return (
      <View style={{ flex: 1, padding: 16, gap: 12 }} testID="vsc-settings-error">
        <SettingsCard>
          <SettingsAction
            label={t("settings.loadError", { error: msg })}
            actionLabel={t("settings.retryAction")}
            onPress={() => {
              void settingsQuery.refetch();
            }}
            testID="vsc-settings-retry"
          />
        </SettingsCard>
      </View>
    );
  }

  const pushStatusText =
    snapshot?.pushStatus === "custom"
      ? t("settings.pushStatusCustom")
      : snapshot?.pushStatus === "off"
        ? t("settings.pushStatusOff")
        : t("settings.pushStatusAuto");
  const pushHealth = snapshot?.pushHealth;
  const pushHealthHints: string[] = [];
  if (pushHealth?.state === "disabled") {
    pushHealthHints.push(t("settings.pushHealthDisabled"));
  } else if (pushHealth?.state === "error" || pushHealth?.state === "unavailable") {
    if (pushHealth.warningCodes.includes("health_probe_unsupported")) {
      pushHealthHints.push(t("settings.pushHealthProbeUnsupported"));
    } else if (pushHealth.warningCodes.includes("no_token")) {
      pushHealthHints.push(t("settings.pushHealthNoToken"));
    } else {
      pushHealthHints.push(t("settings.pushHealthProbeFailed"));
    }
  } else if (pushHealth) {
    if (
      pushHealth.warningCodes.includes("subscription_expired") ||
      pushHealth.subscriptionExpired
    ) {
      const expires = pushHealth.subscriptionExpiresAt
        ? new Date(pushHealth.subscriptionExpiresAt).toLocaleString()
        : "—";
      pushHealthHints.push(t("settings.pushHealthExpired", { expires }));
    }
    if (
      pushHealth.warningCodes.includes("live_subscription_missing") ||
      pushHealth.warningCodes.includes("subscription_expiry_unknown")
    ) {
      pushHealthHints.push(t("settings.pushHealthRegistrationUnknown"));
    }
    if (pushHealth.warningCodes.includes("no_token") || pushHealth.tokenCount === 0) {
      pushHealthHints.push(t("settings.pushHealthNoToken"));
    }
    if (
      pushHealth.warningCodes.includes("notifications_disabled") ||
      pushHealth.warningCodes.includes("plugin_notifications_disabled") ||
      pushHealth.warningCodes.includes("plugin_muted") ||
      pushHealth.notificationsEnabled === false ||
      pushHealth.pluginNotificationsEnabled === false ||
      pushHealth.pluginMuted
    ) {
      pushHealthHints.push(t("settings.pushHealthPreferences"));
    }
    if (
      pushHealth.warningCodes.includes("device_preferences_unknown") ||
      pushHealth.warningCodes.includes("plugin_preferences_unknown")
    ) {
      pushHealthHints.push(t("settings.pushHealthPreferencesUnknown"));
    }
    if (pushHealth.pendingCount > 0) {
      pushHealthHints.push(
        t("settings.pushHealthPending", { count: pushHealth.pendingCount }),
      );
    }
    if (
      pushHealth.warningCodes.includes("recent_failure") ||
      pushHealth.lastReceipt === "error"
    ) {
      pushHealthHints.push(t("settings.pushHealthRecentFailure"));
    }
    if (
      pushHealth.warningCodes.includes("receipt_pending") ||
      pushHealth.lastReceipt === "pending"
    ) {
      pushHealthHints.push(t("settings.pushHealthReceiptPending"));
    }
    if (pushHealthHints.length === 0 && pushHealth.state === "healthy") {
      const last = pushHealth.lastAcceptedAt
        ? ` · ${new Date(pushHealth.lastAcceptedAt).toLocaleString()}`
        : "";
      pushHealthHints.push(
        t("settings.pushHealthHealthy", {
          tokens: pushHealth.tokenCount,
          last,
        }),
      );
    }
    if (
      pushHealthHints.length === 0 &&
      pushHealth.state === "warning"
    ) {
      pushHealthHints.push(t("settings.pushHealthProbeFailed"));
    }
  }
  if (pushHealth) {
    pushHealthHints.push(t("settings.pushHealthDisplayBoundary"));
  }

  const defaultModelHintParts = [t("settings.defaultModelHint")];
  if (snapshot?.modelPreferencesWarning) {
    defaultModelHintParts.push(snapshot.modelPreferencesWarning);
  }
  if (snapshot?.defaultModelEnvOverride && selectedModelVal === AUTO_MODEL_VALUE) {
    defaultModelHintParts.push(
      t("settings.defaultModelEnvHint", { model: snapshot.defaultModelEnvOverride }),
    );
  }

  const blockedHintParts = [t("settings.blockedModelsHint")];
  if (snapshot?.blockedModelsEnvOverride) {
    blockedHintParts.push(
      t("settings.blockedModelsEnvNotice", {
        rules: snapshot.effectiveBlockedModels.join(", ") || "(none)",
      }),
    );
  }

  const hasModelThinkingSupport = Boolean(
    effectiveSelectedModelObj && effectiveSelectedModelObj.thinkingLevels.length > 0,
  );

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 20, paddingBottom: 40 }}
      testID="vsc-settings-screen"
    >
      <View
        style={{
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: snapshot?.connected ? theme.colors.border : theme.colors.statusWarning,
          backgroundColor: theme.colors.surface1,
        }}
        testID="vsc-settings-host-status"
      >
        <Text
          style={{
            color: snapshot?.connected ? theme.colors.foreground : theme.colors.statusWarning,
            fontSize: 13,
            fontWeight: "600",
          }}
        >
          {snapshot?.connected
            ? t("settings.hostConnected", { provider: snapshot.provider })
            : t("settings.hostOffline", { error: snapshot?.hostError || "offline" })}
        </Text>
      </View>

      <SettingsSection title={t("settings.sectionNewChat")} testID="vsc-settings-new-chat-section">
        <SettingsCard>
          <SettingsSelect
            label={t("settings.defaultModelLabel")}
            hint={defaultModelHintParts.join(" ")}
            error={modelWarning}
            value={selectedModelVal}
            options={modelOptions}
            onValueChange={(val) => {
              setSelectedModelVal(val);
              setDirty(true);
              setSaveError(null);
              // Clear incompatible explicit tier cleanly when switching default model
              const nextModel =
                val === AUTO_MODEL_VALUE
                  ? liveAutoDefaultModel
                  : eligibleModels.find((m) => m.id.toLowerCase() === val.toLowerCase()) ?? null;
              if (
                selectedThinkingVal !== NATIVE_THINKING_VALUE &&
                nextModel &&
                !nextModel.thinkingLevels.includes(selectedThinkingVal)
              ) {
                setSelectedThinkingVal(NATIVE_THINKING_VALUE);
              }
            }}
            testID="vsc-settings-default-model"
          />

          {hasModelThinkingSupport || !snapshot?.connected ? (
            <SettingsSelect
              label={t("settings.defaultThinkingLabel")}
              hint={t("settings.defaultThinkingHint")}
              error={thinkingError}
              value={selectedThinkingVal}
              options={thinkingOptions}
              onValueChange={(val) => {
                setSelectedThinkingVal(val);
                setDirty(true);
                setSaveError(null);
              }}
              testID="vsc-settings-default-thinking"
            />
          ) : (
            <SettingsRow
              label={t("settings.defaultThinkingLabel")}
              hint={t("settings.defaultThinkingUnsupported")}
              testID="vsc-settings-thinking-unsupported"
            />
          )}

          <SettingsAction
            label={t("settings.resetDefaultLabel")}
            hint={t("settings.resetDefaultHint")}
            actionLabel={t("settings.resetDefaultAction")}
            disabled={saveMutation.isPending}
            onPress={handleResetToHostDefault}
            testID="vsc-settings-reset-default"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionAppearance")} testID="vsc-settings-appearance-section">
        <SettingsCard>
          <SettingsSelect
            label={t("settings.mobileDensityLabel")}
            hint={t("settings.mobileDensityHint")}
            value={selectedMobileDensity}
            options={[
              { label: t("settings.mobileDensityBalanced"), value: "balanced" },
              { label: t("settings.mobileDensityCompact"), value: "compact" },
              { label: t("settings.mobileDensityConservative"), value: "conservative" },
            ]}
            onValueChange={(value) => {
              setSelectedMobileDensity(normalizeMobileDensity(value));
              setMobileDensityDirty(true);
              setDirty(true);
              setSaveError(null);
            }}
            testID="vsc-settings-mobile-density"
          />
          <SettingsSelect
            label={t("settings.landscapeKeyboardLabel")}
            hint={t("settings.landscapeKeyboardHint")}
            value={selectedLandscapeKeyboardMode}
            options={[
              {
                label: t("settings.landscapeKeyboardFocus"),
                value: "focus",
              },
              {
                label: t("settings.landscapeKeyboardCompact"),
                value: "compact",
              },
              {
                label: t("settings.landscapeKeyboardLegacy"),
                value: "legacy",
              },
            ]}
            onValueChange={(value) => {
              setSelectedLandscapeKeyboardMode(
                normalizeLandscapeKeyboardMode(value),
              );
              setLandscapeKeyboardDirty(true);
              setDirty(true);
              setSaveError(null);
            }}
            testID="vsc-settings-landscape-keyboard"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionFollowUp")} testID="vsc-settings-followup-section">
        <SettingsCard>
          <SettingsRow
            label={t("settings.followUpScopeLabel")}
            hint={t("settings.followUpScopeHint")}
          />
          <SettingsRow
            label={t("settings.followUpFallbackLabel")}
            hint={t("settings.followUpFallbackHint")}
          />
        </SettingsCard>
      </SettingsSection>

      {archivedChatsOpener ? (
        <SettingsSection title="对话收藏与归档" testID="vsc-settings-library-section">
          <SettingsCard>
            <SettingsAction
              label="已归档对话"
              hint="归档状态与 VS Code 原生同步；入口从主列表分类中收起，集中在此查看。"
              actionLabel="查看已归档"
              onPress={() => archivedChatsOpener?.()}
              testID="vsc-settings-open-archived"
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title={t("settings.sectionSafety")} testID="vsc-settings-safety-section">
        <SettingsCard>
          <SettingsInput
            ref={blockedInputRef}
            label={t("settings.blockedModelsLabel")}
            hint={blockedHintParts.join(" ")}
            initialValue={blockedModelsText}
            placeholder={t("settings.blockedModelsPlaceholder")}
            disabled={Boolean(snapshot?.blockedModelsEnvOverride)}
            onChangeText={(text) => {
              setBlockedModelsText(text);
              setDirty(true);
              setSaveError(null);
            }}
            testID="vsc-settings-blocked-models"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionNotifications")} testID="vsc-settings-notifications-section">
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.notifyOnStallLabel")}
            hint={t("settings.notifyOnStallHint")}
            value={notifyOnStall}
            onValueChange={(next) => {
              setNotifyOnStall(next);
              setDirty(true);
              setSaveError(null);
            }}
            testID="vsc-settings-notify-stall"
          />
          <SettingsSwitch
            label={t("settings.notifyOnCompleteLabel")}
            hint={t("settings.notifyOnCompleteHint")}
            value={notifyOnComplete}
            onValueChange={(next) => {
              setNotifyOnComplete(next);
              setDirty(true);
              setSaveError(null);
            }}
            testID="vsc-settings-notify-complete"
          />
          <SettingsSwitch
            label={t("settings.desktopNotifyLabel")}
            hint={t("settings.desktopNotifyHint")}
            value={enableDesktopNotifications}
            onValueChange={(next) => {
              setEnableDesktopNotifications(next);
              setDirty(true);
              setSaveError(null);
            }}
            testID="vsc-settings-desktop-notify"
          />
          <SettingsRow
            label={t("settings.pushStatusLabel")}
            hint={`${pushStatusText} · ${t("settings.pushStatusHint")}`}
            testID="vsc-settings-push-status"
          />
          {pushHealth ? (
            <SettingsRow
              label={t("settings.pushHealthLabel")}
              hint={pushHealthHints.join(" ")}
              testID="vsc-settings-push-health"
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsCard>
        <SettingsAction
          label={t("settings.saveLabel")}
          hint={t("settings.saveHint")}
          error={saveError}
          actionLabel={saveMutation.isPending ? t("settings.savingAction") : t("settings.saveAction")}
          disabled={saveMutation.isPending || Boolean(thinkingError)}
          onPress={handleSave}
          testID="vsc-settings-save"
        />
        <SettingsAction
          label={t("settings.refreshLabel")}
          hint={modelCatalogHint}
          actionLabel={t("settings.refreshAction")}
          disabled={settingsQuery.isFetching}
          onPress={() => {
            hydratedStampRef.current = 0;
            setDirty(false);
            void settingsQuery.refetch();
          }}
          testID="vsc-settings-refresh"
        />
        {snapshot?.modelCatalog ? (
          <SettingsRow
            label={t("settings.catalogStatusLabel")}
            hint={modelCatalogHint}
            testID="vsc-settings-model-catalog"
          />
        ) : null}
      </SettingsCard>
    </ScrollView>
  );
}
