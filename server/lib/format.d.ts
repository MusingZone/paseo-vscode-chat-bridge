import type { AhpSessionSummary } from './protocol.js';

export interface NormalizedToolCall {
  id: string;
  name: string;
  displayName?: string;
  arg: string;
  status: string;
  contributorKind?: string | null;
  contributorClientId?: string | null;
  errorMessage?: string | null;
  filePath?: string | null;
  filePaths?: string[];
  lineStart?: number | null;
  lineEnd?: number | null;
  detail?: string | null;
}

export interface NormalizedTurnUsage {
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  credits: number | null;
  sessionCredits: number | null;
  cost: number | null;
  durationMs: number | null;
  outputTokensPerSecond?: number | null;
  modelCallCount?: number | null;
  models?: string[];
}

export type TurnThinkingSource = 'explicit' | 'default' | 'host_unexposed';

export interface TurnThinkingInfo {
  thinking: string | null;
  thinkingSource: TurnThinkingSource;
}

export interface NormalizedTurn {
  id: string;
  startedAt: string | null;
  completedAt?: string | null;
  userText: string;
  model: string | null;
  requestedModel?: string | null;
  requestedThinking?: string | null;
  requestedThinkingSource?: 'explicit' | 'default';
  thinking?: string | null;
  thinkingSource?: TurnThinkingSource;
  usage?: NormalizedTurnUsage | null;
  toolCalls: NormalizedToolCall[];
  assistantParts: string[];
  reasoningParts?: string[];
  agyRunIds?: string[];
  finalAssistantText: string;
  inputRequests: string[];
  errors: string[];
  state: string;
}

export function orderSessionsForList<T extends {
  status?: number;
  isPinned?: boolean;
  contentActivityAt?: string | null;
  modifiedAt?: string;
  createdAt?: string;
}>(
  sessions: readonly T[],
  opts?: { prioritizePinned?: boolean },
): T[];
export function folderLabelForSession(session: AhpSessionSummary): string;
export function fullFolderForSession(session: AhpSessionSummary): string;
export interface ExtractAgyRunIdsOptions {
  runsDir?: string | null;
  knownRunIds?: ReadonlySet<string> | null;
}

export function isValidAgyRunIdToken(raw: unknown): raw is string;
export function isAgyCapableToolName(name: unknown): boolean;
export function isDedicatedAgyLaunchToolName(name: unknown): boolean;
export function isAgyLaunchCommand(raw: unknown): boolean;
export function isAgyReadonlyCommand(text: unknown): boolean;
export function isDelegatedLauncherLabel(label: unknown): boolean;
export function stripPowerShellHereStrings(text: string): string;
export function extractExplicitLaunchAgyRunIdsFromText(text: string): string[];
export function extractExplicitLaunchAgyRunIdsFromValue(raw: unknown): string[];
export function extractAgyRunIdsFromText(text: string, opts?: ExtractAgyRunIdsOptions): string[];
export function extractAgyRunIdsFromValue(raw: unknown, opts?: ExtractAgyRunIdsOptions): string[];
export function extractTurnThinkingInfo(turn: Record<string, unknown> | null | undefined): TurnThinkingInfo;
export function resolveTurnSelection(turn: Partial<NormalizedTurn> | null | undefined): TurnThinkingInfo & { model: string | null };
export function normalizeAhpTurn(turn: Record<string, unknown>, opts?: { active?: boolean }): NormalizedTurn;
export function extractTurnUsage(rawUsage: unknown): NormalizedTurnUsage | null;
export function extractStringOrMarkdown(val: unknown): string;
