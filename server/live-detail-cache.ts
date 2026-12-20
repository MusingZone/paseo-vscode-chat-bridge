import type { SessionDetail, ToolCall } from "../shared/contracts";

interface CachedDetail {
  detail: SessionDetail;
  updatedAtMs: number;
}

const MAX_ENTRIES = 24;
const MAX_AGE_MS = 5 * 60_000;
const FULL_RECENT_TOOL_CALLS = 24;
const entries = new Map<string, CachedDetail>();

function keyFor(sessionUri: string, chatUri: string | null): string {
  return `${sessionUri}\u0000${chatUri ?? ""}`;
}

export function rememberLiveChatDetail(detail: SessionDetail, nowMs = Date.now()): void {
  if (!detail.resource || !detail.chatUri) return;
  const key = keyFor(detail.resource, detail.chatUri);
  entries.delete(key);
  entries.set(key, { detail, updatedAtMs: nowMs });
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

function compactToolCall(tool: ToolCall): ToolCall {
  return {
    id: tool.id,
    name: tool.name,
    displayName: tool.displayName,
    arg: "",
    status: tool.status,
    ...(tool.errorMessage ? { errorMessage: tool.errorMessage } : {}),
    detailsOmitted: true,
  };
}

export function compactChatDetailForTransport(detail: SessionDetail): SessionDetail {
  let changed = false;
  const turns = detail.turns.map((turn) => {
    if (turn.toolCalls.length <= FULL_RECENT_TOOL_CALLS) return turn;
    const fullFrom = turn.toolCalls.length - FULL_RECENT_TOOL_CALLS;
    let turnChanged = false;
    const toolCalls = turn.toolCalls.map((tool, index) => {
      if (index >= fullFrom) return tool;
      const compacted = compactToolCall(tool);
      if (compacted !== tool) turnChanged = true;
      return compacted;
    });
    if (!turnChanged) return turn;
    changed = true;
    return { ...turn, toolCalls };
  });
  return changed ? { ...detail, turns } : detail;
}

export function readCachedTurnToolCalls(
  sessionUri: string,
  chatUri: string | null,
  turnId: string,
  nowMs = Date.now(),
): { detail: SessionDetail; toolCalls: ToolCall[] } | null {
  const exactKey = keyFor(sessionUri, chatUri);
  let key = exactKey;
  let entry = entries.get(key);
  if (!entry && chatUri === null) {
    const prefix = `${sessionUri}\u0000`;
    for (const [candidateKey, candidate] of [...entries].reverse()) {
      if (
        candidateKey.startsWith(prefix) &&
        candidate.detail.turns.some((turn) => turn.id === turnId)
      ) {
        key = candidateKey;
        entry = candidate;
        break;
      }
    }
  }
  if (!entry || nowMs - entry.updatedAtMs > MAX_AGE_MS) {
    if (entry) entries.delete(key);
    return null;
  }
  entries.delete(key);
  entries.set(key, entry);
  const turn = entry.detail.turns.find((candidate) => candidate.id === turnId);
  return turn ? { detail: entry.detail, toolCalls: turn.toolCalls } : null;
}

export function clearLiveChatDetailCache(): void {
  entries.clear();
}

export const clearLiveChatDetailCacheForTests = clearLiveChatDetailCache;
