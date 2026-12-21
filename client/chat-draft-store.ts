import type {
  ChatDraft,
  ComposeDraft,
  DraftSaveReason,
  PendingMessage,
  PendingMessageOrigin,
  PreservedChatDraftSnapshot,
  PreservedComposeDraft,
  PreservedQueueEdit,
  QuestionDraftState,
} from "../shared/contracts";
import { DEFAULT_BOUNDED_MAP_MAX, setBoundedMapEntry } from "../shared/formatters";

export interface ServerAckVersion {
  revision: number | null;
  updatedAt: string | null;
}

export interface ChatDraftSaveWarning {
  kind: "error" | "stale" | "conflict";
  message: string;
  retryAfterReconnect?: boolean;
  serverDraft?: ChatDraft | null;
  serverRevision?: number | null;
  serverUpdatedAt?: string | null;
}

export interface ComposeDraftSaveWarning {
  kind: "error" | "stale" | "conflict";
  message: string;
  retryAfterReconnect?: boolean;
  serverDraft?: ComposeDraft | null;
  serverRevision?: number | null;
  serverUpdatedAt?: string | null;
}

export interface DraftSaveRpcOutcome<TDraft> {
  saved: boolean;
  reason?: DraftSaveReason;
  currentRevision?: number | null;
  currentUpdatedAt?: string | null;
  currentDraft?: TDraft | null;
  error?: string;
}

export interface DraftStoreDiagnostic {
  event: "draft_settled_callback_error";
  scope: "chat";
  saved: boolean;
}

export type DraftLoadErrorKind = "transport" | "corrupt_storage" | "disk_io" | "unknown";

export interface ClassifiedDraftLoadError {
  kind: DraftLoadErrorKind;
  retryable: boolean;
  retryAfterReconnect: boolean;
  rawMessage: string;
}

export const DRAFT_LOAD_AUTO_RETRY_DELAYS_MS = [120, 350] as const;

export function isRetryableDraftTransportError(err: unknown): boolean {
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (
    /CONNECT_TIMEOUT|RPC_TIMEOUT|DAEMON_REQUEST_TIMEOUT|DAEMON_CONNECTION_LOST|ECONN|ENET|EPIPE|ETIMEDOUT|NETWORK|DISCONNECT|OFFLINE|ABORT/i.test(
      code,
    )
  ) {
    return true;
  }
  return /liveness check timed out|ping timed out|timeout waiting for|no response to .+ after \d+\s*ms|(?:rpc|request|connection|connect|transport|relay|daemon)\b.*tim(?:e|ed)\s*out|transport (?:closed|disconnected|error)|connection.*(?:closed|lost|reset|refused|dropped|aborted|terminated)|websocket|socket hang up|network request failed|host unavailable|disconnected|offline|not connected|plugin\b.*(?:not running|stopping|reloading|restarting|unavailable|not ready|disposed)|unknown rpc method/i.test(
    message,
  );
}

export function classifyDraftLoadError(err: unknown): ClassifiedDraftLoadError {
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  const rawMessage = (err instanceof Error ? err.message : String(err || "未知错误")).trim() || "未知错误";

  if (
    code === "DRAFT_STORAGE_CORRUPT" ||
    /is corrupted|invalid json|invalid structure|unexpected token|refusing to overwrite existing draft data/i.test(
      rawMessage,
    )
  ) {
    return {
      kind: "corrupt_storage",
      retryable: false,
      retryAfterReconnect: false,
      rawMessage,
    };
  }

  if (
    code === "DRAFT_STORAGE_ERROR" ||
    /failed to read (?:chat-drafts|draft)\.json|draft storage|\b(?:EACCES|EPERM|EBUSY|EAGAIN|EIO|ENOSPC|EROFS|EISDIR|EMFILE|ENFILE|ESHARE)\b|disk full/i.test(
      rawMessage,
    )
  ) {
    const transientDiskLock =
      /^(?:EBUSY|EAGAIN|EMFILE|ENFILE|ESHARE)$/i.test(code) ||
      /\b(?:EBUSY|EAGAIN|EMFILE|ENFILE|ESHARE)\b/i.test(rawMessage);
    return {
      kind: "disk_io",
      retryable: transientDiskLock,
      retryAfterReconnect: transientDiskLock,
      rawMessage,
    };
  }

  if (isRetryableDraftTransportError(err)) {
    return {
      kind: "transport",
      retryable: true,
      retryAfterReconnect: true,
      rawMessage,
    };
  }

  return {
    kind: "unknown",
    retryable: false,
    retryAfterReconnect: false,
    rawMessage,
  };
}

export function formatDraftLoadErrorMessage(
  classified: ClassifiedDraftLoadError,
  scope: "chat" | "compose",
): string {
  const noun = scope === "compose" ? "新建草稿" : "草稿";
  if (classified.kind === "transport") {
    return `与主机连接暂时中断，暂未能读取服务端${noun}（已有文件未被覆盖，当前编辑内容已保留在内存中；连接恢复后会自动重试）：${classified.rawMessage}`;
  }
  if (classified.kind === "corrupt_storage") {
    return `本地${scope === "compose" ? "新建草稿" : "草稿存储"}文件已损坏，未能读取（已有文件未被覆盖，当前编辑内容已保留在内存中）：${classified.rawMessage}`;
  }
  if (classified.kind === "disk_io") {
    return scope === "compose"
      ? `本地新建草稿读取失败（已有文件未被覆盖）：${classified.rawMessage}`
      : `本地草稿存储读取失败（已有文件未被覆盖）：${classified.rawMessage}`;
  }
  return `${noun}读取失败（已有文件未被覆盖）：${classified.rawMessage}`;
}

export function shouldClearStaleDraftSaveWarningOnAuthoritativeGet(params: {
  warningKind: "error" | "stale" | "conflict" | null | undefined;
  hasPendingOrInFlightSave: boolean;
  fetchStartClearSeq: number;
  currentClearSeq: number;
  existingAck: ServerAckVersion | null;
  serverRevision: number | null;
  isDiskEmpty: boolean;
  isMemoryEmpty: boolean;
  isContentEquivalent: boolean;
}): boolean {
  if (params.warningKind !== "error") return false;
  if (params.hasPendingOrInFlightSave) return false;
  if (
    params.existingAck !== null &&
    params.existingAck.revision !== null &&
    params.serverRevision !== null &&
    params.serverRevision < params.existingAck.revision
  ) {
    return false;
  }
  if (params.isDiskEmpty) {
    return params.isMemoryEmpty;
  }
  if (params.currentClearSeq > params.fetchStartClearSeq) return false;
  return params.isContentEquivalent;
}

type DraftStoreDiagnosticLogger = (diag: DraftStoreDiagnostic) => void;
let draftStoreDiagnosticLogger: DraftStoreDiagnosticLogger | null = null;

export function setDraftStoreDiagnosticLogger(logger: DraftStoreDiagnosticLogger | null): () => void {
  const prev = draftStoreDiagnosticLogger;
  draftStoreDiagnosticLogger = logger;
  return () => {
    draftStoreDiagnosticLogger = prev;
  };
}

function reportDraftStoreDiagnostic(diag: DraftStoreDiagnostic): void {
  if (draftStoreDiagnosticLogger) {
    try {
      draftStoreDiagnosticLogger(diag);
    } catch {
      // Never let a diagnostic hook disrupt queue draining.
    }
    return;
  }
  if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(`[vscode-chat-bridge] ${diag.event} (scope=${diag.scope}, saved=${diag.saved})`);
  }
}

const MAX_SESSION_STORE_ENTRIES = DEFAULT_BOUNDED_MAP_MAX;

const memoryChatDrafts = new Map<string, ChatDraft>();
const draftRevisionBySession = new Map<string, number>();
const serverAckVersionBySession = new Map<string, ServerAckVersion>();
const memoryDraftWarningsBySession = new Map<string, ChatDraftSaveWarning>();
const warningListenersBySession = new Map<string, Set<(w: ChatDraftSaveWarning | null) => void>>();
const chatSaveSettledListenersBySession = new Map<
  string,
  Set<(outcome: DraftSaveRpcOutcome<ChatDraft>) => void>
>();

// Monotonic edit-generation tracking so slow in-flight send/create completions NEVER
// wipe a newer draft edited in the same mount, after unmount+re-enter, or after reopen.
let nextDraftEditEpoch = 0;
const chatPromptDraftEpochBySession = new Map<string, number>();
const chatPreservedEditEpochsBySession = new Map<string, Map<string, number>>();
let nextDraftClearSeq = 0;
const chatDraftClearSeqBySession = new Map<string, number>();
const chatInputDraftClearSeqBySession = new Map<string, Map<string, number>>();
export interface ChatDraftExternalClearEvent {
  kind: "prompt" | "preserved_edit" | "input_draft" | "source_pending";
  clearedEpoch?: number;
  sentRawPrompt?: string;
  preservedEditId?: string;
  inputRequestId?: string;
  removedPendingId?: string;
}
const chatDraftExternalClearListenersBySession = new Map<
  string,
  Set<(info: ChatDraftExternalClearEvent) => void>
>();

export interface AcceptedSendClearSpec {
  kind: "prompt" | "preserved_edit";
  sentRawPrompt: string;
  sentEditEpoch: number;
  preservedEditId?: string;
  clearSeq: number;
  /** Client ID that initiated this clear (distinguishes our own pre-send saves from another client's later draft). */
  clientId: string;
  /** Authoritative server revision already acknowledged before this clear began (`null` on unhydrated cold start). */
  baseAckRevision: number | null;
  /** True once the user explicitly bumped this field's edit epoch after sending. */
  invalidatedByNewerEdit?: boolean;
  /** Server revision that persisted or superseded this clear (`null` until settled). */
  settledRevision: number | null;
}

export type AcceptedSendClearInput = Omit<
  AcceptedSendClearSpec,
  "settledRevision" | "clientId" | "baseAckRevision" | "invalidatedByNewerEdit"
> & {
  clientId?: string;
  baseAckRevision?: number | null;
};

export interface TrackedFollowUpSubmission {
  requestId: string;
  baseRequestId: string;
  targetScopeKey: string;
  targetSessionUri: string;
  targetChatUri: string | null;
  clientTurnId: string;
  clientPendingId: string;
  mode: "send" | "steer" | "queue";
  sentRawPrompt: string;
  sentPromptDraftEpoch: number;
  sentPreservedEditEpoch: number;
  composerMountId?: string;
  composerInteractionEpoch?: number;
  consumedPreservedEditId?: string | null;
  sourcePendingOrigin?: PendingMessageOrigin | null;
  sourcePendingSnapshot?: PendingMessage | null;
  editingPendingId?: string | null;
  optimisticId?: string | null;
  preSendFallbackDraft?: {
    model: string | null;
    thinking: string | null;
    inputDrafts: Record<string, Record<string, QuestionDraftState>>;
    preservedEdits: PreservedQueueEdit[];
    conflictSnapshots: PreservedChatDraftSnapshot[];
  };
  phase: "in_flight" | "checking" | "unconfirmed";
  startedAtMs: number;
  /** True once accepted-send draft clear has already been executed for this requestId. */
  draftCleared?: boolean;
}

const MAX_ACCEPTED_CLEAR_FENCES_PER_SESSION = 8;
const MAX_TRACKED_SUBMISSIONS_PER_SESSION = 24;
const MAX_ACCEPTED_SEND_CLEAR_CAS_RETRIES = 2;
const acceptedSendClearFencesBySession = new Map<string, AcceptedSendClearSpec[]>();
const trackedSubmissionsBySession = new Map<string, Map<string, TrackedFollowUpSubmission>>();
const trackedSubmissionListenersBySession = new Map<string, Set<() => void>>();

function notifyTrackedSubmissionListeners(sessionUri: string): void {
  const listeners = trackedSubmissionListenersBySession.get(sessionUri);
  if (!listeners) return;
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // Isolate subscriber errors
    }
  }
}

export function subscribeTrackedSubmissions(
  sessionUri: string,
  listener: () => void,
): () => void {
  let set = trackedSubmissionListenersBySession.get(sessionUri);
  if (!set) {
    set = new Set();
    trackedSubmissionListenersBySession.set(sessionUri, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) trackedSubmissionListenersBySession.delete(sessionUri);
  };
}

export function recordTrackedSubmission(sub: TrackedFollowUpSubmission): void {
  let perSession = trackedSubmissionsBySession.get(sub.targetSessionUri);
  if (!perSession) {
    perSession = new Map();
    setBoundedMapEntry(
      trackedSubmissionsBySession,
      sub.targetSessionUri,
      perSession,
      MAX_SESSION_STORE_ENTRIES,
      isSessionEntryEvictable,
      evictCoordinatedSessionUri,
    );
  }
  perSession.delete(sub.requestId);
  perSession.set(sub.requestId, sub);
  while (perSession.size > MAX_TRACKED_SUBMISSIONS_PER_SESSION) {
    const oldest = perSession.keys().next().value;
    if (oldest === undefined) break;
    perSession.delete(oldest);
  }
  notifyTrackedSubmissionListeners(sub.targetSessionUri);
}

export function getTrackedSubmissionsForSession(sessionUri: string): TrackedFollowUpSubmission[] {
  const perSession = trackedSubmissionsBySession.get(sessionUri);
  return perSession ? [...perSession.values()] : [];
}

