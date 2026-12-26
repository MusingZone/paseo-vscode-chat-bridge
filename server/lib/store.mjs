/**
 * Read-only reader for VS Code's `agent-host.db` and Copilot SDK transcripts.
 * VS Code UI state is read from private snapshots to avoid locking its live
 * rollback-journal database.
 *
 * Uses built-in `node:sqlite` (`{ readOnly: true }`) when available, falling
 * back to spawning `python` directly with `sqlite3` `mode=ro`.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { defaultUserDataDir } from './protocol.mjs';
import { getDelegatedLaunchers, getDelegatedRunsDir, isHermeticTestRuntime, locatePython, runSilent } from './runtime.mjs';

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

export function defaultVscodeUiStateDbPaths() {
  const envSingle = process.env.VSC_BRIDGE_VSCODE_UI_STATE_DB?.trim();
  const envMany = process.env.VSC_BRIDGE_VSCODE_UI_STATE_DBS?.trim();
  if (envSingle || envMany) {
    return [
      ...(envSingle ? [envSingle] : []),
      ...(envMany ? envMany.split(path.delimiter).map((item) => item.trim()).filter(Boolean) : []),
    ];
  }
  if (isHermeticTestRuntime()) return [];
  const userData = defaultUserDataDir();
  if (!userData) return [];
  const userDir = path.join(userData, 'User');
  const agentsProfileDb = path.join(
    userDir,
    'profiles',
    'builtin',
    'agents',
    'globalStorage',
    'state.vscdb',
  );
  if (computeSqliteDbSignature(agentsProfileDb)) {
    return [agentsProfileDb];
  }
  return [path.join(userDir, 'globalStorage', 'state.vscdb')];
}

export function defaultVscodeModelPreferenceDbPaths() {
  if (
    process.env.VSC_BRIDGE_VSCODE_UI_STATE_DB?.trim() ||
    process.env.VSC_BRIDGE_VSCODE_UI_STATE_DBS?.trim()
  ) {
    return defaultVscodeUiStateDbPaths();
  }
  if (isHermeticTestRuntime()) return [];
  const userData = defaultUserDataDir();
  if (!userData) return [];
  const userDir = path.join(userData, 'User');
  return [
    path.join(userDir, 'globalStorage', 'state.vscdb'),
    path.join(userDir, 'profiles', 'builtin', 'agents', 'globalStorage', 'state.vscdb'),
  ];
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
let sessionIdentityAliasBatchCache = {
  dbPath: '',
  sig: '',
  aliasesByToken: new Map(),
};
let sessionIdentityAliasBatchWarningSignature = '';
let sessionChatsBatchCache = {
  dbPath: '',
  sig: '',
  byUuid: new Map(),
  byOwnerUri: new Map(),
  byChatUri: new Map(),
};
let vscodePinnedSessionsCache = {
  signature: '',
  pathsKey: '',
  pinned: new Set(),
};
const vscodeModelPreferencesCache = new Map();
const MAX_TRANSCRIPT_TELEMETRY_CURSORS = 256;
const TRANSCRIPT_SCAN_CHUNK_BYTES = 256 * 1024;
const transcriptTelemetryCursorCache = new Map();
const inFlightTranscriptScans = new Map();
let telemetryCacheEpoch = 0;
let lastTelemetryYieldMs = 0;

function nowPerfMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

async function maybeYieldTelemetryLoop(yieldIntervalMs = 8) {
  if (yieldIntervalMs <= 0) return;
  const now = nowPerfMs();
  if (now - lastTelemetryYieldMs >= yieldIntervalMs) {
    await new Promise((resolve) => setImmediate(resolve));
    lastTelemetryYieldMs = nowPerfMs();
  }
}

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

function vscodeStateFileSignature(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error('VS Code state path is not a file');
    return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function vscodeStateSnapshotSignature(dbPath) {
  return {
    main: vscodeStateFileSignature(dbPath),
    wal: vscodeStateFileSignature(`${dbPath}-wal`),
    journal: vscodeStateFileSignature(`${dbPath}-journal`),
  };
}

function withVscodeStateSnapshot(sqlite, dbPath, read) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-bridge-state-'));
  const snapshot = path.join(tmpDir, 'state.vscdb');
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = vscodeStateSnapshotSignature(dbPath);
      if (!before.main) throw Object.assign(new Error('VS Code state database is missing'), { code: 'ENOENT' });
      if (before.journal) continue;
      try {
        fs.copyFileSync(dbPath, snapshot);
        if (before.wal) fs.copyFileSync(`${dbPath}-wal`, `${snapshot}-wal`);
        else fs.rmSync(`${snapshot}-wal`, { force: true });
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      const after = vscodeStateSnapshotSignature(dbPath);
      if (after.journal || JSON.stringify(before) !== JSON.stringify(after)) continue;
      const db = new sqlite.DatabaseSync(snapshot);
      try {
        return read(db);
      } finally {
        db.close();
      }
    }
    throw Object.assign(new Error('VS Code state database is being updated'), { code: 'SQLITE_BUSY' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function readVscodeModelPreferencesReadOnly({
  dbPaths = defaultVscodeModelPreferenceDbPaths(),
  provider = 'copilotcli',
} = {}) {
  const result = {
    hiddenModelIds: [],
    recentModelIds: [],
    thinkingByIdentifier: {},
    warning: null,
  };
  const candidates = Array.from(new Set(
    Array.isArray(dbPaths)
      ? dbPaths.filter((item) => typeof item === 'string' && item.trim()).map((item) => path.resolve(item))
      : [],
  ));
  const cacheKey = JSON.stringify([provider, candidates]);
  const sqlite = getSyncSqliteModule();
  if (!sqlite?.DatabaseSync || candidates.length === 0) {
    result.warning = '无法读取 VS Code 模型可见性和最近使用记录。';
    return result;
  }

  const recentSeen = new Set();
  let visibilityRead = false;
  let partialPreferences = false;
  let visibilityFailure = null;
  for (let index = 0; index < candidates.length; index += 1) {
    const dbPath = candidates[index];
    if (!computeSqliteDbSignature(dbPath)) {
      if (index === 0) break;
      continue;
    }
    try {
      withVscodeStateSnapshot(sqlite, dbPath, (db) => {
        const stmt = db.prepare('SELECT value FROM ItemTable WHERE key = ?');
        const readJson = (key) => {
          const row = stmt.get(key);
          if (row?.value === undefined || row?.value === null) return undefined;
          const text = typeof row.value === 'string'
            ? row.value
            : Buffer.from(row.value).toString('utf8');
          if (text.length > 2 * 1024 * 1024) throw new Error('Model preference value is too large');
          return JSON.parse(text);
        };
        if (index === 0) {
          const visibility = readJson('chatModelVisibility');
          if (
            visibility !== undefined &&
            (!visibility || typeof visibility !== 'object' ||
              !Array.isArray(visibility.hiddenModels))
          ) {
            throw new Error('Invalid VS Code model visibility');
          }
          result.hiddenModelIds = (visibility?.hiddenModels || [])
            .filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 1024)
            .slice(0, 10000);
        }
        try {
          const recent = readJson('chatModelRecentlyUsed');
          if (recent !== undefined && !Array.isArray(recent)) {
            throw new Error('Invalid VS Code recent models');
          }
          for (const id of recent || []) {
            if (typeof id !== 'string' || !id || id.length > 1024 || recentSeen.has(id)) continue;
            recentSeen.add(id);
            result.recentModelIds.push(id);
            if (result.recentModelIds.length >= 1000) break;
          }
          const configurations = readJson(`chat.modelConfiguration.panel.agent-host-${provider}`);
          if (
            configurations !== undefined &&
            (!configurations || typeof configurations !== 'object' || Array.isArray(configurations))
          ) {
            throw new Error('Invalid VS Code model configuration');
          }
          for (const [id, config] of Object.entries(configurations || {})) {
            if (!id || id.length > 1024 || !config || typeof config !== 'object' || Array.isArray(config)) continue;
            const value = config.thinkingLevel ?? config.reasoningEffort ?? config.tier ?? config.autoTier;
            if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 64)) {
              partialPreferences = true;
              continue;
            }
            if (!Object.hasOwn(result.thinkingByIdentifier, id)) {
              Object.defineProperty(result.thinkingByIdentifier, id, {
                value: value === undefined ? null : value.trim().toLowerCase(),
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }
          }
        } catch {
          partialPreferences = true;
        }
      });
      if (index === 0) visibilityRead = true;
    } catch (error) {
      if (index === 0) {
        visibilityFailure = error;
        break;
      }
      partialPreferences = true;
    }
  }
  if (!visibilityRead) {
    const previous = vscodeModelPreferencesCache.get(cacheKey);
    if (previous) {
      return {
        hiddenModelIds: [...previous.hiddenModelIds],
        recentModelIds: [...previous.recentModelIds],
        thinkingByIdentifier: { ...previous.thinkingByIdentifier },
        warning: visibilityFailure?.code === 'SQLITE_BUSY'
          ? 'VS Code 正在更新模型设置，暂时使用上次读取的记录。'
          : '无法读取 VS Code 模型设置，暂时使用上次读取的记录。',
      };
    }
    result.warning = '无法读取 VS Code 模型可见性，当前显示所有可用模型。';
  } else if (partialPreferences) {
    result.warning = 'VS Code 最近使用或模型档位记录未能完整读取。';
  } else {
    if (!vscodeModelPreferencesCache.has(cacheKey) && vscodeModelPreferencesCache.size >= 16) {
      vscodeModelPreferencesCache.delete(vscodeModelPreferencesCache.keys().next().value);
    }
    vscodeModelPreferencesCache.set(cacheKey, {
      hiddenModelIds: [...result.hiddenModelIds],
      recentModelIds: [...result.recentModelIds],
      thinkingByIdentifier: { ...result.thinkingByIdentifier },
    });
  }
  return result;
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
  sessionIdentityAliasBatchCache = {
    dbPath: '',
    sig: '',
    aliasesByToken: new Map(),
  };
  sessionIdentityAliasBatchWarningSignature = '';
  sessionChatsBatchCache = {
    dbPath: '',
    sig: '',
    byUuid: new Map(),
    byOwnerUri: new Map(),
    byChatUri: new Map(),
  };
  vscodePinnedSessionsCache = {
    signature: '',
    pathsKey: '',
    pinned: new Set(),
  };
  vscodeModelPreferencesCache.clear();
}

export function readVscodeAgentPinnedSessionsReadOnly({
  dbPaths = defaultVscodeUiStateDbPaths(),
} = {}) {
  const candidates = Array.from(new Set(
    Array.isArray(dbPaths)
      ? dbPaths.filter((item) => typeof item === 'string' && item.trim()).map((item) => path.resolve(item))
      : [],
  ));
  const signature = candidates
    .map((dbPath) => `${dbPath}:${computeSqliteDbSignature(dbPath) || 'missing'}`)
    .join('|');
  const pathsKey = JSON.stringify(candidates);
  if (signature === vscodePinnedSessionsCache.signature) {
    return new Set(vscodePinnedSessionsCache.pinned);
  }
  const sqlite = getSyncSqliteModule();
  const pinned = new Set();
  let readFailed = !sqlite?.DatabaseSync;
  if (sqlite?.DatabaseSync) {
    for (const dbPath of candidates) {
      if (!computeSqliteDbSignature(dbPath)) continue;
      try {
        withVscodeStateSnapshot(sqlite, dbPath, (db) => {
          const addPinnedResource = (rawResource) => {
            if (typeof rawResource !== 'string' || !rawResource || rawResource.length > 512) {
              return;
            }
            pinned.add(rawResource);
            const candidate = rawResource.startsWith('local-agent-host:')
              ? rawResource.slice('local-agent-host:'.length)
              : rawResource;
            const separator = candidate.indexOf(':');
            if (separator <= 0) return;
            const scheme = candidate.slice(0, separator);
            const remainder = candidate.slice(separator + 1);
            if (
              (scheme.startsWith('agent-host-') || scheme.startsWith('remote-')) &&
              remainder.startsWith('/') &&
              !remainder.includes('#')
            ) {
              pinned.add(candidate);
              pinned.add(`ahp-session:${remainder}`);
            }
          };

          const currentRow = db
            .prepare('SELECT value FROM ItemTable WHERE key = ?')
            .get('sessionsListControl.pinnedSessions');
          const currentRaw =
            typeof currentRow?.value === 'string'
              ? currentRow.value
              : currentRow?.value !== undefined && currentRow?.value !== null
                ? Buffer.from(currentRow.value).toString('utf8')
                : '';
          if (currentRaw) {
            const parsed = JSON.parse(currentRaw);
            if (Array.isArray(parsed)) {
              for (const resource of parsed) addPinnedResource(resource);
            }
          }

          const legacyRow = db
            .prepare('SELECT value FROM ItemTable WHERE key = ?')
            .get('agentSessions.state.cache');
          const legacyRaw =
            typeof legacyRow?.value === 'string'
              ? legacyRow.value
              : legacyRow?.value !== undefined && legacyRow?.value !== null
                ? Buffer.from(legacyRow.value).toString('utf8')
                : '';
          if (legacyRaw) {
            const parsed = JSON.parse(legacyRaw);
            if (Array.isArray(parsed)) {
              for (const entry of parsed) {
                if (entry?.pinned === true) addPinnedResource(entry.resource);
              }
            }
          }
        });
      } catch (error) {
        readFailed = true;
        const code = String(error?.code || 'invalid_state').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80);
        console.warn(`[vscode-chat-bridge] VS Code pinned sessions unavailable (${code}); retaining last known state when available.`);
      }
    }
  }
  if (readFailed) {
    if (!sqlite?.DatabaseSync) {
      console.warn('[vscode-chat-bridge] SQLite is unavailable; VS Code pinned sessions cannot be read.');
    }
    return pathsKey === vscodePinnedSessionsCache.pathsKey
      ? new Set(vscodePinnedSessionsCache.pinned)
      : pinned;
  }
  vscodePinnedSessionsCache = { signature, pathsKey, pinned };
  return new Set(pinned);
}

export function clearTranscriptTelemetryCache() {
  telemetryCacheEpoch += 1;
  transcriptTelemetryCursorCache.clear();
  sessionChatsBatchCache = {
    dbPath: '',
    sig: '',
    byUuid: new Map(),
    byOwnerUri: new Map(),
    byChatUri: new Map(),
  };
}

export function getInFlightTranscriptScanCount() {
  return inFlightTranscriptScans.size;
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

export function lookupBatchSessionIdentityAliasesSync(
  sessionUris,
  { dbPath = defaultAgentHostDbPath() } = {},
) {
  const baseByUri = new Map();
  for (const rawUri of Array.isArray(sessionUris) ? sessionUris : []) {
    if (typeof rawUri !== 'string' || !rawUri.trim()) continue;
    const primary = extractSessionId(rawUri).trim().toLowerCase();
    baseByUri.set(
      rawUri,
      primary && SESSION_ID_TOKEN_RE.test(primary) ? [primary] : [],
    );
  }
  if (!dbPath || baseByUri.size === 0) return baseByUri;

  const sig = computeSqliteDbSignature(dbPath);
  if (!sig) return baseByUri;
  if (
    sessionIdentityAliasBatchCache.dbPath !== dbPath ||
    sessionIdentityAliasBatchCache.sig !== sig
  ) {
    const parent = new Map();
    const find = (value) => {
      let root = value;
      while (parent.get(root) && parent.get(root) !== root) root = parent.get(root);
      let current = value;
      while (current !== root) {
        const next = parent.get(current);
        parent.set(current, root);
        current = next || root;
      }
      return root;
    };
    const union = (left, right) => {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
    };
    const addToken = (raw, rowTokens) => {
      if (typeof raw !== 'string') return;
      const token = extractSessionId(raw).trim().toLowerCase();
      if (!token || !SESSION_ID_TOKEN_RE.test(token)) return;
      rowTokens.add(token);
      if (!parent.has(token)) parent.set(token, token);
    };

    const sqlite = getSyncSqliteModule();
    if (!sqlite?.DatabaseSync) return baseByUri;
    try {
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare(
          'SELECT chat_uri, owner_session_uri, provider_data FROM chats_v2 WHERE tombstoned = 0',
        ).all();
        for (const row of rows) {
          const rowTokens = new Set();
          addToken(row.owner_session_uri, rowTokens);
          addToken(row.chat_uri, rowTokens);
          const parsed = parseChatRow(row);
          addToken(parsed.sdkSessionId, rowTokens);
          if (typeof parsed.providerData?.sessionId === 'string') {
            addToken(parsed.providerData.sessionId, rowTokens);
          }
          const tokens = [...rowTokens];
          for (let index = 1; index < tokens.length; index += 1) {
            union(tokens[0], tokens[index]);
          }
        }
      } finally {
        db.close();
      }
      const grouped = new Map();
      for (const token of parent.keys()) {
        const root = find(token);
        let group = grouped.get(root);
        if (!group) {
          group = [];
          grouped.set(root, group);
        }
        group.push(token);
      }
      const aliasesByToken = new Map();
      for (const group of grouped.values()) {
        const stable = [...new Set(group)];
        for (const token of stable) aliasesByToken.set(token, stable);
      }
      sessionIdentityAliasBatchCache = {
        dbPath,
        sig,
        aliasesByToken,
      };
    } catch (error) {
      if (sessionIdentityAliasBatchWarningSignature !== sig) {
        sessionIdentityAliasBatchWarningSignature = sig;
        const code = String(error?.code || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '');
        console.warn(`[vscode-chat-bridge] session_alias_batch_unavailable code=${code}`);
      }
      return baseByUri;
    }
  }

  for (const [uri, baseIds] of baseByUri) {
    const aliases = baseIds.length > 0
      ? sessionIdentityAliasBatchCache.aliasesByToken.get(baseIds[0]) ?? []
      : [];
    const merged = [...new Set([...baseIds, ...aliases])];
    baseByUri.set(uri, merged);
  }
  return baseByUri;
}

function buildSessionChatsIndex(rawRows, dbPath, sig) {
  const byUuid = new Map();
  const byOwnerUri = new Map();
  const byChatUri = new Map();
  for (const raw of rawRows) {
    const parsed = parseChatRow(raw);
    if (typeof parsed.ownerSessionUri === 'string' && parsed.ownerSessionUri) {
      const ownerLower = parsed.ownerSessionUri.trim().toLowerCase();
      let ownerList = byOwnerUri.get(ownerLower);
      if (!ownerList) {
        ownerList = [];
        byOwnerUri.set(ownerLower, ownerList);
      }
      ownerList.push(parsed);
      const ownerUuid = extractSessionId(parsed.ownerSessionUri).trim().toLowerCase();
      if (ownerUuid) {
        let uuidList = byUuid.get(ownerUuid);
        if (!uuidList) {
          uuidList = [];
          byUuid.set(ownerUuid, uuidList);
        }
        uuidList.push(parsed);
      }
    }
    if (typeof parsed.chatUri === 'string' && parsed.chatUri) {
      const chatLower = parsed.chatUri.trim().toLowerCase();
      let chatList = byChatUri.get(chatLower);
      if (!chatList) {
        chatList = [];
        byChatUri.set(chatLower, chatList);
      }
      chatList.push(parsed);
    }
  }
  return { dbPath, sig, byUuid, byOwnerUri, byChatUri };
}

function lookupFromSessionChatsIndex(index, sessionUri) {
  if (!index || typeof sessionUri !== 'string' || !sessionUri.trim()) return [];
  const clean = sessionUri.trim().toLowerCase();
  const uuid = extractSessionId(sessionUri).trim().toLowerCase();
  const results = [];
  const seenChatUris = new Set();
  const pushRows = (arr) => {
    if (!arr) return;
    for (const r of arr) {
      const key = r.chatUri || `${r.ownerSessionUri}:${r.chatOrder}`;
      if (!seenChatUris.has(key)) {
        seenChatUris.add(key);
        results.push(r);
      }
    }
  };
  pushRows(index.byOwnerUri.get(clean));
  if (uuid) pushRows(index.byUuid.get(uuid));
  pushRows(index.byChatUri.get(clean));
  if (results.length > 1) {
    results.sort((a, b) =>
      Number(Boolean(a.parentChat)) - Number(Boolean(b.parentChat)) ||
      (a.chatOrder ?? 0) - (b.chatOrder ?? 0)
    );
  }
  return results;
}

export function selectSessionChatRowForTranscript(
  rows,
  chatUri,
  defaultChatUri
) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const normalizedChat = typeof chatUri === 'string' ? chatUri.trim().toLowerCase() : '';
  const normalizedDefault =
    typeof defaultChatUri === 'string' ? defaultChatUri.trim().toLowerCase() : '';
  const exact = normalizedChat
    ? rows.find((row) =>
        typeof row?.chatUri === 'string' &&
        row.chatUri.trim().toLowerCase() === normalizedChat
      )
    : null;
  if (exact) return exact;

  const isDefault =
    !normalizedChat ||
    !normalizedDefault ||
    normalizedChat === normalizedDefault;
  if (!isDefault) return null;
  return rows.find((row) => row && !row.parentChat && row.sdkSessionId) ||
    rows.find((row) => row && row.sdkSessionId) ||
    rows.find((row) => row && !row.parentChat) ||
    rows[0] ||
    null;
}

/**
 * Batch read-only lookup of chat rows in `agent-host.db` for many session URIs in a
 * single SQLite read pass (cached by `(dbPath, dbMtime:size, walMtime:size)`).
 * Eliminates opening `agent-host.db` 60+ times sequentially during dashboard loads.
 */
