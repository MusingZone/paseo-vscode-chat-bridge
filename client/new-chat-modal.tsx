import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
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
} from "react-native";
import {
  createChatRpc,
  getComposeDraftRpc,
  getComposeOptionsRpc,
  saveComposeDraftRpc,
  type ComposeDraft,
  type MobileDensity,
  type MessageAttachment,
  type ModelOption,
  type PreservedComposeDraft,
} from "../shared/contracts";
import { isPolicyBlockedModelId } from "../shared/formatters";
import { resolveRecommendedWorkspaceFolder } from "../shared/workspaces";
import { rememberedModelThinking, resolveNewChatModelAndThinking } from "./composer-model-policy";
import { useBridgeTranslation } from "./i18n";
import { buildModelPickerGroups, modelThinkingLabel } from "./model-picker";
import { DEFAULT_MOBILE_DENSITY } from "./mobile-density";
import { ModelCatalogDisclosure } from "./model-catalog-status";
import {
  areComposeDraftContentsEquivalent,
  bumpComposeDraftEditEpoch,
  cancelDebouncedComposeDraftSave,
  classifyDraftLoadError,
  clearComposeDraftStore,
  createComposeDraftSnapshot,
  DRAFT_LOAD_AUTO_RETRY_DELAYS_MS,
  enqueueSerializedComposeDraftSave,
  flushDebouncedComposeDraftSave,
  formatDraftLoadErrorMessage,
  getComposeDraftClearSeq,
  getComposeDraftEditEpoch,
  getComposeServerAckVersion,
  getMemoryComposeSaveWarning,
  hasPendingOrInFlightComposeDraftSave,
  isComposeDraftActiveNonEmpty,
  isComposeDraftNonEmpty,
  isDraftUnchangedSinceSubmit,
  mergeConflictingComposeDraftsLosslessly,
  nextUniqueSnapshotId,
  notifyComposeDraftExternalClear,
  recordComposeDraftClearSeq,
  recordComposeServerAckVersion,
  scheduleDebouncedComposeDraftSave,
  setMemoryComposeSaveWarning,
  shouldClearStaleDraftSaveWarningOnAuthoritativeGet,
  shouldDropStaleDraftGet,
  subscribeComposeDraftExternalClear,
  subscribeComposeDraftSaveSettled,
  subscribeMemoryComposeSaveWarning,
  type ClassifiedDraftLoadError,
  type ComposeDraftSaveWarning,
} from "./chat-draft-store";
import {
  DismissBackdrop,
  OverlayDismissRegion,
  useExclusiveOverlay,
  type BackPressHandler,
} from "./dismiss-layer";
import {
  computeNewChatPickerChromeHeight,
  computeOverlaySheetBottomOffset,
  computeOverlaySheetMetrics,
  resolveOverlayCompactChrome,
} from "./dropdown-layout";
import { ImeSafeTextInput, type ImeSafeTextInputHandle } from "./ime-text-input";
import {
  MODEL_CATALOG_DAILY_REFRESH_MS,
  summarizeModelCatalog,
  useModelCatalogAutoRefresh,
} from "./model-catalog-sync";
import { AttachmentPicker, defaultAttachmentPrompt } from "./attachment-picker";
import { useOperationToast as useToast } from "./operation-toast";
import {
  OutputTextLayoutBoundary,
  SelectableOutputText,
  useOutputTextScrollFreeze,
} from "./selectable-output-text";
import {
  revealFocusedInputInScrollView,
  resolveBottomSafeAreaPadding,
  resolveSoftKeyboardActive,
  useMeasuredKeyboardOffset,
} from "./keyboard-layout";
import { AnimatedCollapsiblePanel } from "./mobile-motion";
import { KeyboardDismissIcon } from "./keyboard-dismiss-icon";
import { useLatestRequestGuard, type RequestToken } from "./request-guard";
import { createClientRequestId, MIN_TOUCH_TARGET, MONO_FONT } from "./styles";

export interface CreatedChatInfo {
  resource: string;
  chatUri: string;
  title: string;
  model: string;
  folder: string;
  workspaceless?: boolean;
}

export interface NewChatModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginTheme;
  compact: boolean;
  mobileDensity?: MobileDensity;
  bottomInset?: number | null;
  preferredFolder?: string | null;
  onCreated: (created: CreatedChatInfo) => void;
  onDraftPresenceChange?: (hasDraft: boolean) => void;
  onRegisterBackHandler?: (handler: BackPressHandler | null) => void;
}

// Client-session memory mirror so reopening the compose view restores immediately
let memoryComposeDraft: ComposeDraft | null = null;
// Monotonic epoch incremented in useEffect each time the compose screen opens so React Query
// NEVER surfaces stale cached pre-submit draft data on reopen.
let composeDraftOpenEpoch = 0;
// Bounded idempotency map keyed by client requestId so the same initiated create request
// can NEVER invoke `vsc.chat.create` twice after succeeding.
const MAX_SETTLED_CREATE_RESULTS = 32;
const settledCreateResults = new Map<string, CreatedChatInfo>();

function recordSettledCreateResult(reqId: string, info: CreatedChatInfo): void {
  settledCreateResults.delete(reqId);
  settledCreateResults.set(reqId, info);
  while (settledCreateResults.size > MAX_SETTLED_CREATE_RESULTS) {
    const oldest = settledCreateResults.keys().next().value;
    if (oldest === undefined) break;
    settledCreateResults.delete(oldest);
  }
}

export function hasMemoryComposeDraft(): boolean {
  return isComposeDraftNonEmpty(memoryComposeDraft);
}

export function clearMemoryComposeDraft(): void {
  memoryComposeDraft = null;
  settledCreateResults.clear();
  clearComposeDraftStore();
}

export function syncMemoryComposeDraft(draft: ComposeDraft | null): void {
  // Programmatic mirror sync (e.g. cold-mount hydration) MUST NOT bump user-input edit epoch.
  memoryComposeDraft = draft && isComposeDraftNonEmpty(draft) ? draft : null;
}

type NewChatOverlayMap = {
  modelPicker: void;
  thinkingInfo: void;
  discardConfirm: "close" | "clear";
  confirmOverwriteRemote: void;
};

const NEW_CHAT_BACKDROP_KINDS: readonly (keyof NewChatOverlayMap)[] = [
  "modelPicker",
  "thinkingInfo",
];

/**
 * Full-screen in-shell compose view for creating native VS Code chats.
 *
 * Replaces the swipe-dismissable bottom-sheet Modal so scrolling on iPhone
 * never accidentally discards user input. Persists drafts (memory + daemon
 * local state) and prompts "放弃未发送的内容？" before discarding.
 */