export function getTrackedSubmission(
  sessionUri: string,
  requestId: string,
): TrackedFollowUpSubmission | null {
  return trackedSubmissionsBySession.get(sessionUri)?.get(requestId) ?? null;
}

export function getUncertainSubmissionsByTargetForSession(
  sessionUri: string,
): Record<string, TrackedFollowUpSubmission> {
  const out: Record<string, TrackedFollowUpSubmission> = {};
  const perSession = trackedSubmissionsBySession.get(sessionUri);
  if (!perSession) return out;
  for (const sub of perSession.values()) {
    if (sub.phase === "checking" || sub.phase === "unconfirmed") {
      out[sub.targetScopeKey] = sub;
    }
  }
  return out;
}

export function updateTrackedSubmission(
  sessionUri: string,
  requestId: string,
  patch: Partial<TrackedFollowUpSubmission>,
): TrackedFollowUpSubmission | null {
  const perSession = trackedSubmissionsBySession.get(sessionUri);
  const existing = perSession?.get(requestId);
  if (!perSession || !existing) return null;
  const next: TrackedFollowUpSubmission = { ...existing, ...patch };
  perSession.set(requestId, next);
  notifyTrackedSubmissionListeners(sessionUri);
  return next;
}

export function removeTrackedSubmission(sessionUri: string, requestId: string): void {
  const perSession = trackedSubmissionsBySession.get(sessionUri);
  if (!perSession || !perSession.delete(requestId)) return;
  if (perSession.size === 0) {
    trackedSubmissionsBySession.delete(sessionUri);
  }
  notifyTrackedSubmissionListeners(sessionUri);
}

export function recordAcceptedSendClearFence(
  sessionUri: string,
  spec: AcceptedSendClearInput,
): AcceptedSendClearSpec {
  const existing = acceptedSendClearFencesBySession.get(sessionUri) ?? [];
  const prev = existing.find((entry) => entry.clearSeq === spec.clearSeq);
  const normalized: AcceptedSendClearSpec = {
    kind: spec.kind,
    sentRawPrompt: spec.sentRawPrompt,
    sentEditEpoch: spec.sentEditEpoch,
    ...(spec.preservedEditId !== undefined ? { preservedEditId: spec.preservedEditId } : {}),
    clearSeq: spec.clearSeq,
    clientId: spec.clientId ?? prev?.clientId ?? getDraftClientId(),
    baseAckRevision:
      spec.baseAckRevision !== undefined
        ? spec.baseAckRevision
        : prev !== undefined
          ? prev.baseAckRevision
          : (serverAckVersionBySession.get(sessionUri)?.revision ?? null),
    ...(prev?.invalidatedByNewerEdit ? { invalidatedByNewerEdit: true } : {}),
    settledRevision: null,
  };
  const filtered = existing.filter((entry) => entry.clearSeq !== spec.clearSeq);
  filtered.push(normalized);
  while (filtered.length > MAX_ACCEPTED_CLEAR_FENCES_PER_SESSION) {
    const settledIdx = filtered.findIndex(
      (entry) => entry.settledRevision !== null || entry.invalidatedByNewerEdit === true,
    );
    filtered.splice(settledIdx >= 0 ? settledIdx : 0, 1);
  }
  setBoundedMapEntry(
    acceptedSendClearFencesBySession,
    sessionUri,
    filtered,
    MAX_SESSION_STORE_ENTRIES,
    isSessionEntryEvictable,
    evictCoordinatedSessionUri,
  );
  return normalized;
}

export function markAcceptedSendClearSettled(
  sessionUri: string,
  clearSeq: number,
  settledRevision: number | null,
): void {
  const list = acceptedSendClearFencesBySession.get(sessionUri);
  if (!list) return;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].clearSeq === clearSeq) {
      const existing = list[i].settledRevision;
      if (existing === null || (settledRevision !== null && settledRevision < existing)) {
        list[i] = { ...list[i], settledRevision };
      }
      break;
    }
  }
}

export function settleAcceptedSendClearsUpToClearSeq(
  sessionUri: string,
  maxClearSeq: number,
  settledRevision: number,
): void {
  const list = acceptedSendClearFencesBySession.get(sessionUri);
  if (!list) return;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].settledRevision === null && list[i].clearSeq <= maxClearSeq) {
      list[i] = { ...list[i], settledRevision };
    }
  }
}

export function getAcceptedSendClearFences(sessionUri: string): readonly AcceptedSendClearSpec[] {
  return acceptedSendClearFencesBySession.get(sessionUri) ?? [];
}

export function getLatestUnsettledAcceptedSendClear(
  sessionUri: string,
): AcceptedSendClearInput | undefined {
  const list = acceptedSendClearFencesBySession.get(sessionUri);
  if (!list || list.length === 0) return undefined;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const entry = list[i];
    if (entry.settledRevision !== null || entry.invalidatedByNewerEdit) continue;
    const epochCurrent =
      entry.kind === "prompt"
        ? getChatPromptDraftEpoch(sessionUri) === entry.sentEditEpoch
        : Boolean(
            entry.preservedEditId &&
              getChatPreservedEditEpoch(sessionUri, entry.preservedEditId) === entry.sentEditEpoch,
          );
    if (!epochCurrent) continue;
    const { settledRevision: _ignored, invalidatedByNewerEdit: _inv, ...rest } = entry;
    return rest;
  }
  return undefined;
}

/**
 * Pure reconciliation of an incoming disk `ChatDraft` against local accepted-send clear fences.
 * Strips ONLY the exact accepted sent `prompt` or `preservedEdits` entry when the GET is stale
 * relative to a settled clear or safely proven to be the pre-clear draft for an unsettled clear —
 * NEVER strips unrelated remote prompts, newer local edit epochs, another client's later draft
 * with identical text, `inputDrafts`, or `conflictSnapshots`.
 */
export function reconcileDiskDraftAgainstAcceptedSendClears(params: {
  disk: ChatDraft | null;
  serverRevision: number | null;
  fetchStartClearSeq: number;
  currentClearSeq: number;
  fences: readonly AcceptedSendClearSpec[];
  currentPromptEditEpoch?: number;
  currentPreservedEditEpochs?: Readonly<Record<string, number>>;
}): {
  draft: ChatDraft | null;
  stripped: boolean;
  matchedUnsettledFence: AcceptedSendClearSpec | null;
} {
  const {
    disk,
    serverRevision,
    fetchStartClearSeq,
    fences,
    currentPromptEditEpoch,
    currentPreservedEditEpochs,
  } = params;
  if (!disk || fences.length === 0) {
    return { draft: disk, stripped: false, matchedUnsettledFence: null };
  }
  let nextDraft: ChatDraft = disk;
  let stripped = false;
  let matchedUnsettledFence: AcceptedSendClearSpec | null = null;
  const diskClientId =
    typeof disk.clientId === "string" && disk.clientId.length > 0 ? disk.clientId : null;

  for (const fence of fences) {
    const fetchStartedBeforeFence = fetchStartClearSeq < fence.clearSeq;
    const fenceEpochStillCurrent =
      !fence.invalidatedByNewerEdit &&
      (fence.kind === "prompt"
        ? currentPromptEditEpoch === undefined || currentPromptEditEpoch === fence.sentEditEpoch
        : !fence.preservedEditId ||
          currentPreservedEditEpochs === undefined ||
          (currentPreservedEditEpochs[fence.preservedEditId] ?? 0) === fence.sentEditEpoch);

    let applies = false;
    let canTriggerUnsettledClearWrite = false;

    if (fence.settledRevision !== null) {
      applies =
        (serverRevision !== null && serverRevision < fence.settledRevision) ||
        (fetchStartedBeforeFence &&
          serverRevision === null &&
          diskClientId !== null &&
          diskClientId === fence.clientId);
    } else {
      const isOwnClient = Boolean(diskClientId && fence.clientId && diskClientId === fence.clientId);
      const withinBaseAck =
        fence.baseAckRevision !== null &&
        serverRevision !== null &&
        serverRevision <= fence.baseAckRevision;
      const beyondBaseAck =
        fence.baseAckRevision !== null &&
        serverRevision !== null &&
        serverRevision > fence.baseAckRevision;

      if (fenceEpochStillCurrent) {
        if (isOwnClient) {
          applies = true;
          canTriggerUnsettledClearWrite = true;
        } else if (withinBaseAck) {
          applies = true;
          canTriggerUnsettledClearWrite = true;
        } else if (beyondBaseAck) {
          applies = false;
        }
      } else if (fetchStartedBeforeFence && (isOwnClient || withinBaseAck)) {
        applies = true;
        canTriggerUnsettledClearWrite = false;
      }
    }

    if (!applies) continue;

    if (fence.kind === "prompt") {
      if (nextDraft.prompt.length > 0 && nextDraft.prompt === fence.sentRawPrompt) {
        nextDraft = {
          ...nextDraft,
          prompt: "",
          model: null,
          thinking: null,
          thinkingExplicit: undefined,
          sourcePending: undefined,
        };
        stripped = true;
        if (canTriggerUnsettledClearWrite) {
          matchedUnsettledFence = fence;
        }
      }
    } else if (fence.kind === "preserved_edit" && fence.preservedEditId) {
      const peId = fence.preservedEditId;
      const list = nextDraft.preservedEdits ?? [];
      const hasMatch = list.some((p) => p.id === peId && p.text === fence.sentRawPrompt);
      if (hasMatch) {
        const filtered = list.filter((p) => !(p.id === peId && p.text === fence.sentRawPrompt));
        nextDraft = {
          ...nextDraft,
          preservedEdits: filtered.length > 0 ? filtered : undefined,
          activePreservedEditId:
            nextDraft.activePreservedEditId === peId ? undefined : nextDraft.activePreservedEditId,
        };
        stripped = true;
        if (canTriggerUnsettledClearWrite) {
          matchedUnsettledFence = fence;
        }
      }
    }
  }

  return {
    draft: stripped && !isChatDraftNonEmpty(nextDraft) ? null : nextDraft,
    stripped,
    matchedUnsettledFence,
  };
}

export interface DraftUnchangedSinceSubmitInput {
  sentPrompt: string;
  sentEditEpoch: number;
  currentEditEpoch: number;
  /** Current prompt text in module memory mirror (null/undefined/"" means empty/cleared). */
  memoryPrompt: string | null | undefined;
  /** Current prompt text in mounted UI (only checked when `checkLiveUi` is true). */
  livePrompt?: string | null | undefined;
  /** True iff the callback belongs to the same still-open/same-session UI instance editing this prompt. */
  checkLiveUi: boolean;
}

/**
 * Narrow pure predicate determining whether a draft submitted earlier is still
 * unchanged so its completion may safely clear active draft storage / close the composer.
 *
 * ONLY compares:
 *   1. The user-input-only edit epoch (`currentEditEpoch === sentEditEpoch`), and
 *   2. User-editable `prompt` text (`memoryPrompt` empty or === `sentPrompt`,
 *      and `livePrompt === sentPrompt` when validating the active mounted UI).
 *
 * Programmatic/non-typing field changes (default folder/model auto-fill, draft hydration,
 * preserved conflict snapshots, manual-folder mode toggles, thinking defaults)
 * NEVER cause a false mismatch.
 */
export function isDraftUnchangedSinceSubmit(input: DraftUnchangedSinceSubmitInput): boolean {
  if (input.currentEditEpoch !== input.sentEditEpoch) return false;
  const memPrompt = input.memoryPrompt ?? "";
  if (memPrompt.length > 0 && memPrompt !== input.sentPrompt) return false;
  if (input.checkLiveUi) {
    const livePrompt = input.livePrompt ?? "";
    if (livePrompt !== input.sentPrompt) return false;
  }
  return true;
}

/**
 * Batch A conservative monotonic guard for incoming draft GET responses:
 * - High-2: Never blindly drop an authoritative GET when we have not yet acknowledged
 *   a concrete server revision (`existingAck === null` or `existingAck.revision === null`).
 * - High-1: Once revision N is acknowledged, any GET with `serverRevision <= N` cannot
 *   carry newer server state and is silently ignored (prevents self-conflict and "stale"
 *   overwrite loops during the 350ms debounce or after a slow mount GET trails a local save).
 */
export function shouldDropStaleDraftGet(params: {
  hasPendingOrInFlightSave: boolean;
  fetchStartClearSeq: number;
  currentClearSeq: number;
  existingAck: ServerAckVersion | null;
  serverRevision: number | null;
}): boolean {
  const {
    hasPendingOrInFlightSave,
    fetchStartClearSeq,
    currentClearSeq,
    existingAck,
    serverRevision,
  } = params;
  if (existingAck === null || existingAck.revision === null) {
    return false;
  }
  if (serverRevision !== null) {
    return serverRevision <= existingAck.revision;
  }
  const clearedSinceFetch = currentClearSeq > fetchStartClearSeq;
  return hasPendingOrInFlightSave || clearedSinceFetch;
}

