import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { SessionStatus, type AhpSessionSummary, type EndpointEntry } from "#bridge/protocol";
import { getStateDir } from "#bridge/runtime";
import { defaultCopilotSessionStateDir, lookupSessionChatsReadOnly } from "#bridge/store";
import type { ChatPreview, SessionDetail, Turn } from "../shared/contracts";

const MAX_ENTRIES = 32;
const MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_FRAME_BYTES = 32 * 1024;
const MAX_CACHE_FILE_BYTES = 512 * 1024;
const MAX_SDK_TAIL_BYTES = 16 * 1024 * 1024;
const CACHE_FILE_NAME = "reply-previews.json";

function excerpt(value: string, max: number): string {
  const clipped = value.slice(0, max);
  const tail = clipped.charCodeAt(clipped.length - 1);
  return tail >= 0xd800 && tail <= 0xdbff ? clipped.slice(0, -1) : clipped;
}

interface SdkPreviewTurn {
  userText: string;
  assistantParts: string[];
  partsAfterLastTool: string[];
  complete: boolean;
}

export async function readLatestCompletedReplyFromSdkTail(
  sdkSessionId: string,
  options?: { stateDir?: string | null; maxBytes?: number },
): Promise<{ prompt: string; reply: string } | null> {
  if (!/^[a-z0-9][a-z0-9._-]{5,80}$/i.test(sdkSessionId)) return null;
  const stateDir = options?.stateDir ?? defaultCopilotSessionStateDir();
  if (!stateDir) return null;
  const maxBytes = Math.max(1024, Math.min(options?.maxBytes ?? MAX_SDK_TAIL_BYTES, 32 * 1024 * 1024));
  const filePath = path.join(stateDir, sdkSessionId, "events.jsonl");
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(filePath, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return null;
    const length = Math.min(maxBytes, stat.size);
    const start = stat.size - length;
    const bytes = Buffer.alloc(length);
    await handle.read(bytes, 0, length, start);
    const lines = bytes.toString("utf8").split(/\r?\n/);
    if (start > 0) lines.shift();
    const turns: SdkPreviewTurn[] = [];
    let current: SdkPreviewTurn | null = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      let event: {
        type?: string;
        data?: Record<string, unknown>;
      };
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const type = event.type;
      const data = event.data ?? {};
      if (type === "user.message") {
        if (current) turns.push(current);
        current = {
          userText: typeof data.content === "string"
            ? data.content
            : typeof data.transformedContent === "string"
              ? data.transformedContent
              : "",
          assistantParts: [],
          partsAfterLastTool: [],
          complete: false,
        };
      } else if (type === "assistant.message" && current) {
        if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0) {
          current.partsAfterLastTool = [];
        }
        if (typeof data.content === "string" && data.content.trim()) {
          current.assistantParts.push(data.content);
          current.partsAfterLastTool.push(data.content);
        }
      } else if (type === "assistant.turn_end" && current) {
        current.complete = true;
      }
    }
    if (current) turns.push(current);
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      const reply = (
        turn.partsAfterLastTool.length > 0
          ? turn.partsAfterLastTool.join("\n\n")
          : turn.assistantParts.at(-1) ?? ""
      ).replace(/\r\n/g, "\n").trim();
      if (!turn.complete || !reply) continue;
      return { prompt: turn.userText.trim(), reply };
    }
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      console.warn(
        "[vscode-chat-bridge] Bounded SDK reply preview scan failed:",
        error instanceof Error ? error.name : "unknown",
      );
    }
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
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
let persistedCacheLoaded = false;

function keyFor(endpoint: EndpointEntry, sessionUri: string, chatUri: string): string {
  return JSON.stringify([endpoint.instanceId, endpoint.pid, endpoint.endpoint, sessionUri, chatUri]);
}

function rememberRawChatPreview(
  endpoint: EndpointEntry,
  sessionUri: string,
  chatUri: string,
  revision: string,
  preview: ChatPreview,
  now: number,
): void {
  loadPersistedCache(now);
  const key = keyFor(endpoint, sessionUri, chatUri);
  cache.delete(key);
  cache.set(key, { preview, revision, expiresAt: now + MAX_AGE_MS });
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  persistCache();
}

function previewCachePath(): string {
  return path.join(getStateDir(), CACHE_FILE_NAME);
}

function isValidPersistedEntry(value: unknown): value is [string, CacheEntry] {
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string") return false;
  const entry = value[1] as CacheEntry | undefined;
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.revision !== "string" || !Number.isSafeInteger(entry.expiresAt)) return false;
  const preview = entry.preview;
  return Boolean(
    preview &&
    typeof preview.sessionUri === "string" &&
    typeof preview.chatUri === "string" &&
    typeof preview.prompt === "string" &&
    preview.prompt.length <= 600 &&
    typeof preview.reply === "string" &&
    preview.reply.length > 0 &&
    preview.reply.length <= 4200 &&
    typeof preview.truncated === "boolean" &&
    typeof preview.cached === "boolean",
  );
}

