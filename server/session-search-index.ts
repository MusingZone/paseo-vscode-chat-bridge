import { promises as fsp } from "node:fs";
import path from "node:path";
import {
  defaultCopilotSessionStateDir,
  lookupBatchSessionChatsReadOnly,
} from "#bridge/store";
import { getStateDir } from "#bridge/runtime";
import type { SessionSearchMatch, SessionSummary } from "../shared/contracts";

const INDEX_VERSION = 3;
const INDEX_DIRECTORY = "session-search-index-v2";
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_EVENT_LINE_BYTES = 8 * 1024 * 1024;
const MAX_PROMPT_CHARS = 16 * 1024;
const MAX_PROMPTS_PER_TRANSCRIPT = 512;
const MAX_REPLIES_PER_TRANSCRIPT = 512;
const MAX_REPLY_CHARS = 4 * 1024;
const SEARCH_WORK_YIELD_INTERVAL_MS = 6;
const SEARCH_PERSIST_STALE_MS = 30_000;
const SDK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{5,120}$/;

interface IndexedPrompt {
  id: string;
  text: string;
  startedAt: string | null;
  role: "prompt" | "reply";
}

interface TranscriptSearchRecord {
  version: typeof INDEX_VERSION;
  sdkSessionId: string;
  fileSize: number;
  fileMtimeMs: number;
  indexedOffset: number;
  prompts: IndexedPrompt[];
}

interface SearchCatalogEntry {
  summary: SessionSummary;
  sdkSessionIds: string[];
}

export interface SessionSearchDocument {
  resource: string;
  title: string;
  folder: string | null;
  model: string | null;
  modifiedAt: string | null;
  prompts: Array<{
    text: string;
    startedAt: string | null;
    role?: "prompt" | "reply";
  }>;
}

export interface SessionContentSearchResult {
  matches: SessionSearchMatch[];
  indexedSessions: number;
  totalSessions: number;
  warming: boolean;
  tookMs: number;
}

export type SessionSearchScope =
  | "all"
  | "title"
  | "folder"
  | "model"
  | "prompt"
  | "reply";

const catalogBySession = new Map<string, SearchCatalogEntry>();
const recordsBySdkSession = new Map<string, TranscriptSearchRecord>();
const loadedRecordIds = new Set<string>();
const transcriptPostings = new Map<string, Set<string>>();
const workQueue = new Map<string, number>();
let catalogResolvePromise: Promise<void> | null = null;
let catalogResolveAtMs = 0;
let catalogFingerprint = "";
let workerPromise: Promise<void> | null = null;
let workerStopRequested = false;
let persistPending = false;
let persistInFlight = false;
const dirtyRecordIds = new Set<string>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let searchStateDirOverride: string | null = null;
let copilotStateDirOverride: string | null = null;

function searchCacheDir(): string {
  return path.join(searchStateDirOverride ?? getStateDir(), INDEX_DIRECTORY);
}

function safeIndexFilePath(sdkSessionId: string): string | null {
  if (!SDK_ID_PATTERN.test(sdkSessionId)) return null;
  return path.join(searchCacheDir(), `${sdkSessionId}.json`);
}

function transcriptFilePath(sdkSessionId: string): string | null {
  if (!SDK_ID_PATTERN.test(sdkSessionId)) return null;
  const stateDir = copilotStateDirOverride ?? defaultCopilotSessionStateDir();
  if (!stateDir) return null;
  return path.join(stateDir, sdkSessionId, "events.jsonl");
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clampPrompt(value: string, maxChars = MAX_PROMPT_CHARS): string {
  return value.length > maxChars
    ? value.slice(0, maxChars)
    : value;
}

// Prompts and replies have separate budgets so chatty agent replies can never
// evict older user prompts from the index.
function capIndexedEntries(entries: IndexedPrompt[]): IndexedPrompt[] {
  let prompts = 0;
  let replies = 0;
  const kept: IndexedPrompt[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.role === "reply") {
      if (replies >= MAX_REPLIES_PER_TRANSCRIPT) continue;
      replies += 1;
    } else {
      if (prompts >= MAX_PROMPTS_PER_TRANSCRIPT) continue;
      prompts += 1;
    }
    kept.push(entry);
  }
  return kept.reverse();
}

export function normalizeSessionSearchText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}_.#/@+-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactSearchText(value: string): string {
  return normalizeSessionSearchText(value).replace(/\s+/g, "");
}