function isSessionEntryEvictable(uri: string): boolean {
  const st = serializedWritesBySession.get(uri);
  if (st && (st.inFlight || st.pending)) return false;
  if (debouncedChatSavesBySession.has(uri)) return false;
  const listeners = warningListenersBySession.get(uri);
  if (listeners && listeners.size > 0) return false;
  const saveListeners = chatSaveSettledListenersBySession.get(uri);
  if (saveListeners && saveListeners.size > 0) return false;
  const clearListeners = chatDraftExternalClearListenersBySession.get(uri);
  if (clearListeners && clearListeners.size > 0) return false;
  const subListeners = trackedSubmissionListenersBySession.get(uri);
  if (subListeners && subListeners.size > 0) return false;
  const trackedSubs = trackedSubmissionsBySession.get(uri);
  if (trackedSubs && trackedSubs.size > 0) return false;
  const clearFences = acceptedSendClearFencesBySession.get(uri);
  if (
    clearFences &&
    clearFences.some((f) => f.settledRevision === null && !f.invalidatedByNewerEdit)
  ) {
    return false;
  }
  // Never silently evict unsaved memory-only drafts (save error, conflict, or stale warning)
  // or sessions holding unpersisted recovery-snapshot discards.
  if (memoryDraftWarningsBySession.has(uri)) return false;
  const retainedDiscards = retainedChatDiscardIdsBySession.get(uri);
  if (retainedDiscards && retainedDiscards.size > 0) return false;
  return true;
}

/**
 * Atomically removes an evicted clean session URI from all sibling session maps so
 * `serverAckVersionBySession`, `draftRevisionBySession`, and `memoryChatDrafts`
 * never drift out of sync.
 */
function evictCoordinatedSessionUri(uri: string): void {
  memoryChatDrafts.delete(uri);
  draftRevisionBySession.delete(uri);
  serverAckVersionBySession.delete(uri);
  memoryDraftWarningsBySession.delete(uri);
  retainedChatDiscardIdsBySession.delete(uri);
  chatPromptDraftEpochBySession.delete(uri);
  chatPreservedEditEpochsBySession.delete(uri);
  chatDraftClearSeqBySession.delete(uri);
  chatInputDraftClearSeqBySession.delete(uri);
  acceptedSendClearFencesBySession.delete(uri);
  trackedSubmissionsBySession.delete(uri);
  const st = serializedWritesBySession.get(uri);
  if (st && !st.inFlight && !st.pending) {
    serializedWritesBySession.delete(uri);
  }
}

export function getChatDraftClearSeq(sessionUri: string): number {
  return chatDraftClearSeqBySession.get(sessionUri) ?? 0;
}

export function recordChatDraftClearSeq(sessionUri: string): number {
  nextDraftClearSeq += 1;
  setBoundedMapEntry(
    chatDraftClearSeqBySession,
    sessionUri,
    nextDraftClearSeq,
    MAX_SESSION_STORE_ENTRIES,
    isSessionEntryEvictable,
    evictCoordinatedSessionUri,
  );
  return nextDraftClearSeq;
}

export function getChatInputDraftClearSeqs(sessionUri: string): Record<string, number> {
  const perSession = chatInputDraftClearSeqBySession.get(sessionUri);
  if (!perSession || perSession.size === 0) return {};
  const out: Record<string, number> = {};
  for (const [reqId, seq] of perSession) {
    out[reqId] = seq;
  }
  return out;
}

export function recordChatInputDraftClearSeq(sessionUri: string, reqId: string): number {
  nextDraftClearSeq += 1;
  let perSession = chatInputDraftClearSeqBySession.get(sessionUri);
  if (!perSession) {
    perSession = new Map<string, number>();
    setBoundedMapEntry(
      chatInputDraftClearSeqBySession,
      sessionUri,
      perSession,
      MAX_SESSION_STORE_ENTRIES,
      isSessionEntryEvictable,
      evictCoordinatedSessionUri,
    );
  }
  perSession.set(reqId, nextDraftClearSeq);
  return nextDraftClearSeq;
}

export function getChatPromptDraftEpoch(sessionUri: string): number {
  return chatPromptDraftEpochBySession.get(sessionUri) ?? 0;
}

export function bumpChatPromptDraftEpoch(sessionUri: string): number {
  nextDraftEditEpoch += 1;
  setBoundedMapEntry(
    chatPromptDraftEpochBySession,
    sessionUri,
    nextDraftEditEpoch,
    MAX_SESSION_STORE_ENTRIES,
    isSessionEntryEvictable,
    evictCoordinatedSessionUri,
  );
  const fences = acceptedSendClearFencesBySession.get(sessionUri);
  if (fences) {
    for (let i = 0; i < fences.length; i += 1) {
      if (
        fences[i].kind === "prompt" &&
        fences[i].settledRevision === null &&
        !fences[i].invalidatedByNewerEdit
      ) {
        fences[i] = { ...fences[i], invalidatedByNewerEdit: true };
      }
    }
  }
  return nextDraftEditEpoch;
}

export function getChatPreservedEditEpoch(sessionUri: string, editId: string): number {
  return chatPreservedEditEpochsBySession.get(sessionUri)?.get(editId) ?? 0;
}

export function getChatPreservedEditEpochs(sessionUri: string): Record<string, number> {
  const perSession = chatPreservedEditEpochsBySession.get(sessionUri);
  if (!perSession || perSession.size === 0) return {};
  const out: Record<string, number> = {};
  for (const [id, epoch] of perSession) {
    out[id] = epoch;
  }
  return out;
}

export function bumpChatPreservedEditEpoch(sessionUri: string, editId: string): number {
  nextDraftEditEpoch += 1;
  let perSession = chatPreservedEditEpochsBySession.get(sessionUri);
  if (!perSession) {
    perSession = new Map<string, number>();
    setBoundedMapEntry(
      chatPreservedEditEpochsBySession,
      sessionUri,
      perSession,
      MAX_SESSION_STORE_ENTRIES,
      isSessionEntryEvictable,
      evictCoordinatedSessionUri,
    );
  }
  perSession.set(editId, nextDraftEditEpoch);
  const fences = acceptedSendClearFencesBySession.get(sessionUri);
  if (fences) {
    for (let i = 0; i < fences.length; i += 1) {
      if (
        fences[i].kind === "preserved_edit" &&
        fences[i].preservedEditId === editId &&
        fences[i].settledRevision === null &&
        !fences[i].invalidatedByNewerEdit
      ) {
        fences[i] = { ...fences[i], invalidatedByNewerEdit: true };
      }
    }
  }
  return nextDraftEditEpoch;
}

export function subscribeChatDraftExternalClear(
  sessionUri: string,
  listener: (info: ChatDraftExternalClearEvent) => void,
): () => void {
  let set = chatDraftExternalClearListenersBySession.get(sessionUri);
  if (!set) {
    set = new Set();
    chatDraftExternalClearListenersBySession.set(sessionUri, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) chatDraftExternalClearListenersBySession.delete(sessionUri);
  };
}

export function notifyChatDraftExternalClear(
  sessionUri: string,
  info: ChatDraftExternalClearEvent,
): void {
  const listeners = chatDraftExternalClearListenersBySession.get(sessionUri);
  if (!listeners) return;
  for (const fn of [...listeners]) {
    try {
      fn(info);
    } catch {
      // Isolate subscriber errors
    }
  }
}

export function getChatDraftStoreStatsForTests(): {
  drafts: number;
  revisions: number;
  acks: number;
  warnings: number;
  writes: number;
  retainedDiscards: number;
} {
  return {
    drafts: memoryChatDrafts.size,
    revisions: draftRevisionBySession.size,
    acks: serverAckVersionBySession.size,
    warnings: memoryDraftWarningsBySession.size,
    writes: serializedWritesBySession.size,
    retainedDiscards: retainedChatDiscardIdsBySession.size,
  };
}

interface SerializedChatWriteState {
  inFlight: boolean;
  pending: {
    draft: ChatDraft | null;
    explicitExpected?: { revision?: number | null; updatedAt?: string | null };
    discardRecoverySnapshotIds?: string[];
    acceptedSendClears?: AcceptedSendClearSpec[];
    coversUnsettledClearSeqs?: number[];
    casRetries?: number;
    saveRpc: (payload: {
      sessionUri: string;
      draft: ChatDraft | null;
      clientId?: string;
      revision?: number;
      updatedAt?: string;
      expectedRevision?: number | null;
      expectedUpdatedAt?: string | null;
      discardRecoverySnapshotIds?: string[];
    }) => Promise<DraftSaveRpcOutcome<ChatDraft>>;
    onSettledCallbacks: Array<(res: DraftSaveRpcOutcome<ChatDraft>) => void>;
  } | null;
}
const serializedWritesBySession = new Map<string, SerializedChatWriteState>();
interface DebouncedChatSaveEntry {
  timer: ReturnType<typeof setTimeout>;
  saveRpc: NonNullable<SerializedChatWriteState["pending"]>["saveRpc"];
}
const debouncedChatSavesBySession = new Map<string, DebouncedChatSaveEntry>();
const retainedChatDiscardIdsBySession = new Map<string, Set<string>>();
let chatStoreEpoch = 0;

// Global compose-draft ACK, warning, edit-epoch & serialized write queue
let composeServerAck: ServerAckVersion | null = null;
let composeLocalSeq = 0;
let composeStoreEpoch = 0;
let composeDraftEditEpoch = 0;
let composeDraftClearSeq = 0;
let memoryComposeSaveWarning: ComposeDraftSaveWarning | null = null;
const composeWarningListeners = new Set<(w: ComposeDraftSaveWarning | null) => void>();
const composeSaveSettledListeners = new Set<(outcome: DraftSaveRpcOutcome<ComposeDraft>) => void>();
const composeDraftExternalClearListeners = new Set<(info: { clearedEpoch: number }) => void>();
const retainedComposeDiscardIds = new Set<string>();
const composeWriteState: {
  inFlight: boolean;
  pending: {
    draft: ComposeDraft | null;
    explicitExpected?: { revision?: number | null; updatedAt?: string | null };
    discardRecoverySnapshotIds?: string[];
    saveRpc: (payload: {
      draft: ComposeDraft | null;
      clientId?: string;
      revision?: number;
      updatedAt?: string;
      expectedRevision?: number | null;
      expectedUpdatedAt?: string | null;
      discardRecoverySnapshotIds?: string[];
    }) => Promise<DraftSaveRpcOutcome<ComposeDraft>>;
  } | null;
} = { inFlight: false, pending: null };
let debouncedComposeSave: {
  timer: ReturnType<typeof setTimeout>;
  readLatestDraft: () => ComposeDraft | null;
  saveRpc: NonNullable<typeof composeWriteState.pending>["saveRpc"];
} | null = null;

