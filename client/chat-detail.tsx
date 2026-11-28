import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  LayoutAnimation,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  chatWatchSub,
  getAgyRunProgressRpc,
  getChatDraftRpc,
  getComposeOptionsRpc,
  releaseActiveClientRpc,
  removePendingMessageRpc,
  saveChatDraftRpc,
  sendFollowUpRpc,
  stopChatRpc,
  type ChatDraft,
  type ChatSummary,
  type ChatWatchEvent,
  type ModelOption,
  type PendingMessage,
  type PendingMessageOrigin,
  type PreservedChatDraftSnapshot,
  type PreservedQueueEdit,
  type QuestionDraftState,
  type SessionDetail,
  type Turn,
} from "../shared/contracts";
import {
  formatClockHm,
  formatDurationZh,
  formatRelativeTimeZh,
  formatSessionUsageLine,
  formatTurnUsageLine,
  getTurnReasoningText,
  getTurnReplyText,
  hashPendingMessageText,
  isPolicyBlockedModelId,
  partitionSessionChats,
  shortIdFromUri,
  statusDisplayLabel,
  toolStatusDisplay,
} from "../shared/formatters";
import {
  areChatDraftContentsEquivalent,
  cloneInputDrafts,
  createChatDraftSnapshot,
  enqueueSerializedChatDraftSave,
  getMemoryChatDraft,
  getMemoryDraftSaveWarning,
  getServerAckDraftVersion,
  hasPendingOrInFlightChatDraftSave,
  isChatDraftNonEmpty,
  mergeConflictingChatDraftsLosslessly,
  nextUniqueSnapshotId,
  recordServerAckDraftVersion,
  setMemoryChatDraft,
  setMemoryDraftSaveWarning,
  subscribeMemoryDraftSaveWarning,
  type ChatDraftSaveWarning,
  type DraftSaveRpcOutcome,
} from "./chat-draft-store";
import { AgyTaskPanel } from "./agy-task-panel";
import { ImeSafeTextInput } from "./ime-text-input";
import { InputRequestPanel } from "./input-request-panel";
import { useMeasuredKeyboardOffset } from "./keyboard-layout";
import { MarkdownView, type MarkdownDisplayMode } from "./markdown-view";
import { createClientRequestId, MIN_TOUCH_TARGET, MONO_FONT, statusColor } from "./styles";

export interface ChatDetailProps {
  theme: PluginTheme;
  compact: boolean;
  sessionUri: string;
  initialTitle?: string;
  onBack?: () => void;
  onListRefreshNeeded?: () => void;
  onInputInteractionActiveChange?: (active: boolean) => void;
}

const DEFAULT_TURNS = 8;
const NEAR_BOTTOM_THRESHOLD_PX = 80;

function buildPendingOrigin(pm: PendingMessage): PendingMessageOrigin {
  const preview = pm.text.trim().slice(0, 80);
  return {
    id: pm.id,
    kind: pm.kind,
    originalTextHash: hashPendingMessageText(pm.text),
    ...(preview ? { originalTextPreview: preview } : {}),
  };
}

function computeDetailOutputSignature(detail: SessionDetail): string {
  const last = detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : null;
  const replyLen = last ? getTurnReplyText(last).length : 0;
  return [
    detail.chatUri ?? "",
    detail.totalTurns,
    last?.id ?? "",
    last?.turnNumber ?? 0,
    last?.state ?? "",
    replyLen,
    last?.toolCalls.length ?? 0,
    last?.errors.length ?? 0,
    last?.inputRequests.length ?? 0,
    detail.inputNeeded.map((x) => x.id).join(","),
    (detail.pendingMessages || []).map((x) => `${x.id}:${x.text.length}`).join(","),
    detail.activity ?? "",
  ].join("|");
}

interface DetailStreamState {
  detail: SessionDetail | null;
  fallback: boolean;
  versionWarning: string | null;
  disconnectedReason: string | null;
  reconnecting: boolean;
  retryAttempt: number | null;
  retryMaxAttempts: number | null;
  updatedAt: string | null;
  receivedOnce: boolean;
}

const INITIAL_DETAIL_STATE: DetailStreamState = {
  detail: null,
  fallback: false,
  versionWarning: null,
  disconnectedReason: null,
  reconnecting: false,
  retryAttempt: null,
  retryMaxAttempts: null,
  updatedAt: null,
  receivedOnce: false,
};

// ─── Memoized Turn Card (prevents completed turns from re-rendering on deltas)

interface TurnCardProps {
  turn: Turn;
  idx: number;
  turnNumber: number;
  viewMode: MarkdownDisplayMode;
  toolsOpen: boolean;
  promptExpanded: boolean;
  hasGlobalPendingInput: boolean;
  liveActivity: string | null;
  linkedStages: ChatSummary[];
  theme: PluginTheme;
  compact: boolean;
  reasoningExpanded: boolean;
  onToggleReasoning: (turnId: string) => void;
  onToggleTools: (turnId: string) => void;
  onTogglePrompt: (turnId: string) => void;
  onCopyReply: (text: string, label: string) => void;
  onOpenStageChat: (chatUri: string) => void;
}

