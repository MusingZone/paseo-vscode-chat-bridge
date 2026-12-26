import type { AhpChatSummary, AhpClient, AhpModelEntry, AhpSessionSummary, EndpointEntry, ProtocolVersionCheck } from './protocol.js';
import type { NormalizedTurn, TurnThinkingSource } from './format.js';

export function applySentTurnSelectionProvenance(
  sessionUri: string,
  turn: NormalizedTurn,
  chatUri?: string | null,
): NormalizedTurn;

export interface BridgeConnectionContext {
  codeVersion: { version: string; commit: string; arch: string } | null;
  endpoint: EndpointEntry;
  versionCheck: ProtocolVersionCheck;
  client: AhpClient | null;
  fallback: boolean;
}

export interface SerializedSessionSummary {
  index: number;
  resource: string;
  defaultChat: string | null;
  title: string;
  provider?: string;
  status?: number;
  statusLabel: string;
  active: boolean;
  isRead?: boolean;
  isArchived?: boolean;
  isPinned?: boolean;
  pinSource?: 'local' | 'vscode' | null;
  folder: string;
  folderName: string | null;
  workspaceless: boolean;
  workingDirectories: string[];
  chatCount: number;
  chats: AhpChatSummary[];
  model: string | null;
  modelSource?: 'stored';
  external: boolean;
  createdAt?: string;
  modifiedAt?: string;
  contentActivityAt?: string | null;
}

export function enrichSessionSummaryModels(
  sessions: SerializedSessionSummary[],
  opts?: {
    dbPath?: string;
    allowPythonFallback?: boolean;
    rowsBySession?: ReadonlyMap<string, readonly {
      chatUri: string;
      chatOrder: number | null;
      parentChat: string | null;
      modelId: string | null;
    }[]>;
  },
): Promise<SerializedSessionSummary[]>;

export interface BridgeSessionListResult {
  codeVersion: string | null;
  protocolVersion: string;
  fallback: boolean;
  versionWarning: string | null;
  count: number;
  totalCount: number;
  sessions: SerializedSessionSummary[];
  rawShown: AhpSessionSummary[];
}

