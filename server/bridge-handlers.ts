import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  answerBridgeInput,
  confirmBridgeToolCall,
  connectWithVersionCheck,
  createBridgeChat,
  fetchBridgeSessions,
  fetchSessionDetail,
  releaseBridgeActiveClient,
  removeBridgePendingMessage,
  sendBridgeFollowUp,
  serializeSessionSummary,
  stopBridgeChat,
  updateBridgePendingMessage,
  type BridgeSessionDetail,
  type InputNeededRecord,
  type SerializedSessionSummary,
} from "#bridge/commands";
import { extractStringOrMarkdown } from "#bridge/format";
import {
  BridgeError,
  classifyStatus,
  DEFAULT_MODEL_ID,
  isModelEligible,
  normalizeDirKey,
  ROOT_CHANNEL,
  vscodeUriToFsPath,
  type AhpChatSummary,
  type AhpModelEntry,
} from "#bridge/protocol";
import {
  getBlockedModels,
  readChatDraft,
  readChatDraftEntry,
  readComposeDraft,
  readComposeDraftEntry,
  readConfig,
  writeChatDraft,
  writeComposeDraft,
  type ChatDraftRecord,
  type ComposeDraftRecord,
  type StoredChatDraftEntry,
  type StoredComposeDraftEntry,
} from "#bridge/runtime";
import {
  answerInputRpc,
  confirmToolRpc,
  createChatRpc,
  editPendingMessageRpc,
  getAgyRunProgressRpc,
  getChatDraftRpc,
  getComposeDraftRpc,
  getComposeOptionsRpc,
  getSessionDetailRpc,
  listSessionsRpc,
  releaseActiveClientRpc,
  removePendingMessageRpc,
  saveChatDraftRpc,
  saveComposeDraftRpc,
  sendFollowUpRpc,
  stopChatRpc,
  type ChatSummary,
  type FolderOption,
  type InputNeededItem,
  type InputQuestion,
  type InputQuestionKind,
  type InputQuestionOption,
  type ModelOption,
  type PendingMessageOrigin,
  type PlanReviewInfo,
  type SessionDetail,
  type SessionSummary,
  type SessionUsage,
  type ShellAuthInfo,
  type ToolConfirmOption,
  type Turn,
} from "../shared/contracts";
import {
  cancelTurnWatchdog,
  collectListExactAgyClaims,
  computeNextWatchdogDelayMs,
  evaluateDetailHealth,
  evaluateSummaryHealth,
  getAgyRunsDir,
  getExcludedAgyRunIdsFromClaims,
  isValidAgyRunId,
  markUserStoppedSession,
  notifyHealthTransitionWithDiagnostic,
  notifyInputNeededWithDiagnostic,
  readAgyRunProgressById,
  resolveSafeAgyRunDir,
  scanRecentAgyRuns,
  scheduleTurnWatchdog,
  type HealthEvalOptions,
  type HealthNotifyDiagnostic,
  type TurnWatchdogOptions,
  type TurnWatchdogStepOutcome,
} from "./health-monitor";
import type { AgyReadOptions } from "./agy-runs";

const DEDUPE_TTL_MS = 90_000;
const DEDUPE_MAX_ENTRIES = 100;

interface DedupeEntry<T> {
  createdAtMs: number;
  value?: T;
  promise?: Promise<T>;
}

const createDedupe = new Map<string, DedupeEntry<RpcOutput<typeof createChatRpc>>>();
const sendDedupe = new Map<string, DedupeEntry<RpcOutput<typeof sendFollowUpRpc>>>();
const editPendingDedupe = new Map<string, DedupeEntry<RpcOutput<typeof editPendingMessageRpc>>>();
const removePendingDedupe = new Map<string, DedupeEntry<RpcOutput<typeof removePendingMessageRpc>>>();
const answerDedupe = new Map<string, DedupeEntry<RpcOutput<typeof answerInputRpc>>>();
const confirmDedupe = new Map<string, DedupeEntry<RpcOutput<typeof confirmToolRpc>>>();
interface DraftWriteMeta {
  ms: number;
  revision: number | null;
  clientId: string | null;
  updatedAt: string | null;
  tombstone: boolean;
}