function boundedEditDistance(
  left: string,
  right: string,
  maxDistance = 2,
): number {
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > maxDistance) return maxDistance + 1;
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  const current = new Array<number>(right.length + 1);
  for (let row = 1; row <= left.length; row += 1) {
    current[0] = row;
    let rowMin = row;
    for (let column = 1; column <= right.length; column += 1) {
      const substitution = left[row - 1] === right[column - 1] ? 0 : 1;
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + substitution,
      );
      rowMin = Math.min(rowMin, current[column]);
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    for (let column = 0; column <= right.length; column += 1) {
      previous[column] = current[column];
    }
  }
  return previous[right.length];
}

function isSubsequence(needle: string, haystack: string): boolean {
  let cursor = 0;
  for (const char of haystack) {
    if (char === needle[cursor]) cursor += 1;
    if (cursor >= needle.length) return true;
  }
  return false;
}

export function extractSessionSearchTerms(query: string): string[] {
  const normalized = normalizeSessionSearchText(query);
  if (!normalized) return [];
  const terms = new Set<string>();
  const chunks = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[a-z0-9_.#/@+-]+/gu) ?? [];
  for (const chunk of chunks) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u.test(chunk)) {
      terms.add(chunk);
      if (chunk.length > 1) {
        for (let index = 0; index < chunk.length - 1; index += 1) {
          terms.add(chunk.slice(index, index + 2));
        }
      }
      if (chunk.length > 2) {
        for (let index = 0; index < chunk.length - 2; index += 1) {
          terms.add(chunk.slice(index, index + 3));
        }
      }
    } else {
      terms.add(chunk);
    }
  }
  return [...terms].filter((term) => term.length > 0);
}

