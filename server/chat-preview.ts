import type { AhpSessionSummary, EndpointEntry } from "#bridge/protocol";
import type { ChatPreview, SessionDetail, Turn } from "../shared/contracts";

const MAX_ENTRIES = 32;
const MAX_AGE_MS = 10 * 60_000;
const MAX_FRAME_BYTES = 32 * 1024;

function excerpt(value: string, max: number): string {
  const clipped = value.slice(0, max);
  const tail = clipped.charCodeAt(clipped.length - 1);
  return tail >= 0xd800 && tail <= 0xdbff ? clipped.slice(0, -1) : clipped;
}

export function lastCompletedReply(turns: readonly Turn[]): Turn | undefined {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn.state === "complete" && turn.finalAssistantText.trim()) return turn;
  }
  return undefined;
}

export function projectChatPreview(detail: SessionDetail, turn = lastCompletedReply(detail.turns)): ChatPreview | null {
  if (!detail.chatUri || detail.source !== "ahp" || detail.isArchived || !turn) return null;
  const prompt = excerpt(turn.userText, 600);
  const reply = excerpt(turn.finalAssistantText, 4200);
  const preview = {
    sessionUri: detail.resource,
    chatUri: detail.chatUri,
    prompt,
    reply,
    truncated: prompt.length < turn.userText.length || reply.length < turn.finalAssistantText.length,
    cached: false,
  };
  return Buffer.byteLength(JSON.stringify({ type: "preview", preview })) <= MAX_FRAME_BYTES - 512
    ? preview : null;
}

interface CacheEntry {
  preview: ChatPreview;
  revision: string;
  expiresAt: number;
}
const cache = new Map<string, CacheEntry>();

function keyFor(endpoint: EndpointEntry, sessionUri: string, chatUri: string): string {
  return JSON.stringify([endpoint.instanceId, endpoint.pid, endpoint.endpoint, sessionUri, chatUri]);
}

export function findChatPreview(
  endpoint: EndpointEntry,
  summary: AhpSessionSummary,
  requestedChatUri: string | null | undefined,
  now: number,
): ChatPreview | null {
  const chatUri = requestedChatUri ?? summary.defaultChat;
  if (!chatUri || !summary.modifiedAt) return null;
  // Live catalog membership is required; a cache entry alone cannot attest ownership.
  if (chatUri !== summary.defaultChat && !summary.chats?.some((chat) => chat.resource === chatUri)) return null;
  const key = keyFor(endpoint, summary.resource, chatUri);
  const entry = cache.get(key);
  if (!entry) return null;
  cache.delete(key);
  if (entry.expiresAt <= now || entry.revision !== summary.modifiedAt) return null;
  cache.set(key, entry);
  return { ...entry.preview, cached: true };
}

export function rememberChatPreview(
  endpoint: EndpointEntry,
  detail: SessionDetail,
  preview: ChatPreview | null,
  now: number,
): void {
  if (!detail.chatUri) return;
  const key = keyFor(endpoint, detail.resource, detail.chatUri);
  cache.delete(key);
  if (!preview || detail.isArchived || !detail.sessionModifiedAt) return;
  cache.set(key, { preview, revision: detail.sessionModifiedAt, expiresAt: now + MAX_AGE_MS });
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
}

export function clearChatPreviews(): void {
  cache.clear();
}
