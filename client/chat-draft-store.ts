import type {
  ChatDraft,
  ComposeDraft,
  DraftSaveReason,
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
  return params.isMemoryEmpty || params.isContentEquivalent;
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
  return nextDraftEditEpoch;
}

export function getChatPreservedEditEpoch(sessionUri: string, editId: string): number {
  return chatPreservedEditEpochsBySession.get(sessionUri)?.get(editId) ?? 0;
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
  saveRpc: SerializedChatWriteState["pending"] extends { saveRpc: infer F } | null ? F : never;
  onSettled?: (res: DraftSaveRpcOutcome<ChatDraft>) => void;
}): void {
  const { sessionUri, draft, explicitExpected, discardRecoverySnapshotIds, skipSessionClearSeq, saveRpc, onSettled } = params;
  cancelDebouncedChatDraftSave(sessionUri);
  if ((!draft || !isChatDraftNonEmpty(draft)) && !skipSessionClearSeq) {
    recordChatDraftClearSeq(sessionUri);
  }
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
  state.pending = {
    draft,
    explicitExpected: mergedExplicitExpected,
    ...(mergedDiscard.size > 0 ? { discardRecoverySnapshotIds: [...mergedDiscard] } : {}),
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
      const reason = res?.reason;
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
  lastMonotonicDraftMs = 0;
}
