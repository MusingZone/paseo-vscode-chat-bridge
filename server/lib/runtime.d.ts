export interface BridgeConfig {
  defaultModel?: string;
  defaultThinking?: string;
  blockedModels?: string[];
  pushScript?: string;
  delegatedRunsDir?: string;
  delegatedLauncher?: string | string[];
  provider?: string;
  notifyOnStall?: boolean;
  notifyOnComplete?: boolean;
  stallMinutes?: number;
  sessionAliases?: Record<string, string>;
  /**
   * Opt-in (default `false`): also emit Paseo 0.18+ `server.notifications.send`
   * alongside direct Expo pushes so active desktop/web clients receive OS notifications.
   * Disabled by default because Paseo 0.18.1's `sendPluginNotification` also pushes via
   * Expo when no desktop/web client was active in the last 3 minutes, which would send
   * duplicate pushes to mobile unless `vscode-chat-bridge` is muted in mobile Paseo settings.
   */
  enablePaseoDesktopNotifications?: boolean;
}

export interface PreservedComposeDraftRecord {
  id: string;
  title: string;
  prompt: string;
  cwd: string;
  workspaceless: boolean;
  model: string;
  thinking: string | null;
  savedAt: string;
  sourceRevision?: number | null;
  reason?: string;
}

export interface ComposeDraftRecord {
  title: string;
  prompt: string;
  cwd: string;
  workspaceless: boolean;
  model: string;
  thinking: string | null;
  preservedDrafts?: PreservedComposeDraftRecord[];
  revision?: number;
  clientId?: string;
  updatedAt: string;
}

export interface DraftTombstoneRecord {
  _tombstone: true;
  sessionUri?: string;
  revision?: number;
  clientId?: string;
  updatedAt: string;
}

export interface DraftClearMeta {
  revision?: number;
  clientId?: string;
  updatedAt?: string;
}

export interface PendingMessageOriginRecord {
  id: string;
  kind: 'steering' | 'queued';
  originalTextHash: string;
  originalTextPreview?: string;
}

export interface PreservedQueueEditRecord {
  id: string;
  kind: 'steering' | 'queued';
  text: string;
  model?: string | null;
  thinking?: string | null;
  thinkingExplicit?: boolean;
  originalTextHash?: string;
  originalTextPreview?: string;
  savedAt: string;
  reason?: string;
}

export interface PreservedChatDraftSnapshotRecord {
  id: string;
  prompt: string;
  model: string | null;
  thinking: string | null;
  thinkingExplicit?: boolean;
  mode?: 'send' | 'steer' | 'queue';
  sourcePending?: PendingMessageOriginRecord | null;
  inputDrafts?: Record<string, Record<string, {
    selected?: string;
    selectedMany?: string[];
    freeform?: string;
    text?: string;
    booleanValue?: boolean;
  }>>;
  preservedEdits?: PreservedQueueEditRecord[];
  savedAt: string;
  sourceRevision?: number | null;
  reason?: string;
}

export interface ChatDraftRecord {
  sessionUri: string;
  prompt: string;
  model: string | null;
  thinking: string | null;
  thinkingExplicit?: boolean;
  mode?: 'send' | 'steer' | 'queue';
  sourcePending?: PendingMessageOriginRecord | null;
  activePreservedEditId?: string | null;
  inputDrafts?: Record<string, Record<string, {
    selected?: string;
    selectedMany?: string[];
    freeform?: string;
    text?: string;
    booleanValue?: boolean;
  }>>;
  preservedEdits?: PreservedQueueEditRecord[];
  conflictSnapshots?: PreservedChatDraftSnapshotRecord[];
  revision?: number;
  clientId?: string;
  updatedAt: string;
}

export type StoredChatDraftEntry = (ChatDraftRecord & { _tombstone?: false }) | DraftTombstoneRecord;
export type StoredComposeDraftEntry = (ComposeDraftRecord & { _tombstone?: false }) | DraftTombstoneRecord;

