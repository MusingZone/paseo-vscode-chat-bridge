/**
 * Runtime environment helpers: CLI binary discovery (`code`, `paseo`, `python`),
 * machine-local state/config under %LOCALAPPDATA%\vscode-chat-bridge,
 * silent UTF-8 subprocess invocation, and phone push helper.
 */

import { execFile, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BridgeError, NO_RUNNING_HOST_MESSAGE, pathBasenameCrossPlatform } from './protocol.mjs';

const execFileAsync = promisify(execFile);

// ─── Machine-local state & config (outside cloud-synced workspace folders) ──

export function getStateDir() {
  if (process.env.VSC_BRIDGE_STATE_DIR) {
    return process.env.VSC_BRIDGE_STATE_DIR;
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local');
    return path.win32.join(base, 'vscode-chat-bridge');
  }
  const home = process.env.HOME || os.homedir();
  const base = process.env.XDG_STATE_HOME || path.posix.join(home, '.local', 'state');
  return path.posix.join(base, 'vscode-chat-bridge');
}

export function getConfigPath() {
  return path.join(getStateDir(), 'config.json');
}

export function getLastLsPath() {
  return path.join(getStateDir(), 'last-ls.json');
}

export function getDraftPath() {
  return path.join(getStateDir(), 'draft.json');
}

export function getChatDraftsPath() {
  return path.join(getStateDir(), 'chat-drafts.json');
}

export function getUiStatePath() {
  return path.join(getStateDir(), 'ui-state.json');
}

export function getSentTurnSelectionsPath() {
  return path.join(getStateDir(), 'sent-turn-selections.json');
}

export function getNotificationWatchPath() {
  return path.join(getStateDir(), 'notification-watch-state.json');
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const TRANSIENT_FS_LOCK_CODES = new Set([
  'EBUSY',
  'EPERM',
  'EACCES',
  'EAGAIN',
  'EMFILE',
  'ENFILE',
  'ESHARE',
]);

const DEFAULT_DRAFT_STORAGE_FS_OPS = {
  readFileSync: (...args) => fs.readFileSync(...args),
  writeFileSync: (...args) => fs.writeFileSync(...args),
  renameSync: (...args) => fs.renameSync(...args),
  rmSync: (...args) => fs.rmSync(...args),
  mkdirSync: (...args) => fs.mkdirSync(...args),
  statSync: (...args) => fs.statSync(...args),
};

let draftStorageFsOps = { ...DEFAULT_DRAFT_STORAGE_FS_OPS };

/**
 * Test-only hook to inject deterministic filesystem faults (e.g. transient EBUSY locks)
 * without touching real user state directories. Always restore in `finally`.
 */
export function setDraftStorageFsForTests(overrides) {
  const prev = draftStorageFsOps;
  draftStorageFsOps = overrides ? { ...DEFAULT_DRAFT_STORAGE_FS_OPS, ...overrides } : { ...DEFAULT_DRAFT_STORAGE_FS_OPS };
  return () => {
    draftStorageFsOps = prev;
  };
}

const SLEEP_SYNC_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncMs(delayMs) {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return;
  if (SLEEP_SYNC_BUF && typeof Atomics?.wait === 'function') {
    try {
      Atomics.wait(SLEEP_SYNC_BUF, 0, 0, Math.round(delayMs));
      return;
    } catch {
      // Fallback if Atomics.wait is disallowed on the current thread
    }
  }
  const end = Date.now() + delayMs;
  while (Date.now() < end) {
    // bounded fallback wait
  }
}

function isTransientFsLockError(err) {
  return Boolean(err && typeof err === 'object' && typeof err.code === 'string' && TRANSIENT_FS_LOCK_CODES.has(err.code));
}

function withTransientFsRetry(op, { maxAttempts = 4, baseDelayMs = 12 } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return op();
    } catch (err) {
      attempt += 1;
      if (attempt >= maxAttempts || !isTransientFsLockError(err)) {
        throw err;
      }
      sleepSyncMs(baseDelayMs * Math.pow(2, attempt - 1));
    }
  }
}