let lastComposeDraftWriteMeta: DraftWriteMeta | null = null;
const lastChatDraftWriteMeta = new Map<string, DraftWriteMeta>();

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
    return trimmed ? trimmed.slice(0, 4000) : null;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.uri === "string" && rec.uri.trim()) {
      return rec.uri.trim();
    }
    try {
      const text = JSON.stringify(raw, null, 2);
      return text.slice(0, 4000);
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
      `chatInput:${chatUri || ""}:${requestId || headline.slice(0, 24)}`;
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

function buildBaseSessionSummary(s: SerializedSessionSummary): SessionSummary {
  const st = classifyStatus(s.status);
  const defaultChat = s.defaultChat ?? null;
  return {
    resource: s.resource,
    defaultChat,
    title: s.title?.trim() || "(未命名对话)",
    provider: s.provider || "copilotcli",
    status: s.status ?? 0,
    statusKey: st.key,
    statusLabel: st.word,
    active: s.active,
    folder: s.folder || "(workspaceless)",
    folderName: s.folderName ?? null,
    workspaceless: s.workspaceless,
    workingDirectories: s.workingDirectories || [],
    chatCount: s.chatCount,
    chats: (s.chats || []).map((c) => mapChatSummary(c, defaultChat)),
    model: s.model ?? null,
    external: s.external,
    createdAt: s.createdAt ?? null,
    modifiedAt: s.modifiedAt ?? null,
  };
}

export function mapSessionSummary(
  s: SerializedSessionSummary,
  agyRuns = scanRecentAgyRuns(),
  nowMs?: number,
  excludedAgyRunIds?: ReadonlySet<string>,
): SessionSummary {
  const base = buildBaseSessionSummary(s);
  const health = evaluateSummaryHealth(base, {
    agyRuns,
    ...(typeof nowMs === "number" ? { nowMs } : {}),
    ...(excludedAgyRunIds ? { excludedAgyRunIds } : {}),
  });
  return health ? { ...base, health } : base;
}

export function mapSessionSummariesWithClaims(
  rawSessions: readonly SerializedSessionSummary[],
  agyRuns = scanRecentAgyRuns(),
  nowMs = Date.now(),
): SessionSummary[] {
  const bases = rawSessions.map(buildBaseSessionSummary);
  const claims = collectListExactAgyClaims(bases, agyRuns, nowMs);
  return bases.map((base) => {
    const excludedAgyRunIds = getExcludedAgyRunIdsFromClaims(claims, base.resource);
    const health = evaluateSummaryHealth(base, { agyRuns, nowMs, excludedAgyRunIds });
    return health ? { ...base, health } : base;
  });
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
    if (s.health?.agyRun?.matchConfidence !== "weak") return s;
    const excluded = getExcludedAgyRunIdsFromClaims(claims, s.resource);
    if (!excluded.has(s.health.agyRun.runId)) return s;
    changed = true;
    const nextHealth = evaluateSummaryHealth(s, { agyRuns, nowMs, excludedAgyRunIds: excluded });
    if (nextHealth) return { ...s, health: nextHealth };
    const { health: _drop, ...withoutHealth } = s;
    return withoutHealth;
  });
  return changed ? reconciled : sessions;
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
  const folderName = cleanFolder ? (path.basename(cleanFolder) || cleanFolder) : null;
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

  const mappedTurns: Turn[] = rawTurns.map((t, idx) => ({
    id: t.id,
    turnNumber: turnOffset + idx + 1,
    startedAt: t.startedAt ?? null,
    userText: t.userText || "",
    model: t.model ?? null,
    usage: t.usage ?? null,
    toolCalls: (t.toolCalls || []).map((tc) => ({
      id: tc.id || "",
      name: tc.name || "tool",
      displayName: tc.displayName || tc.name || "tool",
      arg: tc.arg || "",
      status: tc.status || "completed",
      contributorKind: tc.contributorKind ?? null,
      contributorClientId: tc.contributorClientId ?? null,
      errorMessage: tc.errorMessage ?? null,
    })),
    assistantParts: t.assistantParts || [],
    reasoningParts: t.reasoningParts && t.reasoningParts.length > 0 ? t.reasoningParts : undefined,
    agyRunIds: t.agyRunIds && t.agyRunIds.length > 0 ? t.agyRunIds : undefined,
    finalAssistantText: t.finalAssistantText || "",
    inputRequests: t.inputRequests || [],
    errors: t.errors || [],
    state: t.state || "complete",
  }));

  const mapped: SessionDetail = {
    resource: detail.resource,
    defaultChat,
    chatUri: detail.chatUri ?? null,
    title: detail.title?.trim() || "(未命名对话)",
    provider: detail.provider || "copilotcli",
    status: detail.status ?? 0,
    statusKey: st.key,
    statusLabel: st.word,
    folder,
    folderName,
    workspaceless: detail.workspaceless,
    model: detail.model ?? null,
    modifiedAt: detail.modifiedAt ?? null,
    createdAt: detail.createdAt ?? null,
    chats: (detail.chats || []).map((c) => mapChatSummary(c, defaultChat)),
    activeClients: detail.activeClients || [],
    inputNeeded: (detail.inputNeeded || []).map((item) => describeInputNeeded(item, detail.chatUri ?? null)),
    pendingMessages: detail.pendingMessages || [],
    backgroundWork: detail.backgroundWork && detail.backgroundWork.length > 0 ? detail.backgroundWork : undefined,
    turns: mappedTurns,
    totalTurns,
    turnOffset,
    source: detail.source || "ahp",
    activity,
    sessionUsage: computeSessionUsage(mappedTurns),
  };

  mapped.health = evaluateDetailHealth(mapped, healthEvalOpts);
  return mapped;
}