function extractCoreSessionSearchTerms(query: string): string[] {
  const normalized = normalizeSessionSearchText(query);
  if (!normalized) return [];
  const chunks =
    normalized.match(
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[a-z0-9_.#/@+-]+/gu,
    ) ?? [];
  return [...new Set(chunks)].filter((term) => term.length > 0);
}

function indexingKeysForText(value: string): string[] {
  const normalized = normalizeSessionSearchText(value);
  if (!normalized) return [];
  const keys = new Set<string>(extractSessionSearchTerms(normalized));
  const compact = normalized.replace(/\s+/g, "");
  for (let index = 0; index <= compact.length - 3; index += 1) {
    keys.add(`g:${compact.slice(index, index + 3)}`);
  }
  return [...keys];
}

function addTranscriptPostings(sdkSessionId: string, record: TranscriptSearchRecord): void {
  for (const prompt of record.prompts) {
    for (const key of indexingKeysForText(prompt.text)) {
      let sessions = transcriptPostings.get(key);
      if (!sessions) {
        sessions = new Set();
        transcriptPostings.set(key, sessions);
      }
      sessions.add(sdkSessionId);
    }
  }
}

function scoreSearchText(
  value: string,
  normalizedQuery: string,
  compactQuery: string,
  terms: readonly string[],
): number {
  const normalized = normalizeSessionSearchText(value);
  if (!normalized) return 0;
  const compact = compactSearchText(value);
  let score = 0;
  if (normalized === normalizedQuery) score += 180;
  else if (normalized.includes(normalizedQuery)) score += 120;
  if (compactQuery.length >= 2 && compact.includes(compactQuery)) score += 45;

  const words = normalized.split(" ").filter(Boolean);
  let matchedTerms = 0;
  for (const term of terms) {
    if (term.length === 0) continue;
    if (normalized.includes(term)) {
      score += term.length >= 4 ? 34 : 18;
      matchedTerms += 1;
      continue;
    }
    let fuzzy = 0;
    if (/^[a-z0-9_.#/@+-]+$/i.test(term) && term.length >= 4) {
      for (const word of words) {
        if (Math.abs(word.length - term.length) > 2 || word.length < 4) continue;
        const distance = boundedEditDistance(term, word, term.length >= 8 ? 2 : 1);
        if (distance === 0) {
          fuzzy = 22;
          break;
        }
        if (distance === 1) fuzzy = 15;
        else if (distance === 2) fuzzy = Math.max(fuzzy, 8);
      }
    }
    if (fuzzy === 0 && term.length >= 4 && isSubsequence(term, compact)) fuzzy = 5;
    if (
      fuzzy === 0 &&
      term.length >= 4 &&
      /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u.test(term)
    ) {
      let sharedBigrams = 0;
      for (let index = 0; index < term.length - 1; index += 1) {
        if (compact.includes(term.slice(index, index + 2))) sharedBigrams += 1;
      }
      const requiredBigrams = Math.ceil((term.length - 1) * 0.5);
      if (sharedBigrams >= requiredBigrams) fuzzy = 6;
    }
    if (fuzzy > 0) {
      score += fuzzy;
      matchedTerms += 1;
    }
  }
  if (matchedTerms === 0) return 0;
  score += Math.min(30, matchedTerms * 3);
  return score;
}

function snippetForMatch(text: string, terms: readonly string[], maxChars = 220): string {
  const compact = normalizeWhitespace(text);
  if (compact.length <= maxChars) return compact;
  let matchIndex = -1;
  const normalized = compact.toLocaleLowerCase();
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    const index = normalized.indexOf(term.toLocaleLowerCase());
    if (index >= 0) {
      matchIndex = index;
      break;
    }
  }
  if (matchIndex < 0) return `${compact.slice(0, maxChars - 1)}…`;
  const before = Math.floor(maxChars * 0.35);
  const start = Math.max(0, matchIndex - before);
  const end = Math.min(compact.length, start + maxChars - 1);
  return `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`;
}

export function rankSessionSearchDocuments(
  query: string,
  documents: readonly SessionSearchDocument[],
  limit = 40,
  nowMs = Date.now(),
  scope: SessionSearchScope = "all",
): SessionSearchMatch[] {
  const normalizedQuery = normalizeSessionSearchText(query);
  if (!normalizedQuery) return [];
  const compactQuery = compactSearchText(normalizedQuery);
  const terms = extractSessionSearchTerms(normalizedQuery);
  const coreTerms = extractCoreSessionSearchTerms(normalizedQuery);
  const matches: SessionSearchMatch[] = [];
  for (const document of documents) {
    let bestScore = 0;
    let bestField: SessionSearchMatch["field"] = "prompt";
    let bestSnippet = "";
    let bestMatchedAt: string | null = null;
    const candidates: Array<{
      value: string;
      field: SessionSearchMatch["field"];
      matchedAt: string | null;
      bonus: number;
    }> = [
      { value: document.title, field: "title", matchedAt: null, bonus: 24 },
      { value: document.folder ?? "", field: "folder", matchedAt: null, bonus: 8 },
      { value: document.model ?? "", field: "model", matchedAt: null, bonus: 6 },
      ...document.prompts.map((prompt) => ({
        value: prompt.text,
        field: prompt.role ?? "prompt",
        matchedAt: prompt.startedAt,
        bonus: 18,
      })),
    ];
    for (const candidate of candidates) {
      if (scope !== "all" && candidate.field !== scope) continue;
      const textScore = scoreSearchText(
        candidate.value,
        normalizedQuery,
        compactQuery,
        terms,
      );
      const total = textScore + (textScore > 0 ? candidate.bonus : 0);
      const coreMatchCount = coreTerms.filter(
        (term) =>
          scoreSearchText(
            candidate.value,
            term,
            compactSearchText(term),
            [term],
          ) > 0,
      ).length;
      const requiredCoreMatches = Math.min(2, Math.max(1, coreTerms.length));
      if (coreMatchCount < requiredCoreMatches) continue;
      if (total > bestScore) {
        bestScore = total;
        bestField = candidate.field;
        bestSnippet = snippetForMatch(candidate.value, coreTerms);
        bestMatchedAt = candidate.matchedAt;
      }
    }
    if (bestScore <= 0) continue;
    const modifiedMs = Date.parse(document.modifiedAt ?? "");
    if (Number.isFinite(modifiedMs)) {
      const ageDays = Math.max(0, nowMs - modifiedMs) / 86_400_000;
      bestScore += Math.max(0, 12 - Math.min(12, ageDays / 2));
    }
    matches.push({
      sessionUri: document.resource,
      score: Math.round(bestScore * 100) / 100,
      field: bestField,
      snippet: bestSnippet,
      matchedAt: bestMatchedAt,
    });
  }
  matches.sort((left, right) =>
    right.score - left.score ||
    (Date.parse(documents.find((doc) => doc.resource === right.sessionUri)?.modifiedAt ?? "") || 0) -
      (Date.parse(documents.find((doc) => doc.resource === left.sessionUri)?.modifiedAt ?? "") || 0) ||
    left.sessionUri.localeCompare(right.sessionUri),
  );
  return matches.slice(0, Math.max(1, Math.min(100, limit)));
}

function parseIndexedRecord(raw: unknown): TranscriptSearchRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (
    record.version !== INDEX_VERSION ||
    typeof record.sdkSessionId !== "string" ||
    !SDK_ID_PATTERN.test(record.sdkSessionId) ||
    !Array.isArray(record.prompts)
  ) {
    return null;
  }
  const prompts: IndexedPrompt[] = [];
  for (const rawPrompt of record.prompts) {
    if (!rawPrompt || typeof rawPrompt !== "object") continue;
    const prompt = rawPrompt as Record<string, unknown>;
    if (typeof prompt.text !== "string" || !prompt.text.trim()) continue;
    const role = prompt.role === "reply" ? "reply" : "prompt";
    prompts.push({
      id: typeof prompt.id === "string" ? prompt.id : "",
      text: clampPrompt(
        prompt.text,
        role === "reply" ? MAX_REPLY_CHARS : MAX_PROMPT_CHARS,
      ),
      startedAt: typeof prompt.startedAt === "string" ? prompt.startedAt : null,
      role,
    });
  }
  const fileSize =
    typeof record.fileSize === "number" && Number.isFinite(record.fileSize)
      ? Math.max(0, Math.floor(record.fileSize))
      : 0;
  const indexedOffset =
    typeof record.indexedOffset === "number" && Number.isFinite(record.indexedOffset)
      ? Math.max(0, Math.floor(record.indexedOffset))
      : 0;
  return {
    version: INDEX_VERSION,
    sdkSessionId: record.sdkSessionId,
    fileSize,
    fileMtimeMs:
      typeof record.fileMtimeMs === "number" && Number.isFinite(record.fileMtimeMs)
        ? record.fileMtimeMs
        : 0,
    indexedOffset: Math.min(indexedOffset, fileSize),
    prompts: capIndexedEntries(prompts),
  };
}

