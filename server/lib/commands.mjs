/**
 * High-level command implementations for the Paseo <-> VS Code chat bridge.
 * Designed to be called by the `vsc` CLI and imported directly by a future
 * Phase 4 Paseo plugin.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ActionType,
  AhpClient,
  BridgeError,
  buildActiveClientRemovedAction,
  buildChatIsReadChangedAction,
  buildSessionIsArchivedChangedAction,
  buildInputAnswerEntry,
  buildInputCompletedAction,
  buildModelSelection,
  buildPendingMessageRemovedAction,
  buildPendingMessageSetAction,
  buildQueuedMessagesReorderedAction,
  buildSessionIsReadChangedAction,
  buildSessionTitleChangedAction,
  buildToolCallConfirmAction,
  checkProtocolVersion,
  classifyStatus,
  DEFAULT_MODEL_ID,
  DEFAULT_THINKING_LEVEL,
  discoverEndpoints,
  extractModelThinkingLevels,
  extractModelThinkingPresentation,
  fetchChatTurnWindow,
  findHostDefaultEligibleModel,
  fsPathToVscodeUri,
  indexStandaloneRoutingTierParents,
  isModelEligible,
  isStatusActive,
  NO_RUNNING_HOST_MESSAGE,
  normalizeDirKey,
  pathBasenameCrossPlatform,
  requireEndpoint,
  ROOT_CHANNEL,
  SessionStatus,
  supportsChatReadState,
  validateModelPolicy,
  vscodeUriToFsPath,
} from './protocol.mjs';
import {
  beginInFlightReadMutation,
  forgetSentTurnSelection,
  getBlockedModels,
  getCodeVersion,
  getConfigPath,
  getInFlightReadMutation,
  getLatestReadMutationSeq,
  readConfig,
  readLastLs,
  readUiState,
  reconcileSentTurnSelectionsForSnapshot,
  reconcileHostPinStateOverrides,
  reconcileHostReadStateOverride,
  rememberSentTurnSelection,
  resolveSentTurnSelection,
  resolveStoredSessionPinState,
  resolveSafePushSessionLabel,
  runCodeAgentPs,
  runCodeAgentStop,
  sanitizeSessionUriParam,
  sendPhonePush,
  spawnCodeAgentLogs,
  syncVscodeAgentSessionPinned,
  updateUiState,
  writeConfig,
  writeLastLs,
} from './runtime.mjs';
import {
  lookupBatchSessionChatsReadOnly,
  lookupSessionChatsReadOnly,
  readSdkTranscript,
  readVscodeAgentPinnedSessionsReadOnly,
  selectSessionChatRowForTranscript,
  stripPowerShellHereStrings,
} from './store.mjs';
import { enrichSessionContentActivity } from './session-recency.mjs';
import {
  folderLabelForSession,
  formatCreatedChat,
  formatFolderList,
  formatModelList,
  formatSessionDetail,
  formatSessionList,
  formatTailAction,
  formatTailHeader,
  formatTailText,
  fullFolderForSession,
  normalizeAhpTurn,
  orderSessionsForList,
  outputContext,
  resolveTurnSelection,
  truncateWidth,
} from './format.mjs';
import { resolveSessionRef } from './ref.mjs';
import { inspectGitWorkspaceFolder } from './workspaces.mjs';

const DEFAULT_PROVIDER = 'copilotcli';
const DEFAULT_LS_LIMIT = 15;

export function extractModelSelectionThinking(modelSelection) {
  return modelSelection?.config?.thinkingLevel ||
    modelSelection?.config?.reasoningEffort ||
    modelSelection?.config?.tier ||
    modelSelection?.config?.autoTier ||
    null;
}

export function extractModelSelectionThinkingSource(modelSelection) {
  const config = modelSelection?.config;
  const raw =
    config?.['vscode.modelConfiguration.thinkingLevel.source'] ||
    config?.['vscode.modelConfiguration.reasoningEffort.source'] ||
    config?.['vscode.modelConfiguration.tier.source'] ||
    config?.['vscode.modelConfiguration.autoTier.source'] ||
    null;
  if (raw === 'default') return 'default';
  if (raw === 'explicit') return 'explicit';
  return 'host_unexposed';
}

export function extractCurrentSessionModelSelection(sessionState, chatUri) {
  if (!chatUri) return null;
  const configuration =
    sessionState?.config?.values?.['vscode.modelConfiguration'];
  const current =
    configuration &&
    typeof configuration === 'object' &&
    configuration[chatUri] &&
    typeof configuration[chatUri] === 'object'
      ? configuration[chatUri].current
      : null;
  if (
    !current ||
    typeof current !== 'object' ||
    typeof current.id !== 'string' ||
    !current.id.trim()
  ) {
    return null;
  }
  return current;
}

function canonicalModelIdentity(model) {
  return typeof model === 'string'
    ? model.trim().toLowerCase().replace(/^customendpoint\//, '')
    : '';
}

function isRouterModel(model, availableModels) {
  const id = typeof model === 'string' ? model.trim().toLowerCase() : '';
  const selected = availableModels.find((entry) => entry.id.toLowerCase() === id);
  if (selected?._meta?.byokModelIdentifier) return false;
  if (/^(?:auto|fusion(?:-high|-max)?)$/.test(id)) return true;
  if (
    selected &&
    extractModelThinkingPresentation(selected).kind === 'routing' &&
    /^(?:github\s+)?copilot\s+fusion$/i.test((selected.name || '').trim())
  ) return true;
  const parentId = indexStandaloneRoutingTierParents(availableModels).get(id);
  const parent = availableModels.find((entry) => entry.id === parentId);
  return Boolean(
    parent &&
    extractModelThinkingPresentation(parent).kind === 'routing' &&
    /^(?:github\s+)?copilot\s+fusion$/i.test((parent.name || '').trim())
  );
}

function assertSteeringSelectionMatchesRunningTurn(sessionUri, chatUri, activeTurn, modelSelection, availableModels) {
  if (!activeTurn) {
    throw new BridgeError(
      '无法确认当前轮使用的模型，插队不能保证切换模型。请改为排队，或等待当前轮结束后发送；草稿未发送。',
      { code: 'STEER_MODEL_UNCONFIRMED' },
    );
  }
  const raw = normalizeAhpTurn(activeTurn, { active: true });
  const recorded = applySentTurnSelectionProvenance(sessionUri, raw, chatUri);
  const current = resolveTurnSelection(recorded);
  if (!recorded.requestedModel || !current.model) {
    throw new BridgeError(
      '无法确认当前轮选择的模型和档位。请改为排队，或等待当前轮结束后发送；草稿未发送。',
      { code: 'STEER_MODEL_UNCONFIRMED' },
    );
  }
  const actual = raw.usage?.model || null;
  const actualDiffers = actual && current.model && !isRouterModel(current.model, availableModels) &&
    canonicalModelIdentity(actual) !== canonicalModelIdentity(current.model);
  if (actualDiffers) {
    throw new BridgeError(
      '当前轮的实际模型与所选模型不一致，无法确认插队档位。请改为排队，或等待当前轮结束后发送；草稿未发送。',
      { code: 'STEER_MODEL_UNCONFIRMED' },
    );
  }
  const selectedThinking = extractModelSelectionThinking(modelSelection);
  if (
    canonicalModelIdentity(current.model) !== canonicalModelIdentity(modelSelection?.id) ||
    (current.thinking || null) !== (selectedThinking || null)
  ) {
    throw new BridgeError(
      '插队只能使用当前轮的模型和档位，不能在运行中切换。请改为排队，或等待当前轮结束后发送；草稿未发送。',
      { code: 'STEER_MODEL_MISMATCH' },
    );
  }
}

export function applySentTurnSelectionProvenance(sessionUri, turn, chatUri = null) {
  const recorded = resolveSentTurnSelection({
    sessionUri,
    chatUri,
    turnId: turn?.id,
    turnStartedAt: turn?.startedAt,
    userText: turn?.userText ?? turn?.message?.text,
  });
  if (!recorded) return turn;
  const sameHostModel = !recorded.model ||
    (turn.requestedModel && recorded.model.toLowerCase() === turn.requestedModel.toLowerCase());
  const hostThinking = sameHostModel ? turn.requestedThinking : null;
  return {
    ...turn,
    requestedModel: recorded.model || turn.requestedModel || null,
    requestedThinking: recorded.thinking || hostThinking || null,
    requestedThinkingSource: recorded.thinking
      ? (recorded.thinkingExplicit ? 'explicit' : 'default')
      : hostThinking ? turn.requestedThinkingSource : undefined,
    thinking: sameHostModel ? turn.thinking : null,
    thinkingSource: sameHostModel ? turn.thinkingSource : 'host_unexposed',
  };
}

// ─── Shared host & version-drift helper ─────────────────────────────────────

export async function connectWithVersionCheck({
  requireKnownForWrite = false,
  initialSubscriptions = [ROOT_CHANNEL],
  endpointOptions = {},
  includeCodeVersion = true,
} = {}) {
  const endpoints = discoverEndpoints(endpointOptions);
  if (endpoints.length === 0) {
    throw new BridgeError(NO_RUNNING_HOST_MESSAGE, { code: 'NO_RUNNING_HOST', exitCode: 1 });
  }

  let codeVersionLoaded = false;
  let codeVersion = null;
  const ensureCodeVersion = async () => {
    if (!codeVersionLoaded) {
      codeVersionLoaded = true;
      codeVersion = await getCodeVersion();
    }
    return codeVersion;
  };
  if (includeCodeVersion) {
    await ensureCodeVersion();
  }

  let firstTransportError = null;
  let fallbackCandidate = null;

  for (const endpoint of endpoints) {
    const versionCheck = checkProtocolVersion(endpoint.protocolVersion);
    if (!versionCheck.known) {
      await ensureCodeVersion();
      if (requireKnownForWrite) {
        const codeVerStr = codeVersion ? `VS Code ${codeVersion.version}` : 'VS Code';
        const driftErr = new BridgeError(
          `Refused write command: ${codeVerStr} reports ${versionCheck.reason}`,
          { code: 'PROTOCOL_VERSION_DRIFT', exitCode: 1 }
        );
        if (!firstTransportError) firstTransportError = driftErr;
        continue;
      }
      if (!fallbackCandidate) {
        fallbackCandidate = {
          codeVersion,
          endpoint,
          versionCheck,
          client: null,
          fallback: true,
        };
      }
      continue;
    }

    let client = null;
    try {
      client = await AhpClient.connect(endpoint, { initialSubscriptions });
    } catch (err) {
      if (!firstTransportError) firstTransportError = err;
      continue;
    }

    // Also validate negotiated protocolVersion from initialize response
    const negotiated = client.initResult?.protocolVersion || endpoint.protocolVersion;
    const negCheck = checkProtocolVersion(negotiated);
    if (!negCheck.known && requireKnownForWrite) {
      client.close();
      const driftErr = new BridgeError(
        `Refused write command: negotiated ${negCheck.reason}`,
        { code: 'PROTOCOL_VERSION_DRIFT', exitCode: 1 }
      );
      if (!firstTransportError) firstTransportError = driftErr;
      continue;
    }

    return {
      codeVersion,
      endpoint,
      versionCheck: negCheck,
      client,
      fallback: !negCheck.known,
    };
  }

  if (fallbackCandidate) return fallbackCandidate;
  throw firstTransportError || new BridgeError(NO_RUNNING_HOST_MESSAGE, { code: 'NO_RUNNING_HOST', exitCode: 1 });
}

async function fetchAllSessions(ctx) {
  if (ctx.client && !ctx.fallback) {
    return ctx.client.listSessions();
  }
  return runCodeAgentPs({ all: true });
}

function readPromptOption({ prompt, promptFile }) {
  if (prompt !== undefined && promptFile !== undefined) {
    throw new BridgeError('Specify either --prompt or --prompt-file, not both.', { code: 'INVALID_ARGS' });
  }
  if (promptFile !== undefined) {
    if (promptFile === '-') {
      const text = fs.readFileSync(0, 'utf8');
      if (!text.trim()) throw new BridgeError('Prompt from stdin is empty.', { code: 'EMPTY_PROMPT' });
      return text;
    }
    if (!fs.existsSync(promptFile)) {
      throw new BridgeError(`Prompt file not found: ${promptFile}`, { code: 'FILE_NOT_FOUND' });
    }
    const text = fs.readFileSync(promptFile, 'utf8');
    if (!text.trim()) throw new BridgeError(`Prompt file is empty: ${promptFile}`, { code: 'EMPTY_PROMPT' });
    return text;
  }
  if (typeof prompt === 'string' && prompt.trim()) {
    return prompt;
  }
  throw new BridgeError('Prompt is required (use --prompt TEXT or --prompt-file FILE).', { code: 'PROMPT_REQUIRED' });
}

function isRawSessionOngoing(s) {
  if (isStatusActive(s.status)) return true;
  if (Array.isArray(s.chats)) {
    for (const c of s.chats) {
      if (((c?.status ?? 0) & SessionStatus.IsArchived) !== 0) continue;
      if (isStatusActive(c?.status)) return true;
    }
  }
  return false;
}

function buildAhpImageAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  return attachments.slice(0, 4).map((item) => ({
    type: 'blob',
    displayName: String(item?.displayName || 'image').slice(0, 256),
    mimeType: String(item?.mimeType || 'image/png').slice(0, 128),
    data: String(item?.dataBase64 || ''),
  }));
}

function appendImageFileReferences(prompt, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return prompt;
  const refs = attachments
    .map((item) => (typeof item?.path === 'string' ? item.path.trim() : ''))
    .filter(Boolean)
    .slice(0, 4);
  if (refs.length === 0) return prompt;
  return `${prompt}\n\nAttached images:\n${refs.map((item) => `- \`${item}\``).join('\n')}`;
}

function resolveStoredSessionIsRead(
  sessionUri,
  statusBits,
  modifiedAt,
  uiState = null,
  { authoritativeHost = false } = {},
) {
  const inFlight = typeof sessionUri === 'string' ? getInFlightReadMutation(sessionUri) : null;
  if (inFlight) {
    return inFlight.targetIsRead;
  }
  const bits = Number(statusBits) || 0;
  const hostIsRead = bits === 0 ? true : (bits & SessionStatus.IsRead) !== 0;
  const overrides = uiState?.readStateOverrides;
  const ov = overrides && typeof sessionUri === 'string' ? overrides[sessionUri] : null;
  if (!ov) return hostIsRead;
  if (hostIsRead === ov.isRead) return ov.isRead;
  const modMs = modifiedAt ? Date.parse(modifiedAt) : NaN;
  const refHostMs = ov.hostModifiedAt ? Date.parse(ov.hostModifiedAt) : NaN;
  const ovUpdatedMs = ov.updatedAt ? Date.parse(ov.updatedAt) : NaN;
  const revisionRefs = [refHostMs, ovUpdatedMs].filter(Number.isFinite);
  const revisionAdvanced =
    Number.isFinite(modMs) &&
    revisionRefs.length > 0 &&
    modMs > Math.max(...revisionRefs) + 1000;
  if (ov.isRead === false && hostIsRead === true && !revisionAdvanced) {
    return false;
  }
  if (authoritativeHost && ov.hostAcked === true) {
    reconcileHostReadStateOverride(sessionUri, hostIsRead, modifiedAt);
    return hostIsRead;
  }
  if (!Number.isFinite(modMs)) return ov.isRead;
  if (Number.isFinite(refHostMs) && modMs <= refHostMs + 1000) return ov.isRead;
  if (Number.isFinite(ovUpdatedMs) && modMs <= ovUpdatedMs + 1000) return ov.isRead;
  if (authoritativeHost) {
    reconcileHostReadStateOverride(sessionUri, hostIsRead, modifiedAt);
  }
  return hostIsRead;
}

function filterSessions(
  sessions,
  {
    active = false,
    unread = false,
    archived = false,
    includeArchived = false,
    cwd,
    authoritativeHost = false,
  } = {},
  uiState = null,
) {
  let out = sessions;
  if (archived) {
    out = out.filter((s) => ((Number(s.status) || 0) & SessionStatus.IsArchived) !== 0);
  } else if (!includeArchived) {
    out = out.filter((s) => ((Number(s.status) || 0) & SessionStatus.IsArchived) === 0);
  }
  if (active) {
    out = out.filter((s) => isRawSessionOngoing(s));
  }
  if (unread) {
    const state = uiState || readUiState();
    out = out.filter(
      (s) =>
        !resolveStoredSessionIsRead(s.resource, s.status, s.modifiedAt, state, {
          authoritativeHost,
        }),
    );
  }
  if (cwd) {
    const hasSep = /[\\/]/.test(cwd);
    const targetNorm = hasSep ? normalizeDirKey(cwd) : cwd.toLowerCase();
    out = out.filter((s) => {
      if (s._meta?.workspaceless) return false;
      const wds = s.workingDirectories || [];
      return wds.some((wd) => {
        if (hasSep) return normalizeDirKey(wd) === targetNorm;
        const base = pathBasenameCrossPlatform(vscodeUriToFsPath(wd)).toLowerCase();
        return base === targetNorm || base.includes(targetNorm);
      });
    });
  }
  return out;
}

// ─── `vsc ls` & reusable session-list API ───────────────────────────────────

export function serializeSessionSummary(s, index = 0, uiState = null, { authoritativeHost = false } = {}) {
  const st = classifyStatus(s.status);
  const isRead = resolveStoredSessionIsRead(s.resource, s.status, s.modifiedAt, uiState, {
    authoritativeHost,
  });
  const pinOverride = uiState?.pinStateOverrides?.[s.resource] ?? null;
  const isPinned = pinOverride ? pinOverride.isPinned : Boolean(s.isPinned);
  return {
    index: index + 1,
    resource: s.resource,
    defaultChat: s.defaultChat || null,
    title: s.title || '',
    provider: s.provider,
    status: s.status,
    statusLabel: st.word,
    active: isRawSessionOngoing(s),
    isRead,
    isArchived: st.isArchived,
    isPinned,
    pinSource: pinOverride
      ? pinOverride.hostSynced === true
        ? 'vscode'
        : 'local'
      : Boolean(s.isPinned)
        ? 'vscode'
        : null,
    folder: fullFolderForSession(s),
    folderName: folderLabelForSession(s) || null,
    workspaceless: Boolean(s._meta?.workspaceless),
    workingDirectories: s.workingDirectories || [],
    chatCount: (s.chats || []).length,
    chats: s.chats || [],
    model: s._meta?.['vscode.promptCache']?.modelId || null,
    external: Boolean(s._meta?.['vscode.external']),
    createdAt: s.createdAt,
    modifiedAt: s.modifiedAt,
    contentActivityAt: s.contentActivityAt ?? null,
  };
}

export async function enrichSessionSummaryModels(
  sessions,
  { rowsBySession, dbPath, allowPythonFallback = true } = {},
) {
  const missing = sessions.filter((session) => !session.model);
  if (missing.length === 0) return sessions;
  const rows = rowsBySession || await lookupBatchSessionChatsReadOnly(
    missing.map((session) => session.resource),
    { ...(dbPath ? { dbPath } : {}), allowPythonFallback },
  );
  return sessions.map((session) => {
    if (session.model) return session;
    const candidates = rows.get(session.resource) || [];
    const primary = session.defaultChat
      ? candidates.find((row) => row.chatUri === session.defaultChat && !row.parentChat)
      : candidates.find((row) => row.chatOrder === 0 && !row.parentChat);
    if (typeof primary?.modelId !== 'string' || !primary.modelId.trim()) return session;
    return { ...session, model: primary.modelId.trim(), modelSource: 'stored' };
  });
}

export async function fetchBridgeSessions(opts = {}) {
  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: false,
    initialSubscriptions: [],
    endpointOptions: opts.endpointOptions || {},
  });
  try {
    const hostPinnedSessions = readVscodeAgentPinnedSessionsReadOnly();
    reconcileHostPinStateOverrides(hostPinnedSessions);
    const uiState = readUiState();
    const allSessions = (await fetchAllSessions(ctx)).map((session) => {
      const pinState = resolveStoredSessionPinState(
        session.resource,
        hostPinnedSessions,
        uiState,
      );
      return {
        ...session,
        isPinned: pinState.isPinned,
        pinSource: pinState.pinSource,
      };
    });
    const authoritativeHost = !ctx.fallback;
    const filtered = orderSessionsForList(
      filterSessions(
        allSessions,
        {
          active: opts.active,
          unread: opts.unread,
          archived: opts.archived,
          includeArchived: opts.includeArchived,
          cwd: opts.cwd,
          authoritativeHost,
        },
        uiState,
      ),
      { prioritizePinned: opts.prioritizePinned !== false },
    );
    const limit = opts.all ? filtered.length : (opts.limit || DEFAULT_LS_LIMIT);
    let shown = filtered.slice(0, limit);
    if (opts.updateLastLs && shown.length > 0) {
      writeLastLs(shown);
    }
    let sessions = await enrichSessionSummaryModels(
      shown.map((s, i) => serializeSessionSummary(s, i, uiState, { authoritativeHost })),
    );
    if (shown.length > 0 && opts.includeContentActivity !== false) {
      sessions = await enrichSessionContentActivity(sessions);
      sessions = orderSessionsForList(sessions, {
        prioritizePinned: opts.prioritizePinned !== false,
      })
        .map((session, index) => ({ ...session, index: index + 1 }));
      shown = sessions.map((session) =>
        shown.find((candidate) => candidate.resource === session.resource) ?? null
      ).filter(Boolean);
    }
    return {
      codeVersion: ctx.codeVersion?.version || null,
      protocolVersion: ctx.endpoint.protocolVersion,
      fallback: ctx.fallback,
      versionWarning: ctx.fallback ? ctx.versionCheck.reason : null,
      count: shown.length,
      totalCount: filtered.length,
      sessions,
      rawShown: shown,
    };
  } finally {
    ctx.client?.close();
  }
}

export async function cmdLs(opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const res = await fetchBridgeSessions({ ...opts, updateLastLs: true });
  if (res.fallback && !opts.json && res.versionWarning) {
    io.stderr.write(`Warning: ${res.versionWarning}\n`);
  }
  if (opts.json) {
    const payload = {
      codeVersion: res.codeVersion,
      protocolVersion: res.protocolVersion,
      count: res.count,
      totalCount: res.totalCount,
      sessions: res.sessions,
    };
    io.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return 0;
  }

  io.stdout.write(formatSessionList(res.rawShown, {
    totalCount: res.totalCount,
    ...outputContext(io.stdout, { width: opts.width }),
  }) + '\n');
  return 0;
}

// ─── `vsc show REF` ─────────────────────────────────────────────────────────

function selectChatFromSession(sessionChats, defaultChat, explicitChatRef) {
  if (!explicitChatRef) {
    return defaultChat || sessionChats?.[0]?.resource || null;
  }
  const q = String(explicitChatRef).trim();
  if (/^\d+$/.test(q)) {
    const idx = Number(q);
    if (idx >= 1 && idx <= (sessionChats?.length || 0)) {
      return sessionChats[idx - 1].resource;
    }
    throw new BridgeError(`Chat index ${idx} out of range (session has ${sessionChats?.length || 0} chats).`, {
      code: 'CHAT_NOT_FOUND',
    });
  }
  const exact = (sessionChats || []).find((c) => c.resource === q);
  if (exact) return exact.resource;
  const qLower = q.toLowerCase();
  const matches = (sessionChats || []).filter((c) => {
    const id = c.resource.split('/').pop().toLowerCase();
    return id.startsWith(qLower) || (c.title || '').toLowerCase().includes(qLower);
  });
  if (matches.length === 1) return matches[0].resource;
  if (matches.length > 1) {
    throw new BridgeError(`Ambiguous --chat "${q}" matches ${matches.length} chats in this session.`, {
      code: 'CHAT_AMBIGUOUS',
    });
  }
  throw new BridgeError(`Chat "${q}" not found in this session.`, { code: 'CHAT_NOT_FOUND' });
}

/**
 * Collect pending interactive input requests (`chatInput`, `toolConfirmation`,
 * `toolAuthentication`, etc.) from both `SessionState.inputNeeded` and
 * `ChatState.activeTurn.responseParts`, deduplicated by request/tool ID.
 */
