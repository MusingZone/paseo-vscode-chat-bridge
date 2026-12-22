/**
 * Terminal output for `vsc`. Phone-first (Paseo terminal, ~40–50 columns),
 * adapts to the real terminal width, measures CJK text by display width, and
 * uses colour only on a TTY when NO_COLOR is unset.
 */

import { classifyStatus, pathBasenameCrossPlatform, vscodeUriToFsPath } from './protocol.mjs';
import {
  extractAgyRunIdsFromText,
  extractAgyRunIdsFromValue,
  extractExplicitLaunchAgyRunIdsFromText,
  extractExplicitLaunchAgyRunIdsFromValue,
  extractToolDetail,
  extractToolFileTarget,
  extractToolFilePaths,
  isAgyCapableToolName,
  isAgyLaunchCommand,
  isAgyReadonlyCommand,
  isDedicatedAgyLaunchToolName,
  isDelegatedLauncherLabel,
  isValidAgyRunIdToken,
  stripPowerShellHereStrings,
  summarizeToolArgs,
} from './store.mjs';

// ─── Terminal capabilities & styling ────────────────────────────────────────

export const DEFAULT_WIDTH = 48;
const MIN_WIDTH = 32;
const MAX_WIDTH = 120;
const WIDE_LAYOUT_MIN = 72;

export function terminalWidth(stream, override) {
  const raw = Number(override) || Number(stream?.columns) || DEFAULT_WIDTH;
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(raw)));
}

export function shouldUseColor(stream, env = process.env) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0') return true;
  return Boolean(stream?.isTTY);
}

const SGR = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  cyan: [36, 39],
};

export function createStyle(enabled) {
  const style = { enabled: Boolean(enabled) };
  for (const [name, [on, off]] of Object.entries(SGR)) {
    style[name] = enabled ? (t) => (t ? `\x1b[${on}m${t}\x1b[${off}m` : '') : (t) => t;
  }
  return style;
}

export const plainStyle = createStyle(false);

/** Width + style for one output stream; `width` overrides the detected columns. */
export function outputContext(stream, { width, env } = {}) {
  return { width: terminalWidth(stream, width), style: createStyle(shouldUseColor(stream, env)) };
}

