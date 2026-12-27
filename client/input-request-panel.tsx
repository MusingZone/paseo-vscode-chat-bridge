import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Keyboard, Platform, Pressable, ScrollView, Text, View } from "react-native";
import {
  answerInputRpc,
  confirmToolRpc,
  type InputNeededItem,
  type InputQuestion,
  type QuestionAnswerInput,
  type QuestionDraftState,
  type ToolConfirmOption,
} from "../shared/contracts";
import { parseFileLinkTarget, type ParsedFileLinkRef } from "../shared/file-links";
import {
  countGraphemes,
  hasMoreGraphemesThan,
  sliceGraphemes,
  truncateGraphemes,
} from "../shared/formatters";
import { ImeSafeTextInput, type ImeSafeTextInputHandle } from "./ime-text-input";
import { KeyboardDismissIcon } from "./keyboard-dismiss-icon";
import { MarkdownView } from "./markdown-view";
import { useOperationToast as useToast } from "./operation-toast";
import {
  OutputTextLayoutBoundary,
  SelectableOutputText,
  useOutputTextScrollFreeze,
} from "./selectable-output-text";
import { useLatestRequestGuard, type RequestToken } from "./request-guard";
import { createClientRequestId, MIN_TOUCH_TARGET, MONO_FONT } from "./styles";

export interface AnswerKeyboardAction {
  itemId: string;
  label: string;
  pending: boolean;
  submitted: boolean;
  submit: () => void;
}

export interface InputRequestPanelProps {
  theme: PluginTheme;
  compact: boolean;
  sessionUri: string;
  chatUri: string | null;
  items: InputNeededItem[];
  fallback: boolean;
  savedInputDrafts?: Record<string, Record<string, QuestionDraftState>>;
  /** Parent-synced answer-input focus state so footer dismiss-keyboard clears card header immediately. */
  isAnswerInputFocused?: boolean;
  /** Controlled by parent `useExclusiveOverlay` so cancel-confirm participates in mutual exclusion & BackHandler. */
  confirmingCancelItemId?: string | null;
  onConfirmingCancelChange?: (itemId: string, open: boolean) => void;
  onDismissFloatingOverlays?: () => void;
  onInputDraftChange?: (
    requestId: string,
    drafts: Record<string, QuestionDraftState> | null,
    targetSessionUri?: string,
  ) => void;
  onInputSelectionActiveChange?: (active: boolean) => void;
  onOutputSelectionActiveChange?: (active: boolean) => void;
  onInputInteractionActivity?: () => void;
  onInputInteractionEnd?: () => void;
  onInputCompositionActiveChange?: (active: boolean) => void;
  onInputFocus?: (input: ImeSafeTextInputHandle | null) => void;
  onInputBlur?: (input: ImeSafeTextInputHandle | null) => void;
  onInputLayoutChange?: (input: ImeSafeTextInputHandle | null) => void;
  onKeyboardActionChange?: (
    itemId: string,
    action: AnswerKeyboardAction | null,
  ) => void;
  onOpenFileLink?: (ref: ParsedFileLinkRef) => void;
  onResolved: () => void;
}

interface QuestionDraft {
  selected?: string;
  selectedMany: string[];
  freeform: string;
  text: string;
  booleanValue?: boolean;
}

function defaultDraftForQuestion(q: InputQuestion, saved?: QuestionDraftState): QuestionDraft {
  if (saved) {
    return {
      selected: saved.selected,
      selectedMany: Array.isArray(saved.selectedMany) ? [...saved.selectedMany] : [],
      freeform: saved.freeform ?? "",
      text: saved.text ?? "",
      booleanValue: saved.booleanValue,
    };
  }
  if (q.kind === "boolean" && typeof q.defaultValue === "boolean") {
    return { selectedMany: [], freeform: "", text: "", booleanValue: q.defaultValue };
  }
  if (
    (q.kind === "text" || q.kind === "number" || q.kind === "integer") &&
    q.defaultValue !== null &&
    q.defaultValue !== undefined
  ) {
    return { selectedMany: [], freeform: "", text: String(q.defaultValue) };
  }
  return { selectedMany: [], freeform: "", text: "" };
}

function toPersistedQuestionDrafts(drafts: Record<string, QuestionDraft>): Record<string, QuestionDraftState> | null {
  const out: Record<string, QuestionDraftState> = {};
  let any = false;
  for (const [qid, d] of Object.entries(drafts)) {
    const entry: QuestionDraftState = {};
    if (d.selected && d.selected.trim()) { entry.selected = d.selected; any = true; }
    if (d.selectedMany.length > 0) { entry.selectedMany = d.selectedMany; any = true; }
    if (d.freeform.trim()) { entry.freeform = d.freeform; any = true; }
    if (d.text.trim()) { entry.text = d.text; any = true; }
    if (typeof d.booleanValue === "boolean") { entry.booleanValue = d.booleanValue; any = true; }
    if (Object.keys(entry).length > 0) out[qid] = entry;
  }
  return any ? out : null;
}

function isDenyOption(opt: ToolConfirmOption): boolean {
  if (opt.kind === "approve" || opt.kind === "allow") return false;
  if (opt.kind === "deny" || opt.kind === "cancel" || opt.kind === "reject") return true;
  return /\b(deny|reject|cancel|decline)\b|拒绝|取消/i.test(`${opt.id} ${opt.label}`);
}

interface ChatInputCardProps {
  theme: PluginTheme;
  compact: boolean;
  sessionUri: string;
  fallbackChatUri: string | null;
  item: InputNeededItem;
  savedDraftForRequest?: Record<string, QuestionDraftState>;
  isAnswerInputFocused?: boolean;
  confirmingCancelControlled?: boolean;
  onConfirmingCancelChange?: (itemId: string, open: boolean) => void;
  onDismissFloatingOverlays?: () => void;
  onDraftChange?: (
    requestId: string,
    drafts: Record<string, QuestionDraftState> | null,
    targetSessionUri?: string,
  ) => void;
  onInputSelectionActiveChange?: (active: boolean) => void;
  onOutputSelectionActiveChange?: (active: boolean) => void;
  onInputInteractionActivity?: () => void;
  onInputInteractionEnd?: () => void;
  onInputCompositionActiveChange?: (active: boolean) => void;
  onInputFocus?: (input: ImeSafeTextInputHandle | null) => void;
  onInputBlur?: (input: ImeSafeTextInputHandle | null) => void;
  onInputLayoutChange?: (input: ImeSafeTextInputHandle | null) => void;
  onKeyboardActionChange?: (
    itemId: string,
    action: AnswerKeyboardAction | null,
  ) => void;
  onOpenFileLink?: (ref: ParsedFileLinkRef) => void;
  onResolved: () => void;
}