export interface ReadingPositionRecord {
  mode: 'bottom' | 'offset';
  offsetY: number;
  contentHeight: number;
  layoutHeight: number;
  headerCollapsed?: boolean;
  maxTurns?: number;
  outputSig?: string;
  updatedAt: string;
}

export interface ComposerSelectionPreferenceRecord {
  model: string;
  thinking: string | null;
  updatedAt: string;
}

export interface AcknowledgedFailureRecord {
  failureKey: string;
  summaryModifiedAt?: string | null;
  chatModifiedAt?: string | null;
  acknowledgedAt: string;
}

export interface ReadStateOverrideRecord {
  isRead: boolean;
  hostModifiedAt?: string | null;
  hostAcked?: boolean;
  updatedAt: string;
}

export interface PinStateOverrideRecord {
  isPinned: boolean;
  hostSynced?: boolean;
  hostAcked?: boolean;
  hostPinnedAtWrite?: boolean;
  updatedAt: string;
}

export interface InFlightReadMutationInfo {
  mutationId: string;
  targetIsRead: boolean;
  seq: number;
}

export interface SessionAliasStoredRecord {
  alias: string;
  updatedAt: string;
}

export interface InputPushDeliveryRecord {
  delivery: 'delivered' | 'queued';
  updatedAt: string;
}

export interface PcFileStateRecord {
  path: string;
  updatedAt: string;
}

export interface SentTurnSelectionRecord {
  sessionUri: string;
  chatUri?: string;
  turnId?: string;
  pendingId?: string;
  model?: string;
  thinking: string | null;
  thinkingExplicit: boolean;
  promptHash?: string;
  promptText?: string;
  recordedAt: string;
}

export interface UiStateRecord {
  version: 1;
  mobileDensity?: 'balanced' | 'compact' | 'conservative';
  landscapeKeyboardMode?: 'focus' | 'compact' | 'legacy';
  lastComposerSelection: ComposerSelectionPreferenceRecord | null;
  thinkingByModel: Record<string, string | null>;
  recentModels: string[];
  readingPositions: Record<string, ReadingPositionRecord>;
  acknowledgedFailures?: Record<string, AcknowledgedFailureRecord>;
  readStateOverrides?: Record<string, ReadStateOverrideRecord>;
  pinStateOverrides?: Record<string, PinStateOverrideRecord>;
  sessionAliases?: Record<string, SessionAliasStoredRecord>;
  inputPushDeliveries?: Record<string, InputPushDeliveryRecord>;
  pcPinnedFiles?: PcFileStateRecord[];
  pcRecentlyOpenedFiles?: PcFileStateRecord[];
}

export interface UiStatePatch {
  mobileDensity?: 'balanced' | 'compact' | 'conservative';
  landscapeKeyboardMode?: 'focus' | 'compact' | 'legacy';
  lastComposerSelection?: ComposerSelectionPreferenceRecord | null;
  thinkingForModel?: { model: string; thinking: string | null };
  recentModel?: string;
  readingPosition?: { key: string; position: ReadingPositionRecord | null };
  acknowledgedFailure?: {
    sessionUri: string;
    chatUri?: string | null;
    record: AcknowledgedFailureRecord | null;
  };
  readStateOverride?: {
    sessionUri: string;
    record: ReadStateOverrideRecord | null;
  };
  pinStateOverride?: {
    sessionUri: string;
    record: PinStateOverrideRecord | null;
  };
  sessionAlias?: {
    sessionUri: string;
    alias: string | null;
  };
  inputPushDelivery?: {
    key: string;
    record: InputPushDeliveryRecord;
  };
  pcPinnedFile?: {
    path: string;
    pinned: boolean;
  };
  pcRecentlyOpenedFile?: {
    path: string;
  };
}

export function resolveStoredSessionPinState(
  sessionUri: string,
  hostPinnedSessions: ReadonlySet<string>,
  uiState?: UiStateRecord,
): { isPinned: boolean; pinSource: 'local' | 'vscode' | null };

