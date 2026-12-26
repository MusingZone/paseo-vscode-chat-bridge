export interface EndpointSocket {
  type: 'socket';
  path: string;
}

export interface EndpointTcp {
  type: 'tcp';
  host: string;
  port: number;
}

export interface EndpointEntry {
  schemaVersion: number;
  type: 'editor' | 'standalone';
  pid: number;
  instanceId: string;
  protocolVersion: string;
  connectionToken: string;
  endpoint: EndpointSocket | EndpointTcp;
}

export interface StatusInfo {
  key: 'input' | 'running' | 'error' | 'idle' | 'unknown';
  word: string;
  shortWord: string;
  glyph: string;
  isActive: boolean;
  isRead: boolean;
  isArchived: boolean;
  bits: number;
}

export interface ProtocolVersionCheck {
  known: boolean;
  version: string;
  parsed?: { major: number; minor: number; patch: number };
  reason?: string;
}

export interface AhpModelEntry {
  id: string;
  name?: string;
  policyState?: string;
  _meta?: {
    byokModelIdentifier?: string;
    [key: string]: unknown;
  };
  configSchema?: {
    properties?: {
      thinkingLevel?: {
        enum?: string[];
        enumLabels?: string[];
        enumItemLabels?: string[];
        default?: string;
      };
      reasoningEffort?: {
        enum?: string[];
        enumLabels?: string[];
        enumItemLabels?: string[];
        default?: string;
      };
      tier?: {
        enum?: string[];
        enumLabels?: string[];
        enumItemLabels?: string[];
        default?: string;
      };
      autoTier?: {
        enum?: string[];
        enumLabels?: string[];
        enumItemLabels?: string[];
        default?: string;
      };
    };
  };
}

export interface AhpChatSummary {
  resource: string;
  title?: string;
  status?: number;
  createdAt?: string;
  modifiedAt?: string;
  interactivity?: string;
  origin?: {
    kind?: string;
    chat?: string;
    parentChat?: string;
    toolCallId?: string;
    [key: string]: unknown;
  };
}

export interface AhpSessionSummary {
  resource: string;
  defaultChat?: string;
  provider?: string;
  title?: string;
  status?: number;
  workingDirectories?: string[];
  chats?: AhpChatSummary[];
  createdAt?: string;
  modifiedAt?: string;
  isPinned?: boolean;
  pinSource?: 'local' | 'vscode' | null;
  _meta?: {
    workspaceless?: boolean;
    'vscode.external'?: boolean;
    'vscode.promptCache'?: { modelId?: string };
    [key: string]: unknown;
  };
}

export interface AhpActionEnvelope {
  channel?: string;
  seq?: number;
  origin?: { clientId?: string; clientSeq?: number };
  rejectionReason?: string;
  action?: {
    type: string;
    [key: string]: unknown;
  };
}

export interface AhpNotificationMessage {
  method: string;
  params?: Record<string, unknown>;
}

export interface AhpSnapshotResponse<T = Record<string, unknown>> {
  snapshot?: {
    resource?: string;
    fromSeq?: number;
    state?: T;
  };
}

export interface ModelSelection {
  id: string;
  config?: { thinkingLevel: string };
}

export const ROOT_CHANNEL: string;
export const DEFAULT_MODEL_ID: string;
export const DEFAULT_THINKING_LEVEL: string;
export const NO_RUNNING_HOST_MESSAGE: string;
export const SessionStatus: {
  readonly Idle: number;
  readonly Error: number;
  readonly InProgress: number;
  readonly InputNeeded: number;
  readonly IsRead: number;
  readonly IsArchived: number;
};

