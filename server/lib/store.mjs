/**
 * Strictly read-only reader for VS Code's `agent-host.db` and Copilot SDK
 * `events.jsonl` transcripts. Never writes, creates, or locks VS Code files.
 *
 * Uses built-in `node:sqlite` (`{ readOnly: true }`) when available, falling
 * back to spawning `python` directly with `sqlite3` `mode=ro`.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { defaultUserDataDir } from './protocol.mjs';
import { getDelegatedLaunchers, getDelegatedRunsDir, locatePython, runSilent } from './runtime.mjs';

const AGY_RUN_ID_VALID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

const AGY_FILENAME_EXT_RE =
  /\.(?:md|py|ps1|psm1|psd1|json|jsonl|log|txt|mjs|cjs|js|ts|tsx|jsx|yml|yaml|toml|ini|cfg|bat|cmd|sh|diff|patch|csv|html|css|xml|zip|gz|bak|tmp|lock|exe|dll)$/i;

const AGY_RESERVED_NON_RUN_IDS = new Set([
  'agy-run',
  'none',
  'null',
  'undefined',
  'unknown',
  'true',
  'false',
  'string',
  'run_id',
  'runid',
]);

function defaultAgyRunsDir() {
  return getDelegatedRunsDir();
}

export function isValidAgyRunIdToken(raw) {
  if (typeof raw !== 'string') return false;
  if (!AGY_RUN_ID_VALID_RE.test(raw)) return false;
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || raw.includes(':')) {
    return false;
  }
  return true;
}

const AGY_TRUNCATED_TIMESTAMP_ID_RE = /^20\d{6}-\d{6}-[a-f0-9]{1,5}$/i;

function isPlausibleAgyRunId(id) {
  if (!isValidAgyRunIdToken(id)) return false;
  if (/[-._]$/.test(id)) return false;
  if (AGY_TRUNCATED_TIMESTAMP_ID_RE.test(id)) return false;
  if (AGY_FILENAME_EXT_RE.test(id)) return false;
  if (AGY_RESERVED_NON_RUN_IDS.has(id.toLowerCase())) return false;
  return true;
}

/**
 * Returns true for shell/terminal/execution tool names that can legitimately
 * launch or stream delegated `agy` runs (excluding read-only file/search/edit tools
 * like `view`, `read_file`, `grep`, `glob`, `create`, `edit`).
 */
export function isAgyCapableToolName(name) {
  if (typeof name !== 'string' || !name.trim()) return false;
  return /powershell|shell|terminal|command|bash|exec|agy|antigravity/i.test(name);
}

/**
 * Returns true for dedicated Antigravity launch tools (e.g. `agy_start`,
 * `antigravity_run`), excluding read-only inspection/management tool names.
 */
export function isDedicatedAgyLaunchToolName(name) {
  if (typeof name !== 'string' || !name.trim()) return false;
  const trimmed = name.trim();
  if (!/(?:\bagy\b|antigravity|^agy[_-])/i.test(trimmed)) return false;
  if (/(?:progress|status|changes|open[-_]?diffs?|revert|cancel|last|doctor|list|ls|read|view|get)/i.test(trimmed)) {
    return false;
  }
  return true;
}

function extractCommandTextFromValue(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return extractCommandTextFromValue(parsed);
        }
      } catch {
        // Not valid JSON; treat raw string as command text
      }
    }
    return trimmed;
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => extractCommandTextFromValue(item)).filter(Boolean).join('\n');
  }
  if (raw && typeof raw === 'object') {
    const commandKeys = ['command', 'cmd', 'commandLine', 'script', 'code'];
    const parts = [];
    for (const k of commandKeys) {
      if (typeof raw[k] === 'string' && raw[k].trim()) {
        parts.push(raw[k].trim());
      }
    }
    if (parts.length > 0) return parts.join('\n');
    for (const [k, v] of Object.entries(raw)) {
      if (/^shell_?id$/i.test(k)) continue;
      if (typeof v === 'string' && v.trim()) parts.push(v.trim());
    }
    return parts.join('\n');
  }
  return '';
}