export function reconcileHostPinStateOverrides(
  hostPinnedSessions: ReadonlySet<string>,
  opts?: { uiState?: UiStateRecord },
): {
  changed: boolean;
  events: Array<{
    sessionUri: string;
    isPinned: boolean;
    pinSource: 'vscode' | null;
  }>;
  error: string | null;
};

export function readConfig(): BridgeConfig;
export function writeConfig(config: BridgeConfig): void;
export function getBlockedModels(cfg?: BridgeConfig): string[];
export function getDelegatedLaunchers(cfg?: BridgeConfig): string[];
export function getDelegatedRunsDir(cfg?: BridgeConfig): string;
export function getConfigPath(): string;
export function getStateDir(): string;
export function getDraftPath(): string;
export function getChatDraftsPath(): string;
export function getUiStatePath(): string;
export function getNotificationWatchPath(): string;
export function readNotificationWatchStates(): Record<string, NotificationWatchRecord>;
export function writeNotificationWatchStates(
  states: Record<string, NotificationWatchRecord>,
): void;
export function rememberNotificationWatchRunning(
  sessionUri: string,
  nowIso?: string,
): NotificationWatchRecord | null;
export function readLastLs(): Array<{
  resource: string;
  title?: string;
  modifiedAt?: string;
  defaultChat?: string | null;
  workingDirectories?: string[];
}>;
export function getSentTurnSelectionsPath(): string;
export function rememberSentTurnSelection(
  record: Omit<SentTurnSelectionRecord, 'recordedAt'>,
): SentTurnSelectionRecord | null;
export function forgetSentTurnSelection(record: SentTurnSelectionRecord): boolean;
export function resolveSentTurnSelection(input: {
  sessionUri: string;
  chatUri?: string | null;
  turnId?: string | null;
  pendingId?: string | null;
  turnStartedAt?: string | null;
  userText?: string | null;
}): SentTurnSelectionRecord | null;
export function reconcileSentTurnSelectionsForSnapshot(input: {
  sessionUri: string;
  chatUri?: string | null;
  chatState: unknown;
  maxTurns: number;
}): void;
export function promoteSentPendingSelection(input: {
  sessionUri: string;
  chatUri: string | null;
  turnId: string;
  pendingId: string;
}): SentTurnSelectionRecord | null;
export function clearSentTurnSelectionCacheForTests(): void;
export function readUiState(): UiStateRecord;
export function readUiStateWithStatus(): { ok: boolean; state: UiStateRecord; error: string | null };
export function beginInFlightReadMutation(
  sessionUri: string,
  targetIsRead: boolean,
  mutationId?: string,
): () => void;
export function getInFlightReadMutation(sessionUri: string | null | undefined): InFlightReadMutationInfo | null;
export function getLatestReadMutationSeq(sessionUri: string | null | undefined): number;
export function nextReadMutationSeq(sessionUri: string): number;
export function clearInFlightReadMutationsForTests(): void;
export function reconcileHostReadStateOverride(
  sessionUri: string,
  hostIsRead: boolean,
  hostModifiedAt?: string | null,
): boolean;
export function updateUiState(patch: UiStatePatch): UiStateRecord;
export function readComposeDraftEntry(): StoredComposeDraftEntry | null;
export function readComposeDraft(): ComposeDraftRecord | null;
export function writeComposeDraft(draft: ComposeDraftRecord | null, clearMeta?: DraftClearMeta | null): void;
export function readAllChatDraftEntries(): Record<string, StoredChatDraftEntry>;
export function readAllChatDrafts(): Record<string, ChatDraftRecord>;
export function readChatDraftEntry(sessionUri: string): StoredChatDraftEntry | null;
export function readChatDraft(sessionUri: string): ChatDraftRecord | null;
export function writeChatDraft(sessionUri: string, draft: ChatDraftRecord | null, clearMeta?: DraftClearMeta | null): void;
export function setDraftStorageFsForTests(
  overrides: Partial<{
    readFileSync: (filePath: string, encoding: BufferEncoding) => string;
    writeFileSync: (filePath: string, data: string, encoding: BufferEncoding) => void;
    renameSync: (oldPath: string, newPath: string) => void;
    rmSync: (filePath: string, options?: { force?: boolean }) => void;
    mkdirSync: (dirPath: string, options?: { recursive?: boolean }) => void;
    statSync: (filePath: string) => { mtimeMs: number; size: number };
  }> | null,
): () => void;
export function readCodeVersionFromProductJson(
  codeCli: string,
): { version: string; commit: string; arch: string } | null;
export function getCodeVersion(): Promise<{ version: string; commit: string; arch: string } | null>;
export function locatePaseoCli(): string | null;
export function runSilent(
  binPath: string,
  args: string[],
  opts?: { timeoutMs?: number; maxBuffer?: number; env?: Record<string, string | undefined> },
): Promise<{ stdout: string; stderr: string }>;
export function getVscodePinSyncDir(): string;
export function buildVscodeAgentSessionResource(
  sessionUri: string,
  provider: string,
): string | null;
export interface VscodePinSyncRequest {
  version: 1;
  operation?: 'pin';
  sessionUri: string;
  provider: string;
  vscodeSessionUri: string;
  isPinned: boolean;
}
export interface VscodePinSyncResult {
  ok: boolean;
  hostSynced: boolean;
  isPinned: boolean | null;
  error?: string | null;
}
export type VscodePinSyncTransport = (
  request: VscodePinSyncRequest,
) => Promise<VscodePinSyncResult> | VscodePinSyncResult;
export function setVscodePinSyncTransport(
  transport: VscodePinSyncTransport | null,
): () => void;
export function syncVscodeAgentSessionPinned(input: {
  sessionUri: string;
  provider: string;
  isPinned: boolean;
  timeoutMs?: number;
}): Promise<VscodePinSyncResult>;
export interface VscodeDeleteSyncRequest {
  version: 1;
  operation: 'delete';
  sessionUri: string;
  provider: string;
  vscodeSessionUri: string;
}
export interface VscodeDeleteSyncResult {
  ok: boolean;
  requestAccepted: boolean;
  requiresHostConfirmation: boolean;
  error?: string | null;
}
export type VscodeDeleteSyncTransport = (
  request: VscodeDeleteSyncRequest,
) => Promise<VscodeDeleteSyncResult> | VscodeDeleteSyncResult;
export function setVscodeDeleteSyncTransport(
  transport: VscodeDeleteSyncTransport | null,
): () => void;
export function requestVscodeAgentSessionDelete(input: {
  sessionUri: string;
  provider: string;
  timeoutMs?: number;
}): Promise<VscodeDeleteSyncResult>;
export const PASEO_PLUGIN_ID: string;
export const PASEO_CHATS_SCREEN_ID: string;
export const MAX_SESSION_URI_CHARS: number;
export const MAX_PLUGIN_NOTIFICATION_OPEN_BYTES: number;
export const MAX_PLUGIN_NOTIFICATION_DATA_BYTES: number;

