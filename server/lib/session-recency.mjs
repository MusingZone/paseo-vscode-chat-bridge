import fs from 'node:fs/promises';
import path from 'node:path';
import { SessionStatus } from './protocol.mjs';
import {
  defaultCopilotSessionStateDir,
  lookupBatchSessionChatsReadOnly,
} from './store.mjs';

const DEFAULT_TAIL_BYTES = 512 * 1024;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_CONCURRENCY = 6;
const MAX_CACHE_ENTRIES = 2_048;

const MEANINGFUL_EVENT_TYPES = new Set([
  'user.message',
  'assistant.message',
  'assistant.turn_end',
]);

const scanCache = new Map();

export function clearSessionRecencyCacheForTests() {
  scanCache.clear();
}

function safeIsoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

function trimCache() {
  while (scanCache.size > MAX_CACHE_ENTRIES) {
    const oldest = scanCache.keys().next();
    if (oldest.done) break;
    scanCache.delete(oldest.value);
  }
}

function parseLatestMeaningfulTimestamp(text) {
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (!MEANINGFUL_EVENT_TYPES.has(event?.type)) continue;
      const timestamp = safeIsoTimestamp(event?.timestamp);
      if (timestamp) return timestamp;
    } catch {
      // A tail line can begin in the middle of a JSON object.
    }
  }
  return null;
}

function selectDefaultRecencyRow(rows) {
  const roots = (rows || []).filter((row) => row?.sdkSessionId && !row.parentChat);
  return roots.find((row) => String(row.chatUri || '').startsWith('ahp-chat://default/')) ??
    roots.find((row) => row.chatOrder === 0) ??
    roots[0] ??
    null;
}

function sessionStatusUsesHostActivity(session) {
  const status = Number(session?.status) || 0;
  return (status & SessionStatus.InputNeeded) !== 0 ||
    (status & SessionStatus.InProgress) !== 0;
}

export async function readLatestSessionContentAt(
  sdkSessionId,
  options = {},
) {
  if (
    typeof sdkSessionId !== 'string' ||
    !/^[a-z0-9][a-z0-9._-]{5,80}$/i.test(sdkSessionId)
  ) {
    return null;
  }
  const stateDir = options.stateDir ?? defaultCopilotSessionStateDir();
  if (!stateDir) return null;
  const maxBytes = Math.max(
    DEFAULT_TAIL_BYTES,
    Math.min(options.maxBytes ?? MAX_TAIL_BYTES, MAX_TAIL_BYTES),
  );
  const filePath = path.join(stateDir, sdkSessionId, 'events.jsonl');
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return null;
    const signature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const cacheKey = filePath.toLowerCase();
    const cached = scanCache.get(cacheKey);
    if (cached?.signature === signature) {
      scanCache.delete(cacheKey);
      scanCache.set(cacheKey, cached);
      return cached.contentActivityAt;
    }

    let end = stat.size;
    let carry = Buffer.alloc(0);
    let scanned = 0;
    let contentActivityAt = null;
    while (end > 0 && scanned < maxBytes && !contentActivityAt) {
      const length = Math.min(READ_CHUNK_BYTES, end, maxBytes - scanned);
      const start = end - length;
      const chunk = Buffer.alloc(length);
      const read = await handle.read(chunk, 0, length, start);
      const actual = read.bytesRead < chunk.length ? chunk.subarray(0, read.bytesRead) : chunk;
      const combined = carry.length > 0 ? Buffer.concat([actual, carry]) : actual;
      const firstNewline = start > 0 ? combined.indexOf(0x0a) : 0;
      if (start > 0 && firstNewline < 0) {
        carry = combined;
      } else {
        const complete = firstNewline < 0
          ? combined
          : combined.subarray(firstNewline + (start > 0 ? 1 : 0));
        contentActivityAt = parseLatestMeaningfulTimestamp(complete.toString('utf8'));
        carry = start > 0 && firstNewline >= 0
          ? combined.subarray(0, firstNewline)
          : Buffer.alloc(0);
      }
      scanned += actual.length;
      end = start;
    }

    scanCache.delete(cacheKey);
    scanCache.set(cacheKey, { signature, contentActivityAt });
    trimCache();
    return contentActivityAt;
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn(
        '[vscode-chat-bridge] Session content-recency scan failed:',
        error instanceof Error ? error.name : 'unknown',
      );
    }
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const output = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        output[index] = await mapper(items[index], index);
      }
    }),
  );
  return output;
}

export async function enrichSessionContentActivity(
  sessions,
  options = {},
) {
  if (!Array.isArray(sessions) || sessions.length === 0) return sessions;
  const rowsBySession = options.rowsBySession ??
    await lookupBatchSessionChatsReadOnly(
      sessions.map((session) => session.resource),
    );
  const stateDir = options.stateDir ?? defaultCopilotSessionStateDir();
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const maxBytes = options.maxBytes ?? MAX_TAIL_BYTES;

  return mapWithConcurrency(sessions, concurrency, async (session) => {
    if (sessionStatusUsesHostActivity(session)) {
      return {
        ...session,
        contentActivityAt: safeIsoTimestamp(session.modifiedAt) ??
          safeIsoTimestamp(session.createdAt) ??
          null,
      };
    }
    const row = selectDefaultRecencyRow(rowsBySession.get(session.resource) || []);
    const contentActivityAt = row?.sdkSessionId
      ? await readLatestSessionContentAt(row.sdkSessionId, { stateDir, maxBytes })
      : null;
    return {
      ...session,
      contentActivityAt: contentActivityAt ??
        safeIsoTimestamp(session.contentActivityAt) ??
        safeIsoTimestamp(session.createdAt) ??
        safeIsoTimestamp(session.modifiedAt) ??
        null,
    };
  });
}