async function readCachedRecord(sdkSessionId: string): Promise<TranscriptSearchRecord | null> {
  const existing = recordsBySdkSession.get(sdkSessionId);
  if (existing) return existing;
  if (loadedRecordIds.has(sdkSessionId)) return null;
  const cachePath = safeIndexFilePath(sdkSessionId);
  if (!cachePath) return null;
  loadedRecordIds.add(sdkSessionId);
  try {
    const stat = await fsp.stat(cachePath);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return null;
    const parsed = parseIndexedRecord(JSON.parse(await fsp.readFile(cachePath, "utf8")));
    if (parsed) {
      recordsBySdkSession.set(sdkSessionId, parsed);
      addTranscriptPostings(sdkSessionId, parsed);
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        `[vscode-chat-bridge] prompt_search_cache_read_failed code=${String(
          (error as NodeJS.ErrnoException)?.code ?? "unknown",
        ).replace(/[^A-Za-z0-9_.-]/g, "")}`,
      );
    }
    return null;
  }
}

function parsePromptLine(line: Buffer): IndexedPrompt | null {
  const text = line.toString("utf8");
  if (
    !/"type"\s*:\s*"user\.message"/.test(text) &&
    !/"type"\s*:\s*"assistant\.message"/.test(text)
  ) {
    return null;
  }
  try {
    const event = JSON.parse(text) as {
      id?: unknown;
      type?: unknown;
      timestamp?: unknown;
      agentId?: unknown;
      data?: {
        content?: unknown;
        transformedContent?: unknown;
      };
    };
    if (event.agentId) return null;
    const role =
      event.type === "assistant.message"
        ? "reply"
        : event.type === "user.message"
          ? "prompt"
          : null;
    if (!role) return null;
    const raw =
      typeof event.data?.content === "string"
        ? event.data.content
        : role === "prompt" && typeof event.data?.transformedContent === "string"
          ? event.data.transformedContent
          : "";
    const prompt = clampPrompt(
      raw.trim(),
      role === "reply" ? MAX_REPLY_CHARS : MAX_PROMPT_CHARS,
    );
    if (!prompt) return null;
    const startedAt =
      typeof event.timestamp === "string" ? event.timestamp : null;
    const id =
      typeof event.id === "string" && event.id
        ? event.id
        : `${startedAt ?? "unknown"}:${prompt.length}:${prompt.slice(0, 80)}`;
    return { id, text: prompt, startedAt, role };
  } catch {
    return null;
  }
}