const DEFAULT_DELEGATED_WRAPPER_SOURCE =
  'agy(?:[-_][a-z0-9]+)?\\.(?:py|mjs|cjs|js|cmd|bat|ps1|sh)';

const DELEGATED_READONLY_SUBCMD_SOURCE =
  '(?:progress|status|changes|open-diffs|revert|cancel|last|doctor|ls|list)';

function escapeRegexLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildDelegatedWrapperPatternSource() {
  const custom = getDelegatedLaunchers().map((item) => escapeRegexLiteral(item));
  const sources = [DEFAULT_DELEGATED_WRAPPER_SOURCE, ...custom];
  return `(?:${sources.join('|')})`;
}

export function isAgyReadonlyCommand(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const wrapperSrc = buildDelegatedWrapperPatternSource();
  const re = new RegExp(
    `\\b${wrapperSrc}["'\`]?(?:\\s*,\\s*|\\s+)["'\`]?${DELEGATED_READONLY_SUBCMD_SOURCE}\\b`,
    'i',
  );
  return re.test(text);
}

export function isDelegatedLauncherLabel(label) {
  if (typeof label !== 'string' || !label.trim()) return false;
  if (/\bagy(?:[-_][a-z0-9]+)?\b|\bantigravity\b/i.test(label)) return true;
  for (const item of getDelegatedLaunchers()) {
    const base = item.trim();
    if (!base) continue;
    const stem = base.replace(/\.[a-z0-9]+$/i, '');
    const candidates = stem && stem !== base ? [base, stem] : [base];
    for (const c of candidates) {
      if (new RegExp(`\\b${escapeRegexLiteral(c)}\\b`, 'i').test(label)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true ONLY when a shell command genuinely launches an Antigravity or
 * configured delegated runner (`agy-runner.py run ...`, `Start-Process ... "run", ...`,
 * custom `delegatedLauncher`, or direct `agy run` / `agy -p`). Read-only inspection
 * commands (`node repro.mjs`, `Get-Content`, `Get-ChildItem`, `... progress|changes|cancel|last|doctor`,
 * `helper.py`, `npm test`, etc.) return false so their stdout is never mistaken for
 * launch evidence.
 */
export function isAgyLaunchCommand(raw) {
  const text = extractCommandTextFromValue(raw);
  if (!text) return false;
  const stripped = stripPowerShellHereStrings(text).trim();
  if (!stripped) return false;

  const wrapperSrc = buildDelegatedWrapperPatternSource();

  // 1. Direct or PowerShell Start-Process ArgumentList `<wrapper> run ...`
  if (new RegExp(`\\b${wrapperSrc}["'\`]?(?:\\s*,\\s*|\\s+)["'\`]?run\\b`, 'i').test(stripped)) {
    return true;
  }

  // 2. Variable-indirected wrapper invocation (e.g. `$runner = "...agy-runner.py"; python $runner run ...`)
  if (new RegExp(`\\b${wrapperSrc}\\b`, 'i').test(stripped)) {
    if (/(?:^|[\s,(&|;"'`])run(?:\s+|["'`]\s*,\s*)(?:--?[a-z]|["'`])/i.test(stripped)) {
      return true;
    }
    if (
      !isAgyReadonlyCommand(stripped) &&
      /(?:--run-id|--brief-file|--brief|--scratch|--swarm|--resume|--continue-last)\b/i.test(stripped)
    ) {
      return true;
    }
    return false;
  }

  // 3. Direct `agy` CLI launch (`agy run ...`, `agy -p ...`, `agy --prompt ...`)
  if (/(?:^|[\s;&|"'`])agy(?:\.exe)?\s+(?:run|-p|--prompt|--output-format)\b/i.test(stripped)) {
    return true;
  }

  return false;
}

/**
 * Strip PowerShell here-string bodies (`@' ... '@` and `@" ... "@`), including
 * truncated unclosed trailing here-strings, in linear O(n) time. Preserves code
 * before `@'`/`@"` and after the closing `'@`/`"@`.
 */
export function stripPowerShellHereStrings(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!text.includes("@'") && !text.includes('@"')) return text;
  const lines = text.split(/\r?\n/);
  const out = [];
  let activeQuote = null;
  for (const line of lines) {
    if (activeQuote === null) {
      let end = line.length;
      while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
      if (
        end >= 2 &&
        line[end - 2] === '@' &&
        (line[end - 1] === "'" || line[end - 1] === '"') &&
        (end === 2 || line[end - 3] !== '`')
      ) {
        out.push(line.slice(0, end - 2));
        activeQuote = line[end - 1];
      } else {
        out.push(line);
      }
    } else {
      const closeToken = activeQuote + '@';
      if (line.startsWith(closeToken)) {
        out.push(line.slice(closeToken.length));
        activeQuote = null;
      }
    }
  }
  return out.join('\n');
}

function existsInAgyRunsDir(runId, runsDir) {
  if (!isPlausibleAgyRunId(runId) || !runsDir) return false;
  try {
    const base = path.resolve(runsDir);
    const candidate = path.resolve(base, runId);
    if (path.dirname(candidate) !== base || path.relative(base, candidate) !== runId) return false;
    const lst = fs.lstatSync(candidate);
    return !lst.isSymbolicLink() && lst.isDirectory();
  } catch {
    return false;
  }
}

function stripShellIdFields(text) {
  return text
    .replace(/(["'`]?\bshell_?id["'`]?\s*[:=]\s*["'`]?)([A-Za-z0-9._-]+)(["'`]?)/gi, '$1 $3')
    .replace(/(\bshell_?id\s+["'`])([A-Za-z0-9._-]+)(["'`])/gi, '$1 $3')
    .replace(/\bshell:([A-Za-z0-9._-]+)/gi, 'shell: ');
}

function collectPatternMatches(cleaned, patterns) {
  const matches = [];
  for (const re of patterns) {
    for (const m of cleaned.matchAll(re)) {
      const matchIdx = typeof m.index === 'number' ? m.index : 0;
      const tail = cleaned.slice(matchIdx + m[0].length);
      if (tail.startsWith('*') || tail.startsWith('?') || tail.startsWith('…') || tail.startsWith('...')) continue;
      if ((m[0].endsWith('"') || m[0].endsWith("'")) && /^\s*\+/.test(tail)) continue;
      const id = (m[1] || '').replace(/[.,;:!?)'"`]+$/, '');
      if (isPlausibleAgyRunId(id)) {
        matches.push({ index: matchIdx, id });
      }
    }
  }
  return matches;
}

const EXPLICIT_LAUNCH_RUN_ID_PATTERNS = [
  /--run-id(?:=|\s+)["']?([A-Za-z0-9][A-Za-z0-9._-]{0,80})["']?/gi,
  /["']--run-id["']\s*,\s*["']([A-Za-z0-9][A-Za-z0-9._-]{0,80})["']/gi,
  /\$?run_?id\s*=\s*["']([A-Za-z0-9][A-Za-z0-9._-]{0,80})["']/gi,
];

/**
 * Extract ONLY explicit launch-argument run IDs (`--run-id <id>`, `"--run-id", "<id>"`,
 * `$runId = '<id>'`) after stripping PowerShell here-strings and `shellId` fields,
 * rejecting string-concatenation prefixes like `$runId = "agy-" + ...`.
 */
export function extractExplicitLaunchAgyRunIdsFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const cleaned = stripShellIdFields(stripPowerShellHereStrings(text));
  const matches = collectPatternMatches(cleaned, EXPLICIT_LAUNCH_RUN_ID_PATTERNS);
  matches.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const ordered = [];
  for (const m of matches) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      ordered.push(m.id);
    }
  }
  return ordered;
}

/**
 * Extract candidate delegated (`agy-run`) run IDs from untruncated command
 * lines, tool inputs/outputs, or assistant prose. Preserves chronological order
 * (most recent last), strips PowerShell here-strings, rejects traversal tokens
 * and concatenated prefixes, excludes `shellId` values and common script/doc
 * filenames, and only accepts bare `agy-*` tokens when found in explicit context
 * (`--run-id`, `$runId=`, `runs\<id>`, `run_id:`) or verified to exist under
 * `runsDir` / `knownRunIds`.
 */
export function extractAgyRunIdsFromText(text, opts = {}) {
  if (typeof text !== 'string' || !text) return [];
  const cleaned = stripShellIdFields(stripPowerShellHereStrings(text));
  const runsDir = opts.runsDir !== undefined ? opts.runsDir : defaultAgyRunsDir();
  const knownRunIds = opts.knownRunIds instanceof Set ? opts.knownRunIds : null;

  const explicitPatterns = [
    ...EXPLICIT_LAUNCH_RUN_ID_PATTERNS,
    /agy-run[\\/]+runs[\\/]+([A-Za-z0-9][A-Za-z0-9._-]{0,80})(?:[\\/]|["'\s`]|$)/gi,
    /(?:SUMMARY_FILE|RUN_DIR|PROGRESS_FILE|RESPONSE_FILE)\s*=\s*["']?[^\r\n"']*[\\/]runs[\\/]([A-Za-z0-9][A-Za-z0-9._-]{0,80})(?:[\\/]|["'\s`]|$)/gi,
    /(?:["']?run[_ ]id["']?|运行\s*ID)\s*(?:[:=：]|是)\s*[`"'“]?([A-Za-z0-9][A-Za-z0-9._-]{2,80})[`"'”]?/gi,
    /(?<![A-Za-z0-9._-])(20\d{6}-\d{6}-[a-f0-9]{6})(?![A-Za-z0-9._-])/g,
  ];
  const matches = collectPatternMatches(cleaned, explicitPatterns);

  // Bare `agy-*` tokens require disk existence under runsDir or membership in knownRunIds
  const bareAgyRe = /\b(agy-[A-Za-z0-9._-]{4,76})\b/g;
  for (const m of cleaned.matchAll(bareAgyRe)) {
    const id = (m[1] || '').replace(/[.,;:!?)'"`]+$/, '');
    if (!isPlausibleAgyRunId(id)) continue;
    const matchIdx = typeof m.index === 'number' ? m.index : 0;
    if (matchIdx > 0 && (cleaned[matchIdx - 1] === '\\' || cleaned[matchIdx - 1] === '/')) {
      continue;
    }
    if ((knownRunIds && knownRunIds.has(id)) || (runsDir && existsInAgyRunsDir(id, runsDir))) {
      matches.push({ index: matchIdx, id });
    }
  }

  matches.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const ordered = [];
  for (const m of matches) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      ordered.push(m.id);
    }
  }
  return ordered;
}

export function extractAgyRunIdsFromValue(raw, opts = {}) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return extractAgyRunIdsFromValue(parsed, opts);
        }
      } catch {
        // Fall through to text scan
      }
    }
    return extractAgyRunIdsFromText(raw, opts);
  }
  if (Array.isArray(raw)) {
    const out = [];
    for (const item of raw) {
      for (const id of extractAgyRunIdsFromValue(item, opts)) {
        const idx = out.indexOf(id);
        if (idx >= 0) out.splice(idx, 1);
        out.push(id);
      }
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    const out = [];
    for (const [k, v] of Object.entries(raw)) {
      if (/^shell_?id$/i.test(k)) continue;
      if (/^run_?id$/i.test(k) && typeof v === 'string') {
        const id = v.trim();
        if (isPlausibleAgyRunId(id)) {
          const idx = out.indexOf(id);
          if (idx >= 0) out.splice(idx, 1);
          out.push(id);
        }
        continue;
      }
      for (const id of extractAgyRunIdsFromValue(v, opts)) {
        const idx = out.indexOf(id);
        if (idx >= 0) out.splice(idx, 1);
        out.push(id);
      }
    }
    return out;
  }
  return [];
}

export function extractExplicitLaunchAgyRunIdsFromValue(raw) {
  const cmdText = extractCommandTextFromValue(raw);
  if (!cmdText) return [];
  return extractExplicitLaunchAgyRunIdsFromText(cmdText);
}

function extractRunIdsFromBlob(raw) {
  return extractAgyRunIdsFromValue(raw);
}

export function defaultAgentHostDbPath() {
  if (process.env.VSC_BRIDGE_AGENT_HOST_DB) {
    return process.env.VSC_BRIDGE_AGENT_HOST_DB;
  }
  const userData = defaultUserDataDir();
  return userData ? path.join(userData, 'User', 'globalStorage', 'agent-host.db') : '';
}

export function defaultCopilotSessionStateDir() {
  if (process.env.VSC_BRIDGE_COPILOT_STATE_DIR) {
    return process.env.VSC_BRIDGE_COPILOT_STATE_DIR;
  }
  return path.join(os.homedir(), '.copilot', 'session-state');
}

function extractSessionId(uri) {
  if (typeof uri !== 'string') return '';
  const idx = uri.lastIndexOf('/');
  return idx >= 0 ? uri.slice(idx + 1) : uri;
}

const SESSION_ID_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{5,80}$/i;
let cachedSyncSqlite = undefined;
let sessionIdentityAliasCache = {
  dbPath: '',
  sig: '',
  map: new Map(),
};

function getSyncSqliteModule() {
  if (cachedSyncSqlite !== undefined) return cachedSyncSqlite;
  try {
    let mod =
      typeof process.getBuiltinModule === 'function'
        ? process.getBuiltinModule('node:sqlite')
        : null;
    if (!mod) {
      const metaUrl = typeof import.meta?.url === 'string' && import.meta.url ? import.meta.url : null;
      const req = createRequire(metaUrl || path.join(process.cwd(), 'package.json'));
      mod = req('node:sqlite');
    }
    cachedSyncSqlite = mod?.DatabaseSync ? mod : null;
  } catch {
    cachedSyncSqlite = null;
  }
  return cachedSyncSqlite;
}

function computeSqliteDbSignature(dbPath) {
  try {
    const st = fs.statSync(dbPath);
    if (!st.isFile()) return null;
    let walPart = '0:0';
    try {
      const wst = fs.statSync(`${dbPath}-wal`);
      if (wst.isFile()) {
        walPart = `${wst.mtimeMs}:${wst.size}`;
      }
    } catch {
      // No WAL file present
    }
    return `${st.mtimeMs}:${st.size}:${walPart}`;
  } catch {
    return null;
  }
}

export function clearSessionIdentityAliasCache() {
  cachedSyncSqlite = undefined;
  sessionIdentityAliasCache = {
    dbPath: '',
    sig: '',
    map: new Map(),
  };
}

/**
 * Synchronously resolve all lowercase identity UUID/token aliases belonging to a
 * VS Code session URI (`ahp-session:/<ahpUuid>`, `copilotcli:/<ahpUuid>`, or chat URI)
 * from `agent-host.db` (`chats_v2.owner_session_uri`, `chat_uri`, and
 * `provider_data.sdkSessionId`) in strictly `{ readOnly: true }` mode.
 *
 * Results are cached by `(dbPath, dbMtime:size, walMtime:size)` so list scans
 * touch SQLite at most once per DB write. Always includes the URI's own ID first
 * and degrades gracefully when `agent-host.db` or `node:sqlite` is unavailable.
 */
export function lookupSessionIdentityAliasesSync(sessionUri, { dbPath = defaultAgentHostDbPath() } = {}) {
  const primary = extractSessionId(sessionUri).trim().toLowerCase();
  const baseIds = primary && SESSION_ID_TOKEN_RE.test(primary) ? [primary] : [];
  if (!primary || !dbPath) return baseIds;

  const sig = computeSqliteDbSignature(dbPath);
  if (!sig) return baseIds;

  if (sessionIdentityAliasCache.dbPath !== dbPath || sessionIdentityAliasCache.sig !== sig) {
    sessionIdentityAliasCache = {
      dbPath,
      sig,
      map: new Map(),
    };
  }

  const cacheKey = `${sessionUri.trim().toLowerCase()}|${primary}`;
  const hit = sessionIdentityAliasCache.map.get(cacheKey);
  if (hit) return hit;

  const sqlite = getSyncSqliteModule();
  if (!sqlite?.DatabaseSync) return baseIds;

  const seen = new Set(baseIds);
  const addToken = (raw) => {
    if (typeof raw !== 'string') return;
    const tok = extractSessionId(raw).trim().toLowerCase();
    if (tok && SESSION_ID_TOKEN_RE.test(tok)) {
      seen.add(tok);
    }
  };

  try {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const stmt = db.prepare(
        'SELECT chat_uri, owner_session_uri, provider_data FROM chats_v2 WHERE (owner_session_uri LIKE ? OR chat_uri LIKE ? OR chat_uri = ?) AND tombstoned = 0 ORDER BY chat_order ASC'
      );
      const rows = stmt.all(`%/${primary}`, `%/${primary}`, sessionUri);
      for (const row of rows) {
        addToken(row.owner_session_uri);
        addToken(row.chat_uri);
        const parsed = parseChatRow(row);
        if (parsed.sdkSessionId) addToken(parsed.sdkSessionId);
        if (typeof parsed.providerData?.sessionId === 'string') {
          addToken(parsed.providerData.sessionId);
        }
      }
    } finally {
      db.close();
    }
  } catch {
    return baseIds;
  }

  const resolved = [...seen];
  if (sessionIdentityAliasCache.map.size >= 512) {
    const oldestKey = sessionIdentityAliasCache.map.keys().next().value;
    if (oldestKey !== undefined) sessionIdentityAliasCache.map.delete(oldestKey);
  }
  sessionIdentityAliasCache.map.set(cacheKey, resolved);
  return resolved;
}

/**
 * Look up chat rows in `agent-host.db` (strictly read-only) for a session URI
 * (`ahp-session:/<uuid>`) or chat URI.
 */
export async function lookupSessionChatsReadOnly(sessionUri, { dbPath = defaultAgentHostDbPath() } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  const uuid = extractSessionId(sessionUri);
  if (!uuid) return [];

  // Prefer Node built-in `node:sqlite` (Node 22.5+ / Node 26)
  try {
    const sqlite = await import('node:sqlite');
    if (sqlite?.DatabaseSync) {
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const stmt = db.prepare(
          'SELECT chat_uri, owner_session_uri, chat_order, parent_chat, provider_data, tombstoned FROM chats_v2 WHERE (owner_session_uri LIKE ? OR chat_uri = ?) AND tombstoned = 0 ORDER BY chat_order ASC'
        );
        const rows = stmt.all(`%/${uuid}`, sessionUri);
        return rows.map(parseChatRow);
      } finally {
        db.close();
      }
    }
  } catch {
    // Fall through to Python sqlite3 read-only fallback
  }

  const python = locatePython();
  if (!python) return [];

  const pyScript = [
    'import json, sqlite3, sys',
    'db_path, pat, exact = sys.argv[1], sys.argv[2], sys.argv[3]',
    'uri = "file:" + db_path.replace("\\\\", "/") + "?mode=ro"',
    'con = sqlite3.connect(uri, uri=True)',
    'cur = con.execute("SELECT chat_uri, owner_session_uri, chat_order, parent_chat, provider_data, tombstoned FROM chats_v2 WHERE (owner_session_uri LIKE ? OR chat_uri = ?) AND tombstoned = 0 ORDER BY chat_order ASC", (pat, exact))',
    'cols = [d[0] for d in cur.description]',
    'print(json.dumps([dict(zip(cols, r)) for r in cur.fetchall()], ensure_ascii=False))',
    'con.close()',
  ].join('\n');

  try {
    const { stdout } = await runSilent(python, ['-c', pyScript, dbPath, `%/${uuid}`, sessionUri], {
      timeoutMs: 10000,
      env: { PYTHONIOENCODING: 'utf-8' },
    });
    const rows = JSON.parse(stdout);
    return Array.isArray(rows) ? rows.map(parseChatRow) : [];
  } catch {
    return [];
  }
}

function parseChatRow(row) {
  let providerData = null;
  if (typeof row.provider_data === 'string' && row.provider_data) {
    try {
      providerData = JSON.parse(row.provider_data);
    } catch {
      providerData = null;
    }
  }
  return {
    chatUri: row.chat_uri,
    ownerSessionUri: row.owner_session_uri,
    chatOrder: row.chat_order ?? 0,
    parentChat: row.parent_chat || null,
    sdkSessionId: providerData?.sdkSessionId || null,
    modelId: providerData?.model?.id || null,
    providerData,
  };
}

/**
 * Parse a Copilot SDK `events.jsonl` file into normalized turns compatible with
 * the `formatSessionDetail` view.
 */
export function readSdkTranscript(sdkSessionId, { stateDir = defaultCopilotSessionStateDir(), maxTurns = 5 } = {}) {
  if (!sdkSessionId) return null;
  const evPath = path.join(stateDir, sdkSessionId, 'events.jsonl');
  if (!fs.existsSync(evPath)) return null;

  const raw = fs.readFileSync(evPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  let model = null;
  let cwd = null;
  const turns = [];
  let current = null;
  const toolMap = new Map();

  const addRunIdsFromList = (turn, ids) => {
    if (!turn || !Array.isArray(ids) || ids.length === 0) return;
    if (!turn._agyRunIds) turn._agyRunIds = [];
    for (const id of ids) {
      const idx = turn._agyRunIds.indexOf(id);
      if (idx >= 0) turn._agyRunIds.splice(idx, 1);
      turn._agyRunIds.push(id);
    }
  };

  const addRunIds = (turn, rawVal) => {
    if (!turn) return;
    addRunIdsFromList(turn, extractRunIdsFromBlob(rawVal));
  };

  for (const line of lines) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const type = ev.type;
    const data = ev.data || {};

    if (type === 'session.start') {
      if (data.selectedModel) model = data.selectedModel;
      if (data.context?.cwd) cwd = data.context.cwd;
    } else if (type === 'session.model_change' && data.newModel) {
      model = data.newModel;
    } else if (type === 'user.message') {
      if (current) turns.push(current);
      current = {
        id: ev.id || `turn-${turns.length + 1}`,
        startedAt: ev.timestamp || null,
        userText: data.content || data.transformedContent || '',
        model: data.model || model,
        toolCalls: [],
        assistantParts: [],
        inputRequests: [],
        errors: [],
        state: 'complete',
      };
      toolMap.clear();
    } else if (type === 'assistant.message') {
      if (!current) {
        current = {
          id: ev.id || `turn-${turns.length + 1}`,
          startedAt: ev.timestamp || null,
          userText: '',
          model,
          toolCalls: [],
          assistantParts: [],
          inputRequests: [],
          errors: [],
          state: 'complete',
        };
      }
      if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0) {
        current._partsAfterLastTool = [];
        for (const req of data.toolRequests) {
          const toolName = req.name || 'tool';
          const dedicatedLaunch = isDedicatedAgyLaunchToolName(toolName);
          const isLaunch = dedicatedLaunch || (isAgyCapableToolName(toolName) && isAgyLaunchCommand(req.arguments));
          if (dedicatedLaunch) {
            addRunIds(current, req.arguments);
          } else if (isLaunch) {
            addRunIdsFromList(current, extractExplicitLaunchAgyRunIdsFromValue(req.arguments));
          }
          const tc = {
            id: req.toolCallId || '',
            name: toolName,
            arg: summarizeToolArgs(req.arguments),
            status: 'completed',
            _isAgyLaunch: isLaunch,
          };
          current.toolCalls.push(tc);
          if (tc.id) toolMap.set(tc.id, tc);
        }
      }
      if (typeof data.content === 'string' && data.content.trim()) {
        current.assistantParts.push(data.content);
        if (!current._partsAfterLastTool) current._partsAfterLastTool = [];
        current._partsAfterLastTool.push(data.content);
      }
    } else if (type === 'tool.execution_start' && current) {
      const id = data.toolCallId || '';
      const existing = id ? toolMap.get(id) : null;
      const toolName = data.toolName || existing?.name || 'tool';
      const dedicatedLaunch = isDedicatedAgyLaunchToolName(toolName);
      const isLaunch =
        Boolean(existing?._isAgyLaunch) ||
        dedicatedLaunch ||
        (isAgyCapableToolName(toolName) && isAgyLaunchCommand(data.arguments));
      if (dedicatedLaunch) {
        addRunIds(current, data.arguments);
      } else if (isLaunch) {
        addRunIdsFromList(current, extractExplicitLaunchAgyRunIdsFromValue(data.arguments));
      }
      if (existing) {
        if (!existing.arg) existing.arg = summarizeToolArgs(data.arguments);
        existing.status = 'running';
        if (isLaunch) existing._isAgyLaunch = true;
      } else {
        const tc = {
          id,
          name: toolName,
          arg: summarizeToolArgs(data.arguments),
          status: 'running',
          _isAgyLaunch: isLaunch,
        };
        current.toolCalls.push(tc);
        if (id) toolMap.set(id, tc);
      }
    } else if (type === 'tool.execution_complete' && current) {
      const existing = data.toolCallId ? toolMap.get(data.toolCallId) : null;
      const toolName = data.toolName || existing?.name || '';
      if (existing?._isAgyLaunch || isDedicatedAgyLaunchToolName(toolName)) {
        addRunIds(current, data.result);
      }
      if (existing) existing.status = data.success === false ? 'error' : 'completed';
    } else if (type === 'assistant.turn_start' && current) {
      current.state = 'running';
    } else if (type === 'assistant.turn_end' && current) {
      current.state = 'complete';
    } else if (type === 'session.error' && current) {
      current.errors.push(data.message || 'Session error');
      current.state = 'error';
    }
  }

  if (current) turns.push(current);

  const finalized = turns.map((t) => {
    const after = t._partsAfterLastTool || [];
    const finalAssistantText = (
      after.length > 0
        ? after.join('\n\n')
        : (t.assistantParts.length > 0 ? t.assistantParts[t.assistantParts.length - 1] : '')
    ).replace(/\r\n/g, '\n').trim();
    const agyRunIds = Array.isArray(t._agyRunIds) ? t._agyRunIds.slice(-8) : [];
    const { _partsAfterLastTool, _agyRunIds, ...rest } = t;
    const cleanToolCalls = (rest.toolCalls || []).map(({ _isAgyLaunch, ...tcRest }) => tcRest);
    return { ...rest, toolCalls: cleanToolCalls, ...(agyRunIds.length > 0 ? { agyRunIds } : {}), finalAssistantText };
  });

  const sliced = maxTurns > 0 ? finalized.slice(-maxTurns) : finalized;
  return {
    sdkSessionId,
    model,
    cwd,
    totalTurns: finalized.length,
    turns: sliced,
  };
}

export function summarizeToolArgs(args) {
  if (!args) return '';
  if (typeof args === 'string') {
    const trimmed = args.trim();
    if (trimmed.startsWith('{')) {
      try {
        return summarizeToolArgs(JSON.parse(trimmed));
      } catch {
        return singleLine(trimmed, 48);
      }
    }
    return singleLine(trimmed, 48);
  }
  if (typeof args === 'object') {
    const priorityKeys = [
      'path', 'filePath', 'file_path', 'command', 'cmd', 'query', 'pattern',
      'url', 'description', 'intent', 'name', 'target', 'session', 'uri',
    ];
    for (const key of priorityKeys) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        return singleLine(args[key], 48);
      }
    }
    for (const [, val] of Object.entries(args)) {
      if (typeof val === 'string' && val.trim()) {
        return singleLine(val, 48);
      }
    }
  }
  return '';
}

function singleLine(text, maxChars) {
  const clean = String(text).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(1, maxChars - 1)) + '…';
}