export async function lookupBatchSessionChatsReadOnly(
  sessionUris,
  { dbPath = defaultAgentHostDbPath(), allowPythonFallback = true } = {},
) {
  const out = new Map();
  if (!Array.isArray(sessionUris) || sessionUris.length === 0) return out;
  for (const uri of sessionUris) {
    if (typeof uri === 'string' && uri) out.set(uri, []);
  }
  if (!dbPath) return out;
  const sig = computeSqliteDbSignature(dbPath);
  if (!sig) return out;

  if (sessionChatsBatchCache.dbPath !== dbPath || sessionChatsBatchCache.sig !== sig) {
    let loadedIndex = null;
    const sqlite = getSyncSqliteModule();
    if (sqlite?.DatabaseSync) {
      try {
        const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const stmt = db.prepare(
            'SELECT chat_uri, owner_session_uri, chat_order, parent_chat, provider_data, tombstoned FROM chats_v2 WHERE tombstoned = 0 ORDER BY chat_order ASC',
          );
          const rows = stmt.all();
          loadedIndex = buildSessionChatsIndex(rows, dbPath, sig);
        } finally {
          db.close();
        }
      } catch {
        loadedIndex = null;
      }
    }

    if (!loadedIndex && allowPythonFallback) {
      const python = locatePython();
      if (python) {
        const pyScript = [
          'import json, sqlite3, sys',
          'db_path = sys.argv[1]',
          'uri = "file:" + db_path.replace("\\\\", "/") + "?mode=ro"',
          'con = sqlite3.connect(uri, uri=True)',
          'cur = con.execute("SELECT chat_uri, owner_session_uri, chat_order, parent_chat, provider_data, tombstoned FROM chats_v2 WHERE tombstoned = 0 ORDER BY chat_order ASC")',
          'cols = [d[0] for d in cur.description]',
          'print(json.dumps([dict(zip(cols, r)) for r in cur.fetchall()], ensure_ascii=False))',
          'con.close()',
        ].join('\n');
        try {
          const { stdout } = await runSilent(python, ['-c', pyScript, dbPath], {
            timeoutMs: 10000,
            env: { PYTHONIOENCODING: 'utf-8' },
          });
          const rows = JSON.parse(stdout);
          if (Array.isArray(rows)) {
            loadedIndex = buildSessionChatsIndex(rows, dbPath, sig);
          }
        } catch {
          loadedIndex = null;
        }
      }
    }

    if (!loadedIndex) return out;
    sessionChatsBatchCache = loadedIndex;
  }

  for (const uri of sessionUris) {
    if (typeof uri === 'string' && uri) {
      out.set(uri, lookupFromSessionChatsIndex(sessionChatsBatchCache, uri));
    }
  }
  return out;
}