export function NewChatComposer({
  open,
  onOpenChange,
  theme,
  compact,
  mobileDensity = DEFAULT_MOBILE_DENSITY,
  bottomInset = null,
  preferredFolder,
  onCreated,
  onDraftPresenceChange,
  onRegisterBackHandler,
}: NewChatModalProps) {
  const toast = useToast();
  const { t } = useBridgeTranslation();
  const queryClient = useQueryClient();
  const scrollViewRef = useRef<ScrollView>(null);
  const promptInputRef = useRef<ImeSafeTextInputHandle>(null);
  const outputScrollFreeze = useOutputTextScrollFreeze();
  const resetOutputScrollFreeze = outputScrollFreeze.reset;
  useEffect(() => {
    if (!open) resetOutputScrollFreeze();
  }, [open, resetOutputScrollFreeze]);
  const scrollYRef = useRef(0);
  const { width: rawWindowWidth, height: rawWindowHeight } = useWindowDimensions();
  const safeWindowWidth =
    Number.isFinite(rawWindowWidth) && rawWindowWidth > 0 ? rawWindowWidth : compact ? 390 : 960;
  const safeWindowHeight =
    Number.isFinite(rawWindowHeight) && rawWindowHeight > 0 ? rawWindowHeight : 760;
  const [bodyViewportHeight, setBodyViewportHeight] = useState(0);
  const [modelSearchFocused, setModelSearchFocused] = useState(false);
  const { containerRef, onContainerLayout, onInputFocus, keyboardVerticalOffset, keyboardVisible } =
    useMeasuredKeyboardOffset(compact);
  const fetchOptions = useRpc(getComposeOptionsRpc);
  const fetchDraft = useRpc(getComposeDraftRpc);
  const saveDraftRpc = useRpc(saveComposeDraftRpc);
  const createChat = useRpc(createChatRpc);

  const [step, setStep] = useState<"edit" | "confirm">("edit");
  const [cwd, setCwd] = useState(() => memoryComposeDraft?.cwd ?? "");
  const [workspaceless, setWorkspaceless] = useState(() => memoryComposeDraft?.workspaceless ?? false);
  const [folderQuery, setFolderQuery] = useState("");
  const [manualFolderMode, setManualFolderMode] = useState(false);
  const [allowWorktree, setAllowWorktree] = useState(false);
  const [title, setTitle] = useState(() => memoryComposeDraft?.title ?? "");
  const [prompt, setPrompt] = useState(() => memoryComposeDraft?.prompt ?? "");
  const [imageAttachments, setImageAttachments] = useState<MessageAttachment[]>([]);
  const [modelId, setModelId] = useState(() => memoryComposeDraft?.model ?? "");
  const [modelQuery, setModelQuery] = useState("");
  const [thinking, setThinking] = useState<string | null>(() => memoryComposeDraft?.thinking ?? null);
  const [preservedDrafts, setPreservedDrafts] = useState<PreservedComposeDraft[]>(
    () => memoryComposeDraft?.preservedDrafts ?? [],
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [modelFallbackNotice, setModelFallbackNotice] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string>(() => createClientRequestId("new"));
  const [initializedForOpen, setInitializedForOpen] = useState(false);
  const [draftHydrated, setDraftHydrated] = useState(() => Boolean(memoryComposeDraft));
  const [restoredBanner, setRestoredBanner] = useState(() => isComposeDraftActiveNonEmpty(memoryComposeDraft));
  const [draftSaveWarning, setDraftSaveWarning] = useState<ComposeDraftSaveWarning | null>(() =>
    getMemoryComposeSaveWarning(),
  );
  const [draftLoadError, setDraftLoadError] = useState<ClassifiedDraftLoadError | null>(null);
  const [draftLoadRetrying, setDraftLoadRetrying] = useState(false);
  const [isInputSelecting, setIsInputSelecting] = useState(false);

  // Separate revision counters for programmatic updates only (never bumped while typing)
  const [titleRev, setTitleRev] = useState(0);
  const [promptRev, setPromptRev] = useState(0);
  const [cwdRev, setCwdRev] = useState(0);
  const [folderQueryRev, setFolderQueryRev] = useState(0);
  const [modelQueryRev, setModelQueryRev] = useState(0);
  const [focusedFieldId, setFocusedFieldId] = useState<string | null>(null);
  const focusedFieldIdRef = useRef<string | null>(null);
  // Medium-2 & Medium-4: Keep useState initializer pure (zero module-global writes during render),
  // bind epoch to open state, and reset on close so reopening fires strictly 1 GET.
  const [draftOpenState, setDraftOpenState] = useState<{ open: boolean; epoch: number }>({
    open: false,
    epoch: 0,
  });
  const prevEpochOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = prevEpochOpenRef.current;
    prevEpochOpenRef.current = open;
    if (open && !wasOpen) {
      composeDraftOpenEpoch += 1;
      setDraftOpenState({ open: true, epoch: composeDraftOpenEpoch });
    } else if (!open && wasOpen) {
      setDraftOpenState({ open: false, epoch: 0 });
    }
  }, [open]);
  const draftOpenEpoch = draftOpenState.open ? draftOpenState.epoch : 0;

  const requestGuard = useLatestRequestGuard(`${open ? "1" : "0"}:${draftOpenEpoch}`);

  const onDraftPresenceChangeRef = useRef(onDraftPresenceChange);
  const liveActiveFieldsRef = useRef({
    title,
    prompt,
    cwd,
    workspaceless,
    model: modelId,
    thinking,
  });
  const preservedDraftsRef = useRef(preservedDrafts);
  const userTouchedDraftRef = useRef(false);
  const userTouchedThinkingRef = useRef(false);
  const blockedHydratedDraftModelRef = useRef<string | null>(null);
  const prevOpenRef = useRef(open);
  const openRef = useRef(open);
  const fetchDraftRef = useRef(fetchDraft);
  const draftLoadRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftLoadInFlightRef = useRef(false);
  const draftLoadErrorRef = useRef<ClassifiedDraftLoadError | null>(null);
  const runComposeDraftLoadRef = useRef<(opts?: { allowAutoRetry?: boolean; manual?: boolean }) => void>(() => {});
  const optionsDataRef = useRef<{ blockedModels?: string[]; models?: ModelOption[] }>({});
  const prevKeyboardVisibleRef = useRef(keyboardVisible);
  const keyboardVisibleRef = useRef(keyboardVisible);
  const modelSearchFocusedRef = useRef(false);
  const modelPickerKeyboardDismissedRef = useRef(false);
  const promptRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const schedulePromptInputReveal = useCallback((delayMs = 0) => {
    if (promptRevealTimerRef.current !== null) {
      clearTimeout(promptRevealTimerRef.current);
    }
    promptRevealTimerRef.current = setTimeout(() => {
      promptRevealTimerRef.current = null;
      revealFocusedInputInScrollView({
        input: promptInputRef.current,
        scrollView: scrollViewRef.current as
          | (ScrollView & {
              measureInWindow?: (
                callback: (x: number, y: number, width: number, height: number) => void,
              ) => void;
            })
          | null,
        currentScrollY: () => scrollYRef.current,
        comfortTopPx: compact ? 56 : 40,
        comfortBottomPx: compact ? 76 : 56,
      });
    }, Math.max(0, delayMs));
  }, [compact]);

  useEffect(() => {
    return () => {
      if (promptRevealTimerRef.current !== null) {
        clearTimeout(promptRevealTimerRef.current);
        promptRevealTimerRef.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    openRef.current = open;
    fetchDraftRef.current = fetchDraft;
    draftLoadErrorRef.current = draftLoadError;
    keyboardVisibleRef.current = keyboardVisible;
    onDraftPresenceChangeRef.current = onDraftPresenceChange;
    liveActiveFieldsRef.current = {
      title,
      prompt,
      cwd,
      workspaceless,
      model: modelId,
      thinking,
    };
    preservedDraftsRef.current = preservedDrafts;
  }, [
    open,
    fetchDraft,
    draftLoadError,
    keyboardVisible,
    onDraftPresenceChange,
    title,
    prompt,
    cwd,
    workspaceless,
    modelId,
    thinking,
    preservedDrafts,
  ]);

  useEffect(() => {
    const wasVisible = prevKeyboardVisibleRef.current;
    prevKeyboardVisibleRef.current = keyboardVisible;
    if (wasVisible && !keyboardVisible) {
      if (focusedFieldIdRef.current !== null) {
        focusedFieldIdRef.current = null;
        setFocusedFieldId(null);
      }
      modelSearchFocusedRef.current = false;
      setModelSearchFocused(false);
    } else if (
      keyboardVisible &&
      focusedFieldIdRef.current === "prompt"
    ) {
      schedulePromptInputReveal(120);
    }
  }, [keyboardVisible, schedulePromptInputReveal]);

  const dismissModelPickerKeyboardIfNeeded = useCallback(() => {
    if (focusedFieldIdRef.current !== null) return;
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

  const isKeyboardActive = resolveSoftKeyboardActive({
    keyboardVisible,
    inputFocused: focusedFieldId !== null || modelSearchFocused,
  });
  const handleBodyLayout = useCallback((e: LayoutChangeEvent) => {
    const h = e?.nativeEvent?.layout?.height;
    if (typeof h === "number" && Number.isFinite(h) && h > 0) {
      const rounded = Math.round(h);
      setBodyViewportHeight((prev) => (Math.abs(prev - rounded) < 1 ? prev : rounded));
    }
  }, []);

  const optionsQuery = useQuery({
    queryKey: ["vsc-compose-options", preferredFolder ?? ""],
    queryFn: () => fetchOptions({ workspaceHint: preferredFolder ?? undefined }),
    enabled: open,
    staleTime: 10_000,
    refetchInterval: MODEL_CATALOG_DAILY_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
  useModelCatalogAutoRefresh({
    enabled: open,
    refetch: optionsQuery.refetch,
  });
  const modelCatalogSummary = useMemo(() => {
    const catalog = optionsQuery.data?.modelCatalog;
    if (!catalog) return null;
    return summarizeModelCatalog(catalog);
  }, [optionsQuery.data?.modelCatalog]);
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

  useLayoutEffect(() => {
    optionsDataRef.current = {
      blockedModels: optionsQuery.data?.blockedModels,
      models: optionsQuery.data?.models,
    };
  }, [optionsQuery.data?.blockedModels, optionsQuery.data?.models]);

  const blockedModels = optionsQuery.data?.blockedModels ?? [];
  const eligibleModels = useMemo(() => {
    const raw = optionsQuery.data?.models ?? [];
    return raw.filter((m) => !isPolicyBlockedModelId(m.id, blockedModels, m.name));
  }, [optionsQuery.data, blockedModels]);

  const selectedModel: ModelOption | null = useMemo(
    () => eligibleModels.find((m) => m.id.toLowerCase() === modelId.toLowerCase()) ?? null,
    [eligibleModels, modelId],
  );

  const hostDisconnected =
    optionsQuery.data && !optionsQuery.data.connected ? optionsQuery.data.hostError : null;
  const isWaitingForInitialData = optionsQuery.isLoading || !draftHydrated;
  const isEditFormMounted =
    open &&
    step === "edit" &&
    !isWaitingForInitialData &&
    !optionsQuery.isError &&
    !hostDisconnected;
  const hasUnsavedContent = Boolean(title.length > 0 || prompt.length > 0);

  // Unified mutually-exclusive overlay & confirmation controller with centralized
  // availability guard (single source of truth for rendered overlays, DismissBackdrop,
  // and BackHandler): whenever the edit form unmounts (disconnect/error/loading/step
  // switch) or a model exposes thinking levels, unavailable overlays close & clear
  // immediately with zero ghost backdrops and zero later resurrection.
  const overlay = useExclusiveOverlay<NewChatOverlayMap>(`${open ? "1" : "0"}:${step}`, {
    enabled: open,
    backdropKinds: NEW_CHAT_BACKDROP_KINDS,
    availability: {
      modelPicker: isEditFormMounted,
      thinkingInfo:
        isEditFormMounted && Boolean(selectedModel && selectedModel.thinkingLevels.length === 0),
      discardConfirm: open && hasUnsavedContent,
      confirmOverwriteRemote:
        open && Boolean(draftSaveWarning && draftSaveWarning.kind !== "error"),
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
          focusedFieldIdRef.current === null &&
          (hadSearchFocus || keyboardVisibleRef.current)
        ) {
          Keyboard.dismiss();
        }
      }
    },
  });
  const {
    close: closeOverlay,
    dismissMatching: dismissOverlaysMatching,
    dismissAll: dismissAllOverlays,
  } = overlay;
  const modelPickerOpen = overlay.isOpen("modelPicker");
  const showThinkingInfo = overlay.isOpen("thinkingInfo");
  const discardMode = overlay.getPayload("discardConfirm");
  const confirmingOverwriteRemote = overlay.isOpen("confirmOverwriteRemote");
  const hasVisibleBackdrop = overlay.hasVisibleBackdrop;

  // Release scroll-lock if edit form unmounts (step switch, host disconnect, options error).
  useEffect(() => {
    if (!isEditFormMounted) {
      setIsInputSelecting(false);
    }
  }, [isEditFormMounted]);

  useEffect(() => {
    setDraftSaveWarning(getMemoryComposeSaveWarning());
    closeOverlay("confirmOverwriteRemote");
    return subscribeMemoryComposeSaveWarning((nextWarn) => {
      if (!requestGuard.isMounted()) return;
      setDraftSaveWarning(nextWarn);
      closeOverlay("confirmOverwriteRemote");
    });
  }, [closeOverlay, requestGuard]);

  // If an unmounted earlier `createChat` RPC settles and clears the exact same unedited
  // compose draft while a reopened NewChatComposer is displaying it, reset the active
  // fields cleanly without touching any newer draft (epoch mismatch => no-op).
  useEffect(() => {
    return subscribeComposeDraftExternalClear((info) => {
      if (!requestGuard.isMounted()) return;
      if (getComposeDraftEditEpoch() !== info.clearedEpoch) return;
      liveActiveFieldsRef.current = {
        title: "",
        prompt: "",
        cwd: "",
        workspaceless: false,
        model: "",
        thinking: null,
      };
      setStep("edit");
      setTitle("");
      setPrompt("");
      setImageAttachments([]);
      setCwd("");
      setWorkspaceless(false);
      setAllowWorktree(false);
      setModelId("");
      setThinking(null);
      setModelFallbackNotice(null);
      setInitializedForOpen(false);
      userTouchedDraftRef.current = false;
      userTouchedThinkingRef.current = false;
      blockedHydratedDraftModelRef.current = null;
      dismissAllOverlays();
      setValidationError(null);
      setRestoredBanner(false);
      setTitleRev((n) => n + 1);
      setPromptRev((n) => n + 1);
      setCwdRev((n) => n + 1);
      setRequestId(createClientRequestId("new"));
    });
  }, [dismissAllOverlays, requestGuard]);

  const saveDraftRpcRef = useRef(saveDraftRpc);
  useLayoutEffect(() => {
    saveDraftRpcRef.current = saveDraftRpc;
  }, [saveDraftRpc]);

  const dispatchSerializedComposeDraft = useCallback(
    (
      nextDraft: ComposeDraft | null,
      explicitExpected?: { revision?: number | null; updatedAt?: string | null },
      discardRecoverySnapshotIds?: string[],
    ) => {
      enqueueSerializedComposeDraftSave({
        draft: nextDraft,
        explicitExpected,
        discardRecoverySnapshotIds,
        saveRpc: (payload) => saveDraftRpcRef.current(payload),
      });
    },
    [],
  );

  const persistDraftNow = useCallback(
    (
      nextDraft: ComposeDraft | null,
      explicitExpected?: { revision?: number | null; updatedAt?: string | null },
      discardRecoverySnapshotIds?: string[],
    ) => {
      cancelDebouncedComposeDraftSave();
      const clean = nextDraft && isComposeDraftNonEmpty(nextDraft) ? nextDraft : null;
      if (!clean || !isComposeDraftActiveNonEmpty(clean)) {
        recordComposeDraftClearSeq();
      }
      // Local memory mirror only — NEVER call queryClient.setQueryData.
      memoryComposeDraft = clean;
      onDraftPresenceChange?.(Boolean(clean));
      dispatchSerializedComposeDraft(clean, explicitExpected, discardRecoverySnapshotIds);
    },
    [onDraftPresenceChange, dispatchSerializedComposeDraft],
  );

  const scheduleDraftSave = useCallback(
    (nextDraft: ComposeDraft) => {
      const clean = isComposeDraftNonEmpty(nextDraft) ? nextDraft : null;
      // Local memory mirror only — NEVER call queryClient.setQueryData.
      memoryComposeDraft = clean;
      onDraftPresenceChange?.(Boolean(clean));
      scheduleDebouncedComposeDraftSave({
        readLatestDraft: () => memoryComposeDraft,
        saveRpc: (payload) => saveDraftRpcRef.current(payload),
      });
    },
    [onDraftPresenceChange],
  );

  const flushPendingComposeDraft = useCallback(() => {
    flushDebouncedComposeDraftSave();
  }, []);

  const lastSuccessfulOptionsStampRef = useRef(0);
  useEffect(() => {
    const connected = Boolean(optionsQuery.data?.connected) && !optionsQuery.isError;
    const stamp = optionsQuery.dataUpdatedAt;
    if (!connected || !open || stamp <= lastSuccessfulOptionsStampRef.current) return;
    lastSuccessfulOptionsStampRef.current = stamp;
    if (!hasPendingOrInFlightComposeDraftSave() && !draftLoadInFlightRef.current) {
      const warning = getMemoryComposeSaveWarning();
      if (warning?.kind === "error" && warning.retryAfterReconnect) {
        persistDraftNow(memoryComposeDraft);
      }
    }
    if (draftLoadErrorRef.current?.retryAfterReconnect && !draftLoadInFlightRef.current) {
      runComposeDraftLoadRef.current({ allowAutoRetry: false });
    }
  }, [open, optionsQuery.data?.connected, optionsQuery.dataUpdatedAt, optionsQuery.isError, persistDraftNow]);

  // Flush any debounced draft write on unmount and on AppState background/inactive
  // so nothing is lost if the screen closes or the app switches to background abruptly.
  // Because enqueueSerializedComposeDraftSave lives in module scope, any failure settling
  // after unmount persists into `memoryComposeSaveWarning` and displays on next open.
  useEffect(() => {
    return () => {
      flushPendingComposeDraft();
    };
  }, [flushPendingComposeDraft]);

  useEffect(() => {
    if (typeof AppState?.addEventListener !== "function") return;
    let prev = AppState.currentState ?? "active";
    const sub = AppState.addEventListener("change", (next) => {
      if (!requestGuard.isMounted()) return;
      const resumed = (prev === "background" || prev === "inactive") && next === "active";
      prev = next;
      if (next === "background" || next === "inactive") {
        flushPendingComposeDraft();
      } else if (resumed && openRef.current) {
        if (draftLoadErrorRef.current?.retryAfterReconnect && !draftLoadInFlightRef.current) {
          runComposeDraftLoadRef.current({ allowAutoRetry: false });
        }
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, [flushPendingComposeDraft, requestGuard]);

  // Re-open initialization from memory draft (preserve draft instead of wiping on close)
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      flushPendingComposeDraft();
      setStep("edit");
      dismissAllOverlays();
      setValidationError(null);
      setInitializedForOpen(false);
      setDraftHydrated(Boolean(memoryComposeDraft));
      setIsInputSelecting(false);
      focusedFieldIdRef.current = null;
      setFocusedFieldId(null);
      setModelSearchFocused(false);
      setFolderQuery("");
      setModelQuery("");
      setFolderQueryRev((n) => n + 1);
      setModelQueryRev((n) => n + 1);
      setRequestId(createClientRequestId("new"));
      userTouchedDraftRef.current = false;
      userTouchedThinkingRef.current = false;
      blockedHydratedDraftModelRef.current = null;
      if (draftLoadRetryTimerRef.current) {
        clearTimeout(draftLoadRetryTimerRef.current);
        draftLoadRetryTimerRef.current = null;
      }
      draftLoadInFlightRef.current = false;
      draftLoadErrorRef.current = null;
      setDraftLoadError(null);
      setDraftLoadRetrying(false);
      if (!memoryComposeDraft) {
        liveActiveFieldsRef.current = {
          title: "",
          prompt: "",
          cwd: "",
          workspaceless: false,
          model: "",
          thinking: null,
        };
        setModelId("");
        setThinking(null);
        setModelFallbackNotice(null);
      }
      return;
    }

    if (!wasOpen) {
      setDraftSaveWarning(getMemoryComposeSaveWarning());
      dismissAllOverlays();
      setIsInputSelecting(false);
      focusedFieldIdRef.current = null;
      setFocusedFieldId(null);
      setModelFallbackNotice(null);
      blockedHydratedDraftModelRef.current = null;
      draftLoadErrorRef.current = null;
      setDraftLoadError(null);
      setDraftLoadRetrying(false);
      if (memoryComposeDraft) {
        liveActiveFieldsRef.current = {
          title: memoryComposeDraft.title,
          prompt: memoryComposeDraft.prompt,
          cwd: memoryComposeDraft.cwd,
          workspaceless: memoryComposeDraft.workspaceless,
          model: memoryComposeDraft.model,
          thinking: memoryComposeDraft.thinking,
        };
        preservedDraftsRef.current = memoryComposeDraft.preservedDrafts ?? [];
        setTitle(memoryComposeDraft.title);
        setPrompt(memoryComposeDraft.prompt);
        setCwd(memoryComposeDraft.cwd);
        setWorkspaceless(memoryComposeDraft.workspaceless);
        setModelId(memoryComposeDraft.model);
        setThinking(memoryComposeDraft.thinking);
        setPreservedDrafts(memoryComposeDraft.preservedDrafts ?? []);
        setTitleRev((n) => n + 1);
        setPromptRev((n) => n + 1);
        setCwdRev((n) => n + 1);
        setRestoredBanner(isComposeDraftActiveNonEmpty(memoryComposeDraft));
        setDraftHydrated(true);
      } else {
        liveActiveFieldsRef.current = {
          title: "",
          prompt: "",
          cwd: "",
          workspaceless: false,
          model: "",
          thinking: null,
        };
        preservedDraftsRef.current = [];
        setTitle("");
        setPrompt("");
        setImageAttachments([]);
        setCwd("");
        setWorkspaceless(false);
        setAllowWorktree(false);
        setModelId("");
        setThinking(null);
        setPreservedDrafts([]);
        setRestoredBanner(false);
        setTitleRev((n) => n + 1);
        setPromptRev((n) => n + 1);
        setCwdRev((n) => n + 1);
        setDraftHydrated(false);
      }
    }
  }, [open, flushPendingComposeDraft, dismissAllOverlays]);

  // Hydrate daemon-persisted draft ONLY from genuine authoritative server GET responses via
  // a requestGuard-epoch-isolated controlled loader (zero uncoordinated background refetches).
  const cancelComposeDraftRetryTimer = useCallback(() => {
    if (draftLoadRetryTimerRef.current) {
      clearTimeout(draftLoadRetryTimerRef.current);
      draftLoadRetryTimerRef.current = null;
    }
  }, []);

  const applyAuthoritativeComposeDraftGet = useCallback(
    (res: Awaited<ReturnType<typeof fetchDraft>>, fetchStartClearSeq: number) => {
      const diskDraft = res.draft ?? null;
      const serverRev: number | null =
        res.currentRevision !== undefined
          ? res.currentRevision
          : typeof diskDraft?.revision === "number"
            ? diskDraft.revision
            : diskDraft
              ? null
              : 0;
      const serverTs: string | null =
        res.currentUpdatedAt !== undefined
          ? res.currentUpdatedAt
          : (diskDraft?.updatedAt ?? null);

      const existingAck = getComposeServerAckVersion();
      const hasPendingSave = hasPendingOrInFlightComposeDraftSave();
      const currentClearSeq = getComposeDraftClearSeq();
      const isDiskEmpty = !diskDraft || !isComposeDraftNonEmpty(diskDraft);
      const isMemoryEmpty = !isComposeDraftNonEmpty(memoryComposeDraft);
      const isEquivalent =
        !isDiskEmpty && !isMemoryEmpty && diskDraft !== null && memoryComposeDraft !== null
          ? areComposeDraftContentsEquivalent(memoryComposeDraft, diskDraft)
          : false;

      if (
        shouldDropStaleDraftGet({
          hasPendingOrInFlightSave: hasPendingSave,
          fetchStartClearSeq,
          currentClearSeq,
          existingAck,
          serverRevision: serverRev,
        })
      ) {
        const currentWarn = getMemoryComposeSaveWarning();
        if (
          shouldClearStaleDraftSaveWarningOnAuthoritativeGet({
            warningKind: currentWarn?.kind,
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
          setMemoryComposeSaveWarning(null);
        }
        setDraftHydrated(true);
        return;
      }

      if (isDiskEmpty || !diskDraft) {
        const currentWarn = getMemoryComposeSaveWarning();
        if (
          shouldClearStaleDraftSaveWarningOnAuthoritativeGet({
            warningKind: currentWarn?.kind,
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
          setMemoryComposeSaveWarning(null);
        }
        if (!userTouchedDraftRef.current || !existingAck || serverRev === 0) {
          recordComposeServerAckVersion({ revision: serverRev, updatedAt: serverTs });
        }
        setDraftHydrated(true);
        return;
      }

      const localHasEdits = !isMemoryEmpty;
      const divergentFromDisk =
        localHasEdits && memoryComposeDraft
          ? !areComposeDraftContentsEquivalent(memoryComposeDraft, diskDraft)
          : userTouchedDraftRef.current;

      if (divergentFromDisk) {
        // NEVER advance server ACK over unobserved remote text!
        setMemoryComposeSaveWarning({
          kind: "conflict",
          message:
            "检测到另一端已有未发送的新建草稿，当前修改尚未写入磁盘（内容仍保留在内存中）。请选择「保留两份内容」或明确确认覆盖。",
          serverDraft: diskDraft,
          serverRevision: serverRev,
          serverUpdatedAt: serverTs,
        });
        setDraftHydrated(true);
        return;
      }

      // Programmatic hydration MUST NOT bump user-input edit epoch.
      recordComposeServerAckVersion({ revision: serverRev, updatedAt: serverTs });
      memoryComposeDraft = diskDraft;
      const currentWarn = getMemoryComposeSaveWarning();
      if (
        shouldClearStaleDraftSaveWarningOnAuthoritativeGet({
          warningKind: currentWarn?.kind,
          hasPendingOrInFlightSave: hasPendingSave,
          fetchStartClearSeq,
          currentClearSeq,
          existingAck,
          serverRevision: serverRev,
          isDiskEmpty: false,
          isMemoryEmpty: !isComposeDraftNonEmpty(memoryComposeDraft),
          isContentEquivalent: Boolean(
            memoryComposeDraft && areComposeDraftContentsEquivalent(diskDraft, memoryComposeDraft),
          ),
        })
      ) {
        setMemoryComposeSaveWarning(null);
      }
      const blocked = optionsDataRef.current.blockedModels ?? [];
      const rawModels = optionsDataRef.current.models ?? [];
      const diskModelName = diskDraft.model
        ? (rawModels.find((m) => m.id.toLowerCase() === diskDraft.model.trim().toLowerCase())?.name ?? "")
        : "";
      const isDiskModelBlocked = Boolean(
        diskDraft.model && isPolicyBlockedModelId(diskDraft.model, blocked, diskModelName),
      );
      blockedHydratedDraftModelRef.current = isDiskModelBlocked ? diskDraft.model : null;
      const nextModel = isDiskModelBlocked
        ? ""
        : diskDraft.model
          ? diskDraft.model
          : liveActiveFieldsRef.current.model;
      const nextThinking = isDiskModelBlocked
        ? null
        : diskDraft.model
          ? diskDraft.thinking
          : liveActiveFieldsRef.current.thinking;
      liveActiveFieldsRef.current = {
        title: diskDraft.title,
        prompt: diskDraft.prompt,
        cwd: diskDraft.cwd,
        workspaceless: diskDraft.workspaceless,
        model: nextModel,
        thinking: nextThinking,
      };
      preservedDraftsRef.current = diskDraft.preservedDrafts ?? [];
      setTitle(diskDraft.title);
      setPrompt(diskDraft.prompt);
      setCwd(diskDraft.cwd);
      setWorkspaceless(diskDraft.workspaceless);
      setPreservedDrafts(diskDraft.preservedDrafts ?? []);
      if (isDiskModelBlocked) {
        setModelId("");
        setThinking(null);
      } else if (diskDraft.model) {
        setModelId(diskDraft.model);
        setThinking(diskDraft.thinking);
      }
      setTitleRev((n) => n + 1);
      setPromptRev((n) => n + 1);
      setCwdRev((n) => n + 1);
      setRestoredBanner(isComposeDraftActiveNonEmpty(diskDraft));
      onDraftPresenceChangeRef.current?.(isComposeDraftNonEmpty(diskDraft));
      setDraftHydrated(true);
    },
    [],
  );

  const runComposeDraftLoad = useCallback(
    (opts?: { allowAutoRetry?: boolean; manual?: boolean }) => {
      cancelComposeDraftRetryTimer();
      const allowAutoRetry = opts?.allowAutoRetry ?? true;
      const isManual = Boolean(opts?.manual);
      const token = requestGuard.begin("composeDraftLoad");
      draftLoadInFlightRef.current = true;
      if (isManual) {
        setDraftLoadRetrying(true);
      }

      const executeAttempt = (attempt: number) => {
        if (!requestGuard.isLatest(token) || !openRef.current) {
          return;
        }
        draftLoadInFlightRef.current = true;
        const fetchStartClearSeq = getComposeDraftClearSeq();
        void Promise.resolve(fetchDraftRef.current({})).then(
          (res) => {
            if (!requestGuard.isLatest(token) || !openRef.current) {
              return;
            }
            cancelComposeDraftRetryTimer();
            draftLoadInFlightRef.current = false;
            draftLoadErrorRef.current = null;
            setDraftLoadError(null);
            setDraftLoadRetrying(false);
            applyAuthoritativeComposeDraftGet(res, fetchStartClearSeq);
          },
          (err) => {
            if (!requestGuard.isLatest(token) || !openRef.current) {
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
            setDraftHydrated(true);
          },
        );
      };

      executeAttempt(0);
    },
    [applyAuthoritativeComposeDraftGet, cancelComposeDraftRetryTimer, requestGuard],
  );

  useLayoutEffect(() => {
    runComposeDraftLoadRef.current = runComposeDraftLoad;
  }, [runComposeDraftLoad]);

  useEffect(() => {
    if (!open || draftOpenEpoch <= 0) {
      cancelComposeDraftRetryTimer();
      draftLoadInFlightRef.current = false;
      requestGuard.invalidateChannel("composeDraftLoad");
      return;
    }
    runComposeDraftLoad({ allowAutoRetry: true });
    return () => {
      cancelComposeDraftRetryTimer();
      draftLoadInFlightRef.current = false;
      requestGuard.invalidateChannel("composeDraftLoad");
    };
  }, [open, draftOpenEpoch, runComposeDraftLoad, cancelComposeDraftRetryTimer, requestGuard]);

  useEffect(() => {
    return subscribeComposeDraftSaveSettled((outcome) => {
      if (!requestGuard.isMounted() || !openRef.current) return;
      if (outcome.saved || outcome.reason === "conflict" || outcome.reason === "stale") {
        cancelComposeDraftRetryTimer();
        draftLoadInFlightRef.current = false;
        requestGuard.invalidateChannel("composeDraftLoad");
        draftLoadErrorRef.current = null;
        setDraftLoadError(null);
        setDraftLoadRetrying(false);
        setDraftHydrated(true);
      }
    });
  }, [cancelComposeDraftRetryTimer, requestGuard]);

  // Pre-select defaults once options and draft hydration settle, without clobbering restored draft values
  // or bumping user-input edit epoch.
  useEffect(() => {
    if (
      !open ||
      !draftHydrated ||
      initializedForOpen ||
      optionsQuery.isFetching ||
      !optionsQuery.data?.connected
    ) {
      return;
    }
    const data = optionsQuery.data;

    let nextCwd = cwd;
    let nextWorkspaceless = workspaceless;
    let nextModelId = modelId;
    let nextThinking = thinking;

    if (!workspaceless) {
      const restoredFolder = cwd.trim();
      const initialFolder = resolveRecommendedWorkspaceFolder({
        preferredFolder: restoredFolder || preferredFolder,
        recommendedFolder: restoredFolder ? null : data.recommendedFolder,
        folders: data.folders,
      });
      if (initialFolder) {
        nextCwd = initialFolder;
        setCwd(initialFolder);
        setCwdRev((n) => n + 1);
        setAllowWorktree(false);
      } else {
        nextCwd = "";
        nextWorkspaceless = true;
        setCwd("");
        setCwdRev((n) => n + 1);
        setWorkspaceless(true);
        setAllowWorktree(false);
      }
    }

    const blocked = data.blockedModels ?? [];
    const effectiveDraftModel = modelId || blockedHydratedDraftModelRef.current || "";
    blockedHydratedDraftModelRef.current = null;
    const resolved = resolveNewChatModelAndThinking({
      draftModel: effectiveDraftModel,
      draftThinking: thinking,
      userTouchedThinking: userTouchedThinkingRef.current,
      models: data.models,
      blockedModels: blocked,
      defaultModel: data.defaultModel,
      defaultModelConfigured: data.defaultModelConfigured,
      recommendedDefaultModel: data.recommendedDefaultModel,
      defaultThinking: data.defaultThinking ?? data.droppedDefaultThinking ?? null,
    });

    if (resolved.model) {
      const remembered = resolved.source === "draft"
        ? { found: false, thinking: null }
        : rememberedModelThinking(resolved.model, data.thinkingByModel);
      const resolvedThinking = remembered.found ? remembered.thinking : resolved.thinking;
      if (remembered.found) userTouchedThinkingRef.current = true;
      if (resolved.model.id !== modelId) {
        nextModelId = resolved.model.id;
        setModelId(resolved.model.id);
      }
      if (resolvedThinking !== thinking) {
        nextThinking = resolvedThinking;
        setThinking(resolvedThinking);
      }
      if (resolved.fellBackFrom) {
        const reason =
          resolved.fellBackReason === "blocked"
            ? "已被屏蔽规则拦截"
            : resolved.fellBackReason === "hidden"
              ? "已在 VS Code 中隐藏"
              : "当前在 VS Code 中不可用";
        setModelFallbackNotice(
          `原默认/草稿模型「${resolved.fellBackFrom}」${reason}，已自动回退为 ${resolved.model.id}。`,
        );
      } else if (
        !remembered.found &&
        resolved.thinkingStatus === "configured_tier_dropped" &&
        resolved.fellBackThinkingFrom
      ) {
        setModelFallbackNotice(
          `配置思考档位「${resolved.fellBackThinkingFrom}」不受 ${resolved.model.id} 支持，已按模型原生默认档位执行。`,
        );
      } else {
        setModelFallbackNotice(null);
      }
    } else if (thinking !== null) {
      nextThinking = null;
      setThinking(null);
      setModelFallbackNotice(null);
    } else {
      setModelFallbackNotice(null);
    }

    liveActiveFieldsRef.current = {
      ...liveActiveFieldsRef.current,
      cwd: nextCwd,
      workspaceless: nextWorkspaceless,
      model: nextModelId,
      thinking: nextThinking,
    };
    setInitializedForOpen(true);
  }, [
    open,
    draftHydrated,
    initializedForOpen,
    optionsQuery.isFetching,
    optionsQuery.data,
    preferredFolder,
    workspaceless,
    cwd,
    modelId,
    thinking,
  ]);

  useEffect(() => {
    closeOverlay("thinkingInfo");
  }, [modelId, closeOverlay]);

  const allMatchingFolders = useMemo(() => {
    const all = optionsQuery.data?.folders ?? [];
    const q = folderQuery.trim().toLowerCase();
    return q
      ? all.filter((f) => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q))
      : all;
  }, [optionsQuery.data, folderQuery]);

  const filteredFolders = useMemo(() => allMatchingFolders.slice(0, 12), [allMatchingFolders]);

  const modelGroups = useMemo(
    () => buildModelPickerGroups(eligibleModels, optionsQuery.data?.recentModels ?? [], modelQuery),
    [eligibleModels, optionsQuery.data?.recentModels, modelQuery],
  );
  const filteredModels = useMemo(() => modelGroups.flatMap((group) => group.models), [modelGroups]);

  // High-1: Always use live React state/ref (`liveActiveFieldsRef.current`) as the single
  // source of truth so auto-filled defaults or cleared `""` fields in `memoryComposeDraft`
  // (e.g. when `preservedDrafts` exists) NEVER shadow live values, while same-tick updates
  // remain coherent because every handler updates `liveActiveFieldsRef.current` synchronously.
  const buildCurrentDraft = useCallback((overrides?: Partial<ComposeDraft>): ComposeDraft => {
    const live = liveActiveFieldsRef.current;
    const nextPreserved =
      overrides && "preservedDrafts" in overrides
        ? overrides.preservedDrafts
        : (memoryComposeDraft?.preservedDrafts ?? preservedDraftsRef.current);
    return {
      title: overrides && "title" in overrides ? (overrides.title ?? "") : live.title,
      prompt: overrides && "prompt" in overrides ? (overrides.prompt ?? "") : live.prompt,
      cwd: overrides && "cwd" in overrides ? (overrides.cwd ?? "") : live.cwd,
      workspaceless:
        overrides && "workspaceless" in overrides
          ? Boolean(overrides.workspaceless)
          : live.workspaceless,
      model: overrides && "model" in overrides ? (overrides.model ?? "") : live.model,
      thinking:
        overrides && "thinking" in overrides ? (overrides.thinking ?? null) : live.thinking,
      ...(Array.isArray(nextPreserved) && nextPreserved.length > 0
        ? { preservedDrafts: nextPreserved }
        : {}),
      updatedAt: new Date().toISOString(),
    };
  }, []);

  useEffect(() => {
    if (
      !open ||
      !draftHydrated ||
      !initializedForOpen ||
      optionsQuery.isFetching ||
      !optionsQuery.data?.connected ||
      !modelId.trim()
    ) {
      return;
    }
    const data = optionsQuery.data;
    const resolved = resolveNewChatModelAndThinking({
      draftModel: modelId,
      draftThinking: thinking,
      userTouchedThinking: userTouchedThinkingRef.current,
      models: data.models,
      blockedModels: data.blockedModels,
      defaultModel: data.defaultModel,
      defaultModelConfigured: data.defaultModelConfigured,
      recommendedDefaultModel: data.recommendedDefaultModel,
      defaultThinking: data.defaultThinking ?? data.droppedDefaultThinking ?? null,
    });
    const nextModelId = resolved.model?.id ?? "";
    const nextThinking = resolved.model?.thinkingLevels.includes(resolved.thinking ?? "")
      ? resolved.thinking
      : null;
    if (nextModelId === modelId && nextThinking === thinking) return;

    liveActiveFieldsRef.current = {
      ...liveActiveFieldsRef.current,
      model: nextModelId,
      thinking: nextThinking,
    };
    setModelId(nextModelId);
    setThinking(nextThinking);
    if (nextModelId && resolved.fellBackFrom) {
      const reason =
        resolved.fellBackReason === "blocked"
          ? "已被屏蔽规则拦截"
          : resolved.fellBackReason === "hidden"
            ? "已在 VS Code 中隐藏"
            : "当前在 VS Code 中不可用";
      setModelFallbackNotice(
        `原选择模型「${resolved.fellBackFrom}」${reason}，已自动回退为 ${nextModelId}。`,
      );
    } else if (!nextModelId) {
      setModelFallbackNotice(
        `原选择模型「${modelId}」当前不可用，请重新选择。`,
      );
    } else {
      setModelFallbackNotice(null);
    }
    scheduleDraftSave(
      buildCurrentDraft({
        model: nextModelId,
        thinking: nextThinking,
      }),
    );
  }, [
    open,
    draftHydrated,
    initializedForOpen,
    optionsQuery.isFetching,
    optionsQuery.data,
    modelId,
    thinking,
    scheduleDraftSave,
    buildCurrentDraft,
  ]);

  // Clears ONLY the active compose fields in memory + disk; NEVER deletes retained
  // recovery snapshots (`preservedDrafts`) — safe to run even after component unmount!
  const clearActiveComposeDraftStorage = useCallback(() => {
    cancelDebouncedComposeDraftSave();
    recordComposeDraftClearSeq();
    const keepPreserved = memoryComposeDraft?.preservedDrafts ?? [];
    const nextDraft: ComposeDraft | null =
      keepPreserved.length > 0
        ? {
            title: "",
            prompt: "",
            cwd: "",
            workspaceless: false,
            model: "",
            thinking: null,
            preservedDrafts: keepPreserved,
            updatedAt: new Date().toISOString(),
          }
        : null;
    memoryComposeDraft = nextDraft;
    onDraftPresenceChangeRef.current?.(Boolean(nextDraft));
    dispatchSerializedComposeDraft(nextDraft);
  }, [dispatchSerializedComposeDraft]);

  // Clears ONLY the active compose fields; NEVER deletes retained recovery snapshots (`preservedDrafts`)!
  const resetAllFieldsAndClearDraft = useCallback(() => {
    bumpComposeDraftEditEpoch();
    const keepPreserved = memoryComposeDraft?.preservedDrafts ?? preservedDraftsRef.current;
    if (keepPreserved.length > 0) {
      persistDraftNow({
        title: "",
        prompt: "",
        cwd: "",
        workspaceless: false,
        model: "",
        thinking: null,
        preservedDrafts: keepPreserved,
        updatedAt: new Date().toISOString(),
      });
    } else {
      persistDraftNow(null);
    }
    liveActiveFieldsRef.current = {
      title: "",
      prompt: "",
      cwd: "",
      workspaceless: false,
      model: "",
      thinking: null,
    };
    setStep("edit");
    setTitle("");
    setPrompt("");
    setImageAttachments([]);
    setCwd("");
    setWorkspaceless(false);
    setAllowWorktree(false);
    setModelId("");
    setThinking(null);
    setModelFallbackNotice(null);
    setInitializedForOpen(false);
    userTouchedDraftRef.current = false;
    userTouchedThinkingRef.current = false;
    blockedHydratedDraftModelRef.current = null;
    setFolderQuery("");
    setModelQuery("");
    setManualFolderMode(false);
    setIsInputSelecting(false);
    focusedFieldIdRef.current = null;
    setFocusedFieldId(null);
    modelSearchFocusedRef.current = false;
    setModelSearchFocused(false);
    dismissAllOverlays();
    setValidationError(null);
    setRestoredBanner(false);
    setTitleRev((n) => n + 1);
    setPromptRev((n) => n + 1);
    setCwdRev((n) => n + 1);
    setFolderQueryRev((n) => n + 1);
    setModelQueryRev((n) => n + 1);
    setRequestId(createClientRequestId("new"));
  }, [persistDraftNow, dismissAllOverlays]);

  const modelPickerOpenRef = useRef(modelPickerOpen);
  useLayoutEffect(() => {
    modelPickerOpenRef.current = modelPickerOpen;
  }, [modelPickerOpen]);

  const closeModelPicker = useCallback(() => {
    if (modelPickerOpenRef.current) {
      dismissModelPickerKeyboardIfNeeded();
    }
    closeOverlay("modelPicker");
  }, [closeOverlay, dismissModelPickerKeyboardIfNeeded]);

  const dismissTransientOverlays = useCallback(() => {
    if (modelPickerOpenRef.current) {
      dismissModelPickerKeyboardIfNeeded();
    }
    dismissOverlaysMatching((entry) => entry.kind === "modelPicker" || entry.kind === "thinkingInfo");
  }, [dismissOverlaysMatching, dismissModelPickerKeyboardIfNeeded]);

  const handleComposerFieldFocus = useCallback(
    (fieldId = "field") => {
      // Mark the newly focused composer input BEFORE dismissing overlays so closing
      // an open modelPicker during a direct focus transfer never dismisses the keyboard.
      focusedFieldIdRef.current = fieldId;
      setFocusedFieldId(fieldId);
      dismissTransientOverlays();
      onInputFocus();
    },
    [dismissTransientOverlays, onInputFocus],
  );

  const handleComposerFieldBlur = useCallback((fieldId: string) => {
    if (focusedFieldIdRef.current !== fieldId) return;
    focusedFieldIdRef.current = null;
    setFocusedFieldId(null);
  }, []);

  const handleDismissComposeKeyboard = useCallback(() => {
    focusedFieldIdRef.current = null;
    setFocusedFieldId(null);
    modelSearchFocusedRef.current = false;
    setModelSearchFocused(false);
    flushPendingComposeDraft();
    Keyboard.dismiss();
  }, [flushPendingComposeDraft]);

  type CreateChatGuardSnapshot = {
    reqId: string;
    sentDraftEpoch: number;
    sentRawPrompt: string;
  };

  const createMutation = useMutation({
    mutationFn: (payload: {
      token: RequestToken<string, CreateChatGuardSnapshot>;
      reqId: string;
      cwd: string | null;
      workspaceless: boolean;
      prompt: string;
      title?: string;
      model: string;
      thinking: string | null;
      thinkingExplicit: boolean;
      allowWorktree: boolean;
      attachments: MessageAttachment[];
    }) =>
      createChat({
        requestId: payload.reqId,
        cwd: payload.cwd,
        workspaceless: payload.workspaceless,
        prompt: payload.prompt,
        title: payload.title,
        model: payload.model,
        thinking: payload.thinking,
        thinkingExplicit: payload.thinkingExplicit,
        allowWorktree: payload.allowWorktree,
        attachments: payload.attachments,
      }),
    onSuccess: (res, payload) => {
      void queryClient.invalidateQueries({ queryKey: ["vsc-compose-options"] });
      const showCreateResult = (message: string) => toast.show(
        res.modelPreferencesWarning ? `${message}。${res.modelPreferencesWarning}` : message,
        { variant: res.modelPreferencesWarning ? "warning" : "success" },
      );
      const { sentDraftEpoch, sentRawPrompt } = payload.token.snapshot;
      const isSameOpenSession = requestGuard.isScopeCurrent(payload.token);
      const createdInfo: CreatedChatInfo = {
        resource: res.resource,
        chatUri: res.chatUri,
        title: res.title,
        model: res.model,
        folder: res.folder,
        workspaceless: res.workspaceless,
      };
      // Record idempotency result so re-clicking submit for the same requestId never creates twice.
      recordSettledCreateResult(payload.reqId, createdInfo);

      // Narrow pure predicate: ONLY compares user-input edit epoch & prompt text.
      // Auto-filled folder/model, restored defaults, preservedDrafts, and manual-folder toggles
      // NEVER trigger a false mismatch or stall the modal.
      const draftUnchanged = isDraftUnchangedSinceSubmit({
        sentPrompt: sentRawPrompt,
        sentEditEpoch: sentDraftEpoch,
        currentEditEpoch: getComposeDraftEditEpoch(),
        memoryPrompt: memoryComposeDraft?.prompt,
        livePrompt: liveActiveFieldsRef.current.prompt,
        checkLiveUi: isSameOpenSession,
      });

      if (draftUnchanged) {
        if (isSameOpenSession) {
          resetAllFieldsAndClearDraft();
          showCreateResult(
            res.deduplicated ? `已创建（去重保护）：${res.title}` : `已创建对话：${res.title}`,
          );
          onOpenChange(false);
          onCreated(createdInfo);
          return;
        }
        // Unmounted or closed (or reopened without editing yet) with unchanged draft:
        // clear active fields on memory + disk (preserving `preservedDrafts`) and notify
        // any freshly mounted unedited composer, WITHOUT closing or hijacking navigation.
        clearActiveComposeDraftStorage();
        notifyComposeDraftExternalClear({ clearedEpoch: sentDraftEpoch });
        if (requestGuard.isMounted()) {
          showCreateResult(
            res.deduplicated ? `已创建（去重保护）：${res.title}` : `已创建对话：${res.title}`,
          );
        }
        return;
      }

      // Protective branch: user already started a newer draft — keep the newer draft 100%
      // intact, and fail-open to a recoverable edit state if still on the same open modal
      // (never leave the user stuck on `step === "confirm"` with the old `requestId`).
      if (isSameOpenSession) {
        setStep("edit");
        setValidationError(null);
        setRequestId(createClientRequestId("new"));
      }
      if (requestGuard.isMounted()) {
        showCreateResult(
          res.deduplicated
            ? `前一条新建已创建（去重保护）：${res.title}，当前新草稿已保留（可直接关闭或继续编辑）`
            : `前一条新建已创建：${res.title}，当前新草稿已保留（可直接关闭或继续编辑）`,
        );
      }
    },
    onError: (err, payload) => {
      if (!requestGuard.isMounted()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        requestGuard.isLatest(payload.token) &&
        getComposeDraftEditEpoch() === payload.token.snapshot.sentDraftEpoch
      ) {
        setValidationError(msg);
      }
      toast.error(msg);
    },
    onSettled: (_data, _err, payload) => {
      requestGuard.release(payload.token);
    },
  });

  const createResetRef = useRef(createMutation.reset);
  useLayoutEffect(() => {
    createResetRef.current = createMutation.reset;
  }, [createMutation.reset]);
  const prevResetOpenRef = useRef(open);
  useEffect(() => {
    const wasOpen = prevResetOpenRef.current;
    prevResetOpenRef.current = open;
    if (!wasOpen && open) {
      requestGuard.invalidateChannel("create");
      createResetRef.current();
    }
  }, [open, requestGuard]);

  const handleSelectModel = (model: ModelOption) => {
    userTouchedDraftRef.current = true;
    blockedHydratedDraftModelRef.current = null;
    bumpComposeDraftEditEpoch();
    setModelFallbackNotice(null);
    let nextThinking: string | null = null;
    if (model.id.toLowerCase() === modelId.toLowerCase()) {
      nextThinking = thinking;
    } else {
      const remembered = rememberedModelThinking(model, optionsQuery.data?.thinkingByModel);
      nextThinking = remembered.found ? remembered.thinking : null;
      userTouchedThinkingRef.current = remembered.found;
    }
    liveActiveFieldsRef.current = {
      ...liveActiveFieldsRef.current,
      model: model.id,
      thinking: nextThinking,
    };
    setModelId(model.id);
    setThinking(nextThinking);
    dismissModelPickerKeyboardIfNeeded();
    overlay.dismissAll();
    setRequestId(createClientRequestId("new"));
    scheduleDraftSave(buildCurrentDraft({ model: model.id, thinking: nextThinking }));
  };

  const dispatchCreateNow = () => {
    if (requestGuard.isLocked("create") || createMutation.isPending) return;
    const existingCreated = settledCreateResults.get(requestId);
    if (existingCreated) {
      resetAllFieldsAndClearDraft();
      toast.show(`已创建（去重保护）：${existingCreated.title}`, { variant: "success" });
      onOpenChange(false);
      onCreated(existingCreated);
      return;
    }
    const chosenModel = selectedModel?.id ?? "";
    if (!chosenModel) {
      setStep("edit");
      setValidationError("模型目录已更新，原选择不再可用，请重新选择后再创建。");
      return;
    }
    const chosenThinking =
      selectedModel && thinking && selectedModel.thinkingLevels.includes(thinking)
        ? thinking
        : null;
    const sentDraftEpoch = getComposeDraftEditEpoch();
    const token = requestGuard.begin<CreateChatGuardSnapshot>(
      "create",
      { reqId: requestId, sentDraftEpoch, sentRawPrompt: prompt },
      { lock: true },
    );
    createMutation.mutate({
      token,
      reqId: requestId,
      cwd: workspaceless ? null : cwd.trim(),
      workspaceless,
      prompt: prompt.trim() || defaultAttachmentPrompt(imageAttachments),
      title: title.trim() || undefined,
      model: chosenModel,
      thinking: chosenThinking,
      thinkingExplicit: userTouchedThinkingRef.current,
      allowWorktree,
      attachments: imageAttachments,
    });
  };

  const handleProceedConfirm = () => {
    dismissAllOverlays();
    if (!workspaceless && !cwd.trim()) {
      setValidationError("请选择一个工作目录，或选择“无工作区（不选目录）”。");
      scrollViewRef.current?.scrollToEnd?.({ animated: true });
      return;
    }
    if (!prompt.trim() && imageAttachments.length === 0) {
      setValidationError("请输入首条提示词。");
      scrollViewRef.current?.scrollToEnd?.({ animated: true });
      return;
    }
    if (
      !selectedModel ||
      !modelId.trim() ||
      isPolicyBlockedModelId(modelId, blockedModels, selectedModel.name)
    ) {
      setValidationError("请选择可用的模型（当前模型未填写或已被本地 blockedModels 配置拦截）。");
      scrollViewRef.current?.scrollToEnd?.({ animated: true });
      return;
    }
    focusedFieldIdRef.current = null;
    setFocusedFieldId(null);
    Keyboard.dismiss();
    setValidationError(null);
    setStep("confirm");
  };

  // Non-destructively restore a preserved compose snapshot into the active editor:
  // if current active fields have unsent content, snapshots them first so nothing is lost.
  const handleRestorePreservedDraft = useCallback(
    (snap: PreservedComposeDraft) => {
      const remaining = (memoryComposeDraft?.preservedDrafts ?? preservedDrafts).filter(
        (item) => item.id !== snap.id,
      );
      const currentActive = buildCurrentDraft({ preservedDrafts: remaining });
      if (isComposeDraftActiveNonEmpty(currentActive)) {
        const swapId = nextUniqueSnapshotId(
          "compose-swap",
          [snap.id, ...remaining.map((s) => s.id)],
        );
        const swapSnap = createComposeDraftSnapshot(currentActive, {
          id: swapId,
          reason: "切出保留：切换快照前正在编辑的新建草稿（未自动发送）",
        });
        remaining.unshift(swapSnap);
      }
      userTouchedDraftRef.current = true;
      userTouchedThinkingRef.current = true;
      blockedHydratedDraftModelRef.current = null;
      setModelFallbackNotice(null);
      bumpComposeDraftEditEpoch();
      liveActiveFieldsRef.current = {
        title: snap.title,
        prompt: snap.prompt,
        cwd: snap.cwd,
        workspaceless: Boolean(snap.workspaceless),
        model: snap.model,
        thinking: snap.thinking ?? null,
      };
      preservedDraftsRef.current = remaining;
      setInitializedForOpen(true);
      setTitle(snap.title);
      setPrompt(snap.prompt);
      setCwd(snap.cwd);
      setWorkspaceless(Boolean(snap.workspaceless));
      setModelId(snap.model);
      setThinking(snap.thinking ?? null);
      setPreservedDrafts(remaining);
      setTitleRev((n) => n + 1);
      setPromptRev((n) => n + 1);
      setCwdRev((n) => n + 1);
      setRestoredBanner(false);
      dismissAllOverlays();
      setValidationError(null);
      setRequestId(createClientRequestId("new"));
      const nextDraft: ComposeDraft = {
        title: snap.title,
        prompt: snap.prompt,
        cwd: snap.cwd,
        workspaceless: Boolean(snap.workspaceless),
        model: snap.model,
        thinking: snap.thinking ?? null,
        ...(remaining.length > 0 ? { preservedDrafts: remaining } : {}),
        updatedAt: new Date().toISOString(),
      };
      persistDraftNow(nextDraft, undefined, [snap.id]);
      toast.show("已恢复该新建草稿快照到编辑器（未自动发送）", { variant: "info" });
    },
    [preservedDrafts, buildCurrentDraft, persistDraftNow, toast, dismissAllOverlays],
  );

  const handleDiscardPreservedDraft = useCallback(
    (snapId: string) => {
      dismissTransientOverlays();
      const next = (memoryComposeDraft?.preservedDrafts ?? preservedDrafts).filter(
        (item) => item.id !== snapId,
      );
      setPreservedDrafts(next);
      const nextDraft = buildCurrentDraft({ preservedDrafts: next });
      persistDraftNow(
        isComposeDraftNonEmpty(nextDraft) ? nextDraft : null,
        undefined,
        [snapId],
      );
    },
    [preservedDrafts, buildCurrentDraft, persistDraftNow, dismissTransientOverlays],
  );

  const handleAttemptClose = () => {
    if (requestGuard.isLocked("create") || createMutation.isPending) return;
    if (step === "confirm") {
      overlay.dismissAll();
      setStep("edit");
      return;
    }
    if (hasUnsavedContent) {
      overlay.open("discardConfirm", "close");
      return;
    }
    overlay.dismissAll();
    onOpenChange(false);
  };

  const backPressRef = useRef<BackPressHandler>(() => false);
  useLayoutEffect(() => {
    backPressRef.current = () => {
      if (!open) return false;
      if (hasVisibleBackdrop) {
        dismissTransientOverlays();
        return true;
      }
      if (confirmingOverwriteRemote || discardMode !== null) {
        overlay.dismissAll();
        return true;
      }
      // Low-3: Dismiss soft keyboard first before stepping back or closing the composer.
      if (isKeyboardActive) {
        handleDismissComposeKeyboard();
        return true;
      }
      handleAttemptClose();
      return true;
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

  const handleKeepDraftAndLeave = () => {
    persistDraftNow(buildCurrentDraft());
    overlay.dismissAll();
    toast.show("已保留草稿，下次打开将继续编辑", { variant: "info" });
    onOpenChange(false);
  };

  const handleDiscardAndLeave = () => {
    resetAllFieldsAndClearDraft();
    onOpenChange(false);
  };

  const handleClearInPlace = () => {
    resetAllFieldsAndClearDraft();
    toast.show("已清空草稿内容", { variant: "info" });
  };

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      },
      header: {
        paddingHorizontal: compact ? 12 : 18,
        paddingVertical: compact ? 10 : 14,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 10,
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
      },
      backText: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      headerTitle: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: compact ? 16 : 18,
        fontWeight: "700" as const,
        textAlign: "center" as const,
      },
      headerClearBtn: {
        minWidth: MIN_TOUCH_TARGET,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 10,
        borderRadius: 10,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      headerClearText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      discardBanner: {
        marginHorizontal: compact ? 12 : 18,
        marginTop: 12,
        padding: 14,
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      },
      discardTitle: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "700" as const,
      },
      discardBody: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
      },
      discardActions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      draftInfoBar: {
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      draftInfoText: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      scroll: {
        flex: 1,
        minHeight: 0,
      },
      bodyContainer: {
        flex: 1,
        minHeight: 0,
        position: "relative" as const,
        overflow: "hidden" as const,
      },
      overlaySheetAnchor: {
        position: "absolute" as const,
        left: compact ? 10 : 18,
        right: compact ? 10 : 18,
        bottom: compact ? 8 : 14,
        zIndex: 30,
      },
      modelPickerSheet: {
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 10 : 12,
        gap: 8,
        overflow: "hidden" as const,
      },
      thinkingInfoSheet: {
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 14,
        gap: 8,
      },
      content: {
        padding: compact ? 14 : 20,
        paddingBottom: keyboardVisible ? 20 : compact ? 48 : 28,
        gap: 16,
      },
      section: {
        gap: 8,
      },
      labelRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      label: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      hint: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      input: {
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 14,
        paddingHorizontal: 12,
        paddingVertical: 10,
      },
      textarea: {
        minHeight: compact ? 104 : 120,
        maxHeight: compact ? 168 : 240,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 14,
        lineHeight: 20,
        padding: 12,
        textAlignVertical: "top" as const,
      },
      pickerList: {
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      pickerRow: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        gap: 2,
      },
      pickerRowSelected: {
        backgroundColor: theme.colors.surface2,
      },
      pickerRowTitle: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      pickerRowSub: {
        color: theme.colors.foregroundMuted,
        fontFamily: MONO_FONT,
        fontSize: 11,
      },
      workspacelessCard: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 10,
      },
      workspacelessCardActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      selectedBox: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      chipRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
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
      },
      chipActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      chipText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      chipTextActive: {
        color: theme.colors.accentForeground,
      },
      linkBtn: {
        minHeight: MIN_TOUCH_TARGET,
        justifyContent: "center" as const,
        paddingHorizontal: 6,
      },
      linkText: {
        color: theme.colors.accent,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      summaryCard: {
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: 14,
        gap: 10,
      },
      summaryRow: {
        gap: 2,
      },
      summaryVal: {
        color: theme.colors.foreground,
        fontSize: 14,
      },
      summaryMono: {
        color: theme.colors.foreground,
        fontFamily: MONO_FONT,
        fontSize: 12,
      },
      errorBox: {
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        lineHeight: 18,
      },
      actionsRow: {
        flexDirection: "row" as const,
        gap: 10,
        paddingTop: 4,
      },
      primaryBtn: {
        flex: 1,
        minHeight: 48,
        borderRadius: 12,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: 16,
      },
      primaryBtnDisabled: {
        opacity: 0.5,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 15,
        fontWeight: "700" as const,
      },
      secondaryBtn: {
        minHeight: 48,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: 16,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      dangerBtn: {
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 10,
        backgroundColor: theme.colors.statusDanger,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: 14,
      },
      smallPrimaryBtn: {
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 10,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: 14,
      },
      smallSecondaryBtn: {
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: 14,
      },
    }),
    [theme, compact, keyboardVisible],
  );

  const isPickerKeyboardActive = keyboardVisible || modelSearchFocused;
  const hideFooterForCompactModelSearch = compact && modelPickerOpen && isPickerKeyboardActive;
  const newChatCompactChrome = resolveOverlayCompactChrome({
    containerHeight: bodyViewportHeight,
    windowHeight: safeWindowHeight,
    keyboardActive: isPickerKeyboardActive,
    compact,
  });
  const showThinkingNoteInPicker =
    Boolean(selectedModel && selectedModel.thinkingLevels.length === 0) &&
    mobileDensity === "conservative" &&
    !newChatCompactChrome &&
    !(compact && bodyViewportHeight > 0 && bodyViewportHeight < 420);
  const newChatSheetBottomOffset = computeOverlaySheetBottomOffset({
    compact,
    keyboardVisible,
    compactChrome: newChatCompactChrome,
    bottomSafeAreaPx: resolveBottomSafeAreaPadding({
      compact,
      keyboardActive: keyboardVisible,
      hostBottomInset: bottomInset,
      fallbackCompact: safeWindowHeight >= 800 ? 34 : 14,
    }),
    footerPresentBelow: isEditFormMounted && !hideFooterForCompactModelSearch,
  });
  const modelPickerRowHeight =
    mobileDensity === "compact"
      ? 46
      : newChatCompactChrome
        ? 50
        : mobileDensity === "balanced"
          ? 54
          : 58;
  const modelPickerMetrics = useMemo(
    () =>
      computeOverlaySheetMetrics({
        containerHeight: bodyViewportHeight,
        windowHeight: safeWindowHeight,
        keyboardActive: isPickerKeyboardActive,
        compact,
        itemCount:
          filteredModels.length +
          (newChatCompactChrome ? 0 : modelGroups.length) +
          (mobileDensity === "conservative" &&
          optionsQuery.data?.modelPreferencesWarning
            ? 1
            : 0),
        rowHeight: modelPickerRowHeight,
        chromeHeight: computeNewChatPickerChromeHeight({
          showThinkingNote: showThinkingNoteInPicker,
          compact,
          compactChrome: newChatCompactChrome,
          viewportWidth: safeWindowWidth,
        }),
        verticalMargin:
          newChatCompactChrome || keyboardVisible
            ? 8
            : Math.max(16, newChatSheetBottomOffset + 8),
        maxListHeightCap: compact ? (isPickerKeyboardActive ? 280 : 360) : 380,
      }),
    [
      bodyViewportHeight,
      safeWindowHeight,
      safeWindowWidth,
      isPickerKeyboardActive,
      keyboardVisible,
      compact,
      filteredModels.length,
      modelGroups.length,
      optionsQuery.data?.modelPreferencesWarning,
      mobileDensity,
      modelPickerRowHeight,
      newChatCompactChrome,
      showThinkingNoteInPicker,
      newChatSheetBottomOffset,
    ],
  );
  const isModelListScrollable =
    (filteredModels.length + (newChatCompactChrome ? 0 : modelGroups.length) +
      (mobileDensity === "conservative" &&
      optionsQuery.data?.modelPreferencesWarning
        ? 1
        : 0)) *
      modelPickerRowHeight > modelPickerMetrics.listHeight;

  if (!open) return null;

  return (
    <View ref={containerRef} onLayout={onContainerLayout} style={styles.root}>
      <OverlayDismissRegion
        active={hasVisibleBackdrop}
        onDismiss={dismissTransientOverlays}
        style={styles.header}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={step === "confirm" ? "返回修改" : "返回对话列表"}
          testID="vsc-new-close"
          style={styles.backBtn}
          onPress={handleAttemptClose}
        >
          <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
          <Text style={styles.backText}>返回</Text>
        </Pressable>

        <Text style={styles.headerTitle} numberOfLines={1}>
          {step === "edit" ? "新建 VS Code 对话" : "确认新建对话"}
        </Text>

        {hasUnsavedContent && step === "edit" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开草稿操作"
            testID="vsc-new-clear-draft"
            style={styles.headerClearBtn}
            onPress={() => {
              Keyboard.dismiss();
              overlay.open("discardConfirm", "clear");
            }}
          >
            <Icon name="MoreHorizontal" size={20} color={theme.colors.foreground} />
          </Pressable>
        ) : (
          <View style={{ width: MIN_TOUCH_TARGET }} />
        )}
      </OverlayDismissRegion>

      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={keyboardVerticalOffset}
        testID="vsc-new-chat-screen"
      >
      {discardMode !== null ? (
        <View style={styles.discardBanner} testID="vsc-new-discard-confirm">
          <Text style={styles.discardTitle}>
            {discardMode === "clear" ? "清空未发送的草稿？" : "放弃未发送的内容？"}
          </Text>
          <Text style={styles.discardBody}>
            {discardMode === "clear"
              ? "将清空已输入的标题与提示词，并移除本地草稿，留在当前页面重新填写。"
              : "当前草稿已自动保存。你可以保留草稿稍后回来继续编辑，或放弃并清空所有未发送内容。"}
          </Text>
          <View style={styles.discardActions}>
            {discardMode === "close" ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-new-keep-draft"
                  style={styles.smallPrimaryBtn}
                  onPress={handleKeepDraftAndLeave}
                >
                  <Text style={styles.primaryBtnText}>保留草稿并返回</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-new-discard-yes"
                  style={styles.dangerBtn}
                  onPress={handleDiscardAndLeave}
                >
                  <Text style={styles.primaryBtnText}>放弃并清空</Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                accessibilityRole="button"
                testID="vsc-new-clear-confirm"
                style={styles.dangerBtn}
                onPress={handleClearInPlace}
              >
                <Text style={styles.primaryBtnText}>确认清空</Text>
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              testID="vsc-new-discard-cancel"
              style={styles.smallSecondaryBtn}
              onPress={() => overlay.close("discardConfirm")}
            >
              <Text style={styles.secondaryBtnText}>继续编辑</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {draftLoadError || draftSaveWarning ? (
        <OverlayDismissRegion
          active={hasVisibleBackdrop}
          onDismiss={dismissTransientOverlays}
          regionTestID="vsc-new-banners-dismiss-area"
        >
          {draftLoadError ? (
            <View
              style={[styles.errorBox, { marginHorizontal: compact ? 12 : 18, marginTop: 10, gap: 8 }]}
              testID="vsc-new-draft-load-error"
              accessibilityRole="alert"
            >
              <Text style={styles.errorText}>
                {formatDraftLoadErrorMessage(draftLoadError, "compose")}
              </Text>
              <View style={styles.discardActions}>
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-new-draft-load-retry"
                  style={styles.smallSecondaryBtn}
                  onPress={() => {
                    dismissTransientOverlays();
                    runComposeDraftLoad({ allowAutoRetry: false, manual: true });
                  }}
                >
                  <Text style={styles.secondaryBtnText}>
                    {draftLoadRetrying ? "正在重试读取…" : "重试读取草稿"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {draftSaveWarning ? (
            <View style={[styles.errorBox, { marginHorizontal: compact ? 12 : 18, marginTop: 10, gap: 8 }]} testID="vsc-new-draft-save-warning">
              <Text style={styles.errorText}>{draftSaveWarning.message}</Text>
              {draftSaveWarning.serverDraft ? (
                <Text style={styles.hint} numberOfLines={3} testID="vsc-new-draft-conflict-preview">
                  服务端草稿预览：
                  {[draftSaveWarning.serverDraft.title?.trim(), draftSaveWarning.serverDraft.prompt?.trim()]
                    .filter(Boolean)
                    .join(" — ") || "（空内容）"}
                </Text>
              ) : null}
              {draftSaveWarning.kind === "error" ? (
                <View style={styles.discardActions}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-new-draft-retry-save"
                    style={styles.smallSecondaryBtn}
                    onPress={() => {
                      dismissTransientOverlays();
                      persistDraftNow(memoryComposeDraft);
                    }}
                  >
                    <Text style={styles.secondaryBtnText}>重试保存草稿</Text>
                  </Pressable>
                </View>
              ) : confirmingOverwriteRemote ? (
                <View style={{ gap: 8 }} testID="vsc-new-draft-overwrite-confirm">
                  <Text style={styles.errorText}>
                    {draftSaveWarning.serverDraft
                      ? "确认用当前本地内容覆盖服务端草稿？另一端未发送的新建草稿将被永久丢弃，无法恢复。"
                      : "确认以当前本地内容重新写入磁盘？另一端此前已清空该草稿。"}
                  </Text>
                  <View style={styles.discardActions}>
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-new-draft-overwrite-yes"
                      style={styles.dangerBtn}
                      onPress={() => {
                        const serverRev =
                          draftSaveWarning.serverRevision !== undefined
                            ? draftSaveWarning.serverRevision
                            : (draftSaveWarning.serverDraft?.revision ?? null);
                        const serverTs =
                          draftSaveWarning.serverUpdatedAt !== undefined
                            ? draftSaveWarning.serverUpdatedAt
                            : (draftSaveWarning.serverDraft?.updatedAt ?? null);
                        dismissAllOverlays();
                        persistDraftNow(
                          memoryComposeDraft,
                          serverRev !== null || serverTs !== null
                            ? { revision: serverRev, updatedAt: serverTs }
                            : undefined,
                        );
                      }}
                    >
                      <Text style={styles.primaryBtnText}>确认覆盖（丢弃另一端）</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-new-draft-overwrite-cancel"
                      style={styles.smallSecondaryBtn}
                      onPress={() => overlay.close("confirmOverwriteRemote")}
                    >
                      <Text style={styles.secondaryBtnText}>取消</Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View style={styles.discardActions}>
                  {draftSaveWarning.serverDraft ? (
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-new-draft-keep-both"
                      style={styles.smallPrimaryBtn}
                      onPress={() => {
                        const remote = draftSaveWarning.serverDraft!;
                        const serverRev =
                          draftSaveWarning.serverRevision !== undefined
                            ? draftSaveWarning.serverRevision
                            : (remote.revision ?? null);
                        const serverTs =
                          draftSaveWarning.serverUpdatedAt !== undefined
                            ? draftSaveWarning.serverUpdatedAt
                            : (remote.updatedAt ?? null);
                        // Keep active local draft 100% UNCHANGED (no trimming, no concatenation!)
                        // and persist remote draft verbatim as a distinct whole recovery snapshot.
                        const localDraft = buildCurrentDraft();
                        const merged = mergeConflictingComposeDraftsLosslessly(localDraft, remote, serverRev);
                        setPreservedDrafts(merged.preservedDrafts ?? []);
                        dismissAllOverlays();
                        persistDraftNow(
                          merged,
                          serverRev !== null || serverTs !== null
                            ? { revision: serverRev, updatedAt: serverTs }
                            : undefined,
                        );
                      }}
                    >
                      <Text style={styles.primaryBtnText}>保留两份内容</Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-new-draft-overwrite-ask"
                    style={styles.dangerBtn}
                    onPress={() => overlay.open("confirmOverwriteRemote")}
                  >
                    <Text style={styles.primaryBtnText}>覆盖服务端草稿…</Text>
                  </Pressable>
                </View>
              )}
            </View>
          ) : null}
        </OverlayDismissRegion>
      ) : null}

      <View style={styles.bodyContainer} onLayout={handleBodyLayout} testID="vsc-new-body-wrap">
      <OutputTextLayoutBoundary frozen={outputScrollFreeze.active}>
      <ScrollView
        ref={scrollViewRef}
        testID="vsc-new-chat-scroll"
        style={styles.scroll}
        contentContainerStyle={{ flexGrow: 1 }}
        scrollEnabled={!isInputSelecting && !hasVisibleBackdrop}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={focusedFieldId === "prompt" ? "none" : "on-drag"}
        onScroll={(event) => {
          const y = event.nativeEvent?.contentOffset?.y;
          if (typeof y === "number" && Number.isFinite(y)) {
            scrollYRef.current = Math.max(0, y);
          }
        }}
        scrollEventThrottle={16}
        onScrollBeginDrag={() => {
          dismissTransientOverlays();
          outputScrollFreeze.onScrollBeginDrag();
        }}
        onScrollEndDrag={outputScrollFreeze.onScrollEndDrag}
        onMomentumScrollBegin={outputScrollFreeze.onMomentumScrollBegin}
        onMomentumScrollEnd={outputScrollFreeze.onMomentumScrollEnd}
      >
        <View
          style={[styles.content, { flexGrow: 1, position: "relative" }]}
          testID={isEditFormMounted ? "vsc-new-edit-step" : undefined}
        >
        {restoredBanner && step === "edit" ? (
          <View style={styles.draftInfoBar} testID="vsc-new-draft-restored">
            <Icon name="FileText" size={16} color={theme.colors.accent} />
            <Text style={styles.draftInfoText}>已恢复上次未发送的草稿。</Text>
          </View>
        ) : null}

        {preservedDrafts.length > 0 && step === "edit" ? (
          <View style={styles.summaryCard} testID="vsc-new-preserved-drafts">
            <Text style={styles.label}>
              已保留的另一端新建草稿快照（共 {preservedDrafts.length} 份，与当前编辑内容独立保存，发送或清空当前草稿不会删除）
            </Text>
            {preservedDrafts.map((snap) => (
              <View
                key={snap.id}
                testID={`vsc-new-preserved-item-${snap.id}`}
                style={{
                  padding: 10,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  gap: 6,
                }}
              >
                <Text style={styles.pickerRowTitle} numberOfLines={1}>
                  {snap.title.length > 0 ? snap.title : "（无标题）"}
                </Text>
                <Text style={styles.pickerRowSub} numberOfLines={2}>
                  工作区：{snap.workspaceless ? "无工作区" : snap.cwd || "（未选目录）"}
                  {" · "}
                  模型：{snap.model || "（未指定）"}
                  {snap.thinking ? ` · thinking: ${snap.thinking}` : ""}
                </Text>
                <Text style={styles.summaryVal} numberOfLines={3}>
                  {snap.prompt.length > 0 ? snap.prompt : "（空提示词）"}
                </Text>
                <View style={styles.discardActions}>
                  <Pressable
                    accessibilityRole="button"
                    testID={`vsc-new-preserved-restore-${snap.id}`}
                    style={styles.smallPrimaryBtn}
                    onPress={() => handleRestorePreservedDraft(snap)}
                  >
                    <Text style={styles.primaryBtnText}>恢复到编辑器</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID={`vsc-new-preserved-discard-${snap.id}`}
                    style={styles.smallSecondaryBtn}
                    onPress={() => handleDiscardPreservedDraft(snap.id)}
                  >
                    <Text style={styles.secondaryBtnText}>丢弃快照</Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        ) : null}

        {isWaitingForInitialData ? (
          <View style={styles.section} testID="vsc-new-loading">
            <Text style={styles.label}>正在读取可用工作目录与模型…</Text>
            <Text style={styles.hint}>正在连接电脑端 VS Code Agent Host。</Text>
          </View>
        ) : optionsQuery.isError || hostDisconnected ? (
          <View style={styles.section} testID="vsc-new-disconnected">
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>
                {hostDisconnected ||
                  (optionsQuery.error instanceof Error
                    ? optionsQuery.error.message
                    : "无法连接 VS Code Agent Host")}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              style={styles.secondaryBtn}
              onPress={() => void optionsQuery.refetch()}
            >
              <Text style={styles.secondaryBtnText}>重试读取</Text>
            </Pressable>
          </View>
        ) : step === "confirm" ? (
          <View style={styles.section} testID="vsc-new-confirm-step">
            <View style={styles.summaryCard}>
              <View style={styles.summaryRow}>
                <Text style={styles.hint}>
                  {workspaceless ? "目标工作区" : "目标工作目录（必须已存在，不新建）"}
                </Text>
                <Text style={workspaceless ? styles.summaryVal : styles.summaryMono}>
                  {workspaceless ? "无工作区（不选目录）" : cwd.trim()}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.hint}>对话标题</Text>
                <Text style={styles.summaryVal}>{title.trim() || "(自动根据首条提示生成)"}</Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.hint}>模型与思考强度</Text>
                <Text style={styles.summaryVal} testID="vsc-new-confirm-model">
                  {selectedModel?.id || modelId}
                  {selectedModel && selectedModel.thinkingLevels.length === 0
                    ? " · Host 未暴露可调思考档位（按模型默认）"
                    : thinking && selectedModel?.thinkingLevels.includes(thinking)
                      ? ` · thinking: ${modelThinkingLabel(selectedModel, thinking)}`
                      : selectedModel?.defaultThinking
                        ? ` · 模型默认档位 (${modelThinkingLabel(selectedModel, selectedModel.defaultThinking)})`
                        : " · 模型默认档位"}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.hint}>首条提示词</Text>
                <SelectableOutputText
                  text={prompt.trim()}
                  selectionColor={theme.colors.accent}
                  style={styles.summaryVal}
                />
              </View>
            </View>

            {validationError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{validationError}</Text>
              </View>
            ) : null}

            <View style={styles.actionsRow}>
              <Pressable
                accessibilityRole="button"
                testID="vsc-new-back-edit"
                disabled={createMutation.isPending}
                style={styles.secondaryBtn}
                onPress={() => setStep("edit")}
              >
                <Text style={styles.secondaryBtnText}>返回修改</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                testID="vsc-new-submit"
                disabled={createMutation.isPending}
                style={[
                  styles.primaryBtn,
                  createMutation.isPending ? styles.primaryBtnDisabled : null,
                ]}
                onPress={() => dispatchCreateNow()}
              >
                <Text style={styles.primaryBtnText}>
                  {createMutation.isPending ? "正在创建…" : "创建并发送"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <>
            {/* Folder picker + Workspaceless option */}
            <View style={styles.section}>
              <View style={styles.labelRow}>
                <Text style={styles.label}>工作目录</Text>
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-new-manual-folder-toggle"
                  style={styles.linkBtn}
                  onPress={() => {
                    dismissTransientOverlays();
                    setManualFolderMode((v) => !v);
                    if (workspaceless) {
                      userTouchedDraftRef.current = true;
                      bumpComposeDraftEditEpoch();
                      liveActiveFieldsRef.current = {
                        ...liveActiveFieldsRef.current,
                        workspaceless: false,
                      };
                      setWorkspaceless(false);
                      setRequestId(createClientRequestId("new"));
                      if (memoryComposeDraft && isComposeDraftNonEmpty(memoryComposeDraft)) {
                        scheduleDraftSave(buildCurrentDraft({ workspaceless: false }));
                      }
                    }
                  }}
                >
                  <Text style={styles.linkText}>
                    {manualFolderMode ? "从已有目录选择" : "手动输入路径"}
                  </Text>
                </Pressable>
              </View>

              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: workspaceless }}
                testID="vsc-new-workspaceless"
                style={[
                  styles.workspacelessCard,
                  workspaceless ? styles.workspacelessCardActive : null,
                ]}
                onPress={() => {
                  dismissTransientOverlays();
                  userTouchedDraftRef.current = true;
                  bumpComposeDraftEditEpoch();
                  liveActiveFieldsRef.current = {
                    ...liveActiveFieldsRef.current,
                    workspaceless: true,
                  };
                  setWorkspaceless(true);
                  setAllowWorktree(false);
                  setManualFolderMode(false);
                  setRequestId(createClientRequestId("new"));
                  scheduleDraftSave(buildCurrentDraft({ workspaceless: true }));
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={styles.pickerRowTitle}>不选目录 / 无工作区</Text>
                  <Text style={styles.hint}>与 VS Code 一致，直接发起不绑定目录的自由对话</Text>
                </View>
                {workspaceless ? <Icon name="Check" size={18} color={theme.colors.accent} /> : null}
              </Pressable>

              {manualFolderMode ? (
                <ImeSafeTextInput
                  accessibilityLabel="输入已存在的文件夹绝对路径"
                  testID="vsc-new-cwd-input"
                  style={styles.input}
                  placeholder="例如 D:\Projects\my-project"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  initialValue={cwd}
                  resetRevision={cwdRev}
                  onFocus={() => handleComposerFieldFocus("cwd")}
                  onBlur={() => handleComposerFieldBlur("cwd")}
                  onChangeText={(text) => {
                    userTouchedDraftRef.current = true;
                    bumpComposeDraftEditEpoch();
                    liveActiveFieldsRef.current = {
                      ...liveActiveFieldsRef.current,
                      cwd: text,
                      workspaceless: false,
                    };
                    setCwd(text);
                    setWorkspaceless(false);
                    setAllowWorktree(true);
                    setRequestId(createClientRequestId("new"));
                    scheduleDraftSave(buildCurrentDraft({ cwd: text, workspaceless: false }));
                  }}
                  autoCapitalize="none"
                />
              ) : (
                <>
                  {!workspaceless && cwd ? (
                    <View testID="vsc-new-selected-cwd" style={styles.selectedBox}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.pickerRowTitle} numberOfLines={1}>
                          已选目录
                        </Text>
                        <Text style={styles.pickerRowSub} numberOfLines={2}>
                          {cwd}
                        </Text>
                      </View>
                      <Icon name="Check" size={18} color={theme.colors.accent} />
                    </View>
                  ) : null}

                  <ImeSafeTextInput
                    accessibilityLabel="筛选已知工作目录"
                    testID="vsc-new-folder-search"
                    style={styles.input}
                    placeholder="筛选已知 VS Code 工作目录…"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    initialValue={folderQuery}
                    resetRevision={folderQueryRev}
                    onFocus={() => handleComposerFieldFocus("folderSearch")}
                    onBlur={() => handleComposerFieldBlur("folderSearch")}
                    onChangeText={setFolderQuery}
                  />

                  <View style={styles.pickerList}>
                    {filteredFolders.length === 0 ? (
                      <View style={styles.pickerRow}>
                        <Text style={styles.hint}>
                          无匹配目录，可选择上方“不选目录 / 无工作区”或点右上角“手动输入路径”。
                        </Text>
                      </View>
                    ) : (
                      filteredFolders.map((f) => {
                        const selected = !workspaceless && f.path === cwd;
                        return (
                          <Pressable
                            key={f.path}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            style={[styles.pickerRow, selected ? styles.pickerRowSelected : null]}
                            onPress={() => {
                              dismissTransientOverlays();
                              userTouchedDraftRef.current = true;
                              bumpComposeDraftEditEpoch();
                              liveActiveFieldsRef.current = {
                                ...liveActiveFieldsRef.current,
                                cwd: f.path,
                                workspaceless: false,
                              };
                              setWorkspaceless(false);
                              setAllowWorktree(Boolean(f.isWorktree));
                              setCwd(f.path);
                              setCwdRev((n) => n + 1);
                              setRequestId(createClientRequestId("new"));
                              scheduleDraftSave(buildCurrentDraft({ cwd: f.path, workspaceless: false }));
                            }}
                          >
                            <Text style={styles.pickerRowTitle} numberOfLines={1}>
                              {f.name} · {f.isWorktree ? "Git worktree（需显式选择）" : `${f.sessionCount} 个对话`}
                            </Text>
                            <Text style={styles.pickerRowSub} numberOfLines={1} ellipsizeMode="middle">
                              {f.path}
                            </Text>
                          </Pressable>
                        );
                      })
                    )}
                  </View>
                  {allMatchingFolders.length > filteredFolders.length ? (
                    <Text style={styles.hint}>
                      当前显示前 {filteredFolders.length} 个（共 {allMatchingFolders.length} 个），可输入关键词继续筛选。
                    </Text>
                  ) : null}
                </>
              )}
              <Text style={styles.hint}>
                选择目录时要求目录已在电脑端存在（绝不自动新建目录）；也可选择“不选目录 / 无工作区”。
              </Text>
            </View>

            {/* Title */}
            <View style={styles.section}>
              <Text style={styles.label}>对话标题（可选）</Text>
              <ImeSafeTextInput
                accessibilityLabel="对话标题"
                testID="vsc-new-title-input"
                style={styles.input}
                placeholder="简短标题，留空将自动截取首条提示"
                placeholderTextColor={theme.colors.foregroundMuted}
                initialValue={title}
                resetRevision={titleRev}
                onFocus={() => handleComposerFieldFocus("title")}
                onBlur={() => handleComposerFieldBlur("title")}
                onChangeText={(text) => {
                  userTouchedDraftRef.current = true;
                  bumpComposeDraftEditEpoch();
                  liveActiveFieldsRef.current = {
                    ...liveActiveFieldsRef.current,
                    title: text,
                  };
                  setTitle(text);
                  setRequestId(createClientRequestId("new"));
                  scheduleDraftSave(buildCurrentDraft({ title: text }));
                }}
              />
              <AttachmentPicker
                workspaceFolder={workspaceless ? null : cwd.trim() || null}
                attachments={imageAttachments}
                onChange={(next) => {
                  userTouchedDraftRef.current = true;
                  bumpComposeDraftEditEpoch();
                  setImageAttachments(next);
                  setRequestId(createClientRequestId("new"));
                }}
                theme={theme}
                compact={compact}
              />
            </View>

            {/* Prompt */}
            <View style={styles.section}>
              <Text style={styles.label}>首条提示词</Text>
              <ImeSafeTextInput
                ref={promptInputRef}
                accessibilityLabel="首条提示词"
                testID="vsc-new-prompt-input"
                style={styles.textarea}
                multiline
                placeholder="描述你希望 VS Code 对话执行的任务…"
                placeholderTextColor={theme.colors.foregroundMuted}
                initialValue={prompt}
                resetRevision={promptRev}
                onFocus={() => {
                  handleComposerFieldFocus("prompt");
                  schedulePromptInputReveal();
                }}
                onBlur={() => handleComposerFieldBlur("prompt")}
                onSelectionActiveChange={setIsInputSelecting}
                onCaretEdgeChange={(caret) => {
                  if (!caret.shouldReveal) return;
                  schedulePromptInputReveal();
                }}
                onAutoGrowMetricsChange={() => {
                  if (focusedFieldIdRef.current === "prompt") {
                    schedulePromptInputReveal();
                  }
                }}
                onChangeText={(text) => {
                  userTouchedDraftRef.current = true;
                  bumpComposeDraftEditEpoch();
                  liveActiveFieldsRef.current = {
                    ...liveActiveFieldsRef.current,
                    prompt: text,
                  };
                  setPrompt(text);
                  setRequestId(createClientRequestId("new"));
                  scheduleDraftSave(buildCurrentDraft({ prompt: text }));
                }}
              />
            </View>

            {/* Model selector trigger (overlay sheet renders at viewport level so bottom scroll never clips it) */}
            <View testID="vsc-new-model-section" style={styles.section}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={styles.label}>模型</Text>
                {selectedModel && selectedModel.thinkingLevels.length === 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="查看思考档位说明"
                    accessibilityState={{ expanded: showThinkingInfo }}
                    testID="vsc-new-thinking-info-toggle"
                    style={{
                      minHeight: MIN_TOUCH_TARGET,
                      paddingHorizontal: 10,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                    }}
                    onPress={() => {
                      if (keyboardVisible) Keyboard.dismiss();
                      overlay.toggle("thinkingInfo");
                    }}
                  >
                    <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                      思考档位
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="展开或收起模型列表"
                accessibilityState={{ expanded: modelPickerOpen }}
                testID="vsc-new-model-toggle"
                style={styles.selectedBox}
                onPress={() => {
                  if (modelPickerOpen) {
                    closeModelPicker();
                    return;
                  }
                  if (focusedFieldIdRef.current !== null) {
                    focusedFieldIdRef.current = null;
                    setFocusedFieldId(null);
                  }
                  if (keyboardVisible) Keyboard.dismiss();
                  void optionsQuery.refetch();
                  overlay.open("modelPicker");
                }}
              >
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.pickerRowTitle} numberOfLines={1}>
                    {selectedModel?.id || modelId || "请选择模型"}
                    {selectedModel?.isDefault ? " (本机默认)" : ""}
                  </Text>
                  {selectedModel && selectedModel.name !== selectedModel.id ? (
                    <Text style={styles.hint} numberOfLines={1}>
                      {selectedModel.name}
                    </Text>
                  ) : null}
                </View>
                <Icon
                  name={modelPickerOpen ? "ChevronUp" : "ChevronDown"}
                  size={18}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>
              {modelFallbackNotice ? (
                <Text style={styles.hint} testID="vsc-new-model-fallback-notice">
                  {modelFallbackNotice}
                </Text>
              ) : null}
            </View>

            {/* Thinking level selector (unavailable note renders in viewport overlay sheet via info icon) */}
            {selectedModel && selectedModel.thinkingLevels.length > 0 ? (
              <View style={styles.section} testID="vsc-new-thinking-section">
                <Text style={styles.label}>
                  {selectedModel.thinkingKind === "routing" ? "路由档位" : "思考强度（Thinking Level）"}
                </Text>
                <View style={styles.chipRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: thinking === null }}
                    testID="vsc-thinking-default"
                    style={[styles.chip, thinking === null ? styles.chipActive : null]}
                    onPress={() => {
                      dismissTransientOverlays();
                      userTouchedDraftRef.current = true;
                      userTouchedThinkingRef.current = true;
                      bumpComposeDraftEditEpoch();
                      liveActiveFieldsRef.current = {
                        ...liveActiveFieldsRef.current,
                        thinking: null,
                      };
                      setThinking(null);
                      setRequestId(createClientRequestId("new"));
                      scheduleDraftSave(buildCurrentDraft({ thinking: null }));
                    }}
                  >
                    <Text style={[styles.chipText, thinking === null ? styles.chipTextActive : null]}>
                      {selectedModel.defaultThinking
                        ? `模型默认 (${modelThinkingLabel(selectedModel, selectedModel.defaultThinking)})`
                        : "模型默认"}
                    </Text>
                  </Pressable>
                  {selectedModel.thinkingLevels.map((lvl) => {
                    const active = thinking === lvl;
                    return (
                      <Pressable
                        key={lvl}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        testID={`vsc-thinking-${lvl}`}
                        style={[styles.chip, active ? styles.chipActive : null]}
                        onPress={() => {
                          dismissTransientOverlays();
                          userTouchedDraftRef.current = true;
                          userTouchedThinkingRef.current = true;
                          bumpComposeDraftEditEpoch();
                          liveActiveFieldsRef.current = {
                            ...liveActiveFieldsRef.current,
                            thinking: lvl,
                          };
                          setThinking(lvl);
                          setRequestId(createClientRequestId("new"));
                          scheduleDraftSave(buildCurrentDraft({ thinking: lvl }));
                        }}
                      >
                        <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>
                          {modelThinkingLabel(selectedModel, lvl)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {validationError ? (
              <View style={styles.errorBox} testID="vsc-new-validation-error">
                <Text style={styles.errorText}>{validationError}</Text>
              </View>
            ) : null}
          </>
        )}
        </View>
      </ScrollView>
      </OutputTextLayoutBoundary>

      {hasVisibleBackdrop ? (
        <DismissBackdrop
          visible
          onDismiss={dismissTransientOverlays}
          testID="vsc-new-dismiss-backdrop"
          accessibilityLabel="收起模型选择或思考档位说明"
          zIndex={20}
          backgroundColor="rgba(0,0,0,0.28)"
        />
      ) : null}

      <View
        pointerEvents="box-none"
        style={[
          styles.overlaySheetAnchor,
          { bottom: newChatSheetBottomOffset },
        ]}
        testID="vsc-new-overlay-sheet"
      >
        <AnimatedCollapsiblePanel
          open={modelPickerOpen}
          estimatedHeight={Math.min(modelPickerMetrics.maxSheetHeight, 260)}
          maxAnimatedHeight={modelPickerMetrics.maxAnimatedHeight}
          slideOffsetPx={8}
          disabled={isInputSelecting}
          testID="vsc-new-model-motion"
        >
          <View
            style={[
              styles.modelPickerSheet,
              newChatCompactChrome ? { paddingVertical: 6, paddingHorizontal: 10, gap: 6 } : null,
              { maxHeight: modelPickerMetrics.maxSheetHeight },
            ]}
            testID="vsc-new-model-list"
          >
            {!newChatCompactChrome ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexShrink: 0,
                }}
              >
                <Text style={styles.label} numberOfLines={1}>
                  {`选择模型（${filteredModels.length} 项${isModelListScrollable ? " · 可滑动" : ""}）`}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="收起模型列表"
                  testID="vsc-new-model-close"
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    minWidth: MIN_TOUCH_TARGET,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  onPress={closeModelPicker}
                >
                  <Text style={styles.secondaryBtnText}>收起</Text>
                </Pressable>
              </View>
            ) : null}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                flexShrink: 0,
              }}
            >
              <ImeSafeTextInput
                accessibilityLabel="搜索可用模型"
                testID="vsc-new-model-search"
                style={[styles.input, { flex: 1, minWidth: 0 }]}
                placeholder={
                  newChatCompactChrome
                    ? `搜索模型（共 ${filteredModels.length} 项）…`
                    : "搜索模型 ID 或名称…"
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
                optionsQuery.data?.modelPreferencesWarning ||
                (selectedModel && selectedModel.thinkingLevels.length === 0)) ? (
                <ModelCatalogDisclosure
                  density={mobileDensity}
                  theme={theme}
                  compactLabel={modelCatalogChipLabel}
                  details={[
                    modelCatalogNote,
                    selectedModel && selectedModel.thinkingLevels.length === 0
                      ? "当前模型未暴露可调思考档位，将按模型默认配置运行。"
                      : null,
                  ].filter(Boolean).join(" ")}
                  warning={optionsQuery.data?.modelPreferencesWarning}
                  testID="vsc-new-model-catalog-disclosure"
                />
              ) : null}
              {newChatCompactChrome ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="收起模型列表"
                  testID="vsc-new-model-close"
                  style={{
                    minHeight: MIN_TOUCH_TARGET,
                    minWidth: MIN_TOUCH_TARGET,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                  onPress={closeModelPicker}
                >
                  <Text style={styles.secondaryBtnText}>收起</Text>
                </Pressable>
              ) : null}
            </View>
            {showThinkingNoteInPicker ? (
              <Text style={[styles.hint, { flexShrink: 0 }]} testID="vsc-new-thinking-unavailable-picker">
                当前模型未通过 VS Code Agent Host 暴露可调思考档位，将按模型默认配置运行（不代表模型本身不支持推理）。
              </Text>
            ) : null}
            <ScrollView
              testID="vsc-new-model-scroll"
              style={{
                height: modelPickerMetrics.listHeight,
                maxHeight: modelPickerMetrics.maxListHeight,
                flexShrink: 1,
              }}
              contentContainerStyle={{ paddingBottom: 6 }}
              scrollEnabled
              nestedScrollEnabled
              persistentScrollbar
              showsVerticalScrollIndicator
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
            >
              <View style={styles.pickerList}>
                {compactModelCatalogNote && mobileDensity === "conservative" ? (
                  <Text
                    style={[styles.hint, { paddingHorizontal: 12, paddingVertical: 8 }]}
                    testID="vsc-new-model-catalog-status"
                  >
                    {compactModelCatalogNote}
                  </Text>
                ) : null}
                {optionsQuery.data?.modelPreferencesWarning &&
                mobileDensity === "conservative" &&
                !newChatCompactChrome ? (
                  <Text
                    style={[styles.hint, { paddingHorizontal: 12, paddingVertical: 8 }]}
                    testID="vsc-new-model-preferences-warning"
                  >
                    {optionsQuery.data.modelPreferencesWarning}
                  </Text>
                ) : null}
                {filteredModels.length === 0 ? (
                  <View
                    style={[styles.pickerRow, newChatCompactChrome ? { paddingVertical: 6 } : null]}
                    testID="vsc-new-model-empty"
                  >
                    <Text style={styles.hint}>
                      {modelQuery.trim() ? "无匹配模型，请清除关键词重试。" : "VS Code 中没有可见的可用模型。"}
                    </Text>
                  </View>
                ) : (
                  modelGroups.map((group) => (
                    <View key={group.label}>
                      {!newChatCompactChrome ? (
                        <Text
                          style={[styles.hint, { paddingHorizontal: 12, paddingTop: 8, paddingBottom: 2, fontWeight: "700" }]}
                          testID={`vsc-new-model-group-${group.label}`}
                        >
                          {group.label}
                        </Text>
                      ) : null}
                      {group.models.map((m, index) => {
                        const selected = m.id === modelId;
                        const isRecentShortcut = group.label === "最近使用";
                        return (
                          <Pressable
                            key={`${group.label}:${m.id}`}
                            testID={`vsc-new-model-opt-${isRecentShortcut ? "recent-" : ""}${m.id}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            style={[
                              styles.pickerRow,
                              {
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                              },
                              mobileDensity === "compact"
                                ? { paddingVertical: 5, gap: 0 }
                                : newChatCompactChrome
                                  ? { paddingVertical: 6 }
                                  : null,
                              selected ? styles.pickerRowSelected : null,
                            ]}
                            onPress={() => handleSelectModel(m)}
                          >
                            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                              <Text style={styles.pickerRowTitle} numberOfLines={1}>
                                {m.name}
                                {m.isDefault ? " ★默认" : ""}
                              </Text>
                              {mobileDensity !== "compact" ? (
                                <Text style={styles.hint} numberOfLines={1}>
                                  {newChatCompactChrome && index === 0 ? `${group.label} · ` : ""}
                                  {mobileDensity === "conservative" ? `${m.id} · ` : ""}
                                  {m.thinkingLevels.length > 0
                                    ? m.thinkingLevels.map((level) => modelThinkingLabel(m, level)).join(" / ")
                                    : "按模型默认配置"}
                                </Text>
                              ) : null}
                            </View>
                            {selected ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
                          </Pressable>
                        );
                      })}
                    </View>
                  ))
                )}
                {optionsQuery.data?.modelPreferencesWarning &&
                mobileDensity === "conservative" &&
                newChatCompactChrome ? (
                  <Text
                    style={[styles.hint, { paddingHorizontal: 12, paddingVertical: 8 }]}
                    testID="vsc-new-model-preferences-warning"
                  >
                    {optionsQuery.data.modelPreferencesWarning}
                  </Text>
                ) : null}
              </View>
            </ScrollView>
          </View>
        </AnimatedCollapsiblePanel>

        {selectedModel && showThinkingInfo ? (
          <View style={styles.thinkingInfoSheet} testID="vsc-new-thinking-unavailable">
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text style={styles.label}>思考强度（Thinking Level）</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭思考档位说明"
                testID="vsc-new-thinking-info-close"
                style={{
                  minHeight: MIN_TOUCH_TARGET,
                  minWidth: MIN_TOUCH_TARGET,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                onPress={() => overlay.close("thinkingInfo")}
              >
                <Text style={styles.secondaryBtnText}>收起</Text>
              </Pressable>
            </View>
            <Text style={styles.hint}>
              当前模型未通过 VS Code Agent Host 暴露可调思考档位，将按模型默认配置运行（不代表模型本身不支持推理）。
            </Text>
          </View>
        ) : null}
      </View>
      </View>
      {isEditFormMounted && !hideFooterForCompactModelSearch ? (
        <OverlayDismissRegion
          active={hasVisibleBackdrop}
          onDismiss={dismissTransientOverlays}
          regionTestID="vsc-new-footer-bar"
          style={{
            paddingHorizontal: compact ? 12 : 18,
            paddingTop: 8,
            paddingBottom: resolveBottomSafeAreaPadding({
              compact,
              keyboardActive: keyboardVisible,
              hostBottomInset: bottomInset,
              fallbackCompact: safeWindowHeight >= 800 ? 34 : 18,
            }),
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Pressable
            accessibilityRole="button"
            testID="vsc-new-cancel"
            style={styles.secondaryBtn}
            onPress={handleAttemptClose}
          >
            <Text style={styles.secondaryBtnText}>取消</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            testID="vsc-new-next-confirm"
            style={styles.primaryBtn}
            onPress={() => handleProceedConfirm()}
          >
            <Text style={styles.primaryBtnText}>
              {createMutation.isPending
                ? "正在创建…"
                : "下一步：查看概览"}
            </Text>
          </Pressable>
          {Platform.OS !== "web" || isKeyboardActive ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="收起键盘"
              testID="vsc-new-dismiss-keyboard"
              style={{
                minWidth: MIN_TOUCH_TARGET,
                minHeight: 48,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
              onPress={() => {
                dismissTransientOverlays();
                handleDismissComposeKeyboard();
              }}
            >
              <KeyboardDismissIcon color={theme.colors.foregroundMuted} size={18} />
            </Pressable>
          ) : null}
        </OverlayDismissRegion>
      ) : null}
    </KeyboardAvoidingView>
    </View>
  );
}

export const NewChatModal = NewChatComposer;