export function collectPendingInputs(sessState, chatState, fallbackChatUri = null) {
  const out = [];
  const seenChatInputIds = new Set();
  const seenToolCallIds = new Set();

  for (const raw of sessState?.inputNeeded || []) {
    if (!raw || typeof raw !== 'object' || raw.kind === 'toolClientExecution') continue;
    out.push(raw);
    if (raw.kind === 'chatInput' && raw.request?.id) {
      seenChatInputIds.add(raw.request.id);
    } else if (raw.kind === 'toolConfirmation' && raw.toolCall?.toolCallId) {
      seenToolCallIds.add(raw.toolCall.toolCallId);
    }
  }

  const activeTurn = chatState?.activeTurn;
  if (activeTurn && Array.isArray(activeTurn.responseParts)) {
    for (const part of activeTurn.responseParts) {
      if (part?.kind === 'inputRequest' && !part.response && part.request) {
        const reqId = part.request.id || `active-input-${out.length}`;
        if (!seenChatInputIds.has(reqId)) {
          seenChatInputIds.add(reqId);
          out.push({
            id: `chatInput:${fallbackChatUri || ''}:${reqId}`,
            kind: 'chatInput',
            chat: fallbackChatUri,
            request: { ...part.request, id: reqId },
          });
        }
      } else if (
        part?.kind === 'toolCall' &&
        part.toolCall &&
        (part.toolCall.status === 'pending-confirmation' || part.toolCall.status === 'pending-result-confirmation')
      ) {
        const tcId = part.toolCall.toolCallId;
        if (tcId && !seenToolCallIds.has(tcId)) {
          seenToolCallIds.add(tcId);
          out.push({
            id: `toolConfirmation:${fallbackChatUri || ''}:${activeTurn.id || ''}:${tcId}`,
            kind: 'toolConfirmation',
            chat: fallbackChatUri,
            turnId: activeTurn.id || null,
            toolCall: part.toolCall,
          });
        }
      }
    }
  }

  return out;
}

export function extractPendingMessages(chatState) {
  const out = [];
  const seen = new Set();
  const pushOne = (pm, fallbackKind) => {
    if (!pm || typeof pm !== 'object' || typeof pm.id !== 'string' || !pm.id) return;
    // VS Code can mirror the steering message into queuedMessages; list each id once.
    if (seen.has(pm.id)) return;
    seen.add(pm.id);
    const text = typeof pm.message?.text === 'string' ? pm.message.text : '';
    const kind = pm.kind === 'steering' || pm.kind === 'queued' ? pm.kind : fallbackKind;
    const model = pm.message?.model?.id || null;
    const rawThinking =
      (typeof pm.message?.model?.config?.thinkingLevel === 'string' && pm.message.model.config.thinkingLevel.trim()) ||
      (typeof pm.message?.model?.config?.reasoningEffort === 'string' && pm.message.model.config.reasoningEffort.trim()) ||
      (typeof pm.message?.model?.config?.tier === 'string' && pm.message.model.config.tier.trim()) ||
      (typeof pm.message?.model?.config?.autoTier === 'string' && pm.message.model.config.autoTier.trim()) ||
      null;
    const thinking = rawThinking ? rawThinking.trim().toLowerCase() : null;
    out.push({ id: pm.id, kind, text, model, thinking });
  };
  if (chatState?.steeringMessage) pushOne(chatState.steeringMessage, 'steering');
  if (Array.isArray(chatState?.queuedMessages)) {
    for (const pm of chatState.queuedMessages) pushOne(pm, 'queued');
  }
  return out;
}