function stripUtf8Bom(raw) {
  return typeof raw === 'string' && raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function readJsonObjectStrict(filePath, label) {
  let raw;
  try {
    raw = withTransientFsRetry(() => draftStorageFsOps.readFileSync(filePath, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, data: null };
    }
    throw new BridgeError(
      `Failed to read ${label} (${err?.code || err?.message || 'I/O error'}). Existing file was not modified.`,
      { code: 'DRAFT_STORAGE_ERROR' },
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(stripUtf8Bom(raw));
  } catch {
    throw new BridgeError(
      `${label} is corrupted (invalid JSON). Refusing to overwrite existing draft data.`,
      { code: 'DRAFT_STORAGE_ERROR' },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new BridgeError(
      `${label} has invalid structure (expected JSON object). Refusing to overwrite existing draft data.`,
      { code: 'DRAFT_STORAGE_ERROR' },
    );
  }
  return { exists: true, data: parsed };
}

function writeJsonAtomic(filePath, data, errorCode = 'DRAFT_STORAGE_ERROR', label = 'draft storage') {
  draftStorageFsOps.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    draftStorageFsOps.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    withTransientFsRetry(() => draftStorageFsOps.renameSync(tmp, filePath));
  } catch (err) {
    try {
      draftStorageFsOps.rmSync(tmp, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw new BridgeError(
      `Failed to persist ${label} (${err?.code || err?.message || 'write error'}).`,
      { code: errorCode },
    );
  }
}

const MAX_NOTIFICATION_WATCH_STATES = 200;
const NOTIFICATION_WATCH_TTL_MS = 7 * 24 * 60 * 60_000;

function normalizeNotificationWatchRecord(raw) {
  if (
    !isPlainObject(raw) ||
    (raw.phase !== 'running' && raw.phase !== 'completion_pending') ||
    typeof raw.observedAt !== 'string' ||
    !raw.observedAt.trim()
  ) {
    return null;
  }
  const observedMs = Date.parse(raw.observedAt);
  if (!Number.isFinite(observedMs) || observedMs < Date.now() - NOTIFICATION_WATCH_TTL_MS) return null;
  const modifiedAt =
    typeof raw.lastKnownModifiedAt === 'string' && raw.lastKnownModifiedAt.trim()
      ? raw.lastKnownModifiedAt.trim().slice(0, 64)
      : null;
  const lastAttemptAt =
    typeof raw.lastAttemptAt === 'string' && raw.lastAttemptAt.trim()
      ? raw.lastAttemptAt.trim().slice(0, 64)
      : null;
  const attempts = Number.isInteger(raw.attempts) && raw.attempts >= 0
    ? Math.min(raw.attempts, 20)
    : 0;
  return {
    phase: raw.phase,
    observedAt: raw.observedAt.trim().slice(0, 64),
    lastKnownModifiedAt: modifiedAt,
    attempts,
    lastAttemptAt,
  };
}

export function readNotificationWatchStates() {
  const filePath = getNotificationWatchPath();
  const { exists, data } = readJsonObjectStrict(filePath, 'notification-watch-state.json');
  if (!exists) return {};
  if (!isPlainObject(data.sessions)) {
    throw new BridgeError(
      'notification-watch-state.json has invalid structure. Existing file was not modified.',
      { code: 'NOTIFICATION_WATCH_STORAGE_ERROR' },
    );
  }
  const entries = [];
  for (const [sessionUri, raw] of Object.entries(data.sessions)) {
    if (
      !sessionUri ||
      sessionUri.length > 512 ||
      FORBIDDEN_OBJECT_KEYS.has(sessionUri)
    ) {
      continue;
    }
    const record = normalizeNotificationWatchRecord(raw);
    if (record) entries.push([sessionUri, record]);
  }
  entries.sort((a, b) => Date.parse(a[1].observedAt) - Date.parse(b[1].observedAt));
  return Object.fromEntries(entries.slice(-MAX_NOTIFICATION_WATCH_STATES));
}

export function writeNotificationWatchStates(states) {
  const entries = [];
  if (isPlainObject(states)) {
    for (const [sessionUri, raw] of Object.entries(states)) {
      if (
        !sessionUri ||
        sessionUri.length > 512 ||
        FORBIDDEN_OBJECT_KEYS.has(sessionUri)
      ) {
        continue;
      }
      const record = normalizeNotificationWatchRecord(raw);
      if (record) entries.push([sessionUri, record]);
    }
  }
  entries.sort((a, b) => Date.parse(a[1].observedAt) - Date.parse(b[1].observedAt));
  writeJsonAtomic(
    getNotificationWatchPath(),
    { version: 1, sessions: Object.fromEntries(entries.slice(-MAX_NOTIFICATION_WATCH_STATES)) },
    'NOTIFICATION_WATCH_STORAGE_ERROR',
    'notification watch state',
  );
}

export function rememberNotificationWatchRunning(sessionUri, nowIso = new Date().toISOString()) {
  const normalizedUri = typeof sessionUri === 'string' ? sessionUri.trim() : '';
  if (
    !normalizedUri ||
    normalizedUri.length > 512 ||
    FORBIDDEN_OBJECT_KEYS.has(normalizedUri) ||
    (isHermeticTestRuntime() && !process.env.VSC_BRIDGE_STATE_DIR?.trim())
  ) {
    return null;
  }
  const states = readNotificationWatchStates();
  const record = {
    phase: 'running',
    observedAt: states[normalizedUri]?.phase === 'running'
      ? states[normalizedUri].observedAt
      : nowIso,
    lastKnownModifiedAt: states[normalizedUri]?.lastKnownModifiedAt || null,
    attempts: states[normalizedUri]?.phase === 'running' ? states[normalizedUri].attempts : 0,
    lastAttemptAt: states[normalizedUri]?.phase === 'running' ? states[normalizedUri].lastAttemptAt : null,
  };
  writeNotificationWatchStates({ ...states, [normalizedUri]: record });
  return record;
}

const SENT_TURN_SELECTION_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_SENT_TURN_SELECTIONS = 500;
let sentTurnSelectionCache = null;
let sentTurnSelectionCachePath = '';
let sentTurnSelectionPersistBlocked = false;

function persistSentTurnSelectionsEnabled() {
  return process.env.NODE_ENV !== 'test' || Boolean(process.env.VSC_BRIDGE_STATE_DIR);
}

function normalizeSentTurnSelection(raw) {
  if (!isPlainObject(raw)) return null;
  const sessionUri = typeof raw.sessionUri === 'string' ? raw.sessionUri.trim() : '';
  const chatUri = typeof raw.chatUri === 'string' ? raw.chatUri.trim() : '';
  const turnId = typeof raw.turnId === 'string' ? raw.turnId.trim() : '';
  const pendingId = typeof raw.pendingId === 'string' ? raw.pendingId.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  const thinking = typeof raw.thinking === 'string' && raw.thinking.trim()
    ? raw.thinking.trim().toLowerCase()
    : null;
  const recordedAt = typeof raw.recordedAt === 'string' ? raw.recordedAt.trim() : '';
  const promptHash =
    typeof raw.promptHash === 'string' && /^[a-f0-9]{64}$/i.test(raw.promptHash.trim())
      ? raw.promptHash.trim().toLowerCase()
      : null;
  const boundToHostTurn = raw.boundToHostTurn === true;
  if (
    !sessionUri ||
    sessionUri.length > 512 ||
    (!turnId && !pendingId) ||
    turnId.length > 160 ||
    pendingId.length > 160 ||
    chatUri.length > 512 ||
    model.length > 256 ||
    (thinking && thinking.length > 64) ||
    !recordedAt
  ) {
    return null;
  }
  return {
    sessionUri,
    ...(chatUri ? { chatUri } : {}),
    ...(turnId ? { turnId } : {}),
    ...(pendingId ? { pendingId } : {}),
    ...(model ? { model } : {}),
    thinking,
    thinkingExplicit: raw.thinkingExplicit === true,
    ...(boundToHostTurn ? { boundToHostTurn: true } : {}),
    ...(promptHash ? { promptHash } : {}),
    recordedAt,
  };
}

function loadSentTurnSelections() {
  const filePath = getSentTurnSelectionsPath();
  if (sentTurnSelectionCache && sentTurnSelectionCachePath === filePath) {
    return sentTurnSelectionCache;
  }
  if (!persistSentTurnSelectionsEnabled()) {
    sentTurnSelectionCachePath = filePath;
    sentTurnSelectionCache = new Map();
    sentTurnSelectionPersistBlocked = false;
    return sentTurnSelectionCache;
  }
  sentTurnSelectionPersistBlocked = false;
  let rows = [];
  try {
    const { exists, data } = readJsonObjectStrict(filePath, 'sent-turn-selections.json');
    if (exists && Array.isArray(data?.entries)) rows = data.entries;
  } catch (err) {
    sentTurnSelectionPersistBlocked = true;
    console.error(`[vscode-chat-bridge] Failed to read sent turn selections: ${err?.message || String(err)}`);
  }
  const cutoff = Date.now() - SENT_TURN_SELECTION_TTL_MS;
  const map = new Map();
  for (const raw of rows) {
    const normalized = normalizeSentTurnSelection(raw);
    if (!normalized) continue;
    const recordedMs = Date.parse(normalized.recordedAt);
    if (!Number.isFinite(recordedMs) || recordedMs < cutoff) continue;
    const key = normalized.turnId
      ? `turn\0${normalized.sessionUri}\0${normalized.turnId}`
      : `pending\0${normalized.sessionUri}\0${normalized.chatUri || ''}\0${normalized.pendingId}`;
    map.delete(key);
    map.set(key, normalized);
  }
  sentTurnSelectionCachePath = filePath;
  sentTurnSelectionCache = map;
  return map;
}

function persistSentTurnSelections(cache) {
  if (!persistSentTurnSelectionsEnabled()) return;
  if (sentTurnSelectionPersistBlocked) return;
  const entries = [...cache.values()].sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));
  try {
    writeJsonAtomic(
      getSentTurnSelectionsPath(),
      { version: 1, entries },
      'SENT_TURN_SELECTION_STORAGE_ERROR',
      'sent turn selection state',
    );
  } catch (err) {
    console.error(`[vscode-chat-bridge] Failed to persist sent turn selection: ${err?.message || String(err)}`);
  }
}

function pruneSentTurnSelections(cache) {
  const cutoff = Date.now() - SENT_TURN_SELECTION_TTL_MS;
  for (const [key, entry] of cache) {
    if (Date.parse(entry.recordedAt) < cutoff) cache.delete(key);
  }
  while (cache.size > MAX_SENT_TURN_SELECTIONS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function bindSentTurnSelectionToHostTurn(cache, record, hostTurnId) {
  const normalizedHostTurnId = typeof hostTurnId === 'string' ? hostTurnId.trim() : '';
  if (!record || !normalizedHostTurnId || record.turnId === normalizedHostTurnId) {
    return record;
  }
  const oldKey = record.turnId
    ? `turn\0${record.sessionUri}\0${record.turnId}`
    : `pending\0${record.sessionUri}\0${record.chatUri || ''}\0${record.pendingId || ''}`;
  const hostKey = `turn\0${record.sessionUri}\0${normalizedHostTurnId}`;
  const bound = {
    ...record,
    turnId: normalizedHostTurnId,
    boundToHostTurn: true,
  };
  delete bound.pendingId;
  cache.delete(oldKey);
  cache.delete(hostKey);
  cache.set(hostKey, bound);
  pruneSentTurnSelections(cache);
  persistSentTurnSelections(cache);
  return bound;
}

function publicSentTurnSelection(record) {
  if (!record) return null;
  const result = { ...record };
  delete result.boundToHostTurn;
  return result;
}

export function rememberSentTurnSelection(record) {
  const promptHash = typeof record?.promptHash === 'string' && record.promptHash.trim()
    ? record.promptHash.trim()
    : typeof record?.promptText === 'string' && record.promptText.length > 0
      ? crypto.createHash('sha256').update(record.promptText.replace(/\r\n/g, '\n'), 'utf8').digest('hex')
      : null;
  const normalized = normalizeSentTurnSelection({
    ...record,
    ...(promptHash ? { promptHash } : {}),
    recordedAt: new Date().toISOString(),
  });
  if (!normalized) return null;
  const cache = loadSentTurnSelections();
  const key = normalized.turnId
    ? `turn\0${normalized.sessionUri}\0${normalized.turnId}`
    : `pending\0${normalized.sessionUri}\0${normalized.chatUri || ''}\0${normalized.pendingId}`;
  cache.delete(key);
  cache.set(key, normalized);
  pruneSentTurnSelections(cache);
  persistSentTurnSelections(cache);
  return { ...normalized };
}

export function forgetSentTurnSelection(record) {
  if (!record?.sessionUri || (!record.turnId && !record.pendingId)) return false;
  const cache = loadSentTurnSelections();
  const key = record.turnId
    ? `turn\0${record.sessionUri}\0${record.turnId}`
    : `pending\0${record.sessionUri}\0${record.chatUri || ''}\0${record.pendingId}`;
  const found = cache.get(key);
  if (!found || found.recordedAt !== record.recordedAt ||
      (record.chatUri && found.chatUri && record.chatUri !== found.chatUri)) return false;
  cache.delete(key);
  persistSentTurnSelections(cache);
  return true;
}

export function resolveSentTurnSelection(input) {
  if (!input || typeof input !== 'object') return null;
  const cache = loadSentTurnSelections();
  const sessionUri = typeof input.sessionUri === 'string' ? input.sessionUri.trim() : '';
  const chatUri = typeof input.chatUri === 'string' ? input.chatUri.trim() : '';
  const turnId = typeof input.turnId === 'string' ? input.turnId.trim() : '';
  const pendingId = typeof input.pendingId === 'string' ? input.pendingId.trim() : '';
  const key = turnId
    ? `turn\0${sessionUri}\0${turnId}`
    : `pending\0${sessionUri}\0${chatUri}\0${pendingId}`;
  const found = cache.get(key);
  if (found) {
    if (chatUri && found.chatUri && chatUri !== found.chatUri) return null;
    if (turnId && !found.boundToHostTurn) {
      found.boundToHostTurn = true;
      persistSentTurnSelections(cache);
    }
    return publicSentTurnSelection(found);
  }
  if (!sessionUri || !turnId || pendingId) return null;

  const startedMs =
    typeof input.turnStartedAt === 'string' && input.turnStartedAt.trim()
      ? Date.parse(input.turnStartedAt)
      : Number.NaN;
  const referenceMs = Number.isFinite(startedMs) ? startedMs : Date.now();
  const promptText = typeof input.userText === 'string' ? input.userText.replace(/\r\n/g, '\n') : '';
  const promptHash = promptText
    ? crypto.createHash('sha256').update(promptText, 'utf8').digest('hex')
    : null;
  const candidates = [...cache.values()].filter((entry) =>
    Boolean(entry.turnId) &&
    entry.boundToHostTurn !== true &&
    entry.sessionUri === sessionUri &&
    (!chatUri || !entry.chatUri || entry.chatUri === chatUri) &&
    Number.isFinite(Date.parse(entry.recordedAt)) &&
    Math.abs(referenceMs - Date.parse(entry.recordedAt)) <= 120_000
  );
  if (candidates.length === 0) return null;

  if (promptHash) {
    const hashMatches = candidates.filter((entry) => entry.promptHash === promptHash);
    if (hashMatches.length === 1) {
      return publicSentTurnSelection(
        bindSentTurnSelectionToHostTurn(cache, hashMatches[0], turnId),
      );
    }
    if (hashMatches.length > 1) return null;
  }
  const timeMatches = candidates.filter((entry) => !promptHash || !entry.promptHash);
  return timeMatches.length === 1
    ? publicSentTurnSelection(
        bindSentTurnSelectionToHostTurn(cache, timeMatches[0], turnId),
      )
    : null;
}

export function reconcileSentTurnSelectionsForSnapshot({ sessionUri, chatUri, chatState, maxTurns }) {
  if (!sessionUri || !chatState || !Array.isArray(chatState.turns)) return;
  const rawTurns = chatState.turns;
  const activeTurn = chatState.activeTurn || null;
  const offset = chatState.turnOffset ?? chatState.turnsOffset;
  const total = chatState.totalTurns ?? chatState.totalTurnCount ?? chatState.turnCount;
  if (typeof offset === 'number' && offset > 0) return;
  if (typeof total === 'number') {
    if (total > rawTurns.length + (activeTurn ? 1 : 0)) return;
  } else if (!Number.isInteger(maxTurns) || maxTurns <= 0 || rawTurns.length >= maxTurns) {
    return;
  }

  const turns = [...rawTurns, ...(activeTurn ? [activeTurn] : [])]
    .map((turn) => {
      const id = typeof turn?.id === 'string' ? turn.id.trim() : '';
      const text = typeof turn?.message?.text === 'string'
        ? turn.message.text.replace(/\r\n/g, '\n')
        : '';
      const startedMs = Date.parse(turn?.startedAt || '');
      return id && text && Number.isFinite(startedMs)
        ? { id, startedMs, promptHash: crypto.createHash('sha256').update(text, 'utf8').digest('hex') }
        : null;
    })
    .filter(Boolean);
  const snapshotIds = new Set(
    [...rawTurns, ...(activeTurn ? [activeTurn] : [])]
      .map((turn) => turn?.id)
      .filter((id) => typeof id === 'string' && id),
  );
  const cache = loadSentTurnSelections();
  const records = [...cache.values()].filter((entry) =>
    entry.sessionUri === sessionUri &&
    (!chatUri || !entry.chatUri || entry.chatUri === chatUri) &&
    Boolean(entry.turnId && entry.promptHash) &&
    Number.isFinite(Date.parse(entry.recordedAt))
  );
  const matches = (entry, turn) =>
    entry.promptHash === turn.promptHash &&
    Math.abs(Date.parse(entry.recordedAt) - turn.startedMs) <= 120_000;

  for (const entry of records) {
    if (!entry.boundToHostTurn || snapshotIds.has(entry.turnId)) continue;
    const candidates = turns.filter((turn) => matches(entry, turn));
    if (candidates.length !== 1) continue;
    const target = candidates[0];
    if (records.filter((record) => matches(record, target)).length !== 1) continue;
    if (cache.has(`turn\0${sessionUri}\0${target.id}`)) continue;
    bindSentTurnSelectionToHostTurn(cache, entry, target.id);
  }
}

export function promoteSentPendingSelection(input) {
  const pending = resolveSentTurnSelection({
    sessionUri: input?.sessionUri,
    chatUri: input?.chatUri,
    pendingId: input?.pendingId,
  });
  if (!pending || !input?.turnId) return null;
  const promoted = rememberSentTurnSelection({
    sessionUri: pending.sessionUri,
    chatUri: pending.chatUri,
    turnId: input.turnId,
    model: pending.model,
    thinking: pending.thinking,
    thinkingExplicit: pending.thinkingExplicit,
    promptHash: pending.promptHash,
  });
  const pendingKey = `pending\0${pending.sessionUri}\0${pending.chatUri || ''}\0${pending.pendingId}`;
  const cache = loadSentTurnSelections();
  cache.delete(pendingKey);
  persistSentTurnSelections(cache);
  return promoted;
}

export function clearSentTurnSelectionCacheForTests() {
  sentTurnSelectionCache = null;
  sentTurnSelectionCachePath = '';
  sentTurnSelectionPersistBlocked = false;
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function readAllChatDraftEntries() {
  const p = getChatDraftsPath();
  const { exists, data } = readJsonObjectStrict(p, 'chat-drafts.json');
  return exists && data ? data : {};
}

export function readAllChatDrafts() {
  const entries = readAllChatDraftEntries();
  const live = {};
  for (const [k, v] of Object.entries(entries)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    if (isPlainObject(v) && !v._tombstone) {
      live[k] = v;
    }
  }
  return live;
}

export function readChatDraftEntry(sessionUri) {
  if (!sessionUri || typeof sessionUri !== 'string' || FORBIDDEN_OBJECT_KEYS.has(sessionUri)) {
    return null;
  }
  const entries = readAllChatDraftEntries();
  if (!Object.hasOwn(entries, sessionUri)) return null;
  const entry = entries[sessionUri];
  return isPlainObject(entry) ? entry : null;
}

export function readChatDraft(sessionUri) {
  const entry = readChatDraftEntry(sessionUri);
  if (!entry || entry._tombstone) return null;
  return entry;
}

/**
 * Persist a chat draft or an ordered clear tombstone without silently evicting
 * other sessions' drafts or overwriting corrupted draft storage.
 */
export function writeChatDraft(sessionUri, draft, clearMeta = null) {
  if (!sessionUri || typeof sessionUri !== 'string' || FORBIDDEN_OBJECT_KEYS.has(sessionUri)) return;
  const p = getChatDraftsPath();
  // Always read strictly first so corrupted/unreadable files are NEVER silently clobbered.
  const all = readAllChatDraftEntries();
  if (!draft) {
    if (clearMeta && typeof clearMeta === 'object') {
      all[sessionUri] = {
        sessionUri,
        _tombstone: true,
        updatedAt: typeof clearMeta.updatedAt === 'string' ? clearMeta.updatedAt : new Date().toISOString(),
        ...(typeof clearMeta.revision === 'number' ? { revision: clearMeta.revision } : {}),
        ...(typeof clearMeta.clientId === 'string' && clearMeta.clientId ? { clientId: clearMeta.clientId } : {}),
      };
    } else {
      if (!Object.hasOwn(all, sessionUri)) return;
      delete all[sessionUri];
    }
  } else {
    const next = { ...draft, sessionUri };
    delete next._tombstone;
    all[sessionUri] = next;
  }
  if (Object.keys(all).length === 0) {
    try {
      fs.rmSync(p, { force: true });
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        throw new BridgeError(
          `Failed to clear draft storage (${err?.code || err?.message || 'remove error'}).`,
          { code: 'DRAFT_STORAGE_ERROR' },
        );
      }
    }
    return;
  }
  writeJsonAtomic(p, all);
}

export function readComposeDraftEntry() {
  const p = getDraftPath();
  const { exists, data } = readJsonObjectStrict(p, 'draft.json');
  return exists && data ? data : null;
}

export function readComposeDraft() {
  const entry = readComposeDraftEntry();
  if (!entry || entry._tombstone) return null;
  return entry;
}

export function writeComposeDraft(draft, clearMeta = null) {
  const p = getDraftPath();
  // Verify existing file is readable/valid before mutating so corruption is surfaced, not overwritten.
  readJsonObjectStrict(p, 'draft.json');
  if (!draft) {
    if (clearMeta && typeof clearMeta === 'object') {
      writeJsonAtomic(p, {
        _tombstone: true,
        updatedAt: typeof clearMeta.updatedAt === 'string' ? clearMeta.updatedAt : new Date().toISOString(),
        ...(typeof clearMeta.revision === 'number' ? { revision: clearMeta.revision } : {}),
        ...(typeof clearMeta.clientId === 'string' && clearMeta.clientId ? { clientId: clearMeta.clientId } : {}),
      });
      return;
    }
    try {
      fs.rmSync(p, { force: true });
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        throw new BridgeError(
          `Failed to clear compose draft (${err?.code || err?.message || 'remove error'}).`,
          { code: 'DRAFT_STORAGE_ERROR' },
        );
      }
    }
    return;
  }
  const next = { ...draft };
  delete next._tombstone;
  writeJsonAtomic(p, next);
}

export function readConfig() {
  const p = getConfigPath();
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

export function writeConfig(config) {
  const p = getConfigPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

const MAX_UI_STATE_READING_POSITIONS = 200;
const MAX_UI_STATE_THINKING_MODELS = 32;
const MAX_UI_STATE_ACKNOWLEDGED_FAILURES = 200;
const MAX_UI_STATE_READ_OVERRIDES = 400;
const MAX_UI_STATE_PIN_OVERRIDES = 400;
const MAX_UI_STATE_SESSION_ALIASES = 200;
const MAX_UI_STATE_INPUT_PUSH_DELIVERIES = 200;
const MAX_UI_STATE_PC_PINNED_FILES = 100;
const MAX_UI_STATE_PC_RECENT_FILES = 60;

let uiStateFileCache = null;

function cloneUiStateRecord(state) {
  return {
    version: 1,
    mobileDensity: state.mobileDensity || 'balanced',
    landscapeKeyboardMode: state.landscapeKeyboardMode || 'focus',
    lastComposerSelection: state.lastComposerSelection ? { ...state.lastComposerSelection } : null,
    thinkingByModel: { ...state.thinkingByModel },
    recentModels: [...state.recentModels],
    readingPositions: Object.fromEntries(
      Object.entries(state.readingPositions).map(([k, v]) => [k, { ...v }]),
    ),
    acknowledgedFailures: Object.fromEntries(
      Object.entries(state.acknowledgedFailures || {}).map(([k, v]) => [k, { ...v }]),
    ),
    readStateOverrides: Object.fromEntries(
      Object.entries(state.readStateOverrides || {}).map(([k, v]) => [k, { ...v }]),
    ),
    pinStateOverrides: Object.fromEntries(
      Object.entries(state.pinStateOverrides || {}).map(([k, v]) => [k, { ...v }]),
    ),
    sessionAliases: Object.fromEntries(
      Object.entries(state.sessionAliases || {}).map(([k, v]) => [k, { ...v }]),
    ),
    inputPushDeliveries: Object.fromEntries(
      Object.entries(state.inputPushDeliveries || {}).map(([k, v]) => [k, { ...v }]),
    ),
    pcPinnedFiles: (state.pcPinnedFiles || []).map((item) => ({ ...item })),
    pcRecentlyOpenedFiles: (state.pcRecentlyOpenedFiles || []).map((item) => ({ ...item })),
  };
}

function normalizeReadStateOverride(raw) {
  if (!isPlainObject(raw) || typeof raw.isRead !== 'boolean') return null;
  const hostModifiedAt =
    typeof raw.hostModifiedAt === 'string' && raw.hostModifiedAt.trim()
      ? raw.hostModifiedAt.trim().slice(0, 64)
      : null;
  const hostAcked = typeof raw.hostAcked === 'boolean' ? raw.hostAcked : undefined;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt.trim().slice(0, 64)
      : new Date().toISOString();
  return {
    isRead: raw.isRead,
    ...(hostModifiedAt !== null ? { hostModifiedAt } : {}),
    ...(hostAcked !== undefined ? { hostAcked } : {}),
    updatedAt,
  };
}

function normalizePinStateOverride(raw) {
  if (!isPlainObject(raw) || typeof raw.isPinned !== 'boolean') return null;
  const hostSynced = typeof raw.hostSynced === 'boolean' ? raw.hostSynced : undefined;
  const hostAcked = typeof raw.hostAcked === 'boolean' ? raw.hostAcked : undefined;
  const hostPinnedAtWrite =
    typeof raw.hostPinnedAtWrite === 'boolean' ? raw.hostPinnedAtWrite : undefined;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt.trim().slice(0, 64)
      : new Date().toISOString();
  return {
    isPinned: raw.isPinned,
    ...(hostSynced !== undefined ? { hostSynced } : {}),
    ...(hostAcked !== undefined ? { hostAcked } : {}),
    ...(hostPinnedAtWrite !== undefined ? { hostPinnedAtWrite } : {}),
    updatedAt,
  };
}

const inFlightReadMutationsBySession = new Map();
const latestReadMutationSeqBySession = new Map();

export function nextReadMutationSeq(sessionUri) {
  const key = typeof sessionUri === 'string' ? sessionUri.trim() : '';
  if (!key) return 0;
  const next = (latestReadMutationSeqBySession.get(key) || 0) + 1;
  if (latestReadMutationSeqBySession.size >= 512 && !latestReadMutationSeqBySession.has(key)) {
    const oldest = latestReadMutationSeqBySession.keys().next().value;
    if (oldest !== undefined) latestReadMutationSeqBySession.delete(oldest);
  }
  latestReadMutationSeqBySession.set(key, next);
  return next;
}

export function getLatestReadMutationSeq(sessionUri) {
  const key = typeof sessionUri === 'string' ? sessionUri.trim() : '';
  if (!key) return 0;
  return latestReadMutationSeqBySession.get(key) || 0;
}

export function beginInFlightReadMutation(sessionUri, targetIsRead, mutationId) {
  const key = typeof sessionUri === 'string' ? sessionUri.trim() : '';
  const id = typeof mutationId === 'string' && mutationId ? mutationId : `${Date.now()}-${Math.random()}`;
  if (!key) return () => {};
  let bucket = inFlightReadMutationsBySession.get(key);
  if (!bucket) {
    bucket = new Map();
    inFlightReadMutationsBySession.set(key, bucket);
  }
  bucket.set(id, { targetIsRead: Boolean(targetIsRead), seq: nextReadMutationSeq(key) });
  return () => {
    const cur = inFlightReadMutationsBySession.get(key);
    if (!cur) return;
    cur.delete(id);
    if (cur.size === 0) {
      inFlightReadMutationsBySession.delete(key);
    }
  };
}

export function getInFlightReadMutation(sessionUri) {
  const key = typeof sessionUri === 'string' ? sessionUri.trim() : '';
  if (!key) return null;
  const bucket = inFlightReadMutationsBySession.get(key);
  if (!bucket || bucket.size === 0) return null;
  let newest = null;
  for (const [mutationId, entry] of bucket.entries()) {
    if (!newest || entry.seq >= newest.seq) {
      newest = { mutationId, targetIsRead: entry.targetIsRead, seq: entry.seq };
    }
  }
  return newest;
}

export function clearInFlightReadMutationsForTests() {
  inFlightReadMutationsBySession.clear();
  latestReadMutationSeqBySession.clear();
}

/**
 * Reconciles persisted `readStateOverrides[sessionUri]` when an authoritative live
 * VS Code host change (`SessionIsReadChanged` or post-ack `listSessions` / `subscribe`
 * divergence) flips read state without advancing `modifiedAt`.
 *
 * Never touches an unacknowledged in-flight local intent, and keeps the latest
 * host-confirmed `isRead` on disk (`hostAcked: true`) so offline fallback stays accurate.
 */
export function reconcileHostReadStateOverride(sessionUri, hostIsRead, hostModifiedAt = null) {
  const key = typeof sessionUri === 'string' ? sessionUri.trim() : '';
  if (!key || FORBIDDEN_OBJECT_KEYS.has(key)) return false;
  if (getInFlightReadMutation(key)) return false;
  const targetRead = Boolean(hostIsRead);
  try {
    const readRes = readUiStateWithStatus();
    if (!readRes.ok) return false;
    const existing = readRes.state.readStateOverrides?.[key];
    const modMs =
      typeof hostModifiedAt === 'string' && hostModifiedAt.trim()
        ? Date.parse(hostModifiedAt)
        : NaN;
    const refHostMs = existing?.hostModifiedAt ? Date.parse(existing.hostModifiedAt) : NaN;
    const overrideUpdatedMs = existing?.updatedAt ? Date.parse(existing.updatedAt) : NaN;
    const revisionRefs = [refHostMs, overrideUpdatedMs].filter(Number.isFinite);
    const revisionAdvanced =
      Number.isFinite(modMs) &&
      revisionRefs.length > 0 &&
      modMs > Math.max(...revisionRefs) + 1000;
    if (
      existing?.isRead === false &&
      targetRead === true &&
      !revisionAdvanced
    ) {
      return false;
    }
    if (existing && existing.isRead === targetRead && existing.hostAcked === true) {
      return false;
    }
    const modAt =
      typeof hostModifiedAt === 'string' && hostModifiedAt.trim()
        ? hostModifiedAt.trim()
        : existing?.hostModifiedAt || null;
    updateUiState({
      readStateOverride: {
        sessionUri: key,
        record: {
          isRead: targetRead,
          ...(modAt ? { hostModifiedAt: modAt } : {}),
          hostAcked: true,
          updatedAt: new Date().toISOString(),
        },
      },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a session's effective pin state. A local override remains authoritative
 * while the VS Code command bridge is unavailable; once a command was accepted by
 * the host, it is labeled as VS Code-owned while the persisted workspace state
 * catches up.
 */
export function resolveStoredSessionPinState(
  sessionUri,
  hostPinnedSessions,
  uiState = readUiState(),
) {
  const override = uiState?.pinStateOverrides?.[sessionUri] ?? null;
  if (override) {
    return {
      isPinned: override.isPinned,
      pinSource: override.hostSynced === true ? 'vscode' : 'local',
    };
  }
  return hostPinnedSessions?.has(sessionUri)
    ? { isPinned: true, pinSource: 'vscode' }
    : { isPinned: false, pinSource: null };
}

/**
 * Reconciles plugin-originated pin intents against VS Code's read-only workspace
 * cache. A successful command stays as an optimistic override until storage shows
 * the requested value once. After that acknowledgement, a later native VS Code
 * change removes the override and becomes authoritative in Paseo.
 */
export function reconcileHostPinStateOverrides(
  hostPinnedSessions,
  { uiState } = {},
) {
  const source =
    uiState ?? readUiStateWithStatus();
  const state = source?.state ?? source;
  const statusError = source && Object.hasOwn(source, 'ok') && source.ok === false
    ? source.error
    : null;
  if (statusError) {
    return { changed: false, events: [], error: statusError };
  }
  if (!state?.pinStateOverrides || !hostPinnedSessions) {
    return { changed: false, events: [], error: null };
  }

  let changed = false;
  const events = [];
  for (const [sessionUri, record] of Object.entries(state.pinStateOverrides)) {
    const hostIsPinned = hostPinnedSessions.has(sessionUri);
    if (record.hostSynced !== true) {
      if (record.hostPinnedAtWrite === undefined) {
        updateUiState({
          pinStateOverride: {
            sessionUri,
            record: { ...record, hostPinnedAtWrite: hostIsPinned },
          },
        });
        changed = true;
      } else if (hostIsPinned !== record.hostPinnedAtWrite) {
        updateUiState({
          pinStateOverride: {
            sessionUri,
            record: null,
          },
        });
        changed = true;
        events.push({
          sessionUri,
          isPinned: hostIsPinned,
          pinSource: hostIsPinned ? 'vscode' : null,
        });
      }
      continue;
    }
    if (hostIsPinned === record.isPinned && record.hostAcked !== true) {
      updateUiState({
        pinStateOverride: {
          sessionUri,
          record: { ...record, hostAcked: true },
        },
      });
      changed = true;
    } else if (hostIsPinned !== record.isPinned && record.hostAcked === true) {
      updateUiState({
        pinStateOverride: {
          sessionUri,
          record: null,
        },
      });
      changed = true;
      events.push({
        sessionUri,
        isPinned: hostIsPinned,
        pinSource: hostIsPinned ? 'vscode' : null,
      });
    }
  }
  return { changed, events, error: null };
}

function normalizeSessionAliasRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const alias =
    typeof raw.alias === 'string'
      ? raw.alias.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 40)
      : '';
  if (!alias) return null;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt.trim().slice(0, 64)
      : new Date().toISOString();
  return { alias, updatedAt };
}

function normalizeAcknowledgedFailure(raw) {
  if (!isPlainObject(raw)) return null;
  const failureKey = typeof raw.failureKey === 'string' ? raw.failureKey.trim() : '';
  if (!failureKey || failureKey.length > 256) return null;
  const summaryModifiedAt =
    typeof raw.summaryModifiedAt === 'string' && raw.summaryModifiedAt.trim()
      ? raw.summaryModifiedAt.trim().slice(0, 64)
      : null;
  const chatModifiedAt =
    typeof raw.chatModifiedAt === 'string' && raw.chatModifiedAt.trim()
      ? raw.chatModifiedAt.trim().slice(0, 64)
      : null;
  const acknowledgedAt =
    typeof raw.acknowledgedAt === 'string' && raw.acknowledgedAt.trim()
      ? raw.acknowledgedAt.trim().slice(0, 64)
      : new Date().toISOString();
  return {
    failureKey,
    ...(summaryModifiedAt !== null ? { summaryModifiedAt } : {}),
    ...(chatModifiedAt !== null ? { chatModifiedAt } : {}),
    acknowledgedAt,
  };
}

function normalizeComposerSelection(raw) {
  if (!isPlainObject(raw)) return null;
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!model || model.length > 256) return null;
  const thinking =
    typeof raw.thinking === 'string' && raw.thinking.trim()
      ? raw.thinking.trim().toLowerCase().slice(0, 64)
      : null;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt.trim().slice(0, 64)
      : new Date().toISOString();
  return { model, thinking, updatedAt };
}

function normalizeReadingPosition(raw) {
  if (!isPlainObject(raw)) return null;
  const mode = raw.mode === 'bottom' || raw.mode === 'offset' ? raw.mode : null;
  if (!mode) return null;
  const offsetY =
    typeof raw.offsetY === 'number' && Number.isFinite(raw.offsetY) && raw.offsetY >= 0
      ? Math.round(raw.offsetY)
      : 0;
  const contentHeight =
    typeof raw.contentHeight === 'number' && Number.isFinite(raw.contentHeight) && raw.contentHeight >= 0
      ? Math.round(raw.contentHeight)
      : 0;
  const layoutHeight =
    typeof raw.layoutHeight === 'number' && Number.isFinite(raw.layoutHeight) && raw.layoutHeight >= 0
      ? Math.round(raw.layoutHeight)
      : 0;
  const headerCollapsed = typeof raw.headerCollapsed === 'boolean' ? raw.headerCollapsed : undefined;
  const maxTurns =
    typeof raw.maxTurns === 'number' && Number.isInteger(raw.maxTurns) && raw.maxTurns > 0 && raw.maxTurns <= 50
      ? raw.maxTurns
      : undefined;
  const outputSig =
    typeof raw.outputSig === 'string' && raw.outputSig.length <= 256 ? raw.outputSig : undefined;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt.trim().slice(0, 64)
      : new Date().toISOString();
  return {
    mode,
    offsetY,
    contentHeight,
    layoutHeight,
    ...(headerCollapsed !== undefined ? { headerCollapsed } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(outputSig !== undefined ? { outputSig } : {}),
    updatedAt,
  };
}

function normalizeUiStateRecord(raw) {
  const base = {
    version: 1,
    mobileDensity: 'balanced',
    landscapeKeyboardMode: 'focus',
    lastComposerSelection: null,
    thinkingByModel: {},
    recentModels: [],
    readingPositions: {},
    acknowledgedFailures: {},
    readStateOverrides: {},
    pinStateOverrides: {},
    sessionAliases: {},
    inputPushDeliveries: {},
    pcPinnedFiles: [],
    pcRecentlyOpenedFiles: [],
  };
  if (!isPlainObject(raw)) return base;
  if (
    raw.mobileDensity === 'balanced' ||
    raw.mobileDensity === 'compact' ||
    raw.mobileDensity === 'conservative'
  ) {
    base.mobileDensity = raw.mobileDensity;
  }
  if (
    raw.landscapeKeyboardMode === 'focus' ||
    raw.landscapeKeyboardMode === 'compact' ||
    raw.landscapeKeyboardMode === 'legacy'
  ) {
    base.landscapeKeyboardMode = raw.landscapeKeyboardMode;
  }
  base.lastComposerSelection = normalizeComposerSelection(raw.lastComposerSelection);
  if (Array.isArray(raw.recentModels)) {
    const seen = new Set();
    for (const rawModel of raw.recentModels) {
      const model = typeof rawModel === 'string' ? rawModel.trim() : '';
      const key = model.toLowerCase();
      if (!model || model.length > 256 || seen.has(key)) continue;
      seen.add(key);
      base.recentModels.push(model);
      if (base.recentModels.length >= MAX_UI_STATE_THINKING_MODELS) break;
    }
  }
  if (isPlainObject(raw.thinkingByModel)) {
    const entries = Object.entries(raw.thinkingByModel).filter(
      ([k]) => Boolean(k) && k.length <= 256 && !FORBIDDEN_OBJECT_KEYS.has(k),
    );
    const trimmed = entries.slice(-MAX_UI_STATE_THINKING_MODELS);
    for (const [k, v] of trimmed) {
      base.thinkingByModel[k] =
        typeof v === 'string' && v.trim() ? v.trim().toLowerCase().slice(0, 64) : null;
    }
  }
  if (isPlainObject(raw.readingPositions)) {
    const valid = [];
    for (const [k, v] of Object.entries(raw.readingPositions)) {
      if (!k || k.length > 512 || FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const norm = normalizeReadingPosition(v);
      if (norm) valid.push([k, norm]);
    }
    const trimmed = valid.slice(-MAX_UI_STATE_READING_POSITIONS);
    for (const [k, norm] of trimmed) {
      base.readingPositions[k] = norm;
    }
  }
  if (isPlainObject(raw.acknowledgedFailures)) {
    const valid = [];
    for (const [k, v] of Object.entries(raw.acknowledgedFailures)) {
      if (!k || k.length > 1025 || FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const norm = normalizeAcknowledgedFailure(v);
      if (norm) valid.push([k, norm]);
    }
    const trimmed = valid.slice(-MAX_UI_STATE_ACKNOWLEDGED_FAILURES);
    for (const [k, norm] of trimmed) {
      base.acknowledgedFailures[k] = norm;
    }
  }
  if (isPlainObject(raw.readStateOverrides)) {
    const valid = [];
    for (const [k, v] of Object.entries(raw.readStateOverrides)) {
      if (!k || k.length > 512 || FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const norm = normalizeReadStateOverride(v);
      if (norm) valid.push([k, norm]);
    }
    const trimmed = valid.slice(-MAX_UI_STATE_READ_OVERRIDES);
    for (const [k, norm] of trimmed) {
      base.readStateOverrides[k] = norm;
    }
  }
  if (isPlainObject(raw.sessionAliases)) {
    const valid = [];
    for (const [k, v] of Object.entries(raw.sessionAliases)) {
      if (!k || k.length > 512 || FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const norm = normalizeSessionAliasRecord(v);
      if (norm) valid.push([k, norm]);
    }
    const trimmed = valid.slice(-MAX_UI_STATE_SESSION_ALIASES);
    for (const [k, norm] of trimmed) {
      base.sessionAliases[k] = norm;
    }
  }
  if (isPlainObject(raw.pinStateOverrides)) {
    const valid = [];
    for (const [k, v] of Object.entries(raw.pinStateOverrides)) {
      if (!k || k.length > 512 || FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const norm = normalizePinStateOverride(v);
      if (norm) valid.push([k, norm]);
    }
    const trimmed = valid.slice(-MAX_UI_STATE_PIN_OVERRIDES);
    for (const [k, norm] of trimmed) {
      base.pinStateOverrides[k] = norm;
    }
  }
  if (isPlainObject(raw.inputPushDeliveries)) {
    const valid = [];
    for (const [k, v] of Object.entries(raw.inputPushDeliveries)) {
      if (
        !k ||
        k.length > 2048 ||
        FORBIDDEN_OBJECT_KEYS.has(k) ||
        !isPlainObject(v) ||
        (v.delivery !== 'delivered' && v.delivery !== 'queued') ||
        typeof v.updatedAt !== 'string' ||
        !v.updatedAt.trim()
      ) {
        continue;
      }
      valid.push([
        k,
        { delivery: v.delivery, updatedAt: v.updatedAt.trim().slice(0, 64) },
      ]);
    }
    const trimmed = valid.slice(-MAX_UI_STATE_INPUT_PUSH_DELIVERIES);
    for (const [k, norm] of trimmed) {
      base.inputPushDeliveries[k] = norm;
    }
  }
  base.pcPinnedFiles = normalizePcFileStateRecords(
    raw.pcPinnedFiles,
    MAX_UI_STATE_PC_PINNED_FILES,
  );
  base.pcRecentlyOpenedFiles = normalizePcFileStateRecords(
    raw.pcRecentlyOpenedFiles,
    MAX_UI_STATE_PC_RECENT_FILES,
  );
  return base;
}

function normalizePcFileStateRecords(raw, limit) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (let i = raw.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const value = raw[i];
    if (!isPlainObject(value)) continue;
    const filePath = typeof value.path === 'string' ? value.path.trim() : '';
    const key = filePath.replaceAll('\\', '/').toLowerCase();
    if (!filePath || filePath.length > 2048 || seen.has(key)) continue;
    const updatedAt =
      typeof value.updatedAt === 'string' && value.updatedAt.trim()
        ? value.updatedAt.trim().slice(0, 64)
        : new Date(0).toISOString();
    seen.add(key);
    out.push({ path: filePath, updatedAt });
  }
  out.reverse();
  return out;
}

export function readUiState() {
  const res = readUiStateWithStatus();
  return res.state;
}

export function readUiStateWithStatus() {
  const p = getUiStatePath();
  let st;
  try {
    st = withTransientFsRetry(() => draftStorageFsOps.statSync(p));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      uiStateFileCache = null;
      return { ok: true, state: normalizeUiStateRecord(null), error: null };
    }
    uiStateFileCache = null;
    return {
      ok: false,
      state: normalizeUiStateRecord(null),
      error: `Failed to read ui-state.json (${err?.code || err?.message || 'I/O error'}).`,
    };
  }
  if (
    uiStateFileCache &&
    uiStateFileCache.path === p &&
    uiStateFileCache.mtimeMs === st.mtimeMs &&
    uiStateFileCache.size === st.size
  ) {
    return {
      ok: uiStateFileCache.ok,
      state: cloneUiStateRecord(uiStateFileCache.state),
      error: uiStateFileCache.error,
    };
  }
  let raw;
  try {
    raw = withTransientFsRetry(() => draftStorageFsOps.readFileSync(p, 'utf8'));
  } catch (err) {
    uiStateFileCache = null;
    if (err && err.code === 'ENOENT') {
      return { ok: true, state: normalizeUiStateRecord(null), error: null };
    }
    return {
      ok: false,
      state: normalizeUiStateRecord(null),
      error: `Failed to read ui-state.json (${err?.code || err?.message || 'I/O error'}).`,
    };
  }
  try {
    const parsed = JSON.parse(stripUtf8Bom(raw));
    if (!isPlainObject(parsed)) {
      const empty = normalizeUiStateRecord(null);
      uiStateFileCache = { path: p, mtimeMs: st.mtimeMs, size: st.size, ok: false, state: empty, error: 'ui-state.json has invalid structure.' };
      return {
        ok: false,
        state: cloneUiStateRecord(empty),
        error: 'ui-state.json has invalid structure.',
      };
    }
    const norm = normalizeUiStateRecord(parsed);
    uiStateFileCache = { path: p, mtimeMs: st.mtimeMs, size: st.size, ok: true, state: norm, error: null };
    return { ok: true, state: cloneUiStateRecord(norm), error: null };
  } catch {
    const empty = normalizeUiStateRecord(null);
    uiStateFileCache = { path: p, mtimeMs: st.mtimeMs, size: st.size, ok: false, state: empty, error: 'ui-state.json is corrupted (invalid JSON).' };
    return {
      ok: false,
      state: cloneUiStateRecord(empty),
      error: 'ui-state.json is corrupted (invalid JSON).',
    };
  }
}

export function updateUiState(patch) {
  const p = getUiStatePath();
  uiStateFileCache = null;
  // Fail closed on corrupted or unreadable ui-state.json so routine writes
  // never silently clobber persisted reading positions, acknowledgements, or preferences.
  const readRes = readUiStateWithStatus();
  if (!readRes.ok) {
    throw new BridgeError(
      `${readRes.error || 'Failed to read ui-state.json.'} Refusing to overwrite existing UI state.`,
      { code: 'UI_STATE_STORAGE_ERROR' },
    );
  }
  const current = readRes.state;
  const next = {
    version: 1,
    mobileDensity: current.mobileDensity || 'balanced',
    landscapeKeyboardMode: current.landscapeKeyboardMode || 'focus',
    lastComposerSelection: current.lastComposerSelection,
    thinkingByModel: { ...current.thinkingByModel },
    recentModels: [...current.recentModels],
    readingPositions: { ...current.readingPositions },
    acknowledgedFailures: { ...(current.acknowledgedFailures || {}) },
    readStateOverrides: { ...(current.readStateOverrides || {}) },
    pinStateOverrides: { ...(current.pinStateOverrides || {}) },
    sessionAliases: { ...(current.sessionAliases || {}) },
    inputPushDeliveries: { ...(current.inputPushDeliveries || {}) },
    pcPinnedFiles: [...(current.pcPinnedFiles || [])],
    pcRecentlyOpenedFiles: [...(current.pcRecentlyOpenedFiles || [])],
  };
  if (isPlainObject(patch)) {
    if (
      patch.mobileDensity === 'balanced' ||
      patch.mobileDensity === 'compact' ||
      patch.mobileDensity === 'conservative'
    ) {
      next.mobileDensity = patch.mobileDensity;
    }
    if (
      patch.landscapeKeyboardMode === 'focus' ||
      patch.landscapeKeyboardMode === 'compact' ||
      patch.landscapeKeyboardMode === 'legacy'
    ) {
      next.landscapeKeyboardMode = patch.landscapeKeyboardMode;
    }
    if (typeof patch.recentModel === 'string') {
      const model = patch.recentModel.trim();
      if (model && model.length <= 256) {
        const key = model.toLowerCase();
        next.recentModels = [
          model,
          ...next.recentModels.filter((existing) => existing.toLowerCase() !== key),
        ].slice(0, MAX_UI_STATE_THINKING_MODELS);
      }
    }
    if (patch.lastComposerSelection !== undefined) {
      const normSel =
        patch.lastComposerSelection === null
          ? null
          : normalizeComposerSelection(patch.lastComposerSelection);
      next.lastComposerSelection = normSel;
      if (normSel && !FORBIDDEN_OBJECT_KEYS.has(normSel.model)) {
        delete next.thinkingByModel[normSel.model];
        next.thinkingByModel[normSel.model] = normSel.thinking;
        const keys = Object.keys(next.thinkingByModel);
        if (keys.length > MAX_UI_STATE_THINKING_MODELS) {
          for (const drop of keys.slice(0, keys.length - MAX_UI_STATE_THINKING_MODELS)) {
            delete next.thinkingByModel[drop];
          }
        }
      }
    }
    if (isPlainObject(patch.thinkingForModel)) {
      const mKey =
        typeof patch.thinkingForModel.model === 'string'
          ? patch.thinkingForModel.model.trim()
          : '';
      if (mKey && mKey.length <= 256 && !FORBIDDEN_OBJECT_KEYS.has(mKey)) {
        const tVal =
          typeof patch.thinkingForModel.thinking === 'string' && patch.thinkingForModel.thinking.trim()
            ? patch.thinkingForModel.thinking.trim().toLowerCase().slice(0, 64)
            : null;
        delete next.thinkingByModel[mKey];
        next.thinkingByModel[mKey] = tVal;
        const keys = Object.keys(next.thinkingByModel);
        if (keys.length > MAX_UI_STATE_THINKING_MODELS) {
          for (const drop of keys.slice(0, keys.length - MAX_UI_STATE_THINKING_MODELS)) {
            delete next.thinkingByModel[drop];
          }
        }
      }
    }
    if (isPlainObject(patch.readingPosition)) {
      const rKey =
        typeof patch.readingPosition.key === 'string' ? patch.readingPosition.key.trim() : '';
      if (rKey && rKey.length <= 512 && !FORBIDDEN_OBJECT_KEYS.has(rKey)) {
        if (patch.readingPosition.position === null) {
          delete next.readingPositions[rKey];
        } else {
          const norm = normalizeReadingPosition(patch.readingPosition.position);
          if (norm) {
            delete next.readingPositions[rKey];
            next.readingPositions[rKey] = norm;
            const keys = Object.keys(next.readingPositions);
            if (keys.length > MAX_UI_STATE_READING_POSITIONS) {
              for (const drop of keys.slice(0, keys.length - MAX_UI_STATE_READING_POSITIONS)) {
                delete next.readingPositions[drop];
              }
            }
          }
        }
      }
    }
    if (isPlainObject(patch.acknowledgedFailure)) {
      const sKey =
        typeof patch.acknowledgedFailure.sessionUri === 'string'
          ? patch.acknowledgedFailure.sessionUri.trim()
          : '';
      const cKey =
        typeof patch.acknowledgedFailure.chatUri === 'string'
          ? patch.acknowledgedFailure.chatUri.trim()
          : '';
      const ackKey = cKey ? `${sKey}\u0000${cKey}` : sKey;
      if (
        sKey &&
        sKey.length <= 512 &&
        ackKey.length <= 1025 &&
        !FORBIDDEN_OBJECT_KEYS.has(sKey) &&
        !FORBIDDEN_OBJECT_KEYS.has(ackKey)
      ) {
        if (patch.acknowledgedFailure.record === null) {
          delete next.acknowledgedFailures[ackKey];
        } else {
          const norm = normalizeAcknowledgedFailure(patch.acknowledgedFailure.record);
          if (norm) {
            delete next.acknowledgedFailures[ackKey];
            next.acknowledgedFailures[ackKey] = norm;
            const keys = Object.keys(next.acknowledgedFailures);
            if (keys.length > MAX_UI_STATE_ACKNOWLEDGED_FAILURES) {
              for (const drop of keys.slice(0, keys.length - MAX_UI_STATE_ACKNOWLEDGED_FAILURES)) {
                delete next.acknowledgedFailures[drop];
              }
            }
          }
        }
      }
    }
    if (isPlainObject(patch.readStateOverride)) {
      const sKey =
        typeof patch.readStateOverride.sessionUri === 'string'
          ? patch.readStateOverride.sessionUri.trim()
          : '';
      if (sKey && sKey.length <= 512 && !FORBIDDEN_OBJECT_KEYS.has(sKey)) {
        if (patch.readStateOverride.record === null) {
          delete next.readStateOverrides[sKey];
        } else {
          const norm = normalizeReadStateOverride(patch.readStateOverride.record);
          if (norm) {
            delete next.readStateOverrides[sKey];
            next.readStateOverrides[sKey] = norm;
            const keys = Object.keys(next.readStateOverrides);
            if (keys.length > MAX_UI_STATE_READ_OVERRIDES) {
              for (const drop of keys.slice(0, keys.length - MAX_UI_STATE_READ_OVERRIDES)) {
                delete next.readStateOverrides[drop];
              }
            }
          }
        }
      }
    }
    if (isPlainObject(patch.pinStateOverride)) {
      const sKey =
        typeof patch.pinStateOverride.sessionUri === 'string'
          ? patch.pinStateOverride.sessionUri.trim()
          : '';
      if (sKey && sKey.length <= 512 && !FORBIDDEN_OBJECT_KEYS.has(sKey)) {
        if (patch.pinStateOverride.record === null) {
          delete next.pinStateOverrides[sKey];
        } else {
          const norm = normalizePinStateOverride(patch.pinStateOverride.record);
          if (norm) {
            delete next.pinStateOverrides[sKey];
            next.pinStateOverrides[sKey] = norm;
            const keys = Object.keys(next.pinStateOverrides);
            if (keys.length > MAX_UI_STATE_PIN_OVERRIDES) {
              for (const drop of keys.slice(0, keys.length - MAX_UI_STATE_PIN_OVERRIDES)) {
                delete next.pinStateOverrides[drop];
              }
            }
          }
        }
      }
    }
    if (isPlainObject(patch.sessionAlias)) {
      const sKey =
        typeof patch.sessionAlias.sessionUri === 'string'
          ? patch.sessionAlias.sessionUri.trim()
          : '';
      if (sKey && sKey.length <= 512 && !FORBIDDEN_OBJECT_KEYS.has(sKey)) {
        const rawAlias = patch.sessionAlias.alias;
        const cleanAlias =
          typeof rawAlias === 'string'
            ? rawAlias.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 40)
            : '';
        if (!cleanAlias) {
          delete next.sessionAliases[sKey];
        } else {
          delete next.sessionAliases[sKey];
          next.sessionAliases[sKey] = {
            alias: cleanAlias,
            updatedAt: new Date().toISOString(),
          };
          const keys = Object.keys(next.sessionAliases);
          if (keys.length > MAX_UI_STATE_SESSION_ALIASES) {
            for (const drop of keys.slice(0, keys.length - MAX_UI_STATE_SESSION_ALIASES)) {
              delete next.sessionAliases[drop];
            }
          }
        }
      }
    }
    if (isPlainObject(patch.inputPushDelivery)) {
      const key =
        typeof patch.inputPushDelivery.key === 'string'
          ? patch.inputPushDelivery.key.trim()
          : '';
      const record = patch.inputPushDelivery.record;
      if (
        key &&
        key.length <= 2048 &&
        !FORBIDDEN_OBJECT_KEYS.has(key) &&
        isPlainObject(record) &&
        (record.delivery === 'delivered' || record.delivery === 'queued')
      ) {
        delete next.inputPushDeliveries[key];
        next.inputPushDeliveries[key] = {
          delivery: record.delivery,
          updatedAt:
            typeof record.updatedAt === 'string' && record.updatedAt.trim()
              ? record.updatedAt.trim().slice(0, 64)
              : new Date().toISOString(),
        };
        const keys = Object.keys(next.inputPushDeliveries);
        if (keys.length > MAX_UI_STATE_INPUT_PUSH_DELIVERIES) {
          for (const drop of keys.slice(0, keys.length - MAX_UI_STATE_INPUT_PUSH_DELIVERIES)) {
            delete next.inputPushDeliveries[drop];
          }
        }
      }
    }
    if (isPlainObject(patch.pcPinnedFile)) {
      const filePath =
        typeof patch.pcPinnedFile.path === 'string' ? patch.pcPinnedFile.path.trim() : '';
      if (filePath && filePath.length <= 2048) {
        const key = filePath.replaceAll('\\', '/').toLowerCase();
        next.pcPinnedFiles = next.pcPinnedFiles.filter(
          (record) => record.path.replaceAll('\\', '/').toLowerCase() !== key,
        );
        if (patch.pcPinnedFile.pinned === true) {
          next.pcPinnedFiles.push({ path: filePath, updatedAt: new Date().toISOString() });
        }
        next.pcPinnedFiles = normalizePcFileStateRecords(
          next.pcPinnedFiles,
          MAX_UI_STATE_PC_PINNED_FILES,
        );
      }
    }
    if (isPlainObject(patch.pcRecentlyOpenedFile)) {
      const filePath =
        typeof patch.pcRecentlyOpenedFile.path === 'string'
          ? patch.pcRecentlyOpenedFile.path.trim()
          : '';
      if (filePath && filePath.length <= 2048) {
        const key = filePath.replaceAll('\\', '/').toLowerCase();
        next.pcRecentlyOpenedFiles = next.pcRecentlyOpenedFiles.filter(
          (record) => record.path.replaceAll('\\', '/').toLowerCase() !== key,
        );
        next.pcRecentlyOpenedFiles.push({ path: filePath, updatedAt: new Date().toISOString() });
        next.pcRecentlyOpenedFiles = normalizePcFileStateRecords(
          next.pcRecentlyOpenedFiles,
          MAX_UI_STATE_PC_RECENT_FILES,
        );
      }
    }
  }
  writeJsonAtomic(p, next, 'UI_STATE_STORAGE_ERROR', 'UI state storage');
  try {
    const st = fs.statSync(p);
    uiStateFileCache = { path: p, mtimeMs: st.mtimeMs, size: st.size, ok: true, state: cloneUiStateRecord(next), error: null };
  } catch {
    uiStateFileCache = null;
  }
  return next;
}

export function readLastLs() {
  const p = getLastLsPath();
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const obj = JSON.parse(raw);
    return Array.isArray(obj?.items) ? obj.items : [];
  } catch {
    return [];
  }
}

export function writeLastLs(items) {
  const p = getLastLsPath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const slim = items.map((item, i) => ({
      index: i + 1,
      resource: item.resource,
      defaultChat: item.defaultChat || null,
      title: item.title || '',
      workingDirectories: item.workingDirectories || [],
    }));
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), items: slim }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, p);
  } catch {
    // Non-fatal cache write error
  }
}

// ─── Silent UTF-8 subprocess helpers ────────────────────────────────────────

function quoteCmdArg(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Invoke a `.cmd` / `.bat` shim on Windows without PowerShell and without
 * flashing a console window (`windowsHide: true`), decoding stdout as UTF-8.
 */
export function buildSpawnSpec(binPath, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)) {
    const cmdLine = `"${quoteCmdArg(binPath)} ${args.map(quoteCmdArg).join(' ')}"`;
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', cmdLine],
      options: { windowsHide: true, windowsVerbatimArguments: true },
    };
  }
  return {
    command: binPath,
    args,
    options: { windowsHide: true },
  };
}

function killChildProcessTreeBestEffort(child) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      return;
    } catch {
      // Fall back to direct kill if taskkill is unavailable.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited.
  }
}

