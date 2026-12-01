import type { NormalizedTurn } from './format.js';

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
  cwd: string | null;
  totalTurns: number;
  turns: NormalizedTurn[];
}

export function lookupSessionChatsReadOnly(sessionUri: string, opts?: { dbPath?: string }): Promise<ChatDbRow[]>;
export function lookupSessionIdentityAliasesSync(sessionUri: string | null | undefined, opts?: { dbPath?: string }): string[];
export function clearSessionIdentityAliasCache(): void;
export function readSdkTranscript(sdkSessionId: string | null, opts?: { stateDir?: string; maxTurns?: number }): SdkTranscript | null;
export function summarizeToolArgs(args: unknown): string;