async function scanTranscript(sdkSessionId: string): Promise<boolean> {
  const transcriptPath = transcriptFilePath(sdkSessionId);
  if (!transcriptPath) return false;
  let cached = await readCachedRecord(sdkSessionId);
  let stat: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    stat = await fsp.stat(transcriptPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        `[vscode-chat-bridge] prompt_search_stat_failed code=${String(
          (error as NodeJS.ErrnoException)?.code ?? "unknown",
        ).replace(/[^A-Za-z0-9_.-]/g, "")}`,
      );
    }
    return false;
  }
  if (!stat.isFile()) return false;
  if (
    cached &&
    cached.fileSize === stat.size &&
    cached.fileMtimeMs === stat.mtimeMs &&
    cached.indexedOffset === cached.fileSize
  ) {
    return false;
  }
  if (
    !cached ||
    stat.size < cached.fileSize ||
    stat.size < cached.indexedOffset ||
    (stat.size === cached.fileSize && cached.fileMtimeMs !== stat.mtimeMs)
  ) {
    cached = {
      version: INDEX_VERSION,
      sdkSessionId,
      fileSize: 0,
      fileMtimeMs: 0,
      indexedOffset: 0,
      prompts: [],
    };
  }

  let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
  let startOffset = cached.indexedOffset;
  let pending = Buffer.alloc(0);
  let discardingLargeLine = false;
  let safeOffset = startOffset;
  let absoluteOffset = startOffset;
  let chunksSinceYield = 0;
  const nextPrompts = [...cached.prompts];
  const seenIds = new Set(nextPrompts.map((prompt) => prompt.id));
  try {
    handle = await fsp.open(transcriptPath, "r");
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (absoluteOffset < stat.size) {
      const toRead = Math.min(chunk.length, stat.size - absoluteOffset);
      const { bytesRead } = await handle.read(chunk, 0, toRead, absoluteOffset);
      if (bytesRead <= 0) break;
      let data = chunk.subarray(0, bytesRead);
      const readStart = absoluteOffset;
      absoluteOffset += bytesRead;

      if (discardingLargeLine) {
        const newline = data.indexOf(0x0a);
        if (newline < 0) {
          safeOffset = absoluteOffset;
          continue;
        }
        discardingLargeLine = false;
        safeOffset = readStart + newline + 1;
        data = data.subarray(newline + 1);
      }

      let combined = pending.length > 0
        ? Buffer.concat([pending, data], pending.length + data.length)
        : data;
      const combinedStart = absoluteOffset - combined.length;
      let cursor = 0;
      let newline = combined.indexOf(0x0a, cursor);
      while (newline >= 0) {
        const line = combined.subarray(cursor, newline);
        if (line.length > 0) {
          const prompt = parsePromptLine(line);
          if (prompt && !seenIds.has(prompt.id)) {
            seenIds.add(prompt.id);
            nextPrompts.push(prompt);
          }
        }
        cursor = newline + 1;
        safeOffset = combinedStart + cursor;
        newline = combined.indexOf(0x0a, cursor);
      }
      pending = combined.subarray(cursor);
      if (pending.length > MAX_EVENT_LINE_BYTES) {
        pending = Buffer.alloc(0);
        discardingLargeLine = true;
        safeOffset = absoluteOffset;
      }
      chunksSinceYield += 1;
      if (chunksSinceYield >= 8) {
        chunksSinceYield = 0;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  } finally {
    await handle?.close();
  }

  const updated: TranscriptSearchRecord = {
    version: INDEX_VERSION,
    sdkSessionId,
    fileSize: stat.size,
    fileMtimeMs: stat.mtimeMs,
    indexedOffset: safeOffset,
    prompts: capIndexedEntries(nextPrompts),
  };
  recordsBySdkSession.set(sdkSessionId, updated);
  addTranscriptPostings(sdkSessionId, updated);
  persistPending = true;
  dirtyRecordIds.add(sdkSessionId);
  schedulePersist();
  return updated.indexedOffset > cached.indexedOffset || updated.prompts.length > cached.prompts.length;
}

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistPendingRecords();
  }, SEARCH_PERSIST_STALE_MS);
  persistTimer.unref?.();
}