export function extractBackgroundWork(chatState) {
  const rawList = Array.isArray(chatState?.backgroundWork) ? chatState.backgroundWork : [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
    const kind = typeof item.kind === 'string' && item.kind.trim() ? item.kind.trim() : 'background';
    const key = id || `${kind}:${out.length}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const meta = item._meta && typeof item._meta === 'object' ? item._meta : null;
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 200) : null;
    let command = null;
    if (typeof item.command === 'string' && item.command.trim()) {
      let rawCmd = item.command.trim();
      if (rawCmd.length > 2000) {
        const stripped = stripPowerShellHereStrings(rawCmd).trim();
        if (stripped) rawCmd = stripped;
      }
      command = rawCmd.length > 2000 ? `${rawCmd.slice(0, 1200)}\n...\n${rawCmd.slice(-795)}` : rawCmd;
    }
    const startedAt = typeof item.startedAt === 'string' && item.startedAt.trim() ? item.startedAt.trim() : null;
    const shellId = typeof meta?.['vscode.copilot.shellId'] === 'string' && meta['vscode.copilot.shellId'].trim()
      ? meta['vscode.copilot.shellId'].trim()
      : null;
    const attachment = typeof meta?.['vscode.copilot.shellAttachment'] === 'string' && meta['vscode.copilot.shellAttachment'].trim()
      ? meta['vscode.copilot.shellAttachment'].trim()
      : null;
    out.push({
      id: id || key,
      kind,
      label,
      command,
      startedAt,
      shellId,
      attachment,
    });
  }
  return out;
}

export function resolveOptionalConfigThinking(resolvedModel, explicitThinking, configDefaultThinking, availableModels) {
  if (explicitThinking) return explicitThinking;
  if (!configDefaultThinking) return null;
  const entry = Array.isArray(availableModels) ? availableModels.find((m) => m.id === resolvedModel) : null;
  const allowed = extractModelThinkingLevels(entry);
  const level = String(configDefaultThinking).trim().toLowerCase();
  if (allowed.includes(level)) return level;
  return null;
}

export async function fetchSessionDetail(ref, opts = {}) {
  const maxTurns = Number.isInteger(opts.turns) && opts.turns > 0 ? opts.turns : 5;
  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: false,
    initialSubscriptions: [],
    endpointOptions: opts.endpointOptions || {},
  });
  try {
    const sessions = await enrichSessionContentActivity(await fetchAllSessions(ctx));
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;

    let detail = {
      resource: summary.resource,
      defaultChat: summary.defaultChat || null,
      chatUri: resolved.chatUri || summary.defaultChat || summary.chats?.[0]?.resource || null,
      title: summary.title || '',
      provider: summary.provider,
      status: summary.status,
      statusLabel: classifyStatus(summary.status).word,
      folder: fullFolderForSession(summary),
      workspaceless: Boolean(summary._meta?.workspaceless),
      model: summary._meta?.['vscode.promptCache']?.modelId || null,
      thinking: null,
      thinkingSource: 'host_unexposed',
      modifiedAt: summary.modifiedAt,
      sessionModifiedAt: summary.modifiedAt || null,
      createdAt: summary.createdAt,
      chats: summary.chats || [],
      activeClients: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [],
      turns: [],
      totalTurns: 0,
      turnOffset: 0,
      historyHasMore: false,
      historyLoadError: null,
      source: ctx.fallback ? 'fallback' : 'ahp',
    };

    if (ctx.client && !ctx.fallback) {
      const sessSub = await ctx.client.subscribe(summary.resource);
      const sessState = sessSub?.snapshot?.state;
      if (sessState) {
        if (sessState.title) detail.title = sessState.title;
        if (sessState.defaultChat) detail.defaultChat = sessState.defaultChat;
        if (typeof sessState.status === 'number') {
          detail.status = sessState.status;
          detail.statusLabel = classifyStatus(sessState.status).word;
        }
        if (Array.isArray(sessState.chats) && sessState.chats.length > 0) {
          detail.chats = sessState.chats;
        }
        if (Array.isArray(sessState.activeClients)) {
          detail.activeClients = sessState.activeClients.map((c) => ({
            clientId: String(c?.clientId || ''),
            toolsCount: Array.isArray(c?.tools) ? c.tools.length : 0,
          })).filter((c) => c.clientId);
        }
        if (Array.isArray(sessState.inputNeeded)) {
          detail.inputNeeded = sessState.inputNeeded.filter((r) => r.kind !== 'toolClientExecution');
        }
        const targetChat = selectChatFromSession(
          detail.chats,
          resolved.chatUri || sessState.defaultChat || summary.defaultChat,
          opts.chat
        );
        detail.chatUri = targetChat;

        if (targetChat) {
          const chatSub = await ctx.client.subscribe(targetChat, { view: { turns: maxTurns } });
          let chatState = chatSub?.snapshot?.state;
          detail.inputNeeded = collectPendingInputs(sessState, chatState, targetChat);
          if (chatState) {
            const paged = await fetchChatTurnWindow(
              ctx.client,
              targetChat,
              chatState,
              maxTurns
            );
            chatState = paged.state;
            detail.historyHasMore = paged.historyHasMore;
            detail.historyLoadError = paged.historyLoadError;
            detail.pendingMessages = extractPendingMessages(chatState);
            detail.backgroundWork = extractBackgroundWork(chatState);
            if (chatState.modifiedAt) detail.modifiedAt = chatState.modifiedAt;
            const allRawTurns = Array.isArray(chatState.turns) ? chatState.turns : [];
            reconcileSentTurnSelectionsForSnapshot({
              sessionUri: summary.resource,
              chatUri: targetChat,
              chatState,
              maxTurns,
            });
            const rawTurns = allRawTurns.slice(-maxTurns);
            const normalized = rawTurns.map((t) =>
              applySentTurnSelectionProvenance(
                summary.resource,
                normalizeAhpTurn(t, { active: false }),
                targetChat,
              )
            );
            if (chatState.activeTurn) {
              normalized.push(
                applySentTurnSelectionProvenance(
                  summary.resource,
                  normalizeAhpTurn(chatState.activeTurn, { active: true }),
                  targetChat,
                ),
              );
            }
            const activeCount = chatState.activeTurn ? 1 : 0;
            const hostTotal =
              typeof chatState.totalTurns === 'number'
                ? chatState.totalTurns
                : typeof chatState.totalTurnCount === 'number'
                  ? chatState.totalTurnCount
                  : typeof chatState.turnCount === 'number'
                    ? chatState.turnCount
                    : null;
            const totalTurns = Math.max(
              hostTotal ?? 0,
              paged.knownTurnCount + activeCount + (
                chatState.turnsNextCursor ? 1 : 0
              ),
              normalized.length
            );
            const hostOffset =
              typeof chatState.turnOffset === 'number'
                ? chatState.turnOffset
                : typeof chatState.turnsOffset === 'number'
                  ? chatState.turnsOffset
                  : null;
            detail.turns = normalized;
            detail.totalTurns = totalTurns;
            detail.turnOffset = hostOffset !== null ? Math.max(0, hostOffset) : Math.max(0, totalTurns - normalized.length);
            const sessionModelSelection = extractCurrentSessionModelSelection(
              sessState,
              targetChat,
            );
            for (let i = normalized.length - 1; i >= 0; i--) {
              const selection = resolveTurnSelection(normalized[i]);
              if (selection.model) {
                detail.model = selection.model;
                const sessionThinking =
                  sessionModelSelection?.id &&
                  canonicalModelIdentity(sessionModelSelection.id) ===
                    canonicalModelIdentity(selection.model)
                    ? extractModelSelectionThinking(sessionModelSelection)
                    : null;
                detail.thinking = selection.thinking || sessionThinking || null;
                detail.thinkingSource =
                  selection.thinking
                    ? selection.thinkingSource
                    : sessionThinking
                      ? extractModelSelectionThinkingSource(sessionModelSelection)
                      : selection.thinkingSource;
                break;
              }
            }
          }
          ctx.client.unsubscribe(targetChat);
        }
      }
      ctx.client.unsubscribe(summary.resource);
    }

    // Fallback or model enrichment via strictly read-only agent-host.db + events.jsonl
    if (ctx.fallback || detail.turns.length === 0 || !detail.model) {
      const dbRows = await lookupSessionChatsReadOnly(summary.resource);
      if (dbRows.length > 0) {
        const primaryRow = selectSessionChatRowForTranscript(
          dbRows,
          detail.chatUri,
          detail.defaultChat
        );
        if (primaryRow) {
          if (!detail.model && primaryRow.modelId) {
            detail.model = primaryRow.modelId;
            detail.thinking = null;
            detail.thinkingSource = 'host_unexposed';
          }
          if (ctx.fallback || detail.turns.length === 0) {
            const transcript = readSdkTranscript(primaryRow.sdkSessionId, { maxTurns });
            if (transcript) {
              if (!detail.model && transcript.model) {
                detail.model = transcript.model;
                detail.thinking = transcript.thinking ?? null;
                detail.thinkingSource = transcript.thinkingSource ?? 'host_unexposed';
              }
              if (detail.turns.length === 0 && transcript.turns.length > 0) {
                detail.turns = transcript.turns.map((turn) =>
                  applySentTurnSelectionProvenance(summary.resource, turn, targetChat)
                );
                detail.totalTurns = typeof transcript.totalTurns === 'number'
                  ? Math.max(transcript.totalTurns, transcript.turns.length)
                  : transcript.turns.length;
                detail.turnOffset = Math.max(0, detail.totalTurns - transcript.turns.length);
                detail.historyHasMore = false;
                detail.historyLoadError = null;
                detail.source = 'events.jsonl';
                for (let i = detail.turns.length - 1; i >= 0; i--) {
                  const selection = resolveTurnSelection(detail.turns[i]);
                  if (selection.model) {
                    detail.model = selection.model;
                    detail.thinking = selection.thinking;
                    detail.thinkingSource = selection.thinkingSource;
                    break;
                  }
                }
              }
            }
          }
        }
      }
    }

    const authoritativeHost = !ctx.fallback;
    const hostPinnedSessions = readVscodeAgentPinnedSessionsReadOnly();
    reconcileHostPinStateOverrides(hostPinnedSessions);
    const uiState = readUiState();
    const pinState = resolveStoredSessionPinState(
      detail.resource,
      hostPinnedSessions,
      uiState,
    );
    detail.isPinned = pinState.isPinned;
    detail.pinSource = pinState.pinSource;
    return {
      detail,
      sessions: sessions.map((s, i) =>
        serializeSessionSummary(
          {
            ...s,
            isPinned: hostPinnedSessions.has(s.resource),
          },
          i,
          uiState,
          { authoritativeHost },
        ),
      ),
      fallback: ctx.fallback,
      versionWarning: ctx.fallback ? ctx.versionCheck.reason : null,
    };
  } finally {
    ctx.client?.close();
  }
}

export async function cmdShow(ref, opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const res = await fetchSessionDetail(ref, opts);
  if (res.fallback && !opts.json && res.versionWarning) {
    io.stderr.write(`Warning: ${res.versionWarning}\n`);
  }
  if (opts.json) {
    io.stdout.write(JSON.stringify(res.detail, null, 2) + '\n');
    return 0;
  }

  io.stdout.write(formatSessionDetail(res.detail, {
    allText: Boolean(opts.allText),
    ...outputContext(io.stdout, { width: opts.width }),
  }) + '\n');
  return 0;
}

// ─── `vsc tail REF` ─────────────────────────────────────────────────────────

export async function cmdTail(ref, opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const ctx = await connectWithVersionCheck({ requireKnownForWrite: false, initialSubscriptions: [] });
  let child = null;
  try {
    const sessions = await fetchAllSessions(ctx);
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;

    if (ctx.fallback || !ctx.client) {
      if (!opts.raw) {
        io.stderr.write(`Warning: ${ctx.versionCheck.reason}\n`);
        io.stdout.write(`Tailing (fallback): ${summary.title || '(untitled)'} [${summary.resource}]\n`);
      }
      return await new Promise((resolve) => {
        child = spawnCodeAgentLogs(summary.resource);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => io.stdout.write(chunk));
        child.stderr.on('data', (chunk) => io.stderr.write(chunk));

        let timer = null;
        const stop = () => {
          if (timer) clearTimeout(timer);
          try { child?.kill(); } catch {}
          resolve(0);
        };
        const onSig = () => stop();
        process.once('SIGINT', onSig);
        process.once('SIGTERM', onSig);
        if (opts.duration > 0) {
          timer = setTimeout(() => {
            process.off('SIGINT', onSig);
            process.off('SIGTERM', onSig);
            stop();
          }, opts.duration * 1000);
        }
        child.once('close', () => {
          if (timer) clearTimeout(timer);
          process.off('SIGINT', onSig);
          process.off('SIGTERM', onSig);
          resolve(0);
        });
      });
    }

    const client = ctx.client;
    const subscribedChats = new Set();
    const sessSub = await client.subscribe(summary.resource);
    const sessState = sessSub?.snapshot?.state;
    const out = outputContext(io.stdout, { width: opts.width });
    if (!opts.raw) {
      io.stdout.write(formatTailHeader(sessState?.title || summary.title, sessState?.status ?? summary.status, out) + '\n');
    }

    const chatsToSub = new Set();
    if (resolved.chatUri) chatsToSub.add(resolved.chatUri);
    else if (sessState?.defaultChat) chatsToSub.add(sessState.defaultChat);
    for (const c of sessState?.chats || []) {
      if (isStatusActive(c.status) || chatsToSub.size === 0) chatsToSub.add(c.resource);
    }
    for (const chatUri of chatsToSub) {
      await client.subscribe(chatUri, { view: { turns: 1 } });
      subscribedChats.add(chatUri);
    }

    // Coalesce streaming markdown deltas into complete lines (only flush partial lines after 900ms idle or on event/finish)
    let deltaBuf = '';
    let deltaFlushTimer = null;
    const flushCompleteLines = () => {
      while (true) {
        const nl = deltaBuf.indexOf('\n');
        if (nl === -1) break;
        const line = deltaBuf.slice(0, nl).replace(/\r$/, '');
        deltaBuf = deltaBuf.slice(nl + 1);
        if (line.length > 0) {
          io.stdout.write(formatTailText(line, out) + '\n');
        }
      }
    };
    const flushDelta = () => {
      if (deltaFlushTimer) {
        clearTimeout(deltaFlushTimer);
        deltaFlushTimer = null;
      }
      flushCompleteLines();
      if (!deltaBuf) return;
      const line = deltaBuf.replace(/\r$/, '');
      deltaBuf = '';
      if (line.length > 0) {
        io.stdout.write(formatTailText(line, out) + '\n');
      }
    };

    return await new Promise((resolve) => {
      let done = false;
      let durationTimer = null;

      const finish = () => {
        if (done) return;
        done = true;
        flushDelta();
        if (durationTimer) clearTimeout(durationTimer);
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
        offNotif();
        offClose();
        for (const c of subscribedChats) {
          try { client.unsubscribe(c); } catch {}
        }
        try { client.unsubscribe(summary.resource); } catch {}
        resolve(0);
      };

      const onSig = () => finish();
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);

      if (opts.duration > 0) {
        durationTimer = setTimeout(finish, opts.duration * 1000);
      }

      const offClose = client.onClose(finish);
      const offNotif = client.onNotification((msg) => {
        if (msg.method !== 'action') return;
        const env = msg.params;
        if (env?.channel !== summary.resource && !subscribedChats.has(env?.channel)) return;

        // Subscribe dynamically if a new chat is spawned in this session
        if (env.action?.type === ActionType.SessionChatAdded && env.action.summary?.resource) {
          const newChat = env.action.summary.resource;
          if (!subscribedChats.has(newChat)) {
            subscribedChats.add(newChat);
            client.subscribe(newChat, { view: { turns: 1 } }).catch(() => {});
          }
        }

        if (opts.raw) {
          io.stdout.write(JSON.stringify(env) + '\n');
          return;
        }

        if (env.action?.type === ActionType.ChatDelta && typeof env.action.content === 'string') {
          deltaBuf += env.action.content;
          flushCompleteLines();
          if (deltaBuf.length >= 160) {
            flushDelta();
          } else if (deltaBuf.length > 0) {
            if (deltaFlushTimer) clearTimeout(deltaFlushTimer);
            deltaFlushTimer = setTimeout(flushDelta, 900);
          }
          return;
        }

        flushDelta();
        const formatted = formatTailAction(env, new Date(), out);
        if (formatted) {
          io.stdout.write(formatted + '\n');
        }
      });
    });
  } finally {
    if (child) {
      try { child.kill(); } catch {}
    }
    ctx.client?.close();
  }
}

// ─── Shared waiter for `vsc wait`, `vsc new --wait`, `vsc send --wait` ──────

export async function waitForTurnOnClient(client, { sessionUri, chatUri, title, timeoutSec = 0, push = false, expectTurnStart = false, turnId = null }, io) {
  let currentTitle = title || '(untitled)';
  let pushed = false;

  const maybePush = async (stateLabel) => {
    if (!push || pushed) return null;
    pushed = true;
    const safePushTitle = resolveSafePushSessionLabel(sessionUri);
    const res = await sendPhonePush({
      title: safePushTitle,
      state: stateLabel,
      sessionUri,
      guideKind: stateLabel === 'needs input' ? 'input' : stateLabel,
    });
    if (!res.ok) {
      io.stderr.write(`Push note: ${res.status}\n`);
    }
    return res;
  };

  return await new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let targetChat = chatUri;

    const finish = async (exitCode, stateLabel) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      offNotif();
      offClose();
      if (exitCode === 0 || exitCode === 2 || stateLabel === 'error') {
        await maybePush(stateLabel);
      }
      resolve({ exitCode, state: stateLabel, title: currentTitle });
    };

    const onSig = () => finish(130, 'interrupted');
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);

    if (timeoutSec > 0) {
      timer = setTimeout(() => finish(124, 'timeout'), timeoutSec * 1000);
    }

    let watchedTurnId = turnId || null;
    let awaitingSubchatDrain = false;
    const inspectPeerSubchats = (sessStateObj) => {
      let hasInput = false;
      let hasRunning = false;
      for (const c of sessStateObj?.chats || []) {
        if (!c?.resource || c.resource === targetChat) continue;
        const bits = Number(c.status) || 0;
        if ((bits & SessionStatus.IsArchived) !== 0) continue;
        if ((bits & SessionStatus.InputNeeded) === SessionStatus.InputNeeded) {
          hasInput = true;
        } else if (isStatusActive(bits)) {
          hasRunning = true;
        }
      }
      return { hasInput, hasRunning };
    };
    const offClose = client.onClose(() => finish(1, 'disconnected'));
    const offNotif = client.onNotification((msg) => {
      if (msg.method === 'root/sessionSummaryChanged') {
        const p = msg.params;
        if (p?.session === sessionUri || p?.summary?.resource === sessionUri) {
          const stBits = p?.summary?.status ?? p?.changes?.status;
          if (p?.summary?.title) currentTitle = p.summary.title;
          if (typeof stBits === 'number') {
            if ((stBits & SessionStatus.InputNeeded) === SessionStatus.InputNeeded) {
              finish(2, 'needs input');
            }
          }
        }
        return;
      }

      if (msg.method !== 'action') return;
      const env = msg.params;
      if (!env) return;
      const action = env.action;
      if (!action) return;

      if (env.channel === sessionUri) {
        if (action.type === ActionType.SessionTitleChanged && action.title) {
          currentTitle = action.title;
        } else if (action.type === ActionType.SessionInputNeededSet && action.request?.kind !== 'toolClientExecution') {
          finish(2, 'needs input');
        } else if (
          awaitingSubchatDrain &&
          (action.type === ActionType.SessionChatUpdated || action.type === ActionType.SessionChatRemoved)
        ) {
          Promise.resolve()
            .then(async () => {
              if (settled || !awaitingSubchatDrain) return;
              const sessSnap = await client.subscribe(sessionUri);
              const peer = inspectPeerSubchats(sessSnap?.snapshot?.state);
              if (peer.hasInput) {
                await finish(2, 'needs input');
                return;
              }
              if (peer.hasRunning) return;
              if (targetChat) {
                const chatSnap = await client.subscribe(targetChat, { view: { turns: 1 } });
                const cst = chatSnap?.snapshot?.state;
                if (cst?.activeTurn) {
                  awaitingSubchatDrain = false;
                  watchedTurnId = cst.activeTurn.id;
                  return;
                }
                if (extractBackgroundWork(cst).length > 0 || extractPendingMessages(cst).length > 0) {
                  return;
                }
              }
              awaitingSubchatDrain = false;
              await finish(0, 'done');
            })
            .catch(() => {});
        }
        return;
      }

      if (!targetChat || env.channel !== targetChat) return;
      if (watchedTurnId && action.turnId && action.turnId !== watchedTurnId) return;

      switch (action.type) {
        case ActionType.ChatTurnComplete:
          if (targetChat) {
            // Suppress intermediate completion when backgroundWork, queued messages, or live non-archived
            // subchats remain on the session. Once the initial turn finishes as an intermediate stage,
            // release `watchedTurnId` so the follow-up wakeup turn is tracked to completion.
            Promise.resolve()
              .then(async () => {
                if (settled) return;
                try {
                  const [snap, sessSnap] = await Promise.all([
                    client.subscribe(targetChat, { view: { turns: 1 } }),
                    client.subscribe(sessionUri),
                  ]);
                  const cst = snap?.snapshot?.state;
                  const peer = inspectPeerSubchats(sessSnap?.snapshot?.state);
                  if (peer.hasInput) {
                    await finish(2, 'needs input');
                    return;
                  }
                  const bg = extractBackgroundWork(cst);
                  const pending = extractPendingMessages(cst);
                  if ((bg.length > 0 || pending.length > 0 || peer.hasRunning) && !cst?.activeTurn) {
                    if (watchedTurnId && (!action.turnId || action.turnId === watchedTurnId)) {
                      watchedTurnId = null;
                    }
                    if (peer.hasRunning) {
                      awaitingSubchatDrain = true;
                    }
                    return;
                  }
                  if (cst?.activeTurn && (!watchedTurnId || cst.activeTurn.id !== watchedTurnId)) {
                    awaitingSubchatDrain = false;
                    watchedTurnId = cst.activeTurn.id;
                    return;
                  }
                } catch {
                  // Fall through to finish if re-check fails
                }
                awaitingSubchatDrain = false;
                await finish(0, 'done');
              })
              .catch(() => {});
          } else {
            finish(0, 'done');
          }
          break;
        case ActionType.ChatTurnCancelled:
          finish(0, 'cancelled');
          break;
        case ActionType.ChatError:
          finish(1, 'error');
          break;
        case ActionType.ChatInputRequested:
          finish(2, 'needs input');
          break;
        case ActionType.ChatToolCallReady:
          if (!action.confirmed) finish(2, 'needs input');
          break;
        case ActionType.ChatToolCallAuthRequired:
          finish(2, 'needs input');
          break;
        default:
          break;
      }
    });

    // Register the listener before snapshots; they also cover fast turns that
    // ended before createChat or dispatchActionAndWait returned.
    (async () => {
      const sessSub = await client.subscribe(sessionUri);
      if (settled) return;
      const sessState = sessSub?.snapshot?.state;
      if (!sessState) throw new BridgeError('Session subscription returned no state.', { code: 'INVALID_SNAPSHOT' });
      if (sessState?.title) currentTitle = sessState.title;
      targetChat ||= sessState?.defaultChat || sessState?.chats?.[0]?.resource;

      const pendingInputs = (sessState?.inputNeeded || []).filter((r) => r.kind !== 'toolClientExecution');
      if (pendingInputs.length > 0 || ((sessState?.status ?? 0) & SessionStatus.InputNeeded) === SessionStatus.InputNeeded) {
        await finish(2, 'needs input');
        return;
      }

      if (targetChat) {
        const chatSub = await client.subscribe(targetChat, { view: { turns: 1 } });
        if (settled) return;
        const chatState = chatSub?.snapshot?.state;
        if (!chatState) throw new BridgeError('Chat subscription returned no state.', { code: 'INVALID_SNAPSHOT' });
        const active = chatState?.activeTurn;
        if (active && (!watchedTurnId || active.id === watchedTurnId)) {
          for (const p of active.responseParts || []) {
            if ((p.kind === 'inputRequest' && !p.response) ||
                (p.kind === 'toolCall' && (p.toolCall?.status === 'pending-confirmation' || p.toolCall?.status === 'pending-result-confirmation'))) {
              await finish(2, 'needs input');
              return;
            }
          }
          return;
        }

        const peerOnInit = inspectPeerSubchats(sessState);
        if (peerOnInit.hasInput) {
          await finish(2, 'needs input');
          return;
        }

        const lastTurn = chatState?.turns?.at(-1);
        if (lastTurn && (!watchedTurnId || lastTurn.id === watchedTurnId)) {
          if (!['complete', 'cancelled', 'error'].includes(lastTurn.state)) {
            throw new BridgeError(`Unknown completed turn state "${lastTurn.state}".`, { code: 'INVALID_SNAPSHOT' });
          }
          if (
            lastTurn.state === 'complete' &&
            (extractBackgroundWork(chatState).length > 0 ||
              extractPendingMessages(chatState).length > 0 ||
              peerOnInit.hasRunning)
          ) {
            if (watchedTurnId && lastTurn.id === watchedTurnId) {
              watchedTurnId = null;
            }
            if (peerOnInit.hasRunning) {
              awaitingSubchatDrain = true;
            }
            return;
          }
          const state = lastTurn.state === 'error' ? 'error' : lastTurn.state === 'cancelled' ? 'cancelled' : 'done';
          await finish(state === 'error' ? 1 : 0, state);
          return;
        }
        if (expectTurnStart) return;
        if (peerOnInit.hasRunning) {
          awaitingSubchatDrain = true;
          return;
        }
        const status = chatState?.status ?? sessState?.status;
        const st = classifyStatus(status);
        if (st.key === 'error') await finish(1, 'error');
        else if (!isStatusActive(status)) await finish(0, 'done');
      } else if (!expectTurnStart) {
        const st = classifyStatus(sessState?.status);
        if (st.key === 'error') await finish(1, 'error');
        else if (!isStatusActive(sessState?.status)) await finish(0, 'done');
      }
    })().catch((err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      offNotif();
      offClose();
      reject(err);
    });
  });
}

// ─── `vsc wait REF` ─────────────────────────────────────────────────────────

/** Final line of wait/new/send: `<title> — <state>` (same words as the phone push). */
function writeTurnResult(io, result, json, extra = {}) {
  if (json) {
    io.stdout.write(JSON.stringify({ ...extra, title: result.title, state: result.state, exitCode: result.exitCode }, null, 2) + '\n');
  } else {
    io.stdout.write(`${result.title} — ${result.state}\n`);
  }
}

export async function cmdWait(ref, opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const timeoutSec = opts.timeout > 0 ? Number(opts.timeout) : 0;
  const ctx = await connectWithVersionCheck({ requireKnownForWrite: false, initialSubscriptions: [ROOT_CHANNEL] });
  try {
    const sessions = await fetchAllSessions(ctx);
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;
    const chatUri = resolved.chatUri || summary.defaultChat || summary.chats?.[0]?.resource;

    if (ctx.fallback || !ctx.client) {
      // Fallback polling via `code agent ps --json -a`
      io.stderr.write(`Warning: ${ctx.versionCheck.reason}\n`);
      const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : Infinity;
      while (true) {
        const list = await runCodeAgentPs({ all: true });
        const cur = list.find((s) => s.resource === summary.resource);
        if (!cur) throw new BridgeError(`Session disappeared: ${summary.resource}`, { code: 'SESSION_GONE' });
        const st = classifyStatus(cur.status);
        const title = cur.title || '(untitled)';
        let result = null;
        if (st.key === 'input') result = { exitCode: 2, state: 'needs input', title };
        else if (st.key === 'error') result = { exitCode: 1, state: 'error', title };
        else if (st.key !== 'running') result = { exitCode: 0, state: 'done', title };
        else if (Date.now() >= deadline) result = { exitCode: 124, state: 'timeout', title };
        if (result) {
          if (opts.push && result.exitCode !== 124) {
            const safePushTitle = resolveSafePushSessionLabel(summary.resource);
            const pushResult = await sendPhonePush({
              title: safePushTitle,
              state: result.state,
              sessionUri: summary.resource,
              guideKind: result.state === 'needs input' ? 'input' : result.state,
            });
            if (!pushResult.ok) io.stderr.write(`Push note: ${pushResult.status}\n`);
          }
          writeTurnResult(io, result, opts.json, { resource: summary.resource });
          return result.exitCode;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    const result = await waitForTurnOnClient(
      ctx.client,
      {
        sessionUri: summary.resource,
        chatUri,
        title: summary.title,
        timeoutSec,
        push: Boolean(opts.push),
        expectTurnStart: false,
      },
      io
    );
    writeTurnResult(io, result, opts.json, { resource: summary.resource, chatUri });
    return result.exitCode;
  } finally {
    ctx.client?.close();
  }
}

// ─── `vsc stop REF` & reusable stop API ─────────────────────────────────────

export async function stopBridgeChat(ref, opts = {}) {
  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: false,
    initialSubscriptions: [],
    endpointOptions: opts.endpointOptions || {},
  });
  try {
    const sessions = await fetchAllSessions(ctx);
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;

    if (ctx.fallback || !ctx.client) {
      const out = await runCodeAgentStop(summary.resource);
      return {
        resource: summary.resource,
        title: summary.title || '',
        cancelled: 1,
        fallback: true,
        versionWarning: ctx.versionCheck.reason,
        fallbackMessage: out || `Stop requested for ${summary.title || summary.resource}`,
      };
    }

    const client = ctx.client;
    const sessSub = await client.subscribe(summary.resource);
    const sessState = sessSub?.snapshot?.state;
    const activeChats = (sessState?.chats || [])
      .filter((c) => ((c.status || 0) & SessionStatus.InProgress) !== 0)
      .map((c) => c.resource);

    const requestedChat = opts.chat
      ? selectChatFromSession(sessState?.chats || summary.chats || [], resolved.chatUri || sessState?.defaultChat || summary.defaultChat, opts.chat)
      : resolved.chatUri;
    if (requestedChat && !activeChats.includes(requestedChat)) {
      activeChats.unshift(requestedChat);
    }

    let cancelledCount = 0;
    for (const chatUri of activeChats) {
      const chatSub = await client.subscribe(chatUri, { view: { turns: 1 } });
      const activeTurn = chatSub?.snapshot?.state?.activeTurn;
      if (activeTurn) {
        const startedMs = Date.parse(activeTurn.startedAt || '');
        const duration = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
        await client.dispatchActionAndWait(chatUri, {
          type: ActionType.ChatTurnCancelled,
          turnId: activeTurn.id,
          duration,
        });
        cancelledCount += 1;
      }
      client.unsubscribe(chatUri);
    }
    client.unsubscribe(summary.resource);

    return {
      resource: summary.resource,
      title: summary.title || '',
      cancelled: cancelledCount,
      fallback: false,
      versionWarning: null,
    };
  } finally {
    ctx.client?.close();
  }
}

export async function cmdStop(ref, opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const res = await stopBridgeChat(ref, opts);
  if (res.fallback) {
    if (res.versionWarning) io.stderr.write(`Warning: ${res.versionWarning}\n`);
    if (opts.json) {
      io.stdout.write(JSON.stringify({ resource: res.resource, title: res.title, cancelled: res.cancelled }, null, 2) + '\n');
    } else {
      io.stdout.write(`${res.fallbackMessage}\n`);
    }
    return 0;
  }

  const name = res.title || res.resource;
  if (opts.json) {
    io.stdout.write(JSON.stringify({ resource: res.resource, title: res.title, cancelled: res.cancelled }, null, 2) + '\n');
  } else if (res.cancelled === 0) {
    io.stdout.write(`Nothing to stop: "${name}" has no running turn.\n`);
  } else {
    io.stdout.write(`Stopped ${res.cancelled === 1 ? 'the running turn' : `${res.cancelled} running turns`} on "${name}".\n`);
  }
  return 0;
}

// ─── `vsc new` & reusable create-chat API ───────────────────────────────────

export async function createBridgeChat(opts = {}) {
  const hasCwd = typeof opts.cwd === 'string' && opts.cwd.trim().length > 0;
  const explicitNoFolder = Boolean(opts.workspaceless || opts.noFolder);
  if (hasCwd && explicitNoFolder) {
    throw new BridgeError('Cannot combine --cwd with --no-folder.', { code: 'INVALID_ARGS' });
  }
  const workspaceless = explicitNoFolder || !hasCwd;

  let cwdPath = null;
  let dirUri = null;
  if (!workspaceless) {
    cwdPath = path.resolve(opts.cwd);
    let stat;
    try {
      stat = fs.statSync(cwdPath);
    } catch {
      throw new BridgeError(
        `Folder does not exist: ${cwdPath} (vsc new never creates folders; run \`vsc folders\` to see known workspaces or omit --cwd for a workspaceless chat).`,
        { code: 'CWD_NOT_FOUND' }
      );
    }
    if (!stat.isDirectory()) {
      throw new BridgeError(`Not a directory: ${cwdPath}`, { code: 'CWD_NOT_DIR' });
    }
    const inspected = inspectGitWorkspaceFolder(cwdPath);
    if (inspected.isWorktree && opts.allowWorktree !== true) {
      if (!inspected.primaryPath) {
        throw new BridgeError(
          `Git worktree cannot be used implicitly because its primary checkout is unavailable: ${cwdPath}. ` +
          'Pass --allow-worktree only after explicitly choosing the worktree.',
          { code: 'WORKTREE_CONFIRMATION_REQUIRED' }
        );
      }
      cwdPath = inspected.primaryPath;
    }
    dirUri = fsPathToVscodeUri(cwdPath);
  }

  const prompt = appendImageFileReferences(
    readPromptOption({ prompt: opts.prompt, promptFile: opts.promptFile }),
    opts.attachments,
  );
  const config = readConfig();
  const blockedModels = getBlockedModels(config);
  const envDefaultModel = process.env.VSC_DEFAULT_MODEL?.trim() || null;
  const explicitRequestedModel = opts.model || config.defaultModel || envDefaultModel || null;
  if (explicitRequestedModel) {
    validateModelPolicy(explicitRequestedModel, null, { blockedModels });
  }

  const provider = opts.provider || config.provider || DEFAULT_PROVIDER;

  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: true,
    initialSubscriptions: [ROOT_CHANNEL],
    endpointOptions: opts.endpointOptions || {},
  });

  try {
    const client = ctx.client;
    const availableModels = client.getProviderModels(provider);
    const dynamicFallbackModel =
      availableModels.find((m) => m.id.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase() && isModelEligible(m, blockedModels))?.id ||
      findHostDefaultEligibleModel(availableModels, blockedModels)?.id ||
      DEFAULT_MODEL_ID;
    const requestedModel = explicitRequestedModel || dynamicFallbackModel;
    const resolvedModel = validateModelPolicy(requestedModel, availableModels, { blockedModels });
    const thinking =
      opts.thinking !== undefined
        ? (opts.thinking ? String(opts.thinking).trim().toLowerCase() : null)
        : resolveOptionalConfigThinking(
            resolvedModel,
            null,
            !opts.model
              ? config.defaultThinking ||
                (resolvedModel.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase()
                  ? DEFAULT_THINKING_LEVEL
                  : null)
              : null,
            availableModels
          );
    const modelSelection = buildModelSelection(resolvedModel, thinking, availableModels);

    const sessionId = crypto.randomUUID();
    const sessionUri = `ahp-session:/${sessionId}`;

    // Agent Host defaults Git folders to isolation "worktree" when the client
    // omits it, creating <repo>.worktrees/<slug>. Always work in the chosen folder.
    await client.createSession({
      channel: sessionUri,
      provider,
      ...(dirUri ? { workingDirectories: [dirUri], config: { isolation: 'folder' } } : {}),
    });

    let defaultChat;
    try {
      const sessSub = await client.subscribe(sessionUri);
      const sessState = sessSub?.snapshot?.state;
      defaultChat = sessState?.defaultChat || sessState?.chats?.[0]?.resource;
      if (!defaultChat) {
        throw new BridgeError(`Session created (${sessionUri}) but no defaultChat was returned.`, {
          code: 'NO_DEFAULT_CHAT',
        });
      }

      await client.subscribe(defaultChat, { view: { turns: 1 } });

      const explicitTitle = opts.title && String(opts.title).trim() ? String(opts.title).trim() : null;
      if (explicitTitle) {
        await client.dispatchActionAndWait(sessionUri, {
          type: ActionType.SessionTitleChanged,
          title: explicitTitle,
        });
      }

      await client.createChat({
        channel: sessionUri,
        chat: defaultChat,
        ...(explicitTitle ? { title: explicitTitle } : {}),
        initialMessage: {
          text: prompt,
          origin: { kind: 'user' },
          model: modelSelection,
          ...(opts.attachments?.length
            ? { attachments: buildAhpImageAttachments(opts.attachments) }
            : {}),
        },
      });
      const createdChatSub = await client.subscribe(defaultChat, { view: { turns: 1 } });
      const createdChatState = createdChatSub?.snapshot?.state;
      const createdTurn =
        createdChatState?.activeTurn ||
        (Array.isArray(createdChatState?.turns) ? createdChatState.turns.at(-1) : null);
      if (createdTurn?.id) {
        rememberSentTurnSelection({
          sessionUri,
          chatUri: defaultChat,
          turnId: createdTurn.id,
          model: resolvedModel,
          thinking: extractModelSelectionThinking(modelSelection),
          promptText: prompt,
          thinkingExplicit:
            opts.thinkingExplicit === true ||
            (opts.thinkingExplicit === undefined &&
              opts.thinking !== undefined &&
              opts.thinking !== null),
        });
      }
    } catch (err) {
      // Clean up orphan empty session if starting the initial turn failed
      try {
        await client.request('disposeSession', { channel: sessionUri }, { timeoutMs: 5000 });
      } catch {
        // best-effort rollback
      }
      throw err;
    }

    const explicitTitle = opts.title && String(opts.title).trim() ? String(opts.title).trim() : null;

    const displayTitle = explicitTitle || truncateWidth(prompt, 48);
    const resultInfo = {
      title: displayTitle,
      resource: sessionUri,
      chatUri: defaultChat,
      provider,
      model: extractModelSelectionThinking(modelSelection)
        ? `${resolvedModel} · ${extractModelSelectionThinking(modelSelection)}`
        : resolvedModel,
      modelId: resolvedModel,
      thinking: extractModelSelectionThinking(modelSelection),
      workspaceless,
      folder: workspaceless ? '(workspaceless)' : cwdPath,
      folderUri: dirUri,
      logsCommand: `code agent logs ${sessionUri}`,
      openCommand: `code agent logs ${sessionUri}`,
    };

    if (opts.onCreated) {
      await opts.onCreated(resultInfo, client);
    }
    return resultInfo;
  } finally {
    ctx.client?.close();
  }
}

