import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  applySentTurnSelectionProvenance,
  answerBridgeInput,
  confirmBridgeToolCall,
  connectWithVersionCheck,
  createBridgeChat,
  deleteBridgeSession,
  fetchBridgeSessions,
  fetchSessionDetail,
  releaseBridgeActiveClient,
  removeBridgePendingMessage,
  sendBridgeFollowUp,
  serializeSessionSummary,
  setBridgeSessionArchived,
  setBridgeSessionPinned,
  setBridgeSessionRead,
  setBridgeSessionTitle,
  stopBridgeChat,
  updateBridgePendingMessage,
  type BridgeSessionDetail,
  type InputNeededRecord,
  type SerializedSessionSummary,
} from "#bridge/commands";
import {
  extractStringOrMarkdown,
  orderSessionsForList,
  resolveTurnSelection,
  type NormalizedTurn,
} from "#bridge/format";
import { inspectWorkspaceFolder } from "./workspace-paths";
import { resolveAttachmentsForSend } from "./attachments";
import {
  BridgeError,
  classifyStatus,
  DEFAULT_MODEL_ID,
  DEFAULT_THINKING_LEVEL,
  extractModelDefaultThinking,
  extractModelThinkingLevels,
  extractModelThinkingPresentation,
  findHostDefaultEligibleModel,
  indexStandaloneRoutingTierParents,
  isModelEligible,
  normalizeDirKey,
  pathBasenameCrossPlatform,
  ROOT_CHANNEL,
  SessionStatus,
  validateModelPolicy,
  vscodeUriToFsPath,
  type AhpChatSummary,
  type AhpModelEntry,
  type AhpSessionSummary,
} from "#bridge/protocol";
import {
  clearSentTurnSelectionCacheForTests,
  getBlockedModels,
  getInFlightReadMutation,
  isHermeticTestRuntime,
  probePhonePushHealth,
  rememberNotificationWatchRunning,
  rememberSentTurnSelection,
  readChatDraft,
  readChatDraftEntry,
  readComposeDraft,
  readComposeDraftEntry,
  readConfig,
  readUiState,
  readUiStateWithStatus,
  resolveSentTurnSelection,
  reconcileHostReadStateOverride,
  resolveStoredSessionPinState,
  updateUiState,
  writeChatDraft,
  writeComposeDraft,
  writeConfig,
  type BridgeConfig,
  type ChatDraftRecord,
  type ComposeDraftRecord,
  type StoredChatDraftEntry,
  type StoredComposeDraftEntry,
} from "#bridge/runtime";
import {
  lookupBatchSessionChatsReadOnly,
  readVscodeModelPreferencesReadOnly,
  type ChatDbRow,
  type VscodeModelPreferences,
} from "#bridge/store";
import { enrichSessionContentActivity } from "#bridge/session-recency";
import {
  answerInputRpc,
  confirmToolRpc,
  createChatRpc,
  deleteSessionRpc,
  editPendingMessageRpc,
  getAgyRunProgressRpc,
  getBridgeSettingsRpc,
  getChatDraftRpc,
  getChatToolDetailsRpc,
  getComposeDraftRpc,
  getComposeOptionsRpc,
  getSessionDetailRpc,
  getUiStateRpc,
  listSessionsRpc,
  releaseActiveClientRpc,
  removePendingMessageRpc,
  renameSessionRpc,
  saveBridgeSettingsRpc,
  saveChatDraftRpc,
  saveComposeDraftRpc,
  saveUiStateRpc,
  searchSessionsRpc,
  sendFollowUpRpc,
  setSessionReadRpc,
  setSessionArchivedRpc,
  setSessionPinnedRpc,
  stopChatRpc,
  type BridgeSettingsPushStatus,
  type BridgeSettingsSnapshot,
  type BridgePushHealth,
  type ChatSummary,
  type FolderOption,
  type InputNeededItem,
  type InputQuestion,
  type InputQuestionKind,
  type InputQuestionOption,
  type ModelCatalogStatus,
  type ModelOption,
  type PendingMessageOrigin,
  type PlanReviewInfo,
  type SendReceipt,
  type SessionDetail,
  type SessionSummary,
  type SessionUsage,
  type ShellAuthInfo,
  type ToolCall,
  type ToolConfirmOption,
  type Turn,
} from "../shared/contracts";
import {
  computeSessionOngoing,
  deriveSubmissionIds,
  hashPendingMessageText,
  resolveEffectiveSessionReadState,
} from "../shared/formatters";
import {
  buildSameFolderActiveSessionCounts,
  cancelTurnWatchdog,
  collectListExactAgyClaims,
  computeNextWatchdogDelayMs,
  countSameFolderActiveSessions,
  emitChatMutationChange,
  emitFailureAckChange,
  emitPendingMessageChange,
  emitPinStateChange,
  emitReadStateChange,
  evaluateDetailHealth,
  evaluateSummaryHealth,
  getAgyRunsDir,
  getExcludedAgyRunIdsFromClaims,
  isValidAgyRunId,
  markUserStoppedSession,
  notifyFinalTurnCompleteWithDiagnostic,
  notifyHealthTransitionWithDiagnostic,
  notifyInputNeededWithDiagnostic,
  readAgyRunProgressById,
  resolveSafeAgyRunDir,
  scanRecentAgyRuns,
  scheduleTurnWatchdog,
  stripClaimedAgyFromCachedSessionHealth,
  syncAcknowledgedFailureInHealthCache,
  type HealthEvalOptions,
  type HealthNotifyDiagnostic,
  type TurnWatchdogOptions,
  type TurnWatchdogStepOutcome,
} from "./health-monitor";
import { resolveBatchSessionIdentityIds, type AgyReadOptions } from "./agy-runs";
import {
  clearLiveChatDetailCache,
  compactChatDetailForTransport,
  rememberLiveChatDetail,
  readCachedTurnToolCalls,
} from "./live-detail-cache";
import { getCachedInputAttentionList } from "./input-attention-cache";
import { searchSessionContent } from "./session-search-index";

const DEDUPE_TTL_MS = 90_000;
const DEDUPE_MAX_ENTRIES = 100;

function reportSlowSummaryMapPhase(phase: string, startedAtMs: number): void {
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  if (durationMs >= 500) {
    console.warn(
      `[vscode-chat-bridge] summary_map_slow phase=${phase} duration_ms=${durationMs}`,
    );
  }
}

interface DedupeEntry<T> {
  createdAtMs: number;
  value?: T;
  promise?: Promise<T>;
}

interface SendDedupeEntry extends DedupeEntry<RpcOutput<typeof sendFollowUpRpc>> {
  sessionUri: string;
  resolvedSessionUri?: string | null;
  requestedChatUri: string | null;
  chatUri: string | null;
  isDefaultChat?: boolean;
  mode: "send" | "steer" | "queue";
  promptHash: string;
  replacePendingKey: string | null;
  clientTurnId: string;
  clientPendingId: string;
  uncertain?: {
    turnId: string;
    pendingId: string;
    mode: "turn" | "steering" | "queued";
    message: string;
    replacePending?: RpcInput<typeof sendFollowUpRpc>["replacePending"];
  };
}

function buildReplacePendingKey(
  rp: RpcInput<typeof sendFollowUpRpc>["replacePending"],
): string | null {
  if (!rp) return null;
  return `${rp.kind}:${rp.id.trim()}:${rp.expectedTextHash.trim().toLowerCase()}`;
}

function isMatchingSendDedupeEntry(
  existing: SendDedupeEntry,
  req: {
    sessionUri: string;
    requestedChatUri: string | null;
    mode: "send" | "steer" | "queue";
    promptHash: string;
    replacePendingKey: string | null;
    explicitTurnId: string | null;
    explicitPendingId: string | null;
  },
): boolean {
  const sessionMatches =
    existing.sessionUri === req.sessionUri ||
    (Boolean(existing.resolvedSessionUri) && existing.resolvedSessionUri === req.sessionUri) ||
    (Boolean(existing.value?.resource) && existing.value!.resource === req.sessionUri);
  if (!sessionMatches) return false;

  const chatMatches =
    req.requestedChatUri === null
      ? existing.requestedChatUri === null || existing.isDefaultChat === true
      : existing.chatUri !== null
        ? existing.chatUri === req.requestedChatUri
        : existing.requestedChatUri === req.requestedChatUri;
  if (!chatMatches) return false;

  if (existing.mode !== req.mode) return false;
  if (existing.promptHash !== req.promptHash) return false;
  if (req.replacePendingKey !== null && existing.replacePendingKey !== req.replacePendingKey) {
    return false;
  }
  if (req.explicitTurnId && existing.clientTurnId !== req.explicitTurnId) return false;
  if (req.explicitPendingId && existing.clientPendingId !== req.explicitPendingId) return false;
  return true;
}

function tagDefiniteSendError(err: unknown): unknown {
  if (err instanceof BridgeError) {
    if (err.code === "SEND_ACCEPTANCE_UNCERTAIN") return err;
    const rawDetails =
      err.details && typeof err.details === "object" && !Array.isArray(err.details)
        ? (err.details as Record<string, unknown>)
        : {};
    const sendPhase =
      typeof rawDetails.sendPhase === "string" && rawDetails.sendPhase.trim()
        ? rawDetails.sendPhase.trim().toLowerCase()
        : err.code === "ACTION_REJECTED"
          ? "rejected"
          : "pre_dispatch";
    err.details = {
      ...rawDetails,
      sendPhase,
      ...(sendPhase === "pre_dispatch" ? { dispatched: false } : {}),
    };
    if (sendPhase === "rejected") {
      if (!/\[ACTION_REJECTED\]/i.test(err.message)) {
        err.message = `${err.message} [ACTION_REJECTED]`;
      }
    } else if (sendPhase === "pre_dispatch") {
      if (!/\[PRE_DISPATCH(?::[A-Z0-9_-]+)?\]/i.test(err.message)) {
        const safeCode = (err.code || "BRIDGE_ERROR").replace(/[^A-Za-z0-9_-]/g, "_").toUpperCase();
        err.message = `${err.message} [PRE_DISPATCH:${safeCode}]`;
      }
    }
    return err;
  }
  if (err instanceof Error && (err as { sendPhase?: unknown }).sendPhase === "pre_dispatch") {
    if (!/\[PRE_DISPATCH(?::[A-Z0-9_-]+)?\]/i.test(err.message)) {
      err.message = `${err.message} [PRE_DISPATCH:ERROR]`;
    }
  }
  return err;
}

const createDedupe = new Map<string, DedupeEntry<RpcOutput<typeof createChatRpc>>>();
const sendDedupe = new Map<string, SendDedupeEntry>();
const editPendingDedupe = new Map<string, DedupeEntry<RpcOutput<typeof editPendingMessageRpc>>>();
const removePendingDedupe = new Map<string, DedupeEntry<RpcOutput<typeof removePendingMessageRpc>>>();
const answerDedupe = new Map<string, DedupeEntry<RpcOutput<typeof answerInputRpc>>>();
const confirmDedupe = new Map<string, DedupeEntry<RpcOutput<typeof confirmToolRpc>>>();

function emitFollowUpMutationChange(
  input: RpcInput<typeof sendFollowUpRpc>,
  result: {
    resource: string;
    chatUri: string;
    turnId: string;
    pendingId?: string | null;
    mode?: string;
    model: string;
    thinking: string | null;
  },
  prompt = input.prompt,
): void {
  const chatUri = result.chatUri || input.chatUri || null;
  if (result.mode !== "queued" && result.mode !== "steering" && result.turnId) {
    emitChatMutationChange({
      kind: "turn-started",
      sessionUri: result.resource || input.sessionUri,
      chatUri,
      turnId: result.turnId,
      prompt,
      model: result.model || null,
      thinking: result.thinking ?? null,
    });
    return;
  }
  emitChatMutationChange({
    kind: "refresh",
    sessionUri: result.resource || input.sessionUri,
    chatUri,
    reason: "send",
  });
}

function emitAnswerMutationChange(
  input: RpcInput<typeof answerInputRpc>,
  result: RpcOutput<typeof answerInputRpc>,
): void {
  emitChatMutationChange({
    kind: "input-completed",
    sessionUri: result.resource || input.sessionUri,
    chatUri: result.chatUri || input.chatUri || null,
    inputRequestId: result.inputRequestId || input.inputRequestId,
  });
}

function emitConfirmMutationChange(
  input: RpcInput<typeof confirmToolRpc>,
  result: RpcOutput<typeof confirmToolRpc>,
): void {
  emitChatMutationChange({
    kind: "tool-confirmed",
    sessionUri: result.resource || input.sessionUri,
    chatUri: result.chatUri || input.chatUri || null,
    turnId: result.turnId || input.turnId,
    toolCallId: result.toolCallId || input.toolCallId,
    approved: result.approved,
    isResultConfirmation: input.isResultConfirmation === true,
  });
}

interface DraftWriteMeta {
  ms: number;
  revision: number | null;
  clientId: string | null;
  updatedAt: string | null;
  tombstone: boolean;
}

let lastComposeDraftWriteMeta: DraftWriteMeta | null = null;
const lastChatDraftWriteMeta = new Map<string, DraftWriteMeta>();
const MAX_CHAT_DRAFT_WRITE_META_ENTRIES = 256;

function recordLastChatDraftWriteMeta(key: string, meta: DraftWriteMeta): void {
  lastChatDraftWriteMeta.delete(key);
  lastChatDraftWriteMeta.set(key, meta);
  while (lastChatDraftWriteMeta.size > MAX_CHAT_DRAFT_WRITE_META_ENTRIES) {
    const oldest = lastChatDraftWriteMeta.keys().next().value;
    if (oldest === undefined) break;
    lastChatDraftWriteMeta.delete(oldest);
  }
}

function safeTruncateText(raw: string, maxUnits: number): string {
  if (raw.length <= maxUnits) return raw;
  let end = maxUnits;
  const lastCode = raw.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return raw.slice(0, Math.max(0, end));
}

function pruneDedupe<T>(map: Map<string, DedupeEntry<T>>, nowMs = Date.now()): void {
  for (const [key, entry] of map.entries()) {
    if (!entry.promise && nowMs - entry.createdAtMs > DEDUPE_TTL_MS) {
      map.delete(key);
    }
  }
  while (map.size > DEDUPE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function clearServerDedupeState(): void {
  createDedupe.clear();
  sendDedupe.clear();
  editPendingDedupe.clear();
  removePendingDedupe.clear();
  answerDedupe.clear();
  confirmDedupe.clear();
  lastComposeDraftWriteMeta = null;
  lastChatDraftWriteMeta.clear();
  clearSentTurnSelectionCacheForTests();
  clearLiveChatDetailCache();
}

export function resolveSentTurnRequestedModel(
  sessionUri: string,
  turnId: string | null | undefined,
  hostRequestedModel: string | null | undefined,
  context?: {
    chatUri?: string | null;
    turnStartedAt?: string | null;
    userText?: string | null;
  },
): string | null {
  if (!turnId) return hostRequestedModel?.trim() || null;
  const recorded = resolveSentTurnSelection({
    sessionUri,
    turnId,
    chatUri: context?.chatUri,
    turnStartedAt: context?.turnStartedAt,
    userText: context?.userText,
  });
  if (recorded?.model) return recorded.model;
  return hostRequestedModel?.trim() || null;
}

export function resolveSentTurnRequestedThinking(
  sessionUri: string,
  turnId: string | null | undefined,
  context?: {
    chatUri?: string | null;
    turnStartedAt?: string | null;
    userText?: string | null;
  },
): Pick<Turn, "requestedThinking" | "requestedThinkingSource"> {
  if (!turnId) return {};
  const recorded = resolveSentTurnSelection({
    sessionUri,
    turnId,
    chatUri: context?.chatUri,
    turnStartedAt: context?.turnStartedAt,
    userText: context?.userText,
  });
  if (!recorded?.thinking) return {};
  return {
    requestedThinking: recorded.thinking,
    requestedThinkingSource: recorded.thinkingExplicit ? "explicit" : "default",
  };
}

const VALID_QUESTION_KINDS = new Set<InputQuestionKind>([
  "single-select",
  "multi-select",
  "text",
  "boolean",
  "number",
  "integer",
]);

function normalizeQuestionKind(raw: unknown, hasOptions: boolean): InputQuestionKind {
  if (typeof raw === "string" && VALID_QUESTION_KINDS.has(raw as InputQuestionKind)) {
    return raw as InputQuestionKind;
  }
  return hasOptions ? "single-select" : "text";
}

function formatToolInputPreview(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? safeTruncateText(trimmed, 4000) : null;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.uri === "string" && rec.uri.trim()) {
      return rec.uri.trim();
    }
    try {
      const text = JSON.stringify(raw, null, 2);
      return safeTruncateText(text, 4000);
    } catch {
      return null;
    }
  }
  return null;
}

function nonEmptyMarkdown(val: unknown): string | null {
  const s = extractStringOrMarkdown(val).replace(/\r\n/g, "\n").trim();
  return s ? s : null;
}

/**
 * Mirrors VS Code 1.147's question heading + description extraction (`K6n`):
 * - If both `title` and `message` exist and differ -> `title` is heading, `message` (+ `description`) is Markdown description.
 * - If `title` is absent and `message` has multiple lines -> first non-empty line is heading, remaining lines (+ `description`) are Markdown description.
 * - Otherwise `description` holds `q.description` if present.
 */
function splitQuestionHeadingAndDescription(
  rawTitle: string | null,
  rawMessage: string | null,
  rawDescription: string | null,
  fallbackLabel: string,
): { title: string | null; message: string; description: string | null } {
  if (rawTitle && rawMessage && rawTitle !== rawMessage) {
    const descParts = [rawMessage, rawDescription].filter((s): s is string => Boolean(s && s !== rawTitle));
    return {
      title: rawTitle,
      message: rawTitle,
      description: descParts.length > 0 ? descParts.join("\n\n") : null,
    };
  }
  if (!rawTitle && rawMessage && rawMessage.includes("\n")) {
    const lines = rawMessage.split("\n");
    const firstIdx = lines.findIndex((l) => l.trim().length > 0);
    if (firstIdx >= 0) {
      const heading = lines[firstIdx].trim();
      const rest = lines.slice(firstIdx + 1).join("\n").trim();
      const descParts = [rest, rawDescription].filter((s): s is string => Boolean(s));
      return {
        title: null,
        message: heading,
        description: descParts.length > 0 ? descParts.join("\n\n") : null,
      };
    }
  }
  return {
    title: rawTitle,
    message: rawMessage || rawTitle || fallbackLabel,
    description: rawDescription,
  };
}

