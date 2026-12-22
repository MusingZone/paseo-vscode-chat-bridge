import fsp from "node:fs/promises";
import path from "node:path";
import {
  defaultCopilotSessionStateDir,
  lookupBatchSessionChatsReadOnly,
} from "#bridge/store";
import { extractPromptFileLinks } from "../shared/file-links";

const DEFAULT_TAIL_BYTES = 512 * 1024;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const MAX_STRING_BYTES = 256 * 1024;
const MAX_NESTED_JSON_STRING_BYTES = 64 * 1024;
const MAX_OBJECT_VALUES = 8_192;
const MAX_CANDIDATES_PER_SESSION = 128;
const MAX_CACHE_ENTRIES = 2_048;
const READ_CONCURRENCY = 6;

export interface SessionArtifactPathCandidate {
  path: string;
  activityAt: string | null;
  source: "modified_file" | "tool" | "message";
}

interface CacheEntry {
  signature: string;
  candidates: SessionArtifactPathCandidate[];
}

const cache = new Map<string, CacheEntry>();
let cacheHits = 0;
let cacheMisses = 0;

export function clearSessionFileIndexCacheForTests(): void {
  cache.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

export function getSessionFileIndexCacheStatsForTests(): {
  entries: number;
  hits: number;
  misses: number;
} {
  return { entries: cache.size, hits: cacheHits, misses: cacheMisses };
}

function safeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function candidateSourceForEvent(type: string): SessionArtifactPathCandidate["source"] {
  if (type.includes("shutdown") || type.includes("checkpoint")) return "modified_file";
  return type.includes("tool.") ? "tool" : "message";
}

function mergeCandidate(
  candidates: Map<string, SessionArtifactPathCandidate>,
  rawPath: string,
  activityAt: string | null,
  source: SessionArtifactPathCandidate["source"],
): void {
  const clean = rawPath.trim();
  if (!clean) return;
  const key = clean.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const previous = candidates.get(key);
  if (
    previous &&
    (Date.parse(previous.activityAt || "") || 0) >=
      (Date.parse(activityAt || "") || 0)
  ) {
    return;
  }
  candidates.set(key, { path: clean, activityAt, source });
}

function collectStringPaths(
  value: string,
  candidates: Map<string, SessionArtifactPathCandidate>,
  activityAt: string | null,
  source: SessionArtifactPathCandidate["source"],
  visitedValues: { count: number },
): void {
  visitedValues.count += 1;
  if (visitedValues.count > MAX_OBJECT_VALUES) return;
  if (!value) return;
  const byteLength = Buffer.byteLength(value, "utf8");
  if (value.includes("*** Begin Patch")) {
    for (const line of value.split(/\r?\n/)) {
      const header = /^\*\*\* (?:Add|Delete|Update) File:\s+(.+?)\s*$/.exec(line);
      if (header?.[1]) {
        mergeCandidate(candidates, header[1], activityAt, source);
      }
      const move = /^\*\*\* Move to:\s+(.+?)\s*$/.exec(line);
      if (move?.[1]) {
        mergeCandidate(candidates, move[1], activityAt, source);
      }
    }
    return;
  }
  if (byteLength > MAX_STRING_BYTES) return;
  if (!/[\\/]|(?:\.[A-Za-z0-9]{1,12}\b)/.test(value)) return;
  for (const ref of extractPromptFileLinks(value)) {
    mergeCandidate(candidates, ref.path, activityAt, source);
  }
}

function collectObjectPaths(
  value: unknown,
  candidates: Map<string, SessionArtifactPathCandidate>,
  activityAt: string | null,
  source: SessionArtifactPathCandidate["source"],
  visitedValues: { count: number },
  depth = 0,
): void {
  if (depth > 7 || visitedValues.count > MAX_OBJECT_VALUES) return;
  if (typeof value === "string") {
    collectStringPaths(value, candidates, activityAt, source, visitedValues);
    const trimmed = value.trim();
    if (
      Buffer.byteLength(trimmed, "utf8") <= MAX_NESTED_JSON_STRING_BYTES &&
      (trimmed.startsWith("{") || trimmed.startsWith("["))
    ) {
      try {
        collectObjectPaths(
          JSON.parse(trimmed),
          candidates,
          activityAt,
          source,
          visitedValues,
          depth + 1,
        );
      } catch {
        // Not JSON; the plain-text path pass above is still useful.
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const child of value.slice(0, 2048)) {
      collectObjectPaths(
        child,
        candidates,
        activityAt,
        source,
        visitedValues,
        depth + 1,
      );
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    visitedValues.count += 1;
    if (visitedValues.count > MAX_OBJECT_VALUES) return;
    const keySource =
      /^(?:filesModified|filesCreated|filesChanged|filePaths)$/i.test(key)
        ? "modified_file"
        : source;
    if (typeof child === "string" && keySource === "modified_file") {
      mergeCandidate(candidates, child, activityAt, keySource);
      continue;
    }
    collectObjectPaths(
      child,
      candidates,
      activityAt,
      keySource,
      visitedValues,
      depth + 1,
    );
  }
}

function collectEventPaths(
  event: Record<string, unknown>,
  candidates: Map<string, SessionArtifactPathCandidate>,
): void {
  const type = typeof event.type === "string" ? event.type : "";
  const data =
    event.data && typeof event.data === "object"
      ? (event.data as Record<string, unknown>)
      : {};
  const activityAt = safeIsoTimestamp(event.timestamp);
  const source = candidateSourceForEvent(type);
  const visitedValues = { count: 0 };

  if (
    type === "assistant.message" ||
    type === "user.message" ||
    type === "tool.execution_start" ||
    type === "tool.execution_complete"
  ) {
    collectObjectPaths(
      data,
      candidates,
      activityAt,
      source,
      visitedValues,
    );
  }

  if (type.includes("shutdown") || type.includes("checkpoint")) {
    const direct =
      (data.codeChanges as unknown) ??
      ((data.accountingSnapshot as Record<string, unknown> | undefined)?.codeChanges);
    collectObjectPaths(
      direct,
      candidates,
      activityAt,
      "modified_file",
      visitedValues,
    );
  }
}

export async function readSdkArtifactPathCandidates(
  sdkSessionId: string,
  options: { stateDir?: string | null; maxBytes?: number; pathQuery?: string } = {},
): Promise<SessionArtifactPathCandidate[]> {
  if (!/^[a-z0-9][a-z0-9._-]{5,80}$/i.test(sdkSessionId)) return [];
  const stateDir = options.stateDir ?? defaultCopilotSessionStateDir();
  if (!stateDir) return [];
  const filePath = path.join(stateDir, sdkSessionId, "events.jsonl");
  const maxBytes = Math.max(
    DEFAULT_TAIL_BYTES,
    Math.min(options.maxBytes ?? DEFAULT_TAIL_BYTES, MAX_TAIL_BYTES),
  );
  const normalizedPathQuery = String(options.pathQuery || "").trim().toLocaleLowerCase();
  let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
  try {
    handle = await fsp.open(filePath, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return [];
    const length = Math.min(maxBytes, stat.size);
    const signature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${length}:${normalizedPathQuery}`;
    const cacheKey = filePath.toLowerCase();
    const cached = cache.get(cacheKey);
    if (cached?.signature === signature) {
      cacheHits += 1;
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      return cached.candidates;
    }
    cacheMisses += 1;

    const start = stat.size - length;
    const bytes = Buffer.alloc(length);
    await handle.read(bytes, 0, length, start);
    const text = bytes.toString("utf8");
    const lowerText = text.toLocaleLowerCase();
    const queryNeedles = /[\\/_\-\s]/.test(normalizedPathQuery)
      ? normalizedPathQuery
          .match(/[\p{L}\p{N}]{4,}/gu)
          ?.filter((value, index, all) => all.indexOf(value) === index)
          .slice(0, 4)
      : undefined;
    if (
      queryNeedles?.length &&
      !queryNeedles.every((needle) => lowerText.includes(needle))
    ) {
      return [];
    }
    const lines = text.split(/\r?\n/);
    if (start > 0) lines.shift();
    const candidates = new Map<string, SessionArtifactPathCandidate>();
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (event && typeof event === "object") {
          collectEventPaths(event as Record<string, unknown>, candidates);
        }
      } catch {
        // Ignore a truncated final line or a malformed historical event.
      }
      if (index % 160 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    const sorted = [...candidates.values()]
      .sort(
        (left, right) =>
          (Date.parse(right.activityAt || "") || 0) -
          (Date.parse(left.activityAt || "") || 0),
      )
      .slice(0, MAX_CANDIDATES_PER_SESSION);
    cache.delete(cacheKey);
    cache.set(cacheKey, { signature, candidates: sorted });
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
    return sorted;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      console.warn(
        "[vscode-chat-bridge] Session file-index scan failed:",
        error instanceof Error ? error.name : "unknown",
      );
    }
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++;
        output[index] = await mapper(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return output;
}

export async function readSessionArtifactPathIndex(
  sessionUris: readonly string[],
  options: {
    stateDir?: string | null;
    maxBytes?: number;
    concurrency?: number;
    pathQuery?: string;
  } = {},
): Promise<Map<string, SessionArtifactPathCandidate[]>> {
  const rowsBySession = await lookupBatchSessionChatsReadOnly([...sessionUris]);
  const jobs = sessionUris.flatMap((sessionUri) => {
    const rows = (rowsBySession.get(sessionUri) || [])
      .filter((row) => !row.parentChat && Boolean(row.sdkSessionId));
    return rows.map((row) => ({
      sessionUri,
      sdkSessionId: row.sdkSessionId as string,
    }));
  });
  const scanned = await mapWithConcurrency(
    jobs,
    options.concurrency ?? READ_CONCURRENCY,
    async (job) => ({
      sessionUri: job.sessionUri,
      candidates: await readSdkArtifactPathCandidates(job.sdkSessionId, options),
    }),
  );
  const merged = new Map<string, Map<string, SessionArtifactPathCandidate>>();
  for (const item of scanned) {
    const sessionMap = merged.get(item.sessionUri) ?? new Map();
    for (const candidate of item.candidates) {
      mergeCandidate(
        sessionMap,
        candidate.path,
        candidate.activityAt,
        candidate.source,
      );
    }
    merged.set(item.sessionUri, sessionMap);
  }
  return new Map(
    [...merged].map(([sessionUri, candidates]) => [
      sessionUri,
      [...candidates.values()]
        .sort(
          (left, right) =>
            (Date.parse(right.activityAt || "") || 0) -
            (Date.parse(left.activityAt || "") || 0),
        )
        .slice(0, MAX_CANDIDATES_PER_SESSION),
    ]),
  );
}
