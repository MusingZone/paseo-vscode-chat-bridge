import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from "react-native";
import {
  createChatRpc,
  getComposeDraftRpc,
  getComposeOptionsRpc,
  saveComposeDraftRpc,
  type ComposeDraft,
  type ModelOption,
  type PreservedComposeDraft,
} from "../shared/contracts";
import { isPolicyBlockedModelId } from "../shared/formatters";
import {
  areComposeDraftContentsEquivalent,
  clearComposeDraftStore,
  createComposeDraftSnapshot,
  enqueueSerializedComposeDraftSave,
  getComposeServerAckVersion,
  getMemoryComposeSaveWarning,
  hasPendingOrInFlightComposeDraftSave,
  isComposeDraftActiveNonEmpty,
  isComposeDraftNonEmpty,
  mergeConflictingComposeDraftsLosslessly,
  nextUniqueSnapshotId,
  recordComposeServerAckVersion,
  setMemoryComposeSaveWarning,
  subscribeMemoryComposeSaveWarning,
  type ComposeDraftSaveWarning,
} from "./chat-draft-store";
import { ImeSafeTextInput } from "./ime-text-input";
import { useMeasuredKeyboardOffset } from "./keyboard-layout";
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
  preferredFolder?: string | null;
  onCreated: (created: CreatedChatInfo) => void;
  onDraftPresenceChange?: (hasDraft: boolean) => void;
}

// Client-session memory mirror so reopening the compose view restores immediately
let memoryComposeDraft: ComposeDraft | null = null;
// Monotonic epoch incremented each time the compose screen opens so React Query
// NEVER surfaces stale cached pre-submit draft data on reopen.
let composeDraftOpenEpoch = 0;

export function hasMemoryComposeDraft(): boolean {
  return isComposeDraftNonEmpty(memoryComposeDraft);
}

export function clearMemoryComposeDraft(): void {
  memoryComposeDraft = null;
  clearComposeDraftStore();
}