export async function cmdNew(opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const shouldWait = Boolean(opts.wait || opts.push);
  let waitResult = null;
  const resultInfo = await createBridgeChat({
    ...opts,
    onCreated: async (info, client) => {
      if (!opts.json) {
        io.stdout.write(formatCreatedChat(info, { wait: shouldWait, ...outputContext(io.stdout, { width: opts.width }) }) + '\n');
      }
      if (shouldWait) {
        waitResult = await waitForTurnOnClient(
          client,
          {
            sessionUri: info.resource,
            chatUri: info.chatUri,
            title: info.title,
            timeoutSec: opts.timeout > 0 ? Number(opts.timeout) : 0,
            push: Boolean(opts.push),
            expectTurnStart: true,
          },
          io
        );
      }
    },
  });

  const cliInfo = {
    title: waitResult ? waitResult.title : resultInfo.title,
    resource: resultInfo.resource,
    chatUri: resultInfo.chatUri,
    provider: resultInfo.provider,
    model: resultInfo.model,
    workspaceless: resultInfo.workspaceless,
    folder: resultInfo.folder,
    folderUri: resultInfo.folderUri,
    logsCommand: resultInfo.logsCommand,
    openCommand: resultInfo.openCommand,
    ...(waitResult ? { state: waitResult.state, exitCode: waitResult.exitCode } : {}),
  };

  if (opts.json) {
    io.stdout.write(JSON.stringify(cliInfo, null, 2) + '\n');
  } else if (waitResult) {
    writeTurnResult(io, waitResult, false);
  }
  return waitResult ? waitResult.exitCode : 0;
}