export function describeInputNeeded(
  req: InputNeededRecord,
  fallbackChatUri: string | null = null,
): InputNeededItem {
  const chatUri = typeof req.chat === "string" && req.chat ? req.chat : fallbackChatUri;

  if (req.kind === "toolConfirmation") {
    const tc = req.toolCall as Record<string, unknown> | undefined;
    const toolName = (typeof tc?.toolName === "string" && tc.toolName) || (typeof tc?.displayName === "string" && tc.displayName) || "tool";
    const toolDisplayName = (typeof tc?.displayName === "string" && tc.displayName) || (typeof tc?.toolName === "string" && tc.toolName) || "工具";
    const confirmationTitle = nonEmptyMarkdown(tc?.confirmationTitle);
    const confirmationMessage = nonEmptyMarkdown(tc?.confirmationMessage ?? tc?.message);
    const invocationMessage = nonEmptyMarkdown(tc?.invocationMessage);
    const disclaimer = nonEmptyMarkdown(tc?.disclaimer);
    const riskAssessment = nonEmptyMarkdown(tc?.riskAssessment);
    const rawCommandLine = typeof tc?.commandLine === "string" ? tc.commandLine : null;
    const toolInput = formatToolInputPreview(tc?.toolInput) || (rawCommandLine?.trim() ? rawCommandLine.trim() : null);
    const isResultConfirmation = tc?.status === "pending-result-confirmation";
    const toolCallId = typeof tc?.toolCallId === "string" ? tc.toolCallId : null;
    const turnId = typeof req.turnId === "string" ? req.turnId : null;
    const optionSource = Array.isArray(tc?.options) ? tc?.options : tc?.confirmationOptions;
    const rawOptions = Array.isArray(optionSource) ? (optionSource as Array<Record<string, unknown>>) : [];
    const toolOptions: ToolConfirmOption[] = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object" && typeof o.id === "string"))
      .map((o) => ({
        id: String(o.id),
        label: typeof o.label === "string" && o.label.trim() ? o.label.trim() : String(o.id),
        description: nonEmptyMarkdown(o.description),
        kind: typeof o.kind === "string" ? o.kind : null,
      }));
    const id =
      (typeof req.id === "string" && req.id) ||
      `toolConfirmation:${chatUri || ""}:${turnId || ""}:${toolCallId || toolName}`;
    const summaryTitle = confirmationTitle || invocationMessage || toolDisplayName;
    return {
      id,
      kind: "toolConfirmation",
      chatUri,
      label: isResultConfirmation ? `待确认工具结果：${summaryTitle}` : `待确认工具：${summaryTitle}`,
      turnId,
      toolCallId,
      toolName,
      toolDisplayName,
      toolInput,
      confirmationTitle,
      confirmationMessage,
      invocationMessage,
      disclaimer,
      riskAssessment,
      isResultConfirmation,
      toolOptions: toolOptions.length > 0 ? toolOptions : undefined,
    };
  }

  if (req.kind === "chatInput") {
    const r = req.request as Record<string, unknown> | undefined;
    const requestId = typeof r?.id === "string" && r.id ? r.id : null;
    const rawQuestions = Array.isArray(r?.questions) ? (r.questions as Array<Record<string, unknown>>) : [];
    const questions: InputQuestion[] = rawQuestions.map((q, idx) => {
      const rawOpts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
      const options: InputQuestionOption[] = rawOpts
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
        .map((o, oIdx) => {
          const optId = typeof o.id === "string" && o.id ? o.id : (typeof o.label === "string" ? o.label : `opt-${oIdx}`);
          const optLabel = typeof o.label === "string" && o.label.trim() ? o.label.trim() : optId;
          return {
            id: optId,
            label: optLabel,
            description: nonEmptyMarkdown(o.description),
          };
        });
      const kind = normalizeQuestionKind(q.kind, options.length > 0);
      const qid = typeof q.id === "string" && q.id ? q.id : `q-${idx}`;
      const split = splitQuestionHeadingAndDescription(
        nonEmptyMarkdown(q.title),
        nonEmptyMarkdown(q.message),
        nonEmptyMarkdown(q.description),
        `问题 ${idx + 1}`,
      );
      return {
        id: qid,
        kind,
        title: split.title,
        message: split.message,
        description: split.description,
        required: typeof q.required === "boolean" ? q.required : undefined,
        allowFreeformInput: typeof q.allowFreeformInput === "boolean" ? q.allowFreeformInput : undefined,
        options: options.length > 0 ? options : undefined,
        defaultValue:
          typeof q.defaultValue === "string" || typeof q.defaultValue === "number" || typeof q.defaultValue === "boolean"
            ? q.defaultValue
            : null,
      };
    });
    const reqTitle = nonEmptyMarkdown(r?.title);
    const reqMessage = nonEmptyMarkdown(r?.message);
    const reqDescription = nonEmptyMarkdown(r?.description ?? r?.subtitle);
    const reqUrl = typeof r?.url === "string" && r.url.trim() ? r.url.trim() : null;

    let planReview: PlanReviewInfo | null = null;
    if (r?.planReview && typeof r.planReview === "object") {
      const pr = r.planReview as Record<string, unknown>;
      const prContent = nonEmptyMarkdown(pr.content);
      if (prContent) {
        planReview = {
          title: nonEmptyMarkdown(pr.title),
          content: prContent,
          planUri: typeof pr.planUri === "string" && pr.planUri.trim() ? pr.planUri.trim() : null,
        };
      }
    }

    let shellAuth: ShellAuthInfo | null = null;
    const reqMeta = r?._meta && typeof r._meta === "object" ? (r._meta as Record<string, unknown>) : null;
    const rawShellAuth = reqMeta?.["vscode.shellAuthentication"] ?? r?.shellAuthentication;
    if (rawShellAuth && typeof rawShellAuth === "object") {
      const sa = rawShellAuth as Record<string, unknown>;
      const program = typeof sa.program === "string" && sa.program.trim() ? sa.program.trim() : null;
      const prompt = typeof sa.prompt === "string" && sa.prompt.trim() ? sa.prompt.trim() : null;
      const command = typeof sa.command === "string" && sa.command.trim() ? sa.command.trim() : null;
      if (program || prompt || command) {
        shellAuth = { program, prompt, command };
      }
    }

    const headline = reqTitle || reqMessage?.split("\n")[0] || questions[0]?.message || planReview?.title || "需要回答问题";
    const id =
      (typeof req.id === "string" && req.id) ||
      `chatInput:${chatUri || ""}:${requestId || safeTruncateText(headline, 24)}`;
    return {
      id,
      kind: "chatInput",
      chatUri,
      label: `待回答：${headline}`,
      requestId,
      title: reqTitle,
      message: reqMessage,
      description: reqDescription,
      url: reqUrl,
      planReview,
      shellAuth,
      questions,
    };
  }

  if (req.kind === "toolAuthentication" || req.kind === "authRequired") {
    const tc = req.toolCall;
    const tool = tc?.displayName || tc?.toolName || "MCP 工具";
    const turnId = typeof req.turnId === "string" ? req.turnId : "";
    const id =
      (typeof req.id === "string" && req.id) ||
      `toolAuthentication:${chatUri || ""}:${turnId}:${tc?.toolCallId || tool}`;
    return {
      id,
      kind: "toolAuthentication",
      chatUri,
      label: `需要电脑端完成工具授权：${tool}`,
      turnId: turnId || null,
      toolCallId: tc?.toolCallId || null,
      toolName: tc?.toolName || null,
      toolDisplayName: tool,
    };
  }

  const fallbackKind = req.kind || "other";
  const id = (typeof req.id === "string" && req.id) || `other:${chatUri || ""}:${fallbackKind}`;
  return {
    id,
    kind: "other",
    chatUri,
    label: `需要电脑端交互（${fallbackKind}）`,
  };
}

export function mapChatSummary(chat: AhpChatSummary, defaultChatUri: string | null = null): ChatSummary {
  const st = classifyStatus(chat.status);
  const origin = chat.origin;
  return {
    resource: chat.resource,
    title: chat.title?.trim() || "(默认对话)",
    status: chat.status ?? 0,
    statusKey: st.key,
    statusLabel: st.word,
    isRead: st.isRead,
    isArchived: st.isArchived,
    modifiedAt: chat.modifiedAt ?? null,
    isDefault: Boolean(defaultChatUri && chat.resource === defaultChatUri),
    interactivity: typeof chat.interactivity === "string" ? chat.interactivity : null,
    originKind: typeof origin?.kind === "string" ? origin.kind : null,
    parentChat:
      (typeof origin?.chat === "string" && origin.chat) ||
      (typeof origin?.parentChat === "string" && origin.parentChat) ||
      null,
    toolCallId: typeof origin?.toolCallId === "string" ? origin.toolCallId : null,
  };
}

export function computeSessionUsage(turns: readonly Turn[]): SessionUsage | null {
  let latestSessionCredits: number | null = null;
  let sumTurnCredits = 0;
  let anyTurnCredits = false;
  let totalIn = 0;
  let totalOut = 0;
  let totalCache = 0;
  let anyTokens = false;
  let totalCost = 0;
  let anyCost = false;

  for (const t of turns) {
    const u = t.usage;
    if (!u) continue;
    if (typeof u.sessionCredits === "number" && Number.isFinite(u.sessionCredits)) {
      latestSessionCredits = u.sessionCredits;
    }
    if (typeof u.credits === "number" && Number.isFinite(u.credits)) {
      sumTurnCredits += u.credits;
      anyTurnCredits = true;
    }
    if (typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens)) {
      totalIn += u.inputTokens;
      anyTokens = true;
    }
    if (typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens)) {
      totalOut += u.outputTokens;
      anyTokens = true;
    }
    if (typeof u.cacheReadTokens === "number" && Number.isFinite(u.cacheReadTokens)) {
      totalCache += u.cacheReadTokens;
      anyTokens = true;
    }
    if (typeof u.cost === "number" && Number.isFinite(u.cost)) {
      totalCost += u.cost;
      anyCost = true;
    }
  }

  // VS Code sometimes reports sessionTotalNanoAiu = 0 on a billed turn; a session
  // total can never be below the sum of its turns, so take the larger value.
  const totalCredits =
    latestSessionCredits === null && !anyTurnCredits
      ? null
      : Math.round(Math.max(latestSessionCredits ?? 0, anyTurnCredits ? sumTurnCredits : 0) * 1000) / 1000;

  if (totalCredits === null && !anyTokens && !anyCost) return null;

  return {
    totalCredits,
    totalInputTokens: anyTokens ? totalIn : null,
    totalOutputTokens: anyTokens ? totalOut : null,
    totalCacheReadTokens: anyTokens ? totalCache : null,
    totalCost: anyCost ? totalCost : null,
    hasCredits: totalCredits !== null,
  };
}

function buildBaseSessionSummary(
  s: SerializedSessionSummary,
  uiState = readUiState(),
  opts?: { authoritativeHost?: boolean },
): SessionSummary {
  const st = classifyStatus(s.status);
  const defaultChat = s.defaultChat ?? null;
  const chats = (s.chats || []).map((c) => mapChatSummary(c, defaultChat));
  const modifiedAt = s.modifiedAt ?? null;
  const authoritativeHost = opts?.authoritativeHost === true;
  const inFlight = getInFlightReadMutation(s.resource);
  const ov = uiState?.readStateOverrides?.[s.resource] ?? null;
  const isRead = resolveEffectiveSessionReadState({
    hostStatusBits: s.status ?? 0,
    modifiedAt,
    override: ov,
    authoritativeHost,
    inFlightIsRead: inFlight ? inFlight.targetIsRead : null,
  });
  if (authoritativeHost && !inFlight && ov && ov.isRead !== isRead) {
    reconcileHostReadStateOverride(s.resource, isRead, modifiedAt);
  }
  const hostPinState = new Set(
    s.isPinned ? [s.resource] : [],
  );
  const pinState = resolveStoredSessionPinState(
    s.resource,
    hostPinState,
    uiState,
  );
  return {
    resource: s.resource,
    defaultChat,
    title: s.title?.trim() || "(未命名对话)",
    provider: s.provider || "copilotcli",
    status: s.status ?? 0,
    statusKey: st.key,
    statusLabel: st.word,
    active: computeSessionOngoing({ statusKey: st.key, chats }),
    isRead,
    isArchived: st.isArchived,
    isPinned: pinState.isPinned,
    pinSource: pinState.pinSource ?? s.pinSource ?? null,
    folder: s.folder || "(workspaceless)",
    folderName: s.folderName ?? null,
    workspaceless: s.workspaceless,
    workingDirectories: s.workingDirectories || [],
    chatCount: s.chatCount,
    chats,
    model: s.model ?? null,
    ...(s.modelSource ? { modelSource: s.modelSource } : {}),
    external: s.external,
    createdAt: s.createdAt ?? null,
    modifiedAt,
    contentActivityAt:
      s.contentActivityAt ??
      modifiedAt ??
      s.createdAt ??
      null,
  };
}

export function mapSessionSummary(
  s: SerializedSessionSummary,
  agyRuns = scanRecentAgyRuns(),
  nowMs?: number,
  excludedAgyRunIds?: ReadonlySet<string>,
  opts?: { authoritativeHost?: boolean },
): SessionSummary {
  const base = buildBaseSessionSummary(s, readUiState(), opts);
  const health = evaluateSummaryHealth(base, {
    agyRuns,
    ...(typeof nowMs === "number" ? { nowMs } : {}),
    ...(excludedAgyRunIds ? { excludedAgyRunIds } : {}),
  });
  const active = computeSessionOngoing({
    statusKey: base.statusKey,
    chats: base.chats,
    health,
  });
  return health ? { ...base, active, health } : { ...base, active };
}

export function mapSessionSummariesWithClaims(
  rawSessions: readonly SerializedSessionSummary[],
  agyRuns = scanRecentAgyRuns(),
  nowMs = Date.now(),
  opts?: { authoritativeHost?: boolean },
): SessionSummary[] {
  let phaseStartedAtMs = Date.now();
  const uiState = readUiState();
  reportSlowSummaryMapPhase("ui-state", phaseStartedAtMs);
  phaseStartedAtMs = Date.now();
  const bases = rawSessions.map((s) => buildBaseSessionSummary(s, uiState, opts));
  reportSlowSummaryMapPhase("base", phaseStartedAtMs);
  phaseStartedAtMs = Date.now();
  const sessionIdsByUri = resolveBatchSessionIdentityIds(
    bases.map((base) => base.resource),
  );
  reportSlowSummaryMapPhase("identity", phaseStartedAtMs);
  phaseStartedAtMs = Date.now();
  const claims = collectListExactAgyClaims(bases, agyRuns, nowMs, {
    sessionIdsByUri,
  });
  reportSlowSummaryMapPhase("claims", phaseStartedAtMs);
  phaseStartedAtMs = Date.now();
  const sameFolderActiveCounts = buildSameFolderActiveSessionCounts(bases, nowMs);
  reportSlowSummaryMapPhase("folder-counts", phaseStartedAtMs);
  phaseStartedAtMs = Date.now();
  const mapped = bases.map((base) => {
    const excludedAgyRunIds = getExcludedAgyRunIdsFromClaims(claims, base.resource);
    const sameFolderKey =
      base.workspaceless || !base.folder || base.folder === "(workspaceless)"
        ? ""
        : normalizeDirKey(base.folder);
    const sameFolderActiveSessionCount = sameFolderKey
      ? sameFolderActiveCounts.get(sameFolderKey) ?? 1
      : 1;
    const health = evaluateSummaryHealth(base, {
      agyRuns,
      nowMs,
      excludedAgyRunIds,
      sameFolderActiveSessionCount,
      sessionIdentityIds: sessionIdsByUri.get(base.resource) ?? [],
    });
    const active = computeSessionOngoing({
      statusKey: base.statusKey,
      chats: base.chats,
      health,
    });
    return health ? { ...base, active, health } : { ...base, active };
  });
  reportSlowSummaryMapPhase("health-map", phaseStartedAtMs);
  return mapped;
}

export function reconcileListWeakAgyMatches(
  sessions: SessionSummary[],
  agyRuns: ReturnType<typeof scanRecentAgyRuns>,
  nowMs = Date.now(),
): SessionSummary[] {
  const claims = collectListExactAgyClaims(sessions, agyRuns, nowMs);
  if (claims.size === 0) return sessions;
  let changed = false;
  const reconciled = sessions.map((s) => {
    const attached = s.health?.agyRun;
    if (!attached) return s;
    const isReconcilable =
      attached.matchConfidence === "weak" || attached.matchReason === "background_work_dir";
    if (!isReconcilable) return s;
    const excluded = getExcludedAgyRunIdsFromClaims(claims, s.resource);
    const isClaimedElsewhere =
      excluded.has(attached.runId) ||
      Boolean(attached.parentRunId && excluded.has(attached.parentRunId));
    if (!isClaimedElsewhere) return s;
    changed = true;
    stripClaimedAgyFromCachedSessionHealth(s.resource, attached.runId);
    if (
      attached.matchConfidence === "weak" &&
      s.health &&
      s.health.state !== "healthy" &&
      s.health.state !== "delegated_running"
    ) {
      const strippedHealth = { ...s.health, agyRun: null };
      const active = computeSessionOngoing({
        statusKey: s.statusKey,
        chats: s.chats,
        health: strippedHealth,
      });
      return { ...s, active, health: strippedHealth };
    }
    const sameFolderActiveSessionCount = countSameFolderActiveSessions(sessions, s);
    const nextHealth = evaluateSummaryHealth(s, {
      agyRuns,
      nowMs,
      excludedAgyRunIds: excluded,
      sameFolderActiveSessionCount,
    });
    const active = computeSessionOngoing({
      statusKey: s.statusKey,
      chats: s.chats,
      health: nextHealth,
    });
    if (nextHealth) return { ...s, active, health: nextHealth };
    const { health: _drop, ...withoutHealth } = s;
    return { ...withoutHealth, active };
  });
  return changed ? reconciled : sessions;
}

