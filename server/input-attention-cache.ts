import type {
  SessionsWatchEvent,
  SessionSummary,
} from "../shared/contracts";

export interface CachedInputAttentionList {
  connected: boolean;
  hostError: string | null;
  codeVersion: string | null;
  protocolVersion: string | null;
  fallback: boolean;
  versionWarning: string | null;
  sessions: SessionSummary[];
  updatedAt: string;
}

let cachedInputAttentionList: CachedInputAttentionList | null = null;

export function rememberInputAttentionWatchEvent(
  event: SessionsWatchEvent,
): void {
  if (event.type === "snapshot") {
    cachedInputAttentionList = {
      connected: true,
      hostError: null,
      codeVersion: event.codeVersion,
      protocolVersion: event.protocolVersion,
      fallback: event.fallback,
      versionWarning: event.versionWarning,
      sessions: event.sessions,
      updatedAt: event.updatedAt,
    };
    return;
  }
  cachedInputAttentionList = {
    connected: false,
    hostError: event.reason,
    codeVersion: null,
    protocolVersion: null,
    fallback: false,
    versionWarning: null,
    sessions: [],
    updatedAt: event.updatedAt,
  };
}

export function getCachedInputAttentionList(): CachedInputAttentionList | null {
  return cachedInputAttentionList;
}

export function resetCachedInputAttentionListForTests(): void {
  cachedInputAttentionList = null;
}