async function persistPendingRecords(): Promise<void> {
  if (!persistPending || persistInFlight) return;
  persistInFlight = true;
  persistPending = false;
  try {
    const dir = searchCacheDir();
    try {
      await fsp.mkdir(dir, { recursive: true });
    } catch (error) {
      console.warn(
        `[vscode-chat-bridge] prompt_search_cache_dir_failed code=${String(
          (error as NodeJS.ErrnoException)?.code ?? "unknown",
        ).replace(/[^A-Za-z0-9_.-]/g, "")}`,
      );
      return;
    }
    for (const sdkSessionId of [...dirtyRecordIds]) {
      const record = recordsBySdkSession.get(sdkSessionId);
      if (!record) continue;
      const destination = safeIndexFilePath(record.sdkSessionId);
      if (!destination) continue;
      const temporary = `${destination}.tmp-${process.pid}`;
      try {
        await fsp.writeFile(temporary, JSON.stringify(record), "utf8");
        await fsp.rename(temporary, destination);
        dirtyRecordIds.delete(sdkSessionId);
      } catch (error) {
        await fsp.rm(temporary, { force: true }).catch(() => {});
        console.warn(
          `[vscode-chat-bridge] prompt_search_cache_write_failed code=${String(
            (error as NodeJS.ErrnoException)?.code ?? "unknown",
          ).replace(/[^A-Za-z0-9_.-]/g, "")}`,
        );
      }
    }
  } finally {
    persistInFlight = false;
    if (persistPending) schedulePersist();
  }
}

function queueCatalogWork(): void {
  for (const entry of catalogBySession.values()) {
    const modifiedMs = Date.parse(entry.summary.modifiedAt ?? "") || 0;
    for (const sdkSessionId of entry.sdkSessionIds) {
      const existing = workQueue.get(sdkSessionId);
      if (existing === undefined || modifiedMs > existing) {
        workQueue.set(sdkSessionId, modifiedMs);
      }
    }
  }
  void runSearchWorker();
}