export const ActionType: {
  readonly SessionReady: string;
  readonly SessionCreationFailed: string;
  readonly SessionChatAdded: string;
  readonly SessionChatRemoved: string;
  readonly SessionChatUpdated: string;
  readonly SessionTitleChanged: string;
  readonly SessionIsReadChanged: string;
  readonly SessionIsArchivedChanged: string;
  readonly SessionActivityChanged: string;
  readonly SessionActiveClientSet: string;
  readonly SessionActiveClientRemoved: string;
  readonly SessionInputNeededSet: string;
  readonly SessionInputNeededRemoved: string;
  readonly ChatTurnStarted: string;
  readonly ChatDelta: string;
  readonly ChatResponsePart: string;
  readonly ChatToolCallStart: string;
  readonly ChatToolCallDelta: string;
  readonly ChatToolCallReady: string;
  readonly ChatToolCallConfirmed: string;
  readonly ChatToolCallComplete: string;
  readonly ChatToolCallResultConfirmed: string;
  readonly ChatToolCallAuthRequired: string;
  readonly ChatToolCallAuthResolved: string;
  readonly ChatTurnComplete: string;
  readonly ChatTurnCancelled: string;
  readonly ChatError: string;
  readonly ChatActivityChanged: string;
  readonly ChatUsage: string;
  readonly ChatReasoning: string;
  readonly ChatPendingMessageSet: string;
  readonly ChatPendingMessageRemoved: string;
  readonly ChatQueuedMessagesReordered: string;
  readonly ChatIsReadChanged: string;
  readonly ChatIsArchivedChanged: string;
  readonly ChatInputRequested: string;
  readonly ChatInputAnswerChanged: string;
  readonly ChatInputCompleted: string;
};

export const INPUT_RESPONSE_SOURCE_META_KEY: string;
export const PERMISSION_DECISION_SOURCE_META_KEY: string;

export class BridgeError extends Error {
  code: string;
  exitCode: number;
  details?: unknown;
  constructor(message: string, opts?: { code?: string; exitCode?: number; details?: unknown });
}

export class AhpClient {
  clientId: string;
  readonly closed: boolean;
  initResult: { protocolVersion?: string; snapshots?: Array<{ resource: string; state?: Record<string, unknown> }> } | null;
  rootState: {
    agents?: Array<{
      provider: string;
      displayName?: string;
      models?: AhpModelEntry[];
    }>;
  } | null;
  static connect(endpoint: EndpointEntry, opts?: { initialSubscriptions?: string[]; timeoutMs?: number }): Promise<AhpClient>;
  onNotification(fn: (msg: AhpNotificationMessage) => void): () => void;
  onClose(fn: () => void): () => void;
  request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<T>;
  notify(method: string, params?: Record<string, unknown>): void;
  dispatchAction(channel: string, action: Record<string, unknown>): number;
  dispatchActionAndWait(channel: string, action: Record<string, unknown>, opts?: number | { timeoutMs?: number }): Promise<AhpActionEnvelope>;
  fetchTurns(channel: string, cursor: string, opts?: { timeoutMs?: number }): Promise<Record<string, unknown>>;
  listSessions(opts?: { strict?: boolean }): Promise<AhpSessionSummary[]>;
  subscribe<T = Record<string, unknown>>(channel: string, opts?: Record<string, unknown>): Promise<AhpSnapshotResponse<T>>;
  unsubscribe(channel: string): void;
  createSession(opts: { channel: string; provider?: string; workingDirectories?: string[]; config?: Record<string, unknown> }): Promise<Record<string, unknown>>;
  createChat(opts: { channel: string; chat: string; title?: string; initialMessage?: Record<string, unknown> }): Promise<Record<string, unknown>>;
  getProviderModels(provider?: string): AhpModelEntry[];
  close(): void;
}

export function fetchChatTurnWindow(
  client: AhpClient,
  channel: string,
  initialState: Record<string, unknown>,
  requestedTurns: number,
  opts?: { maxPages?: number; timeoutMs?: number },
): Promise<{
  state: Record<string, unknown>;
  historyHasMore: boolean;
  historyLoadError: string | null;
  fetchedPages: number;
  knownTurnCount: number;
}>;