// ─── `vsc send REF` & reusable follow-up / steer / queue API ────────────────

export async function sendBridgeFollowUp(ref, opts = {}) {
  let sendPhase = 'pre_dispatch';
  const markPreDispatchError = (err) => {
    if (err instanceof BridgeError) {
      err.details = {
        ...(err.details && typeof err.details === 'object' ? err.details : {}),
        sendPhase: 'pre_dispatch',
        dispatched: false,
      };
    } else if (err && typeof err === 'object') {
      try {
        err.sendPhase = 'pre_dispatch';
      } catch {
        // non-extensible error object
      }
    }
    return err;
  };

  let ctx = null;
  try {
    const prompt = appendImageFileReferences(
      readPromptOption({ prompt: opts.prompt, promptFile: opts.promptFile }),
      opts.attachments,
    );
    const mode = opts.mode || (opts.steer ? 'steer' : opts.queue ? 'queue' : 'send');
    if (!['send', 'steer', 'queue'].includes(mode)) {
      throw new BridgeError(`Invalid send mode "${mode}" (expected send, steer, or queue).`, { code: 'INVALID_ARGS' });
    }
    const config = readConfig();
    const blockedModels = getBlockedModels(config);
    if (opts.model) {
      validateModelPolicy(opts.model, null, { blockedModels });
    }

    ctx = await connectWithVersionCheck({
      requireKnownForWrite: true,
      initialSubscriptions: [ROOT_CHANNEL],
      endpointOptions: opts.endpointOptions || {},
      includeCodeVersion: false,
    });

    const client = ctx.client;
    const sessions = await client.listSessions();
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;

    const sessSub = await client.subscribe(summary.resource);
    const sessState = sessSub?.snapshot?.state;
    const defaultChatUri = sessState?.defaultChat || summary.defaultChat || null;
    const chatUri = selectChatFromSession(
      sessState?.chats || summary.chats || [],
      resolved.chatUri || defaultChatUri,
      opts.chat
    );
    if (!chatUri) {
      throw new BridgeError(`No chat found inside session ${summary.resource}.`, { code: 'CHAT_NOT_FOUND' });
    }
    const isDefaultChat = Boolean(defaultChatUri && chatUri === defaultChatUri);

    const chatSub = await client.subscribe(chatUri, { view: { turns: 2 } });
    const chatState = chatSub?.snapshot?.state;
    const isRunning = Boolean(chatState?.activeTurn || ((chatState?.status ?? 0) & SessionStatus.InProgress) !== 0);

    // Safety guard (PLAN §7): plain `send` refuses while a turn is running; `steer` and `queue` use native AHP pendingMessageSet.
    if (isRunning && mode === 'send') {
      throw new BridgeError(
        `Refused: a turn is currently running on "${summary.title || summary.resource}". Use --steer or --queue to inject/queue, or wait (\`vsc wait\`) / stop (\`vsc stop\`) first.`,
        { code: 'TURN_IN_PROGRESS' }
      );
    }

    const provider = summary.provider || DEFAULT_PROVIDER;
    const availableModels = client.getProviderModels(provider);

    const recentTurns = Array.isArray(chatState?.turns) ? [...chatState.turns] : [];
    if (chatState?.activeTurn) recentTurns.push(chatState.activeTurn);
    let lastTurnSelection = null;
    for (let i = recentTurns.length - 1; i >= 0; i -= 1) {
      const normalized = normalizeAhpTurn(recentTurns[i]);
      const selection = resolveTurnSelection(
        applySentTurnSelectionProvenance(summary.resource, normalized, chatUri),
      );
      if (selection.model) {
        lastTurnSelection = selection;
        break;
      }
    }
    const sessionModelSelection = extractCurrentSessionModelSelection(
      sessState,
      chatUri,
    );
    const sessionThinking = extractModelSelectionThinking(sessionModelSelection);
    const lastTurnModelRaw =
      lastTurnSelection?.model ||
      sessionModelSelection?.id ||
      summary._meta?.['vscode.promptCache']?.modelId ||
      null;
    const sameSessionModel =
      sessionModelSelection?.id &&
      lastTurnModelRaw &&
      canonicalModelIdentity(sessionModelSelection.id) ===
        canonicalModelIdentity(lastTurnModelRaw);
    const lastTurnThinkingInfo =
      lastTurnSelection?.thinking
        ? lastTurnSelection
        : sameSessionModel && sessionThinking
          ? {
              thinking: sessionThinking,
              thinkingSource:
                extractModelSelectionThinkingSource(sessionModelSelection),
            }
          : lastTurnSelection || {
              thinking: null,
              thinkingSource: 'host_unexposed',
            };

    const findEligibleInCatalog = (id) => {
      if (!id || typeof id !== 'string' || !id.trim()) return null;
      const lower = id.trim().toLowerCase();
      const matched = availableModels.find((m) => m.id.toLowerCase() === lower) || null;
      return matched && isModelEligible(matched, blockedModels) ? matched : null;
    };

    let resolvedModel;
    let thinking;
    let thinkingExplicit =
      opts.thinkingExplicit === true ||
      (opts.thinkingExplicit === undefined &&
        opts.thinking !== undefined &&
        opts.thinking !== null);
    const hasAuthoritativeThinkingInput =
      opts.thinking !== undefined &&
      (opts.thinking !== null || opts.thinkingExplicit === true);
    const inheritedModelEntry = findEligibleInCatalog(lastTurnModelRaw);

    if (opts.model) {
      resolvedModel = validateModelPolicy(opts.model, availableModels, { blockedModels });
      if (hasAuthoritativeThinkingInput) {
        thinking = opts.thinking ? String(opts.thinking).trim().toLowerCase() : null;
      } else if (
        inheritedModelEntry &&
        inheritedModelEntry.id.toLowerCase() === resolvedModel.toLowerCase()
      ) {
        thinking = resolveOptionalConfigThinking(
          resolvedModel,
          null,
          lastTurnThinkingInfo.thinking,
          availableModels
        );
        thinkingExplicit = lastTurnThinkingInfo.thinkingSource === 'explicit';
      } else {
        thinking = null;
      }
    } else {
      if (inheritedModelEntry) {
        resolvedModel = inheritedModelEntry.id;
        if (hasAuthoritativeThinkingInput) {
          thinking = opts.thinking ? String(opts.thinking).trim().toLowerCase() : null;
        } else {
          // Inherit this conversation's last-used reasoning tier ONLY when the host
          // exposed one and the model advertises support for it; never invent a tier.
          thinking = resolveOptionalConfigThinking(
            resolvedModel,
            null,
            lastTurnThinkingInfo.thinking,
            availableModels
          );
          thinkingExplicit = lastTurnThinkingInfo.thinkingSource === 'explicit';
        }
      } else {
        const envDefaultModel = process.env.VSC_DEFAULT_MODEL?.trim() || null;
        const fallbackEntry =
          findEligibleInCatalog(config.defaultModel) ||
          findEligibleInCatalog(envDefaultModel) ||
          findEligibleInCatalog(DEFAULT_MODEL_ID) ||
          findHostDefaultEligibleModel(availableModels, blockedModels) ||
          null;
        const fallbackId = fallbackEntry?.id || config.defaultModel || envDefaultModel || DEFAULT_MODEL_ID;
        resolvedModel = validateModelPolicy(fallbackId, availableModels, { blockedModels });
        const fellBackFromConfiguredDefault =
          Boolean(config.defaultModel) &&
          !findEligibleInCatalog(config.defaultModel);
        thinking =
          hasAuthoritativeThinkingInput
            ? (opts.thinking ? String(opts.thinking).trim().toLowerCase() : null)
            : resolveOptionalConfigThinking(
                resolvedModel,
                null,
                !fellBackFromConfiguredDefault
                  ? config.defaultThinking ||
                    (resolvedModel.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase()
                      ? DEFAULT_THINKING_LEVEL
                      : null)
                  : null,
                availableModels
              );
        if (!hasAuthoritativeThinkingInput) thinkingExplicit = false;
      }
    }
    const modelSelection = buildModelSelection(resolvedModel, thinking, availableModels);
    if (isRunning && mode === 'steer') {
      assertSteeringSelectionMatchesRunningTurn(
        summary.resource,
        chatUri,
        chatState?.activeTurn,
        modelSelection,
        availableModels,
      );
    }

    let turnId = '';
    let pendingId = null;
    let deliveryMode = 'turn';
    let reconciled = false;

    const verifyDispatchedInState = (state) => {
      if (!state || typeof state !== 'object') return false;
      if (deliveryMode === 'turn') {
        if (state.activeTurn?.id === turnId) return true;
        return Array.isArray(state.turns) && state.turns.some((t) => t?.id === turnId);
      }
      return extractPendingMessages(state).some((pm) => pm.id === pendingId);
    };

    const reconcileAfterLostAck = async () => {
      if (!client.closed) {
        try {
          const checkSub = await client.subscribe(chatUri, { view: { turns: 5 } });
          if (verifyDispatchedInState(checkSub?.snapshot?.state)) {
            return true;
          }
        } catch {
          // Fall through to fresh read-only probe below
        }
      }
      let reconCtx = null;
      try {
        reconCtx = await connectWithVersionCheck({
          requireKnownForWrite: false,
          initialSubscriptions: [],
          endpointOptions: opts.endpointOptions || {},
          includeCodeVersion: false,
        });
        if (reconCtx?.client && !reconCtx.fallback) {
          const checkSub = await reconCtx.client.subscribe(chatUri, { view: { turns: 5 } });
          if (verifyDispatchedInState(checkSub?.snapshot?.state)) {
            return true;
          }
        }
      } catch {
        // Host remained unreachable during bounded read-only verification
      } finally {
        reconCtx?.client?.close();
      }
      return false;
    };

    const actionToDispatch = isRunning && (mode === 'steer' || mode === 'queue')
      ? (() => {
          const kind = mode === 'steer' ? 'steering' : 'queued';
          pendingId = opts.pendingId || crypto.randomUUID();
          deliveryMode = kind;
          return buildPendingMessageSetAction({
            id: pendingId,
            kind,
            text: prompt,
            model: modelSelection,
            attachments: buildAhpImageAttachments(opts.attachments),
          });
        })()
      : (() => {
          turnId = opts.turnId || crypto.randomUUID();
          return {
            type: ActionType.ChatTurnStarted,
            turnId,
            startedAt: new Date().toISOString(),
            message: {
              text: prompt,
              origin: { kind: 'user' },
              model: modelSelection,
              ...(opts.attachments?.length
                ? { attachments: buildAhpImageAttachments(opts.attachments) }
                : {}),
            },
          };
        })();

    const selectedThinking = extractModelSelectionThinking(modelSelection);
    const selectionRecord = {
      sessionUri: summary.resource,
      chatUri,
      model: resolvedModel,
      thinking: selectedThinking,
      thinkingExplicit,
      promptText: prompt,
    };
    if (client.closed) {
      throw new BridgeError('Connection to VS Code agent host closed', {
        code: 'CONNECTION_CLOSED',
        details: { sendPhase: 'pre_dispatch', dispatched: false },
      });
    }

    const recordedSelection = turnId
      ? rememberSentTurnSelection({ ...selectionRecord, turnId })
      : rememberSentTurnSelection({ ...selectionRecord, pendingId });
    sendPhase = 'dispatching';
    try {
      await client.dispatchActionAndWait(chatUri, actionToDispatch);
    } catch (dispatchErr) {
      if (dispatchErr?.code === 'ACTION_REJECTED') {
        if (recordedSelection) forgetSentTurnSelection(recordedSelection);
        if (dispatchErr instanceof BridgeError) {
          dispatchErr.details = {
            ...(dispatchErr.details && typeof dispatchErr.details === 'object' ? dispatchErr.details : {}),
            sendPhase: 'rejected',
            dispatched: true,
          };
        }
        throw dispatchErr;
      }
      if (dispatchErr?.details?.dispatched === false) {
        if (recordedSelection) forgetSentTurnSelection(recordedSelection);
        sendPhase = 'pre_dispatch';
        throw markPreDispatchError(dispatchErr);
      }
      const confirmedByHost = await reconcileAfterLostAck();
      if (!confirmedByHost) {
        throw new BridgeError(
          `消息已发出但宿主确认回执中断，接收状态待核实，请勿盲目重发以免重复 [SEND_ACCEPTANCE_UNCERTAIN]`,
          {
            code: 'SEND_ACCEPTANCE_UNCERTAIN',
            details: {
              sendPhase: 'post_dispatch',
              dispatched: true,
              sessionUri: summary.resource,
              chatUri,
              isDefaultChat,
              turnId: turnId || null,
              pendingId,
              mode: deliveryMode,
              cause: dispatchErr?.message || String(dispatchErr),
            },
          }
        );
      }
      reconciled = true;
    }

    const resultInfo = {
      resource: summary.resource,
      chatUri,
      isDefaultChat,
      turnId,
      pendingId,
      mode: deliveryMode,
      title: summary.title || '',
      model: resolvedModel,
      thinking: selectedThinking,
      ...(reconciled ? { reconciled: true } : {}),
    };

    if (opts.onSent) {
      await opts.onSent(resultInfo, client);
    }
    return resultInfo;
  } catch (err) {
    if (sendPhase === 'pre_dispatch') {
      throw markPreDispatchError(err);
    }
    throw err;
  } finally {
    ctx?.client?.close();
  }
}

