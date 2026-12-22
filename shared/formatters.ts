import type {
  ChatSummary,
  ReadStateOverride,
  SessionHealth,
  SessionHealthState,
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
  const safeNow = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  if (!Number.isFinite(ts) || !Number.isFinite(safeNow)) return "";
  const diffSec = Math.max(0, Math.floor((safeNow - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}小时前`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}天前`;
  return `${Math.floor(days / 30)}个月前`;
}

export function formatTimestamp(isoString: string | null | undefined): string {
  if (!isoString) return "";
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return String(isoString);
  const d = new Date(ts);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const yyyy = d.getFullYear();
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const min = pad2(d.getMinutes());
  const currentYear = new Date().getFullYear();
  return yyyy === currentYear ? `${mm}-${dd} ${hh}:${min}` : `${yyyy}-${mm}-${dd} ${hh}:${min}`;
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

export function formatElapsedClock(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.floor(seconds);
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const remS = total % 60;
  if (mins < 60) return `${mins}m ${remS}s`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return `${hrs}h ${remM}m ${remS}s`;
}

export function formatFileSizeShort(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function summarizeToolCallsZh(toolCalls: readonly { name: string }[]): string {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return "";
  let reads = 0;
  let edits = 0;
  let commands = 0;
  let searches = 0;
  for (const tc of toolCalls) {
    const n = (tc.name || "").toLowerCase();
    if (/^(?:read_file|view|view_file|file_read|open_file|read)$/.test(n)) {
      reads += 1;
    } else if (/^(?:edit|edit_file|write_file|create|create_file|apply_patch|replace_string_in_file|multi_replace_string_in_file|insert_edit_into_file|delete_file|file_edit|file_write)$/.test(n)) {
      edits += 1;
    } else if (/(?:powershell|bash|shell|terminal|run_command|exec|cmd)/.test(n)) {
      commands += 1;
    } else if (/(?:grep|glob|search|find|rg|list_dir|ls)/.test(n)) {
      searches += 1;
    }
  }
  const parts: string[] = [];
  if (reads > 0) parts.push(`读取 ${reads}`);
  if (edits > 0) parts.push(`编辑 ${edits}`);
  if (commands > 0) parts.push(`命令 ${commands}`);
  if (searches > 0) parts.push(`搜索 ${searches}`);
  return parts.join(" · ");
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
    case "streaming":
    case "in-progress":
    case "executing":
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

function getTurnAssistantParts(turn: Turn): string[] {
  return (turn.assistantParts || [])
    .map((p) => p.replace(/\r\n/g, "\n").trim())
    .filter(Boolean);
}

function getTurnAssistantText(turn: Turn): string {
  return getTurnAssistantParts(turn).join("\n");
}

function getTurnReplySource(turn: Turn): string {
  const assistantPartsJoined = getTurnAssistantText(turn);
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

function findFencedCodeSpans(text: string): Array<[number, number]> {
  if (!text.includes("```") && !text.includes("~~~")) return [];
  const spans: Array<[number, number]> = [];
  let lineStart = 0;
  let openChar = "";
  let openLen = 0;
  let fenceStart = -1;

  while (lineStart < text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    const nextLineStart = lineEnd === -1 ? text.length : lineEnd + 1;
    if (lineEnd === -1) lineEnd = text.length;

    let i = lineStart;
    let spaces = 0;
    while (i < lineEnd && text.charCodeAt(i) === 0x20 && spaces < 4) {
      i += 1;
      spaces += 1;
    }

    if (spaces <= 3 && i < lineEnd) {
      const ch = text[i];
      if (!openChar && (ch === "`" || ch === "~")) {
        let count = 0;
        while (i + count < lineEnd && text[i + count] === ch) count += 1;
        if (count >= 3 && count <= 20) {
          let validInfo = true;
          if (ch === "`") {
            for (let k = i + count; k < lineEnd; k += 1) {
              if (text[k] === "`") {
                validInfo = false;
                break;
              }
            }
          }
          if (validInfo) {
            openChar = ch;
            openLen = count;
            fenceStart = lineStart;
          }
        }
      } else if (openChar && ch === openChar) {
        let count = 0;
        while (i + count < lineEnd && text[i + count] === openChar) count += 1;
        if (count >= openLen) {
          let onlyWs = true;
          for (let k = i + count; k < lineEnd; k += 1) {
            const c = text.charCodeAt(k);
            if (c !== 0x20 && c !== 0x09 && c !== 0x0d) {
              onlyWs = false;
              break;
            }
          }
          if (onlyWs) {
            spans.push([fenceStart, nextLineStart]);
            openChar = "";
            openLen = 0;
            fenceStart = -1;
          }
        }
      }
    }

    lineStart = nextLineStart;
  }

  if (openChar && fenceStart >= 0) {
    spans.push([fenceStart, text.length]);
  }
  return spans;
}

/**
 * Single-pass chronological indexOf parser for inline reasoning markers
 * (`【思考】...【/思考】` and `[思考]...[/思考]`).
 *
 * - Closed marker pairs are always extracted into `reasoningParts` and stripped
 *   from `reply` without duplication or loss (skipping markers inside Markdown
 *   fenced code blocks).
 * - While a turn is actively running (`hideUnclosed: true`, `holdPartialOpen: true`),
 *   an unclosed opening marker routes the streaming text into `reasoningParts`
 *   (trimming any half-streamed closing tag) and hides it from `reply`; partial
 *   opening tags at the very end of `reply` are held back until the next token.
 * - For interrupted/cancelled turns (`hideUnclosed: true`, `holdPartialOpen: false`),
 *   an unclosed reasoning block is still placed in `reasoningParts` rather than
 *   leaking raw tags into `reply`.
 * - For completed turns (`hideUnclosed: false`), malformed unclosed markers are
 *   kept intact in `reply` without preventing extraction of subsequent valid
 *   closed reasoning blocks.
 */
function parseInlineReasoning(
  text: string,
  opts: { hideUnclosed: boolean; holdPartialOpen: boolean },
): ParsedInlineReasoning {
  if (!text) return { reply: "", reasoningParts: [] };

  const fenceSpans = findFencedCodeSpans(text);
  let fenceIdx = 0;

  const replyChunks: string[] = [];
  const reasoningParts: string[] = [];
  let pos = 0;
  let endedInUnclosedReasoning = false;
  let endedInsideFence = false;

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
      if (fenceSpans.length > 0 && fenceSpans[fenceSpans.length - 1][1] === text.length) {
        const lastSpan = fenceSpans[fenceSpans.length - 1];
        if (lastSpan[0] >= pos || lastSpan[1] > pos) {
          // Check if the final fence was unclosed (no closing delimiter at end)
          endedInsideFence = lastSpan[1] === text.length && !text.slice(lastSpan[0]).trimEnd().endsWith("```") && !text.slice(lastSpan[0]).trimEnd().endsWith("~~~");
        }
      }
      break;
    }

    while (fenceIdx < fenceSpans.length && fenceSpans[fenceIdx][1] <= bestIdx) {
      fenceIdx += 1;
    }
    if (fenceIdx < fenceSpans.length && bestIdx >= fenceSpans[fenceIdx][0] && bestIdx < fenceSpans[fenceIdx][1]) {
      const spanEnd = fenceSpans[fenceIdx][1];
      replyChunks.push(text.slice(pos, spanEnd));
      pos = spanEnd;
      if (spanEnd === text.length) {
        endedInsideFence = true;
      }
      continue;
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

    // Completed turn with malformed unclosed marker — preserve the opening tag
    // verbatim in reply and keep scanning so any subsequent valid closed block
    // is still extracted cleanly.
    replyChunks.push(bestMarker.open);
    pos = contentStart;
  }

  let reply = replyChunks.join("");
  if (opts.holdPartialOpen && !endedInUnclosedReasoning && !endedInsideFence) {
    reply = stripTrailingPrefix(reply, STREAMING_OPEN_PREFIXES);
  }

  return { reply: reply.trim(), reasoningParts };
}

/**
 * Single-pass extraction of both visible reply text and collapsible reasoning text
 * so callers rendering both avoid scanning `assistantParts` twice.
 */
export function getTurnDisplayParts(turn: Turn): {
  reply: string;
  reasoning: string;
  intermediate: string;
  final: string;
} {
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

  const reasoning =
    fromReasoningParts && inlineReasoning
      ? fromReasoningParts === inlineReasoning
        ? fromReasoningParts
        : `${fromReasoningParts}\n\n${inlineReasoning}`
      : fromReasoningParts || inlineReasoning || "";

  const assistantText = getTurnAssistantText(turn);
  const finalText = turn.finalAssistantText
    ? turn.finalAssistantText.replace(/\r\n/g, "\n").trim()
    : "";
  const assistantParts = getTurnAssistantParts(turn);
  let finalPartStart = -1;
  if (finalText) {
    for (let index = assistantParts.length - 1; index >= 0; index -= 1) {
      const tail = assistantParts.slice(index);
      if (tail.join("\n") === finalText || tail.join("\n\n") === finalText) {
        finalPartStart = index;
        break;
      }
    }
  }

  const hasDistinctFinal =
    Boolean(assistantText && finalText) &&
    (finalPartStart > 0 ||
      (finalPartStart < 0 &&
        assistantText !== finalText &&
        assistantText.endsWith(finalText)));

  if (!hasDistinctFinal) {
    return {
      reply: parsed.reply,
      reasoning,
      intermediate: "",
      final: parsed.reply,
    };
  }

  const intermediateSource =
    finalPartStart > 0
      ? assistantParts.slice(0, finalPartStart).join("\n")
      : assistantText.slice(0, assistantText.length - finalText.length).trim();
  const intermediateParsed = parseInlineReasoning(intermediateSource, {
    hideUnclosed,
    holdPartialOpen: isRunning,
  });
  const finalParsed = parseInlineReasoning(finalText, {
    hideUnclosed,
    holdPartialOpen: isRunning,
  });

  return {
    reply: parsed.reply,
    reasoning,
    intermediate: intermediateParsed.reply,
    final: finalParsed.reply,
  };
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
  return getTurnDisplayParts(turn).reasoning;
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
  return getTurnDisplayParts(turn).reply;
}

export function formatTokenCount(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  return String(Math.round(n));
}

export function formatCredits(credits: number | null | undefined): string {
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0) return "";
  if (credits === 0) return "0 credits";
  if (credits < 0.1) return `${credits.toFixed(2)} credits`;
  return `${credits.toFixed(1)} credits`;
}

export function formatTurnIdentityLine(
  turn: Pick<
    Turn,
    | "model"
    | "requestedModel"
    | "requestedThinking"
    | "requestedThinkingSource"
    | "thinking"
    | "thinkingSource"
    | "usage"
  >,
): string {
  const parts: string[] = [];
  const model = turn.usage?.model?.trim() || turn.model?.trim() || "";
  const tier = turn.thinking?.trim() || turn.requestedThinking?.trim() || "";
  if (model) {
    const identity = formatModelIdentityForDisplay(model);
    parts.push(tier ? `${identity} · ${tier}` : identity);
  }
  return parts.join(" · ");
}

export function formatTurnThinkingDetail(
  turn: Pick<
    Turn,
    "thinking" | "thinkingSource" | "requestedThinking" | "requestedThinkingSource"
  >,
): string {
  if (turn.thinking) {
    const sourceLabel =
      turn.thinkingSource === "default"
        ? "默认"
        : turn.thinkingSource === "explicit"
          ? "指定"
          : null;
    return `档位 ${turn.thinking}${sourceLabel ? `（${sourceLabel}）` : ""}`;
  }
  if (!turn.requestedThinking) return "";
  const sourceLabel =
    turn.requestedThinkingSource === "default" ? "模型默认" : "手动指定";
  return `档位 ${turn.requestedThinking}（${sourceLabel}；宿主未回显，无法独立验证实际生效）`;
}

export interface TurnModelMismatch {
  requestedModel: string;
  actualModel: string;
}

export interface TurnThinkingMismatch {
  requestedThinking: string;
  actualThinking: string;
}

function canonicalizeModelIdentity(raw: string): string {
  return raw.trim().toLowerCase().replace(/^customendpoint\//, "");
}

export function formatModelIdentityForDisplay(raw: string): string {
  const trimmed = raw.trim();
  const withoutPrefix = trimmed.replace(/^customendpoint\//i, "");
  const slash = withoutPrefix.lastIndexOf("/");
  return slash >= 0 ? withoutPrefix.slice(slash + 1) : withoutPrefix;
}

export function isCopilotFusionModel(model: string, advertised?: boolean): boolean {
  return advertised ?? /^(?:auto|fusion(?:-high|-max)?)$/i.test(model.trim());
}

function formatFusionSelection(
  model: string,
  thinking: string | null | undefined,
  advertisedLabel?: string,
): string {
  const tier = (thinking || "").trim().toLowerCase();
  const modelId = model.trim().toLowerCase();
  const label = advertisedLabel?.trim() || (tier === "balance" || tier === "standard"
    ? "Standard"
    : tier === "fusion-high" || tier === "high" || (!tier && modelId.endsWith("-high"))
      ? "High"
      : tier === "fusion-max" || tier === "max" || (!tier && modelId.endsWith("-max"))
        ? "Max"
        : tier);
  return label ? `Fusion ${label}` : "Fusion";
}

export function formatModelAndThinkingDisplay(
  model: string | null | undefined,
  thinking: string | null | undefined,
  provider?: string,
  opts: { thinkingLabel?: string; fusionRouter?: boolean } = {},
): string {
  const safeModel = typeof model === "string" ? model.trim() : "";
  const safeThinking = typeof thinking === "string" ? thinking.trim() : "";
  if (!safeModel) return "";
  if (provider?.toLowerCase() === "copilotcli" && isCopilotFusionModel(safeModel, opts.fusionRouter)) {
    return formatFusionSelection(safeModel, safeThinking, opts.thinkingLabel);
  }
  return safeThinking ? `${safeModel} · ${safeThinking}` : safeModel;
}

export function formatTurnIdentityWithThinking(
  turn: Pick<
    Turn,
    "model" | "requestedModel" | "thinking" | "requestedThinking" | "usage"
  >,
  provider?: string,
  opts: { includeActualModel?: boolean; thinkingLabel?: string; fusionRouter?: boolean } = {},
): string {
  const model = turn.usage?.model?.trim() || turn.model?.trim() || "";
  const requested = turn.requestedModel?.trim() || "";
  const tier = turn.requestedThinking?.trim() || turn.thinking?.trim() || "";
  if (provider?.toLowerCase() === "copilotcli" && requested && isCopilotFusionModel(requested, opts.fusionRouter)) {
    const selection = formatFusionSelection(requested, tier, opts.thinkingLabel);
    return opts.includeActualModel !== false && model && !isCopilotFusionModel(model)
      ? `${selection} → ${formatModelIdentityForDisplay(model)}`
      : selection;
  }
  if (!model) return "";
  const identity = formatModelIdentityForDisplay(model);
  const sameModel = !requested || canonicalizeModelIdentity(requested) === canonicalizeModelIdentity(model);
  return tier && sameModel ? `${identity} (${tier})` : identity;
}

export interface CopilotTurnPromotion {
  badge: string;
  details: string[];
}

export function resolveCopilotTurnPromotion(
  turn: Pick<Turn, "startedAt" | "completedAt" | "requestedModel" | "model" | "usage">,
  provider: string,
  opts: { fusionRouter?: boolean } = {},
): CopilotTurnPromotion | null {
  const started = turn.startedAt ? Date.parse(turn.startedAt) : NaN;
  const completed = turn.completedAt ? Date.parse(turn.completedAt) : started;
  // The published offers were verified on this date; their start dates are unspecified.
  const verifiedFrom = Date.UTC(2026, 11, 9);
  if (
    provider.toLowerCase() !== "copilotcli" ||
    !Number.isFinite(started) ||
    !Number.isFinite(completed) ||
    started < verifiedFrom ||
    !turn.usage ||
    typeof turn.usage.credits !== "number" ||
    !Number.isFinite(turn.usage.credits) ||
    turn.usage.credits < 0
  ) return null;

  const requested = turn.requestedModel?.trim().toLowerCase() || "";
  const actual = turn.usage.model?.trim().toLowerCase() || "";
  if (!requested || !actual || requested.startsWith("customendpoint/") || actual.startsWith("customendpoint/")) {
    return null;
  }
  const routed = isCopilotFusionModel(requested, opts.fusionRouter);
  const fusion = routed && completed < Date.UTC(2027, 0, 1);
  const directOrFusion = requested === actual || routed;
  const mai = directOrFusion &&
    (actual === "mai-code-2" || actual === "mai-code-2-flash") &&
    completed < Date.UTC(2027, 4, 17);
  const gemini = directOrFusion && actual === "gemini-3.8-flash" &&
    completed < Date.UTC(2027, 0, 1);
  if (!fusion && !mai && !gemini) return null;

  const details: string[] = [];
  if (fusion) {
    details.push("Fusion 模型费用限时 7 折，适用于付费 Copilot 计划，至 2026-12-31。");
  }
  if (mai) {
    details.push("MAI Code 2 / Flash 限时价为 2027-05-17 起公布价格的 5 折。");
  }
  if (gemini) {
    details.push("Gemini 3.8 Flash 使用 GitHub 公布的限时价格，至 2026-12-31。");
  }
  details.push(
    fusion && (mai || gemini)
      ? "是否适用或叠加以 GitHub 实际计量为准；所示 credits 不再另行折算。"
      : "是否适用以 GitHub 实际计量为准；所示 credits 不再另行折算。",
  );
  return { badge: fusion && !mai && !gemini ? "7折活动" : "限时优惠", details };
}

export function resolveTurnModelMismatch(
  turn: Pick<Turn, "model" | "requestedModel" | "usage">,
  opts: { fusionRouter?: boolean } = {},
): TurnModelMismatch | null {
  const requested = turn.requestedModel?.trim() ?? "";
  const actual = turn.usage?.model?.trim() || turn.model?.trim() || "";
  if (!requested || !actual) return null;
  if (isCopilotFusionModel(requested, opts.fusionRouter)) return null;
  if (canonicalizeModelIdentity(requested) === canonicalizeModelIdentity(actual)) {
    return null;
  }
  return { requestedModel: requested, actualModel: actual };
}

export function resolveTurnThinkingMismatch(
  turn: Pick<Turn, "thinking" | "requestedThinking">,
): TurnThinkingMismatch | null {
  const requested = turn.requestedThinking?.trim().toLowerCase() ?? "";
  const actual = turn.thinking?.trim().toLowerCase() ?? "";
  if (!requested || !actual || requested === actual) return null;
  return { requestedThinking: requested, actualThinking: actual };
}

export function formatTurnDuration(
  usage: TurnUsage | null | undefined,
): string {
  if (
    !usage ||
    typeof usage.durationMs !== "number" ||
    !Number.isFinite(usage.durationMs) ||
    usage.durationMs < 500
  ) {
    return "";
  }
  return `${(usage.durationMs / 1000).toFixed(1)}s`;
}

export function formatOutputTokenRate(
  usage: TurnUsage | null | undefined,
): string {
  const rate = usage?.outputTokensPerSecond;
  if (
    typeof rate !== "number" ||
    !Number.isFinite(rate) ||
    rate <= 0
  ) {
    return "";
  }
  const value =
    rate >= 10
      ? String(Math.round(rate))
      : Math.max(0.1, rate).toFixed(1).replace(/\.0$/, "");
  return `${value} tk/s`;
}

export type TurnRuntimeKind = "model" | "tool" | "background" | "input" | "disconnected";

export function formatTurnRuntimeStatus(
  turn: Pick<Turn, "state" | "startedAt" | "completedAt" | "usage">,
  opts: { nowMs?: number; kind?: TurnRuntimeKind } = {},
): string {
  const running = turn.state === "running";
  if (!running) return "";
  const startMs = turn.startedAt ? Date.parse(turn.startedAt) : Number.NaN;
  const elapsed =
    Number.isFinite(startMs)
      ? Math.max(0, ((opts.nowMs ?? Date.now()) - startMs) / 1000)
      : null;
  const elapsedText = formatElapsedClock(elapsed);
  const kind = opts.kind ?? "model";
  const label =
    kind === "input"
      ? "等待输入"
      : kind === "tool"
        ? "工具运行中"
        : kind === "background"
          ? "后台运行中"
          : kind === "disconnected"
            ? "实时进度已暂停"
            : "Working";
  const progress = [label, elapsedText].filter(Boolean).join(" ");
  if (kind === "model") {
    const latestCallRate = formatOutputTokenRate(turn.usage);
    return [
      progress,
      latestCallRate ? `最近调用 ${latestCallRate}` : "tk/s 待调用完成",
    ].filter(Boolean).join(" · ");
  }
  if (kind === "input") return label;
  return progress;
}

export function formatTurnUsageLine(
  usage: TurnUsage | null | undefined,
  opts: { includeDuration?: boolean; includeTokenCounts?: boolean } = {},
): string {
  if (!usage) return "";
  const parts: string[] = [];
  const creditsStr = formatCredits(usage.credits);
  if (creditsStr) {
    parts.push(creditsStr);
  } else if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost > 0) {
    parts.push(`${usage.cost}x`);
  }
  const inStr = formatTokenCount(usage.inputTokens);
  const outStr = formatTokenCount(usage.outputTokens);
  const cacheCount =
    typeof usage.cacheReadTokens === "number" && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens > 0
      ? formatTokenCount(usage.cacheReadTokens)
      : "";
  let cacheRatio: number | null = null;
  if (
    cacheCount &&
    typeof usage.inputTokens === "number" &&
    Number.isFinite(usage.inputTokens) &&
    usage.inputTokens > 0 &&
    typeof usage.cacheReadTokens === "number" &&
    Number.isFinite(usage.cacheReadTokens) &&
    usage.cacheReadTokens >= 0 &&
    usage.cacheReadTokens <= usage.inputTokens
  ) {
    cacheRatio = (usage.cacheReadTokens / usage.inputTokens) * 100;
  }
  const cacheRatioLabel =
    cacheRatio === null
      ? ""
      : cacheRatio > 0 && cacheRatio < 1
        ? "<1%"
        : `${Math.round(cacheRatio)}%`;
  const cacheStr = cacheCount
    ? cacheRatio === null
      ? `缓存 ${cacheCount}`
      : `缓存${cacheRatioLabel}`
    : "";
  if (opts.includeTokenCounts !== false && (inStr || outStr)) {
    parts.push(`入 ${inStr || "?"} / 出 ${outStr || "?"}${cacheStr ? ` · ${cacheStr}` : ""}`);
  } else if (cacheStr) {
    parts.push(cacheStr);
  }
  if (
    typeof usage.modelCallCount === "number" &&
    Number.isInteger(usage.modelCallCount) &&
    usage.modelCallCount > 1
  ) {
    parts.push(`调用×${usage.modelCallCount}`);
  }
  const outputRate = formatOutputTokenRate(usage);
  if (outputRate) {
    parts.push(outputRate);
  }
  const duration = formatTurnDuration(usage);
  if (opts.includeDuration !== false && duration) {
    parts.push(duration);
  }
  return parts.join(" · ");
}

export function formatSessionUsageLine(usage: SessionUsage | null | undefined): string {
  if (!usage) return "";
  const parts: string[] = [];
  const creditsStr = formatCredits(usage.totalCredits);
  if (creditsStr) {
    parts.push(`本会话 ${creditsStr}`);
  }
  const hasIn = typeof usage.totalInputTokens === "number" && Number.isFinite(usage.totalInputTokens) && usage.totalInputTokens >= 0;
  const hasOut = typeof usage.totalOutputTokens === "number" && Number.isFinite(usage.totalOutputTokens) && usage.totalOutputTokens >= 0;
  if (hasIn || hasOut) {
    const inStr = formatTokenCount(hasIn ? usage.totalInputTokens : 0);
    const outStr = formatTokenCount(hasOut ? usage.totalOutputTokens : 0);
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

export type SessionFilterMode = "all" | "active" | "unread" | "starred" | "input" | "archived";

export const ONGOING_HEALTH_STATES: ReadonlySet<SessionHealthState> = new Set<SessionHealthState>([
  "tool_running",
  "tool_long_running",
  "background_waiting",
  "delegated_running",
  "stalled",
  "stalled_client_tool",
]);

export function isHealthStateOngoing(
  health: Pick<SessionHealth, "state"> | null | undefined,
): boolean {
  if (!health) return false;
  return ONGOING_HEALTH_STATES.has(health.state);
}

export function isStatusKeyOngoing(statusKey: StatusKey | null | undefined): boolean {
  return statusKey === "running" || statusKey === "input";
}

/**
 * Canonical ongoing ("进行中") classification shared across server RPCs, live subscriptions,
 * client warm-cache sync, and filter counts.
 *
 * - Terminal ended states (`idle`, `error`, `cancelled`, `health.state === "interrupted"`) with
 *   no running/input chat and no live background/delegated work return `false` (whether the
 *   exception is acknowledged or unacknowledged).
 * - Acknowledging a historical failure (`health.acknowledged === true`) NEVER forces `false`
 *   when any chat, pending input, background work, or delegated run is genuinely active.
 */
export function computeSessionOngoing(params: {
  statusKey: StatusKey;
  chats?: readonly Pick<ChatSummary, "resource" | "status" | "statusKey" | "isArchived">[] | null;
  health?: Pick<SessionHealth, "state" | "acknowledged"> | null;
  hasPendingInput?: boolean;
  hasBackgroundWork?: boolean;
  authoritativePrimaryChat?: {
    chatUri: string | null;
    hasActiveTurn: boolean;
    lastTurnState: string | null;
  } | null;
}): boolean {
  if (params.hasPendingInput || params.statusKey === "input") {
    return true;
  }
  if (params.hasBackgroundWork || isHealthStateOngoing(params.health)) {
    return true;
  }
  const auth = params.authoritativePrimaryChat ?? null;
  const authEnded =
    auth !== null &&
    !auth.hasActiveTurn &&
    (auth.lastTurnState === "complete" ||
      auth.lastTurnState === "cancelled" ||
      auth.lastTurnState === "error" ||
      auth.lastTurnState === null);

  if (Array.isArray(params.chats) && params.chats.length > 0) {
    let anyChatActive = false;
    for (const c of params.chats) {
      if (c.isArchived || ((c.status ?? 0) & 64) !== 0) continue;
      if (auth && auth.chatUri && c.resource === auth.chatUri) {
        if (auth.hasActiveTurn) return true;
        if (!authEnded && isStatusKeyOngoing(c.statusKey)) {
          anyChatActive = true;
        }
        continue;
      }
      if (isStatusKeyOngoing(c.statusKey)) {
        anyChatActive = true;
      }
    }
    if (anyChatActive) return true;
    if (auth && authEnded) return false;
  } else if (auth) {
    return auth.hasActiveTurn;
  }

  if (params.health?.state === "interrupted") {
    return false;
  }

  return isStatusKeyOngoing(params.statusKey);
}

/**
 * Reconciles VS Code Agent Host's `SessionStatus.IsRead` bit (`32`) with persistent
 * plugin `readStateOverrides` so explicit Mark Unread / Mark Read survives navigation,
 * reconnects, adoptable CLI sessions, and read-only fallback mode, while still allowing
 * genuinely newer unread host replies to surface as unread.
 */
export function resolveEffectiveSessionReadState(params: {
  hostStatusBits?: number | null;
  hostIsRead?: boolean | null;
  modifiedAt?: string | null;
  override?: ReadStateOverride | null;
  authoritativeHost?: boolean;
  inFlightIsRead?: boolean | null;
}): boolean {
  if (typeof params.inFlightIsRead === "boolean") {
    return params.inFlightIsRead;
  }

  const bits = typeof params.hostStatusBits === "number" ? params.hostStatusBits : null;
  const derivedHostIsRead =
    typeof params.hostIsRead === "boolean"
      ? params.hostIsRead
      : bits !== null
        ? bits === 0
          ? true
          : (bits & 32) !== 0
        : true;

  const ov = params.override;
  if (!ov) return derivedHostIsRead;

  // When host and override already agree, return immediately.
  if (derivedHostIsRead === ov.isRead) {
    return ov.isRead;
  }

  const modMs = params.modifiedAt ? Date.parse(params.modifiedAt) : NaN;
  const refHostMs = ov.hostModifiedAt ? Date.parse(ov.hostModifiedAt) : NaN;
  const ovUpdatedMs = ov.updatedAt ? Date.parse(ov.updatedAt) : NaN;
  const revisionRefs = [refHostMs, ovUpdatedMs].filter(Number.isFinite);
  const revisionAdvanced =
    Number.isFinite(modMs) &&
    revisionRefs.length > 0 &&
    modMs > Math.max(...revisionRefs) + 1000;

  // A host "read" echo is commonly emitted by VS Code immediately after the
  // bridge marks an already-open chat unread. Treat explicit unread as
  // authoritative for the current conversation revision; a genuinely newer
  // session update may still advance the revision and restore host authority.
  if (ov.isRead === false && derivedHostIsRead === true && !revisionAdvanced) {
    return false;
  }

  // If the live authoritative AHP host previously acknowledged and reflected `ov.isRead`
  // (`ov.hostAcked === true`) and no local mutation is in flight, a subsequent disagreement
  // (`derivedHostIsRead !== ov.isRead`) proves the host changed `IsRead` natively after our
  // mutation (e.g. reading or marking unread in VS Code without advancing `modifiedAt`).
  if (params.authoritativeHost === true && ov.hostAcked === true) {
    return derivedHostIsRead;
  }

  // Unacknowledged / offline / passive-session override: keep `ov.isRead` at its recorded
  // snapshot, and yield to the host once `modifiedAt` advances strictly past both
  // `ov.hostModifiedAt` and `ov.updatedAt`.
  if (!Number.isFinite(modMs)) {
    return ov.isRead;
  }
  if (Number.isFinite(refHostMs) && modMs <= refHostMs + 1000) {
    return ov.isRead;
  }
  if (Number.isFinite(ovUpdatedMs) && modMs <= ovUpdatedMs + 1000) {
    return ov.isRead;
  }
  return derivedHostIsRead;
}

/**
 * Builds a privacy-preserving conversation label safe for third-party push relays
 * (Expo / APNs / FCM): uses a user-configured non-sensitive alias if set, or falls
 * back to `对话 #<shortId8>` without ever exposing raw conversation titles, folder
 * names, file paths, or prompt text.
 */
export function formatPrivacySafePushLabel(
  sessionUri: string | null | undefined,
  userAlias?: string | null,
): string {
  const cleanAlias = typeof userAlias === "string" ? userAlias.replace(/[\r\n\t]+/g, " ").trim() : "";
  const shortId = shortIdFromUri(sessionUri) || "unknown";
  if (cleanAlias) {
    const safeAlias = sliceGraphemes(cleanAlias, 28);
    return `${safeAlias} (#${shortId})`;
  }
  return `对话 #${shortId}`;
}

export function isSessionUnread(session: Pick<SessionSummary, "isRead" | "status">): boolean {
  if (typeof session.isRead === "boolean") {
    return !session.isRead;
  }
  const bits = Number(session.status) || 0;
  if (bits === 0) return false;
  return (bits & 32) === 0;
}

export function sessionContentActivityAt(
  session: Pick<
    SessionSummary,
    "contentActivityAt" | "modifiedAt" | "createdAt"
  >,
): string | null {
  return session.contentActivityAt ?? session.modifiedAt ?? session.createdAt ?? null;
}

function sessionListStatusPriority(
  session: Pick<SessionSummary, "statusKey">,
): number {
  if (session.statusKey === "input") return 0;
  if (session.statusKey === "running") return 1;
  return 2;
}

export function orderSessionSummariesForList(
  sessions: readonly SessionSummary[],
): SessionSummary[] {
  return sessions
    .map((session, index) => ({ session, index }))
    .sort((left, right) => {
      const priority =
        sessionListStatusPriority(left.session) -
        sessionListStatusPriority(right.session);
      if (priority !== 0) return priority;
      const leftMs = Date.parse(sessionContentActivityAt(left.session) || "") || 0;
      const rightMs = Date.parse(sessionContentActivityAt(right.session) || "") || 0;
      return rightMs - leftMs || left.index - right.index;
    })
    .map(({ session }) => session);
}

export function filterSessionSummaries(
  sessions: readonly SessionSummary[],
  opts: { query: string; filter: SessionFilterMode; folderPath?: string | null },
): SessionSummary[] {
  const q = opts.query.trim().toLowerCase();
  const folderTarget = opts.folderPath ? normalizePathForMatch(opts.folderPath) : null;

  return sessions.filter((s) => {
    if (opts.filter === "archived") {
      if (!s.isArchived) return false;
    } else if (s.isArchived) {
      return false;
    }
    if (opts.filter === "active" && !s.active) return false;
    if (opts.filter === "unread" && !isSessionUnread(s)) return false;
    if (opts.filter === "starred" && !s.isPinned) return false;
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
  const normalized = p.replace(/\\/g, "/");
  const stripped = normalized.replace(/\/+$/g, "");
  if (!stripped && normalized.startsWith("/")) {
    return "/";
  }
  return stripped.toLowerCase();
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

function modelPolicyRank(policyState: string | null | undefined): number {
  const s = typeof policyState === "string" ? policyState.trim().toLowerCase() : "";
  if (s === "enabled") return 3;
  if (!s) return 2;
  if (s === "disabled") return 0;
  return 1;
}

/**
 * Dynamically picks the best eligible host-default model from a live catalog
 * without hardcoding or guessing any model ID.
 */
export function findHostDefaultEligibleModel<
  T extends { id: string; name?: string; policyState?: string | null; isDefault?: boolean },
>(models: readonly T[], blockedModels: readonly string[] = []): T | null {
  if (!Array.isArray(models) || models.length === 0) return null;
  const candidates: Array<{
    model: T;
    isDefaultRank: number;
    policyRank: number;
    idx: number;
  }> = [];
  for (let idx = 0; idx < models.length; idx += 1) {
    const m = models[idx];
    if (!m?.id?.trim()) continue;
    if (isPolicyBlockedModelId(m.id, blockedModels, m.name || "")) continue;
    candidates.push({
      model: m,
      isDefaultRank: m.isDefault ? 1 : 0,
      policyRank: modelPolicyRank(m.policyState),
      idx,
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.isDefaultRank !== b.isDefaultRank) return b.isDefaultRank - a.isDefaultRank;
    if (a.policyRank !== b.policyRank) return b.policyRank - a.policyRank;
    return a.idx - b.idx;
  });
  return candidates[0].model;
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
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
          i += 1;
        } else {
          // Unpaired high surrogate -> U+FFFD (matches Node UTF-8 encoding)
          cp = 0xfffd;
        }
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      // Unpaired low surrogate -> U+FFFD (matches Node UTF-8 encoding)
      cp = 0xfffd;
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

type GraphemeSegmenterLike = {
  segment(input: string): Iterable<{ segment: string; index: number }>;
};

let cachedGraphemeSegmenter: GraphemeSegmenterLike | null | undefined;

function getGraphemeSegmenter(): GraphemeSegmenterLike | null {
  if (cachedGraphemeSegmenter !== undefined) return cachedGraphemeSegmenter;
  try {
    const intlObj = globalThis.Intl as unknown as {
      Segmenter?: new (
        locales?: string | string[],
        options?: { granularity?: "grapheme" | "word" | "sentence" },
      ) => GraphemeSegmenterLike;
    };
    cachedGraphemeSegmenter =
      typeof intlObj?.Segmenter === "function"
        ? new intlObj.Segmenter(undefined, { granularity: "grapheme" })
        : null;
  } catch {
    cachedGraphemeSegmenter = null;
  }
  return cachedGraphemeSegmenter;
}

function isCombiningOrExtendCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) || // Combining Diacritical Marks
    (cp >= 0x1ab0 && cp <= 0x1aff) || // Combining Diacritical Marks Extended
    (cp >= 0x1dc0 && cp <= 0x1dff) || // Combining Diacritical Marks Supplement
    (cp >= 0x20d0 && cp <= 0x20ff) || // Combining Diacritical Marks for Symbols
    (cp >= 0xfe00 && cp <= 0xfe0f) || // Variation Selectors
    (cp >= 0xfe20 && cp <= 0xfe2f) || // Combining Half Marks
    (cp >= 0x1f3fb && cp <= 0x1f3ff) || // Emoji Skin-Tone Modifiers
    cp === 0x20e3 || // Combining Enclosing Keycap
    (cp >= 0xe0020 && cp <= 0xe007f) // Tag characters (subdivision flags)
  );
}

function isRegionalIndicatorCodePoint(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

/**
 * Fallback grapheme-cluster end-index scanner for runtimes without `Intl.Segmenter`.
 * Preserves surrogate pairs, combining marks, variation selectors, skin-tone modifiers,
 * regional-indicator flag pairs, and ZWJ sequences.
 */
function scanGraphemeBoundaryFallback(text: string, maxGraphemes: number): { endIdx: number; count: number } {
  const len = text.length;
  let i = 0;
  let count = 0;
  while (i < len && count < maxGraphemes) {
    const cp = text.codePointAt(i)!;
    let nextIdx = i + (cp > 0xffff ? 2 : 1);
    if (isRegionalIndicatorCodePoint(cp) && nextIdx < len) {
      const nextCp = text.codePointAt(nextIdx)!;
      if (isRegionalIndicatorCodePoint(nextCp)) {
        nextIdx += nextCp > 0xffff ? 2 : 1;
      }
    }
    while (nextIdx < len) {
      const extCp = text.codePointAt(nextIdx)!;
      if (extCp === 0x200d) {
        // Zero-Width Joiner binds the following code point into the same cluster
        nextIdx += 1;
        if (nextIdx < len) {
          const joinedCp = text.codePointAt(nextIdx)!;
          nextIdx += joinedCp > 0xffff ? 2 : 1;
        }
        continue;
      }
      if (isCombiningOrExtendCodePoint(extCp)) {
        nextIdx += extCp > 0xffff ? 2 : 1;
        continue;
      }
      break;
    }
    i = nextIdx;
    count += 1;
  }
  return { endIdx: i, count };
}

/**
 * Counts user-perceived grapheme clusters in `text` (flags, ZWJ emoji, combining
 * diacritics, and surrogate pairs each count as 1 cluster).
 */
export function countGraphemes(text: string): number {
  if (text.length === 0) return 0;
  const seg = getGraphemeSegmenter();
  if (seg) {
    let count = 0;
    for (const _item of seg.segment(text)) {
      count += 1;
    }
    return count;
  }
  return scanGraphemeBoundaryFallback(text, text.length).count;
}

/**
 * Fast check whether `text` has strictly more than `limit` grapheme clusters.
 * Short-circuits in O(1) whenever `text.length <= limit` (every grapheme uses >= 1 UTF-16 unit).
 */
export function hasMoreGraphemesThan(text: string, limit: number): boolean {
  if (limit < 0) return text.length > 0;
  if (text.length <= limit) return false;
  const seg = getGraphemeSegmenter();
  if (seg) {
    let count = 0;
    for (const _item of seg.segment(text)) {
      count += 1;
      if (count > limit) return true;
    }
    return false;
  }
  const { endIdx } = scanGraphemeBoundaryFallback(text, limit);
  return endIdx < text.length;
}

/**
 * Truncates `text` to at most `maxGraphemes` Unicode grapheme clusters without ever
 * splitting UTF-16 surrogate pairs, regional indicator flags (`🇨🇳`), ZWJ sequences
 * (`👨‍👩‍👧‍👦`), or combining marks (`é`). O(1) fast path when `text.length <= maxGraphemes`.
 */
export function sliceGraphemes(text: string, maxGraphemes: number): string {
  if (maxGraphemes <= 0 || text.length === 0) return "";
  if (text.length <= maxGraphemes) return text;
  const seg = getGraphemeSegmenter();
  if (seg) {
    let count = 0;
    let endIdx = 0;
    for (const item of seg.segment(text)) {
      if (count >= maxGraphemes) break;
      endIdx = item.index + item.segment.length;
      count += 1;
    }
    return endIdx >= text.length ? text : text.slice(0, endIdx);
  }
  const { endIdx } = scanGraphemeBoundaryFallback(text, maxGraphemes);
  return endIdx >= text.length ? text : text.slice(0, endIdx);
}

/**
 * Truncates `text` safely by Unicode grapheme clusters, appending `ellipsis` ONLY when
 * actual truncation occurred (never appending a spurious ellipsis when `graphemes <= maxGraphemes`).
 */
export function truncateGraphemes(text: string, maxGraphemes: number, ellipsis = "…"): string {
  const sliced = sliceGraphemes(text, maxGraphemes);
  return sliced.length < text.length ? `${sliced}${ellipsis}` : text;
}

/**
 * Backward-compatible alias: truncates `text` safely at grapheme-cluster boundaries
 * (strictly stronger than code-point slicing; never splits surrogate pairs, flags, ZWJ, or combining marks).
 */
export function sliceCodePoints(text: string, maxCodePoints: number): string {
  return sliceGraphemes(text, maxCodePoints);
}

/**
 * Backward-compatible alias: truncates `text` safely by grapheme clusters, appending
 * `ellipsis` only when truncated.
 */
export function truncateCodePoints(text: string, maxCodePoints: number, ellipsis = "…"): string {
  return truncateGraphemes(text, maxCodePoints, ellipsis);
}

export const DEFAULT_BOUNDED_MAP_MAX = 256;

/**
 * Sets/refreshes `key` at the newest LRU position in `map` and evicts the oldest
 * entries exceeding `maxEntries` (skipping entries for which `canEvict` returns false).
 * Invokes `onEvict` and returns the list of evicted keys so callers can keep sibling
 * maps synchronized atomically.
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries = DEFAULT_BOUNDED_MAP_MAX,
  canEvict?: (key: K, value: V) => boolean,
  onEvict?: (key: K, value: V) => void,
): K[] {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  if (map.size <= maxEntries) return [];
  const evicted: K[] = [];
  for (const [candidateKey, candidateVal] of map.entries()) {
    if (map.size <= maxEntries) break;
    if (candidateKey === key) continue;
    if (canEvict && !canEvict(candidateKey, candidateVal)) continue;
    map.delete(candidateKey);
    evicted.push(candidateKey);
    onEvict?.(candidateKey, candidateVal);
  }
  return evicted;
}

function formatDeterministicUuidFromSha256Hex(hex64: string): string {
  const h = hex64.slice(0, 32).toLowerCase();
  const variantNibble = ((parseInt(h[16] || "0", 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variantNibble}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Deterministically derives valid RFC-4122 UUIDs (`turnId` and `pendingId`) from a
 * client `requestId` using pure-JS UTF-8 SHA-256 (zero Node.js dependencies).
 * Lets both the mobile client and bridge server reconcile an accepted turn or
 * queued message by exact ID across WebSocket drops, RPC timeouts, or daemon restarts
 * without guessing from prompt text or latest turn order.
 */
export function deriveSubmissionIds(requestId: string): { turnId: string; pendingId: string } {
  const key = requestId.trim() || "default-send";
  return {
    turnId: formatDeterministicUuidFromSha256Hex(hashPendingMessageText(`vsc-submit-turn:${key}`)),
    pendingId: formatDeterministicUuidFromSha256Hex(hashPendingMessageText(`vsc-submit-pending:${key}`)),
  };
}

const DEFINITE_PRE_DISPATCH_ERROR_CODES = new Set([
  "REQUEST_ID_CONFLICT",
  "ACTION_REJECTED",
  "TURN_IN_PROGRESS",
  "INVALID_ARGS",
  "EMPTY_PROMPT",
  "PROMPT_REQUIRED",
  "FILE_NOT_FOUND",
  "NO_RUNNING_HOST",
  "CONNECT_TIMEOUT",
  "CONNECT_ERROR",
  "ENOENT",
  "ECONNREFUSED",
  "HANDSHAKE_CLOSED",
  "HANDSHAKE_REJECTED",
  "HANDSHAKE_ERROR",
  "PROTOCOL_VERSION_DRIFT",
  "VERSION_UNSUPPORTED",
  "REF_REQUIRED",
  "REF_NOT_FOUND",
  "REF_AMBIGUOUS",
  "AMBIGUOUS_REF",
  "SESSION_NOT_FOUND",
  "SESSION_GONE",
  "CHAT_NOT_FOUND",
  "CHAT_AMBIGUOUS",
  "NO_DEFAULT_CHAT",
  "MODEL_REQUIRED",
  "MODEL_FORBIDDEN",
  "MODEL_BLOCKED",
  "MODEL_NOT_ALLOWED",
  "MODEL_UNAVAILABLE",
  "THINKING_UNSUPPORTED",
  "CWD_NOT_FOUND",
  "CWD_NOT_DIR",
  "PENDING_EDIT_UNSUPPORTED",
  "INVALID_RUN_ID",
  "INVALID_SNAPSHOT",
  "DRAFT_STORAGE_ERROR",
]);

const PRE_DISPATCH_AHP_RPC_METHODS = new Set([
  "initialize",
  "listSessions",
  "subscribe",
]);

const TRANSPORT_UNCERTAIN_ERROR_CODES = new Set([
  "SEND_ACCEPTANCE_UNCERTAIN",
  "ACTION_TIMEOUT",
  "CONNECTION_CLOSED",
  "RPC_TIMEOUT",
  "ETIMEDOUT",
  "ECONNRESET",
  "EPIPE",
  "ABORT_ERR",
  "ERR_NETWORK",
]);

const DEFINITIVE_PRE_DISPATCH_SEND_PATTERNS: readonly RegExp[] = [
  /^AHP request "(?:initialize|listSessions|subscribe)" timed out\b/i,
  /\bRefused:\s+a turn is currently running\b/i,
  /\bAction rejected by VS Code host\b/i,
  /\bVS Code agent host is not running\b/i,
  /\bTimed out connecting to VS Code agent host\b/i,
  /\bFailed to connect to VS Code agent host\b/i,
  /\bConnection closed before WebSocket handshake\b/i,
  /\bWebSocket upgrade (?:failed|response headers too large)\b/i,
  /\bInvalid Sec-WebSocket-Accept\b/i,
  /\bRefused write command:/i,
  /\bRefused model\b/i,
  /\bis not available on the VS Code agent host\b/i,
  /\bThinking level\b.*\bis not offered\b/i,
  /\bhas no thinking levels\b/i,
  /\bNo model specified\b/i,
  /\bNo chat found inside session\b/i,
  /\bNo VS Code chat matched\b/i,
  /\bInvalid send mode\b/i,
  /\bblocked by policy\b/i,
  /请求 ID 冲突/,
];

const CLIENT_TRANSPORT_UNCERTAIN_PATTERNS: readonly RegExp[] = [
  /\brpc\s+request\b[^\r\n]*\btimed?\s*out\b/i,
  /\bplugin\s+rpc\b[^\r\n]*\btimed?\s*out\b/i,
  /\brequest\s+timed?\s*out\b/i,
  /\btimed?\s*out\s+waiting\s+for\s+(?:action|response|reply|ack)/i,
  /\bwebsocket\s+(?:closed|disconnected|dropped|error)\b/i,
  /\bconnection\s+(?:to\s+vs\s+code\s+agent\s+host\s+)?(?:closed|lost|reset|dropped|aborted)\b/i,
  /\b(?:disconnected\s+from|client\s+disconnected|daemon\s+disconnected)\b/i,
  /\bnetwork\s+(?:error|failed|request\s+failed|lost|disconnected)\b/i,
  /\bfetch\s+failed\b/i,
  /\bsocket\s+(?:hang\s*up|closed|ended|reset)\b/i,
  /\b(?:econnreset|epipe|etimedout)\b/i,
];

function extractBracketErrorCode(msg: string): string {
  const matches = msg.match(/\[([A-Z][A-Z0-9_-]{1,48})\]/g);
  if (!matches || matches.length === 0) return "";
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const inner = matches[i].slice(1, -1).toUpperCase();
    if (inner === "SEND_ACCEPTANCE_UNCERTAIN" || DEFINITE_PRE_DISPATCH_ERROR_CODES.has(inner) || /^AHP_-?\d+$/.test(inner)) {
      return inner;
    }
  }
  return "";
}

/**
 * Classifies whether a `vsc.chat.send` failure represents genuinely uncertain delivery
 * (after action dispatch or client-to-daemon RPC transport interruption) versus a definite
 * pre-dispatch connection/validation/host-rejection failure.
 *
 * Uses authoritative dispatch-phase provenance (`details.sendPhase`, `details.dispatched`,
 * `[PRE_DISPATCH:...]`, `[SEND_ACCEPTANCE_UNCERTAIN]`) and structured error codes rather than
 * broad message substrings. Ambiguous failures must NEVER trigger automatic resends.
 */
export function isUncertainFollowUpSendError(err: unknown): boolean {
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const details =
    rec?.details && typeof rec.details === "object" && !Array.isArray(rec.details)
      ? (rec.details as Record<string, unknown>)
      : null;
  const rawCode = typeof rec?.code === "string" ? rec.code.trim().toUpperCase() : "";
  const sendPhase =
    typeof details?.sendPhase === "string"
      ? details.sendPhase.trim().toLowerCase()
      : typeof rec?.sendPhase === "string"
        ? rec.sendPhase.trim().toLowerCase()
        : "";
  const dispatched = typeof details?.dispatched === "boolean" ? details.dispatched : undefined;
  const detailPhase = typeof details?.phase === "string" ? details.phase.trim().toLowerCase() : "";
  const rpcMethod = typeof details?.method === "string" ? details.method.trim() : "";
  const errName = err instanceof Error ? err.name : typeof rec?.name === "string" ? rec.name : "";
  const msg = err instanceof Error ? err.message : String(err ?? "");

  // 1. Authoritative dispatch-phase provenance (structured object OR wire-serialized tag)
  if (sendPhase === "pre_dispatch" || sendPhase === "rejected" || detailPhase === "connect" || dispatched === false) {
    return false;
  }
  if (/\[PRE_DISPATCH(?::[A-Z0-9_-]+)?\]/i.test(msg)) {
    return false;
  }
  if (rawCode === "ACTION_REJECTED" || /\[ACTION_REJECTED\]/i.test(msg)) {
    return false;
  }
  if (
    rawCode === "SEND_ACCEPTANCE_UNCERTAIN" ||
    sendPhase === "post_dispatch" ||
    dispatched === true ||
    /\[SEND_ACCEPTANCE_UNCERTAIN\]/i.test(msg)
  ) {
    return true;
  }

  // 2. Authoritative structured error codes (object `.code` or wire `[CODE]`)
  const bracketCode = extractBracketErrorCode(msg);
  const effectiveCode = rawCode || bracketCode;
  if (effectiveCode) {
    if (effectiveCode === "SEND_ACCEPTANCE_UNCERTAIN" || effectiveCode === "ACTION_TIMEOUT") {
      return true;
    }
    if (DEFINITE_PRE_DISPATCH_ERROR_CODES.has(effectiveCode) || /^AHP_-?\d+$/.test(effectiveCode)) {
      return false;
    }
    if (effectiveCode === "RPC_TIMEOUT" || effectiveCode === "CONNECTION_CLOSED") {
      if (rpcMethod && PRE_DISPATCH_AHP_RPC_METHODS.has(rpcMethod)) {
        return false;
      }
      if (/^AHP request "(?:initialize|listSessions|subscribe)" timed out\b/i.test(msg)) {
        return false;
      }
      return true;
    }
    // Any other structured domain/validation error code is definite unless explicitly a transport code.
    if (!TRANSPORT_UNCERTAIN_ERROR_CODES.has(effectiveCode)) {
      return false;
    }
  }

  // 3. Fallback for wire-serialized / client-SDK plain `Error` objects without `.code`
  for (const re of DEFINITIVE_PRE_DISPATCH_SEND_PATTERNS) {
    if (re.test(msg)) return false;
  }
  if (errName === "AbortError" || errName === "TimeoutError") {
    return true;
  }
  for (const re of CLIENT_TRANSPORT_UNCERTAIN_PATTERNS) {
    if (re.test(msg)) return true;
  }
  return false;
}