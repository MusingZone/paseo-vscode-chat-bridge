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

export interface ServerAckVersion {
  revision: number | null;
  updatedAt: string | null;
}

export interface ChatDraftSaveWarning {
  kind: "error" | "stale" | "conflict";
  message: string;
  serverDraft?: ChatDraft | null;
  serverRevision?: number | null;
  serverUpdatedAt?: string | null;
}

export interface ComposeDraftSaveWarning {
  kind: "error" | "stale" | "conflict";
  message: string;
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

const memoryChatDrafts = new Map<string, ChatDraft>();
const draftRevisionBySession = new Map<string, number>();
const serverAckVersionBySession = new Map<string, ServerAckVersion>();
const memoryDraftWarningsBySession = new Map<string, ChatDraftSaveWarning>();
const warningListenersBySession = new Map<string, Set<(w: ChatDraftSaveWarning | null) => void>>();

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

// Global compose-draft ACK, warning & serialized write queue
let composeServerAck: ServerAckVersion | null = null;
let composeLocalSeq = 0;
let memoryComposeSaveWarning: ComposeDraftSaveWarning | null = null;
const composeWarningListeners = new Set<(w: ComposeDraftSaveWarning | null) => void>();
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
  draftRevisionBySession.set(sessionUri, nextRev);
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
  serverAckVersionBySession.set(sessionUri, incoming);
  if (incoming.revision !== null) {
    const curRev = draftRevisionBySession.get(sessionUri) ?? 0;
    if (incoming.revision > curRev) {
      draftRevisionBySession.set(sessionUri, incoming.revision);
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
  const st = serializedWritesBySession.get(sessionUri);
  return Boolean(st && (st.inFlight || st.pending));
}

export function hasPendingOrInFlightComposeDraftSave(): boolean {
  return Boolean(composeWriteState.inFlight || composeWriteState.pending);
}

export function getMemoryDraftSaveWarning(sessionUri: string): ChatDraftSaveWarning | null {
  return memoryDraftWarningsBySession.get(sessionUri) ?? null;
}

export function setMemoryDraftSaveWarning(sessionUri: string, warning: ChatDraftSaveWarning | null): void {
  if (warning) {
    memoryDraftWarningsBySession.set(sessionUri, warning);
  } else {
    memoryDraftWarningsBySession.delete(sessionUri);
  }
  const listeners = warningListenersBySession.get(sessionUri);
  if (listeners) {
    for (const fn of listeners) fn(warning);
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

/**
 * Serialized, coalescing per-session chat draft writer.
 * Ensures at most ONE save RPC is in flight per session (preventing self-conflicts),
 * advances server ACK ONLY on `{ saved: true }`, and persists failure/conflict warnings
 * in module memory so they survive component unmount and remain visible upon reopen.
 */
export function enqueueSerializedChatDraftSave(params: {
  sessionUri: string;
  draft: ChatDraft | null;
  explicitExpected?: { revision?: number | null; updatedAt?: string | null };
  discardRecoverySnapshotIds?: string[];
  saveRpc: SerializedChatWriteState["pending"] extends { saveRpc: infer F } | null ? F : never;
  onSettled?: (res: DraftSaveRpcOutcome<ChatDraft>) => void;
}): void {
  const { sessionUri, draft, explicitExpected, discardRecoverySnapshotIds, saveRpc, onSettled } = params;
  let state = serializedWritesBySession.get(sessionUri);
  if (!state) {
    state = { inFlight: false, pending: null };
    serializedWritesBySession.set(sessionUri, state);
  }
  const prevCallbacks = state.pending?.onSettledCallbacks ?? [];
  const nextCallbacks = onSettled ? [...prevCallbacks, onSettled] : prevCallbacks;
  const mergedDiscard = new Set<string>([
    ...(state.pending?.discardRecoverySnapshotIds ?? []),
    ...(discardRecoverySnapshotIds ?? []),
  ]);
  state.pending = {
    draft,
    explicitExpected,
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

    const handleFailure = (err: unknown) => {
      curState.inFlight = false;
      const droppedCallbacks = curState.pending?.onSettledCallbacks ?? [];
      curState.pending = null;
      const errMsg = err instanceof Error ? err.message : String(err);
      setMemoryDraftSaveWarning(sessionUri, {
        kind: "error",
        message: `草稿保存到磁盘失败（${errMsg}），当前内容仅暂存在内存中，请点击重试保存。`,
      });
      notifyCallbacks([...job.onSettledCallbacks, ...droppedCallbacks], {
        saved: false,
        reason: "storage_error",
        error: errMsg,
      });
    };

    const handleSuccess = (res: DraftSaveRpcOutcome<ChatDraft>) => {
      curState.inFlight = false;
      if (res?.saved) {
        const ackedRev = typeof res.currentRevision === "number" ? res.currentRevision : null;
        const ackedTs = res.currentUpdatedAt ?? meta.updatedAt;
        const advanced =
          ackedRev !== null
            ? recordServerAckDraftVersion(sessionUri, { revision: ackedRev, updatedAt: ackedTs })
            : recordServerAckDraftVersion(sessionUri, { revision: ack?.revision ?? null, updatedAt: ackedTs });
        // Clear warning ONLY if no newer conflict/error superseded it and the ACK wasn't stale
        const currentWarn = memoryDraftWarningsBySession.get(sessionUri);
        if (
          !currentWarn ||
          advanced ||
          (currentWarn.serverRevision !== undefined &&
            ackedRev !== null &&
            ackedRev > (currentWarn.serverRevision ?? -1))
        ) {
          setMemoryDraftSaveWarning(sessionUri, null);
        }
        notifyCallbacks(job.onSettledCallbacks, res);
        if (curState.pending) {
          drain();
        }
        return;
      }

      // Server rejected (conflict / stale / storage_error): stop auto-draining pending writes,
      // keep unsent text in memory, and persist a visible warning (survives unmount/reopen).
      const droppedCallbacks = curState.pending?.onSettledCallbacks ?? [];
      curState.pending = null;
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

function preservedEditEqual(a: PreservedQueueEdit, b: PreservedQueueEdit): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.text === b.text &&
    (a.model ?? null) === (b.model ?? null) &&
    (a.thinking ?? null) === (b.thinking ?? null) &&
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
    (a.mode ?? undefined) === (b.mode ?? undefined) &&
    pendingOriginEqual(a.sourcePending, b.sourcePending) &&
    preservedEditsListEqual(a.preservedEdits, b.preservedEdits) &&
    inputDraftMapsEqual(a.inputDrafts, b.inputDrafts)
  );
}

function composeSnapshotPayloadEqual(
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
  for (const fn of composeWarningListeners) fn(warning);
}

export function subscribeMemoryComposeSaveWarning(
  listener: (warning: ComposeDraftSaveWarning | null) => void,
): () => void {
  composeWarningListeners.add(listener);
  return () => {
    composeWarningListeners.delete(listener);
  };
}

export function enqueueSerializedComposeDraftSave(params: {
  draft: ComposeDraft | null;
  explicitExpected?: { revision?: number | null; updatedAt?: string | null };
  discardRecoverySnapshotIds?: string[];
  saveRpc: NonNullable<typeof composeWriteState.pending>["saveRpc"];
}): void {
  const mergedDiscard = new Set<string>([
    ...(composeWriteState.pending?.discardRecoverySnapshotIds ?? []),
    ...(params.discardRecoverySnapshotIds ?? []),
  ]);
  composeWriteState.pending = {
    draft: params.draft,
    explicitExpected: params.explicitExpected,
    ...(mergedDiscard.size > 0 ? { discardRecoverySnapshotIds: [...mergedDiscard] } : {}),
    saveRpc: params.saveRpc,
  };
  if (composeWriteState.inFlight) return;

  const drain = () => {
    if (composeWriteState.inFlight || !composeWriteState.pending) return;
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

    const handleFailure = (err: unknown) => {
      composeWriteState.inFlight = false;
      composeWriteState.pending = null;
      const errMsg = err instanceof Error ? err.message : String(err);
      setMemoryComposeSaveWarning({
        kind: "error",
        message: `新建草稿保存到磁盘失败（${errMsg}），内容仍保留在内存中，请点击重试保存。`,
      });
    };

    const handleSuccess = (res: DraftSaveRpcOutcome<ComposeDraft>) => {
      composeWriteState.inFlight = false;
      if (res?.saved) {
        const ackedRev = typeof res.currentRevision === "number" ? res.currentRevision : null;
        const ackedTs = res.currentUpdatedAt ?? updatedAt;
        const advanced = recordComposeServerAckVersion({
          revision: ackedRev !== null ? ackedRev : composeServerAck?.revision ?? null,
          updatedAt: ackedTs,
        });
        if (
          !memoryComposeSaveWarning ||
          advanced ||
          (memoryComposeSaveWarning.serverRevision !== undefined &&
            ackedRev !== null &&
            ackedRev > (memoryComposeSaveWarning.serverRevision ?? -1))
        ) {
          setMemoryComposeSaveWarning(null);
        }
        if (composeWriteState.pending) {
          drain();
        }
        return;
      }
      composeWriteState.pending = null;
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

export function clearComposeDraftStore(): void {
  composeServerAck = null;
  composeLocalSeq = 0;
  memoryComposeSaveWarning = null;
  composeWriteState.inFlight = false;
  composeWriteState.pending = null;
  for (const fn of composeWarningListeners) fn(null);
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

export function getMemoryChatDraft(sessionUri: string): ChatDraft | null {
  return memoryChatDrafts.get(sessionUri) ?? null;
}

export function hasMemoryChatDraft(sessionUri: string): boolean {
  return isChatDraftNonEmpty(memoryChatDrafts.get(sessionUri));
}

export function setMemoryChatDraft(sessionUri: string, draft: ChatDraft | null): void {
  if (!draft || !isChatDraftNonEmpty(draft)) {
    memoryChatDrafts.delete(sessionUri);
  } else {
    if (typeof draft.revision === "number") {
      const curRev = draftRevisionBySession.get(sessionUri) ?? 0;
      if (draft.revision > curRev) {
        draftRevisionBySession.set(sessionUri, draft.revision);
      }
    }
    const ts = Date.parse(draft.updatedAt || "");
    if (Number.isFinite(ts) && ts > lastMonotonicDraftMs) {
      lastMonotonicDraftMs = ts;
    }
    memoryChatDrafts.set(sessionUri, draft);
  }
}

export function clearMemoryChatDraft(sessionUri: string): void {
  memoryChatDrafts.delete(sessionUri);
}

export function clearAllMemoryChatDrafts(): void {
  memoryChatDrafts.clear();
  draftRevisionBySession.clear();
  serverAckVersionBySession.clear();
  memoryDraftWarningsBySession.clear();
  serializedWritesBySession.clear();
  lastMonotonicDraftMs = 0;
}