const TurnCard = memo(function TurnCard({
  turn,
  idx,
  turnNumber,
  viewMode,
  toolsOpen,
  promptExpanded,
  reasoningExpanded,
  hasGlobalPendingInput,
  liveActivity,
  linkedStages,
  theme,
  compact,
  onToggleReasoning,
  onToggleTools,
  onTogglePrompt,
  onCopyReply,
  onOpenStageChat,
}: TurnCardProps) {
  const replyText = getTurnReplyText(turn);
  const reasoningText = getTurnReasoningText(turn);
  const promptLines = turn.userText ? turn.userText.split("\n") : [];
  const promptIsLong = promptLines.length > 6 || turn.userText.length > 360;
  const shownPrompt =
    promptIsLong && !promptExpanded
      ? promptLines.slice(0, 5).join("\n").slice(0, 320) + "…"
      : turn.userText;

  const runningTool = turn.toolCalls.find(
    (tc) =>
      tc.status === "running" ||
      tc.status === "streaming" ||
      tc.status === "pending-confirmation" ||
      tc.status === "pending-result-confirmation",
  );
  const failedTools = turn.toolCalls.filter(
    (tc) => tc.status === "error" || tc.status === "failed" || Boolean(tc.errorMessage),
  );

  const turnStateLabel =
    turn.state === "running"
      ? "生成中"
      : turn.state === "error"
        ? "出错"
        : turn.state === "cancelled"
          ? "已中断"
          : "";

  const usageLine = formatTurnUsageLine(turn.usage);

  return (
    <View
      style={{
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 16,
        gap: 12,
      }}
      testID={`vsc-turn-${idx}`}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          paddingBottom: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
            第 {turnNumber} 轮
          </Text>
          {turn.startedAt ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {formatClockHm(turn.startedAt)}
            </Text>
          ) : null}
          {turnStateLabel ? (
            <Text
              style={{
                fontSize: 12,
                fontWeight: "600",
                color:
                  turn.state === "error"
                    ? theme.colors.statusDanger
                    : turn.state === "running"
                      ? theme.colors.accent
                      : theme.colors.statusWarning,
              }}
            >
              {turnStateLabel}
            </Text>
          ) : null}
        </View>
        {turn.model ? (
          <Text
            style={{ color: theme.colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}
            numberOfLines={1}
          >
            {turn.model}
          </Text>
        ) : null}
      </View>

      <View
        style={{
          backgroundColor: theme.colors.surface2,
          borderRadius: 10,
          padding: compact ? 10 : 12,
          gap: 6,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
          提示词
        </Text>
        <Text selectable style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}>
          {shownPrompt || "(空提示)"}
        </Text>
        {promptIsLong ? (
          <Pressable
            accessibilityRole="button"
            style={{ minHeight: MIN_TOUCH_TARGET, justifyContent: "center", alignSelf: "flex-start" }}
            onPress={() => onTogglePrompt(turn.id)}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
              {promptExpanded ? "收起提示词" : "展开完整提示词"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {turn.toolCalls.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: toolsOpen }}
            testID={`vsc-tools-toggle-${idx}`}
            style={{
              minHeight: MIN_TOUCH_TARGET,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: failedTools.length > 0 && !replyText ? theme.colors.statusDanger : theme.colors.border,
              backgroundColor: theme.colors.surface2,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
            onPress={() => onToggleTools(turn.id)}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <Icon name="Wrench" size={15} color={theme.colors.foregroundMuted} />
              <Text
                style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}
                numberOfLines={1}
              >
                工具调用 ({turn.toolCalls.length})
                {runningTool
                  ? ` · ${runningTool.displayName}`
                  : failedTools.length > 0
                    ? ` · ${failedTools.length} 项失败`
                    : ""}
              </Text>
            </View>
            <Icon
              name={toolsOpen ? "ChevronDown" : "ChevronRight"}
              size={18}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>

          {toolsOpen ? (
            <View style={{ gap: 6, paddingLeft: 4 }} testID={`vsc-tools-list-${idx}`}>
              {turn.toolCalls.map((tc, tIdx) => {
                const st = toolStatusDisplay(tc.status);
                const symColor =
                  st.tone === "error"
                    ? theme.colors.statusDanger
                    : st.tone === "warn"
                      ? theme.colors.statusWarning
                      : st.tone === "active"
                        ? theme.colors.accent
                        : theme.colors.statusSuccess;
                return (
                  <View
                    key={`${tc.id || tc.name}-${tIdx}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 8,
                      paddingVertical: 6,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      backgroundColor: theme.colors.surface0,
                      borderWidth: 1,
                      borderColor: tc.errorMessage ? theme.colors.statusDanger : theme.colors.border,
                    }}
                  >
                    <Text style={{ fontFamily: MONO_FONT, fontSize: 13, fontWeight: "700", marginTop: 1, color: symColor }}>
                      {st.symbol}
                    </Text>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                        {tc.displayName || tc.name} · {st.label}
                      </Text>
                      {tc.arg ? (
                        <Text
                          style={{ color: theme.colors.foregroundMuted, fontFamily: MONO_FONT, fontSize: 11, lineHeight: 16 }}
                          numberOfLines={2}
                        >
                          {tc.arg}
                        </Text>
                      ) : null}
                      {tc.errorMessage ? (
                        <Text style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 17 }}>
                          {tc.errorMessage}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      {linkedStages.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }} testID={`vsc-turn-stages-${idx}`}>
          {linkedStages.map((sc) => (
            <Pressable
              key={sc.resource}
              accessibilityRole="button"
              testID={`vsc-turn-stage-btn-${shortIdFromUri(sc.resource)}`}
              style={{
                minHeight: 36,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
              onPress={() => onOpenStageChat(sc.resource)}
            >
              <Icon name="GitBranch" size={13} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                查看子阶段：{sc.title}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {turn.inputRequests.length > 0 && !hasGlobalPendingInput
        ? turn.inputRequests.map((req, rIdx) => (
            <View
              key={`req-${rIdx}`}
              style={{
                padding: 10,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.statusWarning,
                backgroundColor: theme.colors.surface0,
                gap: 4,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>等待输入</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{req}</Text>
            </View>
          ))
        : null}

      {turn.errors.map((errMsg, eIdx) => (
        <View
          key={`err-${eIdx}`}
          style={{
            padding: 10,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface0,
            gap: 4,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>执行出错</Text>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 18 }}>{errMsg}</Text>
        </View>
      ))}

      {/* Reasoning / thinking section — collapsible, hidden by default unless streaming */}
      {reasoningText ? (
        <View style={{ gap: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={reasoningExpanded ? "收起思考过程" : "查看思考过程"}
            testID={`vsc-reasoning-toggle-${idx}`}
            style={{
              minHeight: MIN_TOUCH_TARGET,
              paddingHorizontal: 10,
              borderRadius: 8,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              backgroundColor: theme.colors.surface2,
            }}
            onPress={() => onToggleReasoning(turn.id)}
          >
            <Icon
              name="Sparkles"
              size={14}
              color={turn.state === "running" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600", flex: 1 }}>
              {turn.state === "running" ? "💭 正在思考…" : "💭 思考过程"}
            </Text>
            <Icon
              name={reasoningExpanded ? "ChevronUp" : "ChevronDown"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>
          {reasoningExpanded ? (
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderLeftWidth: 3,
                borderLeftColor: theme.colors.accent,
              }}
            >
              <MarkdownView
                markdown={reasoningText}
                mode={viewMode}
                theme={theme}
                compact={true}
                testID={`vsc-reasoning-md-${idx}`}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
            助手回复 ({viewMode === "preview" ? "Markdown 预览" : "原始源码"})
          </Text>
          {replyText ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制回复内容"
              testID={`vsc-copy-reply-${idx}`}
              style={{
                minHeight: MIN_TOUCH_TARGET,
                paddingHorizontal: 10,
                borderRadius: 8,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
              }}
              onPress={() => onCopyReply(replyText, "回复内容")}
            >
              <Icon name="Copy" size={14} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>复制</Text>
            </Pressable>
          ) : null}
        </View>

        {replyText ? (
          <MarkdownView
            markdown={replyText}
            mode={viewMode}
            theme={theme}
            compact={compact}
            testID={`vsc-turn-md-${idx}`}
          />
        ) : turn.state === "running" ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              padding: 10,
              borderRadius: 10,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.accent,
            }}
            testID="vsc-live-activity"
          >
            <Icon name="Clock" size={15} color={theme.colors.accent} />
            <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 13 }}>
              {liveActivity || "模型正在生成回复，请稍候…"}
            </Text>
          </View>
        ) : failedTools.length > 0 && failedTools[failedTools.length - 1].errorMessage ? (
          <View
            style={{
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
              backgroundColor: theme.colors.surface0,
              gap: 4,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "700" }}>
              本轮因工具异常终止（无回复内容）
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              {failedTools[failedTools.length - 1].errorMessage}
            </Text>
          </View>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {turn.state === "cancelled" ? "(本轮已中断，未生成文本回复)" : "(本轮暂无文本回复)"}
          </Text>
        )}

        {replyText && turn.state === "running" && liveActivity && !hasGlobalPendingInput ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
            }}
            testID="vsc-live-activity"
          >
            <Icon name="Clock" size={13} color={theme.colors.accent} />
            <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
              {liveActivity}
            </Text>
          </View>
        ) : null}
      </View>

      {usageLine ? (
        <View
          testID={`vsc-turn-usage-${idx}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            paddingTop: 6,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontFamily: MONO_FONT, fontSize: 11 }}>
            {usageLine}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

// Monotonic mount epoch so every ChatDetail mount performs a fresh authoritative
// draft GET without ever reading stale React Query cache from a prior mount.
let chatDetailDraftMountEpoch = 0;

// ─── Main ChatDetail component ──────────────────────────────────────────────

export function ChatDetail({
  theme,
  compact,
  sessionUri,
  initialTitle,
  onBack,
  onListRefreshNeeded,
  onInputInteractionActiveChange,
}: ChatDetailProps) {
  const toast = useToast();
  const { containerRef, onContainerLayout, onInputFocus, keyboardVerticalOffset, keyboardVisible } =
    useMeasuredKeyboardOffset(compact);

  const stopChat = useRpc(stopChatRpc);
  const sendFollowUp = useRpc(sendFollowUpRpc);
  const removePendingRpc = useRpc(removePendingMessageRpc);
  const releaseClientRpc = useRpc(releaseActiveClientRpc);
  const fetchComposeOptions = useRpc(getComposeOptionsRpc);
  const fetchChatDraft = useRpc(getChatDraftRpc);
  const saveChatDraft = useRpc(saveChatDraftRpc);
  const fetchAgyRunProgress = useRpc(getAgyRunProgressRpc);
  const [appStateActive, setAppStateActive] = useState(
    () => (AppState?.currentState ?? "active") === "active",
  );

  const scrollRef = useRef<NativeScrollView>(null);
  const nearBottomRef = useRef(true);
  const userDraggingRef = useRef(false);
  const pendingInitialScrollRef = useRef(true);
  const pendingScrollModeRef = useRef<"none" | "initial" | "follow">("none");
  const lastMeasuredHeightRef = useRef(0);
  const lastScrolledHeightRef = useRef(0);
  const suppressAutoFollowRef = useRef(false);
  const lastOutputSigRef = useRef("");
  const stopLockRef = useRef(false);
  const sendLockRef = useRef(false);
  const removeLockRef = useRef<string | null>(null);
  // Deferred snapshot: during scroll, buffer the latest snapshot and apply
  // on scroll-end to prevent mid-scroll layout shifts (content height changes
  // in streaming turns cause visible jitter on iOS).
  const deferredSnapshotRef = useRef<DetailStreamState | null>(null);
  const currentSessionUriRef = useRef(sessionUri);
  currentSessionUriRef.current = sessionUri;

  const initialMemDraft = getMemoryChatDraft(sessionUri);
  const initialActivePreserved = initialMemDraft?.activePreservedEditId
    ? (initialMemDraft.preservedEdits ?? []).find((p) => p.id === initialMemDraft.activePreservedEditId) ?? null
    : null;

  const [selectedChatUri, setSelectedChatUri] = useState<string | null>(null);
  const [switchingChat, setSwitchingChat] = useState(false);
  const [stagesDrawerOpen, setStagesDrawerOpen] = useState(false);
  const [maxTurns, setMaxTurns] = useState(DEFAULT_TURNS);
  const [nonce, setNonce] = useState(0);
  const [viewMode, setViewMode] = useState<MarkdownDisplayMode>("preview");
  const [streamState, setStreamState] = useState<DetailStreamState>(INITIAL_DETAIL_STATE);
  const [hasUnreadOutput, setHasUnreadOutput] = useState(false);
  const [isNearBottom, setIsNearBottom] = useState(true);

  // Per-turn UI toggles
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({});
  const [expandedReasoning, setExpandedReasoning] = useState<Record<string, boolean>>({});

  // Stop confirmation state (rendered inline in footer to prevent ScrollView shift!)
  const [confirmingStop, setConfirmingStop] = useState(false);

  // Follow-up / Steer / Queue composer state + per-chat draft persistence
  const [composerOpen, setComposerOpen] = useState(() =>
    Boolean(initialActivePreserved?.text.trim() || initialMemDraft?.prompt?.trim()),
  );
  const [followUpPrompt, setFollowUpPrompt] = useState(
    () => initialActivePreserved?.text ?? initialMemDraft?.prompt ?? "",
  );
  const [followUpModel, setFollowUpModel] = useState<string | null>(() =>
    initialActivePreserved ? (initialActivePreserved.model ?? null) : (initialMemDraft?.model ?? null),
  );
  const [followUpThinking, setFollowUpThinking] = useState<string | null>(() =>
    initialActivePreserved ? (initialActivePreserved.thinking ?? null) : (initialMemDraft?.thinking ?? null),
  );
  const [inputDrafts, setInputDrafts] = useState<Record<string, Record<string, QuestionDraftState>>>(
    () => initialMemDraft?.inputDrafts ?? {},
  );
  const [draftRestoredNotice, setDraftRestoredNotice] = useState(() =>
    Boolean(initialActivePreserved?.text.trim() || initialMemDraft?.prompt?.trim()),
  );
  const [followUpResetRev, setFollowUpResetRev] = useState(0);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [modelQueryRev, setModelQueryRev] = useState(0);
  const [editingPending, setEditingPending] = useState<PendingMessage | null>(null);
  const [confirmingRemovePending, setConfirmingRemovePending] = useState<PendingMessage | null>(null);
  const [removeRequestId, setRemoveRequestId] = useState<string>(() => createClientRequestId("rmq"));
  const [removedPendingRecords, setRemovedPendingRecords] = useState<RemovedPendingRecord[]>(() =>
    getActiveRemovedPendingRecords(sessionUri),
  );
  const [removedPendingExpanded, setRemovedPendingExpanded] = useState(false);
  const [sourcePending, setSourcePending] = useState<PendingMessageOrigin | null>(
    () => initialMemDraft?.sourcePending ?? null,
  );
  const [preservedEdits, setPreservedEdits] = useState<PreservedQueueEdit[]>(
    () => initialMemDraft?.preservedEdits ?? [],
  );
  const [conflictSnapshots, setConflictSnapshots] = useState<PreservedChatDraftSnapshot[]>(
    () => initialMemDraft?.conflictSnapshots ?? [],
  );
  const [activePreservedEditId, setActivePreservedEditId] = useState<string | null>(
    () => initialActivePreserved?.id ?? null,
  );
  const [convertedEditNotice, setConvertedEditNotice] = useState<{
    kind: "still_queued" | "consumed";
    pendingId: string;
    pendingKind: "steering" | "queued";
    message: string;
  } | null>(null);
  const [duplicateExecutionWarning, setDuplicateExecutionWarning] = useState<string | null>(null);
  const [inputFocused, setInputFocused] = useState(false);
  const [isFollowUpSelecting, setIsFollowUpSelecting] = useState(false);
  const [isInnerInputSelecting, setIsInnerInputSelecting] = useState(false);
  const followUpSelectingRef = useRef(false);
  const innerInputSelectingRef = useRef(false);
  const textSelectingRef = useRef(false);
  textSelectingRef.current = isFollowUpSelecting || isInnerInputSelecting || followUpSelectingRef.current || innerInputSelectingRef.current;
  const handleFollowUpSelectionActiveChange = useCallback((active: boolean) => {
    followUpSelectingRef.current = active;
    textSelectingRef.current = active || innerInputSelectingRef.current;
    setIsFollowUpSelecting(active);
  }, []);
  const handleInnerInputSelectionActiveChange = useCallback((active: boolean) => {
    innerInputSelectingRef.current = active;
    textSelectingRef.current = followUpSelectingRef.current || active;
    setIsInnerInputSelecting(active);
  }, []);
  const isKeyboardActive = keyboardVisible || inputFocused;
  const onInputInteractionActiveChangeRef = useRef(onInputInteractionActiveChange);
  onInputInteractionActiveChangeRef.current = onInputInteractionActiveChange;
  const isInputInteractionActive =
    isKeyboardActive || isFollowUpSelecting || isInnerInputSelecting;
  useEffect(() => {
    onInputInteractionActiveChangeRef.current?.(isInputInteractionActive);
  }, [isInputInteractionActive]);
  useEffect(() => {
    return () => {
      onInputInteractionActiveChangeRef.current?.(false);
    };
  }, []);
  const [confirmingSendMode, setConfirmingSendMode] = useState<"send" | "steer" | "queue" | null>(null);
  const [sendRequestId, setSendRequestId] = useState<string>(() => createClientRequestId("send"));
  const [sendError, setSendError] = useState<string | null>(null);
  const [draftSaveWarning, setDraftSaveWarning] = useState<ChatDraftSaveWarning | null>(() =>
    getMemoryDraftSaveWarning(sessionUri),
  );
  const [confirmingDraftOverwrite, setConfirmingDraftOverwrite] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDraftSaveWarning(getMemoryDraftSaveWarning(sessionUri));
    setConfirmingDraftOverwrite(false);
    return subscribeMemoryDraftSaveWarning(sessionUri, (nextWarn) => {
      if (!mountedRef.current) return;
      setDraftSaveWarning(nextWarn);
      setConfirmingDraftOverwrite(false);
    });
  }, [sessionUri]);

  const userTouchedFollowUpRef = useRef(false);
  const userTouchedThinkingRef = useRef(
    Boolean(initialActivePreserved ? initialActivePreserved.thinking : initialMemDraft?.thinking),
  );
  const latestPendingIdsRef = useRef<Set<string>>(new Set());
  const latestPendingMessagesRef = useRef<PendingMessage[]>([]);
  const userRemovingIdRef = useRef<string | null>(null);
  const preEditNormalDraftRef = useRef<{
    prompt: string;
    model: string | null;
    thinking: string | null;
    sourcePending: PendingMessageOrigin | null;
    preservedEdits: PreservedQueueEdit[];
  } | null>(null);
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraftFlushRef = useRef<{
    sessionUri: string;
    draft: ChatDraft | null;
  } | null>(null);
  const saveChatDraftRef = useRef(saveChatDraft);
  saveChatDraftRef.current = saveChatDraft;
  const removePendingRpcRef = useRef(removePendingRpc);
  removePendingRpcRef.current = removePendingRpc;

  const dispatchSerializedChatDraft = useCallback(
    (
      uri: string,
      clean: ChatDraft | null,
      explicitExpected?: { revision?: number | null; updatedAt?: string | null },
      onSettled?: (res: DraftSaveRpcOutcome<ChatDraft>) => void,
      discardRecoverySnapshotIds?: string[],
    ) => {
      enqueueSerializedChatDraftSave({
        sessionUri: uri,
        draft: clean,
        explicitExpected,
        discardRecoverySnapshotIds,
        saveRpc: (payload) => saveChatDraftRef.current(payload),
        onSettled,
      });
    },
    [],
  );

  const flushPendingChatDraft = useCallback(() => {
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
    if (pendingDraftFlushRef.current) {
      const { sessionUri: uri, draft } = pendingDraftFlushRef.current;
      pendingDraftFlushRef.current = null;
      dispatchSerializedChatDraft(uri, draft);
    }
  }, [dispatchSerializedChatDraft]);

  const persistChatDraftNow = useCallback(
    (
      uri: string,
      nextDraft: ChatDraft | null,
      explicitExpected?: { revision?: number | null; updatedAt?: string | null },
      onSettled?: (res: DraftSaveRpcOutcome<ChatDraft>) => void,
      discardRecoverySnapshotIds?: string[],
    ) => {
      if (draftSaveTimerRef.current) {
        clearTimeout(draftSaveTimerRef.current);
        draftSaveTimerRef.current = null;
      }
      pendingDraftFlushRef.current = null;
      const clean = nextDraft && isChatDraftNonEmpty(nextDraft) ? nextDraft : null;
      // Local memory mirror only — NEVER call queryClient.setQueryData, which would
      // masquerade as an authoritative server response and corrupt CAS bases.
      setMemoryChatDraft(uri, clean);
      dispatchSerializedChatDraft(uri, clean, explicitExpected, onSettled, discardRecoverySnapshotIds);
    },
    [dispatchSerializedChatDraft],
  );

  const scheduleChatDraftSave = useCallback(
    (uri: string, nextDraft: ChatDraft | null) => {
      const clean = nextDraft && isChatDraftNonEmpty(nextDraft) ? nextDraft : null;
      // Local memory mirror only — NEVER call queryClient.setQueryData.
      setMemoryChatDraft(uri, clean);
      pendingDraftFlushRef.current = { sessionUri: uri, draft: clean };
      if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = setTimeout(() => {
        draftSaveTimerRef.current = null;
        pendingDraftFlushRef.current = null;
        dispatchSerializedChatDraft(uri, clean);
      }, 350);
    },
    [dispatchSerializedChatDraft],
  );

  const flushPendingChatDraftRef = useRef(flushPendingChatDraft);
  flushPendingChatDraftRef.current = flushPendingChatDraft;

  useEffect(() => {
    return () => {
      flushPendingChatDraft();
    };
  }, [flushPendingChatDraft]);

  // Reset per-session state cleanly ONLY when switching to a DIFFERENT sessionUri
  const prevSessionUriRef = useRef(sessionUri);
  useEffect(() => {
    if (prevSessionUriRef.current === sessionUri) return;
    flushPendingChatDraft();
    prevSessionUriRef.current = sessionUri;

    const mem = getMemoryChatDraft(sessionUri);
    const activePe = mem?.activePreservedEditId
      ? (mem.preservedEdits ?? []).find((p) => p.id === mem.activePreservedEditId) ?? null
      : null;
    userTouchedFollowUpRef.current = false;
    userTouchedThinkingRef.current = Boolean(activePe ? activePe.thinking : mem?.thinking);
    latestPendingIdsRef.current = new Set();
    latestPendingMessagesRef.current = [];
    userRemovingIdRef.current = null;
    preEditNormalDraftRef.current = null;
    setSelectedChatUri(null);
    setSwitchingChat(false);
    setStagesDrawerOpen(false);
    setMaxTurns(DEFAULT_TURNS);
    setStreamState(INITIAL_DETAIL_STATE);
    setExpandedTools({});
    setExpandedPrompts({});
    setConfirmingStop(false);
    setEditingPending(null);
    setConfirmingRemovePending(null);
    removeLockRef.current = null;
    setRemoveRequestId(createClientRequestId("rmq"));
    setRemovedPendingRecords(getActiveRemovedPendingRecords(sessionUri));
    setRemovedPendingExpanded(false);
    setSourcePending(mem?.sourcePending ?? null);
    setPreservedEdits(mem?.preservedEdits ?? []);
    setConflictSnapshots(mem?.conflictSnapshots ?? []);
    setActivePreservedEditId(activePe?.id ?? null);
    setConvertedEditNotice(null);
    setDuplicateExecutionWarning(null);
    setInputFocused(false);
    followUpSelectingRef.current = false;
    innerInputSelectingRef.current = false;
    textSelectingRef.current = false;
    setIsFollowUpSelecting(false);
    setIsInnerInputSelecting(false);
    setScrollCollapsed(false);
    scrollCollapsedRef.current = false;
    setHeaderManualExpand(false);
    setDraftSaveWarning(getMemoryDraftSaveWarning(sessionUri));
    setConfirmingDraftOverwrite(false);
    setComposerOpen(Boolean(activePe?.text.trim() || mem?.prompt?.trim()));
    setFollowUpPrompt(activePe?.text ?? mem?.prompt ?? "");
    setFollowUpModel(activePe ? (activePe.model ?? null) : (mem?.model ?? null));
    setFollowUpThinking(activePe ? (activePe.thinking ?? null) : (mem?.thinking ?? null));
    setInputDrafts(mem?.inputDrafts ?? {});
    setDraftRestoredNotice(Boolean(activePe?.text.trim() || mem?.prompt?.trim()));
    setFollowUpResetRev((n) => n + 1);
    setModelPickerOpen(false);
    setModelQuery("");
    setModelQueryRev((n) => n + 1);
    setConfirmingSendMode(null);
    setSendError(null);
    setSendRequestId(createClientRequestId("send"));
    pendingInitialScrollRef.current = true;
    pendingScrollModeRef.current = "none";
    lastMeasuredHeightRef.current = 0;
    lastScrolledHeightRef.current = 0;
    nearBottomRef.current = true;
    setIsNearBottom(true);
    suppressAutoFollowRef.current = false;
    lastOutputSigRef.current = "";
    setHasUnreadOutput(false);
  }, [sessionUri, flushPendingChatDraft]);

  // When switching between main chat and a stage chat inside the SAME session,
  // NEVER wipe streamState (avoids unmounting ScrollView & flashing loading screen!)
  const prevChatUriRef = useRef<string | null>(selectedChatUri);
  useEffect(() => {
    if (prevChatUriRef.current === selectedChatUri) return;
    prevChatUriRef.current = selectedChatUri;
    setSwitchingChat(true);
    setConfirmingStop(false);
    setConfirmingSendMode(null);
    pendingInitialScrollRef.current = true;
    pendingScrollModeRef.current = "none";
    lastMeasuredHeightRef.current = 0;
    lastScrolledHeightRef.current = 0;
    nearBottomRef.current = true;
    setIsNearBottom(true);
    suppressAutoFollowRef.current = false;
    lastOutputSigRef.current = "";
    setHasUnreadOutput(false);
  }, [selectedChatUri]);

  const [draftQueryEpoch] = useState(() => {
    chatDetailDraftMountEpoch += 1;
    return chatDetailDraftMountEpoch;
  });

  // Hydrate per-chat draft ONLY from genuine authoritative server GET responses.
  // Local writes never call queryClient.setQueryData, and a late server draft
  // arriving after local typing started NEVER grants permission to overwrite
  // unobserved remote text: instead it surfaces a conflict without loss.
  const chatDraftQuery = useQuery({
    queryKey: ["vsc-chat-draft", sessionUri, draftQueryEpoch],
    queryFn: () => fetchChatDraft({ sessionUri }),
    staleTime: 0,
    retry: false,
  });

  useEffect(() => {
    const res = chatDraftQuery.data;
    if (!res || chatDraftQuery.isError || chatDraftQuery.isFetching) return;
    const disk = res.draft ?? null;
    if (disk && disk.sessionUri !== sessionUri) return;

    const serverRev: number | null =
      res.currentRevision !== undefined
        ? res.currentRevision
        : typeof disk?.revision === "number"
          ? disk.revision
          : disk
            ? null
            : 0;
    const serverTs: string | null =
      res.currentUpdatedAt !== undefined
        ? res.currentUpdatedAt
        : (disk?.updatedAt ?? null);

    // Case 1: Server slot is empty (gen 0) or tombstoned (gen N > 0, draft: null)
    if (!disk || !isChatDraftNonEmpty(disk)) {
      const existingAck = getServerAckDraftVersion(sessionUri);
      // Fresh client observing empty/tombstone (or clean non-editing mount) records
      // the authoritative server generation. If our own save is in-flight or the user is
      // already editing on top of an older ACK and another client cleared the slot to a
      // newer tombstone, do NOT blindly advance the ACK.
      if (
        !hasPendingOrInFlightChatDraftSave(sessionUri) &&
        (!userTouchedFollowUpRef.current || !existingAck || serverRev === 0)
      ) {
        recordServerAckDraftVersion(sessionUri, {
          revision: serverRev,
          updatedAt: serverTs,
        });
      }
      return;
    }

    // Case 2: Authoritative server response contains a non-empty remote draft.
    const mem = getMemoryChatDraft(sessionUri);
    const localHasEdits = isChatDraftNonEmpty(mem);
    const divergentFromDisk =
      localHasEdits && mem
        ? !areChatDraftContentsEquivalent(mem, disk)
        : userTouchedFollowUpRef.current;

    if (divergentFromDisk) {
      // If our own flushed save is currently in-flight (e.g. fast Back -> Re-enter),
      // a GET returning the previous/current ACK revision is simply our own pre-flush
      // disk state — NOT a cross-client conflict!
      const existingAck = getServerAckDraftVersion(sessionUri);
      const isOwnInFlightLag =
        hasPendingOrInFlightChatDraftSave(sessionUri) &&
        (existingAck === null ||
          serverRev === null ||
          (existingAck.revision !== null && serverRev <= existingAck.revision));
      if (isOwnInFlightLag) {
        return;
      }
      // NEVER advance serverAckVersion over unobserved remote text!
      setMemoryDraftSaveWarning(sessionUri, {
        kind: "conflict",
        message:
          "检测到另一端已有未发送的追问草稿，当前修改尚未写入磁盘（未发送内容暂存在内存中）。请选择「保留两份草稿」，或明确确认覆盖。",
        serverDraft: disk,
        serverRevision: serverRev,
        serverUpdatedAt: serverTs,
      });
      return;
    }

    // Clean hydration: no divergent local edits, safe to adopt server draft & ACK.
    recordServerAckDraftVersion(sessionUri, {
      revision: serverRev,
      updatedAt: serverTs,
    });
    setMemoryChatDraft(sessionUri, disk);

    const diskPreserved =
      disk.preservedEdits && disk.preservedEdits.length > 0
        ? disk.preservedEdits.filter((p) => p.text.length > 0)
        : [];
    if (diskPreserved.length > 0) {
      setPreservedEdits(diskPreserved);
    }
    if (disk.conflictSnapshots && disk.conflictSnapshots.length > 0) {
      setConflictSnapshots(disk.conflictSnapshots);
    }
    setSourcePending(disk.sourcePending ?? null);

    const matchedActivePe = disk.activePreservedEditId
      ? diskPreserved.find((p) => p.id === disk.activePreservedEditId) ?? null
      : null;
    if (matchedActivePe && !followUpPrompt) {
      setActivePreservedEditId(matchedActivePe.id);
      setFollowUpPrompt(matchedActivePe.text);
      if (matchedActivePe.model && !isPolicyBlockedModelId(matchedActivePe.model, composeOptionsQuery.data?.blockedModels)) {
        setFollowUpModel(matchedActivePe.model);
        setFollowUpThinking(matchedActivePe.thinking ?? null);
        if (matchedActivePe.thinking) userTouchedThinkingRef.current = true;
      }
      setFollowUpResetRev((n) => n + 1);
      setComposerOpen(true);
      setDraftRestoredNotice(true);
      setConvertedEditNotice({
        kind: latestPendingIdsRef.current.has(matchedActivePe.id) ? "still_queued" : "consumed",
        pendingId: matchedActivePe.id,
        pendingKind: matchedActivePe.kind,
        message:
          matchedActivePe.reason ??
          "已恢复之前编辑中的排队草稿（未覆盖原追问草稿，未自动发送）。",
      });
    } else {
      if (disk.prompt.length > 0 && !followUpPrompt) {
        setFollowUpPrompt(disk.prompt);
        setFollowUpResetRev((n) => n + 1);
        setComposerOpen(true);
        setDraftRestoredNotice(true);
        if (disk.sourcePending) {
          const stillQueued = latestPendingIdsRef.current.has(disk.sourcePending.id);
          setConvertedEditNotice({
            kind: stillQueued ? "still_queued" : "consumed",
            pendingId: disk.sourcePending.id,
            pendingKind: disk.sourcePending.kind,
            message: stillQueued
              ? "已恢复来自原排队项的编辑草稿：发送成功后将自动移除未改动的原排队项。"
              : "已恢复来自原排队项的编辑草稿（原排队项已不在队列中，发送前请注意避免重复）。",
          });
        }
      }
      if (disk.model && !followUpModel && !isPolicyBlockedModelId(disk.model, composeOptionsQuery.data?.blockedModels)) {
        setFollowUpModel(disk.model);
        setFollowUpThinking(disk.thinking ?? null);
        if (disk.thinking) {
          userTouchedThinkingRef.current = true;
        }
      }
    }
    if (disk.inputDrafts && Object.keys(disk.inputDrafts).length > 0) {
      setInputDrafts((prev) => (Object.keys(prev).length > 0 ? prev : disk.inputDrafts ?? {}));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatDraftQuery.data, chatDraftQuery.dataUpdatedAt, chatDraftQuery.isFetching, chatDraftQuery.isError, sessionUri]);

  // Fetch eligible models when composer is open (cached across opens)
  const composeOptionsQuery = useQuery({
    queryKey: ["vsc-compose-options"],
    queryFn: () => fetchComposeOptions({}),
    enabled: composerOpen || Boolean(editingPending),
    staleTime: 30_000,
    retry: false,
  });

  const blockedModels = composeOptionsQuery.data?.blockedModels ?? [];
  const eligibleModels = useMemo(() => {
    const raw = composeOptionsQuery.data?.models ?? [];
    return raw.filter((m) => !isPolicyBlockedModelId(m.id, blockedModels, m.name));
  }, [composeOptionsQuery.data, blockedModels]);

  useEffect(() => {
    if (blockedModels.length === 0 || !followUpModel) return;
    if (isPolicyBlockedModelId(followUpModel, blockedModels)) {
      setFollowUpModel(null);
      setFollowUpThinking(null);
    }
  }, [blockedModels, followUpModel]);

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return eligibleModels;
    return eligibleModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [eligibleModels, modelQuery]);

  const handleEvent = useCallback((event: ChatWatchEvent) => {
    if (event.type === "snapshot") {
      if (event.detail.pendingMessages) {
        latestPendingMessagesRef.current = event.detail.pendingMessages;
        latestPendingIdsRef.current = new Set(event.detail.pendingMessages.map((pm) => pm.id));
      }
      const next: DetailStreamState = {
        detail: event.detail,
        fallback: event.fallback,
        versionWarning: event.versionWarning,
        disconnectedReason: null,
        reconnecting: false,
        retryAttempt: null,
        retryMaxAttempts: null,
        updatedAt: event.updatedAt,
        receivedOnce: true,
      };
      // During active scroll/drag or text-selection drag, defer snapshot updates
      // to avoid mid-gesture layout shifts that cause visible jitter or reverse scroll on iOS.
      if (userDraggingRef.current || textSelectingRef.current) {
        deferredSnapshotRef.current = next;
        return;
      }
      setSwitchingChat(false);
      setStreamState(next);
    } else {
      setSwitchingChat(false);
      setStreamState((prev) => ({
        ...prev,
        disconnectedReason: event.reason,
        reconnecting: Boolean(event.reconnecting),
        retryAttempt: typeof event.attempt === "number" ? event.attempt : null,
        retryMaxAttempts: typeof event.maxAttempts === "number" ? event.maxAttempts : null,
        updatedAt: event.updatedAt,
        receivedOnce: true,
      }));
    }
  }, []);

  const subInput = useMemo(
    () => ({
      sessionUri,
      chatUri: selectedChatUri,
      maxTurns,
      nonce,
    }),
    [sessionUri, selectedChatUri, maxTurns, nonce],
  );
  const subscription = useSubscription(chatWatchSub, subInput, handleEvent);

  const needsResumeRetryRef = useRef(false);
  needsResumeRetryRef.current = Boolean(
    streamState.disconnectedReason || streamState.fallback || subscription.status === "error",
  );
  useEffect(() => {
    if (typeof AppState?.addEventListener !== "function") return;
    let prev = AppState.currentState ?? "active";
    const sub = AppState.addEventListener("change", (next) => {
      setAppStateActive(next === "active");
      if (next === "background" || next === "inactive") {
        flushPendingChatDraftRef.current();
      }
      const resumed = (prev === "background" || prev === "inactive") && next === "active";
      prev = next;
      if (resumed && needsResumeRetryRef.current) {
        setNonce((n) => n + 1);
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, []);

  const detail = streamState.detail;
  const isTurnRunning =
    detail?.statusKey === "running" ||
    detail?.statusKey === "input" ||
    Boolean(detail?.turns.some((t) => t.state === "running"));

  // If the pending message being edited was consumed by the running turn
  // (removed from detail.pendingMessages by a snapshot), transition smoothly
  // out of pending-edit mode while preserving the user's unsent text as a
  // normal per-chat draft (never discarding it, never auto-sending it, never
  // recreating the consumed queue item).
  const editingPendingStillExists = useMemo(() => {
    if (!editingPending || !detail?.pendingMessages) return false;
    return detail.pendingMessages.some((pm) => pm.id === editingPending.id);
  }, [editingPending, detail?.pendingMessages]);

  if (detail?.pendingMessages) {
    latestPendingMessagesRef.current = detail.pendingMessages;
    latestPendingIdsRef.current = new Set(detail.pendingMessages.map((pm) => pm.id));
  }

  // Partition main/peer chats vs read-only subagent/stage passes (Item 8!)
  const partitionedChats = useMemo(
    () =>
      detail
        ? partitionSessionChats(detail.chats, detail.defaultChat, detail.turns)
        : { defaultChat: null, peerChats: [], stageChats: [], stagesByTurnId: {} },
    [detail],
  );

  const currentChatMeta = useMemo(() => {
    if (!detail) return null;
    return detail.chats.find((c) => c.resource === detail.chatUri) ?? null;
  }, [detail]);

  const isViewingStageChat = Boolean(
    detail &&
      currentChatMeta &&
      partitionedChats.defaultChat &&
      currentChatMeta.resource !== partitionedChats.defaultChat.resource &&
      (currentChatMeta.originKind === "tool" || currentChatMeta.interactivity === "read-only"),
  );

  const effectiveFollowUpModelId =
    followUpModel ||
    (detail?.model && !isPolicyBlockedModelId(detail.model, blockedModels) ? detail.model : null) ||
    composeOptionsQuery.data?.defaultModel ||
    null;

  const selectedModelObj: ModelOption | null = useMemo(() => {
    if (!effectiveFollowUpModelId) return null;
    return (
      eligibleModels.find(
        (m) => m.id.toLowerCase() === effectiveFollowUpModelId.toLowerCase(),
      ) ?? null
    );
  }, [eligibleModels, effectiveFollowUpModelId]);

  // Hydrate / validate follow-up model & thinking level whenever compose options
  // finish loading or the effective model changes. Only advertised thinkingLevels
  // are ever kept or hydrated; unsupported levels are stripped to null.
  useEffect(() => {
    const data = composeOptionsQuery.data;
    if (!data?.connected) return;

    const matched = effectiveFollowUpModelId
      ? eligibleModels.find((m) => m.id.toLowerCase() === effectiveFollowUpModelId.toLowerCase()) ?? null
      : null;

    if (!matched) {
      if (followUpModel) {
        const fallback =
          (data.defaultModel &&
            eligibleModels.find((m) => m.id.toLowerCase() === data.defaultModel?.toLowerCase())) ||
          eligibleModels[0] ||
          null;
        if (fallback) {
          setFollowUpModel(fallback.id);
          const defThink = data.defaultThinking?.toLowerCase() ?? null;
          setFollowUpThinking(
            !userTouchedThinkingRef.current &&
              fallback.isDefault &&
              defThink &&
              fallback.thinkingLevels.includes(defThink)
              ? defThink
              : null,
          );
          return;
        }
      }
      if (followUpThinking) {
        setFollowUpThinking(null);
      }
      return;
    }

    if (followUpModel && followUpModel !== matched.id) {
      setFollowUpModel(matched.id);
    }

    if (followUpThinking && !matched.thinkingLevels.includes(followUpThinking)) {
      const defThink = data.defaultThinking?.toLowerCase() ?? null;
      setFollowUpThinking(
        !userTouchedThinkingRef.current &&
          matched.isDefault &&
          defThink &&
          matched.thinkingLevels.includes(defThink)
          ? defThink
          : null,
      );
      return;
    }

    if (
      !followUpThinking &&
      !userTouchedThinkingRef.current &&
      !editingPending &&
      matched.isDefault &&
      data.defaultThinking
    ) {
      const defThink = data.defaultThinking.toLowerCase();
      if (matched.thinkingLevels.includes(defThink)) {
        setFollowUpThinking(defThink);
      }
    }
  }, [
    composeOptionsQuery.data,
    eligibleModels,
    effectiveFollowUpModelId,
    followUpModel,
    followUpThinking,
    editingPending,
  ]);

  // Base every draft write on the latest memory mirror so a prompt edit and a question-answer
  // edit landing in the same tick never overwrite each other with stale closure state.
  // Monotonic write metadata (`revision`, `clientId`, `updatedAt`) and server-ACK CAS are
  // assigned exclusively by `enqueueSerializedChatDraftSave` when dispatching the RPC.
  const buildChatDraft = useCallback(
    (overrides?: Partial<ChatDraft>): ChatDraft => {
      const latest = getMemoryChatDraft(sessionUri);
      const nextPreserved =
        overrides && "preservedEdits" in overrides
          ? overrides.preservedEdits
          : (latest?.preservedEdits ?? preservedEdits);
      const cleanPreserved =
        Array.isArray(nextPreserved) && nextPreserved.length > 0
          ? nextPreserved.filter((item) => item.text.length > 0)
          : undefined;
      const nextSnapshots =
        overrides && "conflictSnapshots" in overrides
          ? overrides.conflictSnapshots
          : (latest?.conflictSnapshots ?? conflictSnapshots);
      const cleanSnapshots =
        Array.isArray(nextSnapshots) && nextSnapshots.length > 0 ? nextSnapshots : undefined;
      const nextOrigin =
        overrides && "sourcePending" in overrides
          ? overrides.sourcePending
          : (latest?.sourcePending ?? sourcePending);
      const nextActivePreservedId =
        overrides && "activePreservedEditId" in overrides
          ? overrides.activePreservedEditId
          : (latest?.activePreservedEditId ?? activePreservedEditId);
      return {
        sessionUri,
        prompt: overrides && "prompt" in overrides ? (overrides.prompt ?? "") : (latest?.prompt ?? followUpPrompt),
        model: overrides && "model" in overrides ? (overrides.model ?? null) : (latest?.model ?? followUpModel),
        thinking:
          overrides && "thinking" in overrides ? (overrides.thinking ?? null) : (latest?.thinking ?? followUpThinking),
        mode: overrides && "mode" in overrides ? overrides.mode : latest?.mode,
        ...(nextOrigin ? { sourcePending: nextOrigin } : {}),
        ...(nextActivePreservedId ? { activePreservedEditId: nextActivePreservedId } : {}),
        inputDrafts: overrides?.inputDrafts ?? latest?.inputDrafts ?? inputDrafts,
        preservedEdits: cleanPreserved,
        ...(cleanSnapshots ? { conflictSnapshots: cleanSnapshots } : {}),
        updatedAt: new Date().toISOString(),
      };
    },
    [
      sessionUri,
      followUpPrompt,
      followUpModel,
      followUpThinking,
      sourcePending,
      activePreservedEditId,
      inputDrafts,
      preservedEdits,
      conflictSnapshots,
    ],
  );

  // Auto-save edits while modifying a queued message so navigating Back, unmounting,
  // or switching apps NEVER discards unsent edits or their source-pending origin.
  const schedulePendingEditAutoSave = useCallback(
    (
      pm: PendingMessage,
      nextText: string,
      nextModel: string | null,
      nextThinking: string | null,
    ) => {
      const origin = buildPendingOrigin(pm);
      const base = preEditNormalDraftRef.current;
      const hasDistinctNormal = Boolean(
        base?.prompt.trim() && base.prompt.trim() !== nextText.trim(),
      );
      if (hasDistinctNormal && base) {
        if (!nextText.length) {
          scheduleChatDraftSave(
            sessionUri,
            buildChatDraft({
              prompt: base.prompt,
              model: base.model,
              thinking: base.thinking,
              sourcePending: base.sourcePending,
              preservedEdits: base.preservedEdits,
              activePreservedEditId: null,
            }),
          );
          return;
        }
        const entry: PreservedQueueEdit = {
          id: pm.id,
          kind: pm.kind,
          text: nextText,
          model: nextModel,
          thinking: nextThinking,
          originalTextHash: origin.originalTextHash,
          ...(origin.originalTextPreview ? { originalTextPreview: origin.originalTextPreview } : {}),
          savedAt: new Date().toISOString(),
          reason: "已自动保存编辑中的排队草稿（未覆盖原追问草稿，未自动发送）。",
        };
        const nextPreserved = [entry, ...base.preservedEdits.filter((p) => p.id !== pm.id)];
        scheduleChatDraftSave(
          sessionUri,
          buildChatDraft({
            prompt: base.prompt,
            model: base.model,
            thinking: base.thinking,
            sourcePending: base.sourcePending,
            preservedEdits: nextPreserved,
            activePreservedEditId: pm.id,
          }),
        );
        return;
      }

      if (!nextText.length) {
        setSourcePending(null);
        scheduleChatDraftSave(
          sessionUri,
          buildChatDraft({
            prompt: "",
            model: nextModel,
            thinking: nextThinking,
            sourcePending: null,
            activePreservedEditId: null,
          }),
        );
        return;
      }
      setSourcePending(origin);
      scheduleChatDraftSave(
        sessionUri,
        buildChatDraft({
          prompt: nextText,
          model: nextModel,
          thinking: nextThinking,
          sourcePending: origin,
          activePreservedEditId: null,
        }),
      );
    },
    [sessionUri, buildChatDraft, scheduleChatDraftSave],
  );

  /**
   * Safe fail-closed pending-edit conversion:
   * Installed VS Code AHP 1.2 `chat/pendingMessageSet` is an unconditional upsert
   * without server-enforced CAS, so the UI NEVER dispatches `vsc.pending.edit`
   * and NEVER auto-sends. Instead, edited text is converted into a recoverable
   * follow-up draft (preserving any pre-existing ordinary draft distinctly and
   * recording sourcePending ID + originalTextHash for safe post-send dedup) with
   * a clear notice stating whether the original queued message is still queued
   * (unmodified) or already consumed.
   */
  const convertPendingEditToDraft = useCallback(
    (
      itemId: string,
      itemKind: "steering" | "queued",
      unsentPrompt: string,
      statusAtConversion: "still_queued" | "consumed",
      customNotice?: string,
      originOverride?: PendingMessageOrigin | null,
    ) => {
      const trimmed = unsentPrompt.trim();
      const diskDraft =
        chatDraftQuery.data?.draft?.sessionUri === sessionUri ? chatDraftQuery.data.draft : null;
      const latest = getMemoryChatDraft(sessionUri) ?? diskDraft;
      const preEdit = preEditNormalDraftRef.current;
      preEditNormalDraftRef.current = null;
      const existingNormalPrompt = preEdit !== null ? preEdit.prompt : (latest?.prompt ?? "");
      const existingNormalModel = preEdit !== null ? preEdit.model : (latest?.model ?? null);
      const existingNormalThinking = preEdit !== null ? preEdit.thinking : (latest?.thinking ?? null);
      const existingNormalOrigin = preEdit !== null ? preEdit.sourcePending : (latest?.sourcePending ?? null);
      const existingPreserved = preEdit !== null ? preEdit.preservedEdits : (latest?.preservedEdits ?? preservedEdits);
      const origin: PendingMessageOrigin | null =
        originOverride !== undefined
          ? originOverride
          : editingPending && editingPending.id === itemId
            ? buildPendingOrigin(editingPending)
            : null;

      setEditingPending(null);
      setConfirmingSendMode(null);
      setSendError(null);

      if (!trimmed) {
        setActivePreservedEditId(null);
        setConvertedEditNotice(null);
        setSourcePending(existingNormalOrigin);
        setFollowUpPrompt(existingNormalPrompt);
        setFollowUpResetRev((n) => n + 1);
        setComposerOpen(Boolean(existingNormalPrompt.trim()));
        if (preEdit !== null) {
          const restored = buildChatDraft({
            prompt: existingNormalPrompt,
            model: existingNormalModel,
            thinking: existingNormalThinking,
            sourcePending: existingNormalOrigin,
            preservedEdits: existingPreserved,
            activePreservedEditId: null,
          });
          persistChatDraftNow(sessionUri, isChatDraftNonEmpty(restored) ? restored : null);
        }
        toast.show(
          statusAtConversion === "still_queued" ? "已退出编辑；原排队消息内容未改动。" : "原排队消息已被对话消费。",
          { variant: "info" },
        );
        return;
      }

      const validThinking =
        selectedModelObj && followUpThinking && selectedModelObj.thinkingLevels.includes(followUpThinking)
          ? followUpThinking
          : null;

      // Case 1: No competing ordinary follow-up draft exists — convert directly
      // into the chat's normal follow-up draft without disrupting IME typing.
      // Notice stays truthful ("正在保存到本地…") until the async disk save settles.
      const handleConversionSaveSettled = (res: DraftSaveRpcOutcome<ChatDraft>) => {
        if (!mountedRef.current || currentSessionUriRef.current !== sessionUri) return;
        setConvertedEditNotice((prev) => {
          if (!prev || prev.pendingId !== itemId) return prev;
          if (res.saved) {
            return {
              ...prev,
              message: prev.message.replace("正在保存到本地", "已保存到本地"),
            };
          }
          return {
            ...prev,
            message: prev.message.replace(
              "正在保存到本地",
              "暂存在内存中（本地保存失败，请查看下方警告）",
            ),
          };
        });
      };

      if (!existingNormalPrompt.trim() || existingNormalPrompt.trim() === trimmed) {
        const notice =
          customNotice ||
          (statusAtConversion === "still_queued"
            ? "原排队消息仍在队列中，不会被修改，仍将按原内容执行（新追问发送成功后将自动移除原排队项，避免重复）。已将你的修改转为追问草稿，正在保存到本地（未自动发送），可继续编辑后手动确认发送。"
            : "原排队消息已被对话消费；已将你的修改转为追问草稿，正在保存到本地（未自动发送），可继续编辑后手动确认发送。");
        setActivePreservedEditId(null);
        setSourcePending(origin);
        setComposerOpen(true);
        setFollowUpPrompt(unsentPrompt);
        setDraftRestoredNotice(false);
        setConvertedEditNotice({
          kind: statusAtConversion,
          pendingId: itemId,
          pendingKind: itemKind,
          message: notice,
        });
        persistChatDraftNow(
          sessionUri,
          buildChatDraft({
            prompt: unsentPrompt,
            model: followUpModel,
            thinking: validThinking,
            sourcePending: origin,
            activePreservedEditId: null,
            preservedEdits: existingPreserved,
          }),
          undefined,
          handleConversionSaveSettled,
        );
        toast.show(notice, { variant: "info" });
        return;
      }

      // Case 2: An ordinary follow-up draft ALREADY exists!
      // Preserve BOTH distinctly: keep `draft.prompt` untouched as the ordinary
      // draft, and store the edited text under `draft.preservedEdits` (no truncation!)
      // while keeping the composer open on the recovered edit (zero IME disruption).
      const notice =
        customNotice ||
        (statusAtConversion === "still_queued"
          ? "原排队消息仍在队列中，不会被修改，仍将按原内容执行（新追问发送成功后将自动移除原排队项，避免重复）。已将你的修改转为独立追问草稿（未覆盖原有追问草稿），正在保存到本地（均未自动发送）。"
          : "原排队消息已被对话消费；已将你的修改转为独立追问草稿（未覆盖原有追问草稿），正在保存到本地（均未自动发送）。");
      const entry: PreservedQueueEdit = {
        id: itemId,
        kind: itemKind,
        text: unsentPrompt,
        model: followUpModel,
        thinking: validThinking,
        ...(origin?.originalTextHash ? { originalTextHash: origin.originalTextHash } : {}),
        ...(origin?.originalTextPreview ? { originalTextPreview: origin.originalTextPreview } : {}),
        savedAt: new Date().toISOString(),
        reason: notice,
      };
      const nextPreserved = [
        entry,
        ...existingPreserved.filter((p) => p.id !== itemId),
      ];

      setPreservedEdits(nextPreserved);
      setActivePreservedEditId(itemId);
      setComposerOpen(true);
      setFollowUpPrompt(unsentPrompt);
      setDraftRestoredNotice(false);
      setConvertedEditNotice({
        kind: statusAtConversion,
        pendingId: itemId,
        pendingKind: itemKind,
        message: notice,
      });
      persistChatDraftNow(
        sessionUri,
        buildChatDraft({
          prompt: existingNormalPrompt,
          model: existingNormalModel,
          thinking: existingNormalThinking,
          sourcePending: existingNormalOrigin,
          activePreservedEditId: itemId,
          preservedEdits: nextPreserved,
        }),
        undefined,
        handleConversionSaveSettled,
      );
      toast.show(notice, { variant: "info" });
    },
    [
      sessionUri,
      chatDraftQuery.data,
      editingPending,
      preservedEdits,
      selectedModelObj,
      followUpModel,
      followUpThinking,
      buildChatDraft,
      persistChatDraftNow,
      toast,
    ],
  );

  // Convert unsent editing text into a follow-up draft immediately whenever the pending message disappears
  useEffect(() => {
    if (!editingPending || !detail?.pendingMessages || editingPendingStillExists) return;
    if (userRemovingIdRef.current === editingPending.id) {
      userRemovingIdRef.current = null;
      const modified = Boolean(
        followUpPrompt.trim() && followUpPrompt.trim() !== editingPending.text.trim(),
      );
      if (modified) {
        convertPendingEditToDraft(
          editingPending.id,
          editingPending.kind,
          followUpPrompt,
          "consumed",
          "原排队消息已移除，已将你修改中的文本保留为追问草稿（未自动发送）。",
          null,
        );
      } else {
        const preEdit = preEditNormalDraftRef.current;
        preEditNormalDraftRef.current = null;
        setEditingPending(null);
        setActivePreservedEditId(null);
        setConvertedEditNotice(null);
        const mem = getMemoryChatDraft(sessionUri);
        const restoredPrompt = preEdit !== null ? preEdit.prompt : (mem?.prompt ?? "");
        const restoredModel = preEdit !== null ? preEdit.model : (mem?.model ?? null);
        const restoredThinking = preEdit !== null ? preEdit.thinking : (mem?.thinking ?? null);
        const restoredOrigin = preEdit !== null ? preEdit.sourcePending : (mem?.sourcePending ?? null);
        setSourcePending(restoredOrigin);
        setFollowUpPrompt(restoredPrompt);
        setFollowUpModel(restoredModel);
        setFollowUpThinking(restoredThinking);
        userTouchedThinkingRef.current = Boolean(restoredThinking);
        setFollowUpResetRev((n) => n + 1);
        setComposerOpen(Boolean(restoredPrompt.trim()));
      }
      return;
    }
    convertPendingEditToDraft(
      editingPending.id,
      editingPending.kind,
      followUpPrompt,
      "consumed",
      undefined,
      buildPendingOrigin(editingPending),
    );
  }, [
    editingPending,
    editingPendingStillExists,
    detail?.pendingMessages,
    followUpPrompt,
    sessionUri,
    convertPendingEditToDraft,
  ]);

  // Late transition: if the user converted a still-queued edit into a follow-up
  // draft and the original queued item subsequently leaves the queue, update the
  // notice truthfully without discarding or auto-sending the draft.
  useEffect(() => {
    if (!convertedEditNotice || convertedEditNotice.kind !== "still_queued" || !detail?.pendingMessages) {
      return;
    }
    const stillPresent = detail.pendingMessages.some((pm) => pm.id === convertedEditNotice.pendingId);
    if (!stillPresent) {
      setConvertedEditNotice((prev) =>
        prev && prev.kind === "still_queued"
          ? {
              ...prev,
              kind: "consumed",
              message:
                "原排队消息现已从队列移除（可能已按原内容执行）；你的编辑内容仍作为追问草稿完整保留（未自动发送），可继续修改后手动确认发送。",
            }
          : prev,
      );
    }
  }, [convertedEditNotice, detail?.pendingMessages]);

  // Dismiss stale pending-remove confirmation if the host already consumed that item.
  useEffect(() => {
    if (!confirmingRemovePending || !detail?.pendingMessages) return;
    if (!detail.pendingMessages.some((pm) => pm.id === confirmingRemovePending.id)) {
      setConfirmingRemovePending(null);
    }
  }, [confirmingRemovePending, detail?.pendingMessages]);

  // Flush snapshots deferred while dragging text selection once selection completes.
  useEffect(() => {
    if (isFollowUpSelecting || isInnerInputSelecting || userDraggingRef.current) return;
    const deferred = deferredSnapshotRef.current;
    if (deferred) {
      deferredSnapshotRef.current = null;
      setSwitchingChat(false);
      setStreamState(deferred);
    }
  }, [isFollowUpSelecting, isInnerInputSelecting]);

  const handleRestoreRemovedPending = useCallback(
    (rec: RemovedPendingRecord) => {
      flushPendingChatDraft();
      userTouchedFollowUpRef.current = true;
      const latest = getMemoryChatDraft(sessionUri);
      const preEdit = preEditNormalDraftRef.current;

      // Lossless protection across ALL active modes (normal draft, preserved edit,
      // and pending-item edit mode where the ordinary draft was stashed in
      // `preEditNormalDraftRef`): archive every distinct displaced unsent draft
      // into `conflictSnapshots` without silent truncation.
      const existingSnapshots = [...(latest?.conflictSnapshots ?? conflictSnapshots)];
      const existingIds = existingSnapshots.map((s) => s.id);
      const addedSnapshots: PreservedChatDraftSnapshot[] = [];
      const seenPrompts = new Set<string>([rec.text.trim()]);

      const ordinaryDraft = editingPending
        ? preEdit !== null
          ? {
              prompt: preEdit.prompt,
              model: preEdit.model,
              thinking: preEdit.thinking,
              sourcePending: preEdit.sourcePending,
            }
          : {
              prompt: latest?.prompt ?? "",
              model: latest?.model ?? null,
              thinking: latest?.thinking ?? null,
              sourcePending: latest?.sourcePending ?? null,
            }
        : activePreservedEditId
          ? {
              prompt: latest?.prompt ?? "",
              model: latest?.model ?? null,
              thinking: latest?.thinking ?? null,
              sourcePending: latest?.sourcePending ?? null,
            }
          : {
              prompt: followUpPrompt,
              model: followUpModel,
              thinking: followUpThinking,
              sourcePending,
            };

      if (ordinaryDraft.prompt.trim() && !seenPrompts.has(ordinaryDraft.prompt.trim())) {
        seenPrompts.add(ordinaryDraft.prompt.trim());
        const id = nextUniqueSnapshotId("remprev", existingIds);
        existingIds.push(id);
        addedSnapshots.push(
          createChatDraftSnapshot(
            {
              prompt: ordinaryDraft.prompt,
              model: ordinaryDraft.model,
              thinking: ordinaryDraft.thinking,
              sourcePending: ordinaryDraft.sourcePending,
            },
            {
              id,
              reason: "恢复已移除排队消息前自动保留的原追问草稿",
            },
          ),
        );
      }

      if (
        editingPending &&
        followUpPrompt.trim() &&
        followUpPrompt.trim() !== editingPending.text.trim() &&
        !seenPrompts.has(followUpPrompt.trim())
      ) {
        seenPrompts.add(followUpPrompt.trim());
        const id = nextUniqueSnapshotId("remedit", existingIds);
        existingIds.push(id);
        addedSnapshots.push(
          createChatDraftSnapshot(
            {
              prompt: followUpPrompt,
              model: followUpModel,
              thinking: followUpThinking,
              sourcePending: buildPendingOrigin(editingPending),
            },
            {
              id,
              reason: "恢复已移除排队消息前自动保留的排队编辑草稿",
            },
          ),
        );
      }

      const nextSnapshots =
        addedSnapshots.length > 0 ? [...addedSnapshots, ...existingSnapshots] : existingSnapshots;
      if (addedSnapshots.length > 0) {
        setConflictSnapshots(nextSnapshots);
      }

      const safeModel =
        rec.model && !isPolicyBlockedModelId(rec.model, blockedModels) ? rec.model : followUpModel;
      const safeThinking =
        rec.model && !isPolicyBlockedModelId(rec.model, blockedModels) ? (rec.thinking ?? null) : followUpThinking;

      preEditNormalDraftRef.current = null;
      setEditingPending(null);
      setActivePreservedEditId(null);
      setConvertedEditNotice(null);
      setDuplicateExecutionWarning(null);
      setConfirmingSendMode(null);
      setSendError(null);
      // Already removed from host queue: clear sourcePending so manual re-submit
      // does not attempt to auto-remove the already-removed item.
      setSourcePending(null);
      setFollowUpPrompt(rec.text);
      setFollowUpModel(safeModel);
      setFollowUpThinking(safeThinking);
      userTouchedThinkingRef.current = Boolean(safeThinking);
      setFollowUpResetRev((n) => n + 1);
      setComposerOpen(true);
      setDraftRestoredNotice(false);
      setSendRequestId(createClientRequestId("send"));

      const nextRemoved = dismissRemovedPendingRecord(sessionUri, rec.id, rec.removedAtMs);
      setRemovedPendingRecords(nextRemoved);

      persistChatDraftNow(
        sessionUri,
        buildChatDraft({
          prompt: rec.text,
          model: safeModel,
          thinking: safeThinking,
          sourcePending: null,
          activePreservedEditId: null,
          conflictSnapshots: nextSnapshots,
        }),
      );
      toast.show("已将原排队消息放回追问草稿（未自动发送），可编辑后手动提交。", {
        variant: "success",
      });
    },
    [
      sessionUri,
      editingPending,
      activePreservedEditId,
      followUpPrompt,
      followUpModel,
      followUpThinking,
      sourcePending,
      conflictSnapshots,
      flushPendingChatDraft,
      buildChatDraft,
      persistChatDraftNow,
      toast,
    ],
  );

  const handleDismissRemovedPending = useCallback(
    (rec: RemovedPendingRecord) => {
      const next = dismissRemovedPendingRecord(sessionUri, rec.id, rec.removedAtMs);
      setRemovedPendingRecords(next);
    },
    [sessionUri],
  );

  const handleInputDraftChange = useCallback(
    (reqId: string, qDrafts: Record<string, QuestionDraftState> | null) => {
      userTouchedFollowUpRef.current = true;
      setInputDrafts((prev) => {
        const next = { ...prev };
        if (!qDrafts || Object.keys(qDrafts).length === 0) {
          delete next[reqId];
        } else {
          next[reqId] = qDrafts;
        }
        scheduleChatDraftSave(sessionUri, buildChatDraft({ inputDrafts: next }));
        return next;
      });
    },
    [sessionUri, buildChatDraft, scheduleChatDraftSave],
  );

  const stopMutation = useMutation({
    mutationFn: () =>
      stopChat({
        sessionUri,
        chatUri: streamState.detail?.chatUri ?? selectedChatUri,
      }),
    onSuccess: (res) => {
      setConfirmingStop(false);
      toast.show(res.message, { variant: "success" });
      onListRefreshNeeded?.();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
    onSettled: () => {
      stopLockRef.current = false;
    },
  });

  const sendMutation = useMutation({
    mutationFn: (payload: {
      targetSessionUri: string;
      targetChatUri: string | null;
      prompt: string;
      model?: string;
      thinking?: string | null;
      mode: "send" | "steer" | "queue";
      requestId: string;
      consumedPreservedEditId?: string | null;
      sourcePendingOrigin?: PendingMessageOrigin | null;
    }) =>
      sendFollowUp({
        requestId: payload.requestId,
        sessionUri: payload.targetSessionUri,
        chatUri: payload.targetChatUri,
        prompt: payload.prompt,
        model: payload.model,
        thinking: payload.thinking,
        mode: payload.mode,
      }),
    onSuccess: (res, variables) => {
      if (variables.targetSessionUri === currentSessionUriRef.current) {
        const latest = getMemoryChatDraft(variables.targetSessionUri);
        setConfirmingSendMode(null);
        setDraftRestoredNotice(false);
        setConvertedEditNotice(null);
        setDuplicateExecutionWarning(null);
        setModelPickerOpen(false);
        setSendError(null);
        setSendRequestId(createClientRequestId("send"));
        nearBottomRef.current = true;
        setIsNearBottom(true);
        pendingScrollModeRef.current = "follow";
        setHasUnreadOutput(false);

        if (variables.consumedPreservedEditId) {
          // User explicitly sent a recovered queue edit: remove ONLY that entry
          // and keep any untouched ordinary follow-up draft & conflictSnapshots intact!
          const nextPreserved = (latest?.preservedEdits ?? preservedEdits).filter(
            (p) => p.id !== variables.consumedPreservedEditId,
          );
          const keepSnapshots = latest?.conflictSnapshots ?? conflictSnapshots;
          const untouchedNormalPrompt = latest?.prompt ?? "";
          setPreservedEdits(nextPreserved);
          setActivePreservedEditId(null);
          setFollowUpPrompt(untouchedNormalPrompt);
          setFollowUpModel(latest?.model ?? null);
          setFollowUpThinking(latest?.thinking ?? null);
          setFollowUpResetRev((n) => n + 1);
          setComposerOpen(false);
          const remainingDraft = buildChatDraft({
            prompt: untouchedNormalPrompt,
            model: latest?.model ?? null,
            thinking: latest?.thinking ?? null,
            sourcePending: latest?.sourcePending ?? null,
            activePreservedEditId: null,
            preservedEdits: nextPreserved,
            conflictSnapshots: keepSnapshots,
          });
          persistChatDraftNow(
            variables.targetSessionUri,
            isChatDraftNonEmpty(remainingDraft) ? remainingDraft : null,
          );
        } else {
          const keepPreserved = latest?.preservedEdits ?? preservedEdits;
          const keepSnapshots = latest?.conflictSnapshots ?? conflictSnapshots;
          setComposerOpen(false);
          setFollowUpPrompt("");
          setSourcePending(null);
          setActivePreservedEditId(null);
          setFollowUpResetRev((n) => n + 1);
          const remainingDraft = buildChatDraft({
            prompt: "",
            model: followUpModel,
            thinking: followUpThinking,
            sourcePending: null,
            activePreservedEditId: null,
            inputDrafts,
            preservedEdits: keepPreserved,
            conflictSnapshots: keepSnapshots,
          });
          persistChatDraftNow(
            variables.targetSessionUri,
            isChatDraftNonEmpty(remainingDraft) ? remainingDraft : null,
          );
        }
      }
      const label = res.deduplicated
        ? "已提交（去重保护）"
        : res.mode === "steering"
          ? `已插入当前轮（${res.model}）`
          : res.mode === "queued"
            ? `已加入发送队列（${res.model}）`
            : `已发送到 ${res.model}`;
      toast.show(label, { variant: "success" });

      // Post-send safe dedup for drafts edited from a queued message:
      // Remove the original queued item ONLY if it still exists AND matches the edit-origin hash.
      // Never delete any other queued item if the original was already consumed by the host.
      const origin = variables.sourcePendingOrigin;
      if (origin && origin.id && origin.originalTextHash) {
        const livePending = latestPendingMessagesRef.current;
        const liveMatch = livePending.find((pm) => pm.id === origin.id && pm.kind === origin.kind);
        if (!liveMatch) {
          const warnMsg = "原排队项已被执行，请注意重复。";
          if (mountedRef.current && variables.targetSessionUri === currentSessionUriRef.current) {
            setDuplicateExecutionWarning(warnMsg);
          }
          toast.show(warnMsg, { variant: "warning" });
        } else if (hashPendingMessageText(liveMatch.text) !== origin.originalTextHash) {
          const warnMsg = "原排队项内容已变化，未自动移除，请检查队列。";
          if (mountedRef.current && variables.targetSessionUri === currentSessionUriRef.current) {
            setDuplicateExecutionWarning(warnMsg);
          }
          toast.show(warnMsg, { variant: "warning" });
        } else {
          const removedSnapshot: PendingMessage = {
            id: liveMatch.id,
            kind: liveMatch.kind,
            text: liveMatch.text,
            model: liveMatch.model ?? null,
            thinking: liveMatch.thinking ?? null,
          };
          void removePendingRpcRef
            .current({
              requestId: createClientRequestId("autormq"),
              sessionUri: variables.targetSessionUri,
              chatUri: variables.targetChatUri,
              id: origin.id,
              kind: origin.kind,
              expectedTextHash: origin.originalTextHash,
            })
            .then((rmRes) => {
              if (rmRes.status === "already_consumed") {
                const warnMsg = "原排队项已被执行，请注意重复。";
                if (mountedRef.current && variables.targetSessionUri === currentSessionUriRef.current) {
                  setDuplicateExecutionWarning(warnMsg);
                }
                toast.show(warnMsg, { variant: "warning" });
              } else if (rmRes.status === "content_mismatch") {
                const warnMsg = "原排队项内容已变化，未自动移除，请检查队列。";
                if (mountedRef.current && variables.targetSessionUri === currentSessionUriRef.current) {
                  setDuplicateExecutionWarning(warnMsg);
                }
                toast.show(warnMsg, { variant: "warning" });
              } else if (rmRes.removed !== false) {
                const nextRemoved = recordRemovedPending(variables.targetSessionUri, {
                  id: removedSnapshot.id,
                  kind: removedSnapshot.kind,
                  text: removedSnapshot.text,
                  model: removedSnapshot.model ?? null,
                  thinking: removedSnapshot.thinking ?? null,
                  removedAtMs: Date.now(),
                  source: "auto_after_edit",
                });
                if (mountedRef.current && variables.targetSessionUri === currentSessionUriRef.current) {
                  setRemovedPendingRecords(nextRemoved);
                }
                toast.show("已自动移除原排队项，避免重复执行（可点提示条找回原排队消息）。", {
                  variant: "info",
                });
              }
            })
            .catch(() => {
              const warnMsg = "新消息已发送，但自动移除原排队项失败，请检查队列避免重复。";
              if (mountedRef.current && variables.targetSessionUri === currentSessionUriRef.current) {
                setDuplicateExecutionWarning(warnMsg);
              }
              toast.show(warnMsg, { variant: "warning" });
            });
        }
      }

      onListRefreshNeeded?.();
    },
    onError: (err, variables) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (variables.targetSessionUri === currentSessionUriRef.current) {
        setSendError(msg);
      }
      toast.error(msg);
    },
    onSettled: () => {
      sendLockRef.current = false;
    },
  });

  const removePendingMutation = useMutation({
    mutationFn: (payload: {
      item: PendingMessage;
      targetSessionUri: string;
      targetChatUri: string | null;
      requestId: string;
    }) => {
      userRemovingIdRef.current = payload.item.id;
      return removePendingRpc({
        requestId: payload.requestId,
        sessionUri: payload.targetSessionUri,
        chatUri: payload.targetChatUri,
        id: payload.item.id,
        kind: payload.item.kind,
        expectedTextHash: hashPendingMessageText(payload.item.text),
      });
    },
    onSuccess: (res, variables) => {
      if (userRemovingIdRef.current === res.id) {
        userRemovingIdRef.current = null;
      }
      const isSameSession =
        mountedRef.current && variables.targetSessionUri === currentSessionUriRef.current;

      if (res.status === "already_consumed") {
        const warnMsg = "该排队消息已被宿主开始执行，未能移除，请注意避免重复发送。";
        if (isSameSession) {
          setConfirmingRemovePending((prev) => (prev?.id === res.id ? null : prev));
          setDuplicateExecutionWarning(warnMsg);
        }
        toast.show(warnMsg, { variant: "warning" });
        return;
      }

      if (res.status === "content_mismatch") {
        const warnMsg = "该排队消息内容已变化，未执行移除，请核对最新队列。";
        if (isSameSession) {
          setConfirmingRemovePending((prev) => (prev?.id === res.id ? null : prev));
          setDuplicateExecutionWarning(warnMsg);
        }
        toast.show(warnMsg, { variant: "warning" });
        return;
      }

      if (res.removed === false) {
        if (isSameSession) {
          setConfirmingRemovePending((prev) => (prev?.id === res.id ? null : prev));
        }
        toast.show(res.message || "未能移除该排队消息，请检查最新队列。", { variant: "warning" });
        return;
      }

      // Genuinely removed: keep the removed message text recoverable for at least
      // 10 minutes under the originating session URI (never cross-writing into a
      // newly switched session).
      const nextRemoved = variables.item.text.trim()
        ? recordRemovedPending(variables.targetSessionUri, {
            id: variables.item.id,
            kind: variables.item.kind,
            text: variables.item.text,
            model: variables.item.model ?? null,
            thinking: variables.item.thinking ?? null,
            removedAtMs: Date.now(),
            source: "manual",
          })
        : null;

      if (!isSameSession) {
        toast.show(res.message, { variant: "success" });
        return;
      }

      setConfirmingRemovePending((prev) => (prev?.id === res.id ? null : prev));
      if (nextRemoved) {
        setRemovedPendingRecords(nextRemoved);
      }

      // User manually removed this queued item: clear origin linkage so submitting
      // a converted draft later does not falsely warn that the host already ran it.
      if (sourcePending?.id === res.id) {
        setSourcePending(null);
        const curDraft = getMemoryChatDraft(variables.targetSessionUri);
        if (curDraft) {
          persistChatDraftNow(
            variables.targetSessionUri,
            buildChatDraft({ sourcePending: null }),
          );
        }
      }
      if (preservedEdits.some((p) => p.id === res.id && p.originalTextHash)) {
        const cleaned = preservedEdits.map((p) =>
          p.id === res.id ? { ...p, originalTextHash: undefined, originalTextPreview: undefined } : p,
        );
        setPreservedEdits(cleaned);
        persistChatDraftNow(variables.targetSessionUri, buildChatDraft({ preservedEdits: cleaned }));
      }
      if (editingPending?.id === res.id) {
        const modified = Boolean(
          followUpPrompt.trim() && followUpPrompt.trim() !== editingPending.text.trim(),
        );
        if (modified) {
          convertPendingEditToDraft(
            editingPending.id,
            editingPending.kind,
            followUpPrompt,
            "consumed",
            "原排队消息已移除，已将你修改中的文本保留为追问草稿（未自动发送）。",
            null,
          );
        } else {
          const preEdit = preEditNormalDraftRef.current;
          preEditNormalDraftRef.current = null;
          setEditingPending(null);
          setConvertedEditNotice(null);
          const mem = getMemoryChatDraft(variables.targetSessionUri);
          const restoredPrompt = preEdit !== null ? preEdit.prompt : (mem?.prompt ?? "");
          const restoredModel = preEdit !== null ? preEdit.model : (mem?.model ?? null);
          const restoredThinking = preEdit !== null ? preEdit.thinking : (mem?.thinking ?? null);
          const restoredOrigin = preEdit !== null ? preEdit.sourcePending : (mem?.sourcePending ?? null);
          setSourcePending(restoredOrigin);
          setFollowUpPrompt(restoredPrompt);
          setFollowUpModel(restoredModel);
          setFollowUpThinking(restoredThinking);
          userTouchedThinkingRef.current = Boolean(restoredThinking);
          setFollowUpResetRev((n) => n + 1);
          setComposerOpen(Boolean(restoredPrompt.trim()));
        }
      }
      toast.show(res.message, { variant: "success" });
    },
    onError: (err, variables) => {
      if (userRemovingIdRef.current === variables.item.id) {
        userRemovingIdRef.current = null;
      }
      toast.error(err instanceof Error ? err.message : String(err));
    },
    onSettled: (_data, _err, variables) => {
      if (removeLockRef.current === variables.requestId) {
        removeLockRef.current = null;
      }
    },
  });

  // Wide split-screen keeps ChatDetail mounted across session switches: reset
  // observer state (`isPending` -> false) so an in-flight removal on the old
  // session does not gray out remove buttons on the newly selected session
  // (the old mutation still runs to completion and stores its record under
  // `variables.targetSessionUri`).
  const removePendingResetRef = useRef(removePendingMutation.reset);
  removePendingResetRef.current = removePendingMutation.reset;
  const prevRemoveResetSessionRef = useRef(sessionUri);
  useEffect(() => {
    if (prevRemoveResetSessionRef.current === sessionUri) return;
    prevRemoveResetSessionRef.current = sessionUri;
    removePendingResetRef.current();
  }, [sessionUri]);

  const handleConfirmRemovePending = () => {
    if (!confirmingRemovePending) return;
    if (removeLockRef.current !== null || removePendingMutation.isPending) return;
    removeLockRef.current = removeRequestId;
    removePendingMutation.mutate({
      item: confirmingRemovePending,
      targetSessionUri: sessionUri,
      targetChatUri: streamState.detail?.chatUri ?? selectedChatUri,
      requestId: removeRequestId,
    });
  };

  const releaseClientMutation = useMutation({
    mutationFn: (clientId: string) =>
      releaseClientRpc({
        sessionUri,
        clientId,
      }),
    onSuccess: (res) => {
      toast.show(res.message, { variant: "success" });
      setNonce((n) => n + 1);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const handleCopy = useCallback(
    async (text: string, label: string) => {
      try {
        await copyText(text);
        toast.show(`已复制${label}`, { variant: "success" });
      } catch {
        toast.error("复制失败，请长按文本手动复制。");
      }
    },
    [toast],
  );

  // Automatically dismiss stale stop confirmation when running state finishes.
  // Keep send confirmation open if running state flips so the UI updates its
  // mode labels truthfully (never mislabeling a running chat as idle).
  useEffect(() => {
    if (!isTurnRunning && confirmingStop) {
      setConfirmingStop(false);
    }
  }, [isTurnRunning, confirmingStop]);

  // Shared rAF-batched scroll-to-end: during rapid streaming, multiple scroll
  // requests arrive from both the useEffect detail watcher *and* the
  // onContentSizeChange handler.  Without batching they race with iOS layout
  // and cause visible jitter/displacement.  Firing only the last request per
  // animation frame eliminates the race.
  const scheduleRafScrollToEnd = useCallback(() => {
    if (textSelectingRef.current) return;
    const rafAvailable = typeof requestAnimationFrame === "function";
    if (!rafAvailable) {
      lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
      scrollRef.current?.scrollToEnd({ animated: false });
      return;
    }
    if (rAFScrollHandleRef.current) {
      cancelAnimationFrame(rAFScrollHandleRef.current);
    }
    rAFScrollHandleRef.current = requestAnimationFrame(() => {
      rAFScrollHandleRef.current = null;
      if (textSelectingRef.current) return;
      // Re-read: during streaming the content height may have grown since the
      // rAF was scheduled.
      lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
      scrollRef.current?.scrollToEnd({ animated: false });
    });
  }, []);

  // Decide initial bottom scroll vs non-jittering streaming follow vs unread badge
  useEffect(() => {
    if (!detail) return;
    const sig = computeDetailOutputSignature(detail);
    if (pendingInitialScrollRef.current) {
      pendingInitialScrollRef.current = false;
      lastOutputSigRef.current = sig;
      nearBottomRef.current = true;
      setIsNearBottom(true);
      setHasUnreadOutput(false);
      if (
        lastMeasuredHeightRef.current > 0 &&
        lastMeasuredHeightRef.current !== lastScrolledHeightRef.current
      ) {
        pendingScrollModeRef.current = "none";
        scheduleRafScrollToEnd();
      } else {
        pendingScrollModeRef.current = "initial";
      }
      return;
    }
    if (suppressAutoFollowRef.current) {
      suppressAutoFollowRef.current = false;
      lastOutputSigRef.current = sig;
      return;
    }
    if (sig !== lastOutputSigRef.current) {
      lastOutputSigRef.current = sig;
      if (nearBottomRef.current && !userDraggingRef.current && !textSelectingRef.current) {
        if (
          lastMeasuredHeightRef.current > 0 &&
          lastMeasuredHeightRef.current > lastScrolledHeightRef.current
        ) {
          pendingScrollModeRef.current = "none";
          scheduleRafScrollToEnd();
        } else {
          pendingScrollModeRef.current = "follow";
        }
      } else {
        setHasUnreadOutput(true);
      }
    }
  }, [detail, scheduleRafScrollToEnd]);

  const [scrollCollapsed, setScrollCollapsed] = useState(false);
  const [headerManualExpand, setHeaderManualExpand] = useState(false);
  const headerCollapsed = !headerManualExpand && (scrollCollapsed || isKeyboardActive);
  const scrollCollapsedRef = useRef(false);
  scrollCollapsedRef.current = scrollCollapsed;
  const lastScrollYRef = useRef(0);
  const scrollAnchorYRef = useRef(0);
  const scrollDirectionRef = useRef<"up" | "down" | null>(null);
  const headerToggleCooldownUntilRef = useRef(0);
  const prevKeyboardActiveRef = useRef(isKeyboardActive);

  const triggerHeaderLayoutAnimation = useCallback(() => {
    // Suppress global LayoutAnimation while dragging text selection handles so
    // iOS UIKit does not animate the UITextView frame mid-gesture.
    if (textSelectingRef.current) return;
    try {
      if (typeof LayoutAnimation?.configureNext === "function") {
        LayoutAnimation.configureNext({
          duration: 160,
          create: {
            type: LayoutAnimation.Types?.easeInEaseOut ?? "easeInEaseOut",
            property: LayoutAnimation.Properties?.opacity ?? "opacity",
          },
          update: {
            type: LayoutAnimation.Types?.easeInEaseOut ?? "easeInEaseOut",
          },
          delete: {
            type: LayoutAnimation.Types?.easeInEaseOut ?? "easeInEaseOut",
            property: LayoutAnimation.Properties?.opacity ?? "opacity",
          },
        });
      }
    } catch {
      // Ignore if host environment does not support LayoutAnimation
    }
  }, []);

  // Collapse header by default whenever the keyboard opens or composer focuses
  useEffect(() => {
    const wasActive = prevKeyboardActiveRef.current;
    prevKeyboardActiveRef.current = isKeyboardActive;
    if (!wasActive && isKeyboardActive) {
      triggerHeaderLayoutAnimation();
      setHeaderManualExpand(false);
    }
  }, [isKeyboardActive, triggerHeaderLayoutAnimation]);

  const handleDismissKeyboard = useCallback(() => {
    flushPendingChatDraft();
    setInputFocused(false);
    Keyboard.dismiss();
  }, [flushPendingChatDraft]);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    const near = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    nearBottomRef.current = near;
    setIsNearBottom((prev) => (prev === near ? prev : near));
    if (near) {
      setHasUnreadOutput(false);
    }

    // Anchor-based cumulative scroll tracking so smooth 60fps 2–6px/frame user drags
    // reliably collapse the header on scroll-down and expand on scroll-up without
    // oscillating from iOS rubber-band bounce, layout clamping, or programmatic scrollToEnd.
    const y = Math.max(0, contentOffset.y);
    const maxScrollY = Math.max(0, contentSize.height - layoutMeasurement.height);
    if (maxScrollY > 0 && y > maxScrollY + 4) {
      return;
    }

    const nowMs = Date.now();
    if (nowMs < headerToggleCooldownUntilRef.current) {
      lastScrollYRef.current = y;
      scrollAnchorYRef.current = y;
      return;
    }

    const step = y - lastScrollYRef.current;
    lastScrollYRef.current = y;

    if (y <= 12) {
      if (scrollCollapsedRef.current) {
        scrollCollapsedRef.current = false;
        headerToggleCooldownUntilRef.current = nowMs + 250;
        triggerHeaderLayoutAnimation();
        setScrollCollapsed(false);
      }
      scrollAnchorYRef.current = y;
      scrollDirectionRef.current = null;
      return;
    }

    // Ignore non-user-driven scroll jumps (e.g. initial programmatic scrollToEnd)
    // so the header stays visible until the user actually scrolls or opens the keyboard.
    if (!userDraggingRef.current) {
      scrollAnchorYRef.current = y;
      return;
    }

    if (step > 0) {
      if (scrollDirectionRef.current !== "down") {
        scrollDirectionRef.current = "down";
        scrollAnchorYRef.current = Math.max(0, y - step);
      }
      if (!scrollCollapsedRef.current && y >= 40 && y - scrollAnchorYRef.current >= 28) {
        scrollCollapsedRef.current = true;
        headerToggleCooldownUntilRef.current = nowMs + 250;
        triggerHeaderLayoutAnimation();
        setScrollCollapsed(true);
        setHeaderManualExpand(false);
      }
    } else if (step < 0) {
      if (scrollDirectionRef.current !== "up") {
        scrollDirectionRef.current = "up";
        scrollAnchorYRef.current = y - step;
      }
      if (scrollCollapsedRef.current && scrollAnchorYRef.current - y >= 36) {
        scrollCollapsedRef.current = false;
        headerToggleCooldownUntilRef.current = nowMs + 250;
        triggerHeaderLayoutAnimation();
        setScrollCollapsed(false);
      }
    }
  }, [triggerHeaderLayoutAnimation]);

  const handleScrollBeginDrag = useCallback(() => {
    userDraggingRef.current = true;
    pendingScrollModeRef.current = "none";
    scrollDirectionRef.current = null;
    scrollAnchorYRef.current = lastScrollYRef.current;
  }, []);

  const handleScrollEndDrag = useCallback(() => {
    userDraggingRef.current = false;
    // Flush any snapshot deferred during the drag
    const deferred = deferredSnapshotRef.current;
    if (deferred) {
      deferredSnapshotRef.current = null;
      setSwitchingChat(false);
      setStreamState(deferred);
    }
  }, []);

  // rAF handle to batch rapid scroll-to-end calls during streaming, avoiding
  // iOS layout races that cause visible jitter / displacement.
  const rAFScrollHandleRef = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      if (height <= 0) return;
      const prevHeight = lastMeasuredHeightRef.current;
      lastMeasuredHeightRef.current = height;
      const mode = pendingScrollModeRef.current;
      if (mode === "initial") {
        if (textSelectingRef.current) return;
        pendingScrollModeRef.current = "none";
        lastScrolledHeightRef.current = height;
        scrollRef.current?.scrollToEnd({ animated: false });
      } else if (mode === "follow") {
        pendingScrollModeRef.current = "none";
        if (
          nearBottomRef.current &&
          !userDraggingRef.current &&
          !textSelectingRef.current &&
          height >= prevHeight
        ) {
          scheduleRafScrollToEnd();
        }
      }
    },
    [scheduleRafScrollToEnd],
  );

  const handleJumpToLatest = useCallback(() => {
    userDraggingRef.current = false;
    nearBottomRef.current = true;
    setIsNearBottom(true);
    pendingScrollModeRef.current = "none";
    if (lastMeasuredHeightRef.current > 0) {
      lastScrolledHeightRef.current = lastMeasuredHeightRef.current;
    }
    setHasUnreadOutput(false);
    scrollRef.current?.scrollToEnd({ animated: true });
  }, []);

  const handleLoadOlder = useCallback(() => {
    suppressAutoFollowRef.current = true;
    nearBottomRef.current = false;
    setIsNearBottom(false);
    pendingScrollModeRef.current = "none";
    setMaxTurns((n) => Math.min(50, n + 10));
  }, []);

  const toggleTools = useCallback((turnId: string) => {
    setExpandedTools((prev) => ({ ...prev, [turnId]: !prev[turnId] }));
  }, []);

  const togglePrompt = useCallback((turnId: string) => {
    setExpandedPrompts((prev) => ({ ...prev, [turnId]: !prev[turnId] }));
  }, []);

  const toggleReasoning = useCallback((turnId: string) => {
    setExpandedReasoning((prev) => ({ ...prev, [turnId]: !prev[turnId] }));
  }, []);

  const handleOpenStageChat = useCallback((chatUri: string) => {
    setStagesDrawerOpen(false);
    setSelectedChatUri(chatUri);
  }, []);

  const handleReturnMainChat = useCallback(() => {
    setStagesDrawerOpen(false);
    setSelectedChatUri(null);
  }, []);

  const handlePrefillRetry = useCallback(
    (retryPrompt: string) => {
      userTouchedFollowUpRef.current = true;
      setEditingPending(null);
      setFollowUpPrompt(retryPrompt);
      setFollowUpResetRev((n) => n + 1);
      setComposerOpen(true);
      setConfirmingSendMode(null);
      setSendError(null);
      setSendRequestId(createClientRequestId("send"));
      scheduleChatDraftSave(sessionUri, buildChatDraft({ prompt: retryPrompt }));
    },
    [sessionUri, buildChatDraft, scheduleChatDraftSave],
  );

  /**
   * Safe save-time pending-edit handler: checks the latest known pending state
   * so the user notice distinguishes still-queued (original unmodified) vs
   * already-consumed, and converts edited text into a follow-up draft.
   * NEVER dispatches `chat/pendingMessageSet` (`vsc.pending.edit`) and NEVER auto-sends.
   */
  const handleSavePendingEditAsDraft = () => {
    if (!editingPending) return;
    const trimmed = followUpPrompt.trim();
    if (!trimmed) return;
    const stillQueued = latestPendingIdsRef.current.has(editingPending.id);
    convertPendingEditToDraft(
      editingPending.id,
      editingPending.kind,
      followUpPrompt,
      stillQueued ? "still_queued" : "consumed",
      undefined,
      buildPendingOrigin(editingPending),
    );
  };

  // Retry ONLY transient storage/network errors with the unchanged observed server ACK.
  // NEVER used to silently overwrite a conflicting remote draft.
  const handleRetryDraftSave = useCallback(() => {
    const latest = getMemoryChatDraft(sessionUri);
    const nextDraft = latest
      ? buildChatDraft({
          prompt: latest.prompt,
          model: latest.model,
          thinking: latest.thinking,
          mode: latest.mode,
          sourcePending: latest.sourcePending ?? null,
          activePreservedEditId: latest.activePreservedEditId ?? null,
          inputDrafts: latest.inputDrafts,
          preservedEdits: latest.preservedEdits,
          conflictSnapshots: latest.conflictSnapshots,
        })
      : null;
    persistChatDraftNow(sessionUri, nextDraft);
  }, [sessionUri, buildChatDraft, persistChatDraftNow]);

  // Safe non-overwriting conflict resolution: keeps the local active draft 100% untouched
  // and stores the differing remote draft as a distinct, exact, restorable whole snapshot
  // in `conflictSnapshots` (preserving exact whitespace, model, thinking, mode, structured
  // `inputDrafts`, and exact `preservedEdits`), saved atomically with explicit server CAS.
  const handleKeepBothConflictingDrafts = useCallback(() => {
    const serverDraft = draftSaveWarning?.serverDraft;
    const serverRev =
      draftSaveWarning?.serverRevision !== undefined
        ? draftSaveWarning.serverRevision
        : (serverDraft?.revision ?? null);
    const serverTs =
      draftSaveWarning?.serverUpdatedAt !== undefined
        ? draftSaveWarning.serverUpdatedAt
        : (serverDraft?.updatedAt ?? null);
    const localMem = getMemoryChatDraft(sessionUri);
    const localPrompt = localMem?.prompt ?? (activePreservedEditId ? "" : followUpPrompt);
    const merged = mergeConflictingChatDraftsLosslessly(
      {
        prompt: localPrompt,
        model: localMem?.model ?? followUpModel,
        thinking: localMem?.thinking ?? followUpThinking,
        mode: localMem?.mode,
        sourcePending: localMem?.sourcePending ?? sourcePending,
        inputDrafts: localMem?.inputDrafts ?? inputDrafts,
        preservedEdits: localMem?.preservedEdits ?? preservedEdits,
        conflictSnapshots: localMem?.conflictSnapshots ?? conflictSnapshots,
      },
      serverDraft,
      serverRev,
    );
    setPreservedEdits(merged.preservedEdits);
    setInputDrafts(merged.inputDrafts);
    setConflictSnapshots(merged.conflictSnapshots);
    setConfirmingDraftOverwrite(false);
    const nextDraft = buildChatDraft({
      prompt: merged.prompt,
      model: merged.model,
      thinking: merged.thinking,
      mode: merged.mode,
      sourcePending: merged.sourcePending ?? null,
      inputDrafts: merged.inputDrafts,
      preservedEdits: merged.preservedEdits,
      conflictSnapshots: merged.conflictSnapshots,
    });
    persistChatDraftNow(
      sessionUri,
      nextDraft,
      serverRev !== null || serverTs !== null
        ? { revision: serverRev, updatedAt: serverTs }
        : undefined,
    );
  }, [
    sessionUri,
    draftSaveWarning,
    activePreservedEditId,
    followUpPrompt,
    sourcePending,
    preservedEdits,
    conflictSnapshots,
    followUpModel,
    followUpThinking,
    inputDrafts,
    buildChatDraft,
    persistChatDraftNow,
  ]);

  // Destructive overwrite ONLY after explicit two-step user confirmation.
  const handleConfirmedOverwriteServerDraft = useCallback(() => {
    const serverRev =
      draftSaveWarning?.serverRevision !== undefined
        ? draftSaveWarning.serverRevision
        : (draftSaveWarning?.serverDraft?.revision ?? null);
    const serverTs =
      draftSaveWarning?.serverUpdatedAt !== undefined
        ? draftSaveWarning.serverUpdatedAt
        : (draftSaveWarning?.serverDraft?.updatedAt ?? null);
    setConfirmingDraftOverwrite(false);
    const latest = getMemoryChatDraft(sessionUri);
    const nextDraft = latest
      ? buildChatDraft({
          prompt: latest.prompt,
          model: latest.model,
          thinking: latest.thinking,
          mode: latest.mode,
          sourcePending: latest.sourcePending ?? null,
          activePreservedEditId: latest.activePreservedEditId ?? null,
          inputDrafts: latest.inputDrafts,
          preservedEdits: latest.preservedEdits,
          conflictSnapshots: latest.conflictSnapshots,
        })
      : null;
    persistChatDraftNow(
      sessionUri,
      nextDraft,
      serverRev !== null || serverTs !== null
        ? { revision: serverRev, updatedAt: serverTs }
        : undefined,
    );
  }, [sessionUri, draftSaveWarning, buildChatDraft, persistChatDraftNow]);

  // Non-destructively restore a whole conflict snapshot into the active editor:
  // swaps any non-empty differing current active draft into `conflictSnapshots` first
  // so neither draft is lost, and NEVER auto-sends.
  const handleRestoreChatConflictSnapshot = useCallback(
    (snap: PreservedChatDraftSnapshot) => {
      flushPendingChatDraft();
      userTouchedFollowUpRef.current = true;
      const latest = getMemoryChatDraft(sessionUri);
      const curPrompt = latest?.prompt ?? (activePreservedEditId ? "" : followUpPrompt);
      const curModel = latest?.model ?? followUpModel;
      const curThinking = latest?.thinking ?? followUpThinking;
      const curMode = latest?.mode;
      const curOrigin = latest?.sourcePending ?? sourcePending;
      const curInputs = latest?.inputDrafts ?? inputDrafts;
      const curEdits = latest?.preservedEdits ?? preservedEdits;
      const remaining = (latest?.conflictSnapshots ?? conflictSnapshots).filter((s) => s.id !== snap.id);

      const curHasContent =
        curPrompt.length > 0 ||
        Object.keys(curInputs).length > 0 ||
        curEdits.some((e) => e.text.length > 0);
      if (curHasContent) {
        const swapId = nextUniqueSnapshotId(
          "chat-swap",
          [snap.id, ...remaining.map((s) => s.id)],
        );
        const swapSnap = createChatDraftSnapshot(
          {
            prompt: curPrompt,
            model: curModel,
            thinking: curThinking,
            mode: curMode,
            sourcePending: curOrigin,
            inputDrafts: curInputs,
            preservedEdits: curEdits,
          },
          {
            id: swapId,
            reason: "切出保留：切换快照前正在编辑的草稿完整快照（未自动发送）",
          },
        );
        remaining.unshift(swapSnap);
      }

      const restoredInputs = cloneInputDrafts(snap.inputDrafts) ?? {};
      const restoredEdits = snap.preservedEdits ? snap.preservedEdits.map((e) => ({ ...e })) : [];
      preEditNormalDraftRef.current = null;
      setEditingPending(null);
      setActivePreservedEditId(null);
      setSourcePending(snap.sourcePending ?? null);
      setConvertedEditNotice(null);
      setConfirmingSendMode(null);
      setSendError(null);
      setFollowUpPrompt(snap.prompt);
      setFollowUpModel(snap.model ?? null);
      setFollowUpThinking(snap.thinking ?? null);
      userTouchedThinkingRef.current = Boolean(snap.thinking);
      setInputDrafts(restoredInputs);
      setPreservedEdits(restoredEdits);
      setConflictSnapshots(remaining);
      setFollowUpResetRev((n) => n + 1);
      setComposerOpen(snap.prompt.length > 0);
      setDraftRestoredNotice(false);

      const nextDraft = buildChatDraft({
        prompt: snap.prompt,
        model: snap.model ?? null,
        thinking: snap.thinking ?? null,
        mode: snap.mode,
        sourcePending: snap.sourcePending ?? null,
        activePreservedEditId: null,
        inputDrafts: restoredInputs,
        preservedEdits: restoredEdits,
        conflictSnapshots: remaining,
      });
      persistChatDraftNow(
        sessionUri,
        isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
        undefined,
        undefined,
        [snap.id],
      );
      toast.show("已恢复该草稿快照到编辑器（未自动发送）", { variant: "info" });
    },
    [
      sessionUri,
      activePreservedEditId,
      followUpPrompt,
      followUpModel,
      followUpThinking,
      sourcePending,
      inputDrafts,
      preservedEdits,
      conflictSnapshots,
      flushPendingChatDraft,
      buildChatDraft,
      persistChatDraftNow,
      toast,
    ],
  );

  const handleDiscardChatConflictSnapshot = useCallback(
    (snapId: string) => {
      const latest = getMemoryChatDraft(sessionUri);
      const next = (latest?.conflictSnapshots ?? conflictSnapshots).filter((s) => s.id !== snapId);
      setConflictSnapshots(next);
      const nextDraft = buildChatDraft({
        prompt: latest?.prompt ?? (activePreservedEditId ? "" : followUpPrompt),
        conflictSnapshots: next,
      });
      persistChatDraftNow(
        sessionUri,
        isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
        undefined,
        undefined,
        [snapId],
      );
    },
    [sessionUri, conflictSnapshots, activePreservedEditId, followUpPrompt, buildChatDraft, persistChatDraftNow],
  );

  const handleDispatchSend = (mode: "send" | "steer" | "queue") => {
    const trimmed = followUpPrompt.trim();
    if (!trimmed) return;
    if (editingPending) {
      handleSavePendingEditAsDraft();
      return;
    }
    if (sendLockRef.current || sendMutation.isPending) return;
    sendLockRef.current = true;
    setSendError(null);

    const chosenModel =
      selectedModelObj?.id ||
      (effectiveFollowUpModelId && !isPolicyBlockedModelId(effectiveFollowUpModelId, blockedModels)
        ? effectiveFollowUpModelId
        : undefined);
    const chosenThinking: string | null | undefined = selectedModelObj
      ? followUpThinking && selectedModelObj.thinkingLevels.includes(followUpThinking)
        ? followUpThinking
        : null
      : null;

    let activeOrigin: PendingMessageOrigin | null = null;
    if (activePreservedEditId) {
      const matchedPe = preservedEdits.find((pe) => pe.id === activePreservedEditId);
      if (matchedPe?.originalTextHash) {
        activeOrigin = {
          id: matchedPe.id,
          kind: matchedPe.kind,
          originalTextHash: matchedPe.originalTextHash,
          ...(matchedPe.originalTextPreview ? { originalTextPreview: matchedPe.originalTextPreview } : {}),
        };
      }
    } else if (sourcePending) {
      activeOrigin = sourcePending;
    }

    sendMutation.mutate({
      targetSessionUri: sessionUri,
      targetChatUri: streamState.detail?.chatUri ?? selectedChatUri,
      prompt: trimmed,
      model: chosenModel,
      thinking: chosenThinking ?? null,
      mode,
      requestId: mode === "send" ? sendRequestId : createClientRequestId(mode),
      consumedPreservedEditId: activePreservedEditId,
      sourcePendingOrigin: activeOrigin,
    });
  };

  const styles = useMemo(() => {
    const pad = compact ? 12 : 18;
    return {
      container: {
        flex: 1,
        minHeight: 0,
        backgroundColor: theme.colors.surface0,
      },
      kav: {
        flex: 1,
        minHeight: 0,
      },
      header: {
        paddingHorizontal: pad,
        paddingTop: compact ? 10 : 14,
        paddingBottom: 10,
        gap: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      headerCollapsed: {
        paddingTop: compact ? 6 : 8,
        paddingBottom: 6,
        gap: 0,
      },
      headerTop: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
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
      titleWrap: {
        flex: 1,
        minWidth: 0,
        gap: 3,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: compact ? 16 : 18,
        fontWeight: "700" as const,
      },
      titleCollapsed: {
        fontSize: 14,
      },
      metaRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      metaText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      idChip: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      idChipText: {
        color: theme.colors.foregroundMuted,
        fontFamily: MONO_FONT,
        fontSize: 11,
      },
      statusBadge: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
      },
      statusDot: {
        width: 7,
        height: 7,
        borderRadius: 4,
      },
      statusBadgeText: {
        fontSize: 12,
        fontWeight: "600" as const,
      },
      toolbar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      segmented: {
        flexDirection: "row" as const,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
      },
      segBtn: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 14,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      segBtnActive: {
        backgroundColor: theme.colors.accent,
      },
      segText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      segTextActive: {
        color: theme.colors.accentForeground,
      },
      toolActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      btn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      btnDanger: {
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
      },
      btnDangerFill: {
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.statusDanger,
      },
      btnPrimary: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      btnWarn: {
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
      },
      btnDisabled: {
        opacity: 0.5,
      },
      btnText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      btnDangerText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      btnPrimaryText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      stageBanner: {
        paddingHorizontal: pad,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      stageDrawer: {
        padding: pad,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      stageItem: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      stageItemActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      nestedScroll: {
        flexGrow: 0,
      },
      nestedRow: {
        flexDirection: "row" as const,
        gap: 8,
      },
      nestedChip: {
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        justifyContent: "center" as const,
      },
      nestedChipActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      bodyWrap: {
        flex: 1,
        minHeight: 0,
        position: "relative" as const,
      },
      scroll: {
        flex: 1,
        minHeight: 0,
      },
      scrollContent: {
        padding: pad,
        paddingBottom: compact ? 36 : 28,
        gap: 14,
      },
      unreadJumpPill: {
        position: "absolute" as const,
        bottom: 12,
        alignSelf: "center" as const,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 16,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      inputJumpPill: {
        position: "absolute" as const,
        bottom: 12,
        alignSelf: "center" as const,
        minHeight: MIN_TOUCH_TARGET,
        paddingHorizontal: 16,
        borderRadius: 999,
        borderWidth: 1.5,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
      },
      inputJumpPillText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "700" as const,
      },
      alertCard: {
        minHeight: MIN_TOUCH_TARGET,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        justifyContent: "center" as const,
        gap: 6,
      },
      alertDangerCard: {
        padding: 12,
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      alertInfoCard: {
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        gap: 6,
      },
      alertHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      alertTitle: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "700" as const,
        flexShrink: 1,
      },
      alertText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
      },
      confirmRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 2,
      },
      pendingBar: {
        paddingHorizontal: pad,
        paddingVertical: 8,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 6,
      },
      pendingRow: {
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 6,
      },
      pendingTop: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      pendingBadge: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
      },
      pendingActionsRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 14,
        marginTop: 4,
      },
      pendingEditBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: 64,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      pendingRemoveBtn: {
        minHeight: MIN_TOUCH_TARGET,
        minWidth: 64,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      pendingRemoveConfirmCard: {
        padding: 14,
        borderRadius: 12,
        borderWidth: 1.5,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      },
      pendingRemoveConfirmTitle: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "700" as const,
      },
      pendingRemoveConfirmPreview: {
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 19,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      },
      removedPendingBanner: {
        paddingHorizontal: pad,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderTopColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      },
      removedPendingItem: {
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 8,
      },
      footerBar: {
        paddingHorizontal: pad,
        paddingTop: 8,
        paddingBottom: isKeyboardActive ? 8 : compact ? 22 : 12,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        gap: 8,
      },
      composerInput: {
        // Keep height & padding strictly constant whether keyboard/focus is active
        // or not so iOS UIKit never mutates UITextView frame/textContainerInset mid-gesture,
        // and leave ample vertical viewport so iOS selection edge auto-scroll doesn't
        // swallow the box and push text upward.
        minHeight: compact ? 76 : 88,
        maxHeight: compact ? 148 : 168,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 14,
        lineHeight: 20,
        padding: 10,
        textAlignVertical: "top" as const,
      },
      compactActionBtn: {
        minHeight: 36,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
      },
      dismissKbBtn: {
        minWidth: 36,
        minHeight: 36,
        paddingHorizontal: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      collapsedBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      collapsedBackBtn: {
        minWidth: 38,
        minHeight: 38,
        paddingHorizontal: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 2,
      },
      collapsedExpandBtn: {
        flex: 1,
        minHeight: 38,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        minWidth: 0,
      },
      modelRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      modelChip: {
        minHeight: 36,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexShrink: 1,
      },
      modelPickerBox: {
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: 8,
        gap: 8,
        maxHeight: 220,
      },
      modelSearchInput: {
        minHeight: 38,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 13,
        paddingHorizontal: 10,
        paddingVertical: 6,
      },
      modelItem: {
        minHeight: 40,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      thinkingRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      thinkingChip: {
        minHeight: 32,
        paddingHorizontal: 10,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      thinkingChipActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      refusalNote: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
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
      },
    };
  }, [theme, compact, isKeyboardActive]);

  const title = detail?.title || initialTitle || "VS Code 对话";
  const statusKey = detail?.statusKey || "unknown";
  const toneColor = statusColor(statusKey, theme);
  const shortId = shortIdFromUri(sessionUri);
  const subError = subscription.status === "error" ? subscription.error.message : null;
  const sessionUsageLine = formatSessionUsageLine(detail?.sessionUsage);
  const health = detail?.health ?? null;
  const agyRun = health?.agyRun ?? null;
  const agyRunId = agyRun?.runId ?? null;
  const agyRunAlive = Boolean(agyRun?.alive);
  const agyProgressQuery = useQuery({
    queryKey: ["vsc-agy-progress", agyRunId],
    queryFn: () => fetchAgyRunProgress({ runId: agyRunId!, maxEntries: 8 }),
    enabled: Boolean(agyRunId),
    staleTime: 5_000,
    retry: false,
    refetchInterval: (query) => {
      if (!agyRunId || !agyRunAlive || !appStateActive || isFollowUpSelecting || isInnerInputSelecting) {
        return false;
      }
      const latest = query.state.data;
      if (latest && latest.found && latest.run && latest.run.runId === agyRunId && !latest.run.alive) {
        return false;
      }
      return 15_000;
    },
  });
  const agyProgress = agyProgressQuery.data?.found ? (agyProgressQuery.data.run ?? null) : null;
  const pendingMessages = detail?.pendingMessages ?? [];

  const stageBannerLabel = useMemo(() => {
    if (!isViewingStageChat || !currentChatMeta) return "";
    const matched = partitionedChats.stageChats.find((s) => s.chat.resource === currentChatMeta.resource);
    const turnPrefix = matched?.turnNumber ? `第 ${matched.turnNumber} 轮 · ` : "";
    return `${turnPrefix}${currentChatMeta.title}`;
  }, [isViewingStageChat, currentChatMeta, partitionedChats.stageChats]);

  const isHealthAlert = Boolean(
    health &&
      (health.state === "stalled" ||
        health.state === "stalled_client_tool" ||
        health.state === "interrupted"),
  );
  const isHealthToolNeutral = Boolean(
    health &&
      (health.state === "tool_running" ||
        health.state === "tool_long_running" ||
        health.state === "background_waiting" ||
        health.state === "delegated_running") &&
      health.label,
  );
  const showHealthToolCard = Boolean(
    health &&
      (health.state === "tool_running" ||
        health.state === "tool_long_running" ||
        health.state === "background_waiting") &&
      health.label,
  );

  return (
    <View ref={containerRef} onLayout={onContainerLayout} style={styles.container} testID="vsc-chat-detail">
      <View style={[styles.header, headerCollapsed ? styles.headerCollapsed : null]}>
        {headerCollapsed ? (
          <View style={styles.collapsedBar} testID="vsc-header-collapsed-bar">
            {onBack ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回对话列表"
                testID="vsc-detail-back"
                style={styles.collapsedBackBtn}
                onPress={() => {
                  flushPendingChatDraft();
                  onBack();
                }}
              >
                <Icon name="ChevronLeft" size={16} color={theme.colors.foreground} />
                <Text style={styles.backText}>列表</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="展开顶部详情栏"
              testID="vsc-header-expand-toggle"
              style={styles.collapsedExpandBtn}
              onPress={() => {
                triggerHeaderLayoutAnimation();
                scrollCollapsedRef.current = false;
                setScrollCollapsed(false);
                setHeaderManualExpand(true);
              }}
            >
              <View style={[styles.statusDot, { backgroundColor: toneColor }]} />
              <Text style={[styles.title, styles.titleCollapsed, { flex: 1 }]} numberOfLines={1}>
                {title}
              </Text>
              {detail && detail.inputNeeded.length > 0 ? (
                <View
                  testID="vsc-header-collapsed-input-badge"
                  style={[styles.statusBadge, { borderColor: theme.colors.statusWarning }]}
                >
                  <Text style={[styles.statusBadgeText, { color: theme.colors.statusWarning }]}>
                    需处理 {detail.inputNeeded.length}
                  </Text>
                </View>
              ) : null}
              {isHealthAlert && health ? (
                <View
                  testID="vsc-header-health-badge"
                  style={[
                    styles.statusBadge,
                    {
                      borderColor:
                        health.state === "interrupted"
                          ? theme.colors.statusDanger
                          : theme.colors.statusWarning,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.statusBadgeText,
                      {
                        color:
                          health.state === "interrupted"
                            ? theme.colors.statusDanger
                            : theme.colors.statusWarning,
                      },
                    ]}
                    numberOfLines={1}
                  >
                    {health.label}
                  </Text>
                </View>
              ) : null}
              <View testID="vsc-header-expand-btn">
                <Icon name="ChevronDown" size={16} color={theme.colors.foregroundMuted} />
              </View>
            </Pressable>
          </View>
        ) : (
          <>
            <View style={styles.headerTop}>
              {onBack ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="返回对话列表"
                  testID="vsc-detail-back"
                  style={styles.backBtn}
                  onPress={() => {
                    flushPendingChatDraft();
                    onBack();
                  }}
                >
                  <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
                  <Text style={styles.backText}>列表</Text>
                </Pressable>
              ) : null}
              <View style={styles.titleWrap}>
                <Text style={styles.title} numberOfLines={2}>
                  {title}
                </Text>
                <View style={styles.metaRow}>
                  {detail ? (
                    <View style={[styles.statusBadge, { borderColor: toneColor }]}>
                      <View style={[styles.statusDot, { backgroundColor: toneColor }]} />
                      <Text style={[styles.statusBadgeText, { color: toneColor }]}>
                        {statusDisplayLabel(detail.statusKey)}
                      </Text>
                    </View>
                  ) : null}
                  {isHealthAlert && health ? (
                    <View
                      testID="vsc-header-health-badge"
                      style={[
                        styles.statusBadge,
                        {
                          borderColor:
                            health.state === "interrupted"
                              ? theme.colors.statusDanger
                              : theme.colors.statusWarning,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.statusBadgeText,
                          {
                            color:
                              health.state === "interrupted"
                                ? theme.colors.statusDanger
                                : theme.colors.statusWarning,
                          },
                        ]}
                      >
                        {health.label}
                      </Text>
                    </View>
                  ) : isHealthToolNeutral && health ? (
                    <View
                      testID="vsc-header-tool-running-badge"
                      style={[
                        styles.statusBadge,
                        {
                          borderColor:
                            health.state === "tool_long_running" ||
                            health.state === "background_waiting" ||
                            health.state === "delegated_running"
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.statusBadgeText,
                          {
                            color:
                              health.state === "tool_long_running" ||
                              health.state === "background_waiting" ||
                              health.state === "delegated_running"
                                ? theme.colors.accent
                                : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {health.label}
                      </Text>
                    </View>
                  ) : null}
                  {switchingChat ? (
                    <Text style={styles.metaText}>切换中…</Text>
                  ) : null}
                  {streamState.fallback ? (
                    <View style={[styles.statusBadge, { borderColor: theme.colors.statusWarning }]}>
                      <Text style={[styles.statusBadgeText, { color: theme.colors.statusWarning }]}>
                        非实时快照
                      </Text>
                    </View>
                  ) : null}
                  {detail?.model ? <Text style={styles.metaText}>{detail.model}</Text> : null}
                  {detail ? (
                    <Text style={styles.metaText} numberOfLines={1}>
                      {detail.workspaceless ? "无工作区" : (detail.folderName || detail.folder)}
                    </Text>
                  ) : null}
                  {detail?.modifiedAt ? (
                    <Text style={styles.metaText}>{formatRelativeTimeZh(detail.modifiedAt)}</Text>
                  ) : null}
                  <View style={styles.idChip}>
                    <Text selectable style={styles.idChipText}>
                      {shortId}
                    </Text>
                  </View>
                  {sessionUsageLine ? (
                    <View style={styles.idChip} testID="vsc-session-usage">
                      <Text style={styles.idChipText}>{sessionUsageLine}</Text>
                    </View>
                  ) : null}
                </View>
              </View>
            </View>

            <View style={styles.toolbar}>
              <View style={styles.segmented} testID="vsc-markdown-toggle">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Markdown 预览模式"
                  accessibilityState={{ selected: viewMode === "preview" }}
                  testID="vsc-mode-preview"
                  style={[styles.segBtn, viewMode === "preview" ? styles.segBtnActive : null]}
                  onPress={() => setViewMode("preview")}
                >
                  <Icon
                    name="Eye"
                    size={15}
                    color={viewMode === "preview" ? theme.colors.accentForeground : theme.colors.foreground}
                  />
                  <Text style={[styles.segText, viewMode === "preview" ? styles.segTextActive : null]}>
                    预览
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Markdown 源码模式"
                  accessibilityState={{ selected: viewMode === "raw" }}
                  testID="vsc-mode-raw"
                  style={[styles.segBtn, viewMode === "raw" ? styles.segBtnActive : null]}
                  onPress={() => setViewMode("raw")}
                >
                  <Icon
                    name="Code"
                    size={15}
                    color={viewMode === "raw" ? theme.colors.accentForeground : theme.colors.foreground}
                  />
                  <Text style={[styles.segText, viewMode === "raw" ? styles.segTextActive : null]}>
                    源码
                  </Text>
                </Pressable>
              </View>

              <View style={styles.toolActions}>
                {partitionedChats.stageChats.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="查看子阶段记录"
                    testID="vsc-stages-toggle"
                    style={[styles.btn, stagesDrawerOpen ? styles.nestedChipActive : null]}
                    onPress={() => setStagesDrawerOpen((v) => !v)}
                  >
                    <Icon name="GitBranch" size={15} color={theme.colors.foreground} />
                    <Text style={styles.btnText}>
                      阶段 ({partitionedChats.stageChats.length})
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="刷新对话详情"
                  testID="vsc-detail-refresh"
                  style={styles.btn}
                  onPress={() => setNonce((n) => n + 1)}
                >
                  <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
                  {!compact ? <Text style={styles.btnText}>刷新</Text> : null}
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="滚动到最新回复"
                  testID="vsc-detail-scroll-bottom"
                  style={styles.btn}
                  onPress={handleJumpToLatest}
                >
                  <Icon name="ChevronDown" size={16} color={theme.colors.foreground} />
                  {!compact ? <Text style={styles.btnText}>底部</Text> : null}
                </Pressable>

                {isTurnRunning ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="停止当前回复"
                    testID="vsc-detail-stop"
                    style={[styles.btn, styles.btnDanger]}
                    onPress={() => setConfirmingStop(true)}
                  >
                    <Icon name="Square" size={14} color={theme.colors.statusDanger} />
                    <Text style={styles.btnDangerText}>停止</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            {partitionedChats.peerChats.length > 1 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.nestedScroll}
                contentContainerStyle={styles.nestedRow}
                testID="vsc-peer-chats-bar"
              >
                {partitionedChats.peerChats.map((c, idx) => {
                  const active = c.resource === detail?.chatUri;
                  return (
                    <Pressable
                      key={c.resource}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      style={[styles.nestedChip, active ? styles.nestedChipActive : null]}
                      onPress={() => setSelectedChatUri(c.resource === detail?.defaultChat ? null : c.resource)}
                    >
                      <Text style={styles.btnText} numberOfLines={1}>
                        {c.isDefault ? "主对话" : `对话 ${idx + 1}: ${c.title}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}
          </>
        )}
      </View>

        {isViewingStageChat ? (
          <View style={styles.stageBanner} testID="vsc-stage-banner">
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.alertTitle} numberOfLines={1}>
                正在查看只读子阶段：{stageBannerLabel}
              </Text>
              <Text style={styles.metaText}>
                此处仅为该轮内部推理/评审阶段记录，并非最新主对话。
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              testID="vsc-stage-return-main"
              style={[styles.btn, styles.btnPrimary]}
              onPress={handleReturnMainChat}
            >
              <Text style={styles.btnPrimaryText}>返回主对话</Text>
            </Pressable>
          </View>
        ) : null}

        {stagesDrawerOpen && partitionedChats.stageChats.length > 0 ? (
          <View style={styles.stageDrawer} testID="vsc-stages-drawer">
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={styles.alertTitle}>内部子阶段记录（按轮次从新到旧）</Text>
              <Pressable
                accessibilityRole="button"
                style={{ minHeight: 36, paddingHorizontal: 8, justifyContent: "center" }}
                onPress={() => setStagesDrawerOpen(false)}
              >
                <Text style={styles.metaText}>收起</Text>
              </Pressable>
            </View>
            {isViewingStageChat ? (
              <Pressable
                accessibilityRole="button"
                style={[styles.stageItem, styles.stageItemActive]}
                onPress={handleReturnMainChat}
              >
                <Text style={styles.btnText}>主对话（最新回复）</Text>
                <Text style={styles.metaText}>切换回主线</Text>
              </Pressable>
            ) : null}
            {partitionedChats.stageChats.slice(0, 12).map(({ chat: sc, turnNumber }) => {
              const active = sc.resource === detail?.chatUri;
              return (
                <Pressable
                  key={sc.resource}
                  accessibilityRole="button"
                  testID={`vsc-stage-item-${sc.resource}`}
                  style={[styles.stageItem, active ? styles.stageItemActive : null]}
                  onPress={() => handleOpenStageChat(sc.resource)}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.btnText} numberOfLines={1}>
                      {turnNumber ? `第 ${turnNumber} 轮 · ` : "历史轮次 · "}
                      {sc.title}
                    </Text>
                    <Text style={styles.metaText}>
                      只读阶段 · {statusDisplayLabel(sc.statusKey)}
                      {sc.modifiedAt ? ` · ${formatClockHm(sc.modifiedAt)}` : ""}
                    </Text>
                  </View>
                  <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <KeyboardAvoidingView
          style={styles.kav}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          keyboardVerticalOffset={keyboardVerticalOffset}
        >
        {!detail && !streamState.receivedOnce && subscription.status === "connecting" ? (
          <View style={styles.centerState} testID="vsc-detail-loading">
            <Icon name="RefreshCw" size={26} color={theme.colors.foregroundMuted} />
            <Text style={styles.centerTitle}>正在加载对话内容…</Text>
            <Text style={styles.centerBody}>正在连接 VS Code Agent Host 获取对话快照。</Text>
          </View>
        ) : !detail && (streamState.disconnectedReason || subError) ? (
          <View style={styles.centerState} testID="vsc-detail-error">
            <Icon name="WifiOff" size={28} color={theme.colors.statusWarning} />
            <Text style={styles.centerTitle}>
              {streamState.reconnecting ? "连接已断开 · 正在自动重连…" : "无法读取该对话"}
            </Text>
            <Text style={styles.centerBody}>
              {streamState.disconnectedReason || subError}
              {streamState.reconnecting && streamState.retryAttempt && streamState.retryMaxAttempts
                ? `\n正在退避重连（第 ${streamState.retryAttempt}/${streamState.retryMaxAttempts} 次），也可手动立即重试。`
                : ""}
            </Text>
            <Pressable
              accessibilityRole="button"
              style={styles.btn}
              onPress={() => setNonce((n) => n + 1)}
            >
              <Icon name="RefreshCw" size={16} color={theme.colors.foreground} />
              <Text style={styles.btnText}>{streamState.reconnecting ? "立即重连" : "重试"}</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <View style={styles.bodyWrap}>
            <ScrollView
              ref={scrollRef}
              testID="vsc-detail-scroll"
              style={styles.scroll}
              contentContainerStyle={styles.scrollContent}
              scrollEnabled={!isInnerInputSelecting}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              scrollEventThrottle={16}
              onScroll={handleScroll}
              onScrollBeginDrag={handleScrollBeginDrag}
              onScrollEndDrag={handleScrollEndDrag}
              onMomentumScrollBegin={handleScrollBeginDrag}
              onMomentumScrollEnd={handleScrollEndDrag}
              onContentSizeChange={handleContentSizeChange}
            >
              {streamState.fallback || streamState.versionWarning ? (
                <View style={styles.alertCard} testID="vsc-detail-fallback-banner">
                  <Text style={styles.alertTitle}>
                    {streamState.fallback ? "单次只读快照（非实时流式）" : "协议版本提示"}
                  </Text>
                  <Text style={styles.alertText}>
                    {streamState.fallback
                      ? `当前处于降级只读模式，不会自动实时流式更新；请点击上方“刷新”手动重新拉取。${streamState.versionWarning ? `（${streamState.versionWarning}）` : ""}`
                      : streamState.versionWarning}
                  </Text>
                </View>
              ) : null}

              {streamState.disconnectedReason || subError ? (
                <View style={styles.alertCard} testID="vsc-detail-disconnected-banner">
                  <Text style={styles.alertTitle}>
                    {streamState.reconnecting ? "实时订阅已断开 · 正在自动重连" : "实时订阅已断开"}
                  </Text>
                  <Text style={styles.alertText}>
                    {streamState.disconnectedReason || subError}
                    {streamState.reconnecting && streamState.retryAttempt && streamState.retryMaxAttempts
                      ? `（第 ${streamState.retryAttempt}/${streamState.retryMaxAttempts} 次退避重试）`
                      : !streamState.reconnecting && !subError
                        ? "（自动重试已暂停，请点击下方手动重连）"
                        : ""}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    style={[styles.btn, { alignSelf: "flex-start" }]}
                    onPress={() => setNonce((n) => n + 1)}
                  >
                    <Icon name="RefreshCw" size={15} color={theme.colors.foreground} />
                    <Text style={styles.btnText}>{streamState.reconnecting ? "立即重连" : "重新连接"}</Text>
                  </Pressable>
                </View>
              ) : null}

              {detail && detail.inputNeeded.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="跳转到待处理问题或确认区"
                  testID="vsc-detail-input-jump-banner"
                  style={styles.alertCard}
                  onPress={handleJumpToLatest}
                >
                  <View style={styles.alertHeader}>
                    <Icon name="AlertTriangle" size={18} color={theme.colors.statusWarning} />
                    <Text style={styles.alertTitle}>
                      有 {detail.inputNeeded.length} 项待处理 · 点击直达底部操作
                    </Text>
                  </View>
                </Pressable>
              ) : null}

              {detail && (detail.turnOffset > 0 || (detail.turns.length >= maxTurns && maxTurns < 50)) ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vsc-load-older"
                  style={[styles.btn, { alignSelf: "center" }]}
                  onPress={handleLoadOlder}
                >
                  <Text style={styles.btnText}>
                    {detail.totalTurns > detail.turns.length
                      ? `加载更早的轮次（当前第 ${detail.turnOffset + 1}–${detail.turnOffset + detail.turns.length} 轮 / 共 ${detail.totalTurns} 轮）`
                      : `加载更早的轮次（当前显示最近 ${maxTurns} 轮）`}
                  </Text>
                </Pressable>
              ) : null}

              {detail && detail.turns.length > 0 ? (
                detail.turns.map((turn, idx) => (
                  <TurnCard
                    key={turn.id || `turn-${turn.turnNumber || detail.turnOffset + idx + 1}`}
                    turn={turn}
                    idx={idx}
                    turnNumber={turn.turnNumber || detail.turnOffset + idx + 1}
                    viewMode={viewMode}
                    toolsOpen={Boolean(expandedTools[turn.id])}
                    promptExpanded={Boolean(expandedPrompts[turn.id])}
                    reasoningExpanded={Boolean(expandedReasoning[turn.id])}
                    hasGlobalPendingInput={detail.inputNeeded.length > 0}
                    liveActivity={turn.state === "running" ? detail.activity : null}
                    linkedStages={partitionedChats.stagesByTurnId[turn.id] ?? EMPTY_STAGES}
                    theme={theme}
                    compact={compact}
                    onToggleReasoning={toggleReasoning}
                    onToggleTools={toggleTools}
                    onTogglePrompt={togglePrompt}
                    onCopyReply={handleCopy}
                    onOpenStageChat={handleOpenStageChat}
                  />
                ))
              ) : (
                <View style={styles.centerState}>
                  <Text style={styles.centerTitle}>暂无已加载的对话轮次</Text>
                  <Text style={styles.centerBody}>点右上角刷新可重新拉取快照。</Text>
                </View>
              )}

              {agyRun ? (
                <AgyTaskPanel
                  theme={theme}
                  agyRun={agyRun}
                  progress={agyProgress}
                  isFetching={agyProgressQuery.isFetching}
                  onRefresh={() => {
                    void agyProgressQuery.refetch();
                  }}
                />
              ) : null}

              {showHealthToolCard && health ? (
                <View style={styles.alertInfoCard} testID="vsc-health-tool-running">
                  <View style={styles.alertHeader}>
                    <Icon name="Terminal" size={17} color={theme.colors.accent} />
                    <Text style={styles.alertTitle}>{health.label}</Text>
                  </View>
                  {health.detail ? <Text style={styles.alertText}>{health.detail}</Text> : null}
                </View>
              ) : null}

              {health &&
              (health.state === "stalled" ||
                health.state === "stalled_client_tool" ||
                health.state === "interrupted") ? (
                <View
                  style={health.state === "interrupted" ? styles.alertDangerCard : styles.alertCard}
                  testID="vsc-health-alert"
                >
                  <View style={styles.alertHeader}>
                    <Icon
                      name="AlertTriangle"
                      size={18}
                      color={
                        health.state === "interrupted"
                          ? theme.colors.statusDanger
                          : theme.colors.statusWarning
                      }
                    />
                    <Text style={styles.alertTitle}>{health.label}</Text>
                  </View>
                  {health.detail ? <Text style={styles.alertText}>{health.detail}</Text> : null}
                  {!streamState.fallback ? (
                    <View style={styles.confirmRow}>
                      {health.state === "stalled_client_tool" && health.stuckClientId ? (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-health-release-client"
                          disabled={releaseClientMutation.isPending}
                          style={[styles.btn, styles.btnWarn, releaseClientMutation.isPending ? styles.btnDisabled : null]}
                          onPress={() => releaseClientMutation.mutate(health.stuckClientId!)}
                        >
                          <Text style={styles.btnText}>
                            {releaseClientMutation.isPending ? "解绑中…" : "解绑无响应客户端"}
                          </Text>
                        </Pressable>
                      ) : null}
                      {isTurnRunning ? (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-health-stop"
                          style={[styles.btn, styles.btnDanger]}
                          onPress={() => setConfirmingStop(true)}
                        >
                          <Text style={styles.btnDangerText}>停止当前轮</Text>
                        </Pressable>
                      ) : null}
                      {health.canRetry && health.retryPrompt ? (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-health-retry"
                          style={[styles.btn, styles.btnPrimary]}
                          onPress={() => handlePrefillRetry(health.retryPrompt!)}
                        >
                          <Icon name="RefreshCw" size={14} color={theme.colors.accentForeground} />
                          <Text style={styles.btnPrimaryText}>重试上一条</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {detail && detail.inputNeeded.length > 0 ? (
                <InputRequestPanel
                  theme={theme}
                  compact={compact}
                  sessionUri={sessionUri}
                  chatUri={detail.chatUri ?? selectedChatUri}
                  items={detail.inputNeeded}
                  fallback={streamState.fallback}
                  savedInputDrafts={inputDrafts}
                  onInputDraftChange={handleInputDraftChange}
                  onInputSelectionActiveChange={handleInnerInputSelectionActiveChange}
                  onResolved={() => {
                    nearBottomRef.current = true;
                    setIsNearBottom(true);
                    pendingScrollModeRef.current = "follow";
                    onListRefreshNeeded?.();
                  }}
                />
              ) : null}
            </ScrollView>

            {detail && detail.inputNeeded.length > 0 && !isNearBottom ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="跳转到待处理问题或工具确认"
                testID="vsc-input-jump-pill"
                style={styles.inputJumpPill}
                onPress={handleJumpToLatest}
              >
                <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
                <Text style={styles.inputJumpPillText}>
                  有 {detail.inputNeeded.length} 项待处理 · 点击操作
                </Text>
              </Pressable>
            ) : hasUnreadOutput ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="有新输出，回到底部"
                testID="vsc-unread-jump"
                style={styles.unreadJumpPill}
                onPress={handleJumpToLatest}
              >
                <Icon name="ChevronDown" size={16} color={theme.colors.accentForeground} />
                <Text style={styles.btnPrimaryText}>有新输出 · 回到底部</Text>
              </Pressable>
            ) : null}
            {(() => {
              if (!detail || isViewingStageChat) return null;
              const secondaryBannerItemCount =
                pendingMessages.length +
                removedPendingRecords.length +
                (!activePreservedEditId ? preservedEdits.length : 0) +
                conflictSnapshots.length;
              const collapseSecondaryBannersForKeyboard =
                compact &&
                isKeyboardActive &&
                !confirmingRemovePending &&
                secondaryBannerItemCount > 0;
              if (collapseSecondaryBannersForKeyboard) {
                return (
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-compact-banners-summary"
                    style={styles.pendingBar}
                    onPress={handleDismissKeyboard}
                  >
                    <View style={styles.pendingTop}>
                      <Text style={styles.metaText} numberOfLines={1}>
                        待发队列 / 恢复草稿共 {secondaryBannerItemCount} 项（收起键盘查看）
                      </Text>
                      <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
                    </View>
                  </Pressable>
                );
              }
              const visibleRemovedRecords = removedPendingExpanded
                ? removedPendingRecords
                : removedPendingRecords.slice(0, 1);
              return (
                <>
            {pendingMessages.length > 0 ? (
              <View style={styles.pendingBar} testID="vsc-pending-messages">
                {pendingMessages.map((pm, idx) => (
                  <View key={pm.id} style={styles.pendingRow} testID={`vsc-pending-item-${pm.id}`}>
                    <View style={styles.pendingTop}>
                      <View
                        style={[
                          styles.pendingBadge,
                          {
                            borderColor: pm.kind === "steering" ? theme.colors.statusWarning : theme.colors.accent,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: "700",
                            color: pm.kind === "steering" ? theme.colors.statusWarning : theme.colors.accent,
                          }}
                        >
                          {pm.kind === "steering" ? "插队中 (Steer)" : `排队 #${idx + 1}`}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.alertText} numberOfLines={2}>
                      {pm.text}
                    </Text>
                    <View style={styles.pendingActionsRow} testID={`vsc-pending-actions-${pm.id}`}>
                      {pm.kind === "queued" ? (
                        <Pressable
                          accessibilityRole="button"
                          testID={`vsc-pending-edit-${pm.id}`}
                          style={styles.pendingEditBtn}
                          onPress={() => {
                            // Flush any debounced ordinary draft save BEFORE loading queued text
                            // and snapshot the pre-edit ordinary draft so auto-saving edits during
                            // pending-edit mode never clobbers a distinct pre-existing draft.
                            flushPendingChatDraft();
                            const latest = getMemoryChatDraft(sessionUri);
                            preEditNormalDraftRef.current = {
                              prompt: latest?.prompt ?? (activePreservedEditId ? "" : followUpPrompt),
                              model: latest?.model ?? followUpModel,
                              thinking: latest?.thinking ?? followUpThinking,
                              sourcePending: latest?.sourcePending ?? sourcePending,
                              preservedEdits: [...(latest?.preservedEdits ?? preservedEdits)],
                            };
                            userTouchedFollowUpRef.current = true;
                            userTouchedThinkingRef.current = false;
                            setConfirmingRemovePending(null);
                            setActivePreservedEditId(null);
                            setConvertedEditNotice(null);
                            setDuplicateExecutionWarning(null);
                            setEditingPending(pm);
                            setFollowUpPrompt(pm.text);
                            setFollowUpModel(pm.model ?? null);
                            setFollowUpThinking(pm.thinking ?? null);
                            setFollowUpResetRev((n) => n + 1);
                            setComposerOpen(true);
                            setConfirmingSendMode(null);
                            setSendError(null);
                          }}
                        >
                          <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
                            编辑
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        testID={`vsc-pending-remove-${pm.id}`}
                        disabled={removePendingMutation.isPending}
                        style={styles.pendingRemoveBtn}
                        onPress={() => {
                          setConfirmingStop(false);
                          setConfirmingSendMode(null);
                          setRemoveRequestId(createClientRequestId("rmq"));
                          setConfirmingRemovePending(pm);
                        }}
                      >
                        <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
                          {pm.kind === "steering" ? "撤回" : "移除"}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ))}
                {confirmingRemovePending ? (
                  <View style={styles.pendingRemoveConfirmCard} testID="vsc-pending-remove-confirm">
                    <Text style={styles.pendingRemoveConfirmTitle}>
                      {confirmingRemovePending.kind === "steering"
                        ? "确认撤回这条插队消息？"
                        : "确认移除这条排队消息？"}
                    </Text>
                    <Text style={styles.pendingRemoveConfirmPreview} testID="vsc-pending-remove-preview">
                      {formatPendingPreview80(confirmingRemovePending.text)}
                    </Text>
                    <Text style={styles.alertText}>
                      移除后原文仍会在当前对话保留至少 10 分钟，可随时点「撤销 / 放回草稿」找回，不会自动发送。
                    </Text>
                    <View style={styles.confirmRow}>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-pending-remove-confirm-yes"
                        disabled={removePendingMutation.isPending}
                        style={[
                          styles.btn,
                          styles.btnDangerFill,
                          removePendingMutation.isPending ? styles.btnDisabled : null,
                        ]}
                        onPress={handleConfirmRemovePending}
                      >
                        <Text style={styles.btnPrimaryText}>
                          {removePendingMutation.isPending
                            ? "移除中…"
                            : confirmingRemovePending.kind === "steering"
                              ? "确认撤回"
                              : "确认移除"}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-pending-remove-confirm-no"
                        disabled={removePendingMutation.isPending}
                        style={styles.btn}
                        onPress={() => setConfirmingRemovePending(null)}
                      >
                        <Text style={styles.btnText}>取消</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}
            {removedPendingRecords.length > 0 ? (
              <View style={styles.removedPendingBanner} testID="vsc-removed-pending-banner">
                {visibleRemovedRecords.map((rec) => (
                  <View
                    key={`${rec.id}-${rec.removedAtMs}`}
                    style={styles.removedPendingItem}
                    testID={`vsc-removed-pending-item-${rec.id}`}
                  >
                    <Text style={styles.alertTitle}>
                      {rec.source === "auto_after_edit"
                        ? "已自动移除原排队消息（可找回原文，保留 10 分钟）"
                        : rec.kind === "steering"
                          ? "已撤回插队消息（保留 10 分钟，可撤销放回草稿）"
                          : "已移除排队消息（保留 10 分钟，可撤销放回草稿）"}
                    </Text>
                    <Text style={styles.alertText} numberOfLines={2}>
                      {formatPendingPreview80(rec.text)}
                    </Text>
                    <View style={styles.confirmRow}>
                      <Pressable
                        accessibilityRole="button"
                        testID={`vsc-restore-removed-pending-${rec.id}`}
                        style={[styles.btn, styles.btnPrimary]}
                        onPress={() => handleRestoreRemovedPending(rec)}
                      >
                        <Text style={styles.btnPrimaryText}>
                          {rec.source === "auto_after_edit" ? "找回原排队消息" : "撤销 / 放回草稿"}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        testID={`vsc-dismiss-removed-pending-${rec.id}`}
                        style={styles.btn}
                        onPress={() => handleDismissRemovedPending(rec)}
                      >
                        <Text style={styles.btnText}>关闭</Text>
                      </Pressable>
                    </View>
                  </View>
                ))}
                {removedPendingRecords.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-removed-pending-expand-toggle"
                    style={styles.btn}
                    onPress={() => setRemovedPendingExpanded((v) => !v)}
                  >
                    <Text style={styles.btnText}>
                      {removedPendingExpanded
                        ? "收起更多已移除消息"
                        : `展开其余 ${removedPendingRecords.length - 1} 条已移除消息`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {preservedEdits.length > 0 && !activePreservedEditId ? (
              <View style={styles.pendingBar} testID="vsc-preserved-edits-list">
                <Text style={styles.metaText}>
                  已保留的未发送排队编辑草稿（未自动发送，与原追问草稿独立保存）
                </Text>
                {preservedEdits.map((pe) => (
                  <View key={pe.id} style={styles.pendingRow} testID={`vsc-preserved-edit-${pe.id}`}>
                    <View style={styles.pendingTop}>
                      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
                        恢复草稿 · {pe.kind === "steering" ? "原插队" : "原排队"}
                      </Text>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <Pressable
                          accessibilityRole="button"
                          testID={`vsc-load-preserved-${pe.id}`}
                          style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: "center" }}
                          onPress={() => {
                            flushPendingChatDraft();
                            userTouchedFollowUpRef.current = true;
                            setEditingPending(null);
                            setActivePreservedEditId(pe.id);
                            setFollowUpPrompt(pe.text);
                            setFollowUpModel(pe.model ?? null);
                            setFollowUpThinking(pe.thinking ?? null);
                            setFollowUpResetRev((n) => n + 1);
                            setComposerOpen(true);
                            setConfirmingSendMode(null);
                            setSendError(null);
                            setConvertedEditNotice({
                              kind: latestPendingIdsRef.current.has(pe.id) ? "still_queued" : "consumed",
                              pendingId: pe.id,
                              pendingKind: pe.kind,
                              message: pe.reason ?? "正在编辑已保留的追问草稿（未覆盖原追问草稿，未自动发送）。",
                            });
                          }}
                        >
                          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                            加载编辑
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID={`vsc-copy-preserved-${pe.id}`}
                          style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: "center" }}
                          onPress={() => void handleCopy(pe.text, "恢复草稿")}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                            复制
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID={`vsc-remove-preserved-${pe.id}`}
                          style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: "center" }}
                          onPress={() => {
                            const next = preservedEdits.filter((item) => item.id !== pe.id);
                            setPreservedEdits(next);
                            const latest = getMemoryChatDraft(sessionUri);
                            const nextDraft = buildChatDraft({
                              prompt: latest?.prompt ?? "",
                              preservedEdits: next,
                            });
                            persistChatDraftNow(
                              sessionUri,
                              isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
                            );
                          }}
                        >
                          <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "600" }}>
                            丢弃
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                    <Text style={styles.alertText} numberOfLines={2}>
                      {pe.text}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
            {conflictSnapshots.length > 0 ? (
              <View style={styles.pendingBar} testID="vsc-chat-conflict-snapshots">
                <Text style={styles.metaText}>
                  冲突保留的另一端草稿完整快照（与当前草稿独立保存，发送或清空当前草稿不会删除）
                </Text>
                {conflictSnapshots.map((snap) => {
                  const qCount = Object.values(snap.inputDrafts ?? {}).reduce(
                    (sum, m) => sum + Object.keys(m ?? {}).length,
                    0,
                  );
                  const editCount = snap.preservedEdits?.length ?? 0;
                  return (
                    <View key={snap.id} style={styles.pendingRow} testID={`vsc-chat-conflict-snap-${snap.id}`}>
                      <View style={styles.pendingTop}>
                        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
                          完整快照
                          {snap.model ? ` · ${snap.model}` : ""}
                          {snap.thinking ? ` (${snap.thinking})` : ""}
                          {qCount > 0 ? ` · ${qCount} 项问题回答` : ""}
                          {editCount > 0 ? ` · ${editCount} 条排队编辑` : ""}
                        </Text>
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          <Pressable
                            accessibilityRole="button"
                            testID={`vsc-restore-chat-snap-${snap.id}`}
                            style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: "center" }}
                            onPress={() => handleRestoreChatConflictSnapshot(snap)}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                              恢复到编辑器
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID={`vsc-discard-chat-snap-${snap.id}`}
                            style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: "center" }}
                            onPress={() => handleDiscardChatConflictSnapshot(snap.id)}
                          >
                            <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "600" }}>
                              丢弃快照
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                      <Text style={styles.alertText} numberOfLines={3}>
                        {snap.prompt.length > 0 ? snap.prompt : "（无追问文本，仅含问题回答或排队编辑快照）"}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
                </>
              );
            })()}
          </View>

        {detail ? (
          <View style={styles.footerBar} testID="vsc-followup-bar">
            {duplicateExecutionWarning ? (
              <View style={styles.alertCard} testID="vsc-pending-already-executed-notice">
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <View style={[styles.alertHeader, { flex: 1 }]}>
                    <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
                    <Text style={styles.alertTitle}>{duplicateExecutionWarning}</Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-dismiss-duplicate-warning"
                    style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: "center" }}
                    onPress={() => setDuplicateExecutionWarning(null)}
                  >
                    <Text style={styles.metaText}>知道了</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
            {confirmingStop && isTurnRunning ? (
              <View style={{ gap: 8 }} testID="vsc-stop-confirm">
                <View style={styles.alertHeader}>
                  <Icon name="AlertTriangle" size={18} color={theme.colors.statusDanger} />
                  <Text style={styles.alertTitle}>确认停止当前回复？</Text>
                </View>
                <Text style={styles.alertText}>
                  将仅取消“{title}”正在进行的这一轮回复，不会删除对话记录。
                </Text>
                <View style={styles.confirmRow}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-stop-confirm-yes"
                    disabled={stopMutation.isPending}
                    style={[styles.btn, styles.btnDangerFill, stopMutation.isPending ? styles.btnDisabled : null]}
                    onPress={() => {
                      if (stopLockRef.current || stopMutation.isPending) return;
                      stopLockRef.current = true;
                      stopMutation.mutate();
                    }}
                  >
                    <Text style={styles.btnPrimaryText}>
                      {stopMutation.isPending ? "正在停止…" : "确认停止"}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-stop-confirm-no"
                    disabled={stopMutation.isPending}
                    style={styles.btn}
                    onPress={() => setConfirmingStop(false)}
                  >
                    <Text style={styles.btnText}>取消</Text>
                  </Pressable>
                </View>
              </View>
            ) : streamState.fallback ? (
              <View style={styles.refusalNote} testID="vsc-followup-fallback-refused">
                <Icon name="CircleAlert" size={16} color={theme.colors.statusWarning} />
                <Text style={styles.metaText}>
                  当前为单次降级只读快照（非实时），暂不支持发送追问。
                </Text>
              </View>
            ) : isViewingStageChat ? (
              <Pressable
                accessibilityRole="button"
                style={[styles.btn, styles.btnPrimary]}
                onPress={handleReturnMainChat}
              >
                <Icon name="ChevronLeft" size={16} color={theme.colors.accentForeground} />
                <Text style={styles.btnPrimaryText}>返回主对话继续输入</Text>
              </Pressable>
            ) : !composerOpen ? (
              <View style={{ gap: 8 }}>
                {chatDraftQuery.isError ? (
                  <View style={styles.alertInfoCard} testID="vsc-draft-load-error">
                    <Text style={styles.btnDangerText}>
                      本地草稿存储读取失败（已有文件未被覆盖）：
                      {chatDraftQuery.error instanceof Error
                        ? chatDraftQuery.error.message
                        : String(chatDraftQuery.error || "未知错误")}
                    </Text>
                  </View>
                ) : null}
                {draftSaveWarning ? (
                  <View style={styles.alertInfoCard} testID="vsc-draft-save-warning">
                    <Text style={styles.btnDangerText}>{draftSaveWarning.message}</Text>
                    {draftSaveWarning.serverDraft ? (
                      <Text style={styles.metaText} numberOfLines={2} testID="vsc-draft-conflict-preview">
                        服务端草稿预览：
                        {draftSaveWarning.serverDraft.prompt?.trim()
                          ? draftSaveWarning.serverDraft.prompt.trim()
                          : draftSaveWarning.serverDraft.preservedEdits?.length
                            ? `（${draftSaveWarning.serverDraft.preservedEdits.length} 条保留草稿）`
                            : "（含待回答问题草稿）"}
                      </Text>
                    ) : null}
                    {draftSaveWarning.kind === "error" ? (
                      <View style={styles.confirmRow}>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-draft-retry-save"
                          style={styles.btn}
                          onPress={handleRetryDraftSave}
                        >
                          <Text style={styles.btnText}>重试保存</Text>
                        </Pressable>
                      </View>
                    ) : confirmingDraftOverwrite ? (
                      <View style={{ gap: 6 }} testID="vsc-draft-overwrite-confirm">
                        <Text style={styles.btnDangerText}>
                          {draftSaveWarning.serverDraft
                            ? "确认用当前本地草稿覆盖服务端草稿？另一端未发送的草稿内容将被永久丢弃，无法恢复。"
                            : "确认以当前本地草稿重新写入磁盘？另一端此前已清空该草稿。"}
                        </Text>
                        <View style={styles.confirmRow}>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-overwrite-yes"
                            style={[styles.btn, styles.btnDangerFill]}
                            onPress={handleConfirmedOverwriteServerDraft}
                          >
                            <Text style={styles.btnPrimaryText}>确认覆盖（丢弃另一端）</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-overwrite-cancel"
                            style={styles.btn}
                            onPress={() => setConfirmingDraftOverwrite(false)}
                          >
                            <Text style={styles.btnText}>取消</Text>
                          </Pressable>
                        </View>
                      </View>
                    ) : (
                      <View style={styles.confirmRow}>
                        {draftSaveWarning.serverDraft ? (
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-keep-both"
                            style={[styles.btn, styles.btnPrimary]}
                            onPress={handleKeepBothConflictingDrafts}
                          >
                            <Text style={styles.btnPrimaryText}>保留两份草稿</Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-draft-overwrite-ask"
                          style={[styles.btn, styles.btnDanger]}
                          onPress={() => setConfirmingDraftOverwrite(true)}
                        >
                          <Text style={styles.btnDangerText}>覆盖服务端草稿…</Text>
                        </Pressable>
                      </View>
                    )}
                  </View>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isTurnRunning ? "打开插队或排队输入框" : "打开追问输入框"}
                  testID="vsc-open-followup"
                  style={[styles.btn, styles.btnPrimary]}
                  onPress={() => {
                    setComposerOpen(true);
                    setConfirmingSendMode(null);
                    setSendError(null);
                  }}
                >
                  <Icon name="Send" size={16} color={theme.colors.accentForeground} />
                  <Text style={styles.btnPrimaryText}>
                    {followUpPrompt.trim()
                      ? isTurnRunning
                        ? "继续编辑草稿（可插队 / 排队）"
                        : "继续编辑追问草稿"
                      : isTurnRunning
                        ? "输入新消息（插队 Steer / 排队 Queue）"
                        : "继续追问"}
                  </Text>
                </Pressable>
              </View>
            ) : confirmingSendMode !== null && !editingPending ? (
              <View style={{ gap: 8 }} testID="vsc-followup-confirm">
                <Text style={styles.alertTitle} testID="vsc-followup-confirm-title">
                  {isTurnRunning
                    ? confirmingSendMode === "steer"
                      ? "当前轮次运行中：确认以「插队 (Steer)」发送？"
                      : confirmingSendMode === "queue"
                        ? "当前轮次运行中：确认以「排队 (Queue)」加入队列？"
                        : "当前轮次正在运行（非空闲）：请选择插队或排队发送"
                    : "确认向该 VS Code 对话发送追问？"}
                </Text>
                <Text style={styles.alertText} numberOfLines={4}>
                  {followUpPrompt.trim()}
                </Text>
                {effectiveFollowUpModelId ? (
                  <Text style={styles.metaText} testID="vsc-followup-confirm-model">
                    模型：{selectedModelObj?.id || effectiveFollowUpModelId}
                    {selectedModelObj && selectedModelObj.thinkingLevels.length === 0
                      ? " · Host 未暴露可调思考档位（按模型默认）"
                      : followUpThinking && selectedModelObj?.thinkingLevels.includes(followUpThinking)
                        ? ` · thinking: ${followUpThinking}`
                        : " · 模型默认档位"}
                  </Text>
                ) : null}
                {sendError ? <Text style={styles.btnDangerText}>{sendError}</Text> : null}
                <View style={styles.confirmRow}>
                  {isTurnRunning && confirmingSendMode === "send" ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-followup-confirm-steer"
                        disabled={sendMutation.isPending}
                        style={[styles.btn, styles.btnWarn, sendMutation.isPending ? styles.btnDisabled : null]}
                        onPress={() => handleDispatchSend("steer")}
                      >
                        <Text style={styles.btnText}>
                          {sendMutation.isPending ? "正在发送…" : "插队 (Steer)"}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-followup-confirm-queue"
                        disabled={sendMutation.isPending}
                        style={[styles.btn, styles.btnPrimary, sendMutation.isPending ? styles.btnDisabled : null]}
                        onPress={() => handleDispatchSend("queue")}
                      >
                        <Text style={styles.btnPrimaryText}>
                          {sendMutation.isPending ? "正在发送…" : "排队 (Queue)"}
                        </Text>
                      </Pressable>
                    </>
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      testID="vsc-followup-confirm-yes"
                      disabled={sendMutation.isPending}
                      style={[
                        styles.btn,
                        isTurnRunning && confirmingSendMode === "steer" ? styles.btnWarn : styles.btnPrimary,
                        sendMutation.isPending ? styles.btnDisabled : null,
                      ]}
                      onPress={() =>
                        handleDispatchSend(
                          isTurnRunning
                            ? confirmingSendMode === "steer"
                              ? "steer"
                              : "queue"
                            : "send",
                        )
                      }
                    >
                      <Text
                        style={
                          isTurnRunning && confirmingSendMode === "steer"
                            ? styles.btnText
                            : styles.btnPrimaryText
                        }
                      >
                        {sendMutation.isPending
                          ? "正在发送…"
                          : isTurnRunning
                            ? confirmingSendMode === "steer"
                              ? "确认插队发送"
                              : "确认加入队列"
                            : "确认发送"}
                      </Text>
                    </Pressable>
                  )}
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-followup-confirm-back"
                    disabled={sendMutation.isPending}
                    style={styles.btn}
                    onPress={() => setConfirmingSendMode(null)}
                  >
                    <Text style={styles.btnText}>返回修改</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View style={{ gap: 8 }} testID="vsc-followup-editor">
                {/* Top bar above input: when keyboard is open/focused, collapses model into a small chip
                    and places submit/save buttons + dismiss-keyboard (⌄) directly above the input so
                    the keyboard can NEVER cover submit controls. */}
                <View style={styles.modelRow}>
                  <Pressable
                    accessibilityRole="button"
                    testID="vsc-followup-model-toggle"
                    style={[
                      styles.modelChip,
                      isKeyboardActive ? { minHeight: 34, paddingHorizontal: 8, maxWidth: "42%" } : null,
                    ]}
                    onPress={() => {
                      setModelPickerOpen((v) => {
                        if (!v && isKeyboardActive) {
                          // Dismiss keyboard when opening picker so the model
                          // list has full screen height and isn't blocked by
                          // the keyboard overlay.
                          setInputFocused(false);
                          Keyboard.dismiss();
                        }
                        return !v;
                      });
                    }}
                  >
                    <Icon name="Sparkles" size={14} color={theme.colors.accent} />
                    <Text style={styles.btnText} numberOfLines={1}>
                      {selectedModelObj?.name || effectiveFollowUpModelId || "默认模型"}
                      {followUpThinking && selectedModelObj?.thinkingLevels.includes(followUpThinking)
                        ? ` · ${followUpThinking}`
                        : ""}
                    </Text>
                    <Icon
                      name={modelPickerOpen ? "ChevronUp" : "ChevronDown"}
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                  </Pressable>

                  {isKeyboardActive ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {editingPending ? (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-pending-save-edit"
                          disabled={!followUpPrompt.trim()}
                          style={[
                            styles.compactActionBtn,
                            styles.btnPrimary,
                            !followUpPrompt.trim() ? styles.btnDisabled : null,
                          ]}
                          onPress={handleSavePendingEditAsDraft}
                        >
                          <Text style={styles.btnPrimaryText}>存草稿</Text>
                        </Pressable>
                      ) : isTurnRunning ? (
                        <>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-followup-steer"
                            disabled={!followUpPrompt.trim() || sendMutation.isPending}
                            style={[
                              styles.compactActionBtn,
                              styles.btnWarn,
                              !followUpPrompt.trim() || sendMutation.isPending ? styles.btnDisabled : null,
                            ]}
                            onPress={() => {
                              if (!followUpPrompt.trim()) return;
                              setSendError(null);
                              setConfirmingSendMode("steer");
                            }}
                          >
                            <Text style={styles.btnText}>插队</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-followup-queue"
                            disabled={!followUpPrompt.trim() || sendMutation.isPending}
                            style={[
                              styles.compactActionBtn,
                              styles.btnPrimary,
                              !followUpPrompt.trim() || sendMutation.isPending ? styles.btnDisabled : null,
                            ]}
                            onPress={() => {
                              if (!followUpPrompt.trim()) return;
                              setSendError(null);
                              setConfirmingSendMode("queue");
                            }}
                          >
                            <Text style={styles.btnPrimaryText}>排队</Text>
                          </Pressable>
                        </>
                      ) : (
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-next"
                          disabled={!followUpPrompt.trim()}
                          style={[
                            styles.compactActionBtn,
                            styles.btnPrimary,
                            !followUpPrompt.trim() ? styles.btnDisabled : null,
                          ]}
                          onPress={() => {
                            if (!followUpPrompt.trim()) return;
                            setSendError(null);
                            setConfirmingSendMode("send");
                          }}
                        >
                          <Icon name="Send" size={13} color={theme.colors.accentForeground} />
                          <Text style={styles.btnPrimaryText}>发送</Text>
                        </Pressable>
                      )}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="收起键盘"
                        testID="vsc-followup-dismiss-keyboard"
                        style={styles.dismissKbBtn}
                        onPress={handleDismissKeyboard}
                      >
                        <Icon name="ChevronDown" size={16} color={theme.colors.foregroundMuted} />
                      </Pressable>
                    </View>
                  ) : (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {editingPending ? (
                        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                          正在编辑排队消息
                        </Text>
                      ) : draftRestoredNotice && followUpPrompt.trim() ? (
                        <Text style={styles.metaText} testID="vsc-followup-draft-restored">
                          已恢复草稿
                        </Text>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="收起键盘"
                        testID="vsc-followup-dismiss-keyboard"
                        style={styles.dismissKbBtn}
                        onPress={handleDismissKeyboard}
                      >
                        <Icon name="ChevronDown" size={16} color={theme.colors.foregroundMuted} />
                      </Pressable>
                    </View>
                  )}
                </View>

                {modelPickerOpen ? (
                  <View style={styles.modelPickerBox} testID="vsc-followup-model-picker">
                    <ImeSafeTextInput
                      accessibilityLabel="搜索追问模型"
                      testID="vsc-followup-model-search"
                      style={styles.modelSearchInput}
                      placeholder="搜索模型名称或 ID…"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      initialValue={modelQuery}
                      resetRevision={modelQueryRev}
                      onFocus={onInputFocus}
                      onChangeText={setModelQuery}
                    />
                    {selectedModelObj && selectedModelObj.thinkingLevels.length > 0 ? (
                      <View style={styles.thinkingRow} testID="vsc-followup-thinking-chips">
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-think-default"
                          style={[styles.thinkingChip, !followUpThinking ? styles.thinkingChipActive : null]}
                          onPress={() => {
                            userTouchedFollowUpRef.current = true;
                            userTouchedThinkingRef.current = true;
                            setFollowUpThinking(null);
                            if (editingPending) {
                              schedulePendingEditAutoSave(editingPending, followUpPrompt, followUpModel, null);
                            } else if (activePreservedEditId) {
                              const latest = getMemoryChatDraft(sessionUri);
                              const nextPreserved = preservedEdits.map((pe) =>
                                pe.id === activePreservedEditId
                                  ? { ...pe, thinking: null, savedAt: new Date().toISOString() }
                                  : pe,
                              );
                              setPreservedEdits(nextPreserved);
                              scheduleChatDraftSave(
                                sessionUri,
                                buildChatDraft({ prompt: latest?.prompt ?? "", preservedEdits: nextPreserved }),
                              );
                            } else {
                              scheduleChatDraftSave(sessionUri, buildChatDraft({ thinking: null }));
                            }
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: "600",
                              color: !followUpThinking ? theme.colors.accentForeground : theme.colors.foreground,
                            }}
                          >
                            默认档
                          </Text>
                        </Pressable>
                        {selectedModelObj.thinkingLevels.map((lvl) => {
                          const active = followUpThinking === lvl;
                          return (
                            <Pressable
                              key={lvl}
                              accessibilityRole="button"
                              testID={`vsc-followup-think-${lvl}`}
                              style={[styles.thinkingChip, active ? styles.thinkingChipActive : null]}
                              onPress={() => {
                                userTouchedFollowUpRef.current = true;
                                userTouchedThinkingRef.current = true;
                                setFollowUpThinking(lvl);
                                if (editingPending) {
                                  schedulePendingEditAutoSave(editingPending, followUpPrompt, followUpModel, lvl);
                                } else if (activePreservedEditId) {
                                  const latest = getMemoryChatDraft(sessionUri);
                                  const nextPreserved = preservedEdits.map((pe) =>
                                    pe.id === activePreservedEditId
                                      ? { ...pe, thinking: lvl, savedAt: new Date().toISOString() }
                                      : pe,
                                  );
                                  setPreservedEdits(nextPreserved);
                                  scheduleChatDraftSave(
                                    sessionUri,
                                    buildChatDraft({ prompt: latest?.prompt ?? "", preservedEdits: nextPreserved }),
                                  );
                                } else {
                                  scheduleChatDraftSave(sessionUri, buildChatDraft({ thinking: lvl }));
                                }
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 12,
                                  fontWeight: "600",
                                  color: active ? theme.colors.accentForeground : theme.colors.foreground,
                                }}
                              >
                                {lvl}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : selectedModelObj ? (
                      <Text style={styles.metaText} testID="vsc-followup-thinking-unavailable">
                        当前模型未通过 VS Code Host 暴露可调思考档位（按模型默认执行）。
                      </Text>
                    ) : null}
                    <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={{ maxHeight: 130 }}>
                      {filteredModels.map((m) => {
                        const active = m.id.toLowerCase() === (effectiveFollowUpModelId || "").toLowerCase();
                        return (
                          <Pressable
                            key={m.id}
                            accessibilityRole="button"
                            testID={`vsc-followup-model-opt-${m.id}`}
                            style={[
                              styles.modelItem,
                              active ? { backgroundColor: theme.colors.surface2 } : null,
                            ]}
                            onPress={() => {
                              userTouchedFollowUpRef.current = true;
                              let nextThink: string | null = null;
                              if (m.thinkingLevels.length > 0) {
                                if (followUpThinking && m.thinkingLevels.includes(followUpThinking)) {
                                  nextThink = followUpThinking;
                                } else if (!userTouchedThinkingRef.current) {
                                  const defThink = composeOptionsQuery.data?.defaultThinking?.toLowerCase() ?? null;
                                  if (m.isDefault && defThink && m.thinkingLevels.includes(defThink)) {
                                    nextThink = defThink;
                                  }
                                }
                              }
                              setFollowUpModel(m.id);
                              setFollowUpThinking(nextThink);
                              setModelPickerOpen(false);
                              if (editingPending) {
                                schedulePendingEditAutoSave(editingPending, followUpPrompt, m.id, nextThink);
                              } else if (activePreservedEditId) {
                                const latest = getMemoryChatDraft(sessionUri);
                                const nextPreserved = preservedEdits.map((pe) =>
                                  pe.id === activePreservedEditId
                                    ? { ...pe, model: m.id, thinking: nextThink, savedAt: new Date().toISOString() }
                                    : pe,
                                );
                                setPreservedEdits(nextPreserved);
                                scheduleChatDraftSave(
                                  sessionUri,
                                  buildChatDraft({ prompt: latest?.prompt ?? "", preservedEdits: nextPreserved }),
                                );
                              } else {
                                scheduleChatDraftSave(
                                  sessionUri,
                                  buildChatDraft({ model: m.id, thinking: nextThink }),
                                );
                              }
                            }}
                          >
                            <Text style={styles.btnText} numberOfLines={1}>
                              {m.name} {m.isDefault ? "· 默认" : ""}
                            </Text>
                            <Text style={styles.idChipText} numberOfLines={1}>
                              {m.id}
                              {m.thinkingLevels.length > 0 ? ` · ${m.thinkingLevels.join("/")}` : ""}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                  </View>
                ) : null}

                {chatDraftQuery.isError ? (
                  <View style={styles.alertInfoCard} testID="vsc-draft-load-error">
                    <Text style={styles.btnDangerText}>
                      本地草稿存储读取失败（已有文件未被覆盖）：
                      {chatDraftQuery.error instanceof Error
                        ? chatDraftQuery.error.message
                        : String(chatDraftQuery.error || "未知错误")}
                    </Text>
                  </View>
                ) : null}

                {draftSaveWarning ? (
                  <View style={styles.alertInfoCard} testID="vsc-draft-save-warning">
                    <Text style={styles.btnDangerText}>{draftSaveWarning.message}</Text>
                    {draftSaveWarning.serverDraft ? (
                      <Text style={styles.metaText} numberOfLines={2} testID="vsc-draft-conflict-preview">
                        服务端草稿预览：
                        {draftSaveWarning.serverDraft.prompt?.trim()
                          ? draftSaveWarning.serverDraft.prompt.trim()
                          : draftSaveWarning.serverDraft.preservedEdits?.length
                            ? `（${draftSaveWarning.serverDraft.preservedEdits.length} 条保留草稿）`
                            : "（含待回答问题草稿）"}
                      </Text>
                    ) : null}
                    {draftSaveWarning.kind === "error" ? (
                      <View style={styles.confirmRow}>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-draft-retry-save"
                          style={styles.btn}
                          onPress={handleRetryDraftSave}
                        >
                          <Text style={styles.btnText}>重试保存</Text>
                        </Pressable>
                      </View>
                    ) : confirmingDraftOverwrite ? (
                      <View style={{ gap: 6 }} testID="vsc-draft-overwrite-confirm">
                        <Text style={styles.btnDangerText}>
                          {draftSaveWarning.serverDraft
                            ? "确认用当前本地草稿覆盖服务端草稿？另一端未发送的草稿内容将被永久丢弃，无法恢复。"
                            : "确认以当前本地草稿重新写入磁盘？另一端此前已清空该草稿。"}
                        </Text>
                        <View style={styles.confirmRow}>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-overwrite-yes"
                            style={[styles.btn, styles.btnDangerFill]}
                            onPress={handleConfirmedOverwriteServerDraft}
                          >
                            <Text style={styles.btnPrimaryText}>确认覆盖（丢弃另一端）</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-overwrite-cancel"
                            style={styles.btn}
                            onPress={() => setConfirmingDraftOverwrite(false)}
                          >
                            <Text style={styles.btnText}>取消</Text>
                          </Pressable>
                        </View>
                      </View>
                    ) : (
                      <View style={styles.confirmRow}>
                        {draftSaveWarning.serverDraft ? (
                          <Pressable
                            accessibilityRole="button"
                            testID="vsc-draft-keep-both"
                            style={[styles.btn, styles.btnPrimary]}
                            onPress={handleKeepBothConflictingDrafts}
                          >
                            <Text style={styles.btnPrimaryText}>保留两份草稿</Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-draft-overwrite-ask"
                          style={[styles.btn, styles.btnDanger]}
                          onPress={() => setConfirmingDraftOverwrite(true)}
                        >
                          <Text style={styles.btnDangerText}>覆盖服务端草稿…</Text>
                        </Pressable>
                      </View>
                    )}
                  </View>
                ) : null}

                <ImeSafeTextInput
                  accessibilityLabel="输入追问内容"
                  testID="vsc-followup-input"
                  style={styles.composerInput}
                  multiline
                  placeholder={
                    editingPending
                      ? "修改排队消息内容（已自动保存）…"
                      : isTurnRunning
                        ? "当前轮次运行中：输入后可选择「插队」或「排队」…"
                        : "输入要继续发送给 VS Code 对话的内容…"
                  }
                  placeholderTextColor={theme.colors.foregroundMuted}
                  initialValue={followUpPrompt}
                  resetRevision={followUpResetRev}
                  onSelectionActiveChange={handleFollowUpSelectionActiveChange}
                  onFocus={() => {
                    onInputFocus();
                    setInputFocused(true);
                  }}
                  onBlur={() => {
                    setInputFocused(false);
                  }}
                  onChangeText={(text) => {
                    userTouchedFollowUpRef.current = true;
                    setFollowUpPrompt(text);
                    setDraftRestoredNotice(false);
                    setSendRequestId(createClientRequestId("send"));
                    if (editingPending) {
                      const validThink =
                        selectedModelObj && followUpThinking && selectedModelObj.thinkingLevels.includes(followUpThinking)
                          ? followUpThinking
                          : null;
                      schedulePendingEditAutoSave(editingPending, text, followUpModel, validThink);
                      return;
                    }
                    if (activePreservedEditId) {
                      const latest = getMemoryChatDraft(sessionUri);
                      const nextPreserved = preservedEdits.map((pe) =>
                        pe.id === activePreservedEditId
                          ? { ...pe, text, savedAt: new Date().toISOString() }
                          : pe,
                      );
                      setPreservedEdits(nextPreserved);
                      scheduleChatDraftSave(
                        sessionUri,
                        buildChatDraft({
                          prompt: latest?.prompt ?? "",
                          preservedEdits: nextPreserved,
                          activePreservedEditId,
                        }),
                      );
                      return;
                    }
                    if (text.trim().length === 0 && sourcePending) {
                      setSourcePending(null);
                      setConvertedEditNotice(null);
                      scheduleChatDraftSave(sessionUri, buildChatDraft({ prompt: text, sourcePending: null }));
                      return;
                    }
                    scheduleChatDraftSave(sessionUri, buildChatDraft({ prompt: text }));
                  }}
                />
                {sendError ? <Text style={styles.btnDangerText}>{sendError}</Text> : null}

                {/* Place non-keyboard contextual notices BELOW the TextInput so focusing or
                    long-pressing the input never shifts the TextInput's Y coordinate upward. */}
                {editingPending && !isKeyboardActive ? (
                  <Text style={styles.metaText} testID="vsc-pending-non-atomic-hint">
                    提示：VS Code AHP 1.2 不支持安全原子改写排队消息。保存时不会直接修改原排队项，而是将你的编辑转为追问草稿（自动保存，未自动发送）；若原消息仍在队列中，新追问发送成功后将自动移除原排队项。
                  </Text>
                ) : null}

                {activePreservedEditId && !editingPending && !isKeyboardActive ? (
                  <View style={styles.alertInfoCard} testID="vsc-preserved-edits-banner">
                    <Text style={styles.alertTitle}>正在编辑已保留的追问草稿（未覆盖原追问草稿）</Text>
                    {convertedEditNotice ? (
                      <Text
                        style={styles.alertText}
                        testID={
                          convertedEditNotice.kind === "still_queued"
                            ? "vsc-pending-still-queued-notice"
                            : "vsc-pending-consumed-notice"
                        }
                      >
                        {convertedEditNotice.message}
                      </Text>
                    ) : null}
                    <View style={styles.confirmRow}>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-switch-normal-draft"
                        style={styles.btn}
                        onPress={() => {
                          const latest = getMemoryChatDraft(sessionUri);
                          setActivePreservedEditId(null);
                          setConvertedEditNotice(null);
                          setFollowUpPrompt(latest?.prompt ?? "");
                          setFollowUpModel(latest?.model ?? null);
                          setFollowUpThinking(latest?.thinking ?? null);
                          setFollowUpResetRev((n) => n + 1);
                          persistChatDraftNow(sessionUri, buildChatDraft({ activePreservedEditId: null }));
                        }}
                      >
                        <Text style={styles.btnText}>切回原追问草稿</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        testID="vsc-discard-active-preserved"
                        style={[styles.btn, styles.btnDanger]}
                        onPress={() => {
                          const removedId = activePreservedEditId;
                          const next = preservedEdits.filter((item) => item.id !== removedId);
                          const latest = getMemoryChatDraft(sessionUri);
                          setPreservedEdits(next);
                          setActivePreservedEditId(null);
                          setConvertedEditNotice(null);
                          setFollowUpPrompt(latest?.prompt ?? "");
                          setFollowUpModel(latest?.model ?? null);
                          setFollowUpThinking(latest?.thinking ?? null);
                          setFollowUpResetRev((n) => n + 1);
                          const nextDraft = buildChatDraft({
                            prompt: latest?.prompt ?? "",
                            preservedEdits: next,
                            activePreservedEditId: null,
                          });
                          persistChatDraftNow(
                            sessionUri,
                            isChatDraftNonEmpty(nextDraft) ? nextDraft : null,
                          );
                        }}
                      >
                        <Text style={styles.btnDangerText}>丢弃此恢复草稿</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : convertedEditNotice && !editingPending && !isKeyboardActive ? (
                  <View
                    style={styles.alertInfoCard}
                    testID={
                      convertedEditNotice.kind === "still_queued"
                        ? "vsc-pending-still-queued-notice"
                        : "vsc-pending-consumed-notice"
                    }
                  >
                    <Text style={styles.alertText}>{convertedEditNotice.message}</Text>
                  </View>
                ) : null}

                {!isKeyboardActive ? (
                  <View style={styles.confirmRow}>
                    {editingPending ? (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-pending-save-edit"
                          disabled={!followUpPrompt.trim()}
                          style={[
                            styles.btn,
                            styles.btnPrimary,
                            !followUpPrompt.trim() ? styles.btnDisabled : null,
                          ]}
                          onPress={handleSavePendingEditAsDraft}
                        >
                          <Text style={styles.btnPrimaryText}>保存为追问草稿</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-pending-cancel-edit"
                          style={styles.btn}
                          onPress={() => {
                            const preEdit = preEditNormalDraftRef.current;
                            preEditNormalDraftRef.current = null;
                            setEditingPending(null);
                            setConvertedEditNotice(null);
                            const mem = getMemoryChatDraft(sessionUri);
                            const restoredPrompt = preEdit !== null ? preEdit.prompt : (mem?.prompt ?? "");
                            const restoredModel = preEdit !== null ? preEdit.model : (mem?.model ?? null);
                            const restoredThinking = preEdit !== null ? preEdit.thinking : (mem?.thinking ?? null);
                            const restoredOrigin = preEdit !== null ? preEdit.sourcePending : (mem?.sourcePending ?? null);
                            const restoredPreserved = preEdit !== null ? preEdit.preservedEdits : (mem?.preservedEdits ?? []);
                            setSourcePending(restoredOrigin);
                            setPreservedEdits(restoredPreserved);
                            setActivePreservedEditId(null);
                            setFollowUpPrompt(restoredPrompt);
                            setFollowUpModel(restoredModel);
                            setFollowUpThinking(restoredThinking);
                            userTouchedThinkingRef.current = Boolean(restoredThinking);
                            setFollowUpResetRev((n) => n + 1);
                            if (preEdit !== null) {
                              const restoredDraft = buildChatDraft({
                                prompt: restoredPrompt,
                                model: restoredModel,
                                thinking: restoredThinking,
                                sourcePending: restoredOrigin,
                                preservedEdits: restoredPreserved,
                                activePreservedEditId: null,
                              });
                              persistChatDraftNow(
                                sessionUri,
                                isChatDraftNonEmpty(restoredDraft) ? restoredDraft : null,
                              );
                            }
                          }}
                        >
                          <Text style={styles.btnText}>取消编辑</Text>
                        </Pressable>
                      </>
                    ) : isTurnRunning ? (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-steer"
                          disabled={!followUpPrompt.trim() || sendMutation.isPending}
                          style={[
                            styles.btn,
                            styles.btnWarn,
                            { flex: 1 },
                            !followUpPrompt.trim() || sendMutation.isPending ? styles.btnDisabled : null,
                          ]}
                          onPress={() => {
                            if (!followUpPrompt.trim()) return;
                            setSendError(null);
                            setConfirmingSendMode("steer");
                          }}
                        >
                          <Icon name="Zap" size={14} color={theme.colors.statusWarning} />
                          <Text style={styles.btnText}>
                            {sendMutation.isPending ? "发送中…" : "插队 (Steer)"}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-queue"
                          disabled={!followUpPrompt.trim() || sendMutation.isPending}
                          style={[
                            styles.btn,
                            styles.btnPrimary,
                            { flex: 1 },
                            !followUpPrompt.trim() || sendMutation.isPending ? styles.btnDisabled : null,
                          ]}
                          onPress={() => {
                            if (!followUpPrompt.trim()) return;
                            setSendError(null);
                            setConfirmingSendMode("queue");
                          }}
                        >
                          <Icon name="ListPlus" size={14} color={theme.colors.accentForeground} />
                          <Text style={styles.btnPrimaryText}>
                            {sendMutation.isPending ? "发送中…" : "排队 (Queue)"}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-collapse"
                          style={styles.btn}
                          onPress={() => {
                            setComposerOpen(false);
                            setConfirmingSendMode(null);
                            setModelPickerOpen(false);
                            setSendError(null);
                          }}
                        >
                          <Text style={styles.btnText}>收起</Text>
                        </Pressable>
                      </>
                    ) : (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-next"
                          disabled={!followUpPrompt.trim()}
                          style={[
                            styles.btn,
                            styles.btnPrimary,
                            { flex: 1 },
                            !followUpPrompt.trim() ? styles.btnDisabled : null,
                          ]}
                          onPress={() => {
                            if (!followUpPrompt.trim()) return;
                            setSendError(null);
                            setConfirmingSendMode("send");
                          }}
                        >
                          <Text style={styles.btnPrimaryText}>下一步：确认发送</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          testID="vsc-followup-collapse"
                          style={styles.btn}
                          onPress={() => {
                            setComposerOpen(false);
                            setConfirmingSendMode(null);
                            setModelPickerOpen(false);
                            setSendError(null);
                          }}
                        >
                          <Text style={styles.btnText}>收起</Text>
                        </Pressable>
                      </>
                    )}
                  </View>
                ) : null}
              </View>
            )}
          </View>
        ) : null}
          </>
        )}
        </KeyboardAvoidingView>
    </View>
  );
}

const EMPTY_STAGES: ChatSummary[] = [];

export const REMOVED_PENDING_RETENTION_MS = 10 * 60_000;
const MAX_REMOVED_PENDING_PER_SESSION = 5;

export interface RemovedPendingRecord {
  id: string;
  kind: "steering" | "queued";
  text: string;
  model: string | null;
  thinking: string | null;
  removedAtMs: number;
  source: "manual" | "auto_after_edit";
}

const removedPendingBySession = new Map<string, RemovedPendingRecord[]>();

export function formatPendingPreview80(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const chars = Array.from(normalized);
  if (chars.length <= 80) return normalized;
  return `${chars.slice(0, 80).join("")}…`;
}

function getActiveRemovedPendingRecords(sessionUri: string, nowMs = Date.now()): RemovedPendingRecord[] {
  const existing = removedPendingBySession.get(sessionUri);
  if (!existing || existing.length === 0) return [];
  const active = existing.filter((rec) => nowMs - rec.removedAtMs < REMOVED_PENDING_RETENTION_MS);
  if (active.length === 0) {
    removedPendingBySession.delete(sessionUri);
    return [];
  }
  if (active.length !== existing.length) {
    removedPendingBySession.set(sessionUri, active);
  }
  return active;
}

function recordRemovedPending(sessionUri: string, record: RemovedPendingRecord): RemovedPendingRecord[] {
  const active = getActiveRemovedPendingRecords(sessionUri, record.removedAtMs);
  const next = [
    record,
    ...active.filter((r) => !(r.id === record.id && r.removedAtMs === record.removedAtMs)),
  ].slice(0, MAX_REMOVED_PENDING_PER_SESSION);
  removedPendingBySession.set(sessionUri, next);
  return next;
}

function dismissRemovedPendingRecord(
  sessionUri: string,
  id: string,
  removedAtMs: number,
): RemovedPendingRecord[] {
  const active = getActiveRemovedPendingRecords(sessionUri);
  const next = active.filter((r) => !(r.id === id && r.removedAtMs === removedAtMs));
  if (next.length === 0) {
    removedPendingBySession.delete(sessionUri);
  } else {
    removedPendingBySession.set(sessionUri, next);
  }
  return next;
}

export function clearRemovedPendingRecoveryForTests(): void {
  removedPendingBySession.clear();
}

export function getActiveRemovedPendingRecordsForTests(
  sessionUri: string,
  nowMs?: number,
): RemovedPendingRecord[] {
  return getActiveRemovedPendingRecords(sessionUri, nowMs);
}