function loadPersistedCache(now: number): void {
  if (persistedCacheLoaded) return;
  persistedCacheLoaded = true;
  const filePath = previewCachePath();
  let raw: string;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_CACHE_FILE_BYTES) {
      console.warn("[vscode-chat-bridge] Reply preview cache ignored because it is too large or not a file.");
      return;
    }
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      console.warn(
        "[vscode-chat-bridge] Reply preview cache could not be read:",
        error instanceof Error ? error.name : "unknown",
      );
    }
    return;
  }
  let persisted: unknown;
  try {
    persisted = JSON.parse(raw);
  } catch {
    console.warn("[vscode-chat-bridge] Reply preview cache ignored because its JSON is invalid.");
    return;
  }
  if (
    !persisted ||
    typeof persisted !== "object" ||
    (persisted as { version?: unknown }).version !== 1 ||
    !Array.isArray((persisted as { entries?: unknown }).entries)
  ) {
    console.warn("[vscode-chat-bridge] Reply preview cache ignored because its shape is invalid.");
    return;
  }
  const entries = (persisted as { entries: unknown[] }).entries;
  for (const candidate of entries.slice(-MAX_ENTRIES)) {
    if (!isValidPersistedEntry(candidate) || candidate[1].expiresAt <= now) continue;
    cache.delete(candidate[0]);
    cache.set(candidate[0], candidate[1]);
  }
}

function persistCache(): void {
  const filePath = previewCachePath();
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const body = JSON.stringify({
      version: 1,
      entries: [...cache.entries()].slice(-MAX_ENTRIES),
    });
    if (Buffer.byteLength(body) > MAX_CACHE_FILE_BYTES) {
      throw new Error(`preview cache exceeds ${MAX_CACHE_FILE_BYTES} bytes`);
    }
    fs.writeFileSync(tempPath, body, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup after a failed atomic replacement.
    }
    console.warn(
      "[vscode-chat-bridge] Reply preview cache could not be saved:",
      error instanceof Error ? error.message : "unknown",
    );
  }
}

export function findChatPreview(
  endpoint: EndpointEntry,
  summary: AhpSessionSummary,
  requestedChatUri: string | null | undefined,
  now: number,
): ChatPreview | null {
  loadPersistedCache(now);
  const chatUri = requestedChatUri ?? summary.defaultChat;
  if (!chatUri || !summary.modifiedAt) return null;
  // Live catalog membership is required; a cache entry alone cannot attest ownership.
  if (chatUri !== summary.defaultChat && !summary.chats?.some((chat) => chat.resource === chatUri)) return null;
  const key = keyFor(endpoint, summary.resource, chatUri);
  const entry = cache.get(key);
  if (!entry) return null;
  cache.delete(key);
  if (entry.expiresAt <= now || entry.revision !== summary.modifiedAt) {
    persistCache();
    return null;
  }
  cache.set(key, entry);
  return { ...entry.preview, cached: true };
}

export async function restoreChatPreviewFromSdk(
  endpoint: EndpointEntry,
  summary: AhpSessionSummary,
  requestedChatUri: string | null | undefined,
  now: number,
): Promise<ChatPreview | null> {
  const chatUri = requestedChatUri ?? summary.defaultChat;
  if (!chatUri || !summary.modifiedAt || classifyPreviewUnavailable(summary)) return null;
  if (chatUri !== summary.defaultChat && !summary.chats?.some((chat) => chat.resource === chatUri)) return null;
  const rows = await lookupSessionChatsReadOnly(summary.resource);
  const row = selectSdkPreviewRow(
    rows,
    chatUri,
    requestedChatUri === null ||
      requestedChatUri === undefined ||
      requestedChatUri === summary.defaultChat,
  );
  if (!row?.sdkSessionId) return null;
  const restored = await readLatestCompletedReplyFromSdkTail(row.sdkSessionId);
  if (!restored) return null;
  const prompt = excerpt(restored.prompt, 600);
  const reply = excerpt(restored.reply, 4200);
  const preview: ChatPreview = {
    sessionUri: summary.resource,
    chatUri,
    prompt,
    reply,
    truncated: prompt.length < restored.prompt.length || reply.length < restored.reply.length,
    cached: true,
  };
  if (Buffer.byteLength(JSON.stringify({ type: "preview", preview })) > MAX_FRAME_BYTES - 512) {
    return null;
  }
  rememberRawChatPreview(endpoint, summary.resource, chatUri, summary.modifiedAt, preview, now);
  return preview;
}

function classifyPreviewUnavailable(summary: AhpSessionSummary): boolean {
  const status = summary.status ?? 0;
  return Boolean(status & SessionStatus.IsArchived);
}

export function selectSdkPreviewRow<T extends { chatUri: string; sdkSessionId: string | null }>(
  rows: readonly T[],
  chatUri: string,
  allowFirstFallback = false,
): T | null {
  return rows.find((candidate) => candidate.chatUri === chatUri) ??
    (allowFirstFallback ? rows[0] ?? null : rows.length === 1 ? rows[0] : null);
}

export function rememberChatPreview(
  endpoint: EndpointEntry,
  detail: SessionDetail,
  preview: ChatPreview | null,
  now: number,
): void {
  if (!detail.chatUri) return;
  if (!preview || detail.isArchived || !detail.sessionModifiedAt) {
    loadPersistedCache(now);
    cache.delete(keyFor(endpoint, detail.resource, detail.chatUri));
    persistCache();
    return;
  }
  rememberRawChatPreview(
    endpoint,
    detail.resource,
    detail.chatUri,
    detail.sessionModifiedAt,
    preview,
    now,
  );
}

export function clearChatPreviews(): void {
  cache.clear();
  persistedCacheLoaded = false;
}