/**
 * Look up chat rows in `agent-host.db` (strictly read-only) for a session URI
 * (`ahp-session:/<uuid>`) or chat URI.
 */
export async function lookupSessionChatsReadOnly(sessionUri, { dbPath = defaultAgentHostDbPath() } = {}) {
  if (!sessionUri || typeof sessionUri !== 'string') return [];
  const batch = await lookupBatchSessionChatsReadOnly([sessionUri], { dbPath });
  return batch.get(sessionUri) || [];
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
  let thinking = null;
  let thinkingSource = 'host_unexposed';
  let cwd = null;
  const turns = [];
  let current = null;
  const toolMap = new Map();

  const extractEventThinking = (d) => {
    const raw =
      (typeof d?.thinkingLevel === 'string' && d.thinkingLevel.trim()) ||
      (typeof d?.reasoningEffort === 'string' && d.reasoningEffort.trim()) ||
      (typeof d?.tier === 'string' && d.tier.trim()) ||
      (typeof d?.autoTier === 'string' && d.autoTier.trim()) ||
      null;
    return raw ? raw.trim().toLowerCase() : null;
  };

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
    if (ev.agentId) continue;
    const type = ev.type;
    const data = ev.data || {};

    if (type === 'session.start') {
      if (data.selectedModel) model = data.selectedModel;
      const startTier = extractEventThinking(data);
      if (startTier) {
        thinking = startTier;
        thinkingSource = 'explicit';
      }
      if (data.context?.cwd) cwd = data.context.cwd;
    } else if (type === 'session.model_change' && data.newModel) {
      model = data.newModel;
      const changeTier = extractEventThinking(data);
      if (changeTier) {
        thinking = changeTier;
        thinkingSource = 'explicit';
      } else {
        thinking = null;
        thinkingSource = 'host_unexposed';
      }
    } else if (type === 'user.message') {
      if (current) turns.push(current);
      const turnTier = extractEventThinking(data);
      if (turnTier) {
        thinking = turnTier;
        thinkingSource = 'explicit';
      }
      current = {
        id: ev.id || `turn-${turns.length + 1}`,
        startedAt: ev.timestamp || null,
        userText: data.content || data.transformedContent || '',
        model: data.model || model,
        thinking: turnTier ?? thinking,
        thinkingSource: turnTier ? 'explicit' : thinkingSource,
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
          thinking,
          thinkingSource,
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
          const target = extractToolFileTarget(req.arguments);
          const filePaths = extractToolFilePaths(req.arguments);
          const tc = {
            id: req.toolCallId || '',
            name: toolName,
            arg: summarizeToolArgs(req.arguments),
            ...(target.filePath ? { filePath: target.filePath } : {}),
            ...(filePaths.length > 0 ? { filePaths } : {}),
            ...(target.lineStart ? { lineStart: target.lineStart } : {}),
            ...(target.lineEnd ? { lineEnd: target.lineEnd } : {}),
            ...(extractToolDetail(req.arguments) ? { detail: extractToolDetail(req.arguments) } : {}),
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
        const target = extractToolFileTarget(data.arguments);
        const filePaths = extractToolFilePaths(data.arguments);
        if (!existing.filePath && target.filePath) existing.filePath = target.filePath;
        if (!existing.lineStart && target.lineStart) existing.lineStart = target.lineStart;
        if (!existing.lineEnd && target.lineEnd) existing.lineEnd = target.lineEnd;
        if (!existing.detail) {
          const det = extractToolDetail(data.arguments);
          if (det) existing.detail = det;
        }
        existing.status = 'running';
        if (filePaths.length > 0) {
          existing.filePaths = [...new Set([...(existing.filePaths || []), ...filePaths])].slice(0, 32);
        }
        if (isLaunch) existing._isAgyLaunch = true;
      } else {
        const target = extractToolFileTarget(data.arguments);
        const filePaths = extractToolFilePaths(data.arguments);
        const det = extractToolDetail(data.arguments);
        const tc = {
          id,
          name: toolName,
          arg: summarizeToolArgs(data.arguments),
          ...(target.filePath ? { filePath: target.filePath } : {}),
          ...(filePaths.length > 0 ? { filePaths } : {}),
          ...(target.lineStart ? { lineStart: target.lineStart } : {}),
          ...(target.lineEnd ? { lineEnd: target.lineEnd } : {}),
          ...(det ? { detail: det } : {}),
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
    thinking,
    thinkingSource,
    cwd,
    totalTurns: finalized.length,
    turns: sliced,
  };
}

const NEEDLE_USER_MSG = Buffer.from('"user.message"');
const NEEDLE_USAGE_REC = Buffer.from('"session.usage_record"');
const NEEDLE_TURN_START = Buffer.from('"assistant.turn_start"');
const NEEDLE_SESS_START = Buffer.from('"session.start"');
const NEEDLE_MODEL_CHG = Buffer.from('"session.model_change"');
const NEEDLE_SESS_RESUME = Buffer.from('"session.resume"');
const NEEDLE_FUSION_DONE = Buffer.from('"session.fusion_completed"');
const NEEDLE_USAGE_CKPT = Buffer.from('"session.usage_checkpoint"');
const NEEDLE_SHUTDOWN = Buffer.from('"session.shutdown"');
const NEEDLE_ASST_MSG = Buffer.from('"assistant.message"');
const NEEDLE_TYPE_TOOL_EXEC = Buffer.from('"type":"tool.execution_');
const NEEDLE_TYPE_INSTR_UPD = Buffer.from('"type":"instruction.update"');
const NEEDLE_TYPE_SKILL_INV = Buffer.from('"type":"skill.invoked');
const NEEDLE_TYPE_DELTA = Buffer.from('_delta"');

function finiteNonNegNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function nonEmptyModelStr(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function parseIsoMsOrNull(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function createEmptyTelemetryTurn(id, startedAtMs, model) {
  return {
    id: id || null,
    startedAtMs: startedAtMs ?? null,
    model: model || null,
    credits: 0,
    hasCredits: false,
    sessionCredits: null,
    inputTokens: 0,
    hasInputTokens: false,
    outputTokens: 0,
    hasOutputTokens: false,
    cacheReadTokens: 0,
    hasCacheReadTokens: false,
  };
}

function cloneMutableTelemetryTurn(t) {
  return t ? { ...t } : null;
}

function finalizeCompactTelemetryTurn(t, fallbackModel) {
  return {
    startedAtMs: t.startedAtMs ?? null,
    model: t.model || fallbackModel || null,
    credits: t.hasCredits ? Math.round(t.credits * 1000) / 1000 : null,
    sessionCredits:
      t.sessionCredits !== null ? Math.round(t.sessionCredits * 1000) / 1000 : null,
    inputTokens: t.hasInputTokens ? Math.round(t.inputTokens) : null,
    outputTokens: t.hasOutputTokens ? Math.round(t.outputTokens) : null,
    cacheReadTokens: t.hasCacheReadTokens ? Math.round(t.cacheReadTokens) : null,
  };
}

function applyRawUsageBlobToTelemetryTurn(turn, rawUsage, state) {
  if (!turn || !rawUsage || typeof rawUsage !== 'object') return;
  const meta = rawUsage._meta && typeof rawUsage._meta === 'object' ? rawUsage._meta : null;
  const copilotUsage =
    (meta?.copilotUsage && typeof meta.copilotUsage === 'object' ? meta.copilotUsage : null) ||
    (rawUsage.copilotUsage && typeof rawUsage.copilotUsage === 'object'
      ? rawUsage.copilotUsage
      : null);

  const uModel =
    nonEmptyModelStr(rawUsage.model) ||
    nonEmptyModelStr(rawUsage.responseModel) ||
    nonEmptyModelStr(meta?.['vscode.modelCall']?.model);
  if (uModel) {
    turn.model = uModel;
  }

  let inTok = finiteNonNegNumber(rawUsage.inputTokens);
  let outTok = finiteNonNegNumber(rawUsage.outputTokens);
  let cacheTok =
    finiteNonNegNumber(rawUsage.cacheReadTokens) ?? finiteNonNegNumber(rawUsage.cachedTokens);

  const rawTotals = Array.isArray(meta?.turnTokenTotals)
    ? meta.turnTokenTotals
    : Array.isArray(rawUsage.turnTokenTotals)
      ? rawUsage.turnTokenTotals
      : null;
  if (rawTotals && rawTotals.length > 0) {
    let sumIn = 0;
    let hasIn = false;
    let sumOut = 0;
    let hasOut = false;
    let sumCache = 0;
    let hasCache = false;
    for (const row of rawTotals) {
      if (!row || typeof row !== 'object') continue;
      const rIn = finiteNonNegNumber(row.inputTokens);
      const rOut = finiteNonNegNumber(row.outputTokens);
      const rCache =
        finiteNonNegNumber(row.cachedTokens) ?? finiteNonNegNumber(row.cacheReadTokens);
      if (rIn !== null) {
        sumIn += rIn;
        hasIn = true;
      }
      if (rOut !== null) {
        sumOut += rOut;
        hasOut = true;
      }
      if (rCache !== null) {
        sumCache += rCache;
        hasCache = true;
      }
    }
    if (hasIn) inTok = sumIn;
    if (hasOut) outTok = sumOut;
    if (hasCache) cacheTok = sumCache;
  }

  if (inTok !== null) {
    turn.inputTokens += inTok;
    turn.hasInputTokens = true;
  }
  if (outTok !== null) {
    turn.outputTokens += outTok;
    turn.hasOutputTokens = true;
  }
  if (cacheTok !== null) {
    turn.cacheReadTokens += cacheTok;
    turn.hasCacheReadTokens = true;
  }

  const directCredits = finiteNonNegNumber(rawUsage.credits);
  const nano = finiteNonNegNumber(copilotUsage?.totalNanoAiu);
  if (directCredits !== null) {
    turn.credits += directCredits;
    turn.hasCredits = true;
  } else if (nano !== null) {
    turn.credits += nano / 1e9;
    turn.hasCredits = true;
  }

  const directSessCredits = finiteNonNegNumber(rawUsage.sessionCredits);
  const sessNano = finiteNonNegNumber(copilotUsage?.sessionTotalNanoAiu);
  const sessVal =
    directSessCredits !== null ? directSessCredits : sessNano !== null ? sessNano / 1e9 : null;
  if (sessVal !== null) {
    turn.sessionCredits = Math.max(turn.sessionCredits ?? 0, sessVal);
    state.latestSessionCredits = Math.max(state.latestSessionCredits ?? 0, sessVal);
  }
}

function mightBufferLineAffectTelemetry(lineBuf, needAsstMessage) {
  if (lineBuf.length < 10) return false;
  // Fast skip for bulky tool execution / instruction / skill / streaming delta lines
  if (lineBuf.length > 8192) {
    if (
      lineBuf.includes(NEEDLE_TYPE_TOOL_EXEC) ||
      lineBuf.includes(NEEDLE_TYPE_INSTR_UPD) ||
      lineBuf.includes(NEEDLE_TYPE_SKILL_INV) ||
      lineBuf.includes(NEEDLE_TYPE_DELTA)
    ) {
      return false;
    }
  }
  if (
    lineBuf.includes(NEEDLE_USAGE_REC) ||
    lineBuf.includes(NEEDLE_USER_MSG) ||
    lineBuf.includes(NEEDLE_TURN_START) ||
    lineBuf.includes(NEEDLE_SESS_START) ||
    lineBuf.includes(NEEDLE_MODEL_CHG) ||
    lineBuf.includes(NEEDLE_SESS_RESUME) ||
    lineBuf.includes(NEEDLE_FUSION_DONE) ||
    lineBuf.includes(NEEDLE_USAGE_CKPT) ||
    lineBuf.includes(NEEDLE_SHUTDOWN)
  ) {
    return true;
  }
  if (needAsstMessage && lineBuf.includes(NEEDLE_ASST_MSG)) {
    return true;
  }
  return false;
}

function applyParsedTelemetryEvent(ev, state) {
  if (!ev || typeof ev !== 'object') return;
  const type = ev.type;
  if (typeof type !== 'string') return;
  const data = ev.data && typeof ev.data === 'object' ? ev.data : {};

  if (type === 'session.start' || type === 'session.resume') {
    const sel = nonEmptyModelStr(data.selectedModel);
    if (sel) state.currentModel = sel;
    return;
  }
  if (type === 'session.model_change') {
    const nextModel = nonEmptyModelStr(data.newModel);
    if (nextModel) state.currentModel = nextModel;
    return;
  }
  if (type === 'user.message') {
    if (state.activeTurn) {
      state.completedTurns.push(
        finalizeCompactTelemetryTurn(state.activeTurn, state.currentModel),
      );
    }
    const turnModel = nonEmptyModelStr(data.model) || state.currentModel || null;
    state.activeTurn = createEmptyTelemetryTurn(
      nonEmptyModelStr(data.turnId) || nonEmptyModelStr(ev.id),
      parseIsoMsOrNull(ev.timestamp),
      turnModel,
    );
    if (data.usage) {
      applyRawUsageBlobToTelemetryTurn(state.activeTurn, data.usage, state);
    }
    return;
  }
  if (type === 'assistant.turn_start') {
    const tsMs = parseIsoMsOrNull(ev.timestamp);
    if (!state.activeTurn) {
      state.activeTurn = createEmptyTelemetryTurn(
        nonEmptyModelStr(data.turnId) || nonEmptyModelStr(ev.id),
        tsMs,
        state.currentModel,
      );
    } else if (state.activeTurn.startedAtMs === null && tsMs !== null) {
      state.activeTurn.startedAtMs = tsMs;
    }
    return;
  }
  if (type === 'assistant.message') {
    const mModel = nonEmptyModelStr(data.model);
    if (!state.activeTurn) {
      state.activeTurn = createEmptyTelemetryTurn(
        nonEmptyModelStr(data.turnId) || nonEmptyModelStr(ev.id),
        parseIsoMsOrNull(ev.timestamp),
        mModel || state.currentModel,
      );
    } else if (mModel) {
      state.activeTurn.model = mModel;
    }
    if (data.usage) {
      applyRawUsageBlobToTelemetryTurn(state.activeTurn, data.usage, state);
    }
    return;
  }
  if (type === 'session.usage_record') {
    if (!state.activeTurn) {
      state.activeTurn = createEmptyTelemetryTurn(
        null,
        parseIsoMsOrNull(ev.timestamp),
        state.currentModel,
      );
    }
    if (data.usage && typeof data.usage === 'object') {
      applyRawUsageBlobToTelemetryTurn(state.activeTurn, data.usage, state);
    }
    return;
  }
  if (type === 'session.fusion_completed') {
    if (!state.activeTurn) {
      state.activeTurn = createEmptyTelemetryTurn(
        nonEmptyModelStr(data.turnId),
        parseIsoMsOrNull(ev.timestamp),
        nonEmptyModelStr(data.finalSourceModel) ||
          nonEmptyModelStr(data.syntheticModel) ||
          state.currentModel,
      );
    }
    const fModel =
      nonEmptyModelStr(data.finalSourceModel) || nonEmptyModelStr(data.syntheticModel);
    if (fModel && !state.activeTurn.model) {
      state.activeTurn.model = fModel;
    }
    // Only apply fusion rollup totals if per-phase `session.usage_record` was not already recorded
    if (
      !state.activeTurn.hasInputTokens &&
      !state.activeTurn.hasOutputTokens &&
      !state.activeTurn.hasCredits
    ) {
      const inTok = finiteNonNegNumber(data.inputTokens);
      const outTok = finiteNonNegNumber(data.outputTokens);
      const cacheTok = finiteNonNegNumber(data.cachedTokens);
      const nano = finiteNonNegNumber(data.totalNanoAiu);
      if (inTok !== null) {
        state.activeTurn.inputTokens += inTok;
        state.activeTurn.hasInputTokens = true;
      }
      if (outTok !== null) {
        state.activeTurn.outputTokens += outTok;
        state.activeTurn.hasOutputTokens = true;
      }
      if (cacheTok !== null) {
        state.activeTurn.cacheReadTokens += cacheTok;
        state.activeTurn.hasCacheReadTokens = true;
      }
      if (nano !== null) {
        state.activeTurn.credits += nano / 1e9;
        state.activeTurn.hasCredits = true;
      }
    }
    return;
  }
  if (type === 'session.usage_checkpoint' || type === 'session.shutdown') {
    const sessNano = finiteNonNegNumber(data.totalNanoAiu);
    if (sessNano !== null) {
      const credits = sessNano / 1e9;
      state.latestSessionCredits = Math.max(state.latestSessionCredits ?? 0, credits);
      if (state.activeTurn) {
        state.activeTurn.sessionCredits = Math.max(state.activeTurn.sessionCredits ?? 0, credits);
      }
    }
  }
}

function processBufferLineForTelemetry(rawLineBuf, state) {
  let end = rawLineBuf.length;
  if (end > 0 && rawLineBuf[end - 1] === 0x0d) end -= 1;
  if (end <= 0) return;
  const lineSlice = end === rawLineBuf.length ? rawLineBuf : rawLineBuf.subarray(0, end);
  const needAsst = !state.activeTurn || !state.activeTurn.model;
  if (!mightBufferLineAffectTelemetry(lineSlice, needAsst)) return;

  // If `assistant.message` matched solely for model/turn init and line is very large (>64 KiB),
  // extract `timestamp`/`model` lightweightly if `JSON.parse` isn't needed for `usage_record`.
  try {
    const ev = JSON.parse(lineSlice.toString('utf8'));
    applyParsedTelemetryEvent(ev, state);
  } catch {
    // Ignore malformed JSON line
  }
}

function buildSnapshotFromCursorState(state, fallbackModel) {
  const effectiveDefaultModel = state.currentModel || fallbackModel || null;
  const turns = state.completedTurns.map((t) =>
    t.model || !effectiveDefaultModel ? t : { ...t, model: effectiveDefaultModel },
  );
  if (state.activeTurn) {
    turns.push(finalizeCompactTelemetryTurn(state.activeTurn, effectiveDefaultModel));
  }
  if (state.latestSessionCredits !== null && turns.length > 0) {
    const lastIdx = turns.length - 1;
    const prev = turns[lastIdx].sessionCredits;
    const nextSess = Math.max(prev ?? 0, Math.round(state.latestSessionCredits * 1000) / 1000);
    if (prev !== nextSess) {
      turns[lastIdx] = { ...turns[lastIdx], sessionCredits: nextSess };
    }
  }
  return {
    sdkSessionId: state.sdkSessionId,
    model: state.currentModel || fallbackModel || null,
    turns,
    processedBytes: state.processedBytes,
  };
}

function storeBoundedTelemetryCursor(evPath, cursorState) {
  if (transcriptTelemetryCursorCache.has(evPath)) {
    transcriptTelemetryCursorCache.delete(evPath);
  }
  transcriptTelemetryCursorCache.set(evPath, cursorState);
  while (transcriptTelemetryCursorCache.size > MAX_TRANSCRIPT_TELEMETRY_CURSORS) {
    const oldestKey = transcriptTelemetryCursorCache.keys().next().value;
    if (oldestKey === undefined) break;
    transcriptTelemetryCursorCache.delete(oldestKey);
  }
}

function normalizeTranscriptCacheKey(evPath) {
  const resolved = path.resolve(evPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function cloneTelemetryCursorState(src) {
  return {
    sdkSessionId: src.sdkSessionId,
    processedBytes: src.processedBytes,
    uncommittedBytes: src.uncommittedBytes || 0,
    headerHex: src.headerHex || '',
    lastMtimeMs: src.lastMtimeMs || 0,
    lastMtimeNs: src.lastMtimeNs ?? null,
    lastIno: src.lastIno ?? null,
    lastDev: src.lastDev ?? null,
    currentModel: src.currentModel ?? null,
    latestSessionCredits: src.latestSessionCredits ?? null,
    completedTurns: Array.isArray(src.completedTurns) ? src.completedTurns.slice() : [],
    activeTurn: cloneMutableTelemetryTurn(src.activeTurn),
  };
}

function hasDifferentFileIdentity(a, b) {
  if (!a || !b) return true;
  if (
    typeof a.dev === 'bigint' &&
    typeof b.dev === 'bigint' &&
    (a.dev !== 0n || b.dev !== 0n) &&
    a.dev !== b.dev
  ) {
    return true;
  }
  if (
    typeof a.ino === 'bigint' &&
    typeof b.ino === 'bigint' &&
    (a.ino !== 0n || b.ino !== 0n) &&
    a.ino !== b.ino
  ) {
    return true;
  }
  return false;
}

function createAbortError(signal) {
  if (signal && signal.reason !== undefined) {
    return signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error(String(signal.reason)), { name: 'AbortError' });
  }
  return Object.assign(new Error('Transcript telemetry scan aborted'), { name: 'AbortError' });
}

function throwIfScanAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

async function waitForPriorScanOrAbort(priorPromise, signal) {
  if (!signal) {
    await priorPromise.catch(() => {});
    return;
  }
  throwIfScanAborted(signal);
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    priorPromise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
}

async function withTranscriptScanLock(lockKey, signal, fn) {
  throwIfScanAborted(signal);
  const prev = inFlightTranscriptScans.get(lockKey) ?? Promise.resolve();
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const tail = prev.then(
    () => gate,
    () => gate,
  );
  inFlightTranscriptScans.set(lockKey, tail);
  void tail.finally(() => {
    if (inFlightTranscriptScans.get(lockKey) === tail) {
      inFlightTranscriptScans.delete(lockKey);
    }
  });

  try {
    await waitForPriorScanOrAbort(prev, signal);
    throwIfScanAborted(signal);
    return await fn();
  } finally {
    releaseGate();
  }
}

/**
 * Non-blocking, chunked, incremental byte-offset scanner for `events.jsonl` telemetry.
 *
 * - Reads 256 KiB binary `Buffer` chunks asynchronously via `fs.promises.open`, yielding
 *   to the Node event loop every ~8 ms so concurrent plugin RPCs remain fast.
 * - Filters out multi-MB `tool.execution_*`, `instruction.update`, `skill.invoked`, and
 *   streaming delta lines in C++ (`Buffer.includes`) without allocating UTF-8 strings or
 *   calling `JSON.parse` on chat/tool prose.
 * - Persists an immutable copy-on-write byte-offset cursor (`processedBytes` + `headerHex`)
 *   per file so ongoing sessions and manual refreshes read ONLY newly appended tail bytes.
 * - Strictly serializes all concurrent scans of the same transcript file via a FIFO mutex
 *   queue while allowing different transcripts to scan concurrently.
 */
export async function scanSdkTranscriptTelemetryIncremental(
  sdkSessionId,
  {
    stateDir = defaultCopilotSessionStateDir(),
    fallbackModel = null,
    yieldIntervalMs = 8,
    signal = undefined,
    onChunkRead = undefined,
  } = {},
) {
  if (!sdkSessionId || typeof sdkSessionId !== 'string') return null;
  if (!stateDir || typeof stateDir !== 'string') return null;
  const evPath = path.resolve(stateDir, sdkSessionId, 'events.jsonl');
  const cacheKey = normalizeTranscriptCacheKey(evPath);

  return withTranscriptScanLock(cacheKey, signal, async () => {
    const scanEpoch = telemetryCacheEpoch;
    let pathSt;
    try {
      pathSt = await fs.promises.stat(evPath, { bigint: true });
    } catch {
      if (telemetryCacheEpoch === scanEpoch) {
        transcriptTelemetryCursorCache.delete(cacheKey);
      }
      return null;
    }
    if (!pathSt.isFile()) {
      if (telemetryCacheEpoch === scanEpoch) {
        transcriptTelemetryCursorCache.delete(cacheKey);
      }
      return null;
    }

    throwIfScanAborted(signal);
    const existing =
      telemetryCacheEpoch === scanEpoch ? transcriptTelemetryCursorCache.get(cacheKey) : undefined;
    if (
      existing &&
      Number(pathSt.size) === existing.processedBytes &&
      (existing.uncommittedBytes || 0) === 0 &&
      existing.lastMtimeNs !== null &&
      existing.lastMtimeNs !== undefined &&
      pathSt.mtimeNs === existing.lastMtimeNs &&
      existing.lastIno !== null &&
      existing.lastIno !== undefined &&
      existing.lastIno !== 0n &&
      !hasDifferentFileIdentity(pathSt, { dev: existing.lastDev, ino: existing.lastIno })
    ) {
      storeBoundedTelemetryCursor(cacheKey, existing);
      return buildSnapshotFromCursorState(existing, fallbackModel);
    }

    const MAX_TRANSCRIPT_RESCAN_ATTEMPTS = 4;
    const readBuf = Buffer.allocUnsafe(TRANSCRIPT_SCAN_CHUNK_BYTES);

    for (let attempt = 0; attempt < MAX_TRANSCRIPT_RESCAN_ATTEMPTS; attempt += 1) {
      throwIfScanAborted(signal);
      let fh;
      try {
        fh = await fs.promises.open(evPath, 'r');
      } catch {
        if (telemetryCacheEpoch === scanEpoch) {
          transcriptTelemetryCursorCache.delete(cacheKey);
        }
        return null;
      }

      try {
        const openSt = await fh.stat({ bigint: true }).catch(() => null);
        if (!openSt || !openSt.isFile()) {
          if (telemetryCacheEpoch === scanEpoch) {
            transcriptTelemetryCursorCache.delete(cacheKey);
          }
          return null;
        }

        const targetSize = Number(openSt.size);
        let state = null;
        const candidateExisting = attempt === 0 ? existing : undefined;
        const minExpectedSize = candidateExisting
          ? candidateExisting.processedBytes + (candidateExisting.uncommittedBytes || 0)
          : 0;
        const expectedHeaderBytes =
          candidateExisting && candidateExisting.headerHex
            ? Math.floor(candidateExisting.headerHex.length / 2)
            : 0;
        const sameIdentityAsExisting =
          candidateExisting &&
          (candidateExisting.lastIno === null ||
            candidateExisting.lastIno === undefined ||
            !hasDifferentFileIdentity(openSt, {
              dev: candidateExisting.lastDev,
              ino: candidateExisting.lastIno,
            }));

        if (
          candidateExisting &&
          sameIdentityAsExisting &&
          candidateExisting.processedBytes > 0 &&
          expectedHeaderBytes > 0 &&
          targetSize >= minExpectedSize
        ) {
          const headBuf = Buffer.allocUnsafe(expectedHeaderBytes);
          const { bytesRead } = await fh.read(headBuf, 0, expectedHeaderBytes, 0);
          const headHex = headBuf.subarray(0, bytesRead).toString('hex');
          if (bytesRead === expectedHeaderBytes && headHex === candidateExisting.headerHex) {
            state = cloneTelemetryCursorState(candidateExisting);
            if (targetSize === state.processedBytes && state.uncommittedBytes === 0) {
              const verifyPathSt = await fs.promises
                .stat(evPath, { bigint: true })
                .catch(() => null);
              if (!verifyPathSt || !verifyPathSt.isFile()) {
                if (telemetryCacheEpoch === scanEpoch) {
                  transcriptTelemetryCursorCache.delete(cacheKey);
                }
                return null;
              }
              if (
                !hasDifferentFileIdentity(openSt, verifyPathSt) &&
                Number(verifyPathSt.size) === targetSize &&
                verifyPathSt.mtimeNs === openSt.mtimeNs
              ) {
                state.lastMtimeNs = openSt.mtimeNs;
                state.lastMtimeMs = Number(openSt.mtimeMs);
                state.lastIno = openSt.ino;
                state.lastDev = openSt.dev;
                if (telemetryCacheEpoch === scanEpoch) {
                  storeBoundedTelemetryCursor(cacheKey, state);
                }
                return buildSnapshotFromCursorState(state, fallbackModel);
              }
              if (telemetryCacheEpoch === scanEpoch) {
                transcriptTelemetryCursorCache.delete(cacheKey);
              }
              if (attempt + 1 < MAX_TRANSCRIPT_RESCAN_ATTEMPTS) {
                continue;
              }
            }
          }
        }

        if (!state) {
          state = {
            sdkSessionId,
            processedBytes: 0,
            uncommittedBytes: 0,
            headerHex: '',
            lastMtimeMs: 0,
            lastMtimeNs: null,
            lastIno: null,
            lastDev: null,
            currentModel: null,
            latestSessionCredits: null,
            completedTurns: [],
            activeTurn: null,
          };
        }

        let offset = state.processedBytes;
        let carryChunks = [];
        let carryBytes = 0;

        if (state.processedBytes === 0 && targetSize > 0) {
          const headLen = Math.min(256, targetSize);
          const headBuf = Buffer.allocUnsafe(headLen);
          const { bytesRead } = await fh.read(headBuf, 0, headLen, 0);
          state.headerHex = headBuf.subarray(0, bytesRead).toString('hex');
        }
        const expectedHeadHexAtZero = state.headerHex;

        let truncatedMidScan = false;
        while (offset < targetSize) {
          throwIfScanAborted(signal);
          const toRead = Math.min(TRANSCRIPT_SCAN_CHUNK_BYTES, targetSize - offset);
          const { bytesRead } = await fh.read(readBuf, 0, toRead, offset);
          if (bytesRead <= 0) {
            truncatedMidScan = true;
            break;
          }
          offset += bytesRead;
          const chunk = readBuf.subarray(0, bytesRead);

          let lineStart = 0;
          let nlIdx = chunk.indexOf(0x0a, lineStart);
          while (nlIdx !== -1) {
            const seg = chunk.subarray(lineStart, nlIdx);
            let fullLine;
            if (carryBytes > 0) {
              carryChunks.push(seg);
              fullLine = Buffer.concat(carryChunks, carryBytes + seg.length);
              carryChunks = [];
              carryBytes = 0;
            } else {
              fullLine = seg;
            }
            processBufferLineForTelemetry(fullLine, state);
            state.processedBytes += fullLine.length + 1;
            lineStart = nlIdx + 1;
            nlIdx = chunk.indexOf(0x0a, lineStart);
          }

          if (lineStart < chunk.length) {
            const tail = Buffer.from(chunk.subarray(lineStart));
            carryChunks.push(tail);
            carryBytes += tail.length;
          }

          if (attempt === 0 && typeof onChunkRead === 'function') {
            await onChunkRead({ offset, targetSize, bytesRead });
          }
          await maybeYieldTelemetryLoop(yieldIntervalMs);
        }

        throwIfScanAborted(signal);

        // Verify the open file handle still matches `evPath` (`ino`/`dev`), did not truncate,
        // and was not overwritten in-place while reading chunks.
        const postPathSt = await fs.promises.stat(evPath, { bigint: true }).catch(() => null);
        if (!postPathSt || !postPathSt.isFile()) {
          if (telemetryCacheEpoch === scanEpoch) {
            transcriptTelemetryCursorCache.delete(cacheKey);
          }
          return null;
        }
        const postFhSt = await fh.stat({ bigint: true }).catch(() => null);
        const postPathSize = Number(postPathSt.size);
        const postFhSize = postFhSt ? Number(postFhSt.size) : -1;

        let rotatedOrMutatedMidScan =
          truncatedMidScan ||
          !postFhSt ||
          hasDifferentFileIdentity(openSt, postPathSt) ||
          postPathSize < offset ||
          postFhSize < offset ||
          state.processedBytes > postPathSize ||
          (postPathSize === targetSize && postPathSt.mtimeNs !== openSt.mtimeNs);

        if (!rotatedOrMutatedMidScan && expectedHeadHexAtZero.length > 0) {
          const verifyHeadLen = Math.floor(expectedHeadHexAtZero.length / 2);
          if (verifyHeadLen > 0 && postPathSize >= verifyHeadLen) {
            const verifyBuf = Buffer.allocUnsafe(verifyHeadLen);
            const { bytesRead: vRead } = await fh.read(verifyBuf, 0, verifyHeadLen, 0);
            if (
              vRead !== verifyHeadLen ||
              verifyBuf.subarray(0, vRead).toString('hex') !== expectedHeadHexAtZero
            ) {
              rotatedOrMutatedMidScan = true;
            }
          }
        }

        if (rotatedOrMutatedMidScan) {
          if (telemetryCacheEpoch === scanEpoch) {
            transcriptTelemetryCursorCache.delete(cacheKey);
          }
          if (attempt + 1 < MAX_TRANSCRIPT_RESCAN_ATTEMPTS) {
            // `finally` closes stale `fh` before the next attempt re-opens `evPath` cleanly from byte 0
            continue;
          }
          if (hasDifferentFileIdentity(openSt, postPathSt) || postPathSize < state.processedBytes) {
            return null;
          }
        } else {
          state.uncommittedBytes = carryBytes;
          const settledAtEof =
            postPathSize === offset &&
            carryBytes === 0 &&
            postPathSt.mtimeNs === openSt.mtimeNs;
          state.lastMtimeNs = settledAtEof ? openSt.mtimeNs : null;
          state.lastMtimeMs = settledAtEof ? Number(openSt.mtimeMs) : 0;
          state.lastIno = openSt.ino;
          state.lastDev = openSt.dev;
          if (
            state.processedBytes > 0 &&
            (!state.headerHex || (state.processedBytes >= 256 && state.headerHex.length < 512))
          ) {
            const headLen = Math.min(256, state.processedBytes);
            const headBuf = Buffer.allocUnsafe(headLen);
            const { bytesRead } = await fh.read(headBuf, 0, headLen, 0);
            state.headerHex = headBuf.subarray(0, bytesRead).toString('hex');
          }
          if (telemetryCacheEpoch === scanEpoch && state.processedBytes <= postPathSize) {
            storeBoundedTelemetryCursor(cacheKey, state);
          }
        }

        // If the file ends with a valid JSON line that lacks a trailing `\n` (common in synthetic
        // fixtures), include it in the returned snapshot without advancing `processedBytes` past
        // the uncommitted line so any future append remains 100% lossless.
        if (carryBytes > 0) {
          const tempState = {
            sdkSessionId: state.sdkSessionId,
            processedBytes: state.processedBytes,
            currentModel: state.currentModel,
            latestSessionCredits: state.latestSessionCredits,
            completedTurns: [...state.completedTurns],
            activeTurn: cloneMutableTelemetryTurn(state.activeTurn),
          };
          const trailingLine =
            carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks, carryBytes);
          processBufferLineForTelemetry(trailingLine, tempState);
          return buildSnapshotFromCursorState(tempState, fallbackModel);
        }

        return buildSnapshotFromCursorState(state, fallbackModel);
      } finally {
        await fh.close();
      }
    }

    return null;
  });
}

export function extractToolFileTarget(args, fallbackMessage = '') {
  let obj = args;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (trimmed.startsWith('{')) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        obj = null;
      }
    } else {
      obj = null;
    }
  }

  let filePath = null;
  let lineStart = null;
  let lineEnd = null;

  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const pathKeys = ['filePath', 'file_path', 'path', 'Path', 'targetPath', 'target_file', 'uri', 'file'];
    for (const key of pathKeys) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        const val = obj[key].trim();
        if (!val.includes('\n') && !val.includes('\0') && val.length <= 1024) {
          filePath = val;
          break;
        }
      }
    }
    const asPosInt = (v) => {
      const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
      return Number.isSafeInteger(n) && n > 0 && n <= 10_000_000 ? n : null;
    };
    if (Array.isArray(obj.view_range) && obj.view_range.length >= 1) {
      lineStart = asPosInt(obj.view_range[0]);
      const endCand = obj.view_range.length >= 2 ? asPosInt(obj.view_range[1]) : null;
      if (lineStart !== null && endCand !== null && endCand >= lineStart) lineEnd = endCand;
    } else {
      lineStart =
        asPosInt(obj.startLine) ??
        asPosInt(obj.StartLine) ??
        asPosInt(obj.start_line) ??
        asPosInt(obj.startLineNumber) ??
        asPosInt(obj.lineStart) ??
        asPosInt(obj.line);
      const endCand =
        asPosInt(obj.endLine) ??
        asPosInt(obj.EndLine) ??
        asPosInt(obj.end_line) ??
        asPosInt(obj.endLineNumber) ??
        asPosInt(obj.lineEnd);
      if (lineStart !== null && endCand !== null && endCand >= lineStart) {
        lineEnd = endCand;
      }
    }
  }

  if (!filePath && typeof fallbackMessage === 'string' && fallbackMessage.trim()) {
    const m = fallbackMessage.match(/\[[^\]]+\]\((file:\/\/\/[^)\r\n]+)\)/i);
    if (m && m[1]) {
      let rawUri = m[1].trim();
      const titleMatch = rawUri.match(/^(.+?)\s+(?:"[^"]*"|'[^']*')$/);
      if (titleMatch && titleMatch[1]) {
        rawUri = titleMatch[1].trim();
      }
      filePath = rawUri;
    }
  }

  return { filePath, lineStart, lineEnd };
}