const ChatInputCard = memo(function ChatInputCard({
  theme,
  compact,
  sessionUri,
  fallbackChatUri,
  item,
  savedDraftForRequest,
  isAnswerInputFocused,
  confirmingCancelControlled,
  onConfirmingCancelChange,
  onDismissFloatingOverlays,
  onDraftChange,
  onInputSelectionActiveChange,
  onOutputSelectionActiveChange,
  onInputInteractionActivity,
  onInputInteractionEnd,
  onInputCompositionActiveChange,
  onInputFocus,
  onInputBlur,
  onInputLayoutChange,
  onKeyboardActionChange,
  onOpenFileLink,
  onResolved,
}: ChatInputCardProps) {
  const toast = useToast();
  const answerInput = useRpc(answerInputRpc);

  const hasQuestions = Boolean(item.questions && item.questions.length > 0);
  const questions: InputQuestion[] = useMemo(
    () => (hasQuestions ? (item.questions ?? []) : []),
    [hasQuestions, item.questions],
  );
  const cancelOverlayId = item.requestId || item.id;

  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>(() => {
    const init: Record<string, QuestionDraft> = {};
    for (const q of questions) {
      init[q.id] = defaultDraftForQuestion(q, savedDraftForRequest?.[q.id]);
    }
    return init;
  });
  const draftsRef = useRef<Record<string, QuestionDraft>>(drafts);
  const [inputResetRev, setInputResetRev] = useState(0);
  const [freeformRevs, setFreeformRevs] = useState<Record<string, number>>({});
  const [localConfirmingCancel, setLocalConfirmingCancel] = useState(false);
  const isCancelControlled =
    typeof confirmingCancelControlled === "boolean" && typeof onConfirmingCancelChange === "function";
  const confirmingCancel = isCancelControlled ? confirmingCancelControlled : localConfirmingCancel;
  const setConfirmingCancel = useCallback(
    (next: boolean) => {
      if (isCancelControlled) {
        onConfirmingCancelChange?.(cancelOverlayId, next);
      } else {
        setLocalConfirmingCancel(next);
      }
    },
    [isCancelControlled, onConfirmingCancelChange, cancelOverlayId],
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<"accept" | "decline" | "cancel" | null>(null);
  const [submittedDecisionKey, setSubmittedDecisionKey] = useState<string | null>(null);
  // Track the exact focused field ID rather than a single boolean so out-of-order
  // `Q1.onBlur` arriving after `Q2.onFocus` can NEVER clear focus prematurely.
  const [focusedFieldId, setFocusedFieldId] = useState<string | null>(null);

  const itemKey = `${sessionUri}:${item.id}:${item.requestId || ""}`;
  const requestGuard = useLatestRequestGuard(itemKey);

  const decisionRequestIdsRef = useRef(new Map<string, string>());
  const userTouchedRef = useRef(false);
  const focusedFieldIdRef = useRef<string | null>(null);
  const inputRefs = useRef(new Map<string, ImeSafeTextInputHandle>());
  const focusedInputRef = useRef<ImeSafeTextInputHandle | null>(null);
  const onInputFocusRef = useRef(onInputFocus);
  const onInputBlurRef = useRef(onInputBlur);
  const onInputLayoutChangeRef = useRef(onInputLayoutChange);
  const onInputSelectionActiveChangeRef = useRef(onInputSelectionActiveChange);
  const onOutputSelectionActiveChangeRef = useRef(onOutputSelectionActiveChange);
  const onDismissFloatingOverlaysRef = useRef(onDismissFloatingOverlays);
  const setConfirmingCancelRef = useRef(setConfirmingCancel);
  const onDraftChangeRef = useRef(onDraftChange);
  const onResolvedRef = useRef(onResolved);
  const onKeyboardActionChangeRef = useRef(onKeyboardActionChange);

  useLayoutEffect(() => {
    draftsRef.current = drafts;
    onInputFocusRef.current = onInputFocus;
    onInputBlurRef.current = onInputBlur;
    onInputLayoutChangeRef.current = onInputLayoutChange;
    onInputSelectionActiveChangeRef.current = onInputSelectionActiveChange;
    onOutputSelectionActiveChangeRef.current = onOutputSelectionActiveChange;
    onDismissFloatingOverlaysRef.current = onDismissFloatingOverlays;
    setConfirmingCancelRef.current = setConfirmingCancel;
    onDraftChangeRef.current = onDraftChange;
    onResolvedRef.current = onResolved;
    onKeyboardActionChangeRef.current = onKeyboardActionChange;
  }, [
    drafts,
    onInputFocus,
    onInputBlur,
    onInputLayoutChange,
    onInputSelectionActiveChange,
    onOutputSelectionActiveChange,
    onDismissFloatingOverlays,
    setConfirmingCancel,
    onDraftChange,
    onResolved,
    onKeyboardActionChange,
  ]);

  const cardInputFocused =
    Platform.OS !== "web" &&
    focusedFieldId !== null &&
    isAnswerInputFocused !== false;

  useEffect(() => {
    return () => {
      if (focusedFieldIdRef.current !== null) {
        focusedFieldIdRef.current = null;
        onInputBlurRef.current?.(focusedInputRef.current);
        focusedInputRef.current = null;
      }
      onInputSelectionActiveChangeRef.current?.(false);
      onOutputSelectionActiveChangeRef.current?.(false);
      setConfirmingCancelRef.current(false);
    };
  }, []);

  // Sync card focus off whenever parent clears answer-input focus (e.g. tapping
  // footer `vsc-footer-dismiss-keyboard` or session/chat switch).
  useEffect(() => {
    if (isAnswerInputFocused === false && focusedFieldIdRef.current !== null) {
      focusedFieldIdRef.current = null;
      focusedInputRef.current = null;
      setFocusedFieldId(null);
    }
  }, [isAnswerInputFocused]);

  // Listen to native Keyboard hide events directly as well so Android/iOS system
  // keyboard dismissal (which often skips TextInput.onBlur) NEVER leaves the card
  // header stuck showing "收起键盘".
  useEffect(() => {
    if (typeof Keyboard?.addListener !== "function") return;
    const onHide = () => {
      if (!requestGuard.isMounted()) return;
      if (focusedFieldIdRef.current !== null) {
        focusedFieldIdRef.current = null;
        setFocusedFieldId(null);
        onInputBlurRef.current?.(focusedInputRef.current);
        focusedInputRef.current = null;
      }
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
  }, [requestGuard]);

  const handleFieldFocus = useCallback((fieldId: string) => {
    focusedFieldIdRef.current = fieldId;
    focusedInputRef.current = inputRefs.current.get(fieldId) ?? null;
    setFocusedFieldId(fieldId);
    onInputFocusRef.current?.(focusedInputRef.current);
  }, []);

  const handleFieldBlur = useCallback((fieldId: string) => {
    // Ignore stale blur from an earlier field when focus already moved to another field.
    if (focusedFieldIdRef.current !== fieldId) return;
    focusedFieldIdRef.current = null;
    setFocusedFieldId(null);
    onInputBlurRef.current?.(focusedInputRef.current);
    focusedInputRef.current = null;
  }, []);

  const handleDismissCardKeyboard = useCallback(() => {
    focusedFieldIdRef.current = null;
    setFocusedFieldId(null);
    onInputBlurRef.current?.(focusedInputRef.current);
    focusedInputRef.current = null;
    Keyboard.dismiss();
  }, []);

  // Hydrate late-arriving persisted draft if user hasn't typed yet
  useEffect(() => {
    if (userTouchedRef.current || !savedDraftForRequest) return;
    const init: Record<string, QuestionDraft> = {};
    let changed = false;
    for (const q of questions) {
      const next = defaultDraftForQuestion(q, savedDraftForRequest[q.id]);
      init[q.id] = next;
      const cur = drafts[q.id];
      if (
        !cur ||
        cur.text !== next.text ||
        cur.freeform !== next.freeform ||
        cur.selected !== next.selected ||
        cur.booleanValue !== next.booleanValue ||
        cur.selectedMany.join(",") !== next.selectedMany.join(",")
      ) {
        changed = true;
      }
    }
    if (changed) {
      draftsRef.current = init;
      setDrafts(init);
      setInputResetRev((n) => n + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedDraftForRequest]);

  const updateDraft = (qid: string, updater: (prev: QuestionDraft) => QuestionDraft) => {
    userTouchedRef.current = true;
    if (confirmingCancel) {
      setConfirmingCancel(false);
    }
    onDismissFloatingOverlaysRef.current?.();
    setSubmittedDecisionKey(null);
    setErrorMsg(null);
    const prev = draftsRef.current;
    const base = prev[qid] ?? { selectedMany: [], freeform: "", text: "" };
    const updated = { ...prev, [qid]: updater(base) };
    draftsRef.current = updated;
    setDrafts(updated);
    if (item.requestId && onDraftChange) {
      onDraftChange(item.requestId, toPersistedQuestionDrafts(updated), sessionUri);
    }
  };

  type AnswerSubmitSnapshot = {
    targetSessionUri: string;
    targetChatUri: string | null;
    targetRequestId: string;
    decisionKey: string;
  };

  const submitMutation = useMutation({
    mutationFn: (payload: {
      token: RequestToken<string, AnswerSubmitSnapshot>;
      requestId: string;
      decisionKey: string;
      targetRequestId: string;
      response: "accept" | "decline" | "cancel";
      answers?: Record<string, QuestionAnswerInput>;
    }) => {
      const snap = payload.token.snapshot;
      if (!snap.targetRequestId) {
        throw new Error("缺少问题请求 ID，请刷新对话后重试。");
      }
      return answerInput({
        requestId: payload.requestId,
        sessionUri: snap.targetSessionUri,
        chatUri: snap.targetChatUri,
        inputRequestId: snap.targetRequestId,
        response: payload.response,
        answers: payload.answers,
      });
    },
    onSuccess: (res, payload) => {
      const snap = payload.token.snapshot;
      // ALWAYS clear the answered request's persisted input draft under its exact
      // originating `targetSessionUri` — even after unmount or cross-session switch —
      // without ever reading or touching another session's React state.
      if (snap.targetRequestId && onDraftChangeRef.current) {
        onDraftChangeRef.current(snap.targetRequestId, null, snap.targetSessionUri);
      }
      if (!requestGuard.isScopeCurrent(payload.token)) return;
      onInputSelectionActiveChangeRef.current?.(false);
      if (focusedFieldIdRef.current !== null) {
        focusedFieldIdRef.current = null;
        setFocusedFieldId(null);
        onInputBlurRef.current?.(focusedInputRef.current);
        focusedInputRef.current = null;
      }
      Keyboard.dismiss();
      setConfirmingCancel(false);
      setSubmittedDecisionKey(payload.decisionKey);
      setErrorMsg(null);
      toast.show(res.deduplicated ? "已提交（去重保护）" : res.message, { variant: "success" });
      onResolvedRef.current();
    },
    onError: (err, payload) => {
      if (!requestGuard.isLatest(payload.token)) return;
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      toast.error(msg);
    },
    onSettled: (_data, _err, payload) => {
      requestGuard.release(payload.token);
      if (!requestGuard.isLatest(payload.token)) return;
      setPendingAction(null);
    },
  });

  const submitResetRef = useRef(submitMutation.reset);
  useLayoutEffect(() => {
    submitResetRef.current = submitMutation.reset;
  }, [submitMutation.reset]);

  // Re-initialize drafts & reset mutation observer when the underlying AHP inputRequest changes
  const prevItemKeyRef = useRef(itemKey);
  useEffect(() => {
    if (prevItemKeyRef.current === itemKey) return;
    prevItemKeyRef.current = itemKey;
    userTouchedRef.current = false;
    const init: Record<string, QuestionDraft> = {};
    for (const q of questions) {
      init[q.id] = defaultDraftForQuestion(q, savedDraftForRequest?.[q.id]);
    }
    draftsRef.current = init;
    setDrafts(init);
    setFreeformRevs({});
    setInputResetRev((n) => n + 1);
    setConfirmingCancelRef.current(false);
    setSubmittedDecisionKey(null);
    setPendingAction(null);
    setErrorMsg(null);
    submitResetRef.current();
    if (focusedFieldIdRef.current !== null) {
      focusedFieldIdRef.current = null;
      setFocusedFieldId(null);
      onInputBlurRef.current?.(focusedInputRef.current);
      focusedInputRef.current = null;
    }
    decisionRequestIdsRef.current.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemKey]);

  const submitDecision = (
    response: "accept" | "decline" | "cancel",
    answers?: Record<string, QuestionAnswerInput>,
  ) => {
    const decisionKey = `${response}:${JSON.stringify(answers ?? null)}`;
    if (requestGuard.isLocked("submit") || submitMutation.isPending || submittedDecisionKey === decisionKey) {
      return;
    }
    setPendingAction(response);
    setErrorMsg(null);
    let reqId = decisionRequestIdsRef.current.get(decisionKey);
    if (!reqId) {
      reqId = createClientRequestId("ans");
      decisionRequestIdsRef.current.set(decisionKey, reqId);
    }
    const targetRequestId = item.requestId || "";
    const token = requestGuard.begin<AnswerSubmitSnapshot>(
      "submit",
      {
        targetSessionUri: sessionUri,
        targetChatUri: item.chatUri ?? fallbackChatUri,
        targetRequestId,
        decisionKey,
      },
      { lock: true },
    );
    submitMutation.mutate({
      token,
      requestId: reqId,
      decisionKey,
      targetRequestId,
      response,
      answers,
    });
  };

  const handleSubmit = () => {
    if (requestGuard.isLocked("submit") || submitMutation.isPending) return;
    if (!hasQuestions) {
      submitDecision("accept");
      return;
    }
    const answers: Record<string, QuestionAnswerInput> = {};
    let submittedCount = 0;

    for (const q of questions) {
      const d = draftsRef.current[q.id] ?? { selectedMany: [], freeform: "", text: "" };
      const required = q.required === true || (questions.length === 1 && q.required !== false);

      if (q.kind === "single-select") {
        const selected = d.selected?.trim() || "";
        const freeform = d.freeform.trim();
        if (!selected && !freeform) {
          if (required) {
            setErrorMsg(`请先回答：${q.title || q.message}`);
            return;
          }
          answers[q.id] = { skipped: true };
        } else if (freeform) {
          answers[q.id] = { freeform };
          submittedCount += 1;
        } else {
          answers[q.id] = { selected };
          submittedCount += 1;
        }
      } else if (q.kind === "multi-select") {
        const freeform = d.freeform.trim();
        if (d.selectedMany.length === 0 && !freeform) {
          if (required) {
            setErrorMsg(`请至少选择一项：${q.title || q.message}`);
            return;
          }
          answers[q.id] = { skipped: true };
        } else {
          answers[q.id] = {
            selectedMany: d.selectedMany,
            ...(freeform ? { freeform } : {}),
          };
          submittedCount += 1;
        }
      } else if (q.kind === "boolean") {
        if (typeof d.booleanValue !== "boolean") {
          if (required) {
            setErrorMsg(`请选择“是”或“否”：${q.title || q.message}`);
            return;
          }
          answers[q.id] = { skipped: true };
        } else {
          answers[q.id] = { booleanValue: d.booleanValue };
          submittedCount += 1;
        }
      } else if (q.kind === "number" || q.kind === "integer") {
        const raw = d.text.trim();
        if (!raw) {
          if (required) {
            setErrorMsg(`请输入数字：${q.title || q.message}`);
            return;
          }
          answers[q.id] = { skipped: true };
        } else {
          const num = Number(raw);
          if (!Number.isFinite(num) || (q.kind === "integer" && !Number.isInteger(num))) {
            setErrorMsg(`“${q.title || q.message}”需要输入有效${q.kind === "integer" ? "整数" : "数字"}。`);
            return;
          }
          answers[q.id] = { numberValue: num };
          submittedCount += 1;
        }
      } else {
        const raw = d.text.trim();
        if (!raw) {
          if (required) {
            setErrorMsg(`请输入回答：${q.title || q.message}`);
            return;
          }
          answers[q.id] = { skipped: true };
        } else {
          answers[q.id] = { text: raw };
          submittedCount += 1;
        }
      }
    }

    if (submittedCount === 0) {
      setErrorMsg("请至少选择或填写一项回答（如需跳过请点“取消”）。");
      return;
    }

    submitDecision("accept", answers);
  };

  const handleSubmitRef = useRef(handleSubmit);
  useLayoutEffect(() => {
    handleSubmitRef.current = handleSubmit;
  }, [handleSubmit]);
  useEffect(() => {
    const itemId = item.id;
    if (!cardInputFocused || confirmingCancel) {
      onKeyboardActionChangeRef.current?.(itemId, null);
      return;
    }
    const pending = submitMutation.isPending || pendingAction === "accept";
    const submitted = Boolean(submittedDecisionKey?.startsWith("accept:"));
    onKeyboardActionChangeRef.current?.(itemId, {
      itemId,
      label: pending
        ? "正在提交…"
        : submitted
          ? "已提交"
          : hasQuestions
            ? "提交回答"
            : "确认 / 同意",
      pending,
      submitted,
      submit: () => handleSubmitRef.current(),
    });
    return () => {
      onKeyboardActionChangeRef.current?.(itemId, null);
    };
  }, [
    cardInputFocused,
    confirmingCancel,
    hasQuestions,
    item.id,
    pendingAction,
    submitMutation.isPending,
    submittedDecisionKey,
  ]);

  const styles = useMemo(
    () => ({
      card: {
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 16,
        gap: 12,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      headerLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        flex: 1,
        minWidth: 0,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "700" as const,
        flexShrink: 1,
      },
      badge: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface2,
      },
      badgeText: {
        color: theme.colors.statusWarning,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      descBox: {
        padding: 10,
        borderRadius: 10,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
        gap: 6,
      },
      planHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      planUriText: {
        color: theme.colors.foregroundMuted,
        fontFamily: MONO_FONT,
        fontSize: 11,
        flexShrink: 1,
        maxWidth: "45%" as const,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      questionBlock: {
        gap: 8,
        paddingTop: 4,
      },
      qTitle: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "700" as const,
        lineHeight: 20,
        flexShrink: 1,
      },
      qDescWrap: {
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      optionCard: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      optionCardSelected: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      indicator: {
        width: 20,
        height: 20,
        borderRadius: 10,
        borderWidth: 2,
        borderColor: theme.colors.border,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      indicatorSquare: {
        borderRadius: 5,
      },
      indicatorSelected: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      optionBody: {
        flex: 1,
        minWidth: 0,
        gap: 2,
      },
      optionLabel: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      optionDesc: {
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
        minHeight: 84,
        maxHeight: 180,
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
      boolRow: {
        flexDirection: "row" as const,
        gap: 10,
      },
      boolBtn: {
        flex: 1,
        minHeight: MIN_TOUCH_TARGET,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      boolBtnSelected: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      boolText: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      boolTextSelected: {
        color: theme.colors.accentForeground,
      },
      errorBox: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface0,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        lineHeight: 18,
      },
      actionsRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 10,
        paddingTop: 2,
      },
      primaryBtn: {
        flex: 1,
        minWidth: 140,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 16,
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
        fontWeight: "700" as const,
      },
      secondaryBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      dangerBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.statusDanger,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      btnDisabled: {
        opacity: 0.55,
      },
      urlBox: {
        padding: 10,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      urlText: {
        color: theme.colors.accent,
        fontFamily: MONO_FONT,
        fontSize: 12,
      },
    }),
    [theme, compact],
  );

  // Show top-level request.message as Markdown whenever it conveys extra explanation
  // (never drop explanatory blocks below the title, matching VS Code's ask_user layout!)
  const trimmedReqMsg = item.message?.trim() || "";
  const singleQ = questions.length === 1 ? questions[0] : null;
  const reqMsgMatchesSingleHeadingOnly =
    Boolean(singleQ) &&
    !singleQ?.description &&
    (trimmedReqMsg === singleQ?.message.trim() || trimmedReqMsg === singleQ?.title?.trim());
  const showTopMessage = Boolean(trimmedReqMsg) && !reqMsgMatchesSingleHeadingOnly;
  const trimmedReqDesc = item.description?.trim() || "";
  const showTopDescription = Boolean(trimmedReqDesc) && trimmedReqDesc !== trimmedReqMsg;

  return (
    <View style={styles.card} testID={`vsc-input-card-${item.requestId || item.id}`}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Icon name="HelpCircle" size={18} color={theme.colors.statusWarning} />
          <SelectableOutputText
            text={item.title || item.planReview?.title || (hasQuestions ? "待回答问题" : "待确认请求")}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onOutputSelectionActiveChange}
            style={styles.title}
          />
        </View>
        {hasQuestions && cardInputFocused ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="收起键盘"
            testID="vsc-input-dismiss-keyboard"
            style={{
              minHeight: MIN_TOUCH_TARGET,
              paddingHorizontal: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
            }}
            onPress={handleDismissCardKeyboard}
          >
            <KeyboardDismissIcon color={theme.colors.foreground} size={16} />
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>收起键盘</Text>
          </Pressable>
        ) : (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>需输入</Text>
          </View>
        )}
      </View>

      {showTopMessage ? (
        <View style={styles.descBox} testID={`vsc-input-message-${item.requestId || item.id}`}>
          <MarkdownView
            markdown={trimmedReqMsg}
            mode="preview"
            theme={theme}
            compact={compact}
            testID={`vsc-input-msg-md-${item.requestId || item.id}`}
            onOpenFileLink={onOpenFileLink}
            onSelectionActiveChange={onOutputSelectionActiveChange}
          />
        </View>
      ) : null}

      {showTopDescription ? (
        <View style={styles.descBox} testID={`vsc-input-desc-${item.requestId || item.id}`}>
          <MarkdownView
            markdown={trimmedReqDesc}
            mode="preview"
            theme={theme}
            compact={compact}
            testID={`vsc-input-desc-md-${item.requestId || item.id}`}
            onOpenFileLink={onOpenFileLink}
            onSelectionActiveChange={onOutputSelectionActiveChange}
          />
        </View>
      ) : null}

      {item.planReview ? (
        <View style={styles.descBox} testID={`vsc-input-plan-${item.requestId || item.id}`}>
          <View style={styles.planHeader}>
            <SelectableOutputText
              text={item.planReview.title || "待审阅方案"}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onOutputSelectionActiveChange}
              style={styles.qTitle}
            />
            {item.planReview.planUri ? (() => {
              const planFileRef = onOpenFileLink
                ? parseFileLinkTarget(item.planReview.planUri, { explicitLink: true })
                : null;
              if (planFileRef && onOpenFileLink) {
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`预览方案文件 ${planFileRef.displayLabel}`}
                    testID={`vsc-input-plan-uri-${item.requestId || item.id}`}
                    style={{
                      minHeight: MIN_TOUCH_TARGET,
                      justifyContent: "center",
                      alignSelf: "flex-start",
                    }}
                    onPress={() => onOpenFileLink(planFileRef)}
                  >
                    <SelectableOutputText
                      text={item.planReview.planUri}
                      selectionColor={theme.colors.accent}
                      onSelectionActiveChange={onOutputSelectionActiveChange}
                      style={[
                        styles.planUriText,
                        { color: theme.colors.accent, textDecorationLine: "underline" },
                      ]}
                      numberOfLines={1}
                    />
                  </Pressable>
                );
              }
              return (
                <SelectableOutputText
                  text={item.planReview.planUri}
                  selectionColor={theme.colors.accent}
                  onSelectionActiveChange={onOutputSelectionActiveChange}
                  style={styles.planUriText}
                  numberOfLines={1}
                />
              );
            })() : null}
          </View>
          <MarkdownView
            markdown={item.planReview.content}
            mode="preview"
            theme={theme}
            compact={compact}
            testID={`vsc-input-plan-md-${item.requestId || item.id}`}
            onOpenFileLink={onOpenFileLink}
            onSelectionActiveChange={onOutputSelectionActiveChange}
          />
        </View>
      ) : null}

      {item.shellAuth ? (
        <View style={styles.descBox} testID={`vsc-input-shell-auth-${item.requestId || item.id}`}>
          <SelectableOutputText
            text={`终端认证请求${item.shellAuth.program ? `（${item.shellAuth.program}）` : ""}`}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onOutputSelectionActiveChange}
            style={styles.qTitle}
          />
          {item.shellAuth.prompt ? (
            <SelectableOutputText
              text={item.shellAuth.prompt}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onOutputSelectionActiveChange}
              style={styles.mutedText}
            />
          ) : null}
          {item.shellAuth.command ? (
            <SelectableOutputText
              text={item.shellAuth.command}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onOutputSelectionActiveChange}
              style={styles.urlText}
            />
          ) : null}
        </View>
      ) : null}

      {item.url ? (
        <View style={styles.urlBox} testID={`vsc-input-url-${item.requestId || item.id}`}>
          <SelectableOutputText
            text={item.url}
            selectionColor={theme.colors.accent}
            onSelectionActiveChange={onOutputSelectionActiveChange}
            style={styles.urlText}
          />
        </View>
      ) : null}

      {questions.map((q, qIdx) => {
        const d = drafts[q.id] ?? { selectedMany: [], freeform: "", text: "" };
        const options = q.options ?? [];
        const allowFreeform =
          q.kind === "single-select"
            ? q.allowFreeformInput !== false
            : q.kind === "multi-select"
              ? q.allowFreeformInput === true
              : true;

        return (
          <View key={q.id} style={styles.questionBlock} testID={`vsc-input-question-${q.id}`}>
            <SelectableOutputText
              text={`${questions.length > 1 ? `${qIdx + 1}. ` : ""}${
                q.title && q.title !== q.message ? `${q.title}：` : ""
              }${q.message}${q.required === false && questions.length > 1 ? "（可选）" : ""}`}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onOutputSelectionActiveChange}
              style={styles.qTitle}
            />

            {q.description ? (
              <View style={styles.qDescWrap} testID={`vsc-q-desc-${q.id}`}>
                <MarkdownView
                  markdown={q.description}
                  mode="preview"
                  theme={theme}
                  compact={compact}
                  testID={`vsc-q-desc-md-${q.id}`}
                  onOpenFileLink={onOpenFileLink}
                  onSelectionActiveChange={onOutputSelectionActiveChange}
                />
              </View>
            ) : null}

            {q.kind === "single-select" ? (
              <View style={{ gap: 8 }}>
                {options.map((opt, oIdx) => {
                  const selected = d.selected === opt.id;
                  return (
                    <Pressable
                      key={opt.id}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected, selected }}
                      testID={`vsc-q-opt-${q.id}-${oIdx}`}
                      style={[styles.optionCard, selected ? styles.optionCardSelected : null]}
                      onPress={() => {
                        if ((draftsRef.current[q.id]?.freeform ?? "").length > 0) {
                          setFreeformRevs((r) => ({ ...r, [q.id]: (r[q.id] ?? 0) + 1 }));
                        }
                        updateDraft(q.id, (prev) => ({
                          ...prev,
                          selected: prev.selected === opt.id ? undefined : opt.id,
                          freeform: "",
                        }));
                      }}
                    >
                      <View style={[styles.indicator, selected ? styles.indicatorSelected : null]}>
                        {selected ? <Icon name="Check" size={13} color={theme.colors.accentForeground} /> : null}
                      </View>
                      <View style={styles.optionBody}>
                        <SelectableOutputText
                          text={opt.label}
                          selectionColor={theme.colors.accent}
                          onSelectionActiveChange={onOutputSelectionActiveChange}
                          style={styles.optionLabel}
                        />
                        {opt.description ? (
                          <SelectableOutputText
                            text={opt.description}
                            selectionColor={theme.colors.accent}
                            onSelectionActiveChange={onOutputSelectionActiveChange}
                            style={styles.optionDesc}
                          />
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
                {allowFreeform ? (
                  <ImeSafeTextInput
                    onInteractionActivity={onInputInteractionActivity}
                    onInteractionEnd={onInputInteractionEnd}
                    onCompositionActiveChange={onInputCompositionActiveChange}
                    ref={(input) => {
                      const id = `single:${q.id}`;
                      if (input) inputRefs.current.set(id, input);
                      else inputRefs.current.delete(id);
                    }}
                    accessibilityLabel={`${q.message} 自定义输入`}
                    testID={`vsc-q-freeform-${q.id}`}
                    style={styles.input}
                    placeholder={
                      options.length > 0
                        ? "或输入自定义回答（输入后将优先使用自定义内容）…"
                        : "输入你的回答…"
                    }
                    placeholderTextColor={theme.colors.foregroundMuted}
                    initialValue={d.freeform}
                    resetRevision={inputResetRev + (freeformRevs[q.id] ?? 0)}
                    onFocus={() => handleFieldFocus(`single:${q.id}`)}
                    onBlur={() => handleFieldBlur(`single:${q.id}`)}
                    onSelectionActiveChange={onInputSelectionActiveChange}
                    onChangeText={(text) =>
                      updateDraft(q.id, (prev) => ({
                        ...prev,
                        freeform: text,
                        selected: text.trim().length > 0 ? undefined : prev.selected,
                      }))
                    }
                  />
                ) : null}
              </View>
            ) : q.kind === "multi-select" ? (
              <View style={{ gap: 8 }}>
                {options.map((opt, oIdx) => {
                  const selected = d.selectedMany.includes(opt.id);
                  return (
                    <Pressable
                      key={opt.id}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: selected, selected }}
                      testID={`vsc-q-opt-${q.id}-${oIdx}`}
                      style={[styles.optionCard, selected ? styles.optionCardSelected : null]}
                      onPress={() =>
                        updateDraft(q.id, (prev) => ({
                          ...prev,
                          selectedMany: prev.selectedMany.includes(opt.id)
                            ? prev.selectedMany.filter((x) => x !== opt.id)
                            : [...prev.selectedMany, opt.id],
                        }))
                      }
                    >
                      <View
                        style={[
                          styles.indicator,
                          styles.indicatorSquare,
                          selected ? styles.indicatorSelected : null,
                        ]}
                      >
                        {selected ? <Icon name="Check" size={13} color={theme.colors.accentForeground} /> : null}
                      </View>
                      <View style={styles.optionBody}>
                        <SelectableOutputText
                          text={opt.label}
                          selectionColor={theme.colors.accent}
                          onSelectionActiveChange={onOutputSelectionActiveChange}
                          style={styles.optionLabel}
                        />
                        {opt.description ? (
                          <SelectableOutputText
                            text={opt.description}
                            selectionColor={theme.colors.accent}
                            onSelectionActiveChange={onOutputSelectionActiveChange}
                            style={styles.optionDesc}
                          />
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
                {allowFreeform ? (
                  <ImeSafeTextInput
                    onInteractionActivity={onInputInteractionActivity}
                    onInteractionEnd={onInputInteractionEnd}
                    onCompositionActiveChange={onInputCompositionActiveChange}
                    ref={(input) => {
                      const id = `multi:${q.id}`;
                      if (input) inputRefs.current.set(id, input);
                      else inputRefs.current.delete(id);
                    }}
                    accessibilityLabel={`${q.message} 自定义补充`}
                    testID={`vsc-q-freeform-${q.id}`}
                    style={styles.input}
                    placeholder="其他补充内容（可选）…"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    initialValue={d.freeform}
                    resetRevision={inputResetRev}
                    onFocus={() => handleFieldFocus(`multi:${q.id}`)}
                    onBlur={() => handleFieldBlur(`multi:${q.id}`)}
                    onSelectionActiveChange={onInputSelectionActiveChange}
                    onChangeText={(text) =>
                      updateDraft(q.id, (prev) => ({
                        ...prev,
                        freeform: text,
                      }))
                    }
                  />
                ) : null}
              </View>
            ) : q.kind === "boolean" ? (
              <View style={styles.boolRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: d.booleanValue === true }}
                  testID={`vsc-q-bool-yes-${q.id}`}
                  style={[styles.boolBtn, d.booleanValue === true ? styles.boolBtnSelected : null]}
                  onPress={() => updateDraft(q.id, (prev) => ({ ...prev, booleanValue: true }))}
                >
                  <Text style={[styles.boolText, d.booleanValue === true ? styles.boolTextSelected : null]}>
                    是
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: d.booleanValue === false }}
                  testID={`vsc-q-bool-no-${q.id}`}
                  style={[styles.boolBtn, d.booleanValue === false ? styles.boolBtnSelected : null]}
                  onPress={() => updateDraft(q.id, (prev) => ({ ...prev, booleanValue: false }))}
                >
                  <Text style={[styles.boolText, d.booleanValue === false ? styles.boolTextSelected : null]}>
                    否
                  </Text>
                </Pressable>
              </View>
            ) : (
              <ImeSafeTextInput
                onInteractionActivity={onInputInteractionActivity}
                onInteractionEnd={onInputInteractionEnd}
                onCompositionActiveChange={onInputCompositionActiveChange}
                ref={(input) => {
                  const id = `text:${q.id}`;
                  if (input) inputRefs.current.set(id, input);
                  else inputRefs.current.delete(id);
                }}
                accessibilityLabel={q.message}
                testID={`vsc-q-text-${q.id}`}
                style={q.kind === "text" ? styles.textarea : styles.input}
                multiline={q.kind === "text"}
                placeholder={
                  q.kind === "integer"
                    ? "请输入整数…"
                    : q.kind === "number"
                      ? "请输入数字…"
                      : "输入你的回答…"
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                initialValue={d.text}
                resetRevision={inputResetRev}
                onFocus={() => handleFieldFocus(`text:${q.id}`)}
                onBlur={() => handleFieldBlur(`text:${q.id}`)}
                onAutoGrowMetricsChange={() => {
                  if (focusedFieldIdRef.current === `text:${q.id}`) {
                    onInputLayoutChangeRef.current?.(focusedInputRef.current);
                  }
                }}
                onCaretEdgeChange={() => {
                  if (focusedFieldIdRef.current === `text:${q.id}`) {
                    onInputLayoutChangeRef.current?.(focusedInputRef.current);
                  }
                }}
                onSelectionActiveChange={onInputSelectionActiveChange}
                onChangeText={(text) => updateDraft(q.id, (prev) => ({ ...prev, text }))}
              />
            )}
          </View>
        );
      })}

      {errorMsg ? (
        <View style={styles.errorBox} testID="vsc-input-error" accessibilityRole="alert">
          <SelectableOutputText
            text={errorMsg}
            selectionColor={theme.colors.statusDanger}
            onSelectionActiveChange={onOutputSelectionActiveChange}
            style={styles.errorText}
          />
        </View>
      ) : null}

      {confirmingCancel ? (
        <View style={{ gap: 8 }} testID="vsc-input-cancel-confirm">
          <Text style={styles.mutedText}>确认取消此问题？取消后对话会收到空/取消结果并继续或停止。</Text>
          <View style={styles.actionsRow}>
            <Pressable
              accessibilityRole="button"
              testID={`vsc-input-cancel-yes-${item.requestId || item.id}`}
              disabled={submitMutation.isPending || submittedDecisionKey === "cancel:null"}
              style={[
                styles.dangerBtn,
                submitMutation.isPending || submittedDecisionKey === "cancel:null"
                  ? styles.btnDisabled
                  : null,
              ]}
              onPress={() => submitDecision("cancel")}
            >
              <Text style={styles.primaryBtnText}>
                {pendingAction === "cancel"
                  ? "正在取消…"
                  : submittedDecisionKey === "cancel:null"
                    ? "已提交"
                    : "确认取消"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={submitMutation.isPending}
              style={styles.secondaryBtn}
              onPress={() => setConfirmingCancel(false)}
            >
              <Text style={styles.secondaryBtnText}>返回填写</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={styles.actionsRow}>
          <Pressable
            accessibilityRole="button"
            testID={`vsc-input-submit-${item.requestId || item.id}`}
            disabled={
              submitMutation.isPending ||
              Boolean(submittedDecisionKey?.startsWith("accept:"))
            }
            style={[
              styles.primaryBtn,
              submitMutation.isPending || submittedDecisionKey?.startsWith("accept:")
                ? styles.btnDisabled
                : null,
            ]}
            onPress={handleSubmit}
          >
            <Icon name={hasQuestions ? "Send" : "Check"} size={15} color={theme.colors.accentForeground} />
            <Text style={styles.primaryBtnText}>
              {pendingAction === "accept"
                ? "正在提交…"
                : submittedDecisionKey?.startsWith("accept:")
                  ? "已提交"
                  : hasQuestions
                    ? "提交回答"
                    : "确认 / 同意"}
            </Text>
          </Pressable>
          {!hasQuestions ? (
            <Pressable
              accessibilityRole="button"
              testID={`vsc-input-decline-${item.requestId || item.id}`}
              disabled={submitMutation.isPending || submittedDecisionKey === "decline:null"}
              style={[
                styles.secondaryBtn,
                submitMutation.isPending || submittedDecisionKey === "decline:null"
                  ? styles.btnDisabled
                  : null,
              ]}
              onPress={() => submitDecision("decline")}
            >
              <Text style={styles.secondaryBtnText}>
                {pendingAction === "decline"
                  ? "正在拒绝…"
                  : submittedDecisionKey === "decline:null"
                    ? "已提交"
                    : "拒绝"}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            testID={`vsc-input-cancel-${item.requestId || item.id}`}
            disabled={submitMutation.isPending}
            style={[
              styles.secondaryBtn,
              submitMutation.isPending ? styles.btnDisabled : null,
            ]}
            onPress={() => setConfirmingCancel(true)}
          >
            <Text style={styles.secondaryBtnText}>取消</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
});

interface ToolConfirmCardProps {
  theme: PluginTheme;
  compact: boolean;
  sessionUri: string;
  fallbackChatUri: string | null;
  item: InputNeededItem;
  onSelectionActiveChange?: (active: boolean) => void;
  onOpenFileLink?: (ref: ParsedFileLinkRef) => void;
  onResolved: () => void;
}

const ToolConfirmCard = memo(function ToolConfirmCard({
  theme,
  compact,
  sessionUri,
  fallbackChatUri,
  item,
  onSelectionActiveChange,
  onOpenFileLink,
  onResolved,
}: ToolConfirmCardProps) {
  const toast = useToast();
  const confirmTool = useRpc(confirmToolRpc);
  const [expandedInput, setExpandedInput] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingActionKey, setPendingActionKey] = useState<string | null>(null);
  const [submittedDecisionKey, setSubmittedDecisionKey] = useState<string | null>(null);
  const outputScrollFreeze = useOutputTextScrollFreeze();
  const resetOutputScrollFreeze = outputScrollFreeze.reset;
  useEffect(() => {
    if (!expandedInput) resetOutputScrollFreeze();
  }, [expandedInput, resetOutputScrollFreeze]);

  const toolKey = `${sessionUri}:${item.id}:${item.toolCallId || ""}`;
  const requestGuard = useLatestRequestGuard(toolKey);
  const decisionRequestIdsRef = useRef(new Map<string, string>());
  const onResolvedRef = useRef(onResolved);

  type ToolConfirmSnapshot = {
    targetSessionUri: string;
    targetChatUri: string | null;
    turnId: string;
    toolCallId: string;
    isResultConfirmation?: boolean;
    decisionKey: string;
  };

  const confirmMutation = useMutation({
    mutationFn: (payload: {
      token: RequestToken<string, ToolConfirmSnapshot>;
      requestId: string;
      decisionKey: string;
      approved: boolean;
      selectedOptionId?: string | null;
    }) => {
      const snap = payload.token.snapshot;
      if (!snap.toolCallId || !snap.turnId) {
        throw new Error("缺少工具调用标识（turnId / toolCallId），请刷新后重试。");
      }
      return confirmTool({
        requestId: payload.requestId,
        sessionUri: snap.targetSessionUri,
        chatUri: snap.targetChatUri,
        turnId: snap.turnId,
        toolCallId: snap.toolCallId,
        approved: payload.approved,
        isResultConfirmation: snap.isResultConfirmation,
        selectedOptionId: payload.selectedOptionId ?? null,
      });
    },
    onSuccess: (res, payload) => {
      if (!requestGuard.isScopeCurrent(payload.token)) return;
      setSubmittedDecisionKey(payload.decisionKey);
      setErrorMsg(null);
      toast.show(res.deduplicated ? "已提交（去重保护）" : res.message, { variant: "success" });
      onResolvedRef.current();
    },
    onError: (err, payload) => {
      if (!requestGuard.isLatest(payload.token)) return;
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(msg);
      toast.error(msg);
    },
    onSettled: (_data, _err, payload) => {
      requestGuard.release(payload.token);
      if (!requestGuard.isLatest(payload.token)) return;
      setPendingActionKey(null);
    },
  });

  const confirmResetRef = useRef(confirmMutation.reset);
  useLayoutEffect(() => {
    onResolvedRef.current = onResolved;
    confirmResetRef.current = confirmMutation.reset;
  }, [onResolved, confirmMutation.reset]);

  const prevToolKeyRef = useRef(toolKey);
  useEffect(() => {
    if (prevToolKeyRef.current === toolKey) return;
    prevToolKeyRef.current = toolKey;
    setExpandedInput(false);
    setSubmittedDecisionKey(null);
    setPendingActionKey(null);
    setErrorMsg(null);
    confirmResetRef.current();
    decisionRequestIdsRef.current.clear();
  }, [toolKey]);

  const triggerConfirm = (actionKey: string, approved: boolean, selectedOptionId?: string | null) => {
    const decisionKey = `${approved ? "approve" : "deny"}:${selectedOptionId ?? ""}`;
    if (
      requestGuard.isLocked("confirm") ||
      confirmMutation.isPending ||
      submittedDecisionKey === decisionKey
    ) {
      return;
    }
    setPendingActionKey(actionKey);
    setErrorMsg(null);
    let reqId = decisionRequestIdsRef.current.get(decisionKey);
    if (!reqId) {
      reqId = createClientRequestId("tool");
      decisionRequestIdsRef.current.set(decisionKey, reqId);
    }
    const token = requestGuard.begin<ToolConfirmSnapshot>(
      "confirm",
      {
        targetSessionUri: sessionUri,
        targetChatUri: item.chatUri ?? fallbackChatUri,
        turnId: item.turnId || "",
        toolCallId: item.toolCallId || "",
        isResultConfirmation: item.isResultConfirmation,
        decisionKey,
      },
      { lock: true },
    );
    confirmMutation.mutate({
      token,
      requestId: reqId,
      decisionKey,
      approved,
      selectedOptionId,
    });
  };

  const styles = useMemo(
    () => ({
      card: {
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 16,
        gap: 10,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      headerLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        flex: 1,
        minWidth: 0,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "700" as const,
        flexShrink: 1,
      },
      toolTag: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        flexShrink: 1,
        maxWidth: "45%" as const,
      },
      toolTagText: {
        color: theme.colors.foregroundMuted,
        fontFamily: MONO_FONT,
        fontSize: 11,
      },
      desc: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
        lineHeight: 20,
      },
      mdBox: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      warnNote: {
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface0,
      },
      warnText: {
        color: theme.colors.statusWarning,
        fontSize: 12,
        lineHeight: 17,
      },
      codeBox: {
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        padding: 10,
        gap: 6,
      },
      codeText: {
        color: theme.colors.foreground,
        fontFamily: MONO_FONT,
        fontSize: 12,
        lineHeight: 18,
      },
      expandBtn: {
        minHeight: MIN_TOUCH_TARGET,
        justifyContent: "center" as const,
        alignSelf: "flex-start" as const,
      },
      expandText: {
        color: theme.colors.accent,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      actionsRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 10,
        paddingTop: 2,
      },
      approveBtn: {
        flex: 1,
        minWidth: 120,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 10,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexDirection: "row" as const,
        gap: 6,
      },
      approveText: {
        color: theme.colors.accentForeground,
        fontSize: 14,
        fontWeight: "700" as const,
      },
      denyBtn: {
        minWidth: 96,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexDirection: "row" as const,
        gap: 6,
      },
      denyText: {
        color: theme.colors.statusDanger,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      optionBtn: {
        minHeight: MIN_TOUCH_TARGET,
        maxWidth: "100%" as const,
        flexShrink: 1,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      optionBtnText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      optionDescText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        marginTop: 2,
      },
      btnDisabled: {
        opacity: 0.55,
      },
      errorBox: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface0,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
      },
    }),
    [theme, compact],
  );

  const rawInput = item.toolInput || "";
  const TOOL_INPUT_EXPANDED_CAP = 16_384;
  const inputLines = rawInput ? rawInput.split("\n") : [];
  const inputIsLong = inputLines.length > 6 || hasMoreGraphemesThan(rawInput, 320);
  const expandedSliced =
    expandedInput && rawInput.length > TOOL_INPUT_EXPANDED_CAP
      ? sliceGraphemes(rawInput, TOOL_INPUT_EXPANDED_CAP)
      : rawInput;
  const expandedTruncated = expandedInput && expandedSliced.length < rawInput.length;
  const collapsedInputBase = inputLines.length > 5 ? inputLines.slice(0, 5).join("\n") : rawInput;
  const shownInput =
    inputIsLong && !expandedInput
      ? inputLines.length > 5
        ? `${sliceGraphemes(collapsedInputBase, 300)}…`
        : truncateGraphemes(rawInput, 300)
      : expandedTruncated
        ? `${expandedSliced}\n…（已截断，完整参数共 ${countGraphemes(rawInput).toLocaleString()} 字符）`
        : rawInput;

  const customOptions = item.toolOptions ?? [];
  const hasExplicitDenyOption = customOptions.some(isDenyOption);
  const firstApproveIdx = customOptions.findIndex((o) => !isDenyOption(o));
  const heading = item.confirmationTitle || item.invocationMessage || item.toolDisplayName || item.label;
  const isToolDecisionSubmitted = (approved: boolean, optId?: string | null) =>
    submittedDecisionKey === `${approved ? "approve" : "deny"}:${optId ?? ""}`;

  return (
    <View style={styles.card} testID={`vsc-tool-confirm-card-${item.toolCallId || item.id}`}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Icon name="ShieldAlert" size={18} color={theme.colors.statusWarning} />
          <Text style={styles.title}>
            {item.isResultConfirmation ? "待确认工具结果" : "待确认工具调用"}
          </Text>
        </View>
        {item.toolName ? (
          <View style={styles.toolTag}>
            <SelectableOutputText
              text={item.toolName}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={styles.toolTagText}
              numberOfLines={1}
            />
          </View>
        ) : null}
      </View>

      <SelectableOutputText
        text={heading}
        selectionColor={theme.colors.accent}
        onSelectionActiveChange={onSelectionActiveChange}
        style={styles.desc}
      />

      {item.confirmationMessage && item.confirmationMessage !== heading ? (
        <View style={styles.mdBox} testID={`vsc-tool-confirm-msg-${item.toolCallId || item.id}`}>
          <MarkdownView
            markdown={item.confirmationMessage}
            mode="preview"
            theme={theme}
            compact={compact}
            testID={`vsc-tool-confirm-msg-md-${item.toolCallId || item.id}`}
            onOpenFileLink={onOpenFileLink}
            onSelectionActiveChange={onSelectionActiveChange}
          />
        </View>
      ) : null}

      {item.confirmationTitle &&
      item.invocationMessage &&
      item.invocationMessage !== item.confirmationTitle &&
      item.invocationMessage !== item.confirmationMessage ? (
        <View style={styles.mdBox}>
          <MarkdownView
            markdown={item.invocationMessage}
            mode="preview"
            theme={theme}
            compact={compact}
            testID={`vsc-tool-confirm-inv-md-${item.toolCallId || item.id}`}
            onOpenFileLink={onOpenFileLink}
            onSelectionActiveChange={onSelectionActiveChange}
          />
        </View>
      ) : null}

      {item.riskAssessment ? (
        <View style={styles.warnNote} testID={`vsc-tool-confirm-risk-${item.toolCallId || item.id}`}>
          <SelectableOutputText
            text={item.riskAssessment}
            selectionColor={theme.colors.statusWarning}
            onSelectionActiveChange={onSelectionActiveChange}
            style={styles.warnText}
          />
        </View>
      ) : null}

      {item.disclaimer && item.disclaimer !== item.riskAssessment ? (
        <View style={styles.mdBox} testID={`vsc-tool-disclaimer-${item.toolCallId || item.id}`}>
          <MarkdownView
            markdown={item.disclaimer}
            mode="preview"
            theme={theme}
            compact={compact}
            testID={`vsc-tool-disclaimer-md-${item.toolCallId || item.id}`}
            onOpenFileLink={onOpenFileLink}
            onSelectionActiveChange={onSelectionActiveChange}
          />
        </View>
      ) : null}

      {rawInput ? (
        <View style={styles.codeBox}>
          {expandedInput ? (
            <OutputTextLayoutBoundary frozen={outputScrollFreeze.active}>
            <ScrollView
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              style={{ maxHeight: 260 }}
              testID={`vsc-tool-input-scroll-${item.toolCallId || item.id}`}
              onScrollBeginDrag={outputScrollFreeze.onScrollBeginDrag}
              onScrollEndDrag={outputScrollFreeze.onScrollEndDrag}
              onMomentumScrollBegin={outputScrollFreeze.onMomentumScrollBegin}
              onMomentumScrollEnd={outputScrollFreeze.onMomentumScrollEnd}
            >
              <SelectableOutputText
                text={shownInput}
                selectionColor={theme.colors.accent}
                onSelectionActiveChange={onSelectionActiveChange}
                style={styles.codeText}
              />
            </ScrollView>
            </OutputTextLayoutBoundary>
          ) : (
            <SelectableOutputText
              text={shownInput}
              selectionColor={theme.colors.accent}
              onSelectionActiveChange={onSelectionActiveChange}
              style={styles.codeText}
            />
          )}
          {inputIsLong ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: expandedInput }}
              style={styles.expandBtn}
              onPress={() => setExpandedInput((v) => !v)}
            >
              <Text style={styles.expandText}>{expandedInput ? "收起参数" : "展开完整参数"}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {errorMsg ? (
        <View style={styles.errorBox} accessibilityRole="alert">
          <SelectableOutputText
            text={errorMsg}
            selectionColor={theme.colors.statusDanger}
            onSelectionActiveChange={onSelectionActiveChange}
            style={styles.errorText}
          />
        </View>
      ) : null}

      <View style={styles.actionsRow}>
        {customOptions.length > 0 ? (
          <>
            {customOptions.map((opt, idx) => {
              const deny = isDenyOption(opt);
              const isPrimary = !deny && idx === firstApproveIdx;
              const optActionKey = `opt:${opt.id}`;
              const optSubmitted = isToolDecisionSubmitted(!deny, opt.id);
              const optDisabled = confirmMutation.isPending || optSubmitted;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  testID={`vsc-tool-opt-${item.toolCallId || item.id}-${opt.id}`}
                  disabled={optDisabled}
                  style={[
                    deny ? styles.denyBtn : isPrimary ? styles.approveBtn : styles.optionBtn,
                    optDisabled ? styles.btnDisabled : null,
                  ]}
                  onPress={() => triggerConfirm(optActionKey, !deny, opt.id)}
                >
                  <View style={{ alignItems: "center" }}>
                    <SelectableOutputText
                      text={
                        pendingActionKey === optActionKey
                          ? "提交中…"
                          : optSubmitted
                            ? "已提交"
                            : opt.label
                      }
                      selectionColor={isPrimary ? theme.colors.accentForeground : theme.colors.accent}
                      onSelectionActiveChange={onSelectionActiveChange}
                      style={
                        deny
                          ? styles.denyText
                          : isPrimary
                            ? styles.approveText
                            : styles.optionBtnText
                      }
                    />
                    {opt.description ? (
                      <SelectableOutputText
                        text={opt.description}
                        selectionColor={isPrimary ? theme.colors.accentForeground : theme.colors.accent}
                        onSelectionActiveChange={onSelectionActiveChange}
                        testID={`vsc-tool-opt-desc-${item.toolCallId || item.id}-${opt.id}`}
                        style={[
                          styles.optionDescText,
                          isPrimary ? { color: theme.colors.accentForeground, opacity: 0.9 } : null,
                        ]}
                      />
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
            {!hasExplicitDenyOption ? (
              <Pressable
                accessibilityRole="button"
                testID={`vsc-tool-deny-${item.toolCallId || item.id}`}
                disabled={confirmMutation.isPending || isToolDecisionSubmitted(false)}
                style={[
                  styles.denyBtn,
                  confirmMutation.isPending || isToolDecisionSubmitted(false) ? styles.btnDisabled : null,
                ]}
                onPress={() => triggerConfirm("deny", false)}
              >
                <Icon name="X" size={15} color={theme.colors.statusDanger} />
                <Text style={styles.denyText}>
                  {pendingActionKey === "deny"
                    ? "提交中…"
                    : isToolDecisionSubmitted(false)
                      ? "已提交"
                      : "拒绝"}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : (
          <>
            <Pressable
              accessibilityRole="button"
              testID={`vsc-tool-approve-${item.toolCallId || item.id}`}
              disabled={confirmMutation.isPending || isToolDecisionSubmitted(true)}
              style={[
                styles.approveBtn,
                confirmMutation.isPending || isToolDecisionSubmitted(true) ? styles.btnDisabled : null,
              ]}
              onPress={() => triggerConfirm("approve", true)}
            >
              <Icon name="Check" size={16} color={theme.colors.accentForeground} />
              <Text style={styles.approveText}>
                {pendingActionKey === "approve"
                  ? "提交中…"
                  : isToolDecisionSubmitted(true)
                    ? "已提交"
                    : item.isResultConfirmation
                      ? "允许结果"
                      : "允许执行"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              testID={`vsc-tool-deny-${item.toolCallId || item.id}`}
              disabled={confirmMutation.isPending || isToolDecisionSubmitted(false)}
              style={[
                styles.denyBtn,
                confirmMutation.isPending || isToolDecisionSubmitted(false) ? styles.btnDisabled : null,
              ]}
              onPress={() => triggerConfirm("deny", false)}
            >
              <Icon name="X" size={15} color={theme.colors.statusDanger} />
              <Text style={styles.denyText}>
                {pendingActionKey === "deny"
                  ? "提交中…"
                  : isToolDecisionSubmitted(false)
                    ? "已提交"
                    : "拒绝"}
              </Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
});

export const InputRequestPanel = memo(function InputRequestPanel({
  theme,
  compact,
  sessionUri,
  chatUri,
  items,
  fallback,
  savedInputDrafts,
  isAnswerInputFocused,
  confirmingCancelItemId,
  onConfirmingCancelChange,
  onDismissFloatingOverlays,
  onInputDraftChange,
  onInputSelectionActiveChange,
  onOutputSelectionActiveChange,
  onInputInteractionActivity,
  onInputInteractionEnd,
  onInputCompositionActiveChange,
  onInputFocus,
  onInputBlur,
  onInputLayoutChange,
  onKeyboardActionChange,
  onOpenFileLink,
  onResolved,
}: InputRequestPanelProps) {
  const styles = useMemo(
    () => ({
      wrap: {
        gap: 10,
      },
      pcOnlyCard: {
        padding: compact ? 12 : 14,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 6,
      },
      pcOnlyHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      pcOnlyTitle: {
        flex: 1,
        minWidth: 0,
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "700" as const,
      },
      pcOnlyText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
      },
    }),
    [theme, compact],
  );

  if (items.length === 0) return null;

  if (fallback) {
    return (
      <View style={styles.pcOnlyCard} testID="vsc-detail-input-needed">
        <View style={styles.pcOnlyHeader}>
          <Icon name="AlertTriangle" size={18} color={theme.colors.statusWarning} />
          <SelectableOutputText
            text="当前处于只读降级模式，暂无法在手机提交回答/确认"
            selectionColor={theme.colors.statusWarning}
            onSelectionActiveChange={onOutputSelectionActiveChange}
            style={styles.pcOnlyTitle}
          />
        </View>
        {items.map((item, idx) => (
          <SelectableOutputText
            key={`${sessionUri}:${item.id}-${idx}`}
            text={`• ${item.label}`}
            selectionColor={theme.colors.statusWarning}
            onSelectionActiveChange={onOutputSelectionActiveChange}
            style={styles.pcOnlyText}
          />
        ))}
      </View>
    );
  }

  return (
    <View style={styles.wrap} testID="vsc-detail-input-needed">
      {items.map((item) => {
        if (item.kind === "chatInput" && item.requestId) {
          const itemCancelKey = item.requestId || item.id;
          return (
            <ChatInputCard
              key={`${sessionUri}:${item.id}:${item.requestId}`}
              theme={theme}
              compact={compact}
              sessionUri={sessionUri}
              fallbackChatUri={chatUri}
              item={item}
              savedDraftForRequest={savedInputDrafts?.[item.requestId]}
              isAnswerInputFocused={isAnswerInputFocused}
              confirmingCancelControlled={
                onConfirmingCancelChange ? confirmingCancelItemId === itemCancelKey : undefined
              }
              onConfirmingCancelChange={onConfirmingCancelChange}
              onDismissFloatingOverlays={onDismissFloatingOverlays}
              onDraftChange={onInputDraftChange}
              onInputSelectionActiveChange={onInputSelectionActiveChange}
              onOutputSelectionActiveChange={onOutputSelectionActiveChange}
              onInputInteractionActivity={onInputInteractionActivity}
              onInputInteractionEnd={onInputInteractionEnd}
              onInputCompositionActiveChange={onInputCompositionActiveChange}
              onInputFocus={onInputFocus}
              onInputBlur={onInputBlur}
              onInputLayoutChange={onInputLayoutChange}
              onKeyboardActionChange={onKeyboardActionChange}
              onOpenFileLink={onOpenFileLink}
              onResolved={onResolved}
            />
          );
        }
        if (item.kind === "toolConfirmation" && item.toolCallId && item.turnId) {
          return (
            <ToolConfirmCard
              key={`${sessionUri}:${item.id}:${item.toolCallId}`}
              theme={theme}
              compact={compact}
              sessionUri={sessionUri}
              fallbackChatUri={chatUri}
              item={item}
              onSelectionActiveChange={onOutputSelectionActiveChange}
              onOpenFileLink={onOpenFileLink}
              onResolved={onResolved}
            />
          );
        }
        return (
          <View key={`${sessionUri}:${item.id}`} style={styles.pcOnlyCard}>
            <View style={styles.pcOnlyHeader}>
              <Icon name="AlertTriangle" size={18} color={theme.colors.statusWarning} />
              <SelectableOutputText
                text="需要电脑端 VS Code 处理"
                selectionColor={theme.colors.statusWarning}
                onSelectionActiveChange={onOutputSelectionActiveChange}
                style={styles.pcOnlyTitle}
              />
            </View>
            <SelectableOutputText
              text={item.label}
              selectionColor={theme.colors.statusWarning}
              onSelectionActiveChange={onOutputSelectionActiveChange}
              style={styles.pcOnlyText}
            />
          </View>
        );
      })}
    </View>
  );
});