// ─── CJK-aware display width & truncation ───────────────────────────────────

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function isZeroWidthCodePoint(cp) {
  return (
    cp < 0x20 || cp === 0x7f ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0x20e3 ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function charWidth(ch) {
  const cp = ch.codePointAt(0);
  if (isZeroWidthCodePoint(cp)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

export function displayWidth(str) {
  let w = 0;
  for (const ch of String(str ?? '').replace(ANSI_RE, '')) w += charWidth(ch);
  return w;
}

function oneLine(str) {
  return String(str ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** Collapse to one line and cut to `maxWidth` columns, ending with `…`. */
export function truncateWidth(str, maxWidth) {
  const s = oneLine(str);
  if (maxWidth <= 0) return '';
  if (displayWidth(s) <= maxWidth) return s;
  if (maxWidth === 1) return '…';
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = charWidth(ch);
    if (w + cw > maxWidth - 1) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

/** Like truncateWidth but keeps the end (useful for paths). */
export function truncateStartWidth(str, maxWidth) {
  const s = oneLine(str);
  if (maxWidth <= 0) return '';
  if (displayWidth(s) <= maxWidth) return s;
  const chars = [...s];
  let out = '';
  let w = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = charWidth(chars[i]);
    if (w + cw > maxWidth - 1) break;
    out = chars[i] + out;
    w += cw;
  }
  return '…' + out;
}

export function padEndWidth(str, targetWidth) {
  const s = String(str ?? '');
  const w = displayWidth(s);
  return w >= targetWidth ? s : s + ' '.repeat(targetWidth - w);
}

export function padStartWidth(str, targetWidth) {
  const s = String(str ?? '');
  const w = displayWidth(s);
  return w >= targetWidth ? s : ' '.repeat(targetWidth - w) + s;
}

/**
 * Join `{ text, tone }` parts with ` · ` inside `maxWidth`; the last part that
 * does not fit is truncated and the rest dropped.
 */
function joinParts(parts, maxWidth, style, sep = ' · ') {
  let out = '';
  let used = 0;
  for (const part of parts) {
    if (!part || !part.text) continue;
    const prefix = out ? sep : '';
    const room = maxWidth - used - displayWidth(prefix);
    if (room < 3) break;
    const text = truncateWidth(part.text, room);
    out += (prefix ? style.dim(prefix) : '') + (part.tone ? part.tone(text) : text);
    used += displayWidth(prefix) + displayWidth(text);
    if (displayWidth(text) < displayWidth(oneLine(part.text))) break;
  }
  return out;
}

function rule(label, width, style) {
  if (!label) return style.dim('─'.repeat(width));
  const head = `── ${label} `;
  return style.dim(head + '─'.repeat(Math.max(2, width - displayWidth(head))));
}

// ─── Time & folder helpers ──────────────────────────────────────────────────

export function formatRelativeTime(isoString, nowMs = Date.now()) {
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return '?';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return 'now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d`;
  return `${Math.floor(days / 30)}mo`;
}

export function formatAgo(isoString, nowMs = Date.now()) {
  const rel = formatRelativeTime(isoString, nowMs);
  if (rel === '?') return '';
  return rel === 'now' ? 'just now' : `${rel} ago`;
}

export function formatLocalClock(isoString) {
  const d = isoString ? new Date(isoString) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

/** Folder base name, or '' for a workspaceless chat. */
export function folderLabelForSession(session) {
  if (session?._meta?.workspaceless) return '';
  const wds = session?.workingDirectories;
  if (!Array.isArray(wds) || wds.length === 0) return '';
  const fsPath = vscodeUriToFsPath(wds[0]);
  return pathBasenameCrossPlatform(fsPath) || fsPath;
}

export function fullFolderForSession(session) {
  if (session?._meta?.workspaceless) return '(workspaceless)';
  const wds = session?.workingDirectories;
  if (!Array.isArray(wds) || wds.length === 0) return '(workspaceless)';
  return vscodeUriToFsPath(wds[0]);
}

function sessionTitle(session) {
  return session?.title && session.title.trim() ? session.title.trim() : '(untitled)';
}

function idFromUri(uri) {
  const s = String(uri || '');
  return s.slice(s.lastIndexOf('/') + 1);
}

// ─── Status presentation ────────────────────────────────────────────────────

const STATUS_TONE = { input: 'yellow', running: 'cyan', error: 'red', idle: 'dim', unknown: 'dim' };
const LIST_PRIORITY = { input: 0, running: 2 };

function statusTone(st, style) {
  return style[STATUS_TONE[st.key]] || ((t) => t);
}

function sessionContentActivityMs(session) {
  for (const candidate of [
    session?.contentActivityAt,
    session?.modifiedAt,
    session?.createdAt,
  ]) {
    const ms = Date.parse(candidate || '');
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/** Needs input first, then optional pinned chats, running chats, and real content recency. */
export function orderSessionsForList(sessions, { prioritizePinned = true } = {}) {
  return sessions
    .map((s, i) => {
      const statusPriority = LIST_PRIORITY[classifyStatus(s.status).key] ?? 3;
      return {
        s,
        i,
        p: statusPriority === 0 ? 0 : prioritizePinned && s.isPinned ? 1 : statusPriority,
      };
    })
    .sort((a, b) =>
      a.p - b.p ||
      sessionContentActivityMs(b.s) - sessionContentActivityMs(a.s) ||
      a.i - b.i
    )
    .map((x) => x.s);
}

// ─── `vsc ls` ───────────────────────────────────────────────────────────────

function listSummary(statuses, shown, total, style) {
  const head = total > shown ? `${shown} of ${total} chats` : `${total} chat${total === 1 ? '' : 's'}`;
  const counts = [];
  for (const key of ['input', 'running', 'error']) {
    const n = statuses.filter((st) => st.key === key).length;
    if (n === 0) continue;
    const st = statuses.find((x) => x.key === key);
    counts.push(statusTone(st, style)(`${n} ${st.word}`));
  }
  return [style.dim(head), ...counts].join(style.dim(' · '));
}

/**
 * Narrow terminals (< 72 cols) get two lines per chat — full-width title, then
 * a dim meta line; wider terminals get one aligned row per chat.
 *
 *   15 of 57 chats · 1 running
 *    1 ● 终端编码显示排查
 *        running · 3m ago · no folder
 */
export function formatSessionList(sessions, { totalCount = sessions.length, width = DEFAULT_WIDTH, nowMs = Date.now(), style = plainStyle } = {}) {
  if (sessions.length === 0) return 'No matching VS Code chats.';

  const w = terminalWidth(null, width);
  const statuses = sessions.map((s) => classifyStatus(s.status));
  const idxW = String(sessions.length).length;
  const wide = w >= WIDE_LAYOUT_MIN;
  const folders = sessions.map((s) => folderLabelForSession(s) || 'no folder');
  const folderCol = Math.min(24, Math.max(...folders.map(displayWidth)));
  const lines = [listSummary(statuses, sessions.length, totalCount, style)];

  let prevGroup = null;
  sessions.forEach((s, i) => {
    const st = statuses[i];
    const group = LIST_PRIORITY[st.key] !== undefined ? 'attention' : 'rest';
    if (prevGroup && group !== prevGroup) lines.push('');
    prevGroup = group;

    const tone = statusTone(st, style);
    const idx = style.dim(String(i + 1).padStart(idxW));
    const nChats = (s.chats || []).length;
    const nested = nChats > 1 ? `${nChats} chats` : '';
    const contentActivityAt = s.contentActivityAt ?? s.modifiedAt;

    if (wide) {
      const ageCol = 4;
      const titleCol = w - (idxW + 1 + 2 + 12 + ageCol + 2 + 2 + folderCol);
      const title = truncateWidth(sessionTitle(s) + (nested ? ` [${nChats}]` : ''), titleCol);
      lines.push([
        idx,
        tone(st.glyph),
        tone(padEndWidth(st.word, 11)),
        padStartWidth(formatRelativeTime(contentActivityAt, nowMs), ageCol),
        ' ' + padEndWidth(title, titleCol),
        ' ' + style.dim(truncateWidth(folders[i], folderCol)),
      ].join(' '));
      return;
    }

    const indent = ' '.repeat(idxW + 3);
    lines.push(`${idx} ${tone(st.glyph)} ${truncateWidth(sessionTitle(s), w - idxW - 3)}`);
    const meta = joinParts([
      st.key === 'idle' ? null : { text: st.word, tone },
      { text: formatAgo(contentActivityAt, nowMs), tone: style.dim },
      { text: folders[i], tone: style.dim },
      nested ? { text: nested, tone: style.dim } : null,
    ], w - indent.length, style);
    lines.push(indent + meta);
  });

  if (totalCount > sessions.length) {
    lines.push(style.dim(`${totalCount - sessions.length} more · vsc ls -a`));
  }
  return lines.join('\n');
}

/** Candidate list for ambiguous REF errors (plain text, stderr). */
export function formatRefCandidates(candidates, { width = DEFAULT_WIDTH, max = 10 } = {}) {
  const lines = candidates.slice(0, max).map((s) => {
    const st = classifyStatus(s.status);
    const head = `  ${idFromUri(s.resource).slice(0, 8)} ${st.glyph} `;
    const folder = folderLabelForSession(s) || 'no folder';
    return head + joinParts([{ text: sessionTitle(s) }, { text: folder }], terminalWidth(null, width) - displayWidth(head), plainStyle);
  });
  if (candidates.length > max) lines.push(`  … and ${candidates.length - max} more`);
  return lines.join('\n');
}

// ─── `vsc folders` & `vsc models` ───────────────────────────────────────────

export function formatFolderList(folders, { width = DEFAULT_WIDTH, style = plainStyle } = {}) {
  if (folders.length === 0) return 'No known workspace folders.';
  const cols = terminalWidth(null, width);
  const lines = [];
  for (const f of folders) {
    const count = `${f.sessionCount} chat${f.sessionCount === 1 ? '' : 's'}`;
    lines.push(`${style.bold(truncateWidth(f.name, cols - displayWidth(count) - 3))}${style.dim(' · ' + count)}`);
    lines.push('  ' + style.dim(truncateStartWidth(f.path, cols - 2)));
  }
  return lines.join('\n');
}

export function formatModelList(models, { width = DEFAULT_WIDTH, style = plainStyle, defaultModel = null } = {}) {
  const cols = terminalWidth(null, width);
  // Size the ID column from ordinary IDs; long custom-endpoint IDs stay on their own line.
  const shortIds = models.filter((m) => !m.id.includes('/')).map((m) => displayWidth(m.id)).filter((w) => w <= cols - 16);
  const idCol = Math.max(0, ...shortIds);
  const lines = [];
  for (const m of models) {
    const enabled = m.policyState === 'enabled';
    const isDefault = defaultModel && m.id.toLowerCase() === String(defaultModel).toLowerCase();
    const mark = isDefault ? style.cyan('*') : enabled ? style.green('✓') : ' ';
    const note = [m.name, m.policyState && !enabled ? m.policyState : ''].filter(Boolean).join(', ');
    const room = cols - 2 - idCol - 2;
    // The display name only repeats the ID, so show it only when it fits uncut.
    const showNote = note && displayWidth(m.id) <= idCol && displayWidth(note) <= room;
    lines.push(`${mark} ${showNote ? padEndWidth(m.id, idCol) + '  ' + style.dim(note) : m.id}`);
  }
  lines.push(style.dim('✓ enabled by policy · * default (vsc config)'));
  return lines.join('\n');
}

// ─── `vsc show` ─────────────────────────────────────────────────────────────

export function extractStringOrMarkdown(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'object' && typeof val.markdown === 'string') return val.markdown;
  if (typeof val === 'object' && typeof val.value === 'string') return val.value;
  return '';
}

/**
 * Extract structured token & credit usage from an AHP `Turn.usage` / `chat/usage` object.
 * Follows VS Code 1.147 (`kYr` / `Wye` / `copilotUsage.totalNanoAiu / 1e9`).
 */
export function extractTurnUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const meta = rawUsage._meta && typeof rawUsage._meta === 'object' ? rawUsage._meta : {};
  const copilotUsage = (meta.copilotUsage && typeof meta.copilotUsage === 'object')
    ? meta.copilotUsage
    : (rawUsage.copilotUsage && typeof rawUsage.copilotUsage === 'object' ? rawUsage.copilotUsage : null);
  const modelCall = meta['vscode.modelCall'] && typeof meta['vscode.modelCall'] === 'object' ? meta['vscode.modelCall'] : null;

  const directInputTokens = typeof rawUsage.inputTokens === 'number' && Number.isFinite(rawUsage.inputTokens)
    ? rawUsage.inputTokens
    : null;
  const directOutputTokens = typeof rawUsage.outputTokens === 'number' && Number.isFinite(rawUsage.outputTokens)
    ? rawUsage.outputTokens
    : null;
  let inputTokens = directInputTokens;
  let outputTokens = directOutputTokens;
  let cacheReadTokens = typeof rawUsage.cacheReadTokens === 'number' && Number.isFinite(rawUsage.cacheReadTokens) ? rawUsage.cacheReadTokens : null;

  // Prefer turnTokenTotals when available (sums all model calls across multi-tool turns)
  const rawTotals = Array.isArray(meta.turnTokenTotals)
    ? meta.turnTokenTotals
    : (Array.isArray(rawUsage.turnTokenTotals) ? rawUsage.turnTokenTotals : null);
  let modelCallCount = modelCall ? 1 : null;
  const models = [];
  const seenModels = new Set();
  if (rawTotals && rawTotals.length > 0) {
    let sumIn = 0;
    let sumOut = 0;
    let sumCache = 0;
    let any = false;
    modelCallCount = null;
    for (const row of rawTotals) {
      if (!row || typeof row !== 'object') continue;
      if (typeof row.inputTokens === 'number' && Number.isFinite(row.inputTokens)) { sumIn += row.inputTokens; any = true; }
      if (typeof row.outputTokens === 'number' && Number.isFinite(row.outputTokens)) { sumOut += row.outputTokens; any = true; }
      const cTok = typeof row.cachedTokens === 'number' ? row.cachedTokens : row.cacheReadTokens;
      if (typeof cTok === 'number' && Number.isFinite(cTok)) { sumCache += cTok; any = true; }
      const id = typeof row.model === 'string' ? row.model.trim() : '';
      const key = id.toLowerCase().replace(/^customendpoint\//, '');
      if (id && !seenModels.has(key) && models.length < 32) {
        seenModels.add(key);
        models.push(id);
      }
    }
    if (any) {
      inputTokens = sumIn;
      outputTokens = sumOut;
      cacheReadTokens = sumCache;
    }
  }

  const totalNanoAiu = typeof copilotUsage?.totalNanoAiu === 'number' && Number.isFinite(copilotUsage.totalNanoAiu)
    ? copilotUsage.totalNanoAiu
    : null;
  const sessionTotalNanoAiu = typeof copilotUsage?.sessionTotalNanoAiu === 'number' && Number.isFinite(copilotUsage.sessionTotalNanoAiu)
    ? copilotUsage.sessionTotalNanoAiu
    : null;
  const credits = totalNanoAiu !== null ? Math.round((totalNanoAiu / 1e9) * 1000) / 1000 : null;
  const sessionCredits = sessionTotalNanoAiu !== null ? Math.round((sessionTotalNanoAiu / 1e9) * 1000) / 1000 : null;
  const cost = typeof meta.cost === 'number' && Number.isFinite(meta.cost)
    ? meta.cost
    : (typeof rawUsage.cost === 'number' && Number.isFinite(rawUsage.cost) ? rawUsage.cost : null);
  const durationMs = typeof modelCall?.durationMs === 'number' && Number.isFinite(modelCall.durationMs)
    ? modelCall.durationMs
    : (typeof rawUsage.durationMs === 'number' && Number.isFinite(rawUsage.durationMs) ? rawUsage.durationMs : null);
  const modelCallOutputTokens =
    typeof modelCall?.outputTokens === 'number' && Number.isFinite(modelCall.outputTokens)
      ? modelCall.outputTokens
      : null;
  const canVerifyOutputRate =
    modelCallOutputTokens !== null &&
    modelCallOutputTokens > 0 &&
    typeof modelCall?.durationMs === 'number' &&
    Number.isFinite(modelCall.durationMs) &&
    modelCall.durationMs > 0;
  const candidateOutputTokensPerSecond = canVerifyOutputRate
    ? (modelCallOutputTokens * 1000) / modelCall.durationMs
    : null;
  const outputTokensPerSecond =
    candidateOutputTokensPerSecond !== null &&
    Number.isFinite(candidateOutputTokensPerSecond) &&
    candidateOutputTokensPerSecond > 0
      ? candidateOutputTokensPerSecond
      : null;
  const model = typeof rawUsage.model === 'string' && rawUsage.model.trim()
    ? rawUsage.model.trim()
    : (typeof modelCall?.model === 'string' && modelCall.model.trim() ? modelCall.model.trim() : null);

  if (
    inputTokens === null &&
    outputTokens === null &&
    cacheReadTokens === null &&
    credits === null &&
    sessionCredits === null &&
    cost === null &&
    durationMs === null
  ) {
    return null;
  }

  return {
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    credits,
    sessionCredits,
    cost,
    durationMs,
    ...(outputTokensPerSecond !== null ? { outputTokensPerSecond } : {}),
    modelCallCount,
    ...(models.length > 0 ? { models } : {}),
  };
}

export {
  extractAgyRunIdsFromText,
  extractAgyRunIdsFromValue,
  extractExplicitLaunchAgyRunIdsFromText,
  extractExplicitLaunchAgyRunIdsFromValue,
  extractToolDetail,
  extractToolFileTarget,
  isAgyCapableToolName,
  isAgyLaunchCommand,
  isAgyReadonlyCommand,
  isDedicatedAgyLaunchToolName,
  isDelegatedLauncherLabel,
  isValidAgyRunIdToken,
  stripPowerShellHereStrings,
};

/**
 * Normalize an AHP `Turn` or `ActiveTurn` into the display structure used by `vsc show`.
 */
/**
 * Truthfully extract the reasoning tier from an AHP turn's `message.model.config`.
 * Returns `{ thinking: null, thinkingSource: 'host_unexposed' }` when the host
 * did not expose a tier for that turn (never guesses or fabricates a tier).
 */
export function extractTurnThinkingInfo(turn) {
  const cfg = turn?.message?.model?.config;
  if (!cfg || typeof cfg !== 'object') {
    return { thinking: null, thinkingSource: 'host_unexposed' };
  }
  const rawTier =
    (typeof cfg.thinkingLevel === 'string' && cfg.thinkingLevel.trim()) ||
    (typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort.trim()) ||
    (typeof cfg.tier === 'string' && cfg.tier.trim()) ||
    (typeof cfg.autoTier === 'string' && cfg.autoTier.trim()) ||
    null;
  if (!rawTier) {
    return { thinking: null, thinkingSource: 'host_unexposed' };
  }
  const tier = rawTier.trim().toLowerCase();
  const rawSource =
    cfg['vscode.modelConfiguration.thinkingLevel.source'] ??
    cfg['vscode.modelConfiguration.reasoningEffort.source'] ??
    cfg['vscode.modelConfiguration.tier.source'] ??
    cfg['vscode.modelConfiguration.autoTier.source'];
  const thinkingSource = rawSource === 'default' ? 'default' : 'explicit';
  return { thinking: tier, thinkingSource };
}

export function resolveTurnSelection(turn) {
  const requestedModel = typeof turn?.requestedModel === 'string' && turn.requestedModel.trim()
    ? turn.requestedModel.trim()
    : null;
  const actualModel = typeof turn?.model === 'string' && turn.model.trim()
    ? turn.model.trim()
    : null;
  const model = requestedModel || actualModel;
  const requestedThinking = typeof turn?.requestedThinking === 'string' && turn.requestedThinking.trim()
    ? turn.requestedThinking.trim()
    : null;
  const canUseHostThinking = !requestedModel ||
    (actualModel && requestedModel.toLowerCase() === actualModel.toLowerCase());
  const thinking = requestedThinking || (canUseHostThinking ? turn?.thinking || null : null);
  const thinkingSource = requestedThinking
    ? turn.requestedThinkingSource || 'host_unexposed'
    : thinking ? turn.thinkingSource || 'host_unexposed' : 'host_unexposed';
  return { model, thinking, thinkingSource };
}

export function normalizeAhpTurn(turn, { active = false } = {}) {
  const toolCalls = [];
  const assistantParts = [];
  const reasoningParts = [];
  let partsAfterLastTool = [];
  const inputRequests = [];
  const errors = [];
  const agyRunIdOrder = [];
  const appendOrderedRunIds = (ids) => {
    for (const id of ids) {
      const prevIdx = agyRunIdOrder.indexOf(id);
      if (prevIdx >= 0) agyRunIdOrder.splice(prevIdx, 1);
      agyRunIdOrder.push(id);
    }
  };
  const addRunIdsFrom = (val) => {
    if (!val) return;
    const ids = typeof val === 'string'
      ? extractAgyRunIdsFromValue(val)
      : (typeof val === 'object'
        ? (() => {
            const md = extractStringOrMarkdown(val);
            return md ? extractAgyRunIdsFromValue(md) : extractAgyRunIdsFromValue(val);
          })()
        : []);
    appendOrderedRunIds(ids);
  };
  const addExplicitLaunchRunIdsFrom = (val) => {
    if (!val) return;
    const ids = typeof val === 'string'
      ? extractExplicitLaunchAgyRunIdsFromValue(val)
      : (typeof val === 'object'
        ? (() => {
            const md = extractStringOrMarkdown(val);
            return md ? extractExplicitLaunchAgyRunIdsFromText(md) : extractExplicitLaunchAgyRunIdsFromValue(val);
          })()
        : []);
    appendOrderedRunIds(ids);
  };

  if (turn.error && typeof turn.error === 'object') {
    const errMsg = turn.error.message || turn.error.errorType || 'Error';
    if (errMsg) errors.push(String(errMsg));
  } else if (typeof turn.error === 'string' && turn.error.trim()) {
    errors.push(turn.error.trim());
  }

  for (const part of turn.responseParts || []) {
    if (part.kind === 'markdown' && part.content && part.content.trim()) {
      assistantParts.push(part.content);
      partsAfterLastTool.push(part.content);
    } else if (part.kind === 'reasoning' && typeof part.content === 'string' && part.content.trim()) {
      reasoningParts.push(part.content);
    } else if (part.kind === 'toolCall' && part.toolCall) {
      partsAfterLastTool = [];
      const tc = part.toolCall;
      const name = tc.toolName || tc.displayName || 'tool';
      const dedicatedLaunch =
        isDedicatedAgyLaunchToolName(name) || isDedicatedAgyLaunchToolName(tc.displayName);
      const agyCapable =
        dedicatedLaunch || isAgyCapableToolName(name) || isAgyCapableToolName(tc.displayName);
      if (agyCapable) {
        const hasToolInput =
          (typeof tc.toolInput === 'string' && tc.toolInput.trim().length > 0) ||
          Boolean(tc.toolInput && typeof tc.toolInput === 'object');
        const hasCommandLine = typeof tc.commandLine === 'string' && tc.commandLine.trim().length > 0;
        const hasUntruncatedInput = hasToolInput || hasCommandLine;
        const fallbackUiMsg = hasUntruncatedInput
          ? ''
          : (extractStringOrMarkdown(tc.invocationMessage) || (typeof tc.intention === 'string' ? tc.intention : ''));
        const isShellLaunch =
          !dedicatedLaunch &&
          (isAgyLaunchCommand(tc.toolInput) ||
            isAgyLaunchCommand(tc.commandLine) ||
            (!hasUntruncatedInput && isAgyLaunchCommand(fallbackUiMsg)));

        if (dedicatedLaunch) {
          addRunIdsFrom(tc.toolInput);
          addRunIdsFrom(tc.commandLine);
          if (!hasUntruncatedInput) {
            addRunIdsFrom(tc.invocationMessage);
            addRunIdsFrom(tc.intention);
          }
          addRunIdsFrom(tc.result?.content);
          if (!hasUntruncatedInput) {
            addRunIdsFrom(tc.result?.pastTenseMessage);
          }
        } else if (isShellLaunch) {
          // Confirmed shell launch of delegated runner / `agy run`:
          // extract explicit launch flags from command input (ignoring prefixed Get-Content old run paths),
          // skip host-truncated UI messages when untruncated input exists, and accept stdout of this launch call.
          addExplicitLaunchRunIdsFrom(tc.toolInput);
          addExplicitLaunchRunIdsFrom(tc.commandLine);
          if (!hasUntruncatedInput) {
            addExplicitLaunchRunIdsFrom(fallbackUiMsg);
          }
          addRunIdsFrom(tc.result?.content);
        }
      }
      const invocationText = tc.invocationMessage ? extractStringOrMarkdown(tc.invocationMessage) : '';
      const pastTenseText = tc.result?.pastTenseMessage ? extractStringOrMarkdown(tc.result.pastTenseMessage) : '';
      const hasPrimaryToolInput =
        (typeof tc.toolInput === 'string' && tc.toolInput.trim().length > 0) ||
        Boolean(tc.toolInput && typeof tc.toolInput === 'object' && !Array.isArray(tc.toolInput));
      const cmdLineText = typeof tc.commandLine === 'string' ? tc.commandLine.trim() : '';
      const primaryInput = hasPrimaryToolInput
        ? tc.toolInput
        : (cmdLineText ? { command: cmdLineText } : null);
      let arg = '';
      if (primaryInput) {
        arg = summarizeToolArgs(primaryInput);
      }
      if (!arg && invocationText) {
        arg = summarizeToolArgs(invocationText);
      }
      if (!arg && tc.intention) {
        arg = summarizeToolArgs(tc.intention);
      }
      if (!arg && pastTenseText) {
        arg = summarizeToolArgs(pastTenseText);
      }
      const fallbackMsg = invocationText || tc.intention || pastTenseText || '';
      const target = extractToolFileTarget(primaryInput, invocationText || pastTenseText || '');
      const filePaths = extractToolFilePaths(primaryInput, invocationText || pastTenseText || '');
      const detailText = extractToolDetail(primaryInput, fallbackMsg);
      const rawErr = tc.error?.message || tc.result?.error?.message || (typeof tc.error === 'string' ? tc.error : null);
      const rawStatus = tc.status || 'completed';
      const status = (rawStatus === 'completed' && (tc.success === false || tc.result?.success === false))
        ? 'error'
        : rawStatus;
      toolCalls.push({
        id: tc.toolCallId || '',
        name,
        displayName: tc.displayName || name,
        arg,
        status,
        contributorKind: tc.contributor?.kind || null,
        contributorClientId: tc.contributor?.clientId || null,
        errorMessage: rawErr ? String(rawErr) : null,
        ...(target.filePath ? { filePath: target.filePath } : {}),
        ...(filePaths.length > 0 ? { filePaths } : {}),
        ...(target.lineStart ? { lineStart: target.lineStart } : {}),
        ...(target.lineEnd ? { lineEnd: target.lineEnd } : {}),
        ...(detailText && detailText !== arg ? { detail: detailText } : {}),
      });
      if (tc.status === 'pending-confirmation' || tc.status === 'pending-result-confirmation') {
        const prompt = extractStringOrMarkdown(tc.confirmationTitle || tc.invocationMessage) || name;
        inputRequests.push(`Tool approval needed: ${prompt}`);
      }
    } else if (part.kind === 'inputRequest' && part.request && !part.response) {
      const q = extractStringOrMarkdown(part.request.message) || extractStringOrMarkdown(part.request.questions?.[0]?.message) || 'User input requested';
      inputRequests.push(`Question: ${q}`);
    } else if (part.kind === 'error' && part.error) {
      const msg = part.error.message || part.error.errorType || 'Error';
      if (msg && !errors.includes(msg)) errors.push(msg);
    }
  }

  const finalAssistantText = (
    partsAfterLastTool.length > 0
      ? partsAfterLastTool.join('\n\n')
      : (assistantParts.length > 0 ? assistantParts[assistantParts.length - 1] : '')
  ).replace(/\r\n/g, '\n').trim();

  const usage = extractTurnUsage(turn.usage);
  const thinkingInfo = extractTurnThinkingInfo(turn);
  const agyRunIds = agyRunIdOrder.slice(-8);
  const requestedModel =
    typeof turn?.message?.model?.id === 'string' && turn.message.model.id.trim()
      ? turn.message.model.id.trim()
      : null;
  const startedAt = turn.startedAt || null;
  const duration =
    typeof turn.duration === 'number' && Number.isFinite(turn.duration) && turn.duration >= 0
      ? turn.duration
      : null;
  const startedMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const completedAt =
    !active && duration !== null && Number.isFinite(startedMs)
      ? new Date(startedMs + duration).toISOString()
      : null;

  return {
    id: turn.id,
    startedAt,
    completedAt,
    userText: String(turn.message?.text || '').replace(/\r\n/g, '\n'),
    model: usage?.model || turn.usage?.model || turn.message?.model?.id || null,
    requestedModel,
    ...(requestedModel && thinkingInfo.thinking
      ? {
          requestedThinking: thinkingInfo.thinking,
          requestedThinkingSource: thinkingInfo.thinkingSource,
        }
      : {}),
    thinking: thinkingInfo.thinking,
    thinkingSource: thinkingInfo.thinkingSource,
    usage,
    toolCalls,
    assistantParts,
    ...(reasoningParts.length > 0 ? { reasoningParts } : {}),
    ...(agyRunIds.length > 0 ? { agyRunIds } : {}),
    finalAssistantText,
    inputRequests,
    errors,
    state: active ? 'running' : (turn.state || 'complete'),
  };
}

/** Keep at most `maxRows` screen rows of `text` at `width` columns. */
function clampBlock(text, maxRows, width) {
  const src = String(text).split('\n');
  const out = [];
  let rows = 0;
  for (let i = 0; i < src.length; i++) {
    const lineRows = Math.max(1, Math.ceil(displayWidth(src[i]) / width));
    if (rows + lineRows > maxRows) {
      const room = (maxRows - rows) * width;
      if (room > 8) out.push(truncateWidth(src[i], room));
      return { lines: out, hidden: src.length - out.length };
    }
    out.push(src[i]);
    rows += lineRows;
  }
  return { lines: out, hidden: 0 };
}

const TOOL_MARK = {
  running: ['…', 'cyan'],
  'pending-confirmation': ['!', 'yellow'],
  'pending-result-confirmation': ['!', 'yellow'],
  cancelled: ['■', 'dim'],
  error: ['✗', 'red'],
  failed: ['✗', 'red'],
};

function formatToolLine(tc, width, style) {
  const [mark, tone] = TOOL_MARK[tc.status] || ['·', 'dim'];
  const head = `  ${mark} ${tc.name}`;
  const room = width - displayWidth(head) - 2;
  const looksLikePath = tc.arg && /[\\/]/.test(tc.arg) && !/\s/.test(tc.arg);
  const arg = !tc.arg || room < 6 ? '' : (looksLikePath ? truncateStartWidth(tc.arg, room) : truncateWidth(tc.arg, room));
  return `  ${style[tone](mark)} ${truncateWidth(tc.name, width - 4)}${arg ? '  ' + style.dim(arg) : ''}`;
}

function labelLine(label, value, style) {
  return `${style.dim(padEndWidth(label, 7))}${value}`;
}

const PROMPT_ROWS = 6;
const TOOL_TAIL = 5;

export function formatSessionDetail(detail, { nowMs = Date.now(), allText = false, width = DEFAULT_WIDTH, style = plainStyle } = {}) {
  const cols = terminalWidth(null, width);
  const st = classifyStatus(detail.status);
  const tone = statusTone(st, style);
  const lines = [];

  lines.push(style.bold(detail.title && detail.title.trim() ? detail.title.trim() : '(untitled)'));
  const updated = detail.modifiedAt
    ? `${formatAgo(detail.modifiedAt, nowMs)} (${formatLocalClock(detail.modifiedAt).slice(0, 5)})`
    : '';
  lines.push(joinParts([
    { text: `${st.glyph} ${st.word}`, tone },
    detail.model ? { text: detail.model } : null,
    updated ? { text: updated, tone: style.dim } : null,
  ], cols, style));
  const folder = detail.folder && detail.folder !== '(workspaceless)' ? detail.folder : '';
  lines.push(labelLine('folder', folder ? truncateStartWidth(folder, cols - 7) : style.dim('no folder'), style));
  lines.push(labelLine('id', idFromUri(detail.resource), style));

  for (const req of detail.inputNeeded || []) {
    if (req.kind === 'toolConfirmation') {
      const tool = req.toolCall?.displayName || req.toolCall?.toolName || 'tool';
      const title = extractStringOrMarkdown(req.toolCall?.confirmationTitle || req.toolCall?.invocationMessage);
      const kindTag = req.toolCall?.status === 'pending-result-confirmation' ? 'approve result' : 'approve';
      lines.push(style.yellow(truncateWidth(`! ${kindTag} ${tool}${title ? `: ${title}` : ''}`, cols)));
      if (typeof req.toolCall?.toolInput === 'string' && req.toolCall.toolInput.trim()) {
        lines.push(style.dim(truncateWidth(`    input: ${req.toolCall.toolInput.trim()}`, cols)));
      }
      if (Array.isArray(req.toolCall?.options) && req.toolCall.options.length > 0) {
        for (const opt of req.toolCall.options) {
          if (opt?.id) {
            lines.push(style.dim(truncateWidth(`    option: ${opt.id}${opt.label && opt.label !== opt.id ? ` (${opt.label})` : ''}`, cols)));
          }
        }
      }
      lines.push(style.dim(truncateWidth('    run: vsc approve <ref>  (or --deny)', cols)));
    } else if (req.kind === 'chatInput') {
      const questions = Array.isArray(req.request?.questions) ? req.request.questions : [];
      const header = req.request?.message || questions[0]?.message || 'answer a question';
      lines.push(style.yellow(truncateWidth(`! question: ${header}`, cols)));
      for (const q of questions) {
        if (questions.length > 1 || (req.request?.message && q.message && q.message !== req.request.message)) {
          lines.push(style.yellow(truncateWidth(`  ? [${q.id}] ${q.message}`, cols)));
        }
        if (Array.isArray(q.options) && q.options.length > 0) {
          q.options.forEach((opt, i) => {
            const optText = opt.description ? `${opt.label} — ${opt.description}` : opt.label;
            lines.push(style.dim(truncateWidth(`    ${i + 1}. ${optText}`, cols)));
          });
        }
      }
      lines.push(style.dim(truncateWidth('    run: vsc answer <ref> "<answer>"', cols)));
    } else {
      lines.push(style.yellow(truncateWidth(`! needs input: ${req.kind}`, cols)));
    }
  }

  const pendingMsgs = Array.isArray(detail.pendingMessages) ? detail.pendingMessages : [];
  if (pendingMsgs.length > 0) {
    lines.push(style.cyan(`pending (${pendingMsgs.length})`));
    pendingMsgs.forEach((pm, i) => {
      const tag = pm.kind === 'steering' ? 'steer' : 'queued';
      lines.push(style.dim(truncateWidth(`  ${i + 1}. ${tag}: ${pm.text || ''}`, cols)));
    });
  }

  const chats = Array.isArray(detail.chats) ? detail.chats : [];
  if (chats.length > 1) {
    lines.push(style.dim(`chats (${chats.length}) — pick with --chat N`));
    chats.forEach((c, i) => {
      const cst = classifyStatus(c.status);
      const marker = c.resource === detail.chatUri ? '*' : ' ';
      const head = `${marker}${i + 1} `;
      const ctitle = c.title && c.title.trim() ? c.title.trim() : '(default)';
      lines.push(`${head}${statusTone(cst, style)(cst.glyph)} ${truncateWidth(ctitle, cols - displayWidth(head) - 2)}`);
    });
  }

  const turns = detail.turns || [];
  if (turns.length === 0) {
    lines.push(rule('', cols, style));
    lines.push(style.dim('(no turns loaded)'));
    return lines.join('\n');
  }

  for (const t of turns) {
    const clock = t.startedAt ? formatLocalClock(t.startedAt).slice(0, 5) : '';
    const stateLabel = t.state === 'running' || t.state === 'error' || t.state === 'cancelled' ? t.state : '';
    const usageParts = [];
    if (typeof t.usage?.credits === 'number') usageParts.push(`${Number(t.usage.credits.toFixed(3))} credits`);
    if (typeof t.usage?.inputTokens === 'number' || typeof t.usage?.outputTokens === 'number') {
      const inK = typeof t.usage.inputTokens === 'number' ? `${(t.usage.inputTokens / 1000).toFixed(1)}k` : '?';
      const outN = typeof t.usage.outputTokens === 'number' ? String(t.usage.outputTokens) : '?';
      usageParts.push(`${inK}/${outN} tok`);
    }
    lines.push(rule([clock, stateLabel, ...usageParts].filter(Boolean).join(' · '), cols, style));

    const prompt = String(t.userText || '').trim();
    if (prompt) {
      const { lines: shown, hidden } = allText ? { lines: prompt.split('\n'), hidden: 0 } : clampBlock(prompt, PROMPT_ROWS, cols - 2);
      shown.forEach((l, i) => lines.push((i === 0 ? style.cyan('▶ ') : '  ') + l));
      if (hidden > 0) lines.push(style.dim(`  … ${hidden} more line${hidden === 1 ? '' : 's'} (-v shows all)`));
    } else {
      lines.push(style.cyan('▶ ') + style.dim('(empty prompt)'));
    }

    const tools = t.toolCalls || [];
    const visibleTools = allText || tools.length <= TOOL_TAIL + 1 ? tools : tools.slice(-TOOL_TAIL);
    if (visibleTools.length < tools.length) {
      lines.push(style.dim(`  · … ${tools.length - visibleTools.length} earlier tool calls`));
    }
    for (const tc of visibleTools) lines.push(formatToolLine(tc, cols, style));
    for (const req of t.inputRequests || []) lines.push(style.yellow(`  ! ${req}`));
    for (const err of t.errors || []) lines.push(style.red(`  ✗ ${err}`));

    const reply = allText || t.finalAssistantText === undefined
      ? (t.assistantParts || []).map((p) => String(p).replace(/\r\n/g, '\n').trim()).filter(Boolean).join('\n\n')
      : String(t.finalAssistantText).trim();
    if (reply) {
      lines.push('');
      lines.push(reply);
    } else if (t.state === 'running') {
      lines.push(style.dim('  … in progress'));
    }
  }

  return lines.join('\n');
}

// ─── `vsc new` ──────────────────────────────────────────────────────────────

export function formatCreatedChat(info, { wait = false, width = DEFAULT_WIDTH, style = plainStyle } = {}) {
  const cols = terminalWidth(null, width);
  const id = idFromUri(info.resource);
  const short = id.slice(0, 8);
  const folderDisplay = info.workspaceless || !info.folder || info.folder === '(workspaceless)'
    ? style.dim('no folder (workspaceless)')
    : truncateStartWidth(info.folder, cols - 7);
  return [
    `${style.green('✓')} ${style.bold(truncateWidth(info.title, cols - 2))}`,
    labelLine('id', id, style),
    labelLine('model', info.model, style),
    labelLine('folder', folderDisplay, style),
    wait
      ? style.dim('waiting for the first turn…')
      : labelLine('next', `vsc tail ${short}`, style) + '\n' + labelLine('', `vsc wait ${short} --push`, style),
  ].join('\n');
}

// ─── `vsc tail` ─────────────────────────────────────────────────────────────

export function formatTailHeader(title, status, { width = DEFAULT_WIDTH, style = plainStyle } = {}) {
  const cols = terminalWidth(null, width);
  const st = classifyStatus(status);
  return [
    style.bold(truncateWidth(title || '(untitled)', cols)),
    joinParts([{ text: `${st.glyph} ${st.word}`, tone: statusTone(st, style) }, { text: 'Ctrl+C to stop', tone: style.dim }], cols, style),
    rule('', cols, style),
  ].join('\n');
}

/** One streamed assistant text line, aligned under the event text. */
export function formatTailText(text, { style = plainStyle } = {}) {
  return `${style.dim(formatLocalClock())}   ${text}`;
}

function describeTailAction(action) {
  switch (action.type) {
    case 'chat/turnStarted':
      return ['▶', 'cyan', action.message?.text || 'turn started'];
    case 'chat/toolCallStart': {
      const name = action.toolName || action.displayName || 'tool';
      return ['·', 'dim', action.intention ? `${name}  ${oneLine(action.intention)}` : name];
    }
    case 'chat/toolCallReady': {
      const inv = extractStringOrMarkdown(action.invocationMessage);
      if (!action.confirmed) {
        return ['!', 'yellow', `approval needed: ${extractStringOrMarkdown(action.confirmationTitle) || inv || 'tool'}`];
      }
      return inv ? ['·', 'dim', inv] : null;
    }
    case 'chat/toolCallComplete': {
      const msg = extractStringOrMarkdown(action.result?.pastTenseMessage);
      return action.result?.success === false
        ? ['✗', 'red', `tool failed${msg ? ': ' + msg : ''}`]
        : ['✓', 'green', msg || 'tool done'];
    }
    case 'chat/inputRequested':
      return ['!', 'yellow', `needs input: ${action.request?.message || action.request?.questions?.[0]?.message || 'question'}`];
    case 'session/inputNeededSet':
      if (action.request?.kind === 'toolClientExecution') return null;
      return ['!', 'yellow', `needs input (${action.request?.kind || 'prompt'})`];
    case 'chat/turnComplete': {
      const secs = typeof action.duration === 'number' ? ` (${(action.duration / 1000).toFixed(1)}s)` : '';
      return ['✓', 'green', `turn complete${secs}`];
    }
    case 'chat/turnCancelled':
      return ['■', 'yellow', 'turn cancelled'];
    case 'chat/error':
      return ['✗', 'red', `error: ${action.part?.error?.message || 'unknown'}`];
    case 'chat/activityChanged':
    case 'session/activityChanged':
      return action.activity ? ['…', 'dim', action.activity] : null;
    case 'session/titleChanged':
      return ['✎', 'dim', `title: ${action.title || ''}`];
    default:
      // chat/delta is coalesced by `vsc tail`; everything else is noise on a phone.
      return null;
  }
}

export function formatTailAction(envelope, now = new Date(), { width = DEFAULT_WIDTH, style = plainStyle } = {}) {
  const action = envelope?.action;
  if (!action || typeof action.type !== 'string') return null;
  const desc = describeTailAction(action);
  if (!desc) return null;
  const [mark, tone, text] = desc;
  const ts = formatLocalClock(now.toISOString());
  const room = terminalWidth(null, width) - displayWidth(ts) - 3;
  return `${style.dim(ts)} ${style[tone](mark)} ${truncateWidth(text, room)}`;
}