export function mapEligibleModels(
  models: AhpModelEntry[],
  defaultModel: string | null,
  blockedModels: readonly string[] = [],
): ModelOption[] {
  const defaultLower = defaultModel ? defaultModel.toLowerCase() : null;
  return models
    .filter((m) => isModelEligible(m, blockedModels))
    .map((m) => {
      const levels = m.configSchema?.properties?.thinkingLevel?.enum;
      return {
        id: m.id,
        name: m.name || m.id,
        policyState: m.policyState ?? null,
        thinkingLevels: Array.isArray(levels) ? levels.filter((x): x is string => typeof x === "string") : [],
        isDefault: Boolean(defaultLower && m.id.toLowerCase() === defaultLower),
      };
    });
}

export function isHostUnavailableError(err: unknown): boolean {
  if (err instanceof BridgeError) {
    return (
      err.code === "NO_RUNNING_HOST" ||
      err.code === "CONNECT_TIMEOUT" ||
      err.code === "CONNECT_ERROR" ||
      err.code === "ENOENT" ||
      err.code === "ECONNREFUSED" ||
      err.code === "CONNECTION_CLOSED"
    );
  }
  return false;
}

export function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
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
  const evalOpts: HealthEvalOptions = {
    ...healthOpts,
    nowMs,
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
  if (process.env.VSC_DISABLE_STALL_PUSH === "1") return () => {};
  const now = watchdogOpts?.now ?? (() => Date.now());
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
    watchdogOpts,
  );
}

// ─── RPC Handlers ───────────────────────────────────────────────────────────