export function mapNormalizedToolCall(tc: {
  id?: string;
  name?: string;
  displayName?: string;
  arg?: string;
  status?: string;
  contributorKind?: string | null;
  contributorClientId?: string | null;
  errorMessage?: string | null;
  filePath?: string | null;
  filePaths?: string[];
  lineStart?: number | null;
  lineEnd?: number | null;
  detail?: string | null;
}): ToolCall {
  const arg = tc.arg || "";
  const filePath =
    typeof tc.filePath === "string" && tc.filePath.trim() ? tc.filePath.trim() : undefined;
  const lineStart =
    typeof tc.lineStart === "number" && Number.isSafeInteger(tc.lineStart) && tc.lineStart > 0
      ? tc.lineStart
      : undefined;
  const lineEnd =
    lineStart !== undefined &&
    typeof tc.lineEnd === "number" &&
    Number.isSafeInteger(tc.lineEnd) &&
    tc.lineEnd >= lineStart
      ? tc.lineEnd
      : undefined;
  const rawDetail = typeof tc.detail === "string" ? tc.detail.trim() : "";
  const detail = rawDetail && rawDetail !== arg ? rawDetail : undefined;
  return {
    id: tc.id || "",
    name: tc.name || "tool",
    displayName: tc.displayName || tc.name || "tool",
    arg,
    status: tc.status || "completed",
    contributorKind: tc.contributorKind ?? null,
    contributorClientId: tc.contributorClientId ?? null,
    errorMessage: tc.errorMessage ?? null,
    ...(filePath ? { filePath } : {}),
    ...(Array.isArray(tc.filePaths) && tc.filePaths.length > 0
      ? {
          filePaths: [...new Set(tc.filePaths.map((p) => String(p).trim()).filter(Boolean))].slice(
            0,
            32,
          ),
        }
      : {}),
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function mapNormalizedTurn(
  sessionUri: string,
  chatUri: string | null,
  rawTurn: NormalizedTurn,
  turnNumber: number,
): Turn {
  const t = applySentTurnSelectionProvenance(sessionUri, rawTurn, chatUri);
  return {
    id: t.id,
    turnNumber,
    startedAt: t.startedAt ?? null,
    completedAt: t.completedAt ?? null,
    userText: t.userText || "",
    model: t.model ?? null,
    requestedModel: t.requestedModel ?? null,
    requestedThinking: t.requestedThinking ?? null,
    requestedThinkingSource: t.requestedThinkingSource,
    thinking: t.thinking ?? null,
    thinkingSource: t.thinkingSource ?? "host_unexposed",
    usage: t.usage ?? null,
    toolCalls: (t.toolCalls || []).map(mapNormalizedToolCall),
    assistantParts: t.assistantParts || [],
    reasoningParts: t.reasoningParts && t.reasoningParts.length > 0 ? t.reasoningParts : undefined,
    agyRunIds: t.agyRunIds && t.agyRunIds.length > 0 ? t.agyRunIds : undefined,
    finalAssistantText: t.finalAssistantText || "",
    inputRequests: t.inputRequests || [],
    errors: t.errors || [],
    state: t.state || "complete",
  };
}

export function reconcileSessionDetailTerminalStatus(detail: SessionDetail): SessionDetail {
  const latestTurn =
    detail.turns.length > 0 ? detail.turns[detail.turns.length - 1] : undefined;
  if (
    !latestTurn ||
    (latestTurn.state !== "complete" &&
      latestTurn.state !== "cancelled" &&
      latestTurn.state !== "error")
  ) {
    return detail;
  }

  const targetChatUri = detail.chatUri ?? detail.defaultChat ?? null;
  const targetIsPrimary =
    !detail.defaultChat ||
    !detail.chatUri ||
    detail.chatUri === detail.defaultChat;
  const terminalChatBits =
    latestTurn.state === "error" ? SessionStatus.Error : SessionStatus.Idle;
  const hasTargetInput = Boolean(
    targetChatUri &&
    detail.inputNeeded.some(
      (item) => !item.chatUri || item.chatUri === targetChatUri,
    ),
  );
  const hasAttachedBackgroundWork = (detail.backgroundWork?.length ?? 0) > 0;
  const hasExplicitBackgroundEvidence =
    hasAttachedBackgroundWork ||
    Boolean(detail.health?.agyRun?.runId);
  const syntheticBackgroundWait =
    detail.health?.state === "background_waiting" &&
    detail.health.reasonCode === "background_work_waiting" &&
    !hasExplicitBackgroundEvidence;
  const effectiveHealth = syntheticBackgroundWait ? null : detail.health;
  let chats = detail.chats;
  if (targetChatUri && !hasTargetInput && !hasAttachedBackgroundWork) {
    const targetIndex = chats.findIndex((chat) => chat.resource === targetChatUri);
    if (targetIndex >= 0 && chats[targetIndex].statusKey === "running") {
      const previous = chats[targetIndex];
      const preserved =
        (previous.status ?? 0) &
        (SessionStatus.IsRead | SessionStatus.IsArchived);
      const nextChatBits = preserved | terminalChatBits;
      const nextChatStatus = classifyStatus(nextChatBits);
      chats = chats.slice();
      chats[targetIndex] = {
        ...previous,
        status: nextChatBits,
        statusKey: nextChatStatus.key,
        statusLabel: nextChatStatus.word,
      };
    }
  }

  const nextActive = computeSessionOngoing({
    statusKey: detail.statusKey,
    chats,
    health: effectiveHealth,
    hasPendingInput: detail.inputNeeded.length > 0,
    hasBackgroundWork: hasAttachedBackgroundWork,
    authoritativePrimaryChat: targetIsPrimary
      ? {
          chatUri: targetChatUri,
          hasActiveTurn: false,
          lastTurnState: latestTurn.state,
        }
      : null,
  });

  let status = detail.status;
  let statusKey = detail.statusKey;
  let statusLabel = detail.statusLabel;
  if (detail.statusKey === "running") {
    const desiredBits =
      detail.inputNeeded.length > 0 || chats.some((chat) => chat.statusKey === "input")
        ? SessionStatus.InputNeeded
        : nextActive
          ? SessionStatus.InProgress
          : chats.some((chat) => chat.statusKey === "error") ||
              latestTurn.state === "error"
            ? SessionStatus.Error
            : SessionStatus.Idle;
    const preserved =
      detail.status &
      (SessionStatus.IsRead | SessionStatus.IsArchived);
    const nextStatus = preserved | desiredBits;
    const classified = classifyStatus(nextStatus);
    status = nextStatus;
    statusKey = classified.key;
    statusLabel = classified.word;
  }

  if (
    chats === detail.chats &&
    status === detail.status &&
    statusKey === detail.statusKey &&
    statusLabel === detail.statusLabel &&
    detail.health === effectiveHealth &&
    Boolean(detail.active) === nextActive
  ) {
    return detail;
  }
  return {
    ...detail,
    chats,
    status,
    statusKey,
    statusLabel,
    health: effectiveHealth,
    active: nextActive,
  };
}

export function mapSessionDetail(
  detail: BridgeSessionDetail,
  activity: string | null = null,
  healthEvalOpts?: HealthEvalOptions,
): SessionDetail {
  const st = classifyStatus(detail.status);
  const folder = detail.folder || "(workspaceless)";
  const cleanFolder =
    !detail.workspaceless && folder !== "(workspaceless)"
      ? folder.replace(/[\\/]+$/, "")
      : "";
  const folderName = cleanFolder ? (pathBasenameCrossPlatform(cleanFolder) || cleanFolder) : null;
  const defaultChat = detail.defaultChat ?? detail.chats?.[0]?.resource ?? detail.chatUri ?? null;

  const rawTurns = detail.turns || [];
  const totalTurns =
    typeof detail.totalTurns === "number"
      ? Math.max(detail.totalTurns, rawTurns.length)
      : rawTurns.length;
  const turnOffset =
    typeof detail.turnOffset === "number"
      ? Math.max(0, detail.turnOffset)
      : Math.max(0, totalTurns - rawTurns.length);

  const mappedTurns = rawTurns.map((turn, idx) =>
    mapNormalizedTurn(detail.resource, detail.chatUri, turn, turnOffset + idx + 1),
  );
  const contentActivityAt = mappedTurns.reduce<string | null>((latest, turn) => {
    const candidate = turn.completedAt ?? turn.startedAt ?? null;
    if (!candidate) return latest;
    const candidateMs = Date.parse(candidate);
    const latestMs = latest ? Date.parse(latest) : 0;
    return Number.isFinite(candidateMs) && candidateMs > latestMs
      ? candidate
      : latest;
  }, null) ?? detail.createdAt ?? detail.modifiedAt ?? null;
  const lastTurnSelection = [...mappedTurns]
    .reverse()
    .map(resolveTurnSelection)
    .find((selection) => selection.model);
  const sameLastTurnModel =
    Boolean(lastTurnSelection?.model && detail.model) &&
    lastTurnSelection!.model!.trim().toLowerCase() ===
      detail.model!.trim().toLowerCase();
  const effectiveThinking =
    lastTurnSelection?.thinking ||
    (sameLastTurnModel ? detail.thinking ?? null : null);
  const effectiveThinkingSource =
    lastTurnSelection?.thinking
      ? lastTurnSelection.thinkingSource
      : sameLastTurnModel && detail.thinking
        ? detail.thinkingSource ?? "host_unexposed"
        : lastTurnSelection?.thinkingSource ?? "host_unexposed";

  const mappedChats = (detail.chats || []).map((c) => mapChatSummary(c, defaultChat));
  const uiState = readUiState();
  const authoritativeHost = (healthEvalOpts?.authoritativeHost ?? true) && detail.source === "ahp";
  const inFlight = getInFlightReadMutation(detail.resource);
  const ov = uiState?.readStateOverrides?.[detail.resource] ?? null;
  const effModAt = detail.sessionModifiedAt ?? detail.modifiedAt ?? null;
  const isRead = resolveEffectiveSessionReadState({
    hostStatusBits: detail.status ?? 0,
    modifiedAt: effModAt,
    override: ov,
    authoritativeHost,
    inFlightIsRead: inFlight ? inFlight.targetIsRead : null,
  });
  if (authoritativeHost && !inFlight && ov && ov.isRead !== isRead) {
    reconcileHostReadStateOverride(detail.resource, isRead, effModAt);
  }
  const hostPinState = new Set(
    detail.isPinned ? [detail.resource] : [],
  );
  const pinState = resolveStoredSessionPinState(
    detail.resource,
    hostPinState,
    uiState,
  );

  const mapped: SessionDetail = {
    resource: detail.resource,
    defaultChat,
    chatUri: detail.chatUri ?? null,
    title: detail.title?.trim() || "(未命名对话)",
    provider: detail.provider || "copilotcli",
    status: detail.status ?? 0,
    statusKey: st.key,
    statusLabel: st.word,
    isRead,
    isArchived: st.isArchived,
    isPinned: pinState.isPinned,
    pinSource: pinState.pinSource ?? detail.pinSource ?? null,
    folder,
    folderName,
    workspaceless: detail.workspaceless,
    model: lastTurnSelection?.model ?? detail.model ?? null,
    thinking: effectiveThinking,
    thinkingSource: effectiveThinkingSource,
    modifiedAt: detail.modifiedAt ?? null,
    contentActivityAt,
    sessionModifiedAt: detail.sessionModifiedAt ?? detail.modifiedAt ?? null,
    createdAt: detail.createdAt ?? null,
    chats: mappedChats,
    activeClients: detail.activeClients || [],
    inputNeeded: (detail.inputNeeded || []).map((item) => describeInputNeeded(item, detail.chatUri ?? null)),
    pendingMessages: detail.pendingMessages || [],
    backgroundWork: detail.backgroundWork && detail.backgroundWork.length > 0 ? detail.backgroundWork : undefined,
    turns: mappedTurns,
    totalTurns,
    turnOffset,
    historyHasMore: Boolean(detail.historyHasMore),
    historyLoadError: detail.historyLoadError ?? null,
    source: detail.source || "ahp",
    activity,
    sessionUsage: computeSessionUsage(mappedTurns),
  };

  mapped.health = evaluateDetailHealth(mapped, healthEvalOpts);
  const isPrimary = !mapped.defaultChat || !mapped.chatUri || mapped.chatUri === mapped.defaultChat;
  mapped.active = computeSessionOngoing({
    statusKey: mapped.statusKey,
    chats: mapped.chats,
    health: mapped.health,
    hasPendingInput: mapped.inputNeeded.length > 0,
    hasBackgroundWork: (mapped.backgroundWork?.length ?? 0) > 0,
    authoritativePrimaryChat: isPrimary
      ? {
          chatUri: mapped.chatUri,
          hasActiveTurn: mapped.turns.some((t) => t.state === "running"),
          lastTurnState: mapped.turns.length > 0 ? mapped.turns[mapped.turns.length - 1].state : null,
        }
      : null,
  });
  return reconcileSessionDetailTerminalStatus(mapped);
}

export function mapEligibleModels(
  models: AhpModelEntry[],
  defaultModel: string | null,
  blockedModels: readonly string[] = [],
  options: { provider?: string; hiddenModelIds?: readonly string[] } = {},
): ModelOption[] {
  const defaultLower = defaultModel ? defaultModel.toLowerCase() : null;
  const provider = options.provider || "copilotcli";
  const hidden = new Set(options.hiddenModelIds ?? []);
  const eligible = models.filter((m) => isModelEligible(m, blockedModels));
  const routingTierParents = provider === "copilotcli"
    ? indexStandaloneRoutingTierParents(eligible)
    : new Map<string, string>();
  return eligible
    .map((m) => {
      const presentation = extractModelThinkingPresentation(m);
      const byok = typeof m._meta?.byokModelIdentifier === "string"
        ? m._meta.byokModelIdentifier
        : "";
      const standaloneTier = routingTierParents.get(m.id.toLowerCase());
      const byokParts = byok.split("/").filter(Boolean);
      const byokGroup = byokParts.length > 2
        ? byokParts.slice(1, -1).join(" / ")
        : byokParts[0] || "";
      const category = m._meta?.category;
      const copilotGroup =
        category === "powerful" ? "Copilot · 强大"
          : category === "versatile" ? "Copilot · 通用"
            : category === "lightweight" ? "Copilot · 轻量"
              : "Copilot";
      return {
        id: m.id,
        name: m.name || m.id,
        policyState: m.policyState ?? null,
        thinkingLevels: extractModelThinkingLevels(m),
        defaultThinking: extractModelDefaultThinking(m),
        isDefault: Boolean(defaultLower && m.id.toLowerCase() === defaultLower),
        // VS Code manages Agent Host BYOK visibility using the source identity.
        hiddenInVscode: byok
          ? hidden.has(byok)
          : hidden.has(`agent-host-${provider}:${m.id}`),
        isByok: Boolean(byok),
        standaloneRoutingTierOf: standaloneTier,
        group: presentation.kind === "routing"
          ? "自动路由"
          : byokGroup
            ? `自定义 · ${byokGroup}`
            : provider === "copilotcli"
              ? copilotGroup
              : provider,
        thinkingKind: presentation.kind,
        thinkingLabels: presentation.labels,
      };
    });
}

export function buildModelCatalogStatus(params: {
  agents: readonly {
    provider: string;
    displayName?: string;
    models?: readonly AhpModelEntry[];
  }[];
  requestedProvider: string;
  blockedModels: readonly string[];
  observedAt?: string;
}): ModelCatalogStatus {
  const observedAt = params.observedAt ?? new Date().toISOString();
  const providers = params.agents
    .filter((agent) => typeof agent.provider === "string" && agent.provider.trim())
    .map((agent) => {
      const models = Array.isArray(agent.models) ? agent.models : [];
      const blocked = models
        .filter((model) => !isModelEligible(model, params.blockedModels))
        .slice()
        .sort((a, b) =>
          String(b.name || b.id).localeCompare(
            String(a.name || a.id),
            undefined,
            { numeric: true, sensitivity: "base" },
          ),
        );
      return {
        provider: agent.provider,
        ...(agent.displayName ? { displayName: agent.displayName } : {}),
        advertisedCount: models.length,
        policyEligibleCount: models.length - blocked.length,
        policyBlockedCount: blocked.length,
        policyBlockedExamples: blocked.slice(0, 8).map((model) => ({
          id: model.id,
          name: model.name || model.id,
        })),
      };
    });
  const totals = providers.reduce(
    (current, provider) => ({
      advertisedCount: current.advertisedCount + provider.advertisedCount,
      policyEligibleCount: current.policyEligibleCount + provider.policyEligibleCount,
      policyBlockedCount: current.policyBlockedCount + provider.policyBlockedCount,
    }),
    {
      advertisedCount: 0,
      policyEligibleCount: 0,
      policyBlockedCount: 0,
    },
  );
  return {
    observedAt,
    requestedProvider: params.requestedProvider,
    ...totals,
    providers,
  };
}

export function resolveVscodeModelPickerPreferences(
  models: readonly AhpModelEntry[],
  provider: string,
  native: VscodeModelPreferences,
  local: { recentModels: readonly string[]; thinkingByModel: Record<string, string | null> },
  sessionRecentModels: readonly string[] = [],
): { recentModels: string[]; thinkingByModel: Record<string, string | null> } {
  const identities = new Map<string, string>();
  for (const model of models) {
    identities.set(`agent-host-${provider}:${model.id}`, model.id);
    const byok = model._meta?.byokModelIdentifier;
    if (typeof byok === "string" && byok) identities.set(byok, model.id);
  }
  const knownIds = new Map(models.map((model) => [model.id.toLowerCase(), model.id]));
  const allowedTiers = new Map(
    models.map((model) => [model.id, extractModelThinkingLevels(model)] as const),
  );
  const recentModels: string[] = [];
  const seen = new Set<string>();
  const addRecent = (model: string | undefined) => {
    if (!model) return;
    const actual = knownIds.get(model.toLowerCase());
    if (!actual || seen.has(actual.toLowerCase())) return;
    seen.add(actual.toLowerCase());
    recentModels.push(actual);
  };
  const localRecent = local.recentModels
    .map((id) => knownIds.get(id.toLowerCase()))
    .filter((id): id is string => Boolean(id));
  const vscodeRecent: string[] = [];
  const vscodeSeen = new Set<string>();
  for (const id of [
    ...sessionRecentModels.map((model) => knownIds.get(model.toLowerCase())),
    ...native.recentModelIds.map((identity) => identities.get(identity)),
  ]) {
    if (!id || vscodeSeen.has(id.toLowerCase())) continue;
    vscodeSeen.add(id.toLowerCase());
    vscodeRecent.push(id);
  }
  for (let index = 0; index < Math.max(localRecent.length, vscodeRecent.length); index += 1) {
    addRecent(localRecent[index]);
    addRecent(vscodeRecent[index]);
  }

  const thinkingByModel: Record<string, string | null> = {};
  const setValidThinking = (id: string, tier: string | null) => {
    if (tier !== null && !allowedTiers.get(id)?.includes(tier.toLowerCase())) return;
    Object.defineProperty(thinkingByModel, id, {
      value: tier, enumerable: true, configurable: true, writable: true,
    });
  };
  for (const [identity, tier] of Object.entries(native.thinkingByIdentifier)) {
    const id = identities.get(identity);
    if (id) setValidThinking(id, tier);
  }
  for (const [id, tier] of Object.entries(local.thinkingByModel)) {
    const actual = knownIds.get(id.toLowerCase());
    if (actual) setValidThinking(actual, tier);
  }
  return { recentModels, thinkingByModel };
}

export function recentPrimarySessionModels(
  sessions: readonly (AhpSessionSummary & { contentActivityAt?: string | null })[],
  rowsBySession: ReadonlyMap<string, readonly Pick<ChatDbRow, "chatOrder" | "parentChat" | "modelId">[]>,
  provider: string,
): string[] {
  return sessions
    .filter((session) =>
      (!session.provider || session.provider === provider) &&
      Number.isFinite(Date.parse(session.contentActivityAt || session.modifiedAt || "")),
    )
    .slice()
    .sort(
      (a, b) =>
        Date.parse(b.contentActivityAt || b.modifiedAt || "") -
        Date.parse(a.contentActivityAt || a.modifiedAt || ""),
    )
    .map((session) =>
      rowsBySession.get(session.resource)?.find((row) => row.chatOrder === 0 && !row.parentChat)?.modelId,
    )
    .filter((model): model is string => typeof model === "string" && model.length > 0);
}

function rememberUsedModel(model: string | null, thinking: string | null, thinkingExplicit: boolean): string | null {
  if (!model?.trim()) return "消息已提交，但未能确认模型，未更新最近使用记录。";
  try {
    updateUiState({
      recentModel: model,
      ...(thinking !== null || thinkingExplicit
        ? { thinkingForModel: { model, thinking } }
        : {}),
    });
    return null;
  } catch (error) {
    console.warn("[vscode-chat-bridge] Failed to save model preferences:", error);
    return "消息已提交，但最近使用的模型或档位未能保存。";
  }
}

export function isHostUnavailableError(err: unknown): boolean {
  if (err instanceof BridgeError) {
    return (
      err.code === "NO_RUNNING_HOST" ||
      err.code === "CONNECT_TIMEOUT" ||
      err.code === "CONNECT_ERROR" ||
      err.code === "ENOENT" ||
      err.code === "ECONNREFUSED" ||
      err.code === "CONNECTION_CLOSED" ||
      err.code === "HANDSHAKE_CLOSED" ||
      err.code === "HANDSHAKE_ERROR" ||
      err.code === "RPC_TIMEOUT" ||
      err.code === "ECONNRESET" ||
      err.code === "EPIPE"
    );
  }
  return false;
}

export function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function computePeerSessionHealthContext(
  rawSessions: readonly SerializedSessionSummary[] | undefined,
  target: { resource: string; folder?: string | null; workspaceless?: boolean },
  nowMs = Date.now(),
  healthOpts?: HealthEvalOptions,
): {
  agyRuns: ReturnType<typeof scanRecentAgyRuns>;
  excludedAgyRunIds: Set<string>;
  sameFolderActiveSessionCount: number;
} {
  const uiState = readUiState();
  const authoritativeHost = healthOpts?.authoritativeHost === true;
  const bases = Array.isArray(rawSessions)
    ? rawSessions.map((s) => buildBaseSessionSummary(s, uiState, { authoritativeHost }))
    : [];
  const agyRuns =
    healthOpts?.agyRuns ??
    scanRecentAgyRuns(nowMs, 12, {
      runsDir: healthOpts?.agyRunsDir,
      heartbeatStallMs: healthOpts?.agyHeartbeatStallMs,
      idleStallMs: healthOpts?.agyIdleStallMs,
      checkPid: healthOpts?.agyCheckPid,
    });
  const claims =
    bases.length > 0
      ? collectListExactAgyClaims(bases, agyRuns, nowMs, {
          runsDir: healthOpts?.agyRunsDir,
          agentHostDbPath: healthOpts?.agentHostDbPath,
        })
      : new Map<string, Set<string>>();
  const excludedAgyRunIds = getExcludedAgyRunIdsFromClaims(claims, target.resource);
  if (healthOpts?.excludedAgyRunIds) {
    for (const id of healthOpts.excludedAgyRunIds) {
      excludedAgyRunIds.add(id);
    }
  }
  const sameFolderActiveSessionCount =
    healthOpts?.sameFolderActiveSessionCount ??
    (bases.length > 0
      ? countSameFolderActiveSessions(
          bases,
          {
            resource: target.resource,
            folder: target.folder || "(workspaceless)",
            workspaceless: Boolean(target.workspaceless),
          },
          nowMs,
        )
      : 1);
  return {
    agyRuns,
    excludedAgyRunIds,
    sameFolderActiveSessionCount,
  };
}

export async function runOneShotWatchdogCheck(
  sessionUri: string,
  chatUri?: string | null,
  endpointOptions?: Record<string, unknown>,
  healthOpts?: HealthEvalOptions & {
    onDiagnostic?: (diag: HealthNotifyDiagnostic) => void;
    watchdogOpts?: TurnWatchdogOptions;
  },
): Promise<TurnWatchdogStepOutcome> {
  const nowMs = healthOpts?.nowMs ?? Date.now();
  const res = await fetchSessionDetail(sessionUri, {
    turns: 2,
    chat: chatUri ?? undefined,
    endpointOptions,
  });
  const authoritativeHost = !res.fallback;
  const peerCtx = computePeerSessionHealthContext(
    res.sessions,
    {
      resource: res.detail.resource,
      folder: res.detail.folder,
      workspaceless: res.detail.workspaceless,
    },
    nowMs,
    { ...healthOpts, authoritativeHost },
  );
  const evalOpts: HealthEvalOptions = {
    ...healthOpts,
    nowMs,
    authoritativeHost,
    agyRuns: peerCtx.agyRuns,
    allowDirectDiskLookup: healthOpts?.allowDirectDiskLookup ?? true,
    excludedAgyRunIds: peerCtx.excludedAgyRunIds,
    sameFolderActiveSessionCount: peerCtx.sameFolderActiveSessionCount,
  };
  const detail = mapSessionDetail(res.detail, null, evalOpts);
  const health = detail.health ?? evaluateDetailHealth(detail, evalOpts);

  let pushed = false;
  let queued = false;
  let decision: TurnWatchdogStepOutcome["decision"];

  if (detail.statusKey === "input" && detail.inputNeeded.length > 0) {
    const inRes = await notifyInputNeededWithDiagnostic(detail, {
      source: "watchdog",
      nowMs,
      onDiagnostic: healthOpts?.onDiagnostic,
    });
    pushed = inRes.pushed;
    queued = inRes.queued;
    decision = inRes.diagnostic.decision;
  } else if (health.state === "stalled" || health.state === "stalled_client_tool" || health.state === "interrupted") {
    const hRes = await notifyHealthTransitionWithDiagnostic(detail, health, {
      source: "watchdog",
      nowMs,
      onDiagnostic: healthOpts?.onDiagnostic,
    });
    pushed = hRes.pushed;
    queued = hRes.queued;
    decision = hRes.diagnostic.decision;
  } else if (detail.turns.length > 0 && detail.turns[detail.turns.length - 1].state === "complete") {
    const cRes = await notifyFinalTurnCompleteWithDiagnostic(detail, {
      source: "watchdog",
      nowMs,
      forceEnable: healthOpts?.watchdogOpts?.notifyOnComplete === true ? true : undefined,
      onDiagnostic: healthOpts?.onDiagnostic,
    });
    pushed = cRes.pushed;
    queued = cRes.queued;
    decision = cRes.diagnostic.decision;
  }

  const nextDelayMs = computeNextWatchdogDelayMs(detail, health, decision, nowMs, {
    ...healthOpts?.watchdogOpts,
    stallThresholdMs: healthOpts?.stallThresholdMs ?? healthOpts?.watchdogOpts?.stallThresholdMs,
    clientToolStallMs: healthOpts?.clientToolStallMs ?? healthOpts?.watchdogOpts?.clientToolStallMs,
  });

  return {
    detail,
    health,
    pushed,
    queued,
    decision,
    done: nextDelayMs === null,
    nextDelayMs,
  };
}

export function armPhoneWatchdog(
  sessionUri: string,
  chatUri: string | null | undefined,
  endpointOptions?: Record<string, unknown>,
  watchdogOpts?: TurnWatchdogOptions,
): () => void {
  if (process.env.VSC_DISABLE_PHONE_PUSH === "1") return () => {};
  const cfg = readConfig();
  const stallDisabled = process.env.VSC_DISABLE_STALL_PUSH === "1" || cfg.notifyOnStall === false;
  const inputDisabled = process.env.VSC_DISABLE_INPUT_PUSH === "1";
  const completeDisabled =
    process.env.VSC_DISABLE_COMPLETE_PUSH === "1" ||
    (watchdogOpts?.notifyOnComplete !== undefined
      ? !watchdogOpts.notifyOnComplete
      : cfg.notifyOnComplete !== true);
  if (stallDisabled && inputDisabled && completeDisabled) return () => {};
  const now = watchdogOpts?.now ?? (() => Date.now());
  if (
    watchdogOpts?.persistNotificationWatchState !== false &&
    (!isHermeticTestRuntime() || Boolean(process.env.VSC_BRIDGE_STATE_DIR?.trim()))
  ) {
    try {
      rememberNotificationWatchRunning(sessionUri, new Date(now()).toISOString());
    } catch (err) {
      console.warn(
        "[vscode-chat-bridge] notification_watch_state_mark_error code=" +
          (err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code || "unknown").slice(0, 80)
            : "unknown"),
      );
    }
  }
  return scheduleTurnWatchdog(
    sessionUri,
    async () => {
      const outcome = await runOneShotWatchdogCheck(sessionUri, chatUri, endpointOptions, {
        nowMs: now(),
        stallThresholdMs: watchdogOpts?.stallThresholdMs,
        clientToolStallMs: watchdogOpts?.clientToolStallMs,
        onDiagnostic: watchdogOpts?.onDiagnostic,
        watchdogOpts,
      });
      return { nextDelayMs: outcome.nextDelayMs };
    },
    {
      ...watchdogOpts,
    },
  );
}

// ─── RPC Handlers ───────────────────────────────────────────────────────────

export async function handleSearchSessions(
  input: RpcInput<typeof searchSessionsRpc>,
): Promise<RpcOutput<typeof searchSessionsRpc>> {
  const result = await searchSessionContent(
    input.query,
    input.limit,
    input.scope ?? "all",
  );
  return {
    query: input.query.trim(),
    matches: result.matches,
    indexedSessions: result.indexedSessions,
    totalSessions: result.totalSessions,
    warming: result.warming,
    tookMs: result.tookMs,
  };
}

export async function handleListSessions(
  input: RpcInput<typeof listSessionsRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof listSessionsRpc>> {
  const cachedAttention = input.active ? getCachedInputAttentionList() : null;
  if (cachedAttention) {
    const sessions = cachedAttention.sessions.filter(
      (session) => session.active && !session.isArchived,
    );
    return {
      connected: cachedAttention.connected,
      hostError: cachedAttention.hostError,
      codeVersion: cachedAttention.codeVersion,
      protocolVersion: cachedAttention.protocolVersion,
      fallback: cachedAttention.fallback,
      versionWarning: cachedAttention.versionWarning,
      totalCount: sessions.length,
      sessions,
      updatedAt: cachedAttention.updatedAt,
    };
  }
  const updatedAt = new Date().toISOString();
  try {
    const res = await fetchBridgeSessions({
      active: false,
      cwd: input.cwd,
      archived: input.archived,
      all: true,
      includeArchived: true,
      updateLastLs: false,
      prioritizePinned: false,
      endpointOptions,
    });
    const nowMs = Date.now();
    const agyRuns = scanRecentAgyRuns(nowMs);
    let mapped = mapSessionSummariesWithClaims(res.sessions, agyRuns, nowMs, {
      authoritativeHost: !res.fallback,
    });
    if (!res.fallback) {
      const hasLiveAgy = agyRuns.some((r) => r.alive);
      const probeTargets: Array<{ idx: number; session: SessionSummary }> = [];
      for (let i = 0; i < mapped.length && probeTargets.length < 6; i += 1) {
        const s = mapped[i];
        if (s.statusKey !== "running") continue;
        const needsProbe =
          s.health?.state === "stalled" ||
          s.health?.state === "background_waiting" ||
          s.health?.agyRun?.matchConfidence === "weak" ||
          (hasLiveAgy && s.health?.agyRun?.matchConfidence !== "exact");
        if (!needsProbe) continue;
        probeTargets.push({ idx: i, session: s });
      }
      if (probeTargets.length > 0) {
        const fetched = await Promise.all(
          probeTargets.map(async (target) => {
            try {
              const detailRes = await fetchSessionDetail(target.session.resource, {
                turns: 1,
                chat: target.session.defaultChat ?? undefined,
                endpointOptions,
              });
              return { target, detailRes };
            } catch {
              return { target, detailRes: null };
            }
          }),
        );
        for (const { target: { idx, session: s }, detailRes } of fetched) {
          if (!detailRes) continue;
          const claims = collectListExactAgyClaims(mapped, agyRuns, nowMs);
          const excludedAgyRunIds = getExcludedAgyRunIdsFromClaims(claims, s.resource);
          const sameFolderActiveSessionCount = countSameFolderActiveSessions(mapped, s);
          const evaluatedDetail = mapSessionDetail(detailRes.detail, null, {
            nowMs,
            authoritativeHost: !detailRes.fallback,
            agyRuns,
            allowDirectDiskLookup: true,
            excludedAgyRunIds,
            sameFolderActiveSessionCount,
          });
          const evaluated = evaluatedDetail.health ?? null;
          const nextHealth =
            evaluated && (evaluated.state !== "healthy" || evaluated.agyRun) ? evaluated : null;
          const nextActive = computeSessionOngoing({
            statusKey: s.statusKey,
            chats: s.chats,
            health: nextHealth,
            hasPendingInput: evaluatedDetail.inputNeeded.length > 0,
            hasBackgroundWork: (evaluatedDetail.backgroundWork?.length ?? 0) > 0,
            authoritativePrimaryChat: {
              chatUri: evaluatedDetail.chatUri,
              hasActiveTurn: evaluatedDetail.turns.some((t) => t.state === "running"),
              lastTurnState:
                evaluatedDetail.turns.length > 0
                  ? evaluatedDetail.turns[evaluatedDetail.turns.length - 1].state
                  : null,
            },
          });
          mapped[idx] = {
            ...s,
            active: nextActive,
            health: nextHealth,
          };
        }
      }
      mapped = reconcileListWeakAgyMatches(mapped, agyRuns, nowMs);
    }
    if (input.active) {
      mapped = mapped.filter((s) => s.active && !s.isArchived);
    }
    return {
      connected: true,
      hostError: null,
      codeVersion: res.codeVersion,
      protocolVersion: res.protocolVersion,
      fallback: res.fallback,
      versionWarning: res.versionWarning,
      totalCount: input.active ? mapped.length : res.totalCount,
      sessions: mapped,
      updatedAt,
    };
  } catch (err) {
    if (isHostUnavailableError(err)) {
      return {
        connected: false,
        hostError: safeErrorMessage(err),
        codeVersion: null,
        protocolVersion: null,
        fallback: false,
        versionWarning: null,
        totalCount: 0,
        sessions: [],
        updatedAt,
      };
    }
    throw err;
  }
}

export async function handleGetSessionDetail(
  input: RpcInput<typeof getSessionDetailRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof getSessionDetailRpc>> {
  const res = await fetchSessionDetail(input.sessionUri, {
    turns: input.turns ?? 10,
    chat: input.chatUri ?? undefined,
    endpointOptions,
  });
  const nowMs = Date.now();
  const authoritativeHost = !res.fallback;
  const peerCtx = computePeerSessionHealthContext(
    res.sessions,
    {
      resource: res.detail.resource,
      folder: res.detail.folder,
      workspaceless: res.detail.workspaceless,
    },
    nowMs,
    { authoritativeHost },
  );
  const mappedDetail = mapSessionDetail(res.detail, null, {
    nowMs,
    authoritativeHost,
    agyRuns: peerCtx.agyRuns,
    allowDirectDiskLookup: true,
    excludedAgyRunIds: peerCtx.excludedAgyRunIds,
    sameFolderActiveSessionCount: peerCtx.sameFolderActiveSessionCount,
  });

  let sendReceipt: SendReceipt | undefined;
  const checkReqId = typeof input.checkSendRequestId === "string" ? input.checkSendRequestId.trim() : "";
  if (checkReqId) {
    pruneDedupe(sendDedupe, nowMs);
    const entry = sendDedupe.get(checkReqId);
    const derived = deriveSubmissionIds(checkReqId);
    const candidateTurnId = entry?.value?.turnId || entry?.uncertain?.turnId || derived.turnId;
    const candidatePendingId = entry?.value?.pendingId || entry?.uncertain?.pendingId || derived.pendingId;
    const matchedTurn = mappedDetail.turns.find((t) => t.id === candidateTurnId);
    const matchedPending = (mappedDetail.pendingMessages ?? []).find((p) => p.id === candidatePendingId);

    const requestedChatUri =
      typeof input.chatUri === "string" && input.chatUri.trim() ? input.chatUri.trim() : null;
    const resolvedDetailChatUri = mappedDetail.chatUri || requestedChatUri;
    const entryChatUri = entry?.value?.chatUri || entry?.chatUri || null;
    const sessionMismatch = Boolean(
      entry &&
        entry.sessionUri !== input.sessionUri &&
        entry.sessionUri !== mappedDetail.resource &&
        (!entry.resolvedSessionUri ||
          (entry.resolvedSessionUri !== input.sessionUri && entry.resolvedSessionUri !== mappedDetail.resource)),
    );
    const chatMismatch = Boolean(
      entry &&
        (resolvedDetailChatUri
          ? entryChatUri
            ? entryChatUri !== resolvedDetailChatUri
            : Boolean(mappedDetail.defaultChat && resolvedDetailChatUri !== mappedDetail.defaultChat)
          : entry.requestedChatUri !== null && entry.isDefaultChat !== true),
    );
    const receiptScope = {
      requestId: checkReqId,
      sessionUri: mappedDetail.resource,
      chatUri: resolvedDetailChatUri,
    };

    if (sessionMismatch || chatMismatch) {
      sendReceipt = { status: "not_found", ...receiptScope };
    } else if (entry?.value) {
      sendReceipt = {
        status: "accepted",
        ...receiptScope,
        mode: entry.value.mode,
        turnId: entry.value.turnId,
        pendingId: entry.value.pendingId ?? null,
        ...(entry.value.replacedPending ? { replacedPending: entry.value.replacedPending } : {}),
      };
    } else if (matchedTurn) {
      sendReceipt = {
        status: "accepted",
        ...receiptScope,
        mode: "turn",
        turnId: matchedTurn.id,
        pendingId: null,
      };
    } else if (matchedPending) {
      sendReceipt = {
        status: "accepted",
        ...receiptScope,
        mode: matchedPending.kind,
        turnId: "",
        pendingId: matchedPending.id,
      };
    } else if (entry?.promise) {
      sendReceipt = { status: "in_flight", ...receiptScope };
    } else if (entry?.uncertain) {
      sendReceipt = {
        status: "uncertain",
        ...receiptScope,
        mode: entry.uncertain.mode,
        turnId: entry.uncertain.turnId,
        pendingId: entry.uncertain.pendingId,
      };
    } else {
      sendReceipt = { status: "not_found", ...receiptScope };
    }
  }

  rememberLiveChatDetail(mappedDetail, nowMs);
  return {
    detail: input.compactToolDetails
      ? compactChatDetailForTransport(mappedDetail)
      : mappedDetail,
    fallback: res.fallback,
    versionWarning: res.versionWarning,
    updatedAt: new Date(nowMs).toISOString(),
    ...(sendReceipt ? { sendReceipt } : {}),
  };
}

export async function handleGetChatToolDetails(
  input: RpcInput<typeof getChatToolDetailsRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof getChatToolDetailsRpc>> {
  const nowMs = Date.now();
  const cached = readCachedTurnToolCalls(
    input.sessionUri,
    input.chatUri ?? null,
    input.turnId,
    nowMs,
  );
  if (cached) {
    return {
      sessionUri: cached.detail.resource,
      chatUri: cached.detail.chatUri,
      turnId: input.turnId,
      toolCalls: cached.toolCalls,
      updatedAt: cached.detail.modifiedAt ?? new Date(nowMs).toISOString(),
    };
  }

  const res = await fetchSessionDetail(input.sessionUri, {
    turns: 50,
    chat: input.chatUri ?? undefined,
    endpointOptions,
  });
  const peerCtx = computePeerSessionHealthContext(
    res.sessions,
    {
      resource: res.detail.resource,
      folder: res.detail.folder,
      workspaceless: res.detail.workspaceless,
    },
    nowMs,
    { authoritativeHost: !res.fallback },
  );
  const detail = mapSessionDetail(res.detail, null, {
    nowMs,
    authoritativeHost: !res.fallback,
    agyRuns: peerCtx.agyRuns,
    allowDirectDiskLookup: true,
    excludedAgyRunIds: peerCtx.excludedAgyRunIds,
    sameFolderActiveSessionCount: peerCtx.sameFolderActiveSessionCount,
  });
  rememberLiveChatDetail(detail, nowMs);
  const turn = detail.turns.find((candidate) => candidate.id === input.turnId);
  if (!turn) {
    throw new BridgeError("该轮次的工具详情已不在最近 50 轮缓存窗口中，请在 VS Code 中查看。", {
      code: "TURN_NOT_FOUND",
    });
  }
  return {
    sessionUri: detail.resource,
    chatUri: detail.chatUri,
    turnId: turn.id,
    toolCalls: turn.toolCalls,
    updatedAt: detail.modifiedAt ?? new Date(nowMs).toISOString(),
  };
}

/**
 * Strictly read-only on-demand handler for the mobile delegated task panel.
 * Validates `runId` against the configured delegated runs directory and rejects
 * any path traversal or symlink escape before touching the filesystem.
 */
export async function handleGetAgyRunProgress(
  input: RpcInput<typeof getAgyRunProgressRpc>,
  readOpts?: AgyReadOptions,
): Promise<RpcOutput<typeof getAgyRunProgressRpc>> {
  const rawRunId = typeof input?.runId === "string" ? input.runId : "";
  if (!isValidAgyRunId(rawRunId)) {
    throw new BridgeError("非法的委派任务运行 ID（已拒绝路径访问）。", {
      code: "INVALID_RUN_ID",
    });
  }
  const effectiveRunsDir = readOpts?.runsDir ?? getAgyRunsDir();
  if (!effectiveRunsDir) {
    return {
      found: false,
      run: null,
      updatedAt: new Date().toISOString(),
    };
  }
  if (!resolveSafeAgyRunDir(rawRunId, effectiveRunsDir)) {
    throw new BridgeError("非法的委派任务运行 ID（已拒绝路径访问）。", {
      code: "INVALID_RUN_ID",
    });
  }
  const run = readAgyRunProgressById(rawRunId, {
    ...readOpts,
    runsDir: effectiveRunsDir,
    maxEntries: input.maxEntries ?? readOpts?.maxEntries ?? 8,
  });
  return {
    found: Boolean(run),
    run,
    updatedAt: new Date().toISOString(),
  };
}

export async function handleGetComposeOptions(
  input: RpcInput<typeof getComposeOptionsRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof getComposeOptionsRpc>> {
  const cfg = readConfig();
  const uiStateResult = readUiStateWithStatus();
  const uiState = uiStateResult.state;
  const blockedModels = getBlockedModels(cfg);
  const provider = input.provider || cfg.provider || "copilotcli";
  const nativePreferences = readVscodeModelPreferencesReadOnly({ provider });
  const modelPreferencesWarning = [
    nativePreferences.warning,
    uiStateResult.ok ? null : "本地模型使用记录无法读取。",
  ].filter(Boolean).join(" ") || null;
  const envDefaultModel = process.env.VSC_DEFAULT_MODEL?.trim() || null;
  const configuredDefaultModel =
    (typeof cfg.defaultModel === "string" && cfg.defaultModel.trim()) || envDefaultModel || null;
  const defaultModelConfigured = Boolean(configuredDefaultModel);
  const offlineDefaultModel = configuredDefaultModel ?? DEFAULT_MODEL_ID;
  const configuredDefaultThinking =
    typeof cfg.defaultThinking === "string" && cfg.defaultThinking.trim()
      ? cfg.defaultThinking.trim().toLowerCase()
      : null;
  const rawDefaultThinking =
    configuredDefaultThinking ?? (!configuredDefaultModel ? DEFAULT_THINKING_LEVEL : null);

  try {
    const ctx = await connectWithVersionCheck({
      requireKnownForWrite: false,
      initialSubscriptions: [ROOT_CHANNEL],
      endpointOptions,
    });
    try {
      if (ctx.fallback || !ctx.client) {
        const inferred = input.workspaceHint ? inspectWorkspaceFolder(input.workspaceHint) : null;
        return {
          connected: false,
          hostError: ctx.versionCheck.reason || "Unsupported VS Code agent host protocol version",
          provider,
          defaultModel: offlineDefaultModel,
          defaultModelConfigured,
          recommendedDefaultModel: null,
          defaultThinking: rawDefaultThinking,
          confirmationPolicy: "high_risk_only",
          blockedModels,
          lastComposerSelection: uiState.lastComposerSelection,
          thinkingByModel: uiState.thinkingByModel,
          recentModels: uiState.recentModels,
          modelPreferencesWarning,
          recommendedFolder:
            inferred?.isWorktree ? inferred.primaryPath : inferred?.path ?? input.workspaceHint ?? null,
          models: [],
          folders: [],
        };
      }

      const rawModels = ctx.client.getProviderModels(provider);
      const modelCatalog = buildModelCatalogStatus({
        agents: ctx.client.rootState?.agents ?? [],
        requestedProvider: provider,
        blockedModels,
      });
      const recommendedDefaultModel =
        findHostDefaultEligibleModel(rawModels, blockedModels)?.id ?? null;
      const productDefaultModel =
        rawModels.find(
          (model) =>
            model.id.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase() &&
            isModelEligible(model, blockedModels),
        )?.id ?? null;
      const effectiveDefaultThinking =
        configuredDefaultThinking ??
        (productDefaultModel ? DEFAULT_THINKING_LEVEL : null);
      const effectiveDefaultModel =
        configuredDefaultModel ?? productDefaultModel ?? recommendedDefaultModel ?? DEFAULT_MODEL_ID;
      const models = mapEligibleModels(rawModels, effectiveDefaultModel, blockedModels, {
        provider,
        hiddenModelIds: nativePreferences.hiddenModelIds,
      });
      const includeFolders = input.includeFolders !== false;
      const rawSessions = includeFolders ? await ctx.client.listSessions() : [];
      const sessionChats = includeFolders
        ? await lookupBatchSessionChatsReadOnly(rawSessions.map((session) => session.resource))
        : new Map<string, ChatDbRow[]>();
      const sessions = includeFolders
        ? orderSessionsForList(
            await enrichSessionContentActivity(rawSessions, {
              rowsBySession: sessionChats,
            }),
            { prioritizePinned: false },
          )
        : [];
      const modelPreferences = resolveVscodeModelPickerPreferences(
        rawModels.filter((model) => isModelEligible(model, blockedModels)),
        provider,
        nativePreferences,
        uiState,
        includeFolders
          ? recentPrimarySessionModels(sessions, sessionChats, provider)
          : [],
      );
      const defaultModelEntry =
        models.find((m) => m.id.toLowerCase() === effectiveDefaultModel.toLowerCase()) ?? null;
      const defaultThinking =
        defaultModelEntry &&
        effectiveDefaultThinking &&
        defaultModelEntry.thinkingLevels.includes(effectiveDefaultThinking)
          ? effectiveDefaultThinking
          : null;
      const droppedDefaultThinking =
        effectiveDefaultThinking && !defaultThinking ? effectiveDefaultThinking : null;

      const seen = new Map<string, FolderOption>();
      const addFolder = (fsPath: string, modifiedAt: string | null, sessionCount: number) => {
        const inspected = inspectWorkspaceFolder(fsPath);
        const key = normalizeDirKey(inspected.path);
        const existing = seen.get(key);
        if (!existing) {
          seen.set(key, {
            name: pathBasenameCrossPlatform(inspected.path) || inspected.path,
            path: inspected.path,
            primaryPath: inspected.primaryPath,
            isWorktree: inspected.isWorktree,
            lastModified: modifiedAt,
            sessionCount,
          });
        } else {
          existing.sessionCount += sessionCount;
          const prevMs = Date.parse(existing.lastModified || "");
          const nextMs = Date.parse(modifiedAt || "");
          if (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs > prevMs)) {
            existing.lastModified = modifiedAt;
          }
        }
        if (inspected.primaryPath) {
          const primaryKey = normalizeDirKey(inspected.primaryPath);
          if (!seen.has(primaryKey)) {
            seen.set(primaryKey, {
              name: pathBasenameCrossPlatform(inspected.primaryPath) || inspected.primaryPath,
              path: inspected.primaryPath,
              primaryPath: null,
              isWorktree: false,
              lastModified: modifiedAt,
              sessionCount: 0,
            });
          }
        }
      };
      for (const s of sessions) {
        if (s._meta?.workspaceless) continue;
        for (const wd of s.workingDirectories || []) {
          const fsPath = vscodeUriToFsPath(wd);
          addFolder(fsPath, s.contentActivityAt ?? s.modifiedAt ?? null, 1);
        }
      }
      const workspaceHint = input.workspaceHint?.trim() || "";
      if (workspaceHint) {
        addFolder(workspaceHint, null, 0);
      }
      const folders = [...seen.values()].sort(
        (a, b) =>
          Number(Boolean(a.isWorktree)) - Number(Boolean(b.isWorktree)) ||
          (Date.parse(b.lastModified || "") || 0) - (Date.parse(a.lastModified || "") || 0),
      );
      const recommendedInspected = workspaceHint ? inspectWorkspaceFolder(workspaceHint) : null;

      return {
        connected: true,
        hostError: null,
        provider,
        defaultModel: effectiveDefaultModel,
        defaultModelConfigured,
        recommendedDefaultModel,
        defaultThinking,
        droppedDefaultThinking,
        confirmationPolicy: "high_risk_only",
        blockedModels,
        lastComposerSelection: uiState.lastComposerSelection,
        thinkingByModel: modelPreferences.thinkingByModel,
        recentModels: modelPreferences.recentModels,
        modelPreferencesWarning,
        modelCatalog,
        recommendedFolder:
          (recommendedInspected
            ? recommendedInspected.isWorktree
              ? recommendedInspected.primaryPath
              : workspaceHint
            : workspaceHint || folders.find((folder) => !folder.isWorktree)?.path) ??
          folders.find((folder) => !folder.isWorktree)?.path ??
          null,
        models,
        folders,
      };
    } finally {
      ctx.client?.close();
    }
  } catch (err) {
    if (isHostUnavailableError(err)) {
      const inferred = input.workspaceHint ? inspectWorkspaceFolder(input.workspaceHint) : null;
      return {
        connected: false,
        hostError: safeErrorMessage(err),
        provider,
        defaultModel: offlineDefaultModel,
        defaultModelConfigured,
        recommendedDefaultModel: null,
        defaultThinking: rawDefaultThinking,
        confirmationPolicy: "high_risk_only",
        blockedModels,
        lastComposerSelection: uiState.lastComposerSelection,
        thinkingByModel: uiState.thinkingByModel,
        recentModels: uiState.recentModels,
        modelPreferencesWarning,
        recommendedFolder:
          inferred?.isWorktree ? inferred.primaryPath : inferred?.path ?? input.workspaceHint ?? null,
        models: [],
        folders: [],
      };
    }
    throw err;
  }
}

export async function handleCreateChat(
  input: RpcInput<typeof createChatRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof createChatRpc>> {
  const nowMs = Date.now();
  pruneDedupe(createDedupe, nowMs);

  const existing = createDedupe.get(input.requestId);
  if (existing) {
    if (existing.value) {
      return { ...existing.value, deduplicated: true };
    }
    if (existing.promise) {
      const resolved = await existing.promise;
      return { ...resolved, deduplicated: true };
    }
  }

  let trimmedCwd = input.cwd?.trim() || "";
  const workspaceless = Boolean(input.workspaceless || !trimmedCwd);
  if (!workspaceless) {
    const inspected = inspectWorkspaceFolder(trimmedCwd);
    if (inspected.isWorktree && input.allowWorktree !== true) {
      if (inspected.primaryPath) {
        trimmedCwd = inspected.primaryPath;
      } else {
        throw new BridgeError(
          "该目录是 Git worktree，但对应主工作区不可用；请明确确认 worktree 后再创建。",
          { code: "WORKTREE_CONFIRMATION_REQUIRED" },
        );
      }
    }
  }

  const run = (async (): Promise<RpcOutput<typeof createChatRpc>> => {
    const resolvedAttachments = await resolveAttachmentsForSend(input.attachments);
    const created = await createBridgeChat({
      cwd: workspaceless ? undefined : trimmedCwd,
      workspaceless,
      prompt: `${input.prompt}${resolvedAttachments.promptSuffix}`,
      title: input.title?.trim() || undefined,
      model: input.model.trim(),
      thinking:
        input.thinking === undefined
          ? undefined
          : input.thinking && input.thinking.trim()
            ? input.thinking.trim()
            : null,
      thinkingExplicit: input.thinkingExplicit,
      provider: input.provider?.trim() || undefined,
      allowWorktree: input.allowWorktree === true,
      attachments: resolvedAttachments.images,
      endpointOptions,
    });
    const modelPreferencesWarning = rememberUsedModel(
      created.modelId,
      created.thinking,
      input.thinkingExplicit === true,
    );
    armPhoneWatchdog(created.resource, created.chatUri, endpointOptions);
    return {
      title: created.title,
      resource: created.resource,
      chatUri: created.chatUri,
      provider: created.provider,
      model: created.model,
      modelId: created.modelId,
      thinking: created.thinking,
      workspaceless: created.workspaceless,
      folder: created.folder,
      deduplicated: false,
      modelPreferencesWarning,
    };
  })();

  createDedupe.set(input.requestId, { createdAtMs: nowMs, promise: run });
  try {
    const value = await run;
    createDedupe.set(input.requestId, { createdAtMs: Date.now(), value });
    return value;
  } catch (err) {
    createDedupe.delete(input.requestId);
    throw err;
  }
}

async function executeReplacePending(
  sessionUri: string,
  chatUri: string | undefined,
  rp: NonNullable<RpcInput<typeof sendFollowUpRpc>["replacePending"]>,
  endpointOptions?: Record<string, unknown>,
): Promise<NonNullable<RpcOutput<typeof sendFollowUpRpc>["replacedPending"]>> {
  try {
    const rmRes = await removeBridgePendingMessage(sessionUri, {
      id: rp.id,
      kind: rp.kind,
      expectedTextHash: rp.expectedTextHash.trim().toLowerCase(),
      chat: chatUri,
      endpointOptions,
    });
    const rmStatus =
      rmRes.status === "already_consumed"
        ? "already_consumed"
        : rmRes.status === "content_mismatch"
          ? "content_mismatch"
          : rmRes.removed
            ? "removed"
            : "remove_failed";
    if (rmStatus === "removed") {
      emitPendingMessageChange({
        action: "remove",
        sessionUri: rmRes.resource || sessionUri,
        chatUri: rmRes.chatUri || chatUri || null,
        id: rp.id,
        kind: rp.kind,
      });
    }
    const rmMessage =
      rmStatus === "already_consumed"
        ? "原排队项已被执行，请注意重复。"
        : rmStatus === "content_mismatch"
          ? "原排队项内容已变化，未自动移除，请检查队列。"
          : rmStatus === "removed"
            ? "已自动移除原排队项，避免重复执行。"
            : "新消息已发送，但自动移除原排队项失败，请检查队列避免重复。";
    return {
      id: rp.id,
      kind: rp.kind,
      removed: rmStatus === "removed",
      status: rmStatus,
      message: rmMessage,
    };
  } catch {
    return {
      id: rp.id,
      kind: rp.kind,
      removed: false,
      status: "remove_failed",
      message: "新消息已发送，但自动移除原排队项失败，请检查队列避免重复。",
    };
  }
}

export async function handleSendFollowUp(
  input: RpcInput<typeof sendFollowUpRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof sendFollowUpRpc>> {
  const nowMs = Date.now();
  pruneDedupe(sendDedupe, nowMs);

  const requestedChatUri =
    typeof input.chatUri === "string" && input.chatUri.trim() ? input.chatUri.trim() : null;
  const effectiveMode: "send" | "steer" | "queue" = input.mode ?? "send";
  const promptHash = hashPendingMessageText(
    `${input.prompt.trim()}\0${(input.attachments || [])
      .map((item) => `${item.id}:${item.source}:${item.path}:${item.sizeBytes}`)
      .join("|")}`,
  );
  const replacePendingKey = buildReplacePendingKey(input.replacePending);
  const derivedIds = deriveSubmissionIds(input.requestId);
  const explicitTurnId = input.clientTurnId?.trim() || null;
  const explicitPendingId = input.clientPendingId?.trim() || null;
  const effectiveTurnId = explicitTurnId || derivedIds.turnId;
  const effectivePendingId = explicitPendingId || derivedIds.pendingId;

  const existing = sendDedupe.get(input.requestId);
  if (existing) {
    if (
      !isMatchingSendDedupeEntry(existing, {
        sessionUri: input.sessionUri,
        requestedChatUri,
        mode: effectiveMode,
        promptHash,
        replacePendingKey,
        explicitTurnId,
        explicitPendingId,
      })
    ) {
      throw tagDefiniteSendError(
        new BridgeError(
          "请求 ID 冲突：该 requestId 已用于其他对话或不同提交内容，请勿复用（未向当前对话发送）。",
          {
            code: "REQUEST_ID_CONFLICT",
            details: {
              sendPhase: "pre_dispatch",
              dispatched: false,
              requestId: input.requestId,
            },
          },
        ),
      );
    }
    if (existing.value) {
      emitFollowUpMutationChange(input, existing.value);
      return { ...existing.value, deduplicated: true };
    }
    if (existing.promise) {
      const resolved = await existing.promise;
      emitFollowUpMutationChange(input, resolved);
      return { ...resolved, deduplicated: true };
    }
    if (existing.uncertain) {
      // Never blindly re-dispatch an already-transmitted uncertain requestId:
      // check read-only detail on the exact original target first in case the host finished recording it.
      try {
        const probeChat = existing.chatUri || existing.requestedChatUri || undefined;
        const probe = await fetchSessionDetail(existing.sessionUri, {
          turns: 5,
          chat: probeChat,
          endpointOptions,
        });
        const probeSessionMatches =
          probe.detail.resource === existing.sessionUri ||
          probe.detail.resource === input.sessionUri ||
          (Boolean(existing.resolvedSessionUri) && probe.detail.resource === existing.resolvedSessionUri);
        const probeChatMatches =
          !existing.chatUri ||
          !probe.detail.chatUri ||
          probe.detail.chatUri === existing.chatUri;
        const matchedTurn = probeSessionMatches && probeChatMatches
          ? probe.detail.turns.find((t) => t.id === existing.uncertain!.turnId)
          : undefined;
        const matchedPending = probeSessionMatches && probeChatMatches
          ? (probe.detail.pendingMessages ?? []).find((p) => p.id === existing.uncertain!.pendingId)
          : undefined;
        if (matchedTurn || matchedPending) {
          const resolvedChat = probe.detail.chatUri || probeChat || "";
          const recordedSelection = resolveSentTurnSelection({
            sessionUri: probe.detail.resource,
            chatUri: resolvedChat,
            ...(matchedTurn ? { turnId: matchedTurn.id } : { pendingId: matchedPending!.id }),
          });
          const reconciledModel =
            recordedSelection?.model || matchedPending?.model || matchedTurn?.requestedModel || "";
          const reconciledThinking = recordedSelection
            ? recordedSelection.thinking
            : matchedPending?.thinking ?? matchedTurn?.requestedThinking ?? null;
          const pendingReplacement = existing.uncertain.replacePending ?? input.replacePending;
          const replacedPending = pendingReplacement
            ? await executeReplacePending(
                probe.detail.resource,
                resolvedChat || undefined,
                pendingReplacement,
                endpointOptions,
              )
            : undefined;
          const reconciledVal: RpcOutput<typeof sendFollowUpRpc> = {
            resource: probe.detail.resource,
            chatUri: resolvedChat,
            turnId: matchedTurn ? matchedTurn.id : "",
            pendingId: matchedPending ? matchedPending.id : null,
            mode: matchedTurn ? "turn" : matchedPending!.kind,
            title: probe.detail.title || "",
            model: reconciledModel,
            thinking: reconciledThinking,
            deduplicated: true,
            reconciled: true,
            modelPreferencesWarning: rememberUsedModel(
              reconciledModel || null,
              reconciledThinking,
              recordedSelection?.thinkingExplicit ??
                (matchedTurn?.requestedThinkingSource === "explicit"),
            ),
            ...(replacedPending ? { replacedPending } : {}),
          };
          if (matchedPending) {
            emitPendingMessageChange({
              action: "upsert",
              sessionUri: probe.detail.resource,
              chatUri: resolvedChat || null,
              item: {
                id: matchedPending.id,
                kind: matchedPending.kind,
                text: matchedPending.text,
                model: matchedPending.model ?? reconciledVal.model ?? null,
                thinking: matchedPending.thinking ?? reconciledVal.thinking ?? null,
              },
            });
          }
          sendDedupe.set(input.requestId, {
            createdAtMs: Date.now(),
            sessionUri: existing.sessionUri,
            resolvedSessionUri: probe.detail.resource,
            requestedChatUri: existing.requestedChatUri,
            chatUri: resolvedChat || existing.chatUri,
            isDefaultChat:
              existing.isDefaultChat ??
              Boolean(probe.detail.defaultChat && resolvedChat && resolvedChat === probe.detail.defaultChat),
            mode: existing.mode,
            promptHash: existing.promptHash,
            replacePendingKey: existing.replacePendingKey,
            clientTurnId: existing.clientTurnId,
            clientPendingId: existing.clientPendingId,
            value: reconciledVal,
          });
          emitFollowUpMutationChange(input, reconciledVal);
          return reconciledVal;
        }
      } catch {
        // Keep uncertain state
      }
      throw new BridgeError(existing.uncertain.message, {
        code: "SEND_ACCEPTANCE_UNCERTAIN",
        details: { sendPhase: "post_dispatch", dispatched: true },
      });
    }
  }

  let sentIsDefaultChat: boolean | undefined;
  const run = (async (): Promise<RpcOutput<typeof sendFollowUpRpc>> => {
    const resolvedAttachments = await resolveAttachmentsForSend(input.attachments);
    const effectivePrompt = `${input.prompt}${resolvedAttachments.promptSuffix}`;
    const sent = await sendBridgeFollowUp(input.sessionUri, {
      prompt: effectivePrompt,
      attachments: resolvedAttachments.images,
      chat: input.chatUri ?? undefined,
      model: input.model?.trim() || undefined,
      thinking:
        input.thinking === undefined
          ? undefined
          : input.thinking && input.thinking.trim()
            ? input.thinking.trim()
            : null,
      thinkingExplicit: input.thinkingExplicit,
      mode: effectiveMode,
      turnId: effectiveTurnId,
      pendingId: effectivePendingId,
      endpointOptions,
    });
    const modelPreferencesWarning = rememberUsedModel(
      sent.model,
      sent.thinking,
      input.thinkingExplicit === true,
    );
    sentIsDefaultChat = sent.isDefaultChat;
    emitFollowUpMutationChange(input, sent, effectivePrompt);
    if ((sent.mode === "queued" || sent.mode === "steering") && sent.pendingId) {
      emitPendingMessageChange({
        action: "upsert",
        sessionUri: sent.resource,
        chatUri: sent.chatUri || null,
        item: {
          id: sent.pendingId,
          kind: sent.mode,
          text: effectivePrompt.trim(),
          model: sent.model ?? null,
          thinking: sent.thinking ?? null,
        },
      });
    }
    armPhoneWatchdog(sent.resource, sent.chatUri, endpointOptions);

    // Server-coordinated post-send replacement of an edited queued/steering item:
    // Executes right after the new message is accepted by VS Code using hash-checked
    // removal, so even if the phone disconnects, backgrounds, or switches chats while
    // sending, the superseded original item is still reliably cleaned up.
    const replacedPending = input.replacePending
      ? await executeReplacePending(
          input.sessionUri,
          sent.chatUri,
          input.replacePending,
          endpointOptions,
        )
      : undefined;

    return {
      resource: sent.resource,
      chatUri: sent.chatUri,
      turnId: sent.turnId,
      pendingId: sent.pendingId ?? null,
      mode: sent.mode,
      title: sent.title,
      model: sent.model,
      thinking: sent.thinking,
      deduplicated: false,
      modelPreferencesWarning,
      ...(sent.reconciled ? { reconciled: true } : {}),
      ...(replacedPending ? { replacedPending } : {}),
    };
  })();

  sendDedupe.set(input.requestId, {
    createdAtMs: nowMs,
    sessionUri: input.sessionUri,
    requestedChatUri,
    chatUri: requestedChatUri,
    mode: effectiveMode,
    promptHash,
    replacePendingKey,
    clientTurnId: effectiveTurnId,
    clientPendingId: effectivePendingId,
    promise: run,
  });
  try {
    const value = await run;
    sendDedupe.set(input.requestId, {
      createdAtMs: Date.now(),
      sessionUri: input.sessionUri,
      resolvedSessionUri: value.resource,
      requestedChatUri,
      chatUri: value.chatUri || requestedChatUri,
      isDefaultChat: sentIsDefaultChat,
      mode: effectiveMode,
      promptHash,
      replacePendingKey,
      clientTurnId: effectiveTurnId,
      clientPendingId: effectivePendingId,
      value,
    });
    return value;
  } catch (err) {
    if (err instanceof BridgeError && err.code === "SEND_ACCEPTANCE_UNCERTAIN") {
      const details = (err.details && typeof err.details === "object" ? err.details : {}) as Record<
        string,
        unknown
      >;
      const uncertainMode =
        details.mode === "steering" || details.mode === "queued" ? details.mode : "turn";
      const uncertainChatUri =
        (typeof details.chatUri === "string" && details.chatUri.trim()
          ? details.chatUri.trim()
          : null) || requestedChatUri;
      const uncertainSessionUri =
        typeof details.sessionUri === "string" && details.sessionUri.trim()
          ? details.sessionUri.trim()
          : input.sessionUri;
      sendDedupe.set(input.requestId, {
        createdAtMs: Date.now(),
        sessionUri: input.sessionUri,
        resolvedSessionUri: uncertainSessionUri,
        requestedChatUri,
        chatUri: uncertainChatUri,
        isDefaultChat: typeof details.isDefaultChat === "boolean" ? details.isDefaultChat : undefined,
        mode: effectiveMode,
        promptHash,
        replacePendingKey,
        clientTurnId: effectiveTurnId,
        clientPendingId: effectivePendingId,
        uncertain: {
          turnId: typeof details.turnId === "string" && details.turnId ? details.turnId : effectiveTurnId,
          pendingId:
            typeof details.pendingId === "string" && details.pendingId
              ? details.pendingId
              : effectivePendingId,
          mode: uncertainMode,
          message: err.message,
          ...(input.replacePending ? { replacePending: input.replacePending } : {}),
        },
      });
      throw err;
    }
    if (sendDedupe.get(input.requestId)?.promise === run) {
      sendDedupe.delete(input.requestId);
    }
    throw tagDefiniteSendError(err);
  }
}

export async function handleEditPendingMessage(
  input: RpcInput<typeof editPendingMessageRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof editPendingMessageRpc>> {
  const nowMs = Date.now();
  pruneDedupe(editPendingDedupe, nowMs);
  const existing = editPendingDedupe.get(input.requestId);
  if (existing?.value) return { ...existing.value, deduplicated: true };
  if (existing?.promise) return { ...(await existing.promise), deduplicated: true };

  const run = (async (): Promise<RpcOutput<typeof editPendingMessageRpc>> => {
    const res = await updateBridgePendingMessage(input.sessionUri, {
      id: input.id,
      kind: input.kind,
      prompt: input.prompt,
      model: input.model?.trim() || undefined,
      thinking:
        input.thinking === undefined
          ? undefined
          : input.thinking && input.thinking.trim()
            ? input.thinking.trim()
            : null,
      chat: input.chatUri ?? undefined,
      endpointOptions,
    });
    rememberSentTurnSelection({
      sessionUri: res.resource,
      chatUri: res.chatUri,
      pendingId: res.id,
      model: res.model ?? undefined,
      thinking: res.thinking ?? null,
      thinkingExplicit: input.thinkingExplicit === true,
      promptText: res.text,
    });
    return {
      resource: res.resource,
      chatUri: res.chatUri,
      id: res.id,
      kind: res.kind,
      text: res.text,
      model: res.model,
      thinking: res.thinking,
      message: res.kind === "steering" ? "已更新插队消息。" : "已更新排队消息。",
      deduplicated: false,
    };
  })();

  editPendingDedupe.set(input.requestId, { createdAtMs: nowMs, promise: run });
  try {
    const value = await run;
    editPendingDedupe.set(input.requestId, { createdAtMs: Date.now(), value });
    return value;
  } catch (err) {
    editPendingDedupe.delete(input.requestId);
    throw err;
  }
}

export async function handleRemovePendingMessage(
  input: RpcInput<typeof removePendingMessageRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof removePendingMessageRpc>> {
  const nowMs = Date.now();
  pruneDedupe(removePendingDedupe, nowMs);
  const existing = removePendingDedupe.get(input.requestId);
  if (existing?.value) return { ...existing.value, deduplicated: true };
  if (existing?.promise) return { ...(await existing.promise), deduplicated: true };

  const run = (async (): Promise<RpcOutput<typeof removePendingMessageRpc>> => {
    const res = await removeBridgePendingMessage(input.sessionUri, {
      id: input.id,
      kind: input.kind,
      expectedTextHash: input.expectedTextHash?.trim() || undefined,
      chat: input.chatUri ?? undefined,
      endpointOptions,
    });
    if (res.removed) {
      emitPendingMessageChange({
        action: "remove",
        sessionUri: res.resource || input.sessionUri,
        chatUri: res.chatUri || input.chatUri || null,
        id: res.id,
        kind: res.kind,
      });
    }
    emitChatMutationChange({
      kind: "refresh",
      sessionUri: res.resource || input.sessionUri,
      chatUri: res.chatUri || input.chatUri || null,
      reason: "remove-pending",
    });
    const message =
      res.status === "already_consumed"
        ? "该排队项已不在队列中（可能已被宿主开始执行），未执行移除。"
        : res.status === "content_mismatch"
          ? "该排队项内容已变化，未执行移除，请检查队列。"
          : res.kind === "steering"
            ? "已撤回插队消息。"
            : "已移除排队消息。";
    return {
      resource: res.resource,
      chatUri: res.chatUri,
      id: res.id,
      kind: res.kind,
      removed: res.removed,
      status: res.status,
      message,
      deduplicated: false,
    };
  })();

  removePendingDedupe.set(input.requestId, { createdAtMs: nowMs, promise: run });
  try {
    const value = await run;
    removePendingDedupe.set(input.requestId, { createdAtMs: Date.now(), value });
    return value;
  } catch (err) {
    removePendingDedupe.delete(input.requestId);
    throw err;
  }
}

export async function handleReleaseActiveClient(
  input: RpcInput<typeof releaseActiveClientRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof releaseActiveClientRpc>> {
  const res = await releaseBridgeActiveClient(input.sessionUri, {
    clientId: input.clientId,
    endpointOptions,
  });
  emitChatMutationChange({
    kind: "refresh",
    sessionUri: res.resource || input.sessionUri,
    chatUri: null,
    reason: "release-client",
  });
  return {
    resource: res.resource,
    clientId: res.clientId,
    message: `已解绑无响应客户端 ${res.clientId.slice(0, 8)}，可继续重试。`,
  };
}

export async function handleStopChat(
  input: RpcInput<typeof stopChatRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof stopChatRpc>> {
  cancelTurnWatchdog(input.sessionUri);
  markUserStoppedSession(input.sessionUri);
  const res = await stopBridgeChat(input.sessionUri, {
    chat: input.chatUri ?? undefined,
    endpointOptions,
  });
  const message =
    res.fallback && res.fallbackMessage
      ? res.fallbackMessage
      : res.cancelled === 0
        ? "当前没有正在运行的回复。"
        : `已停止 ${res.cancelled} 个正在运行的回复。`;
  emitChatMutationChange({
    kind: "refresh",
    sessionUri: res.resource || input.sessionUri,
    chatUri: input.chatUri ?? null,
    reason: "stop",
  });
  return {
    resource: res.resource,
    title: res.title,
    cancelled: res.cancelled,
    message,
  };
}

export async function handleAnswerInput(
  input: RpcInput<typeof answerInputRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof answerInputRpc>> {
  const nowMs = Date.now();
  pruneDedupe(answerDedupe, nowMs);

  const existing = answerDedupe.get(input.requestId);
  if (existing) {
    if (existing.value) {
      emitAnswerMutationChange(input, existing.value);
      return { ...existing.value, deduplicated: true };
    }
    if (existing.promise) {
      const resolved = await existing.promise;
      emitAnswerMutationChange(input, resolved);
      return { ...resolved, deduplicated: true };
    }
  }

  const run = (async (): Promise<RpcOutput<typeof answerInputRpc>> => {
    const res = await answerBridgeInput(input.sessionUri, {
      requestId: input.inputRequestId,
      chat: input.chatUri ?? undefined,
      response: input.response,
      answers: input.answers,
      endpointOptions,
    });
    const message =
      res.response === "accept"
        ? "已提交回答，对话将继续执行。"
        : res.response === "decline"
          ? "已拒绝该输入请求。"
          : "已取消该输入请求。";
    return {
      resource: res.resource,
      chatUri: res.chatUri,
      inputRequestId: res.requestId,
      response: res.response,
      message,
      deduplicated: false,
    };
  })();

  answerDedupe.set(input.requestId, { createdAtMs: nowMs, promise: run });
  try {
    const value = await run;
    answerDedupe.set(input.requestId, { createdAtMs: Date.now(), value });
    emitAnswerMutationChange(input, value);
    return value;
  } catch (err) {
    answerDedupe.delete(input.requestId);
    throw err;
  }
}

export async function handleConfirmTool(
  input: RpcInput<typeof confirmToolRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof confirmToolRpc>> {
  const nowMs = Date.now();
  pruneDedupe(confirmDedupe, nowMs);

  const existing = confirmDedupe.get(input.requestId);
  if (existing) {
    if (existing.value) {
      emitConfirmMutationChange(input, existing.value);
      return { ...existing.value, deduplicated: true };
    }
    if (existing.promise) {
      const resolved = await existing.promise;
      emitConfirmMutationChange(input, resolved);
      return { ...resolved, deduplicated: true };
    }
  }

  const run = (async (): Promise<RpcOutput<typeof confirmToolRpc>> => {
    const res = await confirmBridgeToolCall(input.sessionUri, {
      turnId: input.turnId,
      toolCallId: input.toolCallId,
      approved: input.approved,
      isResultConfirmation: input.isResultConfirmation,
      selectedOptionId: input.selectedOptionId ?? undefined,
      reasonMessage: input.reasonMessage ?? undefined,
      chat: input.chatUri ?? undefined,
      endpointOptions,
    });
    const message = res.approved
      ? `已允许执行：${res.toolName}`
      : `已拒绝执行：${res.toolName}`;
    return {
      resource: res.resource,
      chatUri: res.chatUri,
      turnId: res.turnId,
      toolCallId: res.toolCallId,
      approved: res.approved,
      message,
      deduplicated: false,
    };
  })();

  confirmDedupe.set(input.requestId, { createdAtMs: nowMs, promise: run });
  try {
    const value = await run;
    confirmDedupe.set(input.requestId, { createdAtMs: Date.now(), value });
    emitConfirmMutationChange(input, value);
    return value;
  } catch (err) {
    confirmDedupe.delete(input.requestId);
    throw err;
  }
}

function normalizePendingOrigin(raw: unknown): PendingMessageOrigin | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.id !== "string" ||
    !rec.id.trim() ||
    (rec.kind !== "steering" && rec.kind !== "queued") ||
    typeof rec.originalTextHash !== "string" ||
    !rec.originalTextHash.trim()
  ) {
    return undefined;
  }
  return {
    id: rec.id,
    kind: rec.kind,
    originalTextHash: rec.originalTextHash.trim().toLowerCase(),
    ...(typeof rec.originalTextPreview === "string" && rec.originalTextPreview.length > 0
      ? { originalTextPreview: rec.originalTextPreview }
      : {}),
  };
}

function normalizePreservedEdits(
  rawList: unknown,
): NonNullable<NonNullable<RpcOutput<typeof getChatDraftRpc>["draft"]>["preservedEdits"]> | undefined {
  if (!Array.isArray(rawList)) return undefined;
  type PreservedItem = NonNullable<
    NonNullable<RpcOutput<typeof getChatDraftRpc>["draft"]>["preservedEdits"]
  >[number];
  const valid = rawList
    .filter(
      (item): item is PreservedItem =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof (item as Record<string, unknown>).id === "string" &&
            ((item as Record<string, unknown>).kind === "steering" ||
              (item as Record<string, unknown>).kind === "queued") &&
            typeof (item as Record<string, unknown>).text === "string" &&
            ((item as Record<string, unknown>).text as string).length > 0 &&
            typeof (item as Record<string, unknown>).savedAt === "string",
        ),
    )
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      text: item.text,
      ...(item.model !== undefined ? { model: typeof item.model === "string" ? item.model : null } : {}),
      ...(item.thinking !== undefined ? { thinking: typeof item.thinking === "string" ? item.thinking : null } : {}),
      ...(item.thinkingExplicit === true ? { thinkingExplicit: true } : {}),
      ...(typeof item.originalTextHash === "string" && item.originalTextHash.trim()
        ? { originalTextHash: item.originalTextHash.trim().toLowerCase() }
        : {}),
      ...(typeof item.originalTextPreview === "string" && item.originalTextPreview.length > 0
        ? { originalTextPreview: item.originalTextPreview }
        : {}),
      savedAt: item.savedAt,
      ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
    }));
  return valid.length > 0 ? valid : undefined;
}

function normalizePreservedComposeDrafts(
  rawList: unknown,
): NonNullable<NonNullable<RpcOutput<typeof getComposeDraftRpc>["draft"]>["preservedDrafts"]> | undefined {
  if (!Array.isArray(rawList)) return undefined;
  type Item = NonNullable<
    NonNullable<RpcOutput<typeof getComposeDraftRpc>["draft"]>["preservedDrafts"]
  >[number];
  const valid: Item[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;
    valid.push({
      id: rec.id,
      title: typeof rec.title === "string" ? rec.title : "",
      prompt: typeof rec.prompt === "string" ? rec.prompt : "",
      cwd: typeof rec.cwd === "string" ? rec.cwd : "",
      workspaceless: Boolean(rec.workspaceless),
      model: typeof rec.model === "string" ? rec.model : "",
      thinking: typeof rec.thinking === "string" ? rec.thinking : null,
      savedAt: typeof rec.savedAt === "string" ? rec.savedAt : new Date().toISOString(),
      ...(typeof rec.sourceRevision === "number" && Number.isInteger(rec.sourceRevision) && rec.sourceRevision >= 0
        ? { sourceRevision: rec.sourceRevision }
        : rec.sourceRevision === null
          ? { sourceRevision: null }
          : {}),
      ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
    });
  }
  return valid.length > 0 ? valid : undefined;
}

const FORBIDDEN_DRAFT_OBJECT_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function normalizeInputDrafts(
  raw: unknown,
): NonNullable<RpcOutput<typeof getChatDraftRpc>["draft"]>["inputDrafts"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, Record<string, {
    selected?: string;
    selectedMany?: string[];
    freeform?: string;
    text?: string;
    booleanValue?: boolean;
  }>> = {};
  for (const [reqId, reqVal] of Object.entries(raw as Record<string, unknown>)) {
    if (!reqId || FORBIDDEN_DRAFT_OBJECT_KEYS.has(reqId)) continue;
    if (!reqVal || typeof reqVal !== "object" || Array.isArray(reqVal)) continue;
    const reqOut: Record<string, {
      selected?: string;
      selectedMany?: string[];
      freeform?: string;
      text?: string;
      booleanValue?: boolean;
    }> = {};
    for (const [qId, qVal] of Object.entries(reqVal as Record<string, unknown>)) {
      if (!qId || FORBIDDEN_DRAFT_OBJECT_KEYS.has(qId)) continue;
      if (!qVal || typeof qVal !== "object" || Array.isArray(qVal)) continue;
      const qRec = qVal as Record<string, unknown>;
      const cleanQ: {
        selected?: string;
        selectedMany?: string[];
        freeform?: string;
        text?: string;
        booleanValue?: boolean;
      } = {};
      if (typeof qRec.selected === "string") cleanQ.selected = qRec.selected;
      if (Array.isArray(qRec.selectedMany)) {
        const strs = qRec.selectedMany.filter((item): item is string => typeof item === "string");
        if (strs.length > 0 || qRec.selectedMany.length === 0) cleanQ.selectedMany = strs;
      }
      if (typeof qRec.freeform === "string") cleanQ.freeform = qRec.freeform;
      if (typeof qRec.text === "string") cleanQ.text = qRec.text;
      if (typeof qRec.booleanValue === "boolean") cleanQ.booleanValue = qRec.booleanValue;
      reqOut[qId] = cleanQ;
    }
    if (Object.keys(reqOut).length > 0) {
      out[reqId] = reqOut;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeChatConflictSnapshots(
  rawList: unknown,
): NonNullable<NonNullable<RpcOutput<typeof getChatDraftRpc>["draft"]>["conflictSnapshots"]> | undefined {
  if (!Array.isArray(rawList)) return undefined;
  type Item = NonNullable<
    NonNullable<RpcOutput<typeof getChatDraftRpc>["draft"]>["conflictSnapshots"]
  >[number];
  const valid: Item[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;
    const preservedEdits = normalizePreservedEdits(rec.preservedEdits);
    const sourcePending = normalizePendingOrigin(rec.sourcePending);
    const inputDrafts = normalizeInputDrafts(rec.inputDrafts);
    valid.push({
      id: rec.id,
      prompt: typeof rec.prompt === "string" ? rec.prompt : "",
      model: typeof rec.model === "string" ? rec.model : null,
      thinking: typeof rec.thinking === "string" ? rec.thinking : null,
      ...(rec.thinkingExplicit === true ? { thinkingExplicit: true } : {}),
      mode: rec.mode === "steer" || rec.mode === "queue" || rec.mode === "send" ? rec.mode : undefined,
      ...(sourcePending ? { sourcePending } : {}),
      ...(inputDrafts ? { inputDrafts } : {}),
      preservedEdits,
      savedAt: typeof rec.savedAt === "string" ? rec.savedAt : new Date().toISOString(),
      ...(typeof rec.sourceRevision === "number" && Number.isInteger(rec.sourceRevision) && rec.sourceRevision >= 0
        ? { sourceRevision: rec.sourceRevision }
        : rec.sourceRevision === null
          ? { sourceRevision: null }
          : {}),
      ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
    });
  }
  return valid.length > 0 ? valid : undefined;
}

function normalizeComposeDraftRecord(
  raw: ComposeDraftRecord,
): NonNullable<RpcOutput<typeof getComposeDraftRpc>["draft"]> {
  const preservedDrafts = normalizePreservedComposeDrafts(raw.preservedDrafts);
  return {
    title: typeof raw.title === "string" ? raw.title : "",
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    workspaceless: Boolean(raw.workspaceless),
    model: typeof raw.model === "string" ? raw.model : "",
    thinking: typeof raw.thinking === "string" ? raw.thinking : null,
    ...(preservedDrafts ? { preservedDrafts } : {}),
    revision:
      typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 0
        ? raw.revision
        : undefined,
    clientId: typeof raw.clientId === "string" && raw.clientId ? raw.clientId : undefined,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

function normalizeChatDraftRecord(
  sessionUri: string,
  raw: ChatDraftRecord,
): NonNullable<RpcOutput<typeof getChatDraftRpc>["draft"]> {
  const preservedEdits = normalizePreservedEdits(raw.preservedEdits);
  const conflictSnapshots = normalizeChatConflictSnapshots(raw.conflictSnapshots);
  const sourcePending = normalizePendingOrigin(raw.sourcePending);
  const activePreservedEditId =
    typeof raw.activePreservedEditId === "string" && raw.activePreservedEditId.trim()
      ? raw.activePreservedEditId
      : undefined;
  return {
    sessionUri,
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    model: typeof raw.model === "string" ? raw.model : null,
    thinking: typeof raw.thinking === "string" ? raw.thinking : null,
    ...(raw.thinkingExplicit === true ? { thinkingExplicit: true } : {}),
    mode: raw.mode === "steer" || raw.mode === "queue" || raw.mode === "send" ? raw.mode : undefined,
    ...(sourcePending ? { sourcePending } : {}),
    ...(activePreservedEditId ? { activePreservedEditId } : {}),
    inputDrafts: normalizeInputDrafts(raw.inputDrafts),
    preservedEdits,
    ...(conflictSnapshots ? { conflictSnapshots } : {}),
    revision:
      typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 0
        ? raw.revision
        : undefined,
    clientId: typeof raw.clientId === "string" && raw.clientId ? raw.clientId : undefined,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

function metaFromStoredEntry(entry: StoredChatDraftEntry | StoredComposeDraftEntry | null): DraftWriteMeta | null {
  if (!entry) return null;
  const updatedAt = typeof entry.updatedAt === "string" ? entry.updatedAt : null;
  const parsedMs = updatedAt ? Date.parse(updatedAt) : NaN;
  return {
    ms: Number.isFinite(parsedMs) ? parsedMs : 0,
    revision:
      typeof entry.revision === "number" && Number.isInteger(entry.revision) && entry.revision >= 0
        ? entry.revision
        : null,
    clientId: typeof entry.clientId === "string" && entry.clientId ? entry.clientId : null,
    updatedAt,
    tombstone: Boolean(entry._tombstone),
  };
}

/**
 * Mandatory server-enforced generation CAS invariant for BOTH chat and compose drafts:
 * 1. Empty slot (`!prev`, effective generation 0): accepts writes and explicit clears with
 *    `expectedRevision` of `0`, `null` (without a specific legacy `expectedUpdatedAt`), or
 *    omitted. Explicit clears ALWAYS persist a tombstone at server generation 1 so delayed
 *    pre-clear writes based on generation 0 are fenced and cannot resurrect text.
 * 2. Legacy unversioned live draft (`prev.revision === null`): editable/clearable ONLY when
 *    caller explicitly observed the legacy record (`expectedRevision` null/omitted) AND matched
 *    its exact `updatedAt`. The first successful save/clear migrates the slot to server gen 1.
 * 3. Server-versioned live draft OR tombstone (`prev.revision !== null`): EVERY save or clear
 *    MUST carry numeric `expectedRevision === prev.revision` and ALWAYS advances the server
 *    generation (including clearing an already-tombstoned slot, fencing prior generation N).
 *    Same-client identity, client-local revision numbers, timestamps / `expectedUpdatedAt`
 *    alone, and absent `clientId` can NEVER bypass this check.
 */
function evaluateDraftWriteOrder(params: {
  prev: DraftWriteMeta | null;
  incomingRev: number | null;
  incomingClientId: string | null;
  expectedRevision: number | null | undefined;
  expectedUpdatedAt: string | null | undefined;
}): { allowed: true } | { allowed: false; reason: "stale" | "conflict" } {
  const { prev, incomingRev, incomingClientId, expectedRevision, expectedUpdatedAt } = params;

  const hasExplicitExpectedRev = expectedRevision !== undefined;
  const hasExplicitExpectedUpdatedAt = expectedUpdatedAt !== undefined && expectedUpdatedAt !== null;

  // 1. Empty slot (effective generation 0)
  if (!prev) {
    if (hasExplicitExpectedRev && expectedRevision !== null && expectedRevision !== 0) {
      return { allowed: false, reason: "conflict" };
    }
    if (expectedRevision === null && hasExplicitExpectedUpdatedAt) {
      return { allowed: false, reason: "conflict" };
    }
    return { allowed: true };
  }

  // 2. Legacy unversioned live draft on disk (`prev.revision === null`)
  if (prev.revision === null) {
    const revOk = !hasExplicitExpectedRev || expectedRevision === null;
    const tsOk =
      hasExplicitExpectedUpdatedAt &&
      prev.updatedAt !== null &&
      expectedUpdatedAt === prev.updatedAt;
    if (revOk && tsOk) {
      return { allowed: true };
    }
    return { allowed: false, reason: "conflict" };
  }

  // 3. Server-versioned live draft OR tombstone (`prev.revision >= 1`): mandatory exact generation CAS
  if (
    typeof expectedRevision === "number" &&
    Number.isInteger(expectedRevision) &&
    expectedRevision === prev.revision
  ) {
    return { allowed: true };
  }

  const sameClient = Boolean(incomingClientId && prev.clientId && incomingClientId === prev.clientId);
  const isSameClientStale =
    sameClient &&
    ((typeof expectedRevision === "number" && expectedRevision < prev.revision) ||
      (expectedRevision === undefined && incomingRev !== null && incomingRev <= prev.revision));
  return { allowed: false, reason: isSameClientStale ? "stale" : "conflict" };
}

type NormalizedComposeSnapshot = NonNullable<
  NonNullable<RpcOutput<typeof getComposeDraftRpc>["draft"]>["preservedDrafts"]
>[number];

type NormalizedChatSnapshot = NonNullable<
  NonNullable<RpcOutput<typeof getChatDraftRpc>["draft"]>["conflictSnapshots"]
>[number];

function serverComposeSnapshotPayloadEqual(a: NormalizedComposeSnapshot, b: NormalizedComposeSnapshot): boolean {
  return (
    a.title === b.title &&
    a.prompt === b.prompt &&
    a.cwd === b.cwd &&
    a.workspaceless === b.workspaceless &&
    a.model === b.model &&
    (a.thinking ?? null) === (b.thinking ?? null)
  );
}

function serverQuestionDraftEqual(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if ((a.selected ?? "") !== (b.selected ?? "")) return false;
  if ((a.freeform ?? "") !== (b.freeform ?? "")) return false;
  if ((a.text ?? "") !== (b.text ?? "")) return false;
  if (a.booleanValue !== b.booleanValue) return false;
  const am = Array.isArray(a.selectedMany) ? a.selectedMany : [];
  const bm = Array.isArray(b.selectedMany) ? b.selectedMany : [];
  if (am.length !== bm.length) return false;
  for (let i = 0; i < am.length; i += 1) {
    if (am[i] !== bm[i]) return false;
  }
  return true;
}

function serverChatSnapshotPayloadEqual(a: NormalizedChatSnapshot, b: NormalizedChatSnapshot): boolean {
  if (a.prompt !== b.prompt) return false;
  if ((a.model ?? null) !== (b.model ?? null)) return false;
  if ((a.thinking ?? null) !== (b.thinking ?? null)) return false;
  if (Boolean(a.thinkingExplicit || a.thinking) !== Boolean(b.thinkingExplicit || b.thinking)) return false;
  if ((a.mode ?? undefined) !== (b.mode ?? undefined)) return false;
  const ao = a.sourcePending ?? null;
  const bo = b.sourcePending ?? null;
  if (Boolean(ao) !== Boolean(bo)) return false;
  if (ao && bo && (ao.id !== bo.id || ao.kind !== bo.kind || ao.originalTextHash !== bo.originalTextHash)) {
    return false;
  }
  const ae = a.preservedEdits ?? [];
  const be = b.preservedEdits ?? [];
  if (ae.length !== be.length) return false;
  for (let i = 0; i < ae.length; i += 1) {
    if (
      ae[i].id !== be[i].id ||
      ae[i].kind !== be[i].kind ||
      ae[i].text !== be[i].text ||
      (ae[i].model ?? null) !== (be[i].model ?? null) ||
      (ae[i].thinking ?? null) !== (be[i].thinking ?? null) ||
      Boolean(ae[i].thinkingExplicit || ae[i].thinking) !==
        Boolean(be[i].thinkingExplicit || be[i].thinking) ||
      (ae[i].originalTextHash ?? null) !== (be[i].originalTextHash ?? null)
    ) {
      return false;
    }
  }
  const aReqs = Object.keys(a.inputDrafts ?? {}).filter((k) => Object.keys(a.inputDrafts?.[k] ?? {}).length > 0);
  const bReqs = Object.keys(b.inputDrafts ?? {}).filter((k) => Object.keys(b.inputDrafts?.[k] ?? {}).length > 0);
  if (aReqs.length !== bReqs.length) return false;
  for (const reqId of aReqs) {
    const aMap = a.inputDrafts?.[reqId] ?? {};
    const bMap = b.inputDrafts?.[reqId] ?? {};
    const aKeys = Object.keys(aMap);
    const bKeys = Object.keys(bMap);
    if (aKeys.length !== bKeys.length) return false;
    for (const qId of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(bMap, qId)) return false;
      if (
        !serverQuestionDraftEqual(
          aMap[qId] as Record<string, unknown> | undefined,
          bMap[qId] as Record<string, unknown> | undefined,
        )
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Authoritative server-side preservation of recovery snapshots:
 * - Any existing snapshot NOT explicitly listed in `discardIds` is unconditionally preserved
 *   even if an older/unaware client omits the recovery field or sends an empty array/clear.
 * - Incoming snapshots with colliding IDs and differing payloads receive a unique ID rather
 *   than overwriting or dropping existing recovery records.
 */
function mergeRecoverySnapshotsAuthoritatively<T extends { id: string }>(
  existing: readonly T[] | undefined,
  incoming: readonly T[] | undefined,
  discardIds: ReadonlySet<string>,
  payloadEqual: (a: T, b: T) => boolean,
): T[] | undefined {
  const result: T[] = [];
  const usedIds = new Set<string>();

  const allocateUniqueId = (base: string): string => {
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let suffix = 2;
    while (usedIds.has(`${base}-${suffix}`)) {
      suffix += 1;
    }
    const next = `${base}-${suffix}`;
    usedIds.add(next);
    return next;
  };

  for (const item of existing ?? []) {
    if (discardIds.has(item.id)) continue;
    const id = allocateUniqueId(item.id);
    result.push(id === item.id ? item : { ...item, id });
  }

  for (const item of incoming ?? []) {
    if (discardIds.has(item.id)) continue;
    if (result.some((kept) => payloadEqual(kept, item))) continue;
    const id = allocateUniqueId(item.id);
    result.push(id === item.id ? item : { ...item, id });
  }

  return result.length > 0 ? result : undefined;
}

export async function handleGetComposeDraft(): Promise<RpcOutput<typeof getComposeDraftRpc>> {
  const entry = readComposeDraftEntry();
  if (!entry) {
    return { draft: null, currentRevision: 0, currentUpdatedAt: null };
  }
  const currentRevision =
    typeof entry.revision === "number" && Number.isInteger(entry.revision) && entry.revision >= 0
      ? entry.revision
      : null;
  const currentUpdatedAt = typeof entry.updatedAt === "string" ? entry.updatedAt : null;
  if (entry._tombstone) {
    return {
      draft: null,
      currentRevision: currentRevision ?? 0,
      currentUpdatedAt,
    };
  }
  return {
    draft: normalizeComposeDraftRecord(entry),
    currentRevision,
    currentUpdatedAt,
  };
}

export async function handleSaveComposeDraft(
  input: RpcInput<typeof saveComposeDraftRpc>,
): Promise<RpcOutput<typeof saveComposeDraftRpc>> {
  const onDisk = readComposeDraftEntry();
  const diskMeta = metaFromStoredEntry(onDisk);
  const prev = diskMeta ?? lastComposeDraftWriteMeta;
  const currentDraft = onDisk && !onDisk._tombstone ? normalizeComposeDraftRecord(onDisk) : null;

  const incomingRev =
    typeof input.draft?.revision === "number"
      ? input.draft.revision
      : typeof input.revision === "number"
        ? input.revision
        : null;
  const incomingUpdatedAt =
    typeof input.draft?.updatedAt === "string" && input.draft.updatedAt
      ? input.draft.updatedAt
      : typeof input.updatedAt === "string" && input.updatedAt
        ? input.updatedAt
        : null;
  const incomingClientId =
    typeof input.draft?.clientId === "string" && input.draft.clientId
      ? input.draft.clientId
      : typeof input.clientId === "string" && input.clientId
        ? input.clientId
        : null;

  const verdict = evaluateDraftWriteOrder({
    prev,
    incomingRev,
    incomingClientId,
    expectedRevision: input.expectedRevision,
    expectedUpdatedAt: input.expectedUpdatedAt,
  });
  if (!verdict.allowed) {
    return {
      saved: false,
      reason: verdict.reason,
      currentRevision: prev ? prev.revision : 0,
      currentUpdatedAt: prev?.updatedAt ?? null,
      currentDraft,
    };
  }

  const parsedMs = incomingUpdatedAt ? Date.parse(incomingUpdatedAt) : NaN;
  const storedMs = Number.isFinite(parsedMs) ? parsedMs : Math.max(Date.now(), (prev?.ms ?? 0) + 1);
  const storedUpdatedAt = incomingUpdatedAt || new Date(storedMs).toISOString();
  // Strictly server-assigned monotonically increasing generation (advances even on empty/tombstoned clear)
  const storedRev = (prev?.revision ?? 0) + 1;
  const discardIds = new Set(input.discardRecoverySnapshotIds ?? []);

  if (input.draft === null) {
    // Authoritative server preservation: an ordinary active-draft clear MUST retain
    // any saved `preservedDrafts` that were NOT explicitly listed in `discardRecoverySnapshotIds`,
    // while still clearing active fields and advancing server generation to fence prior writes.
    const survivingPreserved = mergeRecoverySnapshotsAuthoritatively(
      currentDraft?.preservedDrafts,
      undefined,
      discardIds,
      serverComposeSnapshotPayloadEqual,
    );
    if (survivingPreserved && survivingPreserved.length > 0) {
      const retainedRecord: ComposeDraftRecord = {
        title: "",
        prompt: "",
        cwd: "",
        workspaceless: false,
        model: "",
        thinking: null,
        preservedDrafts: survivingPreserved,
        revision: storedRev,
        ...(incomingClientId ? { clientId: incomingClientId } : {}),
        updatedAt: storedUpdatedAt,
      };
      writeComposeDraft(retainedRecord);
      lastComposeDraftWriteMeta = {
        ms: storedMs,
        revision: storedRev,
        clientId: incomingClientId,
        updatedAt: storedUpdatedAt,
        tombstone: false,
      };
      return {
        saved: true,
        reason: "ok",
        currentRevision: storedRev,
        currentUpdatedAt: storedUpdatedAt,
        currentDraft: normalizeComposeDraftRecord(retainedRecord),
      };
    }

    // No recovery snapshots remain: persist ordered fencing tombstone FIRST, then advance metadata.
    writeComposeDraft(null, {
      revision: storedRev,
      updatedAt: storedUpdatedAt,
      clientId: incomingClientId ?? undefined,
    });
    lastComposeDraftWriteMeta = {
      ms: storedMs,
      revision: storedRev,
      clientId: incomingClientId,
      updatedAt: storedUpdatedAt,
      tombstone: true,
    };
    return {
      saved: true,
      reason: "ok",
      currentRevision: storedRev,
      currentUpdatedAt: storedUpdatedAt,
      currentDraft: null,
    };
  }

  const draft = input.draft;
  const incomingPreserved = normalizePreservedComposeDrafts(draft.preservedDrafts);
  const preservedDrafts = mergeRecoverySnapshotsAuthoritatively(
    currentDraft?.preservedDrafts,
    incomingPreserved,
    discardIds,
    serverComposeSnapshotPayloadEqual,
  );
  const toStore: ComposeDraftRecord = {
    title: draft.title,
    prompt: draft.prompt,
    cwd: draft.cwd,
    workspaceless: draft.workspaceless,
    model: draft.model,
    thinking: draft.thinking,
    ...(preservedDrafts ? { preservedDrafts } : {}),
    revision: storedRev,
    ...(incomingClientId ? { clientId: incomingClientId } : {}),
    updatedAt: storedUpdatedAt,
  };
  writeComposeDraft(toStore);
  lastComposeDraftWriteMeta = {
    ms: storedMs,
    revision: storedRev,
    clientId: incomingClientId,
    updatedAt: storedUpdatedAt,
    tombstone: false,
  };
  return {
    saved: true,
    reason: "ok",
    currentRevision: storedRev,
    currentUpdatedAt: storedUpdatedAt,
    currentDraft: normalizeComposeDraftRecord(toStore),
  };
}

export async function handleGetChatDraft(
  input: RpcInput<typeof getChatDraftRpc>,
): Promise<RpcOutput<typeof getChatDraftRpc>> {
  const entry = readChatDraftEntry(input.sessionUri);
  if (!entry) {
    return { draft: null, currentRevision: 0, currentUpdatedAt: null };
  }
  const currentRevision =
    typeof entry.revision === "number" && Number.isInteger(entry.revision) && entry.revision >= 0
      ? entry.revision
      : null;
  const currentUpdatedAt = typeof entry.updatedAt === "string" ? entry.updatedAt : null;
  if (entry._tombstone) {
    return {
      draft: null,
      currentRevision: currentRevision ?? 0,
      currentUpdatedAt,
    };
  }
  return {
    draft: normalizeChatDraftRecord(input.sessionUri, entry),
    currentRevision,
    currentUpdatedAt,
  };
}

export async function handleSaveChatDraft(
  input: RpcInput<typeof saveChatDraftRpc>,
): Promise<RpcOutput<typeof saveChatDraftRpc>> {
  const key = input.sessionUri;
  // Always read authoritative disk entry (including tombstones) first so restart/reload
  // preserves ordering and corrupted storage is surfaced without overwriting drafts.
  const onDisk = readChatDraftEntry(key);
  const diskMeta = metaFromStoredEntry(onDisk);
  const prev = diskMeta ?? lastChatDraftWriteMeta.get(key) ?? null;
  const currentDraft = onDisk && !onDisk._tombstone ? normalizeChatDraftRecord(key, onDisk) : null;

  const incomingRev =
    typeof input.draft?.revision === "number"
      ? input.draft.revision
      : typeof input.revision === "number"
        ? input.revision
        : null;
  const incomingUpdatedAt =
    typeof input.draft?.updatedAt === "string" && input.draft.updatedAt
      ? input.draft.updatedAt
      : typeof input.updatedAt === "string" && input.updatedAt
        ? input.updatedAt
        : null;
  const incomingClientId =
    typeof input.draft?.clientId === "string" && input.draft.clientId
      ? input.draft.clientId
      : typeof input.clientId === "string" && input.clientId
        ? input.clientId
        : null;

  const verdict = evaluateDraftWriteOrder({
    prev,
    incomingRev,
    incomingClientId,
    expectedRevision: input.expectedRevision,
    expectedUpdatedAt: input.expectedUpdatedAt,
  });
  if (!verdict.allowed) {
    return {
      saved: false,
      reason: verdict.reason,
      currentRevision: prev ? prev.revision : 0,
      currentUpdatedAt: prev?.updatedAt ?? null,
      currentDraft,
    };
  }

  const parsedMs = incomingUpdatedAt ? Date.parse(incomingUpdatedAt) : NaN;
  const storedMs = Number.isFinite(parsedMs) ? parsedMs : Math.max(Date.now(), (prev?.ms ?? 0) + 1);
  const storedUpdatedAt = incomingUpdatedAt || new Date(storedMs).toISOString();
  // Strictly server-assigned monotonically increasing generation (advances even on empty/tombstoned clear)
  const storedRev = (prev?.revision ?? 0) + 1;
  const discardIds = new Set(input.discardRecoverySnapshotIds ?? []);

  if (input.draft === null) {
    // Authoritative server preservation: an ordinary active-draft clear MUST retain
    // any saved `conflictSnapshots` not explicitly listed in `discardRecoverySnapshotIds`,
    // while clearing active fields and advancing server generation to fence prior writes.
    const survivingSnapshots = mergeRecoverySnapshotsAuthoritatively(
      currentDraft?.conflictSnapshots,
      undefined,
      discardIds,
      serverChatSnapshotPayloadEqual,
    );
    if (survivingSnapshots && survivingSnapshots.length > 0) {
      const retainedRecord: ChatDraftRecord = {
        sessionUri: key,
        prompt: "",
        model: null,
        thinking: null,
        conflictSnapshots: survivingSnapshots,
        revision: storedRev,
        ...(incomingClientId ? { clientId: incomingClientId } : {}),
        updatedAt: storedUpdatedAt,
      };
      writeChatDraft(key, retainedRecord);
      recordLastChatDraftWriteMeta(key, {
        ms: storedMs,
        revision: storedRev,
        clientId: incomingClientId,
        updatedAt: storedUpdatedAt,
        tombstone: false,
      });
      return {
        saved: true,
        reason: "ok",
        currentRevision: storedRev,
        currentUpdatedAt: storedUpdatedAt,
        currentDraft: normalizeChatDraftRecord(key, retainedRecord),
      };
    }

    // No recovery snapshots remain: persist ordered fencing tombstone FIRST, then advance metadata.
    writeChatDraft(key, null, {
      revision: storedRev,
      updatedAt: storedUpdatedAt,
      clientId: incomingClientId ?? undefined,
    });
    recordLastChatDraftWriteMeta(key, {
      ms: storedMs,
      revision: storedRev,
      clientId: incomingClientId,
      updatedAt: storedUpdatedAt,
      tombstone: true,
    });
    return {
      saved: true,
      reason: "ok",
      currentRevision: storedRev,
      currentUpdatedAt: storedUpdatedAt,
      currentDraft: null,
    };
  }

  const draft = input.draft;
  // Never silently truncate recovered pending edits or strip meaningful whitespace!
  const preservedEdits = normalizePreservedEdits(draft.preservedEdits);
  const sourcePending = normalizePendingOrigin(draft.sourcePending);
  const activePreservedEditId =
    typeof draft.activePreservedEditId === "string" && draft.activePreservedEditId.trim()
      ? draft.activePreservedEditId
      : undefined;
  const incomingSnapshots = normalizeChatConflictSnapshots(draft.conflictSnapshots);
  const conflictSnapshots = mergeRecoverySnapshotsAuthoritatively(
    currentDraft?.conflictSnapshots,
    incomingSnapshots,
    discardIds,
    serverChatSnapshotPayloadEqual,
  );

  const toStore: ChatDraftRecord = {
    sessionUri: key,
    prompt: draft.prompt,
    model: draft.model,
    thinking: draft.thinking,
    ...(draft.thinkingExplicit === true ? { thinkingExplicit: true } : {}),
    mode: draft.mode,
    ...(sourcePending ? { sourcePending } : {}),
    ...(activePreservedEditId ? { activePreservedEditId } : {}),
    inputDrafts: normalizeInputDrafts(draft.inputDrafts),
    preservedEdits,
    ...(conflictSnapshots ? { conflictSnapshots } : {}),
    revision: storedRev,
    ...(incomingClientId ? { clientId: incomingClientId } : {}),
    updatedAt: storedUpdatedAt,
  };

  // Persist to disk FIRST; advance in-memory metadata ONLY if write succeeds.
  writeChatDraft(key, toStore);
  recordLastChatDraftWriteMeta(key, {
    ms: storedMs,
    revision: storedRev,
    clientId: incomingClientId,
    updatedAt: storedUpdatedAt,
    tombstone: false,
  });
  return {
    saved: true,
    reason: "ok",
    currentRevision: storedRev,
    currentUpdatedAt: storedUpdatedAt,
    currentDraft: normalizeChatDraftRecord(key, toStore),
  };
}

export async function handleGetUiState(
  input: RpcInput<typeof getUiStateRpc>,
): Promise<RpcOutput<typeof getUiStateRpc>> {
  const { ok, state, error } = readUiStateWithStatus();
  const key = input?.sessionKey?.trim() || "";
  const readingPosition =
    key && Object.hasOwn(state.readingPositions, key) ? state.readingPositions[key] : null;
  return {
    ok,
    state,
    ...(key ? { readingPosition } : {}),
    ...(error ? { error } : {}),
  };
}

export async function handleSaveUiState(
  input: RpcInput<typeof saveUiStateRpc>,
): Promise<RpcOutput<typeof saveUiStateRpc>> {
  try {
    updateUiState({
      ...(input.mobileDensity !== undefined ? { mobileDensity: input.mobileDensity } : {}),
      ...(input.landscapeKeyboardMode !== undefined
        ? { landscapeKeyboardMode: input.landscapeKeyboardMode }
        : {}),
      ...(input.lastComposerSelection !== undefined
        ? { lastComposerSelection: input.lastComposerSelection }
        : {}),
      ...(input.thinkingForModel !== undefined ? { thinkingForModel: input.thinkingForModel } : {}),
      ...(input.readingPosition !== undefined ? { readingPosition: input.readingPosition } : {}),
      ...(input.acknowledgedFailure !== undefined
        ? { acknowledgedFailure: input.acknowledgedFailure }
        : {}),
      ...(input.readStateOverride !== undefined
        ? { readStateOverride: input.readStateOverride }
        : {}),
      ...(input.pinStateOverride !== undefined
        ? { pinStateOverride: input.pinStateOverride }
        : {}),
      ...(input.sessionAlias !== undefined ? { sessionAlias: input.sessionAlias } : {}),
      ...(input.pcPinnedFile !== undefined ? { pcPinnedFile: input.pcPinnedFile } : {}),
      ...(input.pcRecentlyOpenedFile !== undefined
        ? { pcRecentlyOpenedFile: input.pcRecentlyOpenedFile }
        : {}),
    });
    if (input.acknowledgedFailure !== undefined) {
      const sessionUri = input.acknowledgedFailure.sessionUri.trim();
      const chatUri = input.acknowledgedFailure.chatUri?.trim() || null;
      syncAcknowledgedFailureInHealthCache(
        sessionUri,
        input.acknowledgedFailure.record,
        chatUri,
      );
      emitFailureAckChange({
        sessionUri,
        chatUri,
        record: input.acknowledgedFailure.record,
      });
    }
    if (input.readStateOverride !== undefined) {
      emitReadStateChange({
        sessionUri: input.readStateOverride.sessionUri.trim(),
        isRead: input.readStateOverride.record?.isRead ?? null,
      });
    }
    if (input.pinStateOverride !== undefined) {
      const record = input.pinStateOverride.record;
      emitPinStateChange({
        sessionUri: input.pinStateOverride.sessionUri.trim(),
        isPinned: record?.isPinned ?? false,
        pinSource: record
          ? record.hostSynced === true
            ? "vscode"
            : "local"
          : null,
      });
    }
    return { saved: true, error: null };
  } catch (err) {
    return {
      saved: false,
      error: safeErrorMessage(err),
    };
  }
}

export async function handleSetSessionRead(
  input: RpcInput<typeof setSessionReadRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof setSessionReadRpc>> {
  try {
    const res = await setBridgeSessionRead(input.sessionUri, input.isRead, {
      hostModifiedAt: input.hostModifiedAt ?? null,
      endpointOptions,
    });
    emitReadStateChange({
      sessionUri: res.resource,
      isRead: res.isRead,
      hostSynced: res.hostSynced,
    });
    return {
      ok: true,
      resource: res.resource,
      isRead: res.isRead,
      hostSynced: res.hostSynced,
      fallbackPersisted: res.fallbackPersisted,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      resource: input.sessionUri.trim(),
      isRead: input.isRead,
      hostSynced: false,
      fallbackPersisted: false,
      error: safeErrorMessage(err),
    };
  }
}

export async function handleRenameSession(
  input: RpcInput<typeof renameSessionRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof renameSessionRpc>> {
  try {
    const res = await setBridgeSessionTitle(input.sessionUri, input.title, {
      endpointOptions,
    });
    return { ...res, error: null };
  } catch (err) {
    return {
      ok: false,
      resource: input.sessionUri.trim(),
      title: input.title,
      hostSynced: false,
      error: safeErrorMessage(err),
    };
  }
}

export async function handleSetSessionPinned(
  input: RpcInput<typeof setSessionPinnedRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof setSessionPinnedRpc>> {
  try {
    const res = await setBridgeSessionPinned(input.sessionUri, input.isPinned, {
      endpointOptions,
    });
    emitPinStateChange({
      sessionUri: res.resource,
      isPinned: res.isPinned,
      pinSource: res.pinSource,
    });
    return { ...res, error: null };
  } catch (err) {
    return {
      ok: false,
      resource: input.sessionUri.trim(),
      isPinned: input.isPinned,
      pinSource: "local",
      hostSynced: false,
      hostSyncError: safeErrorMessage(err),
      error: safeErrorMessage(err),
    };
  }
}

export async function handleSetSessionArchived(
  input: RpcInput<typeof setSessionArchivedRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof setSessionArchivedRpc>> {
  try {
    const res = await setBridgeSessionArchived(input.sessionUri, input.isArchived, {
      endpointOptions,
    });
    return { ...res, error: null };
  } catch (err) {
    return {
      ok: false,
      resource: input.sessionUri.trim(),
      isArchived: input.isArchived,
      hostSynced: false,
      error: safeErrorMessage(err),
    };
  }
}

export async function handleDeleteSession(
  input: RpcInput<typeof deleteSessionRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof deleteSessionRpc>> {
  try {
    const res = await deleteBridgeSession(input.sessionUri, { endpointOptions });
    return { ...res, error: null };
  } catch (err) {
    return {
      ok: false,
      resource: input.sessionUri.trim(),
      deleted: false,
      uncertain: err instanceof BridgeError && err.code === "SESSION_DELETE_UNCONFIRMED",
      requestAccepted: false,
      requiresHostConfirmation: false,
      error: safeErrorMessage(err),
    };
  }
}

function classifyPushStatus(cfg: BridgeConfig): BridgeSettingsPushStatus {
  if (process.env.VSC_PUSH_SCRIPT !== undefined) {
    const envPush = process.env.VSC_PUSH_SCRIPT.trim();
    if (!envPush || envPush.toLowerCase() === "off" || envPush.toLowerCase() === "none") return "off";
    if (envPush.toLowerCase() === "auto") return "auto";
    return "custom";
  }
  const raw = typeof cfg.pushScript === "string" ? cfg.pushScript.trim() : "";
  if (!raw || raw.toLowerCase() === "auto") return "auto";
  if (raw.toLowerCase() === "off" || raw.toLowerCase() === "none") return "off";
  return "custom";
}

function normalizeConfiguredBlockedModels(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function buildSettingsSnapshot(params: {
  cfg: BridgeConfig;
  provider: string;
  connected: boolean;
  hostError: string | null;
  rawModels: AhpModelEntry[];
  modelCatalog?: ModelCatalogStatus;
  pushHealth?: BridgePushHealth;
}): BridgeSettingsSnapshot {
  const { cfg, provider, connected, hostError, rawModels, modelCatalog, pushHealth } = params;
  const configuredBlocked = normalizeConfiguredBlockedModels(cfg.blockedModels);
  const effectiveBlocked = getBlockedModels(cfg);
  const blockedModelsEnvOverride = process.env.VSC_BLOCKED_MODELS !== undefined;
  const defaultModelEnvOverride = process.env.VSC_DEFAULT_MODEL?.trim() || null;
  const configuredDefaultModel =
    typeof cfg.defaultModel === "string" && cfg.defaultModel.trim() ? cfg.defaultModel.trim() : null;
  const hostDefaultModel = connected
    ? (findHostDefaultEligibleModel(rawModels, effectiveBlocked)?.id ?? null)
    : null;
  const productDefaultModel = connected
    ? (rawModels.find(
        (model) =>
          model.id.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase() &&
          isModelEligible(model, effectiveBlocked),
      )?.id ?? null)
    : null;
  const automaticDefaultModel =
    defaultModelEnvOverride ||
    productDefaultModel ||
    hostDefaultModel ||
    DEFAULT_MODEL_ID;
  const effectiveDefaultModel =
    configuredDefaultModel || automaticDefaultModel;
  const nativePreferences = connected ? readVscodeModelPreferencesReadOnly({ provider }) : null;
  const models = connected ? mapEligibleModels(rawModels, effectiveDefaultModel, effectiveBlocked, {
    provider,
    hiddenModelIds: nativePreferences?.hiddenModelIds,
  }) : [];
  const configuredDefaultThinking =
    typeof cfg.defaultThinking === "string" && cfg.defaultThinking.trim()
      ? cfg.defaultThinking.trim().toLowerCase()
      : null;
  const defaultModelEntry =
    models.find((model) => model.id.toLowerCase() === effectiveDefaultModel.toLowerCase()) ?? null;
  const effectiveDefaultThinkingCandidate =
    configuredDefaultThinking ??
    (productDefaultModel &&
    effectiveDefaultModel.toLowerCase() === productDefaultModel.toLowerCase()
      ? DEFAULT_THINKING_LEVEL
      : null);
  const effectiveDefaultThinking =
    defaultModelEntry &&
    effectiveDefaultThinkingCandidate &&
    defaultModelEntry.thinkingLevels.includes(effectiveDefaultThinkingCandidate)
      ? effectiveDefaultThinkingCandidate
      : null;
  const automaticDefaultModelEntry =
    models.find(
      (model) => model.id.toLowerCase() === automaticDefaultModel.toLowerCase(),
    ) ?? null;
  const automaticDefaultThinking =
    productDefaultModel &&
    automaticDefaultModel.toLowerCase() === productDefaultModel.toLowerCase() &&
    automaticDefaultModelEntry?.thinkingLevels.includes(DEFAULT_THINKING_LEVEL)
      ? DEFAULT_THINKING_LEVEL
      : automaticDefaultModelEntry?.defaultThinking ?? null;

  return {
    connected,
    hostError,
    provider,
    defaultModel: configuredDefaultModel,
    defaultModelEnvOverride,
    effectiveDefaultModel,
    automaticDefaultModel,
    hostDefaultModel,
    defaultThinking: configuredDefaultThinking,
    effectiveDefaultThinking,
    automaticDefaultThinking,
    blockedModels: configuredBlocked,
    effectiveBlockedModels: effectiveBlocked,
    blockedModelsEnvOverride,
    notifyOnStall: cfg.notifyOnStall !== false,
    notifyOnComplete: cfg.notifyOnComplete === true,
    enablePaseoDesktopNotifications: cfg.enablePaseoDesktopNotifications === true,
    pushStatus: classifyPushStatus(cfg),
    ...(pushHealth ? { pushHealth } : {}),
    modelPreferencesWarning: nativePreferences?.warning ?? null,
    ...(modelCatalog ? { modelCatalog } : {}),
    models,
  };
}

async function probeHostCatalogForSettings(
  provider: string,
  endpointOptions?: Record<string, unknown>,
  blockedModelsOverride?: readonly string[],
): Promise<{
  connected: boolean;
  hostError: string | null;
  rawModels: AhpModelEntry[];
  modelCatalog?: ModelCatalogStatus;
}> {
  try {
    const ctx = await connectWithVersionCheck({
      requireKnownForWrite: false,
      initialSubscriptions: [ROOT_CHANNEL],
      endpointOptions,
    });
    try {
      if (ctx.fallback || !ctx.client) {
        return {
          connected: false,
          hostError: ctx.versionCheck.reason || "Unsupported VS Code agent host protocol version",
          rawModels: [],
        };
      }
      return {
        connected: true,
        hostError: null,
        rawModels: ctx.client.getProviderModels(provider),
        modelCatalog: buildModelCatalogStatus({
          agents: ctx.client.rootState?.agents ?? [],
          requestedProvider: provider,
          blockedModels: blockedModelsOverride ?? getBlockedModels(readConfig()),
        }),
      };
    } finally {
      ctx.client?.close();
    }
  } catch (err) {
    if (isHostUnavailableError(err)) {
      return {
        connected: false,
        hostError: safeErrorMessage(err),
        rawModels: [],
      };
    }
    throw err;
  }
}

export async function handleGetBridgeSettings(
  input: RpcInput<typeof getBridgeSettingsRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof getBridgeSettingsRpc>> {
  const cfg = readConfig();
  const provider = input?.provider?.trim() || cfg.provider || "copilotcli";
  const [catalog, pushHealth] = await Promise.all([
    probeHostCatalogForSettings(provider, endpointOptions),
    probePhonePushHealth(),
  ]);
  return buildSettingsSnapshot({
    cfg,
    provider,
    connected: catalog.connected,
    hostError: catalog.hostError,
    rawModels: catalog.rawModels,
    modelCatalog: catalog.modelCatalog,
    pushHealth,
  });
}

const KNOWN_OFFLINE_THINKING_TIERS = new Set(["low", "medium", "high", "xhigh", "max"]);

export async function handleSaveBridgeSettings(
  input: RpcInput<typeof saveBridgeSettingsRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof saveBridgeSettingsRpc>> {
  const existingCfg = readConfig();
  const nextCfg: BridgeConfig = { ...existingCfg };
  const provider = input?.provider?.trim() || nextCfg.provider || "copilotcli";

  if (input.blockedModels !== undefined) {
    const cleaned = normalizeConfiguredBlockedModels(input.blockedModels);
    if (cleaned.length > 0) {
      nextCfg.blockedModels = cleaned;
    } else {
      delete nextCfg.blockedModels;
    }
  }

  const effectiveBlocked = getBlockedModels(nextCfg);
  const catalog = await probeHostCatalogForSettings(
    provider,
    endpointOptions,
    effectiveBlocked,
  );

  if (input.defaultModel !== undefined) {
    const trimmed = typeof input.defaultModel === "string" ? input.defaultModel.trim() : "";
    if (!trimmed) {
      delete nextCfg.defaultModel;
    } else {
      try {
        const validated = validateModelPolicy(
          trimmed,
          catalog.connected ? catalog.rawModels : null,
          { blockedModels: effectiveBlocked },
        );
        nextCfg.defaultModel = validated;
      } catch (err) {
        return {
          saved: false,
          error: safeErrorMessage(err),
          settings: null,
        };
      }
    }
  } else if (nextCfg.defaultModel) {
    // Re-validate existing defaultModel whenever blockedModels changes so saved settings stay consistent.
    // Pass the live catalog entry (when connected and present) so display-name (`model.name`) rules are
    // also checked, without falsely failing unrelated partial updates if the saved model is offline.
    const matchedCatalogModel = catalog.connected
      ? (catalog.rawModels.find(
          (m) => m.id.toLowerCase() === nextCfg.defaultModel!.trim().toLowerCase(),
        ) ?? null)
      : null;
    try {
      validateModelPolicy(
        nextCfg.defaultModel,
        matchedCatalogModel ? [matchedCatalogModel] : null,
        { blockedModels: effectiveBlocked },
      );
    } catch (err) {
      return {
        saved: false,
        error: safeErrorMessage(err),
        settings: null,
      };
    }
  }

  const targetModelId =
    nextCfg.defaultModel ||
    process.env.VSC_DEFAULT_MODEL?.trim() ||
    (catalog.connected ? findHostDefaultEligibleModel(catalog.rawModels, effectiveBlocked)?.id : null) ||
    DEFAULT_MODEL_ID;
  const targetModelEntry = catalog.connected
    ? (catalog.rawModels.find(
        (m) => m.id.toLowerCase() === targetModelId.toLowerCase() && isModelEligible(m, effectiveBlocked),
      ) ?? null)
    : null;
  const targetThinkingLevels = extractModelThinkingLevels(targetModelEntry);

  if (input.defaultThinking !== undefined) {
    const trimmed = typeof input.defaultThinking === "string" ? input.defaultThinking.trim().toLowerCase() : "";
    if (!trimmed) {
      delete nextCfg.defaultThinking;
    } else if (catalog.connected && targetModelEntry) {
      if (targetThinkingLevels.length === 0) {
        return {
          saved: false,
          error: `Model "${targetModelEntry.id}" does not advertise configurable reasoning tiers on the VS Code host.`,
          settings: null,
        };
      }
      if (!targetThinkingLevels.includes(trimmed)) {
        return {
          saved: false,
          error: `Reasoning tier "${trimmed}" is not offered by "${targetModelEntry.id}" (choose: ${targetThinkingLevels.join(", ")}).`,
          settings: null,
        };
      }
      nextCfg.defaultThinking = trimmed;
    } else if (!KNOWN_OFFLINE_THINKING_TIERS.has(trimmed)) {
      return {
        saved: false,
        error: `Unsupported reasoning tier "${trimmed}" while host is offline (expected: low, medium, high, xhigh, max, or default).`,
        settings: null,
      };
    } else {
      nextCfg.defaultThinking = trimmed;
    }
  } else if (
    input.defaultModel !== undefined &&
    nextCfg.defaultThinking &&
    catalog.connected &&
    targetModelEntry &&
    !targetThinkingLevels.includes(nextCfg.defaultThinking.trim().toLowerCase())
  ) {
    // Switching default model drops an incompatible previously saved tier cleanly to native default.
    delete nextCfg.defaultThinking;
  }

  if (input.notifyOnStall !== undefined) {
    nextCfg.notifyOnStall = Boolean(input.notifyOnStall);
  }
  if (input.notifyOnComplete !== undefined) {
    nextCfg.notifyOnComplete = Boolean(input.notifyOnComplete);
  }
  if (input.enablePaseoDesktopNotifications !== undefined) {
    nextCfg.enablePaseoDesktopNotifications = Boolean(input.enablePaseoDesktopNotifications);
  }

  try {
    writeConfig(nextCfg);
  } catch (err) {
    return {
      saved: false,
      error: safeErrorMessage(err),
      settings: null,
    };
  }

  return {
    saved: true,
    error: null,
    settings: buildSettingsSnapshot({
      cfg: nextCfg,
      provider,
      connected: catalog.connected,
      hostError: catalog.hostError,
      rawModels: catalog.rawModels,
      modelCatalog: catalog.modelCatalog,
      pushHealth: await probePhonePushHealth(),
    }),
  };
}