let lastMonotonicDraftMs = 0;
let snapshotIdCounter = 0;
const DRAFT_CLIENT_ID = `vsc-ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function nextUniqueSnapshotId(prefix: string, existingIds: Iterable<string>): string {
  const used = new Set(existingIds);
  let candidate = "";
  do {
    snapshotIdCounter += 1;
    candidate = `${prefix}-${Date.now()}-${snapshotIdCounter}`;
  } while (used.has(candidate));
  return candidate;
}

export function getDraftClientId(): string {
  return DRAFT_CLIENT_ID;
}

function isNewerServerAck(existing: ServerAckVersion | null | undefined, incoming: ServerAckVersion): boolean {
  if (!existing) return true;
  if (existing.revision !== null) {
    if (incoming.revision === null) return false;
    if (incoming.revision < existing.revision) return false;
    if (incoming.revision === existing.revision) {
      const prevMs = existing.updatedAt ? Date.parse(existing.updatedAt) : NaN;
      const nextMs = incoming.updatedAt ? Date.parse(incoming.updatedAt) : NaN;
      if (Number.isFinite(prevMs) && (!Number.isFinite(nextMs) || nextMs <= prevMs)) {
        return false;
      }
      if (!Number.isFinite(prevMs) && !Number.isFinite(nextMs)) {
        return false;
      }
    }
    return true;
  }
  // Existing is legacy (`revision: null`): numeric revision (>= 1) strictly supersedes legacy;
  // generation 0 (empty) must NOT overwrite an observed legacy draft; legacy vs legacy keeps newer timestamp.
  if (incoming.revision !== null) {
    return incoming.revision > 0;
  }
  const prevMs = existing.updatedAt ? Date.parse(existing.updatedAt) : NaN;
  const nextMs = incoming.updatedAt ? Date.parse(incoming.updatedAt) : NaN;
  if (Number.isFinite(prevMs) && Number.isFinite(nextMs)) {
    return nextMs > prevMs;
  }
  return Boolean(incoming.updatedAt && !existing.updatedAt);
}

/**
 * Generates local write ordering metadata for a chat draft save/clear.
 * Uses ONLY the genuinely observed server acknowledgement as `expectedRevision` /
 * `expectedUpdatedAt` — never a client-generated unpersisted revision.
 */
export function nextChatDraftMeta(sessionUri: string): {
  updatedAt: string;
  revision: number;
  clientId: string;
  expectedRevision: number | null | undefined;
  expectedUpdatedAt: string | null | undefined;
} {
  const now = Date.now();
  lastMonotonicDraftMs = now > lastMonotonicDraftMs ? now : lastMonotonicDraftMs + 1;
  const ack = serverAckVersionBySession.get(sessionUri);
  const baseRev = Math.max(draftRevisionBySession.get(sessionUri) ?? 0, ack?.revision ?? 0);
  const nextRev = baseRev + 1;
  setBoundedMapEntry(
    draftRevisionBySession,
    sessionUri,
    nextRev,
    MAX_SESSION_STORE_ENTRIES,
    isSessionEntryEvictable,
    evictCoordinatedSessionUri,
  );
  return {
    updatedAt: new Date(lastMonotonicDraftMs).toISOString(),
    revision: nextRev,
    clientId: DRAFT_CLIENT_ID,
    expectedRevision: ack ? ack.revision : undefined,
    expectedUpdatedAt: ack ? ack.updatedAt : undefined,
  };
}

/**
 * Monotonically records an authoritative server acknowledgement for `sessionUri`.
 * Older responses NEVER regress a newer acknowledged generation or timestamp.
 */
export function recordServerAckDraftVersion(
  sessionUri: string,
  version: { revision?: number | null; updatedAt?: string | null },
): boolean {
  const incoming: ServerAckVersion = {
    revision:
      typeof version.revision === "number" && Number.isInteger(version.revision) && version.revision >= 0
        ? version.revision
        : null,
    updatedAt: typeof version.updatedAt === "string" && version.updatedAt ? version.updatedAt : null,
  };
  const existing = serverAckVersionBySession.get(sessionUri);
  if (!isNewerServerAck(existing, incoming)) {
    return false;
  }
  setBoundedMapEntry(
    serverAckVersionBySession,
    sessionUri,
    incoming,
    MAX_SESSION_STORE_ENTRIES,
    isSessionEntryEvictable,
    evictCoordinatedSessionUri,
  );
  if (incoming.revision !== null) {
    const curRev = draftRevisionBySession.get(sessionUri) ?? 0;
    if (incoming.revision > curRev) {
      setBoundedMapEntry(
        draftRevisionBySession,
        sessionUri,
        incoming.revision,
        MAX_SESSION_STORE_ENTRIES,
        isSessionEntryEvictable,
        evictCoordinatedSessionUri,
      );
    }
  }
  if (incoming.updatedAt) {
    const ts = Date.parse(incoming.updatedAt);
    if (Number.isFinite(ts) && ts > lastMonotonicDraftMs) {
      lastMonotonicDraftMs = ts;
    }
  }
  return true;
}

export function getServerAckDraftVersion(sessionUri: string): ServerAckVersion | null {
  return serverAckVersionBySession.get(sessionUri) ?? null;
}

export function hasPendingOrInFlightChatDraftSave(sessionUri: string): boolean {
  if (debouncedChatSavesBySession.has(sessionUri)) return true;
  const st = serializedWritesBySession.get(sessionUri);
  return Boolean(st && (st.inFlight || st.pending));
}

export function hasPendingOrInFlightComposeDraftSave(): boolean {
  if (debouncedComposeSave !== null) return true;
  return Boolean(composeWriteState.inFlight || composeWriteState.pending);
}

export function getMemoryDraftSaveWarning(sessionUri: string): ChatDraftSaveWarning | null {
  return memoryDraftWarningsBySession.get(sessionUri) ?? null;
}

export function setMemoryDraftSaveWarning(sessionUri: string, warning: ChatDraftSaveWarning | null): void {
  if (warning) {
    setBoundedMapEntry(
      memoryDraftWarningsBySession,
      sessionUri,
      warning,
      MAX_SESSION_STORE_ENTRIES,
      isSessionEntryEvictable,
      evictCoordinatedSessionUri,
    );
  } else {
    memoryDraftWarningsBySession.delete(sessionUri);
  }
  const listeners = warningListenersBySession.get(sessionUri);
  if (listeners) {
    for (const fn of [...listeners]) {
      try {
        fn(warning);
      } catch {
        // Isolate subscriber errors so remaining listeners still receive updates.
      }
    }
  }
}

export function subscribeMemoryDraftSaveWarning(
  sessionUri: string,
  listener: (warning: ChatDraftSaveWarning | null) => void,
): () => void {
  let set = warningListenersBySession.get(sessionUri);
  if (!set) {
    set = new Set();
    warningListenersBySession.set(sessionUri, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) warningListenersBySession.delete(sessionUri);
  };
}

export function subscribeChatDraftSaveSettled(
  sessionUri: string,
  listener: (outcome: DraftSaveRpcOutcome<ChatDraft>) => void,
): () => void {
  let set = chatSaveSettledListenersBySession.get(sessionUri);
  if (!set) {
    set = new Set();
    chatSaveSettledListenersBySession.set(sessionUri, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) chatSaveSettledListenersBySession.delete(sessionUri);
  };
}

function notifyChatDraftSaveSettled(
  sessionUri: string,
  outcome: DraftSaveRpcOutcome<ChatDraft>,
): void {
  const listeners = chatSaveSettledListenersBySession.get(sessionUri);
  if (!listeners) return;
  for (const fn of [...listeners]) {
    try {
      fn(outcome);
    } catch {
      reportDraftStoreDiagnostic({
        event: "draft_settled_callback_error",
        scope: "chat",
        saved: Boolean(outcome.saved),
      });
    }
  }
}

export function cancelDebouncedChatDraftSave(sessionUri: string): void {
  const existing = debouncedChatSavesBySession.get(sessionUri);
  if (existing) {
    clearTimeout(existing.timer);
    debouncedChatSavesBySession.delete(sessionUri);
  }
}

/**
 * Module-level per-session debounced writer (High-2 / B2):
 * - Any instance calling `enqueueSerializedChatDraftSave` (e.g. `persistChatDraftNow`
 *   from an unmounted instance clearing an answered input draft) immediately cancels
 *   any pending debounced timer for the same `sessionUri` across ALL mounts.
 * - When the timer fires, it reads the LATEST `getMemoryChatDraft(sessionUri)` rather
 *   than writing a stale captured closure snapshot.
 */
export function scheduleDebouncedChatDraftSave(params: {
  sessionUri: string;
  draft: ChatDraft | null;
  saveRpc: NonNullable<SerializedChatWriteState["pending"]>["saveRpc"];
  delayMs?: number;
}): void {
  const { sessionUri, draft, saveRpc, delayMs = 350 } = params;
  cancelDebouncedChatDraftSave(sessionUri);
  const clean = draft && isChatDraftNonEmpty(draft) ? draft : null;
  setMemoryChatDraft(sessionUri, clean);
  const epochAtSchedule = chatStoreEpoch;
  const timer = setTimeout(() => {
    const cur = debouncedChatSavesBySession.get(sessionUri);
    if (!cur || cur.timer !== timer) return;
    debouncedChatSavesBySession.delete(sessionUri);
    if (epochAtSchedule !== chatStoreEpoch) return;
    const latest = getMemoryChatDraft(sessionUri);
    enqueueSerializedChatDraftSave({
      sessionUri,
      draft: latest && isChatDraftNonEmpty(latest) ? latest : null,
      saveRpc: cur.saveRpc,
    });
  }, delayMs);
  debouncedChatSavesBySession.set(sessionUri, { timer, saveRpc });
}

export function flushDebouncedChatDraftSave(sessionUri: string): void {
  const cur = debouncedChatSavesBySession.get(sessionUri);
  if (!cur) return;
  clearTimeout(cur.timer);
  debouncedChatSavesBySession.delete(sessionUri);
  const latest = getMemoryChatDraft(sessionUri);
  enqueueSerializedChatDraftSave({
    sessionUri,
    draft: latest && isChatDraftNonEmpty(latest) ? latest : null,
    saveRpc: cur.saveRpc,
  });
}

/**
 * Serialized, coalescing per-session chat draft writer.
 * Ensures at most ONE save RPC is in flight per session (preventing self-conflicts),
 * cancels any pending cross-mount debounce timer for the same session,
 * advances server ACK ONLY on `{ saved: true }`, and persists failure/conflict warnings
 * in module memory so they survive component unmount and remain visible upon reopen.
 */
export function enqueueSerializedChatDraftSave(params: {
  sessionUri: string;
  draft: ChatDraft | null;
  explicitExpected?: { revision?: number | null; updatedAt?: string | null };
  discardRecoverySnapshotIds?: string[];
  skipSessionClearSeq?: boolean;
  acceptedSendClear?: AcceptedSendClearInput;
  saveRpc: SerializedChatWriteState["pending"] extends { saveRpc: infer F } | null ? F : never;
  onSettled?: (res: DraftSaveRpcOutcome<ChatDraft>) => void;
}): void {
  const {
    sessionUri,
    draft,
    explicitExpected,
    discardRecoverySnapshotIds,
    skipSessionClearSeq,
    acceptedSendClear,
    saveRpc,
    onSettled,
  } = params;
  cancelDebouncedChatDraftSave(sessionUri);
  if ((!draft || !isChatDraftNonEmpty(draft)) && !skipSessionClearSeq) {
    recordChatDraftClearSeq(sessionUri);
  }
  const normalizedClear = acceptedSendClear
    ? recordAcceptedSendClearFence(sessionUri, acceptedSendClear)
    : undefined;
  let state = serializedWritesBySession.get(sessionUri);
  if (!state) {
    state = { inFlight: false, pending: null };
    setBoundedMapEntry(
      serializedWritesBySession,
      sessionUri,
      state,
      MAX_SESSION_STORE_ENTRIES,
      (k, v) => !v.inFlight && !v.pending && isSessionEntryEvictable(k),
      evictCoordinatedSessionUri,
    );
  }
  const prevCallbacks = state.pending?.onSettledCallbacks ?? [];
  const nextCallbacks = onSettled ? [...prevCallbacks, onSettled] : prevCallbacks;
  const retained = retainedChatDiscardIdsBySession.get(sessionUri);
  const mergedDiscard = new Set<string>([
    ...(retained ?? []),
    ...(state.pending?.discardRecoverySnapshotIds ?? []),
    ...(discardRecoverySnapshotIds ?? []),
  ]);
  const mergedExplicitExpected =
    explicitExpected !== undefined ? explicitExpected : state.pending?.explicitExpected;
  const mergedClearsMap = new Map<number, AcceptedSendClearSpec>();
  for (const existingClear of state.pending?.acceptedSendClears ?? []) {
    mergedClearsMap.set(existingClear.clearSeq, existingClear);
  }
  if (normalizedClear) {
    mergedClearsMap.set(normalizedClear.clearSeq, normalizedClear);
  }
  const mergedClears = mergedClearsMap.size > 0 ? [...mergedClearsMap.values()] : undefined;
  const coveredSeqs = new Set<number>(state.pending?.coversUnsettledClearSeqs ?? []);
  for (const fence of acceptedSendClearFencesBySession.get(sessionUri) ?? []) {
    if (fence.settledRevision === null) {
      coveredSeqs.add(fence.clearSeq);
    }
  }
  const nextCasRetries = normalizedClear ? 0 : (state.pending?.casRetries ?? 0);
  state.pending = {
    draft,
    explicitExpected: mergedExplicitExpected,
    ...(mergedDiscard.size > 0 ? { discardRecoverySnapshotIds: [...mergedDiscard] } : {}),
    ...(mergedClears ? { acceptedSendClears: mergedClears, casRetries: nextCasRetries } : {}),
    ...(coveredSeqs.size > 0 ? { coversUnsettledClearSeqs: [...coveredSeqs] } : {}),
    saveRpc,
    onSettledCallbacks: nextCallbacks,
  };
  if (state.inFlight) return;

  const notifyCallbacks = (
    cbs: Array<(res: DraftSaveRpcOutcome<ChatDraft>) => void>,
    outcome: DraftSaveRpcOutcome<ChatDraft>,
  ) => {
    for (const cb of cbs) {
      try {
        cb(outcome);
      } catch {
        // Keep queue draining and remaining callbacks safe; emit only a privacy-safe
        // diagnostic without exception contents, session URIs, or user draft text.
        reportDraftStoreDiagnostic({
          event: "draft_settled_callback_error",
          scope: "chat",
          saved: Boolean(outcome.saved),
        });
      }
    }
  };

  const drain = () => {
    const curState = serializedWritesBySession.get(sessionUri);
    if (!curState || curState.inFlight || !curState.pending) return;
    const epochAtStart = chatStoreEpoch;
    const job = curState.pending;
    curState.pending = null;
    curState.inFlight = true;

    const ack = serverAckVersionBySession.get(sessionUri);
    const meta = nextChatDraftMeta(sessionUri);
    const expectedRevision =
      job.explicitExpected?.revision !== undefined
        ? job.explicitExpected.revision
        : ack
          ? ack.revision
          : undefined;
    const expectedUpdatedAt =
      job.explicitExpected?.updatedAt !== undefined
        ? job.explicitExpected.updatedAt
        : ack
          ? ack.updatedAt
          : undefined;

    const cleanDraft: ChatDraft | null = job.draft
      ? {
          ...job.draft,
          sessionUri,
          revision: meta.revision,
          clientId: meta.clientId,
          updatedAt: meta.updatedAt,
        }
      : null;

    const retainDiscardIds = (ids?: string[]) => {
      if (!ids || ids.length === 0) return;
      let set = retainedChatDiscardIdsBySession.get(sessionUri);
      if (!set) {
        set = new Set();
        setBoundedMapEntry(
          retainedChatDiscardIdsBySession,
          sessionUri,
          set,
          MAX_SESSION_STORE_ENTRIES,
          isSessionEntryEvictable,
          evictCoordinatedSessionUri,
        );
      }
      for (const id of ids) set.add(id);
    };

    const cleanupIdleWriteState = () => {
      if (!curState.inFlight && !curState.pending && serializedWritesBySession.get(sessionUri) === curState) {
        serializedWritesBySession.delete(sessionUri);
      }
    };

    const handleFailure = (err: unknown) => {
      if (epochAtStart !== chatStoreEpoch) return;
      curState.inFlight = false;
      retainDiscardIds(job.discardRecoverySnapshotIds);
      const hasQueuedResolution = curState.pending?.explicitExpected !== undefined;
      const droppedCallbacks = hasQueuedResolution ? [] : (curState.pending?.onSettledCallbacks ?? []);
      if (!hasQueuedResolution) {
        retainDiscardIds(curState.pending?.discardRecoverySnapshotIds);
        curState.pending = null;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const retryAfterReconnect = isRetryableDraftTransportError(err);
      setMemoryDraftSaveWarning(sessionUri, {
        kind: "error",
        message: retryAfterReconnect
          ? `与主机连接暂时中断，草稿尚未写入磁盘；当前内容已保留。连接恢复后会自动重试，也可立即重试保存。（${errMsg}）`
          : `草稿保存到磁盘失败（${errMsg}），当前内容仅暂存在内存中，请点击重试保存。`,
        retryAfterReconnect,
      });
      notifyCallbacks([...job.onSettledCallbacks, ...droppedCallbacks], {
        saved: false,
        reason: "storage_error",
        error: errMsg,
      });
      if (hasQueuedResolution && curState.pending) {
        drain();
      } else {
        cleanupIdleWriteState();
      }
    };

    const handleSuccess = (res: DraftSaveRpcOutcome<ChatDraft>) => {
      if (epochAtStart !== chatStoreEpoch) return;
      curState.inFlight = false;
      if (res?.saved) {
        if (job.discardRecoverySnapshotIds && job.discardRecoverySnapshotIds.length > 0) {
          const retainedSet = retainedChatDiscardIdsBySession.get(sessionUri);
          if (retainedSet) {
            for (const id of job.discardRecoverySnapshotIds) retainedSet.delete(id);
            if (retainedSet.size === 0) retainedChatDiscardIdsBySession.delete(sessionUri);
          }
        }
        const ackedRev = typeof res.currentRevision === "number" ? res.currentRevision : null;
        const ackedTs = res.currentUpdatedAt ?? meta.updatedAt;
        const advanced =
          ackedRev !== null
            ? recordServerAckDraftVersion(sessionUri, { revision: ackedRev, updatedAt: ackedTs })
            : recordServerAckDraftVersion(sessionUri, { revision: ack?.revision ?? null, updatedAt: ackedTs });
        const settledRev = ackedRev ?? ack?.revision ?? 0;
        if (job.acceptedSendClears && job.acceptedSendClears.length > 0) {
          for (const clearSpec of job.acceptedSendClears) {
            markAcceptedSendClearSettled(sessionUri, clearSpec.clearSeq, settledRev);
          }
        }
        if (job.coversUnsettledClearSeqs && job.coversUnsettledClearSeqs.length > 0) {
          for (const seq of job.coversUnsettledClearSeqs) {
            markAcceptedSendClearSettled(sessionUri, seq, settledRev);
          }
        }
        // Clear warning if no newer conflict superseded it (always clear transient error banners on save)
        const currentWarn = memoryDraftWarningsBySession.get(sessionUri);
        if (
          !currentWarn ||
          currentWarn.kind === "error" ||
          advanced ||
          (currentWarn.serverRevision !== undefined &&
            ackedRev !== null &&
            ackedRev > (currentWarn.serverRevision ?? -1))
        ) {
          setMemoryDraftSaveWarning(sessionUri, null);
        }
        notifyCallbacks(job.onSettledCallbacks, res);
        notifyChatDraftSaveSettled(sessionUri, res);
        if (curState.pending) {
          drain();
        } else {
          cleanupIdleWriteState();
        }
        return;
      }

      // CAS-safe recovery for accepted-send clears: if either this accepted-send clear OR an
      // older in-flight pre-send save hit `stale`/`conflict`, inspect the authoritative
      // `res.currentDraft` returned by the server. When disk is ALREADY empty or holds the
      // EXACT sent prompt/preserved edit (even if the user already started typing a newer
      // draft queued in `curState.pending` or debounce), perform bounded CAS recovery against
      // `res.currentRevision` — NEVER overwriting a differing remote draft from another client.
      const reason = res?.reason;
      const mergedClearsBySeq = new Map<number, AcceptedSendClearSpec>();
      for (const c of job.acceptedSendClears ?? []) {
        mergedClearsBySeq.set(c.clearSeq, c);
      }
      for (const c of curState.pending?.acceptedSendClears ?? []) {
        mergedClearsBySeq.set(c.clearSeq, c);
      }
      const activeClears = [...mergedClearsBySeq.values()];
      const clearRetries = Math.max(job.casRetries ?? 0, curState.pending?.casRetries ?? 0);

      if (
        activeClears.length > 0 &&
        (reason === "conflict" || reason === "stale") &&
        typeof res?.currentRevision === "number"
      ) {
        const serverRev = res.currentRevision;
        const serverTs = res.currentUpdatedAt ?? null;
        const serverDraft = res.currentDraft ?? null;
        const serverEmpty = !serverDraft || !isChatDraftNonEmpty(serverDraft);
        const currentMem = getMemoryChatDraft(sessionUri);
        const effectiveDiscardSet = new Set<string>([
          ...(retainedChatDiscardIdsBySession.get(sessionUri) ?? []),
          ...(job.discardRecoverySnapshotIds ?? []),
          ...(curState.pending?.discardRecoverySnapshotIds ?? []),
        ]);

        if (serverEmpty) {
          recordServerAckDraftVersion(sessionUri, {
            revision: serverRev,
            updatedAt: serverTs,
          });
          for (const c of activeClears) {
            markAcceptedSendClearSettled(sessionUri, c.clearSeq, serverRev);
          }
          for (const seq of job.coversUnsettledClearSeqs ?? []) {
            markAcceptedSendClearSettled(sessionUri, seq, serverRev);
          }
          setMemoryDraftSaveWarning(sessionUri, null);
          const settledOk: DraftSaveRpcOutcome<ChatDraft> = {
            saved: true,
            reason: "ok",
            currentRevision: serverRev,
            currentUpdatedAt: serverTs,
            currentDraft: null,
          };

          const pendingHasContent = Boolean(
            curState.pending?.draft && isChatDraftNonEmpty(curState.pending.draft),
          );
          if (pendingHasContent && curState.pending) {
            // Preserve the user's newer queued draft (or input/snapshot update) and drain it
            // immediately against the newly acknowledged empty server revision!
            for (const seq of curState.pending.coversUnsettledClearSeqs ?? []) {
              markAcceptedSendClearSettled(sessionUri, seq, serverRev);
            }
            curState.pending = {
              ...curState.pending,
              acceptedSendClears: undefined,
              coversUnsettledClearSeqs: undefined,
              casRetries: undefined,
            };
            notifyCallbacks(job.onSettledCallbacks, settledOk);
            notifyChatDraftSaveSettled(sessionUri, settledOk);
            drain();
            return;
          }

          // Disk is already empty and any pending clear-only job is already satisfied.
          const pendingCbs = curState.pending?.onSettledCallbacks ?? [];
          if (curState.pending?.coversUnsettledClearSeqs) {
            for (const seq of curState.pending.coversUnsettledClearSeqs) {
              markAcceptedSendClearSettled(sessionUri, seq, serverRev);
            }
          }
          if (effectiveDiscardSet.size > 0) {
            const retainedSet = retainedChatDiscardIdsBySession.get(sessionUri);
            if (retainedSet) {
              for (const id of effectiveDiscardSet) retainedSet.delete(id);
              if (retainedSet.size === 0) retainedChatDiscardIdsBySession.delete(sessionUri);
            }
          }
          curState.pending = null;
          notifyCallbacks([...job.onSettledCallbacks, ...pendingCbs], settledOk);
          notifyChatDraftSaveSettled(sessionUri, settledOk);
          cleanupIdleWriteState();
          return;
        }

        const serverClientId =
          typeof serverDraft?.clientId === "string" && serverDraft.clientId.length > 0
            ? serverDraft.clientId
            : null;
        const matchedClears: AcceptedSendClearSpec[] = [];
        const unmatchedClears: AcceptedSendClearSpec[] = [];
        for (const c of activeClears) {
          const knownSentVersion =
            (serverClientId !== null && serverClientId === c.clientId) ||
            (c.baseAckRevision !== null && serverRev <= c.baseAckRevision);
          const matchesExactSent =
            knownSentVersion &&
            (c.kind === "prompt"
              ? Boolean(serverDraft && serverDraft.prompt.length > 0 && serverDraft.prompt === c.sentRawPrompt)
              : Boolean(
                  c.preservedEditId &&
                    serverDraft?.preservedEdits?.some(
                      (p) => p.id === c.preservedEditId && p.text === c.sentRawPrompt,
                    ),
                ));
          if (matchesExactSent) {
            matchedClears.push(c);
          } else {
            unmatchedClears.push(c);
          }
        }

        // Any active clear whose sent text is ALREADY absent at authoritative `serverRev`
        // (or superseded by a newer remote draft at `serverRev`) is settled at `serverRev`.
        for (const c of unmatchedClears) {
          markAcceptedSendClearSettled(sessionUri, c.clearSeq, serverRev);
        }

        // If a concurrent authoritative GET already hydrated and acknowledged this exact
        // remote draft while an accepted-send clear was in flight (and no newer local write
        // is queued), memory and disk are already converged — do not raise a false conflict.
        if (
          matchedClears.length === 0 &&
          !curState.pending &&
          serverDraft &&
          currentMem &&
          serverAckVersionBySession.get(sessionUri)?.revision === serverRev &&
          areChatDraftContentsEquivalent(currentMem, serverDraft)
        ) {
          setMemoryDraftSaveWarning(sessionUri, null);
          const alreadySynced: DraftSaveRpcOutcome<ChatDraft> = {
            saved: true,
            reason: "ok",
            currentRevision: serverRev,
            currentUpdatedAt: serverTs,
            currentDraft: serverDraft,
          };
          notifyCallbacks(job.onSettledCallbacks, alreadySynced);
          notifyChatDraftSaveSettled(sessionUri, alreadySynced);
          cleanupIdleWriteState();
          return;
        }

        if (
          serverDraft &&
          matchedClears.length > 0 &&
          clearRetries < MAX_ACCEPTED_SEND_CLEAR_CAS_RETRIES
        ) {
          const hasNewerDebounce = debouncedChatSavesBySession.has(sessionUri);
          const localDraft: ChatDraft | null = hasNewerDebounce
            ? currentMem
            : curState.pending
              ? curState.pending.draft
              : currentMem;

          let strippedServer: ChatDraft = { ...serverDraft };
          let promptWasCleared = false;
          const clearedPreservedIds = new Set<string>();
          for (const c of matchedClears) {
            if (c.kind === "prompt" && strippedServer.prompt === c.sentRawPrompt) {
              promptWasCleared = true;
              strippedServer = {
                ...strippedServer,
                prompt: "",
                model: null,
                thinking: null,
                thinkingExplicit: undefined,
                sourcePending: undefined,
              };
            } else if (c.kind === "preserved_edit" && c.preservedEditId) {
              const peId = c.preservedEditId;
              clearedPreservedIds.add(peId);
              const nextServerPe = (strippedServer.preservedEdits ?? []).filter(
                (p) => !(p.id === peId && p.text === c.sentRawPrompt),
              );
              strippedServer = {
                ...strippedServer,
                preservedEdits: nextServerPe.length > 0 ? nextServerPe : undefined,
                activePreservedEditId:
                  strippedServer.activePreservedEditId === peId
                    ? undefined
                    : strippedServer.activePreservedEditId,
              };
            }
          }

          // If only a preserved edit was cleared while BOTH disk and local hold distinct
          // non-empty prompts, abort CAS retry so the genuine prompt conflict stays visible.
          const hasUnrelatedPromptConflict =
            !promptWasCleared &&
            strippedServer.prompt.length > 0 &&
            Boolean(localDraft?.prompt && localDraft.prompt.length > 0) &&
            localDraft!.prompt !== strippedServer.prompt;

          if (!hasUnrelatedPromptConflict) {
            const localInputClearSeqs = getChatInputDraftClearSeqs(sessionUri);
            const mergedInputs: Record<string, Record<string, QuestionDraftState>> = {};
            for (const [reqId, val] of Object.entries(strippedServer.inputDrafts ?? {})) {
              if (!localInputClearSeqs[reqId]) {
                mergedInputs[reqId] = val;
              }
            }
            for (const [reqId, val] of Object.entries(localDraft?.inputDrafts ?? {})) {
              mergedInputs[reqId] = val;
            }

            const mergedPreserved: PreservedQueueEdit[] = [];
            const seenPeIds = new Set<string>();
            for (const p of localDraft?.preservedEdits ?? []) {
              if (p.text.length > 0 && !seenPeIds.has(p.id)) {
                seenPeIds.add(p.id);
                mergedPreserved.push(p);
              }
            }
            for (const sp of strippedServer.preservedEdits ?? []) {
              if (
                sp.text.length > 0 &&
                !seenPeIds.has(sp.id) &&
                !clearedPreservedIds.has(sp.id) &&
                getChatPreservedEditEpoch(sessionUri, sp.id) === 0
              ) {
                seenPeIds.add(sp.id);
                mergedPreserved.push(sp);
              }
            }

            const mergedSnapshots: PreservedChatDraftSnapshot[] = [];
            const seenSnapIds = new Set<string>();
            for (const s of localDraft?.conflictSnapshots ?? []) {
              if (!effectiveDiscardSet.has(s.id) && !seenSnapIds.has(s.id)) {
                seenSnapIds.add(s.id);
                mergedSnapshots.push(s);
              }
            }
            for (const ss of strippedServer.conflictSnapshots ?? []) {
              if (!effectiveDiscardSet.has(ss.id) && !seenSnapIds.has(ss.id)) {
                seenSnapIds.add(ss.id);
                mergedSnapshots.push(ss);
              }
            }

            const useLocalPrompt =
              promptWasCleared || Boolean(localDraft?.prompt && localDraft.prompt.length > 0);
            const promptSource = useLocalPrompt ? localDraft : strippedServer;
            const nextPrompt = useLocalPrompt
              ? (localDraft?.prompt ?? "")
              : strippedServer.prompt;
            const candidateActivePeId =
              localDraft?.activePreservedEditId ?? strippedServer.activePreservedEditId;
            const nextActivePeId =
              candidateActivePeId && mergedPreserved.some((p) => p.id === candidateActivePeId)
                ? candidateActivePeId
                : undefined;

            const nextDraftCandidate: ChatDraft = {
              sessionUri,
              prompt: nextPrompt,
              model: nextPrompt.length > 0 ? (promptSource?.model ?? null) : null,
              thinking: nextPrompt.length > 0 ? (promptSource?.thinking ?? null) : null,
              ...(nextPrompt.length > 0 && promptSource?.thinkingExplicit
                ? { thinkingExplicit: true }
                : {}),
              ...(nextPrompt.length > 0 && promptSource?.mode ? { mode: promptSource.mode } : {}),
              ...(nextPrompt.length > 0 && promptSource?.sourcePending
                ? { sourcePending: promptSource.sourcePending }
                : {}),
              ...(nextActivePeId ? { activePreservedEditId: nextActivePeId } : {}),
              inputDrafts: mergedInputs,
              ...(mergedPreserved.length > 0 ? { preservedEdits: mergedPreserved } : {}),
              ...(mergedSnapshots.length > 0 ? { conflictSnapshots: mergedSnapshots } : {}),
              updatedAt: new Date().toISOString(),
            };

            const cleanRetryDraft = isChatDraftNonEmpty(nextDraftCandidate)
              ? nextDraftCandidate
              : null;
            if (hasNewerDebounce) {
              cancelDebouncedChatDraftSave(sessionUri);
            }
            recordServerAckDraftVersion(sessionUri, {
              revision: serverRev,
              updatedAt: serverTs,
            });
            const mergedCoveredSeqs = new Set<number>([
              ...(job.coversUnsettledClearSeqs ?? []),
              ...(curState.pending?.coversUnsettledClearSeqs ?? []),
            ]);
            const effectiveSaveRpc = curState.pending?.saveRpc ?? job.saveRpc;
            const mergedCallbacks = [
              ...job.onSettledCallbacks,
              ...(curState.pending?.onSettledCallbacks ?? []),
            ];
            curState.pending = {
              draft: cleanRetryDraft,
              explicitExpected: {
                revision: serverRev,
                updatedAt: serverTs,
              },
              ...(effectiveDiscardSet.size > 0
                ? { discardRecoverySnapshotIds: [...effectiveDiscardSet] }
                : {}),
              acceptedSendClears: matchedClears,
              ...(mergedCoveredSeqs.size > 0
                ? { coversUnsettledClearSeqs: [...mergedCoveredSeqs] }
                : {}),
              casRetries: clearRetries + 1,
              saveRpc: effectiveSaveRpc,
              onSettledCallbacks: mergedCallbacks,
            };
            drain();
            return;
          }
        }
      }

      // Server rejected (conflict / stale / storage_error): preserve any queued explicit
      // user conflict resolution (`explicitExpected`) and retained discard IDs; stop
      // auto-draining ordinary background writes and persist a visible warning.
      retainDiscardIds(job.discardRecoverySnapshotIds);
      const hasQueuedResolution = curState.pending?.explicitExpected !== undefined;
      const droppedCallbacks = hasQueuedResolution ? [] : (curState.pending?.onSettledCallbacks ?? []);
      if (!hasQueuedResolution) {
        retainDiscardIds(curState.pending?.discardRecoverySnapshotIds);
        curState.pending = null;
      }
      const kind: "error" | "stale" | "conflict" =
        reason === "conflict" ? "conflict" : reason === "stale" ? "stale" : "error";
      const message =
        kind === "conflict"
          ? "检测到另一端已更新该对话的草稿，当前修改尚未写入磁盘（未发送内容暂存在内存中）。请选择「保留两份草稿」，或明确确认覆盖。"
          : kind === "stale"
            ? "草稿保存被服务端判定为旧版本，当前修改尚未写入磁盘（未发送内容暂存在内存中）。请检查服务端草稿后选择保留两份或确认覆盖。"
            : res?.error || "草稿保存到磁盘失败，当前内容仅暂存在内存中，请点击重试保存。";
      setMemoryDraftSaveWarning(sessionUri, {
        kind,
        message,
        serverDraft: res?.currentDraft ?? null,
        serverRevision: res?.currentRevision ?? null,
        serverUpdatedAt: res?.currentUpdatedAt ?? null,
      });
      const failedOutcome: DraftSaveRpcOutcome<ChatDraft> = res ?? { saved: false, reason: "storage_error" };
      notifyCallbacks([...job.onSettledCallbacks, ...droppedCallbacks], failedOutcome);
      notifyChatDraftSaveSettled(sessionUri, failedOutcome);
      if (hasQueuedResolution && curState.pending) {
        drain();
      } else {
        cleanupIdleWriteState();
      }
    };

    let rpcPromise: Promise<DraftSaveRpcOutcome<ChatDraft>>;
    try {
      rpcPromise = Promise.resolve(
        job.saveRpc({
          sessionUri,
          draft: cleanDraft,
          clientId: meta.clientId,
          revision: meta.revision,
          updatedAt: meta.updatedAt,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
          ...(job.discardRecoverySnapshotIds && job.discardRecoverySnapshotIds.length > 0
            ? { discardRecoverySnapshotIds: job.discardRecoverySnapshotIds }
            : {}),
        }),
      );
    } catch (err) {
      handleFailure(err);
      return;
    }

    void rpcPromise.then(handleSuccess, handleFailure);
  };

  drain();
}

// ─── Exact equivalence & lossless whole-snapshot conflict recovery ──────────

function questionDraftEqual(a: QuestionDraftState | undefined, b: QuestionDraftState | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if ((a.selected ?? "") !== (b.selected ?? "")) return false;
  if ((a.freeform ?? "") !== (b.freeform ?? "")) return false;
  if ((a.text ?? "") !== (b.text ?? "")) return false;
  if (a.booleanValue !== b.booleanValue) return false;
  const am = a.selectedMany ?? [];
  const bm = b.selectedMany ?? [];
  if (am.length !== bm.length) return false;
  for (let i = 0; i < am.length; i += 1) {
    if (am[i] !== bm[i]) return false;
  }
  return true;
}

function inputDraftMapsEqual(
  a: Record<string, Record<string, QuestionDraftState>> | undefined,
  b: Record<string, Record<string, QuestionDraftState>> | undefined,
): boolean {
  const aReqs = Object.keys(a ?? {}).filter((k) => Object.keys(a?.[k] ?? {}).length > 0);
  const bReqs = Object.keys(b ?? {}).filter((k) => Object.keys(b?.[k] ?? {}).length > 0);
  if (aReqs.length !== bReqs.length) return false;
  for (const reqId of aReqs) {
    const aMap = a?.[reqId] ?? {};
    const bMap = b?.[reqId] ?? {};
    const aKeys = Object.keys(aMap);
    const bKeys = Object.keys(bMap);
    if (aKeys.length !== bKeys.length) return false;
    for (const qId of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(bMap, qId)) return false;
      if (!questionDraftEqual(aMap[qId], bMap[qId])) return false;
    }
  }
  return true;
}

function pendingOriginEqual(
  a: PendingMessageOrigin | null | undefined,
  b: PendingMessageOrigin | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.originalTextHash === b.originalTextHash
  );
}

function clonePendingOrigin(
  origin: PendingMessageOrigin | null | undefined,
): PendingMessageOrigin | undefined {
  if (!origin || !origin.id || !origin.originalTextHash) return undefined;
  return {
    id: origin.id,
    kind: origin.kind,
    originalTextHash: origin.originalTextHash,
    ...(origin.originalTextPreview ? { originalTextPreview: origin.originalTextPreview } : {}),
  };
}

export function isDraftThinkingExplicit(
  entry: { thinking?: string | null; thinkingExplicit?: boolean } | null | undefined,
): boolean {
  if (!entry) return false;
  if (typeof entry.thinkingExplicit === "boolean") return entry.thinkingExplicit;
  return typeof entry.thinking === "string" && entry.thinking.trim().length > 0;
}

function preservedEditEqual(a: PreservedQueueEdit, b: PreservedQueueEdit): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.text === b.text &&
    (a.model ?? null) === (b.model ?? null) &&
    (a.thinking ?? null) === (b.thinking ?? null) &&
    isDraftThinkingExplicit(a) === isDraftThinkingExplicit(b) &&
    (a.originalTextHash ?? null) === (b.originalTextHash ?? null)
  );
}

function preservedEditsListEqual(
  a: readonly PreservedQueueEdit[] | undefined,
  b: readonly PreservedQueueEdit[] | undefined,
): boolean {
  const al = (a ?? []).filter((e) => e.text.length > 0);
  const bl = (b ?? []).filter((e) => e.text.length > 0);
  if (al.length !== bl.length) return false;
  for (let i = 0; i < al.length; i += 1) {
    if (!preservedEditEqual(al[i], bl[i])) return false;
  }
  return true;
}

type ChatSnapshotPayloadLike = {
  prompt: string;
  model: string | null;
  thinking: string | null;
  thinkingExplicit?: boolean;
  mode?: "send" | "steer" | "queue";
  sourcePending?: PendingMessageOrigin | null;
  inputDrafts?: Record<string, Record<string, QuestionDraftState>>;
  preservedEdits?: readonly PreservedQueueEdit[];
};

function chatSnapshotPayloadEqual(a: ChatSnapshotPayloadLike, b: ChatSnapshotPayloadLike): boolean {
  return (
    (a.prompt ?? "") === (b.prompt ?? "") &&
    (a.model ?? null) === (b.model ?? null) &&
    (a.thinking ?? null) === (b.thinking ?? null) &&
    isDraftThinkingExplicit(a) === isDraftThinkingExplicit(b) &&
    (a.mode ?? undefined) === (b.mode ?? undefined) &&
    pendingOriginEqual(a.sourcePending, b.sourcePending) &&
    preservedEditsListEqual(a.preservedEdits, b.preservedEdits) &&
    inputDraftMapsEqual(a.inputDrafts, b.inputDrafts)
  );
}

export function areComposeActiveFieldsEqual(
  a: Pick<PreservedComposeDraft, "title" | "prompt" | "cwd" | "workspaceless" | "model" | "thinking">,
  b: Pick<PreservedComposeDraft, "title" | "prompt" | "cwd" | "workspaceless" | "model" | "thinking">,
): boolean {
  return (
    (a.title ?? "") === (b.title ?? "") &&
    (a.prompt ?? "") === (b.prompt ?? "") &&
    (a.cwd ?? "") === (b.cwd ?? "") &&
    Boolean(a.workspaceless) === Boolean(b.workspaceless) &&
    (a.model ?? "") === (b.model ?? "") &&
    (a.thinking ?? null) === (b.thinking ?? null)
  );
}

const composeSnapshotPayloadEqual = areComposeActiveFieldsEqual;

export function cloneInputDrafts(
  inputDrafts: Record<string, Record<string, QuestionDraftState>> | undefined,
): Record<string, Record<string, QuestionDraftState>> | undefined {
  if (!inputDrafts) return undefined;
  const out: Record<string, Record<string, QuestionDraftState>> = {};
  for (const [reqId, reqMap] of Object.entries(inputDrafts)) {
    if (!reqMap) continue;
    const clonedReq: Record<string, QuestionDraftState> = {};
    for (const [qId, q] of Object.entries(reqMap)) {
      if (!q) continue;
      clonedReq[qId] = {
        ...q,
        ...(Array.isArray(q.selectedMany) ? { selectedMany: [...q.selectedMany] } : {}),
      };
    }
    if (Object.keys(clonedReq).length > 0) {
      out[reqId] = clonedReq;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function clonePreservedEdits(
  edits: readonly PreservedQueueEdit[] | undefined,
): PreservedQueueEdit[] | undefined {
  if (!Array.isArray(edits) || edits.length === 0) return undefined;
  const out = edits.filter((e) => e.text.length > 0).map((e) => ({ ...e }));
  return out.length > 0 ? out : undefined;
}

function isChatPayloadNonEmpty(
  p: Pick<ChatSnapshotPayloadLike, "prompt" | "inputDrafts" | "preservedEdits">,
): boolean {
  return (
    p.prompt.length > 0 ||
    isQuestionDraftMapNonEmpty(p.inputDrafts) ||
    isPreservedEditsNonEmpty(p.preservedEdits)
  );
}

export function createChatDraftSnapshot(
  source: ChatSnapshotPayloadLike,
  opts: {
    id: string;
    savedAt?: string;
    sourceRevision?: number | null;
    reason?: string;
  },
): PreservedChatDraftSnapshot {
  const clonedInputs = cloneInputDrafts(source.inputDrafts);
  const clonedEdits = clonePreservedEdits(source.preservedEdits);
  const clonedOrigin = clonePendingOrigin(source.sourcePending);
  return {
    id: opts.id,
    prompt: source.prompt,
    model: source.model ?? null,
    thinking: source.thinking ?? null,
    ...(isDraftThinkingExplicit(source) ? { thinkingExplicit: true } : {}),
    ...(source.mode ? { mode: source.mode } : {}),
    ...(clonedOrigin ? { sourcePending: clonedOrigin } : {}),
    ...(clonedInputs ? { inputDrafts: clonedInputs } : {}),
    ...(clonedEdits ? { preservedEdits: clonedEdits } : {}),
    savedAt: opts.savedAt || new Date().toISOString(),
    ...(opts.sourceRevision !== undefined ? { sourceRevision: opts.sourceRevision } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
  };
}

export function createComposeDraftSnapshot(
  source: Pick<PreservedComposeDraft, "title" | "prompt" | "cwd" | "workspaceless" | "model" | "thinking">,
  opts: {
    id: string;
    savedAt?: string;
    sourceRevision?: number | null;
    reason?: string;
  },
): PreservedComposeDraft {
  return {
    id: opts.id,
    title: source.title,
    prompt: source.prompt,
    cwd: source.cwd,
    workspaceless: Boolean(source.workspaceless),
    model: source.model,
    thinking: source.thinking ?? null,
    savedAt: opts.savedAt || new Date().toISOString(),
    ...(opts.sourceRevision !== undefined ? { sourceRevision: opts.sourceRevision } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
  };
}

/**
 * Lossless whole-snapshot "Keep Both" for chat drafts:
 * - Keeps the local active draft (`prompt`, `model`, `thinking`, `mode`, `inputDrafts`, `preservedEdits`)
 *   100% UNCHANGED — never trims whitespace, never concatenates remote text into the active payload,
 *   and never flattens structured question answers into lossy plain-text summaries.
 * - Preserves the differing remote draft as a distinct, exact, restorable whole `PreservedChatDraftSnapshot`
 *   in `conflictSnapshots` (retaining exact whitespace, `model`, `thinking`, `mode`, structured `inputDrafts`,
 *   and exact `preservedEdits` with original `id`/`kind`/`text`/`model`/`thinking`), while carrying forward
 *   all existing conflict snapshots from both sides.
 */
export function mergeConflictingChatDraftsLosslessly(
  local: {
    prompt: string;
    model: string | null;
    thinking: string | null;
    thinkingExplicit?: boolean;
    mode?: "send" | "steer" | "queue";
    sourcePending?: PendingMessageOrigin | null;
    inputDrafts: Record<string, Record<string, QuestionDraftState>>;
    preservedEdits: readonly PreservedQueueEdit[];
    conflictSnapshots?: readonly PreservedChatDraftSnapshot[];
  },
  remote: ChatDraft | null | undefined,
  remoteRevision?: number | null,
): {
  prompt: string;
  model: string | null;
  thinking: string | null;
  thinkingExplicit?: boolean;
  mode?: "send" | "steer" | "queue";
  sourcePending?: PendingMessageOrigin | null;
  inputDrafts: Record<string, Record<string, QuestionDraftState>>;
  preservedEdits: PreservedQueueEdit[];
  conflictSnapshots: PreservedChatDraftSnapshot[];
} {
  const tag = remoteRevision !== null && remoteRevision !== undefined ? `r${remoteRevision}` : `${Date.now()}`;
  const outSnapshots: PreservedChatDraftSnapshot[] = [];

  const uniqueSnapId = (base: string): string => {
    if (!outSnapshots.some((s) => s.id === base)) return base;
    let n = 1;
    while (outSnapshots.some((s) => s.id === `${base}-${n}`)) {
      n += 1;
    }
    return `${base}-${n}`;
  };

  const pushUniqueSnapshot = (snap: PreservedChatDraftSnapshot) => {
    if (!isChatPayloadNonEmpty(snap)) return;
    if (outSnapshots.some((existing) => chatSnapshotPayloadEqual(existing, snap))) return;
    const clonedOrigin = clonePendingOrigin(snap.sourcePending);
    outSnapshots.push({
      ...snap,
      id: uniqueSnapId(snap.id),
      ...(clonedOrigin ? { sourcePending: clonedOrigin } : {}),
      ...(snap.inputDrafts ? { inputDrafts: cloneInputDrafts(snap.inputDrafts) } : {}),
      ...(snap.preservedEdits ? { preservedEdits: clonePreservedEdits(snap.preservedEdits) } : {}),
    });
  };

  for (const s of local.conflictSnapshots ?? []) {
    pushUniqueSnapshot(s);
  }
  for (const s of remote?.conflictSnapshots ?? []) {
    pushUniqueSnapshot(s);
  }

  if (remote && isChatPayloadNonEmpty(remote) && !chatSnapshotPayloadEqual(local, remote)) {
    pushUniqueSnapshot(
      createChatDraftSnapshot(remote, {
        id: `chat-conflict-${tag}`,
        savedAt: remote.updatedAt || new Date().toISOString(),
        sourceRevision: remoteRevision ?? remote.revision ?? null,
        reason: "冲突保留：另一端的对话草稿完整快照（未自动发送）",
      }),
    );
  }

  const localOrigin = clonePendingOrigin(local.sourcePending);
  return {
    prompt: local.prompt,
    model: local.model,
    thinking: local.thinking,
    ...(isDraftThinkingExplicit(local) ? { thinkingExplicit: true } : {}),
    ...(local.mode ? { mode: local.mode } : {}),
    ...(localOrigin ? { sourcePending: localOrigin } : {}),
    inputDrafts: cloneInputDrafts(local.inputDrafts) ?? {},
    preservedEdits: clonePreservedEdits(local.preservedEdits) ?? [],
    conflictSnapshots: outSnapshots,
  };
}

/**
 * Lossless whole-snapshot "Keep Both" for new-chat compose drafts:
 * - Keeps the local active compose draft (`title`, `prompt`, `cwd`, `workspaceless`, `model`, `thinking`)
 *   100% UNCHANGED — never trims whitespace and never concatenates another draft into the active send payload.
 * - Preserves the differing remote draft as a distinct, exact, restorable whole `PreservedComposeDraft`
 *   in `preservedDrafts` (retaining exact `title`, exact `prompt` including whitespace, `cwd`, `workspaceless`,
 *   `model`, and `thinking`), while carrying forward all existing preserved compose snapshots from both sides.
 */
export function mergeConflictingComposeDraftsLosslessly(
  local: ComposeDraft,
  remote: ComposeDraft | null | undefined,
  remoteRevision?: number | null,
): ComposeDraft {
  const tag = remoteRevision !== null && remoteRevision !== undefined ? `r${remoteRevision}` : `${Date.now()}`;
  const outPreserved: PreservedComposeDraft[] = [];

  const uniqueId = (base: string): string => {
    if (!outPreserved.some((s) => s.id === base)) return base;
    let n = 1;
    while (outPreserved.some((s) => s.id === `${base}-${n}`)) {
      n += 1;
    }
    return `${base}-${n}`;
  };

  const pushUnique = (snap: PreservedComposeDraft) => {
    if (!isComposeDraftActiveNonEmpty(snap)) return;
    if (outPreserved.some((existing) => composeSnapshotPayloadEqual(existing, snap))) return;
    outPreserved.push({ ...snap, id: uniqueId(snap.id) });
  };

  for (const s of local.preservedDrafts ?? []) {
    pushUnique(s);
  }
  for (const s of remote?.preservedDrafts ?? []) {
    pushUnique(s);
  }

  if (remote && isComposeDraftActiveNonEmpty(remote) && !composeSnapshotPayloadEqual(local, remote)) {
    pushUnique(
      createComposeDraftSnapshot(remote, {
        id: `compose-conflict-${tag}`,
        savedAt: remote.updatedAt || new Date().toISOString(),
        sourceRevision: remoteRevision ?? remote.revision ?? null,
        reason: "冲突保留：另一端的新建对话草稿完整快照（未自动发送）",
      }),
    );
  }

  return {
    title: local.title,
    prompt: local.prompt,
    cwd: local.cwd,
    workspaceless: Boolean(local.workspaceless),
    model: local.model,
    thinking: local.thinking ?? null,
    ...(outPreserved.length > 0 ? { preservedDrafts: outPreserved } : {}),
    updatedAt: new Date().toISOString(),
  };
}

// ─── Global compose draft ACK, warnings & serialized writer ─────────────────

export function recordComposeServerAckVersion(version: {
  revision?: number | null;
  updatedAt?: string | null;
}): boolean {
  const incoming: ServerAckVersion = {
    revision:
      typeof version.revision === "number" && Number.isInteger(version.revision) && version.revision >= 0
        ? version.revision
        : null,
    updatedAt: typeof version.updatedAt === "string" && version.updatedAt ? version.updatedAt : null,
  };
  if (!isNewerServerAck(composeServerAck, incoming)) {
    return false;
  }
  composeServerAck = incoming;
  if (incoming.revision !== null && incoming.revision > composeLocalSeq) {
    composeLocalSeq = incoming.revision;
  }
  if (incoming.updatedAt) {
    const ts = Date.parse(incoming.updatedAt);
    if (Number.isFinite(ts) && ts > lastMonotonicDraftMs) {
      lastMonotonicDraftMs = ts;
    }
  }
  return true;
}

export function getComposeServerAckVersion(): ServerAckVersion | null {
  return composeServerAck;
}

export function getMemoryComposeSaveWarning(): ComposeDraftSaveWarning | null {
  return memoryComposeSaveWarning;
}

export function setMemoryComposeSaveWarning(warning: ComposeDraftSaveWarning | null): void {
  memoryComposeSaveWarning = warning;
  for (const fn of [...composeWarningListeners]) {
    try {
      fn(warning);
    } catch {
      // Isolate subscriber errors
    }
  }
}

export function subscribeMemoryComposeSaveWarning(
  listener: (warning: ComposeDraftSaveWarning | null) => void,
): () => void {
  composeWarningListeners.add(listener);
  return () => {
    composeWarningListeners.delete(listener);
  };
}

export function subscribeComposeDraftSaveSettled(
  listener: (outcome: DraftSaveRpcOutcome<ComposeDraft>) => void,
): () => void {
  composeSaveSettledListeners.add(listener);
  return () => {
    composeSaveSettledListeners.delete(listener);
  };
}

function notifyComposeDraftSaveSettled(outcome: DraftSaveRpcOutcome<ComposeDraft>): void {
  for (const fn of [...composeSaveSettledListeners]) {
    try {
      fn(outcome);
    } catch {
      // Isolate subscriber errors
    }
  }
}

export function cancelDebouncedComposeDraftSave(): void {
  if (debouncedComposeSave) {
    clearTimeout(debouncedComposeSave.timer);
    debouncedComposeSave = null;
  }
}

export function scheduleDebouncedComposeDraftSave(params: {
  readLatestDraft: () => ComposeDraft | null;
  saveRpc: NonNullable<typeof composeWriteState.pending>["saveRpc"];
  delayMs?: number;
}): void {
  cancelDebouncedComposeDraftSave();
  const epochAtSchedule = composeStoreEpoch;
  const timer = setTimeout(() => {
    const cur = debouncedComposeSave;
    if (!cur || cur.timer !== timer) return;
    debouncedComposeSave = null;
    if (epochAtSchedule !== composeStoreEpoch) return;
    const latest = cur.readLatestDraft();
    enqueueSerializedComposeDraftSave({
      draft: latest && isComposeDraftNonEmpty(latest) ? latest : null,
      saveRpc: cur.saveRpc,
    });
  }, params.delayMs ?? 350);
  debouncedComposeSave = {
    timer,
    readLatestDraft: params.readLatestDraft,
    saveRpc: params.saveRpc,
  };
}

export function flushDebouncedComposeDraftSave(): void {
  const cur = debouncedComposeSave;
  if (!cur) return;
  clearTimeout(cur.timer);
  debouncedComposeSave = null;
  const latest = cur.readLatestDraft();
  enqueueSerializedComposeDraftSave({
    draft: latest && isComposeDraftNonEmpty(latest) ? latest : null,
    saveRpc: cur.saveRpc,
  });
}

export function getComposeDraftClearSeq(): number {
  return composeDraftClearSeq;
}

export function recordComposeDraftClearSeq(): number {
  nextDraftClearSeq += 1;
  composeDraftClearSeq = nextDraftClearSeq;
  return composeDraftClearSeq;
}

export function enqueueSerializedComposeDraftSave(params: {
  draft: ComposeDraft | null;
  explicitExpected?: { revision?: number | null; updatedAt?: string | null };
  discardRecoverySnapshotIds?: string[];
  saveRpc: NonNullable<typeof composeWriteState.pending>["saveRpc"];
}): void {
  cancelDebouncedComposeDraftSave();
  if (!params.draft || !isComposeDraftActiveNonEmpty(params.draft)) {
    recordComposeDraftClearSeq();
  }
  const mergedDiscard = new Set<string>([
    ...retainedComposeDiscardIds,
    ...(composeWriteState.pending?.discardRecoverySnapshotIds ?? []),
    ...(params.discardRecoverySnapshotIds ?? []),
  ]);
  const mergedExplicitExpected =
    params.explicitExpected !== undefined
      ? params.explicitExpected
      : composeWriteState.pending?.explicitExpected;
  composeWriteState.pending = {
    draft: params.draft,
    explicitExpected: mergedExplicitExpected,
    ...(mergedDiscard.size > 0 ? { discardRecoverySnapshotIds: [...mergedDiscard] } : {}),
    saveRpc: params.saveRpc,
  };
  if (composeWriteState.inFlight) return;

  const drain = () => {
    if (composeWriteState.inFlight || !composeWriteState.pending) return;
    const epochAtStart = composeStoreEpoch;
    const job = composeWriteState.pending;
    composeWriteState.pending = null;
    composeWriteState.inFlight = true;

    const now = Date.now();
    lastMonotonicDraftMs = now > lastMonotonicDraftMs ? now : lastMonotonicDraftMs + 1;
    composeLocalSeq = Math.max(composeLocalSeq, composeServerAck?.revision ?? 0) + 1;
    const updatedAt = new Date(lastMonotonicDraftMs).toISOString();
    const expectedRevision =
      job.explicitExpected?.revision !== undefined
        ? job.explicitExpected.revision
        : composeServerAck
          ? composeServerAck.revision
          : undefined;
    const expectedUpdatedAt =
      job.explicitExpected?.updatedAt !== undefined
        ? job.explicitExpected.updatedAt
        : composeServerAck
          ? composeServerAck.updatedAt
          : undefined;

    const versioned: ComposeDraft | null = job.draft
      ? {
          ...job.draft,
          revision: composeLocalSeq,
          clientId: DRAFT_CLIENT_ID,
          updatedAt,
        }
      : null;

    const retainDiscardIds = (ids?: string[]) => {
      if (!ids) return;
      for (const id of ids) retainedComposeDiscardIds.add(id);
    };

    const handleFailure = (err: unknown) => {
      if (epochAtStart !== composeStoreEpoch) return;
      composeWriteState.inFlight = false;
      retainDiscardIds(job.discardRecoverySnapshotIds);
      const hasQueuedResolution = composeWriteState.pending?.explicitExpected !== undefined;
      if (!hasQueuedResolution) {
        retainDiscardIds(composeWriteState.pending?.discardRecoverySnapshotIds);
        composeWriteState.pending = null;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const retryAfterReconnect = isRetryableDraftTransportError(err);
      setMemoryComposeSaveWarning({
        kind: "error",
        message: retryAfterReconnect
          ? `与主机连接暂时中断，新建草稿尚未写入磁盘；内容已保留。连接恢复后会自动重试，也可立即重试保存。（${errMsg}）`
          : `新建草稿保存到磁盘失败（${errMsg}），内容仍保留在内存中，请点击重试保存。`,
        retryAfterReconnect,
      });
      if (hasQueuedResolution && composeWriteState.pending) {
        drain();
      }
    };

    const handleSuccess = (res: DraftSaveRpcOutcome<ComposeDraft>) => {
      if (epochAtStart !== composeStoreEpoch) return;
      composeWriteState.inFlight = false;
      if (res?.saved) {
        if (job.discardRecoverySnapshotIds) {
          for (const id of job.discardRecoverySnapshotIds) retainedComposeDiscardIds.delete(id);
        }
        const ackedRev = typeof res.currentRevision === "number" ? res.currentRevision : null;
        const ackedTs = res.currentUpdatedAt ?? updatedAt;
        const advanced = recordComposeServerAckVersion({
          revision: ackedRev !== null ? ackedRev : composeServerAck?.revision ?? null,
          updatedAt: ackedTs,
        });
        if (
          !memoryComposeSaveWarning ||
          memoryComposeSaveWarning.kind === "error" ||
          advanced ||
          (memoryComposeSaveWarning.serverRevision !== undefined &&
            ackedRev !== null &&
            ackedRev > (memoryComposeSaveWarning.serverRevision ?? -1))
        ) {
          setMemoryComposeSaveWarning(null);
        }
        notifyComposeDraftSaveSettled(res);
        if (composeWriteState.pending) {
          drain();
        }
        return;
      }
      retainDiscardIds(job.discardRecoverySnapshotIds);
      const hasQueuedResolution = composeWriteState.pending?.explicitExpected !== undefined;
      if (!hasQueuedResolution) {
        retainDiscardIds(composeWriteState.pending?.discardRecoverySnapshotIds);
        composeWriteState.pending = null;
      }
      const reason = res?.reason;
      const kind: "error" | "stale" | "conflict" =
        reason === "conflict" ? "conflict" : reason === "stale" ? "stale" : "error";
      setMemoryComposeSaveWarning({
        kind,
        message:
          kind === "conflict" || kind === "stale"
            ? "检测到另一端已更新新建草稿，当前修改尚未写入磁盘（内容仍保留在内存中）。请选择「保留两份内容」或明确确认覆盖。"
            : res?.error || "新建草稿保存到磁盘失败（内容仍保留在内存中），请点击重试保存。",
        serverDraft: res?.currentDraft ?? null,
        serverRevision: res?.currentRevision ?? null,
        serverUpdatedAt: res?.currentUpdatedAt ?? null,
      });
      notifyComposeDraftSaveSettled(res ?? { saved: false, reason: "storage_error" });
      if (hasQueuedResolution && composeWriteState.pending) {
        drain();
      }
    };

    let rpcPromise: Promise<DraftSaveRpcOutcome<ComposeDraft>>;
    try {
      rpcPromise = Promise.resolve(
        job.saveRpc({
          draft: versioned,
          revision: composeLocalSeq,
          updatedAt,
          clientId: DRAFT_CLIENT_ID,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
          ...(job.discardRecoverySnapshotIds && job.discardRecoverySnapshotIds.length > 0
            ? { discardRecoverySnapshotIds: job.discardRecoverySnapshotIds }
            : {}),
        }),
      );
    } catch (err) {
      handleFailure(err);
      return;
    }

    void rpcPromise.then(handleSuccess, handleFailure);
  };

  drain();
}

export function getComposeDraftEditEpoch(): number {
  return composeDraftEditEpoch;
}

export function bumpComposeDraftEditEpoch(): number {
  nextDraftEditEpoch += 1;
  composeDraftEditEpoch = nextDraftEditEpoch;
  return composeDraftEditEpoch;
}

export function subscribeComposeDraftExternalClear(
  listener: (info: { clearedEpoch: number }) => void,
): () => void {
  composeDraftExternalClearListeners.add(listener);
  return () => {
    composeDraftExternalClearListeners.delete(listener);
  };
}

export function notifyComposeDraftExternalClear(info: { clearedEpoch: number }): void {
  for (const fn of [...composeDraftExternalClearListeners]) {
    try {
      fn(info);
    } catch {
      // Isolate subscriber errors
    }
  }
}

export function clearComposeDraftStore(): void {
  cancelDebouncedComposeDraftSave();
  composeStoreEpoch += 1;
  nextDraftEditEpoch += 1;
  composeDraftEditEpoch = nextDraftEditEpoch;
  composeDraftClearSeq = 0;
  composeServerAck = null;
  composeLocalSeq = 0;
  memoryComposeSaveWarning = null;
  composeWriteState.inFlight = false;
  composeWriteState.pending = null;
  retainedComposeDiscardIds.clear();
  for (const fn of [...composeWarningListeners]) {
    try {
      fn(null);
    } catch {
      // ignore
    }
  }
}

export function areChatDraftContentsEquivalent(a: ChatDraft, b: ChatDraft): boolean {
  if (!chatSnapshotPayloadEqual(a, b)) return false;
  const as = a.conflictSnapshots ?? [];
  const bs = b.conflictSnapshots ?? [];
  if (as.length !== bs.length) return false;
  for (let i = 0; i < as.length; i += 1) {
    if (as[i].id !== bs[i].id || !chatSnapshotPayloadEqual(as[i], bs[i])) return false;
  }
  return true;
}

export function areComposeDraftContentsEquivalent(a: ComposeDraft, b: ComposeDraft): boolean {
  if (!composeSnapshotPayloadEqual(a, b)) return false;
  const ap = a.preservedDrafts ?? [];
  const bp = b.preservedDrafts ?? [];
  if (ap.length !== bp.length) return false;
  for (let i = 0; i < ap.length; i += 1) {
    if (ap[i].id !== bp[i].id || !composeSnapshotPayloadEqual(ap[i], bp[i])) return false;
  }
  return true;
}

export function isComposeDraftActiveNonEmpty(
  draft: Pick<ComposeDraft, "title" | "prompt"> | null | undefined,
): boolean {
  if (!draft) return false;
  return Boolean((draft.title && draft.title.length > 0) || (draft.prompt && draft.prompt.length > 0));
}

export function isComposeDraftNonEmpty(draft: ComposeDraft | null | undefined): boolean {
  if (!draft) return false;
  if (isComposeDraftActiveNonEmpty(draft)) return true;
  if (Array.isArray(draft.preservedDrafts) && draft.preservedDrafts.length > 0) return true;
  return false;
}

export function isQuestionDraftMapNonEmpty(
  inputDrafts: Record<string, Record<string, QuestionDraftState>> | undefined,
): boolean {
  if (!inputDrafts) return false;
  for (const reqMap of Object.values(inputDrafts)) {
    if (!reqMap) continue;
    for (const q of Object.values(reqMap)) {
      if (!q) continue;
      if (q.selected && q.selected.length > 0) return true;
      if (Array.isArray(q.selectedMany) && q.selectedMany.length > 0) return true;
      if (q.freeform && q.freeform.length > 0) return true;
      if (q.text && q.text.length > 0) return true;
      if (typeof q.booleanValue === "boolean") return true;
    }
  }
  return false;
}

export function isPreservedEditsNonEmpty(
  preservedEdits: readonly PreservedQueueEdit[] | undefined,
): boolean {
  if (!Array.isArray(preservedEdits) || preservedEdits.length === 0) return false;
  return preservedEdits.some((e) => Boolean(e?.text && e.text.length > 0));
}

export function isChatDraftNonEmpty(draft: ChatDraft | null | undefined): boolean {
  if (!draft) return false;
  if (draft.prompt && draft.prompt.length > 0) return true;
  if (isQuestionDraftMapNonEmpty(draft.inputDrafts)) return true;
  if (isPreservedEditsNonEmpty(draft.preservedEdits)) return true;
  if (Array.isArray(draft.conflictSnapshots) && draft.conflictSnapshots.length > 0) return true;
  return false;
}

export function isChatDraftActionableNonEmpty(
  draft: ChatDraft | null | undefined,
): boolean {
  if (!draft) return false;
  return Boolean(draft.prompt?.length) || isPreservedEditsNonEmpty(draft.preservedEdits);
}

export function getMemoryChatDraft(sessionUri: string): ChatDraft | null {
  return memoryChatDrafts.get(sessionUri) ?? null;
}

export function hasMemoryChatDraft(sessionUri: string): boolean {
  return isChatDraftActionableNonEmpty(memoryChatDrafts.get(sessionUri));
}

export function setMemoryChatDraft(sessionUri: string, draft: ChatDraft | null): void {
  if (!draft || !isChatDraftNonEmpty(draft)) {
    memoryChatDrafts.delete(sessionUri);
  } else {
    if (typeof draft.revision === "number") {
      const curRev = draftRevisionBySession.get(sessionUri) ?? 0;
      if (draft.revision > curRev) {
        setBoundedMapEntry(
          draftRevisionBySession,
          sessionUri,
          draft.revision,
          MAX_SESSION_STORE_ENTRIES,
          isSessionEntryEvictable,
          evictCoordinatedSessionUri,
        );
      }
    }
    const ts = Date.parse(draft.updatedAt || "");
    if (Number.isFinite(ts) && ts > lastMonotonicDraftMs) {
      lastMonotonicDraftMs = ts;
    }
    setBoundedMapEntry(
      memoryChatDrafts,
      sessionUri,
      draft,
      MAX_SESSION_STORE_ENTRIES,
      isSessionEntryEvictable,
      evictCoordinatedSessionUri,
    );
  }
}

export function clearMemoryChatDraft(sessionUri: string): void {
  memoryChatDrafts.delete(sessionUri);
}

export function clearAllMemoryChatDrafts(): void {
  for (const entry of debouncedChatSavesBySession.values()) {
    clearTimeout(entry.timer);
  }
  debouncedChatSavesBySession.clear();
  chatStoreEpoch += 1;
  memoryChatDrafts.clear();
  draftRevisionBySession.clear();
  serverAckVersionBySession.clear();
  memoryDraftWarningsBySession.clear();
  serializedWritesBySession.clear();
  retainedChatDiscardIdsBySession.clear();
  chatPromptDraftEpochBySession.clear();
  chatPreservedEditEpochsBySession.clear();
  chatDraftClearSeqBySession.clear();
  chatInputDraftClearSeqBySession.clear();
  acceptedSendClearFencesBySession.clear();
  trackedSubmissionsBySession.clear();
  lastMonotonicDraftMs = 0;
}