export async function updateBridgePendingMessage(ref, opts = {}) {
  const id = String(opts.id || '').trim();
  const kind = opts.kind || 'queued';
  if (!id) throw new BridgeError('Missing pending message id.', { code: 'INVALID_ARGS' });
  // Validate prompt option eagerly so callers get clear usage feedback before fail-closed error
  readPromptOption({ prompt: opts.prompt, promptFile: opts.promptFile });
  if (opts.model) validateModelPolicy(opts.model, null, { blockedModels: getBlockedModels() });

  // Installed VS Code AHP 1.2.x implements `chat/pendingMessageSet` strictly as an
  // unconditional upsert with NO server-enforced atomic compare-and-set (CAS).
  // A client-side snapshot precheck, late action listener, or compensating
  // `chat/pendingMessageRemoved` cannot close the race: the host can immediately
  // consume and execute a re-inserted item before rollback arrives.
  // Fail closed without dispatching ANY mutating wire action.
  const refLabel = String(ref || '').trim() || '<ref>';
  throw new BridgeError(
    `In-place pending-message editing is disabled (${kind} "${id}"): VS Code AHP 1.2.x chat/pendingMessageSet is an unconditional upsert without server-enforced atomic compare-and-set (CAS), so updating in place can recreate and accidentally execute an already-consumed message. Remove the queued item with \`vsc queue ${refLabel} rm ${id}\` if still pending, or send a new follow-up with \`vsc send ${refLabel} --queue\` / \`--steer\`.`,
    { code: 'PENDING_EDIT_UNSUPPORTED' }
  );
}

export async function removeBridgePendingMessage(ref, opts = {}) {
  const id = String(opts.id || '').trim();
  const kind = opts.kind || 'queued';
  if (!id) throw new BridgeError('Missing pending message id.', { code: 'INVALID_ARGS' });

  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: true,
    initialSubscriptions: [],
    endpointOptions: opts.endpointOptions || {},
  });
  try {
    const client = ctx.client;
    const sessions = await client.listSessions();
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;
    const sessSub = await client.subscribe(summary.resource);
    const sessState = sessSub?.snapshot?.state;
    const chatUri = selectChatFromSession(
      sessState?.chats || summary.chats || [],
      resolved.chatUri || sessState?.defaultChat || summary.defaultChat,
      opts.chat
    );
    if (!chatUri) throw new BridgeError(`No chat found inside session ${summary.resource}.`, { code: 'CHAT_NOT_FOUND' });

    const chatSub = await client.subscribe(chatUri, { view: { turns: 1 } });
    const expectedTextHash =
      typeof opts.expectedTextHash === 'string' && opts.expectedTextHash.trim()
        ? opts.expectedTextHash.trim().toLowerCase()
        : null;

    if (expectedTextHash) {
      const pending = extractPendingMessages(chatSub?.snapshot?.state);
      const matched = pending.find((pm) => pm.id === id && pm.kind === kind);
      if (!matched) {
        return {
          resource: summary.resource,
          chatUri,
          id,
          kind,
          title: summary.title || '',
          removed: false,
          status: 'already_consumed',
        };
      }
      const actualHash = crypto
        .createHash('sha256')
        .update(String(matched.text || ''), 'utf8')
        .digest('hex');
      if (actualHash !== expectedTextHash) {
        return {
          resource: summary.resource,
          chatUri,
          id,
          kind,
          title: summary.title || '',
          removed: false,
          status: 'content_mismatch',
        };
      }
    }

    await client.dispatchActionAndWait(
      chatUri,
      buildPendingMessageRemovedAction({ id, kind })
    );
    return {
      resource: summary.resource,
      chatUri,
      id,
      kind,
      title: summary.title || '',
      removed: true,
      status: 'removed',
    };
  } finally {
    ctx.client?.close();
  }
}

export async function releaseBridgeActiveClient(ref, opts = {}) {
  const clientId = String(opts.clientId || '').trim();
  if (!clientId) throw new BridgeError('Missing clientId to release.', { code: 'INVALID_ARGS' });

  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: true,
    initialSubscriptions: [],
    endpointOptions: opts.endpointOptions || {},
  });
  try {
    const client = ctx.client;
    const sessions = await client.listSessions();
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;
    await client.subscribe(summary.resource);
    await client.dispatchActionAndWait(
      summary.resource,
      buildActiveClientRemovedAction({ clientId })
    );
    return {
      resource: summary.resource,
      title: summary.title || '',
      clientId,
    };
  } finally {
    ctx.client?.close();
  }
}

export async function cmdSend(ref, opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const shouldWait = Boolean(opts.wait || opts.push);
  let waitResult = null;
  const resultInfo = await sendBridgeFollowUp(ref, {
    ...opts,
    onSent: async (info, client) => {
      if (shouldWait) {
        waitResult = await waitForTurnOnClient(
          client,
          {
            sessionUri: info.resource,
            chatUri: info.chatUri,
            title: info.title,
            timeoutSec: opts.timeout > 0 ? Number(opts.timeout) : 0,
            push: Boolean(opts.push),
            expectTurnStart: info.mode === 'turn',
            turnId: info.turnId || null,
          },
          io
        );
      }
    },
  });

  if (opts.json) {
    io.stdout.write(JSON.stringify({
      resource: resultInfo.resource,
      chatUri: resultInfo.chatUri,
      turnId: resultInfo.turnId,
      pendingId: resultInfo.pendingId,
      mode: resultInfo.mode,
      model: resultInfo.model,
      thinking: resultInfo.thinking,
      ...(waitResult ? { state: waitResult.state, exitCode: waitResult.exitCode } : {}),
    }, null, 2) + '\n');
  } else if (waitResult) {
    writeTurnResult(io, waitResult, false);
  } else if (resultInfo.mode === 'steering') {
    io.stdout.write(`Steered "${resultInfo.title || resultInfo.resource}" (${resultInfo.model}, id=${resultInfo.pendingId}).\n`);
  } else if (resultInfo.mode === 'queued') {
    io.stdout.write(`Queued on "${resultInfo.title || resultInfo.resource}" (${resultInfo.model}, id=${resultInfo.pendingId}).\n`);
  } else {
    io.stdout.write(`Sent to "${resultInfo.title || resultInfo.resource}" (${resultInfo.model}).\n`);
  }

  return waitResult ? waitResult.exitCode : 0;
}

export async function cmdQueue(ref, subcmd = 'ls', args = [], opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const action = (subcmd || 'ls').toLowerCase();
  if (action === 'ls' || action === 'list') {
    const res = await fetchSessionDetail(ref, { turns: 1, chat: opts.chat, endpointOptions: opts.endpointOptions });
    const pending = res.detail.pendingMessages || [];
    if (opts.json) {
      io.stdout.write(JSON.stringify({ resource: res.detail.resource, chatUri: res.detail.chatUri, pendingMessages: pending }, null, 2) + '\n');
      return 0;
    }
    if (pending.length === 0) {
      io.stdout.write(`No steering or queued messages on "${res.detail.title || res.detail.resource}".\n`);
      return 0;
    }
    for (const [i, pm] of pending.entries()) {
      const tag = pm.kind === 'steering' ? 'steer' : 'queued';
      io.stdout.write(`${i + 1}. ${tag} ${pm.id.slice(0, 8)}  ${truncateWidth(pm.text, 60)}\n`);
    }
    return 0;
  }
  if (action === 'rm' || action === 'remove' || action === 'del') {
    const id = args[0] || opts.id;
    const kind = opts.steer ? 'steering' : 'queued';
    const res = await removeBridgePendingMessage(ref, { id, kind, chat: opts.chat, endpointOptions: opts.endpointOptions });
    if (opts.json) io.stdout.write(JSON.stringify(res, null, 2) + '\n');
    else io.stdout.write(`Removed ${kind} message ${res.id} on "${res.title || res.resource}".\n`);
    return 0;
  }
  if (action === 'edit' || action === 'set') {
    const id = args[0] || opts.id;
    const kind = opts.steer ? 'steering' : 'queued';
    const res = await updateBridgePendingMessage(ref, {
      id,
      kind,
      prompt: opts.prompt,
      promptFile: opts.promptFile,
      model: opts.model,
      thinking: opts.thinking,
      chat: opts.chat,
      endpointOptions: opts.endpointOptions,
    });
    if (opts.json) io.stdout.write(JSON.stringify(res, null, 2) + '\n');
    else io.stdout.write(`Updated ${kind} message ${res.id} on "${res.title || res.resource}".\n`);
    return 0;
  }
  throw new BridgeError(`Unknown queue subcommand "${subcmd}". Use: ls, edit <id>, rm <id>.`, { code: 'INVALID_ARGS' });
}

// ─── `vsc answer REF` & `vsc approve REF` (interactive input & tool approvals)

export async function answerBridgeInput(ref, opts = {}) {
  const response = opts.response || 'accept';
  if (!['accept', 'decline', 'cancel'].includes(response)) {
    throw new BridgeError(`Invalid response "${response}" (expected accept, decline, or cancel).`, {
      code: 'INVALID_ARGS',
    });
  }

  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: true,
    initialSubscriptions: [],
    endpointOptions: opts.endpointOptions || {},
  });

  try {
    const client = ctx.client;
    const sessions = await client.listSessions();
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;

    const sessSub = await client.subscribe(summary.resource);
    const sessState = sessSub?.snapshot?.state;
    const preferredChat = selectChatFromSession(
      sessState?.chats || summary.chats || [],
      resolved.chatUri || sessState?.defaultChat || summary.defaultChat,
      opts.chat
    );

    let chatState = null;
    if (preferredChat) {
      const chatSub = await client.subscribe(preferredChat, { view: { turns: 1 } });
      chatState = chatSub?.snapshot?.state || null;
    }

    const pendingAll = collectPendingInputs(sessState, chatState, preferredChat);
    const chatInputs = pendingAll.filter((r) => r.kind === 'chatInput' && r.request?.id);

    let chosen = null;
    if (opts.requestId) {
      chosen = chatInputs.find((r) => r.request.id === opts.requestId) || null;
      if (!chosen) {
        throw new BridgeError(
          `No pending question with requestId "${opts.requestId}" on "${summary.title || summary.resource}".`,
          { code: 'NO_PENDING_INPUT' }
        );
      }
    } else if (chatInputs.length === 1) {
      chosen = chatInputs[0];
    } else if (chatInputs.length > 1) {
      const sameChat = preferredChat ? chatInputs.filter((r) => !r.chat || r.chat === preferredChat) : chatInputs;
      if (sameChat.length === 1) {
        chosen = sameChat[0];
      } else {
        const ids = chatInputs.map((r) => r.request.id).join(', ');
        throw new BridgeError(
          `Multiple pending questions on "${summary.title || summary.resource}"; specify --request ID (${ids}).`,
          { code: 'AMBIGUOUS_INPUT' }
        );
      }
    }

    if (!chosen) {
      throw new BridgeError(
        `No pending question waiting for an answer on "${summary.title || summary.resource}".`,
        { code: 'NO_PENDING_INPUT' }
      );
    }

    const targetChat = chosen.chat || preferredChat;
    if (!targetChat) {
      throw new BridgeError(`No chat URI found for pending input on ${summary.resource}.`, { code: 'CHAT_NOT_FOUND' });
    }
    if (targetChat !== preferredChat) {
      await client.subscribe(targetChat, { view: { turns: 1 } });
    }

    const request = chosen.request;
    const questions = Array.isArray(request.questions) ? request.questions : [];
    let ahpAnswers;

    if (response === 'accept') {
      ahpAnswers = {};
      if (questions.length > 0) {
        const providedMap = opts.answers && typeof opts.answers === 'object' ? opts.answers : null;
        if (!providedMap && opts.answer !== undefined) {
          if (questions.length > 1) {
            throw new BridgeError(
              `This prompt has ${questions.length} questions (${questions.map((q) => q.id).join(', ')}); pass --answers-json '{"<id>":"..."}'.`,
              { code: 'MULTIPLE_QUESTIONS' }
            );
          }
          const q0 = questions[0];
          const entry = buildInputAnswerEntry(q0, opts.answer);
          if (q0.required !== false && entry.state === 'skipped') {
            throw new BridgeError(`Missing required answer for "${q0.title || q0.message || q0.id}".`, {
              code: 'ANSWER_REQUIRED',
            });
          }
          ahpAnswers[q0.id] = entry;
        } else if (providedMap) {
          let submittedCount = 0;
          for (const q of questions) {
            let rawVal;
            if (Object.hasOwn(providedMap, q.id)) rawVal = providedMap[q.id];
            else if (q.title && Object.hasOwn(providedMap, q.title)) rawVal = providedMap[q.title];
            else if (questions.length === 1 && Object.hasOwn(providedMap, 'answer')) rawVal = providedMap.answer;
            const entry = buildInputAnswerEntry(q, rawVal);
            if (q.required && entry.state === 'skipped') {
              throw new BridgeError(`Missing required answer for "${q.title || q.message || q.id}".`, {
                code: 'ANSWER_REQUIRED',
              });
            }
            if (entry.state !== 'skipped') submittedCount += 1;
            ahpAnswers[q.id] = entry;
          }
          if (submittedCount === 0) {
            throw new BridgeError('At least one question must be answered (use --cancel to dismiss).', {
              code: 'ANSWER_REQUIRED',
            });
          }
        } else {
          throw new BridgeError('An answer is required unless using --cancel or --decline.', {
            code: 'ANSWER_REQUIRED',
          });
        }
      } else if (opts.answers && typeof opts.answers === 'object') {
        for (const [qid, rawVal] of Object.entries(opts.answers)) {
          ahpAnswers[qid] = buildInputAnswerEntry({ id: qid, kind: 'text' }, rawVal);
        }
      } else if (opts.answer !== undefined && String(opts.answer).trim()) {
        ahpAnswers.answer = buildInputAnswerEntry({ id: 'answer', kind: 'text' }, opts.answer);
      }
    }

    const action = buildInputCompletedAction({
      requestId: request.id,
      response,
      answers: ahpAnswers,
    });
    await client.dispatchActionAndWait(targetChat, action);

    const resultInfo = {
      resource: summary.resource,
      chatUri: targetChat,
      title: sessState?.title || summary.title || '',
      requestId: request.id,
      response,
      answers: ahpAnswers || null,
    };

    if (opts.onAnswered) {
      await opts.onAnswered(resultInfo, client);
    }
    return resultInfo;
  } finally {
    ctx.client?.close();
  }
}