export async function runSilent(binPath, args, { timeoutMs = 30000, maxBuffer = 20 * 1024 * 1024, env } = {}) {
  const spec = buildSpawnSpec(binPath, args);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let maxBufferExceeded = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    const child = spawn(spec.command, spec.args, {
      ...spec.options,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env,
    });

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killChildProcessTreeBestEffort(child);
        }, timeoutMs)
      : null;

    const collect = (chunk, chunks, isStderr) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (isStderr) stderrBytes += buf.length;
      else stdoutBytes += buf.length;
      if ((isStderr ? stderrBytes : stdoutBytes) <= maxBuffer) {
        chunks.push(buf);
      } else if (!maxBufferExceeded) {
        maxBufferExceeded = true;
        killChildProcessTreeBestEffort(child);
      }
    };

    if (child.stdout) child.stdout.on('data', (c) => collect(c, stdoutChunks, false));
    if (child.stderr) child.stderr.on('data', (c) => collect(c, stderrChunks, true));

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (maxBufferExceeded) {
        const err = new Error('stdout/stderr maxBuffer length exceeded');
        err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (timedOut || code !== 0) {
        const err = new Error(`Command failed: ${spec.command}${stderr ? ': ' + stderr.trim() : ''}`);
        err.code = timedOut ? 'ETIMEDOUT' : code;
        err.killed = timedOut;
        err.signal = signal;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export function spawnSilent(binPath, args, { env } = {}) {
  const spec = buildSpawnSpec(binPath, args);
  return spawn(spec.command, spec.args, {
    ...spec.options,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: env ? { ...process.env, ...env } : process.env,
  });
}

// ─── Runtime binary location (never hardcode user paths) ────────────────────

function isExecutableFile(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findInPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function locateCodeCli() {
  if (process.env.VSC_CODE_CLI && fs.existsSync(process.env.VSC_CODE_CLI)) {
    return process.env.VSC_CODE_CLI;
  }
  const fromPath = findInPath(process.platform === 'win32' ? ['code.cmd', 'code.exe'] : ['code']);
  if (fromPath) return fromPath;

  if (process.platform === 'win32') {
    const candidates = [
      process.env.ProgramFiles && path.win32.join(process.env.ProgramFiles, 'Microsoft VS Code', 'bin', 'code.cmd'),
      process.env['ProgramFiles(x86)'] && path.win32.join(process.env['ProgramFiles(x86)'], 'Microsoft VS Code', 'bin', 'code.cmd'),
      process.env.LOCALAPPDATA && path.win32.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
    ].filter(Boolean);
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  } else if (process.platform === 'darwin') {
    const home = process.env.HOME || os.homedir();
    const candidates = [
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      home && path.posix.join(home, 'Applications', 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code'),
    ].filter(Boolean);
    for (const c of candidates) {
      if (isExecutableFile(c)) return c;
    }
  } else {
    const candidates = ['/usr/share/code/bin/code', '/snap/bin/code'];
    for (const c of candidates) {
      if (isExecutableFile(c)) return c;
    }
  }
  return null;
}

export function locatePaseoCli() {
  if (process.env.PASEO_CLI_PATH && fs.existsSync(process.env.PASEO_CLI_PATH)) {
    return process.env.PASEO_CLI_PATH;
  }
  const fromPath = findInPath(process.platform === 'win32' ? ['paseo.cmd', 'paseo.exe'] : ['paseo']);
  if (fromPath) return fromPath;

  if (process.platform === 'win32') {
    const candidates = [
      process.env.ProgramFiles && path.win32.join(process.env.ProgramFiles, 'Paseo', 'resources', 'bin', 'paseo.cmd'),
      process.env.LOCALAPPDATA && path.win32.join(process.env.LOCALAPPDATA, 'Programs', 'Paseo', 'resources', 'bin', 'paseo.cmd'),
    ].filter(Boolean);
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  } else {
    const home = process.env.HOME || os.homedir();
    const candidates = [
      home && path.posix.join(home, '.paseo', 'bin', 'paseo'),
      '/opt/homebrew/bin/paseo',
      '/usr/local/bin/paseo',
    ].filter(Boolean);
    for (const c of candidates) {
      if (isExecutableFile(c)) return c;
    }
  }
  return null;
}

export function locatePython() {
  if (process.env.VSC_PYTHON && fs.existsSync(process.env.VSC_PYTHON)) {
    return process.env.VSC_PYTHON;
  }
  return findInPath(process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']);
}

export function getBlockedModels(cfg = readConfig()) {
  if (process.env.VSC_BLOCKED_MODELS !== undefined) {
    const raw = process.env.VSC_BLOCKED_MODELS.trim();
    if (!raw || raw.toLowerCase() === 'off' || raw.toLowerCase() === 'none') return [];
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(cfg?.blockedModels)) {
    return cfg.blockedModels
      .filter((s) => typeof s === 'string')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function getDelegatedLaunchers(cfg = readConfig()) {
  if (process.env.VSC_DELEGATED_LAUNCHER !== undefined) {
    const raw = process.env.VSC_DELEGATED_LAUNCHER.trim();
    if (!raw || raw.toLowerCase() === 'off' || raw.toLowerCase() === 'none') return [];
    return raw
      .split(',')
      .map((s) => pathBasenameCrossPlatform(s.trim()))
      .filter(Boolean);
  }
  if (Array.isArray(cfg?.delegatedLauncher)) {
    return cfg.delegatedLauncher
      .filter((s) => typeof s === 'string')
      .map((s) => pathBasenameCrossPlatform(s.trim()))
      .filter(Boolean);
  }
  if (typeof cfg?.delegatedLauncher === 'string') {
    const raw = cfg.delegatedLauncher.trim();
    if (!raw || raw.toLowerCase() === 'off' || raw.toLowerCase() === 'none') return [];
    return raw
      .split(',')
      .map((s) => pathBasenameCrossPlatform(s.trim()))
      .filter(Boolean);
  }
  return [];
}

export function getDelegatedRunsDir(cfg = readConfig()) {
  if (process.env.VSC_DELEGATED_RUNS_DIR !== undefined) {
    const raw = process.env.VSC_DELEGATED_RUNS_DIR.trim();
    if (!raw || raw.toLowerCase() === 'off') return '';
    return path.resolve(raw);
  }
  if (process.env.AGY_RUN_STATE_DIR !== undefined) {
    const raw = process.env.AGY_RUN_STATE_DIR.trim();
    if (!raw || raw.toLowerCase() === 'off') return '';
    return path.join(path.resolve(raw), 'runs');
  }
  if (typeof cfg?.delegatedRunsDir === 'string') {
    const raw = cfg.delegatedRunsDir.trim();
    if (!raw || raw.toLowerCase() === 'off') return '';
    if (raw.toLowerCase() !== 'auto') return path.resolve(raw);
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local');
    return path.win32.join(localAppData, 'agy-run', 'runs');
  }
  const home = process.env.HOME || os.homedir();
  const stateBase = process.env.XDG_STATE_HOME || path.posix.join(home, '.local', 'state');
  return path.posix.join(stateBase, 'agy-run', 'runs');
}

export function locatePushHelper() {
  if (process.env.VSC_PUSH_SCRIPT !== undefined) {
    const configured = process.env.VSC_PUSH_SCRIPT.trim();
    if (!configured || configured.toLowerCase() === 'off') return null;
    return fs.existsSync(configured) ? configured : null;
  }
  const cfg = readConfig();
  if (typeof cfg.pushScript === 'string') {
    const configured = cfg.pushScript.trim();
    if (!configured || configured.toLowerCase() === 'off') return null;
    if (configured.toLowerCase() !== 'auto') {
      return fs.existsSync(configured) ? configured : null;
    }
  }
  const stateDir = getStateDir();
  const candidates = [
    path.join(stateDir, 'push-helper.mjs'),
    path.join(stateDir, 'push-helper.js'),
    path.join(stateDir, 'push-helper.py'),
    ...(process.platform === 'win32'
      ? [path.join(stateDir, 'push-helper.cmd'), path.join(stateDir, 'push-helper.bat')]
      : [path.join(stateDir, 'push-helper.sh')]),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function resolvePushHelperRunner(pushScript) {
  const ext = path.extname(pushScript).toLowerCase();
  const isNodeHelper = ext === '.mjs' || ext === '.js' || ext === '.cjs';
  const isPythonHelper = ext === '.py';
  const isPosixShellHelper = process.platform !== 'win32' && ext === '.sh';
  if (isNodeHelper) {
    return { runnerBin: process.execPath, needsScriptArg: true, isPythonHelper: false };
  }
  if (isPythonHelper) {
    const python = locatePython();
    return python
      ? { runnerBin: python, needsScriptArg: true, isPythonHelper: true }
      : null;
  }
  if (isPosixShellHelper && !isExecutableFile(pushScript)) {
    return {
      runnerBin: findInPath(['bash', 'sh']) || '/bin/sh',
      needsScriptArg: true,
      isPythonHelper: false,
    };
  }
  return { runnerBin: pushScript, needsScriptArg: false, isPythonHelper: false };
}

export function supportsReadOnlyPushHealthProbe(pushScript) {
  if (process.env.VSC_PUSH_HEALTH_SUPPORTED === '1') return true;
  if (typeof pushScript !== 'string' || !pushScript.trim()) return false;
  try {
    const stat = fs.statSync(pushScript);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 1024 * 1024) return false;
    const source = fs.readFileSync(pushScript, 'utf8');
    return source.includes('vsc-bridge-readonly-health-v1');
  } catch {
    return false;
  }
}

export async function probePhonePushHealth({ timeoutMs = 8_000 } = {}) {
  const checkedAt = new Date().toISOString();
  const empty = (state, warningCodes = [], helperConfigured = false) => ({
    state,
    warningCodes,
    helperConfigured,
    tokenCount: 0,
    liveTokenCount: 0,
    cachedTokenCount: 0,
    freshTokenCount: 0,
    expiredTokenCount: 0,
    pendingCount: 0,
    lastAcceptedAt: null,
    lastReceipt: null,
    lastFailureAt: null,
    subscriptionExpiresAt: null,
    subscriptionExpired: false,
    notificationsEnabled: null,
    pluginNotificationsEnabled: null,
    pluginMuted: false,
    daemonUp: null,
    phoneDisplayVerified: false,
    checkedAt,
  });
  if (process.env.VSC_DISABLE_PHONE_PUSH === '1') {
    return empty('disabled', ['phone_push_disabled']);
  }
  if (isHermeticTestRuntime()) {
    return empty('unavailable', ['test_runtime']);
  }
  const pushScript = locatePushHelper();
  if (!pushScript) {
    return empty('unavailable', ['helper_missing']);
  }
  if (!supportsReadOnlyPushHealthProbe(pushScript)) {
    return empty('unavailable', ['health_probe_unsupported'], true);
  }
  const runner = resolvePushHelperRunner(pushScript);
  if (!runner) {
    return empty('error', ['python_missing'], true);
  }
  try {
    const invokeArgs = runner.needsScriptArg ? [pushScript, '--health'] : ['--health'];
    const { stdout } = await runSilent(runner.runnerBin, invokeArgs, {
      timeoutMs,
      env: runner.isPythonHelper ? { PYTHONIOENCODING: 'utf-8' } : undefined,
    });
    const raw = JSON.parse(stdout.trim());
    const registry = raw && typeof raw.tokenRegistry === 'object' && !Array.isArray(raw.tokenRegistry)
      ? raw.tokenRegistry
      : {};
    const asCount = (value) => Number.isFinite(Number(value)) && Number(value) >= 0
      ? Math.trunc(Number(value))
      : 0;
    const asNullableBool = (value) => typeof value === 'boolean' ? value : null;
    const rawReceipt = typeof raw?.lastOkReceipt === 'string' ? raw.lastOkReceipt : '';
    const lastReceipt = rawReceipt === 'delivered'
      ? 'delivered'
      : rawReceipt === 'pending'
        ? 'pending'
        : rawReceipt.startsWith('error:')
          ? 'error'
          : null;
    const warningCodes = Array.isArray(raw?.warningCodes)
      ? [...new Set(raw.warningCodes.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim().slice(0, 80)))].slice(0, 20)
      : [];
    const state = raw?.health === 'healthy' || raw?.health === 'warning' || raw?.health === 'error'
      ? raw.health
      : 'warning';
    if (state === 'warning' && warningCodes.length === 0) warningCodes.push('health_incomplete');
    return {
      state,
      warningCodes,
      helperConfigured: true,
      tokenCount: asCount(raw?.tokens),
      liveTokenCount: asCount(registry.liveTokens),
      cachedTokenCount: asCount(registry.cachedTokens),
      freshTokenCount: asCount(registry.freshTokens),
      expiredTokenCount: asCount(registry.expiredTokens),
      pendingCount: asCount(raw?.pending),
      lastAcceptedAt: typeof raw?.lastOk === 'string' && raw.lastOk.trim() ? raw.lastOk.trim().slice(0, 64) : null,
      lastReceipt,
      lastFailureAt: typeof raw?.lastFail === 'string' && raw.lastFail.trim() ? raw.lastFail.trim().slice(0, 64) : null,
      subscriptionExpiresAt:
        typeof registry.latestExpiresAt === 'string' && registry.latestExpiresAt.trim()
          ? registry.latestExpiresAt.trim().slice(0, 64)
          : null,
      subscriptionExpired: registry.subscriptionExpired === true,
      notificationsEnabled: asNullableBool(registry.notificationsEnabled),
      pluginNotificationsEnabled: asNullableBool(registry.pluginNotificationsEnabled),
      pluginMuted: registry.pluginMuted === true,
      daemonUp: asNullableBool(raw?.daemonUp),
      phoneDisplayVerified: false,
      checkedAt,
    };
  } catch (err) {
    const probeCode =
      err && typeof err === 'object' && typeof err.code === 'string'
        ? err.code.toUpperCase()
        : '';
    return empty('error', [probeCode === 'ETIMEDOUT' ? 'health_probe_timeout' : 'health_probe_failed'], true);
  }
}

// ─── VS Code CLI wrappers ───────────────────────────────────────────────────

let cachedCodeVersion = undefined;

/**
 * Read VS Code's version and commit directly from `product.json` next to the
 * CLI wrapper in 0 ms without spawning `Code.exe`. Spawning `code.cmd --version`
 * on Windows when `Code.exe` has a `RUNASADMIN` AppCompat flag strips
 * `ELECTRON_RUN_AS_NODE=1` via UAC `ShellExecuteEx` and opens an empty GUI window.
 */
export function readCodeVersionFromProductJson(codeCli) {
  if (typeof codeCli !== 'string' || !codeCli.trim()) return null;
  const binDir = path.dirname(codeCli);
  const candidates = [];

  try {
    const st = fs.statSync(codeCli);
    if (st.isFile() && st.size > 0 && st.size <= 32_768 && !/\.exe$/i.test(codeCli)) {
      const scriptText = fs.readFileSync(codeCli, 'utf8');
      const relCliMatch = /(?:\.\.[\\/])([^\\/\r\n"']+)[\\/]resources[\\/]app[\\/]out[\\/]cli\.js/i.exec(scriptText);
      if (relCliMatch && relCliMatch[1]) {
        candidates.push(path.resolve(binDir, '..', relCliMatch[1], 'resources', 'app', 'product.json'));
      }
    } else if (/\.exe$/i.test(codeCli)) {
      const siblingCmd = path.join(binDir, 'bin', 'code.cmd');
      if (fs.existsSync(siblingCmd)) {
        const scriptText = fs.readFileSync(siblingCmd, 'utf8');
        const relCliMatch = /(?:\.\.[\\/])([^\\/\r\n"']+)[\\/]resources[\\/]app[\\/]out[\\/]cli\.js/i.exec(scriptText);
        if (relCliMatch && relCliMatch[1]) {
          candidates.push(path.resolve(binDir, relCliMatch[1], 'resources', 'app', 'product.json'));
        }
      }
    }
  } catch {
    // Ignore wrapper read errors; fall back to standard candidate paths.
  }

  candidates.push(
    path.resolve(binDir, '..', 'resources', 'app', 'product.json'),
    path.resolve(binDir, '..', 'product.json'),
    path.resolve(binDir, 'resources', 'app', 'product.json'),
  );

  for (const prodPath of candidates) {
    try {
      if (!fs.existsSync(prodPath) || !fs.statSync(prodPath).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
      const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
      if (!version) continue;
      const commit = typeof parsed?.commit === 'string' && parsed.commit.trim() ? parsed.commit.trim() : 'unknown';
      return { version, commit, arch: process.arch };
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export async function getCodeVersion() {
  if (cachedCodeVersion !== undefined) return cachedCodeVersion;
  const codeCli = locateCodeCli();
  if (!codeCli) {
    cachedCodeVersion = null;
    return null;
  }
  const fromProductJson = readCodeVersionFromProductJson(codeCli);
  if (fromProductJson) {
    cachedCodeVersion = fromProductJson;
    return cachedCodeVersion;
  }
  try {
    const { stdout } = await runSilent(codeCli, ['--version'], { timeoutMs: 8000 });
    const lines = stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    cachedCodeVersion = {
      version: lines[0] || 'unknown',
      commit: lines[1] || 'unknown',
      arch: lines[2] || 'unknown',
    };
  } catch {
    cachedCodeVersion = null;
  }
  return cachedCodeVersion;
}

/**
 * Fallback session listing via `code agent ps --json -a`.
 * Used when endpoint protocol version is unknown.
 */
export async function runCodeAgentPs({ all = true } = {}) {
  const codeCli = locateCodeCli();
  if (!codeCli) {
    throw new BridgeError('VS Code CLI (`code`) not found.', { code: 'CODE_CLI_NOT_FOUND' });
  }
  const args = ['agent', 'ps', '--json'];
  if (all) args.push('-a');
  try {
    const { stdout } = await runSilent(codeCli, args, { timeoutMs: 15000 });
    const parsed = JSON.parse(stdout);
    if (Array.isArray(parsed)) {
      // Multi-host format: [{ host, sessions, error }] or single-host [SessionSummary]
      if (parsed.length > 0 && parsed[0] && 'host' in parsed[0]) {
        const allSessions = parsed.flatMap((h) => (Array.isArray(h.sessions) ? h.sessions : []));
        allSessions.sort((a, b) => Date.parse(b.modifiedAt || 0) - Date.parse(a.modifiedAt || 0));
        return allSessions;
      }
      return parsed;
    }
    return [];
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '');
    if (/no running agent host|no agent host/i.test(msg)) {
      throw new BridgeError(NO_RUNNING_HOST_MESSAGE, { code: 'NO_RUNNING_HOST' });
    }
    throw new BridgeError(`code agent ps failed: ${msg.trim().split(/\r?\n/)[0]}`, { code: 'CODE_PS_ERROR' });
  }
}

export async function runCodeAgentStop(sessionUri) {
  const codeCli = locateCodeCli();
  if (!codeCli) {
    throw new BridgeError('VS Code CLI (`code`) not found.', { code: 'CODE_CLI_NOT_FOUND' });
  }
  const { stdout } = await runSilent(codeCli, ['agent', 'stop', sessionUri], { timeoutMs: 15000 });
  return stdout.trim();
}

export function spawnCodeAgentLogs(sessionUri) {
  const codeCli = locateCodeCli();
  if (!codeCli) {
    throw new BridgeError('VS Code CLI (`code`) not found.', { code: 'CODE_CLI_NOT_FOUND' });
  }
  return spawnSilent(codeCli, ['agent', 'logs', sessionUri]);
}

const VSCODE_PIN_SYNC_TIMEOUT_MS = 4000;
const VSCODE_PIN_SYNC_EXPIRES_MS = 30_000;
const PIN_PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/i;
let vscodePinSyncTransport = null;
let vscodeDeleteSyncTransport = null;

export function getVscodePinSyncDir() {
  return path.join(getStateDir(), 'vscode-pin-sync');
}

export function buildVscodeAgentSessionResource(sessionUri, provider) {
  const safeSession = sanitizeSessionUriParam(sessionUri);
  const safeProvider =
    typeof provider === 'string' && PIN_PROVIDER_RE.test(provider.trim())
      ? provider.trim()
      : '';
  if (!safeSession || !safeProvider) return null;
  try {
    const parsed = new URL(safeSession);
    if (parsed.protocol !== 'ahp-session:' || !parsed.pathname || parsed.pathname === '/') {
      return null;
    }
    return `agent-host-${safeProvider}:${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function readPinSyncResponse(requestId) {
  const responsePath = path.join(getVscodePinSyncDir(), 'responses', `${requestId}.json`);
  try {
    const raw = fs.readFileSync(responsePath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > 16 * 1024) return { error: 'invalid' };
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function waitForPinSyncResponse(requestId, timeoutMs) {
  const deadline = Date.now() + Math.max(100, timeoutMs);
  while (Date.now() < deadline) {
    const response = readPinSyncResponse(requestId);
    if (response !== null) {
      if (
        response?.version === 1 &&
        response?.requestId === requestId &&
        typeof response?.ok === 'boolean'
      ) {
        return response;
      }
      return {
        version: 1,
        requestId,
        ok: false,
        hostSynced: false,
        error: 'VS Code pin sync returned an invalid response.',
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return {
    version: 1,
    requestId,
    ok: false,
    hostSynced: false,
    error: 'VS Code pin sync companion is not responding.',
  };
}

export function setVscodePinSyncTransport(transport) {
  const previous = vscodePinSyncTransport;
  vscodePinSyncTransport = typeof transport === 'function' ? transport : null;
  return () => {
    vscodePinSyncTransport = previous;
  };
}

export async function syncVscodeAgentSessionPinned({
  sessionUri,
  provider,
  isPinned,
  timeoutMs = VSCODE_PIN_SYNC_TIMEOUT_MS,
}) {
  const vscodeSessionUri = buildVscodeAgentSessionResource(sessionUri, provider);
  const request = {
    version: 1,
    operation: 'pin',
    sessionUri,
    provider,
    vscodeSessionUri,
    isPinned: Boolean(isPinned),
  };
  if (!vscodeSessionUri) {
    return {
      ok: false,
      hostSynced: false,
      isPinned: Boolean(isPinned),
      error: 'Cannot map the Agent Host session to a VS Code Agents resource.',
    };
  }
  if (vscodePinSyncTransport) {
    try {
      const result = await vscodePinSyncTransport(request);
      if (result && typeof result.ok === 'boolean') return result;
    } catch (err) {
      return {
        ok: false,
        hostSynced: false,
        isPinned: Boolean(isPinned),
        error: err instanceof Error ? err.message : 'VS Code pin sync transport failed.',
      };
    }
    return {
      ok: false,
      hostSynced: false,
      isPinned: Boolean(isPinned),
      error: 'VS Code pin sync transport returned an invalid result.',
    };
  }
  if (isHermeticTestRuntime()) {
    return {
      ok: false,
      hostSynced: false,
      isPinned: Boolean(isPinned),
      error: 'blocked:test-runner',
    };
  }
  if (process.env.VSC_BRIDGE_PIN_SYNC === 'off') {
    return {
      ok: false,
      hostSynced: false,
      isPinned: Boolean(isPinned),
      error: 'VS Code pin sync is disabled.',
    };
  }

  const root = getVscodePinSyncDir();
  const requestId = crypto.randomBytes(16).toString('hex');
  const requestPath = path.join(root, 'requests', `${requestId}.json`);
  const responsePath = path.join(root, 'responses', `${requestId}.json`);
  const payload = {
    ...request,
    requestId,
    expiresAtMs: Date.now() + VSCODE_PIN_SYNC_EXPIRES_MS,
    createdAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(path.join(root, 'requests'), { recursive: true });
    fs.mkdirSync(path.join(root, 'responses'), { recursive: true });
    writeJsonAtomic(
      requestPath,
      payload,
      'PIN_SYNC_STORAGE_ERROR',
      'VS Code pin sync request',
    );
    return await waitForPinSyncResponse(requestId, timeoutMs);
  } catch (err) {
    return {
      ok: false,
      hostSynced: false,
      isPinned: Boolean(isPinned),
      error: err instanceof Error ? err.message : 'VS Code pin sync failed.',
    };
  } finally {
    for (const file of [
      requestPath,
      `${requestPath}.claim`,
      responsePath,
    ]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Best-effort cleanup of this exact request only.
      }
    }
  }
}

export function setVscodeDeleteSyncTransport(transport) {
  const previous = vscodeDeleteSyncTransport;
  vscodeDeleteSyncTransport = typeof transport === 'function' ? transport : null;
  return () => {
    vscodeDeleteSyncTransport = previous;
  };
}

export async function requestVscodeAgentSessionDelete({
  sessionUri,
  provider,
  timeoutMs = VSCODE_PIN_SYNC_TIMEOUT_MS,
}) {
  const vscodeSessionUri = buildVscodeAgentSessionResource(sessionUri, provider);
  const request = {
    version: 1,
    operation: 'delete',
    sessionUri,
    provider,
    vscodeSessionUri,
  };
  if (!vscodeSessionUri) {
    return {
      ok: false,
      requestAccepted: false,
      requiresHostConfirmation: false,
      error: 'Cannot map the Agent Host session to a VS Code Agents resource.',
    };
  }
  if (vscodeDeleteSyncTransport) {
    try {
      const result = await vscodeDeleteSyncTransport(request);
      if (result && typeof result.ok === 'boolean') return result;
    } catch (err) {
      return {
        ok: false,
        requestAccepted: false,
        requiresHostConfirmation: false,
        error: err instanceof Error ? err.message : 'VS Code delete transport failed.',
      };
    }
    return {
      ok: false,
      requestAccepted: false,
      requiresHostConfirmation: false,
      error: 'VS Code delete transport returned an invalid result.',
    };
  }
  if (isHermeticTestRuntime()) {
    return {
      ok: false,
      requestAccepted: false,
      requiresHostConfirmation: false,
      error: 'blocked:test-runner',
    };
  }
  if (process.env.VSC_BRIDGE_PIN_SYNC === 'off') {
    return {
      ok: false,
      requestAccepted: false,
      requiresHostConfirmation: false,
      error: 'VS Code session sync is disabled.',
    };
  }

  const root = getVscodePinSyncDir();
  const requestId = crypto.randomBytes(16).toString('hex');
  const requestPath = path.join(root, 'requests', `${requestId}.json`);
  const responsePath = path.join(root, 'responses', `${requestId}.json`);
  const payload = {
    ...request,
    requestId,
    expiresAtMs: Date.now() + VSCODE_PIN_SYNC_EXPIRES_MS,
    createdAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(path.join(root, 'requests'), { recursive: true });
    fs.mkdirSync(path.join(root, 'responses'), { recursive: true });
    writeJsonAtomic(
      requestPath,
      payload,
      'SESSION_SYNC_STORAGE_ERROR',
      'VS Code session sync request',
    );
    return await waitForPinSyncResponse(requestId, timeoutMs);
  } catch (err) {
    return {
      ok: false,
      requestAccepted: false,
      requiresHostConfirmation: false,
      error: err instanceof Error ? err.message : 'VS Code delete request failed.',
    };
  } finally {
    for (const file of [
      requestPath,
      `${requestPath}.claim`,
      responsePath,
    ]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Best-effort cleanup of this exact request only.
      }
    }
  }
}

// ─── Phone push (status line ONLY: title + state, no chat content) ──────────

let phonePushTransport = null;

/**
 * Override the phone push transport (primarily for hermetic tests).
 * Pass `null` to restore the default transport. Returns a restore callback.
 */
export function setPhonePushTransport(transport) {
  const prev = phonePushTransport;
  phonePushTransport = typeof transport === 'function' ? transport : null;
  return () => {
    phonePushTransport = prev;
  };
}

/**
 * True when running inside automated tests (`node --test` or `VSC_TEST_HERMETIC=1`).
 * Prevents tests from ever invoking a real push helper, reading
 * user push tokens, creating Paseo terminals, or emitting Expo pushes.
 */
export function isHermeticTestRuntime() {
  return Boolean(
    process.env.VSC_TEST_HERMETIC === '1' ||
    process.env.NODE_TEST_CONTEXT ||
    process.execArgv.includes('--test')
  );
}

export const PASEO_PLUGIN_ID = 'vscode-chat-bridge';
export const PASEO_CHATS_SCREEN_ID = 'chats';
export const MAX_SESSION_URI_CHARS = 512;
export const MAX_PLUGIN_NOTIFICATION_OPEN_BYTES = 1024;
export const MAX_PLUGIN_NOTIFICATION_DATA_BYTES = 1024;

/**
 * Validate a VS Code Agent Host session URI using the exact same rules as
 * `paseo-plugin/shared/formatters.ts` (`sanitizeSessionUriParam`):
 * `ahp-session:/<non-empty, non-slash-only suffix>`, <= 512 chars,
 * no whitespace/control characters, and no Expo push tokens.
 */
export function sanitizeSessionUriParam(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SESSION_URI_CHARS) return null;
  if (!trimmed.startsWith('ahp-session:/')) return null;
  const rest = trimmed.slice('ahp-session:/'.length);
  if (!rest) return null;
  let hasNonSlash = false;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest.charCodeAt(i) !== 0x2f /* '/' */) {
      hasNonSlash = true;
      break;
    }
  }
  if (!hasNonSlash) return null;
  const expoTokenPrefix = 'Exponent' + 'PushToken[';
  if (trimmed.includes(expoTokenPrefix)) return null;
  if (/[\u0000-\u0020\u007f-\u009f\s]/.test(trimmed)) return null;
  return trimmed;
}

const ALLOWED_PUSH_REASON_MAP = new Map([
  ['input', 'input'],
  ['chatinput', 'chatInput'],
  ['needs_input', 'input'],
  ['needs input', 'input'],
  ['toolconfirmation', 'toolConfirmation'],
  ['toolauthentication', 'toolAuthentication'],
  ['stalled', 'stalled'],
  ['stalled_client_tool', 'stalled_client_tool'],
  ['interrupted', 'interrupted'],
  ['done', 'done'],
  ['error', 'error'],
  ['cancelled', 'cancelled'],
  ['disconnected', 'disconnected'],
]);

/**
 * Map any caller-provided status/kind label onto a strict allow-listed reason token
 * so arbitrary text or chat prose can never enter notification `data`.
 */
export function sanitizePushReasonTag(kind) {
  if (typeof kind !== 'string' || !kind.trim()) return 'update';
  const mapped = ALLOWED_PUSH_REASON_MAP.get(kind.trim().toLowerCase());
  return mapped || 'update';
}

/**
 * Build Paseo 0.18+ plugin notification Expo `data` payload verified against
 * Paseo 0.18.1 (`websocket-server.js` `sendPluginNotification` and client
 * `parseNotificationOpenTarget` / `openPluginNotification`). Contains ONLY
 * routing IDs (`pluginId`, `notificationId`, `screenId`, `session`, `notif`)
 * and an allow-listed `reason` tag — NEVER chat prose or tokens.
 */
export function buildPluginPushData({
  sessionUri = null,
  guideKind = null,
  notificationId = null,
  pluginId = PASEO_PLUGIN_ID,
  screenId = PASEO_CHATS_SCREEN_ID,
} = {}) {
  const rawPluginId = typeof pluginId === 'string' ? pluginId.trim() : '';
  const safePluginId =
    rawPluginId && rawPluginId.length <= 128 && !/[\u0000-\u0020\u007f-\u009f\s]/.test(rawPluginId)
      ? rawPluginId
      : PASEO_PLUGIN_ID;
  const rawScreenId = typeof screenId === 'string' ? screenId.trim() : '';
  const safeScreenId =
    rawScreenId && rawScreenId.length <= 128 && !/[\u0000-\u0020\u007f-\u009f\s]/.test(rawScreenId)
      ? rawScreenId
      : PASEO_CHATS_SCREEN_ID;
  const rawNotif = typeof notificationId === 'string' ? notificationId.trim() : '';
  let notifId =
    rawNotif && rawNotif.length <= 128 && !/[\u0000-\u0020\u007f-\u009f\s]/.test(rawNotif)
      ? rawNotif
      : `vsc-${crypto.randomUUID()}`;
  const safeSession = sanitizeSessionUriParam(sessionUri);
  const reason = sanitizePushReasonTag(guideKind);

  const buildListOpen = (targetScreenId, targetNotifId) => ({
    type: 'screen',
    screenId: targetScreenId,
    params: { list: '1', notif: targetNotifId },
  });

  let open = safeSession
    ? {
        type: 'screen',
        screenId: safeScreenId,
        params: { session: safeSession, notif: notifId },
      }
    : buildListOpen(safeScreenId, notifId);
  let data = safeSession ? { reason, session: safeSession } : { reason };

  // Enforce Paseo 0.18.1 UTF-8 byte limits (<= 1024 bytes each for open and data).
  // If either exceeds 1024 UTF-8 bytes (e.g. multi-byte UTF-8 session URI), strip
  // `session` and keep an explicit list marker + navigation key (`list: "1"`, `notif`).
  if (
    Buffer.byteLength(JSON.stringify(open), 'utf8') > MAX_PLUGIN_NOTIFICATION_OPEN_BYTES ||
    Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_PLUGIN_NOTIFICATION_DATA_BYTES
  ) {
    open = buildListOpen(safeScreenId, notifId);
    data = { reason };
    if (Buffer.byteLength(JSON.stringify(open), 'utf8') > MAX_PLUGIN_NOTIFICATION_OPEN_BYTES) {
      notifId = `vsc-${crypto.randomUUID()}`;
      open = buildListOpen(PASEO_CHATS_SCREEN_ID, notifId);
    }
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_PLUGIN_NOTIFICATION_DATA_BYTES) {
      data = { reason };
    }
  }

  return {
    kind: 'plugin',
    pluginId: safePluginId,
    notificationId: notifId,
    open,
    data,
  };
}

export function formatPushStatusLine(title, state) {
  const safeTitle = String(title || '(untitled)').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const safeState = String(state || 'done').replace(/[\r\n]+/g, ' ').trim().slice(0, 40);
  return `${safeTitle} — ${safeState}`;
}

function extractShortSessionId(sessionUri) {
  if (!sessionUri || typeof sessionUri !== 'string') return '';
  const trimmed = sessionUri.trim();
  const idx = trimmed.lastIndexOf('/');
  const raw = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8);
}

export function formatPushNotificationPrefix(prefix, sessionIdShort) {
  const safePrefix = String(prefix || '【VS Code】')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim() || '【VS Code】';
  const shortId = String(sessionIdShort || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8);
  if (!shortId || safePrefix.toLowerCase().includes(`#${shortId.toLowerCase()}`)) {
    return safePrefix;
  }
  const bracketed = /^【(.+)】$/.exec(safePrefix);
  return bracketed ? `【${bracketed[1]} · #${shortId}】` : `${safePrefix} · #${shortId}`;
}

/**
 * Resolve a privacy-preserving conversation label safe for third-party push relays
 * (Expo / APNs / FCM): NEVER returns raw VS Code conversation titles, folder paths,
 * or chat contents. Uses only an explicit user-approved alias from `ui-state.json`
 * or `config.json` (`sessionAliases`), falling back to `对话 #<shortId8>`.
 */
export function resolveSafePushSessionLabel(sessionUri) {
  const shortId = extractShortSessionId(sessionUri) || 'unknown';
  const cleanUri = typeof sessionUri === 'string' ? sessionUri.trim() : '';
  let approvedAlias = '';
  if (cleanUri && !FORBIDDEN_OBJECT_KEYS.has(cleanUri)) {
    try {
      const ui = readUiState();
      const uiAlias = ui?.sessionAliases?.[cleanUri]?.alias;
      if (typeof uiAlias === 'string' && uiAlias.trim()) {
        approvedAlias = uiAlias.trim();
      }
    } catch {
      // ignore UI state read failure
    }
    if (!approvedAlias) {
      try {
        const cfg = readConfig();
        const cfgAliases = cfg?.sessionAliases;
        if (isPlainObject(cfgAliases) && typeof cfgAliases[cleanUri] === 'string' && cfgAliases[cleanUri].trim()) {
          approvedAlias = cfgAliases[cleanUri].trim();
        }
      } catch {
        // ignore config read failure
      }
    }
  }
  if (approvedAlias) {
    const safeAlias = approvedAlias.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 28);
    if (safeAlias) {
      return `${safeAlias} (#${shortId})`;
    }
  }
  return `对话 #${shortId}`;
}

/**
 * Build a privacy-safe terminal guide displayed when tapping a phone push on
 * Paseo 0.17.4 (which opens the push detail terminal instead of a plugin screen;
 * Paseo 0.18+ taps route straight to the plugin chat screen via `kind: "plugin"`).
 * Contains ONLY sanitized title, status, optional short ID, shortest UI path into
 * the plugin, and generic CLI commands — NEVER chat prose, question text, tool
 * arguments, or push tokens.
 */
export function buildPushTerminalGuideText({ title, state, sessionIdShort = '', kind = null } = {}) {
  const safeTitle = String(title || '(untitled)').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const safeState = String(state || 'done').replace(/[\r\n]+/g, ' ').trim().slice(0, 40);
  const shortId = String(sessionIdShort || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16);
  const lowerKind = String(kind || '').trim().toLowerCase();
  const lowerState = safeState.toLowerCase();
  const isToolConfirm =
    lowerKind === 'toolconfirmation' ||
    lowerKind === 'toolauthentication' ||
    /工具调用|授权|确认/.test(safeState);
  const isInput =
    isToolConfirm ||
    lowerKind === 'input' ||
    lowerKind === 'chatinput' ||
    lowerKind === 'needs_input' ||
    lowerState.includes('needs input') ||
    /等待(?:你的)?回答|需输入|需要处理/.test(safeState);

  const lines = [
    '[VS Code 对话提醒 — 下一步操作]',
    `对话：${safeTitle}`,
    `状态：${safeState}`,
  ];
  if (shortId) {
    lines.push(`会话 ID：${shortId}`);
  }
  lines.push('');
  lines.push('最快回到插件处理：');
  if (isInput) {
    lines.push('1. 可直接点当前工作区的「VS Code 对话」标签页，或打开 Paseo 侧边栏 → 点击顶部「VS Code 对话」');
    lines.push('2. 列表顶部已置顶高亮「需输入」对话，点击「立即处理」直达');
    lines.push('   （若之前停留在其他对话，顶部会弹出切换提示；桌面端可按 Ctrl+K → 打开 VS Code 对话）');
  } else {
    lines.push('1. 可直接点当前工作区的「VS Code 对话」标签页，或打开 Paseo 侧边栏 → 点击顶部「VS Code 对话」');
    lines.push(`2. 在列表中点开「${safeTitle}」查看最新状态`);
    lines.push('   （桌面端可按 Ctrl+K → 打开 VS Code 对话）');
  }

  if (shortId) {
    lines.push('');
    lines.push('也可在此终端使用 CLI 操作（仅按 ID，本提示不含聊天正文）：');
    lines.push(`  vsc show ${shortId}`);
    if (isToolConfirm) {
      lines.push(`  vsc approve ${shortId}`);
      lines.push(`  vsc deny ${shortId}`);
    } else if (isInput) {
      lines.push(`  vsc answer ${shortId}`);
    }
  }
  lines.push('');
  lines.push('提示：手机端升级至 Paseo 0.18+ 后，点击推送将直达该对话详情页。');
  return lines.join('\n') + '\n';
}

export function writePushTerminalGuideFile(guideText, { nowMs = Date.now(), maxFiles = 20, maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  try {
    const dir = path.join(getStateDir(), 'push-notes');
    fs.mkdirSync(dir, { recursive: true });
    const fileName = `push-${nowMs}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.txt`;
    const filePath = path.join(dir, fileName);
    fs.writeFileSync(filePath, guideText, 'utf8');
    try {
      const entries = fs.readdirSync(dir)
        .filter((name) => name.startsWith('push-') && name.endsWith('.txt'))
        .map((name) => {
          const full = path.join(dir, name);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
          return { full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = 0; i < entries.length; i += 1) {
        if (i >= maxFiles || (entries[i].mtimeMs > 0 && nowMs - entries[i].mtimeMs > maxAgeMs)) {
          try { fs.rmSync(entries[i].full, { force: true }); } catch {}
        }
      }
    } catch {}
    return filePath;
  } catch {
    return null;
  }
}

export function buildPushHelperArgs({
  pushScript,
  prefix = '【VS Code】',
  cwd = null,
  guidePath = null,
  dataJson = null,
  fallbackTerminal = false,
  message,
}) {
  const args = [pushScript, '--prefix', prefix];
  if (cwd && typeof cwd === 'string' && cwd.trim()) {
    args.push('--cwd', cwd.trim());
  }
  if (guidePath && typeof guidePath === 'string' && guidePath.trim()) {
    args.push('--show-file', guidePath.trim());
  }
  if (dataJson && typeof dataJson === 'string' && dataJson.trim()) {
    args.push('--data-json', dataJson.trim());
    if (fallbackTerminal) {
      args.push('--fallback-terminal');
    }
  }
  args.push('--', message);
  return args;
}

/**
 * Classify a phone push result into an explicit delivery state so callers
 * never confuse a failed or skipped attempt with delivered or helper-queued.
 * @returns {'delivered' | 'queued' | 'skipped' | 'blocked' | 'failed'}
 */
export function classifyPushDelivery(res) {
  const status = String(res?.status || '').trim();
  const lower = status.toLowerCase();
  if (lower === 'blocked:test-runner' || lower.startsWith('blocked:')) return 'blocked';
  if (lower === 'disabled' || lower.startsWith('skipped:')) return 'skipped';
  if (lower === 'queued' || lower.startsWith('queued:')) return 'queued';
  if (res?.ok === true) return 'delivered';
  return 'failed';
}

export async function sendPhonePush({
  title,
  state,
  prefix = '【VS Code】',
  cwd,
  sessionUri = null,
  guideKind = null,
  notificationId = null,
}) {
  const message = formatPushStatusLine(title, state);
  const sessionIdShort = extractShortSessionId(sessionUri);
  const notificationPrefix = formatPushNotificationPrefix(prefix, sessionIdShort);
  const pluginData = buildPluginPushData({
    sessionUri,
    guideKind,
    notificationId,
  });
  const guideText = buildPushTerminalGuideText({
    title,
    state,
    sessionIdShort,
    kind: guideKind,
  });
  if (phonePushTransport) {
    try {
      const res = await phonePushTransport({
        title,
        state,
        prefix: notificationPrefix,
        cwd: cwd ?? null,
        message,
        sessionUri: sessionUri ?? null,
        sessionIdShort: sessionIdShort || null,
        notificationId: pluginData.notificationId,
        pluginData,
        guideText,
      });
      const status = String(res?.status || (res?.ok ? 'pushed' : 'failed'));
      const ok = Boolean(res?.ok);
      const delivery = classifyPushDelivery({ ok, status });
      return {
        ok,
        status,
        delivery,
        message: res?.message ?? message,
      };
    } catch (err) {
      const status = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status,
        delivery: 'failed',
        message,
      };
    }
  }
  if (process.env.VSC_DISABLE_PHONE_PUSH === '1') {
    return { ok: false, status: 'disabled', delivery: 'skipped', message };
  }
  if (isHermeticTestRuntime()) {
    return { ok: false, status: 'blocked:test-runner', delivery: 'blocked', message };
  }
  const pushScript = locatePushHelper();
  if (!pushScript) {
    return { ok: false, status: 'skipped:push helper not configured', delivery: 'skipped', message };
  }
  const runner = resolvePushHelperRunner(pushScript);
  if (!runner) {
    return { ok: false, status: 'skipped:python not found', delivery: 'skipped', message };
  }
  const { runnerBin, needsScriptArg, isPythonHelper } = runner;
  const guidePath = writePushTerminalGuideFile(guideText);
  const fullArgs = buildPushHelperArgs({
    pushScript,
    prefix: notificationPrefix,
    cwd,
    guidePath,
    dataJson: JSON.stringify(pluginData),
    fallbackTerminal: true,
    message,
  });
  const invokeArgs = needsScriptArg ? fullArgs : fullArgs.slice(1);
  try {
    const { stdout } = await runSilent(runnerBin, invokeArgs, {
      timeoutMs: 45000,
      env: isPythonHelper ? { PYTHONIOENCODING: 'utf-8' } : undefined,
    });
    const out = stdout.trim().split(/\r?\n/).pop() || '';
    const ok = out === 'pushed';
    const status = out || 'unknown';
    return { ok, status, delivery: classifyPushDelivery({ ok, status }), message };
  } catch (err) {
    const out = String(err?.stdout || err?.stderr || err?.message || '').trim().split(/\r?\n/).pop() || 'push failed';
    return { ok: false, status: out, delivery: 'failed', message };
  }
}