export function extractToolFilePaths(args, fallbackMessage = '', { maxPaths = 32 } = {}) {
  const paths = [];
  const seen = new Set();
  const addPath = (raw) => {
    if (paths.length >= maxPaths || typeof raw !== 'string') return;
    const clean = raw.trim();
    if (!clean || clean.length > 2048 || clean.includes('\n') || clean.includes('\0')) return;
    const parsed = extractToolFileTarget({ path: clean });
    const value = parsed.filePath?.trim() || '';
    if (!value) return;
    const key = value.replaceAll('\\', '/').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    paths.push(value);
  };
  const primary = extractToolFileTarget(args, fallbackMessage);
  if (primary.filePath) addPath(primary.filePath);

  let root = args;
  if (typeof root === 'string') {
    const trimmed = root.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return paths;
    try {
      root = JSON.parse(trimmed);
    } catch {
      return paths;
    }
  }
  const pathKeys = new Set([
    'filePath', 'file_path', 'path', 'Path', 'targetPath', 'target_file',
    'uri', 'resourceUri', 'file', 'link',
  ]);
  const visited = new Set();
  const visit = (value, depth) => {
    if (!value || depth > 8 || paths.length >= maxPaths) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item, depth + 1);
        if (paths.length >= maxPaths) break;
      }
      return;
    }
    if (typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    for (const [key, child] of Object.entries(value)) {
      if (pathKeys.has(key) && typeof child === 'string') addPath(child);
      else visit(child, depth + 1);
      if (paths.length >= maxPaths) break;
    }
  };
  visit(root, 0);
  return paths;
}