export interface InputNeededRecord {
  id?: string;
  kind: string;
  chat?: string | null;
  turnId?: string | null;
  toolCall?: {
    toolCallId?: string;
    displayName?: string;
    toolName?: string;
    status?: string;
    invocationMessage?: unknown;
    confirmationTitle?: unknown;
    toolInput?: unknown;
    options?: Array<{ id?: string; label?: string; description?: string; kind?: string }>;
    [key: string]: unknown;
  };
  request?: {
    id?: string;
    title?: string;
    message?: string;
    url?: string;
    questions?: Array<{
      id?: string;
      kind?: string;
      title?: string;
      message?: string;
      required?: boolean;
      allowFreeformInput?: boolean;
      options?: Array<{ id?: string; label?: string; description?: string }>;
      defaultValue?: string | number | boolean;
      [key: string]: unknown;
    }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface PendingMessageRecord {
  id: string;
  kind: 'steering' | 'queued';
  text: string;
  model: string | null;
  thinking: string | null;
}

export interface BackgroundWorkRecord {
  id: string;
  kind: string;
  label: string | null;
  command: string | null;
  startedAt: string | null;
  shellId: string | null;
  attachment: string | null;
}

export interface ActiveClientSummary {
  clientId: string;
  toolsCount: number;
}

export interface BridgeSessionDetail {
  resource: string;
  defaultChat?: string | null;
  chatUri: string | null;
  title: string;
  provider?: string;
  status?: number;
  statusLabel: string;
  isArchived?: boolean;
  folder: string;
  workspaceless: boolean;
  model: string | null;
  thinking?: string | null;
  thinkingSource?: TurnThinkingSource;
  modifiedAt?: string;
  sessionModifiedAt?: string | null;
  createdAt?: string;
  chats: AhpChatSummary[];
  activeClients?: ActiveClientSummary[];
  inputNeeded: InputNeededRecord[];
  pendingMessages?: PendingMessageRecord[];
  backgroundWork?: BackgroundWorkRecord[];
  turns: NormalizedTurn[];
  totalTurns?: number;
  turnOffset?: number;
  historyHasMore?: boolean;
  historyLoadError?: string | null;
  source: string;
  isPinned?: boolean;
  pinSource?: 'local' | 'vscode' | null;
}

export interface BridgeSessionDetailResult {
  detail: BridgeSessionDetail;
  sessions?: SerializedSessionSummary[];
  fallback: boolean;
  versionWarning: string | null;
}

export interface BridgeModelsResult {
  provider: string;
  defaultModel: string | null;
  defaultModelConfigured?: boolean;
  recommendedDefaultModel?: string | null;
  defaultThinking: string | null;
  blockedModels?: string[];
  models: AhpModelEntry[];
}

export interface BridgeFolderEntry {
  name: string;
  path: string;
  lastModified?: string;
  sessionCount: number;
}

export interface CreateBridgeChatResult {
  title: string;
  resource: string;
  chatUri: string;
  provider: string;
  model: string;
  modelId: string;
  thinking: string | null;
  workspaceless: boolean;
  folder: string;
  folderUri: string | null;
  logsCommand: string;
  openCommand: string;
}

export interface AnswerBridgeInputResult {
  resource: string;
  chatUri: string;
  title: string;
  requestId: string;
  response: 'accept' | 'decline' | 'cancel';
  answers: Record<string, unknown> | null;
}

export interface ConfirmBridgeToolCallResult {
  resource: string;
  chatUri: string;
  title: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  approved: boolean;
  isResultConfirmation: boolean;
  selectedOptionId: string | null;
}

export interface SendBridgeFollowUpResult {
  resource: string;
  chatUri: string;
  isDefaultChat?: boolean;
  turnId: string;
  pendingId: string | null;
  mode: 'turn' | 'steering' | 'queued';
  title: string;
  model: string;
  thinking: string | null;
  reconciled?: boolean;
}

export interface UpdatePendingMessageResult {
  resource: string;
  chatUri: string;
  id: string;
  kind: 'steering' | 'queued';
  text: string;
  model: string | null;
  thinking: string | null;
  title: string;
}

export interface RemovePendingMessageResult {
  resource: string;
  chatUri: string;
  id: string;
  kind: 'steering' | 'queued';
  title: string;
  removed: boolean;
  status: 'removed' | 'already_consumed' | 'content_mismatch';
}

export interface ReleaseActiveClientResult {
  resource: string;
  title: string;
  clientId: string;
}

export interface StopBridgeChatResult {
  resource: string;
  title: string;
  cancelled: number;
  fallback: boolean;
  versionWarning: string | null;
  fallbackMessage?: string;
}

export function connectWithVersionCheck(opts?: {
  requireKnownForWrite?: boolean;
  initialSubscriptions?: string[];
  endpointOptions?: Record<string, unknown>;
  includeCodeVersion?: boolean;
}): Promise<BridgeConnectionContext>;

export function serializeSessionSummary(
  session: AhpSessionSummary,
  index?: number,
  uiState?: unknown,
  opts?: { authoritativeHost?: boolean },
): SerializedSessionSummary;

export function fetchBridgeSessions(opts?: {
  active?: boolean;
  unread?: boolean;
  archived?: boolean;
  includeArchived?: boolean;
  cwd?: string;
  limit?: number;
  all?: boolean;
  updateLastLs?: boolean;
  prioritizePinned?: boolean;
  includeContentActivity?: boolean;
  endpointOptions?: Record<string, unknown>;
}): Promise<BridgeSessionListResult>;

export function fetchSessionDetail(
  ref: string,
  opts?: { turns?: number; chat?: string; endpointOptions?: Record<string, unknown> }
): Promise<BridgeSessionDetailResult>;

export function extractCurrentSessionModelSelection(
  sessionState: unknown,
  chatUri: string,
): { id: string; config?: Record<string, unknown> } | null;

export function extractModelSelectionThinking(
  modelSelection: { config?: Record<string, unknown> } | null | undefined,
): string | null;

export function extractModelSelectionThinkingSource(
  modelSelection: { config?: Record<string, unknown> } | null | undefined,
): 'explicit' | 'default' | 'host_unexposed';

export function fetchEligibleModels(opts?: {
  provider?: string;
  endpointOptions?: Record<string, unknown>;
}): Promise<BridgeModelsResult>;

export function fetchKnownFolders(opts?: {
  endpointOptions?: Record<string, unknown>;
}): Promise<BridgeFolderEntry[]>;

export function collectPendingInputs(
  sessState: Record<string, unknown> | null | undefined,
  chatState: Record<string, unknown> | null | undefined,
  fallbackChatUri?: string | null
): InputNeededRecord[];

export function createBridgeChat(opts: {
  cwd?: string | null;
  workspaceless?: boolean;
  noFolder?: boolean;
  allowWorktree?: boolean;
  prompt?: string;
  promptFile?: string;
  title?: string;
  model?: string;
  thinking?: string | null;
  thinkingExplicit?: boolean;
  attachments?: Array<{
    id: string;
    displayName: string;
    path: string;
    mimeType: string;
    sizeBytes: number;
    dataBase64: string;
  }>;
  provider?: string;
  endpointOptions?: Record<string, unknown>;
}): Promise<CreateBridgeChatResult>;

export function answerBridgeInput(
  ref: string,
  opts: {
    requestId?: string;
    response?: 'accept' | 'decline' | 'cancel';
    answer?: unknown;
    answers?: Record<string, unknown>;
    chat?: string;
    endpointOptions?: Record<string, unknown>;
  }
): Promise<AnswerBridgeInputResult>;

export function confirmBridgeToolCall(
  ref: string,
  opts: {
    toolCallId?: string;
    turnId?: string;
    approved: boolean;
    isResultConfirmation?: boolean;
    selectedOptionId?: string | null;
    reason?: string;
    reasonMessage?: string | null;
    chat?: string;
    endpointOptions?: Record<string, unknown>;
  }
): Promise<ConfirmBridgeToolCallResult>;

export function extractPendingMessages(chatState: Record<string, unknown> | null | undefined): PendingMessageRecord[];
export function extractBackgroundWork(chatState: Record<string, unknown> | null | undefined): BackgroundWorkRecord[];

export function sendBridgeFollowUp(
  ref: string,
  opts: {
    prompt?: string;
    promptFile?: string;
    model?: string;
    thinking?: string | null;
    thinkingExplicit?: boolean;
    attachments?: Array<{
      id: string;
      displayName: string;
      path: string;
      mimeType: string;
      sizeBytes: number;
      dataBase64: string;
    }>;
    chat?: string;
    mode?: 'send' | 'steer' | 'queue';
    steer?: boolean;
    queue?: boolean;
    turnId?: string;
    pendingId?: string;
    endpointOptions?: Record<string, unknown>;
  }
): Promise<SendBridgeFollowUpResult>;

export function updateBridgePendingMessage(
  ref: string,
  opts: {
    id: string;
    kind?: 'steering' | 'queued';
    prompt?: string;
    promptFile?: string;
    model?: string;
    thinking?: string | null;
    chat?: string;
    endpointOptions?: Record<string, unknown>;
  }
): Promise<UpdatePendingMessageResult>;

export function removeBridgePendingMessage(
  ref: string,
  opts: {
    id: string;
    kind?: 'steering' | 'queued';
    expectedTextHash?: string;
    chat?: string;
    endpointOptions?: Record<string, unknown>;
  }
): Promise<RemovePendingMessageResult>;

export function releaseBridgeActiveClient(
  ref: string,
  opts: {
    clientId: string;
    endpointOptions?: Record<string, unknown>;
  }
): Promise<ReleaseActiveClientResult>;

export function stopBridgeChat(
  ref: string,
  opts?: { chat?: string; endpointOptions?: Record<string, unknown> }
): Promise<StopBridgeChatResult>;

export interface SetBridgeSessionReadResult {
  ok: boolean;
  resource: string;
  isRead: boolean;
  hostSynced: boolean;
  fallbackPersisted: boolean;
}

export function setBridgeSessionRead(
  ref: string,
  isRead: boolean,
  opts?: { hostModifiedAt?: string | null; endpointOptions?: Record<string, unknown> }
): Promise<SetBridgeSessionReadResult>;

export interface SetBridgeSessionTitleResult {
  ok: boolean;
  resource: string;
  title: string;
  hostSynced: boolean;
}

export interface SetBridgeSessionPinnedResult {
  ok: boolean;
  resource: string;
  isPinned: boolean;
  pinSource: 'local' | 'vscode';
  hostSynced: boolean;
  hostSyncError?: string | null;
}

export interface SetBridgeSessionArchivedResult {
  ok: boolean;
  resource: string;
  isArchived: boolean;
  hostSynced: boolean;
}

export interface DeleteBridgeSessionResult {
  ok: boolean;
  resource: string;
  deleted: boolean;
  requestAccepted: boolean;
  requiresHostConfirmation: boolean;
}

export function setBridgeSessionTitle(
  ref: string,
  title: string,
  opts?: { endpointOptions?: Record<string, unknown> },
): Promise<SetBridgeSessionTitleResult>;

export function setBridgeSessionPinned(
  ref: string,
  isPinned: boolean,
  opts?: { endpointOptions?: Record<string, unknown> },
): Promise<SetBridgeSessionPinnedResult>;

export function setBridgeSessionArchived(
  ref: string,
  isArchived: boolean,
  opts?: { endpointOptions?: Record<string, unknown> },
): Promise<SetBridgeSessionArchivedResult>;

export function deleteBridgeSession(
  ref: string,
  opts?: { endpointOptions?: Record<string, unknown> },
): Promise<DeleteBridgeSessionResult>;