export async function cmdAnswer(ref, opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const shouldWait = Boolean(opts.wait || opts.push);
  let waitResult = null;
  let parsedAnswers = opts.answers;
  if (typeof opts.answersJson === 'string') {
    try {
      const obj = JSON.parse(opts.answersJson);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('must be a JSON object');
      }
      parsedAnswers = obj;
    } catch (err) {
      throw new BridgeError(`Invalid --answers-json: ${err?.message || err}`, { code: 'INVALID_ARGS' });
    }
  }
  const response = opts.cancel ? 'cancel' : opts.decline ? 'decline' : 'accept';

  const resultInfo = await answerBridgeInput(ref, {
    requestId: opts.requestId,
    chat: opts.chat,
    response,
    answer: opts.answer,
    answers: parsedAnswers,
    endpointOptions: opts.endpointOptions,
    onAnswered: async (info, client) => {
      if (shouldWait) {
        waitResult = await waitForTurnOnClient(
          client,
          {
            sessionUri: info.resource,
            chatUri: info.chatUri,
            title: info.title,
            timeoutSec: opts.timeout > 0 ? Number(opts.timeout) : 0,
            push: Boolean(opts.push),
            expectTurnStart: true,
          },
          io
        );
      }
    },
  });

  if (opts.json) {
    io.stdout.write(JSON.stringify({
      resource: resultInfo.resource,
      chatUri: resultInfo.chatUri,
      requestId: resultInfo.requestId,
      response: resultInfo.response,
      ...(waitResult ? { state: waitResult.state, exitCode: waitResult.exitCode } : {}),
    }, null, 2) + '\n');
  } else if (waitResult) {
    writeTurnResult(io, waitResult, false);
  } else {
    const verb = response === 'accept' ? 'Answered' : response === 'decline' ? 'Declined' : 'Cancelled';
    io.stdout.write(`${verb} pending question on "${resultInfo.title || resultInfo.resource}".\n`);
  }
  return waitResult ? waitResult.exitCode : 0;
}

export async function confirmBridgeToolCall(ref, opts = {}) {
  const approved = Boolean(opts.approved);
  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: true,
    initialSubscriptions: [],
    endpointOptions: opts.endpointOptions || {},
  });

  try {
    const client = ctx.client;
    const sessions = await client.listSessions();
    const resolved = resolveSessionRef(ref, sessions, readLastLs());
    const summary = resolved.session;

    const sessSub = await client.subscribe(summary.resource);
    const sessState = sessSub?.snapshot?.state;
    const preferredChat = selectChatFromSession(
      sessState?.chats || summary.chats || [],
      resolved.chatUri || sessState?.defaultChat || summary.defaultChat,
      opts.chat
    );

    let chatState = null;
    if (preferredChat) {
      const chatSub = await client.subscribe(preferredChat, { view: { turns: 1 } });
      chatState = chatSub?.snapshot?.state || null;
    }

    const pendingAll = collectPendingInputs(sessState, chatState, preferredChat);
    const toolConfs = pendingAll.filter((r) => r.kind === 'toolConfirmation' && r.toolCall?.toolCallId);

    let chosen = null;
    if (opts.toolCallId) {
      chosen = toolConfs.find((r) => r.toolCall.toolCallId === opts.toolCallId) || null;
      if (!chosen) {
        throw new BridgeError(
          `No pending tool confirmation with toolCallId "${opts.toolCallId}" on "${summary.title || summary.resource}".`,
          { code: 'NO_PENDING_TOOL' }
        );
      }
    } else if (toolConfs.length === 1) {
      chosen = toolConfs[0];
    } else if (toolConfs.length > 1) {
      const sameChat = preferredChat ? toolConfs.filter((r) => !r.chat || r.chat === preferredChat) : toolConfs;
      if (sameChat.length === 1) {
        chosen = sameChat[0];
      } else {
        const ids = toolConfs.map((r) => `${r.toolCall.toolCallId} (${r.toolCall.toolName || 'tool'})`).join(', ');
        throw new BridgeError(
          `Multiple pending tool confirmations on "${summary.title || summary.resource}"; specify --tool ID (${ids}).`,
          { code: 'AMBIGUOUS_TOOL' }
        );
      }
    }

    if (!chosen) {
      throw new BridgeError(
        `No pending tool confirmation on "${summary.title || summary.resource}".`,
        { code: 'NO_PENDING_TOOL' }
      );
    }

    const targetChat = chosen.chat || preferredChat;
    if (!targetChat) {
      throw new BridgeError(`No chat URI found for pending tool confirmation on ${summary.resource}.`, {
        code: 'CHAT_NOT_FOUND',
      });
    }
    let targetChatState = chatState;
    if (targetChat !== preferredChat) {
      const sub = await client.subscribe(targetChat, { view: { turns: 1 } });
      targetChatState = sub?.snapshot?.state || null;
    }

    const turnId = opts.turnId || chosen.turnId || targetChatState?.activeTurn?.id;
    if (!turnId) {
      throw new BridgeError(`Could not determine active turnId for tool confirmation "${chosen.toolCall.toolCallId}".`, {
        code: 'MISSING_TURN_ID',
      });
    }

    const isResultConfirmation =
      typeof opts.isResultConfirmation === 'boolean'
        ? opts.isResultConfirmation
        : chosen.toolCall.status === 'pending-result-confirmation';

    const action = buildToolCallConfirmAction({
      turnId,
      toolCallId: chosen.toolCall.toolCallId,
      approved,
      isResultConfirmation,
      selectedOptionId: opts.selectedOptionId || undefined,
      reason: opts.reason || undefined,
      reasonMessage: opts.reasonMessage || undefined,
    });

    await client.dispatchActionAndWait(targetChat, action);

    const resultInfo = {
      resource: summary.resource,
      chatUri: targetChat,
      title: sessState?.title || summary.title || '',
      turnId,
      toolCallId: chosen.toolCall.toolCallId,
      toolName: chosen.toolCall.displayName || chosen.toolCall.toolName || 'tool',
      approved,
      isResultConfirmation,
      selectedOptionId: opts.selectedOptionId || null,
    };

    if (opts.onConfirmed) {
      await opts.onConfirmed(resultInfo, client);
    }
    return resultInfo;
  } finally {
    ctx.client?.close();
  }
}

export async function cmdApprove(ref, opts = {}, io = { stdout: process.stdout, stderr: process.stderr }) {
  const shouldWait = Boolean(opts.wait || opts.push);
  const approved = !opts.deny;
  let waitResult = null;

  const resultInfo = await confirmBridgeToolCall(ref, {
    toolCallId: opts.toolCallId,
    turnId: opts.turnId,
    approved,
    selectedOptionId: opts.optionId,
    reasonMessage: opts.reason,
    chat: opts.chat,
    endpointOptions: opts.endpointOptions,
    onConfirmed: async (info, client) => {
      if (shouldWait) {
        waitResult = await waitForTurnOnClient(
          client,
          {
            sessionUri: info.resource,
            chatUri: info.chatUri,
            title: info.title,
            timeoutSec: opts.timeout > 0 ? Number(opts.timeout) : 0,
            push: Boolean(opts.push),
            expectTurnStart: true,
            turnId: info.turnId,
          },
          io
        );
      }
    },
  });

  if (opts.json) {
    io.stdout.write(JSON.stringify({
      resource: resultInfo.resource,
      chatUri: resultInfo.chatUri,
      turnId: resultInfo.turnId,
      toolCallId: resultInfo.toolCallId,
      toolName: resultInfo.toolName,
      approved: resultInfo.approved,
      isResultConfirmation: resultInfo.isResultConfirmation,
      ...(waitResult ? { state: waitResult.state, exitCode: waitResult.exitCode } : {}),
    }, null, 2) + '\n');
  } else if (waitResult) {
    writeTurnResult(io, waitResult, false);
  } else {
    io.stdout.write(`${approved ? 'Approved' : 'Denied'} ${resultInfo.toolName} on "${resultInfo.title || resultInfo.resource}".\n`);
  }
  return waitResult ? waitResult.exitCode : 0;
}

// ─── `vsc models`, `vsc folders`, `vsc config` & reusable APIs ──────────────

export async function fetchEligibleModels(opts = {}) {
  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: false,
    initialSubscriptions: [ROOT_CHANNEL],
    endpointOptions: opts.endpointOptions || {},
  });
  try {
    if (ctx.fallback || !ctx.client) {
      throw new BridgeError(`Cannot list models: ${ctx.versionCheck.reason}`, { code: 'PROTOCOL_VERSION_DRIFT' });
    }
    const cfg = readConfig();
    const blockedModels = getBlockedModels(cfg);
    const provider = opts.provider || DEFAULT_PROVIDER;
    const allowed = ctx.client.getProviderModels(provider).filter((m) => isModelEligible(m, blockedModels));
    const recommendedDefaultModel = findHostDefaultEligibleModel(allowed, blockedModels)?.id || null;
    const productDefaultModel =
      allowed.find((m) => m.id.toLowerCase() === DEFAULT_MODEL_ID.toLowerCase())?.id || null;
    const defaultModelConfigured = Boolean(
      (typeof cfg.defaultModel === 'string' && cfg.defaultModel.trim()) ||
        (process.env.VSC_DEFAULT_MODEL && process.env.VSC_DEFAULT_MODEL.trim())
    );
    return {
      provider,
      defaultModel:
        cfg.defaultModel ||
        process.env.VSC_DEFAULT_MODEL?.trim() ||
        productDefaultModel ||
        recommendedDefaultModel ||
        DEFAULT_MODEL_ID,
      defaultModelConfigured,
      recommendedDefaultModel,
      defaultThinking:
        cfg.defaultThinking ||
        (!defaultModelConfigured && productDefaultModel ? DEFAULT_THINKING_LEVEL : null),
      blockedModels,
      models: allowed,
    };
  } finally {
    ctx.client?.close();
  }
}

export async function cmdModels(opts = {}, io = { stdout: process.stdout }) {
  const { provider, defaultModel, models: allowed } = await fetchEligibleModels(opts);
  if (opts.json) {
    io.stdout.write(JSON.stringify({ provider, models: allowed }, null, 2) + '\n');
    return 0;
  }
  if (allowed.length === 0) {
    io.stdout.write(`No eligible models listed for provider "${provider}".\n`);
    return 0;
  }
  io.stdout.write(formatModelList(allowed, { defaultModel, ...outputContext(io.stdout, { width: opts.width }) }) + '\n');
  return 0;
}

export async function fetchKnownFolders(opts = {}) {
  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: false,
    initialSubscriptions: [],
    endpointOptions: opts.endpointOptions || {},
  });
  try {
    const sessions = await fetchAllSessions(ctx);
    const seen = new Map();
    for (const s of sessions) {
      if (s._meta?.workspaceless) continue;
      for (const wd of s.workingDirectories || []) {
        const fsPath = vscodeUriToFsPath(wd);
        const key = normalizeDirKey(fsPath);
        if (!seen.has(key)) {
          seen.set(key, {
            name: pathBasenameCrossPlatform(fsPath) || fsPath,
            path: fsPath,
            lastModified: s.contentActivityAt ?? s.modifiedAt,
            sessionCount: 1,
          });
        } else {
          const f = seen.get(key);
          f.sessionCount += 1;
          const activityAt = s.contentActivityAt ?? s.modifiedAt;
          if (Date.parse(activityAt) > Date.parse(f.lastModified)) f.lastModified = activityAt;
        }
      }
    }
    return [...seen.values()].sort((a, b) => (Date.parse(b.lastModified) || 0) - (Date.parse(a.lastModified) || 0));
  } finally {
    ctx.client?.close();
  }
}

// ─── `vsc read` / `vsc unread` & reusable read-state API ────────────────────