export async function handleListSessions(
  input: RpcInput<typeof listSessionsRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof listSessionsRpc>> {
  const updatedAt = new Date().toISOString();
  try {
    const res = await fetchBridgeSessions({
      active: input.active,
      cwd: input.cwd,
      all: true,
      updateLastLs: false,
      endpointOptions,
    });
    const nowMs = Date.now();
    const agyRuns = scanRecentAgyRuns(nowMs);
    let mapped = mapSessionSummariesWithClaims(res.sessions, agyRuns, nowMs);
    if (!res.fallback) {
      const hasLiveAgy = agyRuns.some((r) => r.alive);
      let probed = 0;
      for (let i = 0; i < mapped.length && probed < 6; i += 1) {
        const s = mapped[i];
        if (s.statusKey !== "running") continue;
        const needsProbe =
          s.health?.state === "stalled" ||
          s.health?.state === "background_waiting" ||
          s.health?.agyRun?.matchConfidence === "weak" ||
          (hasLiveAgy && s.health?.agyRun?.matchConfidence !== "exact");
        if (!needsProbe) continue;
        probed += 1;
        try {
          const detailRes = await fetchSessionDetail(s.resource, {
            turns: 1,
            chat: s.defaultChat ?? undefined,
            endpointOptions,
          });
          const claims = collectListExactAgyClaims(mapped, agyRuns, nowMs);
          const excludedAgyRunIds = getExcludedAgyRunIdsFromClaims(claims, s.resource);
          const evaluated =
            mapSessionDetail(detailRes.detail, null, {
              nowMs,
              agyRuns,
              allowDirectDiskLookup: true,
              excludedAgyRunIds,
            }).health ?? null;
          mapped[i] = {
            ...s,
            health: evaluated && (evaluated.state !== "healthy" || evaluated.agyRun) ? evaluated : null,
          };
        } catch {
          // Best-effort probe; keep summary health if detail probe fails
        }
      }
      mapped = reconcileListWeakAgyMatches(mapped, agyRuns, nowMs);
    }
    return {
      connected: true,
      hostError: null,
      codeVersion: res.codeVersion,
      protocolVersion: res.protocolVersion,
      fallback: res.fallback,
      versionWarning: res.versionWarning,
      totalCount: res.totalCount,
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
  return {
    detail: mapSessionDetail(res.detail),
    fallback: res.fallback,
    versionWarning: res.versionWarning,
    updatedAt: new Date().toISOString(),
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
  const blockedModels = getBlockedModels(cfg);
  const provider = input.provider || cfg.provider || "copilotcli";
  const defaultModel = cfg.defaultModel ?? DEFAULT_MODEL_ID;
  const rawDefaultThinking =
    typeof cfg.defaultThinking === "string" && cfg.defaultThinking.trim()
      ? cfg.defaultThinking.trim().toLowerCase()
      : null;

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
          provider,
          defaultModel,
          defaultThinking: null,
          blockedModels,
          models: [],
          folders: [],
        };
      }

      const rawModels = ctx.client.getProviderModels(provider);
      const models = mapEligibleModels(rawModels, defaultModel, blockedModels);
      const defaultModelEntry = models.find((m) => m.id.toLowerCase() === defaultModel.toLowerCase()) ?? null;
      const defaultThinking =
        defaultModelEntry && rawDefaultThinking && defaultModelEntry.thinkingLevels.includes(rawDefaultThinking)
          ? rawDefaultThinking
          : null;

      const sessions = await ctx.client.listSessions();
      const seen = new Map<string, FolderOption>();
      for (const s of sessions) {
        if (s._meta?.workspaceless) continue;
        for (const wd of s.workingDirectories || []) {
          const fsPath = vscodeUriToFsPath(wd);
          const key = normalizeDirKey(fsPath);
          const existing = seen.get(key);
          if (!existing) {
            seen.set(key, {
              name: path.basename(fsPath.replace(/[\\/]+$/, "")) || fsPath,
              path: fsPath,
              lastModified: s.modifiedAt ?? null,
              sessionCount: 1,
            });
          } else {
            existing.sessionCount += 1;
            if (Date.parse(s.modifiedAt || "") > Date.parse(existing.lastModified || "")) {
              existing.lastModified = s.modifiedAt ?? null;
            }
          }
        }
      }
      const folders = [...seen.values()].sort(
        (a, b) => (Date.parse(b.lastModified || "") || 0) - (Date.parse(a.lastModified || "") || 0),
      );

      return {
        connected: true,
        hostError: null,
        provider,
        defaultModel,
        defaultThinking,
        blockedModels,
        models,
        folders,
      };
    } finally {
      ctx.client?.close();
    }
  } catch (err) {
    if (isHostUnavailableError(err)) {
      return {
        connected: false,
        hostError: safeErrorMessage(err),
        provider,
        defaultModel,
        defaultThinking: null,
        blockedModels,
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

  const trimmedCwd = input.cwd?.trim() || "";
  const workspaceless = Boolean(input.workspaceless || !trimmedCwd);

  const run = (async (): Promise<RpcOutput<typeof createChatRpc>> => {
    const created = await createBridgeChat({
      cwd: workspaceless ? undefined : trimmedCwd,
      workspaceless,
      prompt: input.prompt,
      title: input.title?.trim() || undefined,
      model: input.model.trim(),
      thinking:
        input.thinking === undefined
          ? undefined
          : input.thinking && input.thinking.trim()
            ? input.thinking.trim()
            : null,
      provider: input.provider?.trim() || undefined,
      endpointOptions,
    });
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

export async function handleSendFollowUp(
  input: RpcInput<typeof sendFollowUpRpc>,
  endpointOptions?: Record<string, unknown>,
): Promise<RpcOutput<typeof sendFollowUpRpc>> {
  const nowMs = Date.now();
  pruneDedupe(sendDedupe, nowMs);

  const existing = sendDedupe.get(input.requestId);
  if (existing) {
    if (existing.value) {
      return { ...existing.value, deduplicated: true };
    }
    if (existing.promise) {
      const resolved = await existing.promise;
      return { ...resolved, deduplicated: true };
    }
  }

  const run = (async (): Promise<RpcOutput<typeof sendFollowUpRpc>> => {
    const sent = await sendBridgeFollowUp(input.sessionUri, {
      prompt: input.prompt,
      chat: input.chatUri ?? undefined,
      model: input.model?.trim() || undefined,
      thinking:
        input.thinking === undefined
          ? undefined
          : input.thinking && input.thinking.trim()
            ? input.thinking.trim()
            : null,
      mode: input.mode ?? "send",
      endpointOptions,
    });
    armPhoneWatchdog(sent.resource, sent.chatUri, endpointOptions);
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
    };
  })();

  sendDedupe.set(input.requestId, { createdAtMs: nowMs, promise: run });
  try {
    const value = await run;
    sendDedupe.set(input.requestId, { createdAtMs: Date.now(), value });
    return value;
  } catch (err) {
    sendDedupe.delete(input.requestId);
    throw err;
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
    if (existing.value) return { ...existing.value, deduplicated: true };
    if (existing.promise) {
      const resolved = await existing.promise;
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
    if (existing.value) return { ...existing.value, deduplicated: true };
    if (existing.promise) {
      const resolved = await existing.promise;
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
    valid.push({
      id: rec.id,
      prompt: typeof rec.prompt === "string" ? rec.prompt : "",
      model: typeof rec.model === "string" ? rec.model : null,
      thinking: typeof rec.thinking === "string" ? rec.thinking : null,
      mode: rec.mode === "steer" || rec.mode === "queue" || rec.mode === "send" ? rec.mode : undefined,
      ...(sourcePending ? { sourcePending } : {}),
      inputDrafts:
        rec.inputDrafts && typeof rec.inputDrafts === "object"
          ? (rec.inputDrafts as Item["inputDrafts"])
          : undefined,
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
    mode: raw.mode === "steer" || raw.mode === "queue" || raw.mode === "send" ? raw.mode : undefined,
    ...(sourcePending ? { sourcePending } : {}),
    ...(activePreservedEditId ? { activePreservedEditId } : {}),
    inputDrafts: raw.inputDrafts && typeof raw.inputDrafts === "object" ? raw.inputDrafts : undefined,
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
      lastChatDraftWriteMeta.set(key, {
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
    lastChatDraftWriteMeta.set(key, {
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
    mode: draft.mode,
    ...(sourcePending ? { sourcePending } : {}),
    ...(activePreservedEditId ? { activePreservedEditId } : {}),
    inputDrafts: draft.inputDrafts,
    preservedEdits,
    ...(conflictSnapshots ? { conflictSnapshots } : {}),
    revision: storedRev,
    ...(incomingClientId ? { clientId: incomingClientId } : {}),
    updatedAt: storedUpdatedAt,
  };

  // Persist to disk FIRST; advance in-memory metadata ONLY if write succeeds.
  writeChatDraft(key, toStore);
  lastChatDraftWriteMeta.set(key, {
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
