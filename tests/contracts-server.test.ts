import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  ActionType,
  BridgeError,
  buildModelSelection,
  DEFAULT_MODEL_ID,
  defaultUserDataDir,
  extractModelDefaultThinking,
  extractModelThinkingLevels,
  findHostDefaultEligibleModel,
  normalizeDirKey,
  pathBasenameCrossPlatform,
  ROOT_CHANNEL,
  SessionStatus,
} from "#bridge/protocol";
import { extractTurnThinkingInfo, normalizeAhpTurn } from "#bridge/format";
import { serializeSessionSummary } from "#bridge/commands";
import {
  beginInFlightReadMutation,
  clearInFlightReadMutationsForTests,
  clearSentTurnSelectionCacheForTests,
  getChatDraftsPath,
  getDelegatedLaunchers,
  getDelegatedRunsDir,
  getStateDir,
  getUiStatePath,
  locatePushHelper,
  readConfig,
  readUiState,
  readUiStateWithStatus,
  rememberSentTurnSelection,
  requestVscodeAgentSessionDelete,
  resolveSentTurnSelection,
  sanitizeSessionUriParam as runtimeSanitizeSessionUriParam,
  sendPhonePush,
  setDraftStorageFsForTests,
  setPhonePushTransport,
  setVscodeDeleteSyncTransport,
  updateUiState,
  writeConfig,
  type PhonePushRequest,
} from "#bridge/runtime";
import {
  computeSessionOngoing,
  isSessionUnread,
  resolveEffectiveSessionReadState,
  sanitizeSessionUriParam as sharedSanitizeSessionUriParam,
} from "../shared/formatters";
import {
  clearSessionIdentityAliasCache,
  clearTranscriptTelemetryCache,
  getInFlightTranscriptScanCount,
  lookupSessionIdentityAliasesSync,
  scanSdkTranscriptTelemetryIncremental,
} from "#bridge/store";
import {
  classifyBackgroundWorkAgy,
  clearAgyRunsCache,
  expandAgyRunFamilyIds,
  extractPendingExplicitBgRunId,
  matchAgyRunForSession,
} from "../server/agy-runs";
import contributeServer from "../index.server";
import {
  armPhoneWatchdog,
  clearServerDedupeState,
  computePeerSessionHealthContext,
  describeInputNeeded,
  handleAnswerInput,
  handleConfirmTool,
  handleCreateChat,
  handleEditPendingMessage,
  handleGetAgyRunProgress,
  handleGetBridgeSettings,
  handleGetChatDraft,
  handleGetComposeDraft,
  handleGetComposeOptions,
  handleGetSessionDetail,
  handleGetUiState,
  handleListSessions,
  handleReleaseActiveClient,
  handleRemovePendingMessage,
  handleSaveBridgeSettings,
  handleSaveChatDraft,
  handleSaveComposeDraft,
  handleSaveUiState,
  handleSendFollowUp,
  handleSetSessionRead,
  mapNormalizedToolCall,
  mapSessionDetail,
  mapSessionSummary,
  mapSessionSummariesWithClaims,
  reconcileListWeakAgyMatches,
  resolveSentTurnRequestedModel,
  resolveSentTurnRequestedThinking,
  runOneShotWatchdogCheck,
} from "../server/bridge-handlers";
import {
  buildPaseoNativeNotificationInput,
  cancelTurnWatchdog,
  clearHealthMonitorState,
  computeNextWatchdogDelayMs,
  evaluateDetailHealth,
  evaluateSummaryHealth,
  getRecentHealthDiagnostics,
  hasActiveTurnWatchdog,
  isValidAgyRunId,
  markUserStoppedSession,
  maybeNotifyHealthTransition,
  notifyFinalTurnCompleteWithDiagnostic,
  notifyHealthTransitionWithDiagnostic,
  notifyInputNeededWithDiagnostic,
  readAgyRunProgressById,
  readAgyRunStatusById,
  recordSessionTurnProgress,
  resolveSafeAgyRunDir,
  sanitizePushStatus,
  scanRecentAgyRuns,
  scheduleTurnWatchdog,
  setHealthDiagnosticLogger,
  setPaseoPluginNotificationSender,
  subscribeFailureAckChanges,
  turnProgressFingerprint,
  type HealthNotifyDiagnostic,
  type PaseoPluginNotificationInput,
} from "../server/health-monitor";
import {
  findLatestAgyQuotaResetEvidence,
  parseAgyQuotaResetCountdown,
} from "../server/agy-runs";
import {
  applyAhpActionToDetail,
  closeAllActiveSubscriptions,
  detailSnapshotFingerprint,
  diffSessionInputTransitions,
  handleChatWatch,
  handleSessionsWatch,
  mergeAuthoritativeResyncDetail,
  resolveSessionPinState,
} from "../server/subscriptions";
import { collectSessionPreviewContextFromDetail, handleFilePreview } from "../server/file-preview";
import { inspectWorkspaceFolder } from "../server/workspace-paths";
import { listAttachments, resolveAttachmentsForSend, selectAttachment } from "../server/attachments";
import { setImageTransformer, transformImage } from "../server/image-transform";
import {
  augmentAntigravityQuotaReset,
  boundCardFileRefreshWaitMs,
  buildConfiguredBudgetUsageSource,
  clearUsageDashboardCache,
  collectLocalSessionTelemetry,
  evaluateCardFileSource,
  handleGetUsageDashboard,
  mergeAndOrderSourceCards,
  setUsageDashboardTestHooks,
} from "../server/usage-dashboard";
import { inferToolCallFileTarget } from "../shared/file-links";
import {
  chatWatchSub,
  ChatWatchEventSchema,
  FilePreviewResultSchema,
  getChatDraftRpc,
  sessionsWatchSub,
  SessionsWatchEventSchema,
  type ChatDraft,
  type ChatWatchEvent,
  type SessionDetail,
  type SessionSummary,
  type SessionsWatchEvent,
  type UsageSourceCard,
} from "../shared/contracts";
import {
  areChatDraftContentsEquivalent,
  areComposeDraftContentsEquivalent,
  clearAllMemoryChatDrafts,
  clearComposeDraftStore,
  enqueueSerializedChatDraftSave,
  enqueueSerializedComposeDraftSave,
  getComposeServerAckVersion,
  getMemoryChatDraft,
  getMemoryComposeSaveWarning,
  getMemoryDraftSaveWarning,
  getServerAckDraftVersion,
  mergeConflictingChatDraftsLosslessly,
  mergeConflictingComposeDraftsLosslessly,
  recordComposeServerAckVersion,
  recordServerAckDraftVersion,
  setDraftStoreDiagnosticLogger,
  setMemoryChatDraft,
  type DraftSaveRpcOutcome,
  type DraftStoreDiagnostic,
} from "../client/chat-draft-store";
import {
  deriveSubmissionIds,
  filterSessionSummaries,
  getTurnReplyText,
  hashPendingMessageText,
  isPolicyBlockedModelId,
  isUncertainFollowUpSendError,
  partitionSessionChats,
} from "../shared/formatters";

// ─── Mock named-pipe AHP server helper ──────────────────────────────────────

interface MockClientApi {
  sendText: (text: string) => void;
  close: () => void;
  onText: ((text: string) => void) | null;
  onClose: (() => void) | null;
}

function createMockAhpServer(expectedToken: string, onClient: (api: MockClientApi) => void): http.Server {
  const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

  function sendFrame(socket: import("node:stream").Duplex, opcode: number, payloadBuf: Buffer) {
    if (socket.destroyed || socket.writableEnded) return;
    const len = payloadBuf.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payloadBuf]));
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const u = new URL(req.url || "/", "http://localhost");
    if (u.searchParams.get("tkn") !== expectedToken) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = String(req.headers["sec-websocket-key"] || "");
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    let buf = Buffer.alloc(0);
    const api: MockClientApi = {
      sendText: (text) => sendFrame(socket, 0x01, Buffer.from(text, "utf8")),
      close: () => {
        try {
          sendFrame(socket, 0x08, Buffer.alloc(0));
        } catch {}
        socket.end();
      },
      onText: null,
      onClose: null,
    };

    onClient(api);

    socket.on("end", () => socket.end());
    socket.on("close", () => api.onClose?.());
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(offset + maskLen + len);
        if (opcode === 0x08) {
          sendFrame(socket, 0x08, Buffer.alloc(0));
          socket.end();
          socket.destroy();
          return;
        }
        if (opcode === 0x01) {
          api.onText?.(payload.toString("utf8"));
        }
      }
    });
  });

  return server;
}

function sampleDetail(): SessionDetail {
  return {
    resource: "ahp-session:/11111111-1111-1111-1111-111111111111",
    chatUri: "ahp-chat:/22222222-2222-2222-2222-222222222222",
    title: "合成测试对话",
    provider: "copilotcli",
    status: SessionStatus.Idle | SessionStatus.IsRead,
    statusKey: "idle",
    statusLabel: "idle",
    folder: "C:\\demo\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-25T12:00:00Z",
    createdAt: "2026-11-25T11:50:00Z",
    chats: [
      {
        resource: "ahp-chat:/22222222-2222-2222-2222-222222222222",
        title: "默认对话",
        status: SessionStatus.Idle | SessionStatus.IsRead,
        statusKey: "idle",
        statusLabel: "idle",
        modifiedAt: "2026-11-25T12:00:00Z",
      },
    ],
    inputNeeded: [],
    turns: [],
    totalTurns: 0,
    turnOffset: 0,
    source: "ahp",
    activity: null,
  };
}

test("sent turn model/tier provenance survives plugin state reload", () => {
  const previousStateDir = process.env.VSC_BRIDGE_STATE_DIR;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-sent-tier-"));
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  clearSentTurnSelectionCacheForTests();
  try {
    const remembered = rememberSentTurnSelection({
      sessionUri: "ahp-session:/tier-persist",
      chatUri: "ahp-chat:/tier-persist",
      turnId: "turn-max",
      model: "mai-code-2",
      thinking: "max",
      thinkingExplicit: true,
    });
    assert.equal(remembered?.thinking, "max");

    clearSentTurnSelectionCacheForTests();
    assert.deepEqual(
      resolveSentTurnSelection({
        sessionUri: "ahp-session:/tier-persist",
        turnId: "turn-max",
      }),
      remembered,
      "a plugin reload must recover the requested tier from local state",
    );

    const correlated = rememberSentTurnSelection({
      sessionUri: "ahp-session:/tier-remapped",
      chatUri: "ahp-chat:/tier-remapped",
      turnId: "client-generated-id",
      model: "mai-code-2",
      thinking: "max",
      thinkingExplicit: true,
      promptText: "keep max across host turn-id remap",
    });
    assert.ok(correlated);
    const remapped = resolveSentTurnSelection({
      sessionUri: "ahp-session:/tier-remapped",
      chatUri: "ahp-chat:/tier-remapped",
      turnId: "host-rewritten-id",
      turnStartedAt: new Date().toISOString(),
      userText: "keep max across host turn-id remap",
    });
    assert.equal(remapped?.turnId, "host-rewritten-id");
    assert.equal(remapped?.thinking, "max");
    assert.equal(
      resolveSentTurnSelection({
        sessionUri: "ahp-session:/tier-remapped",
        chatUri: "ahp-chat:/tier-remapped",
        turnId: "different-host-turn",
        turnStartedAt: new Date().toISOString(),
        userText: "a different turn in the same session",
      }),
      null,
      "a correlated selection must bind once and never leak to a later turn",
    );

    const legacy = rememberSentTurnSelection({
      sessionUri: "ahp-session:/tier-remapped-legacy",
      chatUri: "ahp-chat:/tier-remapped-legacy",
      turnId: "legacy-client-id",
      model: "mai-code-2",
      thinking: "high",
      thinkingExplicit: false,
    });
    const legacyRemapped = resolveSentTurnSelection({
      sessionUri: "ahp-session:/tier-remapped-legacy",
      chatUri: "ahp-chat:/tier-remapped-legacy",
      turnId: "legacy-host-id",
      turnStartedAt: new Date().toISOString(),
    });
    assert.equal(legacyRemapped?.turnId, "legacy-host-id");
    assert.equal(
      legacyRemapped?.thinking,
      "high",
      "older records without prompt hashes must still use bounded time correlation",
    );
  } finally {
    clearSentTurnSelectionCacheForTests();
    if (previousStateDir === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = previousStateDir;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("terminal authoritative resync preserves richer cancelled, completed, and failed turns", () => {
  for (const state of ["cancelled", "complete", "error"] as const) {
    const previous = sampleDetail();
    previous.totalTurns = 1;
    previous.turnOffset = 0;
    previous.model = "mai-code-2";
    previous.thinking = "max";
    previous.thinkingSource = "explicit";
    previous.turns = [{
      id: "terminal-rich",
      turnNumber: 1,
      startedAt: "2026-12-11T12:00:00.000Z",
      completedAt: "2026-12-11T12:00:10.000Z",
      userText: "stop this turn",
      model: "mai-code-2",
      requestedModel: "mai-code-2",
      requestedThinking: "max",
      requestedThinkingSource: "explicit",
      thinking: "max",
      thinkingSource: "explicit",
      usage: null,
      toolCalls: [
        {
          id: "tool-1",
          name: "read_file",
          displayName: "Read file",
          arg: "a.ts",
          status: "completed",
        },
      ],
      assistantParts: ["I will inspect first.", "Partial final answer."],
      reasoningParts: ["Detailed interrupted reasoning."],
      finalAssistantText: "Partial final answer.",
      inputRequests: [],
      errors: state === "error" ? ["failed"] : [],
      state,
    }];

    const truncated: SessionDetail = {
      ...previous,
      turns: [{
        ...previous.turns[0],
        reasoningParts: [],
        toolCalls: [],
        assistantParts: ["Partial final answer."],
      }],
    };
    const merged = mergeAuthoritativeResyncDetail(previous, truncated);
    assert.deepEqual(
      merged.turns[0].assistantParts,
      ["I will inspect first.", "Partial final answer."],
    );
    assert.deepEqual(merged.turns[0].reasoningParts, ["Detailed interrupted reasoning."]);
    assert.equal(merged.turns[0].toolCalls.length, 1);
    assert.equal(merged.turns[0].state, state);

    const missing = mergeAuthoritativeResyncDetail(previous, {
      ...previous,
      turns: [],
    });
    assert.equal(missing.turns.length, 1, `${state} turn must survive a stale empty resync`);
    assert.deepEqual(missing.turns[0].assistantParts, previous.turns[0].assistantParts);
  }

  const running = {
    ...sampleDetail(),
    totalTurns: 1,
    turnOffset: 0,
    turns: [{
      ...sampleDetail().turns[0],
      id: "running-not-terminal",
      turnNumber: 1,
      state: "running" as const,
    }],
  };
  assert.equal(
    mergeAuthoritativeResyncDetail(running, { ...running, turns: [] }).turns.length,
    0,
    "running turns are not fabricated if an authoritative snapshot has not committed them",
  );
});

test("applyAhpActionToDetail transitions running -> tool approval -> streaming -> complete cleanly", () => {
  let detail = sampleDetail();
  const chatUri = detail.chatUri!;

  // 1. Turn starts
  let r = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatTurnStarted,
      turnId: "t-1",
      startedAt: "2026-11-25T12:01:00Z",
      message: { text: "检查表格渲染", model: { id: "claude-opus-4.6" } },
    },
  });
  detail = r.detail;
  assert.equal(r.outcome.changed, true);
  assert.equal(detail.statusKey, "running");
  assert.equal(detail.turns.length, 1);
  assert.equal(detail.turns[0].userText, "检查表格渲染");

  // 2. Tool starts and requests confirmation
  r = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatToolCallStart,
      turnId: "t-1",
      toolCallId: "tc-1",
      toolName: "run_in_terminal",
      displayName: "运行命令",
      intention: "npm test",
    },
  });
  detail = r.detail;
  assert.equal(detail.turns[0].toolCalls.length, 1);
  assert.equal(detail.turns[0].toolCalls[0].status, "running");

  // VS Code omits `confirmed` (undefined) when tool confirmation is required
  r = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatToolCallReady,
      turnId: "t-1",
      toolCallId: "tc-1",
      toolName: "run_in_terminal",
      confirmationTitle: "允许运行 npm test？",
    },
  });
  detail = r.detail;
  assert.equal(detail.statusKey, "input");
  assert.equal(detail.inputNeeded.length, 1);
  assert.match(detail.inputNeeded[0].label, /允许运行 npm test/);

  // Tool call with confirmed: "not-needed" must NOT add an inputNeeded item
  const autoApproved = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatToolCallReady,
      turnId: "t-1",
      toolCallId: "tc-auto",
      toolName: "read_file",
      confirmed: "not-needed",
    },
  }).detail;
  assert.equal(autoApproved.inputNeeded.length, 1);

  // 3. Tool confirmed and completed
  r = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: { type: ActionType.ChatToolCallConfirmed, turnId: "t-1", toolCallId: "tc-1" },
  });
  detail = r.detail;
  assert.equal(detail.statusKey, "running");
  assert.equal(detail.inputNeeded.length, 0);

  r = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatToolCallComplete,
      turnId: "t-1",
      toolCallId: "tc-1",
      result: { success: true },
    },
  });
  detail = r.detail;
  assert.equal(detail.turns[0].toolCalls[0].status, "completed");

  // 4. Streaming markdown deltas
  r = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: { type: ActionType.ChatDelta, turnId: "t-1", content: "## 结果\n\n" },
  });
  detail = r.detail;
  assert.equal(r.outcome.immediate, false);
  r = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: { type: ActionType.ChatDelta, turnId: "t-1", content: "- **全部通过**" },
  });
  detail = r.detail;
  assert.equal(detail.turns[0].finalAssistantText, "## 结果\n\n- **全部通过**");

  // 5. Turn completes -> idle + needsResync
  r = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: { type: ActionType.ChatTurnComplete, turnId: "t-1", duration: 1200 },
  });
  detail = r.detail;
  assert.equal(detail.statusKey, "idle");
  assert.equal(detail.turns[0].state, "complete");
  assert.equal(detail.turns[0].turnNumber, 1);
  assert.equal(detail.totalTurns, 1);
  assert.equal(r.outcome.needsResync, true);

  // 6. Sliding-window turn numbering increments from real totalTurns, not window length
  const windowed: SessionDetail = {
    ...detail,
    totalTurns: 12,
    turnOffset: 8,
    turns: [
      { ...detail.turns[0], id: "t-9", turnNumber: 9 },
      { ...detail.turns[0], id: "t-10", turnNumber: 10 },
      { ...detail.turns[0], id: "t-11", turnNumber: 11 },
      { ...detail.turns[0], id: "t-12", turnNumber: 12 },
    ],
  };
  const rNext = applyAhpActionToDetail(windowed, {
    channel: chatUri,
    action: {
      type: ActionType.ChatTurnStarted,
      turnId: "t-13",
      startedAt: "2026-11-25T12:05:00Z",
      message: { text: "第13轮", model: { id: "claude-opus-4.6" } },
    },
  });
  assert.equal(rNext.detail.totalTurns, 13);
  assert.equal(rNext.detail.turns[rNext.detail.turns.length - 1].turnNumber, 13);
});

test("filterSessionSummaries and model policy helpers behave accurately", () => {
  // Default blockedModels = [] -> only empty strings are blocked
  assert.equal(isPolicyBlockedModelId(""), true);
  assert.equal(isPolicyBlockedModelId("auto"), false);
  assert.equal(isPolicyBlockedModelId("claude-opus-4.6"), false);

  // Configured blockedModels -> case-insensitive substring matching
  const blocked = ["blocked-model-x", "blocked-router", "auto"];
  assert.equal(isPolicyBlockedModelId("blocked-model-x", blocked), true);
  assert.equal(isPolicyBlockedModelId("BLOCKED-ROUTER-V2", blocked), true);
  assert.equal(isPolicyBlockedModelId("auto", blocked), true);
  assert.equal(isPolicyBlockedModelId("claude-opus-4.6", blocked), false);

  const sessions = [
    {
      resource: "ahp-session:/aaaa0001",
      defaultChat: null,
      title: "修复插件布局",
      provider: "copilotcli",
      status: SessionStatus.InputNeeded,
      statusKey: "input" as const,
      statusLabel: "needs input",
      active: true,
      folder: "C:\\work\\alpha",
      folderName: "alpha",
      workspaceless: false,
      workingDirectories: [],
      chatCount: 1,
      chats: [],
      model: "claude-opus-4.6",
      external: false,
      createdAt: null,
      modifiedAt: "2026-11-25T12:00:00Z",
    },
    {
      resource: "ahp-session:/bbbb0002",
      defaultChat: null,
      title: "普通空闲记录",
      provider: "copilotcli",
      status: SessionStatus.Idle,
      statusKey: "idle" as const,
      statusLabel: "idle",
      active: false,
      folder: "C:\\work\\beta",
      folderName: "beta",
      workspaceless: false,
      workingDirectories: [],
      chatCount: 1,
      chats: [],
      model: "claude-haiku-4.5",
      external: false,
      createdAt: null,
      modifiedAt: "2026-11-25T11:00:00Z",
    },
    {
      resource: "ahp-session:/cccc0003",
      defaultChat: null,
      title: "已经归档的记录",
      provider: "copilotcli",
      status: SessionStatus.Idle | SessionStatus.IsArchived,
      statusKey: "idle" as const,
      statusLabel: "idle",
      active: false,
      isArchived: true,
      folder: "C:\\work\\gamma",
      folderName: "gamma",
      workspaceless: false,
      workingDirectories: [],
      chatCount: 1,
      chats: [],
      model: "claude-haiku-4.5",
      external: false,
      createdAt: null,
      modifiedAt: "2026-11-25T10:00:00Z",
    },
  ];

  assert.equal(filterSessionSummaries(sessions, { query: "", filter: "input" }).length, 1);
  assert.equal(filterSessionSummaries(sessions, { query: "", filter: "all" }).length, 2);
  assert.equal(filterSessionSummaries(sessions, { query: "", filter: "archived" }).length, 1);
  assert.equal(filterSessionSummaries(sessions, { query: "bbbb", filter: "all" }).length, 1);
  assert.equal(
    filterSessionSummaries(sessions, { query: "", filter: "all", folderPath: "C:\\work\\alpha\\" }).length,
    1,
  );
});

test("VS Code delete transport only reports a native confirmation request", async () => {
  const captured: Array<{
    operation: "delete";
    sessionUri: string;
    provider: string;
    vscodeSessionUri: string;
  }> = [];
  const restore = setVscodeDeleteSyncTransport((request) => {
    captured.push(request);
    return {
      ok: true,
      requestAccepted: true,
      requiresHostConfirmation: true,
    };
  });
  try {
    const result = await requestVscodeAgentSessionDelete({
      sessionUri: "ahp-session:/delete-request-test",
      provider: "copilotcli",
    });
    assert.equal(result.ok, true);
    assert.equal(result.requestAccepted, true);
    assert.equal(result.requiresHostConfirmation, true);
    assert.equal(captured[0]?.operation, "delete");
    assert.equal(captured[0]?.sessionUri, "ahp-session:/delete-request-test");
    assert.equal(
      captured[0]?.vscodeSessionUri,
      "agent-host-copilotcli:/delete-request-test",
    );
  } finally {
    restore();
  }
});

test("session list input transition diff detects only newly waiting live chats", () => {
  const waiting = {
    resource: "ahp-session:/input-background",
    status: SessionStatus.InputNeeded,
    statusKey: "input",
    modifiedAt: "2026-12-05T00:00:00Z",
    defaultChat: "ahp-chat:/main",
    isArchived: false,
  } as SessionSummary;
  const first = diffSessionInputTransitions(new Map(), [waiting]);
  assert.deepEqual(first.changed, [waiting.resource]);
  assert.deepEqual(diffSessionInputTransitions(first.next, [waiting]).changed, []);
  assert.deepEqual(
    diffSessionInputTransitions(first.next, [
      { ...waiting, modifiedAt: "2026-12-05T00:00:01Z" },
    ]).changed,
    [waiting.resource],
  );
  assert.deepEqual(
    diffSessionInputTransitions(first.next, [{ ...waiting, isArchived: true }]).changed,
    [],
  );
});

test("input-attention session watch pushes fresh waiting input without a mounted UI and retries probe/delivery failures", async () => {
  clearHealthMonitorState();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-input-attention-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-input-attention-${crypto.randomUUID()}`
      : path.join(tmp, "input-attention.sock");
  const token = "input-attention-token";
  const sessionUri = "ahp-session:/attention-input-1";
  const chatUri = "ahp-chat:/attention-input-1";
  const nowMs = Date.parse("2026-12-06T08:00:00Z");
  const modifiedAt = new Date(nowMs - 5_000).toISOString();
  const previousEndpointDir = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const previousStateDir = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  writeConfig({ notifyOnStall: false });
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "input-attention",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  let detailProbeFailures = 1;
  const server = createMockAhpServer(token, (api) => {
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "1.2.0",
              serverSeq: 1,
              snapshots: [],
            },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: sessionUri,
                  defaultChat: chatUri,
                  provider: "copilotcli",
                  title: "Input Priority",
                  status: SessionStatus.InputNeeded,
                  modifiedAt,
                  chats: [
                    {
                      resource: chatUri,
                      title: "Input Priority",
                      status: SessionStatus.InputNeeded,
                    },
                  ],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const channel = String(msg.params?.channel || msg.params?.resource || "");
        if (channel.startsWith("ahp-session:")) {
          if (detailProbeFailures > 0) {
            detailProbeFailures -= 1;
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: "transient detail probe failure" },
              }),
            );
            return;
          }
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: channel,
                  fromSeq: 1,
                  state: {
                    title: "Input Priority",
                    status: SessionStatus.InputNeeded,
                    modifiedAt,
                    defaultChat: chatUri,
                    chats: [
                      {
                        resource: chatUri,
                        title: "Input Priority",
                        status: SessionStatus.InputNeeded,
                      },
                    ],
                    inputNeeded: [
                      {
                        id: "req-attention",
                        kind: "chatInput",
                        chat: chatUri,
                        turnId: "turn-attention",
                        request: {
                          id: "request-attention",
                          questions: [
                            {
                              id: "answer",
                              kind: "text",
                              message: "What next?",
                              required: true,
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: channel,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InputNeeded,
                    modifiedAt,
                    turns: [],
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "unsubscribe") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      }
    };
  });

  const pushes: PhonePushRequest[] = [];
  const retryResults = [
    { ok: false, status: "failed:transient" },
    { ok: true, status: "pushed" },
  ];
  const restorePush = setPhonePushTransport((request) => {
    pushes.push(request);
    return retryResults.shift() ?? { ok: true, status: "pushed" };
  });
  let simulatedNowMs = nowMs;
  let nextTimerId = 1;
  const retryTimers = new Map<number, { fn: () => void; dueMs: number }>();
  const setRetryTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextTimerId++;
    retryTimers.set(id, { fn, dueMs: simulatedNowMs + ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const clearRetryTimer = (handle: ReturnType<typeof setTimeout>) => {
    retryTimers.delete(handle as unknown as number);
  };
  const abort = new AbortController();
  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    const watchPromise = handleSessionsWatch(
      { nonce: 0 },
      {
        paseo: {} as never,
        signal: abort.signal,
        push: async () => {},
      },
      {
        endpointOptions: { entriesDir },
        now: () => simulatedNowMs,
        setTimer: setRetryTimer,
        clearTimer: clearRetryTimer,
        inputRetryDelayMs: 30_000,
        inputAttentionOnly: true,
      },
    );
    const deadline = Date.now() + 2_000;
    while (retryTimers.size === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(pushes.length, 0);
    assert.equal(retryTimers.size, 1, "daemon-wide input attention must retry transient probe failure");
    const firstRetry = retryTimers.values().next().value as { fn: () => void; dueMs: number };
    retryTimers.clear();
    simulatedNowMs = firstRetry.dueMs;
    firstRetry.fn();
    const deliveryRetryDeadline = Date.now() + 1_000;
    while (pushes.length < 1 && Date.now() < deliveryRetryDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(pushes.length, 1, "detail retry should reach the push transport");
    assert.equal(retryTimers.size, 1, "daemon-wide input attention must retry transient delivery failure");

    const secondRetry = retryTimers.values().next().value as { fn: () => void; dueMs: number };
    retryTimers.clear();
    simulatedNowMs = secondRetry.dueMs;
    secondRetry.fn();
    const successDeadline = Date.now() + 1_000;
    while (pushes.length < 2 && Date.now() < successDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(pushes.length, 2, "watcher-owned retry must deliver after transient failure");
    assert.match(pushes[1].message, /等待你的回答/);
    assert.equal(pushes[1].sessionUri, sessionUri);
    assert.equal(retryTimers.size, 0);
    abort.abort();
    await watchPromise;
  } finally {
    abort.abort();
    restorePush();
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousEndpointDir === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = previousEndpointDir;
    if (previousStateDir === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = previousStateDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("workspace inspection maps linked Git worktrees to the primary repository", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-worktree-map-"));
  const main = path.join(root, "repo");
  const worktree = path.join(root, "repo.worktrees", "feature");
  const gitMeta = path.join(main, ".git", "worktrees", "feature");
  fs.mkdirSync(path.join(main, ".git"), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(gitMeta, { recursive: true });
  fs.mkdirSync(path.join(main, "src"), { recursive: true });
  fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${gitMeta}\n`, "utf8");
  try {
    const inspected = inspectWorkspaceFolder(worktree);
    assert.equal(inspected.isWorktree, true);
    assert.equal(path.resolve(inspected.primaryPath || ""), path.resolve(main));
    assert.equal(
      path.resolve(inspectWorkspaceFolder(path.join(worktree, "src")).primaryPath || ""),
      path.resolve(path.join(main, "src")),
      "workspace subdirectories must retain their relative path in the primary checkout",
    );
    assert.equal(inspectWorkspaceFolder(main).isWorktree, false);
    const namingOnly = path.join(root, "ordinary.worktrees", "feature");
    fs.mkdirSync(namingOnly, { recursive: true });
    assert.equal(
      inspectWorkspaceFolder(namingOnly).isWorktree,
      false,
      "authoritative server inspection must not infer a worktree from its folder name alone",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("attachments list phone uploads and workspace files, re-validate references, and compress large photos at send time", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-attachments-"));
  const paseoHome = path.join(tmp, "paseo-home");
  const uploads = path.join(paseoHome, "uploads");
  const workspace = path.join(tmp, "repo");
  const aliasRoot = `${workspace}-alias`;
  const previousHome = process.env.PASEO_HOME;
  const pngHeader = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
  pngHeader.writeUInt32BE(4032, 16);
  pngHeader.writeUInt32BE(3024, 20);
  const png = (size: number) => Buffer.concat([pngHeader, Buffer.alloc(size - pngHeader.length)]);
  fs.mkdirSync(path.join(uploads, "upload_aaa"), { recursive: true });
  fs.mkdirSync(path.join(uploads, "upload_bbb"), { recursive: true });
  fs.mkdirSync(path.join(uploads, "stray"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "docs"), { recursive: true });
  fs.writeFileSync(path.join(uploads, "upload_aaa", "photo.png"), png(2 * 1024 * 1024));
  fs.writeFileSync(path.join(uploads, "upload_bbb", "huge.png"), png(5 * 1024 * 1024 + 1));
  fs.writeFileSync(path.join(uploads, "upload_bbb", "notes.bin"), Buffer.from("raw"));
  fs.writeFileSync(path.join(uploads, "stray", "ignored.txt"), "x");
  fs.writeFileSync(path.join(uploads, "top-level.txt"), "x");
  fs.writeFileSync(path.join(workspace, "docs", "spec.pdf"), Buffer.from("%PDF-1.7"));
  fs.writeFileSync(path.join(workspace, "pretend.png"), Buffer.from("not-a-png"));
  fs.writeFileSync(path.join(workspace, "program.exe"), Buffer.from("MZ"));
  fs.symlinkSync(workspace, aliasRoot, process.platform === "win32" ? "junction" : "dir");
  const compressorCalls: number[] = [];
  const previousTransformer = setImageTransformer(async ({ maxEdge }) => {
    compressorCalls.push(maxEdge);
    return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  });
  process.env.PASEO_HOME = paseoHome;
  try {
    const inbox = listAttachments({ source: "inbox" });
    const inboxNames = inbox.entries.map((entry) => entry.displayName).sort();
    assert.deepEqual(inboxNames, ["huge.png", "notes.bin", "photo.png"], "only files inside upload_* folders are listed");
    const huge = inbox.entries.find((entry) => entry.displayName === "huge.png")!;
    assert.equal(huge.kind, "file", "images above 5 MB fall back to path references");
    assert.equal(inbox.entries.find((entry) => entry.displayName === "photo.png")!.kind, "image");

    const workspaceList = listAttachments({ source: "workspace", workspaceFolder: workspace });
    const workspaceNames = workspaceList.entries.map((entry) => entry.displayName).sort();
    assert.deepEqual(workspaceNames, ["pretend.png", "spec.pdf"], "unknown binary types are not offered from workspaces");

    const photo = await selectAttachment({
      source: "inbox",
      path: path.join(uploads, "upload_aaa", "photo.png"),
    });
    assert.equal(photo.kind, "image");
    assert.match(photo.thumbnailDataUrl ?? "", /^data:image\/jpeg;base64,/);
    const spec = await selectAttachment({
      source: "workspace",
      workspaceFolder: workspace,
      path: path.join(aliasRoot, "docs", "spec.pdf"),
    });
    assert.equal(spec.kind, "file");
    assert.equal(spec.thumbnailDataUrl, null);

    const expectCode = async (promise: Promise<unknown>, code: string) => {
      await assert.rejects(promise, (error: unknown) => {
        assert.ok(error instanceof BridgeError);
        assert.equal(error.code, code);
        return true;
      });
    };
    await expectCode(
      selectAttachment({ source: "workspace", workspaceFolder: workspace, path: path.join(workspace, "pretend.png") }),
      "IMAGE_SIGNATURE_MISMATCH",
    );
    await expectCode(
      selectAttachment({ source: "inbox", path: path.join(uploads, "stray", "ignored.txt") }),
      "ATTACHMENT_OUTSIDE_ROOT",
    );
    await expectCode(
      selectAttachment({ source: "inbox", path: path.join(workspace, "docs", "spec.pdf") }),
      "ATTACHMENT_OUTSIDE_ROOT",
    );
    await expectCode(
      selectAttachment({ source: "workspace", workspaceFolder: null, path: path.join(workspace, "docs", "spec.pdf") }),
      "WORKSPACE_REQUIRED",
    );

    compressorCalls.length = 0;
    const resolved = await resolveAttachmentsForSend([photo, spec]);
    assert.deepEqual(compressorCalls, [2048], "a 2 MB 4032 px photo is downscaled once before sending");
    assert.equal(resolved.images.length, 1);
    assert.equal(resolved.images[0].mimeType, "image/jpeg");
    assert.equal(resolved.images[0].dataBase64, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64"));
    assert.match(resolved.promptSuffix, /附件文件/);
    assert.ok(resolved.promptSuffix.includes(fs.realpathSync.native(path.join(workspace, "docs", "spec.pdf"))));

    setImageTransformer(null);
    const fallback = await resolveAttachmentsForSend([photo]);
    assert.equal(fallback.images[0].mimeType, "image/png", "without a compressor the original image is sent");
    assert.equal(fallback.images[0].sizeBytes, 2 * 1024 * 1024);

    fs.rmSync(path.join(uploads, "upload_aaa", "photo.png"));
    await expectCode(resolveAttachmentsForSend([photo]), "ATTACHMENT_NOT_FOUND");
  } finally {
    setImageTransformer(previousTransformer);
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    fs.rmSync(aliasRoot, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "Windows image transform applies all 8 EXIF orientations (rotations and mirrors) before encoding",
  { skip: process.platform !== "win32" ? "GDI+ transformer is Windows-only" : false },
  async () => {
    const { execFileSync } = await import("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-exif-"));
    const runPs = (script: string, env: Record<string, string>) =>
      execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
        { env: { ...process.env, ...env }, windowsHide: true, encoding: "utf8" },
      );
    try {
      // 40x20 source: top-left red, top-right green, bottom-left blue, bottom-right yellow.
      runPs(
        String.raw`
Add-Type -AssemblyName System.Drawing
foreach ($o in 1..8) {
  $bmp = New-Object System.Drawing.Bitmap 40, 20
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.FillRectangle([System.Drawing.Brushes]::Red, 0, 0, 20, 10)
  $g.FillRectangle([System.Drawing.Brushes]::Lime, 20, 0, 20, 10)
  $g.FillRectangle([System.Drawing.Brushes]::Blue, 0, 10, 20, 10)
  $g.FillRectangle([System.Drawing.Brushes]::Yellow, 20, 10, 20, 10)
  $g.Dispose()
  $pi = [System.Runtime.Serialization.FormatterServices]::GetUninitializedObject([System.Drawing.Imaging.PropertyItem])
  $pi.Id = 0x0112; $pi.Type = 3; $pi.Len = 2; $pi.Value = [byte[]]@($o, 0)
  $bmp.SetPropertyItem($pi)
  $bmp.Save((Join-Path $env:VSC_EXIF_DIR "o$o.jpg"), [System.Drawing.Imaging.ImageFormat]::Jpeg)
  $bmp.Dispose()
}`,
        { VSC_EXIF_DIR: dir },
      );
      await Promise.all(
        [1, 2, 3, 4, 5, 6, 7, 8].map(async (o) => {
          const out = await transformImage({
            bytes: fs.readFileSync(path.join(dir, `o${o}.jpg`)),
            maxEdge: 4096,
            quality: 95,
          });
          assert.ok(out, `orientation ${o} must transform`);
          fs.writeFileSync(path.join(dir, `out${o}.jpg`), out);
        }),
      );
      const report = runPs(
        String.raw`
Add-Type -AssemblyName System.Drawing
$palette = @{ R = @(255,0,0); G = @(0,255,0); B = @(0,0,255); Y = @(255,255,0) }
foreach ($o in 1..8) {
  $bmp = New-Object System.Drawing.Bitmap (Join-Path $env:VSC_EXIF_DIR "out$o.jpg")
  $w = $bmp.Width; $h = $bmp.Height; $code = ''
  foreach ($pt in @(@(0.25,0.25), @(0.75,0.25), @(0.25,0.75), @(0.75,0.75))) {
    $c = $bmp.GetPixel([int]($w * $pt[0]), [int]($h * $pt[1]))
    $best = ''; $bestD = [double]::MaxValue
    foreach ($k in $palette.Keys) {
      $p = $palette[$k]
      $d = [Math]::Pow($c.R - $p[0], 2) + [Math]::Pow($c.G - $p[1], 2) + [Math]::Pow($c.B - $p[2], 2)
      if ($d -lt $bestD) { $bestD = $d; $best = $k }
    }
    $code += $best
  }
  $bmp.Dispose()
  "$o $w" + 'x' + "$h $code"
}`,
        { VSC_EXIF_DIR: dir },
      );
      // Quadrants listed as TL, TR, BL, BR after the EXIF transform is applied.
      const expected = [
        "1 40x20 RGBY",
        "2 40x20 GRYB",
        "3 40x20 YBGR",
        "4 40x20 BYRG",
        "5 20x40 RBGY",
        "6 20x40 BRYG",
        "7 20x40 YGBR",
        "8 20x40 GYRB",
      ];
      assert.deepEqual(report.trim().split(/\r?\n/).map((l) => l.trim()), expected);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("server handlers handle disconnected host, compose options filtering, create dedupe, follow-up running refusal, and live subscriptions teardown", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-srv-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  const validFolder = path.join(tmp, "proj-a");
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  fs.mkdirSync(validFolder);
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      defaultModel: "claude-opus-4.6",
      defaultThinking: "high",
      blockedModels: ["blocked-model-x", "auto"],
    }),
  );

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  try {
    clearServerDedupeState();

    // 1. Disconnected host returns structured disconnected state
    const offline = await handleListSessions({});
    assert.equal(offline.connected, false);
    assert.match(offline.hostError || "", /VS Code agent host is not running/);

    // 2. Start real named-pipe mock AHP 1.2.0 server
    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vsc-plugin-test-${crypto.randomUUID()}`
        : path.join(tmp, "ahp.sock");
    const token = "mock-token-never-logged";
    fs.writeFileSync(
      path.join(entriesDir, "ep.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "mock-inst",
        protocolVersion: "1.2.0",
        connectionToken: token,
        endpoint: { type: "socket", path: pipePath },
      }),
    );

    let createSessionCount = 0;
    let openSockets = 0;
    const clientRef: { current: MockClientApi | null } = { current: null };
    const runningFlag = true;

    const server = createMockAhpServer(token, (api) => {
      openSockets += 1;
      clientRef.current = api;
      api.onClose = () => {
        openSockets -= 1;
      };
      api.onText = (text) => {
        const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "1.2.0",
                serverSeq: 1,
                snapshots: [
                  {
                    resource: ROOT_CHANNEL,
                    fromSeq: 1,
                    state: {
                      agents: [
                        {
                          provider: "copilotcli",
                          models: [
                            {
                              id: "claude-opus-4.6",
                              name: "Claude Opus 4.6",
                              policyState: "enabled",
                              configSchema: {
                                properties: { thinkingLevel: { enum: ["low", "medium", "high"] } },
                              },
                            },
                            { id: "blocked-model-x", name: "Blocked Model X", policyState: "enabled" },
                            { id: "auto", name: "Auto", policyState: "enabled" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: "ahp-session:/aaa11111-0000-0000-0000-000000000001",
                    defaultChat: "ahp-chat:/ccc11111-0000-0000-0000-000000000001",
                    provider: "copilotcli",
                    title: "Mock Chat",
                    status: runningFlag ? SessionStatus.InProgress : SessionStatus.Idle,
                    workingDirectories: [`file:///${validFolder.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d: string) => d.toLowerCase() + "%3A")}`],
                    modifiedAt: new Date().toISOString(),
                    chats: [
                      {
                        resource: "ahp-chat:/ccc11111-0000-0000-0000-000000000001",
                        title: "Mock Chat",
                        status: runningFlag ? SessionStatus.InProgress : SessionStatus.Idle,
                      },
                    ],
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "createSession") {
          createSessionCount += 1;
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else if (msg.method === "createChat") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        } else if (msg.method === "subscribe") {
          const channel = String(msg.params?.channel || "");
          if (channel.startsWith("ahp-session:")) {
            const chatUri = "ahp-chat:/ccc11111-0000-0000-0000-000000000001";
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: channel,
                    fromSeq: 1,
                    state: {
                      title: "Mock Chat",
                      status: runningFlag ? SessionStatus.InProgress : SessionStatus.Idle,
                      defaultChat: chatUri,
                      chats: [{ resource: chatUri, title: "Mock Chat", status: runningFlag ? SessionStatus.InProgress : SessionStatus.Idle }],
                      inputNeeded: [],
                    },
                  },
                },
              }),
            );
          } else {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: channel,
                    fromSeq: 1,
                    state: {
                      status: runningFlag ? SessionStatus.InProgress : SessionStatus.Idle,
                      turns: [],
                      activeTurn: runningFlag
                        ? { id: "t-run", startedAt: new Date().toISOString(), message: { text: "working" }, responseParts: [] }
                        : undefined,
                    },
                  },
                },
              }),
            );
          }
        }
      };
    });

    await new Promise<void>((resolve) => server.listen(pipePath, resolve));
    try {
      // Compose options filters configured blockedModels and exposes thinking levels + defaults
      const opts = await handleGetComposeOptions({});
      assert.equal(opts.connected, true);
      assert.equal(opts.defaultModel, "claude-opus-4.6");
      assert.equal(opts.defaultThinking, "high");
      assert.deepEqual(opts.blockedModels, ["blocked-model-x", "auto"]);
      assert.deepEqual(opts.models.map((m) => m.id), ["claude-opus-4.6"]);
      assert.deepEqual(opts.models[0].thinkingLevels, ["low", "medium", "high"]);
      assert.equal(opts.folders.length, 1);

      // Policy blocks configured blockedModels entry
      await assert.rejects(
        () =>
          handleCreateChat({
            requestId: "req-blocked",
            cwd: validFolder,
            prompt: "hi",
            model: "blocked-model-x",
          }),
        /blockedModels rule "blocked-model-x"/,
      );

      // When blockedModels is empty (default), all host models are offered
      fs.writeFileSync(
        path.join(stateDir, "config.json"),
        JSON.stringify({ defaultModel: "claude-opus-4.6", defaultThinking: "high" }),
      );
      const optsUnblocked = await handleGetComposeOptions({});
      assert.deepEqual(optsUnblocked.blockedModels, []);
      assert.deepEqual(
        optsUnblocked.models.map((m) => m.id),
        ["claude-opus-4.6", "blocked-model-x", "auto"],
      );
      // Restore blockedModels for remaining assertions in this test
      fs.writeFileSync(
        path.join(stateDir, "config.json"),
        JSON.stringify({
          defaultModel: "claude-opus-4.6",
          defaultThinking: "high",
          blockedModels: ["blocked-model-x", "auto"],
        }),
      );

      // Duplicate-submit guard: two calls with same requestId only create ONCE
      const r1 = await handleCreateChat({
        requestId: "req-dup-1",
        cwd: validFolder,
        prompt: "hello",
        model: "claude-opus-4.6",
        thinking: "high",
      });
      const r2 = await handleCreateChat({
        requestId: "req-dup-1",
        cwd: validFolder,
        prompt: "hello",
        model: "claude-opus-4.6",
        thinking: "high",
      });
      assert.equal(createSessionCount, 1);
      assert.equal(r1.deduplicated, false);
      assert.equal(r2.deduplicated, true);
      assert.equal(r1.resource, r2.resource);

      // Follow-up refused while turn is running
      await assert.rejects(
        () =>
          handleSendFollowUp({
            requestId: "send-1",
            sessionUri: "ahp-session:/aaa11111-0000-0000-0000-000000000001",
            prompt: "next",
          }),
        /turn is currently running/i,
      );

      // Live sessionsWatch subscription emits snapshot and cleans up socket on abort
      const listEvents: SessionsWatchEvent[] = [];
      const listAbort = new AbortController();
      const listPromise = handleSessionsWatch(
        { nonce: 0 },
        {
          paseo: {} as never,
          signal: listAbort.signal,
          push: async (ev) => {
            listEvents.push(SessionsWatchEventSchema.parse(ev));
          },
        },
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(listEvents.length >= 1, true);
      assert.equal(listEvents[0].type, "snapshot");
      listAbort.abort();
      await listPromise;

      // Live chatWatch subscription streams deltas and cleans up on abort
      const chatEvents: ChatWatchEvent[] = [];
      const chatAbort = new AbortController();
      const chatPromise = handleChatWatch(
        {
          sessionUri: "ahp-session:/aaa11111-0000-0000-0000-000000000001",
          maxTurns: 5,
          nonce: 0,
        },
        {
          paseo: {} as never,
          signal: chatAbort.signal,
          push: async (ev) => {
            chatEvents.push(ChatWatchEventSchema.parse(ev));
          },
        },
      );
      try {
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(chatEvents.length >= 1, true);
        assert.equal(chatEvents[0].type, "snapshot");

        // Push a live streaming delta over AHP
        clientRef.current?.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: "ahp-chat:/ccc11111-0000-0000-0000-000000000001",
              action: { type: ActionType.ChatDelta, turnId: "t-run", content: "**流式输出**" },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 260));
        const lastEv = chatEvents[chatEvents.length - 1];
        assert.equal(lastEv.type, "snapshot");
        if (lastEv.type === "snapshot") {
          assert.match(lastEv.detail.turns[0].finalAssistantText, /\*\*流式输出\*\*/);
        }
      } finally {
        chatAbort.abort();
        await chatPromise.catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(openSockets, 0, "all AHP sockets closed cleanly on subscription abort");
    } finally {
      clearHealthMonitorState();
      closeAllActiveSubscriptions();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("subscriptions auto-reconnect with bounded backoff while mounted, refresh sliding-window turn numbers, stop at cap, and abort cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-reconn-"));
  const entriesDir = path.join(tmp, "entries");
  const validFolder = path.join(tmp, "proj-r");
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(validFolder);

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-reconn-${crypto.randomUUID()}`
      : path.join(tmp, "ahp-reconn.sock");
  const token = "reconn-token-never-logged";
  const epPath = path.join(entriesDir, "ep.json");

  let openSockets = 0;
  let serverGeneration = 1;
  let activeClients: MockClientApi[] = [];

  const makeMockTurns = (count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      id: `t-${idx + 1}`,
      startedAt: "2026-11-25T12:00:00Z",
      message: { text: `prompt ${idx + 1}`, model: { id: "claude-opus-4.6" } },
      responseParts: [{ kind: "markdown", content: `reply ${idx + 1} (gen ${serverGeneration})` }],
    }));

  const server = createMockAhpServer(token, (api) => {
    openSockets += 1;
    activeClients.push(api);
    api.onClose = () => {
      openSockets -= 1;
      activeClients = activeClients.filter((c) => c !== api);
    };
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: "ahp-session:/bbbb2222-0000-0000-0000-000000000002",
                  defaultChat: "ahp-chat:/dddd2222-0000-0000-0000-000000000002",
                  provider: "copilotcli",
                  title: `Reconnected Gen ${serverGeneration}`,
                  status: SessionStatus.Idle,
                  workingDirectories: [`file:///${validFolder.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d: string) => d.toLowerCase() + "%3A")}`],
                  modifiedAt: "2026-11-25T12:00:00Z",
                  chats: [{ resource: "ahp-chat:/dddd2222-0000-0000-0000-000000000002", title: "Default", status: SessionStatus.Idle }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const channel = String(msg.params?.channel || "");
        if (channel.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: channel,
                  fromSeq: 1,
                  state: {
                    title: `Reconnected Gen ${serverGeneration}`,
                    status: SessionStatus.Idle,
                    defaultChat: "ahp-chat:/dddd2222-0000-0000-0000-000000000002",
                    chats: [{ resource: "ahp-chat:/dddd2222-0000-0000-0000-000000000002", title: "Default", status: SessionStatus.Idle }],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          // Return 12 turns so a maxTurns=4 window must preserve turn numbers 9..12
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: channel,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.Idle,
                    turns: makeMockTurns(12),
                  },
                },
              },
            }),
          );
        }
      }
    };
  });

  try {
    // 1. Bounded retry cap stops without hot looping when VS Code stays unavailable
    const cappedEvents: SessionsWatchEvent[] = [];
    const capAbort = new AbortController();
    const capPromise = handleSessionsWatch(
      { nonce: 0 },
      {
        paseo: {} as never,
        signal: capAbort.signal,
        push: async (ev) => {
          cappedEvents.push(SessionsWatchEventSchema.parse(ev));
        },
      },
      { backoffMs: [15, 20], maxReconnectAttempts: 2 },
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(cappedEvents.length, 3, "expected 2 reconnecting attempts + 1 paused disconnected event");
    assert.equal(cappedEvents[0].type === "disconnected" && cappedEvents[0].reconnecting, true);
    assert.equal(cappedEvents[1].type === "disconnected" && cappedEvents[1].reconnecting, true);
    assert.equal(cappedEvents[2].type === "disconnected" && cappedEvents[2].reconnecting, false);
    capAbort.abort();
    await capPromise;

    // 2. Start chat watch BEFORE endpoint exists -> auto-reconnects when VS Code appears, then recovers after socket drop
    const chatEvents: ChatWatchEvent[] = [];
    const chatAbort = new AbortController();
    const chatPromise = handleChatWatch(
      {
        sessionUri: "ahp-session:/bbbb2222-0000-0000-0000-000000000002",
        maxTurns: 4,
        nonce: 0,
      },
      {
        paseo: {} as never,
        signal: chatAbort.signal,
        push: async (ev) => {
          chatEvents.push(ChatWatchEventSchema.parse(ev));
        },
      },
      { backoffMs: [25, 40], maxReconnectAttempts: 5 },
    );

    await new Promise((r) => setTimeout(r, 20));
    assert.ok(chatEvents.some((e) => e.type === "disconnected" && e.reconnecting === true));

    // Bring up VS Code mock endpoint
    await new Promise<void>((resolve) => server.listen(pipePath, resolve));
    fs.writeFileSync(
      epPath,
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "reconn-inst",
        protocolVersion: "1.2.0",
        connectionToken: token,
        endpoint: { type: "socket", path: pipePath },
      }),
    );

    await new Promise((r) => setTimeout(r, 150));
    const snap1 = chatEvents.find((e) => e.type === "snapshot");
    assert.ok(snap1 && snap1.type === "snapshot", "should auto-reconnect and emit fresh snapshot");
    assert.equal(snap1.detail.totalTurns, 12);
    assert.equal(snap1.detail.turnOffset, 8);
    assert.deepEqual(
      snap1.detail.turns.map((t) => t.turnNumber),
      [9, 10, 11, 12],
      "sliding 4-turn window of 12 turns must preserve real turn numbers 9..12",
    );

    // Drop the active socket mid-subscription -> should emit disconnected + reconnect with Gen 2 snapshot
    serverGeneration = 2;
    for (const c of [...activeClients]) c.close();
    await new Promise((r) => setTimeout(r, 180));
    const snapshots = chatEvents.filter((e) => e.type === "snapshot");
    assert.ok(snapshots.length >= 2, "should receive fresh snapshot after mid-stream socket close");
    const lastSnap = snapshots[snapshots.length - 1];
    assert.equal(lastSnap.type === "snapshot" && lastSnap.detail.title, "Reconnected Gen 2");

    // Abort cleanly tears down sockets & timers
    chatAbort.abort();
    await chatPromise;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(openSockets, 0, "all sockets closed cleanly on abort");
  } finally {
    closeAllActiveSubscriptions();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("server handlers support workspaceless chat creation, answering questions, tool confirmations, draft persistence, and reducer input/pre-tool preservation", async () => {
  // 1. Reducer preserves pre-tool intro text and structures chatInput + result confirmation
  let detail = sampleDetail();
  const chatUri = detail.chatUri!;
  detail = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatTurnStarted,
      turnId: "t-2",
      startedAt: "2026-11-25T12:10:00Z",
      message: { text: "提问并执行", model: { id: "claude-opus-4.6" } },
    },
  }).detail;
  detail = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: { type: ActionType.ChatDelta, turnId: "t-2", content: "先说明一下上下文。" },
  }).detail;
  detail = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: { type: ActionType.ChatToolCallStart, turnId: "t-2", toolCallId: "tc-9", toolName: "read_file" },
  }).detail;
  detail = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatToolCallComplete,
      turnId: "t-2",
      toolCallId: "tc-9",
      requiresResultConfirmation: true,
      result: { success: true, pastTenseMessage: "Read file" },
    },
  }).detail;
  assert.equal(detail.statusKey, "input");
  assert.equal(detail.inputNeeded.length, 1);
  assert.equal(detail.inputNeeded[0].kind, "toolConfirmation");
  assert.equal(detail.inputNeeded[0].isResultConfirmation, true);

  detail = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatToolCallResultConfirmed,
      turnId: "t-2",
      toolCallId: "tc-9",
      approved: true,
    },
  }).detail;
  assert.equal(detail.inputNeeded.length, 0);
  assert.equal(detail.turns[0].toolCalls[0].status, "completed");

  detail = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatInputRequested,
      turnId: "t-2",
      request: {
        id: "req-q-9",
        questions: [
          {
            id: "answer",
            kind: "single-select",
            message: "请选择方案",
            required: true,
            options: [{ id: "A", label: "方案 A" }, { id: "B", label: "方案 B" }],
          },
        ],
      },
    },
  }).detail;
  assert.equal(detail.statusKey, "input");
  assert.equal(detail.inputNeeded[0].kind, "chatInput");
  assert.equal(detail.inputNeeded[0].requestId, "req-q-9");
  assert.equal(detail.inputNeeded[0].questions?.length, 1);
  assert.equal(detail.inputNeeded[0].questions?.[0].options?.length, 2);

  // Completing turn without extra post-tool deltas preserves pre-tool intro text
  detail = applyAhpActionToDetail(detail, {
    channel: chatUri,
    action: { type: ActionType.ChatTurnComplete, turnId: "t-2", duration: 500 },
  }).detail;
  assert.equal(detail.turns[0].finalAssistantText, "先说明一下上下文。");

  // toolAuthentication deduplicates between SessionInputNeededAdded and ChatToolCallAuthRequired,
  // and ChatError clears stale inputNeeded items cleanly
  let authDetail = sampleDetail();
  authDetail = applyAhpActionToDetail(authDetail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatTurnStarted,
      turnId: "t-3",
      startedAt: "2026-11-25T12:12:00Z",
      message: { text: "MCP OAuth" },
    },
  }).detail;
  authDetail = applyAhpActionToDetail(authDetail, {
    channel: authDetail.resource,
    action: {
      type: ActionType.SessionInputNeededSet,
      request: {
        id: `toolAuthentication:${chatUri}:t-3:tc-auth-1`,
        kind: "toolAuthentication",
        chat: chatUri,
        turnId: "t-3",
        toolCallId: "tc-auth-1",
      },
    },
  }).detail;
  authDetail = applyAhpActionToDetail(authDetail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatToolCallAuthRequired,
      turnId: "t-3",
      toolCallId: "tc-auth-1",
    },
  }).detail;
  assert.equal(authDetail.inputNeeded.length, 1, "toolAuthentication should deduplicate across session & chat channels");
  authDetail = applyAhpActionToDetail(authDetail, {
    channel: chatUri,
    action: {
      type: ActionType.ChatError,
      turnId: "t-3",
      error: { message: "auth failed" },
    },
  }).detail;
  assert.equal(authDetail.statusKey, "error");
  assert.equal(authDetail.inputNeeded.length, 0, "ChatError must clear stale inputNeeded items");

  // 2. Server handlers over real mock named-pipe AHP server
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-act-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      defaultModel: "claude-opus-4.6",
      defaultThinking: "high",
      blockedModels: ["blocked-model-x", "auto"],
    }),
  );

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-act-${crypto.randomUUID()}`
      : path.join(tmp, "ahp-act.sock");
  const token = "act-token-secret";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "act-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const createPayloads: Array<Record<string, unknown>> = [];
  const dispatched: Array<Record<string, unknown>> = [];
  let clientId = "";

  const server = createMockAhpServer(token, (api) => {
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        clientId = String(msg.params?.clientId || "");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "1.2.0",
              serverSeq: 1,
              snapshots: [
                {
                  resource: ROOT_CHANNEL,
                  fromSeq: 1,
                  state: {
                    agents: [
                      {
                        provider: "copilotcli",
                        models: [{ id: "claude-opus-4.6", name: "Claude Opus 4.6", policyState: "enabled" }],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      } else if (msg.method === "createSession") {
        createPayloads.push(msg.params || {});
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      } else if (msg.method === "createChat") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: "ahp-session:/77770001-0000-0000-0000-000000000001",
                  defaultChat: "ahp-chat:/66660001-0000-0000-0000-000000000001",
                  provider: "copilotcli",
                  title: "Interactive Session",
                  status: SessionStatus.InputNeeded,
                  modifiedAt: "2026-11-25T12:00:00Z",
                  chats: [{ resource: "ahp-chat:/66660001-0000-0000-0000-000000000001", title: "Default", status: SessionStatus.InputNeeded }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Interactive Session",
                    status: SessionStatus.InputNeeded,
                    defaultChat: "ahp-chat:/66660001-0000-0000-0000-000000000001",
                    chats: [{ resource: "ahp-chat:/66660001-0000-0000-0000-000000000001", title: "Default", status: SessionStatus.InputNeeded }],
                    inputNeeded: [
                      {
                        id: "ci-1",
                        kind: "chatInput",
                        chat: "ahp-chat:/66660001-0000-0000-0000-000000000001",
                        request: {
                          id: "req-100",
                          questions: [
                            {
                              id: "answer",
                              kind: "single-select",
                              message: "选哪个？",
                              required: true,
                              allowFreeformInput: true,
                              options: [{ id: "A", label: "选项 A" }, { id: "B", label: "选项 B" }],
                            },
                          ],
                        },
                      },
                      {
                        id: "tc-1",
                        kind: "toolConfirmation",
                        chat: "ahp-chat:/66660001-0000-0000-0000-000000000001",
                        turnId: "turn-5",
                        toolCall: {
                          toolCallId: "call-55",
                          toolName: "run_in_terminal",
                          displayName: "终端命令",
                          status: "pending-confirmation",
                          confirmationTitle: "允许运行 ls？",
                        },
                      },
                    ],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InputNeeded,
                    turns: [],
                    activeTurn: { id: "turn-5", startedAt: "2026-11-25T12:00:00Z", message: { text: "go" }, responseParts: [] },
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "dispatchAction") {
        dispatched.push(msg.params || {});
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: msg.params?.channel,
              seq: 2,
              origin: { clientId, clientSeq: msg.params?.clientSeq },
              action: msg.params?.action,
            },
          }),
        );
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    clearServerDedupeState();

    // Workspaceless creation omits workingDirectories
    const created = await handleCreateChat({
      requestId: "wl-1",
      workspaceless: true,
      cwd: null,
      prompt: "无目录测试",
      model: "claude-opus-4.6",
    });
    assert.equal(created.workspaceless, true);
    assert.equal(created.folder, "(workspaceless)");
    assert.equal("workingDirectories" in createPayloads[0], false);

    // Answer input + dedupe
    const ans1 = await handleAnswerInput({
      requestId: "ans-dedupe-1",
      sessionUri: "ahp-session:/77770001-0000-0000-0000-000000000001",
      inputRequestId: "req-100",
      response: "accept",
      answers: { answer: { selected: "A" } },
    });
    const ans2 = await handleAnswerInput({
      requestId: "ans-dedupe-1",
      sessionUri: "ahp-session:/77770001-0000-0000-0000-000000000001",
      inputRequestId: "req-100",
      response: "accept",
      answers: { answer: { selected: "A" } },
    });
    assert.equal(ans1.deduplicated, false);
    assert.equal(ans2.deduplicated, true);
    assert.equal(
      dispatched.filter((d) => (d.action as { type?: string })?.type === ActionType.ChatInputCompleted).length,
      1,
    );

    // Tool confirm + dedupe
    const tc1 = await handleConfirmTool({
      requestId: "tool-dedupe-1",
      sessionUri: "ahp-session:/77770001-0000-0000-0000-000000000001",
      turnId: "turn-5",
      toolCallId: "call-55",
      approved: true,
    });
    const tc2 = await handleConfirmTool({
      requestId: "tool-dedupe-1",
      sessionUri: "ahp-session:/77770001-0000-0000-0000-000000000001",
      turnId: "turn-5",
      toolCallId: "call-55",
      approved: true,
    });
    assert.equal(tc1.deduplicated, false);
    assert.equal(tc2.deduplicated, true);
    assert.equal(
      dispatched.filter((d) => (d.action as { type?: string })?.type === ActionType.ChatToolCallConfirmed).length,
      1,
    );

    // Draft persistence roundtrip, out-of-order stale write protection, & clear
    assert.equal((await handleGetComposeDraft()).draft, null);
    await handleSaveComposeDraft({
      draft: {
        title: "中文标题草稿",
        prompt: "未发送的提示词",
        cwd: "",
        workspaceless: true,
        model: "claude-opus-4.6",
        thinking: "high",
        updatedAt: "2026-11-25T12:30:00Z",
      },
    });
    // Out-of-order older draft must NOT overwrite newer draft
    const staleRes = await handleSaveComposeDraft({
      draft: {
        title: "旧草稿",
        prompt: "过时的内容",
        cwd: "",
        workspaceless: false,
        model: "claude-opus-4.6",
        thinking: "high",
        updatedAt: "2026-11-25T12:20:00Z",
      },
    });
    assert.equal(staleRes.saved, false);
    const loaded = await handleGetComposeDraft();
    assert.equal(loaded.draft?.title, "中文标题草稿");
    assert.equal(loaded.draft?.workspaceless, true);
    const unsafeClear = await handleSaveComposeDraft({ draft: null });
    assert.equal(unsafeClear.saved, false, "unversioned null clear must never silently delete live compose draft");
    const safeClear = await handleSaveComposeDraft({
      draft: null,
      expectedRevision: loaded.currentRevision ?? 1,
    });
    assert.equal(safeClear.saved, true);
    assert.equal((await handleGetComposeDraft()).draft, null);
  } finally {
    clearHealthMonitorState();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("Antigravity weekly limit countdown becomes an expiring absolute usage-dashboard signal", () => {
  const parsed = parseAgyQuotaResetCountdown(
    "You have exceeded your individual weekly usage limit. Please retry after it resets in 155h9m0s.",
    "2026-12-09T19:56:53+08:00",
  );
  assert.deepEqual(parsed, {
    observedAt: "2026-12-09T11:56:53.000Z",
    resetsAt: "2026-12-15T23:05:53.000Z",
    remainingSeconds: 558_540,
    detail:
      "You have exceeded your individual weekly usage limit. Please retry after it resets in 155h9m0s.",
  });
  assert.equal(
    parseAgyQuotaResetCountdown("daily 5h request limit resets in 20m", parsed?.observedAt),
    null,
    "only the individual weekly usage-limit message is eligible",
  );

  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-agy-quota-reset-"));
  try {
    const runDir = path.join(runsDir, "agy-mobile-selection-copy-20261209-194500");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run_meta.json"),
      JSON.stringify({
        run_id: "agy-mobile-selection-copy-20261209-194500",
        finished_at: "2026-12-09T19:56:53+08:00",
      }),
    );
    fs.writeFileSync(
      path.join(runDir, "summary.json"),
      JSON.stringify({
        status: "error",
        detail:
          "You have exceeded your individual weekly usage limit. Please retry after it resets in 155h9m0s.",
      }),
    );

    const evidence = findLatestAgyQuotaResetEvidence(
      Date.parse("2026-12-09T12:00:00Z"),
      { runsDir },
    );
    assert.equal(evidence?.runId, "agy-mobile-selection-copy-20261209-194500");
    assert.equal(evidence?.resetsAt, "2026-12-15T23:05:53.000Z");
    assert.equal(
      findLatestAgyQuotaResetEvidence(
        Date.parse("2026-12-16T00:00:00Z"),
        { runsDir },
      ),
      null,
      "expired countdown evidence must not keep claiming a future reset",
    );

    const card: UsageSourceCard = {
      id: "intel-ai-portals:antigravity",
      title: "Gemini",
      subtitle: null,
      category: "enterprise_portal",
      provider: "gemini",
      status: "available",
      statusLabel: "可用",
      statusMessage: null,
      observedAt: "2026-12-09T11:00:00.000Z",
      sourceLabel: "internal quota portal",
      limitations: [],
      windows: [{
        id: "weekly-0",
        label: "Antigravity 最近 7 天用量（估算窗口）",
        used: 0.04,
        limit: 50,
        remaining: 49.96,
        percentUsed: 0.1,
        percentRemaining: 99.9,
        unit: "USD",
        periodLabel: "滚动窗口",
        resetsAt: null,
      }],
      facts: [
        {
          id: "estimated-reset",
          label: "预计重置（个人周期）",
          value: "约 12/15 PT",
          tone: "warning",
          prominence: "primary",
        },
      ],
      breakdowns: [],
    };
    const augmented = augmentAntigravityQuotaReset([card], evidence);
    assert.equal(augmented[0]?.facts[0]?.id, "agy-weekly-limit");
    assert.equal(augmented[0]?.facts[0]?.value, "$50/周 · 已用尽");
    assert.equal(augmented[0]?.facts[1]?.id, "agy-weekly-reset-observed");
    assert.equal(augmented[0]?.facts.some((item) => item.id === "estimated-reset"), false);
    assert.equal(augmented[0]?.windows.length, 0);
    const estimateFact = augmented[0]?.facts.find((item) => item.id === "rolling-estimate");
    assert.equal(estimateFact?.prominence, "secondary");
    assert.match(estimateFact?.value ?? "", /0\.04.*非 CLI 限额计量/);
    assert.match(augmented[0]?.facts[1]?.value ?? "", /本机时间/);
    assert.doesNotMatch(augmented[0]?.facts[1]?.value ?? "", /PT/);
    assert.match(
      augmented[0]?.limitations.at(-1) ?? "",
      /不能套入 \$50 算剩余/,
    );

    const noEvidence = augmentAntigravityQuotaReset([card], null)[0];
    assert.equal(noEvidence?.windows.length, 0);
    assert.equal(
      noEvidence?.facts.find((item) => item.id === "rolling-estimate")?.prominence,
      "primary",
    );
    assert.equal(
      noEvidence?.facts.find((item) => item.id === "cli-limit-status")?.prominence,
      "secondary",
    );

    const oldTeamCard: UsageSourceCard = {
      ...card,
      id: "intel-ai-portals:team",
      title: "团队",
      windows: [],
      facts: [],
      breakdowns: [
        {
          id: "budget",
          title: "预算已消耗（各自预算口径）",
          unit: "USD",
          rows: [
            {
              id: "team-1",
              label: "示例团队（+1 团队）",
              value: 3944,
              valueLabel: "27%",
            },
          ],
        },
        {
          id: "avg-copilot-curS",
          title: "GitHub Copilot：本月实际花费 / 人",
          unit: "USD",
          rows: [
            {
              id: "me",
              label: "我",
              value: 459.69,
              valueLabel: "$460",
            },
          ],
        },
        {
          id: "avg-gemini-curS",
          title: "Gemini：本月估算成本 / 人",
          unit: "USD",
          rows: [
            {
              id: "team-1",
              label: "示例团队",
              value: 14,
              valueLabel: "$14",
            },
          ],
        },
      ],
    };
    const copilotCard: UsageSourceCard = {
      ...card,
      id: "intel-ai-portals:copilot-budget",
      title: "GitHub Copilot",
      windows: [{
        id: "copilot-cap",
        label: "本月已用",
        used: 464.49,
        limit: 1500,
        remaining: 1035.51,
        percentUsed: 31,
        percentRemaining: 69,
        unit: "USD",
        periodLabel: "自然月",
        resetsAt: null,
      }],
      facts: [],
    };
    const sanitizedTeam = augmentAntigravityQuotaReset(
      [card, copilotCard, oldTeamCard],
      evidence,
    ).find((item) => item.id === oldTeamCard.id);
    assert.equal(
      sanitizedTeam?.breakdowns?.some((item) => item.id.startsWith("avg-gemini-")),
      false,
    );
    assert.equal(
      sanitizedTeam?.facts.some((item) => item.id === "gemini-team-coverage"),
      true,
    );
    assert.equal(sanitizedTeam?.breakdowns?.[0]?.id, "avg-copilot-curS");
    assert.equal(sanitizedTeam?.breakdowns?.[0]?.rows[0]?.value, 464.49);
    assert.equal(sanitizedTeam?.breakdowns?.[0]?.rows[0]?.sublabel, "Copa · 当前个人实际花费");
    assert.match(sanitizedTeam?.breakdowns?.[1]?.title ?? "", /Tokens/);
    assert.equal(
      sanitizedTeam?.breakdowns?.[1]?.rows[0]?.label,
      "示例团队 · 直属团队",
    );
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test("health monitor detects Turn #11 silent interrupt, client-tool stall, idle stall, and live Antigravity runs", () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-agy-runs-"));
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;
  try {
    const runDir = path.join(tmpAgy, "runs", "20260110-091000-bb0022");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run_meta.json"),
      JSON.stringify({
        run_id: "20260110-091000-bb0022",
        pid: process.pid,
        cwd: "C:\\work\\proj-a",
        requested_model: "gemini-2.5-pro",
        started_at: "2026-11-26T09:10:00Z",
        status: "running",
      }),
    );
    fs.writeFileSync(
      path.join(runDir, "progress.jsonl"),
      JSON.stringify({ seq: 1, ts: "2026-11-26T09:10:05Z", elapsed_s: 5, kind: "says", line: "[agy 00:05] says: Gemini 正在分析代码" }) + "\n",
    );

    const tAgyNow = Date.parse("2026-11-26T09:25:00Z");
    const runs = scanRecentAgyRuns(tAgyNow);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].alive, true);
    assert.equal(runs[0].runId, "20260110-091000-bb0022");
    assert.match(runs[0].lastLine || "", /正在分析代码/);

    const baseDetail: SessionDetail = {
      resource: "ahp-session:/health-1",
      chatUri: "ahp-chat:/health-c1",
      defaultChat: "ahp-chat:/health-c1",
      title: "Phone @Gemini Test",
      provider: "copilotcli",
      status: SessionStatus.Idle,
      statusKey: "idle",
      statusLabel: "idle",
      folder: "C:\\work\\unrelated",
      folderName: "unrelated",
      workspaceless: false,
      model: DEFAULT_MODEL_ID,
      modifiedAt: "2026-11-26T09:00:00Z",
      createdAt: "2026-11-26T08:00:00Z",
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      activeClients: [],
      turns: [
        {
          id: "t-11",
          turnNumber: 11,
          startedAt: "2026-11-26T00:39:11Z",
          userText: "@Gemini 修一下",
          model: DEFAULT_MODEL_ID,
          toolCalls: [
            {
              id: "tc-search",
              name: "tool_search_tool",
              displayName: "Search tools",
              arg: "antigravity",
              status: "error",
              contributorKind: "client",
              contributorClientId: "9241dfc6-dead",
              errorMessage: "Client 9241dfc6-dead disconnected before completing Search tools",
            },
          ],
          assistantParts: [],
          finalAssistantText: "",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 11,
      turnOffset: 10,
      source: "ahp",
      activity: null,
    };

    // 1. Silent Turn #11 death (status=idle, state=complete, failed tool + empty reply)
    const hInterrupted = evaluateDetailHealth(baseDetail, { agyRuns: [] });
    assert.equal(hInterrupted.state, "interrupted");
    assert.equal(hInterrupted.canRetry, true);
    assert.match(hInterrupted.detail || "", /disconnected/i);

    // 2. Client-tool hang (>90s on contributorKind=client)
    const nowMs = Date.parse("2026-11-26T00:42:00Z");
    const clientHungDetail: SessionDetail = {
      ...baseDetail,
      resource: "ahp-session:/health-2",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      modifiedAt: "2026-11-26T00:39:11Z",
      activeClients: [{ clientId: "9241dfc6-dead", toolsCount: 1 }],
      turns: [
        {
          ...baseDetail.turns[0],
          state: "running",
          toolCalls: [
            {
              id: "tc-search",
              name: "tool_search_tool",
              displayName: "Search tools",
              arg: "antigravity",
              status: "running",
              contributorKind: "client",
              contributorClientId: "9241dfc6-dead",
            },
          ],
        },
      ],
    };
    const hClientStall = evaluateDetailHealth(clientHungDetail, {
      nowMs,
      lastProgressMs: Date.parse("2026-11-26T00:39:11Z"),
      agyRuns: [],
    });
    assert.equal(hClientStall.state, "stalled_client_tool");
    assert.equal(hClientStall.stuckClientId, "9241dfc6-dead");
    assert.equal(hClientStall.stuckToolName, "Search tools");

    // 3. Regular stall (> 5 min with no progress)
    const idleStallDetail: SessionDetail = {
      ...clientHungDetail,
      resource: "ahp-session:/health-3",
      turns: [{ ...clientHungDetail.turns[0], toolCalls: [] }],
    };
    const hStalled = evaluateDetailHealth(idleStallDetail, {
      nowMs: Date.parse("2026-11-26T00:46:00Z"),
      lastProgressMs: Date.parse("2026-11-26T00:39:11Z"),
      agyRuns: [],
    });
    assert.equal(hStalled.state, "stalled");
    assert.equal(hStalled.canRetry, true);

    // 4. Delegated Antigravity run alive in matching workspace (launched via attached agy-runner.py backgroundWork) suppresses false stall!
    const delegatedDetail: SessionDetail = {
      ...idleStallDetail,
      resource: "ahp-session:/health-4",
      folder: "C:\\work\\proj-a",
      folderName: "proj-a",
      backgroundWork: [
        {
          id: "shell:agy-proj-a",
          kind: "shell",
          label: "Run Gemini",
          command: "python agy-runner.py run --brief-file task.md --cwd C:\\work\\proj-a",
          startedAt: "2026-11-26T09:10:00Z",
        },
      ],
    };
    const hDelegated = evaluateDetailHealth(delegatedDetail, {
      nowMs: tAgyNow,
      lastProgressMs: Date.parse("2026-11-26T09:10:00Z"),
      agyRuns: runs,
    });
    assert.equal(hDelegated.state, "delegated_running");
    assert.equal(hDelegated.agyRun?.runId, "20260110-091000-bb0022");

    // 5. Summary health surfaces delegated_running for matching session (reusing verified exact diagnosis)
    const hSum = evaluateSummaryHealth(
      {
        resource: "ahp-session:/health-4",
        defaultChat: null,
        title: "Delegated",
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "C:\\work\\proj-a",
        folderName: "proj-a",
        workspaceless: false,
        workingDirectories: [],
        chatCount: 1,
        chats: [],
        model: DEFAULT_MODEL_ID,
        external: false,
        createdAt: null,
        modifiedAt: "2026-11-26T09:10:00Z",
      },
      { nowMs: tAgyNow, agyRuns: runs },
    );
    assert.equal(hSum?.state, "delegated_running");
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});


test("describeInputNeeded extracts full Markdown descriptions, K6n heading/body, planReview, shellAuth, and tool details", () => {
  const richAsk = describeInputNeeded(
    {
      id: "ci-rich",
      kind: "chatInput",
      chat: "ahp-chat:/c1",
      request: {
        id: "req-rich-1",
        title: "架构方案确认",
        message: { value: "请查看以下 **说明** 并选择方案" },
        description: "补充背景：将影响手机端渲染逻辑",
        planReview: { title: "迁移计划", content: "1. 备份\n2. 切换" },
        shellAuthentication: { command: "git push origin main", prompt: "Enter passphrase:", program: "ssh" },
        questions: [
          {
            id: "q1",
            kind: "single-select",
            message: { value: "使用哪种滚动策略？\n\n仅在用户靠近底部时跟随，避免打断历史阅读。" },
            options: [
              { id: "smart", label: "智能跟随", description: "底部自动跟随，上滑立即停止" },
            ],
          },
        ],
      },
    } as never,
    "ahp-chat:/c1",
  );
  assert.equal(richAsk.title, "架构方案确认");
  assert.match(richAsk.message || "", /\*\*说明\*\*/);
  assert.match(richAsk.description || "", /补充背景/);
  assert.equal(richAsk.planReview?.title, "迁移计划");
  assert.match(richAsk.planReview?.content || "", /1\. 备份/);
  assert.equal(richAsk.shellAuth?.command, "git push origin main");
  assert.equal(richAsk.questions?.[0]?.message, "使用哪种滚动策略？");
  assert.match(richAsk.questions?.[0]?.description || "", /仅在用户靠近底部/);
  assert.equal(richAsk.questions?.[0]?.options?.[0]?.description, "底部自动跟随，上滑立即停止");

  const richTool = describeInputNeeded(
    {
      id: "tc-rich",
      kind: "toolConfirmation",
      chat: "ahp-chat:/c1",
      turnId: "t-1",
      toolCall: {
        toolCallId: "call-9",
        toolName: "run_in_terminal",
        displayName: "终端命令",
        confirmationTitle: "允许运行部署脚本？",
        confirmationMessage: { value: "将执行 `npm run build` 并重启服务。" },
        disclaimer: "仅影响本地测试环境",
        riskAssessment: "中等风险：会覆盖本地构建产物",
        toolInput: '{"command":"npm run build"}',
        confirmationOptions: [
          { id: "allow-once", label: "允许一次", description: "仅放行本次执行", kind: "approve" },
          { id: "deny", label: "拒绝", kind: "deny" },
        ],
      },
    } as never,
    "ahp-chat:/c1",
  );
  assert.match(richTool.confirmationMessage || "", /npm run build/);
  assert.equal(richTool.disclaimer, "仅影响本地测试环境");
  assert.match(richTool.riskAssessment || "", /中等风险/);
  assert.match(richTool.toolInput || "", /npm run build/);
  assert.equal(richTool.toolOptions?.[0]?.description, "仅放行本次执行");
});

test("applyAhpActionToDetail preserves completed turn references, updates pending messages/usage, and partitions stage chats", () => {
  const completedTurn = {
    id: "turn-1",
    turnNumber: 1,
    startedAt: "2026-11-26T08:00:00Z",
    userText: "第一轮",
    model: DEFAULT_MODEL_ID,
    toolCalls: [{ id: "tc-sub-1", name: "subagent", displayName: "子代理", arg: "audit", status: "completed" }],
    assistantParts: ["第一段", "第二段"],
    finalAssistantText: "第一段\n第二段",
    inputRequests: [],
    errors: [],
    state: "complete",
  };
  const runningTurn = {
    id: "turn-2",
    turnNumber: 2,
    startedAt: "2026-11-26T08:05:00Z",
    userText: "第二轮",
    model: DEFAULT_MODEL_ID,
    toolCalls: [],
    assistantParts: ["前半段"],
    finalAssistantText: "前半段",
    inputRequests: [],
    errors: [],
    state: "running",
  };

  // Monotonic getTurnReplyText joins ALL parts (never collapses on tool call)
  assert.equal(getTurnReplyText(completedTurn), "第一段\n第二段");

  let detail: SessionDetail = {
    resource: "ahp-session:/struct-1",
    chatUri: "ahp-chat:/main",
    defaultChat: "ahp-chat:/main",
    title: "Structural Sharing",
    provider: "copilotcli",
    status: SessionStatus.InProgress,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\alpha",
    folderName: "alpha",
    workspaceless: false,
    model: DEFAULT_MODEL_ID,
    modifiedAt: "2026-11-26T08:05:00Z",
    createdAt: "2026-11-26T08:00:00Z",
    chats: [
      { resource: "ahp-chat:/main", title: "主对话", status: SessionStatus.InProgress, statusKey: "running", statusLabel: "running", modifiedAt: "2026-11-26T08:05:00Z", isDefault: true, originKind: "user", interactivity: "interactive" },
      { resource: "ahp-chat:/stage-1", title: "Plan Stage", status: SessionStatus.Idle, statusKey: "idle", statusLabel: "idle", modifiedAt: "2026-11-26T08:01:00Z", isDefault: false, originKind: "tool", toolCallId: "tc-sub-1", interactivity: "read-only" },
    ],
    inputNeeded: [],
    pendingMessages: [],
    activeClients: [{ clientId: "dead-client-1", toolsCount: 1 }],
    turns: [completedTurn, runningTurn],
    totalTurns: 2,
    turnOffset: 0,
    source: "ahp",
    activity: null,
  };

  // Partition separates read-only tool stage chat and links it to turn-1
  const part = partitionSessionChats(detail.chats, detail.defaultChat, detail.turns);
  assert.equal(part.peerChats.length, 1);
  assert.equal(part.stageChats.length, 1);
  assert.equal(part.stageChats[0].turnNumber, 1);
  assert.equal(part.stagesByTurnId["turn-1"]?.length, 1);

  // Streaming delta must NOT clone earlier completed turn-1!
  const rDelta = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: { type: ActionType.ChatDelta, turnId: "turn-2", content: "，增量内容" },
  });
  assert.equal(rDelta.outcome.changed, true);
  assert.strictEqual(rDelta.detail.turns[0], completedTurn, "completed turn reference must be preserved");
  assert.notStrictEqual(rDelta.detail.turns[1], runningTurn);
  assert.equal(rDelta.detail.turns[1].finalAssistantText, "前半段，增量内容");
  detail = rDelta.detail;

  // Pending message set / reorder / remove / turn-started cleanup
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: { type: ActionType.ChatPendingMessageSet, id: "q-1", kind: "queued", message: { text: "排队 1" } },
  }).detail;
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: { type: ActionType.ChatPendingMessageSet, id: "q-2", kind: "queued", message: { text: "排队 2" } },
  }).detail;
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: { type: ActionType.ChatQueuedMessagesReordered, order: ["q-2", "q-1"] },
  }).detail;
  assert.deepEqual(detail.pendingMessages?.map((m) => m.id), ["q-2", "q-1"]);

  // A steering message mirrored as queued with the same id must not appear twice
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: { type: ActionType.ChatPendingMessageSet, id: "s-1", kind: "steering", message: { text: "插队" } },
  }).detail;
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: { type: ActionType.ChatPendingMessageSet, id: "s-1", kind: "queued", message: { text: "插队" } },
  }).detail;
  assert.equal(detail.pendingMessages?.filter((m) => m.id === "s-1").length, 1);
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: { type: ActionType.ChatPendingMessageRemoved, id: "s-1" },
  }).detail;
  assert.deepEqual(detail.pendingMessages?.map((m) => m.id), ["q-2", "q-1"]);

  // ChatTurnStarted consumes queuedMessageId
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: { type: ActionType.ChatTurnStarted, turnId: "turn-3", queuedMessageId: "q-2", message: { text: "排队 2" } },
  }).detail;
  assert.deepEqual(detail.pendingMessages?.map((m) => m.id), ["q-1"]);

  // ChatUsage updates turn usage & sessionUsage
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: {
      type: ActionType.ChatUsage,
      turnId: "turn-3",
      usage: {
        inputTokens: 1000,
        outputTokens: 200,
        _meta: { copilotUsage: { totalNanoAiu: 1_000_000_000, sessionTotalNanoAiu: 2_500_000_000 } },
      },
    },
  }).detail;
  assert.equal(detail.turns[2].usage?.credits, 1);
  assert.equal(detail.sessionUsage?.totalCredits, 2.5);

  // VS Code may report sessionTotalNanoAiu = 0 on a billed turn; total must not drop below the turn sum
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-chat:/main",
    action: {
      type: ActionType.ChatUsage,
      turnId: "turn-3",
      usage: { inputTokens: 1000, outputTokens: 54, _meta: { copilotUsage: { totalNanoAiu: 6_525_000_000, sessionTotalNanoAiu: 0 } } },
    },
  }).detail;
  assert.equal(detail.turns[2].usage?.credits, 6.525);
  assert.equal(detail.sessionUsage?.totalCredits, 6.525);

  // SessionActiveClientRemoved removes released client
  detail = applyAhpActionToDetail(detail, {
    channel: "ahp-session:/struct-1",
    action: { type: ActionType.SessionActiveClientRemoved, clientId: "dead-client-1" },
  }).detail;
  assert.equal(detail.activeClients?.length, 0);
});

test("server RPCs support default model, steer/queue/edit/remove, active-client release, and per-chat draft persistence", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-r2-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  // Config with stale unsupported defaultThinking="high" -> must NOT be advertised for DeepSeek Chat
  fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ defaultThinking: "high" }));

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-r2-${crypto.randomUUID()}`
      : path.join(tmp, "r2.sock");
  const token = "r2-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "r2-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const dispatched: Array<Record<string, unknown>> = [];
  let steeringMsg: { id: string; message: Record<string, unknown> } | null = null;
  const pendingQueued: Array<{ id: string; message: Record<string, unknown> }> = [];
  const server = createMockAhpServer(token, (api) => {
    let clientId = "c";
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        clientId = String(msg.params?.clientId || "c");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "1.2.0",
              serverSeq: 1,
              snapshots: [
                {
                  resource: ROOT_CHANNEL,
                  fromSeq: 1,
                  state: {
                    agents: [
                      {
                        provider: "copilotcli",
                        models: [{ id: DEFAULT_MODEL_ID, name: "DeepSeek Chat", policyState: "enabled" }],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: "ahp-session:/r2-1",
                  defaultChat: "ahp-chat:/r2-c1",
                  provider: "copilotcli",
                  title: "R2 Session",
                  status: SessionStatus.InProgress,
                  modifiedAt: new Date().toISOString(),
                  chats: [{ resource: "ahp-chat:/r2-c1", title: "Main", status: SessionStatus.InProgress }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "R2 Session",
                    status: SessionStatus.InProgress,
                    defaultChat: "ahp-chat:/r2-c1",
                    chats: [{ resource: "ahp-chat:/r2-c1", title: "Main", status: SessionStatus.InProgress }],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InProgress,
                    turns: [],
                    activeTurn: { id: "t-1", startedAt: new Date().toISOString(), message: { text: "go" }, responseParts: [] },
                    steeringMessage: steeringMsg,
                    queuedMessages: [...pendingQueued],
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "dispatchAction") {
        dispatched.push(msg.params || {});
        const act = msg.params?.action as
          | { type?: string; id?: string; kind?: string; message?: Record<string, unknown> }
          | undefined;
        if (act?.type === ActionType.ChatPendingMessageSet && act.id && act.message) {
          if (act.kind === "steering") {
            steeringMsg = { id: act.id, message: act.message };
          } else {
            const idx = pendingQueued.findIndex((q) => q.id === act.id);
            const entry = { id: act.id, message: act.message };
            if (idx >= 0) pendingQueued[idx] = entry;
            else pendingQueued.push(entry);
          }
        } else if (act?.type === ActionType.ChatPendingMessageRemoved && act.id) {
          if (act.kind === "steering") steeringMsg = null;
          else {
            const idx = pendingQueued.findIndex((q) => q.id === act.id);
            if (idx >= 0) pendingQueued.splice(idx, 1);
          }
        }
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: msg.params?.channel,
              seq: dispatched.length + 1,
              origin: { clientId, clientSeq: msg.params?.clientSeq },
              action: msg.params?.action,
            },
          }),
        );
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    clearServerDedupeState();

    // 1. Default model is DEFAULT_MODEL_ID; unsupported config defaultThinking is stripped to null
    const opts = await handleGetComposeOptions({});
    assert.equal(opts.defaultModel, DEFAULT_MODEL_ID);
    assert.equal(opts.defaultThinking, null);
    assert.equal(opts.models[0].isDefault, true);
    assert.deepEqual(opts.models[0].thinkingLevels, []);

    // 2. Steer & Queue succeed while running
    const steered = await handleSendFollowUp({
      requestId: "r2-steer-1",
      sessionUri: "ahp-session:/r2-1",
      prompt: "插队修正",
      mode: "steer",
    });
    assert.equal(steered.mode, "steering");
    assert.ok(steered.pendingId);

    const queued = await handleSendFollowUp({
      requestId: "r2-queue-1",
      sessionUri: "ahp-session:/r2-1",
      prompt: "排队任务",
      mode: "queue",
    });
    assert.equal(queued.mode, "queued");
    assert.ok(queued.pendingId);

    // 3. Direct pending-message edit MUST fail closed (PENDING_EDIT_UNSUPPORTED) with ZERO wire actions;
    //    remove pending message continues to work cleanly.
    const countBeforeEdit = dispatched.length;
    await assert.rejects(
      () =>
        handleEditPendingMessage({
          requestId: "r2-edit-1",
          sessionUri: "ahp-session:/r2-1",
          id: queued.pendingId!,
          kind: "queued",
          prompt: "编辑后的排队任务",
        }),
      (err: unknown) => err instanceof BridgeError && err.code === "PENDING_EDIT_UNSUPPORTED",
    );
    assert.equal(dispatched.length, countBeforeEdit, "handleEditPendingMessage must NEVER dispatch ChatPendingMessageSet");

    const removed = await handleRemovePendingMessage({
      requestId: "r2-rm-1",
      sessionUri: "ahp-session:/r2-1",
      id: queued.pendingId!,
      kind: "queued",
    });
    assert.equal(removed.id, queued.pendingId);

    const countBeforeConsumedEdit = dispatched.length;
    await assert.rejects(
      () =>
        handleEditPendingMessage({
          requestId: "r2-edit-consumed",
          sessionUri: "ahp-session:/r2-1",
          id: queued.pendingId!,
          kind: "queued",
          prompt: "绝不应重新创建已消费项",
        }),
      (err: unknown) => err instanceof BridgeError && err.code === "PENDING_EDIT_UNSUPPORTED",
    );
    assert.equal(dispatched.length, countBeforeConsumedEdit, "must not dispatch ChatPendingMessageSet for consumed item");

    // 4. Release hung active client
    const rel = await handleReleaseActiveClient({
      sessionUri: "ahp-session:/r2-1",
      clientId: "9241dfc6-dead",
    });
    assert.equal(rel.clientId, "9241dfc6-dead");
    assert.ok(
      dispatched.some(
        (d) => (d.action as { type?: string; clientId?: string })?.type === ActionType.SessionActiveClientRemoved,
      ),
    );

    // 5. Per-chat draft RPC roundtrip + out-of-order guard
    assert.equal((await handleGetChatDraft({ sessionUri: "ahp-session:/r2-1" })).draft, null);
    await handleSaveChatDraft({
      sessionUri: "ahp-session:/r2-1",
      draft: {
        sessionUri: "ahp-session:/r2-1",
        prompt: "未发送的追问草稿",
        model: DEFAULT_MODEL_ID,
        thinking: null,
        inputDrafts: { "req-1": { q1: { selected: "opt-a" } } },
        updatedAt: "2026-11-26T09:10:00Z",
      },
    });
    const stale = await handleSaveChatDraft({
      sessionUri: "ahp-session:/r2-1",
      draft: {
        sessionUri: "ahp-session:/r2-1",
        prompt: "旧草稿",
        model: null,
        thinking: null,
        updatedAt: "2026-11-26T09:05:00Z",
      },
    });
    assert.equal(stale.saved, false);
    const loaded = await handleGetChatDraft({ sessionUri: "ahp-session:/r2-1" });
    assert.equal(loaded.draft?.prompt, "未发送的追问草稿");
    assert.equal(loaded.draft?.inputDrafts?.["req-1"]?.q1?.selected, "opt-a");
    const unsafeChatClear = await handleSaveChatDraft({ sessionUri: "ahp-session:/r2-1", draft: null });
    assert.equal(unsafeChatClear.saved, false, "unversioned null clear must never silently delete live chat draft");
    const safeChatClear = await handleSaveChatDraft({
      sessionUri: "ahp-session:/r2-1",
      draft: null,
      expectedRevision: loaded.currentRevision ?? 1,
    });
    assert.equal(safeChatClear.saved, true);
    assert.equal((await handleGetChatDraft({ sessionUri: "ahp-session:/r2-1" })).draft, null);
  } finally {
    clearHealthMonitorState();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("hermetic test safety: real push transport is blocked without env overrides and Mock Chat initial mount never emits pushes", async () => {
  clearHealthMonitorState();
  const prevDisable = process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_STALL_PUSH;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-hermetic-proof-"));
  const entriesDir = path.join(tmp, "entries");
  fs.mkdirSync(entriesDir);
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-hermetic-${crypto.randomUUID()}`
      : path.join(tmp, "hermetic.sock");
  const token = "hermetic-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "hermetic-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  // Reproduces the exact 2026-11-26 Mock Chat fixture (ancient startedAt + empty running turn)
  const server = createMockAhpServer(token, (api) => {
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: "ahp-session:/mock-stale-1",
                  defaultChat: "ahp-chat:/mock-stale-c1",
                  provider: "copilotcli",
                  title: "Mock Chat",
                  status: SessionStatus.InProgress,
                  modifiedAt: "2026-11-25T12:00:00Z",
                  chats: [{ resource: "ahp-chat:/mock-stale-c1", title: "Mock Chat", status: SessionStatus.InProgress }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Mock Chat",
                    status: SessionStatus.InProgress,
                    defaultChat: "ahp-chat:/mock-stale-c1",
                    chats: [{ resource: "ahp-chat:/mock-stale-c1", title: "Mock Chat", status: SessionStatus.InProgress }],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InProgress,
                    turns: [],
                    activeTurn: { id: "t-stale", startedAt: "2026-11-25T12:00:00Z", message: { text: "working" }, responseParts: [] },
                  },
                },
              },
            }),
          );
        }
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    // 1. Even with VSC_DISABLE_STALL_PUSH unset and NO fake transport, real push is hard-blocked
    assert.equal(locatePushHelper(), null);
    const direct = await sendPhonePush({ title: "Mock Chat", state: "长时间无进展（可能卡住）" });
    assert.equal(direct.ok, false);
    assert.equal(direct.status, "blocked:test-runner");

    // 2. Even with a fake transport installed, initial handleChatWatch mount (live_initial) MUST NOT push
    const captured: PhonePushRequest[] = [];
    const restore = setPhonePushTransport((req) => {
      captured.push(req);
      return { ok: true, status: "fake-sent", message: "ok" };
    });
    try {
      const abort = new AbortController();
      const events: ChatWatchEvent[] = [];
      const p = handleChatWatch(
        { sessionUri: "ahp-session:/mock-stale-1", maxTurns: 5, nonce: 0 },
        {
          paseo: {} as never,
          signal: abort.signal,
          push: async (ev) => {
            events.push(ChatWatchEventSchema.parse(ev));
          },
        },
        { endpointOptions: { entriesDir }, healthTickMs: 60_000 },
      );
      await new Promise((r) => setTimeout(r, 80));
      abort.abort();
      await p;
      assert.ok(events.some((e) => e.type === "snapshot"));
      assert.equal(captured.length, 0, "initial live_initial chat mount must never fire a stall push");
    } finally {
      restore();
    }
  } finally {
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDisable === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisable;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("health monitor notifies genuine stalls (>200 chars, client-tool, Turn #11 silent interrupt), deduplicates, suppresses false positives, and keeps payloads privacy-safe", async () => {
  clearHealthMonitorState();
  const prevDisable = process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_STALL_PUSH;

  const pushed: PhonePushRequest[] = [];
  const diagnostics: HealthNotifyDiagnostic[] = [];
  const restore = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "fake-sent", message: "ok" };
  });

  try {
    const t0 = Date.parse("2026-11-27T02:00:00Z");
    const secretText = "PRIVATE_SECRET_PROMPT_AND_REPLY_CONTENT_" + "甲乙丙丁".repeat(80);
    assert.ok(secretText.length > 300, "fixture must exceed old 200-char suppression threshold");

    const makeRunningDetail = (overrides: Partial<SessionDetail> = {}): SessionDetail => ({
      resource: "ahp-session:/hm-audit-1",
      chatUri: "ahp-chat:/hm-audit-c1",
      defaultChat: "ahp-chat:/hm-audit-c1",
      title: "Health Audit Session",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\audit",
      folderName: "audit",
      workspaceless: false,
      model: DEFAULT_MODEL_ID,
      modifiedAt: new Date(t0).toISOString(),
      createdAt: new Date(t0 - 60_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      activeClients: [],
      turns: [
        {
          id: "t-long",
          turnNumber: 1,
          startedAt: new Date(t0).toISOString(),
          userText: secretText,
          model: DEFAULT_MODEL_ID,
          toolCalls: [{ id: "tc-1", name: "read_file", displayName: "Read file", arg: "a.ts", status: "completed" }],
          assistantParts: [secretText],
          reasoningParts: [],
          finalAssistantText: secretText,
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
      ...overrides,
    });

    // 1. Genuine stall AFTER >200 chars of output MUST be classified as stalled and notified on single-sample watchdog!
    const stalledAfter200 = makeRunningDetail();
    const tStalled = t0 + 6 * 60_000;
    const hStalled = evaluateDetailHealth(stalledAfter200, { nowMs: tStalled, agyRuns: [] });
    assert.equal(hStalled.state, "stalled");
    assert.equal(hStalled.reasonCode, "silent_stall");
    const r1 = await notifyHealthTransitionWithDiagnostic(stalledAfter200, hStalled, {
      source: "watchdog",
      nowMs: tStalled,
      onDiagnostic: (d) => diagnostics.push(d),
    });
    assert.equal(r1.pushed, true);
    assert.equal(r1.diagnostic.decision, "pushed");
    assert.ok(r1.diagnostic.assistantChars >= secretText.length);
    assert.equal(pushed.length, 1);
    assert.doesNotMatch(JSON.stringify(r1.diagnostic), /PRIVATE_SECRET/);
    assert.doesNotMatch(pushed[0].message, /PRIVATE_SECRET/);
    assert.equal(diagnostics.length, 1);

    // 2. Duplicate delivery with unchanged fingerprint is suppressed
    const rDup = await notifyHealthTransitionWithDiagnostic(stalledAfter200, hStalled, {
      source: "live_tick",
      nowMs: tStalled + 10_000,
    });
    assert.equal(rDup.pushed, false);
    assert.equal(rDup.diagnostic.decision, "suppressed_deduped");
    assert.equal(pushed.length, 1);

    // 3. New reasoningParts progress advances fingerprint -> healthy, and later re-stall notifies again
    const tProgress = tStalled + 20_000;
    const withReasoning = makeRunningDetail({
      turns: [
        {
          ...stalledAfter200.turns[0],
          reasoningParts: ["正在分析根因步骤 1…"],
        },
      ],
    });
    assert.notEqual(
      turnProgressFingerprint(stalledAfter200.turns[0]),
      turnProgressFingerprint(withReasoning.turns[0]),
    );
    recordSessionTurnProgress(withReasoning.resource, withReasoning.turns[0], tProgress);
    const hHealthy = evaluateDetailHealth(withReasoning, { nowMs: tProgress + 30_000, agyRuns: [] });
    assert.equal(hHealthy.state, "healthy");

    const tReStall = tProgress + 6 * 60_000;
    const hReStall = evaluateDetailHealth(withReasoning, { nowMs: tReStall, agyRuns: [] });
    assert.equal(hReStall.state, "stalled");
    const rReStall = await maybeNotifyHealthTransition(withReasoning, hReStall, {
      source: "live_tick",
      nowMs: tReStall,
    });
    assert.equal(rReStall, true, "re-stall after real progress must notify again");
    assert.equal(pushed.length, 2);

    // 4. Waiting for user input (even while statusKey is still 'running') suppresses stall
    const waitingDetail = makeRunningDetail({
      resource: "ahp-session:/hm-waiting",
      inputNeeded: [
        {
          id: "tc-confirm-1",
          kind: "toolConfirmation",
          chatUri: "ahp-chat:/hm-waiting-c1",
          label: "工具确认",
          title: "Confirm",
          description: "PRIVATE_SECRET_DESCRIPTION",
        },
      ],
    });
    const hWait = evaluateDetailHealth(waitingDetail, { nowMs: tStalled, agyRuns: [] });
    assert.equal(hWait.state, "healthy");
    assert.equal(hWait.reasonCode, "waiting_input");
    assert.equal(
      await maybeNotifyHealthTransition(waitingDetail, hWait, { source: "watchdog", nowMs: tStalled }),
      false,
    );

    // 5. Silent Turn #11 death (statusKey="idle", state="complete", failed client tool, empty reply) notifies on one-shot watchdog!
    const turn11Detail = makeRunningDetail({
      resource: "ahp-session:/hm-turn11",
      status: SessionStatus.Idle,
      statusKey: "idle",
      statusLabel: "idle",
      turns: [
        {
          id: "t-11",
          turnNumber: 11,
          startedAt: new Date(t0).toISOString(),
          userText: secretText,
          model: DEFAULT_MODEL_ID,
          toolCalls: [
            {
              id: "tc-client",
              name: "tool_search_tool",
              displayName: "Search tools",
              arg: "secret",
              status: "error",
              contributorKind: "client",
              contributorClientId: "dead-client-9",
              errorMessage: "Client dead-client-9 disconnected",
            },
          ],
          assistantParts: [],
          reasoningParts: [],
          finalAssistantText: "",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
    });
    const hTurn11 = evaluateDetailHealth(turn11Detail, { nowMs: t0 + 30_000, agyRuns: [] });
    assert.equal(hTurn11.state, "interrupted");
    const rTurn11 = await maybeNotifyHealthTransition(turn11Detail, hTurn11, {
      source: "watchdog",
      nowMs: t0 + 30_000,
    });
    assert.equal(rTurn11, true, "one-shot watchdog must notify silent Turn #11 interruption even when statusKey is idle");
    assert.equal(pushed.length, 3);
    assert.match(pushed[2].state, /已中断/);
    assert.doesNotMatch(pushed[2].message, /PRIVATE_SECRET/);

    // 6. User-initiated stop suppresses spurious '已中断' push
    const stoppedDetail = makeRunningDetail({
      resource: "ahp-session:/hm-stopped",
      status: SessionStatus.Idle,
      statusKey: "idle",
      statusLabel: "idle",
      turns: [
        {
          ...turn11Detail.turns[0],
          id: "t-stopped",
          state: "cancelled",
        },
      ],
    });
    markUserStoppedSession(stoppedDetail.resource, t0 + 5_000);
    const hStopped = evaluateDetailHealth(stoppedDetail, { nowMs: t0 + 6_000, agyRuns: [] });
    assert.equal(
      await maybeNotifyHealthTransition(stoppedDetail, hStopped, { source: "live_transition", nowMs: t0 + 6_000 }),
      false,
    );
    assert.equal(pushed.length, 3);

    // 7. Client-tool stall (>90s) notifies cleanly on single-sample watchdog
    const clientToolDetail = makeRunningDetail({
      resource: "ahp-session:/hm-client-tool",
      turns: [
        {
          ...stalledAfter200.turns[0],
          id: "t-ct",
          toolCalls: [
            {
              id: "tc-ct",
              name: "search_tools",
              displayName: "Search tools",
              arg: "",
              status: "running",
              contributorKind: "client",
              contributorClientId: "hung-client-42",
            },
          ],
        },
      ],
    });
    const hCt = evaluateDetailHealth(clientToolDetail, { nowMs: t0 + 120_000, agyRuns: [] });
    assert.equal(hCt.state, "stalled_client_tool");
    assert.equal(
      await maybeNotifyHealthTransition(clientToolDetail, hCt, { source: "watchdog", nowMs: t0 + 120_000 }),
      true,
    );
    assert.equal(pushed.length, 4);
    assert.match(pushed[3].state, /客户端工具/);

    // 8. End-to-end one-shot watchdog + live subscription tick + privacy-safe input push over mock AHP pipe
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-hm-live-"));
    const entriesDir = path.join(tmp, "entries");
    fs.mkdirSync(entriesDir);
    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vsc-plugin-hm-live-${crypto.randomUUID()}`
        : path.join(tmp, "hm-live.sock");
    const token = "hm-live-tok";
    fs.writeFileSync(
      path.join(entriesDir, "ep.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "hm-live-inst",
        protocolVersion: "1.2.0",
        connectionToken: token,
        endpoint: { type: "socket", path: pipePath },
      }),
    );

    const liveClientRef: { current: MockClientApi | null } = { current: null };
    const staleStartedAt = new Date(Date.now() - 8 * 60_000).toISOString();
    let activeTurnStartedAt = staleStartedAt;
    const server = createMockAhpServer(token, (api) => {
      liveClientRef.current = api;
      api.onText = (text) => {
        const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: "ahp-session:/live-wd-1",
                    defaultChat: "ahp-chat:/live-wd-c1",
                    provider: "copilotcli",
                    title: "Live Watchdog Chat",
                    status: SessionStatus.InProgress,
                    modifiedAt: activeTurnStartedAt,
                    chats: [{ resource: "ahp-chat:/live-wd-c1", title: "Main", status: SessionStatus.InProgress }],
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "subscribe") {
          const ch = String(msg.params?.channel || "");
          if (ch.startsWith("ahp-session:")) {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: ch,
                    fromSeq: 1,
                    state: {
                      title: "Live Watchdog Chat",
                      status: SessionStatus.InProgress,
                      defaultChat: "ahp-chat:/live-wd-c1",
                      chats: [{ resource: "ahp-chat:/live-wd-c1", title: "Main", status: SessionStatus.InProgress }],
                      inputNeeded: [],
                    },
                  },
                },
              }),
            );
          } else {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: ch,
                    fromSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      turns: [],
                      activeTurn: {
                        id: "t-wd-1",
                        startedAt: activeTurnStartedAt,
                        message: { text: "run job" },
                        responseParts: [{ kind: "markdown", content: "A".repeat(260) }],
                      },
                    },
                  },
                },
              }),
            );
          }
        }
      };
    });

    await new Promise<void>((resolve) => server.listen(pipePath, resolve));
    try {
      // 8a. One-shot watchdog notifies on a single call even with >200 chars output
      const wdRes = await runOneShotWatchdogCheck(
        "ahp-session:/live-wd-1",
        "ahp-chat:/live-wd-c1",
        { entriesDir },
      );
      assert.equal(wdRes.detail.health?.state, "stalled");
      assert.equal(wdRes.pushed, true);
      assert.equal(pushed.length, 5);

      // 8b. Live handleChatWatch: fresh turn stays healthy while streaming, notifies on real stall tick,
      // and sends privacy-safe input-needed notification without leaking question description
      clearHealthMonitorState();
      activeTurnStartedAt = new Date().toISOString();
      const abort = new AbortController();
      const p = handleChatWatch(
        { sessionUri: "ahp-session:/live-wd-1", maxTurns: 5, nonce: 0 },
        {
          paseo: {} as never,
          signal: abort.signal,
          push: async () => {},
        },
        {
          endpointOptions: { entriesDir },
          healthTickMs: 25,
          stallThresholdMs: 70,
        },
      );
      try {
        await new Promise((r) => setTimeout(r, 45));
        // Send reasoning delta before threshold -> keeps turn healthy
        liveClientRef.current?.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: "ahp-chat:/live-wd-c1",
              action: { type: ActionType.ChatReasoning, turnId: "t-wd-1", content: "thinking step" },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 35));
        assert.equal(pushed.length, 5, "recent reasoning progress must keep live subscription healthy");

        // Now freeze stream past 70ms stall threshold -> live_tick MUST notify once
        await new Promise((r) => setTimeout(r, 130));
        assert.equal(pushed.length, 6, "live subscription health tick must notify once stream genuinely freezes");

        // Trigger input-needed with private description -> push body must NOT leak private text
        liveClientRef.current?.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: "ahp-chat:/live-wd-c1",
              action: {
                type: ActionType.ChatInputRequested,
                turnId: "t-wd-1",
                request: {
                  id: "req-priv-1",
                  description: "TOP_SECRET_CONVERSATION_DETAIL",
                  questions: [{ id: "q1", kind: "text", message: "TOP_SECRET_QUESTION" }],
                },
              },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(pushed.length, 7);
        assert.doesNotMatch(pushed[6].message, /TOP_SECRET/);
        assert.match(pushed[6].state, /等待你的回答/);
      } finally {
        abort.abort();
        await p.catch(() => {});
      }
    } finally {
      closeAllActiveSubscriptions();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } finally {
    restore();
    clearHealthMonitorState();
    if (prevDisable === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisable;
  }
});

test("delivery-aware deduplication never marks failed/skipped pushes as delivered, retries boundedly, distinguishes helper-queued, and records privacy-safe diagnostics for health and input paths", async () => {
  clearHealthMonitorState();
  const prevDisableStall = process.env.VSC_DISABLE_STALL_PUSH;
  const prevDisableInput = process.env.VSC_DISABLE_INPUT_PUSH;
  const previousConfig = readConfig();
  delete process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_INPUT_PUSH;

  const logged: HealthNotifyDiagnostic[] = [];
  const restoreLogger = setHealthDiagnosticLogger((d) => logged.push(d));

  let mode: "fail" | "ok" | "queued" | "skipped" = "fail";
  let transportCalls = 0;
  const restoreTransport = setPhonePushTransport(() => {
    transportCalls += 1;
    if (mode === "fail") return { ok: false, status: "failed:synthetic" };
    if (mode === "queued") return { ok: false, status: "queued:expo-unreachable" };
    if (mode === "skipped") return { ok: false, status: "skipped:push-helper.py not found" };
    return { ok: true, status: "pushed" };
  });

  try {
    const t0 = Date.parse("2026-11-27T04:00:00Z");
    const secret = `TOP_SECRET_USER_CONVERSATION_AND_${"Exponent" + "PushToken[abc123]"}`;
    const makeDetail = (id: string, overrides: Partial<SessionDetail> = {}): SessionDetail => ({
      resource: `ahp-session:/${id}`,
      chatUri: `ahp-chat:/${id}`,
      defaultChat: `ahp-chat:/${id}`,
      title: `Sensitive Title ${secret}`,
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\repo",
      folderName: "repo",
      workspaceless: false,
      model: DEFAULT_MODEL_ID,
      modifiedAt: new Date(t0).toISOString(),
      createdAt: new Date(t0 - 10_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      activeClients: [],
      turns: [
        {
          id: "t-1",
          turnNumber: 1,
          startedAt: new Date(t0).toISOString(),
          userText: secret,
          model: DEFAULT_MODEL_ID,
          toolCalls: [],
          assistantParts: [secret],
          reasoningParts: [],
          finalAssistantText: secret,
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
      ...overrides,
    });

    // 1. Health stall: failed attempt 1 MUST NOT dedupe attempt 2; retries after cooldown and succeeds!
    const d1 = makeDetail("dedupe-fail-recover");
    const tStall = t0 + 6 * 60_000;
    const h1 = evaluateDetailHealth(d1, { nowMs: tStall, agyRuns: [] });
    assert.equal(h1.state, "stalled");

    mode = "fail";
    const a1 = await notifyHealthTransitionWithDiagnostic(d1, h1, {
      source: "watchdog",
      nowMs: tStall,
      retryCooldownMs: 10_000,
      maxAttempts: 3,
    });
    assert.equal(a1.pushed, false);
    assert.equal(a1.queued, false);
    assert.equal(a1.diagnostic.decision, "push_failed");
    assert.equal(a1.diagnostic.deliveryState, "failed");
    assert.equal(a1.diagnostic.attempt, 1);
    assert.equal(transportCalls, 1);

    // Within retry cooldown -> backoff (no spam)
    const aBackoff = await notifyHealthTransitionWithDiagnostic(d1, h1, {
      source: "live_tick",
      nowMs: tStall + 2_000,
      retryCooldownMs: 10_000,
      maxAttempts: 3,
    });
    assert.equal(aBackoff.diagnostic.decision, "suppressed_retry_backoff");
    assert.equal(transportCalls, 1);

    // After cooldown, transport recovers -> attempt 2 delivers!
    mode = "ok";
    const a2 = await notifyHealthTransitionWithDiagnostic(d1, h1, {
      source: "live_tick",
      nowMs: tStall + 12_000,
      retryCooldownMs: 10_000,
      maxAttempts: 3,
    });
    assert.equal(a2.pushed, true);
    assert.equal(a2.diagnostic.decision, "pushed");
    assert.equal(a2.diagnostic.attempt, 2);
    assert.equal(transportCalls, 2);

    // Now that it ACTUALLY delivered, attempt 3 is suppressed_deduped
    const a3 = await notifyHealthTransitionWithDiagnostic(d1, h1, {
      source: "live_tick",
      nowMs: tStall + 30_000,
      retryCooldownMs: 10_000,
      maxAttempts: 3,
    });
    assert.equal(a3.diagnostic.decision, "suppressed_deduped");
    assert.equal(transportCalls, 2);

    // 2. Bounded retry exhaustion (stops after maxAttempts without infinite spam)
    const d2 = makeDetail("dedupe-exhaust");
    const h2 = evaluateDetailHealth(d2, { nowMs: tStall, agyRuns: [] });
    mode = "fail";
    const callsBefore = transportCalls;
    for (let i = 0; i < 3; i += 1) {
      const r = await notifyHealthTransitionWithDiagnostic(d2, h2, {
        source: "watchdog",
        nowMs: tStall + i * 20_000,
        retryCooldownMs: 10_000,
        maxAttempts: 3,
      });
      assert.equal(r.diagnostic.decision, "push_failed");
      assert.equal(r.diagnostic.attempt, i + 1);
    }
    assert.equal(transportCalls - callsBefore, 3);
    const rExhaust = await notifyHealthTransitionWithDiagnostic(d2, h2, {
      source: "watchdog",
      nowMs: tStall + 100_000,
      retryCooldownMs: 10_000,
      maxAttempts: 3,
    });
    assert.equal(rExhaust.diagnostic.decision, "suppressed_retry_exhausted");
    assert.equal(transportCalls - callsBefore, 3);

    // 3. Helper-queued (`queued:...`) is distinct from failed & delivered, and dedupes so helper resend queue is not spammed
    const d3 = makeDetail("dedupe-queued");
    const h3 = evaluateDetailHealth(d3, { nowMs: tStall, agyRuns: [] });
    mode = "queued";
    const q1 = await notifyHealthTransitionWithDiagnostic(d3, h3, { source: "watchdog", nowMs: tStall });
    assert.equal(q1.pushed, false);
    assert.equal(q1.queued, true);
    assert.equal(q1.diagnostic.decision, "queued_by_helper");
    assert.equal(q1.diagnostic.deliveryState, "queued");
    const q2 = await notifyHealthTransitionWithDiagnostic(d3, h3, { source: "watchdog", nowMs: tStall + 60_000 });
    assert.equal(q2.diagnostic.decision, "suppressed_deduped");

    // 4. Skipped (`skipped:...`) is NOT marked delivered
    const d4 = makeDetail("dedupe-skipped");
    const h4 = evaluateDetailHealth(d4, { nowMs: tStall, agyRuns: [] });
    mode = "skipped";
    const s1 = await notifyHealthTransitionWithDiagnostic(d4, h4, { source: "watchdog", nowMs: tStall });
    assert.equal(s1.diagnostic.decision, "push_skipped");
    mode = "ok";
    const s2 = await notifyHealthTransitionWithDiagnostic(d4, h4, { source: "watchdog", nowMs: tStall + 1_000 });
    assert.equal(s2.pushed, true);
    assert.equal(s2.diagnostic.decision, "pushed");

    // 5. Input-needed path: failed delivery is NOT pre-marked delivered; retries and succeeds; privacy-safe diagnostics
    const dInput = makeDetail("dedupe-input", {
      status: SessionStatus.InputNeeded,
      statusKey: "input",
      statusLabel: "input",
      inputNeeded: [
        {
          id: "req-in-1",
          kind: "chatInput",
          chatUri: "ahp-chat:/dedupe-input",
          label: "等待回答",
          description: secret,
        },
      ],
    });
    mode = "fail";
    const in1 = await notifyInputNeededWithDiagnostic(dInput, {
      source: "live_transition",
      nowMs: tStall,
      retryCooldownMs: 5_000,
      maxAttempts: 3,
    });
    assert.equal(in1.pushed, false);
    assert.equal(in1.diagnostic.channel, "input");
    assert.equal(in1.diagnostic.decision, "push_failed");

    mode = "ok";
    const in2 = await notifyInputNeededWithDiagnostic(dInput, {
      source: "live_transition",
      nowMs: tStall + 6_000,
      retryCooldownMs: 5_000,
      maxAttempts: 3,
    });
    assert.equal(in2.pushed, true);
    assert.equal(in2.diagnostic.decision, "pushed");

    const in3 = await notifyInputNeededWithDiagnostic(dInput, {
      source: "live_transition",
      nowMs: tStall + 12_000,
      retryCooldownMs: 5_000,
      maxAttempts: 3,
    });
    assert.equal(in3.diagnostic.decision, "suppressed_deduped");

    // 6. Input priority is independent from the stall switch, including initial mounts.
    writeConfig({ ...previousConfig, notifyOnStall: false });
    const freshInput = makeDetail("fresh-initial-input", {
      modifiedAt: new Date(t0).toISOString(),
      sessionModifiedAt: new Date(t0).toISOString(),
      status: SessionStatus.InputNeeded,
      statusKey: "input",
      statusLabel: "input",
      inputNeeded: [
        {
          id: "req-fresh-initial",
          kind: "chatInput",
          chatUri: "ahp-chat:/fresh-initial-input",
          label: "fresh question",
        },
      ],
    });
    mode = "ok";
    const freshInitial = await notifyInputNeededWithDiagnostic(freshInput, {
      source: "live_initial",
      nowMs: t0 + 10_000,
    });
    assert.equal(freshInitial.pushed, true);
    assert.equal(freshInitial.diagnostic.decision, "pushed");

    const stillWaitingInitial = await notifyInputNeededWithDiagnostic(
      makeDetail("stale-initial-input", {
        status: SessionStatus.InputNeeded,
        statusKey: "input",
        inputNeeded: [
          {
            id: "req-stale-initial",
            kind: "chatInput",
            chatUri: "ahp-chat:/stale-initial-input",
            label: "old question",
          },
        ],
      }),
      {
        source: "live_initial",
        nowMs: t0 + 5 * 60_000,
      },
    );
    assert.equal(stillWaitingInitial.pushed, true);
    assert.equal(stillWaitingInitial.diagnostic.decision, "pushed");

    // 7. Privacy check across ALL recorded diagnostics (ring buffer + logger): zero conversation/title/token leakage!
    const allDiags = [...logged, ...getRecentHealthDiagnostics()];
    assert.ok(allDiags.length > 0);
    const serialized = JSON.stringify(allDiags);
    assert.doesNotMatch(serialized, /TOP_SECRET_USER_CONVERSATION/);
    assert.doesNotMatch(serialized, /Sensitive Title/);
    assert.doesNotMatch(serialized, /abc123/);
  } finally {
    restoreTransport();
    restoreLogger();
    clearHealthMonitorState();
    if (prevDisableStall === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisableStall;
    if (prevDisableInput === undefined) delete process.env.VSC_DISABLE_INPUT_PUSH;
    else process.env.VSC_DISABLE_INPUT_PUSH = prevDisableInput;
    writeConfig(previousConfig);
  }
});

test("per-turn watchdog honors >6 min stall thresholds, rechecks after progress-then-stall, stops on completion/cancel/dispose, and detects client-tool stalls with deterministic fake timers", async () => {
  clearHealthMonitorState();
  const prevDisable = process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_STALL_PUSH;

  // Deterministic fake clock + timer scheduler (zero wall-clock sleeps!)
  let nowMs = Date.parse("2026-11-27T05:00:00Z");
  let nextHandleId = 1;
  const timers = new Map<number, { dueMs: number; fn: () => void }>();
  const fakeSetTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextHandleId++;
    timers.set(id, { dueMs: nowMs + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const fakeClearTimer = (h: ReturnType<typeof setTimeout>) => {
    timers.delete(h as unknown as number);
  };
  const advanceNextTimer = async (): Promise<boolean> => {
    let earliestId: number | null = null;
    let earliestDue = Infinity;
    for (const [id, t] of timers.entries()) {
      if (t.dueMs < earliestDue) {
        earliestDue = t.dueMs;
        earliestId = id;
      }
    }
    if (earliestId === null) return false;
    const entry = timers.get(earliestId)!;
    timers.delete(earliestId);
    nowMs = entry.dueMs;
    entry.fn();
    // Flush async AHP socket I/O long enough for the watchdog to re-arm.
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return true;
  };

  const pushed: PhonePushRequest[] = [];
  const restoreTransport = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "pushed" };
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-wd-timers-"));
  const entriesDir = path.join(tmp, "entries");
  fs.mkdirSync(entriesDir);
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-wd-timers-${crypto.randomUUID()}`
      : path.join(tmp, "wd-timers.sock");
  const token = "wd-timers-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "wd-timers-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  // Mutable synthetic host session state controlled directly by test timeline
  let hostSessionId = "ahp-session:/wd-long";
  let hostChatId = "ahp-chat:/wd-long-c";
  let hostStatus = SessionStatus.InProgress;
  let hostTurnId = "t-1";
  let hostTurnStartedAt = new Date(nowMs).toISOString();
  let hostModifiedAt = new Date(nowMs).toISOString();
  let hostParts: Array<Record<string, unknown>> = [];
  let hostTurnEnded = false;

  const server = createMockAhpServer(token, (api) => {
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: hostSessionId,
                  defaultChat: hostChatId,
                  provider: "copilotcli",
                  title: "Watchdog Timer Test",
                  status: hostStatus,
                  modifiedAt: hostModifiedAt,
                  chats: [{ resource: hostChatId, title: "Main", status: hostStatus }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Watchdog Timer Test",
                    status: hostStatus,
                    defaultChat: hostChatId,
                    chats: [{ resource: hostChatId, title: "Main", status: hostStatus }],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: hostStatus,
                    turns: hostTurnEnded
                      ? [
                          {
                            id: hostTurnId,
                            startedAt: hostTurnStartedAt,
                            message: { text: "run" },
                            responseParts: hostParts,
                            state: "complete",
                          },
                        ]
                      : [],
                    activeTurn: hostTurnEnded
                      ? undefined
                      : {
                          id: hostTurnId,
                          startedAt: hostTurnStartedAt,
                          message: { text: "run" },
                          responseParts: hostParts,
                        },
                  },
                },
              },
            }),
          );
        }
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    // Scenario 1: Configured stallThresholdMs = 10 min (> 6 min old cap!)
    // First check at 105s sees healthy -> reschedules for 10m15s -> alerts stalled & stops!
    const tStart1 = nowMs;
    armPhoneWatchdog(
      hostSessionId,
      hostChatId,
      { entriesDir },
      {
        stallThresholdMs: 10 * 60_000,
        clientToolStallMs: 90_000,
        graceMs: 15_000,
        now: () => nowMs,
        setTimer: fakeSetTimer,
        clearTimer: fakeClearTimer,
      },
    );
    assert.equal(hasActiveTurnWatchdog(hostSessionId), true);
    assert.equal(await advanceNextTimer(), true); // t = +105s (healthy)
    assert.equal(nowMs - tStart1, 105_000);
    assert.equal(pushed.length, 0, "must not false-alarm before 10 min threshold");
    assert.equal(hasActiveTurnWatchdog(hostSessionId), true, "must re-arm for full 10 min deadline");

    assert.equal(await advanceNextTimer(), true); // t = +615s (10m15s -> stalled!)
    assert.equal(nowMs - tStart1, 615_000);
    assert.equal(pushed.length, 1, "must alert right after configured 10 min threshold");
    assert.equal(hasActiveTurnWatchdog(hostSessionId), false, "must stop after alerting");
    assert.equal(timers.size, 0);

    // Scenario 2: Progress before first check, then later stall (5 min threshold)
    clearHealthMonitorState();
    pushed.length = 0;
    hostSessionId = "ahp-session:/wd-progress-then-stall";
    hostChatId = "ahp-chat:/wd-progress-c";
    hostTurnId = "t-2";
    hostTurnEnded = false;
    hostStatus = SessionStatus.InProgress;
    hostTurnStartedAt = new Date(nowMs).toISOString();
    hostModifiedAt = hostTurnStartedAt;
    hostParts = [];
    const tStart2 = nowMs;

    armPhoneWatchdog(
      hostSessionId,
      hostChatId,
      { entriesDir },
      {
        stallThresholdMs: 5 * 60_000,
        clientToolStallMs: 90_000,
        graceMs: 15_000,
        now: () => nowMs,
        setTimer: fakeSetTimer,
        clearTimer: fakeClearTimer,
      },
    );
    // Check #1 at +105s: turn just produced progress at +90s
    hostModifiedAt = new Date(tStart2 + 90_000).toISOString();
    hostParts = [{ kind: "markdown", content: "working step 1..." }];
    assert.equal(await advanceNextTimer(), true);
    assert.equal(pushed.length, 0);
    assert.equal(hasActiveTurnWatchdog(hostSessionId), true);

    // Progress again at +240s, right before check #2 (+405s)
    hostModifiedAt = new Date(tStart2 + 240_000).toISOString();
    hostParts = [{ kind: "markdown", content: "working step 1... step 2..." }];
    assert.equal(await advanceNextTimer(), true);
    assert.equal(pushed.length, 0, "progress at +4m keeps turn healthy at check #2");
    assert.equal(hasActiveTurnWatchdog(hostSessionId), true, "must reschedule after progress");

    // Now freeze completely -> check #3 fires past +240s + 300s and alerts!
    assert.equal(await advanceNextTimer(), true);
    assert.equal(pushed.length, 1, "later stall after earlier progress must still alert");
    assert.equal(hasActiveTurnWatchdog(hostSessionId), false);
    assert.equal(timers.size, 0);

    // Scenario 3: Turn completes normally -> watchdog stops with 0 alerts
    clearHealthMonitorState();
    pushed.length = 0;
    hostSessionId = "ahp-session:/wd-complete";
    hostChatId = "ahp-chat:/wd-complete-c";
    hostTurnId = "t-3";
    hostTurnEnded = true;
    hostStatus = SessionStatus.Idle;
    hostTurnStartedAt = new Date(nowMs).toISOString();
    hostModifiedAt = hostTurnStartedAt;
    hostParts = [{ kind: "markdown", content: "All done!" }];

    armPhoneWatchdog(
      hostSessionId,
      hostChatId,
      { entriesDir },
      {
        stallThresholdMs: 5 * 60_000,
        clientToolStallMs: 90_000,
        graceMs: 15_000,
        now: () => nowMs,
        setTimer: fakeSetTimer,
        clearTimer: fakeClearTimer,
      },
    );
    assert.equal(await advanceNextTimer(), true);
    assert.equal(pushed.length, 0);
    assert.equal(hasActiveTurnWatchdog(hostSessionId), false);
    assert.equal(timers.size, 0);

    // Scenario 4: Client-tool stall (90s) caught promptly on check #1 even when stallThresholdMs is 15 min
    clearHealthMonitorState();
    pushed.length = 0;
    hostSessionId = "ahp-session:/wd-client-tool";
    hostChatId = "ahp-chat:/wd-client-tool-c";
    hostTurnId = "t-4";
    hostTurnEnded = false;
    hostStatus = SessionStatus.InProgress;
    hostTurnStartedAt = new Date(nowMs).toISOString();
    hostModifiedAt = hostTurnStartedAt;
    hostParts = [
      {
        kind: "toolCall",
        toolCall: {
          toolCallId: "tc-client-99",
          toolName: "tool_search_tool",
          displayName: "Search tools",
          status: "running",
          contributor: { kind: "client", clientId: "dead-window-1" },
        },
      },
    ];

    armPhoneWatchdog(
      hostSessionId,
      hostChatId,
      { entriesDir },
      {
        stallThresholdMs: 15 * 60_000,
        clientToolStallMs: 90_000,
        graceMs: 15_000,
        now: () => nowMs,
        setTimer: fakeSetTimer,
        clearTimer: fakeClearTimer,
      },
    );
    assert.equal(await advanceNextTimer(), true);
    assert.equal(pushed.length, 1);
    assert.match(pushed[0].state, /客户端工具/);
    assert.equal(hasActiveTurnWatchdog(hostSessionId), false);

    // Scenario 5: Explicit dispose/cancel immediately clears pending timer
    const dispose = scheduleTurnWatchdog(
      "ahp-session:/wd-dispose",
      async () => ({ nextDelayMs: 60_000 }),
      { initialDelayMs: 60_000, now: () => nowMs, setTimer: fakeSetTimer, clearTimer: fakeClearTimer },
    );
    assert.equal(hasActiveTurnWatchdog("ahp-session:/wd-dispose"), true);
    assert.equal(timers.size, 1);
    dispose();
    assert.equal(hasActiveTurnWatchdog("ahp-session:/wd-dispose"), false);
    assert.equal(timers.size, 0);
    cancelTurnWatchdog("ahp-session:/wd-dispose");
  } finally {
    restoreTransport();
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDisable === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisable;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleSaveChatDraft persists preservedEdits and rejects same-millisecond out-of-order revision writes", async () => {
  clearServerDedupeState();
  const uri = "ahp-session:/draft-rev-1";
  const sameTs = "2026-11-27T06:00:00.000Z";
  const r2 = await handleSaveChatDraft({
    sessionUri: uri,
    draft: {
      sessionUri: uri,
      prompt: "normal draft",
      model: null,
      thinking: null,
      preservedEdits: [
        {
          id: "q1",
          kind: "queued",
          text: "recovered queue edit",
          savedAt: sameTs,
        },
      ],
      revision: 2,
      updatedAt: sameTs,
    },
  });
  assert.equal(r2.saved, true);

  // Stale lower revision with IDENTICAL millisecond timestamp must be rejected
  const r1Stale = await handleSaveChatDraft({
    sessionUri: uri,
    draft: {
      sessionUri: uri,
      prompt: "older overwritten draft",
      model: null,
      thinking: null,
      revision: 1,
      updatedAt: sameTs,
    },
  });
  assert.equal(r1Stale.saved, false);

  const loaded = await handleGetChatDraft({ sessionUri: uri });
  assert.equal(loaded.draft?.prompt, "normal draft");
  assert.equal(loaded.draft?.preservedEdits?.length, 1);
  assert.equal(loaded.draft?.preservedEdits?.[0].text, "recovered queue edit");

  const safeClearSameMs = await handleSaveChatDraft({
    sessionUri: uri,
    draft: null,
    expectedRevision: loaded.currentRevision ?? 1,
  });
  assert.equal(safeClearSameMs.saved, true);
});

test("draft handlers preserve >10 recovered edits, enforce ordered clear tombstones across restart, detect cross-client conflicts, retain >50 sessions, and fail closed on corruption", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-draft-acc-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  try {
    // 1. 12 recovered edits saved and read back with ZERO silent truncation
    const uri1 = "ahp-session:/draft-many-edits";
    const twelveEdits = Array.from({ length: 12 }, (_, idx) => ({
      id: `q-${idx + 1}`,
      kind: "queued" as const,
      text: `recovered edit item #${idx + 1}`,
      savedAt: `2026-11-27T07:00:${String(idx).padStart(2, "0")}.000Z`,
    }));
    const save12 = await handleSaveChatDraft({
      sessionUri: uri1,
      draft: {
        sessionUri: uri1,
        prompt: "ordinary follow-up",
        model: null,
        thinking: null,
        preservedEdits: twelveEdits,
        revision: 1,
        clientId: "client-A",
        updatedAt: "2026-11-27T07:01:00.000Z",
      },
    });
    assert.equal(save12.saved, true);
    const loaded12 = await handleGetChatDraft({ sessionUri: uri1 });
    assert.equal(loaded12.draft?.preservedEdits?.length, 12, "all 12 recovered edits must be preserved without .slice(0, 10) truncation");
    assert.equal(loaded12.draft?.preservedEdits?.[11].text, "recovered edit item #12");

    // 2. Deliberately reordered clear arriving AFTER a newer typed edit must NOT delete the newer draft
    const uri2 = "ahp-session:/draft-reordered-clear";
    const saveNewer = await handleSaveChatDraft({
      sessionUri: uri2,
      draft: {
        sessionUri: uri2,
        prompt: "newer typed edit",
        model: null,
        thinking: null,
        revision: 2,
        clientId: "client-A",
        updatedAt: "2026-11-27T07:02:00.000Z",
      },
    });
    assert.equal(saveNewer.saved, true);
    const staleClear = await handleSaveChatDraft({
      sessionUri: uri2,
      draft: null,
      revision: 1,
      clientId: "client-A",
      updatedAt: "2026-11-27T07:01:59.000Z",
    });
    assert.equal(staleClear.saved, false);
    assert.equal(staleClear.reason, "stale");
    assert.equal((await handleGetChatDraft({ sessionUri: uri2 })).draft?.prompt, "newer typed edit");

    // 3. Ordered clear tombstone survives daemon restart and blocks late old save from resurrecting draft
    const clearNewer = await handleSaveChatDraft({
      sessionUri: uri2,
      draft: null,
      revision: 3,
      clientId: "client-A",
      updatedAt: "2026-11-27T07:02:05.000Z",
      expectedRevision: saveNewer.currentRevision ?? 1,
    });
    assert.equal(clearNewer.saved, true);
    assert.equal((await handleGetChatDraft({ sessionUri: uri2 })).draft, null);

    // Simulate server restart by clearing in-memory metadata
    clearServerDedupeState();
    const lateOldSave = await handleSaveChatDraft({
      sessionUri: uri2,
      draft: {
        sessionUri: uri2,
        prompt: "stale zombie draft",
        model: null,
        thinking: null,
        revision: 2,
        clientId: "client-A",
        updatedAt: "2026-11-27T07:02:00.000Z",
      },
    });
    assert.equal(lateOldSave.saved, false);
    assert.equal(lateOldSave.reason, "stale");
    assert.equal((await handleGetChatDraft({ sessionUri: uri2 })).draft, null, "tombstone across restart must block resurrection");

    // Newer write after tombstone succeeds cleanly when carrying observed tombstone generation
    const postClearGet = await handleGetChatDraft({ sessionUri: uri2 });
    const postClearSave = await handleSaveChatDraft({
      sessionUri: uri2,
      draft: {
        sessionUri: uri2,
        prompt: "fresh draft after clear",
        model: null,
        thinking: null,
        revision: 4,
        clientId: "client-A",
        updatedAt: "2026-11-27T07:02:10.000Z",
      },
      expectedRevision: postClearGet.currentRevision ?? 2,
    });
    assert.equal(postClearSave.saved, true);
    assert.equal((await handleGetChatDraft({ sessionUri: uri2 })).draft?.prompt, "fresh draft after clear");

    // 4. Cross-client conflict: newer wall-clock timestamp from Client B without acknowledging Client A's revision is rejected as conflict
    const uri3 = "ahp-session:/draft-cross-client";
    const saveClientA = await handleSaveChatDraft({
      sessionUri: uri3,
      draft: {
        sessionUri: uri3,
        prompt: "client A unsent text",
        model: null,
        thinking: null,
        revision: 1,
        clientId: "client-A",
        updatedAt: "2026-11-27T07:00:00.000Z",
      },
    });
    assert.equal(saveClientA.saved, true);

    const unackedClientB = await handleSaveChatDraft({
      sessionUri: uri3,
      draft: {
        sessionUri: uri3,
        prompt: "client B conflicting text",
        model: null,
        thinking: null,
        revision: 1,
        clientId: "client-B",
        updatedAt: "2026-11-27T07:30:00.000Z",
      },
    });
    assert.equal(unackedClientB.saved, false);
    assert.equal(unackedClientB.reason, "conflict");
    assert.equal(unackedClientB.currentRevision, 1);
    assert.equal(unackedClientB.currentDraft?.prompt, "client A unsent text");

    // Explicit resolution acknowledging expectedRevision succeeds and advances revision
    const resolvedClientB = await handleSaveChatDraft({
      sessionUri: uri3,
      draft: {
        sessionUri: uri3,
        prompt: "client B merged text",
        model: null,
        thinking: null,
        revision: 2,
        clientId: "client-B",
        updatedAt: "2026-11-27T07:31:00.000Z",
      },
      expectedRevision: 1,
    });
    assert.equal(resolvedClientB.saved, true);
    assert.equal(resolvedClientB.currentRevision, 2);

    // 5. Multi-session retention: 55 sessions must ALL remain persisted (zero 50-session eviction)
    for (let i = 1; i <= 55; i += 1) {
      const sUri = `ahp-session:/multi-sess-${i}`;
      const r = await handleSaveChatDraft({
        sessionUri: sUri,
        draft: {
          sessionUri: sUri,
          prompt: `unsent-${i}`,
          model: null,
          thinking: null,
          revision: 1,
          clientId: "client-A",
          updatedAt: `2026-11-27T08:00:${String(i % 60).padStart(2, "0")}.000Z`,
        },
      });
      assert.equal(r.saved, true);
    }
    assert.equal((await handleGetChatDraft({ sessionUri: "ahp-session:/multi-sess-1" })).draft?.prompt, "unsent-1");
    assert.equal((await handleGetChatDraft({ sessionUri: "ahp-session:/multi-sess-55" })).draft?.prompt, "unsent-55");

    // 6. Corrupted draft file: fail closed without overwriting existing file or advancing metadata
    const corruptText = "{ broken-json";
    fs.writeFileSync(getChatDraftsPath(), corruptText, "utf8");
    await assert.rejects(
      () => handleGetChatDraft({ sessionUri: uri1 }),
      (err: unknown) => err instanceof BridgeError && err.code === "DRAFT_STORAGE_ERROR",
    );
    await assert.rejects(
      () =>
        handleSaveChatDraft({
          sessionUri: uri1,
          draft: {
            sessionUri: uri1,
            prompt: "should fail closed",
            model: null,
            thinking: null,
            revision: 99,
            clientId: "client-A",
            updatedAt: "2026-11-27T09:00:00.000Z",
          },
        }),
      (err: unknown) => err instanceof BridgeError && err.code === "DRAFT_STORAGE_ERROR",
    );
    assert.equal(fs.readFileSync(getChatDraftsPath(), "utf8"), corruptText);
  } finally {
    clearServerDedupeState();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("in-flight push deduplication prevents concurrent duplicate sends on health and input channels, and sanitizePushStatus emits strictly allow-listed categories", async () => {
  clearHealthMonitorState();
  const prevDisableStall = process.env.VSC_DISABLE_STALL_PUSH;
  const prevDisableInput = process.env.VSC_DISABLE_INPUT_PUSH;
  delete process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_INPUT_PUSH;

  const logged: HealthNotifyDiagnostic[] = [];
  const restoreLogger = setHealthDiagnosticLogger((d) => logged.push(d));

  let transportCalls = 0;
  const deferredRef: { resolve: ((res: { ok: boolean; status: string }) => void) | null } = { resolve: null };
  let nextMode: "defer" | "fail-secret" | "throw-secret" | "queued" | "ok" = "defer";

  const restoreTransport = setPhonePushTransport(() => {
    transportCalls += 1;
    if (nextMode === "defer") {
      return new Promise<{ ok: boolean; status: string }>((resolve) => {
        deferredRef.resolve = resolve;
      });
    }
    if (nextMode === "fail-secret") {
      return { ok: false, status: "failed:SYNTHETIC_PRIVATE_TEXT_DO_NOT_LOG" };
    }
    if (nextMode === "throw-secret") {
      throw new Error("SYNTHETIC_THROW_SECRET_TOKEN_XYZ");
    }
    if (nextMode === "queued") {
      return { ok: false, status: "queued:expo-offline" };
    }
    return { ok: true, status: "pushed" };
  });

  try {
    const t0 = Date.parse("2026-11-27T04:00:00Z");
    const tStall = t0 + 6 * 60_000;
    const makeDetail = (id: string, overrides: Partial<SessionDetail> = {}): SessionDetail => ({
      resource: `ahp-session:/${id}`,
      chatUri: `ahp-chat:/${id}`,
      defaultChat: `ahp-chat:/${id}`,
      title: "SYNTHETIC_PRIVATE_TITLE_DO_NOT_LOG",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\repo",
      folderName: "repo",
      workspaceless: false,
      model: DEFAULT_MODEL_ID,
      modifiedAt: new Date(t0).toISOString(),
      createdAt: new Date(t0 - 10_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      activeClients: [],
      turns: [
        {
          id: "t-1",
          turnNumber: 1,
          startedAt: new Date(t0).toISOString(),
          userText: "SYNTHETIC_PRIVATE_PROMPT",
          model: DEFAULT_MODEL_ID,
          toolCalls: [],
          assistantParts: ["SYNTHETIC_PRIVATE_REPLY"],
          reasoningParts: [],
          finalAssistantText: "SYNTHETIC_PRIVATE_REPLY",
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
      ...overrides,
    });

    // 1. Concurrent health transition calls -> transport called ONCE; second suppressed_in_flight
    const dHealth = makeDetail("inflight-health");
    const hStalled = evaluateDetailHealth(dHealth, { nowMs: tStall, agyRuns: [] });
    nextMode = "defer";
    const p1 = notifyHealthTransitionWithDiagnostic(dHealth, hStalled, { source: "watchdog", nowMs: tStall });
    const p2 = notifyHealthTransitionWithDiagnostic(dHealth, hStalled, { source: "live_tick", nowMs: tStall });
    assert.equal(transportCalls, 1, "concurrent calls for same health alert key must invoke transport only once");
    deferredRef.resolve?.({ ok: true, status: "pushed" });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.pushed, true);
    assert.equal(r1.diagnostic.decision, "pushed");
    assert.equal(r2.pushed, false);
    assert.equal(r2.diagnostic.decision, "suppressed_in_flight");

    // 2. Concurrent input-needed calls -> transport called ONCE; genuine failure still permits retry after cooldown
    const dInput = makeDetail("inflight-input", {
      status: SessionStatus.InputNeeded,
      statusKey: "input",
      statusLabel: "input",
      inputNeeded: [
        {
          id: "req-conc-1",
          kind: "chatInput",
          chatUri: "ahp-chat:/inflight-input",
          label: "等待回答",
        },
      ],
    });
    const callsBeforeIn = transportCalls;
    nextMode = "defer";
    const pi1 = notifyInputNeededWithDiagnostic(dInput, { source: "live_transition", nowMs: tStall, retryCooldownMs: 5_000 });
    const pi2 = notifyInputNeededWithDiagnostic(dInput, { source: "live_tick", nowMs: tStall, retryCooldownMs: 5_000 });
    assert.equal(transportCalls - callsBeforeIn, 1, "concurrent calls for same input alert key must invoke transport only once");
    deferredRef.resolve?.({ ok: false, status: "failed:SYNTHETIC_PRIVATE_TEXT_DO_NOT_LOG" });
    const [ri1, ri2] = await Promise.all([pi1, pi2]);
    assert.equal(ri1.pushed, false);
    assert.equal(ri1.diagnostic.decision, "push_failed");
    assert.equal(ri1.diagnostic.pushStatus, "failed:transport_error");
    assert.equal(ri2.diagnostic.decision, "suppressed_in_flight");

    // After cooldown, retry succeeds cleanly
    nextMode = "ok";
    const ri3 = await notifyInputNeededWithDiagnostic(dInput, {
      source: "live_tick",
      nowMs: tStall + 6_000,
      retryCooldownMs: 5_000,
    });
    assert.equal(ri3.pushed, true);
    assert.equal(transportCalls - callsBeforeIn, 2);

    // 3. Helper-queued (`queued:...`) is NOT re-sent by retry layer
    const dQueued = makeDetail("inflight-queued");
    const hQueued = evaluateDetailHealth(dQueued, { nowMs: tStall, agyRuns: [] });
    const callsBeforeQ = transportCalls;
    nextMode = "queued";
    const rq1 = await notifyHealthTransitionWithDiagnostic(dQueued, hQueued, { source: "watchdog", nowMs: tStall });
    assert.equal(rq1.queued, true);
    assert.equal(rq1.diagnostic.decision, "queued_by_helper");
    assert.equal(rq1.diagnostic.pushStatus, "queued:expo_unreachable");
    const rq2 = await notifyHealthTransitionWithDiagnostic(dQueued, hQueued, { source: "watchdog", nowMs: tStall + 60_000 });
    assert.equal(rq2.diagnostic.decision, "suppressed_deduped");
    assert.equal(transportCalls - callsBeforeQ, 1, "queued-by-helper must never be re-sent by this retry layer");

    // 4. Strict allow-listed sanitizePushStatus: zero raw stderr/exception text in diagnostics
    assert.equal(sanitizePushStatus("failed:SYNTHETIC_PRIVATE_TEXT_DO_NOT_LOG"), "failed:transport_error");
    assert.equal(sanitizePushStatus(`arbitrary stderr ${"Exponent" + "PushToken[abc]"}`), "failed:unknown");
    assert.equal(sanitizePushStatus("skipped:python not found"), "skipped:python_missing");
    assert.equal(sanitizePushStatus("skipped:push helper not configured"), "skipped:helper_missing");
    assert.equal(sanitizePushStatus("skipped:push-helper.py not found"), "skipped:helper_missing");

    const dSecret = makeDetail("secret-stderr");
    const hSecret = evaluateDetailHealth(dSecret, { nowMs: tStall, agyRuns: [] });
    nextMode = "fail-secret";
    await notifyHealthTransitionWithDiagnostic(dSecret, hSecret, { source: "watchdog", nowMs: tStall, retryCooldownMs: 1_000 });
    nextMode = "throw-secret";
    await notifyHealthTransitionWithDiagnostic(dSecret, hSecret, { source: "watchdog", nowMs: tStall + 2_000, retryCooldownMs: 1_000 });

    const serialized = JSON.stringify([...logged, ...getRecentHealthDiagnostics()]);
    assert.doesNotMatch(serialized, /SYNTHETIC_PRIVATE_TEXT_DO_NOT_LOG/);
    assert.doesNotMatch(serialized, /SYNTHETIC_THROW_SECRET_TOKEN_XYZ/);
    assert.doesNotMatch(serialized, /SYNTHETIC_PRIVATE_TITLE/);
    assert.doesNotMatch(serialized, /SYNTHETIC_PRIVATE_PROMPT/);
    assert.doesNotMatch(serialized, /SYNTHETIC_PRIVATE_REPLY/);
  } finally {
    restoreTransport();
    restoreLogger();
    clearHealthMonitorState();
    if (prevDisableStall === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisableStall;
    if (prevDisableInput === undefined) delete process.env.VSC_DISABLE_INPUT_PUSH;
    else process.env.VSC_DISABLE_INPUT_PUSH = prevDisableInput;
  }
});

test("handleChatWatch retries failed input-needed push on static session with fake clock/transport, pushes the initial waiting state once, and stops on success, resolution, abort, or exhaustion", async () => {
  clearHealthMonitorState();
  const prevDisableInput = process.env.VSC_DISABLE_INPUT_PUSH;
  const prevDisableStall = process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_INPUT_PUSH;
  delete process.env.VSC_DISABLE_STALL_PUSH;

  let nowMs = Date.parse("2026-11-27T06:00:00Z");
  let nextHandleId = 1;
  const timers = new Map<number, { dueMs: number; fn: () => void }>();
  const fakeSetTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextHandleId++;
    timers.set(id, { dueMs: nowMs + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const fakeClearTimer = (h: ReturnType<typeof setTimeout>) => {
    timers.delete(h as unknown as number);
  };
  const fireNextTimer = async (): Promise<boolean> => {
    let earliestId: number | null = null;
    let earliestDue = Infinity;
    for (const [id, t] of timers.entries()) {
      if (t.dueMs < earliestDue) {
        earliestDue = t.dueMs;
        earliestId = id;
      }
    }
    if (earliestId === null) return false;
    const entry = timers.get(earliestId)!;
    timers.delete(earliestId);
    nowMs = entry.dueMs;
    entry.fn();
    await new Promise((r) => setTimeout(r, 25));
    return true;
  };

  let pushBehavior: Array<{ ok: boolean; status: string }> = [];
  let pushCalls = 0;
  const restoreTransport = setPhonePushTransport(() => {
    pushCalls += 1;
    return pushBehavior.shift() ?? { ok: true, status: "pushed" };
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-input-retry-"));
  const entriesDir = path.join(tmp, "entries");
  fs.mkdirSync(entriesDir);
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-inretry-${crypto.randomUUID()}`
      : path.join(tmp, "inretry.sock");
  const token = "inretry-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "inretry-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  let initialStatus = SessionStatus.InputNeeded;
  let initialInputNeeded: Array<Record<string, unknown>> = [
    {
      id: "hist-req-1",
      kind: "chatInput",
      chat: "ahp-chat:/inretry-c1",
      request: { id: "hist-req-1", questions: [{ id: "q1", kind: "text", message: "historical" }] },
    },
  ];
  const activeApiRef: { current: { sendText: (t: string) => void } | null } = { current: null };
  const emitChatInputRequested = (reqId: string, message: string) => {
    const reqObj = { id: reqId, questions: [{ id: "q1", kind: "text", message }] };
    initialStatus = SessionStatus.InputNeeded;
    initialInputNeeded = [
      ...initialInputNeeded.filter((x) => (x.request as { id?: string } | undefined)?.id !== reqId),
      {
        id: `chatInput:ahp-chat:/inretry-c1:${reqId}`,
        kind: "chatInput",
        chat: "ahp-chat:/inretry-c1",
        request: reqObj,
      },
    ];
    activeApiRef.current?.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: "ahp-chat:/inretry-c1",
          action: {
            type: ActionType.ChatInputRequested,
            turnId: "t-in-1",
            request: reqObj,
          },
        },
      }),
    );
  };
  const emitChatInputCompleted = (reqId: string) => {
    initialInputNeeded = initialInputNeeded.filter(
      (x) => (x.request as { id?: string } | undefined)?.id !== reqId,
    );
    if (initialInputNeeded.length === 0) {
      initialStatus = SessionStatus.InProgress;
    }
    activeApiRef.current?.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: "ahp-chat:/inretry-c1",
          action: { type: ActionType.ChatInputCompleted, requestId: reqId },
        },
      }),
    );
  };

  const server = createMockAhpServer(token, (api) => {
    activeApiRef.current = api;
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: "ahp-session:/inretry-1",
                  defaultChat: "ahp-chat:/inretry-c1",
                  provider: "copilotcli",
                  title: "Input Retry Session",
                  status: initialStatus,
                  modifiedAt: new Date(nowMs).toISOString(),
                  chats: [{ resource: "ahp-chat:/inretry-c1", title: "Main", status: initialStatus }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Input Retry Session",
                    status: initialStatus,
                    defaultChat: "ahp-chat:/inretry-c1",
                    chats: [{ resource: "ahp-chat:/inretry-c1", title: "Main", status: initialStatus }],
                    inputNeeded: initialInputNeeded,
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: initialStatus,
                    turns: [],
                    activeTurn: { id: "t-in-1", startedAt: new Date(nowMs).toISOString(), message: { text: "go" }, responseParts: [] },
                  },
                },
              },
            }),
          );
        }
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    // 1. Initial mount already in `input` state -> recover it immediately once
    const abortHist = new AbortController();
    const pHist = handleChatWatch(
      { sessionUri: "ahp-session:/inretry-1", maxTurns: 5, nonce: 0 },
      { paseo: {} as never, signal: abortHist.signal, push: async () => {} },
      {
        endpointOptions: { entriesDir },
        inputRetryDelayMs: 30_000,
        inputMaxAttempts: 3,
        now: () => nowMs,
        setTimer: fakeSetTimer,
        clearTimer: fakeClearTimer,
      },
    );
    const initialDeadline = Date.now() + 500;
    while (pushCalls === 0 && Date.now() < initialDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(pushCalls, 1, "initial mount in input state must recover the missed notification");
    assert.equal(timers.size, 0);
    abortHist.abort();
    await pHist.catch(() => {});

    // 2. Live transition running -> input: first attempt fails, session stays static, fake clock retry succeeds and stops!
    clearHealthMonitorState();
    initialStatus = SessionStatus.InProgress;
    initialInputNeeded = [];
    pushCalls = 0;
    pushBehavior = [
      { ok: false, status: "failed:transient" },
      { ok: true, status: "pushed" },
    ];
    const abortLive = new AbortController();
    const pLive = handleChatWatch(
      { sessionUri: "ahp-session:/inretry-1", maxTurns: 5, nonce: 0 },
      { paseo: {} as never, signal: abortLive.signal, push: async () => {} },
      {
        endpointOptions: { entriesDir },
        healthTickMs: 60_000,
        inputRetryDelayMs: 30_000,
        inputMaxAttempts: 3,
        now: () => nowMs,
        setTimer: fakeSetTimer,
        clearTimer: fakeClearTimer,
      },
    );
    try {
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(pushCalls, 0);

      // Host transitions session to waiting-for-input, then stays completely static!
      emitChatInputRequested("req-retry-1", "confirm?");
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(pushCalls, 1, "first input push attempt fires on live transition");
      assert.equal(timers.size, 1, "failed input push must schedule bounded retry timer on static session");

      // Advance fake clock with ZERO subsequent host events -> second attempt fires & succeeds!
      assert.equal(await fireNextTimer(), true);
      assert.equal(pushCalls, 2, "scheduled retry must fire with no subsequent host event");
      assert.equal(timers.size, 0, "retry timer must stop cleanly after success");

      // 3. New input arrives -> attempt 1 fails -> input resolves before retry -> timer cancelled!
      pushBehavior = [{ ok: false, status: "failed:transient" }];
      emitChatInputRequested("req-resolve-2", "second?");
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(pushCalls, 3);
      assert.equal(timers.size, 1);

      // Resolve input before retry fires
      emitChatInputCompleted("req-resolve-2");
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(timers.size, 0, "resolving input must cancel pending retry timer");

      // 4. Exhaustion: all 3 attempts fail -> stops scheduling after bounded maxAttempts=3
      pushBehavior = [
        { ok: false, status: "failed:1" },
        { ok: false, status: "failed:2" },
        { ok: false, status: "failed:3" },
      ];
      emitChatInputRequested("req-exhaust-3", "third?");
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(pushCalls, 4);
      assert.equal(timers.size, 1);
      assert.equal(await fireNextTimer(), true); // attempt 2 fails
      assert.equal(pushCalls, 5);
      assert.equal(timers.size, 1);
      assert.equal(await fireNextTimer(), true); // attempt 3 fails -> exhausted!
      assert.equal(pushCalls, 6);
      assert.equal(timers.size, 0, "must stop scheduling after bounded retry exhaustion");

      // 5. Abort/disposal cancels an active retry timer cleanly (both before and after 180ms resync settles)
      pushBehavior = [{ ok: false, status: "failed:abort-case" }];
      emitChatInputRequested("req-abort-4", "fourth?");
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(pushCalls, 7);
      assert.equal(timers.size, 1);
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(pushCalls, 7, "authoritative resync must not duplicate input push");
      assert.equal(timers.size, 1, "authoritative resync must preserve pending input retry timer");
    } finally {
      abortLive.abort();
      await pLive.catch(() => {});
    }
    assert.equal(timers.size, 0, "aborting subscription must clear any pending input retry timer");
  } finally {
    restoreTransport();
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDisableInput === undefined) delete process.env.VSC_DISABLE_INPUT_PUSH;
    else process.env.VSC_DISABLE_INPUT_PUSH = prevDisableInput;
    if (prevDisableStall === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisableStall;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scheduleTurnWatchdog keeps rechecking >24 progress checks over >2 hours until later stall, bounds to one timer per turn, and logs sanitized transient errors", async () => {
  clearHealthMonitorState();
  let nowMs = Date.parse("2026-11-27T08:00:00Z");
  let nextHandleId = 1;
  const timers = new Map<number, { dueMs: number; fn: () => void }>();
  const fakeSetTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextHandleId++;
    timers.set(id, { dueMs: nowMs + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const fakeClearTimer = (h: ReturnType<typeof setTimeout>) => {
    timers.delete(h as unknown as number);
  };
  const advanceOne = async (): Promise<boolean> => {
    let earliestId: number | null = null;
    let earliestDue = Infinity;
    for (const [id, t] of timers.entries()) {
      if (t.dueMs < earliestDue) {
        earliestDue = t.dueMs;
        earliestId = id;
      }
    }
    if (earliestId === null) return false;
    const entry = timers.get(earliestId)!;
    timers.delete(earliestId);
    nowMs = entry.dueMs;
    entry.fn();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    return true;
  };

  const diags: HealthNotifyDiagnostic[] = [];
  const uri = "ahp-session:/long-3h-turn";
  let checks = 0;
  let alerted = false;
  let maxSimultaneousTimers = 0;

  const dispose = scheduleTurnWatchdog(
    uri,
    async () => {
      checks += 1;
      if (checks === 10) {
        throw new Error("SYNTHETIC_PRIVATE_WATCHDOG_ERROR_DO_NOT_LOG");
      }
      if (checks <= 30) {
        // Turn is still making progress for > 2 hours (30 * 6 min = 180 min)
        return { nextDelayMs: 6 * 60_000 };
      }
      // Check 31: genuine stall detected -> alert and stop
      alerted = true;
      return { nextDelayMs: null };
    },
    {
      initialDelayMs: 6 * 60_000,
      retryDelayMs: 30_000,
      now: () => nowMs,
      setTimer: fakeSetTimer,
      clearTimer: fakeClearTimer,
      onDiagnostic: (d) => diags.push(d),
    },
  );

  try {
    for (let i = 0; i < 30; i += 1) {
      maxSimultaneousTimers = Math.max(maxSimultaneousTimers, timers.size);
      assert.equal(timers.size, 1, `expected exactly 1 timer before check #${i + 1}`);
      assert.equal(await advanceOne(), true);
      assert.equal(hasActiveTurnWatchdog(uri), true, `watchdog must remain active after check #${i + 1} (no 24-check / 2h silent stop)`);
    }
    assert.equal(checks, 30);
    assert.equal(alerted, false);
    assert.ok(nowMs - Date.parse("2026-11-27T08:00:00Z") > 2 * 60 * 60_000, "elapsed time exceeded 2 hours");

    // Check 31 detects later genuine stall and stops cleanly
    assert.equal(await advanceOne(), true);
    assert.equal(checks, 31);
    assert.equal(alerted, true);
    assert.equal(hasActiveTurnWatchdog(uri), false);
    assert.equal(timers.size, 0);
    assert.equal(maxSimultaneousTimers, 1, "bounded to strictly one timer per owned active turn");

    // Transient error on check #10 was logged with allow-listed code and zero private string leakage
    const errDiags = diags.filter((d) => d.decision === "watchdog_check_error");
    assert.equal(errDiags.length, 1);
    assert.equal(errDiags[0].pushStatus, "watchdog:fetch_error");
    assert.doesNotMatch(JSON.stringify(diags), /SYNTHETIC_PRIVATE_WATCHDOG_ERROR_DO_NOT_LOG/);
  } finally {
    dispose();
    clearHealthMonitorState();
  }
});

test("cross-client tombstone blocks delayed resurrection, fresh client reads tombstone generation, legacy chat/compose drafts accept explicit CAS, and server ACK never regresses", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-draft-order-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();
  clearAllMemoryChatDrafts();
  clearComposeDraftStore();

  try {
    // 1. Cross-client tombstone safety: Client B creates + clears; delayed Client A MUST NOT resurrect
    const uri = "ahp-session:/tombstone-cross-client";
    const bSave = await handleSaveChatDraft({
      sessionUri: uri,
      draft: {
        sessionUri: uri,
        prompt: "client B draft",
        model: null,
        thinking: null,
        clientId: "client-B",
        revision: 1,
        updatedAt: "2026-11-27T09:00:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(bSave.saved, true);
    assert.equal(bSave.currentRevision, 1);

    const bClear = await handleSaveChatDraft({
      sessionUri: uri,
      draft: null,
      clientId: "client-B",
      revision: 2,
      updatedAt: "2026-11-27T09:00:05.000Z",
      expectedRevision: 1,
    });
    assert.equal(bClear.saved, true);
    assert.equal(bClear.currentRevision, 2);

    // Delayed Client A without CAS -> rejected
    const staleANoCas = await handleSaveChatDraft({
      sessionUri: uri,
      draft: {
        sessionUri: uri,
        prompt: "zombie from client A",
        model: null,
        thinking: null,
        clientId: "client-A",
        revision: 5,
        updatedAt: "2026-11-27T09:01:00.000Z",
      },
    });
    assert.equal(staleANoCas.saved, false);
    assert.equal(staleANoCas.reason, "conflict");
    assert.equal(staleANoCas.currentRevision, 2);

    // Delayed Client A claiming expectedRevision: 0 -> rejected
    const staleAZero = await handleSaveChatDraft({
      sessionUri: uri,
      draft: {
        sessionUri: uri,
        prompt: "zombie from client A gen0",
        model: null,
        thinking: null,
        clientId: "client-A",
        revision: 1,
        updatedAt: "2026-11-27T09:01:05.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(staleAZero.saved, false);
    assert.equal(staleAZero.reason, "conflict");
    assert.equal((await handleGetChatDraft({ sessionUri: uri })).draft, null);

    // Fresh Client C reads authoritative GET (exposes tombstone generation 2) -> saves cleanly!
    const getC = await handleGetChatDraft({ sessionUri: uri });
    assert.equal(getC.draft, null);
    assert.equal(getC.currentRevision, 2);
    const freshCSave = await handleSaveChatDraft({
      sessionUri: uri,
      draft: {
        sessionUri: uri,
        prompt: "fresh client C draft",
        model: null,
        thinking: null,
        clientId: "client-C",
        revision: 1,
        updatedAt: "2026-11-27T09:02:00.000Z",
      },
      expectedRevision: getC.currentRevision,
    });
    assert.equal(freshCSave.saved, true);
    assert.equal(freshCSave.currentRevision, 3);
    assert.equal((await handleGetChatDraft({ sessionUri: uri })).draft?.prompt, "fresh client C draft");

    // 2. Legacy unversioned chat draft on disk (`revision`/`clientId` absent)
    const legacyUri = "ahp-session:/legacy-unversioned-chat";
    const legacyChatTs = "2026-11-20T10:00:00.000Z";
    const chatDraftsPath = getChatDraftsPath();
    const existingDisk = JSON.parse(fs.readFileSync(chatDraftsPath, "utf8")) as Record<string, unknown>;
    existingDisk[legacyUri] = {
      sessionUri: legacyUri,
      prompt: "old legacy chat draft",
      model: null,
      thinking: null,
      updatedAt: legacyChatTs,
    };
    fs.writeFileSync(chatDraftsPath, JSON.stringify(existingDisk, null, 2), "utf8");
    clearServerDedupeState();

    const getLegacyChat = await handleGetChatDraft({ sessionUri: legacyUri });
    assert.equal(getLegacyChat.draft?.prompt, "old legacy chat draft");
    assert.equal(getLegacyChat.currentRevision, null);
    assert.equal(getLegacyChat.currentUpdatedAt, legacyChatTs);

    // Attributed client WITHOUT CAS must be rejected against legacy draft
    const legacyNoCas = await handleSaveChatDraft({
      sessionUri: legacyUri,
      draft: {
        sessionUri: legacyUri,
        prompt: "blind overwrite of legacy",
        model: null,
        thinking: null,
        clientId: "client-new",
        revision: 1,
        updatedAt: "2026-11-27T09:05:00.000Z",
      },
    });
    assert.equal(legacyNoCas.saved, false);
    assert.equal(legacyNoCas.reason, "conflict");

    // Explicit legacy CAS (`expectedRevision: null, expectedUpdatedAt: legacyChatTs`) succeeds & upgrades to rev 1
    const legacyAckSave = await handleSaveChatDraft({
      sessionUri: legacyUri,
      draft: {
        sessionUri: legacyUri,
        prompt: "upgraded legacy chat draft",
        model: null,
        thinking: null,
        clientId: "client-new",
        revision: 1,
        updatedAt: "2026-11-27T09:06:00.000Z",
      },
      expectedRevision: null,
      expectedUpdatedAt: legacyChatTs,
    });
    assert.equal(legacyAckSave.saved, true);
    assert.equal(legacyAckSave.currentRevision, 1);
    assert.equal((await handleGetChatDraft({ sessionUri: legacyUri })).draft?.prompt, "upgraded legacy chat draft");

    // 3. Legacy unversioned compose draft on disk (`draft.json`)
    const legacyComposeTs = "2026-11-20T11:00:00.000Z";
    fs.writeFileSync(
      path.join(tmp, "draft.json"),
      JSON.stringify({
        title: "old title",
        prompt: "old",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        updatedAt: legacyComposeTs,
      }),
      "utf8",
    );
    clearServerDedupeState();

    const getLegacyCompose = await handleGetComposeDraft();
    assert.equal(getLegacyCompose.draft?.prompt, "old");
    assert.equal(getLegacyCompose.currentRevision, null);
    assert.equal(getLegacyCompose.currentUpdatedAt, legacyComposeTs);

    const legacyComposeSave = await handleSaveComposeDraft({
      draft: {
        title: "new title",
        prompt: "upgraded compose draft",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        clientId: "client-new",
        revision: 1,
        updatedAt: "2026-11-27T09:07:00.000Z",
      },
      expectedRevision: null,
      expectedUpdatedAt: legacyComposeTs,
    });
    assert.equal(legacyComposeSave.saved, true);
    assert.equal(legacyComposeSave.currentRevision, 1);
    assert.equal((await handleGetComposeDraft()).draft?.prompt, "upgraded compose draft");

    // 4. Strictly monotonic server ACK recording (never regresses rev 2 -> rev 1)
    assert.equal(recordServerAckDraftVersion(uri, { revision: 2, updatedAt: "2026-11-27T09:00:10.000Z" }), true);
    assert.equal(recordServerAckDraftVersion(uri, { revision: 1, updatedAt: "2026-11-27T09:00:20.000Z" }), false);
    assert.equal(recordServerAckDraftVersion(uri, { revision: null, updatedAt: "2026-11-27T09:00:30.000Z" }), false);
    assert.equal(getServerAckDraftVersion(uri)?.revision, 2);

    assert.equal(recordComposeServerAckVersion({ revision: 3, updatedAt: "2026-11-27T09:00:10.000Z" }), true);
    assert.equal(recordComposeServerAckVersion({ revision: 1, updatedAt: "2026-11-27T09:00:20.000Z" }), false);
    assert.equal(getComposeServerAckVersion()?.revision, 3);
  } finally {
    clearServerDedupeState();
    clearAllMemoryChatDrafts();
    clearComposeDraftStore();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("exact equivalence & whole-snapshot Keep Both preserve significant whitespace, edit kind/model/thinking, structured question answers, and compose metadata without concatenating active payloads", () => {
  const baseChat = {
    sessionUri: "ahp-session:/eq-chat",
    prompt: "line",
    model: "claude-opus-4.6",
    thinking: "high",
    mode: "queue" as const,
    inputDrafts: { "req-1": { q1: { selected: "opt-a", freeform: "note" } } },
    preservedEdits: [
      { id: "e1", kind: "queued" as const, text: "same text", model: "claude-opus-4.6", thinking: "high", savedAt: "2026-11-27T09:00:00.000Z" },
    ],
    updatedAt: "2026-11-27T09:00:00.000Z",
  };

  // Leading whitespace is meaningful source code — MUST NOT be considered equivalent
  assert.equal(areChatDraftContentsEquivalent(baseChat, { ...baseChat, prompt: "  line" }), false);
  // Same-id preserved edit differing in kind or model or thinking MUST NOT be considered equivalent
  assert.equal(
    areChatDraftContentsEquivalent(baseChat, {
      ...baseChat,
      preservedEdits: [{ ...baseChat.preservedEdits[0], kind: "steering" }],
    }),
    false,
  );
  assert.equal(
    areChatDraftContentsEquivalent(baseChat, {
      ...baseChat,
      preservedEdits: [{ ...baseChat.preservedEdits[0], model: "deepseek-r1" }],
    }),
    false,
  );

  // Compose equivalence preserves exact whitespace in prompt & title
  const baseCompose = {
    title: "Title",
    prompt: "line",
    cwd: "C:\\work\\a",
    workspaceless: false,
    model: "claude-opus-4.6",
    thinking: "high",
    updatedAt: "2026-11-27T09:00:00.000Z",
  };
  assert.equal(areComposeDraftContentsEquivalent(baseCompose, { ...baseCompose, prompt: "  line" }), false);
  assert.equal(areComposeDraftContentsEquivalent(baseCompose, { ...baseCompose, title: "  Title" }), false);

  // Whole-snapshot Chat Keep Both: active draft stays 100% untouched; remote is retained verbatim as structured snapshot
  const mergedChat = mergeConflictingChatDraftsLosslessly(
    {
      prompt: "line",
      model: "claude-opus-4.6",
      thinking: "high",
      mode: "queue",
      inputDrafts: {
        "req-1": {
          q1: { selected: "opt-local", freeform: "  local rationale" },
          qOnlyLocal: { text: "only local answer" },
        },
      },
      preservedEdits: [
        {
          id: "q-shared-id",
          kind: "queued",
          text: "  same text",
          model: "claude-opus-4.6",
          thinking: "high",
          savedAt: "2026-11-27T09:00:00.000Z",
        },
      ],
    },
    {
      sessionUri: "ahp-session:/lossless",
      prompt: "  line",
      model: "deepseek-r1",
      thinking: null,
      mode: "steer",
      inputDrafts: {
        "req-1": {
          q1: { selected: "opt-remote", freeform: "  remote rationale", selectedMany: ["a", "b"], booleanValue: true },
          qOnlyRemote: { text: "only remote answer" },
        },
      },
      preservedEdits: [
        {
          id: "q-shared-id",
          kind: "steering",
          text: "  same text",
          model: "deepseek-r1",
          thinking: null,
          savedAt: "2026-11-27T09:00:01.000Z",
        },
      ],
      revision: 7,
      updatedAt: "2026-11-27T09:00:01.000Z",
    },
    7,
  );

  // Active local payload is untouched (never concatenated, never flattened)
  assert.equal(mergedChat.prompt, "line");
  assert.equal(mergedChat.model, "claude-opus-4.6");
  assert.equal(mergedChat.thinking, "high");
  assert.equal(mergedChat.mode, "queue");
  assert.equal(mergedChat.inputDrafts["req-1"]?.q1?.selected, "opt-local");
  assert.equal(mergedChat.inputDrafts["req-1"]?.q1?.freeform, "  local rationale");
  assert.equal(mergedChat.preservedEdits.length, 1);
  assert.equal(mergedChat.preservedEdits[0].kind, "queued");
  assert.equal(mergedChat.preservedEdits[0].model, "claude-opus-4.6");

  // Remote whole snapshot preserved verbatim in conflictSnapshots (exact whitespace, mode, model, structured answers, exact edits)
  assert.equal(mergedChat.conflictSnapshots.length, 1);
  const remoteSnap = mergedChat.conflictSnapshots[0];
  assert.equal(remoteSnap.prompt, "  line", "remote prompt differing only by leading whitespace must be preserved verbatim");
  assert.equal(remoteSnap.model, "deepseek-r1");
  assert.equal(remoteSnap.thinking, null);
  assert.equal(remoteSnap.mode, "steer");
  assert.equal(remoteSnap.sourceRevision, 7);
  assert.deepEqual(remoteSnap.inputDrafts?.["req-1"]?.q1, {
    selected: "opt-remote",
    freeform: "  remote rationale",
    selectedMany: ["a", "b"],
    booleanValue: true,
  });
  assert.equal(remoteSnap.inputDrafts?.["req-1"]?.qOnlyRemote?.text, "only remote answer");
  assert.equal(remoteSnap.preservedEdits?.[0].id, "q-shared-id");
  assert.equal(remoteSnap.preservedEdits?.[0].kind, "steering");
  assert.equal(remoteSnap.preservedEdits?.[0].model, "deepseek-r1");
  assert.equal(remoteSnap.preservedEdits?.[0].text, "  same text");

  // Whole-snapshot Compose Keep Both: active local compose payload stays untouched; remote snapshot retains exact whitespace, cwd, model, thinking
  const mergedCompose = mergeConflictingComposeDraftsLosslessly(
    {
      title: "local title",
      prompt: "  local draft",
      cwd: "C:\\work\\local",
      workspaceless: false,
      model: "claude-opus-4.6",
      thinking: "high",
      updatedAt: "2026-11-27T09:00:00.000Z",
    },
    {
      title: "  remote title",
      prompt: "    remote draft",
      cwd: "C:\\work\\remote",
      workspaceless: false,
      model: "deepseek-r1",
      thinking: null,
      revision: 3,
      updatedAt: "2026-11-27T09:00:05.000Z",
    },
    3,
  );
  assert.equal(mergedCompose.prompt, "  local draft", "active compose prompt must NEVER be concatenated or trimmed");
  assert.equal(mergedCompose.title, "local title");
  assert.equal(mergedCompose.cwd, "C:\\work\\local");
  assert.equal(mergedCompose.model, "claude-opus-4.6");
  assert.equal(mergedCompose.thinking, "high");
  assert.equal(mergedCompose.preservedDrafts?.length, 1);
  assert.equal(mergedCompose.preservedDrafts?.[0].title, "  remote title");
  assert.equal(mergedCompose.preservedDrafts?.[0].prompt, "    remote draft");
  assert.equal(mergedCompose.preservedDrafts?.[0].cwd, "C:\\work\\remote");
  assert.equal(mergedCompose.preservedDrafts?.[0].model, "deepseek-r1");
  assert.equal(mergedCompose.preservedDrafts?.[0].thinking, null);
  assert.equal(mergedCompose.preservedDrafts?.[0].sourceRevision, 3);
});

test("mandatory server-generation CAS blocks same-client delayed save after clear, old clear after save, colliding timestamps, and absent clientId for BOTH chat and compose drafts while supporting fresh saves and legacy migration", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-mandatory-cas-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  try {
    // ── Part A: Chat drafts ─────────────────────────────────────────────────
    const chatUri = "ahp-session:/mandatory-cas-chat";

    // Empty-slot clear MUST advance a fencing tombstone generation (0 -> 1) so delayed gen-0 saves cannot resurrect text
    const emptyChatUri = "ahp-session:/mandatory-cas-empty";
    const emptyClear = await handleSaveChatDraft({ sessionUri: emptyChatUri, draft: null, expectedRevision: 0 });
    assert.equal(emptyClear.saved, true);
    assert.equal(emptyClear.currentRevision, 1);
    assert.equal((await handleGetChatDraft({ sessionUri: emptyChatUri })).currentRevision, 1);
    const lateAfterEmptyClear = await handleSaveChatDraft({
      sessionUri: emptyChatUri,
      draft: {
        sessionUri: emptyChatUri,
        prompt: "delayed gen0 chat save",
        model: null,
        thinking: null,
        clientId: "client-A",
        revision: 1,
        updatedAt: "2026-11-27T10:00:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(lateAfterEmptyClear.saved, false, "empty-slot clear must fence delayed gen-0 saves");
    assert.equal((await handleGetChatDraft({ sessionUri: emptyChatUri })).draft, null);

    // 1. Client A creates gen 1, then clears to tombstone gen 2
    const c1 = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "client A initial",
        model: null,
        thinking: null,
        clientId: "client-A",
        revision: 1,
        updatedAt: "2026-11-27T10:00:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(c1.saved, true);
    assert.equal(c1.currentRevision, 1);

    const c2Clear = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: null,
      clientId: "client-A",
      revision: 2,
      updatedAt: "2026-11-27T10:00:05.000Z",
      expectedRevision: 1,
    });
    assert.equal(c2Clear.saved, true);
    assert.equal(c2Clear.currentRevision, 2);

    // Delayed pre-clear write from SAME client A with higher client-local revision 50 & NO expectedRevision MUST BE REJECTED!
    const delayedSameClient = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "delayed resurrected by local rev 50",
        model: null,
        thinking: null,
        clientId: "client-A",
        revision: 50,
        updatedAt: "2026-11-27T10:05:00.000Z",
      },
    });
    assert.equal(delayedSameClient.saved, false, "same-client local revision jump must NEVER bypass generation CAS");
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft, null, "cleared chat draft must stay cleared");

    // 2. Fresh client B reads tombstone gen 2 via GET, saves live gen 3 with colliding timestamp T_SAME
    const T_SAME = "2026-11-27T10:00:00.000Z";
    const getB = await handleGetChatDraft({ sessionUri: chatUri });
    assert.equal(getB.currentRevision, 2);
    const c3 = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "client B live draft",
        model: null,
        thinking: null,
        clientId: "client-B",
        revision: 1,
        updatedAt: T_SAME,
      },
      expectedRevision: getB.currentRevision,
    });
    assert.equal(c3.saved, true);
    assert.equal(c3.currentRevision, 3);

    // Colliding timestamp expectedUpdatedAt-only request (no expectedRevision) MUST BE REJECTED!
    const tsOnly = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "stale timestamp-only overwrite",
        model: null,
        thinking: null,
        clientId: "client-A",
        revision: 99,
        updatedAt: "2026-11-27T10:10:00.000Z",
      },
      expectedUpdatedAt: T_SAME,
    });
    assert.equal(tsOnly.saved, false, "expectedUpdatedAt alone must NEVER bypass server generation CAS");
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft?.prompt, "client B live draft");

    // Unattributed clear (absent clientId, later timestamp, no expectedRevision) MUST BE REJECTED!
    const unattrClear = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: null,
      updatedAt: "2026-11-27T11:00:00.000Z",
    });
    assert.equal(unattrClear.saved, false, "absent clientId clear with future timestamp must NEVER delete live draft");
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft?.prompt, "client B live draft");

    // Old clear from client-B carrying stale expectedRevision 2 after gen 3 saved MUST BE REJECTED!
    const oldClear = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: null,
      clientId: "client-B",
      revision: 10,
      updatedAt: "2026-11-27T11:05:00.000Z",
      expectedRevision: 2,
    });
    assert.equal(oldClear.saved, false);
    assert.equal(oldClear.reason, "stale");
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft?.prompt, "client B live draft");

    // ── Part B: New-chat Compose drafts (`draft.json`) ──────────────────────
    const emptyComposeClear = await handleSaveComposeDraft({ draft: null, expectedRevision: 0 });
    assert.equal(emptyComposeClear.saved, true);
    assert.equal(emptyComposeClear.currentRevision, 1);
    const lateComposeAfterEmptyClear = await handleSaveComposeDraft({
      draft: {
        title: "Late",
        prompt: "delayed gen0 compose save",
        cwd: "",
        workspaceless: true,
        model: "claude-opus-4.6",
        thinking: null,
        clientId: "client-A",
        revision: 1,
        updatedAt: T_SAME,
      },
      expectedRevision: 0,
    });
    assert.equal(lateComposeAfterEmptyClear.saved, false, "empty compose clear must fence delayed gen-0 saves");
    assert.equal((await handleGetComposeDraft()).draft, null);

    // Fresh client reads fencing tombstone gen 1 and saves gen 2, then clears to gen 3
    const comp1 = await handleSaveComposeDraft({
      draft: {
        title: "A1",
        prompt: "compose A1",
        cwd: "",
        workspaceless: true,
        model: "claude-opus-4.6",
        thinking: null,
        clientId: "client-A",
        revision: 1,
        updatedAt: T_SAME,
      },
      expectedRevision: 1,
    });
    assert.equal(comp1.saved, true);
    assert.equal(comp1.currentRevision, 2);

    const comp2Clear = await handleSaveComposeDraft({
      draft: null,
      clientId: "client-A",
      revision: 2,
      updatedAt: "2026-11-27T10:00:05.000Z",
      expectedRevision: 2,
    });
    assert.equal(comp2Clear.saved, true);
    assert.equal(comp2Clear.currentRevision, 3);

    // Same-client delayed compose write with local rev 50 MUST NOT resurrect tombstone
    const delayedComp = await handleSaveComposeDraft({
      draft: {
        title: "Zombie",
        prompt: "resurrected compose",
        cwd: "",
        workspaceless: true,
        model: "claude-opus-4.6",
        thinking: null,
        clientId: "client-A",
        revision: 50,
        updatedAt: "2026-11-27T10:05:00.000Z",
      },
    });
    assert.equal(delayedComp.saved, false);
    assert.equal((await handleGetComposeDraft()).draft, null);

    // Fresh compose write after reading tombstone gen 3 succeeds as gen 4 (with colliding T_SAME)
    const compGet = await handleGetComposeDraft();
    assert.equal(compGet.currentRevision, 3);
    const comp3 = await handleSaveComposeDraft({
      draft: {
        title: "B3",
        prompt: "compose B3",
        cwd: "C:\\work\\b",
        workspaceless: false,
        model: "deepseek-r1",
        thinking: null,
        clientId: "client-B",
        revision: 1,
        updatedAt: T_SAME,
      },
      expectedRevision: compGet.currentRevision,
    });
    assert.equal(comp3.saved, true);
    assert.equal(comp3.currentRevision, 4);

    // Colliding timestamp expectedUpdatedAt-only & unattributed clear MUST BOTH BE REJECTED on compose too!
    const compTsOnly = await handleSaveComposeDraft({
      draft: {
        title: "Bad",
        prompt: "stale overwrite",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        clientId: "client-A",
        revision: 99,
        updatedAt: "2026-11-27T10:20:00.000Z",
      },
      expectedUpdatedAt: T_SAME,
    });
    assert.equal(compTsOnly.saved, false);
    const compUnattrClear = await handleSaveComposeDraft({
      draft: null,
      updatedAt: "2026-11-27T12:00:00.000Z",
    });
    assert.equal(compUnattrClear.saved, false);
    assert.equal((await handleGetComposeDraft()).draft?.prompt, "compose B3");

    // ── Part C: Legacy migration -> subsequent mandatory generation CAS ─────
    const legacyTs = "2026-11-19T08:00:00.000Z";
    fs.writeFileSync(
      path.join(tmp, "draft.json"),
      JSON.stringify({
        title: "Legacy",
        prompt: "legacy prompt",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        updatedAt: legacyTs,
      }),
      "utf8",
    );
    clearServerDedupeState();

    // Expected revision 0 against a legacy draft must fail; matching expectedRevision: null + expectedUpdatedAt succeeds
    const legWrong0 = await handleSaveComposeDraft({
      draft: {
        title: "Wrong",
        prompt: "wrong",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        updatedAt: "2026-11-27T12:00:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(legWrong0.saved, false);

    const legMigrated = await handleSaveComposeDraft({
      draft: {
        title: "Migrated",
        prompt: "migrated prompt",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        clientId: "client-M",
        updatedAt: "2026-11-27T12:01:00.000Z",
      },
      expectedRevision: null,
      expectedUpdatedAt: legacyTs,
    });
    assert.equal(legMigrated.saved, true);
    assert.equal(legMigrated.currentRevision, 1);

    // After migration to server gen 1, expectedUpdatedAt-only is now strictly REJECTED!
    const postMigrateTsOnly = await handleSaveComposeDraft({
      draft: {
        title: "Bypass",
        prompt: "bypass",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        clientId: "client-M",
        updatedAt: "2026-11-27T12:02:00.000Z",
      },
      expectedUpdatedAt: "2026-11-27T12:01:00.000Z",
    });
    assert.equal(postMigrateTsOnly.saved, false, "post-migration entry must enforce mandatory numeric generation CAS");
    assert.equal((await handleGetComposeDraft()).draft?.prompt, "migrated prompt");
  } finally {
    clearServerDedupeState();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("empty and tombstoned clears advance persistent fencing generations across restart, reject delayed writes and duplicate clears, and allow fresh GET+save for chat and compose", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-empty-clear-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  try {
    // ── Chat empty & tombstoned clears ──────────────────────────────────────
    const chatUri = "ahp-session:/empty-clear-fence-1";
    const cClear1 = await handleSaveChatDraft({ sessionUri: chatUri, draft: null, expectedRevision: 0 });
    assert.equal(cClear1.saved, true);
    assert.equal(cClear1.currentRevision, 1);

    // Restart server memory: tombstone gen 1 must persist on disk and fence gen-0 saves & duplicate clears
    clearServerDedupeState();
    const cLate0 = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "late pre-clear chat",
        model: null,
        thinking: null,
        clientId: "client-A",
        updatedAt: "2026-11-27T14:00:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(cLate0.saved, false);
    const cDupClear0 = await handleSaveChatDraft({ sessionUri: chatUri, draft: null, expectedRevision: 0 });
    assert.equal(cDupClear0.saved, false);
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft, null);

    // Clear an already-tombstoned generation 1 -> advances to tombstone generation 2, fencing gen-1 writes
    const cClear2 = await handleSaveChatDraft({ sessionUri: chatUri, draft: null, expectedRevision: 1 });
    assert.equal(cClear2.saved, true);
    assert.equal(cClear2.currentRevision, 2);

    clearServerDedupeState();
    const cLate1 = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "late gen-1 chat",
        model: null,
        thinking: null,
        clientId: "client-B",
        updatedAt: "2026-11-27T14:00:05.000Z",
      },
      expectedRevision: 1,
    });
    assert.equal(cLate1.saved, false);
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft, null);

    // Fresh client reads tombstone gen 2 via GET and saves cleanly as gen 3
    const cGet = await handleGetChatDraft({ sessionUri: chatUri });
    assert.equal(cGet.draft, null);
    assert.equal(cGet.currentRevision, 2);
    const cFresh = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "fresh chat after fenced clears",
        model: null,
        thinking: null,
        clientId: "client-C",
        updatedAt: "2026-11-27T14:00:10.000Z",
      },
      expectedRevision: cGet.currentRevision,
    });
    assert.equal(cFresh.saved, true);
    assert.equal(cFresh.currentRevision, 3);
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft?.prompt, "fresh chat after fenced clears");

    // ── Compose empty & tombstoned clears ───────────────────────────────────
    const compClear1 = await handleSaveComposeDraft({ draft: null, expectedRevision: 0 });
    assert.equal(compClear1.saved, true);
    assert.equal(compClear1.currentRevision, 1);

    clearServerDedupeState();
    const compLate0 = await handleSaveComposeDraft({
      draft: {
        title: "Late",
        prompt: "late pre-clear compose",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        clientId: "client-A",
        updatedAt: "2026-11-27T14:00:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(compLate0.saved, false);
    const compDupClear0 = await handleSaveComposeDraft({ draft: null, expectedRevision: 0 });
    assert.equal(compDupClear0.saved, false);
    assert.equal((await handleGetComposeDraft()).draft, null);

    // Clear already-tombstoned gen 1 -> advances to gen 2, fencing gen-1 saves
    const compClear2 = await handleSaveComposeDraft({ draft: null, expectedRevision: 1 });
    assert.equal(compClear2.saved, true);
    assert.equal(compClear2.currentRevision, 2);

    clearServerDedupeState();
    const compLate1 = await handleSaveComposeDraft({
      draft: {
        title: "Late1",
        prompt: "late gen-1 compose",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        clientId: "client-B",
        updatedAt: "2026-11-27T14:00:05.000Z",
      },
      expectedRevision: 1,
    });
    assert.equal(compLate1.saved, false);
    assert.equal((await handleGetComposeDraft()).draft, null);

    // Fresh client reads tombstone gen 2 via GET and saves cleanly as gen 3
    const compGet = await handleGetComposeDraft();
    assert.equal(compGet.draft, null);
    assert.equal(compGet.currentRevision, 2);
    const compFresh = await handleSaveComposeDraft({
      draft: {
        title: "Fresh",
        prompt: "fresh compose after fenced clears",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        clientId: "client-C",
        updatedAt: "2026-11-27T14:00:10.000Z",
      },
      expectedRevision: compGet.currentRevision,
    });
    assert.equal(compFresh.saved, true);
    assert.equal(compFresh.currentRevision, 3);
    assert.equal((await handleGetComposeDraft()).draft?.prompt, "fresh compose after fenced clears");
  } finally {
    clearServerDedupeState();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("authoritative server preserves recovery snapshots across older/unaware client saves and clears, fences prior saves on clear, prevents ID collisions, and requires explicit discardRecoverySnapshotIds + CAS for deletion (chat & compose)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-recovery-compat-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  try {
    // ── Part A: Chat draft recovery preservation ────────────────────────────
    const chatUri = "ahp-session:/compat-chat-1";
    const savedChat = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "  active chat prompt",
        model: "claude-opus-4.6",
        thinking: "high",
        mode: "queue",
        conflictSnapshots: [
          {
            id: "snap-remote-1",
            prompt: "    saved remote chat\n    exact indent",
            model: "deepseek-r1",
            thinking: null,
            mode: "steer",
            inputDrafts: { "req-c": { q1: { selected: "opt-remote", freeform: "  exact note", booleanValue: true } } },
            preservedEdits: [
              {
                id: "edit-1",
                kind: "steering",
                text: "  queued text",
                model: "deepseek-r1",
                thinking: null,
                savedAt: "2026-11-27T14:00:00.000Z",
              },
            ],
            savedAt: "2026-11-27T14:00:00.000Z",
            sourceRevision: 1,
          },
        ],
        clientId: "new-client",
        updatedAt: "2026-11-27T14:01:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(savedChat.saved, true);
    assert.equal(savedChat.currentRevision, 1);

    // 1. Older/unaware client with exact current generation 1 omits `conflictSnapshots` -> recovery MUST survive verbatim!
    const oldChatSave = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "older client edit",
        model: null,
        thinking: null,
        clientId: "old-bundle-client",
        updatedAt: "2026-11-27T14:02:00.000Z",
      },
      expectedRevision: 1,
    });
    assert.equal(oldChatSave.saved, true);
    assert.equal(oldChatSave.currentRevision, 2);

    clearServerDedupeState();
    const afterOldChatSave = await handleGetChatDraft({ sessionUri: chatUri });
    assert.equal(afterOldChatSave.draft?.prompt, "older client edit");
    assert.equal(afterOldChatSave.draft?.conflictSnapshots?.length, 1);
    assert.equal(afterOldChatSave.draft?.conflictSnapshots?.[0].prompt, "    saved remote chat\n    exact indent");
    assert.deepEqual(afterOldChatSave.draft?.conflictSnapshots?.[0].inputDrafts?.["req-c"]?.q1, {
      selected: "opt-remote",
      freeform: "  exact note",
      booleanValue: true,
    });
    assert.equal(afterOldChatSave.draft?.conflictSnapshots?.[0].preservedEdits?.[0].kind, "steering");

    // 2. Sending `conflictSnapshots: []` WITHOUT `discardRecoverySnapshotIds` MUST STILL preserve recovery!
    const emptyArrChatSave = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "empty-array client edit",
        model: null,
        thinking: null,
        conflictSnapshots: [],
        clientId: "client-2",
        updatedAt: "2026-11-27T14:02:30.000Z",
      },
      expectedRevision: 2,
    });
    assert.equal(emptyArrChatSave.saved, true);
    assert.equal(emptyArrChatSave.currentRevision, 3);
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft?.conflictSnapshots?.length, 1);

    // 3. Older/unaware client clears `{ draft: null, expectedRevision: 3 }` -> clears active fields, fences gen 3, retains recovery across restart!
    const oldChatClear = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: null,
      clientId: "old-bundle-client",
      updatedAt: "2026-11-27T14:03:00.000Z",
      expectedRevision: 3,
    });
    assert.equal(oldChatClear.saved, true);
    assert.equal(oldChatClear.currentRevision, 4);

    // Delayed write based on gen 3 MUST be fenced!
    const fencedChat = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "delayed gen3",
        model: null,
        thinking: null,
        updatedAt: "2026-11-27T14:03:05.000Z",
      },
      expectedRevision: 3,
    });
    assert.equal(fencedChat.saved, false);

    // Restart -> active prompt is cleared, recovery snapshot survives verbatim!
    clearServerDedupeState();
    const afterOldChatClear = await handleGetChatDraft({ sessionUri: chatUri });
    assert.equal(afterOldChatClear.currentRevision, 4);
    assert.equal(afterOldChatClear.draft?.prompt, "");
    assert.equal(afterOldChatClear.draft?.conflictSnapshots?.length, 1);
    assert.equal(afterOldChatClear.draft?.conflictSnapshots?.[0].id, "snap-remote-1");

    // 4. ID collision protection: saving a new snapshot with the SAME id & differing content keeps BOTH with distinct IDs!
    const collidingSnapSave = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: {
        sessionUri: chatUri,
        prompt: "new active after clear",
        model: null,
        thinking: null,
        conflictSnapshots: [
          {
            id: "snap-remote-1",
            prompt: "second snapshot with colliding id",
            model: null,
            thinking: null,
            savedAt: "2026-11-27T14:04:00.000Z",
          },
        ],
        updatedAt: "2026-11-27T14:04:00.000Z",
      },
      expectedRevision: 4,
    });
    assert.equal(collidingSnapSave.saved, true);
    assert.equal(collidingSnapSave.currentRevision, 5);
    const twoSnaps = (await handleGetChatDraft({ sessionUri: chatUri })).draft?.conflictSnapshots ?? [];
    assert.equal(twoSnaps.length, 2, "colliding snapshot ID with differing payload must preserve both with unique IDs");
    assert.notEqual(twoSnaps[0].id, twoSnaps[1].id);

    // 5. Explicit discard requires current CAS and removes ONLY listed snapshot IDs!
    const badCasDiscard = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: null,
      expectedRevision: 4,
      discardRecoverySnapshotIds: [twoSnaps[0].id, twoSnaps[1].id],
    });
    assert.equal(badCasDiscard.saved, false);

    const partialDiscard = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: null,
      expectedRevision: 5,
      discardRecoverySnapshotIds: [twoSnaps[0].id],
    });
    assert.equal(partialDiscard.saved, true);
    assert.equal(partialDiscard.currentRevision, 6);
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft?.conflictSnapshots?.length, 1);
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft?.conflictSnapshots?.[0].id, twoSnaps[1].id);

    const finalDiscard = await handleSaveChatDraft({
      sessionUri: chatUri,
      draft: null,
      expectedRevision: 6,
      discardRecoverySnapshotIds: [twoSnaps[1].id],
    });
    assert.equal(finalDiscard.saved, true);
    assert.equal(finalDiscard.currentRevision, 7);
    assert.equal((await handleGetChatDraft({ sessionUri: chatUri })).draft, null);

    // ── Part B: Compose draft recovery preservation ─────────────────────────
    const savedComp = await handleSaveComposeDraft({
      draft: {
        title: "Active",
        prompt: "  active compose",
        cwd: "C:\\work\\local",
        workspaceless: false,
        model: "claude-opus-4.6",
        thinking: "high",
        preservedDrafts: [
          {
            id: "comp-snap-1",
            title: "  Remote Compose",
            prompt: "    exact remote compose",
            cwd: "C:\\work\\remote",
            workspaceless: false,
            model: "deepseek-r1",
            thinking: null,
            savedAt: "2026-11-27T14:00:00.000Z",
            sourceRevision: 1,
          },
        ],
        clientId: "new-client",
        updatedAt: "2026-11-27T14:01:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(savedComp.saved, true);
    assert.equal(savedComp.currentRevision, 1);

    // Older/unaware client writes compose draft omitting `preservedDrafts` -> recovery MUST survive verbatim!
    const oldCompSave = await handleSaveComposeDraft({
      draft: {
        title: "Old Client",
        prompt: "old compose edit",
        cwd: "C:\\work\\old",
        workspaceless: false,
        model: "claude-opus-4.6",
        thinking: null,
        clientId: "old-bundle-client",
        updatedAt: "2026-11-27T14:02:00.000Z",
      },
      expectedRevision: 1,
    });
    assert.equal(oldCompSave.saved, true);
    assert.equal(oldCompSave.currentRevision, 2);

    clearServerDedupeState();
    const afterOldCompSave = await handleGetComposeDraft();
    assert.equal(afterOldCompSave.draft?.prompt, "old compose edit");
    assert.equal(afterOldCompSave.draft?.preservedDrafts?.length, 1);
    assert.equal(afterOldCompSave.draft?.preservedDrafts?.[0].prompt, "    exact remote compose");
    assert.equal(afterOldCompSave.draft?.preservedDrafts?.[0].cwd, "C:\\work\\remote");
    assert.equal(afterOldCompSave.draft?.preservedDrafts?.[0].model, "deepseek-r1");

    // Older/unaware client clears `{ draft: null, expectedRevision: 2 }` -> clears active fields, fences gen 2, retains recovery across restart!
    const oldCompClear = await handleSaveComposeDraft({
      draft: null,
      clientId: "old-bundle-client",
      updatedAt: "2026-11-27T14:03:00.000Z",
      expectedRevision: 2,
    });
    assert.equal(oldCompClear.saved, true);
    assert.equal(oldCompClear.currentRevision, 3);

    const fencedComp = await handleSaveComposeDraft({
      draft: {
        title: "Delayed",
        prompt: "delayed gen2",
        cwd: "",
        workspaceless: true,
        model: "",
        thinking: null,
        updatedAt: "2026-11-27T14:03:05.000Z",
      },
      expectedRevision: 2,
    });
    assert.equal(fencedComp.saved, false);

    clearServerDedupeState();
    const afterOldCompClear = await handleGetComposeDraft();
    assert.equal(afterOldCompClear.currentRevision, 3);
    assert.equal(afterOldCompClear.draft?.prompt, "");
    assert.equal(afterOldCompClear.draft?.preservedDrafts?.length, 1);
    assert.equal(afterOldCompClear.draft?.preservedDrafts?.[0].id, "comp-snap-1");

    // Explicit user-approved discard with exact CAS removes the snapshot cleanly and creates tombstone!
    const compExplicitDiscard = await handleSaveComposeDraft({
      draft: null,
      expectedRevision: 3,
      discardRecoverySnapshotIds: ["comp-snap-1"],
    });
    assert.equal(compExplicitDiscard.saved, true);
    assert.equal(compExplicitDiscard.currentRevision, 4);
    assert.equal((await handleGetComposeDraft()).draft, null);
  } finally {
    clearServerDedupeState();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("dual-subscriber handleChatWatch hands off bounded input retry cleanly when owning subscriber closes mid-flight", async () => {
  clearHealthMonitorState();
  const prevDisableInput = process.env.VSC_DISABLE_INPUT_PUSH;
  const prevDisableStall = process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_INPUT_PUSH;
  process.env.VSC_DISABLE_STALL_PUSH = "1";

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-dual-sub-"));
  const entriesDir = path.join(tmp, "entries");
  fs.mkdirSync(entriesDir);
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-dualsub-${crypto.randomUUID()}`
      : path.join(tmp, "dualsub.sock");
  const token = "dualsub-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "dualsub-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  let nowMs = Date.parse("2026-11-27T10:05:00Z");
  const clientApis: MockClientApi[] = [];
  const server = createMockAhpServer(token, (api) => {
    clientApis.push(api);
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: "ahp-session:/dual-sub-1",
                  defaultChat: "ahp-chat:/dual-sub-c1",
                  provider: "copilotcli",
                  title: "Dual Sub Handoff Chat",
                  status: SessionStatus.InProgress,
                  modifiedAt: new Date(nowMs).toISOString(),
                  chats: [{ resource: "ahp-chat:/dual-sub-c1", title: "Main", status: SessionStatus.InProgress }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Dual Sub Handoff Chat",
                    status: SessionStatus.InProgress,
                    defaultChat: "ahp-chat:/dual-sub-c1",
                    chats: [{ resource: "ahp-chat:/dual-sub-c1", title: "Main", status: SessionStatus.InProgress }],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InProgress,
                    turns: [],
                    activeTurn: {
                      id: "t-dual-1",
                      startedAt: new Date(nowMs).toISOString(),
                      message: { text: "ask something" },
                      responseParts: [],
                    },
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "unsubscribe") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      }
    };
  });
  await new Promise<void>((resolve) => server.listen(pipePath, resolve));

  let nextHandleId = 1;
  const timers = new Map<number, { dueMs: number; fn: () => void }>();
  const fakeSetTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextHandleId++;
    timers.set(id, { dueMs: nowMs + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const fakeClearTimer = (h: ReturnType<typeof setTimeout>) => {
    timers.delete(h as unknown as number);
  };
  const fireNextTimer = async (): Promise<boolean> => {
    let earliestId: number | null = null;
    let earliestDue = Infinity;
    for (const [id, t] of timers.entries()) {
      if (t.dueMs < earliestDue) {
        earliestDue = t.dueMs;
        earliestId = id;
      }
    }
    if (earliestId === null) return false;
    const entry = timers.get(earliestId)!;
    timers.delete(earliestId);
    nowMs = entry.dueMs;
    entry.fn();
    await new Promise((r) => setTimeout(r, 40));
    return true;
  };

  let attempt = 0;
  let releaseFirstTransport: ((res: { ok: boolean; status: string }) => void) | null = null;
  const transportCalls: PhonePushRequest[] = [];
  const restoreTransport = setPhonePushTransport((req) => {
    transportCalls.push(req);
    attempt += 1;
    if (attempt === 1) {
      return new Promise((resolve) => {
        releaseFirstTransport = resolve;
      });
    }
    return Promise.resolve({ ok: true, status: "sent:handoff-ok" });
  });

  const abortA = new AbortController();
  const abortB = new AbortController();
  let gotInitialA = false;
  let gotInitialB = false;

  const pA = handleChatWatch(
    { sessionUri: "ahp-session:/dual-sub-1", maxTurns: 10, nonce: 1 },
    {
      paseo: {} as never,
      signal: abortA.signal,
      push: async (ev) => {
        if (ev.type === "snapshot") gotInitialA = true;
      },
    },
    {
      endpointOptions: { entriesDir },
      healthTickMs: 60_000,
      inputRetryDelayMs: 30_000,
      inputMaxAttempts: 3,
      now: () => nowMs,
      setTimer: fakeSetTimer,
      clearTimer: fakeClearTimer,
    },
  );
  const pB = handleChatWatch(
    { sessionUri: "ahp-session:/dual-sub-1", maxTurns: 10, nonce: 2 },
    {
      paseo: {} as never,
      signal: abortB.signal,
      push: async (ev) => {
        if (ev.type === "snapshot") gotInitialB = true;
      },
    },
    {
      endpointOptions: { entriesDir },
      healthTickMs: 60_000,
      inputRetryDelayMs: 30_000,
      inputMaxAttempts: 3,
      now: () => nowMs,
      setTimer: fakeSetTimer,
      clearTimer: fakeClearTimer,
    },
  );

  try {
    for (let i = 0; i < 40 && (!gotInitialA || !gotInitialB); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(gotInitialA, true);
    assert.equal(gotInitialB, true);
    assert.equal(clientApis.length, 2);

    // Emit the SAME input transition to BOTH subscribers simultaneously
    const actionPayload = JSON.stringify({
      jsonrpc: "2.0",
      method: "action",
      params: {
        channel: "ahp-chat:/dual-sub-c1",
        action: {
          type: ActionType.ChatInputRequested,
          turnId: "t-dual-1",
          request: {
            id: "req-handoff-1",
            questions: [{ id: "q1", kind: "text", message: "Approve handoff?" }],
          },
        },
      },
    });
    for (const api of clientApis) {
      api.sendText(actionPayload);
    }
    await new Promise((r) => setTimeout(r, 60));

    // Only ONE transport call is in flight (Subscriber B was suppressed_in_flight)
    assert.equal(transportCalls.length, 1, "simultaneous dual subscribers must share one in-flight push without duplication");
    assert.ok(releaseFirstTransport, "first transport call should be pending");

    // Subscriber A (the owning subscriber) closes BEFORE attempt #1 fails!
    abortA.abort();
    await pA.catch(() => {});

    // Now attempt #1 fails -> Subscriber B (still open) MUST observe settlement and schedule retry!
    releaseFirstTransport!({ ok: false, status: "failed:transient-timeout" });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(timers.size, 1, "surviving subscriber B must schedule bounded retry after owning subscriber A closed mid-flight");

    // Advance fake clock -> retry executes cleanly and succeeds, zero duplicates!
    assert.equal(await fireNextTimer(), true);
    assert.equal(transportCalls.length, 2, "exactly 1 initial attempt + 1 handed-off retry");
    assert.equal(timers.size, 0, "no further timers scheduled after handed-off retry succeeded");
  } finally {
    abortA.abort();
    abortB.abort();
    await Promise.allSettled([pA, pB]);
    restoreTransport();
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDisableInput === undefined) delete process.env.VSC_DISABLE_INPUT_PUSH;
    else process.env.VSC_DISABLE_INPUT_PUSH = prevDisableInput;
    if (prevDisableStall === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisableStall;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("serialized chat and compose draft save queues handle synchronous RPC throws and rejected promises identically, unlock retries, and emit privacy-safe diagnostics on callback errors", async () => {
  clearAllMemoryChatDrafts();
  clearComposeDraftStore();

  const sessionUri = "ahp-session:/sync-rpc-fail-secret-uri";
  const secretDraftText = "SUPER_SECRET_USER_DRAFT_CONTENT_XYZ";
  const secretExceptionText = "PRIVATE_CALLBACK_EXCEPTION_TOKEN_999";

  try {
    // ── 1. Chat queue: synchronous throw -> warning, local draft intact, settled callbacks, retry succeeds ──
    const chatDraft = {
      sessionUri,
      prompt: secretDraftText,
      model: null,
      thinking: null,
      updatedAt: "2026-11-27T15:00:00.000Z",
    };
    setMemoryChatDraft(sessionUri, chatDraft);
    recordServerAckDraftVersion(sessionUri, { revision: 0, updatedAt: null });

    const settledOutcomes: Array<DraftSaveRpcOutcome<ChatDraft>> = [];
    assert.doesNotThrow(() => {
      enqueueSerializedChatDraftSave({
        sessionUri,
        draft: chatDraft,
        saveRpc: () => {
          throw new Error("sync transport unavailable");
        },
        onSettled: (res) => settledOutcomes.push(res),
      });
    }, "synchronous throw in chat saveRpc must not escape enqueueSerializedChatDraftSave");

    const chatWarnSync = getMemoryDraftSaveWarning(sessionUri);
    assert.ok(chatWarnSync, "synchronous throw must record visible chat draft save warning");
    assert.equal(chatWarnSync.kind, "error");
    assert.match(chatWarnSync.message, /sync transport unavailable/);
    assert.equal(getMemoryChatDraft(sessionUri)?.prompt, secretDraftText, "local chat draft must remain intact");
    assert.equal(getServerAckDraftVersion(sessionUri)?.revision, 0, "failed sync throw must not advance ACK");
    assert.equal(settledOutcomes.length, 1);
    assert.equal(settledOutcomes[0].saved, false);
    assert.equal(settledOutcomes[0].reason, "storage_error");

    // Retry after synchronous throw MUST execute (queue not wedged) and clear warning
    let chatRetryCalls = 0;
    enqueueSerializedChatDraftSave({
      sessionUri,
      draft: chatDraft,
      saveRpc: async (payload) => {
        chatRetryCalls += 1;
        assert.equal(payload.expectedRevision, 0);
        return {
          saved: true,
          reason: "ok",
          currentRevision: 1,
          currentUpdatedAt: "2026-11-27T15:00:05.000Z",
        };
      },
      onSettled: (res) => settledOutcomes.push(res),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chatRetryCalls, 1, "retry must run after synchronous chat throw unlocks inFlight");
    assert.equal(getMemoryDraftSaveWarning(sessionUri), null);
    assert.equal(getServerAckDraftVersion(sessionUri)?.revision, 1);
    assert.equal(settledOutcomes.length, 2);
    assert.equal(settledOutcomes[1].saved, true);

    // Rejected-Promise chat failure -> warning, ACK stays 1, subsequent retry succeeds as rev 2
    enqueueSerializedChatDraftSave({
      sessionUri,
      draft: chatDraft,
      saveRpc: () => Promise.reject(new Error("async EIO failure")),
      onSettled: (res) => settledOutcomes.push(res),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getMemoryDraftSaveWarning(sessionUri)?.kind, "error");
    assert.match(getMemoryDraftSaveWarning(sessionUri)?.message ?? "", /async EIO failure/);
    assert.equal(getServerAckDraftVersion(sessionUri)?.revision, 1);
    assert.equal(settledOutcomes.at(-1)?.saved, false);

    let chatAsyncRetryCalls = 0;
    enqueueSerializedChatDraftSave({
      sessionUri,
      draft: chatDraft,
      saveRpc: async (payload) => {
        chatAsyncRetryCalls += 1;
        assert.equal(payload.expectedRevision, 1);
        return { saved: true, reason: "ok", currentRevision: 2, currentUpdatedAt: "2026-11-27T15:00:10.000Z" };
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chatAsyncRetryCalls, 1);
    assert.equal(getMemoryDraftSaveWarning(sessionUri), null);
    assert.equal(getServerAckDraftVersion(sessionUri)?.revision, 2);

    // ── 2. Compose queue: synchronous throw & rejected promise -> warning, unlock, retry succeeds ──
    const composeDraft = {
      title: "Sync Fail Compose",
      prompt: secretDraftText,
      cwd: "",
      workspaceless: true,
      model: "",
      thinking: null,
      updatedAt: "2026-11-27T15:00:00.000Z",
    };
    recordComposeServerAckVersion({ revision: 0, updatedAt: null });

    assert.doesNotThrow(() => {
      enqueueSerializedComposeDraftSave({
        draft: composeDraft,
        saveRpc: () => {
          throw new Error("sync compose rpc exploded");
        },
      });
    }, "synchronous throw in compose saveRpc must not escape enqueueSerializedComposeDraftSave");

    const composeWarnSync = getMemoryComposeSaveWarning();
    assert.ok(composeWarnSync, "synchronous throw must record visible compose draft save warning");
    assert.equal(composeWarnSync.kind, "error");
    assert.match(composeWarnSync.message, /sync compose rpc exploded/);
    assert.equal(getComposeServerAckVersion()?.revision, 0);

    let composeRetryCalls = 0;
    enqueueSerializedComposeDraftSave({
      draft: composeDraft,
      saveRpc: async (payload) => {
        composeRetryCalls += 1;
        assert.equal(payload.expectedRevision, 0);
        return { saved: true, reason: "ok", currentRevision: 1, currentUpdatedAt: "2026-11-27T15:00:05.000Z" };
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(composeRetryCalls, 1, "retry must run after synchronous compose throw unlocks inFlight");
    assert.equal(getMemoryComposeSaveWarning(), null);
    assert.equal(getComposeServerAckVersion()?.revision, 1);

    // Rejected-Promise compose failure -> warning + subsequent retry succeeds as rev 2
    enqueueSerializedComposeDraftSave({
      draft: composeDraft,
      saveRpc: () => Promise.reject(new Error("async compose EIO")),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getMemoryComposeSaveWarning()?.kind, "error");
    assert.match(getMemoryComposeSaveWarning()?.message ?? "", /async compose EIO/);
    assert.equal(getComposeServerAckVersion()?.revision, 1);

    let composeAsyncRetryCalls = 0;
    enqueueSerializedComposeDraftSave({
      draft: composeDraft,
      saveRpc: async (payload) => {
        composeAsyncRetryCalls += 1;
        assert.equal(payload.expectedRevision, 1);
        return { saved: true, reason: "ok", currentRevision: 2, currentUpdatedAt: "2026-11-27T15:00:10.000Z" };
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(composeAsyncRetryCalls, 1);
    assert.equal(getMemoryComposeSaveWarning(), null);
    assert.equal(getComposeServerAckVersion()?.revision, 2);

    // ── 3. Callback exceptions: remaining callbacks + queued writes keep draining; privacy-safe diagnostic logged ──
    const warnLines: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map(String).join(" "));
    };
    const firstDefer = {
      release: null as ((res: DraftSaveRpcOutcome<ChatDraft>) => void) | null,
    };
    let drainedSecond = false;
    let siblingCallbackRan = false;
    try {
      // First save in flight with a throwing onSettled callback; second coalesced save waits in pending
      enqueueSerializedChatDraftSave({
        sessionUri,
        draft: chatDraft,
        saveRpc: () =>
          new Promise((resolve) => {
            firstDefer.release = resolve;
          }),
        onSettled: () => {
          throw new Error(`${secretExceptionText} ${secretDraftText}`);
        },
      });
      // Queue two coalesced callbacks on the second write: first throws, second must still run!
      enqueueSerializedChatDraftSave({
        sessionUri,
        draft: { ...chatDraft, prompt: secretDraftText + " v2" },
        saveRpc: async () => {
          drainedSecond = true;
          return { saved: true, reason: "ok", currentRevision: 4, currentUpdatedAt: "2026-11-27T15:00:20.000Z" };
        },
        onSettled: () => {
          throw new Error(secretExceptionText);
        },
      });
      enqueueSerializedChatDraftSave({
        sessionUri,
        draft: { ...chatDraft, prompt: secretDraftText + " v3" },
        saveRpc: async () => {
          drainedSecond = true;
          return { saved: true, reason: "ok", currentRevision: 4, currentUpdatedAt: "2026-11-27T15:00:20.000Z" };
        },
        onSettled: (res) => {
          siblingCallbackRan = res.saved === true;
        },
      });

      assert.ok(firstDefer.release);
      firstDefer.release({ saved: true, reason: "ok", currentRevision: 3, currentUpdatedAt: "2026-11-27T15:00:15.000Z" });
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(drainedSecond, true, "throwing onSettled callback must not stop queued write draining");
      assert.equal(siblingCallbackRan, true, "remaining sibling onSettled callbacks must still run");
      assert.equal(warnLines.length, 2, "each suppressed callback exception must emit a privacy-safe diagnostic");
      for (const line of warnLines) {
        assert.match(line, /draft_settled_callback_error/);
        assert.doesNotMatch(line, new RegExp(secretExceptionText), "diagnostic must never leak exception text");
        assert.doesNotMatch(line, new RegExp(secretDraftText), "diagnostic must never leak user draft text");
        assert.doesNotMatch(line, /sync-rpc-fail-secret-uri/, "diagnostic must never leak session URI");
      }

      // Injectable diagnostic logger receives structured privacy-safe event (including on sync throw)
      const diags: DraftStoreDiagnostic[] = [];
      const restoreDiag = setDraftStoreDiagnosticLogger((d) => diags.push(d));
      try {
        enqueueSerializedChatDraftSave({
          sessionUri,
          draft: chatDraft,
          saveRpc: () => {
            throw new Error("sync boom for diag");
          },
          onSettled: () => {
            throw new Error(secretExceptionText);
          },
        });
      } finally {
        restoreDiag();
      }
      assert.deepEqual(diags, [{ event: "draft_settled_callback_error", scope: "chat", saved: false }]);
    } finally {
      console.warn = origWarn;
    }
  } finally {
    clearAllMemoryChatDrafts();
    clearComposeDraftStore();
  }
});

test("Issue 2 regression: running server tools (powershell/read_powershell/subagent) stay neutral across detail, list, watchdog, and push instead of false yellow '可能卡住'", async () => {
  clearHealthMonitorState();
  const prevDisable = process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_STALL_PUSH;
  const pushed: PhonePushRequest[] = [];
  const restorePush = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "pushed", message: "ok" };
  });

  const t0 = Date.parse("2026-11-28T01:00:00Z");
  const makeServerToolDetail = (overrides: Partial<SessionDetail> = {}): SessionDetail => ({
    resource: "ahp-session:/srv-tool-1",
    chatUri: "ahp-chat:/srv-tool-c1",
    defaultChat: "ahp-chat:/srv-tool-c1",
    title: "Gemini Delegation via PowerShell",
    provider: "copilotcli",
    status: SessionStatus.InProgress,
    statusKey: "running",
    statusLabel: "running",
    folder: "(workspaceless)",
    folderName: null,
    workspaceless: true,
    model: DEFAULT_MODEL_ID,
    modifiedAt: new Date(t0).toISOString(),
    createdAt: new Date(t0 - 30_000).toISOString(),
    chats: [
      {
        resource: "ahp-chat:/srv-tool-c1",
        title: "Main",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        modifiedAt: new Date(t0).toISOString(),
        isDefault: true,
        originKind: "user",
        interactivity: "interactive",
      },
    ],
    inputNeeded: [],
    pendingMessages: [],
    activeClients: [],
    turns: [
      {
        id: "t-ps-1",
        turnNumber: 1,
        startedAt: new Date(t0).toISOString(),
        userText: "@Gemini 修一下手机端问题",
        model: DEFAULT_MODEL_ID,
        toolCalls: [
          {
            id: "tc-ps-1",
            name: "read_powershell",
            displayName: "read_powershell",
            arg: "shellId=agy-1",
            status: "running",
            contributorKind: null,
            contributorClientId: null,
          },
        ],
        assistantParts: [],
        reasoningParts: [],
        finalAssistantText: "",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: "调用工具：read_powershell",
    ...overrides,
  });

  try {
    // 1. Server tool running for 12 minutes (no assistant text, no agy match) -> neutral tool_running, NEVER stalled / 可能卡住, ZERO push
    const d12m = makeServerToolDetail();
    const t12m = t0 + 12 * 60_000;
    const h12m = evaluateDetailHealth(d12m, { nowMs: t12m, agyRuns: [] });
    assert.equal(String(h12m.state), "tool_running", `expected tool_running, got ${h12m.state}`);
    assert.match(h12m.label, /工具运行中/);
    assert.match(h12m.label, /12/);
    assert.doesNotMatch(h12m.label, /可能卡住/);
    const n12m = await notifyHealthTransitionWithDiagnostic(d12m, h12m, { source: "watchdog", nowMs: t12m });
    assert.equal(n12m.pushed, false);
    assert.equal(pushed.length, 0);

    // 2. Cached detail health for tool_running MUST be reused by evaluateSummaryHealth (never overwritten with yellow stalled!)
    const hSumCached = evaluateSummaryHealth(
      {
        resource: d12m.resource,
        defaultChat: d12m.chatUri,
        title: d12m.title,
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "(workspaceless)",
        folderName: null,
        workspaceless: true,
        workingDirectories: [],
        chatCount: 1,
        chats: d12m.chats,
        model: DEFAULT_MODEL_ID,
        external: false,
        createdAt: d12m.createdAt,
        modifiedAt: d12m.modifiedAt,
      },
      { nowMs: t12m + 5_000, agyRuns: [] },
    );
    assert.equal(String(hSumCached?.state), "tool_running", "list summary must preserve tool_running instead of overwriting with stalled");
    assert.doesNotMatch(hSumCached?.label || "", /可能卡住/);

    // 3. Server tool running > 2 hours -> tool_long_running ("工具已运行很久"), NOT yellow "可能卡住", ZERO stall push
    const t2h15m = t0 + 135 * 60_000;
    const hLong = evaluateDetailHealth(d12m, { nowMs: t2h15m, agyRuns: [] });
    assert.equal(String(hLong.state), "tool_long_running", `expected tool_long_running at >2h, got ${hLong.state}`);
    assert.match(hLong.label, /工具已运行很久/);
    assert.doesNotMatch(hLong.label, /可能卡住/);
    const nLong = await notifyHealthTransitionWithDiagnostic(d12m, hLong, { source: "watchdog", nowMs: t2h15m });
    assert.equal(nLong.pushed, false);
    assert.equal(pushed.length, 0);

    // 4. Active subagent tool subchat in summary.chats also prevents false yellow stall in list even without cache
    clearHealthMonitorState();
    const hSubchat = evaluateSummaryHealth(
      {
        resource: "ahp-session:/subchat-only",
        defaultChat: "ahp-chat:/subchat-main",
        title: "Subagent Delegation",
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "(workspaceless)",
        folderName: null,
        workspaceless: true,
        workingDirectories: [],
        chatCount: 2,
        chats: [
          {
            resource: "ahp-chat:/subchat-main",
            title: "Main",
            status: SessionStatus.InProgress,
            statusKey: "running",
            statusLabel: "running",
            modifiedAt: new Date(t0).toISOString(),
            isDefault: true,
            originKind: "user",
          },
          {
            resource: "ahp-chat:/subchat-worker",
            title: "Background Agent",
            status: SessionStatus.InProgress,
            statusKey: "running",
            statusLabel: "running",
            modifiedAt: new Date(t0).toISOString(),
            isDefault: false,
            originKind: "tool",
          },
        ],
        model: DEFAULT_MODEL_ID,
        external: false,
        createdAt: new Date(t0).toISOString(),
        modifiedAt: new Date(t0).toISOString(),
      },
      { nowMs: t12m, agyRuns: [] },
    );
    assert.equal(String(hSubchat?.state), "tool_running");
    assert.doesNotMatch(hSubchat?.label || "", /可能卡住/);

    // 5. End-to-end live handleSessionsWatch + runOneShotWatchdogCheck over mock AHP pipe with running powershell tool (>10m old)
    clearHealthMonitorState();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-srvtool-"));
    const entriesDir = path.join(tmp, "entries");
    fs.mkdirSync(entriesDir);
    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vsc-plugin-srvtool-${crypto.randomUUID()}`
        : path.join(tmp, "srvtool.sock");
    const token = "srvtool-tok";
    fs.writeFileSync(
      path.join(entriesDir, "ep.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "srvtool-inst",
        protocolVersion: "1.2.0",
        connectionToken: token,
        endpoint: { type: "socket", path: pipePath },
      }),
    );

    const oldStartedIso = new Date(Date.now() - 11 * 60_000).toISOString();
    const srv = createMockAhpServer(token, (api) => {
      api.onText = (text) => {
        const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: "ahp-session:/live-ps-1",
                    defaultChat: "ahp-chat:/live-ps-c1",
                    provider: "copilotcli",
                    title: "Live PowerShell Delegation",
                    status: SessionStatus.InProgress,
                    modifiedAt: oldStartedIso,
                    _meta: { workspaceless: true },
                    chats: [{ resource: "ahp-chat:/live-ps-c1", title: "Main", status: SessionStatus.InProgress }],
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "subscribe") {
          const ch = String(msg.params?.channel || "");
          if (ch.startsWith("ahp-session:")) {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: ch,
                    fromSeq: 1,
                    state: {
                      title: "Live PowerShell Delegation",
                      status: SessionStatus.InProgress,
                      defaultChat: "ahp-chat:/live-ps-c1",
                      chats: [{ resource: "ahp-chat:/live-ps-c1", title: "Main", status: SessionStatus.InProgress }],
                      inputNeeded: [],
                    },
                  },
                },
              }),
            );
          } else {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: ch,
                    fromSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      modifiedAt: oldStartedIso,
                      turns: [],
                      activeTurn: {
                        id: "t-live-ps",
                        startedAt: oldStartedIso,
                        message: { text: "run gemini" },
                        responseParts: [
                          {
                            kind: "toolCall",
                            toolCall: {
                              toolCallId: "tc-ps-live",
                              toolName: "powershell",
                              displayName: "PowerShell",
                              status: "running",
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              }),
            );
          }
        }
      };
    });

    await new Promise<void>((resolve) => srv.listen(pipePath, resolve));
    try {
      // List subscription MUST inspect running quiet session and show tool_running, NOT stalled!
      const listEvents: SessionsWatchEvent[] = [];
      const listAbort = new AbortController();
      const listPromise = handleSessionsWatch(
        { nonce: 0 },
        {
          paseo: {} as never,
          signal: listAbort.signal,
          push: async (ev) => {
            listEvents.push(ev);
          },
        },
        { endpointOptions: { entriesDir } },
      );
      await new Promise((r) => setTimeout(r, 120));
      listAbort.abort();
      await listPromise;

      const snap = listEvents.find((e) => e.type === "snapshot");
      assert.ok(snap && snap.type === "snapshot");
      const item = snap.sessions.find((s) => s.resource === "ahp-session:/live-ps-1");
      assert.ok(item);
      assert.equal(String(item.health?.state), "tool_running", "list view must NOT misreport running powershell tool as stalled");
      assert.doesNotMatch(item.health?.label || "", /可能卡住/);

      // Watchdog check MUST NOT push for running server tool, and must keep rechecking calmly
      const wd = await runOneShotWatchdogCheck("ahp-session:/live-ps-1", "ahp-chat:/live-ps-c1", { entriesDir });
      assert.equal(String(wd.health.state), "tool_running");
      assert.equal(wd.pushed, false);
      assert.equal(wd.done, false, "watchdog should stay armed in case turn stalls after tool finishes");
      assert.equal(pushed.length, 0);
    } finally {
      closeAllActiveSubscriptions();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } finally {
    restorePush();
    clearHealthMonitorState();
    if (prevDisable === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisable;
  }
});

test("Issue 1 & 5 server regression: pure-JS SHA-256 matches node:crypto, sourcePending persists across CAS/Keep-Both/tombstones/restart, and handleRemovePendingMessage enforces expectedTextHash", async () => {
  // 1. Pure-JS SHA-256 parity across empty, ASCII, block-boundary (55/56/64/128), CJK, and 4-byte emoji
  const samples = [
    "",
    "abc",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "a".repeat(128),
    "原排队任务内容（中文 + emoji 🚀）",
    "多行\n排队消息\r\n保留空格  🎯✅",
  ];
  for (const s of samples) {
    const expected = crypto.createHash("sha256").update(s, "utf8").digest("hex");
    assert.equal(hashPendingMessageText(s), expected, `SHA-256 mismatch for sample length ${s.length}`);
  }

  // 2. sourcePending & activePreservedEditId persist across handleSaveChatDraft / CAS / Keep Both / restart / tombstone
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-srcpend-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();
  const sessionUri = "ahp-session:/srcpend-1";
  const origHash = hashPendingMessageText("旧排队 1 原文");

  try {
    const save1 = await handleSaveChatDraft({
      sessionUri,
      draft: {
        sessionUri,
        prompt: "编辑后的追问 1",
        model: DEFAULT_MODEL_ID,
        thinking: null,
        sourcePending: {
          id: "q-1",
          kind: "queued",
          originalTextHash: origHash,
          originalTextPreview: "旧排队 1 原文",
        },
        preservedEdits: [
          {
            id: "q-2",
            kind: "queued",
            text: "另一条排队编辑",
            originalTextHash: hashPendingMessageText("旧排队 2 原文"),
            originalTextPreview: "旧排队 2 原文",
            savedAt: "2026-11-28T01:00:00.000Z",
          },
        ],
        activePreservedEditId: "q-2",
        clientId: "phone-a",
        updatedAt: "2026-11-28T01:00:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(save1.saved, true);
    assert.equal(save1.currentRevision, 1);

    // Simulate backend restart -> sourcePending + preservedEdits.originalTextHash + activePreservedEditId survive intact
    clearServerDedupeState();
    const loaded = await handleGetChatDraft({ sessionUri });
    assert.equal(loaded.currentRevision, 1);
    assert.equal(loaded.draft?.sourcePending?.id, "q-1");
    assert.equal(loaded.draft?.sourcePending?.kind, "queued");
    assert.equal(loaded.draft?.sourcePending?.originalTextHash, origHash);
    assert.equal(loaded.draft?.activePreservedEditId, "q-2");
    assert.equal(loaded.draft?.preservedEdits?.[0].originalTextHash, hashPendingMessageText("旧排队 2 原文"));

    // Keep Both snapshot preserves remote sourcePending losslessly without discarding local sourcePending
    const merged = mergeConflictingChatDraftsLosslessly(
      {
        prompt: "本地草稿",
        model: DEFAULT_MODEL_ID,
        thinking: null,
        sourcePending: { id: "q-local", kind: "queued", originalTextHash: hashPendingMessageText("本地源") },
        inputDrafts: {},
        preservedEdits: [],
      },
      loaded.draft,
      1,
    );
    assert.equal(merged.sourcePending?.id, "q-local");
    assert.equal(merged.conflictSnapshots.length, 1);
    assert.equal(merged.conflictSnapshots[0].sourcePending?.id, "q-1");
    assert.equal(merged.conflictSnapshots[0].sourcePending?.originalTextHash, origHash);

    // Save merged draft with exact CAS rev 1 -> advances to rev 2; stale rev 0 write rejected
    const staleReject = await handleSaveChatDraft({
      sessionUri,
      draft: {
        sessionUri,
        prompt: "stale",
        model: null,
        thinking: null,
        updatedAt: "2026-11-28T01:00:01.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(staleReject.saved, false);

    const save2 = await handleSaveChatDraft({
      sessionUri,
      draft: {
        sessionUri,
        prompt: merged.prompt,
        model: merged.model,
        thinking: merged.thinking,
        sourcePending: merged.sourcePending,
        conflictSnapshots: merged.conflictSnapshots,
        clientId: "phone-a",
        updatedAt: "2026-11-28T01:01:00.000Z",
      },
      expectedRevision: 1,
    });
    assert.equal(save2.saved, true);
    assert.equal(save2.currentRevision, 2);

    // Explicit discard + clear creates tombstone at rev 3 and clears sourcePending cleanly
    const clear3 = await handleSaveChatDraft({
      sessionUri,
      draft: null,
      expectedRevision: 2,
      discardRecoverySnapshotIds: [merged.conflictSnapshots[0].id],
    });
    assert.equal(clear3.saved, true);
    assert.equal(clear3.currentRevision, 3);
    clearServerDedupeState();
    assert.equal((await handleGetChatDraft({ sessionUri })).draft, null);

    // 3. handleRemovePendingMessage enforces expectedTextHash end-to-end over mock AHP pipe
    const entriesDir = path.join(tmp, "entries");
    fs.mkdirSync(entriesDir);
    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vsc-plugin-rmhash-${crypto.randomUUID()}`
        : path.join(tmp, "rmhash.sock");
    const token = "rmhash-tok";
    fs.writeFileSync(
      path.join(entriesDir, "ep.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "rmhash-inst",
        protocolVersion: "1.2.0",
        connectionToken: token,
        endpoint: { type: "socket", path: pipePath },
      }),
    );

    const chatUri = "ahp-chat:/srcpend-c1";
    let queued = [{ id: "q-rpc-1", kind: "queued", message: { text: "旧排队 1 原文" } }];
    let lastClientId = "";
    const srv = createMockAhpServer(token, (api) => {
      api.onText = (raw) => {
        const msg = JSON.parse(raw) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          lastClientId = String(msg.params?.clientId || "");
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: sessionUri,
                    defaultChat: chatUri,
                    provider: "copilotcli",
                    title: "Remove Hash RPC",
                    status: SessionStatus.InProgress,
                    modifiedAt: new Date().toISOString(),
                    chats: [{ resource: chatUri, title: "Main", status: SessionStatus.InProgress }],
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "subscribe") {
          const ch = String(msg.params?.channel || "");
          if (ch === sessionUri) {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: sessionUri,
                    fromSeq: 1,
                    state: {
                      title: "Remove Hash RPC",
                      status: SessionStatus.InProgress,
                      defaultChat: chatUri,
                      chats: [{ resource: chatUri, title: "Main", status: SessionStatus.InProgress }],
                    },
                  },
                },
              }),
            );
          } else {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: chatUri,
                    fromSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      queuedMessages: queued,
                      turns: [],
                    },
                  },
                },
              }),
            );
          }
        } else if (msg.method === "dispatchAction") {
          const act = msg.params?.action as { type?: string; id?: string };
          if (act?.type === ActionType.ChatPendingMessageRemoved) {
            queued = queued.filter((q) => q.id !== act.id);
          }
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "action",
              params: {
                channel: msg.params?.channel,
                seq: 2,
                origin: { clientId: lastClientId, clientSeq: msg.params?.clientSeq },
                action: msg.params?.action,
              },
            }),
          );
        }
      };
    });

    await new Promise<void>((resolve) => srv.listen(pipePath, resolve));
    try {
      const mm = await handleRemovePendingMessage(
        { requestId: "rm-mm", sessionUri, chatUri, id: "q-rpc-1", kind: "queued", expectedTextHash: "f".repeat(64) },
        { entriesDir },
      );
      assert.equal(mm.removed, false);
      assert.equal(mm.status, "content_mismatch");
      assert.match(mm.message, /内容已变化.*未执行移除/);
      assert.ok(!mm.message.includes("自动移除"), "server default message must be neutral across manual and automatic callers");
      assert.equal(queued.length, 1);

      const ok = await handleRemovePendingMessage(
        { requestId: "rm-ok", sessionUri, chatUri, id: "q-rpc-1", kind: "queued", expectedTextHash: origHash },
        { entriesDir },
      );
      assert.equal(ok.removed, true);
      assert.equal(ok.status, "removed");
      assert.equal(queued.length, 0);

      const gone = await handleRemovePendingMessage(
        { requestId: "rm-gone", sessionUri, chatUri, id: "q-rpc-1", kind: "queued", expectedTextHash: origHash },
        { entriesDir },
      );
      assert.equal(gone.removed, false);
      assert.equal(gone.status, "already_consumed");
      assert.match(gone.message, /已不在队列中.*未执行移除/);
      assert.ok(!gone.message.includes("自动移除"), "server already_consumed message must be neutral");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  } finally {
    clearServerDedupeState();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("Mobile round-2 Issue 3 server regression: input/health phone pushes attach privacy-safe terminal guide (title, status, shortId, plugin path, CLI hints) without leaking chat or question prose", async () => {
  clearHealthMonitorState();
  const captured: PhonePushRequest[] = [];
  const restore = setPhonePushTransport((req) => {
    captured.push(req);
    return { ok: true, status: "pushed", message: req.message };
  });

  const secretQuestionProse = "CONFIDENTIAL_QUESTION_BODY_DO_NOT_LEAK_9981";
  const secretReplyProse = "CONFIDENTIAL_ASSISTANT_REPLY_DO_NOT_LEAK_7742";
  const baseDetail = {
    resource: "ahp-session:/9f8e7d6c-1111-2222-3333-444455556666",
    chatUri: "ahp-chat:/9f8e7d6c-c1",
    defaultChat: "ahp-chat:/9f8e7d6c-c1",
    title: "核心回归任务",
    provider: "copilotcli",
    status: 24,
    statusKey: "input" as const,
    statusLabel: "input",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T04:00:00Z",
    createdAt: "2026-11-28T03:50:00Z",
    chats: [],
    inputNeeded: [
      {
        id: "in-1",
        kind: "chatInput" as const,
        label: secretQuestionProse,
        description: secretQuestionProse,
        requestId: "req-1",
        chatUri: "ahp-chat:/9f8e7d6c-c1",
        questions: [{ id: "q1", kind: "text" as const, message: secretQuestionProse }],
      },
    ],
    pendingMessages: [],
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-28T03:55:00Z",
        userText: secretReplyProse,
        model: "claude-opus-4.6",
        toolCalls: [],
        assistantParts: [secretReplyProse],
        reasoningParts: [],
        finalAssistantText: secretReplyProse,
        inputRequests: [],
        errors: [],
        state: "running" as const,
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp" as const,
    activity: null,
    health: null,
  };

  try {
    // 1. chatInput notification
    const out1 = await notifyInputNeededWithDiagnostic(baseDetail, {
      source: "live_transition",
      nowMs: Date.parse("2026-11-28T04:00:05Z"),
    });
    assert.equal(out1.pushed, true);
    assert.equal(captured.length, 1);
    const req1 = captured[0];
    assert.equal(req1.message, "对话 #9f8e7d6c — 等待你的回答");
    assert.ok(!req1.message.includes("核心回归任务"), "push message must NEVER leak raw conversation title to third-party relay");
    assert.equal(req1.cwd, null, "push request must NEVER send raw workspace folder path to third-party relay");
    assert.equal(req1.sessionIdShort, "9f8e7d6c");
    const guide1 = req1.guideText ?? "";
    assert.ok(guide1.includes("对话 #9f8e7d6c"));
    assert.ok(!guide1.includes("核心回归任务"));
    assert.ok(guide1.includes("等待你的回答"));
    assert.ok(guide1.includes("当前工作区的「VS Code 对话」标签页"));
    assert.ok(guide1.includes("vsc answer 9f8e7d6c"));
    assert.ok(!req1.message.includes(secretQuestionProse), "push message must NEVER leak question prose");
    assert.ok(!guide1.includes(secretQuestionProse), "terminal guide must NEVER leak question prose");
    assert.ok(!guide1.includes(secretReplyProse), "terminal guide must NEVER leak chat reply prose");

    // 2. toolConfirmation notification includes approve/deny CLI hint without leaking tool args
    const out2 = await notifyInputNeededWithDiagnostic(
      {
        ...baseDetail,
        inputNeeded: [
          {
            id: "in-tool-2",
            kind: "toolConfirmation" as const,
            chatUri: "ahp-chat:/9f8e7d6c-c1",
            label: secretQuestionProse,
            toolCallId: "tc-1",
            turnId: "t-1",
          },
        ],
      },
      { source: "live_transition", nowMs: Date.parse("2026-11-28T04:01:00Z") },
    );
    assert.equal(out2.pushed, true);
    assert.equal(captured.length, 2);
    const req2 = captured[1];
    assert.equal(req2.message, "对话 #9f8e7d6c — 等待确认工具调用");
    assert.ok(req2.guideText?.includes("当前工作区的「VS Code 对话」标签页"));
    assert.ok(req2.guideText?.includes("vsc approve 9f8e7d6c"));
    assert.ok(req2.guideText?.includes("vsc deny 9f8e7d6c"));
    assert.ok(!req2.guideText?.includes(secretQuestionProse));

    // 3. health transition notification (stalled turn) also attaches privacy-safe guide without chat prose
    const out3 = await notifyHealthTransitionWithDiagnostic(
      {
        ...baseDetail,
        status: 8,
        statusKey: "running",
        statusLabel: "running",
        inputNeeded: [],
      },
      {
        state: "stalled",
        label: "可能卡住",
        detail: secretReplyProse,
        reasonCode: "silent_stall",
      },
      { source: "watchdog", nowMs: Date.parse("2026-11-28T04:08:00Z") },
    );
    assert.equal(out3.pushed, true);
    assert.equal(captured.length, 3);
    const req3 = captured[2];
    assert.equal(req3.sessionIdShort, "9f8e7d6c");
    assert.equal(req3.message, "对话 #9f8e7d6c — 长时间无进展（可能卡住）");
    assert.ok(req3.guideText?.includes("对话 #9f8e7d6c"));
    assert.ok(!req3.guideText?.includes("核心回归任务"));
    assert.ok(req3.guideText?.includes("当前工作区的「VS Code 对话」标签页"));
    assert.ok(req3.guideText?.includes("vsc show 9f8e7d6c"));
    assert.ok(!req3.guideText?.includes(secretReplyProse), "health guide must NEVER leak turn/detail prose");
    assert.ok(!req3.guideText?.includes(secretQuestionProse));
  } finally {
    restore();
    clearHealthMonitorState();
  }
});

test("Paseo 0.18+ server notification routing attaches pluginData to direct push, keeps native server.notifications.send opt-in to avoid duplicate mobile pushes, bounds key <=128, and degrades cleanly on 0.17.4", async () => {
  clearHealthMonitorState();
  const prevConfig = readConfig();
  const capturedPush: PhonePushRequest[] = [];
  const capturedNative: PaseoPluginNotificationInput[] = [];
  const restorePush = setPhonePushTransport((req) => {
    capturedPush.push(req);
    return { ok: true, status: "pushed", message: req.message };
  });

  const secretQuestion = "TOP_SECRET_QUESTION_PROSE_0181";
  const makeInputDetail = (idSuffix: string): SessionDetail => ({
    resource: `ahp-session:/01810000-0000-0000-0000-00000000${idSuffix}`,
    defaultChat: `ahp-chat:/0181-${idSuffix}`,
    chatUri: `ahp-chat:/0181-${idSuffix}`,
    title: "Paseo 0.18 通知测试",
    provider: "copilotcli",
    status: SessionStatus.InputNeeded,
    statusKey: "input",
    statusLabel: "input",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T09:00:00Z",
    createdAt: "2026-11-28T08:50:00Z",
    chats: [],
    inputNeeded: [
      {
        id: `in-${idSuffix}`,
        kind: "chatInput",
        label: secretQuestion,
        description: secretQuestion,
        requestId: `req-${idSuffix}`,
        chatUri: `ahp-chat:/0181-${idSuffix}`,
      },
    ],
    pendingMessages: [],
    activeClients: [],
    turns: [
      {
        id: `t-${idSuffix}`,
        turnNumber: 1,
        startedAt: "2026-11-28T08:55:00Z",
        userText: secretQuestion,
        model: "claude-opus-4.6",
        toolCalls: [],
        assistantParts: [],
        reasoningParts: [],
        finalAssistantText: "",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  try {
    // 1. Verify buildPaseoNativeNotificationInput bounds huge dedupe keys <= 128 chars and stays privacy-safe
    const longKey = "ahp-session:/" + "a".repeat(200) + ":turn-1:stalled:" + "b".repeat(200);
    const nativePayload = buildPaseoNativeNotificationInput({
      title: "长键测试",
      stateText: "等待你的回答",
      sessionUri: "ahp-session:/short-123",
      guideKind: "chatInput",
      dedupeKey: longKey,
      notificationId: "vsc-bound-1",
    });
    assert.ok(nativePayload.key && nativePayload.key.length <= 128, "notification key must never exceed Paseo 128-char limit");
    assert.equal(nativePayload.title, "VS Code · 长键测试");
    assert.equal(nativePayload.body, "长键测试 — 等待你的回答");
    assert.deepEqual(nativePayload.open, {
      type: "screen",
      screenId: "chats",
      params: { session: "ahp-session:/short-123", notif: "vsc-bound-1" },
    });
    assert.deepEqual(nativePayload.data, { session: "ahp-session:/short-123", reason: "chatInput" });

    // 2. contributeServer on Paseo 0.17.4 (no server.notifications) loads and cleans up without error
    const registered017: string[] = [];
    const cleanup017 = contributeServer({
      handle(contract: { name: string }) {
        registered017.push(contract.name);
      },
    } as never);
    assert.ok(registered017.length > 0);
    cleanup017();

    // 3. contributeServer on Paseo 0.18+ binds server.notifications.send; default config does NOT call it (0 duplicate phone pushes)
    const cleanup018 = contributeServer({
      handle() {},
      notifications: {
        async send(input: PaseoPluginNotificationInput) {
          capturedNative.push(input);
          return { status: "sent" as const, notificationId: "daemon-n-1" };
        },
      },
    } as never);

    try {
      writeConfig({ ...prevConfig, enablePaseoDesktopNotifications: undefined });
      const d1 = makeInputDetail("0001");
      const r1 = await notifyInputNeededWithDiagnostic(d1, {
        source: "live_transition",
        nowMs: Date.parse("2026-11-28T09:01:00Z"),
      });
      assert.equal(r1.pushed, true);
      assert.equal(capturedPush.length, 1);
      assert.equal(capturedNative.length, 0, "default config must NOT call server.notifications.send (prevents away-mode duplicate phone pushes)");
      const pd1 = capturedPush[0].pluginData;
      assert.ok(pd1, "direct push must attach Paseo 0.18+ pluginData");
      assert.equal(pd1.kind, "plugin");
      assert.equal(pd1.pluginId, "vscode-chat-bridge");
      assert.equal(pd1.open.type, "screen");
      assert.equal(pd1.open.screenId, "chats");
      assert.equal(pd1.open.params.session, d1.resource);
      assert.equal(pd1.open.params.notif, pd1.notificationId);
      assert.equal(pd1.data.session, d1.resource);
      assert.equal(pd1.data.reason, "chatInput");
      assert.doesNotMatch(JSON.stringify(pd1), /TOP_SECRET_QUESTION_PROSE_0181/);

      // 4. Opt-in enablePaseoDesktopNotifications: true dispatches server.notifications.send alongside direct push
      writeConfig({ ...prevConfig, enablePaseoDesktopNotifications: true });
      const d2 = makeInputDetail("0002");
      const r2 = await notifyInputNeededWithDiagnostic(d2, {
        source: "live_transition",
        nowMs: Date.parse("2026-11-28T09:02:00Z"),
      });
      assert.equal(r2.pushed, true);
      assert.equal(capturedPush.length, 2);
      assert.equal(capturedNative.length, 1);
      assert.equal(capturedNative[0].title, "VS Code · 对话 #01810000");
      assert.equal(capturedNative[0].body, "对话 #01810000 — 等待你的回答");
      assert.ok(!capturedNative[0].body.includes("Paseo 0.18 通知测试"));
      assert.ok(capturedNative[0].key && capturedNative[0].key.length <= 128);
      assert.deepEqual(capturedNative[0].open, {
        type: "screen",
        screenId: "chats",
        params: { session: d2.resource, notif: capturedPush[1].notificationId! },
      });
      assert.doesNotMatch(JSON.stringify(capturedNative[0]), /TOP_SECRET_QUESTION_PROSE_0181/);

      // 5. Errors thrown by opt-in server.notifications.send must never fail direct phone push tracking
      const restoreThrowing = setPaseoPluginNotificationSender(async () => {
        throw new Error("simulated daemon rate_limited");
      });
      try {
        const d3 = makeInputDetail("0003");
        const r3 = await notifyInputNeededWithDiagnostic(d3, {
          source: "live_transition",
          nowMs: Date.parse("2026-11-28T09:03:00Z"),
        });
        assert.equal(r3.pushed, true, "native notification error must not fail direct phone push");
      } finally {
        restoreThrowing();
      }
    } finally {
      cleanup018();
    }
  } finally {
    writeConfig(prevConfig);
    restorePush();
    clearHealthMonitorState();
  }
});

test("buildPaseoNativeNotificationInput enforces <=1024 UTF-8 byte cap with explicit list fallback, rejects invalid URIs, and matches shared sanitizeSessionUriParam", () => {
  // 1. Parity between shared/formatters.ts and server/lib/runtime.mjs session URI validation
  const parityCases: Array<{ input: unknown; expected: string | null }> = [
    { input: "ahp-session:/1a2b3c4d-0000", expected: "ahp-session:/1a2b3c4d-0000" },
    { input: "  ahp-session:/trim-ok  ", expected: "ahp-session:/trim-ok" },
    { input: "ahp-session:/nested/id", expected: "ahp-session:/nested/id" },
    { input: "", expected: null },
    { input: "   ", expected: null },
    { input: "__proto__", expected: null },
    { input: "constructor", expected: null },
    { input: "javascript:alert(1)", expected: null },
    { input: "ahp-chat:/1234", expected: null },
    { input: "ahp-session:/", expected: null },
    { input: "ahp-session://", expected: null },
    { input: "ahp-session:///", expected: null },
    { input: "ahp-session:////", expected: null },
    { input: "ahp-session:/has space", expected: null },
    { input: "ahp-session:/has\ttab", expected: null },
    { input: "ahp-session:/has\nnewline", expected: null },
    { input: "ahp-session:/ctrl\u0007bell", expected: null },
    { input: `ahp-session:/${"Exponent" + "PushToken[LEAK]"}`, expected: null },
    { input: "ahp-session:/" + "a".repeat(512), expected: null },
    { input: null, expected: null },
    { input: undefined, expected: null },
    { input: 42, expected: null },
  ];
  for (const { input, expected } of parityCases) {
    assert.equal(
      sharedSanitizeSessionUriParam(input),
      expected,
      `shared sanitizeSessionUriParam mismatch for ${JSON.stringify(input)}`,
    );
    assert.equal(
      runtimeSanitizeSessionUriParam(input),
      expected,
      `runtime sanitizeSessionUriParam mismatch for ${JSON.stringify(input)}`,
    );
  }

  // 2. Oversized multi-byte UTF-8 session URI is stripped while preserving explicit list + notif params
  const oversizedMultibyteSession = "ahp-session:/" + "测".repeat(360);
  assert.ok(oversizedMultibyteSession.length <= 512);
  assert.ok(Buffer.byteLength(oversizedMultibyteSession, "utf8") > 1024);

  const payload = buildPaseoNativeNotificationInput({
    title: "超长多字节会话",
    stateText: "等待你的回答",
    sessionUri: oversizedMultibyteSession,
    guideKind: "chatInput",
    dedupeKey: "dedupe-utf8-cap",
    notificationId: "vsc-utf8-native-1",
  });
  assert.ok(payload.open && payload.open.type === "screen");
  assert.equal(payload.open.screenId, "chats");
  assert.equal(payload.open.params?.session, undefined, "oversized session must be dropped from open.params");
  assert.equal(payload.open.params?.list, "1", "stripped payload must carry explicit list marker");
  assert.equal(payload.open.params?.notif, "vsc-utf8-native-1", "stripped payload must preserve notif key");
  assert.equal(payload.data?.session, undefined, "oversized session must be dropped from data");
  assert.ok(Buffer.byteLength(JSON.stringify(payload.open), "utf8") <= 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(payload.data), "utf8") <= 1024);

  // 3. Invalid session URIs (slash-only, prototype, whitespace) also emit explicit list + notif params
  for (const badUri of ["ahp-session:///", "__proto__", "   ", "ahp-chat:/c1"]) {
    const badPayload = buildPaseoNativeNotificationInput({
      title: "非法会话URI",
      stateText: "等待你的回答",
      sessionUri: badUri,
      guideKind: "chatInput",
      dedupeKey: `dedupe-bad-${badUri}`,
      notificationId: "vsc-bad-native-1",
    });
    assert.ok(badPayload.open && badPayload.open.type === "screen");
    assert.equal(badPayload.open.screenId, "chats");
    assert.deepEqual(badPayload.open.params, { list: "1", notif: "vsc-bad-native-1" });
    assert.equal(badPayload.data?.session, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(badPayload.open), "utf8") <= 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(badPayload.data), "utf8") <= 1024);
  }
});

test("Background work & agy-run stall-fix regression: attached async shells, NTFS >10-run live scan, origin_cwd match, real agy stalls/deaths, and privacy-safe pushes", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-agy-stallfix-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;
  const pushed: PhonePushRequest[] = [];
  const restoreTransport = setPhonePushTransport(async (req) => {
    pushed.push(req);
    return { ok: true, status: "pushed", delivery: "delivered" };
  });

  try {
    const tStart = Date.parse("2026-11-28T10:15:37.000Z"); // 18:15:37 +08:00
    const tNow = Date.parse("2026-11-28T12:56:05.000Z");   // 20:56:05 +08:00 (~169 min after 18:06:44)

    // 1. Create the long-running live agy run first, THEN 15 newer completed runs so its dir mtime is rank #16 (> 10!)
    const liveRunId = "agy-emu-runner-task-a1b2c3";
    const liveDir = path.join(runsDir, liveRunId);
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(
      path.join(liveDir, "run_meta.json"),
      JSON.stringify({
        run_id: liveRunId,
        pid: process.pid,
        cwd: "C:\\work\\target-repo",
        origin_cwd: "C:\\work\\origin-ws",
        started_at: new Date(tStart).toISOString(),
        finished_at: null,
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(liveDir, "progress.jsonl"),
      [
        JSON.stringify({ seq: 1, ts: new Date(tStart).toISOString(), elapsed_s: 0, kind: "start", line: "[agy 00:00] start" }),
        JSON.stringify({ seq: 859, ts: new Date(tNow - 45_000).toISOString(), elapsed_s: 9583, kind: "says", line: "[agy 159:43] says: SECRET_PROSE_NEVER_PUSH Resuming integration suite" }),
        JSON.stringify({
          seq: 860,
          ts: new Date(tNow - 15_000).toISOString(),
          elapsed_s: 9613,
          kind: "heartbeat",
          line: "[agy 160:13] heartbeat elapsed=9613s steps=750 tools=389 active=run_command last_event=30s ago",
          steps: 750,
          tool_steps: 389,
          active: "run_command",
          active_detail: "npm run test:e2e",
          since_last_event_s: 30,
        }),
      ].join("\n") + "\n",
    );
    // Force old dir mtime (simulating Windows NTFS dir mtime not advancing on file append)
    const oldDate = new Date(tStart);
    fs.utimesSync(liveDir, oldDate, oldDate);

    // Create 15 newer completed runs so naive top-10 dir-mtime scan would evict liveRunId
    for (let i = 0; i < 15; i += 1) {
      const doneDir = path.join(runsDir, `newer-done-run-${String(i).padStart(2, "0")}`);
      fs.mkdirSync(doneDir, { recursive: true });
      const tsDone = new Date(tNow - (i + 1) * 60_000);
      fs.writeFileSync(
        path.join(doneDir, "run_meta.json"),
        JSON.stringify({ run_id: `newer-done-run-${String(i).padStart(2, "0")}`, pid: 999991, status: "ok", started_at: tsDone.toISOString(), finished_at: tsDone.toISOString() }),
      );
      fs.writeFileSync(
        path.join(doneDir, "summary.json"),
        JSON.stringify({ status: "ok", duration_s: 12, warnings: [] }),
      );
      fs.utimesSync(doneDir, tsDone, tsDone);
    }

    const scanned = scanRecentAgyRuns(tNow, 10);
    const scannedLive = scanned.find((r) => r.runId === liveRunId);
    assert.ok(scannedLive, "scanRecentAgyRuns must find live long-running run even behind 15 newer completed runs");
    assert.equal(scannedLive.alive, true);
    assert.equal(scannedLive.healthState, "running");
    assert.equal(scannedLive.steps, 750);
    assert.equal(scannedLive.toolSteps, 389);
    assert.equal(scannedLive.originCwd, "C:\\work\\origin-ws");

    // 2. Synthetic chat shape (a1000001): status=running, modifiedAt=169m ago, all toolCalls completed, backgroundWork attached -> delegated_running (ZERO false yellow stall, ZERO push!)
    const waitingAgyDetail: SessionDetail = {
      resource: "ahp-session:/bg-agy-live",
      chatUri: "ahp-chat:/bg-agy-live-c1",
      defaultChat: "ahp-chat:/bg-agy-live-c1",
      title: "Delegated Long Run Chat",
      provider: "copilotcli",
      status: SessionStatus.InProgress | SessionStatus.IsRead,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\unrelated-folder",
      folderName: "unrelated-folder",
      workspaceless: false,
      model: "gpt-4.1",
      modifiedAt: "2026-11-28T10:06:44.873Z",
      createdAt: "2026-11-28T04:02:16.930Z",
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:agy-emu-runner",
          kind: "shell",
          label: "Start Gemini Pro investigation",
          command: `$ErrorActionPreference = 'Stop'; $runId = '${liveRunId}'; & python agy-runner.py run --run-id $runId`,
          startedAt: new Date(tStart).toISOString(),
          shellId: "agy-emu-runner",
          attachment: "attached",
        },
      ],
      turns: [
        {
          id: "turn-bg-1",
          turnNumber: 6,
          startedAt: "2026-11-28T10:06:44.873Z",
          userText: "@Gemini Pro investigate",
          model: "gpt-4.1",
          toolCalls: [
            { id: "tc-ps-1", name: "powershell", displayName: "Run Shell Command", arg: "$ErrorActionPreference = 'Stop'; $runId = 'agy-…", status: "completed" },
          ],
          assistantParts: ["已启动，模型请求为 Gemini Pro High。"],
          finalAssistantText: "已启动，模型请求为 Gemini Pro High。",
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
      totalTurns: 6,
      turnOffset: 5,
      source: "ahp",
      activity: null,
    };

    const hLive = evaluateDetailHealth(waitingAgyDetail, { nowMs: tNow, lastProgressMs: Date.parse("2026-11-28T10:06:44.873Z") });
    assert.equal(hLive.state, "delegated_running", "live linked agy run must be delegated_running, never stalled");
    assert.equal(hLive.agyRun?.runId, liveRunId);
    assert.equal(hLive.agyRun?.matchConfidence, "exact");
    assert.equal(hLive.agyRun?.matchReason, "background_work");
    const pushLive = await notifyHealthTransitionWithDiagnostic(waitingAgyDetail, hLive, { source: "watchdog", nowMs: tNow });
    assert.equal(pushLive.pushed, false);
    assert.equal(pushed.length, 0);

    // 3. Generic async background work (e.g. external query script or long async powershell, NO agy run) -> neutral background_waiting, NEVER stalled, ZERO push!
    const waitingGenericBg: SessionDetail = {
      ...waitingAgyDetail,
      resource: "ahp-session:/bg-helper-live",
      backgroundWork: [
        {
          id: "shell:ext-report",
          kind: "shell",
          label: "Run external report query",
          command: "py -3.13 helper.py ask --prompt-file q.txt",
          startedAt: new Date(tNow - 22 * 60_000).toISOString(),
          shellId: "ext-report",
          attachment: "attached",
        },
      ],
      turns: [
        {
          ...waitingAgyDetail.turns[0],
          state: "complete",
          finalAssistantText: "已发起后台报表查询，完成后会自动继续。",
        },
      ],
    };
    const hGeneric = evaluateDetailHealth(waitingGenericBg, { nowMs: tNow, agyRuns: [] });
    assert.equal(hGeneric.state, "background_waiting");
    assert.equal(hGeneric.reasonCode, "background_work_waiting");
    assert.match(hGeneric.label, /后台运行中/);
    const pushGeneric = await notifyHealthTransitionWithDiagnostic(waitingGenericBg, hGeneric, { source: "watchdog", nowMs: tNow });
    assert.equal(pushGeneric.pushed, false);
    assert.equal(pushed.length, 0);

    // 4. Weak match via origin_cwd attaches informational agyRun panel hint on running chat without falsely promoting
    //    unprobed summary to delegated_running or suppressing stalled; unrelated old idle chat does NOT inherit live run
    clearHealthMonitorState();
    const hOriginRunning = evaluateSummaryHealth(
      {
        resource: "ahp-session:/origin-running",
        defaultChat: null,
        title: "Origin Workspace Running Chat",
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "C:\\work\\origin-ws",
        folderName: "origin-ws",
        workspaceless: false,
        workingDirectories: [],
        chatCount: 1,
        chats: [],
        model: "claude-opus-4.6",
        external: false,
        createdAt: "2026-11-28T03:00:00Z",
        modifiedAt: new Date(tStart - 60_000).toISOString(),
      },
      { nowMs: tNow },
    );
    assert.equal(hOriginRunning?.state, "stalled", "weak origin_cwd match must not mask unprobed stale summary as delegated_running");
    assert.equal(hOriginRunning?.agyRun?.runId, liveRunId);
    assert.equal(hOriginRunning?.agyRun?.matchConfidence, "weak");
    assert.equal(hOriginRunning?.agyRun?.matchReason, "origin_cwd");

    const hOldIdle = evaluateSummaryHealth(
      {
        resource: "ahp-session:/origin-old-idle",
        defaultChat: null,
        title: "Old Idle Chat in Same Folder",
        provider: "copilotcli",
        status: SessionStatus.Idle,
        statusKey: "idle",
        statusLabel: "idle",
        active: false,
        folder: "C:\\work\\origin-ws",
        folderName: "origin-ws",
        workspaceless: false,
        workingDirectories: [],
        chatCount: 1,
        chats: [],
        model: "claude-opus-4.6",
        external: false,
        createdAt: "2026-11-25T03:00:00Z",
        modifiedAt: "2026-11-25T05:00:00Z",
      },
      { nowMs: tNow },
    );
    assert.equal(hOldIdle, null, "old idle chat in same folder must not weakly adopt another chat's live run");

    // 5. Dead agy process without summary.json while chat waits -> alerts stalled (agy_process_dead) + privacy-safe push
    const deadRunId = "agy-dead-run-01";
    const deadDir = path.join(runsDir, deadRunId);
    fs.mkdirSync(deadDir, { recursive: true });
    fs.writeFileSync(
      path.join(deadDir, "run_meta.json"),
      JSON.stringify({
        run_id: deadRunId,
        pid: 99999991,
        cwd: "C:\\work\\target-repo",
        origin_cwd: "C:\\work\\origin-ws",
        started_at: new Date(tNow - 30 * 60_000).toISOString(),
        finished_at: null,
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(deadDir, "progress.jsonl"),
      JSON.stringify({
        seq: 5,
        ts: new Date(tNow - 10 * 60_000).toISOString(),
        elapsed_s: 1200,
        kind: "says",
        line: "[agy 20:00] says: TOP_SECRET_DEAD_PROSE",
      }) + "\n",
    );
    const deadChatDetail: SessionDetail = {
      ...waitingAgyDetail,
      resource: "ahp-session:/bg-agy-dead",
      backgroundWork: [
        {
          id: "shell:dead-1",
          kind: "shell",
          label: "Dead Gemini job",
          command: `python agy-runner.py run --run-id ${deadRunId}`,
          startedAt: new Date(tNow - 30 * 60_000).toISOString(),
          shellId: "dead-1",
          attachment: "attached",
        },
      ],
    };
    const hDead = evaluateDetailHealth(deadChatDetail, {
      nowMs: tNow,
      agyCheckPid: () => false,
    });
    assert.equal(hDead.state, "stalled");
    assert.equal(hDead.reasonCode, "agy_process_dead");
    assert.match(hDead.detail || "", new RegExp(deadRunId));
    const pushDead = await notifyHealthTransitionWithDiagnostic(deadChatDetail, hDead, { source: "watchdog", nowMs: tNow });
    assert.equal(pushDead.pushed, true);
    assert.equal(pushed.length, 1);
    assert.doesNotMatch(pushed[0].state, /TOP_SECRET_DEAD_PROSE|agy-dead-run-01/, "push state must stay privacy-safe");

    // 6. Alive agy process whose heartbeats stopped (> 5 min) OR idle >= 30 min -> alerts stalled (agy_stalled) + privacy-safe push
    const hbStallRunId = "agy-hb-stalled-01";
    const hbStallDir = path.join(runsDir, hbStallRunId);
    fs.mkdirSync(hbStallDir, { recursive: true });
    fs.writeFileSync(
      path.join(hbStallDir, "run_meta.json"),
      JSON.stringify({
        run_id: hbStallRunId,
        pid: process.pid,
        started_at: new Date(tNow - 40 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(hbStallDir, "progress.jsonl"),
      JSON.stringify({
        seq: 12,
        ts: new Date(tNow - 8 * 60_000).toISOString(),
        elapsed_s: 1920,
        kind: "heartbeat",
        line: "[agy 32:00] heartbeat elapsed=1920s steps=20 tools=10 active=idle last_event=120s ago",
        steps: 20,
        tool_steps: 10,
        active: null,
        since_last_event_s: 120,
      }) + "\n",
    );
    const hbStallDetail: SessionDetail = {
      ...waitingAgyDetail,
      resource: "ahp-session:/bg-agy-hbstall",
      backgroundWork: [
        {
          id: "shell:hb-1",
          kind: "shell",
          label: "Hung wrapper",
          command: `python agy-runner.py run --run-id ${hbStallRunId}`,
          startedAt: new Date(tNow - 40 * 60_000).toISOString(),
          shellId: "hb-1",
          attachment: "attached",
        },
      ],
    };
    const hHbStall = evaluateDetailHealth(hbStallDetail, { nowMs: tNow });
    assert.equal(hHbStall.state, "stalled");
    assert.equal(hHbStall.reasonCode, "agy_stalled");
    assert.match(hHbStall.detail || "", /心跳/);

    const idleStallRunId = "agy-idle-stalled-01";
    const idleStallDir = path.join(runsDir, idleStallRunId);
    fs.mkdirSync(idleStallDir, { recursive: true });
    fs.writeFileSync(
      path.join(idleStallDir, "run_meta.json"),
      JSON.stringify({
        run_id: idleStallRunId,
        pid: process.pid,
        started_at: new Date(tNow - 45 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(idleStallDir, "progress.jsonl"),
      JSON.stringify({
        seq: 44,
        ts: new Date(tNow - 20_000).toISOString(),
        elapsed_s: 2680,
        kind: "heartbeat",
        line: "[agy 44:40] heartbeat elapsed=2680s steps=10 tools=4 active=idle last_event=1900s ago",
        steps: 10,
        tool_steps: 4,
        active: null,
        since_last_event_s: 1900,
      }) + "\n",
    );
    const idleStallChat: SessionDetail = {
      ...waitingAgyDetail,
      resource: "ahp-session:/bg-agy-idlestall",
      backgroundWork: [
        {
          id: "shell:idle-1",
          kind: "shell",
          label: "Idle agy",
          command: `python agy-runner.py run --run-id ${idleStallRunId}`,
          startedAt: new Date(tNow - 45 * 60_000).toISOString(),
          shellId: "idle-1",
          attachment: "attached",
        },
      ],
    };
    const hIdleAgy = evaluateDetailHealth(idleStallChat, { nowMs: tNow });
    assert.equal(hIdleAgy.state, "stalled");
    assert.equal(hIdleAgy.reasonCode, "agy_stalled");

    // 7. Genuine silent turn stall (turn running, NO backgroundWork, NO active server tool, NO live agy run, idle > 5m) -> STILL alerts stalled!
    const realSilentStall: SessionDetail = {
      ...waitingAgyDetail,
      resource: "ahp-session:/real-silent-stall",
      backgroundWork: [],
      turns: [
        {
          ...waitingAgyDetail.turns[0],
          toolCalls: [],
          assistantParts: [],
          finalAssistantText: "",
          state: "running",
        },
      ],
    };
    const hRealStall = evaluateDetailHealth(realSilentStall, {
      nowMs: tNow,
      lastProgressMs: tNow - 10 * 60_000,
      agyRuns: [],
    });
    assert.equal(hRealStall.state, "stalled");
    assert.equal(hRealStall.reasonCode, "silent_stall");

    // 8. End-to-end mock AHP list watch + list RPC + watchdog with chatState.backgroundWork -> neutral delegated_running (zero false yellow stall)
    const pipeName =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vsc-bgwork-test-${crypto.randomUUID()}`
        : path.join(tmpAgy, "bgwork.sock");
    const bgSessionUri = "ahp-session:/live-bg-ahp";
    const bgChatUri = "ahp-chat:/live-bg-ahp-c1";
    const bgToken = "bg-tok-1";
    const server = createMockAhpServer(bgToken, (api) => {
      api.onText = (text) => {
        const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: bgSessionUri,
                    defaultChat: bgChatUri,
                    title: "Live BG Work AHP",
                    provider: "copilotcli",
                    status: SessionStatus.InProgress | SessionStatus.IsRead,
                    workingDirectories: ["file:///c%3A/work/unrelated-folder"],
                    chats: [{ resource: bgChatUri, title: "Live BG Work AHP", status: SessionStatus.InProgress }],
                    modifiedAt: "2026-11-28T10:06:44.873Z",
                    createdAt: "2026-11-28T04:02:16.930Z",
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "subscribe") {
          const ch = String(msg.params?.channel || "");
          if (ch.startsWith("ahp-session:")) {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: ch,
                    fromSeq: 1,
                    state: {
                      title: "Live BG Work AHP",
                      status: SessionStatus.InProgress | SessionStatus.IsRead,
                      defaultChat: bgChatUri,
                      chats: [{ resource: bgChatUri, title: "Live BG Work AHP", status: SessionStatus.InProgress }],
                      inputNeeded: [],
                    },
                  },
                },
              }),
            );
          } else {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: ch,
                    fromSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      modifiedAt: "2026-11-28T10:06:44.873Z",
                      backgroundWork: [
                        {
                          kind: "shell",
                          id: "shell:agy-emu-runner",
                          label: "Start Gemini Pro investigation",
                          command: `$runId = '${liveRunId}'; & python agy-runner.py run --run-id $runId`,
                          startedAt: new Date(tStart).toISOString(),
                          _meta: { "vscode.copilot.shellId": "agy-emu-runner", "vscode.copilot.shellAttachment": "attached" },
                        },
                      ],
                      turns: [],
                      activeTurn: {
                        id: "t-ahp-bg",
                        startedAt: "2026-11-28T10:06:44.873Z",
                        message: { text: "@Gemini Pro" },
                        responseParts: [
                          { kind: "markdown", content: "已启动后台任务。" },
                        ],
                      },
                    },
                  },
                },
              }),
            );
          }
        }
      };
    });
    const epDir = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-bgwork-ep-"));
    fs.writeFileSync(
      path.join(epDir, "editor.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "bg-inst-1",
        protocolVersion: "1.2.0",
        connectionToken: bgToken,
        endpoint: { type: "socket", path: pipeName },
      }),
    );
    await new Promise<void>((resolve) => server.listen(pipeName, resolve));
    try {
      const watchEvents: SessionsWatchEvent[] = [];
      const ac = new AbortController();
      const watchPromise = handleSessionsWatch(
        { nonce: 0 },
        {
          paseo: {} as never,
          push: async (ev) => {
            watchEvents.push(ev);
            if (ev.type === "snapshot") ac.abort();
          },
          signal: ac.signal,
        },
        { endpointOptions: { entriesDir: epDir }, now: () => tNow },
      );
      await watchPromise;
      const snap = watchEvents.find((e) => e.type === "snapshot");
      assert.ok(snap && snap.type === "snapshot");
      const item = snap.sessions.find((s) => s.resource === bgSessionUri);
      assert.ok(item);
      assert.equal(item.health?.state, "delegated_running", "list watch probe must classify attached agy backgroundWork as delegated_running, NOT stalled");
      assert.equal(item.health?.agyRun?.runId, liveRunId);

      const wd = await runOneShotWatchdogCheck(bgSessionUri, bgChatUri, { entriesDir: epDir }, { nowMs: tNow });
      assert.equal(wd.health.state, "delegated_running");
      assert.equal(wd.pushed, false);
      assert.ok(typeof wd.nextDelayMs === "number" && wd.nextDelayMs >= 5_000);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(epDir, { recursive: true, force: true });
    }
  } finally {
    restoreTransport();
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});

test("handleGetAgyRunProgress (vsc.agy.progress) returns bounded read-only progress, completed summary/warnings, and rejects path traversal", async () => {
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-agy-prog-rpc-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const secretFile = path.join(tmpAgy, "secret.txt");
  fs.writeFileSync(secretFile, "DO_NOT_READ");
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  try {
    const tNow = Date.parse("2026-11-28T13:00:00.000Z");

    // 1. Live run with says/cmd/consecutive heartbeats -> collapsed & truncated entries
    const runId = "bridge-20260115-stallprog";
    const runDir = path.join(runsDir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run_meta.json"),
      JSON.stringify({
        run_id: runId,
        pid: process.pid,
        cwd: "C:\\work\\demo-app",
        origin_cwd: "C:\\work\\config-sync",
        started_at: new Date(tNow - 180_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(runDir, "progress.jsonl"),
      [
        JSON.stringify({ seq: 1, ts: new Date(tNow - 170_000).toISOString(), elapsed_s: 10, kind: "says", line: "[agy 00:10] says: " + "长文本说明".repeat(50) }),
        JSON.stringify({ seq: 2, ts: new Date(tNow - 120_000).toISOString(), elapsed_s: 60, kind: "cmd_start", line: "[agy 01:00] cmd start: npm test" }),
        JSON.stringify({ seq: 3, ts: new Date(tNow - 90_000).toISOString(), elapsed_s: 90, kind: "cmd_done", line: "[agy 01:30] cmd ok (0): npm test" }),
        JSON.stringify({ seq: 4, ts: new Date(tNow - 60_000).toISOString(), elapsed_s: 120, kind: "heartbeat", line: "[agy 02:00] heartbeat elapsed=120s steps=12 tools=5", steps: 12, tool_steps: 5, since_last_event_s: 30 }),
        JSON.stringify({ seq: 5, ts: new Date(tNow - 10_000).toISOString(), elapsed_s: 170, kind: "heartbeat", line: "[agy 02:50] heartbeat elapsed=170s steps=18 tools=9 active=edit_file", steps: 18, tool_steps: 9, active: "edit_file", active_detail: "health-monitor.ts", since_last_event_s: 20 }),
      ].join("\n") + "\n",
    );

    const liveRes = await handleGetAgyRunProgress({ runId, maxEntries: 4 }, { nowMs: tNow });
    assert.equal(liveRes.found, true);
    assert.ok(liveRes.run);
    assert.equal(liveRes.run.runId, runId);
    assert.equal(liveRes.run.alive, true);
    assert.equal(liveRes.run.healthState, "running");
    assert.equal(liveRes.run.model, "gemini-2.5-pro");
    assert.equal(liveRes.run.steps, 18);
    assert.equal(liveRes.run.toolSteps, 9);
    assert.equal(liveRes.run.activeActivity, "edit_file: health-monitor.ts");
    assert.equal(liveRes.run.entries.length, 4);
    assert.ok(liveRes.run.entries[0].summary.length <= 160, "entries must be truncated");
    assert.equal(liveRes.run.entries.filter((e) => e.kind === "heartbeat").length, 1, "consecutive heartbeats must collapse");

    // 2. Completed run with summary.json status & warnings (both object and string warnings)
    const doneId = "agy-done-warn-01";
    const doneDir = path.join(runsDir, doneId);
    fs.mkdirSync(doneDir, { recursive: true });
    fs.writeFileSync(
      path.join(doneDir, "run_meta.json"),
      JSON.stringify({
        run_id: doneId,
        pid: 999999,
        started_at: new Date(tNow - 600_000).toISOString(),
        finished_at: new Date(tNow - 60_000).toISOString(),
        status: "ok_with_warning",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(doneDir, "summary.json"),
      JSON.stringify({
        status: "ok_with_warning",
        model: "gemini-2.5-pro",
        duration_s: 540.2,
        tool_steps: 42,
        finished_reason: "completed",
        changes: { counts: { added: 1, modified: 3, deleted: 0 } },
        warnings: [
          { code: "SUBAGENT_ACTIONS_UNLISTED", message: "2 worker actions" },
          "UNRECOGNIZED_STREAM_EVENTS",
        ],
      }),
    );
    const doneRes = await handleGetAgyRunProgress({ runId: doneId }, { nowMs: tNow });
    assert.equal(doneRes.found, true);
    assert.equal(doneRes.run?.alive, false);
    assert.equal(doneRes.run?.healthState, "warning");
    assert.equal(doneRes.run?.status, "ok_with_warning");
    assert.equal(doneRes.run?.changesSummary, "+1 ~3 -0");
    assert.deepEqual(doneRes.run?.warnings, [
      "SUBAGENT_ACTIONS_UNLISTED: 2 worker actions",
      "UNRECOGNIZED_STREAM_EVENTS",
    ]);

    // 3. Nonexistent valid run ID returns found: false without throwing
    const missingRes = await handleGetAgyRunProgress({ runId: "valid-nonexistent-run-99" }, { nowMs: tNow });
    assert.equal(missingRes.found, false);
    assert.equal(missingRes.run, null);

    // 4. Path traversal & malformed IDs MUST be rejected unconditionally
    const maliciousIds = [
      "..",
      ".",
      "../secret.txt",
      "..\\secret.txt",
      "a/b",
      "a\\b",
      "foo..bar",
      "C:\\Windows\\System32",
      "run:evil",
      ".hidden",
      " ok ",
      "a".repeat(90),
    ];
    for (const badId of maliciousIds) {
      assert.equal(isValidAgyRunId(badId), false, `expected invalid runId: ${badId}`);
      assert.equal(resolveSafeAgyRunDir(badId, runsDir), null, `expected null safe dir for: ${badId}`);
      await assert.rejects(
        () => handleGetAgyRunProgress({ runId: badId }, { nowMs: tNow }),
        (err: unknown) => err instanceof BridgeError && err.code === "INVALID_RUN_ID",
        `handleGetAgyRunProgress must reject traversal runId: ${badId}`,
      );
    }

    // Also verify readAgyRunProgressById rejects traversal directly
    assert.equal(readAgyRunProgressById("../secret.txt", { runsDir }), null);
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});


test("Acceptance High 1 regression: weak matching never attaches live agy runs to idle/input/error sessions, rejects runs started after session ended, drops nearUpdate, and excludes exact-claimed runs", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-high1-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  try {
    const tStart = Date.parse("2026-11-28T10:15:37.000Z");
    const tNow = Date.parse("2026-11-28T12:56:05.000Z");
    const liveRunId = "agy-high1-live-01";
    const liveDir = path.join(runsDir, liveRunId);
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(
      path.join(liveDir, "run_meta.json"),
      JSON.stringify({
        run_id: liveRunId,
        pid: process.pid,
        cwd: "C:\\work\\target-repo",
        origin_cwd: "C:\\work\\shared-ws",
        started_at: new Date(tStart).toISOString(),
        finished_at: null,
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(liveDir, "progress.jsonl"),
      JSON.stringify({
        seq: 50,
        ts: new Date(tNow - 15_000).toISOString(),
        elapsed_s: 9613,
        kind: "heartbeat",
        line: "[agy 160:13] heartbeat elapsed=9613s steps=50 tools=25 active=run_command last_event=15s ago",
        steps: 50,
        tool_steps: 25,
        active: "run_command",
        since_last_event_s: 15,
      }) + "\n",
    );

    const baseSummary = {
      defaultChat: null,
      provider: "copilotcli",
      folder: "C:\\work\\shared-ws",
      folderName: "shared-ws",
      workspaceless: false,
      workingDirectories: [],
      chatCount: 1,
      chats: [],
      model: "claude-opus-4.6",
      external: false,
    };

    // 1a. Session finished 10m BEFORE new run started -> must NOT be delegated_running or attach liveRunId
    const hIdleBeforeStart = evaluateSummaryHealth(
      {
        ...baseSummary,
        resource: "ahp-session:/h1-idle-before",
        title: "Idle Before New Run",
        status: SessionStatus.Idle,
        statusKey: "idle",
        statusLabel: "idle",
        active: false,
        createdAt: "2026-11-28T09:30:00Z",
        modifiedAt: "2026-11-28T10:05:00Z",
      },
      { nowMs: tNow },
    );
    assert.equal(hIdleBeforeStart, null, "idle session ended before run started must not weakly adopt live run");

    // 1b. Recently idle unrelated Q&A near advancing heartbeat updatedMs -> must NOT be hijacked (nearUpdate removed)
    const hIdleNearUpdate = evaluateSummaryHealth(
      {
        ...baseSummary,
        resource: "ahp-session:/h1-idle-near-hb",
        title: "Recently Idle Q&A",
        status: SessionStatus.Idle,
        statusKey: "idle",
        statusLabel: "idle",
        active: false,
        createdAt: "2026-11-28T12:46:00Z",
        modifiedAt: "2026-11-28T12:48:00Z",
      },
      { nowMs: tNow },
    );
    assert.equal(hIdleNearUpdate, null, "recently idle session must not be hijacked by advancing heartbeat updatedMs");

    // 1c. Yesterday's waiting-for-input session -> must NOT be marked delegated_running
    const hOldInput = evaluateSummaryHealth(
      {
        ...baseSummary,
        resource: "ahp-session:/h1-old-input",
        title: "Old Input Session",
        status: SessionStatus.InputNeeded,
        statusKey: "input",
        statusLabel: "needs input",
        active: false,
        createdAt: "2026-11-27T08:00:00Z",
        modifiedAt: "2026-11-27T08:05:00Z",
      },
      { nowMs: tNow },
    );
    assert.equal(hOldInput, null, "input session must never be weakly marked delegated_running");

    // 1d. Error session -> stays interrupted, never weakly attaches liveRunId
    const hError = evaluateSummaryHealth(
      {
        ...baseSummary,
        resource: "ahp-session:/h1-error",
        title: "Errored Session",
        status: SessionStatus.Error,
        statusKey: "error",
        statusLabel: "error",
        active: false,
        createdAt: "2026-11-28T10:00:00Z",
        modifiedAt: "2026-11-28T10:20:00Z",
      },
      { nowMs: tNow },
    );
    assert.equal(hError?.state, "interrupted");
    assert.equal(hError?.agyRun, null, "error session must not weakly attach live run");

    // 1e. Idle detail view also must NOT mark delegated_running or attach liveRunId weakly
    const hIdleDetail = evaluateDetailHealth(
      {
        resource: "ahp-session:/h1-idle-detail",
        chatUri: "ahp-chat:/h1-idle-detail-c1",
        defaultChat: "ahp-chat:/h1-idle-detail-c1",
        title: "Idle Detail",
        provider: "copilotcli",
        status: SessionStatus.Idle,
        statusKey: "idle",
        statusLabel: "idle",
        folder: "C:\\work\\shared-ws",
        folderName: "shared-ws",
        workspaceless: false,
        model: "claude-opus-4.6",
        createdAt: "2026-11-28T09:30:00Z",
        modifiedAt: "2026-11-28T10:05:00Z",
        chats: [],
        inputNeeded: [],
        pendingMessages: [],
        turns: [
          {
            id: "t-idle-1",
            turnNumber: 1,
            startedAt: "2026-11-28T10:00:00Z",
            userText: "hi",
            model: "claude-opus-4.6",
            toolCalls: [],
            assistantParts: ["hello"],
            finalAssistantText: "hello",
            inputRequests: [],
            errors: [],
            state: "complete",
          },
        ],
        totalTurns: 1,
        turnOffset: 0,
        source: "ahp",
        activity: null,
      },
      { nowMs: tNow },
    );
    assert.equal(hIdleDetail.state, "healthy");
    assert.equal(hIdleDetail.agyRun, null);

    // 1f. Once Session A exact-claims liveRunId, Session B (running in same folder) must NOT weakly steal liveRunId
    const ownerDetail: SessionDetail = {
      resource: "ahp-session:/h1-owner",
      chatUri: "ahp-chat:/h1-owner-c1",
      defaultChat: "ahp-chat:/h1-owner-c1",
      title: "Owner Running Session",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\shared-ws",
      folderName: "shared-ws",
      workspaceless: false,
      model: "gpt-4.1",
      createdAt: "2026-11-28T10:00:00Z",
      modifiedAt: "2026-11-28T10:15:00Z",
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:owner",
          kind: "shell",
          label: "Owner agy run",
          command: `python agy-runner.py run --run-id ${liveRunId}`,
          startedAt: new Date(tStart).toISOString(),
        },
      ],
      turns: [
        {
          id: "t-owner-1",
          turnNumber: 1,
          startedAt: "2026-11-28T10:15:00Z",
          userText: "@Gemini work",
          model: "gpt-4.1",
          toolCalls: [],
          agyRunIds: [liveRunId],
          assistantParts: ["started"],
          finalAssistantText: "started",
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    };
    const hOwner = evaluateDetailHealth(ownerDetail, { nowMs: tNow });
    assert.equal(hOwner.state, "delegated_running");
    assert.equal(hOwner.agyRun?.matchConfidence, "exact");
    assert.equal(hOwner.agyRun?.runId, liveRunId);

    const hBystanderSum = evaluateSummaryHealth(
      {
        ...baseSummary,
        resource: "ahp-session:/h1-bystander",
        title: "Bystander Running Session",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        createdAt: "2026-11-28T12:50:00Z",
        modifiedAt: "2026-11-28T12:55:30Z",
      },
      { nowMs: tNow },
    );
    assert.equal(
      hBystanderSum?.agyRun?.runId ?? null,
      null,
      "runId already exact-claimed by another session must not weakly attach to bystander running session",
    );

    // 1g. End-to-end handleSessionsWatch list reconciliation with cold cache:
    //     Owner + Bystander (both running in C:\work\shared-ws) + Idle session ->
    //     after probing, Owner gets exact delegated_running while Bystander & Idle do NOT weakly steal liveRunId!
    clearHealthMonitorState();
    const epDir = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-h1-list-ep-"));
    const pipeName =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vsc-h1-list-${crypto.randomUUID()}`
        : path.join(epDir, "h1-list.sock");
    const h1Token = "h1-list-tok";
    const ownerUri = "ahp-session:/h1-list-owner";
    const ownerChat = "ahp-chat:/h1-list-owner-c1";
    const bystanderUri = "ahp-session:/h1-list-bystander";
    const bystanderChat = "ahp-chat:/h1-list-bystander-c1";
    const idleUri = "ahp-session:/h1-list-idle";
    const idleChat = "ahp-chat:/h1-list-idle-c1";
    fs.writeFileSync(
      path.join(epDir, "editor.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "h1-list-inst",
        protocolVersion: "1.2.0",
        connectionToken: h1Token,
        endpoint: { type: "socket", path: pipeName },
      }),
    );
    const server = createMockAhpServer(h1Token, (api) => {
      api.onText = (text) => {
        const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: bystanderUri,
                    defaultChat: bystanderChat,
                    title: "Bystander First In List",
                    provider: "copilotcli",
                    status: SessionStatus.InProgress,
                    workingDirectories: ["file:///c%3A/work/shared-ws"],
                    chats: [{ resource: bystanderChat, title: "Bystander", status: SessionStatus.InProgress }],
                    modifiedAt: new Date(tNow - 30_000).toISOString(),
                    createdAt: new Date(tNow - 60_000).toISOString(),
                  },
                  {
                    resource: ownerUri,
                    defaultChat: ownerChat,
                    title: "Owner Second In List",
                    provider: "copilotcli",
                    status: SessionStatus.InProgress,
                    workingDirectories: ["file:///c%3A/work/shared-ws"],
                    chats: [{ resource: ownerChat, title: "Owner", status: SessionStatus.InProgress }],
                    modifiedAt: new Date(tStart).toISOString(),
                    createdAt: new Date(tStart - 60_000).toISOString(),
                  },
                  {
                    resource: idleUri,
                    defaultChat: idleChat,
                    title: "Idle Same Folder",
                    provider: "copilotcli",
                    status: SessionStatus.Idle,
                    workingDirectories: ["file:///c%3A/work/shared-ws"],
                    chats: [{ resource: idleChat, title: "Idle", status: SessionStatus.Idle }],
                    modifiedAt: "2026-11-28T10:05:00Z",
                    createdAt: "2026-11-28T09:30:00Z",
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "subscribe") {
          const ch = String(msg.params?.channel || "");
          if (ch === ownerChat) {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: ch,
                    fromSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      modifiedAt: new Date(tStart).toISOString(),
                      backgroundWork: [
                        {
                          kind: "shell",
                          id: "shell:owner-live",
                          label: "Owner agy run",
                          command: `python agy-runner.py run --run-id ${liveRunId}`,
                          startedAt: new Date(tStart).toISOString(),
                        },
                      ],
                      turns: [],
                      activeTurn: {
                        id: "t-owner-live",
                        startedAt: new Date(tStart).toISOString(),
                        message: { text: "@Gemini work" },
                        responseParts: [{ kind: "markdown", content: "已启动。" }],
                      },
                    },
                  },
                },
              }),
            );
          } else {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: ch,
                    fromSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      modifiedAt: new Date(tNow - 30_000).toISOString(),
                      backgroundWork: [],
                      turns: [],
                      activeTurn: {
                        id: "t-bystander-1",
                        startedAt: new Date(tNow - 30_000).toISOString(),
                        message: { text: "Normal coding" },
                        responseParts: [],
                      },
                    },
                  },
                },
              }),
            );
          }
        }
      };
    });
    await new Promise<void>((resolve) => server.listen(pipeName, resolve));
    try {
      const watchEvents: SessionsWatchEvent[] = [];
      const ac = new AbortController();
      const wp = handleSessionsWatch(
        { nonce: 0 },
        {
          paseo: {} as never,
          push: async (ev) => {
            watchEvents.push(ev);
            if (ev.type === "snapshot") ac.abort();
          },
          signal: ac.signal,
        },
        { endpointOptions: { entriesDir: epDir }, now: () => tNow },
      );
      await wp;
      const snap = watchEvents.find((e) => e.type === "snapshot");
      assert.ok(snap && snap.type === "snapshot");
      const ownerRow = snap.sessions.find((s) => s.resource === ownerUri);
      const bystanderRow = snap.sessions.find((s) => s.resource === bystanderUri);
      const idleRow = snap.sessions.find((s) => s.resource === idleUri);
      assert.equal(ownerRow?.health?.state, "delegated_running");
      assert.equal(ownerRow?.health?.agyRun?.matchConfidence, "exact");
      assert.equal(ownerRow?.health?.agyRun?.runId, liveRunId);
      assert.equal(
        bystanderRow?.health?.agyRun?.runId ?? null,
        null,
        "bystander listed BEFORE owner must have weak liveRunId stripped after reconciliation",
      );
      assert.equal(idleRow?.health ?? null, null, "idle same-folder session must stay unattached");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(epDir, { recursive: true, force: true });
    }
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});


test("Acceptance High 2 regression: agy_finished_chat_stalled triggers uniformly for complete turns and tool_input/turn_text exact runs while respecting grace window", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-high2-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  const pushed: PhonePushRequest[] = [];
  const restoreTransport = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "pushed", delivery: "delivered" };
  });

  try {
    const tNow = Date.parse("2026-11-28T12:56:05.000Z");
    const tFinOld = tNow - 25 * 60_000;
    const finOldId = "agy-h2-finished-25m";
    const finOldDir = path.join(runsDir, finOldId);
    fs.mkdirSync(finOldDir, { recursive: true });
    fs.writeFileSync(
      path.join(finOldDir, "run_meta.json"),
      JSON.stringify({
        run_id: finOldId,
        pid: 9999992,
        started_at: new Date(tFinOld - 10 * 60_000).toISOString(),
        finished_at: new Date(tFinOld).toISOString(),
        status: "ok",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(finOldDir, "summary.json"),
      JSON.stringify({ status: "ok", duration_s: 600, warnings: [] }),
    );

    const tFinRecent = tNow - 60_000;
    const finRecentId = "agy-h2-finished-1m";
    const finRecentDir = path.join(runsDir, finRecentId);
    fs.mkdirSync(finRecentDir, { recursive: true });
    fs.writeFileSync(
      path.join(finRecentDir, "run_meta.json"),
      JSON.stringify({
        run_id: finRecentId,
        pid: 9999993,
        started_at: new Date(tFinRecent - 5 * 60_000).toISOString(),
        finished_at: new Date(tFinRecent).toISOString(),
        status: "ok",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(finRecentDir, "summary.json"),
      JSON.stringify({ status: "ok", duration_s: 300, warnings: [] }),
    );

    const makeDetail = (overrides: Partial<SessionDetail>): SessionDetail => ({
      resource: "ahp-session:/h2-base",
      chatUri: "ahp-chat:/h2-base-c1",
      defaultChat: "ahp-chat:/h2-base-c1",
      title: "High 2 Chat",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\repo",
      folderName: "repo",
      workspaceless: false,
      model: "gpt-4.1",
      createdAt: "2026-11-28T10:00:00Z",
      modifiedAt: "2026-11-28T10:06:44Z",
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [],
      turns: [
        {
          id: "t-h2-1",
          turnNumber: 1,
          startedAt: "2026-11-28T10:06:44Z",
          userText: "@Gemini check",
          model: "gpt-4.1",
          toolCalls: [],
          agyRunIds: [finOldId],
          assistantParts: ["已启动后台任务。"],
          finalAssistantText: "已启动后台任务。",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
      ...overrides,
    });

    // 1. lastTurn.state="complete" + backgroundWork attached + finished 25m ago -> agy_finished_chat_stalled + push
    const d1 = makeDetail({
      resource: "ahp-session:/h2-complete-bg",
      backgroundWork: [
        {
          id: "shell:h2-1",
          kind: "shell",
          label: "Run Gemini",
          command: `python agy-runner.py run --run-id ${finOldId}`,
          startedAt: new Date(tFinOld - 10 * 60_000).toISOString(),
        },
      ],
    });
    const h1 = evaluateDetailHealth(d1, { nowMs: tNow });
    assert.equal(h1.state, "stalled");
    assert.equal(h1.reasonCode, "agy_finished_chat_stalled");
    const p1 = await notifyHealthTransitionWithDiagnostic(d1, h1, { source: "watchdog", nowMs: tNow });
    assert.equal(p1.pushed, true);
    assert.equal(pushed.length, 1);
    assert.match(pushed[0].state, /委派任务已完成但对话未继续/);

    // 2. lastTurn.state="complete" + NO backgroundWork + statusKey="running" + runId from tool_input -> agy_finished_chat_stalled
    clearHealthMonitorState();
    const d2 = makeDetail({
      resource: "ahp-session:/h2-complete-nobg",
      backgroundWork: [],
    });
    const h2 = evaluateDetailHealth(d2, { nowMs: tNow });
    assert.equal(h2.state, "stalled");
    assert.equal(h2.reasonCode, "agy_finished_chat_stalled");

    // 3. lastTurn.state="running" + backgroundWork WITHOUT --run-id (runId from tool_input/turn_text) -> agy_finished_chat_stalled
    clearHealthMonitorState();
    const d3 = makeDetail({
      resource: "ahp-session:/h2-running-toolinput",
      backgroundWork: [
        {
          id: "shell:h2-no-flag",
          kind: "shell",
          label: "Run Gemini without --run-id",
          command: "python agy-runner.py run --brief-file task.md",
          startedAt: new Date(tFinOld - 10 * 60_000).toISOString(),
        },
      ],
      turns: [
        {
          ...makeDetail({}).turns[0],
          state: "running",
          agyRunIds: [],
          assistantParts: [`已启动运行 ID: ${finOldId}`],
          finalAssistantText: `已启动运行 ID: ${finOldId}`,
        },
      ],
    });
    const h3 = evaluateDetailHealth(d3, { nowMs: tNow });
    assert.equal(h3.state, "stalled");
    assert.equal(h3.reasonCode, "agy_finished_chat_stalled");

    // 4. Finished only 1m ago (< stallMs) -> neutral background_waiting, NOT stalled yet
    const d4 = makeDetail({
      resource: "ahp-session:/h2-grace-1m",
      backgroundWork: [
        {
          id: "shell:h2-grace",
          kind: "shell",
          label: "Recent Gemini",
          command: `python agy-runner.py run --run-id ${finRecentId}`,
          startedAt: new Date(tFinRecent - 5 * 60_000).toISOString(),
        },
      ],
      turns: [{ ...makeDetail({}).turns[0], agyRunIds: [finRecentId] }],
    });
    const h4 = evaluateDetailHealth(d4, { nowMs: tNow });
    assert.equal(h4.state, "background_waiting");

    // 5. Multi-run in same turn: earlier tool_input run finished 25m ago, then a newer backgroundWork shell
    //    launched a new live agy run (without --run-id) in the same folder -> matches the NEW live run, not the old finished one!
    const liveFollowupId = "20260115-124000-dd44ee";
    const liveFollowupDir = path.join(runsDir, liveFollowupId);
    fs.mkdirSync(liveFollowupDir, { recursive: true });
    const tNewBg = tFinOld + 60_000;
    fs.writeFileSync(
      path.join(liveFollowupDir, "run_meta.json"),
      JSON.stringify({
        run_id: liveFollowupId,
        pid: process.pid,
        cwd: "C:\\work\\repo",
        origin_cwd: "C:\\work\\repo",
        started_at: new Date(tNewBg).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(liveFollowupDir, "progress.jsonl"),
      JSON.stringify({
        seq: 5,
        ts: new Date(tNow - 10_000).toISOString(),
        elapsed_s: 1400,
        kind: "heartbeat",
        line: "[agy 23:20] heartbeat elapsed=1400s steps=20 tools=10 active=run_command last_event=10s ago",
        steps: 20,
        tool_steps: 10,
        active: "run_command",
        since_last_event_s: 10,
      }) + "\n",
    );
    const d5 = makeDetail({
      resource: "ahp-session:/h2-multi-run-same-turn",
      backgroundWork: [
        {
          id: "shell:newer-agy",
          kind: "shell",
          label: "Second Gemini run without --run-id",
          command: "python agy-runner.py run --cwd C:\\work\\repo --brief-file next.md",
          startedAt: new Date(tNewBg).toISOString(),
        },
      ],
      turns: [{ ...makeDetail({}).turns[0], state: "running", agyRunIds: [finOldId] }],
    });
    clearHealthMonitorState();
    const h5 = evaluateDetailHealth(d5, { nowMs: tNow });
    assert.equal(h5.state, "delegated_running");
    assert.equal(h5.agyRun?.runId, liveFollowupId);
  } finally {
    restoreTransport();
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});

test("Acceptance Medium 1 + Low 1 regression: all agy-runner.py failure statuses/progress kinds, warning non-refresh, thinking/responding idle stall, maxEntries=1 cap, and >2MiB JSON rejection", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-med1-low1-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  try {
    const tNow = Date.parse("2026-11-28T13:00:00.000Z");

    // 1. All 7 newly audited agy-runner.py failure statuses + arbitrary unknown non-ok terminal status -> healthState="failed" with summary.detail (even with warnings!)
    const failStatuses = [
      "stream_error",
      "network_error",
      "auth_required",
      "blocked",
      "no_output",
      "xhigh_rejected",
      "unsupported_slash_command",
      "quota_exceeded_future",
    ];
    for (const st of failStatuses) {
      const fid = `agy-fail-${st.replace(/_/g, "-")}`;
      const fdir = path.join(runsDir, fid);
      fs.mkdirSync(fdir, { recursive: true });
      fs.writeFileSync(
        path.join(fdir, "summary.json"),
        JSON.stringify({
          status: st,
          detail: `Detailed reason for ${st}`,
          duration_s: 12,
          warnings: st === "network_error" ? [{ code: "PROXY_FALLBACK", reason: "proxy 407" }] : [],
        }),
      );
      const prog = await handleGetAgyRunProgress({ runId: fid }, { nowMs: tNow, runsDir });
      assert.equal(prog.found, true);
      assert.equal(prog.run?.healthState, "failed", `${st} must map to healthState="failed"`);
      assert.equal(prog.run?.errorMessage, `Detailed reason for ${st}`, `${st} must preserve summary.detail`);
    }

    // 2. Real agy-runner.py kind="warning" (IDLE_CHECK_UNVERIFIED & other warnings) never refreshes lastActivitySecondsAgo,
    //    and all real progress kinds (step_error, subagent_*, workflow_*, swarm_*, tool_done, command_result, timeout, warning) are preserved
    const warnRunId = "agy-real-kinds-warn-01";
    const warnDir = path.join(runsDir, warnRunId);
    fs.mkdirSync(warnDir, { recursive: true });
    fs.writeFileSync(
      path.join(warnDir, "run_meta.json"),
      JSON.stringify({
        run_id: warnRunId,
        pid: process.pid,
        started_at: new Date(tNow - 40 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(warnDir, "progress.jsonl"),
      [
        JSON.stringify({ seq: 1, ts: new Date(tNow - 40 * 60_000).toISOString(), elapsed_s: 0, kind: "start", line: "[agy 00:00] start" }),
        JSON.stringify({ seq: 2, ts: new Date(tNow - 39 * 60_000).toISOString(), elapsed_s: 60, kind: "step_error", line: "[agy 01:00] step error: transient tool failure" }),
        JSON.stringify({ seq: 3, ts: new Date(tNow - 38 * 60_000).toISOString(), elapsed_s: 120, kind: "subagent_start", line: "[agy 02:00] subagent start: research" }),
        JSON.stringify({ seq: 4, ts: new Date(tNow - 37 * 60_000).toISOString(), elapsed_s: 180, kind: "subagent_finish", line: "[agy 03:00] subagent done: research" }),
        JSON.stringify({ seq: 5, ts: new Date(tNow - 36 * 60_000).toISOString(), elapsed_s: 240, kind: "workflow_start", line: "[agy 04:00] workflow start: audit" }),
        JSON.stringify({ seq: 6, ts: new Date(tNow - 36 * 60_000).toISOString(), elapsed_s: 250, kind: "swarm_start", line: "[agy 04:10] swarm added worker-1" }),
        JSON.stringify({ seq: 7, ts: new Date(tNow - 36 * 60_000).toISOString(), elapsed_s: 260, kind: "tool_done", line: "[agy 04:20] tool search_web done (12.0s)" }),
        JSON.stringify({ seq: 8, ts: new Date(tNow - 35.5 * 60_000).toISOString(), elapsed_s: 270, kind: "command_result", line: "[agy 04:30] slash /usage completed" }),
        JSON.stringify({
          seq: 40,
          ts: new Date(tNow - 30_000).toISOString(),
          elapsed_s: 2370,
          kind: "heartbeat",
          line: "[agy 39:30] heartbeat elapsed=2370s steps=8 tools=3 active=thinking/responding (2100s) last_event=2100s ago",
          steps: 8,
          tool_steps: 3,
          active: "thinking/responding",
          active_for_s: 2100,
          since_last_event_s: 2100,
        }),
        JSON.stringify({
          seq: 41,
          ts: new Date(tNow - 10_000).toISOString(),
          elapsed_s: 2390,
          kind: "warning",
          line: "[agy 39:50] warning IDLE_CHECK_UNVERIFIED: idle threshold reached (2100.0s >= 1800.0s)",
          code: "IDLE_CHECK_UNVERIFIED",
          idle_s: 2100,
        }),
      ].join("\n") + "\n",
    );
    const warnProg = await handleGetAgyRunProgress({ runId: warnRunId, maxEntries: 12 }, { nowMs: tNow, runsDir });
    assert.equal(warnProg.found, true);
    assert.equal(warnProg.run?.healthState, "stalled", "IDLE_CHECK_UNVERIFIED warning must trigger stalled");
    assert.ok(
      (warnProg.run?.lastActivitySecondsAgo ?? 0) >= 2000,
      `warning record must NOT refresh lastActivitySecondsAgo (got ${warnProg.run?.lastActivitySecondsAgo})`,
    );
    const kinds = new Set(warnProg.run?.entries.map((e) => e.kind));
    for (const expectedKind of ["step_error", "subagent_start", "subagent_finish", "workflow_start", "swarm_start", "tool_done", "command_result", "warning"]) {
      assert.ok(kinds.has(expectedKind), `entries must include real agy-runner.py kind="${expectedKind}"`);
    }

    // 3. thinking/responding without active_tools exceeding idle threshold (no IDLE_CHECK_UNVERIFIED warning) -> stalled!
    const thinkIdleId = "agy-thinking-idle-stalled";
    const thinkIdleDir = path.join(runsDir, thinkIdleId);
    fs.mkdirSync(thinkIdleDir, { recursive: true });
    fs.writeFileSync(
      path.join(thinkIdleDir, "run_meta.json"),
      JSON.stringify({
        run_id: thinkIdleId,
        pid: process.pid,
        started_at: new Date(tNow - 40 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(thinkIdleDir, "progress.jsonl"),
      [
        JSON.stringify({ seq: 1, ts: new Date(tNow - 40 * 60_000).toISOString(), elapsed_s: 0, kind: "start", line: "[agy 00:00] start" }),
        JSON.stringify({ seq: 2, ts: new Date(tNow - 38 * 60_000).toISOString(), elapsed_s: 120, kind: "says", line: "[agy 02:00] says: thinking" }),
        JSON.stringify({
          seq: 35,
          ts: new Date(tNow - 20_000).toISOString(),
          elapsed_s: 2380,
          kind: "heartbeat",
          line: "[agy 39:40] heartbeat elapsed=2380s steps=2 tools=0 active=thinking/responding (1900s) last_event=1900s ago",
          steps: 2,
          tool_steps: 0,
          active: "thinking/responding",
          active_for_s: 1900,
          since_last_event_s: 1900,
        }),
      ].join("\n") + "\n",
    );
    const thinkProg = await handleGetAgyRunProgress({ runId: thinkIdleId, maxEntries: 1 }, { nowMs: tNow, runsDir });
    assert.equal(thinkProg.run?.healthState, "stalled", "thinking/responding idle >= 30m without active_tools must be stalled");
    assert.equal(thinkProg.run?.entries.length, 1, "maxEntries=1 with trailing heartbeat must return strictly 1 entry");

    // 4. Low 1: Oversized (> 2 MiB) run_meta.json / summary.json must be rejected safely
    const hugeId = "agy-oversized-json-01";
    const hugeDir = path.join(runsDir, hugeId);
    fs.mkdirSync(hugeDir, { recursive: true });
    const hugePayload = JSON.stringify({ status: "ok", detail: "X".repeat(2 * 1024 * 1024 + 4096) });
    fs.writeFileSync(path.join(hugeDir, "summary.json"), hugePayload);
    fs.writeFileSync(path.join(hugeDir, "run_meta.json"), hugePayload);
    assert.equal(
      readAgyRunStatusById(hugeId, { nowMs: tNow, runsDir }),
      null,
      "readJsonFileSafe must reject >2 MiB run_meta.json/summary.json",
    );
    const hugeRes = await handleGetAgyRunProgress({ runId: hugeId }, { nowMs: tNow, runsDir });
    assert.equal(hugeRes.found, false);
    assert.equal(hugeRes.run, null);
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});


test("Acceptance Medium 2a + Medium 3 regression: workspaceless --scratch UUID origin_cwd exact match & historical dead/stalled exact runs do not pollute new turns", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-med2-med3-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  const pushed: PhonePushRequest[] = [];
  const restoreTransport = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "pushed", delivery: "delivered" };
  });

  try {
    const tNow = Date.parse("2026-11-28T13:30:00.000Z");

    // 1. Medium 2a: Workspaceless --scratch session matches origin_cwd = ...\.copilot\chats\<sessionUuid>
    const scratchUuid = "00000000-0000-4000-8000-0000000000aa";
    const scratchRunId = "20260115-103000-aa11bb";
    const scratchDir = path.join(runsDir, scratchRunId);
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(
      path.join(scratchDir, "run_meta.json"),
      JSON.stringify({
        run_id: scratchRunId,
        pid: process.pid,
        cwd: path.join(scratchDir, "workspace"),
        origin_cwd: `D:\\MockHome\\.copilot\\chats\\${scratchUuid}`,
        started_at: new Date(tNow - 10 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(scratchDir, "progress.jsonl"),
      JSON.stringify({
        seq: 10,
        ts: new Date(tNow - 15_000).toISOString(),
        elapsed_s: 585,
        kind: "heartbeat",
        line: "[agy 09:45] heartbeat elapsed=585s steps=14 tools=6 active=search_web last_event=15s ago",
        steps: 14,
        tool_steps: 6,
        active: "search_web",
        since_last_event_s: 15,
      }) + "\n",
    );

    const hScratchSum = evaluateSummaryHealth(
      {
        resource: `ahp-session:/${scratchUuid}`,
        defaultChat: "ahp-chat:/scratch-c1",
        title: "Workspaceless Scratch Chat",
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "(workspaceless)",
        folderName: null,
        workspaceless: true,
        workingDirectories: [],
        chatCount: 1,
        chats: [],
        model: "gpt-4.1",
        external: false,
        createdAt: new Date(tNow - 20 * 60_000).toISOString(),
        modifiedAt: new Date(tNow - 10 * 60_000).toISOString(),
      },
      { nowMs: tNow },
    );
    assert.equal(hScratchSum?.state, "delegated_running");
    assert.equal(hScratchSum?.agyRun?.runId, scratchRunId);
    assert.equal(hScratchSum?.agyRun?.matchConfidence, "exact");
    assert.equal(hScratchSum?.agyRun?.matchReason, "session_origin_cwd");

    // Different workspaceless session must NOT match scratchUuid's run
    const hOtherScratch = evaluateSummaryHealth(
      {
        resource: "ahp-session:/11111111-2222-3333-4444-555555555555",
        defaultChat: null,
        title: "Other Workspaceless Chat",
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "(workspaceless)",
        folderName: null,
        workspaceless: true,
        workingDirectories: [],
        chatCount: 1,
        chats: [],
        model: "gpt-4.1",
        external: false,
        createdAt: new Date(tNow - 15 * 60_000).toISOString(),
        modifiedAt: new Date(tNow - 60_000).toISOString(),
      },
      { nowMs: tNow },
    );
    assert.equal(hOtherScratch?.agyRun ?? null, null, "unrelated workspaceless session must not adopt another UUID's scratch run");

    // 2. Medium 3: Historical dead exact run in turns[-3] must NOT alert or push on a brand-new Turn #6
    const tYesterday = tNow - 24 * 3600_000;
    const oldDeadId = "agy-med3-old-dead";
    const oldDeadDir = path.join(runsDir, oldDeadId);
    fs.mkdirSync(oldDeadDir, { recursive: true });
    fs.writeFileSync(
      path.join(oldDeadDir, "run_meta.json"),
      JSON.stringify({
        run_id: oldDeadId,
        pid: 9999994,
        started_at: new Date(tYesterday).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(oldDeadDir, "progress.jsonl"),
      JSON.stringify({ seq: 1, ts: new Date(tYesterday + 60_000).toISOString(), elapsed_s: 60, kind: "start", line: "[agy 01:00] start" }) + "\n",
    );
    fs.utimesSync(path.join(oldDeadDir, "progress.jsonl"), new Date(tYesterday + 60_000), new Date(tYesterday + 60_000));
    fs.utimesSync(oldDeadDir, new Date(tYesterday + 60_000), new Date(tYesterday + 60_000));

    const newTurnAfterOldDead: SessionDetail = {
      resource: "ahp-session:/med3-new-turn",
      chatUri: "ahp-chat:/med3-new-turn-c1",
      defaultChat: "ahp-chat:/med3-new-turn-c1",
      title: "New Turn After Old Dead",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\med3",
      folderName: "med3",
      workspaceless: false,
      model: "gpt-4.1",
      createdAt: new Date(tYesterday).toISOString(),
      modifiedAt: new Date(tNow - 2_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [],
      turns: [
        {
          id: "t-4-yesterday",
          turnNumber: 4,
          startedAt: new Date(tYesterday).toISOString(),
          userText: "@Gemini old",
          model: "gpt-4.1",
          toolCalls: [],
          agyRunIds: [oldDeadId],
          assistantParts: ["Started yesterday"],
          finalAssistantText: "Started yesterday",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
        {
          id: "t-5-thanks",
          turnNumber: 5,
          startedAt: new Date(tNow - 600_000).toISOString(),
          userText: "Thanks",
          model: "gpt-4.1",
          toolCalls: [],
          assistantParts: ["Done"],
          finalAssistantText: "Done",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
        {
          id: "t-6-brand-new",
          turnNumber: 6,
          startedAt: new Date(tNow - 2_000).toISOString(),
          userText: "Check git status",
          model: "gpt-4.1",
          toolCalls: [],
          assistantParts: [],
          finalAssistantText: "",
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
      totalTurns: 6,
      turnOffset: 3,
      source: "ahp",
      activity: null,
    };
    const hNewTurn = evaluateDetailHealth(newTurnAfterOldDead, {
      nowMs: tNow,
      agyCheckPid: () => false,
    });
    assert.equal(hNewTurn.state, "healthy", "historical dead exact run in turns[-3] must not falsely flag brand-new Turn #6");
    assert.notEqual(hNewTurn.reasonCode, "agy_process_dead");
    const pNew = await notifyHealthTransitionWithDiagnostic(newTurnAfterOldDead, hNewTurn, { source: "watchdog", nowMs: tNow });
    assert.equal(pNew.pushed, false);
    assert.equal(pushed.length, 0);

    // Also verify historical stalled run (still alive PID with heartbeat today, last real event yesterday) does NOT pollute Turn #6
    const oldStalledId = "agy-med3-old-stalled";
    const oldStalledDir = path.join(runsDir, oldStalledId);
    fs.mkdirSync(oldStalledDir, { recursive: true });
    fs.writeFileSync(
      path.join(oldStalledDir, "run_meta.json"),
      JSON.stringify({
        run_id: oldStalledId,
        pid: process.pid,
        started_at: new Date(tYesterday).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(oldStalledDir, "progress.jsonl"),
      JSON.stringify({
        seq: 99,
        ts: new Date(tNow - 20_000).toISOString(),
        elapsed_s: 86380,
        kind: "heartbeat",
        line: "[agy 1439:40] heartbeat elapsed=86380s steps=2 tools=0 active=thinking/responding last_event=86000s ago",
        steps: 2,
        tool_steps: 0,
        active: "thinking/responding",
        since_last_event_s: 86000,
      }) + "\n",
    );
    const newTurnAfterOldStalled: SessionDetail = {
      ...newTurnAfterOldDead,
      resource: "ahp-session:/med3-new-turn-stalled",
      turns: [
        { ...newTurnAfterOldDead.turns[0], agyRunIds: [oldStalledId] },
        newTurnAfterOldDead.turns[1],
        newTurnAfterOldDead.turns[2],
      ],
    };
    const hNewAfterStalled = evaluateDetailHealth(newTurnAfterOldStalled, { nowMs: tNow });
    assert.equal(hNewAfterStalled.state, "healthy", "historical stalled exact run must not falsely flag brand-new Turn #6");
    assert.notEqual(hNewAfterStalled.reasonCode, "agy_stalled");
  } finally {
    restoreTransport();
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});

test("Round-2 Acceptance High 1 regression: backgroundWork referencing earlier finished run_id (in here-string or command) while launching new no-run-id agy-runner.py matches new live run and never false-stalls", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-r2-high1-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  const pushed: PhonePushRequest[] = [];
  const restoreTransport = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "pushed", delivery: "delivered" };
  });

  try {
    // Synthetic multi-step chat b2000002 ("音频流缓冲超时排查"):
    // Round 1 run 20260115-110000-cc22dd finished at 14:32:58Z;
    // At 14:54:31Z a new async PowerShell shell writes a brief mentioning 20260115-110000-cc22dd
    // and launches `python agy-runner.py run --brief-file ...` without --run-id, creating 20260115-114500-ee33ff.
    const tOldStart = Date.parse("2026-11-28T14:08:35.000Z");
    const tOldFinish = Date.parse("2026-11-28T14:32:58.000Z");
    const tNewShellStart = Date.parse("2026-11-28T14:54:31.000Z");
    const tNewRunStart = Date.parse("2026-11-28T14:54:32.000Z");
    const tNow = Date.parse("2026-11-28T15:02:00.000Z");

    const oldRunId = "20260115-110000-cc22dd";
    const oldDir = path.join(runsDir, oldRunId);
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(
      path.join(oldDir, "run_meta.json"),
      JSON.stringify({
        run_id: oldRunId,
        pid: 9999911,
        cwd: "C:\\work\\audio-client",
        origin_cwd: "C:\\work\\audio-client",
        started_at: new Date(tOldStart).toISOString(),
        finished_at: new Date(tOldFinish).toISOString(),
        status: "ok",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(oldDir, "summary.json"),
      JSON.stringify({
        status: "ok",
        cwd: "C:\\work\\audio-client",
        origin_cwd: "C:\\work\\audio-client",
        started_at: new Date(tOldStart).toISOString(),
        finished_at: new Date(tOldFinish).toISOString(),
        duration_s: 1463,
        warnings: [],
      }),
    );

    const newRunId = "20260115-114500-ee33ff";
    const newDir = path.join(runsDir, newRunId);
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(
      path.join(newDir, "run_meta.json"),
      JSON.stringify({
        run_id: newRunId,
        pid: process.pid,
        cwd: "C:\\work\\audio-client",
        origin_cwd: "C:\\work\\audio-client",
        started_at: new Date(tNewRunStart).toISOString(),
        finished_at: null,
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(newDir, "progress.jsonl"),
      JSON.stringify({
        seq: 27,
        ts: new Date(tNow - 7_000).toISOString(),
        elapsed_s: 441,
        kind: "heartbeat",
        line: "[agy 07:21] heartbeat elapsed=441s steps=27 tools=14 active=run_command last_event=7s ago",
        steps: 27,
        tool_steps: 14,
        active: "run_command",
        since_last_event_s: 7,
      }) + "\n",
    );

    // Case 1a: Old run ID inside PowerShell here-string brief in backgroundWork.command
    const hereStringCommand = [
      "$brief = @'",
      `上一轮实施 run：${oldRunId}，请读取 %LOCALAPPDATA%\\agy-run\\runs\\${oldRunId}\\response.md 独立验收`,
      "'@",
      "Set-Content -Encoding UTF8 -Path $f -Value $brief",
      'python "$env:LOCALAPPDATA\\tools\\agy-runner.py" run --brief-file $f --cwd "C:\\work\\audio-client"',
    ].join("\n");

    const baseMultiRound: SessionDetail = {
      resource: "ahp-session:/b2000002-real-shape",
      chatUri: "ahp-chat:/b2000002-c1",
      defaultChat: "ahp-chat:/b2000002-c1",
      title: "音频流缓冲超时排查",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\audio-client",
      folderName: "audio-client",
      workspaceless: false,
      model: "gpt-4.1",
      createdAt: "2026-11-28T13:00:00Z",
      modifiedAt: new Date(tNewShellStart).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:accept-round2",
          kind: "shell",
          label: "Launch independent verification",
          command: hereStringCommand,
          startedAt: new Date(tNewShellStart).toISOString(),
        },
      ],
      turns: [
        {
          id: "t-d3a2-1",
          turnNumber: 4,
          startedAt: new Date(tOldStart - 30_000).toISOString(),
          userText: "@Gemini 修完并验收",
          model: "gpt-4.1",
          toolCalls: [],
          agyRunIds: [oldRunId],
          assistantParts: [`上一轮 ${oldRunId} 已完成，已启动独立验收运行。`],
          finalAssistantText: `上一轮 ${oldRunId} 已完成，已启动独立验收运行。`,
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 4,
      turnOffset: 3,
      source: "ahp",
      activity: null,
    };

    const hHere = evaluateDetailHealth(baseMultiRound, { nowMs: tNow, agyRunsDir: runsDir });
    assert.equal(hHere.state, "delegated_running", "here-string brief mentioning old finished run must NOT false-stall");
    assert.equal(hHere.agyRun?.runId, newRunId, "must link to the newly launched live run, not old finished run");
    assert.equal(hHere.agyRun?.matchConfidence, "exact", "backgroundWork agy-runner.py + origin_cwd + startedAt must be exact");

    // Case 1b: Even when the old finished run ID appears OUTSIDE a here-string (e.g. reading old run path before launching new run),
    //          causal time MUST reject the old run (started & finished before bw.startedAt) and link the new live run!
    clearHealthMonitorState();
    const nonHereCmd = `Get-Content "$env:LOCALAPPDATA\\agy-run\\runs\\${oldRunId}\\response.md" | Out-Null; python agy-runner.py run --brief-file task.md --cwd "C:\\work\\audio-client"`;
    const hNonHere = evaluateDetailHealth(
      {
        ...baseMultiRound,
        resource: "ahp-session:/b2000002-outside-herestring",
        backgroundWork: [{ ...baseMultiRound.backgroundWork![0], command: nonHereCmd }],
      },
      { nowMs: tNow, agyRunsDir: runsDir },
    );
    assert.equal(hNonHere.state, "delegated_running");
    assert.equal(hNonHere.agyRun?.runId, newRunId, "causal-time check must reject run started/finished before bw.startedAt");
    assert.equal(hNonHere.agyRun?.matchConfidence, "exact");

    // Case 1c: Before the new run writes run_meta.json (only old finished run exists on disk),
    //          must fall back to neutral background_waiting, NEVER false agy_finished_chat_stalled!
    clearHealthMonitorState();
    const onlyOldRuns = scanRecentAgyRuns(tNow, 12, { runsDir }).filter((r) => r.runId !== newRunId);
    const hBooting = evaluateDetailHealth(
      {
        ...baseMultiRound,
        resource: "ahp-session:/b2000002-booting",
        backgroundWork: [{ ...baseMultiRound.backgroundWork![0], command: nonHereCmd }],
      },
      { nowMs: tNow, agyRuns: onlyOldRuns, agyRunsDir: runsDir },
    );
    assert.equal(hBooting.state, "background_waiting", "booting newer shell must stay neutral background_waiting, never agy_finished_chat_stalled");
    assert.notEqual(hBooting.reasonCode, "agy_finished_chat_stalled");
    const pushBoot = await notifyHealthTransitionWithDiagnostic(baseMultiRound, hBooting, { source: "watchdog", nowMs: tNow });
    assert.equal(pushBoot.pushed, false);
    assert.equal(pushed.length, 0);
  } finally {
    restoreTransport();
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});

test("Round-2 Acceptance High 2 regression: weak directory match never masks genuine silent_stall or hijacks non-agy backgroundWork (helper.py), and parent repo does not absorb deep subfolder runs", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-r2-high2-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  const pushed: PhonePushRequest[] = [];
  const restoreTransport = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "pushed", delivery: "delivered" };
  });

  try {
    const tNow = Date.parse("2026-11-28T15:30:00.000Z");

    // Unclaimed live run in deep subfolder `C:\work\monorepo\packages\plugins`
    const subRunId = "20260115-121500-ff55aa";
    const subDir = path.join(runsDir, subRunId);
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, "run_meta.json"),
      JSON.stringify({
        run_id: subRunId,
        pid: process.pid,
        cwd: "C:\\work\\monorepo\\packages\\plugins\\chat-bridge",
        origin_cwd: "C:\\work\\monorepo\\packages\\plugins",
        started_at: new Date(tNow - 15 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(subDir, "progress.jsonl"),
      JSON.stringify({
        seq: 10,
        ts: new Date(tNow - 10_000).toISOString(),
        elapsed_s: 890,
        kind: "heartbeat",
        line: "[agy 14:50] heartbeat elapsed=890s steps=20 tools=10 active=run_command last_event=10s ago",
        steps: 20,
        tool_steps: 10,
        active: "run_command",
        since_last_event_s: 10,
      }) + "\n",
    );

    // Unclaimed detached live run in `C:\work\shared-detach` (cold cache)
    const detachRunId = "agy-detach-owner-01";
    const detachDir = path.join(runsDir, detachRunId);
    fs.mkdirSync(detachDir, { recursive: true });
    fs.writeFileSync(
      path.join(detachDir, "run_meta.json"),
      JSON.stringify({
        run_id: detachRunId,
        pid: process.pid,
        cwd: "C:\\work\\shared-detach",
        origin_cwd: "C:\\work\\shared-detach",
        started_at: new Date(tNow - 25 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(detachDir, "progress.jsonl"),
      JSON.stringify({
        seq: 5,
        ts: new Date(tNow - 10_000).toISOString(),
        elapsed_s: 1490,
        kind: "heartbeat",
        line: "[agy 24:50] heartbeat elapsed=1490s steps=10 tools=4 active=run_command last_event=10s ago",
        steps: 10,
        tool_steps: 4,
        active: "run_command",
        since_last_event_s: 10,
      }) + "\n",
    );

    const freshRuns = scanRecentAgyRuns(tNow, 12, { runsDir });

    const makeSilentHungDetail = (resource: string, folder: string): SessionDetail => ({
      resource,
      chatUri: `${resource}-c1`,
      defaultChat: `${resource}-c1`,
      title: "Truly Hung Chat",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder,
      folderName: pathBasenameCrossPlatform(folder),
      workspaceless: false,
      model: "claude-opus-4.6",
      createdAt: new Date(tNow - 60 * 60_000).toISOString(),
      modifiedAt: new Date(tNow - 20 * 60_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [],
      turns: [
        {
          id: "t-hung-1",
          turnNumber: 2,
          startedAt: new Date(tNow - 20 * 60_000).toISOString(),
          userText: "重构这个函数",
          model: "claude-opus-4.6",
          toolCalls: [],
          assistantParts: [],
          finalAssistantText: "",
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
      totalTurns: 2,
      turnOffset: 1,
      source: "ahp",
      activity: null,
    });

    // PROBE A1: Hung chat in parent repo `C:\work\monorepo` while subfolder has unclaimed run -> MUST report silent_stall & agyRun: null!
    const dParentHung = makeSilentHungDetail("ahp-session:/r2-probe-a1", "C:\\work\\monorepo");
    const hA1 = evaluateDetailHealth(dParentHung, { nowMs: tNow, agyRuns: freshRuns, agyRunsDir: runsDir });
    assert.equal(hA1.state, "stalled", "PROBE_A1: hung parent-repo chat must NOT be masked as delegated_running");
    assert.equal(hA1.reasonCode, "silent_stall");
    assert.equal(hA1.agyRun ?? null, null, "parent repo must not weakly absorb deep subfolder run");

    // PROBE A2: Chat waiting on `helper.py` (external query runner) in EXACT SAME folder `plugins` -> MUST stay background_waiting & agyRun: null!
    const dHelperBg: SessionDetail = {
      ...makeSilentHungDetail("ahp-session:/r2-probe-a2", "C:\\work\\monorepo\\packages\\plugins"),
      backgroundWork: [
        {
          id: "shell:helper-1",
          kind: "shell",
          label: "Run external report query",
          command: "py -3.13 helper.py ask --prompt-file q.txt",
          startedAt: new Date(tNow - 8 * 60_000).toISOString(),
        },
      ],
      turns: [
        {
          ...makeSilentHungDetail("x", "y").turns[0],
          state: "complete",
          assistantParts: ["已发起外部报表查询，等待完成通知。"],
          finalAssistantText: "已发起外部报表查询，等待完成通知。",
        },
      ],
    };
    const hA2 = evaluateDetailHealth(dHelperBg, { nowMs: tNow, agyRuns: freshRuns, agyRunsDir: runsDir });
    assert.equal(hA2.state, "background_waiting", "PROBE_A2: helper.py backgroundWork must NOT be hijacked as delegated_running");
    assert.equal(hA2.agyRun ?? null, null, "explicit non-agy backgroundWork must have agyRun: null");

    // PROBE A3: Truly hung chat in EXACT SAME folder `C:\work\shared-detach` as unclaimed detached live run ->
    //           MUST STILL report silent_stall AND push alert (weak match only shows panel hint, never masks stall!)
    const dSameFolderHung = makeSilentHungDetail("ahp-session:/r2-probe-a3", "C:\\work\\shared-detach");
    const hA3 = evaluateDetailHealth(dSameFolderHung, { nowMs: tNow, agyRuns: freshRuns, agyRunsDir: runsDir });
    assert.equal(hA3.state, "stalled", "PROBE_A3: same-folder unclaimed live agy run must NOT suppress silent_stall");
    assert.equal(hA3.reasonCode, "silent_stall");
    const pA3 = await notifyHealthTransitionWithDiagnostic(dSameFolderHung, hA3, { source: "watchdog", nowMs: tNow });
    assert.equal(pA3.pushed, true, "genuine silent_stall in same folder as unclaimed run must still fire stall push");
    assert.equal(pushed.length, 1);

    // PROBE A3 (summary level, cold cache): evaluateSummaryHealth must also NOT falsely claim delegated_running for unrelated 20m-silent summary!
    clearHealthMonitorState();
    const hA3Sum = evaluateSummaryHealth(
      {
        resource: "ahp-session:/r2-probe-a3-sum",
        defaultChat: null,
        title: "Hung Same-Folder Summary",
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "C:\\work\\shared-detach",
        folderName: "shared-detach",
        workspaceless: false,
        workingDirectories: [],
        chatCount: 1,
        chats: [],
        model: "claude-opus-4.6",
        external: false,
        createdAt: new Date(tNow - 60 * 60_000).toISOString(),
        modifiedAt: new Date(tNow - 20 * 60_000).toISOString(),
      },
      { nowMs: tNow, agyRuns: freshRuns },
    );
    assert.equal(hA3Sum?.state, "stalled", "unprobed 20m-silent summary must NOT be whitewashed as delegated_running by a weak match");
    assert.equal(hA3Sum?.reasonCode, "silent_stall");
    assert.equal(hA3Sum?.agyRun?.matchConfidence, "weak");
  } finally {
    restoreTransport();
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});

test("Round-2 Acceptance Medium 1 + Medium 2 + Low 1 regression: stale exact cache invalidates immediately on death/stall/finish, pre-heartbeat 45m hang is stalled, and cross-session text IDs are never stolen", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-r2-med-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  try {
    const tNow = Date.parse("2026-11-28T15:30:00.000Z");

    // 1. Medium 2 (PROBE_B): agy-runner.py hung 45m BEFORE first heartbeat (e.g. snapshot_workspace / --heartbeat-interval 0) -> stalled!
    const preHbId = "agy-pre-heartbeat-hung-45m";
    const preHbDir = path.join(runsDir, preHbId);
    fs.mkdirSync(preHbDir, { recursive: true });
    fs.writeFileSync(
      path.join(preHbDir, "run_meta.json"),
      JSON.stringify({
        run_id: preHbId,
        pid: process.pid,
        cwd: "C:\\work\\hung",
        origin_cwd: "C:\\work\\hung",
        started_at: new Date(tNow - 45 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(preHbDir, "progress.jsonl"),
      JSON.stringify({
        seq: 1,
        ts: new Date(tNow - 45 * 60_000).toISOString(),
        elapsed_s: 0,
        kind: "start",
        line: `[agy 00:00] start run_id=${preHbId}`,
      }) + "\n",
    );
    fs.utimesSync(path.join(preHbDir, "progress.jsonl"), new Date(tNow - 45 * 60_000), new Date(tNow - 45 * 60_000));
    const preHbStatus = readAgyRunStatusById(preHbId, { nowMs: tNow, runsDir });
    assert.equal(preHbStatus?.alive, true);
    assert.equal(preHbStatus?.healthState, "stalled", "PROBE_B: 45m pre-heartbeat hang must be classified as stalled");
    assert.equal(preHbStatus?.status, "stalled");
    assert.ok(preHbStatus?.stallReason, "pre-heartbeat stall must provide clear stallReason");

    // Fresh 3-minute startup without heartbeat yet must remain healthy running
    const freshStartId = "agy-pre-heartbeat-fresh-3m";
    const freshStartDir = path.join(runsDir, freshStartId);
    fs.mkdirSync(freshStartDir, { recursive: true });
    fs.writeFileSync(
      path.join(freshStartDir, "run_meta.json"),
      JSON.stringify({
        run_id: freshStartId,
        pid: process.pid,
        started_at: new Date(tNow - 3 * 60_000).toISOString(),
        status: "running",
      }),
    );
    fs.writeFileSync(
      path.join(freshStartDir, "progress.jsonl"),
      JSON.stringify({ seq: 1, ts: new Date(tNow - 3 * 60_000).toISOString(), elapsed_s: 0, kind: "start", line: "[agy 00:00] start" }) + "\n",
    );
    const freshStartStatus = readAgyRunStatusById(freshStartId, { nowMs: tNow, runsDir });
    assert.equal(freshStartStatus?.healthState, "running", "normal 3m startup before first heartbeat must stay running");

    // 2. Medium 1 (PROBE_C): Cached exact delegated_running must immediately check fresh scan liveness & not lag 5 minutes after death!
    const dyingRunId = "agy-dying-after-cache-01";
    const dyingDir = path.join(runsDir, dyingRunId);
    fs.mkdirSync(dyingDir, { recursive: true });
    fs.writeFileSync(
      path.join(dyingDir, "run_meta.json"),
      JSON.stringify({
        run_id: dyingRunId,
        pid: 99999988,
        cwd: "C:\\work\\dying",
        origin_cwd: "C:\\work\\dying",
        started_at: new Date(tNow - 10 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
    );
    fs.writeFileSync(
      path.join(dyingDir, "progress.jsonl"),
      JSON.stringify({
        seq: 3,
        ts: new Date(tNow - 5_000).toISOString(),
        elapsed_s: 595,
        kind: "heartbeat",
        line: "[agy 09:55] heartbeat elapsed=595s steps=5 tools=2 active=run_command last_event=5s ago",
        steps: 5,
        tool_steps: 2,
        active: "run_command",
        since_last_event_s: 5,
      }) + "\n",
    );
    const dyingDetail: SessionDetail = {
      resource: "ahp-session:/r2-probe-c-dying",
      chatUri: "ahp-chat:/r2-probe-c-c1",
      defaultChat: "ahp-chat:/r2-probe-c-c1",
      title: "Dying Run Session",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\dying",
      folderName: "dying",
      workspaceless: false,
      model: "gpt-4.1",
      createdAt: new Date(tNow - 20 * 60_000).toISOString(),
      modifiedAt: new Date(tNow - 10 * 60_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:d1",
          kind: "shell",
          label: "agy",
          command: `python agy-runner.py run --run-id ${dyingRunId}`,
          startedAt: new Date(tNow - 10 * 60_000).toISOString(),
        },
      ],
      turns: [
        {
          id: "t-d1",
          turnNumber: 1,
          startedAt: new Date(tNow - 10 * 60_000).toISOString(),
          userText: "@Gemini go",
          model: "gpt-4.1",
          toolCalls: [],
          agyRunIds: [dyingRunId],
          assistantParts: ["started"],
          finalAssistantText: "started",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    };
    const hBefore = evaluateDetailHealth(dyingDetail, { nowMs: tNow, agyRunsDir: runsDir, agyCheckPid: () => true });
    assert.equal(hBefore.state, "delegated_running");
    assert.equal(hBefore.agyRun?.steps, 5);

    // 2a. Still alive 1 min later with updated steps=19 -> summary refreshes steps from fresh scan!
    const tPlus1m = tNow + 60_000;
    fs.appendFileSync(
      path.join(dyingDir, "progress.jsonl"),
      JSON.stringify({
        seq: 4,
        ts: new Date(tPlus1m - 5_000).toISOString(),
        elapsed_s: 655,
        kind: "heartbeat",
        line: "[agy 10:55] heartbeat elapsed=655s steps=19 tools=8 active=run_command last_event=5s ago",
        steps: 19,
        tool_steps: 8,
        active: "run_command",
        since_last_event_s: 5,
      }) + "\n",
    );
    const dyingSummary: SessionSummary = {
      resource: dyingDetail.resource,
      defaultChat: dyingDetail.defaultChat!,
      title: dyingDetail.title,
      provider: dyingDetail.provider,
      status: dyingDetail.status,
      statusKey: "running",
      statusLabel: "running",
      active: true,
      folder: dyingDetail.folder,
      folderName: dyingDetail.folderName,
      workspaceless: false,
      workingDirectories: [],
      chatCount: 1,
      chats: [],
      model: dyingDetail.model,
      external: false,
      createdAt: dyingDetail.createdAt,
      modifiedAt: dyingDetail.modifiedAt,
    };
    const freshAlive = scanRecentAgyRuns(tPlus1m, 12, { runsDir, checkPid: () => true });
    const hSumAlive = evaluateSummaryHealth(dyingSummary, { nowMs: tPlus1m, agyRuns: freshAlive, agyRunsDir: runsDir, agyCheckPid: () => true });
    assert.equal(hSumAlive?.state, "delegated_running");
    assert.equal(hSumAlive?.agyRun?.steps, 19, "live exact cache must refresh progress fields from fresh scan");

    // 2b. 3 minutes later (still < 5m cache TTL, past 2m grace), PID dies -> MUST immediately report stalled/dead!
    const tPlus3m = tPlus1m + 3 * 60_000;
    const freshDead = scanRecentAgyRuns(tPlus3m, 12, { runsDir, checkPid: () => false });
    const hSumDead = evaluateSummaryHealth(dyingSummary, { nowMs: tPlus3m, agyRuns: freshDead, agyRunsDir: runsDir, agyCheckPid: () => false });
    assert.equal(hSumDead?.state, "stalled", "PROBE_C: dead exact run must NOT stay cached as delegated_running for 5m");
    assert.equal(hSumDead?.reasonCode, "agy_process_dead");
    assert.equal(hSumDead?.agyRun?.alive, false);

    // 3. Low 1 cross-session isolation: session in `vscode-chat-bridge` mentioning another session's run ID
    //    in markdown report text must NOT steal or claim that run (both excludedRunIds & directory incompatibility)!
    const otherRunId = "agy-other-session-emu-01";
    const otherDir = path.join(runsDir, otherRunId);
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, "run_meta.json"),
      JSON.stringify({
        run_id: otherRunId,
        pid: process.pid,
        cwd: "C:\\work\\emu-suite",
        origin_cwd: "C:\\work\\emu-suite",
        started_at: new Date(tNow - 5 * 60_000).toISOString(),
        status: "running",
      }),
    );
    fs.writeFileSync(
      path.join(otherDir, "progress.jsonl"),
      JSON.stringify({ seq: 2, ts: new Date(tNow - 5_000).toISOString(), elapsed_s: 295, kind: "heartbeat", line: "[agy 04:55] heartbeat", steps: 2, tool_steps: 1, since_last_event_s: 5 }) + "\n",
    );
    const reporterDetail: SessionDetail = {
      ...dyingDetail,
      resource: "ahp-session:/r2-low1-reporter",
      folder: "C:\\work\\vscode-chat-bridge",
      folderName: "vscode-chat-bridge",
      backgroundWork: [],
      turns: [
        {
          id: "t-report",
          turnNumber: 2,
          startedAt: new Date(tNow - 60_000).toISOString(),
          userText: "汇报真实现场复现结果",
          model: "gpt-4.1",
          toolCalls: [],
          assistantParts: [`| a1000001 | 运行 ID 是 \`${otherRunId}\` |`],
          finalAssistantText: `| a1000001 | 运行 ID 是 \`${otherRunId}\` |`,
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
    };
    const hReporter = evaluateDetailHealth(reporterDetail, {
      nowMs: tNow,
      agyRuns: scanRecentAgyRuns(tNow, 12, { runsDir }),
      agyRunsDir: runsDir,
    });
    assert.equal(hReporter.agyRun ?? null, null, "prose mentioning an incompatible-folder run ID from another session must NOT claim it");
    assert.notEqual(hReporter.state, "delegated_running");
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});


test("Round-3 Acceptance High 1 regression: unified eligibility gates tool_input across excludedRunIds/folder/turn-causality, dead runs respect active server tools, and read-only shell stdout is not launch evidence", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-r3-high1-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  const pushed: PhonePushRequest[] = [];
  const restoreTransport = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "pushed", delivery: "delivered" };
  });

  try {
    const tNow = Date.parse("2026-11-28T15:30:00.000Z");

    // Helper to create run fixtures cleanly
    const writeRun = (
      runId: string,
      meta: Record<string, unknown>,
      opts?: { progress?: Array<Record<string, unknown>>; summary?: Record<string, unknown>; progressMtimeMs?: number },
    ) => {
      const dir = path.join(runsDir, runId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "run_meta.json"), JSON.stringify({ run_id: runId, ...meta }));
      if (opts?.progress) {
        const pFile = path.join(dir, "progress.jsonl");
        fs.writeFileSync(pFile, opts.progress.map((e) => JSON.stringify(e)).join("\n") + "\n");
        if (typeof opts.progressMtimeMs === "number") {
          const dt = new Date(opts.progressMtimeMs);
          fs.utimesSync(pFile, dt, dt);
        }
      }
      if (opts?.summary) {
        fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(opts.summary));
      }
    };

    const emuLiveId = "agy-emu-runner-task-a1b2c3";
    writeRun(
      emuLiveId,
      {
        pid: process.pid,
        cwd: "C:\\work\\emu-suite",
        origin_cwd: "C:\\work\\emu-suite",
        started_at: new Date(tNow - 40 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      },
      {
        progress: [
          {
            seq: 20,
            ts: new Date(tNow - 5_000).toISOString(),
            elapsed_s: 2395,
            kind: "heartbeat",
            line: "[agy 39:55] heartbeat",
            steps: 30,
            tool_steps: 15,
            active: "run_command",
            since_last_event_s: 5,
          },
        ],
      },
    );

    const bridgeEarlierLiveId = "agy-bridge-earlier-detach-01";
    writeRun(
      bridgeEarlierLiveId,
      {
        pid: process.pid,
        cwd: "C:\\work\\vscode-chat-bridge",
        origin_cwd: "C:\\work\\vscode-chat-bridge",
        started_at: new Date(tNow - 40 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      },
      {
        progress: [
          {
            seq: 12,
            ts: new Date(tNow - 5_000).toISOString(),
            elapsed_s: 2395,
            kind: "heartbeat",
            line: "[agy 39:55] heartbeat",
            steps: 12,
            tool_steps: 4,
            active: "run_command",
            since_last_event_s: 5,
          },
        ],
      },
    );

    const deadEmuId = "agy-emu-dead-01";
    writeRun(
      deadEmuId,
      {
        pid: 999993,
        cwd: "C:\\work\\emu-suite",
        origin_cwd: "C:\\work\\emu-suite",
        started_at: new Date(tNow - 18 * 60_000).toISOString(),
        status: "running",
      },
      {
        progress: [
          {
            seq: 2,
            ts: new Date(tNow - 6 * 60_000).toISOString(),
            elapsed_s: 720,
            kind: "heartbeat",
            line: "hb",
            since_last_event_s: 5,
          },
        ],
        progressMtimeMs: tNow - 6 * 60_000,
      },
    );

    const deadOwnBridgeId = "agy-bridge-own-dead-01";
    writeRun(
      deadOwnBridgeId,
      {
        pid: 999994,
        cwd: "C:\\work\\vscode-chat-bridge",
        origin_cwd: "C:\\work\\vscode-chat-bridge",
        started_at: new Date(tNow - 18 * 60_000).toISOString(),
        status: "running",
      },
      {
        progress: [
          {
            seq: 2,
            ts: new Date(tNow - 6 * 60_000).toISOString(),
            elapsed_s: 720,
            kind: "heartbeat",
            line: "hb",
            since_last_event_s: 5,
          },
        ],
        progressMtimeMs: tNow - 6 * 60_000,
      },
    );

    const stalledSyncOwnId = "agy-bridge-sync-stalled-01";
    writeRun(
      stalledSyncOwnId,
      {
        pid: process.pid,
        cwd: "C:\\work\\vscode-chat-bridge",
        origin_cwd: "C:\\work\\vscode-chat-bridge",
        started_at: new Date(tNow - 18 * 60_000).toISOString(),
        status: "running",
      },
      {
        progress: [
          {
            seq: 5,
            ts: new Date(tNow - 8 * 60_000).toISOString(),
            elapsed_s: 600,
            kind: "heartbeat",
            line: "hb",
            since_last_event_s: 10,
          },
        ],
        progressMtimeMs: tNow - 8 * 60_000,
      },
    );

    const checkPid = (pid: number) => pid === process.pid;
    const runs = scanRecentAgyRuns(tNow, 12, { runsDir, checkPid });

    const sessADetail: SessionDetail = {
      resource: "ahp-session:/r3-h1-emu-owner",
      chatUri: "ahp-chat:/r3-h1-emu-c1",
      defaultChat: "ahp-chat:/r3-h1-emu-c1",
      title: "Emulation Suite Run",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\emu-suite",
      folderName: "emu-suite",
      workspaceless: false,
      model: "gpt-4.1",
      createdAt: new Date(tNow - 60 * 60_000).toISOString(),
      modifiedAt: new Date(tNow - 40 * 60_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:emu",
          kind: "shell",
          label: "Run suite",
          command: `python agy-runner.py run --run-id ${emuLiveId} --cwd C:\\work\\emu-suite`,
          startedAt: new Date(tNow - 40 * 60_000).toISOString(),
        },
      ],
      turns: [
        {
          id: "ta1",
          turnNumber: 1,
          startedAt: new Date(tNow - 40 * 60_000).toISOString(),
          userText: "@Gemini suite",
          model: "gpt-4.1",
          toolCalls: [],
          agyRunIds: [emuLiveId],
          assistantParts: ["started"],
          finalAssistantText: "started",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    };
    const hA = evaluateDetailHealth(sessADetail, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
    assert.equal(hA.state, "delegated_running");

    // Probe 1a (end-to-end via normalizeAhpTurn + direct agyRunIds injection, both warm & cold cache):
    // Idle Session B (`vscode-chat-bridge`) ran `powershell` (`node real_data_repro.mjs`) printing Session A's live run ID ->
    // MUST stay healthy with agyRun: null, NEVER delegated_running!
    const normTurnB = normalizeAhpTurn(
      {
        id: "tb1",
        startedAt: new Date(tNow - 20 * 60_000).toISOString(),
        message: { text: "运行只读复现脚本检查所有会话" },
        responseParts: [
          {
            kind: "toolCall",
            toolCall: {
              toolCallId: "tc-ps-repro",
              toolName: "powershell",
              status: "completed",
              toolInput: JSON.stringify({ command: "node real_data_repro.mjs" }),
              result: { content: `Session a1000001 (emu-suite): delegated_running -> run_id: ${emuLiveId}` },
            },
          },
          { kind: "markdown", content: "已完成复现检查。" },
        ],
        state: "complete",
      },
      { active: false },
    );
    assert.deepEqual(normTurnB.agyRunIds || [], [], "read-only node repro.mjs stdout must not populate agyRunIds");

    const sessBIdleInjected: SessionDetail = {
      ...sessADetail,
      resource: "ahp-session:/r3-h1-probe1a-idle",
      title: "VS Code Chat Bridge Review",
      status: SessionStatus.Idle,
      statusKey: "idle",
      statusLabel: "idle",
      folder: "C:\\work\\vscode-chat-bridge",
      folderName: "vscode-chat-bridge",
      modifiedAt: new Date(tNow - 19 * 60_000).toISOString(),
      backgroundWork: [],
      turns: [
        {
          id: "tb-idle",
          turnNumber: 1,
          startedAt: new Date(tNow - 20 * 60_000).toISOString(),
          userText: "检查会话",
          model: "claude-opus-4.6",
          toolCalls: [{ id: "tc1", name: "powershell", displayName: "PowerShell", arg: "node real_data_repro.mjs", status: "completed" }],
          agyRunIds: [emuLiveId],
          assistantParts: ["已完成复现检查。"],
          finalAssistantText: "已完成复现检查。",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
    };
    const h1aWarm = evaluateDetailHealth(sessBIdleInjected, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
    assert.equal(h1aWarm.state, "healthy", "probe1a warm: idle session must NOT be marked delegated_running from cross-session tool_input");
    assert.equal(h1aWarm.agyRun ?? null, null);

    // Also verify cold cache (no excludedRunIds populated yet) still rejects via folder + causal time!
    clearHealthMonitorState();
    const h1aCold = evaluateDetailHealth(sessBIdleInjected, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
    assert.equal(h1aCold.state, "healthy", "probe1a cold: idle session must NOT adopt incompatible/older run even on cold cache");
    assert.equal(h1aCold.agyRun ?? null, null);

    // Probe 1b: Running session hung silently 20m (`backgroundWork: []`, no active tools), with either cross-session
    // run ID OR same-folder earlier run ID (started BEFORE lastTurn.startedAt) in tool_input -> MUST alert silent_stall + push!
    const sessBHungCross: SessionDetail = {
      ...sessBIdleInjected,
      resource: "ahp-session:/r3-h1-probe1b-hung-cross",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      modifiedAt: new Date(tNow - 20 * 60_000).toISOString(),
      turns: [{ ...sessBIdleInjected.turns[0], state: "running", assistantParts: [], finalAssistantText: "" }],
    };
    const h1bCross = evaluateDetailHealth(sessBHungCross, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
    assert.equal(h1bCross.state, "stalled", "probe1b cross: genuine 20m silent stall must NOT be masked by cross-session tool_input");
    assert.equal(h1bCross.reasonCode, "silent_stall");
    const p1bCross = await notifyHealthTransitionWithDiagnostic(sessBHungCross, h1bCross, { source: "watchdog", nowMs: tNow });
    assert.equal(p1bCross.pushed, true, "probe1b cross must fire stall push");

    const sessBHungSameFolderOld: SessionDetail = {
      ...sessBHungCross,
      resource: "ahp-session:/r3-h1-probe1b-hung-samefolder-old",
      turns: [{ ...sessBHungCross.turns[0], agyRunIds: [bridgeEarlierLiveId] }],
    };
    const h1bSameOld = evaluateDetailHealth(sessBHungSameFolderOld, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
    assert.equal(
      h1bSameOld.state,
      "stalled",
      "probe1b same-folder older run (started 20m before lastTurn.startedAt) must NOT mask genuine silent_stall",
    );
    assert.equal(h1bSameOld.reasonCode, "silent_stall");

    // Probe 1d (cross-folder AND same-folder own dead run):
    // Session running an active server tool (`cargo build --release`, `backgroundWork: []`) ->
    // MUST stay neutral `tool_running` and NEVER alert `agy_process_dead`!
    const sessBActiveToolCrossDead: SessionDetail = {
      ...sessBHungCross,
      resource: "ahp-session:/r3-h1-probe1d-cross-dead",
      modifiedAt: new Date(tNow - 12 * 60_000).toISOString(),
      turns: [
        {
          ...sessBHungCross.turns[0],
          agyRunIds: [deadEmuId],
          toolCalls: [
            { id: "tc1", name: "powershell", displayName: "PowerShell", arg: "ls runs", status: "completed" },
            { id: "tc2", name: "powershell", displayName: "PowerShell", arg: "cargo build --release", status: "running", contributorKind: "server" },
          ],
          state: "running",
        },
      ],
    };
    const h1dCross = evaluateDetailHealth(sessBActiveToolCrossDead, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
    assert.equal(h1dCross.state, "tool_running", "probe1d cross: active server tool must NOT be flagged agy_process_dead");
    assert.notEqual(h1dCross.reasonCode, "agy_process_dead");

    const sessBActiveToolOwnDead: SessionDetail = {
      ...sessBActiveToolCrossDead,
      resource: "ahp-session:/r3-h1-probe1d-own-dead",
      turns: [{ ...sessBActiveToolCrossDead.turns[0], agyRunIds: [deadOwnBridgeId] }],
    };
    const h1dOwn = evaluateDetailHealth(sessBActiveToolOwnDead, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
    assert.equal(
      h1dOwn.state,
      "tool_running",
      "probe1d own dead run: once Copilot moved on to an active server tool with no backgroundWork, must NOT false-alert agy_process_dead",
    );
    assert.notEqual(h1dOwn.reasonCode, "agy_process_dead");

    // Preserve sync blocking stall detection: when an active server tool is running a STILL-ALIVE stalled agy run, MUST still alert agy_stalled!
    const sessBSyncStalled: SessionDetail = {
      ...sessBActiveToolCrossDead,
      resource: "ahp-session:/r3-h1-sync-stalled",
      turns: [
        {
          ...sessBActiveToolCrossDead.turns[0],
          agyRunIds: [stalledSyncOwnId],
          toolCalls: [
            {
              id: "tc-sync",
              name: "powershell",
              displayName: "PowerShell",
              arg: `python agy-runner.py run --run-id ${stalledSyncOwnId}`,
              status: "running",
              contributorKind: "server",
            },
          ],
        },
      ],
    };
    const hSyncStalled = evaluateDetailHealth(sessBSyncStalled, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
    assert.equal(hSyncStalled.state, "stalled", "sync blocking agy run that stalled while still alive must still alert agy_stalled");
    assert.equal(hSyncStalled.reasonCode, "agy_stalled");

    // Live AHP streaming reducer (applyAhpActionToDetail): read-only powershell stdout & truncated UI messages must NOT populate turn.agyRunIds
    const liveBase: SessionDetail = {
      ...sessBHungCross,
      resource: "ahp-session:/r3-live-stream",
      chatUri: "ahp-chat:/r3-live-stream-c1",
      turns: [{ ...sessBHungCross.turns[0], agyRunIds: undefined, toolCalls: [] }],
    };
    const rReady = applyAhpActionToDetail(liveBase, {
      channel: "ahp-chat:/r3-live-stream-c1",
      action: {
        type: ActionType.ChatToolCallReady,
        turnId: liveBase.turns[0].id,
        toolCallId: "tc-live-ro",
        toolName: "powershell",
        confirmed: true,
        toolInput: JSON.stringify({ command: "node real_data_repro.mjs" }),
        invocationMessage: "Run ...\\runs\\20260115-110000-c",
      },
    });
    const rComp = applyAhpActionToDetail(rReady.detail, {
      channel: "ahp-chat:/r3-live-stream-c1",
      action: {
        type: ActionType.ChatToolCallComplete,
        turnId: liveBase.turns[0].id,
        toolCallId: "tc-live-ro",
        result: {
          success: true,
          content: `Session a1000001: run_id: ${emuLiveId}`,
          pastTenseMessage: "Ran ...\\runs\\bridge-quiet-accept-20261",
        },
      },
    });
    assert.deepEqual(
      rComp.detail.turns[0].agyRunIds || [],
      [],
      "live AHP streaming for read-only powershell must not pollute turn.agyRunIds with stdout or truncated UI paths",
    );
  } finally {
    restoreTransport();
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});

test("Round-3 Acceptance Medium 1 regression: single async shell chaining multiple agy-runner.py runs or >5m prep prefers alive & newest-started run and never false-alerts agy_finished_chat_stalled", async () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-r3-med1-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  try {
    const tNow = Date.parse("2026-11-28T15:30:00.000Z");
    const checkPid = (pid: number) => pid === process.pid;

    // 1. Chained 2 no-run-id runs in one async shell: Run 1 ran t-30m..t-15m (finished), Run 2 started at t-15m+5s (+15m > 5m lag!) and is ALIVE
    const seq1 = "20260115-130001-111111";
    const seq2 = "20260115-131505-222222";
    fs.mkdirSync(path.join(runsDir, seq1), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, seq1, "run_meta.json"),
      JSON.stringify({
        run_id: seq1,
        pid: 999991,
        cwd: "C:\\work\\seq-proj",
        origin_cwd: "C:\\work\\seq-proj",
        started_at: new Date(tNow - 30 * 60_000 + 1_000).toISOString(),
        finished_at: new Date(tNow - 15 * 60_000).toISOString(),
        status: "ok",
      }),
    );
    fs.writeFileSync(
      path.join(runsDir, seq1, "summary.json"),
      JSON.stringify({
        status: "ok",
        cwd: "C:\\work\\seq-proj",
        origin_cwd: "C:\\work\\seq-proj",
        started_at: new Date(tNow - 30 * 60_000 + 1_000).toISOString(),
        finished_at: new Date(tNow - 15 * 60_000).toISOString(),
        duration_s: 899,
      }),
    );

    fs.mkdirSync(path.join(runsDir, seq2), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, seq2, "run_meta.json"),
      JSON.stringify({
        run_id: seq2,
        pid: process.pid,
        cwd: "C:\\work\\seq-proj",
        origin_cwd: "C:\\work\\seq-proj",
        started_at: new Date(tNow - 15 * 60_000 + 5_000).toISOString(),
        status: "running",
      }),
    );
    fs.writeFileSync(
      path.join(runsDir, seq2, "progress.jsonl"),
      JSON.stringify({
        seq: 8,
        ts: new Date(tNow - 5_000).toISOString(),
        elapsed_s: 890,
        kind: "heartbeat",
        line: "[agy 14:50] heartbeat",
        steps: 8,
        tool_steps: 4,
        active: "run_command",
        since_last_event_s: 5,
      }) + "\n",
    );

    const makeSeqDetail = (resource: string, command: string): SessionDetail => ({
      resource,
      chatUri: `${resource}-c1`,
      defaultChat: `${resource}-c1`,
      title: "Chained Two Runs One Shell",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\seq-proj",
      folderName: "seq-proj",
      workspaceless: false,
      model: "gpt-4.1",
      createdAt: new Date(tNow - 40 * 60_000).toISOString(),
      modifiedAt: new Date(tNow - 30 * 60_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:seq",
          kind: "shell",
          label: "Run impl then accept",
          command,
          startedAt: new Date(tNow - 30 * 60_000).toISOString(),
        },
      ],
      turns: [
        {
          id: "t-seq",
          turnNumber: 1,
          startedAt: new Date(tNow - 30 * 60_000).toISOString(),
          userText: "@Gemini impl then accept",
          model: "gpt-4.1",
          toolCalls: [],
          assistantParts: ["started"],
          finalAssistantText: "started",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    });

    const runs1 = scanRecentAgyRuns(tNow, 12, { runsDir, checkPid });
    const hChainedLive = evaluateDetailHealth(
      makeSeqDetail(
        "ahp-session:/r3-m1-chained-live",
        "python agy-runner.py run --brief-file impl.md --cwd C:\\work\\seq-proj; python agy-runner.py run --brief-file accept.md --cwd C:\\work\\seq-proj",
      ),
      { nowMs: tNow, agyRuns: runs1, agyRunsDir: runsDir, agyCheckPid: checkPid },
    );
    assert.equal(hChainedLive.state, "delegated_running", "second live run >5m after shell start must be delegated_running, NOT agy_finished_chat_stalled");
    assert.equal(hChainedLive.agyRun?.runId, seq2);
    assert.equal(hChainedLive.agyRun?.matchConfidence, "exact");

    // 2. Same shell where Step 1 had explicit --run-id (now finished 15m ago) and Step 2 has no --run-id (currently ALIVE):
    //    must STILL prefer alive Step 2 and never false-alert agy_finished_chat_stalled on finished Step 1!
    clearHealthMonitorState();
    const hMixedChain = evaluateDetailHealth(
      makeSeqDetail(
        "ahp-session:/r3-m1-mixed-chain",
        `python agy-runner.py run --run-id ${seq1} --cwd C:\\work\\seq-proj; python agy-runner.py run --brief-file accept.md --cwd C:\\work\\seq-proj`,
      ),
      { nowMs: tNow, agyRuns: runs1, agyRunsDir: runsDir, agyCheckPid: checkPid },
    );
    assert.equal(hMixedChain.state, "delegated_running", "finished explicit Step 1 must yield to alive Step 2 in the same shell");
    assert.equal(hMixedChain.agyRun?.runId, seq2);

    // 3. Single async shell with >10m prep before launching a single no-run-id run -> matches live run cleanly
    clearHealthMonitorState();
    const prepRunId = "20260115-132000-333333";
    fs.mkdirSync(path.join(runsDir, prepRunId), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, prepRunId, "run_meta.json"),
      JSON.stringify({
        run_id: prepRunId,
        pid: process.pid,
        cwd: "C:\\work\\prep-proj",
        origin_cwd: "C:\\work\\prep-proj",
        started_at: new Date(tNow - 10 * 60_000).toISOString(),
        status: "running",
      }),
    );
    fs.writeFileSync(
      path.join(runsDir, prepRunId, "progress.jsonl"),
      JSON.stringify({ seq: 3, ts: new Date(tNow - 5_000).toISOString(), elapsed_s: 595, kind: "heartbeat", line: "hb", since_last_event_s: 5 }) + "\n",
    );
    const runsPrep = scanRecentAgyRuns(tNow, 12, { runsDir, checkPid });
    const hPrep = evaluateDetailHealth(
      {
        ...makeSeqDetail("ahp-session:/r3-m1-long-prep", "npm run build; python agy-runner.py run --brief-file task.md --cwd C:\\work\\prep-proj"),
        folder: "C:\\work\\prep-proj",
        folderName: "prep-proj",
      },
      { nowMs: tNow, agyRuns: runsPrep, agyRunsDir: runsDir, agyCheckPid: checkPid },
    );
    assert.equal(hPrep.state, "delegated_running", "run launched >5m after shell start (after prep build) must still link as exact delegated_running");
    assert.equal(hPrep.agyRun?.runId, prepRunId);

    // 4. Both runs in one shell finished: Run 1 finished 15m ago, Run 2 JUST finished 1m ago (within 5m grace):
    //    must pick newest-started Run 2 (background_waiting), NOT earliest-started Run 1 (false agy_finished_chat_stalled)!
    clearHealthMonitorState();
    fs.writeFileSync(
      path.join(runsDir, seq2, "run_meta.json"),
      JSON.stringify({
        run_id: seq2,
        pid: 999992,
        cwd: "C:\\work\\seq-proj",
        origin_cwd: "C:\\work\\seq-proj",
        started_at: new Date(tNow - 15 * 60_000 + 5_000).toISOString(),
        finished_at: new Date(tNow - 60_000).toISOString(),
        status: "ok",
      }),
    );
    fs.writeFileSync(
      path.join(runsDir, seq2, "summary.json"),
      JSON.stringify({
        status: "ok",
        cwd: "C:\\work\\seq-proj",
        origin_cwd: "C:\\work\\seq-proj",
        started_at: new Date(tNow - 15 * 60_000 + 5_000).toISOString(),
        finished_at: new Date(tNow - 60_000).toISOString(),
        duration_s: 835,
      }),
    );
    const runsBothDone = scanRecentAgyRuns(tNow, 12, { runsDir, checkPid });
    const hBothDoneGrace = evaluateDetailHealth(
      makeSeqDetail(
        "ahp-session:/r3-m1-both-done-grace",
        "python agy-runner.py run --brief-file impl.md --cwd C:\\work\\seq-proj; python agy-runner.py run --brief-file accept.md --cwd C:\\work\\seq-proj",
      ),
      { nowMs: tNow, agyRuns: runsBothDone, agyRunsDir: runsDir, agyCheckPid: checkPid },
    );
    assert.equal(hBothDoneGrace.state, "background_waiting", "when Run 2 finished 1m ago, newest-started Run 2 must keep grace background_waiting instead of Run 1 false stall");
    assert.equal(hBothDoneGrace.agyRun?.runId, seq2);

    // 5. Six minutes later on the same session (Run 2 finished 7m ago >= 5m stall) -> now alerts agy_finished_chat_stalled citing Run 2!
    const tPlus6m = tNow + 6 * 60_000;
    const runsStalled = scanRecentAgyRuns(tPlus6m, 12, { runsDir, checkPid });
    const hBothDoneStalled = evaluateDetailHealth(
      makeSeqDetail(
        "ahp-session:/r3-m1-both-done-grace",
        "python agy-runner.py run --brief-file impl.md --cwd C:\\work\\seq-proj; python agy-runner.py run --brief-file accept.md --cwd C:\\work\\seq-proj",
      ),
      { nowMs: tPlus6m, agyRuns: runsStalled, agyRunsDir: runsDir, agyCheckPid: checkPid },
    );
    assert.equal(hBothDoneStalled.state, "stalled");
    assert.equal(hBothDoneStalled.reasonCode, "agy_finished_chat_stalled");
    assert.equal(hBothDoneStalled.agyRun?.runId, seq2);
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});


test("Round-3 Acceptance Low 1 regression: evaluateSummaryHealth transitions cached exact background_waiting (terminal grace) to agy_finished_chat_stalled once post-finish exceeds stallMs", () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-r3-low1-agy-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  try {
    const t0 = Date.parse("2026-11-28T15:00:00.000Z");
    const runId = "agy-r3-low1-grace-01";
    const runDir = path.join(runsDir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    // Run finished 2 minutes before t0 (within 5m grace -> detail caches background_waiting)
    const tFinish = t0 - 2 * 60_000;
    fs.writeFileSync(
      path.join(runDir, "run_meta.json"),
      JSON.stringify({
        run_id: runId,
        pid: 999999,
        cwd: "C:\\work\\low1",
        origin_cwd: "C:\\work\\low1",
        started_at: new Date(tFinish - 10 * 60_000).toISOString(),
        finished_at: new Date(tFinish).toISOString(),
        status: "ok",
      }),
    );
    fs.writeFileSync(
      path.join(runDir, "summary.json"),
      JSON.stringify({
        status: "ok",
        cwd: "C:\\work\\low1",
        origin_cwd: "C:\\work\\low1",
        started_at: new Date(tFinish - 10 * 60_000).toISOString(),
        finished_at: new Date(tFinish).toISOString(),
        duration_s: 600,
      }),
    );

    const detail: SessionDetail = {
      resource: "ahp-session:/r3-low1-grace-sess",
      chatUri: "ahp-chat:/r3-low1-c1",
      defaultChat: "ahp-chat:/r3-low1-c1",
      title: "Grace To Stalled Summary Cache",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\low1",
      folderName: "low1",
      workspaceless: false,
      model: "gpt-4.1",
      createdAt: new Date(tFinish - 15 * 60_000).toISOString(),
      modifiedAt: new Date(tFinish - 10 * 60_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:low1",
          kind: "shell",
          label: "agy",
          command: `python agy-runner.py run --run-id ${runId}`,
          startedAt: new Date(tFinish - 10 * 60_000).toISOString(),
        },
      ],
      turns: [
        {
          id: "t-low1",
          turnNumber: 1,
          startedAt: new Date(tFinish - 10 * 60_000).toISOString(),
          userText: "@Gemini go",
          model: "gpt-4.1",
          toolCalls: [],
          agyRunIds: [runId],
          assistantParts: ["started"],
          finalAssistantText: "started",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    };

    const hDet = evaluateDetailHealth(detail, { nowMs: t0, agyRunsDir: runsDir });
    assert.equal(hDet.state, "background_waiting", "at tFinish+2m detail caches grace-window background_waiting");
    assert.equal(hDet.agyRun?.matchConfidence, "exact");

    const summary: SessionSummary = {
      resource: detail.resource,
      defaultChat: detail.defaultChat!,
      title: detail.title,
      provider: detail.provider,
      status: detail.status,
      statusKey: "running",
      statusLabel: "running",
      active: true,
      folder: detail.folder,
      folderName: detail.folderName,
      workspaceless: false,
      workingDirectories: [],
      chatCount: 1,
      chats: [],
      model: detail.model,
      external: false,
      createdAt: detail.createdAt,
      modifiedAt: detail.modifiedAt,
    };

    // At t0 + 1m (tFinish + 3m < 5m stall): still background_waiting
    const tGrace = t0 + 60_000;
    const hSumGrace = evaluateSummaryHealth(summary, {
      nowMs: tGrace,
      agyRuns: scanRecentAgyRuns(tGrace, 12, { runsDir }),
      agyRunsDir: runsDir,
    });
    assert.equal(hSumGrace?.state, "background_waiting");

    // At t0 + 4m (still < 5m cache TTL, but tFinish + 6m >= 5m stallMs!): MUST immediately flip to agy_finished_chat_stalled!
    const tPastStall = t0 + 4 * 60_000;
    const hSumStalled = evaluateSummaryHealth(summary, {
      nowMs: tPastStall,
      agyRuns: scanRecentAgyRuns(tPastStall, 12, { runsDir }),
      agyRunsDir: runsDir,
    });
    assert.equal(
      hSumStalled?.state,
      "stalled",
      "cached exact background_waiting must immediately flip to stalled once post-finish idle reaches stallMs",
    );
    assert.equal(hSumStalled?.reasonCode, "agy_finished_chat_stalled");
    assert.equal(hSumStalled?.agyRun?.runId, runId);
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});


test("Decision Matrix table-driven coverage: Candidate Source x Session State x Run State", () => {
  clearHealthMonitorState();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-r3-matrix-"));
  const runsDir = path.join(tmpAgy, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  try {
    const tNow = Date.parse("2026-11-28T16:00:00.000Z");
    const checkPid = (pid: number) => pid === process.pid;
    const scratchUuid = "99112233-4455-6677-8899-aabbccddeeff";

    type MatrixRunKind = "alive" | "stalled" | "dead" | "finished_grace" | "finished_old";
    type MatrixSource =
      | "bg_explicit"
      | "bg_dir"
      | "scratch_uuid"
      | "tool_input_valid"
      | "tool_input_cross_folder"
      | "turn_text_prose_same_folder"
      | "turn_text_prose_cross_folder"
      | "weak_same_dir"
      | "non_agy_bg";
    type MatrixSessionMode =
      | "running_silent"
      | "running_server_tool"
      | "complete_waiting"
      | "idle"
      | "input"
      | "error";

    const createMatrixRun = (runId: string, kind: MatrixRunKind, originCwd: string, cwd: string, startOffsetMin: number) => {
      const dir = path.join(runsDir, runId);
      fs.mkdirSync(dir, { recursive: true });
      const startMs = tNow - startOffsetMin * 60_000;
      if (kind === "alive") {
        fs.writeFileSync(
          path.join(dir, "run_meta.json"),
          JSON.stringify({ run_id: runId, pid: process.pid, cwd, origin_cwd: originCwd, started_at: new Date(startMs).toISOString(), status: "running" }),
        );
        fs.writeFileSync(
          path.join(dir, "progress.jsonl"),
          JSON.stringify({ seq: 5, ts: new Date(tNow - 5_000).toISOString(), elapsed_s: startOffsetMin * 60, kind: "heartbeat", line: "hb", active: "run_command", since_last_event_s: 5 }) + "\n",
        );
      } else if (kind === "stalled") {
        fs.writeFileSync(
          path.join(dir, "run_meta.json"),
          JSON.stringify({ run_id: runId, pid: process.pid, cwd, origin_cwd: originCwd, started_at: new Date(startMs).toISOString(), status: "running" }),
        );
        const pFile = path.join(dir, "progress.jsonl");
        fs.writeFileSync(
          pFile,
          JSON.stringify({ seq: 5, ts: new Date(tNow - 10 * 60_000).toISOString(), elapsed_s: 600, kind: "heartbeat", line: "hb", since_last_event_s: 10 }) + "\n",
        );
        fs.utimesSync(pFile, new Date(tNow - 10 * 60_000), new Date(tNow - 10 * 60_000));
      } else if (kind === "dead") {
        fs.writeFileSync(
          path.join(dir, "run_meta.json"),
          JSON.stringify({ run_id: runId, pid: 9999999, cwd, origin_cwd: originCwd, started_at: new Date(startMs).toISOString(), status: "running" }),
        );
        const pFile = path.join(dir, "progress.jsonl");
        fs.writeFileSync(
          pFile,
          JSON.stringify({ seq: 2, ts: new Date(tNow - 8 * 60_000).toISOString(), elapsed_s: 300, kind: "heartbeat", line: "hb", since_last_event_s: 5 }) + "\n",
        );
        fs.utimesSync(pFile, new Date(tNow - 8 * 60_000), new Date(tNow - 8 * 60_000));
      } else {
        const finOffsetMin = kind === "finished_grace" ? 1 : 10;
        const finMs = tNow - finOffsetMin * 60_000;
        fs.writeFileSync(
          path.join(dir, "run_meta.json"),
          JSON.stringify({ run_id: runId, pid: 9999998, cwd, origin_cwd: originCwd, started_at: new Date(startMs).toISOString(), finished_at: new Date(finMs).toISOString(), status: "ok" }),
        );
        fs.writeFileSync(
          path.join(dir, "summary.json"),
          JSON.stringify({ status: "ok", cwd, origin_cwd: originCwd, started_at: new Date(startMs).toISOString(), finished_at: new Date(finMs).toISOString(), duration_s: 300 }),
        );
      }
    };

    interface MatrixCase {
      name: string;
      source: MatrixSource;
      sessionMode: MatrixSessionMode;
      runKind: MatrixRunKind;
      expectedState: SessionDetail["health"] extends infer H ? (H extends { state: infer S } ? S : never) : string;
      expectedReason?: string;
      expectLinked: boolean;
      expectedConfidence?: "exact" | "weak";
    }

    const cases: MatrixCase[] = [
      // 1. bg_explicit (exact)
      { name: "bg_explicit x complete x alive", source: "bg_explicit", sessionMode: "complete_waiting", runKind: "alive", expectedState: "delegated_running", expectLinked: true, expectedConfidence: "exact" },
      { name: "bg_explicit x complete x stalled", source: "bg_explicit", sessionMode: "complete_waiting", runKind: "stalled", expectedState: "stalled", expectedReason: "agy_stalled", expectLinked: true, expectedConfidence: "exact" },
      { name: "bg_explicit x complete x dead", source: "bg_explicit", sessionMode: "complete_waiting", runKind: "dead", expectedState: "stalled", expectedReason: "agy_process_dead", expectLinked: true, expectedConfidence: "exact" },
      { name: "bg_explicit x complete x finished_grace", source: "bg_explicit", sessionMode: "complete_waiting", runKind: "finished_grace", expectedState: "background_waiting", expectLinked: true, expectedConfidence: "exact" },
      { name: "bg_explicit x complete x finished_old", source: "bg_explicit", sessionMode: "complete_waiting", runKind: "finished_old", expectedState: "stalled", expectedReason: "agy_finished_chat_stalled", expectLinked: true, expectedConfidence: "exact" },
      { name: "bg_explicit x input x alive", source: "bg_explicit", sessionMode: "input", runKind: "alive", expectedState: "healthy", expectedReason: "waiting_input", expectLinked: true, expectedConfidence: "exact" },

      // 2. bg_dir (exact)
      { name: "bg_dir x complete x alive", source: "bg_dir", sessionMode: "complete_waiting", runKind: "alive", expectedState: "delegated_running", expectLinked: true, expectedConfidence: "exact" },
      { name: "bg_dir x complete x dead", source: "bg_dir", sessionMode: "complete_waiting", runKind: "dead", expectedState: "stalled", expectedReason: "agy_process_dead", expectLinked: true, expectedConfidence: "exact" },
      { name: "bg_dir x complete x finished_old", source: "bg_dir", sessionMode: "complete_waiting", runKind: "finished_old", expectedState: "stalled", expectedReason: "agy_finished_chat_stalled", expectLinked: true, expectedConfidence: "exact" },

      // 3. scratch_uuid (session_origin_cwd exact)
      { name: "scratch_uuid x running_silent x alive", source: "scratch_uuid", sessionMode: "running_silent", runKind: "alive", expectedState: "delegated_running", expectLinked: true, expectedConfidence: "exact" },
      { name: "scratch_uuid x running_server_tool x dead", source: "scratch_uuid", sessionMode: "running_server_tool", runKind: "dead", expectedState: "tool_running", expectLinked: true, expectedConfidence: "exact" },
      { name: "scratch_uuid x idle x alive (detached scratch)", source: "scratch_uuid", sessionMode: "idle", runKind: "alive", expectedState: "delegated_running", expectLinked: true, expectedConfidence: "exact" },
      { name: "scratch_uuid x idle x dead (no alert on idle)", source: "scratch_uuid", sessionMode: "idle", runKind: "dead", expectedState: "healthy", expectLinked: true, expectedConfidence: "exact" },
      { name: "scratch_uuid x input x alive", source: "scratch_uuid", sessionMode: "input", runKind: "alive", expectedState: "healthy", expectedReason: "waiting_input", expectLinked: true, expectedConfidence: "exact" },

      // 4. tool_input_valid (same folder, causally valid launch)
      { name: "tool_input_valid x running_silent x alive", source: "tool_input_valid", sessionMode: "running_silent", runKind: "alive", expectedState: "delegated_running", expectLinked: true, expectedConfidence: "exact" },
      { name: "tool_input_valid x running_server_tool x dead (protected)", source: "tool_input_valid", sessionMode: "running_server_tool", runKind: "dead", expectedState: "tool_running", expectLinked: true, expectedConfidence: "exact" },
      { name: "tool_input_valid x running_server_tool x stalled (sync hang)", source: "tool_input_valid", sessionMode: "running_server_tool", runKind: "stalled", expectedState: "stalled", expectedReason: "agy_stalled", expectLinked: true, expectedConfidence: "exact" },
      { name: "tool_input_valid x complete x finished_old", source: "tool_input_valid", sessionMode: "complete_waiting", runKind: "finished_old", expectedState: "stalled", expectedReason: "agy_finished_chat_stalled", expectLinked: true, expectedConfidence: "exact" },
      { name: "tool_input_valid x idle x alive (detached launch)", source: "tool_input_valid", sessionMode: "idle", runKind: "alive", expectedState: "delegated_running", expectLinked: true, expectedConfidence: "exact" },
      { name: "tool_input_valid x idle x dead (no alert)", source: "tool_input_valid", sessionMode: "idle", runKind: "dead", expectedState: "healthy", expectLinked: true, expectedConfidence: "exact" },

      // 5. tool_input_cross_folder (rejected uniformly by unified eligibility gate!)
      { name: "tool_input_cross_folder x running_silent x alive -> silent_stall", source: "tool_input_cross_folder", sessionMode: "running_silent", runKind: "alive", expectedState: "stalled", expectedReason: "silent_stall", expectLinked: false },
      { name: "tool_input_cross_folder x running_server_tool x dead -> tool_running", source: "tool_input_cross_folder", sessionMode: "running_server_tool", runKind: "dead", expectedState: "tool_running", expectLinked: false },
      { name: "tool_input_cross_folder x idle x alive -> healthy unlinked", source: "tool_input_cross_folder", sessionMode: "idle", runKind: "alive", expectedState: "healthy", expectLinked: false },

      // 6. turn_text prose-only (no bgWork & no agy launch tool -> NEVER exact; same-folder running only gets weak panel hint; cross-folder & idle get null!)
      { name: "turn_text_prose_same_folder x running_silent x alive -> silent_stall + weak panel hint", source: "turn_text_prose_same_folder", sessionMode: "running_silent", runKind: "alive", expectedState: "stalled", expectedReason: "silent_stall", expectLinked: true, expectedConfidence: "weak" },
      { name: "turn_text_prose_same_folder x idle x alive -> healthy unlinked", source: "turn_text_prose_same_folder", sessionMode: "idle", runKind: "alive", expectedState: "healthy", expectLinked: false },
      { name: "turn_text_prose_same_folder x complete x finished_old -> background_waiting + weak hint (no agy_finished_chat_stalled)", source: "turn_text_prose_same_folder", sessionMode: "complete_waiting", runKind: "finished_old", expectedState: "background_waiting", expectLinked: true, expectedConfidence: "weak" },
      { name: "turn_text_prose_cross_folder x running_silent x alive -> silent_stall unlinked", source: "turn_text_prose_cross_folder", sessionMode: "running_silent", runKind: "alive", expectedState: "stalled", expectedReason: "silent_stall", expectLinked: false },
      { name: "turn_text_prose_cross_folder x idle x alive -> healthy unlinked", source: "turn_text_prose_cross_folder", sessionMode: "idle", runKind: "alive", expectedState: "healthy", expectLinked: false },

      // 7. weak_same_dir (panel-only on running; never promotes to delegated_running; never suppresses silent_stall; never attaches live to idle/input/error)
      { name: "weak_same_dir x running_silent x alive -> silent_stall + weak panel hint", source: "weak_same_dir", sessionMode: "running_silent", runKind: "alive", expectedState: "stalled", expectedReason: "silent_stall", expectLinked: true, expectedConfidence: "weak" },
      { name: "weak_same_dir x running_silent x dead -> silent_stall (never agy_process_dead)", source: "weak_same_dir", sessionMode: "running_silent", runKind: "dead", expectedState: "stalled", expectedReason: "silent_stall", expectLinked: true, expectedConfidence: "weak" },
      { name: "weak_same_dir x idle x alive -> healthy unlinked", source: "weak_same_dir", sessionMode: "idle", runKind: "alive", expectedState: "healthy", expectLinked: false },
      { name: "weak_same_dir x input x alive -> waiting_input unlinked", source: "weak_same_dir", sessionMode: "input", runKind: "alive", expectedState: "healthy", expectedReason: "waiting_input", expectLinked: false },
      { name: "weak_same_dir x error x alive -> interrupted unlinked", source: "weak_same_dir", sessionMode: "error", runKind: "alive", expectedState: "interrupted", expectedReason: "turn_error", expectLinked: false },

      // 8. non_agy_bg (e.g. helper.py -> stays background_waiting with agyRun: null)
      { name: "non_agy_bg x complete x alive -> background_waiting unlinked", source: "non_agy_bg", sessionMode: "complete_waiting", runKind: "alive", expectedState: "background_waiting", expectLinked: false },
    ];

    cases.forEach((tc, idx) => {
      clearHealthMonitorState();
      const folder = `C:\\work\\matrix-ws-${idx}`;
      const otherFolder = `C:\\work\\matrix-other-${idx}`;
      const runId = `agy-mtx-${String(idx).padStart(2, "0")}-${tc.runKind}`;
      const originCwd =
        tc.source === "scratch_uuid"
          ? `D:\\MockHome\\.copilot\\chats\\${scratchUuid}`
          : tc.source === "tool_input_cross_folder" || tc.source === "turn_text_prose_cross_folder"
            ? otherFolder
            : folder;
      const runCwd = tc.source === "scratch_uuid" ? path.join(runsDir, runId, "workspace") : originCwd;
      createMatrixRun(runId, tc.runKind, originCwd, runCwd, 15);
      const runs = scanRecentAgyRuns(tNow, 32, { runsDir, checkPid }).filter((r) => r.runId === runId);

      const isScratch = tc.source === "scratch_uuid";
      const isIdle = tc.sessionMode === "idle";
      const isInput = tc.sessionMode === "input";
      const isError = tc.sessionMode === "error";
      const isComplete = tc.sessionMode === "complete_waiting" || isIdle;
      const isProseOnly =
        tc.source === "turn_text_prose_same_folder" || tc.source === "turn_text_prose_cross_folder";
      const bgWork =
        tc.source === "bg_explicit"
          ? [{ id: "sh:1", kind: "shell", label: "agy", command: `python agy-runner.py run --run-id ${runId} --cwd ${folder}`, startedAt: new Date(tNow - 16 * 60_000).toISOString() }]
          : tc.source === "bg_dir"
            ? [{ id: "sh:1", kind: "shell", label: "agy", command: `python agy-runner.py run --brief-file b.md --cwd ${folder}`, startedAt: new Date(tNow - 16 * 60_000).toISOString() }]
            : tc.source === "non_agy_bg"
              ? [{ id: "sh:helper", kind: "shell", label: "Helper", command: "py -3.13 helper.py ask --prompt-file q.txt", startedAt: new Date(tNow - 16 * 60_000).toISOString() }]
              : [];

      const detail: SessionDetail = {
        resource: isScratch ? `ahp-session:/${scratchUuid}` : `ahp-session:/mtx-sess-${idx}`,
        chatUri: `ahp-chat:/mtx-c-${idx}`,
        defaultChat: `ahp-chat:/mtx-c-${idx}`,
        title: tc.name,
        provider: "copilotcli",
        status: isInput
          ? SessionStatus.InputNeeded
          : isError
            ? SessionStatus.Error
            : isIdle
              ? SessionStatus.Idle
              : SessionStatus.InProgress,
        statusKey: isInput ? "input" : isError ? "error" : isIdle ? "idle" : "running",
        statusLabel: isInput ? "input" : isError ? "error" : isIdle ? "idle" : "running",
        folder: isScratch ? "(workspaceless)" : folder,
        folderName: isScratch ? null : pathBasenameCrossPlatform(folder),
        workspaceless: isScratch,
        model: "gpt-4.1",
        createdAt: new Date(tNow - 30 * 60_000).toISOString(),
        modifiedAt: new Date(isIdle ? tNow - 14 * 60_000 : tNow - 16 * 60_000).toISOString(),
        chats: [],
        inputNeeded: isInput
          ? [{ id: `in-${idx}`, kind: "chatInput", chatUri: `ahp-chat:/mtx-c-${idx}`, label: "请确认" }]
          : [],
        pendingMessages: [],
        backgroundWork: bgWork,
        turns: [
          {
            id: `t-mtx-${idx}`,
            turnNumber: 1,
            startedAt: new Date(tNow - 16 * 60_000).toISOString(),
            userText: "run task",
            model: "gpt-4.1",
            toolCalls:
              tc.sessionMode === "running_server_tool"
                ? [{ id: "tc-srv", name: "powershell", displayName: "PowerShell", arg: "cargo build", status: "running", contributorKind: "server" }]
                : [],
            agyRunIds: tc.source === "tool_input_valid" || tc.source === "tool_input_cross_folder" ? [runId] : undefined,
            assistantParts: isProseOnly ? [`报告中提到了运行 ID: ${runId}`] : [],
            finalAssistantText: isProseOnly ? `报告中提到了运行 ID: ${runId}` : "",
            inputRequests: [],
            errors: isError ? ["Turn failed"] : [],
            state: isError ? "error" : isComplete ? "complete" : "running",
          },
        ],
        totalTurns: 1,
        turnOffset: 0,
        source: "ahp",
        activity: null,
      };

      const h = evaluateDetailHealth(detail, { nowMs: tNow, agyRuns: runs, agyRunsDir: runsDir, agyCheckPid: checkPid });
      assert.equal(h.state, tc.expectedState, `[matrix #${idx}: ${tc.name}] expected state=${tc.expectedState}, got ${h.state} (reason=${h.reasonCode}, agy=${h.agyRun?.runId}/${h.agyRun?.matchConfidence}/${h.agyRun?.matchReason})`);
      if (tc.expectedReason) {
        assert.equal(h.reasonCode, tc.expectedReason, `[matrix #${idx}: ${tc.name}] expected reasonCode=${tc.expectedReason}, got ${h.reasonCode}`);
      }
      if (tc.expectLinked) {
        assert.equal(h.agyRun?.runId, runId, `[matrix #${idx}: ${tc.name}] expected linked runId=${runId}`);
        if (tc.expectedConfidence) {
          assert.equal(h.agyRun?.matchConfidence, tc.expectedConfidence, `[matrix #${idx}: ${tc.name}] expected confidence=${tc.expectedConfidence}`);
        }
      } else {
        assert.equal(h.agyRun ?? null, null, `[matrix #${idx}: ${tc.name}] expected agyRun=null, got ${h.agyRun?.runId}`);
      }
    });
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
  }
});


test("delegated runs integration degrades gracefully without error when VSC_DELEGATED_RUNS_DIR is off or missing", async () => {
  clearHealthMonitorState();
  const prevDel = process.env.VSC_DELEGATED_RUNS_DIR;
  try {
    process.env.VSC_DELEGATED_RUNS_DIR = "off";
    assert.deepEqual(scanRecentAgyRuns(Date.now()), []);
    const resOff = await handleGetAgyRunProgress({ runId: "demo-run-001" });
    assert.equal(resOff.found, false);
    assert.equal(resOff.run, null);

    process.env.VSC_DELEGATED_RUNS_DIR = path.join(os.tmpdir(), "nonexistent-delegated-runs-dir-99999");
    assert.deepEqual(scanRecentAgyRuns(Date.now()), []);
    const resMissing = await handleGetAgyRunProgress({ runId: "demo-run-001" });
    assert.equal(resMissing.found, false);
    assert.equal(resMissing.run, null);

    // Invalid traversal runId still fails closed even when disabled
    process.env.VSC_DELEGATED_RUNS_DIR = "off";
    await assert.rejects(() => handleGetAgyRunProgress({ runId: "../escape" }), /INVALID_RUN_ID|非法/);
  } finally {
    clearHealthMonitorState();
    if (prevDel === undefined) delete process.env.VSC_DELEGATED_RUNS_DIR;
    else process.env.VSC_DELEGATED_RUNS_DIR = prevDel;
  }
});

test("sanitizePushStatus python_missing ordering, neutral backgroundWork label classification, and ^prefix blockedModels parity", () => {
  // M-1: skipped:python not found maps to skipped:python_missing (not skipped:helper_missing)
  assert.equal(sanitizePushStatus("skipped:python not found"), "skipped:python_missing");
  assert.equal(sanitizePushStatus("skipped:Python runtime unavailable"), "skipped:python_missing");
  assert.equal(sanitizePushStatus("skipped:push helper not configured"), "skipped:helper_missing");
  assert.equal(sanitizePushStatus("skipped:push-helper.mjs not found"), "skipped:helper_missing");
  assert.equal(sanitizePushStatus("skipped:rate_limited"), "skipped:other");

  // M-2: classifyBackgroundWorkAgy has no hardcoded private helper names; commandless unknown labels stay "unknown"
  assert.equal(
    classifyBackgroundWorkAgy({ id: "bw-1", kind: "shell", label: "External Helper", command: "" }),
    "unknown",
  );
  assert.equal(
    classifyBackgroundWorkAgy({ id: "bw-2", kind: "shell", label: "External Helper", command: "py -3.13 helper.py ask --prompt-file q.txt" }),
    "non_agy",
  );
  assert.equal(
    classifyBackgroundWorkAgy({ id: "bw-3", kind: "shell", label: "Antigravity", command: "" }),
    "agy",
  );
  const prevLauncher = process.env.VSC_DELEGATED_LAUNCHER;
  try {
    process.env.VSC_DELEGATED_LAUNCHER = "custom-delegate.py";
    assert.equal(
      classifyBackgroundWorkAgy({ id: "bw-4", kind: "shell", label: "custom-delegate", command: "" }),
      "agy",
    );
    assert.equal(
      classifyBackgroundWorkAgy({ id: "bw-5", kind: "shell", label: "Task", command: "python custom-delegate.py run --run-id demo-01" }),
      "agy",
    );
    assert.equal(
      classifyBackgroundWorkAgy({ id: "bw-6", kind: "shell", label: "Task", command: "python custom-delegate.py progress demo-01" }),
      "non_agy",
    );
  } finally {
    if (prevLauncher === undefined) delete process.env.VSC_DELEGATED_LAUNCHER;
    else process.env.VSC_DELEGATED_LAUNCHER = prevLauncher;
  }

  // L-1a: shared isPolicyBlockedModelId supports ^prefix rules in parity with server protocol.mjs
  assert.equal(isPolicyBlockedModelId("auto", ["^auto"]), true);
  assert.equal(isPolicyBlockedModelId("auto-router", ["^auto"]), true);
  assert.equal(isPolicyBlockedModelId("claude-auto-coder", ["^auto"], "Claude Auto Coder"), false);
  assert.equal(isPolicyBlockedModelId("gpt-4.1", ["^auto"], "Auto Router"), true);
});

test("cross-platform path helpers and simulated win32/darwin/linux state & user-data resolution work consistently", () => {
  // 1. pathBasenameCrossPlatform handles both Windows backslashes and POSIX forward slashes on any host OS
  assert.equal(pathBasenameCrossPlatform("D:\\Projects\\demo\\paseo-vscode-bridge"), "paseo-vscode-bridge");
  assert.equal(pathBasenameCrossPlatform("C:\\w\\beta\\"), "beta");
  assert.equal(pathBasenameCrossPlatform("\\\\fileserver\\share\\repo-name\\"), "repo-name");
  assert.equal(pathBasenameCrossPlatform("/workspace/demo/paseo-vscode-bridge/"), "paseo-vscode-bridge");
  assert.equal(pathBasenameCrossPlatform("C:\\"), "C:\\");
  assert.equal(pathBasenameCrossPlatform("/"), "/");
  assert.equal(pathBasenameCrossPlatform(""), "");

  // 2. mapSessionDetail computes folderName accurately for both Windows and POSIX paths
  const baseRaw = {
    resource: "ahp-session:/11111111-0000-0000-0000-000000000001",
    defaultChat: null,
    chatUri: null,
    title: "Cross-Platform Folder Detail",
    provider: "copilotcli",
    status: SessionStatus.Idle,
    statusLabel: "idle",
    workspaceless: false,
    model: "claude-sonnet-4.5",
    modifiedAt: "2026-11-29T00:00:00Z",
    createdAt: "2026-11-29T00:00:00Z",
    chats: [],
    activeClients: [],
    inputNeeded: [],
    pendingMessages: [],
    backgroundWork: [],
    turns: [],
    totalTurns: 0,
    turnOffset: 0,
    source: "ahp",
  };
  assert.equal(mapSessionDetail({ ...baseRaw, folder: "D:\\Projects\\demo\\win-repo\\" }).folderName, "win-repo");
  assert.equal(mapSessionDetail({ ...baseRaw, folder: "/workspace/demo/posix-repo/" }).folderName, "posix-repo");

  // 3. Simulated process.platform resolution for defaultUserDataDir, getStateDir, getDelegatedRunsDir, and getDelegatedLaunchers
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, "platform");
  const prevStateEnv = process.env.VSC_BRIDGE_STATE_DIR;
  const prevUserDataEnv = process.env.VSC_BRIDGE_USER_DATA_DIR;
  const prevRunsEnv = process.env.VSC_DELEGATED_RUNS_DIR;
  const prevAgyEnv = process.env.AGY_RUN_STATE_DIR;
  const prevLauncherEnv = process.env.VSC_DELEGATED_LAUNCHER;
  const prevHome = process.env.HOME;
  const prevXdgConfig = process.env.XDG_CONFIG_HOME;
  const prevXdgState = process.env.XDG_STATE_HOME;
  const prevAppData = process.env.APPDATA;
  const prevLocalAppData = process.env.LOCALAPPDATA;

  try {
    delete process.env.VSC_BRIDGE_STATE_DIR;
    delete process.env.VSC_BRIDGE_USER_DATA_DIR;
    delete process.env.VSC_DELEGATED_RUNS_DIR;
    delete process.env.AGY_RUN_STATE_DIR;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_STATE_HOME;
    process.env.HOME = "/workspace/mock-home";
    process.env.APPDATA = "C:\\MockAppData\\Roaming";
    process.env.LOCALAPPDATA = "C:\\MockAppData\\Local";
    process.env.VSC_DELEGATED_LAUNCHER = "C:\\tools\\win-runner.py,/opt/bin/posix-runner.sh";

    for (const simulated of ["linux", "darwin", "win32"] as const) {
      Object.defineProperty(process, "platform", { value: simulated, configurable: true });
      assert.deepEqual(getDelegatedLaunchers({}), ["win-runner.py", "posix-runner.sh"]);
      assert.equal(normalizeDirKey("C:\\Work\\Alpha\\"), "c:/work/alpha");
      assert.equal(normalizeDirKey("file:///c%3A/work/alpha"), "c:/work/alpha");

      if (simulated === "linux") {
        assert.equal(defaultUserDataDir(), "/workspace/mock-home/.config/Code");
        assert.equal(getStateDir(), "/workspace/mock-home/.local/state/vscode-chat-bridge");
        assert.equal(getDelegatedRunsDir({}), "/workspace/mock-home/.local/state/agy-run/runs");
        assert.notEqual(normalizeDirKey("/workspace/CaseTest"), normalizeDirKey("/workspace/casetest"));
      } else if (simulated === "darwin") {
        assert.equal(defaultUserDataDir(), "/workspace/mock-home/Library/Application Support/Code");
        assert.equal(getStateDir(), "/workspace/mock-home/.local/state/vscode-chat-bridge");
        assert.equal(getDelegatedRunsDir({}), "/workspace/mock-home/.local/state/agy-run/runs");
      } else {
        assert.equal(defaultUserDataDir(), "C:\\MockAppData\\Roaming\\Code");
        assert.equal(getStateDir(), "C:\\MockAppData\\Local\\vscode-chat-bridge");
        assert.equal(getDelegatedRunsDir({}), "C:\\MockAppData\\Local\\agy-run\\runs");
      }
    }
  } finally {
    if (origPlatformDesc) Object.defineProperty(process, "platform", origPlatformDesc);
    if (prevStateEnv === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevStateEnv;
    if (prevUserDataEnv === undefined) delete process.env.VSC_BRIDGE_USER_DATA_DIR;
    else process.env.VSC_BRIDGE_USER_DATA_DIR = prevUserDataEnv;
    if (prevRunsEnv === undefined) delete process.env.VSC_DELEGATED_RUNS_DIR;
    else process.env.VSC_DELEGATED_RUNS_DIR = prevRunsEnv;
    if (prevAgyEnv === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgyEnv;
    if (prevLauncherEnv === undefined) delete process.env.VSC_DELEGATED_LAUNCHER;
    else process.env.VSC_DELEGATED_LAUNCHER = prevLauncherEnv;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdgState;
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
  }
});

test("handleChatWatch debounces authoritative resync across sub-180ms bursts so fast Linux timers never clobber a newer live input request", async () => {
  clearHealthMonitorState();
  const prevDisableInput = process.env.VSC_DISABLE_INPUT_PUSH;
  const prevDisableStall = process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_INPUT_PUSH;
  process.env.VSC_DISABLE_STALL_PUSH = "1";

  const nowMs = Date.parse("2026-11-29T04:00:00Z");
  let nextHandleId = 1;
  const timers = new Map<number, { dueMs: number; fn: () => void }>();
  const fakeSetTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextHandleId++;
    timers.set(id, { dueMs: nowMs + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const fakeClearTimer = (h: ReturnType<typeof setTimeout>) => {
    timers.delete(h as unknown as number);
  };

  let pushCalls = 0;
  const restoreTransport = setPhonePushTransport(() => {
    pushCalls += 1;
    return { ok: false, status: "failed:sub180ms-burst" };
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-resync-burst-"));
  const entriesDir = path.join(tmp, "entries");
  fs.mkdirSync(entriesDir);
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-resync-burst-${crypto.randomUUID()}`
      : path.join(tmp, "burst.sock");
  const token = "burst-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "burst-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  let hostStatus = SessionStatus.InProgress;
  let hostInputNeeded: Array<Record<string, unknown>> = [];
  let subscribeCalls = 0;
  const apiRef: { current: MockClientApi | null } = { current: null };

  const server = createMockAhpServer(token, (api) => {
    apiRef.current = api;
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: "ahp-session:/burst-1",
                  defaultChat: "ahp-chat:/burst-c1",
                  provider: "copilotcli",
                  title: "Resync Burst Session",
                  status: hostStatus,
                  modifiedAt: new Date(nowMs).toISOString(),
                  chats: [{ resource: "ahp-chat:/burst-c1", title: "Main", status: hostStatus }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        subscribeCalls += 1;
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Resync Burst Session",
                    status: hostStatus,
                    defaultChat: "ahp-chat:/burst-c1",
                    chats: [{ resource: "ahp-chat:/burst-c1", title: "Main", status: hostStatus }],
                    inputNeeded: hostInputNeeded,
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: hostStatus,
                    turns: [],
                    activeTurn: { id: "t-burst-1", startedAt: new Date(nowMs).toISOString(), message: { text: "go" }, responseParts: [] },
                  },
                },
              },
            }),
          );
        }
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  const abort = new AbortController();
  const watchPromise = handleChatWatch(
    { sessionUri: "ahp-session:/burst-1", maxTurns: 5, nonce: 0 },
    { paseo: {} as never, signal: abort.signal, push: async () => {} },
    {
      endpointOptions: { entriesDir },
      healthTickMs: 60_000,
      inputRetryDelayMs: 30_000,
      inputMaxAttempts: 3,
      now: () => nowMs,
      setTimer: fakeSetTimer,
      clearTimer: fakeClearTimer,
    },
  );

  try {
    await new Promise((r) => setTimeout(r, 50));
    const initialSubscribes = subscribeCalls;

    // 1. Input #1 arrives & resolves -> schedules 180ms authoritative resync at T=0
    apiRef.current?.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: "ahp-chat:/burst-c1",
          action: {
            type: ActionType.ChatInputRequested,
            turnId: "t-burst-1",
            request: { id: "b-req-1", questions: [{ id: "q1", kind: "text", message: "first?" }] },
          },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    apiRef.current?.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: "ahp-chat:/burst-c1",
          action: { type: ActionType.ChatInputCompleted, requestId: "b-req-1" },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 120));

    // 2. At ~T=120ms (<180ms!), Input #2 arrives -> must debounce the pending resync by a full 180ms!
    const req2 = { id: "b-req-2", questions: [{ id: "q1", kind: "text", message: "second?" }] };
    hostStatus = SessionStatus.InputNeeded;
    hostInputNeeded = [{ id: "chatInput:ahp-chat:/burst-c1:b-req-2", kind: "chatInput", chat: "ahp-chat:/burst-c1", request: req2 }];
    apiRef.current?.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: "ahp-chat:/burst-c1",
          action: {
            type: ActionType.ChatInputRequested,
            turnId: "t-burst-1",
            request: req2,
          },
        },
      }),
    );
    // Sleep 90ms (total ~210ms > original 180ms, but only 90ms since Input #2!)
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(subscribeCalls, initialSubscribes, "resync must be debounced past new live mutations");
    assert.equal(timers.size, 1, "input retry timer must remain armed across original 180ms mark");

    // Sleep another 140ms so the debounced resync actually executes and settles
    await new Promise((r) => setTimeout(r, 140));
    assert.ok(subscribeCalls > initialSubscribes, "debounced resync eventually runs after quiet window");
    assert.equal(timers.size, 1, "input retry timer stays armed after authoritative resync settles");
    assert.equal(pushCalls, 2, "no duplicate push emitted by authoritative resync");
  } finally {
    abort.abort();
    await watchPromise.catch(() => {});
    restoreTransport();
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDisableInput === undefined) delete process.env.VSC_DISABLE_INPUT_PUSH;
    else process.env.VSC_DISABLE_INPUT_PUSH = prevDisableInput;
    if (prevDisableStall === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisableStall;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Mobile UI Fix #1 server regression: applyAhpActionToDetail suppresses no-op notifications without mutating modifiedAt, and handleChatWatch deduplicates semantically identical snapshots", async () => {
  const sessionUri = "ahp-session:/fix1-server-dedup";
  const chatUri = "ahp-chat:/fix1-server-dedup-c1";
  const baseModified = "2026-11-29T01:00:00.000Z";
  const baseDetail: SessionDetail = {
    resource: sessionUri,
    defaultChat: chatUri,
    chatUri,
    title: "服务端去重测试",
    provider: "copilotcli",
    status: SessionStatus.InputNeeded,
    statusKey: "input",
    statusLabel: "input",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.5",
    createdAt: "2026-11-29T00:55:00.000Z",
    modifiedAt: baseModified,
    chats: [
      {
        resource: chatUri,
        title: "主对话",
        status: SessionStatus.InputNeeded,
        statusKey: "input",
        statusLabel: "input",
        modifiedAt: baseModified,
        isDefault: true,
      },
    ],
    inputNeeded: [
      describeInputNeeded(
        {
          id: "in-dedup-1",
          kind: "chatInput",
          chat: chatUri,
          requestId: "in-dedup-1",
          label: "请回答",
        },
        chatUri,
      ),
    ],
    pendingMessages: [],
    turns: [
      {
        id: "turn-d1",
        turnNumber: 1,
        startedAt: "2026-11-29T00:58:00.000Z",
        userText: "检查状态",
        model: "claude-opus-4.5",
        toolCalls: [],
        assistantParts: [],
        finalAssistantText: "等待用户确认。",
        inputRequests: [],
        errors: [],
        state: "complete",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
  };

  // 1. Repeated identical SessionTitleChanged, SessionActivityChanged, ChatActivityChanged, SessionChatUpdated, SessionInputNeededSet must return outcome.changed=false and preserve exact reference & modifiedAt
  const noopActions: Array<{ channel: string; action: { type: string; [key: string]: unknown } }> = [
    { channel: sessionUri, action: { type: ActionType.SessionTitleChanged, title: "服务端去重测试" } },
    { channel: sessionUri, action: { type: ActionType.SessionActivityChanged, activity: null } },
    { channel: chatUri, action: { type: ActionType.ChatActivityChanged, activity: null } },
    {
      channel: sessionUri,
      action: {
        type: ActionType.SessionChatUpdated,
        summary: {
          resource: chatUri,
          title: "主对话",
          status: SessionStatus.InputNeeded,
          modifiedAt: baseModified,
        },
      },
    },
    {
      channel: sessionUri,
      action: {
        type: ActionType.SessionInputNeededSet,
        request: {
          id: "in-dedup-1",
          kind: "chatInput",
          chat: chatUri,
          requestId: "in-dedup-1",
          label: "请回答",
        },
      },
    },
  ];
  for (const env of noopActions) {
    const res = applyAhpActionToDetail(baseDetail, env);
    assert.equal(res.outcome.changed, false, `no-op action ${String(env.action.type)} must return outcome.changed=false`);
    assert.equal(res.detail, baseDetail, `no-op action ${String(env.action.type)} must preserve exact detail reference`);
    assert.equal(res.detail.modifiedAt, baseModified, `no-op action ${String(env.action.type)} must not overwrite modifiedAt`);
  }

  // 2. Real status/chat change still sets outcome.changed=true and updates detail
  const realChange = applyAhpActionToDetail(baseDetail, {
    channel: sessionUri,
    action: {
      type: ActionType.SessionChatUpdated,
      summary: {
        resource: chatUri,
        title: "主对话",
        status: SessionStatus.InProgress,
        modifiedAt: "2026-11-29T01:02:00.000Z",
      },
    },
  });
  assert.equal(realChange.outcome.changed, true);
  assert.equal(realChange.detail.chats[0]?.statusKey, "running");

  // 3. End-to-end handleChatWatch suppresses duplicate snapshots on repeated no-op AHP notifications over mock named-pipe server
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix1-dedup-"));
  const entriesDir = path.join(tmp, "endpoints");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-fix1-dedup-${crypto.randomUUID()}`
      : path.join(tmp, "ahp.sock");
  const token = "mock-token-fix1";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "mock-fix1",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const clientRef: { current: MockClientApi | null } = { current: null };
  const server = createMockAhpServer(token, (api) => {
    clientRef.current = api;
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [{ resource: ROOT_CHANNEL, fromSeq: 1, state: { agents: [] } }] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: sessionUri,
                  defaultChat: chatUri,
                  provider: "copilotcli",
                  title: "服务端去重测试",
                  status: SessionStatus.InputNeeded,
                  workingDirectories: [],
                  modifiedAt: baseModified,
                  chats: [{ resource: chatUri, title: "主对话", status: SessionStatus.InputNeeded, modifiedAt: baseModified }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const channel = String(msg.params?.channel || "");
        if (channel.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: channel,
                  fromSeq: 1,
                  state: {
                    title: "服务端去重测试",
                    status: SessionStatus.InputNeeded,
                    defaultChat: chatUri,
                    chats: [{ resource: chatUri, title: "主对话", status: SessionStatus.InputNeeded, modifiedAt: baseModified }],
                    inputNeeded: [{ id: "in-dedup-1", kind: "chatInput", chat: chatUri, requestId: "in-dedup-1", label: "请回答" }],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: channel,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InputNeeded,
                    turns: [
                      {
                        id: "turn-d1",
                        startedAt: "2026-11-29T00:58:00.000Z",
                        request: { message: { text: "检查状态" } },
                        responseParts: [{ type: "markdown", content: "等待用户确认。" }],
                        state: "complete",
                      },
                    ],
                  },
                },
              },
            }),
          );
        }
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  const emitted: ChatWatchEvent[] = [];
  const abortController = new AbortController();
  try {
    const watchPromise = handleChatWatch(
      { sessionUri, chatUri, maxTurns: 10, nonce: 0 },
      {
        paseo: {} as never,
        signal: abortController.signal,
        push: async (ev) => {
          emitted.push(ChatWatchEventSchema.parse(ev));
        },
      },
    );

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(emitted.length, 1, "initial snapshot must emit once");

    // Emit repeated no-op AHP actions while waiting for user input -> ZERO duplicate snapshots!
    for (const env of noopActions) {
      clientRef.current?.sendText(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "action",
          params: env,
        }),
      );
    }
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(emitted.length, 1, "repeated no-op notifications must NOT emit duplicate snapshots");

    // Emit a genuine status/title change -> emits snapshot #2 immediately
    clientRef.current?.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: sessionUri,
          action: {
            type: ActionType.SessionTitleChanged,
            title: "服务端去重测试-已更新",
          },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(emitted.length, 2, "real title/state change must emit a new snapshot");
    if (emitted[1]?.type === "snapshot") {
      assert.equal(emitted[1].detail.title, "服务端去重测试-已更新");
    }

    abortController.abort();
    await watchPromise;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("Rework M2 & proactive server dedup regression: SessionActiveClientSet syncs activeClients, SessionActiveClientRemoved fails open on attached/stuck/running sessions, and SessionChatRemoved/healthFingerprint catch real transitions", async () => {
  const sessionUri = "ahp-session:/rework-m2-clients";
  const chatUri = "ahp-chat:/rework-m2-clients-c1";
  const subChatUri = "ahp-chat:/rework-m2-clients-sub1";
  const baseModified = "2026-11-29T02:00:00.000Z";

  const makeDetail = (overrides: Partial<SessionDetail> = {}): SessionDetail => ({
    resource: sessionUri,
    defaultChat: chatUri,
    chatUri,
    title: "客户端同步回归测试",
    provider: "copilotcli",
    status: SessionStatus.InProgress,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.5",
    createdAt: "2026-11-29T01:55:00.000Z",
    modifiedAt: baseModified,
    chats: [
      {
        resource: chatUri,
        title: "主对话",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        modifiedAt: baseModified,
        isDefault: true,
      },
      {
        resource: subChatUri,
        title: "子阶段 1",
        status: SessionStatus.Idle,
        statusKey: "idle",
        statusLabel: "idle",
        modifiedAt: baseModified,
        originKind: "tool",
        parentChat: chatUri,
      },
    ],
    activeClients: [],
    inputNeeded: [],
    pendingMessages: [],
    turns: [
      {
        id: "t-m2-1",
        turnNumber: 1,
        startedAt: "2026-11-29T01:58:00.000Z",
        userText: "排查客户端工具卡住",
        model: "claude-opus-4.5",
        toolCalls: [
          {
            id: "tc-client-1",
            name: "tool_search",
            displayName: "tool_search",
            arg: "query",
            status: "running",
            contributorKind: "client",
            contributorClientId: "desktop-c1",
          },
        ],
        assistantParts: [],
        finalAssistantText: "",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
    ...overrides,
  });

  // 1. Exact acceptance scenario: initial activeClients=[] -> SessionActiveClientSet adds desktop-c1 -> SessionActiveClientRemoved removes desktop-c1 with needsResync=true
  const d0 = makeDetail({ activeClients: [] });
  const rSet1 = applyAhpActionToDetail(d0, {
    channel: sessionUri,
    action: {
      type: ActionType.SessionActiveClientSet,
      client: { clientId: "desktop-c1", tools: [{ name: "tool_search" }] },
    },
  });
  assert.equal(rSet1.outcome.changed, true);
  assert.equal(rSet1.outcome.immediate, true);
  assert.deepEqual(rSet1.detail.activeClients, [{ clientId: "desktop-c1", toolsCount: 1 }]);

  // Duplicate identical SessionActiveClientSet -> no-op (changed=false)
  const rSetDup = applyAhpActionToDetail(rSet1.detail, {
    channel: sessionUri,
    action: {
      type: ActionType.SessionActiveClientSet,
      client: { clientId: "desktop-c1", tools: [{ name: "tool_search" }] },
    },
  });
  assert.equal(rSetDup.outcome.changed, false);
  assert.equal(rSetDup.detail, rSet1.detail);

  // Tool count change -> updates activeClients
  const rSetUpdated = applyAhpActionToDetail(rSet1.detail, {
    channel: sessionUri,
    action: {
      type: ActionType.SessionActiveClientSet,
      client: { clientId: "desktop-c1", tools: [{ name: "tool_search" }, { name: "read_file" }] },
    },
  });
  assert.equal(rSetUpdated.outcome.changed, true);
  assert.deepEqual(rSetUpdated.detail.activeClients, [{ clientId: "desktop-c1", toolsCount: 2 }]);

  // Flat payload shape also supported
  const rSetFlat = applyAhpActionToDetail(rSetUpdated.detail, {
    channel: sessionUri,
    action: {
      type: ActionType.SessionActiveClientSet,
      clientId: "desktop-c2",
      toolsCount: 3,
    },
  });
  assert.equal(rSetFlat.outcome.changed, true);
  assert.equal(rSetFlat.detail.activeClients?.length, 2);

  // Unrecognized / missing clientId payload -> FAIL OPEN with needsResync=true (never swallow)
  const rSetUnknown = applyAhpActionToDetail(rSetFlat.detail, {
    channel: sessionUri,
    action: { type: ActionType.SessionActiveClientSet },
  });
  assert.equal(rSetUnknown.outcome.changed, true);
  assert.equal(rSetUnknown.outcome.needsResync, true);

  // Removal of attached desktop-c1 -> updates activeClients AND sets needsResync=true
  const rRemAttached = applyAhpActionToDetail(rSetFlat.detail, {
    channel: sessionUri,
    action: { type: ActionType.SessionActiveClientRemoved, clientId: "desktop-c1" },
  });
  assert.equal(rRemAttached.outcome.changed, true);
  assert.equal(rRemAttached.outcome.immediate, true);
  assert.equal(rRemAttached.outcome.needsResync, true);
  assert.deepEqual(rRemAttached.detail.activeClients, [{ clientId: "desktop-c2", toolsCount: 3 }]);

  // 2. Fail-open fallback: even if activeClients=[] missed an attach, stuckClientId or running session NEVER swallows SessionActiveClientRemoved
  const dStuckMissedAttach = makeDetail({
    status: SessionStatus.Idle,
    statusKey: "idle",
    statusLabel: "idle",
    activeClients: [],
    turns: [],
    health: {
      state: "stalled_client_tool",
      label: "可能卡住（客户端工具无响应）",
      detail: "等待客户端 ghost-c1",
      reasonCode: "client_tool_stall",
      stuckClientId: "ghost-c1",
      stuckToolName: "tool_search",
    },
  });
  const rRemStuckFallback = applyAhpActionToDetail(dStuckMissedAttach, {
    channel: sessionUri,
    action: { type: ActionType.SessionActiveClientRemoved, clientId: "ghost-c1" },
  });
  assert.equal(rRemStuckFallback.outcome.changed, true, "stuckClientId match must fail open");
  assert.equal(rRemStuckFallback.outcome.needsResync, true);

  const dRunningMissedAttach = makeDetail({ activeClients: [], health: null });
  const rRemRunningFallback = applyAhpActionToDetail(dRunningMissedAttach, {
    channel: sessionUri,
    action: { type: ActionType.SessionActiveClientRemoved, clientId: "untracked-c9" },
  });
  assert.equal(rRemRunningFallback.outcome.changed, true, "running session must never swallow activeClientRemoved");
  assert.equal(rRemRunningFallback.outcome.needsResync, true);

  // Idle session with known empty activeClients and no stuck client -> safe no-op
  const dIdleUnrelated = makeDetail({
    status: SessionStatus.Idle,
    statusKey: "idle",
    statusLabel: "idle",
    activeClients: [],
    turns: [],
    health: null,
  });
  const rRemIdleNoop = applyAhpActionToDetail(dIdleUnrelated, {
    channel: sessionUri,
    action: { type: ActionType.SessionActiveClientRemoved, clientId: "unrelated-c0" },
  });
  assert.equal(rRemIdleNoop.outcome.changed, false);
  assert.equal(rRemIdleNoop.outcome.needsResync, false);

  // 3. Proactive audit: SessionChatRemoved & unknown session/activeClient* actions fail open cleanly
  const rChatRemoved = applyAhpActionToDetail(d0, {
    channel: sessionUri,
    action: { type: ActionType.SessionChatRemoved, chat: subChatUri },
  });
  assert.equal(rChatRemoved.outcome.changed, true);
  assert.equal(rChatRemoved.outcome.needsResync, true);
  assert.equal(rChatRemoved.detail.chats.some((c) => c.resource === subChatUri), false);

  const rFutureActiveClientAction = applyAhpActionToDetail(dIdleUnrelated, {
    channel: sessionUri,
    action: { type: "session/activeClientToolsChanged" },
  });
  assert.equal(rFutureActiveClientAction.outcome.changed, true);
  assert.equal(rFutureActiveClientAction.outcome.needsResync, true);

  // 4. End-to-end handleChatWatch over mock named-pipe AHP server:
  //    Initial snapshot activeClients=[], then SessionActiveClientSet attaches desktop-c1,
  //    then SessionActiveClientRemoved triggers authoritative resync and pushes updated snapshot!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-m2-clients-"));
  const entriesDir = path.join(tmp, "endpoints");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-m2-clients-${crypto.randomUUID()}`
      : path.join(tmp, "ahp.sock");
  const token = "mock-token-m2";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "mock-m2",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  let hostSessionSubCount = 0;
  let hostActiveClients: Array<{ clientId: string; tools: unknown[] }> = [];
  let hostTurnState = "running";
  const clientRef: { current: MockClientApi | null } = { current: null };
  const server = createMockAhpServer(token, (api) => {
    clientRef.current = api;
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [{ resource: ROOT_CHANNEL, fromSeq: 1, state: { agents: [] } }] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: sessionUri,
                  defaultChat: chatUri,
                  provider: "copilotcli",
                  title: "客户端同步回归测试",
                  status: hostTurnState === "running" ? SessionStatus.InProgress : SessionStatus.Idle,
                  workingDirectories: [],
                  modifiedAt: baseModified,
                  chats: [{ resource: chatUri, title: "主对话", status: SessionStatus.InProgress, modifiedAt: baseModified }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const channel = String(msg.params?.channel || "");
        if (channel.startsWith("ahp-session:")) {
          hostSessionSubCount += 1;
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: channel,
                  fromSeq: 1,
                  state: {
                    title: "客户端同步回归测试",
                    status: hostTurnState === "running" ? SessionStatus.InProgress : SessionStatus.Idle,
                    defaultChat: chatUri,
                    chats: [{ resource: chatUri, title: "主对话", status: SessionStatus.InProgress, modifiedAt: baseModified }],
                    activeClients: hostActiveClients,
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: channel,
                  fromSeq: 1,
                  state: {
                    status: hostTurnState === "running" ? SessionStatus.InProgress : SessionStatus.Idle,
                    turns: [
                      {
                        id: "t-m2-1",
                        startedAt: "2026-11-29T01:58:00.000Z",
                        request: { message: { text: "排查客户端工具卡住" } },
                        responseParts: [{ type: "markdown", content: hostTurnState === "complete" ? "已恢复并完成。" : "" }],
                        state: hostTurnState,
                      },
                    ],
                  },
                },
              },
            }),
          );
        }
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  const emitted: ChatWatchEvent[] = [];
  const abortController = new AbortController();
  try {
    const watchPromise = handleChatWatch(
      { sessionUri, chatUri, maxTurns: 10, nonce: 0 },
      {
        paseo: {} as never,
        signal: abortController.signal,
        push: async (ev) => {
          emitted.push(ChatWatchEventSchema.parse(ev));
        },
      },
    );

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(emitted.length, 1);
    assert.equal(hostSessionSubCount, 1);

    // Desktop VS Code attaches after initial mount
    hostActiveClients = [{ clientId: "desktop-late-1", tools: [{ name: "tool_search" }] }];
    clientRef.current?.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: sessionUri,
          action: {
            type: ActionType.SessionActiveClientSet,
            client: { clientId: "desktop-late-1", tools: [{ name: "tool_search" }] },
          },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(emitted.length, 2, "SessionActiveClientSet must emit updated activeClients");
    if (emitted[1]?.type === "snapshot") {
      assert.deepEqual(emitted[1].detail.activeClients, [{ clientId: "desktop-late-1", toolsCount: 1 }]);
    }

    // Desktop/CLI releases the client -> MUST trigger authoritative resync and push cleared state!
    hostActiveClients = [];
    hostTurnState = "complete";
    clientRef.current?.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: sessionUri,
          action: {
            type: ActionType.SessionActiveClientRemoved,
            clientId: "desktop-late-1",
          },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 340));
    assert.ok(hostSessionSubCount >= 2, "SessionActiveClientRemoved must trigger authoritative resync on host");
    const lastSnap = [...emitted].reverse().find((e) => e.type === "snapshot");
    assert.ok(lastSnap && lastSnap.type === "snapshot");
    assert.deepEqual(lastSnap.detail.activeClients, []);
    assert.equal(lastSnap.detail.statusKey, "idle");

    abortController.abort();
    await watchPromise;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});



test("Batch-2 C & D server reconciliation: applyAhpActionToDetail rejects rejectionReason with needsResync, preserves multiple steering IDs & IsArchived, matches kind on remove, avoids phantom turns, and handleSendFollowUp executes atomic replacePending", async () => {
  // 1. applyAhpActionToDetail: rejectionReason must NOT mutate pendingMessages and must request needsResync
  const baseDetail: SessionDetail = {
    resource: "ahp-session:/batch2-srv",
    defaultChat: "ahp-chat:/batch2-c1",
    chatUri: "ahp-chat:/batch2-c1",
    title: "Batch 2 Server Test",
    provider: "copilotcli",
    status: SessionStatus.InProgress | SessionStatus.IsArchived,
    statusKey: "running",
    statusLabel: "running",
    folder: "/tmp/proj",
    folderName: "proj",
    workspaceless: false,
    model: "claude-opus-4.5",
    createdAt: "2026-11-29T04:00:00Z",
    modifiedAt: "2026-11-29T04:00:00Z",
    source: "ahp",
    activity: null,
    totalTurns: 1,
    turnOffset: 0,
    chats: [],
    turns: [
      {
        id: "t1",
        turnNumber: 1,
        startedAt: "2026-11-29T04:00:00Z",
        userText: "hello",
        model: "claude-opus-4.5",
        finalAssistantText: "done",
        state: "complete",
        toolCalls: [],
        assistantParts: ["done"],
        reasoningParts: [],
        inputRequests: [],
        errors: [],
      },
    ],
    inputNeeded: [
      { id: "in-1", kind: "chatInput", label: "Confirm?", requestId: "req-1", chatUri: "ahp-chat:/batch2-c1" },
    ],
    pendingMessages: [
      { id: "q-1", kind: "queued", text: "item 1" },
      { id: "s-1", kind: "steering", text: "steer 1" },
    ],
    backgroundWork: [],
    activeClients: [],
  };

  const rejectedRes = applyAhpActionToDetail(baseDetail, {
    channel: "ahp-chat:/batch2-c1",
    action: {
      type: ActionType.ChatPendingMessageRemoved,
      id: "q-1",
      kind: "queued",
    },
    rejectionReason: "conflict",
  });
  assert.equal(rejectedRes.outcome.changed, false, "rejected action must never mutate local snapshot");
  assert.equal(rejectedRes.outcome.needsResync, true, "rejected action must trigger authoritative resync");
  assert.equal(rejectedRes.detail.pendingMessages?.length, 2);

  // 2. ChatPendingMessageSet with second steering ID must NOT overwrite s-1 (keyed by stable id, not kind!)
  const secondSteer = applyAhpActionToDetail(baseDetail, {
    channel: "ahp-chat:/batch2-c1",
    action: {
      type: ActionType.ChatPendingMessageSet,
      id: "s-2",
      kind: "steering",
      message: { text: "steer 2" },
    },
  });
  assert.equal(secondSteer.outcome.changed, true);
  assert.deepEqual(
    secondSteer.detail.pendingMessages?.map((pm) => `${pm.kind}:${pm.id}`),
    ["steering:s-2", "queued:q-1", "steering:s-1"],
  );

  // 3. ChatPendingMessageSet omitting `kind` defaults to "queued", and identical repeat is a no-op (changed: false)
  const omittedKind = applyAhpActionToDetail(secondSteer.detail, {
    channel: "ahp-chat:/batch2-c1",
    action: {
      type: ActionType.ChatPendingMessageSet,
      id: "q-2",
      message: { text: "queued 2" },
    },
  });
  assert.equal(omittedKind.outcome.changed, true);
  assert.equal(omittedKind.detail.pendingMessages?.find((pm) => pm.id === "q-2")?.kind, "queued");
  const repeatNoop = applyAhpActionToDetail(omittedKind.detail, {
    channel: "ahp-chat:/batch2-c1",
    action: {
      type: ActionType.ChatPendingMessageSet,
      id: "q-2",
      kind: "queued",
      message: { text: "queued 2" },
    },
  });
  assert.equal(repeatNoop.outcome.changed, false, "identical ChatPendingMessageSet must be no-op");

  // 4. ChatPendingMessageRemoved checks BOTH id and kind, and missing id returns changed: false
  const wrongKindRemove = applyAhpActionToDetail(omittedKind.detail, {
    channel: "ahp-chat:/batch2-c1",
    action: {
      type: ActionType.ChatPendingMessageRemoved,
      id: "q-1",
      kind: "steering",
    },
  });
  assert.equal(wrongKindRemove.outcome.changed, false, "mismatched kind must not remove queued item");
  assert.equal(wrongKindRemove.detail.pendingMessages?.length, 4);

  const validRemove = applyAhpActionToDetail(omittedKind.detail, {
    channel: "ahp-chat:/batch2-c1",
    action: {
      type: ActionType.ChatPendingMessageRemoved,
      id: "q-1",
      kind: "queued",
    },
  });
  assert.equal(validRemove.outcome.changed, true);
  assert.equal(validRemove.detail.pendingMessages?.length, 3);

  // 5. ChatInputCompleted on completed turn must NOT create a phantom running turn and preserves IsArchived bit
  const completedInput = applyAhpActionToDetail(baseDetail, {
    channel: "ahp-chat:/batch2-c1",
    action: {
      type: ActionType.ChatInputCompleted,
      requestId: "req-1",
    },
  });
  assert.equal(completedInput.detail.turns.length, 1, "must not invent a phantom running turn");
  assert.equal(completedInput.detail.turns[0].state, "complete");
  assert.equal(completedInput.detail.inputNeeded.length, 0);
  assert.ok((completedInput.detail.status & SessionStatus.IsArchived) !== 0, "IsArchived bit must be preserved");

  // 6. End-to-end handleSendFollowUp with atomic replacePending over mock AHP server
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-b2-replace-"));
  const entriesDir = path.join(tmp, "entries");
  fs.mkdirSync(entriesDir);
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-b2-replace-${crypto.randomUUID()}`
      : path.join(tmp, "b2-replace.sock");
  const token = "b2-replace-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "b2-replace-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  let hostQueued: Array<{ id: string; text: string }> = [
    { id: "q-orig-a", text: "old task A" },
    { id: "q-orig-b", text: "old task B" },
  ];
  const dispatchedActions: Array<{ type: string; id?: string; kind?: string }> = [];

  let clientId = "client-b2";
  let serverSeq = 1;
  const server = createMockAhpServer(token, (api) => {
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        clientId = String(msg.params?.clientId || "client-b2");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "1.2.0",
              serverSeq: 1,
              snapshots: [
                {
                  resource: ROOT_CHANNEL,
                  fromSeq: 1,
                  state: {
                    agents: [
                      {
                        provider: "copilotcli",
                        models: [{ id: "claude-opus-4.5", name: "Claude Opus 4.6", policyState: "enabled" }],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: "ahp-session:/b2-s1",
                  defaultChat: "ahp-chat:/b2-c1",
                  provider: "copilotcli",
                  title: "Replace Test",
                  status: SessionStatus.InProgress,
                  modifiedAt: "2026-11-29T05:00:00Z",
                  chats: [{ resource: "ahp-chat:/b2-c1", title: "Main", status: SessionStatus.InProgress }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Replace Test",
                    status: SessionStatus.InProgress,
                    defaultChat: "ahp-chat:/b2-c1",
                    chats: [{ resource: "ahp-chat:/b2-c1", title: "Main", status: SessionStatus.InProgress }],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Main",
                    status: SessionStatus.InProgress,
                    activeTurn: { id: "t-active", state: "running", userMessage: { text: "running" } },
                    turns: [],
                    queuedMessages: hostQueued.map((q) => ({ id: q.id, message: { text: q.text } })),
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "dispatchAction") {
        const action = (msg.params?.action ?? {}) as { type?: string; id?: string; kind?: string; message?: { text?: string } };
        dispatchedActions.push({ type: String(action.type || ""), id: action.id, kind: action.kind });
        if (action.type === ActionType.ChatPendingMessageSet && action.id) {
          hostQueued.push({ id: action.id, text: action.message?.text || "" });
        } else if (action.type === ActionType.ChatPendingMessageRemoved && action.id) {
          hostQueued = hostQueued.filter((q) => q.id !== action.id);
        }
        serverSeq += 1;
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: msg.params?.channel,
              seq: serverSeq,
              origin: { clientId, clientSeq: msg.params?.clientSeq },
              action: msg.params?.action,
            },
          }),
        );
      } else if (msg.method === "unsubscribe") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    const hashA = crypto.createHash("sha256").update("old task A", "utf8").digest("hex");
    const res1 = await handleSendFollowUp({
      requestId: "b2-req-replace-1",
      sessionUri: "ahp-session:/b2-s1",
      chatUri: "ahp-chat:/b2-c1",
      prompt: "updated task A",
      model: "claude-opus-4.5",
      mode: "queue",
      replacePending: {
        id: "q-orig-a",
        kind: "queued",
        expectedTextHash: hashA,
      },
    });
    assert.equal(res1.mode, "queued");
    assert.equal(res1.replacedPending?.status, "removed");
    assert.equal(res1.replacedPending?.removed, true);
    assert.equal(hostQueued.some((q) => q.id === "q-orig-a"), false, "original item must be removed atomically by server");
    assert.equal(hostQueued.length, 2, "queue size stays 2 (q-orig-b + updated task A) instead of duplicating to 3");

    // Duplicate retry with same requestId returns cached deduplicated result without re-dispatching
    const actionsBeforeDup = dispatchedActions.length;
    const res1Dup = await handleSendFollowUp({
      requestId: "b2-req-replace-1",
      sessionUri: "ahp-session:/b2-s1",
      chatUri: "ahp-chat:/b2-c1",
      prompt: "updated task A",
      model: "claude-opus-4.5",
      mode: "queue",
      replacePending: {
        id: "q-orig-a",
        kind: "queued",
        expectedTextHash: hashA,
      },
    });
    assert.equal(res1Dup.deduplicated, true);
    assert.equal(res1Dup.replacedPending?.status, "removed");
    assert.equal(dispatchedActions.length, actionsBeforeDup);

    // Submitting replacePending for an already-consumed item reports already_consumed safely
    const resConsumed = await handleSendFollowUp({
      requestId: "b2-req-replace-2",
      sessionUri: "ahp-session:/b2-s1",
      chatUri: "ahp-chat:/b2-c1",
      prompt: "retry consumed",
      model: "claude-opus-4.5",
      mode: "queue",
      replacePending: {
        id: "q-orig-a",
        kind: "queued",
        expectedTextHash: hashA,
      },
    });
    assert.equal(resConsumed.replacedPending?.status, "already_consumed");
    assert.equal(resConsumed.replacedPending?.removed, false);

    // Submitting replacePending with mismatched hash reports content_mismatch and keeps item untouched
    const resMismatch = await handleSendFollowUp({
      requestId: "b2-req-replace-3",
      sessionUri: "ahp-session:/b2-s1",
      chatUri: "ahp-chat:/b2-c1",
      prompt: "retry mismatch",
      model: "claude-opus-4.5",
      mode: "queue",
      replacePending: {
        id: "q-orig-b",
        kind: "queued",
        expectedTextHash: "0".repeat(64),
      },
    });
    assert.equal(resMismatch.replacedPending?.status, "content_mismatch");
    assert.equal(resMismatch.replacedPending?.removed, false);
    assert.equal(hostQueued.some((q) => q.id === "q-orig-b"), true, "mismatched item must remain untouched");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearServerDedupeState();
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});test("ui-state.json persistence & RPCs: reading positions, composer model/thinking preferences, LRU caps, prototype-key guard, corruption resilience, and compose options hydration", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-plugin-uistate-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-plugin-uistate-${crypto.randomUUID()}`
      : path.join(tmp, "uistate.sock");
  const token = "uistate-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "uistate-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const server = createMockAhpServer(token, (api) => {
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string };
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "1.2.0",
              serverSeq: 1,
              snapshots: [
                {
                  resource: ROOT_CHANNEL,
                  fromSeq: 1,
                  state: {
                    agents: [
                      {
                        provider: "copilotcli",
                        models: [
                          { id: "gpt-4.1", name: "GPT-4.1", policyState: "enabled", thinkingLevels: ["low", "high"], isDefault: true },
                          { id: "claude-opus-4.5", name: "Claude Opus", policyState: "enabled", thinkingLevels: ["medium", "max"] },
                          { id: "blocked-preview", name: "Blocked Preview", policyState: "enabled", thinkingLevels: [] },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { items: [] } }));
      }
    };
  });
  await new Promise<void>((resolve) => server.listen(pipePath, resolve));

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  try {
    // 1. Fresh state starts empty without errors
    const init = readUiStateWithStatus();
    assert.equal(init.ok, true);
    assert.deepEqual(init.state.readingPositions, {});
    assert.equal(init.state.lastComposerSelection, null);
    assert.deepEqual(init.state.thinkingByModel, {});

    // 2. Save reading position + explicit composer model/thinking via RPC
    const saved1 = await handleSaveUiState({
      readingPosition: {
        key: "ahp-session:/chat-a",
        position: {
          mode: "offset",
          offsetY: 640,
          contentHeight: 2400,
          layoutHeight: 600,
          headerCollapsed: true,
          maxTurns: 25,
          outputSig: "sig-1",
          updatedAt: "2026-11-29T12:00:00Z",
        },
      },
      lastComposerSelection: {
        model: "claude-opus-4.5",
        thinking: "max",
        updatedAt: "2026-11-29T12:00:01Z",
      },
      pinStateOverride: {
        sessionUri: "ahp-session:/chat-a",
        record: {
          isPinned: true,
          updatedAt: "2026-11-29T12:00:01Z",
        },
      },
    });
    assert.equal(saved1.saved, true);
    updateUiState({
      inputPushDelivery: {
        key: "ahp-session:/chat-a:turn-1:input:req-1",
        record: {
          delivery: "delivered",
          updatedAt: "2026-11-29T12:00:01Z",
        },
      },
    });

    const gotA = await handleGetUiState({ sessionKey: "ahp-session:/chat-a" });
    assert.equal(gotA.ok, true);
    assert.equal(gotA.readingPosition?.mode, "offset");
    assert.equal(gotA.readingPosition?.offsetY, 640);
    assert.equal(gotA.readingPosition?.maxTurns, 25);
    assert.equal(gotA.state.lastComposerSelection?.model, "claude-opus-4.5");
    assert.equal(gotA.state.lastComposerSelection?.thinking, "max");
    assert.equal(gotA.state.thinkingByModel["claude-opus-4.5"], "max");
    assert.equal(gotA.state.pinStateOverrides?.["ahp-session:/chat-a"]?.isPinned, true);
    assert.deepEqual(
      gotA.state.inputPushDeliveries?.["ahp-session:/chat-a:turn-1:input:req-1"],
      { delivery: "delivered", updatedAt: "2026-11-29T12:00:01Z" },
    );

    // 3. Explicit thinking: null ("默认档") clears model's remembered thinking while keeping model
    await handleSaveUiState({
      lastComposerSelection: {
        model: "claude-opus-4.5",
        thinking: null,
        updatedAt: "2026-11-29T12:00:02Z",
      },
    });
    const afterClearThink = readUiState();
    assert.equal(afterClearThink.lastComposerSelection?.model, "claude-opus-4.5");
    assert.equal(afterClearThink.lastComposerSelection?.thinking, null);
    assert.equal(afterClearThink.thinkingByModel["claude-opus-4.5"], null);

    // 4. handleGetComposeOptions hydrates ui-state preferences WITHOUT mutating config.json
    writeConfig({ blockedModels: ["blocked-preview"] });
    const opts = await handleGetComposeOptions({});
    assert.equal(opts.connected, true);
    assert.equal(opts.defaultModelConfigured, false);
    assert.equal(opts.lastComposerSelection?.model, "claude-opus-4.5");
    assert.equal(opts.lastComposerSelection?.thinking, null);
    assert.equal(opts.thinkingByModel?.["claude-opus-4.5"], null);
    assert.deepEqual(opts.blockedModels, ["blocked-preview"]);
    assert.equal(readConfig().defaultModel, undefined, "saving UI composer selection must NOT mutate config.json");

    // 5. Prototype-pollution keys are silently ignored; LRU caps bound readingPositions (200) and thinkingByModel (32)
    updateUiState({
      readingPosition: {
        key: "__proto__",
        position: { mode: "offset", offsetY: 100, contentHeight: 1000, layoutHeight: 600, updatedAt: "2026-11-29T12:00:03Z" },
      },
      thinkingForModel: { model: "constructor", thinking: "high" },
      pinStateOverride: {
        sessionUri: "__proto__",
        record: { isPinned: true, updatedAt: "2026-11-29T12:00:03Z" },
      },
    });
    const protoCheck = readUiState();
    assert.equal(Object.prototype.hasOwnProperty.call(protoCheck.readingPositions, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(protoCheck.thinkingByModel, "constructor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(protoCheck.pinStateOverrides, "__proto__"), false);

    for (let i = 0; i < 210; i += 1) {
      updateUiState({
        readingPosition: {
          key: `ahp-session:/cap-${i}`,
          position: {
            mode: "offset",
            offsetY: i * 10,
            contentHeight: 3000,
            layoutHeight: 600,
            updatedAt: new Date(Date.UTC(2026, 10, 29, 12, 0, i)).toISOString(),
          },
        },
      });
    }
    const cappedPos = readUiState();
    assert.equal(Object.keys(cappedPos.readingPositions).length, 200);
    assert.equal(cappedPos.readingPositions["ahp-session:/cap-209"]?.offsetY, 2090);
    assert.equal(cappedPos.readingPositions["ahp-session:/cap-0"], undefined);

    for (let i = 0; i < 40; i += 1) {
      updateUiState({ thinkingForModel: { model: `model-${i}`, thinking: "high" } });
    }
    const cappedThink = readUiState();
    assert.equal(Object.keys(cappedThink.thinkingByModel).length, 32);
    assert.equal(cappedThink.thinkingByModel["model-39"], "high");

    // 6. Corrupted ui-state.json fails closed without clobbering existing data, and recovers once repaired/removed
    fs.writeFileSync(getUiStatePath(), "{corrupt json", "utf8");
    const corrupt = await handleGetUiState({ sessionKey: "ahp-session:/cap-209" });
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.readingPosition, null);

    const refused = await handleSaveUiState({
      readingPosition: {
        key: "ahp-session:/recovered",
        position: { mode: "bottom", offsetY: 0, contentHeight: 1200, layoutHeight: 600, updatedAt: "2026-11-29T13:00:00Z" },
      },
    });
    assert.equal(refused.saved, false, "must refuse to overwrite corrupted ui-state.json");
    assert.equal(fs.readFileSync(getUiStatePath(), "utf8"), "{corrupt json");

    fs.rmSync(getUiStatePath(), { force: true });
    const recovered = await handleSaveUiState({
      readingPosition: {
        key: "ahp-session:/recovered",
        position: { mode: "bottom", offsetY: 0, contentHeight: 1200, layoutHeight: 600, updatedAt: "2026-11-29T13:00:00Z" },
      },
    });
    assert.equal(recovered.saved, true);
    assert.equal(readUiStateWithStatus().ok, true);
    assert.equal(readUiState().readingPositions["ahp-session:/recovered"]?.mode, "bottom");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearServerDedupeState();
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("False-stall regression: multi-stage --verify rollup, unmaterialized --run-id lock-wait guard, concurrent same-workspace chats, sdkSessionId mapping, turn superseding, and unknown metadata", async () => {
  clearHealthMonitorState();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-false-stall-fix-"));
  const runsDir = path.join(tmp, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmp;

  try {
    const tNow = Date.parse("2026-11-30T01:45:00.000Z");
    const sharedDir = "C:\\work\\shared-plugin-repo";
    const alivePids = new Set<number>([10017, 10024]);
    const checkPid = (pid: number) => alivePids.has(pid);

    const writeRunFixture = (
      id: string,
      meta: Record<string, unknown>,
      opts?: { progress?: Array<Record<string, unknown>>; summary?: Record<string, unknown>; rawSummaryText?: string },
    ) => {
      const dir = path.join(runsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "run_meta.json"), JSON.stringify({ run_id: id, ...meta }), "utf8");
      if (opts?.progress) {
        fs.writeFileSync(
          path.join(dir, "progress.jsonl"),
          opts.progress.map((p) => JSON.stringify(p)).join("\n") + "\n",
          "utf8",
        );
      }
      if (opts?.rawSummaryText !== undefined) {
        fs.writeFileSync(path.join(dir, "summary.json"), opts.rawSummaryText, "utf8");
      } else if (opts?.summary) {
        fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(opts.summary), "utf8");
      }
    };

    // 1. Exact reproduction of same-workspace peer `--verify` child stage (`-verify` ok/REJECT -> `-fix1` running)
    //    + lock-waiting session with unmaterialized explicit `--run-id`:
    //    Root `run-peer-17` started 65m ago; its own progress.jsonl stopped 33m ago when impl finished;
    //    child `run-peer-17-verify` finished `ok` 16m ago; child `run-peer-17-fix1` is actively running!
    //    (Uses legacy metadata WITHOUT parent_run_id on `-verify` to prove structural + explicit rollup both work.)
    const peerRootId = "run-peer-17";
    const peerVerifyId = "run-peer-17-verify";
    const peerFix1Id = "run-peer-17-fix1";
    const pendingLockRunId = "run-lock-wait-18";

    writeRunFixture(
      peerRootId,
      {
        pid: 10017,
        cwd: sharedDir,
        origin_cwd: sharedDir,
        started_at: new Date(tNow - 65 * 60_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      },
      {
        progress: [
          {
            seq: 12,
            ts: new Date(tNow - 33 * 60_000).toISOString(),
            elapsed_s: 1920,
            kind: "done",
            line: "[agy 32:00] impl stage finished",
            tool_steps: 14,
          },
        ],
      },
    );
    writeRunFixture(
      peerVerifyId,
      {
        pid: 99901,
        cwd: sharedDir,
        origin_cwd: sharedDir,
        started_at: new Date(tNow - 33 * 60_000 + 2_000).toISOString(),
        finished_at: new Date(tNow - 16 * 60_000).toISOString(),
        status: "ok",
      },
      {
        progress: [
          {
            seq: 5,
            ts: new Date(tNow - 16 * 60_000).toISOString(),
            elapsed_s: 1018,
            kind: "says",
            line: "VERDICT: REJECT (3 findings)",
            tool_steps: 6,
          },
        ],
        summary: {
          status: "ok",
          cwd: sharedDir,
          origin_cwd: sharedDir,
          started_at: new Date(tNow - 33 * 60_000 + 2_000).toISOString(),
          finished_at: new Date(tNow - 16 * 60_000).toISOString(),
          duration_s: 1018,
          tool_steps: 6,
        },
      },
    );
    writeRunFixture(
      peerFix1Id,
      {
        pid: 10024,
        parent_run_id: peerRootId,
        is_child_stage: true,
        stage: "fix1",
        cwd: sharedDir,
        origin_cwd: sharedDir,
        started_at: new Date(tNow - 16 * 60_000 + 3_000).toISOString(),
        status: "running",
      },
      {
        progress: [
          {
            seq: 9,
            ts: new Date(tNow - 8_000).toISOString(),
            elapsed_s: 949,
            kind: "heartbeat",
            line: "[agy 15:49] heartbeat active=edit_file",
            steps: 11,
            tool_steps: 5,
            active: "edit_file",
            active_detail: "chat-detail.tsx",
            since_last_event_s: 8,
          },
        ],
      },
    );

    const scanned = scanRecentAgyRuns(tNow, 12, { runsDir, checkPid });
    assert.equal(
      scanned.some((r) => r.runId === peerVerifyId || r.runId === peerFix1Id),
      false,
      "scanRecentAgyRuns must roll child stages into parent root run instead of exposing standalone -verify/-fix1 runs",
    );
    const rolledRoot = scanned.find((r) => r.runId === peerRootId);
    assert.ok(rolledRoot, "parent root run must be present in scanRecentAgyRuns");
    assert.equal(rolledRoot.alive, true);
    assert.equal(rolledRoot.healthState, "running");
    assert.equal(rolledRoot.activeStage, "fix1");
    assert.equal(rolledRoot.activeChildRunId, peerFix1Id);
    assert.equal(rolledRoot.toolSteps, 25, "cumulative toolSteps across impl + verify + fix1");
    assert.match(rolledRoot.lastLine || "", /\[fix1\]/);

    const progRoot = readAgyRunProgressById(peerRootId, { nowMs: tNow, runsDir, checkPid, maxEntries: 6 });
    assert.ok(progRoot);
    assert.equal(progRoot.alive, true);
    assert.equal(progRoot.activeStage, "fix1");
    assert.ok(progRoot.entries.some((e) => e.summary.includes("[verify]")));

    // SESSION_01 (modified more recently -> index 0 in list!) waits on workspace lock with explicit `--run-id run-lock-wait-18`
    const sess1Detail: SessionDetail = {
      resource: "ahp-session:/aaaa1111-1111-4111-8111-111111111111",
      chatUri: "copilot-chat:/aaaa1111-chat",
      defaultChat: "copilot-chat:/aaaa1111-chat",
      title: "Session 01 Lock Waiting",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: sharedDir,
      folderName: "shared-plugin-repo",
      workspaceless: false,
      model: "claude-opus-4.6",
      createdAt: new Date(tNow - 70 * 60_000).toISOString(),
      modifiedAt: new Date(tNow - 64 * 60_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:wait-lock",
          kind: "shell",
          label: "Queue delegated run after lock",
          command: `while (Test-Path lock) { Start-Sleep 5 }; python agy-runner.py run --run-id ${pendingLockRunId} --cwd "${sharedDir}"`,
          startedAt: new Date(tNow - 64 * 60_000).toISOString(),
        },
      ],
      turns: [
        {
          id: "t-s1",
          turnNumber: 7,
          startedAt: new Date(tNow - 64 * 60_000).toISOString(),
          userText: "Queue fix",
          model: "claude-opus-4.6",
          toolCalls: [],
          assistantParts: ["Waiting on workspace lock."],
          finalAssistantText: "Waiting on workspace lock.",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 7,
      turnOffset: 6,
      source: "ahp",
      activity: null,
    };

    const sess2Detail: SessionDetail = {
      ...sess1Detail,
      resource: "ahp-session:/bbbb2222-2222-4222-8222-222222222222",
      chatUri: "copilot-chat:/bbbb2222-chat",
      defaultChat: "copilot-chat:/bbbb2222-chat",
      title: "Session 02 Verify Owner",
      modifiedAt: new Date(tNow - 65 * 60_000).toISOString(),
      backgroundWork: [
        {
          id: "shell:peer-verify",
          kind: "shell",
          label: "Run with verify",
          command: `python agy-runner.py run --run-id ${peerRootId} --verify --cwd "${sharedDir}"`,
          startedAt: new Date(tNow - 65 * 60_000).toISOString(),
        },
      ],
    };

    // Evaluate SESSION_01 FIRST (cold cache, before SESSION_02 is evaluated!)
    const hSess1 = evaluateDetailHealth(sess1Detail, {
      nowMs: tNow,
      agyRuns: scanned,
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
      sameFolderActiveSessionCount: 2,
    });
    assert.equal(hSess1.state, "background_waiting", "lock-waiting explicit --run-id session must NEVER be marked stalled");
    assert.equal(hSess1.reasonCode, "background_work_waiting");
    assert.equal(hSess1.agyRun, null, "unmaterialized explicit --run-id must NOT fall through to peer run");
    assert.match(hSess1.detail || "", new RegExp(pendingLockRunId));

    const hSess2 = evaluateDetailHealth(sess2Detail, {
      nowMs: tNow,
      agyRuns: scanned,
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
      sameFolderActiveSessionCount: 2,
    });
    assert.equal(hSess2.state, "delegated_running");
    assert.equal(hSess2.agyRun?.runId, peerRootId);
    assert.equal(hSess2.agyRun?.activeStage, "fix1");
    assert.match(hSess2.detail || "", /阶段 fix1/);

    // Verify list-level SessionSummary output shapes through mapSessionSummariesWithClaims + reconcileListWeakAgyMatches
    const listMapped = reconcileListWeakAgyMatches(
      mapSessionSummariesWithClaims(
        [
          {
            index: 1,
            resource: sess1Detail.resource,
            defaultChat: sess1Detail.defaultChat!,
            title: sess1Detail.title,
            provider: "copilotcli",
            status: SessionStatus.InProgress,
            statusLabel: "running",
            active: true,
            folder: sharedDir,
            folderName: "shared-plugin-repo",
            workspaceless: false,
            workingDirectories: [sharedDir],
            chatCount: 1,
            chats: [],
            model: "claude-opus-4.6",
            external: false,
            createdAt: sess1Detail.createdAt ?? undefined,
            modifiedAt: sess1Detail.modifiedAt ?? undefined,
          },
          {
            index: 2,
            resource: sess2Detail.resource,
            defaultChat: sess2Detail.defaultChat!,
            title: sess2Detail.title,
            provider: "copilotcli",
            status: SessionStatus.InProgress,
            statusLabel: "running",
            active: true,
            folder: sharedDir,
            folderName: "shared-plugin-repo",
            workspaceless: false,
            workingDirectories: [sharedDir],
            chatCount: 1,
            chats: [],
            model: "claude-opus-4.6",
            external: false,
            createdAt: sess2Detail.createdAt ?? undefined,
            modifiedAt: sess2Detail.modifiedAt ?? undefined,
          },
        ],
        scanned,
        tNow,
      ),
      scanned,
      tNow,
    );
    assert.equal(listMapped[0].health?.state, "background_waiting");
    assert.equal(listMapped[0].health?.agyRun, null);
    assert.equal(listMapped[1].health?.state, "delegated_running");
    assert.equal(listMapped[1].health?.agyRun?.runId, peerRootId);

    // 2. Inter-stage handoff gap (`fix1` finishes ok, 5s before `verify2` spawns) -> root stays running, NEVER flickers to ended/stalled!
    alivePids.delete(10024);
    writeRunFixture(
      peerFix1Id,
      {
        pid: 10024,
        parent_run_id: peerRootId,
        is_child_stage: true,
        stage: "fix1",
        cwd: sharedDir,
        origin_cwd: sharedDir,
        started_at: new Date(tNow - 16 * 60_000 + 3_000).toISOString(),
        finished_at: new Date(tNow - 2_000).toISOString(),
        status: "ok",
      },
      {
        summary: {
          status: "ok",
          parent_run_id: peerRootId,
          is_child_stage: true,
          stage: "fix1",
          cwd: sharedDir,
          started_at: new Date(tNow - 16 * 60_000 + 3_000).toISOString(),
          finished_at: new Date(tNow - 2_000).toISOString(),
          duration_s: 955,
        },
      },
    );
    const handoffStatus = readAgyRunStatusById(peerRootId, { nowMs: tNow, runsDir, checkPid });
    assert.equal(handoffStatus?.alive, true, "root wrapper pidAlive during stage handoff keeps root alive");
    assert.equal(handoffStatus?.healthState, "running");

    // Once root writes its own summary.json AND pendingLockRunId materializes, SESSION_01 promotes to delegated_running
    // while SESSION_02 transitions to grace -> agy_finished_chat_stalled after stallMs!
    alivePids.delete(10017);
    alivePids.add(10018);
    writeRunFixture(
      peerRootId,
      {
        pid: 10017,
        cwd: sharedDir,
        origin_cwd: sharedDir,
        started_at: new Date(tNow - 65 * 60_000).toISOString(),
        finished_at: new Date(tNow).toISOString(),
        status: "ok",
      },
      {
        summary: {
          status: "ok",
          cwd: sharedDir,
          origin_cwd: sharedDir,
          started_at: new Date(tNow - 65 * 60_000).toISOString(),
          finished_at: new Date(tNow).toISOString(),
          duration_s: 3900,
        },
      },
    );
    writeRunFixture(
      pendingLockRunId,
      {
        pid: 10018,
        cwd: sharedDir,
        origin_cwd: sharedDir,
        started_at: new Date(tNow + 5_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      },
      {
        progress: [
          {
            seq: 1,
            ts: new Date(tNow + 10_000).toISOString(),
            elapsed_s: 5,
            kind: "heartbeat",
            line: "hb",
            since_last_event_s: 2,
          },
        ],
      },
    );
    const tAfterLock = tNow + 6 * 60_000;
    writeRunFixture(
      pendingLockRunId,
      {
        pid: 10018,
        cwd: sharedDir,
        origin_cwd: sharedDir,
        started_at: new Date(tNow + 5_000).toISOString(),
        status: "running",
        requested_model: "gemini-2.5-pro",
      },
      {
        progress: [
          {
            seq: 12,
            ts: new Date(tAfterLock - 5_000).toISOString(),
            elapsed_s: 350,
            kind: "heartbeat",
            line: "hb active",
            active: "run_command",
            since_last_event_s: 4,
          },
        ],
      },
    );
    const scannedAfter = scanRecentAgyRuns(tAfterLock, 12, { runsDir, checkPid });
    const hSess1Live = evaluateDetailHealth(sess1Detail, {
      nowMs: tAfterLock,
      agyRuns: scannedAfter,
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
      sameFolderActiveSessionCount: 2,
    });
    assert.equal(hSess1Live.state, "delegated_running");
    assert.equal(hSess1Live.agyRun?.runId, pendingLockRunId);

    const hSess2Stalled = evaluateDetailHealth(sess2Detail, {
      nowMs: tAfterLock,
      agyRuns: scannedAfter,
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
      sameFolderActiveSessionCount: 2,
    });
    assert.equal(hSess2Stalled.state, "stalled", "genuinely finished root run whose parent chat stalls >= 5m MUST still alert");
    assert.equal(hSess2Stalled.reasonCode, "agy_finished_chat_stalled");
    assert.equal(hSess2Stalled.agyRun?.runId, peerRootId);

    // 3. Two concurrent un-ID'd same-workspace chats: directory-only matches downgrade to weak, preventing false cross-chat stall
    clearHealthMonitorState();
    const finishedAutoRunId = "20261130-010000-abcdef";
    writeRunFixture(
      finishedAutoRunId,
      {
        pid: 99955,
        cwd: "C:\\work\\concurrent-dir",
        origin_cwd: "C:\\work\\concurrent-dir",
        started_at: new Date(tNow - 20 * 60_000).toISOString(),
        finished_at: new Date(tNow - 10 * 60_000).toISOString(),
        status: "ok",
      },
      {
        summary: {
          status: "ok",
          cwd: "C:\\work\\concurrent-dir",
          origin_cwd: "C:\\work\\concurrent-dir",
          started_at: new Date(tNow - 20 * 60_000).toISOString(),
          finished_at: new Date(tNow - 10 * 60_000).toISOString(),
          duration_s: 600,
        },
      },
    );
    const concurrentRuns = scanRecentAgyRuns(tNow, 12, { runsDir, checkPid });
    const unIdPeerDetail: SessionDetail = {
      ...sess1Detail,
      resource: "ahp-session:/00000000-0000-0000-0000-000000000033",
      folder: "C:\\work\\concurrent-dir",
      folderName: "concurrent-dir",
      backgroundWork: [
        {
          id: "shell:unid-a",
          kind: "shell",
          label: "Run auto task",
          command: `python agy-runner.py run --brief-file task.md --cwd "C:\\work\\concurrent-dir"`,
          startedAt: new Date(tNow - 21 * 60_000).toISOString(),
        },
      ],
    };
    const hAmbiguous = evaluateDetailHealth(unIdPeerDetail, {
      nowMs: tNow,
      agyRuns: concurrentRuns,
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
      sameFolderActiveSessionCount: 2,
    });
    assert.equal(
      hAmbiguous.state,
      "background_waiting",
      "ambiguous same-folder concurrent chats without --run-id must stay background_waiting rather than false-stalling on peer's finished run",
    );
    assert.equal(hAmbiguous.agyRun?.matchConfidence, "weak");
    assert.equal(hAmbiguous.agyRun?.matchReason, "ambiguous_same_folder");

    // 4. `ahp-session:/<ahpUuid>` <-> `agent-host.db` `sdkSessionId` mapping + foreign SDK UUID rejection
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = path.join(tmp, "agent-host.db");
    const ahpUuid = "00000000-0000-0000-0000-000000000044";
    const sdkUuid = "00000000-0000-0000-0000-000000000055";
    const foreignSdkUuid = "00000000-0000-0000-0000-000000000066";
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        "CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, chat_order INTEGER, parent_chat TEXT, provider_data TEXT, tombstoned INTEGER DEFAULT 0);",
      );
      db.prepare(
        "INSERT INTO chats_v2 (chat_uri, owner_session_uri, chat_order, parent_chat, provider_data, tombstoned) VALUES (?, ?, 0, NULL, ?, 0)",
      ).run(
        `copilot-chat:/${ahpUuid}`,
        `copilotcli:/${ahpUuid}`,
        JSON.stringify({ sdkSessionId: sdkUuid }),
      );
    } finally {
      db.close();
    }

    alivePids.add(10055);
    const sdkScratchRunId = "run-sdk-session-state-55";
    writeRunFixture(
      sdkScratchRunId,
      {
        pid: 10055,
        cwd: path.join(runsDir, sdkScratchRunId, "scratch"),
        origin_cwd: `D:\\mock-profile\\.copilot\\session-state\\${sdkUuid}`,
        started_at: new Date(tNow - 5 * 60_000).toISOString(),
        status: "running",
      },
      {
        progress: [{ seq: 2, ts: new Date(tNow - 5_000).toISOString(), elapsed_s: 295, kind: "heartbeat", line: "hb", since_last_event_s: 3 }],
      },
    );
    const sdkRuns = scanRecentAgyRuns(tNow, 12, { runsDir, checkPid });
    const hSdkMapped = evaluateSummaryHealth(
      {
        resource: `ahp-session:/${ahpUuid}`,
        defaultChat: `copilot-chat:/${ahpUuid}`,
        title: "Workspaceless SDK Mapped",
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "(workspaceless)",
        folderName: null,
        workspaceless: true,
        workingDirectories: [],
        chatCount: 1,
        chats: [],
        model: "gpt-4.1",
        external: false,
        createdAt: new Date(tNow - 10 * 60_000).toISOString(),
        modifiedAt: new Date(tNow - 5 * 60_000).toISOString(),
      },
      { nowMs: tNow, agyRuns: sdkRuns, agyRunsDir: runsDir, agentHostDbPath: dbPath },
    );
    assert.equal(hSdkMapped?.state, "delegated_running", "ahp-session URI must resolve sdkSessionId via read-only agent-host.db");
    assert.equal(hSdkMapped?.agyRun?.runId, sdkScratchRunId);
    assert.equal(hSdkMapped?.agyRun?.matchConfidence, "exact");

    const hForeignRejected = evaluateSummaryHealth(
      {
        resource: `ahp-session:/${foreignSdkUuid}`,
        defaultChat: `copilot-chat:/${foreignSdkUuid}`,
        title: "Foreign Session",
        provider: "copilotcli",
        status: SessionStatus.InProgress,
        statusKey: "running",
        statusLabel: "running",
        active: true,
        folder: "(workspaceless)",
        folderName: null,
        workspaceless: true,
        workingDirectories: [],
        chatCount: 1,
        chats: [],
        model: "gpt-4.1",
        external: false,
        createdAt: new Date(tNow - 10 * 60_000).toISOString(),
        modifiedAt: new Date(tNow - 2 * 60_000).toISOString(),
      },
      { nowMs: tNow, agyRuns: sdkRuns, agyRunsDir: runsDir, agentHostDbPath: dbPath },
    );
    assert.equal(hForeignRejected, null, "foreign session must never match another session's sdkSessionId origin_cwd");

    // 5. Same-turn superseding: earlier finished `run-step-old` in `turn.agyRunIds` is superseded when a newer toolCall
    //    launched `--run-id run-step-unmaterialized` (not yet on disk) -> never false-stalls on `run-step-old`!
    clearHealthMonitorState();
    const oldTurnRunId = "run-turn-old-done";
    writeRunFixture(
      oldTurnRunId,
      {
        pid: 99977,
        cwd: "C:\\work\\turn-order",
        origin_cwd: "C:\\work\\turn-order",
        started_at: new Date(tNow - 25 * 60_000).toISOString(),
        finished_at: new Date(tNow - 12 * 60_000).toISOString(),
        status: "ok",
      },
      {
        summary: {
          status: "ok",
          cwd: "C:\\work\\turn-order",
          origin_cwd: "C:\\work\\turn-order",
          started_at: new Date(tNow - 25 * 60_000).toISOString(),
          finished_at: new Date(tNow - 12 * 60_000).toISOString(),
          duration_s: 780,
        },
      },
    );
    const turnOrderDetail: SessionDetail = {
      ...sess1Detail,
      resource: "ahp-session:/00000000-0000-0000-0000-000000000077",
      folder: "C:\\work\\turn-order",
      folderName: "turn-order",
      modifiedAt: new Date(tNow - 60_000).toISOString(),
      backgroundWork: undefined,
      turns: [
        {
          id: "t-sup",
          turnNumber: 1,
          startedAt: new Date(tNow - 26 * 60_000).toISOString(),
          userText: "Run step 1 then step 2",
          model: "claude-opus-4.6",
          agyRunIds: [oldTurnRunId],
          toolCalls: [
            {
              id: "tc-1",
              name: "powershell",
              displayName: "PowerShell",
              arg: `python agy-runner.py run --run-id ${oldTurnRunId} --cwd C:\\work\\turn-order`,
              status: "completed",
            },
            {
              id: "tc-2",
              name: "powershell",
              displayName: "PowerShell",
              arg: "python agy-runner.py run --run-id run-turn-new-pending --cwd C:\\work\\turn-order",
              status: "running",
              contributorKind: "server",
            },
          ],
          assistantParts: [],
          finalAssistantText: "",
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
    };
    const hSuperseded = evaluateDetailHealth(turnOrderDetail, {
      nowMs: tNow,
      agyRuns: scanRecentAgyRuns(tNow, 12, { runsDir, checkPid }),
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
    });
    assert.equal(hSuperseded.state, "tool_running");
    assert.notEqual(hSuperseded.reasonCode, "agy_finished_chat_stalled");

    // 6. Corrupted `summary.json` (<= 2 MiB alongside progress.jsonl) surfaces `healthState: "unknown"`
    //    instead of false `"dead"` or false `"ended (ok)"`, while still allowing silent_stall when truly hung without bgWork!
    clearHealthMonitorState();
    const corruptId = "run-corrupt-summary-88";
    writeRunFixture(
      corruptId,
      {
        pid: 99988,
        cwd: "C:\\work\\corrupt-ws",
        origin_cwd: "C:\\work\\corrupt-ws",
        started_at: new Date(tNow - 20 * 60_000).toISOString(),
        status: "running",
      },
      {
        progress: [
          {
            seq: 3,
            ts: new Date(tNow - 10 * 60_000).toISOString(),
            elapsed_s: 600,
            kind: "says",
            line: "working",
          },
        ],
        rawSummaryText: "{corrupt truncated json",
      },
    );
    const corruptStatus = readAgyRunStatusById(corruptId, { nowMs: tNow, runsDir, checkPid });
    assert.ok(corruptStatus);
    assert.equal(corruptStatus.alive, false);
    assert.equal(corruptStatus.healthState, "unknown");
    assert.equal(corruptStatus.status, "unknown");

    const corruptWithBg: SessionDetail = {
      ...sess1Detail,
      resource: "ahp-session:/00000000-0000-0000-0000-000000000088",
      folder: "C:\\work\\corrupt-ws",
      folderName: "corrupt-ws",
      modifiedAt: new Date(tNow - 10 * 60_000).toISOString(),
      backgroundWork: [
        {
          id: "shell:corrupt",
          kind: "shell",
          label: "Run corrupt",
          command: `python agy-runner.py run --run-id ${corruptId} --cwd C:\\work\\corrupt-ws`,
          startedAt: new Date(tNow - 20 * 60_000).toISOString(),
        },
      ],
    };
    const hCorruptBg = evaluateDetailHealth(corruptWithBg, {
      nowMs: tNow,
      agyRuns: [corruptStatus],
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
    });
    assert.equal(hCorruptBg.state, "background_waiting", "unknown metadata with attached bgWork must be explicitly unknown/waiting, not ended(ok) stalled");
    assert.match(hCorruptBg.detail || "", /状态未知/);

    clearHealthMonitorState();
    const corruptHungNoBg: SessionDetail = {
      ...corruptWithBg,
      resource: "ahp-session:/00000000-0000-0000-0000-000000000099",
      backgroundWork: undefined,
      turns: [
        {
          id: "t-hung",
          turnNumber: 1,
          startedAt: new Date(tNow - 20 * 60_000).toISOString(),
          userText: "Run",
          model: "claude-opus-4.6",
          agyRunIds: [corruptId],
          toolCalls: [
            {
              id: "tc-done",
              name: "powershell",
              displayName: "PowerShell",
              arg: `python agy-runner.py run --run-id ${corruptId}`,
              status: "completed",
            },
          ],
          assistantParts: [],
          finalAssistantText: "",
          inputRequests: [],
          errors: [],
          state: "running",
        },
      ],
    };
    const hCorruptHung = evaluateDetailHealth(corruptHungNoBg, {
      nowMs: tNow,
      agyRuns: [corruptStatus],
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
    });
    assert.equal(hCorruptHung.state, "stalled", "unknown metadata must NOT globally suppress silent_stall when chat is genuinely hung without bgWork");
    assert.equal(hCorruptHung.reasonCode, "silent_stall");
    assert.equal(hCorruptHung.agyRun?.healthState, "unknown");
  } finally {
    clearHealthMonitorState();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Acceptance Fix-Round-1 server regressions: CJS undefined import.meta.url sqlite lookup, detail/watch/watchdog concurrent same-workspace peer count, multi-stage unknown metadata rollup, and skipped-branch explicit --run-id stall preservation", async () => {
  clearHealthMonitorState();
  clearSessionIdentityAliasCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix1-srv-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  const runsDir = path.join(tmp, "runs");
  const sharedRepoDir = path.join(tmp, "shared-repo");
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(sharedRepoDir, { recursive: true });

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.AGY_RUN_STATE_DIR = tmp;

  const { createRequire } = await import("node:module");
  const { DatabaseSync } = await import("node:sqlite");
  let server: http.Server | null = null;
  let restorePush = () => {};

  try {
    // 1. Finding #1: CJS bundle evaluation where `import.meta.url` compiles to `undefined`
    //    (matching Paseo 0.18.1 esbuild `format: "cjs"` + `bundle-evaluator.js`) MUST resolve sdkSessionId!
    const dbPath = path.join(tmp, "cjs-agent-host.db");
    const cjsAhpId = "00000000-0000-0000-0000-0000000000a1";
    const cjsSdkId = "00000000-0000-0000-0000-0000000000a2";
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        "CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, chat_order INTEGER, parent_chat TEXT, provider_data TEXT, tombstoned INTEGER DEFAULT 0);",
      );
      db.prepare(
        "INSERT INTO chats_v2 (chat_uri, owner_session_uri, chat_order, parent_chat, provider_data, tombstoned) VALUES (?, ?, 0, NULL, ?, 0)",
      ).run(
        `copilot-chat:/${cjsAhpId}`,
        `copilotcli:/${cjsAhpId}`,
        JSON.stringify({ sdkSessionId: cjsSdkId }),
      );
    } finally {
      db.close();
    }

    const aliasesDirect = lookupSessionIdentityAliasesSync(`ahp-session:/${cjsAhpId}`, { dbPath });
    assert.ok(aliasesDirect.includes(cjsSdkId), "lookupSessionIdentityAliasesSync resolves sdkSessionId");

    // Also evaluate `server/lib/store.mjs` with `import.meta.url` replaced by `undefined` inside a CJS function wrapper
    const storeUrl = new URL("../../server/lib/store.mjs", import.meta.url);
    // Resolve real source store.mjs (not compiled outDir)
    const repoStorePath = fs.existsSync(storeUrl)
      ? storeUrl
      : path.resolve(process.cwd(), "server", "lib", "store.mjs");
    const rawStoreCode = fs.readFileSync(repoStorePath, "utf8");
    const cjsSimulatedCode = rawStoreCode
      .replace(/import\s+([^\n;]+?)\s+from\s+['"]([^'"]+)['"];?/g, (_m, spec: string, modName: string) => {
        const trimmed = spec.trim();
        if (trimmed.startsWith("{")) {
          return `const ${trimmed.replace(/\s+as\s+/g, ": ")} = require(${JSON.stringify(modName)});`;
        }
        return `const ${trimmed} = require(${JSON.stringify(modName)});`;
      })
      .replace(/export\s+async\s+function\s+([A-Za-z0-9_]+)/g, "exports.$1 = async function $1")
      .replace(/export\s+function\s+([A-Za-z0-9_]+)/g, "exports.$1 = function $1")
      .replace(/\bimport\.meta\.url\b/g, "undefined")
      .replace(/\bimport\.meta\b/g, "({})");
    const nodeReq = createRequire(path.resolve(process.cwd(), "server", "lib", "store.mjs"));
    const cjsExports: Record<string, unknown> = {};
    const cjsFn = new Function("require", "exports", cjsSimulatedCode);
    cjsFn((id: string) => {
      if (id === "./protocol.mjs") {
        return { defaultUserDataDir: () => tmp };
      }
      if (id === "./runtime.mjs") {
        return { locatePython: () => null, runSilent: async () => ({ stdout: "[]" }) };
      }
      return nodeReq(id);
    }, cjsExports);
    const cjsLookup = cjsExports.lookupSessionIdentityAliasesSync as (
      uri: string,
      opts?: { dbPath?: string },
    ) => string[];
    const cjsAliases = cjsLookup(`ahp-session:/${cjsAhpId}`, { dbPath });
    assert.deepEqual(
      cjsAliases,
      [cjsAhpId, cjsSdkId],
      "store.mjs must resolve sdkSessionId via process.getBuiltinModule('node:sqlite') even when esbuild CJS compiles import.meta.url to undefined",
    );

    // 2. Finding #2 (Probe 1): Two concurrent running chats in the same workspace where Chat A's auto-ID run finished ok 10m ago
    //    and Chat B waits in a shell without `--run-id`:
    //    `handleListSessions`, `handleGetSessionDetail`, `handleChatWatch`, and `runOneShotWatchdogCheck` MUST ALL keep Chat B
    //    in neutral `background_waiting` (`matchConfidence: "weak"`) and NEVER poison `cachedHealthBySession` with `stalled`!
    const tNow = Date.now();
    const autoFinishedId = "20261130-060000-aabbcc";
    const autoDir = path.join(runsDir, autoFinishedId);
    fs.mkdirSync(autoDir, { recursive: true });
    fs.writeFileSync(
      path.join(autoDir, "run_meta.json"),
      JSON.stringify({
        run_id: autoFinishedId,
        pid: 999801,
        cwd: sharedRepoDir,
        origin_cwd: sharedRepoDir,
        started_at: new Date(tNow - 20 * 60_000).toISOString(),
        finished_at: new Date(tNow - 10 * 60_000).toISOString(),
        status: "ok",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(autoDir, "summary.json"),
      JSON.stringify({
        status: "ok",
        cwd: sharedRepoDir,
        origin_cwd: sharedRepoDir,
        started_at: new Date(tNow - 20 * 60_000).toISOString(),
        finished_at: new Date(tNow - 10 * 60_000).toISOString(),
        duration_s: 600,
      }),
      "utf8",
    );

    const pushedAlerts: PhonePushRequest[] = [];
    restorePush = setPhonePushTransport(async (req) => {
      pushedAlerts.push(req);
      return { ok: true, status: "sent", delivery: "delivered" };
    });

    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vsc-fix1-peer-${crypto.randomUUID()}`
        : path.join(tmp, "ahp-fix1.sock");
    const token = "mock-fix1-token";
    fs.writeFileSync(
      path.join(entriesDir, "ep.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "mock-fix1-inst",
        protocolVersion: "1.2.0",
        connectionToken: token,
        endpoint: { type: "socket", path: pipePath },
      }),
      "utf8",
    );

    const folderUri = `file:///${sharedRepoDir.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_m, d: string) => d.toLowerCase() + "%3A")}`;
    const sessAUri = "ahp-session:/00000000-0000-0000-0000-0000000000a3";
    const chatAUri = "ahp-chat:/00000000-0000-0000-0000-0000000000a4";
    const sessBUri = "ahp-session:/00000000-0000-0000-0000-0000000000a5";
    const chatBUri = "ahp-chat:/00000000-0000-0000-0000-0000000000a6";

    server = createMockAhpServer(token, (api) => {
      api.onText = (text) => {
        const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "1.2.0",
                serverSeq: 1,
                snapshots: [{ resource: ROOT_CHANNEL, fromSeq: 1, state: { agents: [] } }],
              },
            }),
          );
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: sessAUri,
                    defaultChat: chatAUri,
                    provider: "copilotcli",
                    title: "Concurrent Peer A",
                    status: SessionStatus.InProgress,
                    workingDirectories: [folderUri],
                    createdAt: new Date(tNow - 30 * 60_000).toISOString(),
                    modifiedAt: new Date(tNow - 21 * 60_000).toISOString(),
                    chats: [{ resource: chatAUri, title: "Peer A", status: SessionStatus.InProgress }],
                  },
                  {
                    resource: sessBUri,
                    defaultChat: chatBUri,
                    provider: "copilotcli",
                    title: "Concurrent Peer B",
                    status: SessionStatus.InProgress,
                    workingDirectories: [folderUri],
                    createdAt: new Date(tNow - 29 * 60_000).toISOString(),
                    modifiedAt: new Date(tNow - 21 * 60_000).toISOString(),
                    chats: [{ resource: chatBUri, title: "Peer B", status: SessionStatus.InProgress }],
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "subscribe") {
          const channel = String(msg.params?.channel || "");
          if (channel === sessAUri || channel === sessBUri) {
            const cUri = channel === sessAUri ? chatAUri : chatBUri;
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: channel,
                    serverSeq: 1,
                    state: {
                      title: channel === sessAUri ? "Concurrent Peer A" : "Concurrent Peer B",
                      status: SessionStatus.InProgress,
                      defaultChat: cUri,
                      chats: [{ resource: cUri, title: "Main", status: SessionStatus.InProgress }],
                      inputNeeded: [],
                    },
                  },
                },
              }),
            );
          } else {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: channel,
                    serverSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      modifiedAt: new Date(tNow - 21 * 60_000).toISOString(),
                      backgroundWork: [
                        {
                          id: `shell:${channel}`,
                          kind: "shell",
                          label: "Run task",
                          command: `python agy-runner.py run --brief-file task.md --cwd "${sharedRepoDir}"`,
                          startedAt: new Date(tNow - 21 * 60_000).toISOString(),
                        },
                      ],
                      turns: [
                        {
                          id: "t-1",
                          startedAt: new Date(tNow - 21 * 60_000).toISOString(),
                          message: { text: "Run delegated task" },
                          responseParts: [{ kind: "markdown", content: "Started in background." }],
                          state: "complete",
                        },
                      ],
                    },
                  },
                },
              }),
            );
          }
        } else if (msg.method === "unsubscribe") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        }
      };
    });

    await new Promise<void>((resolve) => server!.listen(pipePath, resolve));

    // 2a. Direct detail RPC (`handleGetSessionDetail`) on Peer B MUST NOT upgrade ambiguous run to exact or stall
    const detailRpcRes = await handleGetSessionDetail({ sessionUri: sessBUri });
    assert.equal(detailRpcRes.detail.health?.state, "background_waiting");
    assert.equal(detailRpcRes.detail.health?.agyRun?.matchConfidence, "weak");
    assert.equal(detailRpcRes.detail.health?.agyRun?.matchReason, "ambiguous_same_folder");

    // 2b. Watchdog check (`runOneShotWatchdogCheck`) on Peer B MUST NOT alert or push false stall
    const wdOutcome = await runOneShotWatchdogCheck(sessBUri, chatBUri, undefined, { nowMs: tNow });
    assert.equal(wdOutcome.health.state, "background_waiting");
    assert.equal(wdOutcome.pushed, false);
    assert.equal(pushedAlerts.length, 0);

    // 2c. Live detail subscription (`handleChatWatch`) + healthTickTimer on Peer B MUST stay background_waiting
    const watchEvents: ChatWatchEvent[] = [];
    const watchAbort = new AbortController();
    const watchPromise = handleChatWatch(
      { sessionUri: sessBUri, maxTurns: 5, nonce: 0 },
      {
        paseo: {} as never,
        signal: watchAbort.signal,
        push: async (ev) => {
          watchEvents.push(ChatWatchEventSchema.parse(ev));
        },
      },
      { healthTickMs: 35, now: () => tNow },
    );
    try {
      await new Promise((r) => setTimeout(r, 110));
      assert.ok(watchEvents.length >= 1);
      for (const ev of watchEvents) {
        if (ev.type === "snapshot") {
          assert.equal(ev.detail.health?.state, "background_waiting");
          assert.equal(ev.detail.health?.agyRun?.matchConfidence, "weak");
        }
      }
      assert.equal(pushedAlerts.length, 0);
    } finally {
      watchAbort.abort();
      await watchPromise;
    }

    // 2d. Subsequent `handleListSessions` MUST NOT be poisoned into `stalled`!
    const listAfterOpen = await handleListSessions({});
    const peerBInList = listAfterOpen.sessions.find((s) => s.resource === sessBUri);
    assert.ok(peerBInList);
    assert.equal(peerBInList.health?.state, "background_waiting");
    assert.notEqual(peerBInList.health?.reasonCode, "agy_finished_chat_stalled");

    // 3. Finding #3a (Probe 2): Multi-stage root run with finished `-verify` child and corrupted/truncated root `summary.json`
    //    MUST preserve `healthState: "unknown"` and `errorMessage` through `rollupRootWithChildStages`, never overwriting to `dead`!
    const multiCorruptRoot = "run-multi-corrupt-root";
    const multiCorruptVerify = "run-multi-corrupt-root-verify";
    fs.mkdirSync(path.join(runsDir, multiCorruptRoot), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, multiCorruptRoot, "run_meta.json"),
      JSON.stringify({
        run_id: multiCorruptRoot,
        pid: 999802,
        cwd: "C:\\work\\corrupt-multi",
        origin_cwd: "C:\\work\\corrupt-multi",
        started_at: new Date(tNow - 30 * 60_000).toISOString(),
        status: "running",
        child_run_ids: [multiCorruptVerify],
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(runsDir, multiCorruptRoot, "summary.json"), "{truncated", "utf8");

    fs.mkdirSync(path.join(runsDir, multiCorruptVerify), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, multiCorruptVerify, "run_meta.json"),
      JSON.stringify({
        run_id: multiCorruptVerify,
        parent_run_id: multiCorruptRoot,
        is_child_stage: true,
        stage: "verify",
        pid: 999803,
        cwd: "C:\\work\\corrupt-multi",
        origin_cwd: "C:\\work\\corrupt-multi",
        started_at: new Date(tNow - 18 * 60_000).toISOString(),
        finished_at: new Date(tNow - 10 * 60_000).toISOString(),
        status: "ok",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(runsDir, multiCorruptVerify, "summary.json"),
      JSON.stringify({
        status: "ok",
        parent_run_id: multiCorruptRoot,
        is_child_stage: true,
        stage: "verify",
        cwd: "C:\\work\\corrupt-multi",
        started_at: new Date(tNow - 18 * 60_000).toISOString(),
        finished_at: new Date(tNow - 10 * 60_000).toISOString(),
        duration_s: 480,
      }),
      "utf8",
    );

    const rolledCorrupt = readAgyRunStatusById(multiCorruptRoot, {
      nowMs: tNow,
      runsDir,
      checkPid: () => false,
    });
    assert.ok(rolledCorrupt);
    assert.equal(rolledCorrupt.alive, false);
    assert.equal(rolledCorrupt.status, "unknown", "corrupted root summary.json must stay unknown, NOT dead");
    assert.equal(rolledCorrupt.healthState, "unknown");
    assert.match(rolledCorrupt.errorMessage || "", /summary\.json/);

    // 4. Finding #3b (Probe 3): Skipped conditional branch (`if ($false) { --run-id run-optional-step1 }; --run-id run-main-step2`)
    //    where `run-main-step2` materialized and finished `ok` 10m ago MUST NOT suppress genuine `agy_finished_chat_stalled`!
    const mainDoneId = "run-main-step2";
    fs.mkdirSync(path.join(runsDir, mainDoneId), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, mainDoneId, "run_meta.json"),
      JSON.stringify({
        run_id: mainDoneId,
        pid: 999804,
        cwd: "C:\\work\\cond-proj",
        origin_cwd: "C:\\work\\cond-proj",
        started_at: new Date(tNow - 20 * 60_000).toISOString(),
        finished_at: new Date(tNow - 10 * 60_000).toISOString(),
        status: "ok",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(runsDir, mainDoneId, "summary.json"),
      JSON.stringify({
        status: "ok",
        cwd: "C:\\work\\cond-proj",
        origin_cwd: "C:\\work\\cond-proj",
        started_at: new Date(tNow - 20 * 60_000).toISOString(),
        finished_at: new Date(tNow - 10 * 60_000).toISOString(),
        duration_s: 600,
      }),
      "utf8",
    );

    const condCmd =
      "if ($false) { python agy-runner.py run --run-id run-optional-step1 --cwd C:\\work\\cond-proj }; python agy-runner.py run --run-id run-main-step2 --cwd C:\\work\\cond-proj";
    const condRuns = scanRecentAgyRuns(tNow, 12, { runsDir, checkPid: () => false });
    assert.equal(
      extractPendingExplicitBgRunId({
        backgroundWork: [{ id: "shell:cond", kind: "shell", label: "Cond", command: condCmd, startedAt: new Date(tNow - 21 * 60_000).toISOString() }],
        runs: condRuns,
        runsDir,
        nowMs: tNow,
      }),
      null,
      "earlier skipped --run-id before materialized final --run-id must NOT be treated as pending",
    );

    const condDetail: SessionDetail = {
      ...sampleDetail(),
      resource: "ahp-session:/00000000-0000-0000-0000-0000000000a7",
      chatUri: "ahp-chat:/00000000-0000-0000-0000-0000000000a8",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: "C:\\work\\cond-proj",
      folderName: "cond-proj",
      modifiedAt: new Date(tNow - 21 * 60_000).toISOString(),
      backgroundWork: [
        {
          id: "shell:cond",
          kind: "shell",
          label: "Cond",
          command: condCmd,
          startedAt: new Date(tNow - 21 * 60_000).toISOString(),
        },
      ],
      turns: [
        {
          id: "t-cond",
          turnNumber: 1,
          startedAt: new Date(tNow - 21 * 60_000).toISOString(),
          userText: "Run conditional",
          model: "claude-opus-4.6",
          toolCalls: [],
          assistantParts: ["Started."],
          finalAssistantText: "Started.",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
    };
    const hCond = evaluateDetailHealth(condDetail, {
      nowMs: tNow,
      agyRuns: condRuns,
      agyRunsDir: runsDir,
      agyCheckPid: () => false,
    });
    assert.equal(hCond.state, "stalled", "genuine stall on run-main-step2 must still alert");
    assert.equal(hCond.reasonCode, "agy_finished_chat_stalled");
    assert.equal(hCond.agyRun?.runId, mainDoneId);

    // 5. Finding #3c: `summary.verification.rounds` (`verify_run_id` / `fix_run_id`) + `child_run_ids` rollup discovery
    const customRootId = "run-verif-schema-root";
    const customVerifyChildId = "custom-stage-v1";
    const customFixChildId = "custom-stage-f1";
    fs.mkdirSync(path.join(runsDir, customVerifyChildId), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, customVerifyChildId, "summary.json"),
      JSON.stringify({ status: "ok", parent_run_id: customRootId, is_child_stage: true, stage: "verify", tool_steps: 4 }),
      "utf8",
    );
    fs.mkdirSync(path.join(runsDir, customFixChildId), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, customFixChildId, "summary.json"),
      JSON.stringify({ status: "ok", parent_run_id: customRootId, is_child_stage: true, stage: "fix1", tool_steps: 7 }),
      "utf8",
    );
    fs.mkdirSync(path.join(runsDir, customRootId), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, customRootId, "summary.json"),
      JSON.stringify({
        status: "ok",
        tool_steps: 10,
        verification: {
          enabled: true,
          verdict: "ACCEPT",
          rounds: [{ round: 1, verify_run_id: customVerifyChildId, fix_run_id: customFixChildId, verdict: "REJECT" }],
        },
      }),
      "utf8",
    );
    const verifRolled = readAgyRunStatusById(customRootId, { nowMs: tNow, runsDir, checkPid: () => false });
    assert.equal(verifRolled?.toolSteps, 21, "collectValidRunIdsFromUnknown reads verify_run_id and fix_run_id from summary.verification.rounds");
  } finally {
    restorePush();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    clearHealthMonitorState();
    clearSessionIdentityAliasCache();
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Acceptance Fix-Round-2 server regressions: authoritative root/child association (standalone -fix/-verify, absent metadata, hex collision & truncated children, out-of-order stages, two chats) and stale health-cache invalidation", async () => {
  clearHealthMonitorState();
  clearSessionIdentityAliasCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix2-srv-"));
  const runsDir = path.join(tmp, "runs");
  const repoDir = path.join(tmp, "demo-workspace");
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmp;

  try {
    const tNow = Date.parse("2026-11-30T03:00:00.000Z");
    const alivePids = new Set<number>([21001, 21002, 21003, 21004, 21005, 21006, 21007, 21008]);
    const checkPid = (pid: number) => alivePids.has(pid);

    const writeRun = (
      id: string,
      opts: {
        meta?: Record<string, unknown> | null;
        summary?: Record<string, unknown> | null;
        progress?: Array<Record<string, unknown>>;
      },
    ) => {
      const dir = path.join(runsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      if (opts.meta) {
        fs.writeFileSync(path.join(dir, "run_meta.json"), JSON.stringify({ run_id: id, ...opts.meta }), "utf8");
      }
      if (opts.summary) {
        fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(opts.summary), "utf8");
      }
      if (opts.progress) {
        fs.writeFileSync(
          path.join(dir, "progress.jsonl"),
          opts.progress.map((p) => JSON.stringify(p)).join("\n") + "\n",
          "utf8",
        );
      }
    };

    const liveHb = (elapsed = 60, toolSteps = 4) => [
      {
        seq: 3,
        ts: new Date(tNow - 10_000).toISOString(),
        elapsed_s: elapsed,
        kind: "heartbeat",
        line: `[agy 01:00] heartbeat active=edit_file`,
        steps: 5,
        tool_steps: toolSteps,
        active: "edit_file",
        active_detail: "server.ts",
        since_last_event_s: 10,
      },
    ];

    // ── 1. Finding #1a: Explicit standalone `is_child_stage: false` named `<earlier>-fix` / `<earlier>-verify` ──
    const earlierId = "feature-alpha";
    const standaloneFixId = "feature-alpha-fix";
    const standaloneVerifyId = "feature-alpha-verify";
    writeRun(earlierId, {
      meta: {
        pid: 99001,
        is_child_stage: false,
        parent_run_id: null,
        child_run_ids: [],
        active_child_run_id: null,
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 40 * 60_000).toISOString(),
        finished_at: new Date(tNow - 20 * 60_000).toISOString(),
        status: "ok",
      },
      summary: {
        run_id: earlierId,
        is_child_stage: false,
        parent_run_id: null,
        child_run_ids: [],
        status: "ok",
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 40 * 60_000).toISOString(),
        finished_at: new Date(tNow - 20 * 60_000).toISOString(),
        duration_s: 1200,
        tool_steps: 10,
      },
    });
    writeRun(standaloneFixId, {
      meta: {
        pid: 21001,
        is_child_stage: false,
        parent_run_id: null,
        child_run_ids: [],
        active_child_run_id: null,
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 4 * 60_000).toISOString(),
        status: "running",
      },
      progress: liveHb(240, 6),
    });
    writeRun(standaloneVerifyId, {
      meta: {
        pid: 21002,
        is_child_stage: false,
        parent_run_id: null,
        child_run_ids: [],
        active_child_run_id: null,
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 2 * 60_000).toISOString(),
        status: "running",
      },
      progress: liveHb(120, 3),
    });

    const fixStatus = readAgyRunStatusById(standaloneFixId, { nowMs: tNow, runsDir, checkPid });
    assert.ok(fixStatus, "standalone feature-alpha-fix must be readable");
    assert.equal(fixStatus.isChildStage, undefined, "explicit is_child_stage:false must never be classified as child");
    assert.equal(fixStatus.parentRunId, undefined, "standalone feature-alpha-fix must not inherit parentRunId");
    assert.equal(fixStatus.alive, true);

    const earlierStatus = readAgyRunStatusById(earlierId, { nowMs: tNow, runsDir, checkPid });
    assert.equal(earlierStatus?.alive, false, "finished earlier run must NOT absorb standalone -fix/-verify siblings");
    assert.equal(earlierStatus?.toolSteps, 10, "standalone siblings must not add into finished earlier run's toolSteps");

    const scannedStandalone = scanRecentAgyRuns(tNow, 20, { runsDir, checkPid });
    assert.ok(
      scannedStandalone.some((r) => r.runId === standaloneFixId && r.alive),
      "scanRecentAgyRuns must expose alive standalone feature-alpha-fix",
    );
    assert.ok(
      scannedStandalone.some((r) => r.runId === standaloneVerifyId && r.alive),
      "scanRecentAgyRuns must expose alive standalone feature-alpha-verify",
    );

    // End-to-end detail -> cached list summary evaluation for standalone `feature-alpha-fix`:
    // MUST stay `delegated_running` and NEVER flip to `agy_finished_chat_stalled` on `feature-alpha`!
    const sessFixUri = "ahp-session:/00000000-0000-0000-0000-0000000000e1";
    const chatFixUri = "ahp-chat:/00000000-0000-0000-0000-0000000000e2";
    const sessFixDetail: SessionDetail = {
      resource: sessFixUri,
      chatUri: chatFixUri,
      defaultChat: chatFixUri,
      title: "Standalone Fix Chat",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      folder: repoDir,
      folderName: "demo-workspace",
      workspaceless: false,
      model: "claude-opus-4.6",
      createdAt: new Date(tNow - 10 * 60_000).toISOString(),
      modifiedAt: new Date(tNow - 4 * 60_000).toISOString(),
      chats: [{ resource: chatFixUri, title: "Main", status: SessionStatus.InProgress, statusKey: "running", statusLabel: "running", isDefault: true, modifiedAt: new Date(tNow - 4 * 60_000).toISOString() }],
      inputNeeded: [],
      pendingMessages: [],
      backgroundWork: [
        {
          id: "shell:standalone-fix",
          kind: "shell",
          label: "Run standalone fix",
          command: `python agy-runner.py run --run-id ${standaloneFixId} --cwd "${repoDir}"`,
          startedAt: new Date(tNow - 4 * 60_000 - 5_000).toISOString(),
        },
      ],
      turns: [
        {
          id: "t-fix-1",
          turnNumber: 1,
          startedAt: new Date(tNow - 4 * 60_000 - 8_000).toISOString(),
          userText: "Run standalone fix",
          model: "claude-opus-4.6",
          toolCalls: [],
          assistantParts: [],
          finalAssistantText: "Started.",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    };
    const hDetFix = evaluateDetailHealth(sessFixDetail, {
      nowMs: tNow,
      agyRuns: scannedStandalone,
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
    });
    assert.equal(hDetFix.state, "delegated_running");
    assert.equal(hDetFix.agyRun?.runId, standaloneFixId);

    const sessFixSummary: SessionSummary = {
      resource: sessFixUri,
      defaultChat: chatFixUri,
      title: "Standalone Fix Chat",
      provider: "copilotcli",
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      active: true,
      folder: repoDir,
      folderName: "demo-workspace",
      workspaceless: false,
      workingDirectories: [repoDir],
      chatCount: 1,
      chats: sessFixDetail.chats,
      model: "claude-opus-4.6",
      external: false,
      createdAt: sessFixDetail.createdAt,
      modifiedAt: sessFixDetail.modifiedAt,
    };
    const hListFix = evaluateSummaryHealth(sessFixSummary, {
      nowMs: tNow + 15_000,
      agyRuns: scannedStandalone,
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
    });
    assert.equal(hListFix?.state, "delegated_running", "list summary must keep standalone feature-alpha-fix delegated_running");
    assert.equal(hListFix?.agyRun?.runId, standaloneFixId, "list summary must NOT substitute finished earlier feature-alpha");

    // ── 2. Finding #1b: Two chats in one workspace sharing prefix (`feature-alpha` vs `feature-alpha-fix`) ──
    const sessOldUri = "ahp-session:/00000000-0000-0000-0000-0000000000e3";
    const chatOldUri = "ahp-chat:/00000000-0000-0000-0000-0000000000e4";
    const sessOldDetail: SessionDetail = {
      ...sessFixDetail,
      resource: sessOldUri,
      chatUri: chatOldUri,
      defaultChat: chatOldUri,
      title: "Older Finished Chat",
      createdAt: new Date(tNow - 45 * 60_000).toISOString(),
      modifiedAt: new Date(tNow - 39 * 60_000).toISOString(),
      chats: [{ resource: chatOldUri, title: "Main", status: SessionStatus.InProgress, statusKey: "running", statusLabel: "running", isDefault: true, modifiedAt: new Date(tNow - 39 * 60_000).toISOString() }],
      backgroundWork: [
        {
          id: "shell:old-alpha",
          kind: "shell",
          label: "Run feature-alpha",
          command: `python agy-runner.py run --run-id ${earlierId} --cwd "${repoDir}"`,
          startedAt: new Date(tNow - 40 * 60_000 - 5_000).toISOString(),
        },
      ],
      turns: [
        {
          ...sessFixDetail.turns[0],
          id: "t-old-1",
          startedAt: new Date(tNow - 40 * 60_000 - 8_000).toISOString(),
        },
      ],
    };
    const hDetOld = evaluateDetailHealth(sessOldDetail, {
      nowMs: tNow,
      agyRuns: scannedStandalone,
      agyRunsDir: runsDir,
      agyCheckPid: checkPid,
      sameFolderActiveSessionCount: 2,
    });
    assert.equal(hDetOld.state, "stalled", "genuine stall on older finished feature-alpha MUST still alert");
    assert.equal(hDetOld.reasonCode, "agy_finished_chat_stalled");
    assert.equal(hDetOld.agyRun?.runId, earlierId);

    // Verify expandAgyRunFamilyIds does NOT merge independent prefix-sharing runs
    const familyOld = expandAgyRunFamilyIds(earlierStatus!, scannedStandalone, runsDir);
    assert.deepEqual(familyOld, [earlierId], "finished earlier run family must NOT include standalone -fix/-verify runs");
    const familyFix = expandAgyRunFamilyIds(fixStatus, scannedStandalone, runsDir);
    assert.deepEqual(familyFix, [standaloneFixId], "standalone -fix run family must NOT claim earlier prefix run");

    // ── 3. Finding #1c: Absent/legacy metadata handling (finished older run + modern parent with empty child_run_ids) ──
    const legacyDoneId = "legacy-beta";
    const legacyLaterFixId = "legacy-beta-fix";
    writeRun(legacyDoneId, {
      meta: {
        pid: 99002,
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 30 * 60_000).toISOString(),
        finished_at: new Date(tNow - 15 * 60_000).toISOString(),
        status: "ok",
      },
      summary: {
        status: "ok",
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 30 * 60_000).toISOString(),
        finished_at: new Date(tNow - 15 * 60_000).toISOString(),
        duration_s: 900,
      },
    });
    writeRun(legacyLaterFixId, {
      // Intentionally omits `is_child_stage` and `parent_run_id`
      meta: {
        pid: 21003,
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 3 * 60_000).toISOString(),
        status: "running",
      },
      progress: liveHb(180, 2),
    });
    const legacyFixSt = readAgyRunStatusById(legacyLaterFixId, { nowMs: tNow, runsDir, checkPid });
    assert.equal(legacyFixSt?.isChildStage, undefined, "absent-metadata active run after finished prefix run must stay standalone");
    assert.equal(legacyFixSt?.parentRunId, undefined);

    // Modern running parent with empty `child_run_ids: []` must NOT adopt an absent-metadata sibling
    const modernParentId = "modern-gamma";
    const unlinkedSiblingId = "modern-gamma-fix";
    writeRun(modernParentId, {
      meta: {
        pid: 21004,
        is_child_stage: false,
        parent_run_id: null,
        child_run_ids: [],
        active_child_run_id: null,
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 8 * 60_000).toISOString(),
        status: "running",
      },
      progress: liveHb(480, 5),
    });
    writeRun(unlinkedSiblingId, {
      meta: {
        pid: 21005,
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 2 * 60_000).toISOString(),
        status: "running",
      },
      progress: liveHb(120, 2),
    });
    const unlinkedSt = readAgyRunStatusById(unlinkedSiblingId, { nowMs: tNow, runsDir, checkPid });
    assert.equal(unlinkedSt?.isChildStage, undefined, "modern parent with empty child_run_ids must NOT swallow unreferenced -fix sibling");

    // ── 4. Finding #1d: Real collision-suffixed child stages (`-verify-a1b2`, `-fix1-9f0c`), truncated long IDs, and out-of-order stages ──
    const collRootId = "coll-stage-root";
    const collVerifyId = "coll-stage-root-verify-a1b2";
    const collFixId = "coll-stage-root-fix1-9f0c";
    writeRun(collRootId, {
      meta: {
        pid: 21006,
        is_child_stage: false,
        parent_run_id: null,
        child_run_ids: [collVerifyId, collFixId],
        active_child_run_id: collFixId,
        active_stage: "fix1",
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 25 * 60_000).toISOString(),
        status: "running",
      },
      progress: [
        { seq: 1, ts: new Date(tNow - 15 * 60_000).toISOString(), elapsed_s: 600, kind: "done", line: "impl done", tool_steps: 8 },
      ],
    });
    writeRun(collVerifyId, {
      meta: {
        pid: 99003,
        is_child_stage: true,
        parent_run_id: collRootId,
        stage: "verify",
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 14 * 60_000).toISOString(),
        finished_at: new Date(tNow - 6 * 60_000).toISOString(),
        status: "ok",
      },
      summary: { status: "ok", is_child_stage: true, parent_run_id: collRootId, stage: "verify", tool_steps: 4 },
    });
    // Out-of-order startup: collFixId has ONLY progress.jsonl (run_meta.json not written yet!), while parent registered it in child_run_ids
    writeRun(collFixId, {
      meta: null,
      progress: liveHb(90, 3),
    });

    const collScan = scanRecentAgyRuns(tNow, 30, { runsDir, checkPid });
    assert.equal(collScan.some((r) => r.runId === collVerifyId || r.runId === collFixId), false, "real collision-suffixed children must roll into root");
    const collRolled = collScan.find((r) => r.runId === collRootId);
    assert.ok(collRolled);
    assert.equal(collRolled.alive, true);
    assert.equal(collRolled.healthState, "running");
    assert.equal(collRolled.activeStage, "fix1");
    assert.equal(collRolled.activeChildRunId, collFixId);
    assert.equal(collRolled.toolSteps, 15, "cumulative toolSteps across root(8)+verify(4)+fix1(3)");

    // Out-of-order completion: parent marked terminal early (`status: "ok"`) while explicitly linked child stage is STILL ALIVE
    const oooRootId = "ooo-terminal-root";
    const oooChildId = "ooo-terminal-root-verify-f00d";
    writeRun(oooRootId, {
      meta: {
        pid: 99004,
        is_child_stage: false,
        parent_run_id: null,
        child_run_ids: [oooChildId],
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 18 * 60_000).toISOString(),
        finished_at: new Date(tNow - 8 * 60_000).toISOString(),
        status: "ok",
      },
      summary: {
        status: "ok",
        child_run_ids: [oooChildId],
        started_at: new Date(tNow - 18 * 60_000).toISOString(),
        finished_at: new Date(tNow - 8 * 60_000).toISOString(),
        tool_steps: 6,
      },
    });
    writeRun(oooChildId, {
      meta: {
        pid: 21007,
        is_child_stage: true,
        parent_run_id: oooRootId,
        stage: "verify",
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 7 * 60_000).toISOString(),
        status: "running",
      },
      progress: liveHb(100, 2),
    });
    const oooRolled = readAgyRunStatusById(oooRootId, { nowMs: tNow, runsDir, checkPid });
    assert.equal(oooRolled?.alive, true, "explicitly linked live child must keep root alive even if root wrote terminal metadata out of order");
    assert.equal(oooRolled?.healthState, "running");
    assert.equal(oooRolled?.activeStage, "verify");
    assert.equal(oooRolled?.activeChildRunId, oooChildId);

    // Truncated long parent ID (>67 chars) + hex collision child with missing parent child_run_ids (corrupt/legacy parent)
    const longRootId = "long-feature-name-20261130-030000-0123456789abcdef0123456789abcdef0123";
    const truncChildId = `${longRootId.slice(0, 62)}-verify-b4c5`;
    writeRun(longRootId, {
      meta: {
        pid: 21008,
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 12 * 60_000).toISOString(),
        status: "running",
      },
      progress: [{ seq: 1, ts: new Date(tNow - 10 * 60_000).toISOString(), elapsed_s: 120, kind: "done", line: "impl done", tool_steps: 5 }],
    });
    writeRun(truncChildId, {
      meta: {
        pid: 21008,
        is_child_stage: true,
        parent_run_id: longRootId,
        stage: "verify",
        cwd: repoDir,
        origin_cwd: repoDir,
        started_at: new Date(tNow - 9 * 60_000).toISOString(),
        status: "running",
      },
      progress: liveHb(60, 4),
    });
    const longRolled = readAgyRunStatusById(longRootId, { nowMs: tNow, runsDir, checkPid });
    assert.equal(longRolled?.alive, true);
    assert.equal(longRolled?.activeChildRunId, truncChildId, "truncated prefix child with explicit parent_run_id must be discovered and rolled up");
    assert.equal(longRolled?.toolSteps, 9);

    // ── 5. Finding #4: Stale health-cache invalidation on newer `summary.modifiedAt` (fallback, reconnect, >6 sessions) ──
    clearHealthMonitorState();
    const staleSessUri = "ahp-session:/00000000-0000-0000-0000-0000000000e5";
    const staleChatUri = "ahp-chat:/00000000-0000-0000-0000-0000000000e6";
    const tStallEval = tNow;
    const staleDetail: SessionDetail = {
      ...sessOldDetail,
      resource: staleSessUri,
      chatUri: staleChatUri,
      defaultChat: staleChatUri,
      title: "Recovering Session",
      modifiedAt: new Date(tStallEval - 10 * 60_000).toISOString(),
      chats: [{ resource: staleChatUri, title: "Main", status: SessionStatus.InProgress, statusKey: "running", statusLabel: "running", isDefault: true, modifiedAt: new Date(tStallEval - 10 * 60_000).toISOString() }],
    };
    const finishedOnlyRuns = [earlierStatus!];
    const hStalledCached = evaluateDetailHealth(staleDetail, {
      nowMs: tStallEval,
      agyRuns: finishedOnlyRuns,
      agyRunsDir: runsDir,
      agyCheckPid: () => false,
    });
    assert.equal(hStalledCached.state, "stalled");
    assert.equal(hStalledCached.reasonCode, "agy_finished_chat_stalled");

    const baseRecoverSummary: SessionSummary = {
      ...sessFixSummary,
      resource: staleSessUri,
      defaultChat: staleChatUri,
      title: "Recovering Session",
      createdAt: staleDetail.createdAt,
      modifiedAt: staleDetail.modifiedAt,
      chats: staleDetail.chats,
    };

    // 5a. Missing `modifiedAt` MUST NOT turn into a false running/healthy claim
    const hMissingMod = evaluateSummaryHealth(
      { ...baseRecoverSummary, modifiedAt: null, chats: [{ ...staleDetail.chats[0], modifiedAt: null }] },
      { nowMs: tStallEval + 20_000, agyRuns: finishedOnlyRuns, agyRunsDir: runsDir, agyCheckPid: () => false },
    );
    assert.equal(hMissingMod?.state, "stalled", "missing modifiedAt must NOT falsely clear cached stall warning");

    // 5b. Unchanged `modifiedAt` preserves genuine stall warning
    const hUnchanged = evaluateSummaryHealth(baseRecoverSummary, {
      nowMs: tStallEval + 20_000,
      agyRuns: finishedOnlyRuns,
      agyRunsDir: runsDir,
      agyCheckPid: () => false,
    });
    assert.equal(hUnchanged?.state, "stalled");
    assert.equal(hUnchanged?.reasonCode, "agy_finished_chat_stalled");

    // 5c. Newer `summary.modifiedAt > cached.updatedAtMs` immediately invalidates stale `stalled` cache
    const resumedIso = new Date(tStallEval + 25_000).toISOString();
    const resumedSummary: SessionSummary = {
      ...baseRecoverSummary,
      modifiedAt: resumedIso,
      chats: [{ ...staleDetail.chats[0], modifiedAt: resumedIso }],
    };
    const hRecovered = evaluateSummaryHealth(resumedSummary, {
      nowMs: tStallEval + 30_000,
      agyRuns: finishedOnlyRuns,
      agyRunsDir: runsDir,
      agyCheckPid: () => false,
    });
    assert.notEqual(hRecovered?.state, "stalled", "newer summary.modifiedAt must invalidate stale cached stalled badge");
    assert.notEqual(hRecovered?.state, "delegated_running", "recovery without exact live agy run must NOT fabricate delegated_running");

    // 5d. Subsequent genuine silence AFTER recovery MUST still trigger a new `silent_stall`
    const hSubsequentStall = evaluateSummaryHealth(resumedSummary, {
      nowMs: tStallEval + 25_000 + 6 * 60_000,
      agyRuns: finishedOnlyRuns,
      agyRunsDir: runsDir,
      agyCheckPid: () => false,
    });
    assert.equal(hSubsequentStall?.state, "stalled", "subsequent genuine silence after recovery must still surface stalled");
    assert.equal(hSubsequentStall?.reasonCode, "silent_stall");

    // 5e. Reconnect stale-snapshot catch-up (`sourceModifiedAtMs < summary.modifiedAt < updatedAtMs` and `< stallMs` old)
    const reconSessUri = "ahp-session:/00000000-0000-0000-0000-0000000000e7";
    const reconChatUri = "ahp-chat:/00000000-0000-0000-0000-0000000000e8";
    evaluateDetailHealth(
      {
        ...staleDetail,
        resource: reconSessUri,
        chatUri: reconChatUri,
        defaultChat: reconChatUri,
        backgroundWork: undefined,
        modifiedAt: new Date(tStallEval - 10 * 60_000).toISOString(),
        chats: [{ resource: reconChatUri, title: "Main", status: SessionStatus.InProgress, statusKey: "running", statusLabel: "running", isDefault: true, modifiedAt: new Date(tStallEval - 10 * 60_000).toISOString() }],
        turns: [{ ...staleDetail.turns[0], state: "running" }],
      },
      { nowMs: tStallEval, agyRuns: [], agyRunsDir: runsDir, agyCheckPid: () => false },
    );
    const catchupIso = new Date(tStallEval - 20_000).toISOString();
    const hReconnect = evaluateSummaryHealth(
      {
        ...baseRecoverSummary,
        resource: reconSessUri,
        defaultChat: reconChatUri,
        modifiedAt: catchupIso,
        chats: [{ resource: reconChatUri, title: "Main", status: SessionStatus.InProgress, statusKey: "running", statusLabel: "running", isDefault: true, modifiedAt: catchupIso }],
      },
      { nowMs: tStallEval + 5_000, agyRuns: [], agyRunsDir: runsDir, agyCheckPid: () => false },
    );
    assert.notEqual(hReconnect?.state, "stalled", "reconnect snapshot newer than cached sourceModifiedAtMs must clear stale stall");

    // 5f. Many-session (`>6`) fallback list path via `mapSessionSummariesWithClaims`:
    // session #8 recovers on newer modifiedAt while unrelated session #7 stays genuinely stalled.
    clearHealthMonitorState();
    const rawMany = Array.from({ length: 8 }, (_, idx) => {
      const hex = (0x90 + idx).toString(16).padStart(2, "0");
      const sUri = `ahp-session:/00000000-0000-0000-0000-0000000000${hex}`;
      const cUri = `ahp-chat:/00000000-0000-0000-0000-0000000001${hex}`;
      const mod = idx === 7
        ? new Date(tStallEval + 25_000).toISOString()
        : new Date(tStallEval - 10 * 60_000).toISOString();
      return {
        index: idx + 1,
        resource: sUri,
        defaultChat: cUri,
        provider: "copilotcli",
        title: `Many Session ${idx + 1}`,
        status: SessionStatus.InProgress,
        statusLabel: "running",
        active: true,
        folder: path.join(tmp, `ws-${idx}`),
        folderName: `ws-${idx}`,
        workspaceless: false,
        workingDirectories: [path.join(tmp, `ws-${idx}`)],
        chatCount: 1,
        chats: [{ resource: cUri, title: "Main", status: SessionStatus.InProgress, modifiedAt: mod }],
        model: "claude-opus-4.6",
        external: false,
        createdAt: new Date(tStallEval - 20 * 60_000).toISOString(),
        modifiedAt: mod,
      };
    });
    // Pre-cache stalled verdicts for sessions #7 and #8 at `tStallEval`
    for (const idx of [6, 7]) {
      const s = rawMany[idx];
      evaluateDetailHealth(
        {
          ...staleDetail,
          resource: s.resource,
          chatUri: s.defaultChat,
          defaultChat: s.defaultChat,
          folder: s.folder,
          folderName: s.folderName,
          backgroundWork: undefined,
          modifiedAt: new Date(tStallEval - 10 * 60_000).toISOString(),
          chats: [{ resource: s.defaultChat, title: "Main", status: SessionStatus.InProgress, statusKey: "running", statusLabel: "running", isDefault: true, modifiedAt: new Date(tStallEval - 10 * 60_000).toISOString() }],
          turns: [{ ...staleDetail.turns[0], state: "running" }],
        },
        { nowMs: tStallEval, agyRuns: [], agyRunsDir: runsDir, agyCheckPid: () => false },
      );
    }
    const mappedMany = mapSessionSummariesWithClaims(rawMany, [], tStallEval + 30_000);
    assert.equal(mappedMany[6].health?.state, "stalled", "session #7 with unchanged stale timestamp must remain stalled");
    assert.notEqual(mappedMany[7].health?.state, "stalled", "session #8 beyond 6-probe cap must clear stale stalled badge when modifiedAt advances");
  } finally {
    clearHealthMonitorState();
    clearSessionIdentityAliasCache();
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ConvIdLifecycle: delayed init, >64KB tail eviction, fragmented trailing JSONL, child verify isolation, failed resume non-poisoning, crash before init, and multi-chat same-workspace provenance", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-convid-lifecycle-"));
  const runsDir = path.join(tmp, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const workspaceDir = path.join(tmp, "repo");
  fs.mkdirSync(workspaceDir, { recursive: true });

  const t0 = Date.parse("2026-11-30T01:45:36.000Z");
  const rootConvId = "00000000-0000-4000-8000-000000000021";
  const childVerifyConvId = "00000000-0000-4000-8000-000000000022";
  const peerConvId = "00000000-0000-4000-8000-000000000029";
  const badResumeConvId = "00000000-0000-4000-8000-0000000000de";

  try {
    clearAgyRunsCache();
    clearHealthMonitorState();

    // 1. Delayed init + progress events before init -> `conversationState === "initializing"`, `conversationId === null`
    const runId = "20261130-094606-a1b2c3";
    const runDir = path.join(runsDir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run_meta.json"),
      JSON.stringify({
        run_id: runId,
        pid: 41001,
        cwd: workspaceDir,
        origin_cwd: path.join(tmp, ".copilot", "session-state", "00000000-0000-4000-8000-0000000000c1"),
        started_at: new Date(t0 + 30_000).toISOString(),
        started_epoch: (t0 + 30_000) / 1000,
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
      "utf8",
    );
    const preInitLines = [
      JSON.stringify({
        seq: 1,
        ts: new Date(t0 + 30_100).toISOString(),
        elapsed_s: 0.1,
        kind: "start",
        line: `[agy 00:00] start run_id=${runId}`,
      }),
      JSON.stringify({
        seq: 2,
        ts: new Date(t0 + 33_000).toISOString(),
        elapsed_s: 3.0,
        kind: "cmd_start",
        line: "[agy 00:03] cmd start: workspace baseline check",
      }),
    ];
    fs.writeFileSync(path.join(runDir, "progress.jsonl"), preInitLines.join("\n") + "\n", "utf8");

    const preInitStatus = readAgyRunStatusById(runId, {
      runsDir,
      nowMs: t0 + 37_000,
      checkPid: (p) => p === 41001,
    }) as Record<string, unknown> | null;
    const preInitProg = readAgyRunProgressById(runId, {
      runsDir,
      nowMs: t0 + 37_000,
      checkPid: (p) => p === 41001,
    }) as Record<string, unknown> | null;
    assert.ok(preInitStatus && preInitProg);
    assert.equal(preInitStatus.alive, true);
    assert.equal(preInitStatus.healthState, "running");
    assert.equal(preInitStatus.conversationId ?? null, null);
    assert.equal(preInitStatus.conversationState, "initializing");
    assert.equal(preInitProg.conversationId ?? null, null);
    assert.equal(preInitProg.conversationState, "initializing");

    // 2. `init` arrives at +40s, followed by >72KB of progress records AND an unterminated fragmented trailing line!
    //    Even when `run_meta.json` lacks `conversation_id` (legacy live run), head+tail reader preserves `rootConvId`
    //    and ignores the half-flushed trailing JSON fragment while alive!
    const initLine = JSON.stringify({
      seq: 3,
      ts: new Date(t0 + 40_000).toISOString(),
      elapsed_s: 10.0,
      kind: "init",
      conversation_id: rootConvId,
      model: "gemini-2.5-pro-high",
      line: `[agy 00:10] init conv=${rootConvId} model=gemini-2.5-pro-high`,
    });
    const bulkLines: string[] = [...preInitLines, initLine];
    for (let i = 4; i <= 360; i += 1) {
      bulkLines.push(
        JSON.stringify({
          seq: i,
          ts: new Date(t0 + 40_000 + i * 100).toISOString(),
          elapsed_s: 10 + i * 0.1,
          kind: i % 10 === 0 ? "heartbeat" : "tool",
          steps: i,
          tool_steps: i - 3,
          active: "read_file",
          line: `[agy 00:${String(10 + Math.floor(i / 10)).padStart(2, "0")}] tool step ${i} ${"x".repeat(170)}`,
        }),
      );
    }
    // Mirrored child `[verify]` init line without conversation_id must NEVER clear or overwrite rootConvId
    bulkLines.push(
      JSON.stringify({
        seq: 361,
        ts: new Date(t0 + 80_000).toISOString(),
        elapsed_s: 50.0,
        kind: "init",
        stage: "verify",
        line: `[agy 00:50] [verify] init conv=${childVerifyConvId} model=gemini-2.5-flash`,
      }),
    );
    const unterminatedFragment = `{"seq":362,"ts":"${new Date(t0 + 81_000).toISOString()}","kind":"init","conversation_id":"00000000-0000-4000-8000-fragment`;
    const bigProgressContent = bulkLines.join("\n") + "\n" + unterminatedFragment;
    assert.ok(Buffer.byteLength(bigProgressContent, "utf8") > 72_000, "fixture must exceed 64KB detail tail");
    fs.writeFileSync(path.join(runDir, "progress.jsonl"), bigProgressContent, "utf8");

    // Attach an active `--verify` child stage with its own distinct `childVerifyConvId`
    const verifyRunId = `${runId}-verify`;
    const verifyDir = path.join(runsDir, verifyRunId);
    fs.mkdirSync(verifyDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "run_meta.json"),
      JSON.stringify({
        run_id: runId,
        pid: 41001,
        active_child_run_id: verifyRunId,
        active_stage: "verify",
        child_run_ids: [verifyRunId],
        cwd: workspaceDir,
        origin_cwd: path.join(tmp, ".copilot", "session-state", "00000000-0000-4000-8000-0000000000c1"),
        started_at: new Date(t0 + 30_000).toISOString(),
        started_epoch: (t0 + 30_000) / 1000,
        status: "running",
        requested_model: "gemini-2.5-pro",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(verifyDir, "run_meta.json"),
      JSON.stringify({
        run_id: verifyRunId,
        parent_run_id: runId,
        is_child_stage: true,
        stage: "verify",
        pid: 41002,
        cwd: workspaceDir,
        origin_cwd: path.join(tmp, ".copilot", "session-state", "00000000-0000-4000-8000-0000000000c1"),
        started_at: new Date(t0 + 79_000).toISOString(),
        started_epoch: (t0 + 79_000) / 1000,
        status: "running",
        conversation_id: childVerifyConvId,
        conversation_state: "ready",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(verifyDir, "progress.jsonl"),
      JSON.stringify({
        seq: 1,
        ts: new Date(t0 + 80_000).toISOString(),
        elapsed_s: 1.0,
        kind: "init",
        conversation_id: childVerifyConvId,
        model: "gemini-2.5-flash",
        line: `[agy 00:01] init conv=${childVerifyConvId}`,
      }) + "\n",
      "utf8",
    );

    const liveBigStatus = readAgyRunStatusById(runId, {
      runsDir,
      nowMs: t0 + 82_000,
      checkPid: (p) => p === 41001 || p === 41002,
    }) as Record<string, unknown> | null;
    const liveBigProg = readAgyRunProgressById(runId, {
      runsDir,
      nowMs: t0 + 82_000,
      checkPid: (p) => p === 41001 || p === 41002,
    }) as Record<string, unknown> | null;
    assert.ok(liveBigStatus && liveBigProg);
    assert.equal(liveBigStatus.conversationId, rootConvId, ">64KB live log + child verify rollup must preserve root conversationId");
    assert.equal(liveBigStatus.conversationState, "ready");
    assert.equal(liveBigStatus.activeStage, "verify");
    assert.equal(liveBigProg.conversationId, rootConvId);
    assert.equal(liveBigProg.conversationState, "ready");

    // 3. Failed `--resume` run with real `agy` CLI error shape `conversation "<UUID>" not found` vs crash-before-init run
    const badResumeRunId = "20261130-095000-badres";
    const badResumeDir = path.join(runsDir, badResumeRunId);
    fs.mkdirSync(badResumeDir, { recursive: true });
    fs.writeFileSync(
      path.join(badResumeDir, "summary.json"),
      JSON.stringify({
        run_id: badResumeRunId,
        status: "error",
        detail: `conversation "${badResumeConvId}" not found`,
        conversation_id: badResumeConvId,
        client_selected_model: null,
        cwd: workspaceDir,
        origin_cwd: path.join(tmp, ".copilot", "session-state", "00000000-0000-4000-8000-0000000000c1"),
      }),
      "utf8",
    );
    const badStatus = readAgyRunStatusById(badResumeRunId, {
      runsDir,
      nowMs: t0 + 90_000,
      checkPid: () => false,
    }) as Record<string, unknown> | null;
    assert.ok(badStatus);
    assert.equal(badStatus.healthState, "failed");
    assert.equal(badStatus.conversationId ?? null, null, "failed uninitialized resume must NEVER expose echoed bad conversationId");
    assert.equal(badStatus.conversationState, "not_found");

    // 3b. Exact 32KB & 64KB head/tail seam boundaries where `stat.size - tailBytes` lands inside Line 2 (`init`)!
    const seamConvId = "00000000-0000-4000-8000-0000000000e1";
    for (const [seamIdx, targetTailBytes] of [32_768, 65_536].entries()) {
      const seamRunId = `20261130-09501${seamIdx}-seam0${seamIdx}`;
      const seamDir = path.join(runsDir, seamRunId);
      fs.mkdirSync(seamDir, { recursive: true });
      fs.writeFileSync(
        path.join(seamDir, "run_meta.json"),
        JSON.stringify({
          run_id: seamRunId,
          pid: 43000 + seamIdx,
          cwd: workspaceDir,
          started_at: new Date(t0 + 45_000).toISOString(),
          started_epoch: (t0 + 45_000) / 1000,
          status: "running",
        }),
        "utf8",
      );
      const line1 =
        JSON.stringify({
          seq: 1,
          ts: new Date(t0 + 45_100).toISOString(),
          elapsed_s: 0.1,
          kind: "start",
          line: `[agy 00:00] start run_id=${seamRunId}`,
        }) + "\n";
      const line2 =
        JSON.stringify({
          seq: 2,
          ts: new Date(t0 + 46_000).toISOString(),
          elapsed_s: 1.0,
          kind: "init",
          conversation_id: seamConvId,
          model: "gemini-2.5-pro-high",
          line: `[agy 00:01] init conv=${seamConvId} model=gemini-2.5-pro-high`,
        }) + "\n";
      const line1Bytes = Buffer.byteLength(line1, "utf8");
      const line2Bytes = Buffer.byteLength(line2, "utf8");
      const desiredStartOffset = line1Bytes + Math.floor(line2Bytes / 2);
      const desiredTotalBytes = targetTailBytes + desiredStartOffset;
      let rest = "";
      let seqN = 3;
      while (line1Bytes + line2Bytes + Buffer.byteLength(rest, "utf8") < desiredTotalBytes - 220) {
        rest +=
          JSON.stringify({
            seq: seqN,
            ts: new Date(t0 + 46_000 + seqN * 10).toISOString(),
            elapsed_s: 1 + seqN * 0.01,
            kind: "tool",
            tool_steps: seqN - 2,
            line: `[agy 00:02] step ${seqN} ${"z".repeat(120)}`,
          }) + "\n";
        seqN += 1;
      }
      const curLen = line1Bytes + line2Bytes + Buffer.byteLength(rest, "utf8");
      const padNeeded = Math.max(0, desiredTotalBytes - curLen - 95);
      rest +=
        JSON.stringify({
          seq: seqN,
          ts: new Date(t0 + 50_000).toISOString(),
          elapsed_s: 5.0,
          kind: "heartbeat",
          steps: seqN,
          tool_steps: seqN - 2,
          line: `[agy 00:05] hb ${"p".repeat(padNeeded)}`,
        }) + "\n";
      const seamContent = line1 + line2 + rest;
      const actualStartOffset = Buffer.byteLength(seamContent, "utf8") - targetTailBytes;
      assert.ok(
        actualStartOffset > line1Bytes && actualStartOffset < line1Bytes + line2Bytes - 2,
        `seam startOffset (${actualStartOffset}) must fall strictly inside line 2 [${line1Bytes}, ${line1Bytes + line2Bytes})`,
      );
      fs.writeFileSync(path.join(seamDir, "progress.jsonl"), seamContent, "utf8");

      const seamStatus = readAgyRunStatusById(seamRunId, {
        runsDir,
        nowMs: t0 + 51_000,
        checkPid: (p) => p === 43000 + seamIdx,
      }) as Record<string, unknown> | null;
      const seamProg = readAgyRunProgressById(seamRunId, {
        runsDir,
        nowMs: t0 + 51_000,
        checkPid: (p) => p === 43000 + seamIdx,
      }) as Record<string, unknown> | null;
      assert.equal(seamStatus?.conversationId, seamConvId, `seam at ${targetTailBytes} must preserve root init in status`);
      assert.equal(seamStatus?.conversationState, "ready");
      assert.equal(seamProg?.conversationId, seamConvId, `seam at ${targetTailBytes} must preserve root init in progress`);
      assert.equal(seamProg?.conversationState, "ready");
    }

    // 3c. Retry precedence: Attempt 1 `init(staleAtt1)` in head, Attempt 2 `init(authAtt2)` in middle gap (>36KB from start AND >65KB from end)
    //     Authoritative `summary.json` / `run_meta.json` MUST win over stale head `init`; and terminal `missing` must NOT resurrect `staleAtt1`!
    const staleAtt1 = "00000000-0000-4000-8000-0000000000e2";
    const authAtt2 = "00000000-0000-4000-8000-0000000000e3";
    const retryRunId = "20261130-095030-retry2";
    const retryDir = path.join(runsDir, retryRunId);
    fs.mkdirSync(retryDir, { recursive: true });
    const retryLines: string[] = [
      JSON.stringify({ seq: 1, ts: new Date(t0 + 60_000).toISOString(), kind: "start", line: "[agy 00:00] start" }),
      JSON.stringify({ seq: 2, ts: new Date(t0 + 61_000).toISOString(), kind: "init", attempt: 1, conversation_id: staleAtt1, line: `[agy 00:01] init conv=${staleAtt1}` }),
    ];
    let rSeq = 3;
    while (Buffer.byteLength(retryLines.join("\n"), "utf8") < 40_000) {
      retryLines.push(JSON.stringify({ seq: rSeq, ts: new Date(t0 + 61_100).toISOString(), kind: "says", attempt: 1, line: `[agy 00:01] pre ${"m".repeat(180)}` }));
      rSeq += 1;
    }
    retryLines.push(JSON.stringify({ seq: rSeq++, ts: new Date(t0 + 62_000).toISOString(), kind: "warning", code: "MODEL_DOWNGRADE", line: "[agy 00:02] warning MODEL_DOWNGRADE" }));
    retryLines.push(JSON.stringify({ seq: rSeq++, ts: new Date(t0 + 63_000).toISOString(), kind: "init", attempt: 2, conversation_id: authAtt2, line: `[agy 00:03] init conv=${authAtt2}` }));
    const beforeTailLen = Buffer.byteLength(retryLines.join("\n"), "utf8");
    while (Buffer.byteLength(retryLines.join("\n"), "utf8") - beforeTailLen < 70_000) {
      retryLines.push(JSON.stringify({ seq: rSeq, ts: new Date(t0 + 64_000).toISOString(), kind: "tool", attempt: 2, tool_steps: rSeq, line: `[agy 00:04] work ${"w".repeat(180)}` }));
      rSeq += 1;
    }
    fs.writeFileSync(path.join(retryDir, "progress.jsonl"), retryLines.join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(retryDir, "run_meta.json"),
      JSON.stringify({
        run_id: retryRunId,
        pid: 44001,
        cwd: workspaceDir,
        started_at: new Date(t0 + 60_000).toISOString(),
        started_epoch: (t0 + 60_000) / 1000,
        status: "ok_with_warning",
        attempt: 2,
        conversation_id: authAtt2,
        conversation_state: "ready",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(retryDir, "summary.json"),
      JSON.stringify({
        run_id: retryRunId,
        status: "ok_with_warning",
        conversation_id: authAtt2,
        conversation_state: "ready",
        client_selected_model: "gemini-2.5-pro",
        cwd: workspaceDir,
      }),
      "utf8",
    );
    const retryDoneStatus = readAgyRunStatusById(retryRunId, {
      runsDir,
      nowMs: t0 + 95_000,
      checkPid: () => false,
    }) as Record<string, unknown> | null;
    assert.equal(retryDoneStatus?.conversationId, authAtt2, "authoritative summary.conversation_id must win over stale head init");
    assert.equal(retryDoneStatus?.conversationState, "ready");

    // When attempt 2 failed before `init` (`conversation_state: "missing"`, `conversation_id: null`), stale head `init` must NOT resurrect!
    const retryFailId = "20261130-095040-retryf";
    const retryFailDir = path.join(runsDir, retryFailId);
    fs.mkdirSync(retryFailDir, { recursive: true });
    fs.writeFileSync(path.join(retryFailDir, "progress.jsonl"), retryLines.slice(0, 6).join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(retryFailDir, "summary.json"),
      JSON.stringify({
        run_id: retryFailId,
        status: "error",
        detail: "attempt 2 failed before init",
        conversation_id: null,
        conversation_state: "missing",
        cwd: workspaceDir,
      }),
      "utf8",
    );
    const retryFailStatus = readAgyRunStatusById(retryFailId, {
      runsDir,
      nowMs: t0 + 96_000,
      checkPid: () => false,
    }) as Record<string, unknown> | null;
    assert.equal(retryFailStatus?.conversationId ?? null, null);
    assert.equal(retryFailStatus?.conversationState, "missing");

    const crashedRunId = "20261130-095100-crash1";
    const crashedDir = path.join(runsDir, crashedRunId);
    fs.mkdirSync(crashedDir, { recursive: true });
    fs.writeFileSync(
      path.join(crashedDir, "run_meta.json"),
      JSON.stringify({
        run_id: crashedRunId,
        pid: 49999,
        cwd: workspaceDir,
        started_at: new Date(t0 + 50_000).toISOString(),
        started_epoch: (t0 + 50_000) / 1000,
        status: "running",
      }),
      "utf8",
    );
    const crashedStatus = readAgyRunStatusById(crashedRunId, {
      runsDir,
      nowMs: t0 + 300_000,
      checkPid: () => false,
    }) as Record<string, unknown> | null;
    assert.ok(crashedStatus);
    assert.equal(crashedStatus.healthState, "dead");
    assert.equal(crashedStatus.conversationId ?? null, null);
    assert.equal(crashedStatus.conversationState, "missing");

    // 4. Simultaneous runs in the SAME workspace from two separate chats -> strict per-chat provenance
    const peerRunId = "20261130-094700-peer99";
    const peerDir = path.join(runsDir, peerRunId);
    fs.mkdirSync(peerDir, { recursive: true });
    fs.writeFileSync(
      path.join(peerDir, "run_meta.json"),
      JSON.stringify({
        run_id: peerRunId,
        pid: 42001,
        cwd: workspaceDir,
        origin_cwd: path.join(tmp, ".copilot", "session-state", "00000000-0000-4000-8000-0000000000c2"),
        started_at: new Date(t0 + 35_000).toISOString(),
        started_epoch: (t0 + 35_000) / 1000,
        status: "running",
        conversation_id: peerConvId,
        conversation_state: "ready",
      }),
      "utf8",
    );
    const scanned = scanRecentAgyRuns(t0 + 82_000, 12, {
      runsDir,
      checkPid: (p) => p === 41001 || p === 41002 || p === 42001,
    });
    const matchChat1 = matchAgyRunForSession(
      {
        sessionUri: "ahp-session:/00000000-0000-4000-8000-0000000000c1",
        folder: workspaceDir,
        statusKey: "running",
      },
      scanned,
      t0 + 82_000,
      { runsDir, sameFolderActiveSessionCount: 2 },
    ) as Record<string, unknown> | null;
    const matchChat2 = matchAgyRunForSession(
      {
        sessionUri: "ahp-session:/00000000-0000-4000-8000-0000000000c2",
        folder: workspaceDir,
        statusKey: "running",
      },
      scanned,
      t0 + 82_000,
      { runsDir, sameFolderActiveSessionCount: 2 },
    ) as Record<string, unknown> | null;
    assert.equal(matchChat1?.runId, runId);
    assert.equal(matchChat1?.conversationId, rootConvId);
    assert.equal(matchChat2?.runId, peerRunId);
    assert.equal(matchChat2?.conversationId, peerConvId);
  } finally {
    clearAgyRunsCache();
    clearHealthMonitorState();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ConvIdPhoneSubmission: accepted-but-ack-lost AHP reconciliation, uncertain wire failure without duplicate send, read-only sendReceipt lookup, and optional sessions.watch nonce", async () => {
  // 1. Optional `nonce` in watch subscriptions must never fail Zod parsing
  assert.doesNotThrow(() => sessionsWatchSub.input.parse({}));
  assert.doesNotThrow(() => sessionsWatchSub.input.parse({ nonce: undefined }));
  assert.doesNotThrow(() => chatWatchSub.input.parse({ sessionUri: "ahp-session:/1", maxTurns: 10 }));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-convid-send-"));
  const entriesDir = path.join(tmp, "entries");
  fs.mkdirSync(entriesDir, { recursive: true });
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-convid-send-${crypto.randomUUID()}`
      : path.join(tmp, "convid-send.sock");
  const authToken = "convid-send-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "convid-send-inst",
      protocolVersion: "1.2.0",
      connectionToken: authToken,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const prevDisable = process.env.VSC_DISABLE_STALL_PUSH;
  process.env.VSC_DISABLE_STALL_PUSH = "1";
  clearServerDedupeState();
  clearHealthMonitorState();

  const sessionUri = "ahp-session:/00000000-0000-4000-8000-000000000031";
  const chatUri = "ahp-chat:/00000000-0000-4000-8000-000000000032";
  const secondaryChatUri = "ahp-chat:/00000000-0000-4000-8000-000000000033";
  let hostRunning = false;
  const acceptedTurns: Array<{ id: string; startedAt: string; text: string }> = [];
  const acceptedPending: Array<{ id: string; kind: string; text: string }> = [];
  let dispatchCount = 0;
  let lastClientId = "";
  let nextDispatchBehavior: "accept_and_drop_socket" | "drop_without_recording" | "normal_ack" =
    "accept_and_drop_socket";

  const server = createMockAhpServer(authToken, (api) => {
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        lastClientId = String(msg.params?.clientId || "");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "1.2.0",
              serverSeq: 1,
              snapshots: [
                {
                  resource: ROOT_CHANNEL,
                  fromSeq: 1,
                  state: {
                    agents: [
                      {
                        provider: "copilotcli",
                        models: [{
                          id: DEFAULT_MODEL_ID,
                          name: "Claude",
                          maxInputTokens: 200000,
                          configSchema: {
                            properties: {
                              thinkingLevel: {
                                enum: ["low", "medium", "high", "xhigh", "max"],
                                default: "medium",
                              },
                            },
                          },
                        }],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: sessionUri,
                  defaultChat: chatUri,
                  provider: "copilotcli",
                  title: "Synthetic Send Test",
                  status: hostRunning ? SessionStatus.InProgress : SessionStatus.Idle,
                  modifiedAt: "2026-11-30T02:00:00Z",
                  chats: [
                    { resource: chatUri, title: "Main", status: hostRunning ? SessionStatus.InProgress : SessionStatus.Idle },
                    { resource: secondaryChatUri, title: "Stage", status: SessionStatus.Idle },
                  ],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-session:")) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Synthetic Send Test",
                    status: hostRunning ? SessionStatus.InProgress : SessionStatus.Idle,
                    defaultChat: chatUri,
                    chats: [
                      { resource: chatUri, title: "Main", status: hostRunning ? SessionStatus.InProgress : SessionStatus.Idle },
                      { resource: secondaryChatUri, title: "Stage", status: SessionStatus.Idle },
                    ],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else if (ch === secondaryChatUri) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.Idle,
                    turns: [],
                    steeringMessage: null,
                    queuedMessages: [],
                  },
                },
              },
            }),
          );
        } else {
          const active = hostRunning && acceptedTurns.length > 0 ? acceptedTurns[acceptedTurns.length - 1] : null;
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: hostRunning ? SessionStatus.InProgress : SessionStatus.Idle,
                    turns: acceptedTurns.map((t) => ({
                      id: t.id,
                      startedAt: t.startedAt,
                      message: { text: t.text },
                      responseParts: [],
                      state: hostRunning && active?.id === t.id ? "running" : "complete",
                    })),
                    activeTurn: active
                      ? {
                          id: active.id,
                          startedAt: active.startedAt,
                          message: { text: active.text },
                          responseParts: [],
                        }
                      : undefined,
                    steeringMessage: (() => {
                      const st = acceptedPending.find((p) => p.kind === "steering");
                      return st ? { id: st.id, kind: "steering", message: { text: st.text } } : null;
                    })(),
                    queuedMessages: acceptedPending
                      .filter((p) => p.kind === "queued")
                      .map((p) => ({ id: p.id, kind: "queued", message: { text: p.text } })),
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "dispatchAction") {
        dispatchCount += 1;
        const action = (msg.params?.action ?? {}) as Record<string, unknown>;
        if (nextDispatchBehavior === "accept_and_drop_socket") {
          if (action.type === ActionType.ChatTurnStarted) {
            hostRunning = true;
            acceptedTurns.push({
              id: String(action.turnId),
              startedAt: String(action.startedAt || "2026-11-30T02:00:01Z"),
              text: String((action.message as Record<string, unknown>)?.text || ""),
            });
          } else if (action.type === "chat/pendingMessageSet") {
            acceptedPending.push({
              id: String(action.id),
              kind: String(action.kind || "queued"),
              text: String(((action.message as Record<string, unknown>)?.text ?? action.text) || ""),
            });
          }
          api.close();
          return;
        }
        if (nextDispatchBehavior === "drop_without_recording") {
          api.close();
          return;
        }
        if (action.type === "chat/pendingMessageRemoved") {
          const rmId = String(action.id || "");
          const idx = acceptedPending.findIndex((p) => p.id === rmId);
          if (idx >= 0) acceptedPending.splice(idx, 1);
        }
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: msg.params?.channel,
              origin: { clientId: lastClientId, clientSeq: msg.params?.clientSeq },
              action,
            },
          }),
        );
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    // Case A: AHP accepts `ChatTurnStarted`, then pipe drops BEFORE action echo -> server reconciles via read-only check with 1 dispatch!
    nextDispatchBehavior = "accept_and_drop_socket";
    const sentTurn = await handleSendFollowUp(
      {
        requestId: "req-turn-ack-lost-1",
        sessionUri,
        chatUri,
        prompt: "follow-up across socket drop",
        model: DEFAULT_MODEL_ID,
        thinking: "max",
        thinkingExplicit: true,
        mode: "send",
      },
      { entriesDir },
    );
    assert.equal(dispatchCount, 1, "must NOT auto-resend duplicate dispatchAction");
    assert.equal(sentTurn.turnId, acceptedTurns[0].id, "reconciled turnId must match deterministic dispatched turnId");
    assert.equal(
      resolveSentTurnRequestedModel(sessionUri, sentTurn.turnId, null),
      DEFAULT_MODEL_ID,
      "accepted turn must retain the explicit bridge-requested model separately from host usage",
    );
    assert.deepEqual(
      resolveSentTurnRequestedThinking(sessionUri, sentTurn.turnId),
      {
        requestedThinking: "max",
        requestedThinkingSource: "explicit",
      },
      "accepted turn must retain the explicit requested tier when the host drops model.config",
    );

    // Read-only `checkSendRequestId` on `handleGetSessionDetail` confirms server receipt if phone missed RPC response
    const detailAfterAccepted = (await handleGetSessionDetail(
      {
        sessionUri,
        chatUri,
        turns: 5,
        checkSendRequestId: "req-turn-ack-lost-1",
      } as Parameters<typeof handleGetSessionDetail>[0],
      { entriesDir },
    )) as Record<string, unknown>;
    assert.deepEqual(
      (detailAfterAccepted.sendReceipt as Record<string, unknown>)?.status,
      "accepted",
    );
    const acceptedDetailTurn = ((detailAfterAccepted.detail as Record<string, unknown>).turns as Array<
      Record<string, unknown>
    >).find((turn) => turn.id === sentTurn.turnId);
    assert.equal(acceptedDetailTurn?.thinking, null);
    assert.equal(acceptedDetailTurn?.requestedThinking, "max");

    // Case B: Running turn + `queue` (`chat/pendingMessageSet`) accepted by AHP before pipe drop -> reconciles cleanly!
    nextDispatchBehavior = "accept_and_drop_socket";
    const sentQueued = await handleSendFollowUp(
      {
        requestId: "req-queue-ack-lost-2",
        sessionUri,
        chatUri,
        prompt: "queued follow-up across socket drop",
        model: DEFAULT_MODEL_ID,
        thinking: "xhigh",
        thinkingExplicit: true,
        mode: "queue",
      },
      { entriesDir },
    );
    assert.equal(dispatchCount, 2, "must dispatch exactly once for queue");
    assert.equal(sentQueued.pendingId, acceptedPending[0].id);
    assert.deepEqual(
      resolveSentTurnSelection({
        sessionUri,
        chatUri,
        pendingId: sentQueued.pendingId!,
      }),
      {
        sessionUri,
        chatUri,
        pendingId: sentQueued.pendingId,
        model: DEFAULT_MODEL_ID,
        thinking: "xhigh",
        thinkingExplicit: true,
        promptHash: resolveSentTurnSelection({
          sessionUri,
          chatUri,
          pendingId: sentQueued.pendingId!,
        })?.promptHash,
        recordedAt: resolveSentTurnSelection({
          sessionUri,
          chatUri,
          pendingId: sentQueued.pendingId!,
        })?.recordedAt ?? "",
      },
      "queued send must persist its tier before host consumption",
    );
    const queuedConsumption = applyAhpActionToDetail(
      detailAfterAccepted.detail as SessionDetail,
      {
        channel: chatUri,
        action: {
          type: ActionType.ChatTurnStarted,
          turnId: "queued-consumed-turn",
          queuedMessageId: sentQueued.pendingId,
          startedAt: "2026-11-30T02:01:00Z",
          message: {
            text: "queued follow-up across socket drop",
            model: { id: DEFAULT_MODEL_ID },
          },
        },
      },
    );
    const queuedTurn = queuedConsumption.detail.turns.find(
      (turn) => turn.id === "queued-consumed-turn",
    );
    assert.equal(
      queuedTurn?.requestedThinking,
      "xhigh",
      "queued selection provenance must transfer to the eventual turn even when host drops model.config",
    );
    assert.equal(queuedTurn?.requestedThinkingSource, "explicit");

    // Case C: Wire drops after `dispatchAction` write and item is NOT observable (e.g. steering already consumed or dropped) ->
    // MUST throw `SEND_ACCEPTANCE_UNCERTAIN` without auto-retrying, and record `uncertain` receipt!
    nextDispatchBehavior = "drop_without_recording";
    await assert.rejects(
      () =>
        handleSendFollowUp(
          {
            requestId: "req-steer-uncertain-3",
            sessionUri,
            chatUri,
            prompt: "uncertain steer",
            mode: "steer",
          },
          { entriesDir },
        ),
      (err: unknown) => err instanceof BridgeError && err.code === "SEND_ACCEPTANCE_UNCERTAIN",
    );
    assert.equal(dispatchCount, 3, "uncertain wire failure must NEVER auto-retry dispatch");
    const detailAfterUncertain = (await handleGetSessionDetail(
      {
        sessionUri,
        chatUri,
        turns: 5,
        checkSendRequestId: "req-steer-uncertain-3",
      } as Parameters<typeof handleGetSessionDetail>[0],
      { entriesDir },
    )) as Record<string, unknown>;
    assert.equal(
      (detailAfterUncertain.sendReceipt as Record<string, unknown>)?.status,
      "uncertain",
    );

    // Multi-chat `chatUri` isolation: querying `secondaryChatUri` on the same session MUST NOT match `chatUri`'s receipt!
    const detailOtherChat = (await handleGetSessionDetail(
      {
        sessionUri,
        chatUri: secondaryChatUri,
        turns: 5,
        checkSendRequestId: "req-turn-ack-lost-1",
      } as Parameters<typeof handleGetSessionDetail>[0],
      { entriesDir },
    )) as Record<string, unknown>;
    assert.equal(
      (detailOtherChat.sendReceipt as Record<string, unknown>)?.status,
      "not_found",
      "sendReceipt must verify chatUri on multi-chat sessions",
    );

    // Case D: `replacePending` across `SEND_ACCEPTANCE_UNCERTAIN` -> when host later records the new item,
    // deduplicated `handleSendFollowUp` executes `replacePending`, removes original queued item, and records `replacedPending` in `sendReceipt`!
    const origQueuedText = "original queued prompt before edit";
    acceptedPending.push({ id: "q-orig-srv-1", kind: "queued", text: origQueuedText });
    nextDispatchBehavior = "drop_without_recording";
    let capturedPendingId = "";
    await assert.rejects(
      () =>
        handleSendFollowUp(
          {
            requestId: "req-replace-uncertain-4",
            sessionUri,
            chatUri,
            prompt: "edited queued prompt",
            mode: "queue",
            replacePending: {
              id: "q-orig-srv-1",
              kind: "queued",
              expectedTextHash: crypto.createHash("sha256").update(origQueuedText, "utf8").digest("hex"),
            },
          },
          { entriesDir },
        ),
      (err: unknown) => {
        if (err instanceof BridgeError && err.code === "SEND_ACCEPTANCE_UNCERTAIN") {
          const det = (err.details ?? {}) as Record<string, unknown>;
          capturedPendingId = String(det.pendingId || "");
          return true;
        }
        return false;
      },
    );
    assert.ok(capturedPendingId.length > 0);
    // Host finishes recording `capturedPendingId`; now deduplicated retry reconciles WITHOUT re-dispatching the message AND removes `q-orig-srv-1`!
    acceptedPending.push({ id: capturedPendingId, kind: "queued", text: "edited queued prompt" });
    nextDispatchBehavior = "normal_ack";
    const reconciledReplace = await handleSendFollowUp(
      {
        requestId: "req-replace-uncertain-4",
        sessionUri,
        chatUri,
        prompt: "edited queued prompt",
        mode: "queue",
      },
      { entriesDir },
    );
    assert.equal(reconciledReplace.deduplicated, true);
    assert.equal(reconciledReplace.reconciled, true);
    assert.equal(reconciledReplace.replacedPending?.removed, true);
    assert.equal(reconciledReplace.replacedPending?.status, "removed");
    assert.equal(
      acceptedPending.some((p) => p.id === "q-orig-srv-1"),
      false,
      "original queued item must be removed once uncertain edit send reconciles",
    );
    const detailWithReplacedReceipt = (await handleGetSessionDetail(
      {
        sessionUri,
        chatUri,
        turns: 5,
        checkSendRequestId: "req-replace-uncertain-4",
      } as Parameters<typeof handleGetSessionDetail>[0],
      { entriesDir },
    )) as Record<string, unknown>;
    assert.equal(
      ((detailWithReplacedReceipt.sendReceipt as Record<string, unknown>)?.replacedPending as Record<string, unknown>)?.status,
      "removed",
    );
  } finally {
    cancelTurnWatchdog(sessionUri);
    clearServerDedupeState();
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDisable === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisable;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ConvIdVerify2ServerScopedSendAndPhase: scoped sendDedupe/sendReceipt rejects cross-chat, cross-session, mode, and prompt collisions, and classifies pre-dispatch vs post-dispatch error provenance authoritatively", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-convid-v2-srv-"));
  const entriesDir = path.join(tmp, "entries");
  const emptyEntriesDir = path.join(tmp, "empty-entries");
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(emptyEntriesDir, { recursive: true });
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-convid-v2-srv-${crypto.randomUUID()}`
      : path.join(tmp, "convid-v2-srv.sock");
  const authToken = "convid-v2-srv-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "convid-v2-srv-inst",
      protocolVersion: "1.2.0",
      connectionToken: authToken,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const prevDisable = process.env.VSC_DISABLE_STALL_PUSH;
  process.env.VSC_DISABLE_STALL_PUSH = "1";
  clearServerDedupeState();
  clearHealthMonitorState();

  const session1 = "ahp-session:/00000000-0000-4000-8000-0000000000c1";
  const session2 = "ahp-session:/00000000-0000-4000-8000-0000000000c2";
  const chatA = "ahp-chat:/00000000-0000-4000-8000-0000000000c3";
  const chatB = "ahp-chat:/00000000-0000-4000-8000-0000000000c4";
  const chatS2 = "ahp-chat:/00000000-0000-4000-8000-0000000000c5";

  const turnsByChat: Record<string, Array<{ id: string; startedAt: string; text: string }>> = {
    [chatA]: [],
    [chatB]: [],
    [chatS2]: [],
  };
  const dispatchesByChat: Record<string, number> = { [chatA]: 0, [chatB]: 0, [chatS2]: 0 };
  let totalDispatches = 0;
  let lastClientId = "";
  let nextPhaseFault:
    | "none"
    | "close_on_list"
    | "close_on_subscribe_chat"
    | "drop_after_dispatch_no_record"
    | "reject_action_with_socket_word" = "none";

  const server = createMockAhpServer(authToken, (api) => {
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        lastClientId = String(msg.params?.clientId || "");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "1.2.0",
              serverSeq: 1,
              snapshots: [
                {
                  resource: ROOT_CHANNEL,
                  fromSeq: 1,
                  state: {
                    agents: [
                      {
                        provider: "copilotcli",
                        models: [{ id: DEFAULT_MODEL_ID, name: "Standard Model", maxInputTokens: 200000 }],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      } else if (msg.method === "listSessions") {
        if (nextPhaseFault === "close_on_list") {
          nextPhaseFault = "none";
          api.close();
          return;
        }
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: session1,
                  defaultChat: chatA,
                  provider: "copilotcli",
                  title: "Peer Session One",
                  status: SessionStatus.Idle,
                  modifiedAt: "2026-11-30T03:00:00Z",
                  chats: [
                    { resource: chatA, title: "Peer A", status: SessionStatus.Idle },
                    { resource: chatB, title: "Peer B", status: SessionStatus.Idle },
                  ],
                },
                {
                  resource: session2,
                  defaultChat: chatS2,
                  provider: "copilotcli",
                  title: "Session Two",
                  status: SessionStatus.Idle,
                  modifiedAt: "2026-11-30T03:00:00Z",
                  chats: [{ resource: chatS2, title: "Main Two", status: SessionStatus.Idle }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch.startsWith("ahp-chat:") && nextPhaseFault === "close_on_subscribe_chat") {
          nextPhaseFault = "none";
          api.close();
          return;
        }
        if (ch === session1) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: session1,
                  fromSeq: 1,
                  state: {
                    title: "Peer Session One",
                    status: SessionStatus.Idle,
                    defaultChat: chatA,
                    chats: [
                      { resource: chatA, title: "Peer A", status: SessionStatus.Idle },
                      { resource: chatB, title: "Peer B", status: SessionStatus.Idle },
                    ],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else if (ch === session2) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: session2,
                  fromSeq: 1,
                  state: {
                    title: "Session Two",
                    status: SessionStatus.Idle,
                    defaultChat: chatS2,
                    chats: [{ resource: chatS2, title: "Main Two", status: SessionStatus.Idle }],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          const list = turnsByChat[ch] ?? [];
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.Idle,
                    turns: list.map((t) => ({
                      id: t.id,
                      startedAt: t.startedAt,
                      message: { text: t.text },
                      responseParts: [],
                      state: "complete",
                    })),
                    steeringMessage: null,
                    queuedMessages: [],
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "dispatchAction") {
        const ch = String(msg.params?.channel || "");
        const action = (msg.params?.action ?? {}) as Record<string, unknown>;
        totalDispatches += 1;
        dispatchesByChat[ch] = (dispatchesByChat[ch] ?? 0) + 1;
        if (nextPhaseFault === "drop_after_dispatch_no_record") {
          nextPhaseFault = "none";
          api.close();
          return;
        }
        if (nextPhaseFault === "reject_action_with_socket_word") {
          nextPhaseFault = "none";
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "action",
              params: {
                channel: ch,
                origin: { clientId: lastClientId, clientSeq: msg.params?.clientSeq },
                action,
                rejectionReason: "socket policy rejected",
              },
            }),
          );
          return;
        }
        if (action.type === ActionType.ChatTurnStarted) {
          turnsByChat[ch] = turnsByChat[ch] ?? [];
          turnsByChat[ch].push({
            id: String(action.turnId),
            startedAt: String(action.startedAt || "2026-11-30T03:00:01Z"),
            text: String((action.message as Record<string, unknown>)?.text || ""),
          });
        }
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: ch,
              origin: { clientId: lastClientId, clientSeq: msg.params?.clientSeq },
              action,
            },
          }),
        );
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    // 1. Repair #1: Peer A uncertain send -> Peer A recorded -> reusing Peer A's requestId on Peer B / Session 2 / edited prompt / different mode MUST fail closed (REQUEST_ID_CONFLICT), NEVER return Peer A's receipt or mutate Peer A's entry!
    const reqA = "v2-req-peer-a-1";
    const derivedA = deriveSubmissionIds(reqA);
    nextPhaseFault = "drop_after_dispatch_no_record";
    await assert.rejects(
      () =>
        handleSendFollowUp(
          { requestId: reqA, sessionUri: session1, chatUri: chatA, prompt: "Prompt for Peer A", mode: "send" },
          { entriesDir },
        ),
      (err: unknown) => err instanceof BridgeError && err.code === "SEND_ACCEPTANCE_UNCERTAIN",
    );
    assert.equal(dispatchesByChat[chatA], 1);
    // Host now finishes recording Peer A's turn
    turnsByChat[chatA].push({ id: derivedA.turnId, startedAt: "2026-11-30T03:00:02Z", text: "Prompt for Peer A" });

    // Cross-chat collision on Peer B with SAME requestId -> MUST throw REQUEST_ID_CONFLICT (definite pre-dispatch, NOT Peer A's receipt!)
    for (const badReq of [
      { label: "peer chat B", input: { requestId: reqA, sessionUri: session1, chatUri: chatB, prompt: "Prompt for Peer B", mode: "send" as const } },
      { label: "peer chat B same prompt", input: { requestId: reqA, sessionUri: session1, chatUri: chatB, prompt: "Prompt for Peer A", mode: "send" as const } },
      { label: "other session", input: { requestId: reqA, sessionUri: session2, chatUri: chatS2, prompt: "Prompt for Peer A", mode: "send" as const } },
      { label: "same chat edited prompt", input: { requestId: reqA, sessionUri: session1, chatUri: chatA, prompt: "Edited Prompt A", mode: "send" as const } },
      { label: "same chat different mode", input: { requestId: reqA, sessionUri: session1, chatUri: chatA, prompt: "Prompt for Peer A", mode: "queue" as const } },
    ]) {
      let caughtErr: unknown = null;
      await assert.rejects(
        () => handleSendFollowUp(badReq.input, { entriesDir }),
        (err: unknown) => {
          caughtErr = err;
          return err instanceof BridgeError && err.code === "REQUEST_ID_CONFLICT";
        },
        `${badReq.label} reusing reqA must fail closed with REQUEST_ID_CONFLICT`,
      );
      assert.equal(isUncertainFollowUpSendError(caughtErr), false, `${badReq.label} collision must be definite pre-dispatch`);
      assert.equal(
        isUncertainFollowUpSendError(new Error((caughtErr as Error).message)),
        false,
        `${badReq.label} wire-serialized collision must stay definite pre-dispatch`,
      );
    }
    assert.equal(dispatchesByChat[chatB], 0, "collision must dispatch 0 turns to Peer B");
    assert.equal(dispatchesByChat[chatS2], 0, "collision must dispatch 0 turns to Session 2");

    // Read-only receipt check on Peer B must NOT expose Peer A's receipt
    const receiptOnB = await handleGetSessionDetail(
      { sessionUri: session1, chatUri: chatB, turns: 5, checkSendRequestId: reqA },
      { entriesDir },
    );
    assert.equal(receiptOnB.sendReceipt?.status, "not_found");

    // Legitimate retry on Peer A with reqA + original prompt STILL reconciles Peer A cleanly!
    const reconA = await handleSendFollowUp(
      { requestId: reqA, sessionUri: session1, chatUri: chatA, prompt: "Prompt for Peer A", mode: "send" },
      { entriesDir },
    );
    assert.equal(reconA.deduplicated, true);
    assert.equal(reconA.reconciled, true);
    assert.equal(reconA.chatUri, chatA);
    assert.equal(reconA.turnId, derivedA.turnId);

    // Even AFTER Peer A's dedupe entry holds cached `value`, colliding on Peer B STILL rejects with REQUEST_ID_CONFLICT!
    await assert.rejects(
      () =>
        handleSendFollowUp(
          { requestId: reqA, sessionUri: session1, chatUri: chatB, prompt: "Prompt for Peer B", mode: "send" },
          { entriesDir },
        ),
      (err: unknown) => err instanceof BridgeError && err.code === "REQUEST_ID_CONFLICT",
      "cached accepted entry for Peer A must NEVER be returned to Peer B",
    );

    // Scoped receipt on Peer A carries target provenance; Peer B returns not_found
    const receiptOnA = await handleGetSessionDetail(
      { sessionUri: session1, chatUri: chatA, turns: 5, checkSendRequestId: reqA },
      { entriesDir },
    );
    assert.equal(receiptOnA.sendReceipt?.status, "accepted");
    assert.equal((receiptOnA.sendReceipt as Record<string, unknown>)?.chatUri, chatA);
    assert.equal((receiptOnA.sendReceipt as Record<string, unknown>)?.sessionUri, session1);
    assert.equal((receiptOnA.sendReceipt as Record<string, unknown>)?.requestId, reqA);

    // Peer B with its own distinct requestId succeeds cleanly and dispatches 1 real turn to Peer B
    const sentB = await handleSendFollowUp(
      { requestId: "v2-req-peer-b-1", sessionUri: session1, chatUri: chatB, prompt: "Prompt for Peer B", mode: "send" },
      { entriesDir },
    );
    assert.equal(sentB.deduplicated, false);
    assert.equal(sentB.chatUri, chatB);
    assert.equal(dispatchesByChat[chatB], 1);

    // Non-default Peer B requestId must NOT match default chat (`chatUri: null`)
    await assert.rejects(
      () =>
        handleSendFollowUp(
          { requestId: "v2-req-peer-b-1", sessionUri: session1, chatUri: null, prompt: "Prompt for Peer B", mode: "send" },
          { entriesDir },
        ),
      (err: unknown) => err instanceof BridgeError && err.code === "REQUEST_ID_CONFLICT",
      "Peer B requestId must reject collision with default chat (chatUri: null)",
    );

    // 2. Repair #2: Real pre-dispatch transport & validation failures vs post-dispatch uncertain failure
    const dispatchesBeforePre = totalDispatches;

    // 2a. Pre-dispatch CONNECTION_CLOSED during `listSessions` -> definite failure (NOT uncertain), sendDedupe cleared!
    nextPhaseFault = "close_on_list";
    let preListErr: unknown = null;
    await assert.rejects(
      () =>
        handleSendFollowUp(
          { requestId: "v2-req-pre-list", sessionUri: session1, chatUri: chatA, prompt: "Pre-dispatch list close" },
          { entriesDir },
        ),
      (err: unknown) => {
        preListErr = err;
        return err instanceof BridgeError && err.code === "CONNECTION_CLOSED";
      },
    );
    assert.equal(totalDispatches, dispatchesBeforePre, "pre-dispatch listSessions close dispatched 0 actions");
    assert.equal(isUncertainFollowUpSendError(preListErr), false, "pre-dispatch CONNECTION_CLOSED during listSessions must NOT be uncertain");
    assert.equal(isUncertainFollowUpSendError(new Error((preListErr as Error).message)), false, "wire-serialized pre-dispatch CONNECTION_CLOSED must NOT be uncertain");

    // 2b. Pre-dispatch CONNECTION_CLOSED during `subscribe(chat)` -> definite failure (NOT uncertain)
    nextPhaseFault = "close_on_subscribe_chat";
    let preSubErr: unknown = null;
    await assert.rejects(
      () =>
        handleSendFollowUp(
          { requestId: "v2-req-pre-sub", sessionUri: session1, chatUri: chatA, prompt: "Pre-dispatch subscribe close" },
          { entriesDir },
        ),
      (err: unknown) => {
        preSubErr = err;
        return err instanceof BridgeError && err.code === "CONNECTION_CLOSED";
      },
    );
    assert.equal(totalDispatches, dispatchesBeforePre);
    assert.equal(isUncertainFollowUpSendError(preSubErr), false, "pre-dispatch CONNECTION_CLOSED during subscribe must NOT be uncertain");
    assert.equal(isUncertainFollowUpSendError(new Error((preSubErr as Error).message)), false);

    // 2c. Pre-dispatch model unavailable with misleading "socket" & "timeout" words in model ID -> definite failure!
    let modelErr: unknown = null;
    await assert.rejects(
      () =>
        handleSendFollowUp(
          {
            requestId: "v2-req-bad-model",
            sessionUri: session1,
            chatUri: chatA,
            prompt: "Bad model test",
            model: "my-socket-timeout-lost-model",
          },
          { entriesDir },
        ),
      (err: unknown) => {
        modelErr = err;
        return err instanceof BridgeError && err.code === "MODEL_UNAVAILABLE";
      },
    );
    assert.equal(isUncertainFollowUpSendError(modelErr), false);
    assert.equal(isUncertainFollowUpSendError(new Error((modelErr as Error).message)), false);

    // 2d. Pre-dispatch NO_RUNNING_HOST -> definite failure!
    let noHostErr: unknown = null;
    await assert.rejects(
      () =>
        handleSendFollowUp(
          { requestId: "v2-req-no-host", sessionUri: session1, chatUri: chatA, prompt: "No host test" },
          { entriesDir: emptyEntriesDir },
        ),
      (err: unknown) => {
        noHostErr = err;
        return err instanceof BridgeError && err.code === "NO_RUNNING_HOST";
      },
    );
    assert.equal(isUncertainFollowUpSendError(noHostErr), false);
    assert.equal(isUncertainFollowUpSendError(new Error((noHostErr as Error).message)), false);

    // 2e. Host ACTION_REJECTED whose rejectionReason contains "socket" -> definite failure!
    nextPhaseFault = "reject_action_with_socket_word";
    let rejErr: unknown = null;
    await assert.rejects(
      () =>
        handleSendFollowUp(
          { requestId: "v2-req-rejected", sessionUri: session1, chatUri: chatA, prompt: "Rejected test" },
          { entriesDir },
        ),
      (err: unknown) => {
        rejErr = err;
        return err instanceof BridgeError && err.code === "ACTION_REJECTED";
      },
    );
    assert.equal(isUncertainFollowUpSendError(rejErr), false);
    assert.equal(isUncertainFollowUpSendError(new Error((rejErr as Error).message)), false);

    // 2f. Post-dispatch socket drop -> SEND_ACCEPTANCE_UNCERTAIN (MUST be uncertain!)
    nextPhaseFault = "drop_after_dispatch_no_record";
    let postDropErr: unknown = null;
    await assert.rejects(
      () =>
        handleSendFollowUp(
          { requestId: "v2-req-post-drop", sessionUri: session1, chatUri: chatA, prompt: "Post-dispatch drop" },
          { entriesDir },
        ),
      (err: unknown) => {
        postDropErr = err;
        return err instanceof BridgeError && err.code === "SEND_ACCEPTANCE_UNCERTAIN";
      },
    );
    assert.equal(isUncertainFollowUpSendError(postDropErr), true);
    assert.equal(isUncertainFollowUpSendError(new Error((postDropErr as Error).message)), true);

    // 2g. Direct provenance matrix for `isUncertainFollowUpSendError`
    const definiteCases: Array<[string, unknown]> = [
      ["CONNECT_TIMEOUT", new BridgeError("Timed out connecting to VS Code agent host endpoint", { code: "CONNECT_TIMEOUT" })],
      ["RPC_TIMEOUT initialize", new BridgeError('AHP request "initialize" timed out after 15000ms', { code: "RPC_TIMEOUT", details: { method: "initialize" } })],
      ["RPC_TIMEOUT listSessions", new BridgeError('AHP request "listSessions" timed out after 30000ms', { code: "RPC_TIMEOUT" })],
      ["RPC_TIMEOUT subscribe", new BridgeError('AHP request "subscribe" timed out after 30000ms', { code: "RPC_TIMEOUT" })],
      ["CONNECTION_CLOSED pre_dispatch", new BridgeError("Connection to VS Code agent host closed", { code: "CONNECTION_CLOSED", details: { dispatched: false, sendPhase: "pre_dispatch" } })],
      ["MODEL_FORBIDDEN socket", new BridgeError('Refused model "socket-pro": matches blocked rule', { code: "MODEL_FORBIDDEN" })],
      ["MODEL_REQUIRED", new BridgeError("No model specified", { code: "MODEL_REQUIRED" })],
      ["THINKING_UNSUPPORTED", new BridgeError('Thinking level "high" is not offered', { code: "THINKING_UNSUPPORTED" })],
      ["REF_AMBIGUOUS lost", new BridgeError('Ambiguous ref "lost socket"', { code: "REF_AMBIGUOUS" })],
      ["AMBIGUOUS_REF", new BridgeError("Ambiguous ref timeout", { code: "AMBIGUOUS_REF" })],
      ["bare word socket/lost", new Error('Validation failed: draft mentions "socket" and "lost"')],
    ];
    for (const [label, err] of definiteCases) {
      assert.equal(isUncertainFollowUpSendError(err), false, `expected definite (false) for ${label}`);
    }

    const uncertainCases: Array<[string, unknown]> = [
      ["SEND_ACCEPTANCE_UNCERTAIN", new BridgeError("uncertain [SEND_ACCEPTANCE_UNCERTAIN]", { code: "SEND_ACCEPTANCE_UNCERTAIN" })],
      ["ACTION_TIMEOUT", new BridgeError("Timed out waiting for action acknowledgement (chat/turnStarted)", { code: "ACTION_TIMEOUT", details: { dispatched: true } })],
      ["CONNECTION_CLOSED post_dispatch", new BridgeError("Connection to VS Code agent host closed", { code: "CONNECTION_CLOSED", details: { dispatched: true, sendPhase: "post_dispatch" } })],
      ["Paseo client RPC timeout", new Error("RPC request vsc.chat.send timed out after 15000ms")],
      ["Paseo client WS closed", new Error("WebSocket closed")],
      ["fetch failed", new Error("fetch failed")],
    ];
    for (const [label, err] of uncertainCases) {
      assert.equal(isUncertainFollowUpSendError(err), true, `expected uncertain (true) for ${label}`);
    }
  } finally {
    cancelTurnWatchdog(session1);
    cancelTurnWatchdog(session2);
    clearServerDedupeState();
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDisable === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisable;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ConvIdVerify2ProgressTailOrderingAndParity: out-of-order root seq, duplicate events, 32KB/64KB seams with reused attempt seqs, retry crash non-resurrection, child isolation, and initializing activeActivity parity without masking stalls/failures", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-convid-v2-tail-"));
  const runsDir = path.join(tmp, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const nowMs = Date.parse("2026-11-30T03:30:00Z");
  const isoAt = (offsetSec: number) => new Date(nowMs + offsetSec * 1000).toISOString();

  try {
    clearAgyRunsCache();

    // 1. Out-of-order root seq (`seq=1 start` -> `seq=3 cmd_start` -> `seq=2 init`) + duplicate init event
    const ooRunId = "v2-oo-root-init";
    const ooConvId = "00000000-0000-4000-8000-0000000000d1";
    const ooDir = path.join(runsDir, ooRunId);
    fs.mkdirSync(ooDir);
    fs.writeFileSync(
      path.join(ooDir, "run_meta.json"),
      JSON.stringify({
        run_id: ooRunId,
        pid: process.pid,
        started_at: isoAt(-30),
        conversation_state: "initializing",
        conversation_id: null,
      }),
    );
    fs.writeFileSync(
      path.join(ooDir, "progress.jsonl"),
      [
        JSON.stringify({ seq: 1, ts: isoAt(-29), elapsed_s: 1, kind: "start", line: "[agy 00:01] start" }),
        JSON.stringify({ seq: 3, ts: isoAt(-25), elapsed_s: 5, kind: "cmd_start", line: "[agy 00:05] cmd_start" }),
        JSON.stringify({ seq: 2, ts: isoAt(-26), elapsed_s: 4, kind: "init", conversation_id: ooConvId, model: "claude-opus-4.6", line: `[agy 00:04] init conv=${ooConvId}` }),
        JSON.stringify({ seq: 2, ts: isoAt(-26), elapsed_s: 4, kind: "init", conversation_id: ooConvId, model: "claude-opus-4.6", line: `[agy 00:04] init conv=${ooConvId}` }),
      ].join("\n") + "\n",
    );
    const ooStatus = readAgyRunStatusById(ooRunId, { runsDir, nowMs, checkPid: () => true });
    assert.equal(ooStatus?.conversationId, ooConvId, "out-of-order seq=2 init after seq=3 must NOT be dropped");
    assert.equal(ooStatus?.conversationState, "ready");
    assert.equal(ooStatus?.model, "claude-opus-4.6");

    // 2. Overlapping 32KB & 64KB seams where Attempt 1 and Attempt 2 BOTH reuse seq=1,2,3,
    //    `MODEL_DOWNGRADE` sits near the seam, Attempt 2 emits `seq=3` before `seq=2 init`,
    //    child `stage: "verify"` & foreign `run_id` are interleaved, and trailing line is fragmented!
    for (const seamKb of [32, 64]) {
      const seamRunId = `v2-seam-${seamKb}k-retry`;
      const att1Conv = "00000000-0000-4000-8000-0000000000d2";
      const att2Conv = seamKb === 32 ? "00000000-0000-4000-8000-0000000000d3" : "00000000-0000-4000-8000-0000000000d4";
      const childConv = "00000000-0000-4000-8000-0000000000d5";
      const foreignConv = "00000000-0000-4000-8000-0000000000d6";
      const seamDir = path.join(runsDir, seamRunId);
      fs.mkdirSync(seamDir);
      fs.writeFileSync(
        path.join(seamDir, "run_meta.json"),
        JSON.stringify({
          run_id: seamRunId,
          pid: process.pid,
          attempt: 2,
          started_at: isoAt(-120),
          conversation_state: "initializing",
          conversation_id: null,
        }),
      );
      const lines: string[] = [
        JSON.stringify({ seq: 1, ts: isoAt(-119), elapsed_s: 1, attempt: 1, kind: "start", line: "[agy 00:01] att1 start" }),
        JSON.stringify({ seq: 2, ts: isoAt(-118), elapsed_s: 2, attempt: 1, kind: "init", conversation_id: att1Conv, model: "model-v1", line: `[agy 00:02] init conv=${att1Conv}` }),
      ];
      let byteLen = Buffer.byteLength(lines.join("\n") + "\n", "utf8");
      const targetBeforeWarn = seamKb === 32 ? 29_500 : 34_000;
      let padSeq = 10;
      while (byteLen < targetBeforeWarn) {
        const rec = JSON.stringify({
          seq: padSeq++,
          ts: isoAt(-100),
          elapsed_s: 20,
          attempt: 1,
          kind: "tool",
          line: `[agy 00:20] tool pad ${"x".repeat(420)}`,
        });
        lines.push(rec);
        byteLen += Buffer.byteLength(rec, "utf8") + 1;
      }
      // Put retry boundary right near the overlap seam, then Attempt 2 reuses seq=1,3,2 (out-of-order!)
      lines.push(
        JSON.stringify({ seq: padSeq++, ts: isoAt(-60), elapsed_s: 60, attempt: 1, kind: "warning", code: "MODEL_DOWNGRADE", line: "[agy 01:00] warning MODEL_DOWNGRADE" }),
        JSON.stringify({ seq: 1, ts: isoAt(-55), elapsed_s: 65, attempt: 2, kind: "start", line: "[agy 01:05] att2 start" }),
        JSON.stringify({ seq: 3, ts: isoAt(-52), elapsed_s: 68, attempt: 2, kind: "cmd_start", line: "[agy 01:08] att2 cmd_start" }),
        JSON.stringify({ seq: 2, ts: isoAt(-53), elapsed_s: 67, attempt: 2, kind: "init", conversation_id: att2Conv, model: "model-v2", line: `[agy 01:07] init conv=${att2Conv}` }),
        // Interleaved child stage and foreign run_id must be ignored
        JSON.stringify({ seq: 4, ts: isoAt(-50), elapsed_s: 70, stage: "verify", kind: "init", conversation_id: childConv, model: "child-model", line: `[agy 01:10] [verify] init` }),
        JSON.stringify({ seq: 5, ts: isoAt(-49), elapsed_s: 71, run_id: "unrelated-other-run", kind: "init", conversation_id: foreignConv, model: "foreign-model", line: `[agy 01:11] foreign` }),
      );
      // Add trailing padding so total size crosses seamKb (32KB for summary / 64KB for detail)
      const targetTotal = seamKb * 1024 + 4_200;
      byteLen = Buffer.byteLength(lines.join("\n") + "\n", "utf8");
      while (byteLen < targetTotal) {
        const rec = JSON.stringify({
          seq: padSeq++,
          ts: isoAt(-20),
          elapsed_s: 100,
          attempt: 2,
          kind: "heartbeat",
          steps: 3,
          tool_steps: 2,
          active: "thinking",
          line: `[agy 01:40] heartbeat ${"y".repeat(380)}`,
        });
        lines.push(rec);
        byteLen += Buffer.byteLength(rec, "utf8") + 1;
      }
      // Unterminated trailing fragment while active writer flushes
      const rawContent = lines.join("\n") + '\n{"seq":999,"kind":"init","conversation_id":"00000000-0000-4000-8000-0000000000ff"';
      fs.writeFileSync(path.join(seamDir, "progress.jsonl"), rawContent);

      const st = readAgyRunStatusById(seamRunId, { runsDir, nowMs, checkPid: () => true });
      const prog = readAgyRunProgressById(seamRunId, { runsDir, nowMs, checkPid: () => true });
      assert.equal(st?.conversationId, att2Conv, `${seamKb}KB seam status must resolve Attempt 2 convId`);
      assert.equal(st?.conversationState, "ready");
      assert.equal(st?.model, "model-v2");
      assert.equal(prog?.conversationId, att2Conv, `${seamKb}KB seam progress must resolve Attempt 2 convId`);
      assert.equal(prog?.conversationState, "ready");
    }

    // 3. Attempt 2 retry crash BEFORE init + late/reordered Attempt 1 `init` event -> MUST NOT resurrect Attempt 1's conversation ID!
    const crashRetryId = "v2-retry-no-resurrect";
    const oldAtt1Conv = "00000000-0000-4000-8000-0000000000d7";
    const crashDir = path.join(runsDir, crashRetryId);
    fs.mkdirSync(crashDir);
    fs.writeFileSync(
      path.join(crashDir, "run_meta.json"),
      JSON.stringify({
        run_id: crashRetryId,
        pid: process.pid,
        attempt: 1, // intentionally stale meta still pointing at attempt 1!
        started_at: isoAt(-200),
        conversation_state: "ready",
        conversation_id: oldAtt1Conv,
      }),
    );
    fs.writeFileSync(
      path.join(crashDir, "progress.jsonl"),
      [
        JSON.stringify({ seq: 1, ts: isoAt(-199), elapsed_s: 1, attempt: 1, kind: "start", line: "[agy 00:01] att1 start" }),
        JSON.stringify({ seq: 2, ts: isoAt(-198), elapsed_s: 2, attempt: 1, kind: "init", conversation_id: oldAtt1Conv, model: "model-v1", line: `[agy 00:02] init conv=${oldAtt1Conv}` }),
        JSON.stringify({ seq: 5, ts: isoAt(-150), elapsed_s: 50, attempt: 1, kind: "warning", code: "PROXY_FALLBACK", line: "[agy 00:50] warning PROXY_FALLBACK" }),
        JSON.stringify({ seq: 6, ts: isoAt(-145), elapsed_s: 55, attempt: 2, kind: "start", line: "[agy 00:55] att2 start" }),
        // Late/reordered event from Attempt 1 arriving after Attempt 2 started!
        JSON.stringify({ seq: 3, ts: isoAt(-197), elapsed_s: 3, attempt: 1, kind: "init", conversation_id: oldAtt1Conv, model: "model-v1", line: "[agy 00:03] late att1 init" }),
      ].join("\n") + "\n",
    );
    const aliveRetry = readAgyRunStatusById(crashRetryId, { runsDir, nowMs, checkPid: () => true });
    assert.equal(aliveRetry?.conversationId, null, "alive retry before att2 init must NEVER resurrect att1 convId");
    assert.equal(aliveRetry?.conversationState, "initializing");
    const deadRetry = readAgyRunStatusById(crashRetryId, { runsDir, nowMs, checkPid: () => false });
    assert.equal(deadRetry?.conversationId, null, "dead retry before att2 init must NEVER resurrect att1 convId");
    assert.equal(deadRetry?.conversationState, "missing");
    assert.equal(deadRetry?.healthState, "dead");

    // 4. Repair #4 parity: Alive healthy initializing run shows `"正在初始化委派会话…"`,
    //    while stalled initializing run (>30m silent) and dead/failed runs do NOT mask stall/failure!
    const initHealthyId = "v2-init-healthy";
    const initHealthyDir = path.join(runsDir, initHealthyId);
    fs.mkdirSync(initHealthyDir);
    fs.writeFileSync(
      path.join(initHealthyDir, "run_meta.json"),
      JSON.stringify({
        run_id: initHealthyId,
        pid: process.pid,
        started_at: isoAt(-20),
        conversation_state: "initializing",
        conversation_id: null,
      }),
    );
    const healthyInitSt = readAgyRunStatusById(initHealthyId, { runsDir, nowMs, checkPid: () => true });
    assert.equal(healthyInitSt?.conversationState, "initializing");
    assert.equal(healthyInitSt?.healthState, "running");
    assert.equal(healthyInitSt?.activeActivity, "正在初始化委派会话…");

    const initStalledId = "v2-init-stalled";
    const initStalledDir = path.join(runsDir, initStalledId);
    fs.mkdirSync(initStalledDir);
    fs.writeFileSync(
      path.join(initStalledDir, "run_meta.json"),
      JSON.stringify({
        run_id: initStalledId,
        pid: process.pid,
        started_at: isoAt(-35 * 60),
        conversation_state: "initializing",
        conversation_id: null,
      }),
    );
    const stalledInitSt = readAgyRunStatusById(initStalledId, { runsDir, nowMs, checkPid: () => true });
    assert.equal(stalledInitSt?.healthState, "stalled", "35-min silent initializing run MUST remain stalled");
    assert.ok(stalledInitSt?.stallReason, "stalled initializing run must report explicit stallReason");
    assert.equal(stalledInitSt?.activeActivity, null, "stalled initializing run must NOT show cheerful initializing activeActivity");

    const initDeadSt = readAgyRunStatusById(initHealthyId, { runsDir, nowMs, checkPid: () => false });
    assert.equal(initDeadSt?.healthState, "dead");
    assert.equal(initDeadSt?.activeActivity, null);
  } finally {
    clearAgyRunsCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("failed-chat acknowledgement: deterministic failureKey persists across restart, re-alerts on new failure, isolates other chats, and never suppresses active failures", async () => {
  clearHealthMonitorState();
  const prevStateDir = process.env.VSC_BRIDGE_STATE_DIR;
  const prevDisable = process.env.VSC_DISABLE_STALL_PUSH;
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-ack-fail-pub-"));
  process.env.VSC_BRIDGE_STATE_DIR = tmpState;
  delete process.env.VSC_DISABLE_STALL_PUSH;

  const pushed: PhonePushRequest[] = [];
  const restorePush = setPhonePushTransport((req) => {
    pushed.push(req);
    return { ok: true, status: "fake-sent", message: "ok" };
  });

  try {
    const t0 = Date.parse("2026-11-30T08:00:00Z");
    const sessionA = "ahp-session:/ack-test-a";
    const sessionB = "ahp-session:/ack-test-b";

    const makeEndedFailedDetail = (
      resource: string,
      turnId: string,
      modifiedAt: string,
      errMsg: string,
    ): SessionDetail => ({
      resource,
      chatUri: `${resource}-c1`,
      defaultChat: `${resource}-c1`,
      title: "Synthetic Failed Chat",
      provider: "copilotcli",
      status: SessionStatus.Idle,
      statusKey: "idle",
      statusLabel: "idle",
      folder: "C:\\work\\ack",
      folderName: "ack",
      workspaceless: false,
      model: DEFAULT_MODEL_ID,
      modifiedAt,
      createdAt: new Date(t0 - 120_000).toISOString(),
      chats: [],
      inputNeeded: [],
      pendingMessages: [],
      activeClients: [],
      turns: [
        {
          id: turnId,
          turnNumber: 2,
          startedAt: new Date(t0 - 30_000).toISOString(),
          userText: "run check",
          model: DEFAULT_MODEL_ID,
          toolCalls: [],
          assistantParts: [],
          reasoningParts: [],
          finalAssistantText: "",
          inputRequests: [],
          errors: [errMsg],
          state: "error",
        },
      ],
      totalTurns: 2,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    });

    const summaryA1: SessionSummary = {
      resource: sessionA,
      defaultChat: `${sessionA}-c1`,
      title: "Synthetic Failed Chat A",
      provider: "copilotcli",
      status: SessionStatus.Idle,
      statusKey: "idle",
      statusLabel: "idle",
      active: false,
      folder: "C:\\work\\ack",
      folderName: "ack",
      workspaceless: false,
      workingDirectories: [],
      chatCount: 1,
      chats: [],
      model: DEFAULT_MODEL_ID,
      external: false,
      createdAt: new Date(t0 - 120_000).toISOString(),
      modifiedAt: new Date(t0).toISOString(),
    };
    const summaryB1: SessionSummary = {
      ...summaryA1,
      resource: sessionB,
      defaultChat: `${sessionB}-c1`,
      title: "Synthetic Failed Chat B",
      status: SessionStatus.Error,
      statusKey: "error",
      statusLabel: "error",
    };

    const detailA1 = makeEndedFailedDetail(sessionA, "t-fail-1", new Date(t0).toISOString(), "network timeout");
    const hA1 = evaluateDetailHealth(detailA1, { nowMs: t0 + 10_000, agyRuns: [] });
    assert.equal(hA1.state, "interrupted");
    assert.equal(hA1.reasonCode, "turn_error");
    assert.ok(hA1.failureKey && hA1.failureKey.startsWith("turn:t-fail-1|turn_error|"), "must emit deterministic failureKey");
    assert.equal(hA1.acknowledged, false);

    const hsA1 = evaluateSummaryHealth(summaryA1, { nowMs: t0 + 11_000, agyRuns: [] });
    assert.equal(hsA1?.state, "interrupted");
    assert.equal(hsA1?.failureKey, hA1.failureKey);
    assert.equal(hsA1?.acknowledged, false);

    const saveRes = await handleSaveUiState({
      acknowledgedFailure: {
        sessionUri: sessionA,
        record: {
          failureKey: hA1.failureKey!,
          summaryModifiedAt: summaryA1.modifiedAt,
          acknowledgedAt: new Date(t0 + 12_000).toISOString(),
        },
      },
    });
    assert.equal(saveRes.saved, true);
    const uiAfterAck = await handleGetUiState({});
    assert.equal(uiAfterAck.state.acknowledgedFailures?.[sessionA]?.failureKey, hA1.failureKey);

    const hsA1AfterAck = evaluateSummaryHealth(summaryA1, { nowMs: t0 + 13_000, agyRuns: [] });
    assert.equal(hsA1AfterAck?.state, "interrupted");
    assert.equal(hsA1AfterAck?.acknowledged, true);

    const pushSuppressed = await maybeNotifyHealthTransition(detailA1, hsA1AfterAck!, {
      source: "watchdog",
      nowMs: t0 + 13_000,
    });
    assert.equal(pushSuppressed, false);
    assert.equal(pushed.length, 0);

    clearHealthMonitorState();
    const hA1AfterRestart = evaluateDetailHealth(detailA1, { nowMs: t0 + 20_000, agyRuns: [] });
    assert.equal(hA1AfterRestart.state, "interrupted");
    assert.equal(hA1AfterRestart.acknowledged, true);

    const hsB1 = evaluateSummaryHealth(summaryB1, { nowMs: t0 + 20_000, agyRuns: [] });
    assert.equal(hsB1?.state, "interrupted");
    assert.equal(hsB1?.reasonCode, "session_error");
    assert.ok(hsB1?.failureKey && hsB1.failureKey.startsWith("summary:") && hsB1.failureKey.endsWith("|session_error"));
    assert.equal(hsB1?.acknowledged, false);

    const tNew = t0 + 60_000;
    const summaryA2: SessionSummary = { ...summaryA1, modifiedAt: new Date(tNew).toISOString() };
    const hsA2BeforeDetail = evaluateSummaryHealth(summaryA2, { nowMs: tNew + 1_000, agyRuns: [] });
    assert.equal(hsA2BeforeDetail, null);

    const detailA2 = makeEndedFailedDetail(sessionA, "t-fail-2", new Date(tNew).toISOString(), "second failure");
    const hA2 = evaluateDetailHealth(detailA2, { nowMs: tNew + 2_000, agyRuns: [] });
    assert.equal(hA2.state, "interrupted");
    assert.notEqual(hA2.failureKey, hA1.failureKey);
    assert.equal(hA2.acknowledged, false);
    const pushedNew = await maybeNotifyHealthTransition(detailA2, hA2, { source: "watchdog", nowMs: tNew + 2_000 });
    assert.equal(pushedNew, true);
    assert.equal(pushed.length, 1);

    const activeStalledDetail: SessionDetail = {
      ...detailA1,
      status: SessionStatus.InProgress,
      statusKey: "running",
      statusLabel: "running",
      turns: [
        {
          ...detailA1.turns[0],
          id: "t-active-stall",
          state: "running",
          errors: [],
          startedAt: new Date(tNew).toISOString(),
        },
      ],
    };
    const hActiveStall = evaluateDetailHealth(activeStalledDetail, { nowMs: tNew + 6 * 60_000, agyRuns: [] });
    assert.equal(hActiveStall.state, "stalled");
    assert.equal(Boolean(hActiveStall.acknowledged), false);

    await handleSaveUiState({ acknowledgedFailure: { sessionUri: sessionA, record: null } });
    const hA1Undone = evaluateDetailHealth(detailA1, { nowMs: tNew + 7 * 60_000, agyRuns: [] });
    assert.equal(hA1Undone.acknowledged, false);
  } finally {
    restorePush();
    clearHealthMonitorState();
    if (prevStateDir === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevStateDir;
    if (prevDisable === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevDisable;
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test("scanRecentAgyRuns incremental directory cache preserves fresh active runs, detects new runs, and evicts deleted dirs", () => {
  clearAgyRunsCache();
  const prevAgyState = process.env.AGY_RUN_STATE_DIR;
  const prevDelRuns = process.env.VSC_DELEGATED_RUNS_DIR;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-agy-inc-pub-"));
  const runsDir = path.join(tmp, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  delete process.env.VSC_DELEGATED_RUNS_DIR;
  process.env.AGY_RUN_STATE_DIR = tmp;
  try {
    const nowMs = Date.parse("2026-11-30T10:00:00Z");
    const ancientMs = nowMs - 3 * 3600_000;
    const ancientDir = path.join(runsDir, "inc-ancient-done");
    fs.mkdirSync(ancientDir);
    fs.writeFileSync(
      path.join(ancientDir, "summary.json"),
      JSON.stringify({ run_id: "inc-ancient-done", status: "ok", exit_code: 0, finished_at: new Date(ancientMs).toISOString() }),
    );
    fs.utimesSync(path.join(ancientDir, "summary.json"), new Date(ancientMs), new Date(ancientMs));
    fs.utimesSync(ancientDir, new Date(ancientMs), new Date(ancientMs));

    const recentMs = nowMs - 10 * 60_000;
    const oldDir = path.join(runsDir, "inc-old-done");
    fs.mkdirSync(oldDir);
    fs.writeFileSync(
      path.join(oldDir, "run_meta.json"),
      JSON.stringify({
        run_id: "inc-old-done",
        pid: 999999,
        started_at: new Date(recentMs - 60_000).toISOString(),
        finished_at: new Date(recentMs).toISOString(),
        status: "ok",
        exit_code: 0,
      }),
    );
    fs.writeFileSync(
      path.join(oldDir, "summary.json"),
      JSON.stringify({ run_id: "inc-old-done", status: "ok", exit_code: 0, finished_at: new Date(recentMs).toISOString() }),
    );
    fs.utimesSync(path.join(oldDir, "run_meta.json"), new Date(recentMs), new Date(recentMs));
    fs.utimesSync(path.join(oldDir, "summary.json"), new Date(recentMs), new Date(recentMs));
    fs.utimesSync(oldDir, new Date(recentMs), new Date(recentMs));

    const liveDir = path.join(runsDir, "inc-active-run");
    fs.mkdirSync(liveDir);
    fs.writeFileSync(
      path.join(liveDir, "run_meta.json"),
      JSON.stringify({
        run_id: "inc-active-run",
        pid: process.pid,
        started_at: new Date(nowMs - 30_000).toISOString(),
      }),
    );
    fs.writeFileSync(
      path.join(liveDir, "progress.jsonl"),
      JSON.stringify({ seq: 1, ts: new Date(nowMs - 20_000).toISOString(), kind: "heartbeat", steps: 1, line: "[agy] step 1" }) + "\n",
    );

    const scan1 = scanRecentAgyRuns(nowMs, 12);
    assert.equal(scan1.length, 2);
    assert.equal(scan1.find((r) => r.runId === "inc-active-run")?.steps, 1);

    fs.appendFileSync(
      path.join(liveDir, "progress.jsonl"),
      JSON.stringify({ seq: 2, ts: new Date(nowMs + 4_000).toISOString(), kind: "heartbeat", steps: 2, line: "[agy] step 2" }) + "\n",
    );
    const newDir = path.join(runsDir, "inc-brand-new");
    fs.mkdirSync(newDir);
    fs.writeFileSync(
      path.join(newDir, "run_meta.json"),
      JSON.stringify({ run_id: "inc-brand-new", pid: process.pid, started_at: new Date(nowMs + 4_000).toISOString() }),
    );

    const scan2 = scanRecentAgyRuns(nowMs + 5_000, 12);
    assert.equal(scan2.length, 3);
    assert.equal(scan2.find((r) => r.runId === "inc-active-run")?.steps, 2);
    assert.ok(scan2.some((r) => r.runId === "inc-old-done"));

    fs.rmSync(oldDir, { recursive: true, force: true });
    const scan3 = scanRecentAgyRuns(nowMs + 10_000, 12);
    assert.equal(scan3.length, 2);
    assert.equal(scan3.some((r) => r.runId === "inc-old-done"), false);
  } finally {
    clearAgyRunsCache();
    if (prevAgyState === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgyState;
    if (prevDelRuns === undefined) delete process.env.VSC_DELEGATED_RUNS_DIR;
    else process.env.VSC_DELEGATED_RUNS_DIR = prevDelRuns;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Failure acknowledgement reconciles list summary/detail turn keys, survives session IsRead timestamps, isolates peer/stage chats, emits live sync, and fails closed on corrupted ui-state.json", async () => {
  const prevStateDir = process.env.VSC_BRIDGE_STATE_DIR;
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-ack-reconcile-"));
  process.env.VSC_BRIDGE_STATE_DIR = tmpState;
  clearHealthMonitorState();

  const tChat = "2026-11-30T08:00:00Z";
  const tSess = "2026-11-30T08:05:00Z";
  const tSessRead2 = "2026-11-30T08:09:00Z";
  const tNewFail = "2026-11-30T08:15:00Z";
  const nowMs = Date.parse("2026-11-30T08:10:00Z");
  const sessionUri = "ahp-session:/ack-reconcile-1";
  const chatMain = "ahp-chat:/ack-reconcile-1-main";
  const chatPeerB = "ahp-chat:/ack-reconcile-1-peerb";
  const chatStageC = "ahp-chat:/ack-reconcile-1-stagec";

  const makeSummary = (opts?: {
    modifiedAt?: string;
    chatModifiedAt?: string;
    withChats?: boolean;
  }): SessionSummary => {
    const sessMod = opts?.modifiedAt ?? tSess;
    const chatMod = opts?.chatModifiedAt ?? tChat;
    const withChats = opts?.withChats ?? true;
    return {
      resource: sessionUri,
      defaultChat: chatMain,
      title: "Reconcile Failed Chat",
      provider: "copilotcli",
      status: SessionStatus.Error,
      statusKey: "error",
      statusLabel: "error",
      active: false,
      folder: "C:\\work\\ack",
      folderName: "ack",
      workspaceless: false,
      workingDirectories: [],
      chatCount: withChats ? 3 : 1,
      chats: withChats
        ? [
            {
              resource: chatMain,
              title: "Main",
              status: SessionStatus.Error,
              statusKey: "error",
              statusLabel: "error",
              modifiedAt: chatMod,
              isDefault: true,
            },
            {
              resource: chatPeerB,
              title: "Peer B",
              status: SessionStatus.Error,
              statusKey: "error",
              statusLabel: "error",
              modifiedAt: chatMod,
              isDefault: false,
            },
            {
              resource: chatStageC,
              title: "Stage C",
              status: SessionStatus.Idle,
              statusKey: "idle",
              statusLabel: "idle",
              modifiedAt: chatMod,
              isDefault: false,
              originKind: "tool",
              interactivity: "read-only",
            },
          ]
        : [],
      model: DEFAULT_MODEL_ID,
      external: false,
      createdAt: "2026-11-30T07:50:00Z",
      modifiedAt: sessMod,
    };
  };

  const makeDetail = (opts?: {
    chatUri?: string;
    turnId?: string;
    turnState?: string;
    errMsg?: string;
    chatModifiedAt?: string;
    sessionModifiedAt?: string | null;
  }): SessionDetail => {
    const chatUri = opts?.chatUri ?? chatMain;
    const turnState = opts?.turnState ?? "error";
    const chatMod = opts?.chatModifiedAt ?? tChat;
    const sessMod = opts?.sessionModifiedAt === undefined ? tSess : opts.sessionModifiedAt;
    return {
      resource: sessionUri,
      defaultChat: chatMain,
      chatUri,
      title: "Reconcile Failed Chat",
      provider: "copilotcli",
      status: SessionStatus.Error,
      statusKey: "error",
      statusLabel: "error",
      folder: "C:\\work\\ack",
      folderName: "ack",
      workspaceless: false,
      model: DEFAULT_MODEL_ID,
      modifiedAt: chatMod,
      sessionModifiedAt: sessMod,
      createdAt: "2026-11-30T07:50:00Z",
      chats: makeSummary({ chatModifiedAt: chatMod, modifiedAt: sessMod ?? chatMod }).chats,
      inputNeeded: [],
      pendingMessages: [],
      activeClients: [],
      turns: [
        {
          id: opts?.turnId ?? "t-err-1",
          turnNumber: 1,
          startedAt: "2026-11-30T07:59:00Z",
          userText: "run test",
          model: DEFAULT_MODEL_ID,
          toolCalls: [],
          assistantParts: turnState === "complete" ? ["stage ok"] : [],
          reasoningParts: [],
          finalAssistantText: turnState === "complete" ? "stage ok" : "",
          inputRequests: [],
          errors: turnState === "error" ? [opts?.errMsg ?? "boom"] : [],
          state: turnState,
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    };
  };

  const ackEvents: Array<{ sessionUri: string; chatUri: string | null; hasRecord: boolean }> = [];
  const offAck = subscribeFailureAckChanges((ev) => {
    ackEvents.push({ sessionUri: ev.sessionUri, chatUri: ev.chatUri, hasRecord: ev.record !== null });
  });

  try {
    // 1. Finding #1: List-first ack with `summary:...` reconciles cleanly when opening ChatDetail (`turn:...`) and returning to ChatList
    const summary1 = makeSummary();
    const listBefore = evaluateSummaryHealth(summary1, { nowMs, agyRuns: [] });
    assert.equal(listBefore?.state, "interrupted");
    assert.ok(listBefore?.failureKey?.startsWith("summary:"));
    assert.equal(listBefore?.acknowledged, false);

    const listAckSave = await handleSaveUiState({
      acknowledgedFailure: {
        sessionUri,
        record: {
          failureKey: listBefore!.failureKey!,
          summaryModifiedAt: summary1.modifiedAt,
          chatModifiedAt: tChat,
          acknowledgedAt: new Date(nowMs).toISOString(),
        },
      },
    });
    assert.equal(listAckSave.saved, true);
    assert.equal(ackEvents.length, 1);
    assert.deepEqual(ackEvents[0], { sessionUri, chatUri: null, hasRecord: true });

    const listAfterListAck = evaluateSummaryHealth(summary1, { nowMs: nowMs + 1000, agyRuns: [] });
    assert.equal(listAfterListAck?.acknowledged, true);

    const detailMain = makeDetail();
    const detailAfterListAck = evaluateDetailHealth(detailMain, { nowMs: nowMs + 2000, agyRuns: [] });
    assert.equal(detailAfterListAck.state, "interrupted");
    assert.ok(detailAfterListAck.failureKey?.startsWith("turn:t-err-1|turn_error|"));
    assert.equal(
      detailAfterListAck.acknowledged,
      true,
      "opening ChatDetail after list-level summary ack must stay acknowledged",
    );

    const listAfterDetailOpened = evaluateSummaryHealth(summary1, { nowMs: nowMs + 3000, agyRuns: [] });
    assert.equal(
      listAfterDetailOpened?.acknowledged,
      true,
      "cached turn:... health must keep ChatList acknowledged after list-level summary ack",
    );

    // Clear ack and test Finding #2: Detail-first ack when session.modifiedAt > chatState.modifiedAt (e.g. IsRead)
    await handleSaveUiState({ acknowledgedFailure: { sessionUri, record: null } });
    clearHealthMonitorState();

    const detailMain2 = makeDetail();
    const hDet2 = evaluateDetailHealth(detailMain2, { nowMs: nowMs + 4000, agyRuns: [] });
    assert.equal(hDet2.acknowledged, false);
    const detAckSave = await handleSaveUiState({
      acknowledgedFailure: {
        sessionUri,
        record: {
          failureKey: hDet2.failureKey!,
          summaryModifiedAt: detailMain2.sessionModifiedAt,
          chatModifiedAt: detailMain2.modifiedAt,
          acknowledgedAt: new Date(nowMs + 4500).toISOString(),
        },
      },
    });
    assert.equal(detAckSave.saved, true);

    const listImmAfterDetAck = evaluateSummaryHealth(summary1, { nowMs: nowMs + 5000, agyRuns: [] });
    assert.equal(listImmAfterDetAck?.failureKey, hDet2.failureKey);
    assert.equal(listImmAfterDetAck?.acknowledged, true);

    const summaryAfterIsRead = makeSummary({ modifiedAt: tSessRead2, chatModifiedAt: tChat });
    assert.equal(evaluateSummaryHealth(summaryAfterIsRead, { nowMs: nowMs + 6000, agyRuns: [] })?.acknowledged, true);

    clearHealthMonitorState();
    assert.equal(evaluateSummaryHealth(summary1, { nowMs: nowMs + 7000, agyRuns: [] })?.acknowledged, true);
    assert.equal(evaluateSummaryHealth(summaryAfterIsRead, { nowMs: nowMs + 7500, agyRuns: [] })?.acknowledged, true);
    assert.equal(
      evaluateSummaryHealth(makeSummary({ withChats: false, modifiedAt: tSess }), {
        nowMs: nowMs + 7600,
        agyRuns: [],
      })?.acknowledged,
      true,
    );

    // 3. Finding #4a: Multi-chat / stage-chat acknowledgement and cache isolation
    const mainAgain = evaluateDetailHealth(detailMain2, { nowMs: nowMs + 8000, agyRuns: [] });
    assert.equal(mainAgain.acknowledged, true);

    const detailPeerB = makeDetail({ chatUri: chatPeerB, turnId: "t-peer-b1", errMsg: "peer b err" });
    const hPeerB = evaluateDetailHealth(detailPeerB, { nowMs: nowMs + 8500, agyRuns: [] });
    assert.equal(hPeerB.state, "interrupted");
    assert.equal(hPeerB.acknowledged, false, "main chat ack must NOT hide peer chat B failure");

    const peerBAckSave = await handleSaveUiState({
      acknowledgedFailure: {
        sessionUri,
        chatUri: chatPeerB,
        record: {
          failureKey: hPeerB.failureKey!,
          summaryModifiedAt: null,
          chatModifiedAt: detailPeerB.modifiedAt,
          acknowledgedAt: new Date(nowMs + 8600).toISOString(),
        },
      },
    });
    assert.equal(peerBAckSave.saved, true);
    assert.equal(evaluateDetailHealth(detailPeerB, { nowMs: nowMs + 8700, agyRuns: [] }).acknowledged, true);
    assert.equal(
      evaluateDetailHealth(detailMain2, { nowMs: nowMs + 8800, agyRuns: [] }).acknowledged,
      true,
      "acknowledging peer chat B must NOT revoke main chat A acknowledgement",
    );

    const detailStageC = makeDetail({ chatUri: chatStageC, turnId: "t-stage-c1", turnState: "complete" });
    const hStageC = evaluateDetailHealth(detailStageC, { nowMs: nowMs + 9000, agyRuns: [] });
    assert.equal(hStageC.state, "healthy");
    const listAfterStageView = evaluateSummaryHealth(summary1, { nowMs: nowMs + 9100, agyRuns: [] });
    assert.equal(listAfterStageView?.state, "interrupted");
    assert.equal(listAfterStageView?.failureKey, hDet2.failureKey, "stage chat view must not clobber main health cache");
    assert.equal(listAfterStageView?.acknowledged, true);

    // New distinct failure on main chat at later timestamp MUST reappear unacknowledged
    const summaryNewFail = makeSummary({ modifiedAt: tNewFail, chatModifiedAt: tNewFail });
    const listNewFail = evaluateSummaryHealth(summaryNewFail, {
      nowMs: Date.parse(tNewFail) + 1000,
      agyRuns: [],
    });
    assert.equal(listNewFail?.acknowledged, false, "new failure timestamp must clear cached health and resurface alert");
    const detailNewFail = makeDetail({
      turnId: "t-err-2",
      errMsg: "new boom",
      chatModifiedAt: tNewFail,
      sessionModifiedAt: tNewFail,
    });
    assert.equal(
      evaluateDetailHealth(detailNewFail, { nowMs: Date.parse(tNewFail) + 2000, agyRuns: [] }).acknowledged,
      false,
    );

    // 4. Finding #3: Corrupted / non-object ui-state.json MUST fail closed without overwriting existing bytes
    const uiPath = getUiStatePath();
    const corruptRaw = '{"version":1,"readingPositions":{"keep":';
    fs.writeFileSync(uiPath, corruptRaw, "utf8");
    const eventsBeforeCorrupt = ackEvents.length;

    assert.throws(
      () =>
        updateUiState({
          readingPosition: {
            key: sessionUri,
            position: {
              mode: "offset",
              offsetY: 200,
              contentHeight: 1000,
              layoutHeight: 500,
              updatedAt: new Date(nowMs).toISOString(),
            },
          },
        }),
      (err: unknown) => err instanceof BridgeError && err.code === "UI_STATE_STORAGE_ERROR",
    );
    assert.equal(fs.readFileSync(uiPath, "utf8"), corruptRaw, "corrupted ui-state.json bytes must stay untouched");

    const corruptRpcRes = await handleSaveUiState({
      acknowledgedFailure: {
        sessionUri,
        record: { failureKey: "turn:x|turn_error|1", acknowledgedAt: new Date(nowMs).toISOString() },
      },
    });
    assert.equal(corruptRpcRes.saved, false);
    assert.ok(corruptRpcRes.error && corruptRpcRes.error.length > 0);
    assert.equal(ackEvents.length, eventsBeforeCorrupt, "failed save must not emit ack sync event");
    assert.equal(fs.readFileSync(uiPath, "utf8"), corruptRaw, "handleSaveUiState must not clobber corrupted JSON");

    const nonObjRaw = '["not-an-object"]';
    fs.writeFileSync(uiPath, nonObjRaw, "utf8");
    const nonObjRes = await handleSaveUiState({
      thinkingForModel: { model: DEFAULT_MODEL_ID, thinking: "high" },
    });
    assert.equal(nonObjRes.saved, false);
    assert.equal(fs.readFileSync(uiPath, "utf8"), nonObjRaw, "non-object ui-state.json must not be overwritten");
  } finally {
    offAck();
    clearHealthMonitorState();
    if (prevStateDir === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevStateDir;
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test("handleFilePreview enforces workspace/session scope, sensitive-file denylist, traversal/UNC/device/symlink blocks, binary & size caps, directory browsing, image preview, and line windowing", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-file-preview-"));
  const workspaceDir = path.join(tmpRoot, "workspace");
  const externalDir = path.join(tmpRoot, "external");
  fs.mkdirSync(path.join(workspaceDir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, "笔记 目录"), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, "agent-host", "local-endpoint"), { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });

  const guidePath = path.join(workspaceDir, "docs", "guide.md");
  fs.writeFileSync(guidePath, "# 标题\n第二行内容\n第三行内容\n第四行\n", "utf8");
  fs.writeFileSync(
    path.join(workspaceDir, "docs", "guide.html"),
    "<!doctype html><h1>HTML 报告</h1><p><a href=\"https://paseo.sh\">Paseo</a></p>",
    "utf8",
  );

  const unicodePath = path.join(workspaceDir, "笔记 目录", "测试 笔记.md");
  fs.writeFileSync(unicodePath, "第一行中文\n第二行中文\n", "utf8");

  const bigLinesPath = path.join(workspaceDir, "docs", "long.ts");
  fs.writeFileSync(
    bigLinesPath,
    Array.from({ length: 600 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join("\n"),
    "utf8",
  );

  // Tiny valid PNG, a 562 KB phone image, and an oversized fake PNG (> 2 MiB)
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  fs.writeFileSync(path.join(workspaceDir, "docs", "tiny.png"), tinyPng);
  fs.writeFileSync(path.join(workspaceDir, "docs", "phone.png"), Buffer.alloc(562 * 1024, 0x41));
  fs.writeFileSync(path.join(workspaceDir, "docs", "huge.png"), Buffer.alloc(2050 * 1024, 0x41));

  // Binary file with NUL bytes & known binary ext
  fs.writeFileSync(path.join(workspaceDir, "docs", "blob.txt"), Buffer.from([0x61, 0x00, 0x62, 0x00, 0x63]));
  fs.writeFileSync(path.join(workspaceDir, "docs", "archive.zip"), Buffer.from("PK\x03\x04dummy"));

  // Oversized text file (> 4 MiB)
  fs.writeFileSync(path.join(workspaceDir, "docs", "huge.log"), "A".repeat(4 * 1024 * 1024 + 64), "utf8");

  // Sensitive files inside workspace + allowed .env.example
  fs.writeFileSync(path.join(workspaceDir, ".env"), "SECRET_KEY=do-not-leak\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, ".env.local"), "TOKEN=do-not-leak\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, ".env.example"), "API_HOST=https://example.com\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "prod.pem"), "dummy-pem-fixture-content\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "id_rsa"), "SSH_PRIVATE\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "agent-host.db"), "sqlite", "utf8");
  fs.writeFileSync(path.join(workspaceDir, ".privacy-denylist"), "secret-word\n", "utf8");
  fs.writeFileSync(path.join(workspaceDir, "agent-host", "local-endpoint", "ep.json"), '{"connectionToken":"x"}', "utf8");

  // External files: one session-referenced, one unreferenced
  const externalReferenced = path.join(externalDir, "linked-report.md");
  const externalSecret = path.join(externalDir, "unreferenced.txt");
  fs.writeFileSync(externalReferenced, "# External Report\nAllowed via session reference\n", "utf8");
  fs.writeFileSync(externalSecret, "DO NOT READ EXTERNAL\n", "utf8");

  // Optional symlink inside workspace pointing to external unreferenced file (skip if OS blocks symlink creation)
  const escapingLink = path.join(workspaceDir, "docs", "escape-link.txt");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(externalSecret, escapingLink);
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }

  const resolveCtx = async () => ({
    workspaceRoots: [workspaceDir],
    referencedPaths: [externalReferenced],
  });

  try {
    // 1. Positive: relative markdown with #L2-L3
    const rMd = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/guide.md#L2-L3" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rMd.ok, true);
    assert.equal(rMd.kind, "markdown");
    assert.equal(rMd.scope, "workspace");
    assert.equal(rMd.relativePath, "docs/guide.md");
    assert.equal(rMd.highlightStartLine, 2);
    assert.equal(rMd.highlightEndLine, 3);
    assert.match(rMd.content ?? "", /第二行内容/);

    const rHtml = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/guide.html" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rHtml.ok, true);
    assert.equal(rHtml.kind, "html");
    assert.equal(rHtml.mimeType, "text/html");
    assert.match(rHtml.content ?? "", /HTML 报告/);

    let explicitWorkspaceContextReads = 0;
    const rHtmlTap = FilePreviewResultSchema.parse(
      await handleFilePreview(
        {
          sessionUri: "ahp-session:/fp-1",
          rawPath: "docs/guide.html",
          workspaceHint: workspaceDir,
          allowExternalAbsolute: true,
        },
        {
          resolveSessionContext: async () => {
            explicitWorkspaceContextReads += 1;
            throw new Error("explicit relative preview must not fetch transcript context");
          },
        },
      ),
    );
    assert.equal(rHtmlTap.ok, true);
    assert.equal(rHtmlTap.kind, "html");
    assert.equal(
      explicitWorkspaceContextReads,
      0,
      "a tapped workspace-relative path must resolve from the already-known session folder",
    );

    // 2. Positive: file:/// URL with %20 spaces and percent-encoded Chinese filename
    //    Use `pathToFileURL` so POSIX paths produce canonical `file:///tmp/...` (3 slashes),
    //    not `file:////tmp/...` (4 slashes, which is intentionally rejected as UNC).
    const encodedUnicodeUrl = `${pathToFileURL(unicodePath).href}#L1`;
    const rUni = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: encodedUnicodeUrl },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rUni.ok, true);
    assert.equal(rUni.kind, "markdown");
    assert.match(rUni.content ?? "", /第一行中文/);

    // 3. Positive: large file centered window around #L450 + explicit paging
    const rWin = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/long.ts#L450", maxLines: 50 },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rWin.ok, true);
    assert.equal(rWin.kind, "text");
    assert.equal(rWin.truncated, true);
    assert.equal(rWin.totalLines, 600);
    assert.ok((rWin.startLine ?? 0) <= 450 && (rWin.endLine ?? 0) >= 450);
    assert.equal(rWin.highlightStartLine, 450);

    const rPage1 = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/long.ts", windowStartLine: 1, maxLines: 20 },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rPage1.startLine, 1);
    assert.equal(rPage1.endLine, 20);
    assert.match(rPage1.content ?? "", /line_1 = 1/);

    // 4. Positive: session-referenced external file
    const rExtRef = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: externalReferenced },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rExtRef.ok, true);
    assert.equal(rExtRef.scope, "session_referenced");
    assert.match(rExtRef.content ?? "", /Allowed via session reference/);

    // 5. Positive: directory browsing omits sensitive files & escaping symlinks while keeping .env.example
    const rDir = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "." },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rDir.ok, true);
    assert.equal(rDir.kind, "directory");
    const entryNames = (rDir.entries ?? []).map((e) => e.name);
    assert.ok(entryNames.includes("docs"));
    assert.ok(entryNames.includes(".env.example"));
    assert.ok(!entryNames.includes(".env"));
    assert.ok(!entryNames.includes(".env.local"));
    assert.ok(!entryNames.includes("prod.pem"));
    assert.ok(!entryNames.includes("id_rsa"));
    assert.ok(!entryNames.includes("agent-host.db"));
    assert.ok(!entryNames.includes(".privacy-denylist"));

    const rEnvExample = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: ".env.example" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rEnvExample.ok, true);
    assert.match(rEnvExample.content ?? "", /API_HOST=/);

    // 6. Positive: bounded raster image & oversized image cap
    const rImg = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/tiny.png" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rImg.ok, true);
    assert.equal(rImg.kind, "image");
    assert.ok(rImg.imageDataUrl?.startsWith("data:image/png;base64,"));

    const rPhone = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/phone.png" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rPhone.kind, "image", "562 KB phone images must remain previewable");

    const rHugeImg = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/huge.png" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rHugeImg.kind, "too_large");
    assert.equal(rHugeImg.errorCode, "IMAGE_TOO_LARGE");

    // 7. Negative: binary detection & >4 MiB text cap & missing file
    const rBinBytes = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/blob.txt" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rBinBytes.kind, "binary");
    assert.equal(rBinBytes.errorCode, "BINARY_FILE");

    const rBinExt = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/archive.zip" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rBinExt.kind, "binary");

    const rHugeLog = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/huge.log" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rHugeLog.kind, "too_large");
    assert.equal(rHugeLog.errorCode, "FILE_TOO_LARGE");

    const rMissing = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "docs/does-not-exist.md" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.kind, "not_found");
    assert.equal(rMissing.errorCode, "FILE_NOT_FOUND");

    // 8. Security: path traversal, unreferenced external, UNC, device path, sensitive denylist, symlink escape, workspaceless relative
    const rTraversal = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "../external/unreferenced.txt" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rTraversal.ok, false);
    assert.equal(rTraversal.kind, "access_denied");
    assert.equal(rTraversal.errorCode, "PATH_TRAVERSAL_BLOCKED");

    const rOutside = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: externalSecret },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rOutside.ok, false);
    assert.equal(rOutside.kind, "access_denied");
    assert.equal(rOutside.errorCode, "OUTSIDE_WORKSPACE");

    const rOutsideExplicit = FilePreviewResultSchema.parse(
      await handleFilePreview(
        {
          sessionUri: "ahp-session:/fp-1",
          rawPath: externalSecret,
          allowExternalAbsolute: true,
        },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rOutsideExplicit.ok, true);
    assert.equal(rOutsideExplicit.scope, "external");
    assert.equal(rOutsideExplicit.content, "DO NOT READ EXTERNAL\n");

    const rUnc = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "\\\\fileserver\\share\\secret.txt" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rUnc.ok, false);
    assert.equal(rUnc.errorCode, "UNC_BLOCKED");

    const rUncFileUrl = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "file:////fileserver/share/secret.txt" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rUncFileUrl.ok, false);
    assert.equal(rUncFileUrl.errorCode, "UNC_BLOCKED");

    const rDev = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "\\\\.\\pipe\\vscode-agent-host" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rDev.ok, false);
    assert.equal(rDev.errorCode, "DEVICE_PATH_BLOCKED");

    // 8b. Adversarial mixed-slash UNC & device-namespace bypasses MUST be blocked BEFORE any filesystem stat.
    const origStat = fs.promises.stat;
    const probedPaths: string[] = [];
    (fs.promises as unknown as { stat: typeof fs.promises.stat }).stat = ((p: fs.PathLike, ...rest: unknown[]) => {
      probedPaths.push(String(p));
      return (origStat as unknown as (...a: unknown[]) => Promise<fs.Stats>)(p, ...rest);
    }) as typeof fs.promises.stat;
    try {
      for (const mixed of [
        { raw: "/\\attacker-host/share/secret.txt", code: "UNC_BLOCKED" },
        { raw: "\\/attacker-host/share/secret.txt", code: "UNC_BLOCKED" },
        { raw: "\\/./pipe/vscode-agent-host", code: "DEVICE_PATH_BLOCKED" },
        { raw: "/\\?/C:/Windows/win.ini", code: "DEVICE_PATH_BLOCKED" },
      ]) {
        const resMixed = FilePreviewResultSchema.parse(
          await handleFilePreview(
            { sessionUri: "ahp-session:/fp-1", rawPath: mixed.raw },
            {
              resolveSessionContext: async () => ({
                workspaceRoots: [workspaceDir],
                referencedPaths: [mixed.raw],
              }),
            },
          ),
        );
        assert.equal(resMixed.ok, false, `mixed-slash path must be blocked: ${mixed.raw}`);
        assert.equal(resMixed.errorCode, mixed.code, `mixed-slash errorCode mismatch for ${mixed.raw}`);
      }
      assert.equal(probedPaths.length, 0, `mixed-slash UNC/device paths MUST NOT stat the filesystem (probed: ${probedPaths.join(", ")})`);
    } finally {
      (fs.promises as unknown as { stat: typeof fs.promises.stat }).stat = origStat;
    }

    // 8c. session_referenced scope escalation guards: relative `../..`, drive/root/home dirs, and sensitive dir without trailing slash
    const escalationCtx = async () => ({
      workspaceRoots: [workspaceDir],
      referencedPaths: ["../..", "..", path.parse(workspaceDir).root, os.homedir()],
    });
    const rEscParent = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-esc", rawPath: externalSecret },
        { resolveSessionContext: escalationCtx },
      ),
    );
    assert.equal(rEscParent.ok, false);
    assert.equal(rEscParent.errorCode, "OUTSIDE_WORKSPACE");

    const rEscRoot = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-esc", rawPath: path.parse(workspaceDir).root },
        { resolveSessionContext: escalationCtx },
      ),
    );
    assert.equal(rEscRoot.ok, false);
    assert.equal(rEscRoot.kind, "access_denied");

    const rSensDirNoTrail = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "agent-host/local-endpoint" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rSensDirNoTrail.ok, false);
    assert.equal(rSensDirNoTrail.errorCode, "SENSITIVE_FILE_BLOCKED");

    for (const sensitive of [
      ".env",
      ".env.local",
      "prod.pem",
      "id_rsa",
      "agent-host.db",
      ".privacy-denylist",
      "agent-host/local-endpoint/ep.json",
    ]) {
      const rSens = FilePreviewResultSchema.parse(
        await handleFilePreview(
          { sessionUri: "ahp-session:/fp-1", rawPath: sensitive },
          { resolveSessionContext: resolveCtx },
        ),
      );
      assert.equal(rSens.ok, false, `sensitive file must be blocked: ${sensitive}`);
      assert.equal(rSens.kind, "access_denied");
      assert.equal(rSens.errorCode, "SENSITIVE_FILE_BLOCKED");
      assert.equal(rSens.content, null);
    }

    if (symlinkCreated) {
      const rSym = FilePreviewResultSchema.parse(
        await handleFilePreview(
          { sessionUri: "ahp-session:/fp-1", rawPath: "docs/escape-link.txt" },
          { resolveSessionContext: resolveCtx },
        ),
      );
      assert.equal(rSym.ok, false);
      assert.equal(rSym.kind, "access_denied");
      const rDocsDir = FilePreviewResultSchema.parse(
        await handleFilePreview(
          { sessionUri: "ahp-session:/fp-1", rawPath: "docs" },
          { resolveSessionContext: resolveCtx },
        ),
      );
      assert.ok(!(rDocsDir.entries ?? []).some((e) => e.name === "escape-link.txt"));
    }

    // 8d. Fix Round 1 security: external directory mentions MUST NOT grant recursive child read OR external directory listing
    const fakeHome = path.join(tmpRoot, "fake-home");
    const fakeHomeDocs = path.join(fakeHome, "Documents");
    const fakeHomeSecret = path.join(fakeHomeDocs, "private-note.txt");
    fs.mkdirSync(fakeHomeDocs, { recursive: true });
    fs.writeFileSync(fakeHomeSecret, "PRIVATE HOME DOC\n", "utf8");

    const dirMentionCtx = async () => ({
      workspaceRoots: [workspaceDir],
      referencedPaths: [externalDir, "~/Documents", fakeHomeDocs],
    });
    const rExtDirChild = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-dir-bypass", rawPath: externalSecret },
        { homeDir: fakeHome, resolveSessionContext: dirMentionCtx },
      ),
    );
    assert.equal(rExtDirChild.ok, false, "mentioning externalDir must NOT expose unmentioned child files");
    assert.equal(rExtDirChild.kind, "access_denied");
    assert.equal(rExtDirChild.errorCode, "OUTSIDE_WORKSPACE");

    const rExtDirList = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-dir-bypass", rawPath: externalDir },
        { homeDir: fakeHome, resolveSessionContext: dirMentionCtx },
      ),
    );
    assert.equal(rExtDirList.ok, false, "external directory listing outside workspace must be blocked");
    assert.equal(rExtDirList.errorCode, "OUTSIDE_WORKSPACE");

    const rExplicitExtDirList = FilePreviewResultSchema.parse(
      await handleFilePreview(
        {
          sessionUri: "ahp-session:/fp-dir-bypass",
          rawPath: externalDir,
          allowExternalAbsolute: true,
        },
        { homeDir: fakeHome, resolveSessionContext: dirMentionCtx },
      ),
    );
    assert.equal(rExplicitExtDirList.ok, false);
    assert.equal(rExplicitExtDirList.errorCode, "EXTERNAL_DIRECTORY_BLOCKED");

    const rHomeDocsChild = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-dir-bypass", rawPath: "~/Documents/private-note.txt" },
        { homeDir: fakeHome, resolveSessionContext: dirMentionCtx },
      ),
    );
    assert.equal(rHomeDocsChild.ok, false, "mentioning ~/Documents must NOT expose unmentioned files inside ~/Documents");
    assert.equal(rHomeDocsChild.errorCode, "OUTSIDE_WORKSPACE");

    // 8e. End-to-end collectSessionPreviewContextFromDetail: blocks escaped image alt leak, extracts inputNeeded & >50 turns
    const leakedImagePath = path.join(externalDir, "img-leaked.txt");
    fs.writeFileSync(leakedImagePath, "SHOULD NEVER BE READ VIA IMAGE ALT\n", "utf8");
    const planFilePath = path.join(externalDir, "plan-review.md");
    fs.writeFileSync(planFilePath, "# Plan\nReview me\n", "utf8");
    const olderTurnFile = path.join(externalDir, "turn-1-report.md");
    fs.writeFileSync(olderTurnFile, "# Old Turn Report\n", "utf8");
    const askDescFile = path.join(externalDir, "ask-context.md");
    fs.writeFileSync(askDescFile, "# Ask Context\n", "utf8");
    const confirmToolFile = path.join(externalDir, "tool-target.md");
    fs.writeFileSync(confirmToolFile, "# Tool Confirm Target\n", "utf8");
    const artifactOne = path.join(externalDir, "artifact-one.md");
    const artifactTwo = path.join(externalDir, "artifact-two.html");
    fs.writeFileSync(artifactOne, "# Artifact One\n", "utf8");
    fs.writeFileSync(artifactTwo, "<h1>Artifact Two</h1>\n", "utf8");

    const manyTurns = Array.from({ length: 65 }, (_, i) => ({
      userText: i === 0 ? `Check [turn-1-report.md](${olderTurnFile})` : `turn ${i + 1}`,
      finalAssistantText:
        i === 64
          ? `![diagram \\] v1](${pathToFileURL(leakedImagePath).href}) and \`~/Documents\``
          : "ok",
      assistantParts: [],
      reasoningParts: [],
      toolCalls:
        i === 64
          ? [
              {
                id: "tool-with-artifacts",
                name: "write_files",
                displayName: "Write files",
                arg: "",
                status: "completed",
                filePaths: [artifactOne, artifactTwo],
              },
            ]
          : [],
    }));
    const extractedCtx = collectSessionPreviewContextFromDetail({
      workspaceless: false,
      folder: workspaceDir,
      totalTurns: 65,
      turns: manyTurns,
      inputNeeded: [
        // Raw AHP `InputNeededRecord` shape returned by `fetchSessionDetail()`
        {
          kind: "chatInput",
          request: {
            message: `Please inspect [ask-context.md](${askDescFile})`,
            planReview: {
              title: "Migration Plan",
              content: { value: "Details in `docs/guide.md`" },
              planUri: pathToFileURL(planFilePath).href,
            },
            questions: [{ message: "Proceed?", description: { value: `Check \`${externalReferenced}\`` } }],
          },
        },
        {
          kind: "toolConfirmation",
          toolCall: {
            toolName: "edit_file",
            confirmationMessage: { value: `Writing [tool-target.md](${confirmToolFile})` },
          },
        },
      ],
    });

    const rImgLeak = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-img-leak", rawPath: leakedImagePath },
        { homeDir: fakeHome, resolveSessionContext: async () => extractedCtx },
      ),
    );
    assert.equal(rImgLeak.ok, false, "escaped-bracket image must NOT authorize target file in handleFilePreview");
    assert.equal(rImgLeak.errorCode, "OUTSIDE_WORKSPACE");

    for (const allowedFromContext of [
      olderTurnFile,
      planFilePath,
      askDescFile,
      confirmToolFile,
      artifactOne,
      artifactTwo,
    ]) {
      const rAllowed = FilePreviewResultSchema.parse(
        await handleFilePreview(
          { sessionUri: "ahp-session:/fp-ctx-allow", rawPath: allowedFromContext },
          { homeDir: fakeHome, resolveSessionContext: async () => extractedCtx },
        ),
      );
      assert.equal(rAllowed.ok, true, `context-referenced file must be previewable: ${allowedFromContext}`);
      assert.equal(rAllowed.scope, "session_referenced");
    }

    const rNoWs = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-nows", rawPath: "README.md" },
        { resolveSessionContext: async () => ({ workspaceRoots: [], referencedPaths: [] }) },
      ),
    );
    assert.equal(rNoWs.ok, false);
    assert.equal(rNoWs.errorCode, "NO_WORKSPACE_FOR_RELATIVE_PATH");

    const rBadLink = FilePreviewResultSchema.parse(
      await handleFilePreview(
        { sessionUri: "ahp-session:/fp-1", rawPath: "https://example.com/a.md" },
        { resolveSessionContext: resolveCtx },
      ),
    );
    assert.equal(rBadLink.ok, false);
    assert.equal(rBadLink.errorCode, "UNSUPPORTED_LINK");

    // 9. Tool call filePath / lineStart / lineEnd / detail normalization end-to-end
    const syntheticByokModel = ["customendpoint", "test-vendor/model-pro"].join("/");
    const normalizedTurn = normalizeAhpTurn(
      {
        id: "t-fp-1",
        startedAt: "2026-12-01T03:00:00Z",
        duration: 3500,
        message: {
          text: "inspect file",
          model: { id: syntheticByokModel },
        },
        usage: { model: "mai-code-2" },
        responseParts: [
          {
            kind: "toolCall",
            toolCall: {
              toolCallId: "tc-read-1",
              toolName: "read_file",
              status: "completed",
              toolInput: JSON.stringify({ filePath: "docs/guide.md", startLine: 2, endLine: 4 }),
              invocationMessage: "Reading docs/guide.md lines 2-4",
            },
          },
          {
            kind: "toolCall",
            toolCall: {
              toolCallId: "tc-cmd-1",
              toolName: "run_in_terminal",
              status: "completed",
              toolInput: JSON.stringify({
                command: "node tools/dev-toolchain.mjs test-plugin --test-name-pattern=handleFilePreview --reporter=spec --verify-full-command-preservation",
              }),
            },
          },
        ],
      },
      { active: false },
    );
    assert.equal(normalizedTurn.toolCalls.length, 2);
    assert.equal(normalizedTurn.toolCalls[0].filePath, "docs/guide.md");
    assert.equal(normalizedTurn.toolCalls[0].lineStart, 2);
    assert.equal(normalizedTurn.toolCalls[0].lineEnd, 4);
    assert.match(normalizedTurn.toolCalls[1].detail ?? "", /--verify-full-command-preservation/);
    assert.equal(
      normalizedTurn.requestedModel,
      syntheticByokModel,
    );
    assert.equal(normalizedTurn.model, "mai-code-2");
    assert.equal(normalizedTurn.completedAt, "2026-12-01T03:00:03.500Z");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Finding #1 & #3 regression: vsc.chat.watch live snapshot, streaming updates, events.jsonl fallback, probe mapping, fingerprint sensitivity, and prompt bare-path authorization preserve tool metadata without leaking sensitive content", async () => {
  const longPath =
    "packages/very/deeply/nested/workspace/architecture/module/subscriptions-tool-metadata-target.ts";
  assert.ok(longPath.length > 48, "test path must exceed 48-char summarizeToolArgs cap");
  const longCmd =
    "node tools/dev-toolchain.mjs test-plugin --test-name-pattern=vscChatWatchToolMetadataEndToEnd --reporter=spec";
  assert.ok(longCmd.length > 48);

  // 1. Fingerprint MUST observe changes in filePath, lineStart, lineEnd, and detail even when tc.arg stays identical
  const baseDetail: SessionDetail = {
    ...sampleDetail(),
    turns: [
      {
        id: "t-fp",
        turnNumber: 1,
        startedAt: "2026-12-01T04:00:00Z",
        userText: "inspect",
        model: "claude-opus-4.6",
        usage: null,
        toolCalls: [
          {
            id: "tc-long-1",
            name: "read_file",
            displayName: "读取文件",
            arg: longPath.slice(0, 47) + "…",
            status: "running",
            contributorKind: null,
            contributorClientId: null,
            errorMessage: null,
          },
        ],
        assistantParts: [],
        finalAssistantText: "",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
  };
  const fpBase = detailSnapshotFingerprint(baseDetail, false, null);
  const withFilePath: SessionDetail = {
    ...baseDetail,
    turns: [{ ...baseDetail.turns[0], toolCalls: [{ ...baseDetail.turns[0].toolCalls[0], filePath: longPath }] }],
  };
  const withLineStart: SessionDetail = {
    ...baseDetail,
    turns: [{ ...baseDetail.turns[0], toolCalls: [{ ...withFilePath.turns[0].toolCalls[0], lineStart: 12 }] }],
  };
  const withLineEnd: SessionDetail = {
    ...baseDetail,
    turns: [{ ...baseDetail.turns[0], toolCalls: [{ ...withLineStart.turns[0].toolCalls[0], lineEnd: 48 }] }],
  };
  const withDetail: SessionDetail = {
    ...baseDetail,
    turns: [{ ...baseDetail.turns[0], toolCalls: [{ ...withLineEnd.turns[0].toolCalls[0], detail: longPath }] }],
  };
  assert.notEqual(detailSnapshotFingerprint(withFilePath, false, null), fpBase, "fingerprint must detect filePath change");
  assert.notEqual(
    detailSnapshotFingerprint(withLineStart, false, null),
    detailSnapshotFingerprint(withFilePath, false, null),
    "fingerprint must detect lineStart change",
  );
  assert.notEqual(
    detailSnapshotFingerprint(withLineEnd, false, null),
    detailSnapshotFingerprint(withLineStart, false, null),
    "fingerprint must detect lineEnd change",
  );
  assert.notEqual(
    detailSnapshotFingerprint(withDetail, false, null),
    detailSnapshotFingerprint(withLineEnd, false, null),
    "fingerprint must detect detail change",
  );

  // 2. Shared mapNormalizedToolCall preserves valid fields and drops redundant detail === arg
  const mappedTc = mapNormalizedToolCall({
    id: "tc-m1",
    name: "read_file",
    arg: longPath.slice(0, 47) + "…",
    status: "completed",
    filePath: longPath,
    lineStart: 10,
    lineEnd: 25,
    detail: longPath,
  });
  assert.equal(mappedTc.filePath, longPath);
  assert.equal(mappedTc.lineStart, 10);
  assert.equal(mappedTc.lineEnd, 25);
  assert.equal(mappedTc.detail, longPath);
  assert.equal(
    mapNormalizedToolCall({ id: "tc-m2", name: "read_file", arg: "README.md", detail: "README.md" }).detail,
    undefined,
  );

  // 3. Real handleChatWatch integration: live AHP snapshot + streaming actions + events.jsonl fallback + sensitive-content safety
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-vsc-watch-meta-"));
  const epDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  const copilotStateDir = path.join(tmp, "copilot-state");
  const workspaceDir = path.join(tmp, "workspace");
  fs.mkdirSync(epDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(copilotStateDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevDb = process.env.VSC_BRIDGE_AGENT_HOST_DB;
  const prevCopilot = process.env.VSC_BRIDGE_COPILOT_STATE_DIR;

  const pipeName = `paseo-vsc-watch-meta-${process.pid}-${Date.now()}`;
  const pipePath = process.platform === "win32" ? `\\\\.\\pipe\\${pipeName}` : path.join(tmp, "watch-meta.sock");
  const sessionLive = "ahp-session:/00000000-0000-0000-0000-0000000000a1";
  const chatLive = "ahp-chat:/00000000-0000-0000-0000-0000000000b1";
  const sessionFallback = "ahp-session:/00000000-0000-0000-0000-0000000000a2";
  const chatFallback = "ahp-chat:/00000000-0000-0000-0000-0000000000b2";
  const sdkFallbackId = "00000000-0000-0000-0000-0000000000c2";

  try {
    // Prepare read-only SQLite agent-host.db + events.jsonl for fallback session
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = path.join(tmp, "agent-host.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        "CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, chat_order INTEGER, parent_chat TEXT, provider_data TEXT, tombstoned INTEGER DEFAULT 0);",
      );
      db.prepare(
        "INSERT INTO chats_v2 (chat_uri, owner_session_uri, chat_order, parent_chat, provider_data, tombstoned) VALUES (?, ?, 0, NULL, ?, 0)",
      ).run(chatFallback, sessionFallback, JSON.stringify({ sdkSessionId: sdkFallbackId, model: { id: "claude-opus-4.6" } }));
    } finally {
      db.close();
    }
    const sdkDir = path.join(copilotStateDir, sdkFallbackId);
    fs.mkdirSync(sdkDir, { recursive: true });
    const eventsLines = [
      JSON.stringify({ type: "session.start", data: { cwd: workspaceDir, model: "claude-opus-4.6" } }),
      JSON.stringify({ type: "user.message", data: { content: "fallback read check" }, timestamp: "2026-12-01T04:01:00Z" }),
      JSON.stringify({
        type: "tool.execution_start",
        data: {
          toolCallId: "tc-fb-1",
          toolName: "read_file",
          arguments: { filePath: longPath, startLine: 15, endLine: 45, content: "SENSITIVE_FALLBACK_FILE_BODY" },
        },
      }),
      JSON.stringify({
        type: "tool.execution_complete",
        data: { toolCallId: "tc-fb-1", toolName: "read_file", success: true, result: "SENSITIVE_FALLBACK_STDOUT" },
      }),
      JSON.stringify({
        type: "tool.execution_start",
        data: {
          toolCallId: "tc-fb-search",
          toolName: "grep_search",
          arguments: { path: longPath, pattern: "detailSnapshotFingerprint" },
        },
      }),
      JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "tc-fb-search", toolName: "grep_search", success: true } }),
      JSON.stringify({ type: "assistant.message", data: { content: "fallback done" } }),
      JSON.stringify({ type: "assistant.turn_end", data: {} }),
    ];
    fs.writeFileSync(path.join(sdkDir, "events.jsonl"), eventsLines.join("\n") + "\n", "utf8");

    const token = "watch-meta-secret-token";
    const clientRef: { current: MockClientApi | null } = { current: null };
    const wsUri = `file:///${workspaceDir.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d: string) => d.toLowerCase() + "%3A")}`;

    const server = createMockAhpServer(token, (api) => {
      clientRef.current = api;
      api.onText = (text) => {
        const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "initialize") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] },
            }),
          );
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: sessionLive,
                    defaultChat: chatLive,
                    provider: "copilotcli",
                    title: "Live Metadata Chat",
                    status: SessionStatus.InProgress,
                    workingDirectories: [wsUri],
                    modifiedAt: "2026-12-01T04:05:00Z",
                    chats: [{ resource: chatLive, title: "Live Metadata Chat", status: SessionStatus.InProgress }],
                  },
                  {
                    resource: sessionFallback,
                    defaultChat: chatFallback,
                    provider: "copilotcli",
                    title: "Fallback Metadata Chat",
                    status: SessionStatus.Idle,
                    workingDirectories: [wsUri],
                    modifiedAt: "2026-12-01T04:01:00Z",
                    chats: [{ resource: chatFallback, title: "Fallback Metadata Chat", status: SessionStatus.Idle }],
                  },
                ],
              },
            }),
          );
        } else if (msg.method === "subscribe") {
          const channel = String(msg.params?.channel || "");
          if (channel === sessionLive || channel === sessionFallback) {
            const isLive = channel === sessionLive;
            const cUri = isLive ? chatLive : chatFallback;
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: channel,
                    fromSeq: 1,
                    state: {
                      title: isLive ? "Live Metadata Chat" : "Fallback Metadata Chat",
                      status: isLive ? SessionStatus.InProgress : SessionStatus.Idle,
                      defaultChat: cUri,
                      chats: [{ resource: cUri, title: isLive ? "Live Metadata Chat" : "Fallback Metadata Chat", status: isLive ? SessionStatus.InProgress : SessionStatus.Idle }],
                      inputNeeded: [],
                    },
                  },
                },
              }),
            );
          } else if (channel === chatLive) {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: channel,
                    fromSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      turns: [
                        {
                          id: "t-hist-1",
                          startedAt: "2026-12-01T04:00:00Z",
                          message: { text: "check long file" },
                          responseParts: [
                            {
                              kind: "toolCall",
                              toolCall: {
                                toolCallId: "tc-hist-read",
                                toolName: "read_file",
                                displayName: "读取文件",
                                status: "completed",
                                toolInput: JSON.stringify({ filePath: longPath, startLine: 10, endLine: 42, content: "SENSITIVE_HIST_CONTENT" }),
                                invocationMessage: "Reading long nested module",
                              },
                            },
                            {
                              kind: "toolCall",
                              toolCall: {
                                toolCallId: "tc-hist-search",
                                toolName: "grep_search",
                                displayName: "搜索代码",
                                status: "completed",
                                toolInput: { path: longPath, pattern: "applyStreamingToolCallMetadata" },
                              },
                            },
                            { kind: "markdown", content: "checked historical turn" },
                          ],
                          state: "complete",
                        },
                      ],
                      activeTurn: {
                        id: "t-live-2",
                        startedAt: "2026-12-01T04:04:00Z",
                        message: { text: "stream tool updates" },
                        responseParts: [],
                      },
                    },
                  },
                },
              }),
            );
          } else if (channel === chatFallback) {
            // Empty AHP turns forces buildDetailSnapshotOnClient into readSdkTranscript (`events.jsonl`) fallback!
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  snapshot: {
                    resource: channel,
                    fromSeq: 1,
                    state: { status: SessionStatus.Idle, turns: [] },
                  },
                },
              }),
            );
          }
        }
      };
    });

    await new Promise<void>((resolve) => server.listen(pipePath, resolve));
    fs.writeFileSync(
      path.join(epDir, "editor-watch-meta.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "inst-watch-meta",
        protocolVersion: "1.2.0",
        endpoint: { type: "socket", path: pipePath },
        connectionToken: token,
      }),
    );

    process.env.VSC_BRIDGE_ENDPOINTS_DIR = epDir;
    process.env.VSC_BRIDGE_STATE_DIR = stateDir;
    process.env.VSC_BRIDGE_AGENT_HOST_DB = dbPath;
    process.env.VSC_BRIDGE_COPILOT_STATE_DIR = copilotStateDir;

    try {
      // 3a. Live AHP snapshot + streaming updates via real handleChatWatch
      const liveEvents: ChatWatchEvent[] = [];
      const liveAbort = new AbortController();
      const livePromise = handleChatWatch(
        { sessionUri: sessionLive, maxTurns: 10, nonce: 0 },
        {
          paseo: {} as never,
          signal: liveAbort.signal,
          push: async (ev) => {
            liveEvents.push(ChatWatchEventSchema.parse(ev));
          },
        },
      );
      try {
        await new Promise((r) => setTimeout(r, 90));
        assert.ok(liveEvents.length >= 1, "initial live snapshot must emit");
        const snap0 = liveEvents[0];
        assert.equal(snap0.type, "snapshot");
        if (snap0.type === "snapshot") {
          const histRead = snap0.detail.turns[0].toolCalls[0];
          assert.ok(histRead.arg.endsWith("…"), "arg is truncated at 48 chars");
          assert.equal(histRead.filePath, longPath, "live vsc.chat.watch MUST preserve >48-char filePath");
          assert.equal(histRead.lineStart, 10);
          assert.equal(histRead.lineEnd, 42);
          assert.equal(histRead.detail, longPath);
          assert.ok(!JSON.stringify(histRead).includes("SENSITIVE_HIST_CONTENT"), "must never leak content field");
          const inferred = inferToolCallFileTarget(histRead);
          assert.ok(inferred && inferred.path === longPath && inferred.lineStart === 10 && inferred.lineEnd === 42);

          const histSearch = snap0.detail.turns[0].toolCalls[1];
          assert.equal(histSearch.filePath, longPath);
          assert.match(histSearch.detail ?? "", /applyStreamingToolCallMetadata/);
          assert.match(histSearch.detail ?? "", /subscriptions-tool-metadata-target\.ts/);
        }

        // Stream ChatToolCallStart -> ChatToolCallReady (object toolInput + truncated malformed JSON + commandLine) -> ChatToolCallComplete
        const countBeforeStream = liveEvents.length;
        clientRef.current?.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatLive,
              action: {
                type: ActionType.ChatToolCallStart,
                turnId: "t-live-2",
                toolCallId: "tc-stream-1",
                toolName: "read_file",
                displayName: "读取文件",
                intention: longPath,
              },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        // Now ChatToolCallReady arrives with SAME truncated 48-char arg prefix, adding lineStart/lineEnd/filePath!
        clientRef.current?.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatLive,
              action: {
                type: ActionType.ChatToolCallReady,
                turnId: "t-live-2",
                toolCallId: "tc-stream-1",
                toolName: "read_file",
                confirmed: "not-needed",
                toolInput: { filePath: longPath, startLine: 20, endLine: 60, content: "SENSITIVE_STREAM_BODY" },
              },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        // Stream a terminal tool with commandLine + malformed truncated JSON + sensitive result.content on Complete
        clientRef.current?.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatLive,
              action: {
                type: ActionType.ChatToolCallReady,
                turnId: "t-live-2",
                toolCallId: "tc-stream-cmd",
                toolName: "run_in_terminal",
                displayName: "执行命令",
                confirmed: "not-needed",
                commandLine: longCmd,
              },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        clientRef.current?.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatLive,
              action: {
                type: ActionType.ChatToolCallReady,
                turnId: "t-live-2",
                toolCallId: "tc-stream-malformed",
                toolName: "edit_file",
                confirmed: "not-needed",
                toolInput: '{"filePath":"docs/a.md","newString":"TOP_SECRET_MALFORMED_JSON_BODY',
                invocationMessage: "Editing [subscriptions-tool-metadata-target.ts](file:///C:/Work/repo/packages/very/deeply/nested/workspace/architecture/module/subscriptions-tool-metadata-target.ts#L70-L85)",
              },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        clientRef.current?.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatLive,
              action: {
                type: ActionType.ChatToolCallComplete,
                turnId: "t-live-2",
                toolCallId: "tc-stream-1",
                result: {
                  success: true,
                  pastTenseMessage: "Read file successfully",
                  content: "SENSITIVE_RESULT_STDOUT_MUST_NOT_LEAK",
                },
              },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 80));

        assert.ok(liveEvents.length > countBeforeStream, "streaming tool metadata updates must push snapshots");
        const latest = liveEvents[liveEvents.length - 1];
        assert.equal(latest.type, "snapshot");
        if (latest.type === "snapshot") {
          const liveTurn = latest.detail.turns[1];
          const tc1 = liveTurn.toolCalls.find((x) => x.id === "tc-stream-1");
          assert.ok(tc1);
          assert.equal(tc1.filePath, longPath);
          assert.equal(tc1.lineStart, 20);
          assert.equal(tc1.lineEnd, 60);
          assert.equal(tc1.detail, longPath);

          const tcCmd = liveTurn.toolCalls.find((x) => x.id === "tc-stream-cmd");
          assert.ok(tcCmd);
          assert.equal(tcCmd.detail, longCmd);

          const tcMalformed = liveTurn.toolCalls.find((x) => x.id === "tc-stream-malformed");
          assert.ok(tcMalformed);
          assert.match(tcMalformed.filePath ?? "", /subscriptions-tool-metadata-target\.ts#L70-L85/);
          const serializedAll = JSON.stringify(liveTurn.toolCalls);
          assert.ok(!serializedAll.includes("SENSITIVE_STREAM_BODY"), "must never leak toolInput.content");
          assert.ok(!serializedAll.includes("TOP_SECRET_MALFORMED_JSON_BODY"), "must never leak truncated malformed JSON body");
          assert.ok(!serializedAll.includes("SENSITIVE_RESULT_STDOUT_MUST_NOT_LEAK"), "must never leak result.content");
        }
      } finally {
        liveAbort.abort();
        await livePromise.catch(() => {});
      }

      // 3b. Real handleChatWatch events.jsonl fallback path preserves filePath, lineStart, lineEnd, detail
      const fbEvents: ChatWatchEvent[] = [];
      const fbAbort = new AbortController();
      const fbPromise = handleChatWatch(
        { sessionUri: sessionFallback, maxTurns: 10, nonce: 0 },
        {
          paseo: {} as never,
          signal: fbAbort.signal,
          push: async (ev) => {
            fbEvents.push(ChatWatchEventSchema.parse(ev));
          },
        },
      );
      try {
        await new Promise((r) => setTimeout(r, 90));
        assert.ok(fbEvents.length >= 1, "fallback snapshot must emit");
        const fbSnap = fbEvents[0];
        assert.equal(fbSnap.type, "snapshot");
        if (fbSnap.type === "snapshot") {
          assert.equal(fbSnap.detail.source, "events.jsonl");
          const fbRead = fbSnap.detail.turns[0].toolCalls[0];
          assert.equal(fbRead.filePath, longPath, "events.jsonl fallback MUST preserve >48-char filePath");
          assert.equal(fbRead.lineStart, 15);
          assert.equal(fbRead.lineEnd, 45);
          assert.equal(fbRead.detail, longPath);
          const fbSearch = fbSnap.detail.turns[0].toolCalls[1];
          assert.equal(fbSearch.filePath, longPath);
          assert.match(fbSearch.detail ?? "", /detailSnapshotFingerprint/);
          assert.ok(!JSON.stringify(fbSnap.detail.turns).includes("SENSITIVE_FALLBACK_"));
        }
      } finally {
        fbAbort.abort();
        await fbPromise.catch(() => {});
      }

      // 3c. handleSessionsWatch probe path succeeds cleanly with long tool metadata
      const listEvents: SessionsWatchEvent[] = [];
      const listAbort = new AbortController();
      const listPromise = handleSessionsWatch(
        { nonce: 0 },
        {
          paseo: {} as never,
          signal: listAbort.signal,
          push: async (ev) => {
            listEvents.push(SessionsWatchEventSchema.parse(ev));
          },
        },
      );
      try {
        await new Promise((r) => setTimeout(r, 120));
        assert.ok(listEvents.length >= 1);
        assert.equal(listEvents[0].type, "snapshot");
      } finally {
        listAbort.abort();
        await listPromise.catch(() => {});
      }
    } finally {
      clearHealthMonitorState();
      closeAllActiveSubscriptions();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 4. Finding #3 server scope alignment: bare POSIX/home/relative paths in turn.userText are authorized in session_referenced
    const promptCtx = collectSessionPreviewContextFromDetail({
      folder: workspaceDir,
      workspaceless: false,
      turns: [
        {
          userText:
            "请看 /tmp/external-notes/design.md#L5 和 ~/notes/checklist.md 以及 docs/ARCHITECTURE.md#L10，不要放行 javascript:alert(1) 或 /plan 或 ~/Documents",
          finalAssistantText: "",
          assistantParts: [],
          toolCalls: [],
        },
      ],
    });
    assert.ok(promptCtx.referencedPaths.includes("/tmp/external-notes/design.md"));
    assert.ok(promptCtx.referencedPaths.includes("~/notes/checklist.md"));
    assert.ok(promptCtx.referencedPaths.includes("docs/ARCHITECTURE.md"));
    assert.ok(!promptCtx.referencedPaths.some((p) => p.includes("javascript") || p.includes("/plan") || p.includes("Documents")));
  } finally {
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevDb === undefined) delete process.env.VSC_BRIDGE_AGENT_HOST_DB;
    else process.env.VSC_BRIDGE_AGENT_HOST_DB = prevDb;
    if (prevCopilot === undefined) delete process.env.VSC_BRIDGE_COPILOT_STATE_DIR;
    else process.env.VSC_BRIDGE_COPILOT_STATE_DIR = prevCopilot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Server model defaults, per-turn reasoning tier extraction, follow-up inheritance, and Settings RPC validation", async () => {
  // 1. Dynamic eligible host-default resolution (never hardcodes/guesses IDs; respects blockedModels)
  const catalog = [
    { id: "gpt-4.1", name: "GPT-4.1", policyState: "enabled", isDefault: false, configSchema: { properties: { thinkingLevel: { enum: ["low", "medium", "high"], default: "medium" } } } },
    { id: "gpt-5.1-mini", name: "GPT-5.1 Mini", policyState: "enabled", isDefault: false, configSchema: { properties: { thinkingLevel: { enum: ["low", "medium"], default: "medium" } } } },
    { id: "gpt-5.1", name: "GPT-5.1", policyState: "enabled", isDefault: true, configSchema: { properties: { thinkingLevel: { enum: ["low", "medium", "high", "xhigh", "max"], default: "medium" } } } },
    { id: "blocked-model-x", name: "Blocked Model X", policyState: "enabled", isDefault: true },
    {
      id: "auto",
      name: "Auto Router",
      policyState: "enabled",
      isDefault: false,
      configSchema: {
        properties: {
          tier: {
            enum: ["balance", "fusion-high", "fusion-max"],
            default: "balance",
          },
        },
      },
    },
    { id: "claude-opus-4.5", name: "Claude Opus 4.5", policyState: "enabled", isDefault: false, configSchema: { properties: { thinkingLevel: { enum: ["medium", "max"] } } } },
    { id: "deepseek-chat", name: "DeepSeek Chat", policyState: "enabled", isDefault: false },
    { id: "mai-code-2", name: "MAI Code 2", policyState: "enabled", isDefault: false, configSchema: { properties: { thinkingLevel: { enum: ["low", "medium", "high", "xhigh", "max"], default: "medium" } } } },
  ];
  assert.equal(findHostDefaultEligibleModel(catalog, ["blocked-model-x", "^auto"])?.id, "gpt-5.1");
  assert.equal(findHostDefaultEligibleModel(catalog, ["blocked-model-x", "gpt-5.1"])?.id, "gpt-4.1");
  assert.equal(findHostDefaultEligibleModel([], []), null);
  assert.equal(extractModelDefaultThinking(catalog[2]), "medium");
  assert.equal(extractModelDefaultThinking(catalog[5]), null);
  assert.equal(extractModelDefaultThinking(catalog[6]), null);
  assert.deepEqual(
    extractModelThinkingLevels(catalog[4]),
    ["balance", "fusion-high", "fusion-max"],
  );
  assert.equal(extractModelDefaultThinking(catalog[4]), "balance");
  assert.deepEqual(
    buildModelSelection("auto", "fusion-max", catalog),
    { id: "auto", config: { tier: "fusion-max" } },
  );

  // 2. Truthful turn thinking extraction (explicit, default, host_unexposed — never guesses!)
  assert.deepEqual(
    extractTurnThinkingInfo({
      message: {
        model: {
          id: "gpt-5.1",
          config: { reasoningEffort: "max", "vscode.modelConfiguration.thinkingLevel.source": "explicit" },
        },
      },
    }),
    { thinking: "max", thinkingSource: "explicit" },
  );
  assert.deepEqual(
    extractTurnThinkingInfo({
      message: {
        model: {
          id: "gpt-5.1",
          config: { reasoningEffort: "medium", "vscode.modelConfiguration.thinkingLevel.source": "default" },
        },
      },
    }),
    { thinking: "medium", thinkingSource: "default" },
  );
  assert.deepEqual(
    extractTurnThinkingInfo({ message: { model: { id: "deepseek-chat" } } }),
    { thinking: null, thinkingSource: "host_unexposed" },
  );
  assert.deepEqual(
    extractTurnThinkingInfo({
      message: {
        model: {
          id: "auto",
          config: {
            tier: "fusion-high",
            "vscode.modelConfiguration.tier.source": "explicit",
          },
        },
      },
    }),
    { thinking: "fusion-high", thinkingSource: "explicit" },
  );

  // 3. End-to-end mock AHP host: compose options, distinct session details, follow-up inheritance, and Settings RPCs
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-model-settings-"));
  const epDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(epDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevDefaultEnv = process.env.VSC_DEFAULT_MODEL;
  const prevBlockedEnv = process.env.VSC_BLOCKED_MODELS;
  const prevPushEnv = process.env.VSC_PUSH_SCRIPT;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = epDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  delete process.env.VSC_DEFAULT_MODEL;
  delete process.env.VSC_BLOCKED_MODELS;
  delete process.env.VSC_PUSH_SCRIPT;

  const token = "settings-test-token";
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-settings-test-${process.pid}-${Date.now()}`
      : path.join(tmp, "ahp.sock");
  fs.writeFileSync(
    path.join(epDir, "editor-1.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "settings-test-1",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      blockedModels: ["blocked-model-x", "^auto", "^router-x"],
      pushScript: "/opt/local/custom-push.py",
    }),
  );

  const dispatchedActions: Array<{ channel: string; action: Record<string, unknown> }> = [];
  const server = createMockAhpServer(token, (api) => {
    let connectedClientId = "";
    api.onText = (text) => {
      const msg = JSON.parse(text) as { id?: number; method: string; params?: Record<string, unknown> };
      const respond = (result: unknown) => {
        if (msg.id !== undefined) {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        }
      };
      if (msg.method === "initialize") {
        connectedClientId = String(msg.params?.clientId || "");
        respond({
          protocolVersion: "1.2.0",
          serverSeq: 1,
          snapshots: [
            {
              resource: ROOT_CHANNEL,
              fromSeq: 1,
              state: { agents: [{ provider: "copilotcli", models: catalog }] },
            },
          ],
        });
      } else if (msg.method === "listSessions") {
        respond({
          items: [
            {
              resource: "ahp-session:/chat-opus-max",
              defaultChat: "ahp-chat:/c-opus",
              provider: "copilotcli",
              title: "Opus Max Session",
              status: SessionStatus.Idle,
              modifiedAt: "2026-12-01T10:00:00Z",
            },
            {
              resource: "ahp-session:/chat-gpt5-unexposed",
              defaultChat: "ahp-chat:/c-gpt5",
              provider: "copilotcli",
              title: "GPT-5.1 Unexposed Tier Session",
              status: SessionStatus.Idle,
              modifiedAt: "2026-12-01T09:50:00Z",
            },
            {
              resource: "ahp-session:/chat-retired-model",
              defaultChat: "ahp-chat:/c-retired",
              provider: "copilotcli",
              title: "Retired Model Session",
              status: SessionStatus.Idle,
              modifiedAt: "2026-12-01T09:40:00Z",
            },
          ],
        });
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch === "ahp-session:/chat-opus-max") {
          respond({ snapshot: { resource: ch, fromSeq: 1, state: { title: "Opus Max Session", defaultChat: "ahp-chat:/c-opus", status: SessionStatus.Idle, chats: [{ resource: "ahp-chat:/c-opus", status: SessionStatus.Idle }] } } });
        } else if (ch === "ahp-chat:/c-opus") {
          respond({
            snapshot: {
              resource: ch,
              fromSeq: 1,
              state: {
                status: SessionStatus.Idle,
                turns: [
                  {
                    id: "t-opus-1",
                    state: "complete",
                    message: {
                      text: "previous turn",
                      model: {
                        id: "claude-opus-4.5",
                        config: { reasoningEffort: "max", "vscode.modelConfiguration.thinkingLevel.source": "explicit" },
                      },
                    },
                    parts: [{ kind: "markdown", content: "ok" }],
                  },
                ],
              },
            },
          });
        } else if (ch === "ahp-session:/chat-gpt5-unexposed") {
          respond({ snapshot: { resource: ch, fromSeq: 1, state: { title: "GPT-5.1 Unexposed Tier Session", defaultChat: "ahp-chat:/c-gpt5", status: SessionStatus.Idle, chats: [{ resource: "ahp-chat:/c-gpt5", status: SessionStatus.Idle }] } } });
        } else if (ch === "ahp-chat:/c-gpt5") {
          respond({
            snapshot: {
              resource: ch,
              fromSeq: 1,
              state: {
                status: SessionStatus.Idle,
                turns: [
                  {
                    id: "t-gpt5-1",
                    state: "complete",
                    message: { text: "previous turn", model: { id: "gpt-5.1" } },
                    parts: [{ kind: "markdown", content: "ok" }],
                  },
                ],
              },
            },
          });
        } else if (ch === "ahp-session:/chat-retired-model") {
          respond({ snapshot: { resource: ch, fromSeq: 1, state: { title: "Retired Model Session", defaultChat: "ahp-chat:/c-retired", status: SessionStatus.Idle, chats: [{ resource: "ahp-chat:/c-retired", status: SessionStatus.Idle }] } } });
        } else if (ch === "ahp-chat:/c-retired") {
          respond({
            snapshot: {
              resource: ch,
              fromSeq: 1,
              state: {
                status: SessionStatus.Idle,
                turns: [
                  {
                    id: "t-ret-1",
                    state: "complete",
                    message: { text: "previous turn", model: { id: "retired-v0", config: { reasoningEffort: "high" } } },
                    parts: [{ kind: "markdown", content: "ok" }],
                  },
                ],
              },
            },
          });
        } else {
          respond({ snapshot: { resource: ch, fromSeq: 1, state: {} } });
        }
      } else if (msg.method === "dispatchAction") {
        const ch = String(msg.params?.channel || "");
        const action = (msg.params?.action || {}) as Record<string, unknown>;
        dispatchedActions.push({ channel: ch, action });
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: ch,
              origin: { clientId: connectedClientId, clientSeq: msg.params?.clientSeq },
              action,
            },
          }),
        );
      } else if (msg.id !== undefined) {
        respond({});
      }
    };
  });

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  try {
    clearServerDedupeState();

    // 3a. Compose options prefer the MAI Code 2/max product default over the host default.
    const opts = await handleGetComposeOptions({});
    assert.equal(opts.connected, true);
    assert.equal(opts.defaultModel, "mai-code-2");
    assert.equal(opts.defaultModelConfigured, false);
    assert.equal(opts.recommendedDefaultModel, "gpt-5.1");
    assert.equal(opts.defaultThinking, "max");
    assert.equal(opts.models.some((m) => m.id === "blocked-model-x" || m.id === "auto"), false);
    const defaultOpt = opts.models.find((m) => m.id === "mai-code-2");
    assert.equal(defaultOpt?.isDefault, true);
    assert.equal(defaultOpt?.defaultThinking, "medium");

    // 3b. Distinct session details expose accurate thinking & thinkingSource
    const dOpus = await handleGetSessionDetail({ sessionUri: "ahp-session:/chat-opus-max" });
    assert.equal(dOpus.detail.model, "claude-opus-4.5");
    assert.equal(dOpus.detail.thinking, "max");
    assert.equal(dOpus.detail.thinkingSource, "explicit");

    const dGptUnexp = await handleGetSessionDetail({ sessionUri: "ahp-session:/chat-gpt5-unexposed" });
    assert.equal(dGptUnexp.detail.model, "gpt-5.1");
    assert.equal(dGptUnexp.detail.thinking, null);
    assert.equal(dGptUnexp.detail.thinkingSource, "host_unexposed");

    rememberSentTurnSelection({
      sessionUri: "ahp-session:/chat-gpt5-unexposed",
      chatUri: "ahp-chat:/c-gpt5",
      turnId: "client-id-rewritten-by-host",
      model: "gpt-5.1",
      thinking: "max",
      thinkingExplicit: true,
      promptText: "previous turn",
    });
    const dGptCorrelated = await handleGetSessionDetail({
      sessionUri: "ahp-session:/chat-gpt5-unexposed",
    });
    assert.equal(
      dGptCorrelated.detail.thinking,
      "max",
      "a host-unexposed tier must recover from correlated bridge provenance",
    );
    assert.equal(dGptCorrelated.detail.thinkingSource, "explicit");
    assert.equal(dGptCorrelated.detail.turns[0]?.requestedThinking, "max");
    const sentGptCorrelated = await handleSendFollowUp({
      requestId: "inherit-gpt-remapped-max",
      sessionUri: "ahp-session:/chat-gpt5-unexposed",
      prompt: "continue with the same max tier",
    });
    assert.equal(sentGptCorrelated.model, "gpt-5.1");
    assert.equal(
      sentGptCorrelated.thinking,
      "max",
      "server-side follow-up inheritance must survive host turn-id rewrites",
    );

    // 3b-live. Live vsc.chat.watch subscription snapshots MUST preserve per-conversation thinking & thinkingSource (Audit Finding #1)
    const watchEvents: ChatWatchEvent[] = [];
    const watchAbort = new AbortController();
    const watchPromise = handleChatWatch(
      { sessionUri: "ahp-session:/chat-opus-max", maxTurns: 5, nonce: 0 },
      {
        paseo: {} as never,
        signal: watchAbort.signal,
        push: async (ev) => {
          watchEvents.push(ChatWatchEventSchema.parse(ev));
        },
      },
    );
    try {
      await new Promise((r) => setTimeout(r, 90));
      const snap = watchEvents.find((e) => e.type === "snapshot");
      assert.ok(snap && snap.type === "snapshot", "live vsc.chat.watch must emit snapshot");
      assert.equal(snap.detail.model, "claude-opus-4.5");
      assert.equal(snap.detail.thinking, "max");
      assert.equal(snap.detail.thinkingSource, "explicit");
      assert.equal(snap.detail.turns[0]?.thinking, "max");
      assert.equal(snap.detail.turns[0]?.thinkingSource, "explicit");
    } finally {
      watchAbort.abort();
      await watchPromise.catch(() => {});
    }

    // 3c. Live reducer propagates ChatTurnStarted model + reasoning tier cleanly
    const reduced = applyAhpActionToDetail(dGptUnexp.detail, {
      channel: "ahp-chat:/c-gpt5",
      action: {
        type: ActionType.ChatTurnStarted,
        turnId: "t-live-2",
        message: { text: "next", model: { id: "gpt-5.1", config: { thinkingLevel: "high" } } },
      },
    });
    assert.equal(reduced.detail.thinking, "high");
    assert.equal(reduced.detail.thinkingSource, "explicit");

    // 3d. Follow-up on Opus Max session inherits claude-opus-4.5 + max even when host default is gpt-5.1,
    //     AND even when opts.model matches claude-opus-4.5 with thinking omitted (Audit Finding #6)!
    const sentOpus = await handleSendFollowUp({
      requestId: "inherit-opus-1",
      sessionUri: "ahp-session:/chat-opus-max",
      prompt: "continue opus",
    });
    assert.equal(sentOpus.model, "claude-opus-4.5");
    assert.equal(sentOpus.thinking, "max");

    const sentOpusSameModel = await handleSendFollowUp({
      requestId: "inherit-opus-same-model-2",
      sessionUri: "ahp-session:/chat-opus-max",
      prompt: "continue opus with model passed before compose options",
      model: "claude-opus-4.5",
    });
    assert.equal(sentOpusSameModel.model, "claude-opus-4.5");
    assert.equal(sentOpusSameModel.thinking, "max");

    // 3d-reasoningEffort. Models advertising ONLY reasoningEffort.enum work symmetrically (Audit Finding #10)
    const effortOnlyModel = {
      id: "effort-only-1",
      name: "Effort Only 1",
      policyState: "enabled",
      configSchema: { properties: { reasoningEffort: { enum: ["low", "high"], default: "low" } } },
    };
    assert.deepEqual(extractModelThinkingLevels(effortOnlyModel), ["low", "high"]);
    assert.equal(extractModelDefaultThinking(effortOnlyModel), "low");
    assert.deepEqual(buildModelSelection("effort-only-1", "high", [effortOnlyModel]), {
      id: "effort-only-1",
      config: { reasoningEffort: "high" },
    });

    // 3e. Follow-up on a Retired Model session falls back to the current automatic product default.
    const sentRetired = await handleSendFollowUp({
      requestId: "inherit-retired-1",
      sessionUri: "ahp-session:/chat-retired-model",
      prompt: "continue retired",
    });
    assert.equal(sentRetired.model, "mai-code-2");
    assert.equal(sentRetired.thinking, "max");

    // 3e-auto-tier. Saving Auto defaultModel (null) + explicit defaultThinking ("high") persists & applies cleanly (Audit Finding #4)
    const savedAutoTier = await handleSaveBridgeSettings({
      defaultModel: null,
      defaultThinking: "high",
    });
    assert.equal(savedAutoTier.saved, true);
    assert.equal(savedAutoTier.settings?.defaultModel, null);
    assert.equal(savedAutoTier.settings?.defaultThinking, "high");
    const optsAutoTier = await handleGetComposeOptions({});
    assert.equal(optsAutoTier.defaultModelConfigured, false);
    assert.equal(optsAutoTier.defaultThinking, "high");
    assert.equal(optsAutoTier.recommendedDefaultModel, "gpt-5.1");

    // Reset defaultThinking before testing final explicit save
    await handleSaveBridgeSettings({ defaultThinking: null });

    // 3f. Settings RPCs: get, reject blocked defaultModel, reject unsupported defaultThinking, save valid settings preserving pushScript!
    const gotSettings = await handleGetBridgeSettings({});
    assert.equal(gotSettings.connected, true);
    assert.equal(gotSettings.hostDefaultModel, "gpt-5.1");
    assert.equal(gotSettings.effectiveDefaultModel, "mai-code-2");
    assert.equal(gotSettings.automaticDefaultModel, "mai-code-2");
    assert.equal(gotSettings.automaticDefaultThinking, "max");
    assert.equal(gotSettings.pushStatus, "custom");

    const blockedRes = await handleSaveBridgeSettings({ defaultModel: "blocked-model-x" });
    assert.equal(blockedRes.saved, false);
    assert.match(blockedRes.error || "", /blockedModels/);

    const badTierRes = await handleSaveBridgeSettings({
      defaultModel: "deepseek-chat",
      defaultThinking: "high",
    });
    assert.equal(badTierRes.saved, false);
    assert.match(badTierRes.error || "", /reasoning tiers|not offered/i);

    const savedRes = await handleSaveBridgeSettings({
      defaultModel: "gpt-5.1",
      defaultThinking: null,
      blockedModels: ["blocked-model-x", "^auto", "^router-x"],
      notifyOnStall: true,
      enablePaseoDesktopNotifications: false,
    });
    assert.equal(savedRes.saved, true);
    assert.equal(savedRes.settings?.defaultModel, "gpt-5.1");
    assert.equal(savedRes.settings?.defaultThinking, null);
    assert.equal(savedRes.settings?.pushStatus, "custom");

    // Verify unrelated pushScript in config.json was preserved untouched!
    const onDisk = readConfig();
    assert.equal(onDisk.defaultModel, "gpt-5.1");
    assert.equal(onDisk.defaultThinking, undefined);
    assert.equal(onDisk.pushScript, "/opt/local/custom-push.py");
    assert.deepEqual(onDisk.blockedModels, ["blocked-model-x", "^auto", "^router-x"]);

    // 3g. Partial settings save updating blockedModels enforces display-name (`model.name`) check on existing defaultModel!
    // Switch saved defaultModel to deepseek-chat (display name "DeepSeek Chat", id does NOT contain space).
    const savedDs = await handleSaveBridgeSettings({ defaultModel: "deepseek-chat", defaultThinking: null });
    assert.equal(savedDs.saved, true);
    const displayNameBlocked = await handleSaveBridgeSettings({
      blockedModels: ["blocked-model-x", "^auto", "^router-x", "DeepSeek Chat"],
    });
    assert.equal(displayNameBlocked.saved, false, "partial blockedModels update must check existing defaultModel display name");
    assert.match(displayNameBlocked.error || "", /blockedModels|DeepSeek Chat/i);

    // 3h. handleSaveChatDraft / handleGetChatDraft preserves thinkingExplicit: true (including thinking: null) across disk round-trip
    const draftSaved = await handleSaveChatDraft({
      sessionUri: "ahp-session:/thinking-explicit-rt",
      draft: {
        sessionUri: "ahp-session:/thinking-explicit-rt",
        prompt: "explicit native default",
        model: null,
        thinking: null,
        thinkingExplicit: true,
        preservedEdits: [
          {
            id: "pe-exp-1",
            kind: "queued",
            text: "queued explicit null",
            model: null,
            thinking: null,
            thinkingExplicit: true,
            savedAt: "2026-12-01T12:00:00Z",
          },
        ],
        conflictSnapshots: [
          {
            id: "snap-exp-1",
            prompt: "snap explicit null",
            model: "claude-opus-4.5",
            thinking: null,
            thinkingExplicit: true,
            savedAt: "2026-12-01T12:00:00Z",
          },
        ],
        updatedAt: "2026-12-01T12:00:00Z",
      },
    });
    assert.equal(draftSaved.saved, true);
    const draftLoaded = await handleGetChatDraft({ sessionUri: "ahp-session:/thinking-explicit-rt" });
    assert.equal(draftLoaded.draft?.thinking, null);
    assert.equal(draftLoaded.draft?.thinkingExplicit, true);
    assert.equal(draftLoaded.draft?.preservedEdits?.[0]?.thinking, null);
    assert.equal(draftLoaded.draft?.preservedEdits?.[0]?.thinkingExplicit, true);
    assert.equal(draftLoaded.draft?.conflictSnapshots?.[0]?.thinking, null);
    assert.equal(draftLoaded.draft?.conflictSnapshots?.[0]?.thinkingExplicit, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevDefaultEnv === undefined) delete process.env.VSC_DEFAULT_MODEL;
    else process.env.VSC_DEFAULT_MODEL = prevDefaultEnv;
    if (prevBlockedEnv === undefined) delete process.env.VSC_BLOCKED_MODELS;
    else process.env.VSC_BLOCKED_MODELS = prevBlockedEnv;
    if (prevPushEnv === undefined) delete process.env.VSC_PUSH_SCRIPT;
    else process.env.VSC_PUSH_SCRIPT = prevPushEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Workstream 1 & 2 server regressions: ongoing status precedence (ended/acknowledged/cancelled vs active/delegated/subchat) and Mark Unread persistence across multi-session & host timestamp transitions", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-ws12-srv-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  // 1. Pure computeSessionOngoing matrix
  // 1a. Ended acknowledged failure -> active: false
  assert.equal(
    computeSessionOngoing({
      statusKey: "error",
      health: { state: "interrupted", acknowledged: true },
    }),
    false,
    "ended acknowledged failure MUST NOT remain ongoing",
  );
  // 1b. Ended unacknowledged failure -> active: false
  assert.equal(
    computeSessionOngoing({
      statusKey: "error",
      health: { state: "interrupted", acknowledged: false },
    }),
    false,
    "ended unacknowledged failure MUST NOT remain ongoing",
  );
  // 1c. Cancelled turn -> active: false
  assert.equal(
    computeSessionOngoing({
      statusKey: "idle",
      authoritativePrimaryChat: {
        chatUri: "ahp-chat:/c-main",
        hasActiveTurn: false,
        lastTurnState: "cancelled",
      },
    }),
    false,
    "cancelled finished turn MUST NOT remain ongoing",
  );
  // 1d. Truly active task with an acknowledged failure record -> MUST remain active: true!
  assert.equal(
    computeSessionOngoing({
      statusKey: "running",
      health: { state: "healthy", acknowledged: true },
    }),
    true,
    "acknowledging an error MUST NEVER mark a genuinely active task as completed",
  );
  // 1e. Idle primary chat with delegated_running or active non-archived subchat -> active: true
  assert.equal(
    computeSessionOngoing({
      statusKey: "idle",
      health: { state: "delegated_running" },
    }),
    true,
    "delegated_running health MUST roll up as ongoing",
  );
  assert.equal(
    computeSessionOngoing({
      statusKey: "idle",
      chats: [
        { resource: "ahp-chat:/c-main", status: SessionStatus.Idle, statusKey: "idle", isArchived: false },
        { resource: "ahp-chat:/c-sub", status: SessionStatus.InProgress, statusKey: "running", isArchived: false },
      ],
    }),
    true,
    "running non-archived subchat MUST roll up as ongoing",
  );
  // 1f. Stale summary statusKey="running" reconciled to false once authoritative primary turn is complete with no active subchats/input/bgWork
  assert.equal(
    computeSessionOngoing({
      statusKey: "running",
      chats: [{ resource: "ahp-chat:/c-main", status: SessionStatus.Idle, statusKey: "idle" }],
      authoritativePrimaryChat: {
        chatUri: "ahp-chat:/c-main",
        hasActiveTurn: false,
        lastTurnState: "complete",
      },
      hasPendingInput: false,
      hasBackgroundWork: false,
    }),
    false,
    "stale summary InProgress must clear once authoritative primary detail shows terminal turn",
  );

  // 2. End-to-end handleListSessions + handleSetSessionRead over mock AHP
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-ws12-${process.pid}-${Date.now()}`
      : path.join(tmp, "ws12.sock");
  const token = "ws12-tok";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "ws12-inst",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
    "utf8",
  );

  const sAckErr = "ahp-session:/aaaa0001-0000-0000-0000-000000000001";
  const sActiveWithOldAck = "ahp-session:/aaaa0002-0000-0000-0000-000000000002";
  const sSubchatRun = "ahp-session:/aaaa0003-0000-0000-0000-000000000003";
  const sArchivedInput = "ahp-session:/aaaa0004-0000-0000-0000-000000000004";
  let sAckErrStatus = SessionStatus.Error | SessionStatus.IsRead;
  let sAckErrModAt = "2026-12-01T10:00:00Z";

  const srv = createMockAhpServer(token, (api) => {
    let cid = "";
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as { id?: number; method: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        cid = String(msg.params?.clientId || "");
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] } }));
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: sAckErr,
                  defaultChat: "ahp-chat:/c1",
                  provider: "copilotcli",
                  title: "Synthetic Acked Error",
                  status: sAckErrStatus,
                  modifiedAt: sAckErrModAt,
                  workingDirectories: [],
                  chats: [{ resource: "ahp-chat:/c1", title: "Main", status: sAckErrStatus }],
                },
                {
                  resource: sActiveWithOldAck,
                  defaultChat: "ahp-chat:/c2",
                  provider: "copilotcli",
                  title: "Synthetic Active Task",
                  status: SessionStatus.InProgress | SessionStatus.IsRead,
                  modifiedAt: "2026-12-01T10:05:00Z",
                  workingDirectories: [],
                  chats: [{ resource: "ahp-chat:/c2", title: "Main", status: SessionStatus.InProgress | SessionStatus.IsRead }],
                },
                {
                  resource: sSubchatRun,
                  defaultChat: "ahp-chat:/c3-main",
                  provider: "copilotcli",
                  title: "Synthetic Subchat Running",
                  status: SessionStatus.Idle | SessionStatus.IsRead,
                  modifiedAt: "2026-12-01T10:06:00Z",
                  workingDirectories: [],
                  chats: [
                    { resource: "ahp-chat:/c3-main", title: "Main", status: SessionStatus.Idle | SessionStatus.IsRead },
                    { resource: "ahp-chat:/c3-sub", title: "Worker", status: SessionStatus.InputNeeded },
                  ],
                },
                {
                  resource: sArchivedInput,
                  defaultChat: "ahp-chat:/c4",
                  provider: "copilotcli",
                  title: "Synthetic Archived Input",
                  status: SessionStatus.InputNeeded | SessionStatus.IsArchived,
                  modifiedAt: "2026-12-01T10:07:00Z",
                  workingDirectories: [],
                  chats: [
                    {
                      resource: "ahp-chat:/c4",
                      title: "Main",
                      status: SessionStatus.InputNeeded | SessionStatus.IsArchived,
                    },
                  ],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              snapshot: {
                resource: ch,
                fromSeq: 1,
                state: {
                  title: "Sub",
                  status: SessionStatus.Idle,
                  defaultChat: "ahp-chat:/c1",
                  chats: [{ resource: "ahp-chat:/c1", title: "Main", status: sAckErrStatus }],
                  turns: [],
                },
              },
            },
          }),
        );
      } else if (msg.method === "dispatchAction") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: msg.params?.channel,
              seq: 2,
              origin: { clientId: cid, clientSeq: msg.params?.clientSeq },
              action: msg.params?.action,
            },
          }),
        );
      }
    };
  });

  await new Promise<void>((resolve) => srv.listen(pipePath, resolve));
  try {
    // Acknowledge failure on BOTH sAckErr and sActiveWithOldAck
    await handleSaveUiState({
      acknowledgedFailure: {
        sessionUri: sAckErr,
        record: {
          failureKey: `summary:session_error:${sAckErrModAt}`,
          summaryModifiedAt: sAckErrModAt,
          chatModifiedAt: sAckErrModAt,
          acknowledgedAt: "2026-12-01T10:01:00Z",
        },
      },
    });
    await handleSaveUiState({
      acknowledgedFailure: {
        sessionUri: sActiveWithOldAck,
        record: {
          failureKey: "summary:session_error:2026-12-01T09:50:00Z",
          summaryModifiedAt: "2026-12-01T09:50:00Z",
          chatModifiedAt: "2026-12-01T09:50:00Z",
          acknowledgedAt: "2026-12-01T09:51:00Z",
        },
      },
    });

    const activeOnly = await handleListSessions({ active: true });
    assert.equal(activeOnly.connected, true);
    const activeIds = activeOnly.sessions.map((s) => s.resource);
    assert.ok(!activeIds.includes(sAckErr), "finished acknowledged error session MUST NOT appear in active filter");
    assert.ok(activeIds.includes(sActiveWithOldAck), "genuinely active session MUST remain in active filter despite old ack");
    assert.ok(activeIds.includes(sSubchatRun), "session with InputNeeded subchat MUST appear in active filter");
    assert.ok(
      !activeIds.includes(sArchivedInput),
      "archived sessions must not leak into foreground active-session prompts",
    );

    // Mark sAckErr unread while leaving sActiveWithOldAck read -> isolated per session!
    const unreadRes = await handleSetSessionRead({
      requestId: "r-unread-1",
      sessionUri: sAckErr,
      isRead: false,
      hostModifiedAt: sAckErrModAt,
    });
    assert.equal(unreadRes.ok, true);
    assert.equal(unreadRes.isRead, false);

    // Even if host still reports IsRead bit set (e.g. adoptable CLI session ignoring passive read bit), ui-state override keeps it unread!
    const allAfterUnread = await handleListSessions({});
    const rowAckErr = allAfterUnread.sessions.find((s) => s.resource === sAckErr)!;
    const rowActive = allAfterUnread.sessions.find((s) => s.resource === sActiveWithOldAck)!;
    assert.equal(rowAckErr.isRead, false, "marked-unread session must persist as unread");
    assert.equal(rowActive.isRead, true, "other session read state must stay untouched");
    assert.equal(
      filterSessionSummaries(allAfterUnread.sessions, { filter: "unread", query: "" }).length,
      1,
    );

    // Mark back as read -> override updates to isRead: true; if host later emits a newer unread turn (hostModifiedAt advances & hostIsRead=false), stale read override yields to host unread!
    await handleSetSessionRead({
      requestId: "r-read-2",
      sessionUri: sAckErr,
      isRead: true,
      hostModifiedAt: sAckErrModAt,
    });
    const uiAfterRead = readUiState();
    const readOverride = uiAfterRead.readStateOverrides?.[sAckErr] ?? null;
    assert.equal(
      resolveEffectiveSessionReadState({
        hostIsRead: false,
        modifiedAt: sAckErrModAt,
        override: readOverride,
      }),
      true,
      "same-timestamp read override keeps session read",
    );
    const futureTurnIso = new Date(Date.now() + 60_000).toISOString();
    assert.equal(
      resolveEffectiveSessionReadState({
        hostIsRead: false,
        modifiedAt: futureTurnIso,
        override: readOverride,
      }),
      false,
      "newer host turn with hostIsRead=false must surface session as unread again",
    );
  } finally {
    clearHealthMonitorState();
    clearServerDedupeState();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Workstream 4 server regressions: final-answer push suppresses stage/subagent & intermediate backgroundWork turns, deduplicates per (sessionUri, turnId), and enforces privacy-safe routing/aliases", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-ws4-push-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearHealthMonitorState();

  const pushes: PhonePushRequest[] = [];
  const restorePush = setPhonePushTransport((req) => {
    pushes.push(req);
    return { ok: true, status: "pushed", message: req.message };
  });

  const sessionUri = "ahp-session:/bbbb4444-0000-0000-0000-000000000004";
  const mainChatUri = "ahp-chat:/cb444444-0000-0000-0000-000000000004";
  const stageChatUri = "ahp-chat:/cs444444-0000-0000-0000-000000000005";
  const secretTitle = "CONFIDENTIAL_CUSTOMER_INCIDENT_TITLE_44";
  const secretFolder = "/workspace/confidential-project-44";
  const secretPrompt = "CONFIDENTIAL_PROMPT_BODY_44";

  const makeDetail = (overrides: Partial<SessionDetail>): SessionDetail => ({
    resource: sessionUri,
    defaultChat: mainChatUri,
    chatUri: mainChatUri,
    title: secretTitle,
    provider: "copilotcli",
    status: SessionStatus.Idle,
    statusKey: "idle",
    statusLabel: "idle",
    active: false,
    isRead: false,
    folder: secretFolder,
    folderName: "confidential-project-44",
    workspaceless: false,
    model: "claude-sonnet-4.5",
    modifiedAt: "2026-12-01T11:00:00Z",
    createdAt: "2026-12-01T10:50:00Z",
    chats: [
      { resource: mainChatUri, title: "Main", status: SessionStatus.Idle, statusKey: "idle", statusLabel: "idle", modifiedAt: "2026-12-01T11:00:00Z", isDefault: true, interactivity: "interactive" },
      { resource: stageChatUri, title: "Subagent Reviewer", status: SessionStatus.Idle, statusKey: "idle", statusLabel: "idle", modifiedAt: "2026-12-01T11:00:00Z", originKind: "tool", interactivity: "read-only", parentChat: mainChatUri },
    ],
    inputNeeded: [],
    pendingMessages: [],
    backgroundWork: [],
    activeClients: [],
    turns: [
      {
        id: "turn-final-1",
        turnNumber: 1,
        startedAt: "2026-12-01T10:55:00Z",
        userText: secretPrompt,
        model: "claude-sonnet-4.5",
        toolCalls: [],
        assistantParts: ["Final answer ready."],
        reasoningParts: [],
        finalAssistantText: "Final answer ready.",
        inputRequests: [],
        errors: [],
        state: "complete",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
    ...overrides,
  });

  try {
    writeConfig({ notifyOnStall: true, notifyOnComplete: true });

    // 1. Subagent / read-only stage chat completion MUST NEVER push
    const stageDiag = await notifyFinalTurnCompleteWithDiagnostic(
      makeDetail({ chatUri: stageChatUri }),
      { source: "live_transition", nowMs: Date.parse("2026-12-01T11:00:01Z") },
    );
    assert.equal(stageDiag.pushed, false);
    assert.equal(stageDiag.diagnostic.decision, "suppressed_stage_chat");
    assert.equal(pushes.length, 0);

    // 2. A stage chat that genuinely waits for the user is still input-priority
    const stageInputDiag = await notifyInputNeededWithDiagnostic(
      makeDetail({
        chatUri: stageChatUri,
        status: SessionStatus.InputNeeded,
        statusKey: "input",
        inputNeeded: [{ id: "in-s1", kind: "chatInput", label: "q", chatUri: stageChatUri }],
      }),
      { source: "live_transition", nowMs: Date.parse("2026-12-01T11:00:02Z") },
    );
    assert.equal(stageInputDiag.pushed, true);
    assert.equal(stageInputDiag.diagnostic.decision, "pushed");
    assert.equal(pushes.length, 1);
    assert.match(pushes[0].message, /等待你的回答/);

    // 3. Intermediate complete turn while backgroundWork or pendingMessages or delegated_running still active MUST NOT push
    const intermediateBgDiag = await notifyFinalTurnCompleteWithDiagnostic(
      makeDetail({
        backgroundWork: [{ id: "bg-1", kind: "shell", label: "helper script" }],
      }),
      { source: "live_transition", nowMs: Date.parse("2026-12-01T11:00:03Z") },
    );
    assert.equal(intermediateBgDiag.pushed, false);
    assert.equal(intermediateBgDiag.diagnostic.decision, "suppressed_intermediate_stage");

    const intermediateDelegatedDiag = await notifyFinalTurnCompleteWithDiagnostic(
      makeDetail({
        health: {
          state: "delegated_running",
          label: "后台代理运行中",
          detail: "",
          canRetry: false,
          retryPrompt: null,
          stuckClientId: null,
          agyRun: null,
        },
      }),
      { source: "live_transition", nowMs: Date.parse("2026-12-01T11:00:04Z") },
    );
    assert.equal(intermediateDelegatedDiag.pushed, false);
    assert.equal(intermediateDelegatedDiag.diagnostic.decision, "suppressed_intermediate_stage");
    assert.equal(pushes.length, 1);

    // 4. Genuine final answer pushes ONCE with privacy-safe #shortId (zero raw title/folder/prompt), then deduplicates exact (sessionUri, turnId)
    const finalDiag1 = await notifyFinalTurnCompleteWithDiagnostic(
      makeDetail({}),
      { source: "live_transition", nowMs: Date.parse("2026-12-01T11:00:10Z") },
    );
    assert.equal(finalDiag1.pushed, true);
    assert.equal(pushes.length, 2);
    assert.equal(pushes[1].message, "对话 #bbbb4444 — 已完成回复");
    assert.equal(pushes[1].cwd, null);
    assert.ok(!JSON.stringify(pushes[1]).includes(secretTitle));
    assert.ok(!JSON.stringify(pushes[1]).includes(secretFolder));
    assert.ok(!JSON.stringify(pushes[1]).includes(secretPrompt));
    assert.equal(pushes[1].pluginData?.kind, "plugin");
    assert.equal(pushes[1].pluginData?.open.screenId, "chats");
    assert.equal(pushes[1].pluginData?.open.params.session, sessionUri);
    assert.equal(pushes[1].pluginData?.data.reason, "done");

    const finalDiagDup = await notifyFinalTurnCompleteWithDiagnostic(
      makeDetail({}),
      { source: "watchdog", nowMs: Date.parse("2026-12-01T11:00:25Z") },
    );
    assert.equal(finalDiagDup.pushed, false);
    assert.equal(finalDiagDup.diagnostic.decision, "suppressed_deduped");
    assert.equal(pushes.length, 2);

    // 5. Next turn (turn-final-2) with user-approved non-sensitive alias uses alias + #shortId
    await handleSaveUiState({
      sessionAlias: { sessionUri, alias: "模块验收单" },
    });
    const finalDiagTurn2 = await notifyFinalTurnCompleteWithDiagnostic(
      makeDetail({
        turns: [
          ...makeDetail({}).turns,
          {
            id: "turn-final-2",
            turnNumber: 2,
            startedAt: "2026-12-01T11:02:00Z",
            userText: secretPrompt,
            model: "claude-sonnet-4.5",
            toolCalls: [],
            assistantParts: ["Second answer."],
            reasoningParts: [],
            finalAssistantText: "Second answer.",
            inputRequests: [],
            errors: [],
            state: "complete",
          },
        ],
      }),
      { source: "live_transition", nowMs: Date.parse("2026-12-01T11:02:30Z") },
    );
    assert.equal(finalDiagTurn2.pushed, true);
    assert.equal(pushes.length, 3);
    assert.equal(pushes[2].message, "模块验收单 (#bbbb4444) — 已完成回复");
    assert.ok(!JSON.stringify(pushes[2]).includes(secretTitle));
  } finally {
    restorePush();
    clearHealthMonitorState();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Workstream 5 server regressions: UsageDashboard aggregates Paseo reports, LiteLLM key budgets, distinct 401/302/403/offline states, period/unit normalization, and local telemetry without fabricating totals", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-ws5-usage-"));
  const stateDir = path.join(tmp, "state");
  const entriesDir = path.join(tmp, "entries");
  const keysDir = path.join(tmp, "keys");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(keysDir, { recursive: true });

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir; // empty -> host cleanly offline for deterministic fallback check

  const keyFile = path.join(keysDir, "synthetic-gateway.key");
  fs.writeFileSync(keyFile, "sk-synth-demo-0000\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "usage-sources.json"),
    JSON.stringify(
      {
        sources: [
          {
            id: "gateway-budget",
            title: "AI 网关预算",
            subtitle: "团队共享网关密钥",
            category: "gateway_budget",
            provider: "litellm",
            kind: "litellm_key_info",
            url: "https://gateway.example.test/key/info",
            keyFile,
            unit: "credits",
            periodLabel: "月度预算",
          },
          {
            id: "portal-tokens",
            title: "企业配额中心 A",
            category: "enterprise_portal",
            kind: "http_json",
            url: "https://tokens.example.test/api/usage",
          },
          {
            id: "portal-copa",
            title: "企业配额中心 B",
            category: "enterprise_portal",
            kind: "http_json",
            url: "https://copa.example.test/api/usage",
          },
          {
            id: "portal-denied",
            title: "受限配额源 C",
            category: "enterprise_portal",
            kind: "http_json",
            url: "https://forbidden.example.test/api/usage",
          },
          {
            id: "portal-offline",
            title: "离线配额源 D",
            category: "enterprise_portal",
            kind: "http_json",
            url: "https://offline.example.test/api/usage",
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  const restoreHooks = setUsageDashboardTestHooks({
    now: () => Date.parse("2026-12-01T12:00:00Z"),
    listPaseoUsage: async () => [
      {
        id: "copilot:default",
        sourceId: "copilot",
        providerId: "copilot",
        observedAt: "2026-12-01T11:59:00Z",
        report: {
          status: "available",
          planLabel: "Enterprise",
          observedAt: "2026-12-01T11:59:00Z",
          windows: [
            {
              id: "premium_interactions",
              label: "高级交互额度",
              usedPct: 32.5,
              remainingPct: 67.5,
              durationSeconds: 2592000,
              resetsAt: "2027-01-01T00:00:00Z",
              tone: "ok",
            },
          ],
          details: [{ id: "chat_quota", label: "基础对话", value: "不限量", tone: "ok" }],
        },
      },
    ],
    httpFetch: async (url: string, headers: Record<string, string>) => {
      if (url === "https://gateway.example.test/key/info") {
        assert.equal(headers.Authorization, "Bearer sk-synth-demo-0000");
        return {
          status: 200,
          contentType: "application/json",
          location: null,
          bodyText: JSON.stringify({
            info: {
              spend: 42.5,
              max_budget: 200,
              budget_duration: "30d",
              budget_reset_at: "2026-12-31T23:59:59Z",
              rpm_limit: 120,
              model_spend: {
                "claude-sonnet-4.5": 30,
                "gpt-4.1": 12.5,
              },
            },
          }),
        };
      }
      if (url === "https://tokens.example.test/api/usage") {
        return {
          status: 401,
          contentType: "application/json",
          location: null,
          bodyText: JSON.stringify({ error: "Unauthorized" }),
        };
      }
      if (url === "https://copa.example.test/api/usage") {
        return {
          status: 302,
          contentType: "text/html",
          location: "/api/auth/signin",
          bodyText: "",
        };
      }
      if (url === "https://forbidden.example.test/api/usage") {
        return {
          status: 403,
          contentType: "application/json",
          location: null,
          bodyText: JSON.stringify({ error: "Forbidden" }),
        };
      }
      throw new Error("connect ECONNREFUSED");
    },
  });

  try {
    clearUsageDashboardCache();
    const snap = await handleGetUsageDashboard({ period: "7d", forceRefresh: true });
    assert.equal(snap.period, "7d");
    assert.equal(snap.sources.length, 6);

    const byId = new Map(snap.sources.map((s) => [s.id, s]));
    const copilot = byId.get("paseo-copilot:default")!;
    assert.equal(copilot.status, "available");
    assert.equal(copilot.windows[0].percentUsed, 32.5);
    assert.equal(copilot.windows[0].percentRemaining, 67.5);
    assert.equal(copilot.windows[0].periodLabel, "月度周期");
    assert.equal(copilot.windows[0].used, null, "must not fabricate numeric count when provider only supplies percentage");

    const gw = byId.get("gateway-budget")!;
    assert.equal(gw.status, "available");
    assert.equal(gw.windows[0].used, 42.5);
    assert.equal(gw.windows[0].limit, 200);
    assert.equal(gw.windows[0].remaining, 157.5);
    assert.equal(gw.windows[0].percentUsed, 21.3);
    assert.equal(gw.windows[0].periodLabel, "月度周期");
    assert.ok(
      gw.facts.some((f) => f.label.includes("claude-sonnet-4.5")),
      "must surface per-model spend breakdown when supplied",
    );
    assert.ok(!JSON.stringify(snap).includes("sk-synth-demo-0000"), "API key secret must NEVER appear in dashboard output");

    assert.equal(byId.get("portal-tokens")!.status, "expired_auth", "HTTP 401 without token must classify as expired_auth");
    assert.equal(byId.get("portal-copa")!.status, "sso_required", "HTTP 302 to /api/auth/signin must classify as sso_required");
    assert.equal(byId.get("portal-denied")!.status, "permission_denied", "HTTP 403 must classify as permission_denied");
    assert.equal(byId.get("portal-offline")!.status, "offline", "network error must classify as offline");

    // Host disconnected -> localTelemetry reports hostConnected: false and null token/credit totals (never fake 0s)
    assert.equal(snap.localTelemetry!.hostConnected, false);
    assert.equal(snap.localTelemetry!.totalCredits, null);
    assert.equal(snap.localTelemetry!.totalInputTokens, null);
    assert.equal(snap.localTelemetry!.totalOutputTokens, null);

    // Verify Paseo UsageSourceRegistration (`configured-api-budgets`) discovers & fetches litellm_key_info cleanly
    const usageSource = buildConfiguredBudgetUsageSource();
    const discovered = await usageSource.discover({ kind: "global" } as never);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].label, "AI 网关预算");
    const report = await usageSource.fetch({ sourceId: "gateway-budget" });
    assert.equal(report.status, "available");
    if (report.status === "available") {
      assert.equal(report.balances?.[0]?.used, 42.5);
      assert.equal(report.balances?.[0]?.limit, 200);
      assert.equal(report.balances?.[0]?.remaining, 157.5);
    }
  } finally {
    restoreHooks();
    clearUsageDashboardCache();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Fix Round 1 Server: handleChatWatch suppresses premature completion push & watchdog cancel on intermediate backgroundWork, retries completion push on watchdog failure, and validates setBridgeSessionRead hostSynced/convergence", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix-r1-srv-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-fix-r1-${process.pid}-${Date.now()}`
      : path.join(tmp, "ahp.sock");
  const token = "tok-fix-r1";
  fs.writeFileSync(
    path.join(entriesDir, "entry.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "inst-fix-r1",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const sessUri = "ahp-session:/44440001-0000-0000-0000-000000000001";
  const chatUri = "ahp-chat:/c4440001-0000-0000-0000-000000000001";
  let sessStatus = SessionStatus.InProgress | SessionStatus.IsRead;
  let sessModifiedAt = "2026-12-01T14:00:00.000Z";
  let activeTurnObj: Record<string, unknown> | null = {
    id: "turn-1",
    startedAt: "2026-12-01T14:00:00.000Z",
    userMessage: { text: "run delegated verification" },
    responseParts: [],
  };
  let completedTurns: Array<Record<string, unknown>> = [];
  let bgWorkList: Array<Record<string, unknown>> = [];
  let rejectAllDispatches = false;
  const dispatched: Array<{ channel: string; action: Record<string, unknown> }> = [];
  const connectedApis = new Set<{ sendText: (payload: string) => void }>();

  const srv = createMockAhpServer(token, (api) => {
    connectedApis.add(api);
    let cid = "c";
    api.onClose = () => {
      connectedApis.delete(api);
    };
    api.onText = (raw: string) => {
      const msg = JSON.parse(raw);
      if (msg.method === "initialize") {
        cid = msg.params?.clientId || "c";
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", defaultDirectory: null, snapshots: [] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: sessUri,
                  provider: "copilotcli",
                  title: "Confidential Project Run",
                  status: sessStatus,
                  createdAt: "2026-12-01T13:59:00.000Z",
                  modifiedAt: sessModifiedAt,
                  workingDirectories: ["file:///workspace/alpha"],
                  defaultChat: chatUri,
                  chats: [{ resource: chatUri, title: "Main", status: sessStatus }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch === ROOT_CHANNEL) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { snapshot: { resource: ROOT_CHANNEL, fromSeq: 1, state: { agents: [] } } },
            }),
          );
        } else if (ch === sessUri) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: sessUri,
                  fromSeq: 1,
                  state: {
                    title: "Confidential Project Run",
                    status: sessStatus,
                    defaultChat: chatUri,
                    chats: [{ resource: chatUri, title: "Main", status: sessStatus }],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Main",
                    status: sessStatus,
                    backgroundWork: bgWorkList,
                    turns: completedTurns,
                    ...(activeTurnObj ? { activeTurn: activeTurnObj } : {}),
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "unsubscribe") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      } else if (msg.method === "dispatchAction") {
        const channel = String(msg.params?.channel || "");
        const action = (msg.params?.action || {}) as Record<string, unknown>;
        dispatched.push({ channel, action });
        if (rejectAllDispatches) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "actionRejected",
              params: {
                channel,
                clientSeq: msg.params?.clientSeq,
                reason: "Host refused action",
              },
            }),
          );
          return;
        }
        if (action.type === ActionType.SessionIsReadChanged) {
          sessStatus = action.isRead
            ? sessStatus | SessionStatus.IsRead
            : sessStatus & ~SessionStatus.IsRead;
        }
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel,
              seq: dispatched.length + 1,
              origin: { clientId: cid, clientSeq: msg.params?.clientSeq },
              action,
            },
          }),
        );
      }
    };
  });

  await new Promise<void>((resolve) => srv.listen(pipePath, resolve));
  const pushes: PhonePushRequest[] = [];
  const restorePush = setPhonePushTransport(async (req) => {
    pushes.push(req);
    return { ok: true, status: "pushed", message: req.message };
  });

  try {
    writeConfig({ notifyOnComplete: true, notifyOnStall: true });
    clearHealthMonitorState();

    // Schedule a long watchdog on sessUri to verify intermediate completion does NOT cancel it
    scheduleTurnWatchdog(
      sessUri,
      async () => ({ nextDelayMs: 60_000 }),
      { initialDelayMs: 60_000 },
    );
    assert.equal(hasActiveTurnWatchdog(sessUri), true);

    const chatAbort = new AbortController();
    const watchEvents: ChatWatchEvent[] = [];
    const watchPromise = handleChatWatch(
      { sessionUri: sessUri, maxTurns: 5, nonce: 0 },
      {
        paseo: {} as never,
        signal: chatAbort.signal,
        push: async (ev) => {
          watchEvents.push(ChatWatchEventSchema.parse(ev));
        },
      },
    );

    const waitUntil = async (pred: () => boolean, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    try {
      await waitUntil(() => watchEvents.length >= 1, 3000);
      assert.ok(watchEvents.length >= 1);

      // 1. Intermediate turn completion while backgroundWork is active -> 0 pushes, watchdog stays armed!
      bgWorkList = [
        {
          id: "bw-sub-1",
          kind: "shell",
          label: "Background verification runner",
          command: "node verify.mjs",
          startedAt: "2026-12-01T14:00:05.000Z",
        },
      ];
      activeTurnObj = null;
      completedTurns = [
        {
          id: "turn-1",
          state: "complete",
          startedAt: "2026-12-01T14:00:00.000Z",
          userMessage: { text: "run delegated verification" },
          responseParts: [{ kind: "markdown", content: "Started background verification." }],
        },
      ];
      for (const api of connectedApis) {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatUri,
              seq: 10,
              action: { type: "chat/backgroundWorkAdded", id: "bw-sub-1" },
            },
          }),
        );
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatUri,
              seq: 11,
              action: { type: ActionType.ChatTurnComplete, turnId: "turn-1", duration: 500 },
            },
          }),
        );
      }

      await new Promise((r) => setTimeout(r, 130));
      assert.equal(pushes.length, 0, "must NOT send completion push while backgroundWork is still active");
      assert.equal(hasActiveTurnWatchdog(sessUri), true, "must NOT cancel watchdog while backgroundWork is active");

      // 2. Wakeup turn-2 completes after backgroundWork finishes -> sends exactly ONE privacy-safe push and cancels watchdog!
      bgWorkList = [];
      sessStatus = SessionStatus.Idle | SessionStatus.IsRead;
      completedTurns = [
        ...completedTurns,
        {
          id: "turn-2",
          state: "complete",
          startedAt: "2026-12-01T14:01:00.000Z",
          userMessage: { text: "[wakeup]" },
          responseParts: [{ kind: "markdown", content: "All checks passed." }],
        },
      ];
      for (const api of connectedApis) {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatUri,
              seq: 12,
              action: {
                type: ActionType.ChatTurnStarted,
                turnId: "turn-2",
                startedAt: "2026-12-01T14:01:00.000Z",
                message: { text: "[wakeup]" },
              },
            },
          }),
        );
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatUri,
              seq: 13,
              action: { type: "chat/backgroundWorkRemoved", id: "bw-sub-1" },
            },
          }),
        );
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel: chatUri,
              seq: 14,
              action: { type: ActionType.ChatTurnComplete, turnId: "turn-2", duration: 600 },
            },
          }),
        );
      }

      await waitUntil(() => pushes.length >= 1, 3000);
      assert.equal(pushes.length, 1, "final turn completion after backgroundWork must send exactly 1 push");
      assert.equal(pushes[0].message, "对话 #44440001 — 已完成回复");
      assert.ok(!pushes[0].message.includes("Confidential Project Run"));
      assert.equal(hasActiveTurnWatchdog(sessUri), false, "watchdog must stop once final turn completes");
    } finally {
      chatAbort.abort();
      await watchPromise.catch(() => {});
    }

    // 3. computeNextWatchdogDelayMs retries transient completion push failures (`push_failed` / `suppressed_retry_backoff`)
    const completedDetail = {
      resource: sessUri,
      defaultChat: chatUri,
      chatUri,
      title: "Done",
      provider: "copilotcli",
      status: SessionStatus.Idle | SessionStatus.IsRead,
      statusKey: "idle" as const,
      statusLabel: "idle",
      folder: "/workspace/alpha",
      folderName: "alpha",
      workspaceless: false,
      model: "gpt-4.1",
      modifiedAt: "2026-12-01T14:01:00.000Z",
      createdAt: "2026-12-01T13:59:00.000Z",
      chats: [],
      inputNeeded: [],
      turns: [
        {
          id: "turn-2",
          turnNumber: 2,
          startedAt: "2026-12-01T14:01:00.000Z",
          userText: "done",
          model: "gpt-4.1",
          toolCalls: [],
          assistantParts: ["ok"],
          finalAssistantText: "ok",
          inputRequests: [],
          errors: [],
          state: "complete" as const,
        },
      ],
      totalTurns: 2,
      turnOffset: 0,
      source: "ahp",
      activity: null,
    };
    const healthyObj = { state: "healthy" as const, label: "", detail: null };
    assert.equal(
      computeNextWatchdogDelayMs(completedDetail, healthyObj, "push_failed", Date.now(), {
        minRecheckMs: 5_000,
        retryDelayMs: 30_000,
      }),
      30_000,
      "watchdog must schedule retry when final completion push fails transiently",
    );
    assert.equal(
      computeNextWatchdogDelayMs(completedDetail, healthyObj, "pushed", Date.now(), {
        minRecheckMs: 5_000,
        retryDelayMs: 30_000,
      }),
      null,
    );

    // 4. Single-chat session setRead dispatches BOTH chat/isReadChanged & session/isReadChanged,
    //    reports hostSynced: false when host rejects dispatchAction, and converges when VS Code advances modifiedAt!
    dispatched.length = 0;
    const okUnread = await handleSetSessionRead({
      requestId: "r-single-1",
      sessionUri: sessUri,
      isRead: false,
      hostModifiedAt: sessModifiedAt,
    });
    assert.equal(okUnread.ok, true);
    assert.equal(okUnread.hostSynced, true);
    assert.ok(
      dispatched.some((d) => d.channel === chatUri && d.action.type === ActionType.ChatIsReadChanged && d.action.isRead === false),
      "single-chat session must also dispatch chat/isReadChanged",
    );
    assert.ok(
      dispatched.some((d) => d.channel === sessUri && d.action.type === ActionType.SessionIsReadChanged && d.action.isRead === false),
    );

    // Rejecting host -> hostSynced MUST be false while fallbackPersisted remains true!
    rejectAllDispatches = true;
    const rejectedSync = await handleSetSessionRead({
      requestId: "r-reject-1",
      sessionUri: sessUri,
      isRead: false,
      hostModifiedAt: sessModifiedAt,
    });
    assert.equal(rejectedSync.ok, true);
    assert.equal(rejectedSync.hostSynced, false, "hostSynced must be false when AHP host rejects dispatchAction");
    assert.equal(rejectedSync.fallbackPersisted, true);
    rejectAllDispatches = false;

    // Native VS Code reads/continues the session later (`IsRead` set + `modifiedAt` advances past override) -> converges to isRead: true!
    sessStatus = SessionStatus.Idle | SessionStatus.IsRead;
    sessModifiedAt = new Date(Date.now() + 60_000).toISOString();
    const convergedList = await handleListSessions({});
    const convergedRow = convergedList.sessions.find((s) => s.resource === sessUri)!;
    assert.equal(
      convergedRow.isRead,
      true,
      "unread override must yield once native VS Code reads/continues the conversation at a newer modifiedAt",
    );
  } finally {
    restorePush();
    clearHealthMonitorState();
    closeAllActiveSubscriptions();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Fix Round 1 UsageDashboard Server: supports Paseo SDK providers.listUsage() wire payload, preserves entry.fetchedAt, keeps absent token fields null, separates same-basename workspaces, and rejects non-http(s) protocols", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix-r1-usage-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-fix-r1-usage-${process.pid}-${Date.now()}`
      : path.join(tmp, "ahp-usage.sock");
  fs.writeFileSync(
    path.join(entriesDir, "entry.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "inst-usage-r1",
      protocolVersion: "1.2.0",
      connectionToken: "tok-usage-r1",
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const sTeamA = "ahp-session:/55550001-0000-0000-0000-000000000001";
  const sTeamB = "ahp-session:/55550002-0000-0000-0000-000000000002";
  const nowIso = "2026-12-01T16:00:00.000Z";

  const srv = createMockAhpServer("tok-usage-r1", (api) => {
    api.onText = (raw: string) => {
      const msg = JSON.parse(raw);
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", defaultDirectory: null, snapshots: [] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: sTeamA,
                  provider: "copilotcli",
                  title: "Team A Service",
                  status: SessionStatus.Idle | SessionStatus.IsRead,
                  createdAt: "2026-12-01T15:00:00.000Z",
                  modifiedAt: "2026-12-01T15:30:00.000Z",
                  workingDirectories: ["file:///org/team-a/service"],
                  defaultChat: "ahp-chat:/cta",
                  chats: [{ resource: "ahp-chat:/cta", title: "Main", status: SessionStatus.Idle | SessionStatus.IsRead }],
                },
                {
                  resource: sTeamB,
                  provider: "copilotcli",
                  title: "Team B Service",
                  status: SessionStatus.Idle | SessionStatus.IsRead,
                  createdAt: "2026-12-01T15:05:00.000Z",
                  modifiedAt: "2026-12-01T15:40:00.000Z",
                  workingDirectories: ["file:///org/team-b/service"],
                  defaultChat: "ahp-chat:/ctb",
                  chats: [{ resource: "ahp-chat:/ctb", title: "Main", status: SessionStatus.Idle | SessionStatus.IsRead }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const ch = String(msg.params?.channel || "");
        if (ch === ROOT_CHANNEL) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { snapshot: { resource: ROOT_CHANNEL, fromSeq: 1, state: { agents: [] } } },
            }),
          );
        } else if (ch === sTeamA || ch === sTeamB) {
          const chat = ch === sTeamA ? "ahp-chat:/cta" : "ahp-chat:/ctb";
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Service",
                    status: SessionStatus.Idle | SessionStatus.IsRead,
                    defaultChat: chat,
                    chats: [{ resource: chat, title: "Main", status: SessionStatus.Idle | SessionStatus.IsRead }],
                  },
                },
              },
            }),
          );
        } else {
          // Each chat has a turn supplying ONLY `inputTokens` (`outputTokens` & `cacheReadTokens` omitted)
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: "Main",
                    status: SessionStatus.Idle | SessionStatus.IsRead,
                    turns: [
                      {
                        id: `t-${ch}`,
                        state: "complete",
                        startedAt: "2026-12-01T15:20:00.000Z",
                        userMessage: { text: "hello" },
                        usage: {
                          model: "claude-sonnet-4.5",
                          inputTokens: 1200,
                        },
                        responseParts: [{ kind: "markdown", content: "hi" }],
                      },
                    ],
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "unsubscribe") {
        api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      }
    };
  });

  await new Promise<void>((resolve) => srv.listen(pipePath, resolve));

  let httpFetchCalledForFtp = false;
  const restoreHooks = setUsageDashboardTestHooks({
    now: () => Date.parse(nowIso),
    readConfiguredSources: () => [
      {
        id: "invalid-ftp-source",
        title: "Invalid FTP Endpoint",
        kind: "http_json",
        url: "ftp://invalid.example.test/usage.json",
      },
    ],
    httpFetch: async () => {
      httpFetchCalledForFtp = true;
      return { status: 200, contentType: "application/json", location: null, bodyText: "{}" };
    },
  });

  try {
    clearUsageDashboardCache();
    const sdkFetchedAt = "2026-12-01T15:58:00.000Z";
    const snap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: true },
      {
        paseo: {
          providers: {
            listUsage: async () => ({
              requestId: "req-sdk-1",
              fetchedAt: sdkFetchedAt,
              providers: [
                {
                  providerId: "copilot",
                  displayName: "GitHub Copilot",
                  status: "available",
                  planLabel: "Copilot Enterprise",
                  windows: [
                    {
                      id: "premium_interactions",
                      label: "Premium interactions",
                      usedPct: 18.4,
                      remainingPct: 81.6,
                      durationSeconds: 2592000,
                      resetsAt: "2027-01-01T00:00:00Z",
                      tone: "ok",
                    },
                  ],
                  balances: [],
                  details: [],
                  error: null,
                },
                {
                  providerId: "configured-api-budgets",
                  displayName: "API Key Budgets (Self)",
                  status: "available",
                  planLabel: null,
                  windows: [],
                  balances: [],
                  details: [],
                  error: null,
                },
                {
                  providerId: "claude",
                  displayName: "Claude",
                  status: "unavailable",
                  planLabel: null,
                  windows: [],
                  balances: [],
                  details: [],
                  error: "Login expired 2h ago. Sign in again.",
                },
                {
                  providerId: "openrouter",
                  displayName: "OpenRouter",
                  status: "unavailable",
                  planLabel: null,
                  windows: [],
                  balances: [],
                  details: [],
                  error: "Login rejected (HTTP 403). Sign in again.",
                },
              ],
            }),
          },
        },
      },
    );

    // 1. In-process Paseo SDK `{ providers: [...] }` payload is parsed cleanly (and self-source deduplicated)
    const sourceMap = new Map(snap.sources.map((s) => [s.id, s]));
    assert.equal(sourceMap.has("paseo-configured-api-budgets"), false, "self usage source must be filtered");
    const copilotCard = sourceMap.get("paseo-copilot")!;
    assert.ok(copilotCard, "must retain provider from paseo.providers.listUsage()");
    assert.equal(copilotCard.status, "available");
    assert.equal(copilotCard.observedAt, sdkFetchedAt, "must preserve SDK fetchedAt freshness timestamp");
    assert.equal(copilotCard.windows[0].percentUsed, 18.4);

    assert.equal(sourceMap.get("paseo-claude")!.status, "expired_auth");
    assert.equal(sourceMap.get("paseo-openrouter")!.status, "permission_denied");

    // 2. Non-http(s) protocol is rejected before httpFetch / http.request and classified as error
    assert.equal(httpFetchCalledForFtp, false, "non-http(s) URL must reject before transport");
    assert.equal(sourceMap.get("invalid-ftp-source")!.status, "error");

    // 3. Absent token fields stay `null` (never fabricated as `0`)
    assert.equal(snap.localTelemetry!.totalInputTokens, 2400);
    assert.equal(snap.localTelemetry!.totalOutputTokens, null, "absent outputTokens must remain null, not 0");
    assert.equal(snap.localTelemetry!.totalCacheReadTokens, null, "absent cacheReadTokens must remain null, not 0");
    assert.equal(snap.localTelemetry!.byModel[0].inputTokens, 2400);
    assert.equal(snap.localTelemetry!.byModel[0].outputTokens, null);
    assert.equal(snap.localTelemetry!.byModel[0].cacheReadTokens, null);

    // 4. Two distinct directories with identical basename (`service`) remain 2 distinct workspace rows
    assert.equal(snap.localTelemetry!.byWorkspace.length, 2, "same-basename folders must not collide");
    const wsLabels = snap.localTelemetry!.byWorkspace.map((w) => w.workspaceLabel).sort();
    assert.deepEqual(wsLabels, ["team-a/service", "team-b/service"]);
    assert.equal(snap.localTelemetry!.byWorkspace[0].outputTokens, null);
  } finally {
    restoreHooks();
    clearUsageDashboardCache();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Round-2 Fix #1: cold usage dashboard over 60 synthetic multi-MB sessions (~240 MB) responds <5s, keeps concurrent RPCs and event loop responsive, incrementally tails ongoing refreshes, and reports progressive completeness", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-usage-scale-60-"));
  const stateDir = path.join(tmp, "state");
  const endpointsDir = path.join(tmp, "endpoints");
  const copilotDir = path.join(tmp, "copilot-state");
  const dbPath = path.join(tmp, "agent-host.db");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(endpointsDir, { recursive: true });
  fs.mkdirSync(copilotDir, { recursive: true });

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevDb = process.env.VSC_BRIDGE_AGENT_HOST_DB;
  const prevCopilot = process.env.VSC_BRIDGE_COPILOT_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = endpointsDir;
  process.env.VSC_BRIDGE_AGENT_HOST_DB = dbPath;
  process.env.VSC_BRIDGE_COPILOT_STATE_DIR = copilotDir;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-scale60-${crypto.randomUUID()}`
      : path.join(tmp, "scale60.sock");
  const authToken = "scale60-token";
  fs.writeFileSync(
    path.join(endpointsDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "scale60-inst",
      protocolVersion: "1.2.0",
      connectionToken: authToken,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const nowMs = Date.parse("2026-12-02T01:00:00.000Z");
  const sessionCount = 60;
  const sessionItems: Array<Record<string, unknown>> = [];

  // Build 60 synthetic sessions with 4 MB `events.jsonl` each (~240 MB total) in %TEMP%
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, chat_order INTEGER, parent_chat TEXT, provider_data TEXT, tombstoned INTEGER DEFAULT 0);",
    );
    const insertStmt = db.prepare(
      "INSERT INTO chats_v2 (chat_uri, owner_session_uri, chat_order, parent_chat, provider_data, tombstoned) VALUES (?, ?, 0, NULL, ?, 0)",
    );
    // Large synthetic tool output (~1 MB per line, 4 per file -> ~4 MB per session, 240 MB across 60 sessions)
    const bigBlob = "x".repeat(1024 * 1024);
    const heavyToolLine = `{"type":"tool.execution_complete","timestamp":"2026-12-01T12:00:02.000Z","data":{"toolCallId":"tc-heavy","output":"${bigBlob}"}}\n`;

    for (let i = 0; i < sessionCount; i += 1) {
      const padded = String(i + 1).padStart(4, "0");
      const sdkId = `00000000-0000-4000-8000-00000000${padded}`;
      const sessionUri = `ahp-session:/${sdkId}`;
      const chatUri = `ahp-chat:/chat-${padded}`;
      const isOngoing = i < 4;
      const turnTs = new Date(nowMs - (i + 1) * 60_000).toISOString();
      const modelId = i % 2 === 0 ? "claude-sonnet-4.5" : "gpt-5.1";

      insertStmt.run(
        chatUri,
        sessionUri,
        JSON.stringify({ sdkSessionId: sdkId, modelId }),
      );

      const sessDir = path.join(copilotDir, sdkId);
      fs.mkdirSync(sessDir, { recursive: true });
      const transcriptPath = path.join(sessDir, "events.jsonl");
      const fd = fs.openSync(transcriptPath, "w");
      try {
        fs.writeSync(
          fd,
          `{"type":"session.start","timestamp":"${turnTs}","data":{"context":{"cwd":"/workspace/proj-${i % 5}"}}}\n`,
        );
        fs.writeSync(
          fd,
          `{"type":"user.message","timestamp":"${turnTs}","data":{"content":"synthetic prompt ${i}"}}\n`,
        );
        fs.writeSync(fd, heavyToolLine);
        fs.writeSync(fd, heavyToolLine);
        if (i % 10 === 0) {
          fs.writeSync(
            fd,
            `{"type":"session.fusion_completed","timestamp":"${turnTs}","data":{"finalSourceModel":"copilot-fusion","inputTokens":1500,"outputTokens":350,"cachedTokens":450,"totalNanoAiu":1500000000}}\n`,
          );
        } else {
          fs.writeSync(
            fd,
            `{"type":"session.usage_record","timestamp":"${turnTs}","data":{"usage":{"model":"${modelId}","inputTokens":1000,"outputTokens":250,"cacheReadTokens":400,"copilotUsage":{"totalNanoAiu":1000000000}}}}\n`,
          );
        }
        fs.writeSync(fd, heavyToolLine);
        fs.writeSync(fd, heavyToolLine);
        fs.writeSync(
          fd,
          `{"type":"assistant.turn_end","timestamp":"${turnTs}","data":{}}\n`,
        );
      } finally {
        fs.closeSync(fd);
      }

      sessionItems.push({
        resource: sessionUri,
        defaultChat: chatUri,
        title: `Synthetic Session ${padded}`,
        provider: "copilotcli",
        status: isOngoing
          ? SessionStatus.InProgress | SessionStatus.IsRead
          : SessionStatus.Idle | SessionStatus.IsRead,
        workingDirectories: [`file:///workspace/proj-${i % 5}`],
        chats: [
          {
            resource: chatUri,
            title: "(默认对话)",
            status: isOngoing
              ? SessionStatus.InProgress | SessionStatus.IsRead
              : SessionStatus.Idle | SessionStatus.IsRead,
            modifiedAt: turnTs,
          },
        ],
        createdAt: turnTs,
        modifiedAt: turnTs,
      });
    }
  } finally {
    db.close();
  }

  const srv = createMockAhpServer(authToken, (api) => {
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { items: sessionItems, nextCursor: null },
          }),
        );
      } else if (msg.method === "subscribe") {
        // Ensure cold dashboard does NOT need 60 per-session AHP subscribes when transcript telemetry exists
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { snapshot: { state: { chats: [], turns: [] } } },
          }),
        );
      }
    };
  });

  await new Promise<void>((resolve) => srv.listen(pipePath, resolve));

  let restoreHooks = setUsageDashboardTestHooks({
    now: () => nowMs,
    readConfiguredSources: () => [],
  });

  try {
    clearUsageDashboardCache();
    clearTranscriptTelemetryCache();

    // Sample event-loop responsiveness continuously while 3 concurrent cold dashboard calls + unrelated RPCs run
    let maxLoopLagMs = 0;
    let sampling = true;
    const sampleLoop = () => {
      if (!sampling) return;
      const t0 = performance.now();
      setImmediate(() => {
        const lag = performance.now() - t0;
        if (lag > maxLoopLagMs) maxLoopLagMs = lag;
        if (sampling) sampleLoop();
      });
    };
    sampleLoop();

    const tCold0 = performance.now();
    const unrelatedPromise = (async () => {
      await new Promise((r) => setTimeout(r, 15));
      const tRpc0 = performance.now();
      const [listRes, uiRes] = await Promise.all([
        handleListSessions({}),
        handleGetUiState({}),
      ]);
      return {
        rpcMs: performance.now() - tRpc0,
        count: listRes.sessions.length,
        hasUi: Boolean(uiRes),
      };
    })();

    const [snap1, snap2, snap3, unrelated] = await Promise.all([
      handleGetUsageDashboard({ period: "30d", forceRefresh: true }),
      handleGetUsageDashboard({ period: "30d", forceRefresh: true }),
      handleGetUsageDashboard({ period: "7d", forceRefresh: false }),
      unrelatedPromise,
    ]);
    const coldMs = performance.now() - tCold0;
    sampling = false;

    assert.ok(coldMs < 5000, `cold 240 MB / 60-session dashboard took ${coldMs.toFixed(1)} ms (expected < 5000 ms)`);
    assert.ok(
      unrelated.rpcMs < 1500,
      `concurrent unrelated RPCs took ${unrelated.rpcMs.toFixed(1)} ms while cold dashboard ran`,
    );
    assert.ok(
      maxLoopLagMs < 400,
      `event loop max setImmediate lag was ${maxLoopLagMs.toFixed(1)} ms (must yield between chunks)`,
    );
    assert.equal(unrelated.count, 60);
    assert.equal(unrelated.hasUi, true);
    assert.equal(snap1.localTelemetry!.completeness, "complete");
    assert.equal(snap1.localTelemetry!.scannedSessions, 60);
    assert.equal(snap1.localTelemetry!.deferredSessions, 0);
    // 60 sessions * 1.0 credit + 6 fusion sessions * 0.5 credit = 63.0 credits
    assert.equal(snap1.localTelemetry!.totalCredits, 63);
    // 60 * 1000 + 6 * 500 = 63,000 inputTokens
    assert.equal(snap1.localTelemetry!.totalInputTokens, 63_000);
    assert.equal(snap2.localTelemetry!.totalCredits, 63);
    assert.equal(snap3.localTelemetry!.totalCredits, 63);

    // Append a new usage_record to ongoing session #0001 and forceRefresh -> incremental tail cursor reads ONLY new bytes!
    const ongoingFile = path.join(copilotDir, "00000000-0000-4000-8000-000000000001", "events.jsonl");
    const nextTs = new Date(nowMs - 5_000).toISOString();
    fs.appendFileSync(
      ongoingFile,
      `{"type":"user.message","timestamp":"${nextTs}","data":{"content":"follow-up"}}\n` +
        `{"type":"session.usage_record","timestamp":"${nextTs}","data":{"usage":{"model":"claude-sonnet-4.5","inputTokens":2000,"outputTokens":500,"cacheReadTokens":100,"copilotUsage":{"totalNanoAiu":2000000000}}}}\n` +
        `{"type":"assistant.turn_end","timestamp":"${nextTs}","data":{}}\n`,
    );
    (sessionItems[0] as { modifiedAt: string }).modifiedAt = nextTs;

    const tWarm0 = performance.now();
    const warmSnap = await handleGetUsageDashboard({ period: "30d", forceRefresh: true });
    const warmMs = performance.now() - tWarm0;
    assert.ok(warmMs < 600, `incremental refresh with ongoing session took ${warmMs.toFixed(1)} ms (expected < 600 ms)`);
    assert.equal(warmSnap.localTelemetry!.totalCredits, 65);
    assert.equal(warmSnap.localTelemetry!.totalInputTokens, 65_000);

    // Progressive budget mode: coldScanBudgetMs returns truthful partial completeness, then completes on continuation!
    restoreHooks();
    restoreHooks = setUsageDashboardTestHooks({
      now: () => nowMs,
      readConfiguredSources: () => [],
      coldScanBudgetMs: 12,
      perTranscriptArtificialDelayMs: 4,
    });
    clearUsageDashboardCache();
    clearTranscriptTelemetryCache();

    const partialSnap = await handleGetUsageDashboard({ period: "30d", forceRefresh: true });
    assert.equal(partialSnap.localTelemetry!.completeness, "partial");
    assert.equal(partialSnap.localTelemetry!.targetSessions, 60);
    assert.ok((partialSnap.localTelemetry!.deferredSessions ?? 0) > 0);
    assert.ok(partialSnap.localTelemetry!.coveredRangeStartAt);
    assert.ok(partialSnap.localTelemetry!.coveredRangeEndAt);

    // Increase budget for follow-up pass -> finishes remaining deferred sessions using cached first batch!
    restoreHooks();
    restoreHooks = setUsageDashboardTestHooks({
      now: () => nowMs,
      readConfiguredSources: () => [],
      coldScanBudgetMs: 5_000,
    });
    const completedSnap = await handleGetUsageDashboard({ period: "30d", forceRefresh: true });
    assert.equal(completedSnap.localTelemetry!.completeness, "complete");
    assert.equal(completedSnap.localTelemetry!.scannedSessions, 60);
    assert.equal(completedSnap.localTelemetry!.deferredSessions, 0);
    assert.equal(completedSnap.localTelemetry!.totalCredits, 65);
  } finally {
    restoreHooks();
    clearUsageDashboardCache();
    clearTranscriptTelemetryCache();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevDb === undefined) delete process.env.VSC_BRIDGE_AGENT_HOST_DB;
    else process.env.VSC_BRIDGE_AGENT_HOST_DB = prevDb;
    if (prevCopilot === undefined) delete process.env.VSC_BRIDGE_COPILOT_STATE_DIR;
    else process.env.VSC_BRIDGE_COPILOT_STATE_DIR = prevCopilot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Round-2 Fix #2: bidirectional native VS Code and Paseo read/unread reconciliation with unchanged modifiedAt, offline fallback, and in-flight race fencing", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-read-reconcile-"));
  const stateDir = path.join(tmp, "state");
  const endpointsDir = path.join(tmp, "endpoints");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(endpointsDir, { recursive: true });

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = endpointsDir;
  clearInFlightReadMutationsForTests();

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-readrec-${crypto.randomUUID()}`
      : path.join(tmp, "readrec.sock");
  const authToken = "readrec-tok";
  fs.writeFileSync(
    path.join(endpointsDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "readrec-inst",
      protocolVersion: "1.2.0",
      connectionToken: authToken,
      endpoint: { type: "socket", path: pipePath },
    }),
  );

  const sA = "ahp-session:/00000000-0000-4000-8000-000000000081";
  const cA = "ahp-chat:/chat-81";
  const sB = "ahp-session:/00000000-0000-4000-8000-000000000082";
  const cB = "ahp-chat:/chat-82";
  const sPassive = "ahp-session:/00000000-0000-4000-8000-000000000083";
  const cPassive = "ahp-chat:/chat-83";
  const fixedModAt = "2026-12-01T18:00:00.000Z";

  let statusA = SessionStatus.Idle | SessionStatus.IsRead;
  let statusB = SessionStatus.Idle | SessionStatus.IsRead;
  // sPassive simulates an adoptable/passive host session that echoes dispatchAction without flipping its summary status bit
  const statusPassive = SessionStatus.Idle | SessionStatus.IsRead;
  const connectedApis = new Set<MockClientApi>();

  const buildItems = () => [
    {
      resource: sA,
      defaultChat: cA,
      title: "Session Alpha",
      provider: "copilotcli",
      status: statusA,
      workingDirectories: ["file:///workspace/alpha"],
      chats: [{ resource: cA, title: "(默认对话)", status: statusA, modifiedAt: fixedModAt }],
      createdAt: fixedModAt,
      modifiedAt: fixedModAt,
    },
    {
      resource: sB,
      defaultChat: cB,
      title: "Session Beta",
      provider: "copilotcli",
      status: statusB,
      workingDirectories: ["file:///workspace/beta"],
      chats: [{ resource: cB, title: "(默认对话)", status: statusB, modifiedAt: fixedModAt }],
      createdAt: fixedModAt,
      modifiedAt: fixedModAt,
    },
    {
      resource: sPassive,
      defaultChat: cPassive,
      title: "Session Passive",
      provider: "copilotcli",
      status: statusPassive,
      workingDirectories: ["file:///workspace/passive"],
      chats: [{ resource: cPassive, title: "(默认对话)", status: statusPassive, modifiedAt: fixedModAt }],
      createdAt: fixedModAt,
      modifiedAt: fixedModAt,
    },
  ];

  const srv = createMockAhpServer(authToken, (api) => {
    connectedApis.add(api);
    let clientId = "mock-client";
    api.onClose = () => connectedApis.delete(api);
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        clientId = String(msg.params?.clientId || "mock-client");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { items: buildItems(), nextCursor: null },
          }),
        );
      } else if (msg.method === "subscribe") {
        const resUri = String(msg.params?.resource || msg.params?.channel || "");
        if (resUri === sA || resUri === sB || resUri === sPassive) {
          const item = buildItems().find((x) => x.resource === resUri)!;
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                serverSeq: 1,
                snapshot: {
                  resource: resUri,
                  state: {
                    title: item.title,
                    status: item.status,
                    defaultChat: item.defaultChat,
                    chats: item.chats,
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                serverSeq: 1,
                snapshot: {
                  resource: resUri,
                  state: { status: statusA, modifiedAt: fixedModAt, turns: [] },
                },
              },
            }),
          );
        }
      } else if (msg.method === "unsubscribe") {
        if (typeof msg.id === "number") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        }
      } else if (msg.method === "dispatchAction") {
        const channel = String(msg.params?.channel || "");
        const clientSeq = msg.params?.clientSeq;
        const action = msg.params?.action as { type?: string; isRead?: boolean } | undefined;
        if (action?.type === ActionType.SessionIsReadChanged && typeof action.isRead === "boolean") {
          if (channel === sA) {
            statusA = action.isRead
              ? SessionStatus.Idle | SessionStatus.IsRead
              : SessionStatus.Idle;
          } else if (channel === sB) {
            statusB = action.isRead
              ? SessionStatus.Idle | SessionStatus.IsRead
              : SessionStatus.Idle;
          }
          // Note: sPassive intentionally leaves statusPassive unchanged to test hostAcked: false fallback!
        }
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel,
              serverSeq: 2,
              origin: { clientId, clientSeq },
              action,
            },
          }),
        );
      }
    };
  });

  await new Promise<void>((resolve) => srv.listen(pipePath, resolve));

  const watchListEvents: Array<Record<string, unknown>> = [];
  const watchChatEvents: Array<Record<string, unknown>> = [];
  const listAbort = new AbortController();
  const chatAbort = new AbortController();

  try {
    // 1. Mount both handleSessionsWatch and handleChatWatch on sA
    const listWatchPromise = handleSessionsWatch(
      {},
      {
        push: async (ev) => {
          watchListEvents.push(ev as unknown as Record<string, unknown>);
        },
        signal: listAbort.signal,
        paseo: {} as never,
      },
    );
    const chatWatchPromise = handleChatWatch(
      { sessionUri: sA, maxTurns: 20 },
      {
        push: async (ev) => {
          watchChatEvents.push(ev as unknown as Record<string, unknown>);
        },
        signal: chatAbort.signal,
        paseo: {} as never,
      },
    );
    await new Promise((r) => setTimeout(r, 90));

    // Mark BOTH sA and sB Unread from Paseo (host acknowledges both -> hostAcked: true)
    await handleSetSessionRead({ sessionUri: sA, isRead: false });
    await handleSetSessionRead({ sessionUri: sB, isRead: false });
    assert.equal(readUiState().readStateOverrides?.[sA]?.hostAcked, true);
    assert.equal(readUiState().readStateOverrides?.[sB]?.hostAcked, true);

    // 2. Direction 1 (Paseo Unread -> Native VS Code Read WITHOUT advancing modifiedAt):
    statusA = SessionStatus.Idle | SessionStatus.IsRead;
    for (const api of connectedApis) {
      api.sendText(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "action",
          params: {
            channel: sA,
            serverSeq: 10,
            origin: { clientId: "vscode-workbench", clientSeq: 1 },
            action: { type: ActionType.SessionIsReadChanged, isRead: true },
          },
        }),
      );
    }
    await new Promise((r) => setTimeout(r, 180));

    const latestDetailA = (watchChatEvents[watchChatEvents.length - 1] as { detail?: { isRead?: boolean } })?.detail;
    assert.equal(latestDetailA?.isRead, true, "handleChatWatch must immediately reconcile native VS Code Read");
    const latestList1 = (watchListEvents[watchListEvents.length - 1] as { sessions?: Array<{ resource: string; isRead?: boolean }> })?.sessions || [];
    assert.equal(
      latestList1.find((s) => s.resource === sA)?.isRead,
      true,
      "handleSessionsWatch must immediately reconcile sA to Read via emitReadStateChange",
    );
    assert.equal(
      latestList1.find((s) => s.resource === sB)?.isRead,
      false,
      "unrelated session sB must keep its Unread state untouched",
    );
    assert.equal(readUiState().readStateOverrides?.[sA]?.isRead, true, "sA override must sync to host Read");
    assert.equal(readUiState().readStateOverrides?.[sA]?.hostAcked, true);
    assert.equal(readUiState().readStateOverrides?.[sB]?.isRead, false, "sB override must remain intact");

    // 3. Direction 2 (Paseo Read -> Native VS Code Unread WITHOUT advancing modifiedAt, cold reopen RPC):
    await handleSetSessionRead({ sessionUri: sA, isRead: true });
    assert.equal(readUiState().readStateOverrides?.[sA]?.isRead, true);
    assert.equal(readUiState().readStateOverrides?.[sA]?.hostAcked, true);

    // Native VS Code flips sA to Unread while modifiedAt remains fixedModAt
    statusA = SessionStatus.Idle;
    const coldList = await handleListSessions({});
    assert.equal(
      coldList.sessions.find((s) => s.resource === sA)?.isRead,
      false,
      "cold handleListSessions must yield to native VS Code Unread despite unchanged modifiedAt",
    );
    const coldDetail = await handleGetSessionDetail({ sessionUri: sA, turns: 10 });
    assert.equal(coldDetail.detail.isRead, false, "cold handleGetSessionDetail must reflect native VS Code Unread");
    assert.equal(readUiState().readStateOverrides?.[sA]?.isRead, false);
    assert.equal(readUiState().readStateOverrides?.[sA]?.hostAcked, true);

    // 4. Passive / unsupported host fallback (hostAcked === false): override persists while modifiedAt is unchanged!
    await handleSetSessionRead({ sessionUri: sPassive, isRead: false });
    assert.equal(readUiState().readStateOverrides?.[sPassive]?.hostAcked, false);
    const listPassive = await handleListSessions({});
    assert.equal(
      listPassive.sessions.find((s) => s.resource === sPassive)?.isRead,
      false,
      "unacknowledged/passive override must persist when host status bit never reflected the write",
    );

    // 5. In-flight local mutation race fencing: stale host snapshot MUST NOT clobber in-flight intent!
    const releaseFence = beginInFlightReadMutation(sA, true);
    try {
      // statusA on host is still Idle (Unread = false), yet in-flight local mutation targets Read (true)
      const racedList = await handleListSessions({});
      assert.equal(
        racedList.sessions.find((s) => s.resource === sA)?.isRead,
        true,
        "in-flight local read mutation must win over stale host snapshot",
      );
    } finally {
      releaseFence();
    }

    // 6. Offline host fallback: local read/unread writes persist locally and survive offline reads
    listAbort.abort();
    chatAbort.abort();
    await Promise.allSettled([listWatchPromise, chatWatchPromise]);
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    fs.rmSync(path.join(endpointsDir, "ep.json"), { force: true });

    const offlineWrite = await handleSetSessionRead({ sessionUri: sA, isRead: false });
    assert.equal(offlineWrite.ok, true);
    assert.equal(offlineWrite.hostSynced, false);
    assert.equal(readUiState().readStateOverrides?.[sA]?.hostAcked, false);
    assert.equal(
      resolveEffectiveSessionReadState({
        hostStatusBits: SessionStatus.Idle | SessionStatus.IsRead,
        modifiedAt: fixedModAt,
        override: readUiState().readStateOverrides?.[sA] ?? null,
        authoritativeHost: false,
      }),
      false,
    );
  } finally {
    listAbort.abort();
    chatAbort.abort();
    closeAllActiveSubscriptions();
    clearInFlightReadMutationsForTests();
    try {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    } catch {
      // already closed
    }
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Round-2 Fix #3: final completion push matrix — finished vs alive child stages, live vs archived subchats, input/cancel suppression, VSC_DISABLE_STALL_PUSH watchdog independence, and once-only plugin routing", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-final-push-matrix-"));
  const stateDir = path.join(tmp, "state");
  const endpointsDir = path.join(tmp, "endpoints");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(endpointsDir, { recursive: true });

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevStall = process.env.VSC_DISABLE_STALL_PUSH;
  const prevComplete = process.env.VSC_DISABLE_COMPLETE_PUSH;
  const prevInput = process.env.VSC_DISABLE_INPUT_PUSH;
  const prevPhone = process.env.VSC_DISABLE_PHONE_PUSH;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = endpointsDir;
  delete process.env.VSC_DISABLE_STALL_PUSH;
  delete process.env.VSC_DISABLE_COMPLETE_PUSH;
  delete process.env.VSC_DISABLE_INPUT_PUSH;
  delete process.env.VSC_DISABLE_PHONE_PUSH;

  writeConfig({ notifyOnComplete: true, notifyOnStall: true });
  updateUiState({
    sessionAlias: {
      sessionUri: "ahp-session:/00000000-0000-4000-8000-000000000084",
      alias: "核心发布验收",
    },
  });
  clearHealthMonitorState();

  const capturedPushes: PhonePushRequest[] = [];
  const restorePush = setPhonePushTransport(async (req) => {
    capturedPushes.push(req);
    return { ok: true, status: "pushed", delivery: "delivered", message: `${req.title} — ${req.state}` };
  });

  const baseCompleteDetail = (overrides: Partial<Record<string, unknown>> = {}) =>
    ({
      resource: "ahp-session:/00000000-0000-4000-8000-000000000084",
      defaultChat: "ahp-chat:/root-c1",
      chatUri: "ahp-chat:/root-c1",
      title: "CONFIDENTIAL RAW USER TITLE MUST NEVER LEAK",
      provider: "copilotcli",
      status: SessionStatus.Idle | SessionStatus.IsRead,
      statusKey: "idle",
      statusLabel: "idle",
      isRead: true,
      isArchived: false,
      folder: "C:\\secret\\private-repo",
      folderName: "private-repo",
      workspaceless: false,
      model: "claude-sonnet-4.5",
      modifiedAt: "2026-12-02T01:10:00.000Z",
      sessionModifiedAt: "2026-12-02T01:10:00.000Z",
      createdAt: "2026-12-02T01:00:00.000Z",
      chats: [
        {
          resource: "ahp-chat:/root-c1",
          title: "(默认对话)",
          status: SessionStatus.Idle | SessionStatus.IsRead,
          statusKey: "idle",
          statusLabel: "idle",
          isRead: true,
          isArchived: false,
          modifiedAt: "2026-12-02T01:10:00.000Z",
          isDefault: true,
        },
      ],
      inputNeeded: [],
      turns: [
        {
          id: "turn-root-1",
          turnNumber: 1,
          startedAt: "2026-12-02T01:01:00.000Z",
          userText: "CONFIDENTIAL PROMPT",
          model: "claude-sonnet-4.5",
          usage: null,
          toolCalls: [],
          assistantParts: ["Final answer."],
          finalAssistantText: "Final answer.",
          inputRequests: [],
          errors: [],
          state: "complete",
        },
      ],
      totalTurns: 1,
      turnOffset: 0,
      source: "ahp",
      activity: null,
      health: null,
      ...overrides,
    }) as never;

  try {
    // 1. Alive child stage (`isChildStage: true, alive: true`) suppresses premature completion push
    const aliveChildRes = await notifyFinalTurnCompleteWithDiagnostic(
      baseCompleteDetail({
        health: {
          state: "healthy",
          label: "",
          detail: null,
          agyRun: {
            runId: "run-child-1",
            alive: true,
            isChildStage: true,
            status: "running",
            model: "delegated-verifier-pro",
            cwd: null,
            startedAt: "2026-12-02T01:02:00.000Z",
            updatedAt: "2026-12-02T01:09:00.000Z",
            elapsedSeconds: 420,
            lastLine: null,
          },
        },
      }),
    );
    assert.equal(aliveChildRes.pushed, false);
    assert.equal(aliveChildRes.diagnostic.decision, "suppressed_intermediate_stage");
    assert.equal(capturedPushes.length, 0);

    // 2. Completed child stage (`isChildStage: true, alive: false`) MUST NOT suppress root completion push!
    const finishedChildRes = await notifyFinalTurnCompleteWithDiagnostic(
      baseCompleteDetail({
        health: {
          state: "healthy",
          label: "",
          detail: null,
          agyRun: {
            runId: "run-child-1",
            alive: false,
            isChildStage: true,
            status: "ok",
            model: "delegated-verifier-pro",
            cwd: null,
            startedAt: "2026-12-02T01:02:00.000Z",
            updatedAt: "2026-12-02T01:09:30.000Z",
            elapsedSeconds: 450,
            lastLine: null,
          },
        },
      }),
    );
    assert.equal(finishedChildRes.pushed, true, "completed child stage (alive: false) must allow final push");
    assert.equal(finishedChildRes.diagnostic.decision, "pushed");
    assert.equal(capturedPushes.length, 1);
    assert.equal(capturedPushes[0].title, "核心发布验收 (#00000000)");
    assert.equal(capturedPushes[0].state, "已完成回复");
    assert.doesNotMatch(JSON.stringify(capturedPushes[0]), /CONFIDENTIAL|private-repo/);
    assert.equal(capturedPushes[0].pluginData?.kind, "plugin");
    assert.equal(capturedPushes[0].pluginData?.pluginId, "vscode-chat-bridge");
    assert.equal(
      (capturedPushes[0].pluginData?.open as { params?: { session?: string } })?.params?.session,
      "ahp-session:/00000000-0000-4000-8000-000000000084",
    );

    // Exact once-only deduplication for (sessionUri, turnId)
    const dupRes = await notifyFinalTurnCompleteWithDiagnostic(baseCompleteDetail());
    assert.equal(dupRes.pushed, false);
    assert.equal(dupRes.diagnostic.decision, "suppressed_deduped");
    assert.equal(capturedPushes.length, 1);

    // 3. Live non-archived running subchat suppresses premature push; archived running subchat does NOT!
    const runningSubchatRes = await notifyFinalTurnCompleteWithDiagnostic(
      baseCompleteDetail({
        turns: [{ ...(baseCompleteDetail() as { turns: unknown[] }).turns[0] as object, id: "turn-root-2" }],
        chats: [
          {
            resource: "ahp-chat:/root-c1",
            title: "(默认对话)",
            status: SessionStatus.Idle | SessionStatus.IsRead,
            statusKey: "idle",
            statusLabel: "idle",
            isRead: true,
            isArchived: false,
            modifiedAt: "2026-12-02T01:10:00.000Z",
            isDefault: true,
          },
          {
            resource: "ahp-chat:/subagent-live",
            title: "Subagent Worker",
            status: SessionStatus.InProgress,
            statusKey: "running",
            statusLabel: "running",
            isRead: true,
            isArchived: false,
            modifiedAt: "2026-12-02T01:10:00.000Z",
            isDefault: false,
            originKind: "tool",
          },
        ],
      }),
    );
    assert.equal(runningSubchatRes.pushed, false);
    assert.equal(runningSubchatRes.diagnostic.decision, "suppressed_intermediate_stage");

    // Live non-archived input-needed subchat suppresses as waiting_input
    const inputSubchatRes = await notifyFinalTurnCompleteWithDiagnostic(
      baseCompleteDetail({
        turns: [{ ...(baseCompleteDetail() as { turns: unknown[] }).turns[0] as object, id: "turn-root-2" }],
        chats: [
          {
            resource: "ahp-chat:/root-c1",
            title: "(默认对话)",
            status: SessionStatus.Idle | SessionStatus.IsRead,
            statusKey: "idle",
            statusLabel: "idle",
            isRead: true,
            isArchived: false,
            modifiedAt: "2026-12-02T01:10:00.000Z",
            isDefault: true,
          },
          {
            resource: "ahp-chat:/subagent-input",
            title: "Subagent Input",
            status: SessionStatus.InputNeeded,
            statusKey: "input",
            statusLabel: "needs input",
            isRead: false,
            isArchived: false,
            modifiedAt: "2026-12-02T01:10:00.000Z",
            isDefault: false,
          },
        ],
      }),
    );
    assert.equal(inputSubchatRes.pushed, false);
    assert.equal(inputSubchatRes.diagnostic.decision, "suppressed_waiting_input");

    // Archived subchat with stale InProgress bit is ignored -> turn-root-2 delivers cleanly!
    const archivedSubchatRes = await notifyFinalTurnCompleteWithDiagnostic(
      baseCompleteDetail({
        status: SessionStatus.InProgress,
        statusKey: "running",
        turns: [{ ...(baseCompleteDetail() as { turns: unknown[] }).turns[0] as object, id: "turn-root-2" }],
        chats: [
          {
            resource: "ahp-chat:/root-c1",
            title: "(默认对话)",
            status: SessionStatus.Idle | SessionStatus.IsRead,
            statusKey: "idle",
            statusLabel: "idle",
            isRead: true,
            isArchived: false,
            modifiedAt: "2026-12-02T01:10:00.000Z",
            isDefault: true,
          },
          {
            resource: "ahp-chat:/subagent-archived",
            title: "Archived Subagent",
            status: SessionStatus.InProgress | SessionStatus.IsArchived,
            statusKey: "running",
            statusLabel: "running",
            isRead: true,
            isArchived: true,
            modifiedAt: "2026-12-02T01:05:00.000Z",
            isDefault: false,
            originKind: "tool",
          },
        ],
      }),
    );
    assert.equal(archivedSubchatRes.pushed, true, "archived subchat must not suppress root completion push");
    assert.equal(capturedPushes.length, 2);

    // 4. Cancelled turn never triggers completion push
    const cancelledRes = await notifyFinalTurnCompleteWithDiagnostic(
      baseCompleteDetail({
        turns: [{ ...(baseCompleteDetail() as { turns: unknown[] }).turns[0] as object, id: "turn-cancelled-1", state: "cancelled" }],
      }),
    );
    assert.equal(cancelledRes.pushed, false);
    assert.equal(cancelledRes.diagnostic.decision, "suppressed_not_running");

    // 5. Environment flag matrix & watchdog independence:
    // Disabling stall push (`VSC_DISABLE_STALL_PUSH=1`) MUST STILL arm `armPhoneWatchdog`,
    // keep polling past `stallMs` without sending a stall push, keep polling while a subchat runs,
    // and deliver the final completion push once the root turn & subchat finish!
    process.env.VSC_DISABLE_STALL_PUSH = "1";
    const pipePath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\vsc-wd-indep-${crypto.randomUUID()}`
        : path.join(tmp, "wd-indep.sock");
    const authToken = "wd-indep-tok";
    fs.writeFileSync(
      path.join(endpointsDir, "ep.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "wd-indep-inst",
        protocolVersion: "1.2.0",
        connectionToken: authToken,
        endpoint: { type: "socket", path: pipePath },
      }),
    );

    const wdSessionUri = "ahp-session:/00000000-0000-4000-8000-000000000085";
    const wdChatUri = "ahp-chat:/wd-root-c1";
    const wdSubUri = "ahp-chat:/wd-sub-c2";
    let simNowMs = Date.parse("2026-12-02T02:00:00.000Z");
    let wdTurnState: "running" | "complete" = "running";
    let wdSubStatus = SessionStatus.InProgress;
    const wdStartIso = new Date(simNowMs).toISOString();

    const wdSrv = createMockAhpServer(authToken, (api) => {
      api.onText = (raw) => {
        const msg = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
        const rootStatus =
          wdTurnState === "running" || wdSubStatus === SessionStatus.InProgress
            ? SessionStatus.InProgress
            : SessionStatus.Idle | SessionStatus.IsRead;
        const chats = [
          {
            resource: wdChatUri,
            title: "(默认对话)",
            status: wdTurnState === "running" ? SessionStatus.InProgress : SessionStatus.Idle | SessionStatus.IsRead,
            modifiedAt: wdStartIso,
          },
          {
            resource: wdSubUri,
            title: "Subagent",
            status: wdSubStatus,
            modifiedAt: wdStartIso,
            origin: { kind: "tool" },
          },
        ];
        if (msg.method === "initialize") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] },
            }),
          );
        } else if (msg.method === "listSessions") {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                items: [
                  {
                    resource: wdSessionUri,
                    defaultChat: wdChatUri,
                    title: "Watchdog Independence Session",
                    provider: "copilotcli",
                    status: rootStatus,
                    workingDirectories: ["file:///workspace/wd"],
                    chats,
                    createdAt: wdStartIso,
                    modifiedAt: wdStartIso,
                  },
                ],
                nextCursor: null,
              },
            }),
          );
        } else if (msg.method === "subscribe") {
          const ch = String(msg.params?.resource || msg.params?.channel || "");
          if (ch === wdSessionUri) {
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  serverSeq: 1,
                  snapshot: {
                    resource: wdSessionUri,
                    state: {
                      title: "Watchdog Independence Session",
                      status: rootStatus,
                      defaultChat: wdChatUri,
                      chats,
                      inputNeeded: [],
                    },
                  },
                },
              }),
            );
          } else {
            const turnObj = {
              id: "turn-wd-1",
              state: wdTurnState,
              startedAt: wdStartIso,
              message: { text: "run long task" },
              responseParts: wdTurnState === "complete" ? [{ kind: "markdown", content: "Done." }] : [],
            };
            api.sendText(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  serverSeq: 1,
                  snapshot: {
                    resource: wdChatUri,
                    state: {
                      status: wdTurnState === "running" ? SessionStatus.InProgress : SessionStatus.Idle,
                      modifiedAt: wdStartIso,
                      turns: wdTurnState === "complete" ? [turnObj] : [],
                      ...(wdTurnState === "running" ? { activeTurn: turnObj } : {}),
                    },
                  },
                },
              }),
            );
          }
        } else if (msg.method === "unsubscribe") {
          if (typeof msg.id === "number") {
            api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
          }
        }
      };
    });

    await new Promise<void>((resolve) => wdSrv.listen(pipePath, resolve));
    try {
      capturedPushes.length = 0;
      const fakeTimers = new Map<number, { dueMs: number; fn: () => void }>();
      let nextTimerId = 1;
      const setTimer = ((fn: () => void, ms: number) => {
        const id = nextTimerId++;
        fakeTimers.set(id, { dueMs: simNowMs + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
      const clearTimer = ((handle: ReturnType<typeof setTimeout>) => {
        fakeTimers.delete(handle as unknown as number);
      }) as typeof clearTimeout;
      const runNextTimer = async (): Promise<boolean> => {
        let pick: { id: number; dueMs: number; fn: () => void } | null = null;
        for (const [id, entry] of fakeTimers.entries()) {
          if (!pick || entry.dueMs < pick.dueMs) pick = { id, ...entry };
        }
        if (!pick) return false;
        fakeTimers.delete(pick.id);
        simNowMs = pick.dueMs;
        pick.fn();
        await new Promise((r) => setTimeout(r, 50));
        return true;
      };

      armPhoneWatchdog(
        wdSessionUri,
        wdChatUri,
        { entriesDir: endpointsDir },
        {
          stallThresholdMs: 5 * 60_000,
          clientToolStallMs: 90_000,
          graceMs: 15_000,
          now: () => simNowMs,
          setTimer,
          clearTimer,
        },
      );
      assert.equal(
        hasActiveTurnWatchdog(wdSessionUri),
        true,
        "VSC_DISABLE_STALL_PUSH=1 must NOT disable completion/input watchdog",
      );

      // Tick #1 (+105s): still healthy running -> re-armed
      assert.equal(await runNextTimer(), true);
      assert.equal(capturedPushes.length, 0);
      assert.equal(hasActiveTurnWatchdog(wdSessionUri), true);

      // Tick #2 (+315s, past 5m stallMs): stall push is disabled, BUT notifyOnComplete=true keeps watchdog alive!
      assert.equal(await runNextTimer(), true);
      assert.equal(capturedPushes.length, 0, "stall push must remain suppressed when VSC_DISABLE_STALL_PUSH=1");
      assert.equal(
        hasActiveTurnWatchdog(wdSessionUri),
        true,
        "completion watchdog must stay armed past stallMs while turn is still running",
      );

      // Root turn completes while subchat is STILL running -> intermediate suppression, watchdog stays armed!
      wdTurnState = "complete";
      assert.equal(await runNextTimer(), true);
      assert.equal(capturedPushes.length, 0, "must not push while non-archived subchat is still running");
      assert.equal(hasActiveTurnWatchdog(wdSessionUri), true);

      // Subchat finishes -> next check delivers the final completion push once and stops watchdog!
      wdSubStatus = SessionStatus.Idle | SessionStatus.IsRead;
      assert.equal(await runNextTimer(), true);
      assert.equal(capturedPushes.length, 1);
      assert.equal(capturedPushes[0].state, "已完成回复");
      assert.equal(capturedPushes[0].pluginData?.data.reason, "done");
      assert.equal(hasActiveTurnWatchdog(wdSessionUri), false);

      // Global VSC_DISABLE_PHONE_PUSH=1 disables all channels & watchdog arming cleanly
      process.env.VSC_DISABLE_PHONE_PUSH = "1";
      armPhoneWatchdog(wdSessionUri, wdChatUri, { entriesDir: endpointsDir }, { now: () => simNowMs, setTimer, clearTimer });
      assert.equal(hasActiveTurnWatchdog(wdSessionUri), false);
      const disabledAllRes = await notifyFinalTurnCompleteWithDiagnostic(
        baseCompleteDetail({
          turns: [{ ...(baseCompleteDetail() as { turns: unknown[] }).turns[0] as object, id: "turn-disabled-all" }],
        }),
      );
      assert.equal(disabledAllRes.pushed, false);
      assert.equal(disabledAllRes.diagnostic.decision, "suppressed_disabled");
    } finally {
      await new Promise<void>((resolve) => wdSrv.close(() => resolve()));
    }
  } finally {
    restorePush();
    clearHealthMonitorState();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevStall === undefined) delete process.env.VSC_DISABLE_STALL_PUSH;
    else process.env.VSC_DISABLE_STALL_PUSH = prevStall;
    if (prevComplete === undefined) delete process.env.VSC_DISABLE_COMPLETE_PUSH;
    else process.env.VSC_DISABLE_COMPLETE_PUSH = prevComplete;
    if (prevInput === undefined) delete process.env.VSC_DISABLE_INPUT_PUSH;
    else process.env.VSC_DISABLE_INPUT_PUSH = prevInput;
    if (prevPhone === undefined) delete process.env.VSC_DISABLE_PHONE_PUSH;
    else process.env.VSC_DISABLE_PHONE_PUSH = prevPhone;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("Fix-Round-1 Finding #1: cold/cache-expired Paseo providers.listUsage() timeout surfaces progressive loading state without poisoning cache, deduplicates in-flight request, and resolves Copilot card on continuation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-usage-cold-paseo-"));
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  let simNowMs = Date.parse("2026-12-02T03:00:00.000Z");
  let listUsageCalls = 0;
  let httpCalls = 0;
  let releasePaseoUsage = null as ((val: unknown) => void) | null;

  const sampleCopilotSdkResponse = {
    requestId: "req-cold-1",
    fetchedAt: "2026-12-02T03:00:08.000Z",
    providers: [
      {
        providerId: "copilot",
        displayName: "GitHub Copilot",
        status: "available",
        planLabel: "Enterprise",
        windows: [
          {
            id: "premium_interactions",
            label: "Premium interactions",
            usedPct: 24.5,
            remainingPct: 75.5,
            durationSeconds: 2592000,
            resetsAt: "2027-01-01T00:00:00Z",
            tone: "ok",
          },
        ],
        balances: [],
        details: [],
        error: null,
      },
    ],
  };

  const mockPaseoApi = {
    providers: {
      listUsage: () => {
        listUsageCalls += 1;
        return new Promise((resolve) => {
          releasePaseoUsage = resolve;
        });
      },
    },
  };

  const restoreHooks = setUsageDashboardTestHooks({
    now: () => simNowMs,
    paseoUsageTimeoutMs: 35,
    paseoUsageContinuationTimeoutMs: 250,
    paseoUsageForceTimeoutMs: 300,
    paseoUsageHardCeilingMs: 1_500,
    readConfiguredSources: () => [
      {
        id: "ai-gateway-key",
        title: "AI Gateway Key",
        kind: "litellm_key_info",
        url: "https://gateway.example.test/key/info",
      },
    ],
    httpFetch: async () => {
      httpCalls += 1;
      return {
        status: 200,
        contentType: "application/json",
        location: null,
        bodyText: JSON.stringify({ info: { spend: 10, max_budget: 100, budget_duration: "30d" } }),
      };
    },
    collectLocalTelemetry: async (period, _ws, nowMs) => ({
      period,
      periodLabel: "近 30 天",
      hostConnected: true,
      fallbackMode: false,
      completeness: "complete",
      targetSessions: 60,
      scannedSessions: 60,
      deferredSessions: 0,
      matchedSessions: 60,
      activeSessions: 0,
      totalTurns: 120,
      totalCredits: 12,
      totalInputTokens: 10000,
      totalOutputTokens: 2000,
      totalCacheReadTokens: 0,
      byModel: [],
      byWorkspace: [],
      observedAt: new Date(nowMs).toISOString(),
      limitations: [],
    }),
  });

  try {
    clearUsageDashboardCache();

    // 1. Cold first request (`forceRefresh: false`) exceeds soft timeout (35ms):
    //    MUST NOT drop Paseo silently and MUST NOT poison cache with Copilot-less list!
    const coldSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(coldSnap.sourcesCompleteness, "partial");
    assert.ok(coldSnap.pendingSourcesMessage && coldSnap.pendingSourcesMessage.length > 0);
    assert.equal(listUsageCalls, 1);
    assert.equal(httpCalls, 1);
    const pendingCard = coldSnap.sources.find((s) => s.id === "paseo-host-pending");
    assert.ok(pendingCard, "cold soft-timeout must include explicit pending Paseo source card");
    assert.equal(pendingCard!.status, "loading");
    assert.ok(coldSnap.sources.some((s) => s.id === "ai-gateway-key"));

    // 2. Immediate continuation call (`forceRefresh: false`) while listUsage is STILL in flight:
    //    Reuses the single in-flight listUsage promise AND cached configured HTTP cards,
    //    and resolves immediately once listUsage finishes!
    setTimeout(() => {
      simNowMs += 90;
      releasePaseoUsage?.(sampleCopilotSdkResponse);
    }, 45);
    const contSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(listUsageCalls, 1, "continuation must deduplicate onto the single in-flight listUsage call");
    assert.equal(httpCalls, 1, "continuation must reuse fresh configuredSourcesCache without re-probing HTTP");
    assert.equal(contSnap.sourcesCompleteness, "complete");
    assert.equal(contSnap.pendingSourcesMessage, null);
    assert.equal(contSnap.sources.some((s) => s.id === "paseo-host-pending"), false);
    const copilotCard = contSnap.sources.find((s) => s.id === "paseo-copilot");
    assert.ok(copilotCard, "paseo-copilot must appear once in-flight listUsage resolves");
    assert.equal(copilotCard!.status, "available");

    // 3. Subsequent warm call within TTL serves full 2-card list from cache
    const warmSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(listUsageCalls, 1);
    assert.equal(warmSnap.sourcesCompleteness, "complete");
    assert.ok(warmSnap.sources.some((s) => s.id === "paseo-copilot"));

    // 4. After TTL expiry (>35s), slow refresh preserves lastKnownPaseoCards (`paseo-copilot` never vanishes)
    //    while reporting `sourcesCompleteness: "partial"` and degraded `"stale"` status (preserving original `observedAt`)!
    simNowMs += 40_000;
    const expiredRefreshSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(listUsageCalls, 2);
    assert.equal(expiredRefreshSnap.sourcesCompleteness, "partial");
    const refreshingCopilotCard = expiredRefreshSnap.sources.find((s) => s.id === "paseo-copilot");
    assert.ok(
      refreshingCopilotCard,
      "cache-expired slow refresh must retain lastKnownPaseoCards instead of dropping paseo-copilot",
    );
    assert.equal(
      refreshingCopilotCard!.status,
      "stale",
      "expired cached Paseo card must not claim available while refresh is still pending",
    );
    assert.equal(
      refreshingCopilotCard!.observedAt,
      copilotCard!.observedAt,
      "expired cached Paseo card must preserve its original observedAt timestamp",
    );
    releasePaseoUsage?.(sampleCopilotSdkResponse);
    await new Promise((r) => setTimeout(r, 20));

    // 5. Event-loop liveness regression: awaiting `handleGetUsageDashboard` against a handle-less
    //    unresolved `listUsage()` promise MUST keep the Node event loop alive until the bounded
    //    soft-timeout settles (catches `.unref()` regressions on both Node 22 and Node 26).
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileP = promisify(execFile);
    const compiledUsageModuleUrl = new URL("../server/usage-dashboard.js", import.meta.url).href;
    const timeoutLivenessProbe = path.join(tmp, "timeout-liveness-probe.mjs");
    fs.writeFileSync(
      timeoutLivenessProbe,
      `
import assert from "node:assert/strict";
const { clearUsageDashboardCache, handleGetUsageDashboard, setUsageDashboardTestHooks } = await import(${JSON.stringify(compiledUsageModuleUrl)});
clearUsageDashboardCache();
const restore = setUsageDashboardTestHooks({
  paseoUsageTimeoutMs: 35,
  paseoUsageHardCeilingMs: 1500,
  readConfiguredSources: () => [],
  collectLocalTelemetry: async (period, _ws, nowMs) => ({
    period,
    periodLabel: "近 30 天",
    hostConnected: true,
    fallbackMode: false,
    completeness: "complete",
    targetSessions: 0,
    scannedSessions: 0,
    deferredSessions: 0,
    matchedSessions: 0,
    activeSessions: 0,
    totalTurns: 0,
    totalCredits: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    byModel: [],
    byWorkspace: [],
    observedAt: new Date(nowMs).toISOString(),
    limitations: [],
  }),
});
try {
  const snap = await handleGetUsageDashboard(
    { period: "30d", forceRefresh: false },
    { paseo: { providers: { listUsage: () => new Promise(() => {}) } } },
  );
  assert.equal(snap.sourcesCompleteness, "partial");
  assert.equal(snap.sources.find((s) => s.id === "paseo-host-pending")?.status, "loading");
  console.log("TIMEOUT_LIVENESS_OK");
} finally {
  restore();
  clearUsageDashboardCache();
}
`,
      "utf8",
    );
    const { stdout: livenessStdout } = await execFileP(
      process.execPath,
      ["--import", "./tests/mock-env.mjs", timeoutLivenessProbe],
      {
        cwd: process.cwd(),
        env: { ...process.env, VSC_BRIDGE_STATE_DIR: stateDir },
        timeout: 15_000,
      },
    );
    assert.match(livenessStdout, /TIMEOUT_LIVENESS_OK/);
  } finally {
    restoreHooks();
    clearUsageDashboardCache();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Fix-Round-1 Finding #2 & #4: status===0 read parity, handleChatWatch offRead sync without socket echo, subchat InputNeeded->Idle completion drain, and dead parent agyRun with stale activeChildRunId", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix1-read-and-push-"));
  const stateDir = path.join(tmp, "state");
  const endpointsDir = path.join(tmp, "endpoints");
  const runsDir = path.join(tmp, "agy-runs");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(endpointsDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevRuns = process.env.VSC_DELEGATED_RUNS_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = endpointsDir;
  process.env.VSC_DELEGATED_RUNS_DIR = runsDir;

  writeConfig({ notifyOnComplete: true, notifyOnStall: true });
  clearHealthMonitorState();
  clearAgyRunsCache();

  const capturedPushes: PhonePushRequest[] = [];
  const restorePush = setPhonePushTransport(async (req) => {
    capturedPushes.push(req);
    return { ok: true, status: "pushed", delivery: "delivered", message: `${req.title} — ${req.state}` };
  });

  // Part A: `status === 0` parity across `serializeSessionSummary`, `mapSessionSummary`, and `mapSessionDetail`
  const zeroUri = "ahp-session:/00000000-0000-4000-8000-000000000091";
  const serializedZero = serializeSessionSummary(
    {
      resource: zeroUri,
      defaultChat: "ahp-chat:/zero-c1",
      title: "Zero Status Session",
      provider: "copilotcli",
      status: 0,
      chats: [],
      workingDirectories: [],
      createdAt: "2026-12-02T01:00:00.000Z",
      modifiedAt: "2026-12-02T01:05:00.000Z",
    },
    0,
    readUiState(),
    { authoritativeHost: true },
  );
  const mappedZeroSummary = mapSessionSummary(serializedZero, []);
  const mappedZeroDetail = mapSessionDetail({
    resource: zeroUri,
    defaultChat: "ahp-chat:/zero-c1",
    chatUri: "ahp-chat:/zero-c1",
    title: "Zero Status Session",
    provider: "copilotcli",
    status: 0,
    statusLabel: "unknown(0)",
    folder: "(workspaceless)",
    workspaceless: true,
    model: "claude-sonnet-4.5",
    createdAt: "2026-12-02T01:00:00.000Z",
    modifiedAt: "2026-12-02T01:05:00.000Z",
    sessionModifiedAt: "2026-12-02T01:05:00.000Z",
    chats: [],
    activeClients: [],
    inputNeeded: [],
    turns: [],
    totalTurns: 0,
    turnOffset: 0,
    source: "events.jsonl",
  });
  assert.equal(serializedZero.isRead, true);
  assert.equal(mappedZeroSummary.isRead, true, "buildBaseSessionSummary must treat status===0 as Read matching serializeSessionSummary");
  assert.equal(mappedZeroDetail.isRead, true, "mapSessionDetail must treat status===0 as Read matching serializeSessionSummary");

  // Part B: Dead non-terminal parent `agyRun` (`alive: false, status: "dead"`) with stale `active_child_run_id`
  const deadParentId = "synth-parent-20261202-0200";
  const deadParentDir = path.join(runsDir, deadParentId);
  fs.mkdirSync(deadParentDir, { recursive: true });
  const oldIso = new Date(Date.now() - 20 * 60_000).toISOString();
  fs.writeFileSync(
    path.join(deadParentDir, "run_meta.json"),
    JSON.stringify({
      run_id: deadParentId,
      pid: 99999991,
      started_at: oldIso,
      updated_at: oldIso,
      active_stage: "verify",
      active_child_run_id: `${deadParentId}-verify`,
      session_uri: "ahp-session:/00000000-0000-4000-8000-000000000092",
    }),
    "utf8",
  );
  clearAgyRunsCache();
  const scannedRuns = scanRecentAgyRuns(Date.now());
  const deadParent = scannedRuns.find((r) => r.runId === deadParentId);
  assert.ok(deadParent, "dead parent run should be scanned");
  assert.equal(deadParent!.alive, false);
  assert.equal(deadParent!.activeChildRunId, undefined, "dead parent with children.length===0 must not retain stale activeChildRunId");
  assert.equal(deadParent!.activeStage, undefined, "dead parent with children.length===0 must not retain stale activeStage");

  // Direct defense-in-depth: even if a synthetic dead AgyRunSummary carries `activeChildRunId`, it MUST NOT suppress final completion push!
  const deadActiveChildPush = await notifyFinalTurnCompleteWithDiagnostic({
    ...mappedZeroDetail,
    resource: "ahp-session:/00000000-0000-4000-8000-000000000092",
    status: SessionStatus.Idle | SessionStatus.IsRead,
    statusKey: "idle",
    statusLabel: "idle",
    source: "ahp",
    turns: [
      {
        id: "turn-dead-child-1",
        turnNumber: 1,
        startedAt: "2026-12-02T02:10:00.000Z",
        userText: "Check status",
        model: "claude-sonnet-4.5",
        usage: null,
        toolCalls: [],
        assistantParts: ["Done."],
        finalAssistantText: "Done.",
        inputRequests: [],
        errors: [],
        state: "complete",
      },
    ],
    totalTurns: 1,
    health: {
      state: "healthy",
      label: "",
      detail: null,
      agyRun: {
        runId: deadParentId,
        alive: false,
        status: "dead",
        activeChildRunId: `${deadParentId}-verify`,
        model: "claude-sonnet-4.5",
        cwd: null,
        startedAt: oldIso,
        updatedAt: oldIso,
        elapsedSeconds: 1200,
        lastLine: null,
        toolSteps: 0,
        changesSummary: null,
      },
    },
  });
  assert.equal(deadActiveChildPush.pushed, true, "dead parent agyRun with stale activeChildRunId must NOT suppress root completion push");
  assert.equal(capturedPushes.length, 1);

  // Part C: Live `handleChatWatch` — (1) `offRead` sync when hostAcked:true WITHOUT watch socket echo, and
  //         (2) subchat `InputNeeded` -> `Idle` drain delivers final completion push without starting a new root turn!
  const watchSessionUri = "ahp-session:/00000000-0000-4000-8000-000000000093";
  const watchRootChat = "ahp-chat:/watch-root";
  const watchSubChat = "ahp-chat:/watch-sub";
  const pipeName = `vsc-fix1-watch-${process.pid}-${Date.now()}`;
  const pipePath =
    process.platform === "win32" ? `\\\\.\\pipe\\${pipeName}` : path.join(tmp, "fix1-watch.sock");
  const authToken = "fix1-watch-tok";
  fs.writeFileSync(
    path.join(endpointsDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "fix1-watch-inst",
      protocolVersion: "1.2.0",
      connectionToken: authToken,
      endpoint: { type: "socket", path: pipePath },
    }),
    "utf8",
  );

  let hostSessionStatus = SessionStatus.Idle; // starts Unread!
  let subChatStatus = SessionStatus.Idle;
  let rootTurns: Array<Record<string, unknown>> = [];
  let rootActiveTurn: Record<string, unknown> | undefined = undefined;
  let watchSocketApi = null as MockClientApi | null;
  const openApis = new Set<MockClientApi>();

  const srv = createMockAhpServer(authToken, (api) => {
    openApis.add(api);
    api.onClose = () => openApis.delete(api);
    let clientId = "mock-client";
    let isWatchClient = false;
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        clientId = String(msg.params?.clientId || "mock-client");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: watchSessionUri,
                  provider: "copilotcli",
                  title: "Watch Reconcile Session",
                  status: hostSessionStatus,
                  createdAt: "2026-12-02T02:00:00.000Z",
                  modifiedAt: "2026-12-02T02:05:00.000Z",
                  workingDirectories: [],
                  defaultChat: watchRootChat,
                  chats: [
                    { resource: watchRootChat, title: "(默认对话)", status: hostSessionStatus, modifiedAt: "2026-12-02T02:05:00.000Z" },
                    { resource: watchSubChat, title: "Subagent", status: subChatStatus, modifiedAt: "2026-12-02T02:05:00.000Z" },
                  ],
                },
              ],
              nextCursor: null,
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const resUri = String(msg.params?.resource || msg.params?.channel || "");
        const turnsReq = (
          (msg.params?.view ?? (msg.params?.options as { view?: unknown } | undefined)?.view) as
            | { turns?: number }
            | undefined
        )?.turns;
        if (resUri === watchRootChat && typeof turnsReq === "number" && turnsReq > 0) {
          isWatchClient = true;
          watchSocketApi = api;
        }
        if (resUri === watchSessionUri) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                serverSeq: 1,
                snapshot: {
                  resource: resUri,
                  state: {
                    title: "Watch Reconcile Session",
                    status: hostSessionStatus,
                    defaultChat: watchRootChat,
                    chats: [
                      { resource: watchRootChat, title: "(默认对话)", status: hostSessionStatus, modifiedAt: "2026-12-02T02:05:00.000Z" },
                      { resource: watchSubChat, title: "Subagent", status: subChatStatus, modifiedAt: "2026-12-02T02:05:00.000Z" },
                    ],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                serverSeq: 1,
                snapshot: {
                  resource: resUri,
                  state: {
                    status: hostSessionStatus,
                    modifiedAt: "2026-12-02T02:05:00.000Z",
                    turns: rootTurns,
                    ...(rootActiveTurn ? { activeTurn: rootActiveTurn } : {}),
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === "unsubscribe") {
        if (typeof msg.id === "number") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        }
      } else if (msg.method === "dispatchAction") {
        const channel = String(msg.params?.channel || "");
        const clientSeq = msg.params?.clientSeq;
        const action = msg.params?.action as { type?: string; isRead?: boolean } | undefined;
        if (action?.type === ActionType.SessionIsReadChanged && typeof action.isRead === "boolean") {
          hostSessionStatus = action.isRead
            ? (hostSessionStatus | SessionStatus.IsRead)
            : (hostSessionStatus & ~SessionStatus.IsRead);
        }
        // Intentionally reply ONLY to the dispatching socket (`!isWatchClient`), NOT `watchSocketApi`,
        // to reproduce `offRead` firing before `SessionIsReadChanged` reaches the watch socket!
        if (!isWatchClient) {
          api.sendText(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "action",
              params: { channel, serverSeq: 2, origin: { clientId, clientSeq }, action },
            }),
          );
        }
      }
    };
  });

  await new Promise<void>((resolve) => srv.listen(pipePath, resolve));
  const watchEvents: ChatWatchEvent[] = [];
  const abortCtl = new AbortController();
  let watchPromise: Promise<void> | null = null;

  try {
    capturedPushes.length = 0;
    watchPromise = handleChatWatch(
      { sessionUri: watchSessionUri, maxTurns: 20 },
      {
        push: async (ev) => {
          watchEvents.push(ev);
        },
        signal: abortCtl.signal,
        paseo: {} as never,
      },
    );
    const latestDetail = () => {
      for (let i = watchEvents.length - 1; i >= 0; i -= 1) {
        const ev = watchEvents[i];
        if (ev.type === "snapshot") return ev.detail;
      }
      return null;
    };
    const waitUntil = async (pred: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    await waitUntil(() => latestDetail() !== null && watchSocketApi !== null, 2000);

    assert.equal(latestDetail()?.isRead, false, "initial watch snapshot starts Unread");

    // 1. Mark Read via `handleSetSessionRead` (`hostAcked: true`), WITHOUT watch socket receiving SessionIsReadChanged!
    const setRes = await handleSetSessionRead({ sessionUri: watchSessionUri, isRead: true });
    assert.equal(setRes.ok, true);
    assert.equal(setRes.hostSynced, true);
    assert.equal(readUiState().readStateOverrides?.[watchSessionUri]?.hostAcked, true);
    await waitUntil(() => latestDetail()?.isRead === true, 1500);
    assert.equal(
      latestDetail()?.isRead,
      true,
      "handleChatWatch offRead must update detail.isRead immediately even before SessionIsReadChanged arrives on watch socket",
    );

    // 2. Root turn starts, subchat enters InputNeeded, root turn finishes while subchat is STILL in InputNeeded!
    subChatStatus = SessionStatus.InputNeeded;
    hostSessionStatus = SessionStatus.InputNeeded | SessionStatus.IsRead;
    rootActiveTurn = {
      id: "turn-subdrain-1",
      startedAt: "2026-12-02T02:06:00.000Z",
      message: { text: "Run task", model: { id: "claude-sonnet-4.5" } },
      responseParts: [{ kind: "markdown", content: "Root done, waiting on subchat." }],
    };
    watchSocketApi!.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: watchRootChat,
          serverSeq: 10,
          action: {
            type: ActionType.ChatTurnStarted,
            turnId: "turn-subdrain-1",
            startedAt: "2026-12-02T02:06:00.000Z",
            message: { text: "Run task", model: { id: "claude-sonnet-4.5" } },
          },
        },
      }),
    );
    watchSocketApi!.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: watchSessionUri,
          serverSeq: 11,
          action: {
            type: ActionType.SessionChatUpdated,
            summary: {
              resource: watchSubChat,
              title: "Subagent",
              status: SessionStatus.InputNeeded,
              modifiedAt: "2026-12-02T02:06:05.000Z",
            },
          },
        },
      }),
    );
    await waitUntil(
      () =>
        latestDetail()?.turns?.some((t) => t.id === "turn-subdrain-1") === true &&
        latestDetail()?.chats?.some((c) => c.resource === watchSubChat && c.statusKey === "input") === true,
      1500,
    );

    // Root turn completes while subchat is in InputNeeded -> suppressed_waiting_input (0 completion pushes)
    rootTurns = [
      {
        id: "turn-subdrain-1",
        startedAt: "2026-12-02T02:06:00.000Z",
        state: "complete",
        message: { text: "Run task", model: { id: "claude-sonnet-4.5" } },
        responseParts: [{ kind: "markdown", content: "Root done, waiting on subchat." }],
      },
    ];
    rootActiveTurn = undefined;
    watchSocketApi!.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: watchRootChat,
          serverSeq: 12,
          action: { type: ActionType.ChatTurnComplete, turnId: "turn-subdrain-1" },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(capturedPushes.length, 0, "completion push must stay suppressed while live subchat is in InputNeeded");
    assert.equal(latestDetail()?.isRead, true, "isRead must remain true across turn transitions");

    // 3. Subchat finishes directly to Idle (`SessionChatUpdated`) WITHOUT starting a new root turn!
    subChatStatus = SessionStatus.Idle | SessionStatus.IsRead;
    hostSessionStatus = SessionStatus.Idle | SessionStatus.IsRead;
    watchSocketApi!.sendText(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "action",
        params: {
          channel: watchSessionUri,
          serverSeq: 13,
          action: {
            type: ActionType.SessionChatUpdated,
            summary: {
              resource: watchSubChat,
              title: "Subagent",
              status: SessionStatus.Idle | SessionStatus.IsRead,
              modifiedAt: "2026-12-02T02:07:00.000Z",
            },
          },
        },
      }),
    );
    await waitUntil(() => capturedPushes.length >= 1 && latestDetail()?.statusKey === "idle", 2000);
    assert.equal(
      capturedPushes.length,
      1,
      "final completion push must fire once when InputNeeded subchat drains to Idle without a new root turn",
    );
    assert.equal(capturedPushes[0].state, "已完成回复");
    assert.equal(latestDetail()?.statusKey, "idle");
  } finally {
    abortCtl.abort();
    closeAllActiveSubscriptions();
    if (watchPromise) {
      await Promise.allSettled([watchPromise]);
    }
    for (const api of [...openApis]) {
      try {
        api.close();
      } catch {
        // ignore
      }
    }
    clearInFlightReadMutationsForTests();
    restorePush();
    clearHealthMonitorState();
    clearAgyRunsCache();
    try {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    } catch {
      // ignore
    }
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevRuns === undefined) delete process.env.VSC_DELEGATED_RUNS_DIR;
    else process.env.VSC_DELEGATED_RUNS_DIR = prevRuns;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Fix-Round-2 Finding #1: Concurrent scanSdkTranscriptTelemetryIncremental 3+ caller race, mid-scan append, Turn 4 follow-up append, error/abort cleanup & retry, rotation/truncation, and multi-transcript parallel totals", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix2-telemetry-race-"));
  const stateDir = path.join(tmp, "session-state");
  fs.mkdirSync(stateDir, { recursive: true });
  clearTranscriptTelemetryCache();

  const buildSyntheticTurnChunk = (params: {
    turnId: string;
    startedIso: string;
    model: string;
    credits: number;
    inTok: number;
    outTok: number;
    cacheTok?: number;
    fillerBytes: number;
  }): string => {
    const lines: string[] = [];
    lines.push(
      JSON.stringify({
        type: "user.message",
        id: `usr-${params.turnId}`,
        timestamp: params.startedIso,
        data: { turnId: params.turnId, model: params.model, content: "synthetic prompt" },
      }),
    );
    // Multi-256KiB bulky tool output lines to force multi-chunk async reads & setImmediate yields
    const perLinePad = "x".repeat(120_000);
    let remaining = params.fillerBytes;
    let idx = 0;
    while (remaining > 0) {
      idx += 1;
      const chunkStr = perLinePad.slice(0, Math.min(perLinePad.length, remaining));
      remaining -= chunkStr.length;
      lines.push(
        JSON.stringify({
          type: "tool.execution_complete",
          id: `tool-${params.turnId}-${idx}`,
          data: { success: true, result: chunkStr },
        }),
      );
    }
    lines.push(
      JSON.stringify({
        type: "session.usage_record",
        id: `usage-${params.turnId}`,
        timestamp: params.startedIso,
        data: {
          usage: {
            model: params.model,
            credits: params.credits,
            inputTokens: params.inTok,
            outputTokens: params.outTok,
            ...(params.cacheTok !== undefined ? { cacheReadTokens: params.cacheTok } : {}),
          },
        },
      }),
    );
    return `${lines.join("\n")}\n`;
  };

  const sumSnapMetrics = (snap: Awaited<ReturnType<typeof scanSdkTranscriptTelemetryIncremental>>) => {
    assert.ok(snap, "telemetry snapshot must not be null");
    return {
      turns: snap!.turns.length,
      credits: Math.round(snap!.turns.reduce((acc, t) => acc + (t.credits ?? 0), 0) * 1000) / 1000,
      inTok: snap!.turns.reduce((acc, t) => acc + (t.inputTokens ?? 0), 0),
      outTok: snap!.turns.reduce((acc, t) => acc + (t.outputTokens ?? 0), 0),
      cacheTok: snap!.turns.reduce((acc, t) => acc + (t.cacheReadTokens ?? 0), 0),
      processedBytes: snap!.processedBytes,
    };
  };

  try {
    // ── 1. Exact reproduction of the verifier's 3+ caller concurrent growing-file race ──
    const sdkRaceId = "00000000-0000-4000-8000-0000000000a1";
    const raceDir = path.join(stateDir, sdkRaceId);
    fs.mkdirSync(raceDir, { recursive: true });
    const racePath = path.join(raceDir, "events.jsonl");

    const initHeader = `${JSON.stringify({
      type: "session.start",
      timestamp: "2026-12-02T01:00:00.000Z",
      data: { selectedModel: "claude-sonnet-4.5" },
    })}\n`;
    const turn1 = buildSyntheticTurnChunk({
      turnId: "t1",
      startedIso: "2026-12-02T01:01:00.000Z",
      model: "claude-sonnet-4.5",
      credits: 2,
      inTok: 2000,
      outTok: 400,
      fillerBytes: 900_000,
    });
    const turn2 = buildSyntheticTurnChunk({
      turnId: "t2",
      startedIso: "2026-12-02T01:02:00.000Z",
      model: "claude-sonnet-4.5",
      credits: 2,
      inTok: 2000,
      outTok: 400,
      fillerBytes: 900_000,
    });
    fs.writeFileSync(racePath, initHeader + turn1 + turn2, "utf8");

    const turn3 = buildSyntheticTurnChunk({
      turnId: "t3",
      startedIso: "2026-12-02T01:03:00.000Z",
      model: "gpt-4.1",
      credits: 3,
      inTok: 3000,
      outTok: 600,
      cacheTok: 150,
      fillerBytes: 850_000,
    });

    let triggeredMidScanWave = false;
    let wavePromises: Array<ReturnType<typeof scanSdkTranscriptTelemetryIncremental>> = [];

    const p1 = scanSdkTranscriptTelemetryIncremental(sdkRaceId, {
      stateDir,
      yieldIntervalMs: 1,
      onChunkRead: async () => {
        if (!triggeredMidScanWave) {
          triggeredMidScanWave = true;
          // Append Turn 3 while p1 is mid-scan, then fire 3 concurrent callers (p2, p3, p4)
          // that all queue behind p1 — previously p2 & p3 woke together and mutated cursor state concurrently!
          fs.appendFileSync(racePath, turn3, "utf8");
          wavePromises = [
            scanSdkTranscriptTelemetryIncremental(sdkRaceId, { stateDir, yieldIntervalMs: 1 }),
            scanSdkTranscriptTelemetryIncremental(sdkRaceId, { stateDir, yieldIntervalMs: 1 }),
            scanSdkTranscriptTelemetryIncremental(sdkRaceId, { stateDir, yieldIntervalMs: 1 }),
          ];
        }
      },
    });

    const r1 = await p1;
    assert.equal(wavePromises.length, 3, "mid-scan wave of 3 callers must have launched");
    const [r2, r3, r4] = await Promise.all(wavePromises);
    const finalSizeAfterT3 = fs.statSync(racePath).size;

    const m1 = sumSnapMetrics(r1);
    assert.equal(m1.turns, 2);
    assert.equal(m1.credits, 4);
    assert.equal(m1.inTok, 4000);
    assert.ok(m1.processedBytes <= finalSizeAfterT3, "p1 processedBytes must never exceed EOF");

    for (const [idx, r] of [r2, r3, r4].entries()) {
      const m = sumSnapMetrics(r);
      assert.deepEqual(
        m,
        {
          turns: 3,
          credits: 7,
          inTok: 7000,
          outTok: 1400,
          cacheTok: 150,
          processedBytes: finalSizeAfterT3,
        },
        `concurrent caller #${idx + 2} must return exact 3-turn totals with processedBytes === EOF (no double count or cursor overshoot)`,
      );
    }
    assert.equal(getInFlightTranscriptScanCount(), 0, "all in-flight scan locks must clean up");

    // ── 2. Append Turn 4 afterwards and verify zero skipped/lost bytes ──
    const turn4 = buildSyntheticTurnChunk({
      turnId: "t4",
      startedIso: "2026-12-02T01:04:00.000Z",
      model: "gemini-2.5-pro",
      credits: 5,
      inTok: 5000,
      outTok: 1000,
      cacheTok: 250,
      fillerBytes: 300_000,
    });
    fs.appendFileSync(racePath, turn4, "utf8");
    const sizeAfterT4 = fs.statSync(racePath).size;
    const rAfterT4 = await scanSdkTranscriptTelemetryIncremental(sdkRaceId, {
      stateDir,
      yieldIntervalMs: 1,
    });
    assert.deepEqual(sumSnapMetrics(rAfterT4), {
      turns: 4,
      credits: 12,
      inTok: 12000,
      outTok: 2400,
      cacheTok: 400,
      processedBytes: sizeAfterT4,
    });

    // ── 3. Mid-scan error & AbortSignal cancellation: copy-on-write leaves cursor clean for retry ──
    const turn5 = buildSyntheticTurnChunk({
      turnId: "t5",
      startedIso: "2026-12-02T01:05:00.000Z",
      model: "claude-sonnet-4.5",
      credits: 4,
      inTok: 4000,
      outTok: 800,
      fillerBytes: 700_000,
    });
    fs.appendFileSync(racePath, turn5, "utf8");
    const sizeAfterT5 = fs.statSync(racePath).size;

    let chunkReadsBeforeFail = 0;
    await assert.rejects(
      () =>
        scanSdkTranscriptTelemetryIncremental(sdkRaceId, {
          stateDir,
          yieldIntervalMs: 1,
          onChunkRead: () => {
            chunkReadsBeforeFail += 1;
            if (chunkReadsBeforeFail === 2) {
              throw new Error("Simulated transient I/O failure mid-scan");
            }
          },
        }),
      /Simulated transient I\/O failure mid-scan/,
    );
    assert.equal(getInFlightTranscriptScanCount(), 0, "failed scan must release lock in finally");

    // Abort a queued waiter while another scan is active, and verify a 3rd waiter behind it still succeeds!
    const abortMid = new AbortController();
    let releaseHolder: (() => void) | null = null;
    const holderStarted = new Promise<void>((resolve) => {
      void resolve;
    });
    void holderStarted;
    let notifyChunk1: (() => void) | null = null;
    const chunk1Reached = new Promise<void>((resolve) => {
      notifyChunk1 = resolve;
    });
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });

    const pHolder = scanSdkTranscriptTelemetryIncremental(sdkRaceId, {
      stateDir,
      yieldIntervalMs: 1,
      onChunkRead: async () => {
        if (notifyChunk1) {
          const fn = notifyChunk1;
          notifyChunk1 = null;
          fn();
          await holderGate;
        }
      },
    });
    await chunk1Reached;

    const pAbortedWaiter = scanSdkTranscriptTelemetryIncremental(sdkRaceId, {
      stateDir,
      signal: abortMid.signal,
    });
    const pTrailingWaiter = scanSdkTranscriptTelemetryIncremental(sdkRaceId, {
      stateDir,
    });

    abortMid.abort();
    await assert.rejects(() => pAbortedWaiter, /aborted|AbortError/i);
    // Trailing waiter must STILL wait for pHolder (lock chain not split!)
    releaseHolder!();

    const [rHolder, rTrailing] = await Promise.all([pHolder, pTrailingWaiter]);
    for (const r of [rHolder, rTrailing]) {
      assert.deepEqual(sumSnapMetrics(r), {
        turns: 5,
        credits: 16,
        inTok: 16000,
        outTok: 3200,
        cacheTok: 400,
        processedBytes: sizeAfterT5,
      });
    }
    assert.equal(getInFlightTranscriptScanCount(), 0, "locks must clean up after abort + retry");

    // ── 4. Small (<256B) initial header growing past 256B + truncation & file rotation ──
    const sdkRotId = "00000000-0000-4000-8000-0000000000a2";
    const rotDir = path.join(stateDir, sdkRotId);
    fs.mkdirSync(rotDir, { recursive: true });
    const rotPath = path.join(rotDir, "events.jsonl");

    // Start with <256B single line
    const shortStart = `${JSON.stringify({
      type: "session.start",
      data: { selectedModel: "gpt-4.1" },
    })}\n`;
    assert.ok(Buffer.byteLength(shortStart) < 256);
    fs.writeFileSync(rotPath, shortStart, "utf8");
    const sShort1 = await scanSdkTranscriptTelemetryIncremental(sdkRotId, { stateDir });
    assert.equal(sShort1?.turns.length, 0);
    assert.equal(sShort1?.processedBytes, Buffer.byteLength(shortStart));

    // Grow past 256B across two incremental appends -> cursor must stay valid without false header mismatch
    fs.appendFileSync(
      rotPath,
      buildSyntheticTurnChunk({
        turnId: "rot-1",
        startedIso: "2026-12-02T01:10:00.000Z",
        model: "gpt-4.1",
        credits: 1.5,
        inTok: 1500,
        outTok: 300,
        fillerBytes: 1000,
      }),
      "utf8",
    );
    const sShort2 = await scanSdkTranscriptTelemetryIncremental(sdkRotId, { stateDir });
    assert.equal(sumSnapMetrics(sShort2).credits, 1.5);

    fs.appendFileSync(
      rotPath,
      buildSyntheticTurnChunk({
        turnId: "rot-2",
        startedIso: "2026-12-02T01:11:00.000Z",
        model: "gpt-4.1",
        credits: 2.5,
        inTok: 2500,
        outTok: 500,
        fillerBytes: 1000,
      }),
      "utf8",
    );
    const sShort3 = await scanSdkTranscriptTelemetryIncremental(sdkRotId, { stateDir });
    assert.equal(sumSnapMetrics(sShort3).credits, 4);
    assert.equal(sumSnapMetrics(sShort3).turns, 2);

    // Rotate/replace with a brand-new larger transcript of different header -> must reset from 0!
    const rotatedContent =
      `${JSON.stringify({
        type: "session.start",
        timestamp: "2026-12-02T02:00:00.000Z",
        data: { selectedModel: "gemini-2.5-pro" },
      })}\n` +
      buildSyntheticTurnChunk({
        turnId: "rotated-only-1",
        startedIso: "2026-12-02T02:01:00.000Z",
        model: "gemini-2.5-pro",
        credits: 9,
        inTok: 9000,
        outTok: 1800,
        fillerBytes: 8000,
      });
    assert.ok(Buffer.byteLength(rotatedContent) > sShort3!.processedBytes);
    fs.writeFileSync(rotPath, rotatedContent, "utf8");
    const sRotated = await scanSdkTranscriptTelemetryIncremental(sdkRotId, { stateDir });
    assert.deepEqual(sumSnapMetrics(sRotated), {
      turns: 1,
      credits: 9,
      inTok: 9000,
      outTok: 1800,
      cacheTok: 0,
      processedBytes: fs.statSync(rotPath).size,
    });

    // Truncate to a shorter 1-turn file -> must reset from 0 and keep processedBytes <= new EOF!
    const truncatedContent = buildSyntheticTurnChunk({
      turnId: "trunc-1",
      startedIso: "2026-12-02T02:05:00.000Z",
      model: "claude-sonnet-4.5",
      credits: 1.25,
      inTok: 1250,
      outTok: 250,
      fillerBytes: 500,
    });
    assert.ok(Buffer.byteLength(truncatedContent) < sRotated!.processedBytes);
    fs.writeFileSync(rotPath, truncatedContent, "utf8");
    const sTruncated = await scanSdkTranscriptTelemetryIncremental(sdkRotId, { stateDir });
    assert.deepEqual(sumSnapMetrics(sTruncated), {
      turns: 1,
      credits: 1.25,
      inTok: 1250,
      outTok: 250,
      cacheTok: 0,
      processedBytes: fs.statSync(rotPath).size,
    });

    // ── 5. Concurrent scans of DIFFERENT transcripts proceed in parallel without blocking each other ──
    const sdkParA = "00000000-0000-4000-8000-0000000000a3";
    const sdkParB = "00000000-0000-4000-8000-0000000000a4";
    for (const [id, cred] of [
      [sdkParA, 3.5],
      [sdkParB, 6.5],
    ] as const) {
      const d = path.join(stateDir, id);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(
        path.join(d, "events.jsonl"),
        buildSyntheticTurnChunk({
          turnId: `par-${id}`,
          startedIso: "2026-12-02T02:10:00.000Z",
          model: "claude-sonnet-4.5",
          credits: cred,
          inTok: 1000,
          outTok: 200,
          fillerBytes: 600_000,
        }),
        "utf8",
      );
    }

    const activeSet = new Set<string>();
    let observedBothConcurrent = false;
    const [parResA, parResB] = await Promise.all([
      scanSdkTranscriptTelemetryIncremental(sdkParA, {
        stateDir,
        yieldIntervalMs: 1,
        onChunkRead: async () => {
          activeSet.add("A");
          if (activeSet.has("B")) observedBothConcurrent = true;
          await new Promise((r) => setTimeout(r, 15));
          activeSet.delete("A");
        },
      }),
      scanSdkTranscriptTelemetryIncremental(sdkParB, {
        stateDir,
        yieldIntervalMs: 1,
        onChunkRead: async () => {
          activeSet.add("B");
          if (activeSet.has("A")) observedBothConcurrent = true;
          await new Promise((r) => setTimeout(r, 15));
          activeSet.delete("B");
        },
      }),
    ]);
    assert.equal(observedBothConcurrent, true, "distinct transcripts must scan concurrently");
    assert.equal(sumSnapMetrics(parResA).credits, 3.5);
    assert.equal(sumSnapMetrics(parResB).credits, 6.5);
    assert.equal(getInFlightTranscriptScanCount(), 0);

    // ── 6. Mid-scan atomic rename-rotation (shorter, exact same-size, larger) & in-place overwrite ──
    const sdkMidRotId = "00000000-0000-4000-8000-0000000000a5";
    const midRotDir = path.join(stateDir, sdkMidRotId);
    fs.mkdirSync(midRotDir, { recursive: true });
    const midRotPath = path.join(midRotDir, "events.jsonl");

    const buildTranscriptWithExactFiller = (opts: {
      sessionModel: string;
      turnId: string;
      credits: number;
      inTok: number;
      outTok: number;
      fillerLen: number;
    }) => {
      const startLine = JSON.stringify({
        type: "session.start",
        timestamp: "2026-12-02T03:00:00.000Z",
        data: { selectedModel: opts.sessionModel },
      });
      const turnStartLine = JSON.stringify({
        type: "assistant.turn_start",
        timestamp: "2026-12-02T03:01:00.000Z",
        data: { turnId: opts.turnId },
      });
      const bigToolLine = JSON.stringify({
        type: "tool.execution_complete",
        timestamp: "2026-12-02T03:01:01.000Z",
        data: { output: "x".repeat(opts.fillerLen) },
      });
      const usageLine = JSON.stringify({
        type: "session.usage_record",
        timestamp: "2026-12-02T03:01:02.000Z",
        data: {
          usage: {
            model: opts.sessionModel,
            credits: opts.credits,
            inputTokens: opts.inTok,
            outputTokens: opts.outTok,
          },
        },
      });
      const turnEndLine = JSON.stringify({
        type: "assistant.turn_end",
        timestamp: "2026-12-02T03:01:03.000Z",
        data: { turnId: opts.turnId },
      });
      return `${[startLine, turnStartLine, bigToolLine, usageLine, turnEndLine].join("\n")}\n`;
    };

    // 6A. Shorter mid-scan rename-rotation (`postSt.size < offset`): must re-open `evPath` rather than reading `.bak`
    const oldBeforeShortRot = buildTranscriptWithExactFiller({
      sessionModel: "model-old-long",
      turnId: "old-long-1",
      credits: 10,
      inTok: 1000,
      outTok: 200,
      fillerLen: 400_000,
    });
    const newShorterRotated = buildTranscriptWithExactFiller({
      sessionModel: "model-new-short",
      turnId: "new-short-1",
      credits: 99,
      inTok: 9900,
      outTok: 1980,
      fillerLen: 50_000,
    });
    const newShorterBytes = Buffer.byteLength(newShorterRotated, "utf8");
    assert.ok(newShorterBytes < 262_144, "shorter rotated file must be smaller than first chunk offset");

    fs.writeFileSync(midRotPath, oldBeforeShortRot, "utf8");
    clearTranscriptTelemetryCache();
    let rotatedShortOnce = false;
    const shortRotMidSnap = await scanSdkTranscriptTelemetryIncremental(sdkMidRotId, {
      stateDir,
      yieldIntervalMs: 1,
      onChunkRead: () => {
        if (!rotatedShortOnce) {
          rotatedShortOnce = true;
          fs.renameSync(midRotPath, `${midRotPath}.bak1`);
          fs.writeFileSync(midRotPath, newShorterRotated, "utf8");
        }
      },
    });
    assert.equal(rotatedShortOnce, true);
    assert.equal(shortRotMidSnap?.model, "model-new-short");
    assert.deepEqual(sumSnapMetrics(shortRotMidSnap), {
      turns: 1,
      credits: 99,
      inTok: 9900,
      outTok: 1980,
      cacheTok: 0,
      processedBytes: newShorterBytes,
    });
    // Subsequent fast-path scan must also return the new shorter file cleanly
    const shortRotFollowUp = await scanSdkTranscriptTelemetryIncremental(sdkMidRotId, { stateDir });
    assert.equal(shortRotFollowUp?.model, "model-new-short");
    assert.equal(sumSnapMetrics(shortRotFollowUp).credits, 99);

    // 6B. Exact same-size mid-scan rename-rotation (`postSt.size === offset`): must NOT poison fast-path cursor cache!
    const oldSameSizeBase = buildTranscriptWithExactFiller({
      sessionModel: "model-old",
      turnId: "turn-old-same",
      credits: 10,
      inTok: 1000,
      outTok: 200,
      fillerLen: 400_000,
    });
    let newSameSizeFiller = 400_000;
    let newSameSizeRotated = buildTranscriptWithExactFiller({
      sessionModel: "model-new",
      turnId: "turn-new-same",
      credits: 99,
      inTok: 9900,
      outTok: 1980,
      fillerLen: newSameSizeFiller,
    });
    const byteDelta =
      Buffer.byteLength(oldSameSizeBase, "utf8") - Buffer.byteLength(newSameSizeRotated, "utf8");
    newSameSizeFiller += byteDelta;
    newSameSizeRotated = buildTranscriptWithExactFiller({
      sessionModel: "model-new",
      turnId: "turn-new-same",
      credits: 99,
      inTok: 9900,
      outTok: 1980,
      fillerLen: newSameSizeFiller,
    });
    const exactSameBytes = Buffer.byteLength(oldSameSizeBase, "utf8");
    assert.equal(
      Buffer.byteLength(newSameSizeRotated, "utf8"),
      exactSameBytes,
      "old and new rotated files must have identical byte size",
    );

    fs.writeFileSync(midRotPath, oldSameSizeBase, "utf8");
    clearTranscriptTelemetryCache();
    let rotatedSameSizeOnce = false;
    const sameSizeMidSnap = await scanSdkTranscriptTelemetryIncremental(sdkMidRotId, {
      stateDir,
      yieldIntervalMs: 1,
      onChunkRead: () => {
        if (!rotatedSameSizeOnce) {
          rotatedSameSizeOnce = true;
          fs.renameSync(midRotPath, `${midRotPath}.bak2`);
          fs.writeFileSync(midRotPath, newSameSizeRotated, "utf8");
        }
      },
    });
    assert.equal(rotatedSameSizeOnce, true);
    assert.equal(sameSizeMidSnap?.model, "model-new");
    assert.deepEqual(sumSnapMetrics(sameSizeMidSnap), {
      turns: 1,
      credits: 99,
      inTok: 9900,
      outTok: 1980,
      cacheTok: 0,
      processedBytes: exactSameBytes,
    });

    // Fast-path follow-up scan MUST return `99` / `"model-new"` (never `10` / `"model-old"`!)
    const sameSizeFastPathSnap = await scanSdkTranscriptTelemetryIncremental(sdkMidRotId, {
      stateDir,
    });
    assert.equal(sameSizeFastPathSnap?.model, "model-new");
    assert.deepEqual(sumSnapMetrics(sameSizeFastPathSnap), {
      turns: 1,
      credits: 99,
      inTok: 9900,
      outTok: 1980,
      cacheTok: 0,
      processedBytes: exactSameBytes,
    });

    // 6C. Larger mid-scan rename-rotation (`postSt.size > offset`) + mid-scan same-size in-place overwrite (`writeFileSync`)
    const largerRotated = buildTranscriptWithExactFiller({
      sessionModel: "model-new-larger",
      turnId: "turn-new-larger",
      credits: 150,
      inTok: 15000,
      outTok: 3000,
      fillerLen: 550_000,
    });
    const largerBytes = Buffer.byteLength(largerRotated, "utf8");
    assert.ok(largerBytes > exactSameBytes);
    let rotatedLargerOnce = false;
    clearTranscriptTelemetryCache();
    const largerMidSnap = await scanSdkTranscriptTelemetryIncremental(sdkMidRotId, {
      stateDir,
      yieldIntervalMs: 1,
      onChunkRead: () => {
        if (!rotatedLargerOnce) {
          rotatedLargerOnce = true;
          fs.renameSync(midRotPath, `${midRotPath}.bak3`);
          fs.writeFileSync(midRotPath, largerRotated, "utf8");
        }
      },
    });
    assert.equal(rotatedLargerOnce, true);
    assert.equal(largerMidSnap?.model, "model-new-larger");
    assert.equal(sumSnapMetrics(largerMidSnap).credits, 150);
    assert.equal(sumSnapMetrics(largerMidSnap).processedBytes, largerBytes);

    let inPlaceSameFiller = 550_000;
    let inPlaceSameContent = buildTranscriptWithExactFiller({
      sessionModel: "model-inplace-same",
      turnId: "turn-inplace-same",
      credits: 77,
      inTok: 7700,
      outTok: 1540,
      fillerLen: inPlaceSameFiller,
    });
    inPlaceSameFiller += largerBytes - Buffer.byteLength(inPlaceSameContent, "utf8");
    inPlaceSameContent = buildTranscriptWithExactFiller({
      sessionModel: "model-inplace-same",
      turnId: "turn-inplace-same",
      credits: 77,
      inTok: 7700,
      outTok: 1540,
      fillerLen: inPlaceSameFiller,
    });
    assert.equal(Buffer.byteLength(inPlaceSameContent, "utf8"), largerBytes);

    clearTranscriptTelemetryCache();
    let overwroteInPlaceOnce = false;
    const inPlaceMidSnap = await scanSdkTranscriptTelemetryIncremental(sdkMidRotId, {
      stateDir,
      yieldIntervalMs: 1,
      onChunkRead: () => {
        if (!overwroteInPlaceOnce) {
          overwroteInPlaceOnce = true;
          fs.writeFileSync(midRotPath, inPlaceSameContent, "utf8");
        }
      },
    });
    assert.equal(overwroteInPlaceOnce, true);
    assert.equal(inPlaceMidSnap?.model, "model-inplace-same");
    assert.equal(sumSnapMetrics(inPlaceMidSnap).credits, 77);
    const inPlaceFastPath = await scanSdkTranscriptTelemetryIncremental(sdkMidRotId, { stateDir });
    assert.equal(inPlaceFastPath?.model, "model-inplace-same");
    assert.equal(sumSnapMetrics(inPlaceFastPath).credits, 77);
    assert.equal(getInFlightTranscriptScanCount(), 0);
  } finally {
    clearTranscriptTelemetryCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Fix-Round-2 Finding #2: Fallback vs live authoritativeHost propagation across UsageDashboard, SessionDetail, PeerHealthContext, Watchdog, and Subscriptions with conversation isolation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix2-read-fallback-"));
  const stateDir = path.join(tmp, "state");
  const endpointsDir = path.join(tmp, "endpoints");
  const runsDir = path.join(tmp, "agy-runs");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(endpointsDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const s1Uri = "ahp-session:/00000000-0000-4000-8000-0000000000b1";
  const s2Uri = "ahp-session:/00000000-0000-4000-8000-0000000000b2";
  const s3OfflineUri = "ahp-session:/00000000-0000-4000-8000-0000000000b3";
  const fixedModAt = "2026-12-02T01:00:00.000Z";

  // Create cross-platform mock `code` CLI returning `status: 0` fallback summaries
  const psOutputFile = path.join(tmp, "ps-sessions.json");
  fs.writeFileSync(
    psOutputFile,
    JSON.stringify([
      {
        resource: s1Uri,
        provider: "copilotcli",
        title: "Fallback Unread Session",
        status: 0, // Fallback `status: 0` defaults derivedHostIsRead -> true!
        createdAt: fixedModAt,
        modifiedAt: fixedModAt,
        workingDirectories: ["file:///c%3A/work/proj-alpha"],
        defaultChat: "ahp-chat:/fb-c1",
        chats: [{ resource: "ahp-chat:/fb-c1", title: "Main", status: 0, modifiedAt: fixedModAt }],
      },
      {
        resource: s2Uri,
        provider: "copilotcli",
        title: "Fallback Read Session",
        status: 0,
        createdAt: fixedModAt,
        modifiedAt: fixedModAt,
        workingDirectories: ["file:///c%3A/work/proj-alpha"],
        defaultChat: "ahp-chat:/fb-c2",
        chats: [{ resource: "ahp-chat:/fb-c2", title: "Main", status: 0, modifiedAt: fixedModAt }],
      },
      {
        resource: s3OfflineUri,
        provider: "copilotcli",
        title: "Offline Unacked Session",
        status: SessionStatus.Idle | SessionStatus.IsRead,
        createdAt: fixedModAt,
        modifiedAt: fixedModAt,
        workingDirectories: ["file:///c%3A/work/proj-beta"],
        defaultChat: "ahp-chat:/fb-c3",
        chats: [
          {
            resource: "ahp-chat:/fb-c3",
            title: "Main",
            status: SessionStatus.Idle | SessionStatus.IsRead,
            modifiedAt: fixedModAt,
          },
        ],
      },
    ]),
    "utf8",
  );

  const mockCodeNodeScript = path.join(binDir, "mock-code.mjs");
  fs.writeFileSync(
    mockCodeNodeScript,
    [
      "import fs from 'node:fs';",
      "const args = process.argv.slice(2);",
      "if (args.includes('--version')) { console.log('1.147.0\\nabcdef0\\nx64'); process.exit(0); }",
      `if (args[0] === 'agent' && args[1] === 'ps') { console.log(fs.readFileSync(${JSON.stringify(psOutputFile)}, 'utf8')); process.exit(0); }`,
      "process.exit(1);",
    ].join("\n"),
    "utf8",
  );
  let mockCodeCliPath: string;
  if (process.platform === "win32") {
    mockCodeCliPath = path.join(binDir, "code.cmd");
    fs.writeFileSync(
      mockCodeCliPath,
      `@echo off\r\n"${process.execPath}" "${mockCodeNodeScript}" %*\r\n`,
      "utf8",
    );
  } else {
    mockCodeCliPath = path.join(binDir, "code");
    fs.writeFileSync(
      mockCodeCliPath,
      `#!/bin/sh\nexec "${process.execPath}" "${mockCodeNodeScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(mockCodeCliPath, 0o755);
  }

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevRuns = process.env.VSC_DELEGATED_RUNS_DIR;
  const prevCode = process.env.VSC_CODE_CLI;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = endpointsDir;
  process.env.VSC_DELEGATED_RUNS_DIR = runsDir;
  process.env.VSC_CODE_CLI = mockCodeCliPath;

  clearHealthMonitorState();
  clearAgyRunsCache();
  clearUsageDashboardCache();
  clearInFlightReadMutationsForTests();

  const pipeName = `vsc-fix2-read-${process.pid}-${Date.now()}`;
  const pipePath =
    process.platform === "win32" ? `\\\\.\\pipe\\${pipeName}` : path.join(tmp, "fix2-read.sock");
  const authToken = "fix2-read-tok";

  let s1LiveStatus = SessionStatus.Idle; // Unread on live host initially
  let s2LiveStatus = SessionStatus.Idle | SessionStatus.IsRead; // Read on live host initially
  let s3LiveStatus = SessionStatus.Idle | SessionStatus.IsRead; // Host thinks Read, local offline intent is Unread (`hostAcked: false`)
  let s3LiveModAt = fixedModAt;
  const openApis = new Set<MockClientApi>();

  const srv = createMockAhpServer(authToken, (api) => {
    openApis.add(api);
    api.onClose = () => openApis.delete(api);
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: s1Uri,
                  provider: "copilotcli",
                  title: "Fallback Unread Session",
                  status: s1LiveStatus,
                  createdAt: fixedModAt,
                  modifiedAt: fixedModAt,
                  workingDirectories: ["file:///c%3A/work/proj-alpha"],
                  defaultChat: "ahp-chat:/fb-c1",
                  chats: [{ resource: "ahp-chat:/fb-c1", title: "Main", status: s1LiveStatus, modifiedAt: fixedModAt }],
                },
                {
                  resource: s2Uri,
                  provider: "copilotcli",
                  title: "Fallback Read Session",
                  status: s2LiveStatus,
                  createdAt: fixedModAt,
                  modifiedAt: fixedModAt,
                  workingDirectories: ["file:///c%3A/work/proj-alpha"],
                  defaultChat: "ahp-chat:/fb-c2",
                  chats: [{ resource: "ahp-chat:/fb-c2", title: "Main", status: s2LiveStatus, modifiedAt: fixedModAt }],
                },
                {
                  resource: s3OfflineUri,
                  provider: "copilotcli",
                  title: "Offline Unacked Session",
                  status: s3LiveStatus,
                  createdAt: fixedModAt,
                  modifiedAt: s3LiveModAt,
                  workingDirectories: ["file:///c%3A/work/proj-beta"],
                  defaultChat: "ahp-chat:/fb-c3",
                  chats: [{ resource: "ahp-chat:/fb-c3", title: "Main", status: s3LiveStatus, modifiedAt: s3LiveModAt }],
                },
              ],
              nextCursor: null,
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const resUri = String(msg.params?.resource || msg.params?.channel || "");
        const stFor =
          resUri === s1Uri || resUri === "ahp-chat:/fb-c1"
            ? s1LiveStatus
            : resUri === s2Uri || resUri === "ahp-chat:/fb-c2"
              ? s2LiveStatus
              : s3LiveStatus;
        const modFor =
          resUri === s3OfflineUri || resUri === "ahp-chat:/fb-c3" ? s3LiveModAt : fixedModAt;
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              serverSeq: 1,
              snapshot: {
                resource: resUri,
                state: resUri.startsWith("ahp-session:/")
                  ? {
                      title: "Session",
                      status: stFor,
                      defaultChat: resUri === s1Uri ? "ahp-chat:/fb-c1" : resUri === s2Uri ? "ahp-chat:/fb-c2" : "ahp-chat:/fb-c3",
                      chats: [],
                      inputNeeded: [],
                    }
                  : {
                      status: stFor,
                      modifiedAt: modFor,
                      turns: [],
                    },
              },
            },
          }),
        );
      } else if (msg.method === "unsubscribe") {
        if (typeof msg.id === "number") {
          api.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
        }
      }
    };
  });
  await new Promise<void>((resolve) => srv.listen(pipePath, resolve));

  try {
    // Seed persisted user intents:
    // - s1: marked Unread while online (`isRead: false, hostAcked: true`)
    // - s2: marked Read while online (`isRead: true, hostAcked: true`)
    // - s3: marked Unread while offline (`isRead: false, hostAcked: false`)
    updateUiState({
      readStateOverride: {
        sessionUri: s1Uri,
        record: { isRead: false, hostModifiedAt: fixedModAt, hostAcked: true, updatedAt: fixedModAt },
      },
    });
    updateUiState({
      readStateOverride: {
        sessionUri: s2Uri,
        record: { isRead: true, hostModifiedAt: fixedModAt, hostAcked: true, updatedAt: fixedModAt },
      },
    });
    updateUiState({
      readStateOverride: {
        sessionUri: s3OfflineUri,
        record: { isRead: false, hostModifiedAt: fixedModAt, hostAcked: false, updatedAt: fixedModAt },
      },
    });

    // ── Phase A: Fallback mode (`protocolVersion: "99.0.0"` -> `fallback: true`) ──
    fs.writeFileSync(
      path.join(endpointsDir, "ep.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "fix2-fb-inst",
        protocolVersion: "99.0.0",
        connectionToken: authToken,
        endpoint: { type: "socket", path: pipePath },
      }),
      "utf8",
    );

    const assertPersistedOverridesIntact = (contextLabel: string) => {
      const ui = readUiState();
      assert.equal(ui.readStateOverrides?.[s1Uri]?.isRead, false, `${contextLabel}: s1 unread override must NOT be overwritten`);
      assert.equal(ui.readStateOverrides?.[s1Uri]?.hostAcked, true, `${contextLabel}: s1 hostAcked must stay intact`);
      assert.equal(ui.readStateOverrides?.[s2Uri]?.isRead, true, `${contextLabel}: s2 read override must stay isolated`);
      assert.equal(ui.readStateOverrides?.[s3OfflineUri]?.isRead, false, `${contextLabel}: s3 offline unread intent must NOT be overwritten`);
      assert.equal(ui.readStateOverrides?.[s3OfflineUri]?.hostAcked, false, `${contextLabel}: s3 hostAcked:false must stay intact`);
    };

    // A1. Direct unit calls without explicit `{ authoritativeHost: true }` fail closed (`false`)
    const rawFallbackSummaries = [
      serializeSessionSummary({ resource: s1Uri, status: 0, modifiedAt: fixedModAt, chats: [], workingDirectories: [] }, 0),
      serializeSessionSummary({ resource: s2Uri, status: 0, modifiedAt: fixedModAt, chats: [], workingDirectories: [] }, 1),
      serializeSessionSummary({ resource: s3OfflineUri, status: SessionStatus.Idle | SessionStatus.IsRead, modifiedAt: fixedModAt, chats: [], workingDirectories: [] }, 2),
    ];
    const directMapped = mapSessionSummariesWithClaims(rawFallbackSummaries, [], Date.now());
    assert.equal(directMapped.find((s) => s.resource === s1Uri)?.isRead, false);
    computePeerSessionHealthContext(rawFallbackSummaries, { resource: s1Uri }, Date.now());
    assertPersistedOverridesIntact("direct unannotated helpers");

    // A2. Usage Dashboard / `collectLocalSessionTelemetry` in fallback mode
    const fbTel = await collectLocalSessionTelemetry("30d", null, Date.now());
    assert.equal(fbTel.fallbackMode, true);
    assertPersistedOverridesIntact("collectLocalSessionTelemetry fallback");

    // A3. `handleGetSessionDetail` in fallback mode (even with 0 turns where `detail.source === "fallback"`)
    const fbDetailRes = await handleGetSessionDetail({ sessionUri: s1Uri, turns: 5 });
    assert.equal(fbDetailRes.fallback, true);
    assert.equal(fbDetailRes.detail.source, "fallback");
    assert.equal(fbDetailRes.detail.isRead, false, "fallback detail must preserve s1 unread state");
    assertPersistedOverridesIntact("handleGetSessionDetail fallback");

    // A4. `runOneShotWatchdogCheck` in fallback mode
    await runOneShotWatchdogCheck(s1Uri, null, undefined, { nowMs: Date.now() });
    assertPersistedOverridesIntact("runOneShotWatchdogCheck fallback");

    // A5. `handleSessionsWatch` & `handleChatWatch` in fallback mode
    const fbListEvents: SessionsWatchEvent[] = [];
    const fbListAbort = new AbortController();
    const fbListP = handleSessionsWatch(
      {},
      {
        paseo: {} as never,
        signal: fbListAbort.signal,
        push: async (ev) => {
          fbListEvents.push(ev);
          fbListAbort.abort();
        },
      },
    );
    await fbListP;
    assert.equal(fbListEvents[0]?.type, "snapshot");
    if (fbListEvents[0]?.type === "snapshot") {
      assert.equal(fbListEvents[0].fallback, true);
      assert.equal(fbListEvents[0].sessions.find((s) => s.resource === s1Uri)?.isRead, false);
      assert.equal(fbListEvents[0].sessions.find((s) => s.resource === s2Uri)?.isRead, true);
      assert.equal(fbListEvents[0].sessions.find((s) => s.resource === s3OfflineUri)?.isRead, false);
    }
    assertPersistedOverridesIntact("handleSessionsWatch fallback");

    const fbChatEvents: ChatWatchEvent[] = [];
    const fbChatAbort = new AbortController();
    const fbChatP = handleChatWatch(
      { sessionUri: s1Uri, maxTurns: 5 },
      {
        paseo: {} as never,
        signal: fbChatAbort.signal,
        push: async (ev) => {
          fbChatEvents.push(ev);
          fbChatAbort.abort();
        },
      },
    );
    await fbChatP;
    assert.equal(fbChatEvents[0]?.type, "snapshot");
    if (fbChatEvents[0]?.type === "snapshot") {
      assert.equal(fbChatEvents[0].fallback, true);
      assert.equal(fbChatEvents[0].detail.isRead, false);
    }
    assertPersistedOverridesIntact("handleChatWatch fallback");

    // ── Phase B: Live authoritative AHP host (`protocolVersion: "1.2.0"`) ──
    fs.writeFileSync(
      path.join(endpointsDir, "ep.json"),
      JSON.stringify({
        schemaVersion: 2,
        type: "editor",
        pid: process.pid,
        instanceId: "fix2-live-inst",
        protocolVersion: "1.2.0",
        connectionToken: authToken,
        endpoint: { type: "socket", path: pipePath },
      }),
      "utf8",
    );

    // B1. In-flight mutation race: while an in-flight local mutation marks s1 Unread,
    //     a concurrent live host snapshot showing s1 as Read must NOT overwrite s1!
    s1LiveStatus = SessionStatus.Idle | SessionStatus.IsRead;
    const endInFlightS1 = beginInFlightReadMutation(s1Uri, false, "mut-race-s1");
    try {
      const racedList = await handleListSessions({ active: false });
      assert.equal(racedList.sessions.find((s) => s.resource === s1Uri)?.isRead, false);
      assert.equal(readUiState().readStateOverrides?.[s1Uri]?.isRead, false);
    } finally {
      endInFlightS1();
    }

    // B2. Once in-flight mutation ends, native VS Code reading `s1` (`s1LiveStatus = Idle | IsRead`)
    //     WITHOUT advancing `modifiedAt` reconciles `s1` to `true`, while keeping `s2` (`true`)
    //     and `s3` (`hostAcked: false` offline intent -> stays `false`!) completely isolated!
    const liveTel = await collectLocalSessionTelemetry("30d", null, Date.now());
    assert.equal(liveTel.fallbackMode, false);
    assert.equal(
      readUiState().readStateOverrides?.[s1Uri]?.isRead,
      true,
      "live authoritative host read transition without modifiedAt advance must reconcile s1",
    );
    assert.equal(readUiState().readStateOverrides?.[s2Uri]?.isRead, true, "s2 must remain isolated");
    assert.equal(
      readUiState().readStateOverrides?.[s3OfflineUri]?.isRead,
      false,
      "s3 offline unacked unread intent must NOT be overwritten when modifiedAt has not advanced",
    );

    // B3. Native VS Code marks `s2` Unread (`Idle`) WITHOUT advancing `modifiedAt` -> reconciles `s2` only!
    s2LiveStatus = SessionStatus.Idle;
    const s2DetailRes = await handleGetSessionDetail({ sessionUri: s2Uri, turns: 5 });
    assert.equal(s2DetailRes.fallback, false);
    assert.equal(s2DetailRes.detail.isRead, false);
    assert.equal(readUiState().readStateOverrides?.[s2Uri]?.isRead, false);
    assert.equal(readUiState().readStateOverrides?.[s1Uri]?.isRead, true, "s1 must remain isolated from s2");
    assert.equal(readUiState().readStateOverrides?.[s3OfflineUri]?.isRead, false, "s3 must remain isolated");

    // B4. Once `s3` receives a genuinely newer unread/read host update (`s3LiveModAt` strictly advances),
    //     `s3` yields cleanly to the newer authoritative host state!
    s3LiveModAt = "2026-12-02T03:00:00.000Z";
    s3LiveStatus = SessionStatus.Idle | SessionStatus.IsRead;
    const afterNewTurnList = await handleListSessions({ active: false });
    assert.equal(afterNewTurnList.sessions.find((s) => s.resource === s3OfflineUri)?.isRead, true);
    assert.equal(readUiState().readStateOverrides?.[s3OfflineUri]?.isRead, true);
  } finally {
    closeAllActiveSubscriptions();
    for (const api of [...openApis]) {
      try {
        api.close();
      } catch {
        // ignore
      }
    }
    try {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    } catch {
      // ignore
    }
    clearInFlightReadMutationsForTests();
    clearUsageDashboardCache();
    clearHealthMonitorState();
    clearAgyRunsCache();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevRuns === undefined) delete process.env.VSC_DELEGATED_RUNS_DIR;
    else process.env.VSC_DELEGATED_RUNS_DIR = prevRuns;
    if (prevCode === undefined) delete process.env.VSC_CODE_CLI;
    else process.env.VSC_CODE_CLI = prevCode;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Fix-Round-2 Finding #3 Server: Stale Paseo cards never labeled fresh/available/complete after hard timeout or provider failure, preserve observedAt, and recover on refresh", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-fix2-stale-paseo-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;

  let simNowMs = Date.parse("2026-12-02T03:00:00.000Z");
  let mode: "ok_t0" | "hard_timeout" | "rpc_failure" | "ok_recovered" = "ok_t0";
  let sdkCalls = 0;
  const t0Iso = "2026-12-02T03:00:00.000Z";
  const tRecoveredIso = "2026-12-02T03:06:00.000Z";

  const mockPaseoApi = {
    providers: {
      listUsage: async (): Promise<unknown> => {
        sdkCalls += 1;
        if (mode === "hard_timeout") {
          return new Promise(() => {
            // Never resolves -> triggers hard ceiling timeout
          });
        }
        if (mode === "rpc_failure") {
          throw new Error("Provider host RPC unavailable");
        }
        const fetchedIso = mode === "ok_t0" ? t0Iso : tRecoveredIso;
        const pctUsed = mode === "ok_t0" ? 25 : 28;
        return {
          requestId: `req-${sdkCalls}`,
          fetchedAt: fetchedIso,
          providers: [
            {
              providerId: "copilot",
              displayName: "GitHub Copilot",
              status: "available",
              planLabel: "Enterprise",
              sourceLabel: "GitHub API",
              fetchedAt: fetchedIso,
              windows: [
                {
                  id: "premium_interactions",
                  label: "Premium requests",
                  usedPct: pctUsed,
                  remainingPct: 100 - pctUsed,
                  resetsAt: "2027-01-01T00:00:00.000Z",
                  tone: "ok",
                },
              ],
              balances: [],
              details: [],
            },
          ],
        };
      },
    },
  };

  const restoreHooks = setUsageDashboardTestHooks({
    now: () => simNowMs,
    paseoUsageTimeoutMs: 25,
    paseoUsageContinuationTimeoutMs: 30,
    paseoUsageForceTimeoutMs: 35,
    paseoUsageHardCeilingMs: 35,
    readConfiguredSources: () => [],
    collectLocalTelemetry: async (period, _ws, nowMs) => ({
      period,
      periodLabel: "近 30 天",
      hostConnected: true,
      fallbackMode: false,
      completeness: "complete",
      targetSessions: 4,
      scannedSessions: 4,
      deferredSessions: 0,
      matchedSessions: 4,
      activeSessions: 0,
      totalTurns: 10,
      totalCredits: 5,
      totalInputTokens: 5000,
      totalOutputTokens: 1000,
      totalCacheReadTokens: 0,
      byModel: [],
      byWorkspace: [],
      observedAt: new Date(nowMs).toISOString(),
      limitations: [],
    }),
  });

  try {
    // 1. Cold soft timeout -> continuation hitting hard ceiling (no prior `lastKnownPaseoState`):
    //    First call hits soft budget (`"partial"` + `"loading"`), continuation hits hard ceiling (`"error"`, never `"complete"`)!
    clearUsageDashboardCache();
    mode = "hard_timeout";
    const coldSoftSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(coldSoftSnap.sourcesCompleteness, "partial");
    assert.equal(coldSoftSnap.sources.find((s) => s.id === "paseo-host-pending")?.status, "loading");
    simNowMs += 25;
    const coldTimeoutSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(coldTimeoutSnap.sourcesCompleteness, "error");
    assert.ok(coldTimeoutSnap.pendingSourcesMessage);
    const coldTimeoutCard = coldTimeoutSnap.sources.find((s) => s.id === "paseo-host-timeout");
    assert.ok(coldTimeoutCard);
    assert.equal(coldTimeoutCard!.status, "unavailable");

    // 2. Cold provider RPC failure (no prior `lastKnownPaseoState`): must report `"error"` card + `"error"` completeness
    clearUsageDashboardCache();
    mode = "rpc_failure";
    const coldFailSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(coldFailSnap.sourcesCompleteness, "error");
    const coldErrCard = coldFailSnap.sources.find((s) => s.id === "paseo-host-error");
    assert.ok(coldErrCard);
    assert.equal(coldErrCard!.status, "error");

    // 3. Initial load succeeds at t0 (`03:00:00Z`)
    clearUsageDashboardCache();
    simNowMs = Date.parse(t0Iso);
    mode = "ok_t0";
    const freshSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(freshSnap.sourcesCompleteness, "complete");
    assert.equal(freshSnap.updatedAt, t0Iso);
    const freshCard = freshSnap.sources.find((s) => s.id === "paseo-copilot")!;
    assert.equal(freshCard.status, "available");
    assert.equal(freshCard.statusLabel, "正常可用");
    assert.equal(freshCard.observedAt, t0Iso);

    // 4. Warm load within TTL (`+15s`) preserves actual `t0Iso` timestamp with 0 extra provider calls
    const callsAfterFresh = sdkCalls;
    simNowMs += 15_000;
    const warmSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(sdkCalls, callsAfterFresh);
    assert.equal(warmSnap.sourcesCompleteness, "complete");
    assert.equal(warmSnap.updatedAt, t0Iso, "warm cache snapshot must preserve actual cache timestamp");
    assert.equal(warmSnap.sources[0]?.observedAt, t0Iso);

    // 5. Hard timeout on `forceRefresh: true` (`+120s`): MUST NOT label stale card as available/fresh/complete!
    simNowMs = Date.parse("2026-12-02T03:02:00.000Z");
    mode = "hard_timeout";
    const hardTimeoutStaleSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: true },
      { paseo: mockPaseoApi },
    );
    assert.equal(hardTimeoutStaleSnap.sourcesCompleteness, "stale");
    assert.ok(hardTimeoutStaleSnap.pendingSourcesMessage?.includes("超时"));
    assert.equal(
      hardTimeoutStaleSnap.updatedAt,
      t0Iso,
      "stale fallback snapshot must preserve actual observedAt timestamp rather than nowIso",
    );
    const timeoutStaleCard = hardTimeoutStaleSnap.sources.find((s) => s.id === "paseo-copilot")!;
    assert.equal(timeoutStaleCard.status, "stale");
    assert.notEqual(timeoutStaleCard.statusLabel, "正常可用");
    assert.match(timeoutStaleCard.statusLabel, /超时/);
    assert.equal(timeoutStaleCard.observedAt, t0Iso);

    // 6. Provider RPC failure after TTL (`+240s`): MUST NOT label stale card as available/fresh/complete!
    simNowMs = Date.parse("2026-12-02T03:04:00.000Z");
    mode = "rpc_failure";
    const failStaleSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: false },
      { paseo: mockPaseoApi },
    );
    assert.equal(failStaleSnap.sourcesCompleteness, "stale");
    assert.ok(failStaleSnap.pendingSourcesMessage?.includes("失败"));
    assert.equal(failStaleSnap.updatedAt, t0Iso);
    const failStaleCard = failStaleSnap.sources.find((s) => s.id === "paseo-copilot")!;
    assert.equal(failStaleCard.status, "stale");
    assert.notEqual(failStaleCard.statusLabel, "正常可用");
    assert.match(failStaleCard.statusLabel, /失败/);
    assert.equal(failStaleCard.observedAt, t0Iso);

    // 7. Recovery on subsequent refresh (`03:06:00Z`): returns to fresh `"complete"` + `"available"`!
    simNowMs = Date.parse(tRecoveredIso);
    mode = "ok_recovered";
    const recoveredSnap = await handleGetUsageDashboard(
      { period: "30d", forceRefresh: true },
      { paseo: mockPaseoApi },
    );
    assert.equal(recoveredSnap.sourcesCompleteness, "complete");
    assert.equal(recoveredSnap.pendingSourcesMessage, null);
    assert.equal(recoveredSnap.updatedAt, tRecoveredIso);
    const recoveredCard = recoveredSnap.sources.find((s) => s.id === "paseo-copilot")!;
    assert.equal(recoveredCard.status, "available");
    assert.equal(recoveredCard.statusLabel, "正常可用");
    assert.equal(recoveredCard.observedAt, tRecoveredIso);
    assert.equal(recoveredCard.windows[0]?.percentUsed, 28);

    // 8. Real non-hermetic production subprocess (`isHermeticTestRuntime() === false`):
    //    Verify `paseo.providers.listUsage()` failure neither wipes `lastKnownPaseoState` when CLI is absent
    //    nor spawns unrefreshed `paseo usage ls --json` when CLI is present, and CLI-only mode passes `--refresh`!
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileP = promisify(execFile);

    const mockCliCallsFile = path.join(tmp, "mock-paseo-calls.jsonl");
    const mockPaseoNode = path.join(tmp, "mock-paseo.mjs");
    fs.writeFileSync(
      mockPaseoNode,
      [
        "import fs from 'node:fs';",
        "const args = process.argv.slice(2);",
        `fs.appendFileSync(${JSON.stringify(mockCliCallsFile)}, JSON.stringify(args) + '\\n', 'utf8');`,
        "if (args.includes('--refresh')) { console.error('refresh failed'); process.exit(1); }",
        `console.log(JSON.stringify({ requestId: 'cli-cached', fetchedAt: ${JSON.stringify(t0Iso)}, providers: [{ providerId: 'copilot', displayName: 'GitHub Copilot', status: 'available', fetchedAt: ${JSON.stringify(t0Iso)}, windows: [{ id: 'premium_interactions', label: 'Premium', usedPct: 25, remainingPct: 75 }] }] }));`,
      ].join("\n"),
      "utf8",
    );
    let mockPaseoBin: string;
    if (process.platform === "win32") {
      mockPaseoBin = path.join(tmp, "paseo.cmd");
      fs.writeFileSync(
        mockPaseoBin,
        `@echo off\r\n"${process.execPath}" "${mockPaseoNode}" %*\r\n`,
        "utf8",
      );
    } else {
      mockPaseoBin = path.join(tmp, "paseo");
      fs.writeFileSync(
        mockPaseoBin,
        `#!/bin/sh\nexec "${process.execPath}" "${mockPaseoNode}" "$@"\n`,
        "utf8",
      );
      fs.chmodSync(mockPaseoBin, 0o755);
    }

    const compiledUsageModuleUrl = new URL("../server/usage-dashboard.js", import.meta.url).href;
    const nonHermeticProbe = path.join(tmp, "non-hermetic-probe.mjs");
    fs.writeFileSync(
      nonHermeticProbe,
      `
import assert from "node:assert/strict";
import fs from "node:fs";
delete process.env.VSC_TEST_HERMETIC;
delete process.env.NODE_TEST_CONTEXT;
const { isHermeticTestRuntime } = await import("#bridge/runtime");
const { clearUsageDashboardCache, handleGetUsageDashboard, setUsageDashboardTestHooks } = await import(${JSON.stringify(compiledUsageModuleUrl)});

assert.equal(isHermeticTestRuntime(), false, "child probe must run in real non-hermetic mode");

const t0Iso = ${JSON.stringify(t0Iso)};
let simNowMs = Date.parse(t0Iso);
setUsageDashboardTestHooks({
  now: () => simNowMs,
  paseoUsageTimeoutMs: 2500,
  paseoUsageForceTimeoutMs: 2500,
  paseoUsageHardCeilingMs: 4000,
  readConfiguredSources: () => [],
  collectLocalTelemetry: async (period, _ws, nowMs) => ({
    period,
    periodLabel: "近 30 天",
    hostConnected: true,
    fallbackMode: false,
    completeness: "complete",
    targetSessions: 1,
    scannedSessions: 1,
    deferredSessions: 0,
    matchedSessions: 1,
    activeSessions: 0,
    totalTurns: 1,
    totalCredits: 1,
    totalInputTokens: 100,
    totalOutputTokens: 20,
    totalCacheReadTokens: 0,
    byModel: [],
    byWorkspace: [],
    observedAt: new Date(nowMs).toISOString(),
    limitations: [],
  }),
});

let shouldFailSdk = false;
const sdkPaseo = {
  providers: {
    listUsage: async () => {
      if (shouldFailSdk) throw new Error("SDK RPC failed");
      return {
        requestId: "r1",
        fetchedAt: t0Iso,
        providers: [{
          providerId: "copilot",
          displayName: "GitHub Copilot",
          status: "available",
          fetchedAt: t0Iso,
          windows: [{ id: "premium_interactions", label: "Premium", usedPct: 25, remainingPct: 75 }],
        }],
      };
    },
  },
};

// Branch A: CLI absent -> SDK failure must NOT wipe lastKnownPaseoState to []!
process.env.PASEO_CLI_PATH = "";
process.env.PATH = "";
process.env.Path = "";
process.env.ProgramFiles = "";
process.env["ProgramFiles(x86)"] = "";
process.env.LOCALAPPDATA = ${JSON.stringify(tmp)};
process.env.HOME = ${JSON.stringify(tmp)};
clearUsageDashboardCache();
shouldFailSdk = false;
await handleGetUsageDashboard({ period: "30d", forceRefresh: false }, { paseo: sdkPaseo });
simNowMs += 120_000;
shouldFailSdk = true;
const branchA = await handleGetUsageDashboard({ period: "30d", forceRefresh: true }, { paseo: sdkPaseo });
assert.equal(branchA.sourcesCompleteness, "stale");
assert.equal(branchA.updatedAt, t0Iso);
assert.equal(branchA.sources.length, 1);
assert.equal(branchA.sources[0].id, "paseo-copilot");
assert.equal(branchA.sources[0].status, "stale");
assert.equal(branchA.sources[0].observedAt, t0Iso);

// Branch B: CLI present with cached data -> SDK failure must NOT spawn CLI!
process.env.PASEO_CLI_PATH = ${JSON.stringify(mockPaseoBin)};
clearUsageDashboardCache();
simNowMs = Date.parse(t0Iso);
shouldFailSdk = false;
await handleGetUsageDashboard({ period: "30d", forceRefresh: false }, { paseo: sdkPaseo });
simNowMs += 120_000;
shouldFailSdk = true;
const branchB = await handleGetUsageDashboard({ period: "30d", forceRefresh: true }, { paseo: sdkPaseo });
assert.equal(fs.existsSync(${JSON.stringify(mockCliCallsFile)}), false, "SDK failure must not fall through to Paseo CLI");
assert.equal(branchB.sourcesCompleteness, "stale");
assert.equal(branchB.updatedAt, t0Iso);
assert.equal(branchB.sources[0].status, "stale");
assert.equal(branchB.sources[0].observedAt, t0Iso);

// Branch C: Legacy CLI-only mode (\`paseo: null\`) -> passes \`--refresh\` on post-TTL/forceRefresh!
clearUsageDashboardCache();
simNowMs = Date.parse(t0Iso);
const cliInitial = await handleGetUsageDashboard({ period: "30d", forceRefresh: false }, { paseo: null });
assert.equal(cliInitial.sourcesCompleteness, "complete");
assert.equal(cliInitial.sources[0].status, "available");
simNowMs += 120_000;
const cliStale = await handleGetUsageDashboard({ period: "30d", forceRefresh: false }, { paseo: null });
assert.equal(cliStale.sourcesCompleteness, "stale");
assert.equal(cliStale.updatedAt, t0Iso);
assert.equal(cliStale.sources[0].status, "stale");
assert.equal(cliStale.sources[0].observedAt, t0Iso);
const cliLogged = fs.readFileSync(${JSON.stringify(mockCliCallsFile)}, "utf8").trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
assert.equal(cliLogged.length, 2);
assert.equal(cliLogged[1].includes("--refresh"), true, "post-TTL CLI refresh must pass --refresh");
console.log("NON_HERMETIC_OK");
`,
      "utf8",
    );

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, VSC_BRIDGE_STATE_DIR: tmp };
    delete cleanEnv.NODE_TEST_CONTEXT;
    delete cleanEnv.VSC_TEST_HERMETIC;
    const { stdout: nhStdout } = await execFileP(
      process.execPath,
      ["--import", "./tests/mock-env.mjs", nonHermeticProbe],
      {
        cwd: process.cwd(),
        env: cleanEnv,
        timeout: 15_000,
      },
    );
    assert.match(nhStdout, /NON_HERMETIC_OK/);
  } finally {
    restoreHooks();
    clearUsageDashboardCache();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("card_file usage sources expand helper snapshots, preserve upstream cutoffs, and mark genuinely stale snapshots", async () => {
  assert.equal(boundCardFileRefreshWaitMs(undefined), 5_000);
  assert.equal(boundCardFileRefreshWaitMs(15_000), 8_000);
  assert.equal(boundCardFileRefreshWaitMs(2_500), 2_500);
  assert.equal(boundCardFileRefreshWaitMs(-1), 0);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-card-file-"));
  const file = path.join(tmp, "snapshot.json");
  const nowIso = "2026-12-02T08:00:00.000Z";
  const spec = {
    id: "portal",
    title: "Portal",
    kind: "card_file" as const,
    file,
    refreshCommand: ["node", "helper.mjs"],
    staleAfterSeconds: 3600,
    limitations: ["spec limitation"],
  };
  const snapshot = (generatedAt: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      generatedAt,
      ...extra,
      cards: [
        {
          id: "budget",
          title: "Budget",
          windows: [
            { id: "cap", label: "Cap", used: 40, limit: 100, remaining: 60, percentUsed: 40, percentRemaining: 60, unit: "USD", periodLabel: null, resetsAt: null },
          ],
          facts: [{ id: "f", label: "Fact", value: "1" }],
          breakdowns: [
            { id: "teams", title: "Teams", rows: [{ id: "a", label: "Team A", value: 10, valueLabel: "$10", share: 1, highlight: true }] },
          ],
        },
        { id: "quota", title: "Quota", status: "expired_auth", statusMessage: "login needed" },
      ],
    });
  try {
    const missing = await evaluateCardFileSource(spec, nowIso);
    assert.equal(missing.length, 1);
    assert.equal(missing[0].id, "portal");
    assert.equal(missing[0].status, "unavailable");

    fs.writeFileSync(file, "{not json");
    assert.equal((await evaluateCardFileSource(spec, nowIso))[0].status, "error");

    fs.writeFileSync(file, snapshot("2026-12-02T07:50:00.000Z"));
    const fresh = await evaluateCardFileSource(spec, nowIso);
    assert.deepEqual(fresh.map((c) => c.id), ["portal:budget", "portal:quota"]);
    assert.equal(fresh[0].status, "available");
    assert.equal(fresh[0].category, "enterprise_portal");
    assert.equal(fresh[0].breakdowns?.[0].rows[0].label, "Team A");
    assert.deepEqual(fresh[0].limitations, ["spec limitation"]);
    assert.equal(fresh[1].status, "expired_auth");
    assert.equal(fresh[1].breakdowns, undefined);

    const manyNotesSnapshot = JSON.parse(snapshot("2026-12-02T07:50:00.000Z"));
    manyNotesSnapshot.cards[0].limitations = Array.from(
      { length: 12 },
      (_, index) => `Team note ${index + 1}`,
    );
    fs.writeFileSync(file, JSON.stringify(manyNotesSnapshot));
    const manyNotes = await evaluateCardFileSource(spec, nowIso);
    assert.equal(
      manyNotes[0].status,
      "available",
      "detailed Team explanations must not invalidate the entire portal snapshot",
    );
    assert.equal(manyNotes[0].limitations.length, 13);

    fs.writeFileSync(
      file,
      snapshot("2026-12-02T07:50:00.000Z", { lastError: "team metric timeout" }),
    );
    const partial = await evaluateCardFileSource(spec, nowIso);
    assert.equal(partial[0].status, "partial");
    assert.match(partial[0].statusMessage ?? "", /team metric timeout/);
    assert.equal(partial[1].status, "expired_auth", "non-available helper statuses stay distinct");

    const freshGeneratedButOldData = JSON.parse(snapshot("2026-12-02T07:50:00.000Z"));
    freshGeneratedButOldData.cards[0].observedAt = "2026-12-01T08:00:00.000Z";
    fs.writeFileSync(file, JSON.stringify(freshGeneratedButOldData));
    const oldData = await evaluateCardFileSource(spec, nowIso);
    assert.equal(oldData[0].status, "available");
    assert.equal(oldData[0].observedAt, "2026-12-01T08:00:00.000Z");

    const dateOnlyToday = JSON.parse(snapshot("2026-12-02T07:50:00.000Z"));
    dateOnlyToday.cards[0].observedAt = "2026-12-02";
    fs.writeFileSync(file, JSON.stringify(dateOnlyToday));
    assert.equal(
      (await evaluateCardFileSource(spec, nowIso))[0].status,
      "available",
      "a date-only cutoff is fresh through the end of that upstream day",
    );

    fs.writeFileSync(file, snapshot("2026-12-02T05:00:00.000Z", { lastError: "sso timeout" }));
    const stale = await evaluateCardFileSource(spec, nowIso);
    assert.equal(stale[0].status, "stale");
    assert.match(stale[0].statusMessage ?? "", /sso timeout/);
    assert.equal(stale[1].status, "expired_auth", "non-available helper statuses are preserved");

    clearUsageDashboardCache();
    fs.writeFileSync(file, snapshot("2026-12-02T07:50:00.000Z"));
    const restoreHooks = setUsageDashboardTestHooks({
      now: () => Date.parse(nowIso),
      readConfiguredSources: () => [spec],
    });
    try {
      const snap = await handleGetUsageDashboard({ period: "30d" }, { paseo: null });
      const ids = snap.sources.map((s) => s.id);
      assert.ok(ids.includes("portal:budget") && ids.includes("portal:quota"));
      const onlineOnly = await handleGetUsageDashboard(
        { period: "30d", forceRefresh: true, includeLocalTelemetry: false },
        { paseo: null },
      );
      assert.equal(onlineOnly.localTelemetry, null, "includeLocalTelemetry:false skips the local session scan");
    } finally {
      restoreHooks();
      clearUsageDashboardCache();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("card_file helper exits and hangs reach explicit terminal states without blocking future requests", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-card-file-refresh-"));
  const nowIso = "2026-12-04T12:00:00.000Z";
  const snapshot = JSON.stringify({
    generatedAt: nowIso,
    cards: [
      {
        id: "budget",
        title: "Budget",
        windows: [
          {
            id: "cap",
            label: "Cap",
            used: 4,
            limit: 10,
            remaining: 6,
            percentUsed: 40,
            percentRemaining: 60,
            unit: "requests",
            periodLabel: null,
            resetsAt: null,
          },
        ],
      },
    ],
  });
  const restoreHooks = setUsageDashboardTestHooks({
    allowCardFileRefresh: true,
    cardFileRefreshHardTimeoutMs: 500,
  });
  try {
    const failedFile = path.join(tmp, "failed.json");
    fs.writeFileSync(failedFile, snapshot);
    const failed = await evaluateCardFileSource(
      {
        id: "refresh-exit",
        title: "Refresh exit",
        kind: "card_file",
        file: failedFile,
        refreshCommand: [process.execPath, "-e", "process.exit(7)"],
        refreshWaitMs: 500,
      },
      nowIso,
      true,
    );
    assert.equal(failed[0].status, "partial");
    assert.match(failed[0].statusMessage ?? "", /退出码 7/);

    const hungFile = path.join(tmp, "hung.json");
    fs.writeFileSync(hungFile, snapshot);
    const hangingSpec = {
      id: "refresh-timeout",
      title: "Refresh timeout",
      kind: "card_file" as const,
      file: hungFile,
      refreshCommand: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      refreshWaitMs: 5,
    };
    const pending = await evaluateCardFileSource(hangingSpec, nowIso, true);
    assert.equal(pending[0].status, "available");
    assert.equal(pending[0].refreshState, "refreshing");
    assert.match(pending[0].statusMessage ?? "", /仍在后台执行/);

    await new Promise((resolve) => setTimeout(resolve, 650));
    const timedOut = await evaluateCardFileSource(hangingSpec, nowIso);
    assert.equal(timedOut[0].status, "partial");
    assert.match(timedOut[0].statusMessage ?? "", /超时.*终止/);
  } finally {
    restoreHooks();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("card_file freshness follows snapshot generation, not upstream data cutoff, and handles a live refresh lock", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-card-file-freshness-"));
  const file = path.join(tmp, "snapshot.json");
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const oldDataDate = new Date(nowMs - 24 * 3600_000).toISOString().slice(0, 10);
  const writeSnapshot = (generatedAt: string, observedAt: string) => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        generatedAt,
        cards: [
          {
            id: "daily",
            title: "Daily portal",
            observedAt,
            status: "available",
            windows: [
              {
                id: "budget",
                label: "Budget",
                used: 1,
                limit: 10,
                remaining: 9,
                percentUsed: 10,
                percentRemaining: 90,
                unit: "USD",
                periodLabel: "month",
                resetsAt: null,
              },
            ],
          },
        ],
      }),
    );
  };
  const restoreHooks = setUsageDashboardTestHooks({
    allowCardFileRefresh: true,
    cardFileRefreshHardTimeoutMs: 2_000,
  });
  try {
    writeSnapshot(new Date(nowMs - 5 * 60_000).toISOString(), oldDataDate);
    const freshLocalSnapshot = await evaluateCardFileSource(
      {
        id: "old-cutoff-fresh-snapshot",
        title: "Old cutoff",
        kind: "card_file",
        file,
        refreshAfterSeconds: 3600,
        staleAfterSeconds: 21600,
      },
      nowIso,
    );
    assert.equal(
      freshLocalSnapshot[0].status,
      "available",
      "an old upstream placedAsOf date must not stale a freshly fetched local snapshot",
    );
    assert.equal(freshLocalSnapshot[0].refreshState, "idle");

    const staleGeneratedAt = new Date(nowMs - 8 * 3600_000).toISOString();
    writeSnapshot(staleGeneratedAt, staleGeneratedAt);
    const genuinelyStale = await evaluateCardFileSource(
      {
        id: "stale-generated-at",
        title: "Stale snapshot",
        kind: "card_file",
        file,
        refreshAfterSeconds: 3600,
        staleAfterSeconds: 21600,
      },
      nowIso,
    );
    assert.equal(genuinelyStale[0].status, "stale");
    assert.match(genuinelyStale[0].statusMessage ?? "", /数据截至/);

    writeSnapshot(new Date(nowMs - 60_000).toISOString(), oldDataDate);
    const busy = await evaluateCardFileSource(
      {
        id: "external-refresh-lock",
        title: "External refresh",
        kind: "card_file",
        file,
        refreshAfterSeconds: 3600,
        staleAfterSeconds: 21600,
        refreshCommand: [process.execPath, "-e", "process.exit(75)"],
        refreshWaitMs: 1_000,
      },
      nowIso,
      true,
    );
    assert.equal(busy[0].status, "available");
    assert.equal(busy[0].refreshState, "refreshing");
    assert.match(busy[0].statusMessage ?? "", /另一个助手刷新进程仍在运行/);

    const stillWaitingAt90Seconds = await evaluateCardFileSource(
      {
        id: "external-refresh-lock",
        title: "External refresh",
        kind: "card_file",
        file,
        refreshAfterSeconds: 3600,
        staleAfterSeconds: 21600,
        refreshCommand: [process.execPath, "-e", "process.exit(75)"],
        refreshWaitMs: 1_000,
      },
      new Date(nowMs + 90_000).toISOString(),
    );
    assert.equal(
      stillWaitingAt90Seconds[0].refreshState,
      "refreshing",
      "an external helper may outlive the short page wait and must not be falsely failed after 60 seconds",
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    writeSnapshot(new Date(nowMs + 5_000).toISOString(), new Date(nowMs).toISOString().slice(0, 10));
    const futureMtime = new Date(Date.now() + 2_000);
    fs.utimesSync(file, futureMtime, futureMtime);
    const settled = await evaluateCardFileSource(
      {
        id: "external-refresh-lock",
        title: "External refresh",
        kind: "card_file",
        file,
        refreshAfterSeconds: 3600,
        staleAfterSeconds: 21600,
        refreshCommand: [process.execPath, "-e", "process.exit(75)"],
        refreshWaitMs: 1_000,
      },
      new Date(nowMs + 5_000).toISOString(),
    );
    assert.equal(settled[0].status, "available");
    assert.equal(settled[0].refreshState, "idle");
  } finally {
    restoreHooks();
    clearUsageDashboardCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("usage dashboard surfaces card_file refresh-in-flight and terminal failure in overall completeness", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-card-file-dashboard-state-"));
  const file = path.join(tmp, "snapshot.json");
  const generatedAt = "2026-12-06T00:00:00.000Z";
  fs.writeFileSync(
    file,
    JSON.stringify({
      generatedAt,
      cards: [
        {
          id: "budget",
          title: "Budget",
          windows: [
            {
              id: "premium",
              label: "Premium",
              used: 20,
              limit: 100,
              remaining: 80,
              percentUsed: 20,
              percentRemaining: 80,
              unit: "%",
              periodLabel: null,
              resetsAt: null,
            },
          ],
          facts: [],
        },
      ],
    }),
  );
  const spec = {
    id: "portal-state",
    title: "Portal State",
    kind: "card_file" as const,
    file,
    refreshCommand: [process.execPath, "-e", "setTimeout(() => process.exit(7), 180)"],
    refreshWaitMs: 5,
  };
  const restoreHooks = setUsageDashboardTestHooks({
    now: () => Date.parse("2026-12-06T00:05:00.000Z"),
    allowCardFileRefresh: true,
    readConfiguredSources: () => [spec],
    cardFileRefreshHardTimeoutMs: 2_000,
  });
  try {
    const refreshing = await handleGetUsageDashboard(
      { forceRefresh: true, includeLocalTelemetry: false },
      { paseo: null },
    );
    assert.equal(refreshing.sourcesCompleteness, "partial");
    assert.equal(refreshing.sources[0].refreshState, "refreshing");
    assert.match(refreshing.pendingSourcesMessage ?? "", /后台刷新/);

    await new Promise((resolve) => setTimeout(resolve, 650));
    const failed = await handleGetUsageDashboard(
      { includeLocalTelemetry: false },
      { paseo: null },
    );
    assert.equal(failed.sourcesCompleteness, "stale");
    assert.equal(failed.sources[0].refreshState, "failed");
    assert.match(failed.pendingSourcesMessage ?? "", /退出码 7/);
  } finally {
    restoreHooks();
    clearUsageDashboardCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("usage dashboard ignores a stale/failed source after a richer visible card absorbs it", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-usage-absorbed-failure-"));
  const file = path.join(tmp, "snapshot.json");
  const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
  fs.writeFileSync(
    file,
    JSON.stringify({
      generatedAt: new Date(nowMs).toISOString(),
      cards: [
        {
          id: "copilot-enterprise",
          title: "Enterprise Copilot",
          provider: "copilot",
          absorbProviders: ["copilot"],
          observedAt: "2026-12-06",
          status: "available",
          windows: [
            {
              id: "premium",
              label: "Premium",
              used: 20,
              limit: 100,
              remaining: 80,
              percentUsed: 20,
              percentRemaining: 80,
              unit: "%",
              periodLabel: null,
              resetsAt: null,
            },
          ],
        },
      ],
    }),
  );
  let shouldFailHostUsage = false;
  const restoreHooks = setUsageDashboardTestHooks({
    now: () => nowMs,
    readConfiguredSources: () => [
      {
        id: "enterprise-portal",
        title: "Enterprise Portal",
        kind: "card_file",
        file,
        category: "enterprise_portal",
      },
    ],
    listPaseoUsage: async () =>
      shouldFailHostUsage
        ? Promise.reject(new Error("host quota provider failed"))
        : [
            {
              id: "copilot:default",
              sourceId: "copilot",
              providerId: "copilot",
              observedAt: new Date(nowMs).toISOString(),
              report: {
                status: "available",
                observedAt: new Date(nowMs).toISOString(),
                windows: [
                  {
                    id: "premium",
                    label: "Premium",
                    usedPct: 20,
                    remainingPct: 80,
                    durationSeconds: 2_592_000,
                    tone: "ok",
                  },
                ],
              },
            },
          ],
  });
  shouldFailHostUsage = false;
  try {
    const initial = await handleGetUsageDashboard(
      { includeLocalTelemetry: false, forceRefresh: true },
      { paseo: null },
    );
    assert.equal(initial.sourcesCompleteness, "complete");
    assert.equal(initial.sources.length, 1);
    shouldFailHostUsage = true;
    const snapshot = await handleGetUsageDashboard(
      { includeLocalTelemetry: false, forceRefresh: true },
      { paseo: null },
    );
    assert.equal(snapshot.sourcesCompleteness, "complete");
    assert.equal(snapshot.pendingSourcesMessage, null);
    assert.equal(snapshot.sources.length, 1);
    assert.equal(snapshot.sources[0].id, "enterprise-portal:copilot-enterprise");
    assert.equal(snapshot.sources[0].status, "available");
  } finally {
    restoreHooks();
    clearUsageDashboardCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mergeAndOrderSourceCards lets an absorbing card replace Paseo's built-in quota card and orders cards", () => {
  const card = (over: Partial<UsageSourceCard>): UsageSourceCard => ({
    id: "x",
    title: "X",
    subtitle: null,
    category: "allowance",
    provider: null,
    status: "available",
    statusLabel: "ok",
    statusMessage: null,
    observedAt: "2026-12-02T08:00:00.000Z",
    sourceLabel: "test",
    limitations: [],
    windows: [],
    facts: [],
    ...over,
  });
  const builtIn = card({
    id: "paseo-copilot:default",
    title: "GitHub Copilot",
    provider: "copilot",
    windows: [
      {
        id: "premium",
        label: "Premium",
        used: 30,
        limit: 300,
        remaining: 270,
        percentUsed: 10,
        percentRemaining: 90,
        unit: "requests",
        periodLabel: null,
        resetsAt: null,
        tone: "ok",
      },
    ],
  });
  const other = card({ id: "paseo-claude:default", title: "Claude", provider: "claude" });
  const gateway = card({ id: "gateway", title: "Gateway", category: "gateway_budget", order: 20 });
  const team = card({ id: "portal:team", title: "Team", order: 19 });
  const gemini = card({ id: "portal:gemini", title: "Gemini", order: 15 });
  const budget = card({
    id: "portal:budget",
    title: "Budget",
    absorbProviders: ["copilot"],
    order: 10,
    facts: [{ id: "used", label: "Used", value: "30" }],
  });

  const merged = mergeAndOrderSourceCards([builtIn, other, team, gateway, gemini, budget]);
  assert.deepEqual(
    merged.map((c) => c.id),
    ["portal:budget", "portal:gemini", "portal:team", "gateway", "paseo-claude:default"],
    "absorbed card disappears; ordered cards first, unordered keep their relative order",
  );
  assert.deepEqual(merged[0].facts, budget.facts, "absorber keeps its own figures only");

  for (const status of ["error", "expired_auth", "sso_required"] as const) {
    const fallback = mergeAndOrderSourceCards([builtIn, { ...budget, status }]);
    assert.ok(
      fallback.some((c) => c.id === "paseo-copilot:default"),
      `built-in card stays when the absorber is ${status}`,
    );
  }

  for (const status of ["available", "stale", "partial"] as const) {
    const emptyAbsorber = card({
      ...budget,
      status,
      windows: [],
      facts: [],
      breakdowns: [],
    });
    const fallback = mergeAndOrderSourceCards([builtIn, emptyAbsorber]);
    assert.ok(
      fallback.some((c) => c.id === "paseo-copilot:default"),
      `built-in card stays when a ${status} absorber has no usable data`,
    );
  }
});

test("resolveSessionPinState keeps local overrides authoritative and imports VS Code pins for details", () => {
  const resource = "ahp-session:/pin-parity";
  const emptyState: NonNullable<Parameters<typeof resolveSessionPinState>[1]> = {
    version: 1,
    lastComposerSelection: null,
    thinkingByModel: {},
    readingPositions: {},
    pinStateOverrides: {},
  };
  const localPinned: NonNullable<Parameters<typeof resolveSessionPinState>[1]> = {
    ...emptyState,
    pinStateOverrides: {
      [resource]: {
        isPinned: true,
        updatedAt: "2026-12-04T12:00:00Z",
      },
    },
  };
  const localUnpinned: NonNullable<Parameters<typeof resolveSessionPinState>[1]> = {
    ...emptyState,
    pinStateOverrides: {
      [resource]: {
        isPinned: false,
        updatedAt: "2026-12-04T12:00:00Z",
      },
    },
  };
  const hostSyncedPinned: NonNullable<Parameters<typeof resolveSessionPinState>[1]> = {
    ...emptyState,
    pinStateOverrides: {
      [resource]: {
        isPinned: true,
        hostSynced: true,
        hostAcked: false,
        updatedAt: "2026-12-04T12:00:00Z",
      },
    },
  };

  assert.deepEqual(resolveSessionPinState(resource, emptyState, new Set([resource])), {
    isPinned: true,
    pinSource: "vscode",
  });
  assert.deepEqual(resolveSessionPinState(resource, localUnpinned, new Set([resource])), {
    isPinned: false,
    pinSource: "local",
  });
  assert.deepEqual(resolveSessionPinState(resource, localPinned, new Set()), {
    isPinned: true,
    pinSource: "local",
  });
  assert.deepEqual(resolveSessionPinState(resource, hostSyncedPinned, new Set()), {
    isPinned: true,
    pinSource: "vscode",
  });
});

test("live list and detail subscriptions detect cross-process pin-file changes without a daemon RPC", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-pin-sync-"));
  const entriesDir = path.join(tmp, "entries");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const sessionUri = "ahp-session:/pin-external-sync";
  const chatUri = "ahp-chat:/pin-external-sync-chat";
  const newerSessionUri = "ahp-session:/pin-external-sync-newer";
  const newerChatUri = "ahp-chat:/pin-external-sync-newer-chat";
  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-pin-sync-${process.pid}-${Date.now()}`
      : path.join(tmp, "pin-sync.sock");
  const token = "pin-sync-token";
  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "pin-sync-instance",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
    "utf8",
  );

  const server = createMockAhpServer(token, (api) => {
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (msg.method === "initialize") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "1.2.0", serverSeq: 1, snapshots: [] },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: newerSessionUri,
                  defaultChat: newerChatUri,
                  provider: "copilotcli",
                  title: "Newer unpinned",
                  status: SessionStatus.Idle | SessionStatus.IsRead,
                  modifiedAt: "2026-12-04T13:00:00Z",
                  workingDirectories: [],
                  chats: [
                    {
                      resource: newerChatUri,
                      title: "Main",
                      status: SessionStatus.Idle | SessionStatus.IsRead,
                    },
                  ],
                },
                {
                  resource: sessionUri,
                  defaultChat: chatUri,
                  provider: "copilotcli",
                  title: "External pin sync",
                  status: SessionStatus.Idle | SessionStatus.IsRead,
                  modifiedAt: "2026-12-04T12:00:00Z",
                  workingDirectories: [],
                  chats: [
                    {
                      resource: chatUri,
                      title: "Main",
                      status: SessionStatus.Idle | SessionStatus.IsRead,
                    },
                  ],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const channel = String(msg.params?.channel || "");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              snapshot: {
                resource: channel,
                fromSeq: 1,
                state:
                  channel === sessionUri
                    ? {
                        title: "External pin sync",
                        status: SessionStatus.Idle | SessionStatus.IsRead,
                        defaultChat: chatUri,
                        chats: [
                          {
                            resource: chatUri,
                            title: "Main",
                            status: SessionStatus.Idle | SessionStatus.IsRead,
                          },
                        ],
                      }
                    : { modifiedAt: "2026-12-04T12:00:00Z", status: SessionStatus.Idle, turns: [] },
              },
            },
          }),
        );
      }
    };
  });

  const listEvents: SessionsWatchEvent[] = [];
  const detailEvents: ChatWatchEvent[] = [];
  const listAbort = new AbortController();
  const detailAbort = new AbortController();
  const waitUntil = async (predicate: () => boolean, timeoutMs = 3_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(predicate(), "timed out waiting for live pin synchronization");
  };

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  let listPromise: Promise<void> | null = null;
  let detailPromise: Promise<void> | null = null;
  try {
    listPromise = handleSessionsWatch(
      {},
      {
        paseo: {} as never,
        signal: listAbort.signal,
        push: async (event) => {
          listEvents.push(SessionsWatchEventSchema.parse(event));
        },
      },
      { endpointOptions: { entriesDir }, pinSyncTickMs: 20 },
    );
    detailPromise = handleChatWatch(
      { sessionUri, chatUri, maxTurns: 5 },
      {
        paseo: {} as never,
        signal: detailAbort.signal,
        push: async (event) => {
          detailEvents.push(ChatWatchEventSchema.parse(event));
        },
      },
      { endpointOptions: { entriesDir }, pinSyncTickMs: 20 },
    );
    await waitUntil(
      () =>
        listEvents.some((event) => event.type === "snapshot") &&
        detailEvents.some((event) => event.type === "snapshot"),
    );
    const initialList = listEvents.filter((event) => event.type === "snapshot").at(-1);
    const initialDetail = detailEvents.filter((event) => event.type === "snapshot").at(-1);
    assert.equal(
      initialList?.type === "snapshot" ? initialList.sessions[0]?.resource : undefined,
      newerSessionUri,
      "Paseo list snapshots must begin in host recency order",
    );
    assert.equal(
      initialList?.type === "snapshot"
        ? initialList.sessions.find((session) => session.resource === sessionUri)?.isPinned
        : undefined,
      false,
    );
    assert.equal(initialDetail?.type === "snapshot" ? initialDetail.detail.isPinned : undefined, false);

    fs.writeFileSync(
      path.join(stateDir, "ui-state.json"),
      JSON.stringify({
        version: 1,
        lastComposerSelection: null,
        thinkingByModel: {},
        readingPositions: {},
        pinStateOverrides: {
          [sessionUri]: {
            isPinned: true,
            updatedAt: "2026-12-04T12:00:01Z",
          },
        },
      }),
      "utf8",
    );

    await waitUntil(() => {
      const latestList = listEvents.filter((event) => event.type === "snapshot").at(-1);
      const latestDetail = detailEvents.filter((event) => event.type === "snapshot").at(-1);
      const pinned = latestList?.type === "snapshot"
        ? latestList.sessions.find((session) => session.resource === sessionUri)
        : undefined;
      return (
        latestList?.type === "snapshot" &&
        latestList.sessions[0]?.resource === newerSessionUri &&
        pinned?.isPinned === true &&
        pinned?.pinSource === "local" &&
        latestDetail?.type === "snapshot" &&
        latestDetail.detail.isPinned === true &&
        latestDetail.detail.pinSource === "local"
      );
    });
    const oneShotList = await handleListSessions({}, { entriesDir });
    assert.equal(
      oneShotList.sessions[0]?.resource,
      newerSessionUri,
      "Paseo one-shot list must not promote a locally pinned older session",
    );
    assert.equal(
      oneShotList.sessions.find((session) => session.resource === sessionUri)?.isPinned,
      true,
      "one-shot list must retain the synchronized pin marker without sorting by it",
    );
  } finally {
    listAbort.abort();
    detailAbort.abort();
    closeAllActiveSubscriptions();
    await Promise.all([listPromise, detailPromise].filter((p): p is Promise<void> => p !== null));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleChatWatch immediately publishes 1st and 2nd queued follow-ups from handleSendFollowUp without cross-connection echo, resists stale resync, deduplicates late AHP echo, and isolates peer chats", async () => {
  clearServerDedupeState();
  clearHealthMonitorState();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-watch-pending-sync-"));
  const entriesDir = path.join(tmp, "endpoints");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const pipePath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\vsc-pending-watch-${process.pid}-${Date.now()}`
      : path.join(tmp, "pending-watch.sock");
  const token = "pending-watch-token";
  const sessionUri = "ahp-session:/pending-watch-s1";
  const mainChatUri = "ahp-chat:/pending-watch-c1";
  const peerChatUri = "ahp-chat:/pending-watch-c2";

  fs.writeFileSync(
    path.join(entriesDir, "ep.json"),
    JSON.stringify({
      schemaVersion: 2,
      type: "editor",
      pid: process.pid,
      instanceId: "pending-watch-instance",
      protocolVersion: "1.2.0",
      connectionToken: token,
      endpoint: { type: "socket", path: pipePath },
    }),
    "utf8",
  );

  const queuedByChat: Record<string, Array<{ id: string; kind: string; message: Record<string, unknown> }>> = {
    [mainChatUri]: [],
    [peerChatUri]: [],
  };
  const watchConn: { api: { sendText: (s: string) => void } | null } = { api: null };
  let serverSeq = 10;

  const server = createMockAhpServer(token, (api) => {
    let connClientId = "";
    api.onText = (raw) => {
      const msg = JSON.parse(raw) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (msg.method === "initialize") {
        connClientId = String(msg.params?.clientId || "");
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "1.2.0",
              serverSeq,
              snapshots: [
                {
                  resource: ROOT_CHANNEL,
                  fromSeq: 1,
                  state: {
                    agents: [
                      {
                        provider: "copilotcli",
                        models: [{ id: "claude-opus-4.5", name: "Claude Opus 4.6" }],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        );
      } else if (msg.method === "listSessions") {
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              items: [
                {
                  resource: sessionUri,
                  defaultChat: mainChatUri,
                  provider: "copilotcli",
                  title: "Pending Queue Live Sync",
                  status: SessionStatus.InProgress | SessionStatus.IsRead,
                  modifiedAt: "2026-12-09T10:00:00Z",
                  workingDirectories: [],
                  chats: [
                    {
                      resource: mainChatUri,
                      title: "Main",
                      status: SessionStatus.InProgress | SessionStatus.IsRead,
                    },
                    {
                      resource: peerChatUri,
                      title: "Peer",
                      status: SessionStatus.InProgress | SessionStatus.IsRead,
                    },
                  ],
                },
              ],
            },
          }),
        );
      } else if (msg.method === "subscribe") {
        const channel = String(msg.params?.channel || "");
        const view = msg.params?.view as { turns?: number } | undefined;
        if (channel === mainChatUri && view?.turns === 5 && !watchConn.api) {
          watchConn.api = api;
        }
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              snapshot: {
                resource: channel,
                fromSeq: 1,
                serverSeq,
                state:
                  channel === sessionUri
                    ? {
                        title: "Pending Queue Live Sync",
                        status: SessionStatus.InProgress | SessionStatus.IsRead,
                        defaultChat: mainChatUri,
                        chats: [
                          {
                            resource: mainChatUri,
                            title: "Main",
                            status: SessionStatus.InProgress | SessionStatus.IsRead,
                          },
                          {
                            resource: peerChatUri,
                            title: "Peer",
                            status: SessionStatus.InProgress | SessionStatus.IsRead,
                          },
                        ],
                      }
                    : {
                        modifiedAt: "2026-12-09T10:00:00Z",
                        status: SessionStatus.InProgress,
                        activeTurn: {
                          id: "turn-running-1",
                          startedAt: "2026-12-09T09:59:00Z",
                          message: { text: "running", model: { id: "claude-opus-4.5" } },
                          responseParts: [],
                        },
                        turns: [],
                        queuedMessages: [...(queuedByChat[channel] ?? [])],
                      },
              },
            },
          }),
        );
      } else if (msg.method === "dispatchAction") {
        const channel = String(msg.params?.channel || "");
        const action = (msg.params?.action ?? {}) as Record<string, unknown>;
        const clientSeq = msg.params?.clientSeq;
        serverSeq += 1;
        if (action.type === ActionType.ChatPendingMessageSet) {
          const list = queuedByChat[channel] ?? (queuedByChat[channel] = []);
          const item = {
            id: String(action.id || ""),
            kind: String(action.kind || "queued"),
            message: (action.message ?? {}) as Record<string, unknown>,
          };
          const idx = list.findIndex((x) => x.id === item.id);
          if (idx >= 0) list[idx] = item;
          else list.push(item);
        } else if (action.type === ActionType.ChatPendingMessageRemoved) {
          const list = queuedByChat[channel] ?? [];
          queuedByChat[channel] = list.filter((x) => x.id !== String(action.id || ""));
        }
        // Echo ONLY back to the dispatching connection (deliberately withholding cross-connection broadcast to `watchApi`!)
        api.sendText(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "action",
            params: {
              channel,
              action,
              serverSeq,
              origin: { clientId: connClientId, clientSeq },
            },
          }),
        );
      }
    };
  });

  const detailEvents: ChatWatchEvent[] = [];
  const detailAbort = new AbortController();
  const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(predicate(), "timed out waiting for live pending snapshot");
  };

  await new Promise<void>((resolve) => server.listen(pipePath, resolve));
  let detailPromise: Promise<void> | null = null;
  try {
    detailPromise = handleChatWatch(
      { sessionUri, chatUri: mainChatUri, maxTurns: 5 },
      {
        paseo: {} as never,
        signal: detailAbort.signal,
        push: async (event) => {
          detailEvents.push(ChatWatchEventSchema.parse(event));
        },
      },
      { endpointOptions: { entriesDir } },
    );
    await waitUntil(() => detailEvents.some((ev) => ev.type === "snapshot"));

    // 1. Queue first follow-up ("请继续")
    const res1 = await handleSendFollowUp(
      {
        requestId: "req-watch-q1",
        sessionUri,
        chatUri: mainChatUri,
        prompt: "请继续",
        mode: "queue",
      },
      { entriesDir },
    );
    assert.equal(res1.mode, "queued");
    assert.ok(res1.pendingId);

    await waitUntil(() => {
      const latest = detailEvents.filter((e) => e.type === "snapshot").at(-1);
      return latest?.type === "snapshot" && (latest.detail.pendingMessages?.length ?? 0) === 1;
    });

    // 2. Queue second follow-up with the EXACT SAME TEXT ("请继续")
    const res2 = await handleSendFollowUp(
      {
        requestId: "req-watch-q2",
        sessionUri,
        chatUri: mainChatUri,
        prompt: "请继续",
        mode: "queue",
      },
      { entriesDir },
    );
    assert.equal(res2.mode, "queued");
    assert.ok(res2.pendingId);
    assert.notEqual(res1.pendingId, res2.pendingId);

    await waitUntil(() => {
      const latest = detailEvents.filter((e) => e.type === "snapshot").at(-1);
      return latest?.type === "snapshot" && (latest.detail.pendingMessages?.length ?? 0) === 2;
    });

    const afterSecond = detailEvents.filter((e) => e.type === "snapshot").at(-1);
    assert.ok(afterSecond?.type === "snapshot");
    const snapSeqs = detailEvents
      .filter((e): e is Extract<ChatWatchEvent, { type: "snapshot" }> => e.type === "snapshot")
      .map((e) => e.snapshotSeq);
    assert.ok(
      snapSeqs.every((seq, idx) => typeof seq === "number" && (idx === 0 || seq > (snapSeqs[idx - 1] ?? 0))),
      `handleChatWatch snapshotSeq must be strictly monotonic: ${JSON.stringify(snapSeqs)}`,
    );
    assert.deepEqual(
      (afterSecond.detail.pendingMessages ?? []).map((pm) => ({ id: pm.id, text: pm.text })),
      [
        { id: res1.pendingId, text: "请继续" },
        { id: res2.pendingId, text: "请继续" },
      ],
    );

    // 3. Peer chat follow-up must NOT leak into main chat's watch stream
    await handleSendFollowUp(
      {
        requestId: "req-watch-peer",
        sessionUri,
        chatUri: peerChatUri,
        prompt: "peer only",
        mode: "queue",
      },
      { entriesDir },
    );
    await new Promise((r) => setTimeout(r, 40));
    const afterPeer = detailEvents.filter((e) => e.type === "snapshot").at(-1);
    assert.equal(
      afterPeer?.type === "snapshot" ? (afterPeer.detail.pendingMessages?.length ?? 0) : -1,
      2,
      "peer chat queued follow-up must not contaminate main chat watch stream",
    );

    // 4. Late cross-connection AHP echo of both items must be 100% deduplicated (still 2 items)
    const countBeforeEcho = detailEvents.length;
    for (const pm of [res1, res2]) {
      serverSeq += 1;
      watchConn.api?.sendText(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "action",
          params: {
            channel: mainChatUri,
            serverSeq,
            action: {
              type: ActionType.ChatPendingMessageSet,
              id: pm.pendingId,
              kind: "queued",
              message: { text: "请继续", model: { id: pm.model } },
            },
          },
        }),
      );
    }
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(detailEvents.length, countBeforeEcho, "duplicate late AHP echo must not emit redundant snapshot");

    // 5. Removing item #1 via handleRemovePendingMessage immediately updates watch stream to 1 item
    const rmRes = await handleRemovePendingMessage(
      {
        requestId: "req-watch-rm1",
        sessionUri,
        chatUri: mainChatUri,
        id: res1.pendingId!,
        kind: "queued",
      },
      { entriesDir },
    );
    assert.equal(rmRes.removed, true);
    await waitUntil(() => {
      const latest = detailEvents.filter((e) => e.type === "snapshot").at(-1);
      return latest?.type === "snapshot" && (latest.detail.pendingMessages?.length ?? 0) === 1;
    });
    const afterRm = detailEvents.filter((e) => e.type === "snapshot").at(-1);
    assert.deepEqual(
      afterRm?.type === "snapshot" ? (afterRm.detail.pendingMessages ?? []).map((pm) => pm.id) : [],
      [res2.pendingId],
    );
  } finally {
    detailAbort.abort();
    closeAllActiveSubscriptions();
    if (detailPromise) await detailPromise;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("draft read hardening: UTF-8 BOM, malformed inputDrafts normalization, multi-session read isolation, and fail-closed truncated/corrupt files", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-draft-read-hardening-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  try {
    const uriA = "ahp-session:/draft-hardening-a";
    const uriB = "ahp-session:/draft-hardening-b";

    // 1. UTF-8 BOM + malformed nested inputDrafts (`selected: null`, array inputDrafts on sibling,
    //    and prototype-key entry) must read cleanly and satisfy strict RPC output Zod schema.
    const rawFile = `\uFEFF${JSON.stringify({
      [uriA]: {
        sessionUri: uriA,
        prompt: "带 BOM 的权威草稿",
        model: null,
        thinking: null,
        inputDrafts: {
          req1: {
            q1: { selected: null, text: "保留回答", selectedMany: ["opt1", 123] },
            __proto__: { text: "bad" },
          },
          reqBad: "not-an-object",
        },
        conflictSnapshots: [
          {
            id: "snap-1",
            prompt: "冲突快照",
            model: null,
            thinking: null,
            inputDrafts: [],
            savedAt: "2026-12-09T10:00:00.000Z",
          },
        ],
        revision: 4,
        updatedAt: "2026-12-09T10:00:00.000Z",
      },
      [uriB]: {
        sessionUri: uriB,
        prompt: "另一会话草稿",
        model: null,
        thinking: null,
        inputDrafts: [],
        revision: 2,
        updatedAt: "2026-12-09T10:01:00.000Z",
      },
    })}`;
    fs.writeFileSync(getChatDraftsPath(), rawFile, "utf8");

    const outA = getChatDraftRpc.output.parse(await handleGetChatDraft({ sessionUri: uriA }));
    assert.equal(outA.draft?.prompt, "带 BOM 的权威草稿");
    assert.equal(outA.currentRevision, 4);
    assert.equal(outA.draft?.inputDrafts?.req1?.q1?.text, "保留回答");
    assert.deepEqual(outA.draft?.inputDrafts?.req1?.q1?.selectedMany, ["opt1"]);
    assert.equal(outA.draft?.inputDrafts?.req1?.q1?.selected, undefined);
    assert.equal(outA.draft?.conflictSnapshots?.[0]?.inputDrafts, undefined);

    const outB = getChatDraftRpc.output.parse(await handleGetChatDraft({ sessionUri: uriB }));
    assert.equal(outB.draft?.prompt, "另一会话草稿");
    assert.equal(outB.draft?.inputDrafts, undefined);

    // 2. Transient filesystem lock (`EBUSY` on read, `EPERM` on atomic rename) recovers
    //    transparently via bounded server retry without surfacing DRAFT_STORAGE_ERROR.
    let readFaults = 0;
    let renameFaults = 0;
    const restoreFs = setDraftStorageFsForTests({
      readFileSync(fp, enc) {
        if (fp === getChatDraftsPath() && readFaults < 2) {
          readFaults += 1;
          const err = new Error("resource busy or locked") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        return fs.readFileSync(fp, enc);
      },
      renameSync(oldPath, newPath) {
        if (newPath === getChatDraftsPath() && renameFaults < 2) {
          renameFaults += 1;
          const err = new Error("operation not permitted") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        }
        return fs.renameSync(oldPath, newPath);
      },
    });
    try {
      const recovered = await handleGetChatDraft({ sessionUri: uriA });
      assert.equal(readFaults, 2, "read should retry past transient EBUSY locks");
      assert.equal(recovered.draft?.prompt, "带 BOM 的权威草稿");

      const saveRes = await handleSaveChatDraft({
        sessionUri: uriA,
        draft: {
          sessionUri: uriA,
          prompt: "锁恢复后写入成功",
          model: null,
          thinking: null,
          revision: 5,
          clientId: "client-lock-test",
          updatedAt: "2026-12-09T10:02:00.000Z",
        },
        expectedRevision: 4,
      });
      assert.equal(renameFaults, 2, "atomic rename should retry past transient EPERM locks");
      assert.equal(saveRes.saved, true);
      assert.equal(saveRes.currentRevision, 5);
    } finally {
      restoreFs();
    }

    // 3. Persistent EACCES failure after retries fails closed without touching disk
    const snapshotBeforeEacces = fs.readFileSync(getChatDraftsPath(), "utf8");
    const restoreEacces = setDraftStorageFsForTests({
      readFileSync(fp, enc) {
        if (fp === getChatDraftsPath()) {
          const err = new Error("permission denied") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
        return fs.readFileSync(fp, enc);
      },
    });
    try {
      await assert.rejects(
        () => handleGetChatDraft({ sessionUri: uriA }),
        (err: unknown) => err instanceof BridgeError && err.code === "DRAFT_STORAGE_ERROR" && /EACCES/.test(err.message),
      );
    } finally {
      restoreEacces();
    }
    assert.equal(fs.readFileSync(getChatDraftsPath(), "utf8"), snapshotBeforeEacces);

    // 4. 0-byte truncated file and non-object JSON must fail closed without overwriting disk
    fs.writeFileSync(getChatDraftsPath(), "", "utf8");
    await assert.rejects(
      () => handleGetChatDraft({ sessionUri: uriA }),
      (err: unknown) => err instanceof BridgeError && err.code === "DRAFT_STORAGE_ERROR",
    );
    assert.equal(fs.readFileSync(getChatDraftsPath(), "utf8"), "");

    fs.writeFileSync(getChatDraftsPath(), "[]", "utf8");
    await assert.rejects(
      () => handleGetChatDraft({ sessionUri: uriA }),
      (err: unknown) => err instanceof BridgeError && err.code === "DRAFT_STORAGE_ERROR" && /invalid structure/i.test(err.message),
    );
    assert.equal(fs.readFileSync(getChatDraftsPath(), "utf8"), "[]");
  } finally {
    clearServerDedupeState();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