export function extractToolDetail(args, fallbackMessage = '') {
  const cap = (raw) => {
    const clean = String(raw ?? '').replace(/\r\n/g, '\n').trim();
    if (!clean) return null;
    return clean.length > 600 ? clean.slice(0, 599) + '…' : clean;
  };
  let obj = args;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed) return cap(fallbackMessage);
    if (trimmed.startsWith('{')) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        // Never dump raw malformed/truncated JSON payloads (which may contain file contents/secrets)
        return cap(fallbackMessage);
      }
    } else {
      return cap(trimmed);
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const cmdKeys = ['command', 'CommandLine', 'cmd'];
    for (const k of cmdKeys) {
      if (typeof obj[k] === 'string' && obj[k].trim()) {
        return cap(obj[k]);
      }
    }
    const pathKeys = ['filePath', 'file_path', 'path', 'Path'];
    let pathVal = null;
    for (const k of pathKeys) {
      if (typeof obj[k] === 'string' && obj[k].trim()) {
        pathVal = obj[k].trim();
        break;
      }
    }
    const searchKeys = ['pattern', 'query'];
    let searchVal = null;
    for (const k of searchKeys) {
      if (typeof obj[k] === 'string' && obj[k].trim()) {
        searchVal = obj[k].trim();
        break;
      }
    }
    if (pathVal && searchVal && pathVal !== searchVal) {
      return cap(`${pathVal} — ${searchVal}`);
    }
    if (pathVal) return cap(pathVal);
    if (searchVal) return cap(searchVal);

    const otherKeys = ['url', 'description', 'intent', 'target', 'uri'];
    for (const k of otherKeys) {
      if (typeof obj[k] === 'string' && obj[k].trim()) {
        return cap(obj[k]);
      }
    }
  }
  return cap(fallbackMessage);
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