export async function setBridgeSessionRead(ref, isRead, opts = {}) {
  const targetIsRead = Boolean(isRead);
  const directUri = sanitizeSessionUriParam(ref);
  const mutationId = `readmut-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const endDirectInFlight = directUri
    ? beginInFlightReadMutation(directUri, targetIsRead, mutationId)
    : null;
  let endResolvedInFlight = null;
  let trackedSeqUri = directUri || null;
  let trackedSeq = directUri ? getLatestReadMutationSeq(directUri) : 0;

  let ctx = null;
  let hostSynced = false;
  let hostAcked = false;
  let resolvedUri = directUri;
  let resolvedModifiedAt =
    typeof opts.hostModifiedAt === 'string' && opts.hostModifiedAt.trim()
      ? opts.hostModifiedAt.trim()
      : null;

  try {
    try {
      ctx = await connectWithVersionCheck({
        requireKnownForWrite: false,
        initialSubscriptions: [ROOT_CHANNEL],
        endpointOptions: opts.endpointOptions || {},
        includeCodeVersion: false,
      });
      const sessions = await fetchAllSessions(ctx);
      const resolved = resolveSessionRef(ref, sessions, readLastLs());
      const summary = resolved.session;
      resolvedUri = summary.resource;
      if (resolvedUri && resolvedUri !== directUri) {
        endResolvedInFlight = beginInFlightReadMutation(resolvedUri, targetIsRead, mutationId);
        trackedSeqUri = resolvedUri;
        trackedSeq = getLatestReadMutationSeq(resolvedUri);
      }
      if (summary.modifiedAt) {
        resolvedModifiedAt =
          typeof summary.modifiedAt === 'number'
            ? new Date(summary.modifiedAt).toISOString()
            : String(summary.modifiedAt);
      }

      if (ctx.client && !ctx.fallback) {
        const canSetChatRead = supportsChatReadState(
          ctx.client.initResult?.protocolVersion || ctx.endpoint.protocolVersion,
        );
        let sessSubscribed = false;
        let sessStateChats = null;
        try {
          const sessSub = await ctx.client.subscribe(summary.resource);
          sessSubscribed = true;
          sessStateChats = sessSub?.snapshot?.state?.chats || null;
        } catch {
          sessSubscribed = false;
        }
        const rawChats =
          Array.isArray(sessStateChats) && sessStateChats.length > 0
            ? sessStateChats
            : summary.chats || [];
        const interactiveChats = rawChats.filter(
          (c) =>
            c?.resource &&
            ((c.status ?? 0) & SessionStatus.IsArchived) === 0 &&
            c.origin?.kind !== 'tool' &&
            c.interactivity !== 'read-only',
        );
        if (canSetChatRead && interactiveChats.length >= 1) {
          for (const c of interactiveChats) {
            const chatReadNow =
              typeof c.status === 'number'
                ? (c.status & SessionStatus.IsRead) !== 0
                : !targetIsRead;
            if (chatReadNow !== targetIsRead) {
              try {
                await ctx.client.subscribe(c.resource, { view: { turns: 0 } });
                await ctx.client.dispatchActionAndWait(
                  c.resource,
                  buildChatIsReadChangedAction(targetIsRead),
                  { timeoutMs: 1500 },
                );
              } catch {
                // Best-effort per-chat sync; session-level dispatch below determines hostSynced
              }
            }
          }
        }
        if (sessSubscribed) {
          try {
            await ctx.client.dispatchActionAndWait(
              summary.resource,
              buildSessionIsReadChangedAction(targetIsRead),
              { timeoutMs: 1500 },
            );
            hostSynced = true;
            try {
              const postSessions = await fetchAllSessions(ctx);
              const postSummary = postSessions.find((item) => item.resource === summary.resource);
              if (postSummary) {
                const postBits = Number(postSummary.status) || 0;
                const postHostIsRead =
                  postBits === 0 ? true : (postBits & SessionStatus.IsRead) !== 0;
                hostAcked = postHostIsRead === targetIsRead;
              }
            } catch {
              hostAcked = false;
            }
          } catch {
            hostSynced = false;
            hostAcked = false;
          }
        }
      }
    } catch (err) {
      if (!directUri) {
        throw err;
      }
    } finally {
      ctx?.client?.close();
    }

    if (!resolvedUri) {
      throw new BridgeError(`Session not found: ${ref}`, { code: 'SESSION_NOT_FOUND' });
    }

    if (!trackedSeqUri || getLatestReadMutationSeq(trackedSeqUri) === trackedSeq) {
      const nowIso = new Date().toISOString();
      updateUiState({
        readStateOverride: {
          sessionUri: resolvedUri,
          record: {
            isRead: targetIsRead,
            ...(resolvedModifiedAt ? { hostModifiedAt: resolvedModifiedAt } : {}),
            hostAcked,
            updatedAt: nowIso,
          },
        },
      });
    }

    return {
      ok: true,
      resource: resolvedUri,
      isRead: targetIsRead,
      hostSynced,
      fallbackPersisted: true,
    };
  } finally {
    endResolvedInFlight?.();
    endDirectInFlight?.();
  }
}

function sanitizeSessionTitle(rawTitle) {
  const title = String(rawTitle ?? '')
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  if (!title) {
    throw new BridgeError('Session title cannot be empty.', { code: 'INVALID_TITLE' });
  }
  if (title.length > 160) {
    throw new BridgeError('Session title cannot exceed 160 characters.', {
      code: 'INVALID_TITLE',
    });
  }
  return title;
}

export async function setBridgeSessionTitle(ref, title, opts = {}) {
  const nextTitle = sanitizeSessionTitle(title);
  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: true,
    initialSubscriptions: [ROOT_CHANNEL],
    endpointOptions: opts.endpointOptions || {},
    includeCodeVersion: false,
  });
  try {
    const sessions = await fetchAllSessions(ctx);
    const summary = resolveSessionRef(ref, sessions, readLastLs()).session;
    if (!ctx.client || ctx.fallback) {
      throw new BridgeError(NO_RUNNING_HOST_MESSAGE, { code: 'HOST_UNAVAILABLE' });
    }
    await ctx.client.subscribe(summary.resource);
    try {
      await ctx.client.dispatchActionAndWait(
        summary.resource,
        buildSessionTitleChangedAction(nextTitle),
        { timeoutMs: 2000 },
      );
    } finally {
      try { ctx.client.unsubscribe(summary.resource); } catch {}
    }
    return {
      ok: true,
      resource: summary.resource,
      title: nextTitle,
      hostSynced: true,
    };
  } finally {
    ctx.client?.close();
  }
}

export async function setBridgeSessionPinned(ref, isPinned, opts = {}) {
  const targetPinned = Boolean(isPinned);
  const directUri = sanitizeSessionUriParam(ref);
  let resolvedUri = directUri || null;
  let resolvedProvider = null;
  let ctx = null;
  try {
    ctx = await connectWithVersionCheck({
      requireKnownForWrite: false,
      initialSubscriptions: [],
      endpointOptions: opts.endpointOptions || {},
      includeCodeVersion: false,
    });
    const sessions = await fetchAllSessions(ctx);
    const resolved = resolveSessionRef(ref, sessions, readLastLs()).session;
    resolvedUri = resolved.resource;
    resolvedProvider =
      typeof resolved.provider === 'string' && resolved.provider.trim()
        ? resolved.provider.trim()
        : null;
  } catch (err) {
    if (!directUri) throw err;
  } finally {
    ctx?.client?.close();
  }
  if (!resolvedUri) {
    throw new BridgeError(`Session not found: ${ref}`, { code: 'SESSION_NOT_FOUND' });
  }
  const hostWasPinned = readVscodeAgentPinnedSessionsReadOnly().has(resolvedUri);
  const syncResult = resolvedProvider
    ? await syncVscodeAgentSessionPinned({
        sessionUri: resolvedUri,
        provider: resolvedProvider,
        isPinned: targetPinned,
      })
    : {
        ok: false,
        hostSynced: false,
        error: 'The VS Code Agent Host provider is unavailable.',
      };
  const hostSynced = syncResult.ok === true && syncResult.hostSynced === true;
  updateUiState({
    pinStateOverride: {
      sessionUri: resolvedUri,
      record: {
        isPinned: targetPinned,
        hostSynced,
        ...(!hostSynced ? { hostPinnedAtWrite: hostWasPinned } : {}),
        ...(hostSynced ? { hostAcked: false } : {}),
        updatedAt: new Date().toISOString(),
      },
    },
  });
  return {
    ok: true,
    resource: resolvedUri,
    isPinned: targetPinned,
    pinSource: hostSynced ? 'vscode' : 'local',
    hostSynced,
    hostSyncError: hostSynced ? null : syncResult.error || null,
  };
}

const deletingSessions = new Set();

export async function deleteBridgeSession(ref, opts = {}) {
  const sessionUri = sanitizeSessionUriParam(ref);
  if (!sessionUri) {
    throw new BridgeError('An exact VS Code session URI is required for deletion.', {
      code: 'INVALID_SESSION_URI',
    });
  }
  if (deletingSessions.has(sessionUri)) {
    throw new BridgeError('This session is already being deleted.', {
      code: 'SESSION_DELETE_IN_PROGRESS',
    });
  }
  deletingSessions.add(sessionUri);
  let ctx;
  try {
    ctx = await connectWithVersionCheck({
      requireKnownForWrite: true,
      initialSubscriptions: [ROOT_CHANNEL],
      endpointOptions: opts.endpointOptions || {},
      includeCodeVersion: false,
    });
    if (ctx.versionCheck.parsed?.minor !== 2) {
      throw new BridgeError('Session deletion is only verified for Agent Host Protocol 1.2.', {
        code: 'SESSION_DELETE_UNSUPPORTED_PROTOCOL',
      });
    }
    const sessions = await ctx.client.listSessions({ strict: true });
    const summary = sessions.find((session) => session.resource === sessionUri);
    if (!summary) {
      throw new BridgeError('The VS Code session no longer exists.', {
        code: 'SESSION_NOT_FOUND',
      });
    }
    const hasActiveChat = (session) =>
      isStatusActive(session.status) ||
      (Array.isArray(session.chats) && session.chats.some((chat) => isStatusActive(chat?.status)));
    if (hasActiveChat(summary)) {
      throw new BridgeError('A running session cannot be deleted. Stop the active turn first.', {
        code: 'SESSION_ACTIVE',
      });
    }
    const snapshot = (await ctx.client.subscribe(sessionUri))?.snapshot;
    const state = snapshot?.state;
    const isKnownStatus = (status) =>
      Number.isInteger(status) &&
      status >= 0 &&
      status <= (SessionStatus.Idle | SessionStatus.Error | SessionStatus.InputNeeded |
        SessionStatus.IsRead | SessionStatus.IsArchived) &&
      (status & (SessionStatus.Idle | SessionStatus.Error | SessionStatus.InProgress)) !== 0 &&
      (status & ~(SessionStatus.Idle | SessionStatus.Error | SessionStatus.InputNeeded |
        SessionStatus.IsRead | SessionStatus.IsArchived)) === 0;
    if (
      !state ||
      snapshot.resource !== sessionUri ||
      !isKnownStatus(state.status) ||
      !Array.isArray(state.chats) ||
      state.chats.some((chat) => typeof chat?.resource !== 'string' || !chat.resource || !isKnownStatus(chat.status))
    ) {
      throw new BridgeError('Cannot verify whether every chat in the session has stopped.', {
        code: 'SESSION_STATUS_UNAVAILABLE',
      });
    }
    if (hasActiveChat(state)) {
      throw new BridgeError('A running session cannot be deleted. Stop the active turn first.', {
        code: 'SESSION_ACTIVE',
      });
    }
    try {
      await ctx.client.request('disposeSession', { channel: sessionUri });
    } catch (err) {
      if (err?.details?.dispatched === false) throw err;
      throw new BridgeError(
        `Delete outcome is unconfirmed. Refresh the session list before trying again: ${err instanceof Error ? err.message : String(err)}`,
        { code: 'SESSION_DELETE_UNCONFIRMED' },
      );
    }
    let remaining;
    try {
      remaining = await ctx.client.listSessions({ strict: true });
    } catch (err) {
      throw new BridgeError(
        `Delete was accepted, but its result could not be verified. Refresh the session list: ${err instanceof Error ? err.message : String(err)}`,
        { code: 'SESSION_DELETE_UNCONFIRMED' },
      );
    }
    if (remaining.some((session) => session.resource === sessionUri)) {
      throw new BridgeError(
        'Delete was accepted, but the session is still listed. Refresh the session list before trying again.',
        { code: 'SESSION_DELETE_UNCONFIRMED' },
      );
    }
    return {
      ok: true,
      resource: sessionUri,
      deleted: true,
      requestAccepted: true,
      requiresHostConfirmation: false,
    };
  } finally {
    ctx?.client?.close();
    deletingSessions.delete(sessionUri);
  }
}

export async function setBridgeSessionArchived(ref, isArchived, opts = {}) {
  const targetArchived = Boolean(isArchived);
  const ctx = await connectWithVersionCheck({
    requireKnownForWrite: true,
    initialSubscriptions: [ROOT_CHANNEL],
    endpointOptions: opts.endpointOptions || {},
    includeCodeVersion: false,
  });
  try {
    const sessions = await fetchAllSessions(ctx);
    const summary = resolveSessionRef(ref, sessions, readLastLs()).session;
    if (!ctx.client || ctx.fallback) {
      throw new BridgeError(NO_RUNNING_HOST_MESSAGE, { code: 'HOST_UNAVAILABLE' });
    }
    const subscription = await ctx.client.subscribe(summary.resource);
    try {
      if (targetArchived) {
        const sessionChats = subscription?.snapshot?.state?.chats;
        const rawChats =
          Array.isArray(sessionChats) && sessionChats.length > 0
            ? sessionChats
            : summary.chats || [];
        const interactiveChats = rawChats.filter(
          (chat) =>
            chat?.resource &&
            ((chat.status ?? 0) & SessionStatus.IsArchived) === 0 &&
            chat.origin?.kind !== 'tool' &&
            chat.interactivity !== 'read-only',
        );
        if (supportsChatReadState(ctx.client.initResult?.protocolVersion || ctx.endpoint.protocolVersion)) {
          for (const chat of interactiveChats) {
            const isReadNow =
              typeof chat.status === 'number'
                ? (chat.status & SessionStatus.IsRead) !== 0
                : false;
            if (!isReadNow) {
              await ctx.client.subscribe(chat.resource, { view: { turns: 0 } });
              try {
                await ctx.client.dispatchActionAndWait(
                  chat.resource,
                  buildChatIsReadChangedAction(true),
                  { timeoutMs: 1500 },
                );
              } finally {
                try { ctx.client.unsubscribe(chat.resource); } catch {}
              }
            }
          }
        }
        if ((Number(summary.status) & SessionStatus.IsRead) === 0) {
          await ctx.client.dispatchActionAndWait(
            summary.resource,
            buildSessionIsReadChangedAction(true),
            { timeoutMs: 1500 },
          );
        }
      }
      await ctx.client.dispatchActionAndWait(
        summary.resource,
        buildSessionIsArchivedChangedAction(targetArchived),
        { timeoutMs: 2000 },
      );
    } finally {
      try { ctx.client.unsubscribe(summary.resource); } catch {}
    }
    return {
      ok: true,
      resource: summary.resource,
      isArchived: targetArchived,
      hostSynced: true,
    };
  } finally {
    ctx.client?.close();
  }
}

export async function cmdRead(ref, opts = {}, io = { stdout: process.stdout }) {
  if (!ref || !String(ref).trim()) {
    throw new BridgeError('Usage: vsc read <REF> | vsc unread <REF>', { code: 'REF_REQUIRED' });
  }
  const targetIsRead = opts.unread ? false : true;
  const res = await setBridgeSessionRead(ref, targetIsRead, opts);
  if (opts.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    io.stdout.write(
      `Marked ${res.resource} as ${res.isRead ? 'read' : 'unread'}${res.hostSynced ? '' : ' (saved locally)'}.\n`,
    );
  }
  return 0;
}

export async function cmdRename(ref, title, opts = {}, io = { stdout: process.stdout }) {
  const res = await setBridgeSessionTitle(ref, title, opts);
  if (opts.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    io.stdout.write(`Renamed ${res.resource} to "${res.title}".\n`);
  }
  return 0;
}

export async function cmdPin(ref, opts = {}, io = { stdout: process.stdout }) {
  const res = await setBridgeSessionPinned(ref, !opts.unpin, opts);
  if (opts.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    io.stdout.write(
      `${res.isPinned ? 'Pinned' : 'Unpinned'} ${res.resource} in Paseo${res.hostSynced ? ' and VS Code' : ' (VS Code pin sync companion unavailable)'}.\n`,
    );
  }
  return 0;
}

export async function cmdArchive(ref, opts = {}, io = { stdout: process.stdout }) {
  const res = await setBridgeSessionArchived(ref, !opts.unarchive, opts);
  if (opts.json) {
    io.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    io.stdout.write(`${res.isArchived ? 'Archived' : 'Restored'} ${res.resource}.\n`);
  }
  return 0;
}

export async function cmdFolders(opts = {}, io = { stdout: process.stdout }) {
  const folders = await fetchKnownFolders(opts);
  if (opts.json) {
    io.stdout.write(JSON.stringify(folders, null, 2) + '\n');
    return 0;
  }
  io.stdout.write(formatFolderList(folders, outputContext(io.stdout, { width: opts.width })) + '\n');
  return 0;
}

export async function cmdConfig(subcmd, args = [], io = { stdout: process.stdout }) {
  const cfg = readConfig();
  if (!subcmd || subcmd === 'show') {
    io.stdout.write(
      JSON.stringify(
        {
          path: getConfigPath(),
          effectiveBlockedModels: getBlockedModels(cfg),
          ...cfg,
        },
        null,
        2,
      ) + '\n',
    );
    return 0;
  }
  if (subcmd === 'path') {
    io.stdout.write(getConfigPath() + '\n');
    return 0;
  }
  if (subcmd === 'set-model') {
    const modelId = args[0];
    const validated = validateModelPolicy(modelId, null, { blockedModels: getBlockedModels(cfg) });
    cfg.defaultModel = validated;
    writeConfig(cfg);
    io.stdout.write(`Saved defaultModel = ${validated} (${getConfigPath()})\n`);
    return 0;
  }
  if (subcmd === 'set-blocked-models') {
    const raw = args.join(',').trim();
    if (!raw) {
      throw new BridgeError('Usage: vsc config set-blocked-models <pattern1,pattern2,...|off>', { code: 'INVALID_ARGS' });
    }
    if (raw.toLowerCase() === 'off' || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'clear') {
      delete cfg.blockedModels;
    } else {
      const list = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      cfg.blockedModels = [...new Set(list)];
    }
    writeConfig(cfg);
    io.stdout.write(`Saved blockedModels = ${JSON.stringify(cfg.blockedModels || [])} (${getConfigPath()})\n`);
    return 0;
  }
  if (subcmd === 'set-thinking') {
    const level = String(args[0] || '').trim().toLowerCase();
    if (!['low', 'medium', 'high', 'xhigh', 'max', 'none', 'off'].includes(level)) {
      throw new BridgeError('Usage: vsc config set-thinking low|medium|high|xhigh|max|off', { code: 'INVALID_ARGS' });
    }
    if (level === 'off') delete cfg.defaultThinking;
    else cfg.defaultThinking = level;
    writeConfig(cfg);
    io.stdout.write(`Saved defaultThinking = ${cfg.defaultThinking || '(model default)'} (${getConfigPath()})\n`);
    return 0;
  }
  if (subcmd === 'set-push-script') {
    const scriptPath = String(args[0] || '').trim();
    if (!scriptPath) {
      throw new BridgeError('Usage: vsc config set-push-script <path|auto|off>', { code: 'INVALID_ARGS' });
    }
    if (scriptPath.toLowerCase() === 'auto') {
      delete cfg.pushScript;
    } else if (scriptPath.toLowerCase() === 'off') {
      cfg.pushScript = 'off';
    } else {
      cfg.pushScript = path.resolve(scriptPath);
    }
    writeConfig(cfg);
    io.stdout.write(`Saved pushScript = ${cfg.pushScript || '(auto)'} (${getConfigPath()})\n`);
    return 0;
  }
  if (subcmd === 'set-runs-dir') {
    const runsDir = String(args[0] || '').trim();
    if (!runsDir) {
      throw new BridgeError('Usage: vsc config set-runs-dir <path|auto|off>', { code: 'INVALID_ARGS' });
    }
    if (runsDir.toLowerCase() === 'auto') {
      delete cfg.delegatedRunsDir;
    } else if (runsDir.toLowerCase() === 'off') {
      cfg.delegatedRunsDir = 'off';
    } else {
      cfg.delegatedRunsDir = path.resolve(runsDir);
    }
    writeConfig(cfg);
    io.stdout.write(`Saved delegatedRunsDir = ${cfg.delegatedRunsDir || '(auto)'} (${getConfigPath()})\n`);
    return 0;
  }
  throw new BridgeError(
    `Unknown config subcommand "${subcmd}". Use: show, set-model <id>, set-blocked-models <list|off>, set-thinking <level|off>, set-push-script <path|auto|off>, set-runs-dir <path|auto|off>, path.`,
    {
      code: 'INVALID_ARGS',
    },
  );
}