export function checkProtocolVersion(version: string | null | undefined): ProtocolVersionCheck;
export function classifyStatus(status: number | undefined): StatusInfo;
export function isStatusActive(status: number | undefined): boolean;
export function supportsChatReadState(protocolVersion: string | null | undefined): boolean;
export function buildSessionIsReadChangedAction(isRead: boolean): { type: string; isRead: boolean };
export function buildSessionTitleChangedAction(title: string): { type: string; title: string };
export function buildSessionIsArchivedChangedAction(isArchived: boolean): {
  type: string;
  isArchived: boolean;
};
export function buildChatIsReadChangedAction(isRead: boolean): { type: string; isRead: boolean };
export function findMatchingBlockedModelRule(
  modelOrId: AhpModelEntry | string | null | undefined,
  blockedModels?: readonly string[],
): string | null;
export function isModelEligible(model: AhpModelEntry | null | undefined, blockedModels?: readonly string[]): boolean;
export function extractModelThinkingLevels(model: AhpModelEntry | null | undefined): string[];
export function extractModelThinkingPresentation(model: AhpModelEntry | null | undefined): {
  kind: 'reasoning' | 'routing';
  labels: Record<string, string>;
};
export function indexStandaloneRoutingTierParents(models: readonly AhpModelEntry[]): Map<string, string>;
export function extractModelDefaultThinking(model: AhpModelEntry | null | undefined): string | null;
export function findHostDefaultEligibleModel(
  models: readonly AhpModelEntry[] | null | undefined,
  blockedModels?: readonly string[],
): AhpModelEntry | null;
export function validateModelPolicy(
  modelId: string | null | undefined,
  availableModels?: AhpModelEntry[] | null,
  opts?: { blockedModels?: readonly string[] },
): string;
export function buildModelSelection(modelId: string, thinkingLevel?: string | null, availableModels?: AhpModelEntry[] | null): ModelSelection;
export function buildInputAnswerEntry(question: Record<string, unknown> | undefined, rawAnswer: unknown): Record<string, unknown>;
export function buildInputCompletedAction(opts: {
  requestId: string;
  response?: 'accept' | 'decline' | 'cancel';
  answers?: Record<string, unknown>;
}): Record<string, unknown>;
export function buildToolCallConfirmAction(opts: {
  turnId: string;
  toolCallId: string;
  approved: boolean;
  isResultConfirmation?: boolean;
  selectedOptionId?: string | null;
  reason?: string;
  reasonMessage?: string | null;
}): Record<string, unknown>;
export function buildPendingMessageSetAction(opts: {
  id: string;
  kind?: 'steering' | 'queued';
  text: string;
  model?: ModelSelection | null;
  attachments?: ReadonlyArray<Record<string, unknown>>;
}): Record<string, unknown>;
export function buildPendingMessageRemovedAction(opts: {
  id: string;
  kind?: 'steering' | 'queued';
}): Record<string, unknown>;
export function buildQueuedMessagesReorderedAction(opts: { order: string[] }): Record<string, unknown>;
export function buildActiveClientRemovedAction(opts: { clientId: string }): Record<string, unknown>;
export function vscodeUriToFsPath(uri: string): string;
export function fsPathToVscodeUri(fsPath: string): string;
export function pathBasenameCrossPlatform(fsPath: string): string;
export function normalizeDirKey(dirPath: string): string;
export function defaultUserDataDir(): string;
export function defaultEndpointsDir(): string;
export interface EndpointDiscoveryOptions {
  entriesDir?: string;
  legacyMetadataPath?: string;
  checkPid?: (pid: number) => boolean;
  checkEndpoint?: (entry: EndpointEntry) => boolean;
}
export function discoverEndpoints(opts?: EndpointDiscoveryOptions): EndpointEntry[];
export function requireEndpoint(opts?: EndpointDiscoveryOptions): EndpointEntry;
export function redactEndpoint(entry: EndpointEntry): EndpointEntry;
