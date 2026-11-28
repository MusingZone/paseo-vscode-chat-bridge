import type {
  ChatSummary,
  SessionSummary,
  SessionUsage,
  StatusKey,
  Turn,
  TurnUsage,
} from "./contracts";

export const MAX_SESSION_URI_CHARS = 512;

/**
 * Validate a VS Code Agent Host session URI coming from external navigation
 * parameters (notification `data.session`, screen `params.session`, or push
 * routing payloads). Accepts only `ahp-session:/<non-empty, non-slash-only id>`
 * within `MAX_SESSION_URI_CHARS` with no whitespace, control characters, or
 * Expo push tokens.
 */
export function sanitizeSessionUriParam(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SESSION_URI_CHARS) return null;
  if (!trimmed.startsWith("ahp-session:/")) return null;
  const rest = trimmed.slice("ahp-session:/".length);
  if (!rest) return null;
  let hasNonSlash = false;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest.charCodeAt(i) !== 0x2f /* '/' */) {
      hasNonSlash = true;
      break;
    }
  }
  if (!hasNonSlash) return null;
  const EXPO_TOKEN_PREFIX = "Exponent" + "PushToken[";
  if (trimmed.includes(EXPO_TOKEN_PREFIX)) return null;
  if (/[\u0000-\u0020\u007f-\u009f\s]/.test(trimmed)) return null;
  return trimmed;
}

export function shortIdFromUri(uri: string | null | undefined): string {
  if (!uri) return "";
  const idx = uri.lastIndexOf("/");
  const id = idx >= 0 ? uri.slice(idx + 1) : uri;
  return id.slice(0, 8);
}

export function statusDisplayLabel(key: StatusKey): string {
  switch (key) {
    case "input":
      return "需输入";
    case "running":
      return "运行中";
    case "error":
      return "出错";
    case "idle":
      return "空闲";
    default:
      return "未知";
  }
}

export function formatRelativeTimeZh(isoString: string | null | undefined, nowMs = Date.now()): string {
  if (!isoString) return "";
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}小时前`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}天前`;
  return `${Math.floor(days / 30)}个月前`;
}