export function sanitizeSessionUriParam(raw: unknown): string | null;

export interface PluginPushDataPayload {
  kind: 'plugin';
  pluginId: string;
  notificationId: string;
  open: {
    type: 'screen';
    screenId: string;
    params: Record<string, string>;
  };
  data: {
    session?: string;
    reason: string;
  };
}

export interface PhonePushRequest {
  title: string;
  state: string;
  prefix: string;
  cwd: string | null;
  message: string;
  sessionUri?: string | null;
  sessionIdShort?: string | null;
  notificationId?: string;
  pluginData?: PluginPushDataPayload;
  guideText?: string;
}

export type PushDeliveryState = 'delivered' | 'queued' | 'skipped' | 'blocked' | 'failed';

export interface PhonePushResult {
  ok: boolean;
  status: string;
  delivery?: PushDeliveryState;
  message?: string;
}

export interface PhonePushHealth {
  state: 'healthy' | 'warning' | 'error' | 'disabled' | 'unavailable';
  warningCodes: string[];
  helperConfigured: boolean;
  tokenCount: number;
  liveTokenCount: number;
  cachedTokenCount: number;
  freshTokenCount: number;
  expiredTokenCount: number;
  pendingCount: number;
  lastAcceptedAt: string | null;
  lastReceipt: 'delivered' | 'pending' | 'error' | null;
  lastFailureAt: string | null;
  subscriptionExpiresAt: string | null;
  subscriptionExpired: boolean;
  notificationsEnabled: boolean | null;
  pluginNotificationsEnabled: boolean | null;
  pluginMuted: boolean;
  daemonUp: boolean | null;
  phoneDisplayVerified: false;
  checkedAt: string;
}

