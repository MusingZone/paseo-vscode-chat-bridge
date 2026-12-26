import type { NormalizedTurn, TurnThinkingSource } from './format.js';

export interface ChatDbRow {
  chatUri: string;
  ownerSessionUri: string;
  chatOrder: number;
  parentChat: string | null;
  sdkSessionId: string | null;
  modelId: string | null;
  providerData: Record<string, unknown> | null;
}

export interface SdkTranscript {
  sdkSessionId: string;
  model: string | null;
  thinking?: string | null;
  thinkingSource?: TurnThinkingSource;
  cwd: string | null;
  totalTurns: number;
  turns: NormalizedTurn[];
}

export interface TranscriptTurnTelemetry {
  startedAtMs: number | null;
  model: string | null;
  credits: number | null;
  sessionCredits: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
}

export interface TranscriptTelemetrySnapshot {
  sdkSessionId: string;
  model: string | null;
  turns: TranscriptTurnTelemetry[];
  processedBytes: number;
}

export function defaultAgentHostDbPath(): string | null;
export function defaultVscodeUiStateDbPaths(): string[];
export function defaultVscodeModelPreferenceDbPaths(): string[];
export interface VscodeModelPreferences {
  hiddenModelIds: string[];
  recentModelIds: string[];
  thinkingByIdentifier: Record<string, string | null>;
  warning: string | null;
}
export function readVscodeModelPreferencesReadOnly(opts?: {
  dbPaths?: readonly string[];
  provider?: string;
}): VscodeModelPreferences;
export function defaultCopilotSessionStateDir(): string | null;
export function readVscodeAgentPinnedSessionsReadOnly(opts?: {
  dbPaths?: readonly string[];
}): Set<string>;
export function lookupSessionChatsReadOnly(sessionUri: string, opts?: { dbPath?: string }): Promise<ChatDbRow[]>;
export function lookupBatchSessionChatsReadOnly(
  sessionUris: readonly string[],
  opts?: { dbPath?: string; allowPythonFallback?: boolean },
): Promise<Map<string, ChatDbRow[]>>;
export function selectSessionChatRowForTranscript(
  rows: readonly ChatDbRow[],
  chatUri?: string | null,
  defaultChatUri?: string | null,
): ChatDbRow | null;
export function lookupSessionIdentityAliasesSync(sessionUri: string | null | undefined, opts?: { dbPath?: string }): string[];
export function lookupBatchSessionIdentityAliasesSync(
  sessionUris: readonly string[],
  opts?: { dbPath?: string },
): Map<string, string[]>;
export function clearSessionIdentityAliasCache(): void;
export function clearTranscriptTelemetryCache(): void;
export function getInFlightTranscriptScanCount(): number;
export function readSdkTranscript(sdkSessionId: string | null, opts?: { stateDir?: string; maxTurns?: number }): SdkTranscript | null;
export function scanSdkTranscriptTelemetryIncremental(
  sdkSessionId: string | null,
  opts?: {
    stateDir?: string;
    fallbackModel?: string | null;
    yieldIntervalMs?: number;
    signal?: AbortSignal;
    onChunkRead?: (info: { offset: number; targetSize: number; bytesRead: number }) => void | Promise<void>;
  },
): Promise<TranscriptTelemetrySnapshot | null>;
export function summarizeToolArgs(args: unknown): string;
export function extractToolFileTarget(
  args: unknown,
  fallbackMessage?: string,
): { filePath: string | null; lineStart: number | null; lineEnd: number | null };
export function extractToolFilePaths(
  args: unknown,
  fallbackMessage?: string,
  options?: { maxPaths?: number },
): string[];
export function extractToolDetail(args: unknown, fallbackMessage?: string): string | null;