export function formatDurationZh(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.floor(seconds);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 && m < 5 ? `${m}分${remS}秒` : `${m}分钟`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}小时${remM}分` : `${h}小时`;
}

export function formatClockHm(isoString: string | null | undefined): string {
  if (!isoString) return "";
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function toolStatusDisplay(status: string): { symbol: string; label: string; tone: "active" | "warn" | "error" | "ok" } {
  switch (status) {
    case "running":
      return { symbol: "…", label: "运行中", tone: "active" };
    case "pending-confirmation":
    case "pending-result-confirmation":
      return { symbol: "!", label: "待确认", tone: "warn" };
    case "error":
    case "failed":
      return { symbol: "✗", label: "失败", tone: "error" };
    case "cancelled":
      return { symbol: "■", label: "已取消", tone: "warn" };
    default:
      return { symbol: "✓", label: "完成", tone: "ok" };
  }
}

const INLINE_REASONING_MARKERS = [
  {
    open: "【思考】",
    close: "【/思考】",
    closePrefixes: ["【/思考", "【/思", "【/", "【"],
  },
  {
    open: "[思考]",
    close: "[/思考]",
    closePrefixes: ["[/思考", "[/思", "[/", "["],
  },
] as const;

// Unambiguous partial opening markers to hold back at the very end of a
// streaming reply so half-tokens do not flash in the visible reply area.
const STREAMING_OPEN_PREFIXES = ["【思考", "【思", "【", "[思考", "[思"] as const;

interface ParsedInlineReasoning {
  reply: string;
  reasoningParts: string[];
}

function getTurnReplySource(turn: Turn): string {
  const assistantPartsJoined = (turn.assistantParts || [])
    .map((p) => p.replace(/\r\n/g, "\n").trim())
    .filter(Boolean)
    .join("\n\n");
  if (assistantPartsJoined) return assistantPartsJoined;
  return turn.finalAssistantText ? turn.finalAssistantText.replace(/\r\n/g, "\n").trim() : "";
}

function stripTrailingPrefix(text: string, prefixes: readonly string[]): string {
  for (const prefix of prefixes) {
    if (text.endsWith(prefix)) {
      return text.slice(0, text.length - prefix.length);
    }
  }
  return text;
}

/**
 * Single-pass chronological indexOf parser for inline reasoning markers
 * (`【思考】...【/思考】` and `[思考]...[/思考]`).
 *
 * - Closed marker pairs are always extracted into `reasoningParts` and stripped
 *   from `reply` without duplication or loss.
 * - While a turn is actively running (`hideUnclosed: true`, `holdPartialOpen: true`),
 *   an unclosed opening marker routes the streaming text into `reasoningParts`
 *   (trimming any half-streamed closing tag) and hides it from `reply`; partial
 *   opening tags at the very end of `reply` are held back until the next token.
 * - For interrupted/cancelled turns (`hideUnclosed: true`, `holdPartialOpen: false`),
 *   an unclosed reasoning block is still placed in `reasoningParts` rather than
 *   leaking raw tags into `reply`.
 * - For completed turns (`hideUnclosed: false`), malformed unclosed markers are
 *   kept intact in `reply` so valid completed prose is never hidden or lost.
 */
function parseInlineReasoning(
  text: string,
  opts: { hideUnclosed: boolean; holdPartialOpen: boolean },
): ParsedInlineReasoning {
  if (!text) return { reply: "", reasoningParts: [] };

  const replyChunks: string[] = [];
  const reasoningParts: string[] = [];
  let pos = 0;
  let endedInUnclosedReasoning = false;

  while (pos < text.length) {
    let bestIdx = -1;
    let bestMarker: (typeof INLINE_REASONING_MARKERS)[number] | null = null;
    for (const m of INLINE_REASONING_MARKERS) {
      const idx = text.indexOf(m.open, pos);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
        bestMarker = m;
      }
    }

    if (bestIdx === -1 || !bestMarker) {
      replyChunks.push(text.slice(pos));
      break;
    }

    if (bestIdx > pos) {
      replyChunks.push(text.slice(pos, bestIdx));
    }

    const contentStart = bestIdx + bestMarker.open.length;
    const closeIdx = text.indexOf(bestMarker.close, contentStart);
    if (closeIdx !== -1) {
      const content = text.slice(contentStart, closeIdx).trim();
      if (content) reasoningParts.push(content);
      pos = closeIdx + bestMarker.close.length;
      continue;
    }

    // Unclosed opening marker
    if (opts.hideUnclosed) {
      let tail = text.slice(contentStart);
      if (opts.holdPartialOpen) {
        tail = stripTrailingPrefix(tail, bestMarker.closePrefixes);
      }
      const content = tail.trim();
      if (content) reasoningParts.push(content);
      endedInUnclosedReasoning = true;
      break;
    }

    // Completed turn with malformed unclosed marker — preserve verbatim in reply
    replyChunks.push(text.slice(bestIdx));
    break;
  }

  let reply = replyChunks.join("");
  if (opts.holdPartialOpen && !endedInUnclosedReasoning) {
    reply = stripTrailingPrefix(reply, STREAMING_OPEN_PREFIXES);
  }

  return { reply: reply.trim(), reasoningParts };
}

/**
 * Reasoning text extracted from the turn, combining dedicated reasoningParts
 * (sent via chat/reasoning or responsePart kind:reasoning) with any inline
 * thinking markers detected in the reply text (for models that stream thinking
 * through chat/delta — including actively streaming unclosed markers).
 *
 * Uses single-pass indexOf scanning (zero regex) to avoid catastrophic
 * backtracking on large inputs.
 */
export function getTurnReasoningText(turn: Turn): string {
  const fromReasoningParts = (turn.reasoningParts || [])
    .map((p) => p.replace(/\r\n/g, "\n").trim())
    .filter(Boolean)
    .join("\n\n");

  const replySource = getTurnReplySource(turn);
  const isRunning = turn.state === "running";
  const hideUnclosed = isRunning || turn.state === "cancelled" || turn.state === "error";
  const parsed = parseInlineReasoning(replySource, {
    hideUnclosed,
    holdPartialOpen: isRunning,
  });
  const inlineReasoning = parsed.reasoningParts.join("\n\n");

  if (fromReasoningParts && inlineReasoning) {
    if (fromReasoningParts === inlineReasoning) return fromReasoningParts;
    return fromReasoningParts + "\n\n" + inlineReasoning;
  }
  return fromReasoningParts || inlineReasoning || "";
}

/**
 * Returns the full monotonic assistant reply text for a turn, with any
 * inline reasoning markers (including actively streaming unclosed markers)
 * stripped out so reasoning stays in the collapsible section.
 *
 * Joining all non-empty `assistantParts` in chronological order ensures that
 * streaming text NEVER collapses/shrinks when a tool call starts and post-tool
 * tokens begin arriving (a major root cause of violent scroll jumping on mobile).
 */
export function getTurnReplyText(turn: Turn): string {
  const replySource = getTurnReplySource(turn);
  const isRunning = turn.state === "running";
  const hideUnclosed = isRunning || turn.state === "cancelled" || turn.state === "error";
  return parseInlineReasoning(replySource, {
    hideUnclosed,
    holdPartialOpen: isRunning,
  }).reply;
}

export function formatTokenCount(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  return String(Math.round(n));
}

export function formatCredits(credits: number | null | undefined): string {
  if (typeof credits !== "number" || !Number.isFinite(credits)) return "";
  if (credits === 0) return "0 credits";
  if (credits < 0.1) return `${credits.toFixed(2)} credits`;
  return `${credits.toFixed(1)} credits`;
}

export function formatTurnUsageLine(usage: TurnUsage | null | undefined): string {
  if (!usage) return "";
  const parts: string[] = [];
  if (typeof usage.credits === "number") {
    parts.push(formatCredits(usage.credits));
  } else if (typeof usage.cost === "number" && usage.cost > 0) {
    parts.push(`${usage.cost}x`);
  }
  const hasIn = typeof usage.inputTokens === "number";
  const hasOut = typeof usage.outputTokens === "number";
  if (hasIn || hasOut) {
    const inStr = hasIn ? formatTokenCount(usage.inputTokens) : "?";
    const outStr = hasOut ? formatTokenCount(usage.outputTokens) : "?";
    const cacheStr =
      typeof usage.cacheReadTokens === "number" && usage.cacheReadTokens > 0
        ? ` (缓存 ${formatTokenCount(usage.cacheReadTokens)})`
        : "";
    parts.push(`输入 ${inStr} / 输出 ${outStr}${cacheStr}`);
  }
  if (typeof usage.durationMs === "number" && usage.durationMs >= 500) {
    parts.push(`${(usage.durationMs / 1000).toFixed(1)}s`);
  }
  return parts.join(" · ");
}

export function formatSessionUsageLine(usage: SessionUsage | null | undefined): string {
  if (!usage) return "";
  const parts: string[] = [];
  if (typeof usage.totalCredits === "number") {
    parts.push(`本会话 ${formatCredits(usage.totalCredits)}`);
  }
  if (typeof usage.totalInputTokens === "number" || typeof usage.totalOutputTokens === "number") {
    const inStr = formatTokenCount(usage.totalInputTokens ?? 0);
    const outStr = formatTokenCount(usage.totalOutputTokens ?? 0);
    parts.push(`累计 ${inStr}/${outStr} tok`);
  }
  return parts.join(" · ");
}

export function isStageOrSubagentChat(chat: ChatSummary, defaultChatUri: string | null | undefined): boolean {
  if (defaultChatUri && chat.resource === defaultChatUri) return false;
  if (chat.isDefault) return false;
  if (chat.originKind === "tool") return true;
  if (chat.interactivity === "read-only") return true;
  return false;
}

export interface PartitionedChats {
  defaultChat: ChatSummary | null;
  peerChats: ChatSummary[];
  stageChats: Array<{ chat: ChatSummary; turnNumber: number | null; turnId: string | null }>;
  stagesByTurnId: Record<string, ChatSummary[]>;
}

export function partitionSessionChats(
  chats: readonly ChatSummary[],
  defaultChatUri: string | null | undefined,
  turns: readonly Turn[],
): PartitionedChats {
  const defaultChat =
    (defaultChatUri ? chats.find((c) => c.resource === defaultChatUri) : null) ||
    chats.find((c) => c.isDefault) ||
    chats[0] ||
    null;

  const peerChats: ChatSummary[] = [];
  const stageChats: Array<{ chat: ChatSummary; turnNumber: number | null; turnId: string | null }> = [];
  const stagesByTurnId: Record<string, ChatSummary[]> = {};

  const toolCallToTurn = new Map<string, { turnNumber: number; turnId: string }>();
  for (const t of turns) {
    for (const tc of t.toolCalls || []) {
      if (tc.id) {
        toolCallToTurn.set(tc.id, { turnNumber: t.turnNumber, turnId: t.id });
      }
    }
  }

  for (const c of chats) {
    if (isStageOrSubagentChat(c, defaultChat?.resource ?? defaultChatUri)) {
      const owner = c.toolCallId ? toolCallToTurn.get(c.toolCallId) ?? null : null;
      stageChats.push({
        chat: c,
        turnNumber: owner?.turnNumber ?? null,
        turnId: owner?.turnId ?? null,
      });
      if (owner) {
        if (!stagesByTurnId[owner.turnId]) stagesByTurnId[owner.turnId] = [];
        stagesByTurnId[owner.turnId].push(c);
      }
    } else {
      peerChats.push(c);
    }
  }

  // Sort stageChats newest first so latest turn's stages appear at the top
  stageChats.sort((a, b) => {
    const tnDiff = (b.turnNumber ?? -1) - (a.turnNumber ?? -1);
    if (tnDiff !== 0) return tnDiff;
    return (Date.parse(b.chat.modifiedAt || "") || 0) - (Date.parse(a.chat.modifiedAt || "") || 0);
  });

  return { defaultChat, peerChats, stageChats, stagesByTurnId };
}

export type SessionFilterMode = "all" | "active" | "input";

export function filterSessionSummaries(
  sessions: readonly SessionSummary[],
  opts: { query: string; filter: SessionFilterMode; folderPath?: string | null },
): SessionSummary[] {
  const q = opts.query.trim().toLowerCase();
  const folderTarget = opts.folderPath ? normalizePathForMatch(opts.folderPath) : null;

  return sessions.filter((s) => {
    if (opts.filter === "active" && !s.active) return false;
    if (opts.filter === "input" && s.statusKey !== "input") return false;
    if (folderTarget) {
      if (s.workspaceless) return false;
      const folderNorm = normalizePathForMatch(s.folder);
      if (folderNorm !== folderTarget) return false;
    }
    if (!q) return true;
    const shortId = shortIdFromUri(s.resource).toLowerCase();
    const title = (s.title || "").toLowerCase();
    const folderName = (s.folderName || "").toLowerCase();
    const folder = (s.folder || "").toLowerCase();
    const model = (s.model || "").toLowerCase();
    return (
      title.includes(q) ||
      folderName.includes(q) ||
      folder.includes(q) ||
      shortId.includes(q) ||
      s.resource.toLowerCase().includes(q) ||
      model.includes(q)
    );
  });
}

export function normalizePathForMatch(p: string): string {
  return p.replace(/[\\/]+$/g, "").replace(/\\/g, "/").toLowerCase();
}

export function isPolicyBlockedModelId(
  modelId: string,
  blockedModels: readonly string[] = [],
  modelName = "",
): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return true;
  if (!Array.isArray(blockedModels) || blockedModels.length === 0) return false;
  const lower = trimmed.toLowerCase();
  const lowerName = modelName.trim().toLowerCase();
  const haystack = lowerName ? `${lower} ${lowerName}` : lower;
  for (const rawRule of blockedModels) {
    if (typeof rawRule !== "string") continue;
    const rule = rawRule.trim();
    if (!rule) continue;
    if (rule.startsWith("^")) {
      const prefix = rule.slice(1).trim().toLowerCase();
      if (!prefix) continue;
      if (lower.startsWith(prefix) || (lowerName && lowerName.startsWith(prefix))) {
        return true;
      }
      continue;
    }
    if (haystack.includes(rule.toLowerCase())) return true;
  }
  return false;
}

// ─── Pure-JS UTF-8 SHA-256 (Hermes / React Native & Node compatible) ────────

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (cp <= 0x7f) {
      out.push(cp);
    } else if (cp <= 0x7ff) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

/**
 * Pure-JS FIPS 180-4 SHA-256 hex digest of a UTF-8 string.
 * Bit-for-bit identical to `crypto.createHash('sha256').update(text, 'utf8').digest('hex')`,
 * with zero Node.js dependencies so it runs natively on React Native / Hermes as well.
 */
export function hashPendingMessageText(text: string): string {
  const bytes = encodeUtf8Bytes(text);
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = w[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}