export interface NotificationWatchRecord {
  phase: 'running' | 'completion_pending';
  observedAt: string;
  lastKnownModifiedAt: string | null;
  attempts: number;
  lastAttemptAt: string | null;
}

export type PhonePushTransport = (req: PhonePushRequest) => Promise<PhonePushResult> | PhonePushResult;

export function classifyPushDelivery(res: Pick<PhonePushResult, 'ok' | 'status'> | null | undefined): PushDeliveryState;
export function setPhonePushTransport(transport: PhonePushTransport | null): () => void;
export function isHermeticTestRuntime(): boolean;
export function locatePushHelper(): string | null;
export function supportsReadOnlyPushHealthProbe(pushScript: string | null | undefined): boolean;
export function probePhonePushHealth(opts?: { timeoutMs?: number }): Promise<PhonePushHealth>;
export function sanitizePushReasonTag(kind?: string | null): string;
export function buildPluginPushData(opts?: {
  sessionUri?: string | null;
  guideKind?: string | null;
  notificationId?: string | null;
  pluginId?: string;
  screenId?: string;
}): PluginPushDataPayload;
export function formatPushStatusLine(title: string, state: string): string;
export function formatPushNotificationPrefix(
  prefix: string | null | undefined,
  sessionIdShort: string | null | undefined,
): string;
export function resolveSafePushSessionLabel(sessionUri: string | null | undefined): string;
export function buildPushTerminalGuideText(opts?: {
  title?: string;
  state?: string;
  sessionIdShort?: string | null;
  kind?: string | null;
}): string;
export function writePushTerminalGuideFile(
  guideText: string,
  opts?: { nowMs?: number; maxFiles?: number; maxAgeMs?: number },
): string | null;
export function buildPushHelperArgs(opts: {
  pushScript: string;
  prefix?: string;
  cwd?: string | null;
  guidePath?: string | null;
  dataJson?: string | null;
  fallbackTerminal?: boolean;
  message: string;
}): string[];
export function sendPhonePush(opts: {
  title: string;
  state: string;
  prefix?: string;
  /** VS Code workspace folder for Paseo notification routing.  When set and not empty,
   *  the push helper receives `--cwd <folder>` so tapping the notification on Paseo 0.17.4
   *  opens the correct workspace.  Pass undefined/null for workspaceless chats. */
  cwd?: string | null;
  /** Optional AHP session URI used for Paseo 0.18+ direct plugin screen routing
   *  (`open.screen: "chats"`, `params.session`) and to derive the 8-char short ID for
   *  the Paseo 0.17.4 privacy-safe terminal guide. */
  sessionUri?: string | null;
  /** Optional status category (`input`, `toolConfirmation`, `stalled`, etc.) mapped onto
   *  a strict allow-list for plugin routing `data.reason` and the 0.17.4 terminal guide. */
  guideKind?: string | null;
  /** Optional deterministic or pre-generated notificationId for Paseo 0.18+ routing. */
  notificationId?: string | null;
}): Promise<PhonePushResult>;