async function runSearchWorker(): Promise<void> {
  if (workerPromise) return workerPromise;
  workerPromise = (async () => {
    let lastYieldAt = Date.now();
    while (!workerStopRequested && workQueue.size > 0) {
      let selected: [string, number] | null = null;
      for (const candidate of workQueue) {
        if (!selected || candidate[1] > selected[1]) selected = candidate;
      }
      if (!selected) break;
      workQueue.delete(selected[0]);
      try {
        await scanTranscript(selected[0]);
      } catch (error) {
        console.warn(
          `[vscode-chat-bridge] prompt_search_scan_failed code=${String(
            (error as NodeJS.ErrnoException)?.code ?? "unknown",
          ).replace(/[^A-Za-z0-9_.-]/g, "")}`,
        );
      }
      if (Date.now() - lastYieldAt >= SEARCH_WORK_YIELD_INTERVAL_MS) {
        lastYieldAt = Date.now();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  })().finally(() => {
    workerPromise = null;
    if (!workerStopRequested && workQueue.size > 0) void runSearchWorker();
    else if (persistPending) void persistPendingRecords();
  });
  return workerPromise;
}

export function updateSessionSearchCatalog(
  sessions: readonly SessionSummary[],
): void {
  workerStopRequested = false;
  const nextFingerprint = JSON.stringify(
    sessions.map((session) => [
      session.resource,
      session.modifiedAt ?? "",
      session.title,
    ]),
  );
  for (const session of sessions) {
    catalogBySession.set(session.resource, {
      summary: session,
      sdkSessionIds: catalogBySession.get(session.resource)?.sdkSessionIds ?? [],
    });
  }
  const currentResources = new Set(sessions.map((session) => session.resource));
  for (const resource of catalogBySession.keys()) {
    if (!currentResources.has(resource)) catalogBySession.delete(resource);
  }

  const nowMs = Date.now();
  queueCatalogWork();
  if (
    catalogResolvePromise ||
    (nextFingerprint === catalogFingerprint && nowMs - catalogResolveAtMs < SEARCH_PERSIST_STALE_MS)
  ) {
    return;
  }
  catalogFingerprint = nextFingerprint;
  catalogResolveAtMs = nowMs;
  catalogResolvePromise = (async () => {
    const rows = await lookupBatchSessionChatsReadOnly(
      sessions.map((session) => session.resource),
    );
    for (const session of sessions) {
      const sdkSessionIds = [
        ...new Set(
          (rows.get(session.resource) ?? [])
            .map((row) => row.sdkSessionId)
            .filter(
              (id): id is string =>
                typeof id === "string" && SDK_ID_PATTERN.test(id),
            ),
        ),
      ];
      catalogBySession.set(session.resource, { summary: session, sdkSessionIds });
    }
    queueCatalogWork();
  })()
    .catch((error: unknown) => {
      console.warn(
        `[vscode-chat-bridge] prompt_search_catalog_failed code=${
          error instanceof Error
            ? error.name.replace(/[^A-Za-z0-9_.-]/g, "")
            : "unknown"
        }`,
      );
    })
    .finally(() => {
      catalogResolvePromise = null;
    });
}

function buildSearchDocuments(): SessionSearchDocument[] {
  return [...catalogBySession.values()]
    .map((entry) => ({
      resource: entry.summary.resource,
      title: entry.summary.title,
      folder: entry.summary.folder,
      model: entry.summary.model,
      modifiedAt: entry.summary.modifiedAt,
      prompts: entry.sdkSessionIds.flatMap((sdkSessionId) => {
        const record = recordsBySdkSession.get(sdkSessionId);
        return record
          ? record.prompts.map((prompt) => ({
              text: prompt.text,
              startedAt: prompt.startedAt,
              role: prompt.role,
            }))
          : [];
      }),
    }));
}

function promptCandidateSessionUris(query: string): Set<string> {
  const candidateSdkSessionIds = new Set<string>();
  for (const key of indexingKeysForText(query)) {
    const matches = transcriptPostings.get(key);
    if (!matches) continue;
    for (const sdkSessionId of matches) candidateSdkSessionIds.add(sdkSessionId);
  }
  const candidateSessionUris = new Set<string>();
  for (const entry of catalogBySession.values()) {
    if (
      entry.sdkSessionIds.some((sdkSessionId) =>
        candidateSdkSessionIds.has(sdkSessionId),
      )
    ) {
      candidateSessionUris.add(entry.summary.resource);
    }
  }
  return candidateSessionUris;
}

export async function searchSessionContent(
  query: string,
  limit = 40,
  scope: SessionSearchScope = "all",
): Promise<SessionContentSearchResult> {
  const startedAtMs = Date.now();
  const candidateSessionUris = promptCandidateSessionUris(query);
  const documents = buildSearchDocuments().map((document) => ({
    ...document,
    prompts:
      candidateSessionUris.size === 0 ||
      candidateSessionUris.has(document.resource)
        ? document.prompts
        : [],
  }));
  const matches = rankSessionSearchDocuments(
    query,
    documents,
    limit,
    startedAtMs,
    scope,
  );
  const indexedSessions = [...catalogBySession.values()].filter((entry) =>
    entry.sdkSessionIds.some((sdkSessionId) =>
      recordsBySdkSession.has(sdkSessionId),
    ),
  ).length;
  const warming =
    catalogBySession.size === 0 ||
    workerPromise !== null ||
    catalogResolvePromise !== null ||
    workQueue.size > 0;
  return {
    matches,
    indexedSessions,
    totalSessions: catalogBySession.size,
    warming,
    tookMs: Math.max(0, Date.now() - startedAtMs),
  };
}

export function resetSessionSearchIndexForTests(
  options: { stateDir?: string; copilotStateDir?: string } = {},
): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  catalogBySession.clear();
  recordsBySdkSession.clear();
  loadedRecordIds.clear();
  transcriptPostings.clear();
  workQueue.clear();
  workerPromise = null;
  workerStopRequested = false;
  catalogResolvePromise = null;
  catalogResolveAtMs = 0;
  catalogFingerprint = "";
  persistPending = false;
  persistInFlight = false;
  dirtyRecordIds.clear();
  searchStateDirOverride = options.stateDir ?? null;
  copilotStateDirOverride = options.copilotStateDir ?? null;
}

export function stopSessionSearchIndex(): void {
  workerStopRequested = true;
  workQueue.clear();
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  void persistPendingRecords();
}