export function syncMemoryComposeDraft(draft: ComposeDraft | null): void {
  memoryComposeDraft = draft && isComposeDraftNonEmpty(draft) ? draft : null;
}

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
  preferredFolder,
  onCreated,
  onDraftPresenceChange,
}: NewChatModalProps) {
  const toast = useToast();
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
  const [title, setTitle] = useState(() => memoryComposeDraft?.title ?? "");
  const [prompt, setPrompt] = useState(() => memoryComposeDraft?.prompt ?? "");
  const [modelId, setModelId] = useState(() => memoryComposeDraft?.model ?? "");
  const [modelQuery, setModelQuery] = useState("");
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [showThinkingInfo, setShowThinkingInfo] = useState(false);
  const [thinking, setThinking] = useState<string | null>(() => memoryComposeDraft?.thinking ?? null);
  const [preservedDrafts, setPreservedDrafts] = useState<PreservedComposeDraft[]>(
    () => memoryComposeDraft?.preservedDrafts ?? [],
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string>(() => createClientRequestId("new"));
  const [initializedForOpen, setInitializedForOpen] = useState(false);
  const [draftHydrated, setDraftHydrated] = useState(() => Boolean(memoryComposeDraft));
  const [restoredBanner, setRestoredBanner] = useState(() => isComposeDraftActiveNonEmpty(memoryComposeDraft));
  const [discardMode, setDiscardMode] = useState<"close" | "clear" | null>(null);
  const [draftSaveWarning, setDraftSaveWarning] = useState<ComposeDraftSaveWarning | null>(() =>
    getMemoryComposeSaveWarning(),
  );
  const [confirmingOverwriteRemote, setConfirmingOverwriteRemote] = useState(false);
  const [isInputSelecting, setIsInputSelecting] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDraftSaveWarning(getMemoryComposeSaveWarning());
    setConfirmingOverwriteRemote(false);
    return subscribeMemoryComposeSaveWarning((nextWarn) => {
      if (!mountedRef.current) return;
      setDraftSaveWarning(nextWarn);
      setConfirmingOverwriteRemote(false);
    });
  }, []);

  // Separate revision counters for programmatic updates only (never bumped while typing)
  const [titleRev, setTitleRev] = useState(0);
  const [promptRev, setPromptRev] = useState(0);
  const [cwdRev, setCwdRev] = useState(0);
  const [folderQueryRev, setFolderQueryRev] = useState(0);
  const [modelQueryRev, setModelQueryRev] = useState(0);

  const userTouchedDraftRef = useRef(false);
  const userTouchedThinkingRef = useRef(false);
  const lastHandledDraftFetchRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submitLockRef = useRef(false);
  const prevOpenRef = useRef(open);

  const [draftOpenEpoch, setDraftOpenEpoch] = useState(() => {
    composeDraftOpenEpoch += 1;
    return composeDraftOpenEpoch;
  });

  const optionsQuery = useQuery({
    queryKey: ["vsc-compose-options"],
    queryFn: () => fetchOptions({}),
    enabled: open,
    staleTime: 10_000,
  });

  const draftQuery = useQuery({
    queryKey: ["vsc-compose-draft", draftOpenEpoch],
    queryFn: () => fetchDraft({}),
    enabled: open,
    staleTime: 0,
    retry: false,
  });

  const pendingSaveDraftRef = useRef<{ draft: ComposeDraft | null } | null>(null);
  const saveDraftRpcRef = useRef(saveDraftRpc);
  saveDraftRpcRef.current = saveDraftRpc;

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
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      pendingSaveDraftRef.current = null;
      const clean = nextDraft && isComposeDraftNonEmpty(nextDraft) ? nextDraft : null;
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
      pendingSaveDraftRef.current = { draft: clean };
      onDraftPresenceChange?.(Boolean(clean));
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        pendingSaveDraftRef.current = null;
        dispatchSerializedComposeDraft(clean);
      }, 350);
    },
    [onDraftPresenceChange, dispatchSerializedComposeDraft],
  );

  const flushPendingComposeDraft = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (pendingSaveDraftRef.current) {
      const { draft: toFlush } = pendingSaveDraftRef.current;
      pendingSaveDraftRef.current = null;
      dispatchSerializedComposeDraft(toFlush);
    }
  }, [dispatchSerializedComposeDraft]);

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
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background" || next === "inactive") {
        flushPendingComposeDraft();
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, [flushPendingComposeDraft]);

  // Re-open initialization from memory draft (preserve draft instead of wiping on close)
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      flushPendingComposeDraft();
      setStep("edit");
      setDiscardMode(null);
      setModelPickerOpen(false);
      setShowThinkingInfo(false);
      setValidationError(null);
      setInitializedForOpen(false);
      setDraftHydrated(Boolean(memoryComposeDraft));
      setConfirmingOverwriteRemote(false);
      setIsInputSelecting(false);
      setFolderQuery("");
      setModelQuery("");
      setFolderQueryRev((n) => n + 1);
      setModelQueryRev((n) => n + 1);
      setRequestId(createClientRequestId("new"));
      userTouchedDraftRef.current = false;
      userTouchedThinkingRef.current = false;
      lastHandledDraftFetchRef.current = 0;
      return;
    }

    if (!wasOpen) {
      composeDraftOpenEpoch += 1;
      setDraftOpenEpoch(composeDraftOpenEpoch);
      setDraftSaveWarning(getMemoryComposeSaveWarning());
      setConfirmingOverwriteRemote(false);
      setIsInputSelecting(false);
      lastHandledDraftFetchRef.current = 0;
      if (memoryComposeDraft) {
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
        setPreservedDrafts([]);
        setDraftHydrated(false);
      }
    }
  }, [open]);

  // Hydrate daemon-persisted draft ONLY from genuine authoritative server GET responses.
  // Surface load errors visibly without overwriting disk, and never allow a late GET
  // arriving after local typing started to silently overwrite unobserved remote text.
  useEffect(() => {
    if (!open) return;
    if (draftQuery.isError) {
      setDraftHydrated(true);
      return;
    }
    if (draftQuery.isLoading || draftQuery.isFetching || !draftQuery.data) return;
    const fetchStamp = draftQuery.dataUpdatedAt || 1;
    if (lastHandledDraftFetchRef.current === fetchStamp) {
      if (!draftHydrated) setDraftHydrated(true);
      return;
    }
    lastHandledDraftFetchRef.current = fetchStamp;

    const diskDraft = draftQuery.data.draft ?? null;
    const serverRev: number | null =
      draftQuery.data.currentRevision !== undefined
        ? draftQuery.data.currentRevision
        : typeof diskDraft?.revision === "number"
          ? diskDraft.revision
          : diskDraft
            ? null
            : 0;
    const serverTs: string | null =
      draftQuery.data.currentUpdatedAt !== undefined
        ? draftQuery.data.currentUpdatedAt
        : (diskDraft?.updatedAt ?? null);

    if (!diskDraft || !isComposeDraftNonEmpty(diskDraft)) {
      const existingAck = getComposeServerAckVersion();
      if (!userTouchedDraftRef.current || !existingAck || serverRev === 0) {
        recordComposeServerAckVersion({ revision: serverRev, updatedAt: serverTs });
      }
      setDraftHydrated(true);
      return;
    }

    const localHasEdits = isComposeDraftNonEmpty(memoryComposeDraft);
    const divergentFromDisk =
      localHasEdits && memoryComposeDraft
        ? !areComposeDraftContentsEquivalent(memoryComposeDraft, diskDraft)
        : userTouchedDraftRef.current;

    if (divergentFromDisk) {
      const existingAck = getComposeServerAckVersion();
      const isOwnInFlightLag =
        hasPendingOrInFlightComposeDraftSave() &&
        (existingAck === null ||
          serverRev === null ||
          (existingAck.revision !== null && serverRev <= existingAck.revision));
      if (isOwnInFlightLag) {
        setDraftHydrated(true);
        return;
      }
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

    recordComposeServerAckVersion({ revision: serverRev, updatedAt: serverTs });
    memoryComposeDraft = diskDraft;
    setTitle(diskDraft.title);
    setPrompt(diskDraft.prompt);
    setCwd(diskDraft.cwd);
    setWorkspaceless(diskDraft.workspaceless);
    setPreservedDrafts(diskDraft.preservedDrafts ?? []);
    if (diskDraft.model && !isPolicyBlockedModelId(diskDraft.model, optionsQuery.data?.blockedModels)) {
      setModelId(diskDraft.model);
      setThinking(diskDraft.thinking);
    }
    setTitleRev((n) => n + 1);
    setPromptRev((n) => n + 1);
    setCwdRev((n) => n + 1);
    setRestoredBanner(isComposeDraftActiveNonEmpty(diskDraft));
    onDraftPresenceChange?.(isComposeDraftNonEmpty(diskDraft));
    setDraftHydrated(true);
  }, [
    open,
    draftHydrated,
    draftQuery.data,
    draftQuery.dataUpdatedAt,
    draftQuery.isLoading,
    draftQuery.isFetching,
    draftQuery.isError,
    onDraftPresenceChange,
  ]);

  // Pre-select defaults once options and draft hydration settle, without clobbering restored draft values
  useEffect(() => {
    if (!open || !draftHydrated || initializedForOpen || !optionsQuery.data?.connected) return;
    const data = optionsQuery.data;

    if (!workspaceless && !cwd.trim()) {
      const initialFolder = preferredFolder?.trim() || data.folders[0]?.path || "";
      if (initialFolder) {
        setCwd(initialFolder);
        setCwdRev((n) => n + 1);
      } else {
        setWorkspaceless(true);
      }
    }

    const blockedModels = data.blockedModels ?? [];
    const eligible = data.models.filter((m) => !isPolicyBlockedModelId(m.id, blockedModels, m.name));
    const matchedModel = modelId
      ? eligible.find((m) => m.id.toLowerCase() === modelId.toLowerCase()) ?? null
      : null;

    if (matchedModel) {
      if (matchedModel.id !== modelId) {
        setModelId(matchedModel.id);
      }
      if (thinking && !matchedModel.thinkingLevels.includes(thinking)) {
        const defaultThink = data.defaultThinking?.toLowerCase() ?? null;
        setThinking(
          matchedModel.isDefault && defaultThink && matchedModel.thinkingLevels.includes(defaultThink)
            ? defaultThink
            : null,
        );
      }
    } else {
      const defaultMatch =
        (data.defaultModel &&
          eligible.find((m) => m.id.toLowerCase() === data.defaultModel?.toLowerCase())) ||
        eligible.find((m) => m.policyState === "enabled") ||
        eligible[0] ||
        null;

      if (defaultMatch) {
        setModelId(defaultMatch.id);
        const defaultThink = data.defaultThinking?.toLowerCase() ?? null;
        if (
          defaultMatch.isDefault &&
          defaultThink &&
          defaultMatch.thinkingLevels.includes(defaultThink)
        ) {
          setThinking(defaultThink);
        } else {
          setThinking(null);
        }
      }
    }

    setInitializedForOpen(true);
  }, [open, draftHydrated, initializedForOpen, optionsQuery.data, preferredFolder, workspaceless, cwd, modelId, thinking]);

  const blockedModels = optionsQuery.data?.blockedModels ?? [];
  const eligibleModels = useMemo(() => {
    const raw = optionsQuery.data?.models ?? [];
    return raw.filter((m) => !isPolicyBlockedModelId(m.id, blockedModels, m.name));
  }, [optionsQuery.data, blockedModels]);

  const selectedModel: ModelOption | null = useMemo(
    () => eligibleModels.find((m) => m.id.toLowerCase() === modelId.toLowerCase()) ?? null,
    [eligibleModels, modelId],
  );

  useEffect(() => {
    setShowThinkingInfo(false);
  }, [modelId]);

  const allMatchingFolders = useMemo(() => {
    const all = optionsQuery.data?.folders ?? [];
    const q = folderQuery.trim().toLowerCase();
    return q
      ? all.filter((f) => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q))
      : all;
  }, [optionsQuery.data, folderQuery]);

  const filteredFolders = useMemo(() => allMatchingFolders.slice(0, 12), [allMatchingFolders]);

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return eligibleModels;
    return eligibleModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [eligibleModels, modelQuery]);

  // Read latest memory mirror first so rapid same-tick updates (e.g. title + prompt
  // in one React batch) never clobber each other with stale closure state.
  const buildCurrentDraft = useCallback(
    (overrides?: Partial<ComposeDraft>): ComposeDraft => {
      const nextPreserved =
        overrides && "preservedDrafts" in overrides
          ? overrides.preservedDrafts
          : (memoryComposeDraft?.preservedDrafts ?? preservedDrafts);
      return {
        title: overrides && "title" in overrides ? (overrides.title ?? "") : (memoryComposeDraft?.title ?? title),
        prompt: overrides && "prompt" in overrides ? (overrides.prompt ?? "") : (memoryComposeDraft?.prompt ?? prompt),
        cwd: overrides && "cwd" in overrides ? (overrides.cwd ?? "") : (memoryComposeDraft?.cwd ?? cwd),
        workspaceless:
          overrides && "workspaceless" in overrides
            ? Boolean(overrides.workspaceless)
            : (memoryComposeDraft?.workspaceless ?? workspaceless),
        model: overrides && "model" in overrides ? (overrides.model ?? "") : (memoryComposeDraft?.model ?? modelId),
        thinking:
          overrides && "thinking" in overrides
            ? (overrides.thinking ?? null)
            : (memoryComposeDraft?.thinking ?? thinking),
        ...(Array.isArray(nextPreserved) && nextPreserved.length > 0 ? { preservedDrafts: nextPreserved } : {}),
        updatedAt: new Date().toISOString(),
      };
    },
    [title, prompt, cwd, workspaceless, modelId, thinking, preservedDrafts],
  );

  // Clears ONLY the active compose fields; NEVER deletes retained recovery snapshots (`preservedDrafts`)!
  const resetAllFieldsAndClearDraft = useCallback(() => {
    const keepPreserved = memoryComposeDraft?.preservedDrafts ?? preservedDrafts;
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
    setStep("edit");
    setTitle("");
    setPrompt("");
    setModelId("");
    setThinking(null);
    setInitializedForOpen(false);
    userTouchedDraftRef.current = false;
    userTouchedThinkingRef.current = false;
    setFolderQuery("");
    setModelQuery("");
    setManualFolderMode(false);
    setModelPickerOpen(false);
    setValidationError(null);
    setDiscardMode(null);
    setRestoredBanner(false);
    setTitleRev((n) => n + 1);
    setPromptRev((n) => n + 1);
    setFolderQueryRev((n) => n + 1);
    setModelQueryRev((n) => n + 1);
    setRequestId(createClientRequestId("new"));
  }, [persistDraftNow, preservedDrafts]);

  const createMutation = useMutation({
    mutationFn: () => {
      const effectiveModel = selectedModel?.id ?? modelId.trim();
      const effectiveThinking =
        selectedModel && thinking && selectedModel.thinkingLevels.includes(thinking)
          ? thinking
          : null;
      return createChat({
        requestId,
        cwd: workspaceless ? null : cwd.trim(),
        workspaceless,
        prompt: prompt.trim(),
        title: title.trim() || undefined,
        model: effectiveModel,
        thinking: effectiveThinking,
      });
    },
    onSuccess: (res) => {
      resetAllFieldsAndClearDraft();
      toast.show(
        res.deduplicated ? `已创建（去重保护）：${res.title}` : `已创建对话：${res.title}`,
        { variant: "success" },
      );
      onOpenChange(false);
      onCreated({
        resource: res.resource,
        chatUri: res.chatUri,
        title: res.title,
        model: res.model,
        folder: res.folder,
        workspaceless: res.workspaceless,
      });
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setValidationError(msg);
      toast.error(msg);
    },
    onSettled: () => {
      submitLockRef.current = false;
    },
  });

  const handleSelectModel = (model: ModelOption) => {
    userTouchedDraftRef.current = true;
    let nextThinking: string | null = null;
    if (model.thinkingLevels.length > 0) {
      if (thinking && model.thinkingLevels.includes(thinking)) {
        nextThinking = thinking;
      } else if (!userTouchedThinkingRef.current) {
        const defaultThink = optionsQuery.data?.defaultThinking?.toLowerCase() ?? null;
        if (model.isDefault && defaultThink && model.thinkingLevels.includes(defaultThink)) {
          nextThinking = defaultThink;
        }
      }
    }
    setModelId(model.id);
    setThinking(nextThinking);
    setModelPickerOpen(false);
    setRequestId(createClientRequestId("new"));
    scheduleDraftSave(buildCurrentDraft({ model: model.id, thinking: nextThinking }));
  };

  const handleProceedConfirm = () => {
    if (!workspaceless && !cwd.trim()) {
      setValidationError("请选择一个工作目录，或选择“无工作区（不选目录）”。");
      return;
    }
    if (!prompt.trim()) {
      setValidationError("请输入首条提示词。");
      return;
    }
    if (!modelId.trim() || isPolicyBlockedModelId(modelId, blockedModels)) {
      setValidationError("请选择可用的模型（当前模型未填写或已被本地 blockedModels 配置拦截）。");
      return;
    }
    setValidationError(null);
    setDiscardMode(null);
    setStep("confirm");
  };

  const hasUnsavedContent = Boolean(title.length > 0 || prompt.length > 0);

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
      setDiscardMode(null);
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
    [preservedDrafts, buildCurrentDraft, persistDraftNow, toast],
  );

  const handleDiscardPreservedDraft = useCallback(
    (snapId: string) => {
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
    [preservedDrafts, buildCurrentDraft, persistDraftNow],
  );

  const handleAttemptClose = () => {
    if (createMutation.isPending || submitLockRef.current) return;
    if (step === "confirm") {
      setStep("edit");
      return;
    }
    if (hasUnsavedContent) {
      setDiscardMode("close");
      return;
    }
    onOpenChange(false);
  };

  const handleKeepDraftAndLeave = () => {
    persistDraftNow(buildCurrentDraft());
    setDiscardMode(null);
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
        minHeight: 120,
        maxHeight: 240,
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

  if (!open) return null;

  const hostDisconnected =
    optionsQuery.data && !optionsQuery.data.connected ? optionsQuery.data.hostError : null;
  const isWaitingForInitialData = optionsQuery.isLoading || !draftHydrated;

  return (
    <View ref={containerRef} onLayout={onContainerLayout} style={styles.root}>
      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={keyboardVerticalOffset}
        testID="vsc-new-chat-screen"
      >
      <View style={styles.header}>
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
            accessibilityLabel="清空草稿"
            testID="vsc-new-clear-draft"
            style={styles.headerClearBtn}
            onPress={() => setDiscardMode("clear")}
          >
            <Text style={styles.headerClearText}>清空</Text>
          </Pressable>
        ) : (
          <View style={{ width: MIN_TOUCH_TARGET }} />
        )}
      </View>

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
              onPress={() => setDiscardMode(null)}
            >
              <Text style={styles.secondaryBtnText}>继续编辑</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {draftQuery.isError ? (
        <View style={[styles.errorBox, { marginHorizontal: compact ? 12 : 18, marginTop: 10 }]} testID="vsc-new-draft-load-error">
          <Text style={styles.errorText}>
            本地新建草稿读取失败（已有文件未被覆盖）：
            {draftQuery.error instanceof Error
              ? draftQuery.error.message
              : String(draftQuery.error || "未知错误")}
          </Text>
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
                    setConfirmingOverwriteRemote(false);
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
                  onPress={() => setConfirmingOverwriteRemote(false)}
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
                    setConfirmingOverwriteRemote(false);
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
                onPress={() => setConfirmingOverwriteRemote(true)}
              >
                <Text style={styles.primaryBtnText}>覆盖服务端草稿…</Text>
              </Pressable>
            </View>
          )}
        </View>
      ) : null}

      <ScrollView
        testID="vsc-new-chat-scroll"
        style={styles.scroll}
        contentContainerStyle={styles.content}
        scrollEnabled={!isInputSelecting}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {restoredBanner && step === "edit" ? (
          <View style={styles.draftInfoBar} testID="vsc-new-draft-restored">
            <Icon name="FileText" size={16} color={theme.colors.accent} />
            <Text style={styles.draftInfoText}>已恢复上次未发送的草稿。</Text>
            <Pressable
              accessibilityRole="button"
              style={styles.linkBtn}
              onPress={() => setDiscardMode("clear")}
            >
              <Text style={styles.linkText}>清空草稿</Text>
            </Pressable>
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
                      ? ` · thinking: ${thinking}`
                      : " · 模型默认档位"}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.hint}>首条提示词</Text>
                <Text selectable style={styles.summaryVal}>
                  {prompt.trim()}
                </Text>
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
                onPress={() => {
                  if (submitLockRef.current || createMutation.isPending) return;
                  submitLockRef.current = true;
                  createMutation.mutate();
                }}
              >
                <Text style={styles.primaryBtnText}>
                  {createMutation.isPending ? "正在创建…" : "确认创建并发送"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={styles.section} testID="vsc-new-edit-step">
            {/* Folder picker + Workspaceless option */}
            <View style={styles.section}>
              <View style={styles.labelRow}>
                <Text style={styles.label}>工作目录</Text>
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-new-manual-folder-toggle"
                  style={styles.linkBtn}
                  onPress={() => {
                    setManualFolderMode((v) => !v);
                    if (workspaceless) setWorkspaceless(false);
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
                  userTouchedDraftRef.current = true;
                  setWorkspaceless(true);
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
                  placeholder="例如 D:\Projects\my-app 或 /workspace/my-app"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  initialValue={cwd}
                  resetRevision={cwdRev}
                  onChangeText={(text) => {
                    userTouchedDraftRef.current = true;
                    setCwd(text);
                    setWorkspaceless(false);
                    setRequestId(createClientRequestId("new"));
                    scheduleDraftSave(buildCurrentDraft({ cwd: text, workspaceless: false }));
                  }}
                  autoCapitalize="none"
                />
              ) : (
                <>
                  {!workspaceless && cwd ? (
                    <View style={styles.selectedBox}>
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
                              userTouchedDraftRef.current = true;
                              setWorkspaceless(false);
                              setCwd(f.path);
                              setCwdRev((n) => n + 1);
                              setRequestId(createClientRequestId("new"));
                              scheduleDraftSave(buildCurrentDraft({ cwd: f.path, workspaceless: false }));
                            }}
                          >
                            <Text style={styles.pickerRowTitle} numberOfLines={1}>
                              {f.name} · {f.sessionCount} 个对话
                            </Text>
                            <Text style={styles.pickerRowSub} numberOfLines={1}>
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
                onChangeText={(text) => {
                  userTouchedDraftRef.current = true;
                  setTitle(text);
                  setRequestId(createClientRequestId("new"));
                  scheduleDraftSave(buildCurrentDraft({ title: text }));
                }}
              />
            </View>

            {/* Prompt */}
            <View style={styles.section}>
              <Text style={styles.label}>首条提示词</Text>
              <ImeSafeTextInput
                accessibilityLabel="首条提示词"
                testID="vsc-new-prompt-input"
                style={styles.textarea}
                multiline
                placeholder="描述你希望 VS Code 对话执行的任务…"
                placeholderTextColor={theme.colors.foregroundMuted}
                initialValue={prompt}
                resetRevision={promptRev}
                onSelectionActiveChange={setIsInputSelecting}
                onChangeText={(text) => {
                  userTouchedDraftRef.current = true;
                  setPrompt(text);
                  setRequestId(createClientRequestId("new"));
                  scheduleDraftSave(buildCurrentDraft({ prompt: text }));
                }}
              />
            </View>

            {/* Model selector */}
            <View style={styles.section}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={styles.label}>模型（已过滤受限模型）</Text>
                {selectedModel && selectedModel.thinkingLevels.length === 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="查看思考档位说明"
                    testID="vsc-new-thinking-info-toggle"
                    style={{
                      minHeight: 28,
                      paddingHorizontal: 8,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                    }}
                    onPress={() => setShowThinkingInfo((v) => !v)}
                  >
                    <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                      思考档位
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="展开或收起模型列表"
                testID="vsc-new-model-toggle"
                style={styles.selectedBox}
                onPress={() => {
                  setModelPickerOpen((v) => {
                    if (!v && keyboardVisible) {
                      Keyboard.dismiss();
                    }
                    return !v;
                  });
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
                  name={modelPickerOpen ? "ChevronDown" : "ChevronRight"}
                  size={18}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>

              {modelPickerOpen ? (
                <View style={{ gap: 8 }} testID="vsc-new-model-list">
                  <ImeSafeTextInput
                    accessibilityLabel="搜索可用模型"
                    testID="vsc-new-model-search"
                    style={styles.input}
                    placeholder="搜索模型 ID 或名称…"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    initialValue={modelQuery}
                    resetRevision={modelQueryRev}
                    onFocus={onInputFocus}
                    onChangeText={setModelQuery}
                  />
                  {selectedModel && selectedModel.thinkingLevels.length === 0 ? (
                    <Text style={styles.hint} testID="vsc-new-thinking-unavailable-picker">
                      当前模型未通过 VS Code Agent Host 暴露可调思考档位，将按模型默认配置运行（不代表模型本身不支持推理）。
                    </Text>
                  ) : null}
                  <ScrollView style={{ maxHeight: 220 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                    <View style={styles.pickerList}>
                      {filteredModels.map((m) => {
                        const selected = m.id === modelId;
                        return (
                          <Pressable
                            key={m.id}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            style={[styles.pickerRow, selected ? styles.pickerRowSelected : null]}
                            onPress={() => handleSelectModel(m)}
                          >
                            <Text style={styles.pickerRowTitle} numberOfLines={1}>
                              {m.id}
                              {m.isDefault ? " ★默认" : ""}
                            </Text>
                            <Text style={styles.hint} numberOfLines={1}>
                              {m.name}
                              {m.policyState === "enabled" ? " · 已启用" : ""}
                              {m.thinkingLevels.length > 0
                                ? ` · thinking: ${m.thinkingLevels.join("/")}`
                                : ""}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </ScrollView>
                </View>
              ) : null}
            </View>

            {/* Thinking level selector (unavailable note shown ONLY on demand via info icon) */}
            {selectedModel && selectedModel.thinkingLevels.length > 0 ? (
              <View style={styles.section} testID="vsc-new-thinking-section">
                <Text style={styles.label}>思考强度（Thinking Level）</Text>
                <View style={styles.chipRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: thinking === null }}
                    testID="vsc-thinking-default"
                    style={[styles.chip, thinking === null ? styles.chipActive : null]}
                    onPress={() => {
                      userTouchedDraftRef.current = true;
                      userTouchedThinkingRef.current = true;
                      setThinking(null);
                      setRequestId(createClientRequestId("new"));
                      scheduleDraftSave(buildCurrentDraft({ thinking: null }));
                    }}
                  >
                    <Text style={[styles.chipText, thinking === null ? styles.chipTextActive : null]}>
                      模型默认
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
                          userTouchedDraftRef.current = true;
                          userTouchedThinkingRef.current = true;
                          setThinking(lvl);
                          setRequestId(createClientRequestId("new"));
                          scheduleDraftSave(buildCurrentDraft({ thinking: lvl }));
                        }}
                      >
                        <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>
                          {lvl}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : selectedModel && showThinkingInfo ? (
              <View style={styles.section} testID="vsc-new-thinking-unavailable">
                <Text style={styles.label}>思考强度（Thinking Level）</Text>
                <Text style={styles.hint}>
                  当前模型未通过 VS Code Agent Host 暴露可调思考档位，将按模型默认配置运行（不代表模型本身不支持推理）。
                </Text>
              </View>
            ) : null}

            {validationError ? (
              <View style={styles.errorBox} testID="vsc-new-validation-error">
                <Text style={styles.errorText}>{validationError}</Text>
              </View>
            ) : null}
          </View>
        )}
      </ScrollView>
      {step === "edit" && !isWaitingForInitialData && !hostDisconnected ? (
        <View
          testID="vsc-new-footer-bar"
          style={{
            paddingHorizontal: compact ? 12 : 18,
            paddingTop: 8,
            paddingBottom: keyboardVisible ? 8 : compact ? 20 : 12,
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
            onPress={handleProceedConfirm}
          >
            <Text style={styles.primaryBtnText}>下一步：确认创建</Text>
          </Pressable>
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
              flushPendingComposeDraft();
              Keyboard.dismiss();
            }}
          >
            <Icon name="ChevronDown" size={18} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}
    </KeyboardAvoidingView>
    </View>
  );
}

export const NewChatModal = NewChatComposer;
