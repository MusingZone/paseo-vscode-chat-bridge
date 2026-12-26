/**
 * Agent Host Protocol (AHP 1.2.0) client, transport, discovery, and version guard.
 *
 * All wire-protocol knowledge lives in this single module so VS Code updates
 * only require auditing this file and rerunning `cli/test/contract.mjs`.
 *
 * Derived from microsoft/vscode @ 8a14f0cc1b08d531eb83255ea3764ae22aa932b5:
 * - src/vs/platform/agentHost/LOCAL_ENDPOINT.md
 * - src/vs/platform/agentHost/common/state/protocol/*
 * - cli/src/commands/agent.rs, agent_discovery.rs, agent_ps.rs, agent_logs.rs, agent_stop.rs
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const CLIENT_NAME = 'vscode-chat-bridge';
export const CLIENT_VERSION = '0.8.1';

export const ROOT_CHANNEL = 'ahp-root://';
export const DEFAULT_MODEL_ID = process.env.VSC_DEFAULT_MODEL?.trim() || 'mai-code-2';
export const DEFAULT_THINKING_LEVEL = 'max';
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['1.2.0', '1.0.0']);
export const KNOWN_PROTOCOL_MAJOR = 1;
export const KNOWN_PROTOCOL_MAX_MINOR = 2;
export const ENDPOINT_REGISTRY_SCHEMA_VERSION = 2;

/**
 * Bitset from `protocol/channels-session/state.ts` (`SessionStatus`).
 */
export const SessionStatus = Object.freeze({
  Idle: 1,                  // 1 << 0
  Error: 1 << 1,            // 2
  InProgress: 1 << 3,       // 8
  InputNeeded: (1 << 3) | (1 << 4), // 24
  IsRead: 1 << 5,           // 32
  IsArchived: 1 << 6,       // 64
});

export const ActionType = Object.freeze({
  SessionReady: 'session/ready',
  SessionCreationFailed: 'session/creationFailed',
  SessionChatAdded: 'session/chatAdded',
  SessionChatRemoved: 'session/chatRemoved',
  SessionChatUpdated: 'session/chatUpdated',
  SessionTitleChanged: 'session/titleChanged',
  SessionIsReadChanged: 'session/isReadChanged',
  SessionIsArchivedChanged: 'session/isArchivedChanged',
  SessionActivityChanged: 'session/activityChanged',
  SessionActiveClientSet: 'session/activeClientSet',
  SessionActiveClientRemoved: 'session/activeClientRemoved',
  SessionInputNeededSet: 'session/inputNeededSet',
  SessionInputNeededRemoved: 'session/inputNeededRemoved',
  ChatTurnStarted: 'chat/turnStarted',
  ChatDelta: 'chat/delta',
  ChatResponsePart: 'chat/responsePart',
  ChatToolCallStart: 'chat/toolCallStart',
  ChatToolCallDelta: 'chat/toolCallDelta',
  ChatToolCallReady: 'chat/toolCallReady',
  ChatToolCallConfirmed: 'chat/toolCallConfirmed',
  ChatToolCallComplete: 'chat/toolCallComplete',
  ChatToolCallResultConfirmed: 'chat/toolCallResultConfirmed',
  ChatToolCallAuthRequired: 'chat/toolCallAuthRequired',
  ChatToolCallAuthResolved: 'chat/toolCallAuthResolved',
  ChatTurnComplete: 'chat/turnComplete',
  ChatTurnCancelled: 'chat/turnCancelled',
  ChatError: 'chat/error',
  ChatActivityChanged: 'chat/activityChanged',
  ChatUsage: 'chat/usage',
  ChatReasoning: 'chat/reasoning',
  ChatPendingMessageSet: 'chat/pendingMessageSet',
  ChatPendingMessageRemoved: 'chat/pendingMessageRemoved',
  ChatQueuedMessagesReordered: 'chat/queuedMessagesReordered',
  ChatIsReadChanged: 'chat/isReadChanged',
  ChatIsArchivedChanged: 'chat/isArchivedChanged',
  ChatInputRequested: 'chat/inputRequested',
  ChatInputAnswerChanged: 'chat/inputAnswerChanged',
  ChatInputCompleted: 'chat/inputCompleted',
});

export const INPUT_RESPONSE_SOURCE_META_KEY = 'agentHost.inputResponseSource';
export const PERMISSION_DECISION_SOURCE_META_KEY = 'agentHost.permissionDecisionSource';

export const AhpErrorCodes = Object.freeze({
  SessionNotFound: -32001,
  ProviderNotFound: -32002,
  SessionAlreadyExists: -32003,
  TurnInProgress: -32004,
  UnsupportedProtocolVersion: -32005,
  AuthRequired: -32007,
  NotFound: -32008,
  PermissionDenied: -32009,
});

export const NO_RUNNING_HOST_MESSAGE = 'VS Code agent host is not running';

export class BridgeError extends Error {
  constructor(message, { code = 'BRIDGE_ERROR', exitCode = 1, details } = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.exitCode = exitCode;
    if (details !== undefined) this.details = details;
  }
}

// ─── Protocol version checks ────────────────────────────────────────────────

export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/**
 * Known protocol versions are 1.0.x through 1.2.x.
 * On any higher or unrecognized version, read-only `code agent` commands stay
 * working while write commands (`new`, `send`) refuse cleanly.
 */
export function checkProtocolVersion(version) {
  const parsed = parseSemver(version);
  if (!parsed) {
    return {
      known: false,
      version: String(version ?? 'unknown'),
      reason: `Unrecognized agent host protocol version "${version ?? 'unknown'}" (supported: 1.0.x–1.${KNOWN_PROTOCOL_MAX_MINOR}.x).`,
    };
  }
  if (parsed.major === KNOWN_PROTOCOL_MAJOR && parsed.minor >= 0 && parsed.minor <= KNOWN_PROTOCOL_MAX_MINOR) {
    return { known: true, version: version.trim(), parsed };
  }
  return {
    known: false,
    version: version.trim(),
    parsed,
    reason: `Unsupported agent host protocol version ${version.trim()} (bridge verified through 1.${KNOWN_PROTOCOL_MAX_MINOR}.x). Read-only commands still work; rerun cli/test/contract.mjs after updating.`,
  };
}

// ─── Status classification ──────────────────────────────────────────────────

/**
 * Returns true strictly when a status bitset indicates live ongoing work
 * (`InProgress = 8` or `InputNeeded = 24`), matching VS Code Agent Host's
 * `_aggregateChatSummaries` semantics. Terminal `Error` (`2`) and `Idle` (`1`)
 * have ended and are NOT ongoing.
 */
export function isStatusActive(status) {
  const bits = Number(status) || 0;
  return (bits & (SessionStatus.InProgress | SessionStatus.InputNeeded)) !== 0;
}

export function classifyStatus(status) {
  const bits = Number(status) || 0;
  const isRead = (bits & SessionStatus.IsRead) !== 0;
  const isArchived = (bits & SessionStatus.IsArchived) !== 0;

  if ((bits & SessionStatus.InputNeeded) === SessionStatus.InputNeeded) {
    return { key: 'input', word: 'needs input', shortWord: 'input', glyph: '!', isActive: true, isRead, isArchived, bits };
  }
  if ((bits & SessionStatus.InProgress) !== 0) {
    return { key: 'running', word: 'running', shortWord: 'run', glyph: '●', isActive: true, isRead, isArchived, bits };
  }
  if ((bits & SessionStatus.Error) !== 0) {
    return { key: 'error', word: 'error', shortWord: 'err', glyph: '✗', isActive: false, isRead, isArchived, bits };
  }
  if ((bits & SessionStatus.Idle) !== 0) {
    return { key: 'idle', word: 'idle', shortWord: 'idle', glyph: '○', isActive: false, isRead, isArchived, bits };
  }
  return { key: 'unknown', word: `unknown(${bits})`, shortWord: '?', glyph: '?', isActive: isStatusActive(bits), isRead, isArchived, bits };
}

export function supportsChatReadState(protocolVersion) {
  const parsed = parseSemver(protocolVersion);
  if (!parsed) return false;
  return parsed.major > 0 || (parsed.major === 0 && parsed.minor >= 9);
}

export function buildSessionIsReadChangedAction(isRead) {
  return {
    type: ActionType.SessionIsReadChanged,
    isRead: Boolean(isRead),
  };
}

export function buildSessionTitleChangedAction(title) {
  return {
    type: ActionType.SessionTitleChanged,
    title: String(title ?? ''),
  };
}

export function buildSessionIsArchivedChangedAction(isArchived) {
  return {
    type: ActionType.SessionIsArchivedChanged,
    isArchived: Boolean(isArchived),
  };
}

export function buildChatIsReadChangedAction(isRead) {
  return {
    type: ActionType.ChatIsReadChanged,
    isRead: Boolean(isRead),
  };
}

// ─── URI helpers (VS Code file:/// URI <-> native FS path) ──────────────────

/**
 * Convert a local filesystem path to VS Code's canonical file URI format.
 * Example (Windows): `D:\Projects\demo\测试 folder` -> `file:///d%3A/Projects/demo/%E6%B5%8B%E8%AF%95%20folder`
 */
export function fsPathToVscodeUri(fsPath) {
  const isWinPath = /^[A-Za-z]:(?:[\\/]|$)/.test(fsPath) || /^\\\\[^\\]/.test(fsPath);
  const resolved = (isWinPath ? path.win32.resolve(fsPath) : path.resolve(fsPath)).replace(/\\/g, '/');
  const winDrive = /^([A-Za-z]):(\/.*)?$/.exec(resolved);
  if (winDrive) {
    const drive = winDrive[1].toLowerCase();
    const tail = (winDrive[2] || '/').replace(/\/+$/, '') || '/';
    const encoded = tail
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}%3A${encoded}`;
  }
  // UNC path //server/share/...
  if (resolved.startsWith('//')) {
    const withoutSlashes = resolved.slice(2);
    const firstSlash = withoutSlashes.indexOf('/');
    const host = firstSlash === -1 ? withoutSlashes : withoutSlashes.slice(0, firstSlash);
    const rest = firstSlash === -1 ? '' : withoutSlashes.slice(firstSlash);
    const encoded = rest
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file://${host}${encoded}`;
  }
  const clean = resolved.replace(/\/+$/, '') || '/';
  const encoded = clean
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encoded.startsWith('/') ? '' : '/'}${encoded}`;
}

/**
 * Convert a VS Code `file://` URI into a readable native filesystem path.
 */
export function vscodeUriToFsPath(uri) {
  if (typeof uri !== 'string') return '';
  if (!uri.startsWith('file://')) return uri;
  try {
    const u = new URL(uri);
    let pathname = decodeURIComponent(u.pathname);
    if (u.hostname) {
      // UNC path on Windows
      const uncPath = `\\\\${u.hostname}${pathname.replace(/\//g, '\\')}`;
      return uncPath;
    }
    // Windows drive letter: /d:/Projects/... or /D:/Projects/...
    const winDrive = /^\/([A-Za-z]):(\/.*)?$/.exec(pathname);
    if (winDrive) {
      const drive = winDrive[1].toUpperCase();
      const rest = (winDrive[2] || '/').replace(/\//g, '\\');
      return `${drive}:${rest}`;
    }
    return pathname;
  } catch {
    return uri;
  }
}

/**
 * Extract the terminal path segment across both Windows (`\`) and POSIX (`/`)
 * separators regardless of the current host `process.platform`.
 */
export function pathBasenameCrossPlatform(fsPath) {
  if (typeof fsPath !== 'string' || !fsPath) return '';
  const trimmed = fsPath.replace(/[\\/]+$/, '');
  if (!trimmed) return fsPath;
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`;
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function normalizeDirKey(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return '';
  const raw = dirPath.trim();
  const isWinRaw = /^[A-Za-z]:(?:[\\/]|$)/.test(raw) || /^\\\\[^\\]/.test(raw);
  const hostPath = process.platform === 'win32' ? path.win32 : path.posix;
  const fsP = raw.startsWith('file://')
    ? vscodeUriToFsPath(raw)
    : isWinRaw
      ? path.win32.normalize(raw)
      : hostPath.resolve(raw);
  const slashNorm = fsP.replace(/\\/g, '/');
  const trimmed = slashNorm.length > 1 ? slashNorm.replace(/\/+$/, '') : slashNorm;
  const isWinStyle = /^[A-Za-z]:(?:\/|$)/.test(trimmed) || trimmed.startsWith('//');
  return process.platform === 'win32' || isWinStyle ? trimmed.toLowerCase() : trimmed;
}

// ─── Endpoint discovery (token stays strictly in process memory) ────────────

export function defaultUserDataDir() {
  if (process.env.VSC_BRIDGE_USER_DATA_DIR) {
    return process.env.VSC_BRIDGE_USER_DATA_DIR;
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.win32.join(os.homedir(), 'AppData', 'Roaming');
    return appData ? path.win32.join(appData, 'Code') : '';
  }
  const home = process.env.HOME || os.homedir();
  if (process.platform === 'darwin') {
    return home ? path.posix.join(home, 'Library', 'Application Support', 'Code') : '';
  }
  const configBase = process.env.XDG_CONFIG_HOME || (home ? path.posix.join(home, '.config') : '');
  return configBase ? path.posix.join(configBase, 'Code') : '';
}

export function defaultEndpointsDir() {
  if (process.env.VSC_BRIDGE_ENDPOINTS_DIR) {
    return process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  }
  const userData = defaultUserDataDir();
  return userData ? path.join(userData, 'agent-host', 'local-endpoint', 'entries') : '';
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists (owned/elevated); ESRCH means dead.
    return err && err.code === 'EPERM';
  }
}

function createEndpointPresenceCheck() {
  let windowsPipes;
  return (entry) => {
    const endpoint = entry.endpoint;
    if (endpoint.type !== 'socket') return true;
    const pipe = /^\\\\[.?]\\pipe\\(.+)$/i.exec(endpoint.path);
    if (pipe && process.platform === 'win32') {
      if (windowsPipes === undefined) {
        try {
          windowsPipes = new Set(fs.readdirSync('\\\\.\\pipe\\').map((name) => name.toLowerCase()));
        } catch (error) {
          const code = String(error?.code || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80);
          console.warn(`[vscode-chat-bridge] Cannot enumerate agent-host pipes (${code}); using process checks only.`);
          windowsPipes = null;
        }
      }
      return windowsPipes ? windowsPipes.has(pipe[1].toLowerCase()) : true;
    }
    if (process.platform === 'win32' || pipe) return true;
    return fs.existsSync(endpoint.path);
  };
}

function isValidEndpointEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.schemaVersion !== ENDPOINT_REGISTRY_SCHEMA_VERSION) return false;
  if (entry.type !== 'editor' && entry.type !== 'standalone') return false;
  if (!Number.isInteger(entry.pid) || entry.pid <= 0) return false;
  if (typeof entry.instanceId !== 'string' || !entry.instanceId) return false;
  if (typeof entry.protocolVersion !== 'string') return false;
  if (typeof entry.connectionToken !== 'string') return false;
  const ep = entry.endpoint;
  if (!ep || typeof ep !== 'object') return false;
  if (ep.type === 'socket') {
    return typeof ep.path === 'string' && ep.path.length > 0;
  }
  if (ep.type === 'tcp') {
    return typeof ep.host === 'string' && ep.host.length > 0 && Number.isInteger(ep.port) && ep.port > 0;
  }
  return false;
}

/**
 * Strip `connectionToken` before logging/displaying endpoint diagnostics.
 */
export function redactEndpoint(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  return {
    ...entry,
    connectionToken: entry.connectionToken ? '<redacted>' : '',
  };
}

/**
 * Discover live agent-host endpoints from the shared local registry.
 * Never logs or writes `connectionToken`.
 */
export function discoverEndpoints({
  entriesDir = defaultEndpointsDir(),
  legacyMetadataPath,
  checkPid = isPidAlive,
  checkEndpoint = createEndpointPresenceCheck(),
} = {}) {
  const byIdentity = new Map();
  const entryMtimes = new WeakMap();

  // 1. Per-instance entry files (canonical v2 registry)
  if (entriesDir && fs.existsSync(entriesDir)) {
    let files = [];
    try {
      files = fs.readdirSync(entriesDir);
    } catch {
      files = [];
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const fullPath = path.join(entriesDir, file);
        const raw = fs.readFileSync(fullPath, 'utf8');
        const entry = JSON.parse(raw);
        if (!isValidEndpointEntry(entry)) continue;
        if (checkPid && !checkPid(entry.pid)) continue;
        if (checkEndpoint && !checkEndpoint(entry)) continue;
        try {
          const st = fs.statSync(fullPath);
          if (Number.isFinite(st.mtimeMs)) entryMtimes.set(entry, Math.trunc(st.mtimeMs));
        } catch {
          // Ignore stat failures
        }
        const key = `${entry.type}\0${entry.pid}\0${entry.instanceId}`;
        byIdentity.set(key, entry);
      } catch {
        // Ignore malformed/partial entry files per LOCAL_ENDPOINT.md
      }
    }
  }

  // 2. Legacy read-only metadata.json fallback (new entry files win on collision)
  const legacyPath = legacyMetadataPath ?? (entriesDir ? path.join(path.dirname(entriesDir), 'metadata.json') : '');
  if (legacyPath && fs.existsSync(legacyPath)) {
    try {
      const raw = fs.readFileSync(legacyPath, 'utf8');
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const entry of arr) {
          if (!isValidEndpointEntry(entry)) continue;
          if (checkPid && !checkPid(entry.pid)) continue;
          if (checkEndpoint && !checkEndpoint(entry)) continue;
          const key = `${entry.type}\0${entry.pid}\0${entry.instanceId}`;
          if (!byIdentity.has(key)) byIdentity.set(key, entry);
        }
      }
    } catch {
      // Ignore invalid legacy file
    }
  }

  const list = [...byIdentity.values()];
  // Prefer editor endpoints first, newer entry mtime (>1s apart) ahead of older
  // orphaned utility processes, then deterministic ordering by pid/instanceId.
  list.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'editor' ? -1 : 1;
    const mtimeA = entryMtimes.get(a);
    const mtimeB = entryMtimes.get(b);
    if (mtimeA !== undefined && mtimeB !== undefined && Math.abs(mtimeA - mtimeB) > 1000) {
      return mtimeB - mtimeA;
    }
    if (a.pid !== b.pid) return a.pid - b.pid;
    return a.instanceId.localeCompare(b.instanceId);
  });
  return list;
}

export function requireEndpoint(options = {}) {
  const endpoints = discoverEndpoints(options);
  if (endpoints.length === 0) {
    throw new BridgeError(NO_RUNNING_HOST_MESSAGE, { code: 'NO_RUNNING_HOST', exitCode: 1 });
  }
  return endpoints[0];
}

// ─── Minimal RFC 6455 WebSocket client over named pipe / Unix socket / TCP ──

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class PipeWebSocket {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.onMessage = null;
    this.onClose = null;
    this.onError = null;
  }

  static connect(endpoint, { timeoutMs = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      const isSocket = endpoint.endpoint.type === 'socket';
      const sock = isSocket
        ? net.createConnection(endpoint.endpoint.path)
        : net.createConnection(endpoint.endpoint.port, endpoint.endpoint.host);

      const wsKey = crypto.randomBytes(16).toString('base64');
      const expectedAccept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');

      // Token stays strictly in memory and is never included in error messages
      const requestPath = endpoint.connectionToken
        ? `/?tkn=${encodeURIComponent(endpoint.connectionToken)}`
        : '/';
      const hostHeader = isSocket ? 'localhost' : `${endpoint.endpoint.host}:${endpoint.endpoint.port}`;

      let settled = false;
      let headerBuf = Buffer.alloc(0);

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(new BridgeError('Timed out connecting to VS Code agent host endpoint', { code: 'CONNECT_TIMEOUT', details: { phase: 'connect' } }));
        }
      }, timeoutMs);
      timer.unref?.();

      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(err);
      };

      const onError = (err) => {
        const msg = err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED'
          ? NO_RUNNING_HOST_MESSAGE
          : `Failed to connect to VS Code agent host (${err?.code || err?.message || 'socket error'})`;
        fail(new BridgeError(msg, { code: err?.code || 'CONNECT_ERROR', details: { phase: 'connect' } }));
      };

      const onCloseEarly = () => {
        fail(new BridgeError('Connection closed before WebSocket handshake completed', { code: 'HANDSHAKE_CLOSED', details: { phase: 'connect' } }));
      };

      sock.once('error', onError);
      sock.once('close', onCloseEarly);

      sock.once('connect', () => {
        const req = [
          `GET ${requestPath} HTTP/1.1`,
          `Host: ${hostHeader}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n');
        sock.write(req);
      });

      const onData = (chunk) => {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) {
          if (headerBuf.length > 16384) {
            fail(new BridgeError('WebSocket upgrade response headers too large', { code: 'HANDSHAKE_ERROR' }));
          }
          return;
        }
        const headerText = headerBuf.subarray(0, idx).toString('latin1');
        const rest = headerBuf.subarray(idx + 4);
        const lines = headerText.split('\r\n');
        const statusLine = lines[0] || '';
        const statusMatch = /^HTTP\/1\.1\s+(\d{3})\b/.exec(statusLine);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        if (statusCode !== 101) {
          const detail = statusCode === 403
            ? 'VS Code agent host rejected the connection token (HTTP 403)'
            : `WebSocket upgrade failed (${statusLine || 'invalid response'})`;
          fail(new BridgeError(detail, { code: 'HANDSHAKE_REJECTED' }));
          return;
        }
        const headers = {};
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(':');
          if (colon !== -1) {
            headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
          }
        }
        if (headers['sec-websocket-accept'] !== expectedAccept) {
          fail(new BridgeError('Invalid Sec-WebSocket-Accept header from agent host', { code: 'HANDSHAKE_ERROR' }));
          return;
        }

        settled = true;
        clearTimeout(timer);
        sock.off('error', onError);
        sock.off('close', onCloseEarly);
        sock.off('data', onData);
        const ws = new PipeWebSocket(sock);
        ws._attach(rest);
        resolve(ws);
      };

      sock.on('data', onData);
    });
  }

  _attach(initialData) {
    this.socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this._drain();
    });
    this.socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.onClose?.();
      }
    });
    this.socket.on('error', (err) => {
      this.onError?.(err);
      if (!this.closed) {
        this.closed = true;
        this.onClose?.();
      }
    });
    if (initialData && initialData.length > 0) {
      this.buffer = Buffer.concat([this.buffer, initialData]);
      this._drain();
    }
  }

  _drain() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.close();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      const payload = Buffer.from(this.buffer.subarray(offset + maskLen, offset + maskLen + payloadLen));
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buffer = this.buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x08) {
        // Close frame
        this.close();
        return;
      }
      if (opcode === 0x09) {
        // Ping -> Pong
        this._sendFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x0a) {
        // Pong
        continue;
      }
      if (opcode !== 0x00) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
      } else {
        this.fragments.push(payload);
      }
      if (fin) {
        const full = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
        const op = this.fragmentOpcode;
        this.fragments = [];
        if (op === 0x01 && this.onMessage) {
          this.onMessage(full.toString('utf8'));
        }
      }
    }
  }

  _sendFrame(opcode, payloadBuf) {
    if (this.closed || this.socket.destroyed) return;
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  sendText(text) {
    this._sendFrame(0x01, Buffer.from(text, 'utf8'));
  }

  close() {
    if (this.closed) return;
    try {
      if (!this.socket.destroyed) {
        this._sendFrame(0x08, Buffer.alloc(0));
        this.socket.end();
        this.socket.unref?.();
      }
    } catch {
      // ignore close errors
    }
    this.closed = true;
    this.onClose?.();
  }
}

// ─── AHP JSON-RPC 2.0 Client ────────────────────────────────────────────────

export class AhpClient {
  constructor(ws, { clientId } = {}) {
    this.ws = ws;
    this.clientId = clientId || `${CLIENT_NAME}-${crypto.randomUUID()}`;
    this.nextId = 1;
    this.clientSeq = 1;
    this.pending = new Map();
    this.notificationListeners = new Set();
    this.closeListeners = new Set();
    this.initResult = null;
    this.rootState = null;

    ws.onMessage = (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if ('id' in msg && ('result' in msg || 'error' in msg)) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const err = new BridgeError(msg.error.message || 'AHP RPC error', {
              code: `AHP_${msg.error.code}`,
              details: msg.error,
            });
            err.rpcCode = msg.error.code;
            err.rpcData = msg.error.data;
            entry.reject(err);
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if ('method' in msg) {
        for (const fn of this.notificationListeners) {
          try {
            fn(msg);
          } catch {
            // isolate listener errors
          }
        }
      }
    };

    ws.onClose = () => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(
          new BridgeError('Connection to VS Code agent host closed', {
            code: 'CONNECTION_CLOSED',
            details: { method: entry.method },
          })
        );
      }
      this.pending.clear();
      for (const fn of this.closeListeners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };
  }

  static async connect(endpoint, { initialSubscriptions = [ROOT_CHANNEL], timeoutMs = 15000 } = {}) {
    const ws = await PipeWebSocket.connect(endpoint, { timeoutMs });
    const client = new AhpClient(ws);
    try {
      const initResult = await client.request('initialize', {
        channel: ROOT_CHANNEL,
        protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        clientId: client.clientId,
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
        initialSubscriptions,
      }, { timeoutMs });
      client.initResult = initResult;
      const rootSnap = initResult?.snapshots?.find((s) => s.resource === ROOT_CHANNEL);
      if (rootSnap?.state) {
        client.rootState = rootSnap.state;
      }
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  onNotification(fn) {
    this.notificationListeners.add(fn);
    return () => this.notificationListeners.delete(fn);
  }

  onClose(fn) {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  get closed() {
    return Boolean(this.ws?.closed);
  }

  request(method, params, { timeoutMs = 30000 } = {}) {
    if (this.closed) {
      return Promise.reject(
        new BridgeError('Connection to VS Code agent host closed', {
          code: 'CONNECTION_CLOSED',
          details: { method, dispatched: false },
        })
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BridgeError(`AHP request "${method}" timed out after ${timeoutMs}ms`, {
            code: 'RPC_TIMEOUT',
            details: { method, timeoutMs },
          })
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  notify(method, params) {
    if (this.closed) return;
    this.ws.sendText(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  dispatchAction(channel, action) {
    const clientSeq = this.clientSeq++;
    this.notify('dispatchAction', { channel, clientSeq, action });
    return clientSeq;
  }

  /**
   * Dispatch a client action and wait for its authoritative server echo
   * (or rejection) on a subscribed channel.
   */
  dispatchActionAndWait(channel, action, optsOrTimeout = {}) {
    const timeoutMs =
      typeof optsOrTimeout === 'number' && Number.isFinite(optsOrTimeout) && optsOrTimeout > 0
        ? optsOrTimeout
        : typeof optsOrTimeout?.timeoutMs === 'number' &&
            Number.isFinite(optsOrTimeout.timeoutMs) &&
            optsOrTimeout.timeoutMs > 0
          ? optsOrTimeout.timeoutMs
          : 10000;
    if (this.closed) {
      return Promise.reject(
        new BridgeError('Connection to VS Code agent host closed', {
          code: 'CONNECTION_CLOSED',
          details: { dispatched: false, actionType: action?.type },
        })
      );
    }
    return new Promise((resolve, reject) => {
      const clientSeq = this.clientSeq++;
      const cleanup = () => {
        clearTimeout(timer);
        off();
        offClose();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new BridgeError(`Timed out waiting for action acknowledgement (${action.type})`, {
            code: 'ACTION_TIMEOUT',
            details: { dispatched: true, actionType: action?.type },
          })
        );
      }, timeoutMs);
      timer.unref?.();

      const offClose = this.onClose(() => {
        cleanup();
        reject(
          new BridgeError('Connection to VS Code agent host closed', {
            code: 'CONNECTION_CLOSED',
            details: { dispatched: true, actionType: action?.type },
          })
        );
      });

      const off = this.onNotification((msg) => {
        if (msg.method === 'actionRejected') {
          const rej = msg.params;
          if (rej?.channel === channel && rej?.clientSeq === clientSeq) {
            cleanup();
            reject(
              new BridgeError(`Action rejected by VS Code host: ${rej.reason || 'rejected'}`, {
                code: 'ACTION_REJECTED',
                details: { dispatched: true, rejected: true, actionType: action?.type },
              })
            );
          }
          return;
        }
        if (msg.method !== 'action') return;
        const env = msg.params;
        if (env?.channel === channel && env?.origin?.clientId === this.clientId && env?.origin?.clientSeq === clientSeq) {
          cleanup();
          if (env.rejectionReason) {
            reject(
              new BridgeError(`Action rejected by VS Code host: ${env.rejectionReason}`, {
                code: 'ACTION_REJECTED',
                details: { dispatched: true, rejected: true, actionType: action?.type },
              })
            );
          } else {
            resolve(env);
          }
        }
      });

      this.notify('dispatchAction', { channel, clientSeq, action });
    });
  }

  async listSessions({ strict = false } = {}) {
    const items = [];
    const seenCursors = new Set();
    let cursor;
    do {
      const res = await this.request('listSessions', {
        channel: ROOT_CHANNEL,
        ...(cursor ? { cursor } : {}),
      });
      if (strict && (
        !Array.isArray(res?.items) ||
        res.items.some((item) => typeof item?.resource !== 'string' || !item.resource) ||
        (res.nextCursor != null && typeof res.nextCursor !== 'string') ||
        (res.nextCursor && seenCursors.has(res.nextCursor))
      )) {
        throw new BridgeError('Invalid or incomplete session list response from VS Code.', {
          code: 'INVALID_SESSION_LIST',
        });
      }
      if (Array.isArray(res?.items)) items.push(...res.items);
      cursor = res?.nextCursor;
      if (strict && cursor) seenCursors.add(cursor);
    } while (cursor);
    items.sort((a, b) => Date.parse(b.modifiedAt || 0) - Date.parse(a.modifiedAt || 0));
    return items;
  }

  async subscribe(channel, options = {}) {
    return this.request('subscribe', { channel, ...options });
  }

  async fetchTurns(channel, cursor, { timeoutMs = 30000 } = {}) {
    if (this.closed) {
      return Promise.reject(
        new BridgeError('Connection to VS Code agent host closed', {
          code: 'CONNECTION_CLOSED',
          details: { method: 'fetchTurns', dispatched: false },
        })
      );
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let off = () => {};
      let offClose = () => {};
      const finish = (err, action) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        off();
        offClose();
        if (err) reject(err);
        else resolve(action);
      };
      const timer = setTimeout(() => {
        finish(new BridgeError(`AHP turn page timed out after ${timeoutMs}ms`, {
          code: 'AHP_TURN_PAGE_TIMEOUT',
          details: { method: 'fetchTurns', timeoutMs },
        }));
      }, timeoutMs);
      timer.unref?.();
      offClose = this.onClose(() => {
        finish(new BridgeError('Connection to VS Code agent host closed', {
          code: 'CONNECTION_CLOSED',
          details: { method: 'fetchTurns', dispatched: true },
        }));
      });
      off = this.onNotification((msg) => {
        if (msg.method !== 'action') return;
        const env = msg.params;
        if (
          env?.channel === channel &&
          env?.action?.type === 'chat/turnsLoaded'
        ) {
          finish(env.rejectionReason
            ? new BridgeError(`Turn page rejected by VS Code host: ${env.rejectionReason}`, {
                code: 'AHP_TURN_PAGE_REJECTED',
                details: { rejectionReason: env.rejectionReason },
              })
            : null, env.action);
        }
      });
      void this.request('fetchTurns', { channel, cursor }, { timeoutMs })
        .catch((err) => finish(err));
    });
  }

  unsubscribe(channel) {
    this.notify('unsubscribe', { channel });
  }

  async createSession({ channel, provider = 'copilotcli', workingDirectories, config }) {
    const hasDirs = Array.isArray(workingDirectories) && workingDirectories.length > 0;
    return this.request('createSession', {
      channel,
      provider,
      ...(hasDirs ? { workingDirectories } : {}),
      ...(config && typeof config === 'object' ? { config } : {}),
    });
  }

  async createChat({ channel, chat, title, initialMessage }) {
    return this.request('createChat', {
      channel,
      chat,
      ...(title ? { title } : {}),
      ...(initialMessage ? { initialMessage } : {}),
    });
  }

  getProviderModels(provider = 'copilotcli') {
    const agents = this.rootState?.agents || [];
    const agent = agents.find((a) => a.provider === provider);
    return agent?.models || [];
  }

  close() {
    this.ws.close();
  }
}

export async function fetchChatTurnWindow(
  client,
  channel,
  initialState,
  requestedTurns,
  { maxPages = 64, timeoutMs = 30000 } = {}
) {
  const targetTurns = Math.max(
    1,
    Math.min(50, Number.isInteger(requestedTurns) ? requestedTurns : 8)
  );
  const state = initialState && typeof initialState === 'object'
    ? initialState
    : {};
  const initialTurns = Array.isArray(state.turns) ? state.turns.slice() : [];
  let allTurns = initialTurns;
  let cursor = typeof state.turnsNextCursor === 'string' && state.turnsNextCursor.trim()
    ? state.turnsNextCursor
    : null;
  let historyLoadError = null;
  let fetchedPages = 0;
  const seenCursors = new Set();

  while (cursor && allTurns.length < targetTurns && fetchedPages < maxPages) {
    if (seenCursors.has(cursor)) {
      historyLoadError = 'AHP_HISTORY_CURSOR_LOOP';
      break;
    }
    seenCursors.add(cursor);
    const currentCursor = cursor;
    try {
      const action = await client.fetchTurns(channel, currentCursor, { timeoutMs });
      if (!action || !Array.isArray(action.turns)) {
        historyLoadError = 'AHP_HISTORY_PAGE_INVALID';
        break;
      }
      fetchedPages += 1;
      const pageTurns = action.turns.filter((turn) => turn && typeof turn === 'object');
      const existingIds = new Set(
        allTurns
          .map((turn) => typeof turn?.id === 'string' ? turn.id : null)
          .filter(Boolean)
      );
      const prepended = [];
      for (const turn of pageTurns) {
        const id = typeof turn.id === 'string' ? turn.id : null;
        if (!id || !existingIds.has(id)) {
          if (id) existingIds.add(id);
          prepended.push(turn);
        }
      }
      allTurns = [...prepended, ...allTurns];
      const nextCursor =
        typeof action.turnsNextCursor === 'string' && action.turnsNextCursor.trim()
          ? action.turnsNextCursor
          : null;
      if (nextCursor === currentCursor) {
        historyLoadError = 'AHP_HISTORY_CURSOR_LOOP';
        break;
      }
      cursor = nextCursor;
    } catch (err) {
      const rawCode = err && typeof err === 'object' && 'code' in err
        ? String(err.code || '')
        : '';
      historyLoadError = /^[A-Za-z0-9_.-]{1,80}$/.test(rawCode)
        ? rawCode
        : 'AHP_HISTORY_PAGE_FAILED';
      break;
    }
  }

  const pagedTurns = allTurns.slice(-targetTurns);
  return {
    state: {
      ...state,
      turns: pagedTurns,
      ...(cursor ? { turnsNextCursor: cursor } : { turnsNextCursor: undefined }),
    },
    historyHasMore: Boolean(cursor) || allTurns.length > pagedTurns.length,
    historyLoadError,
    fetchedPages,
    knownTurnCount: allTurns.length,
  };
}

export function findMatchingBlockedModelRule(modelOrId, blockedModels = []) {
  if (!Array.isArray(blockedModels) || blockedModels.length === 0) return null;
  const id = (typeof modelOrId === 'string' ? modelOrId : String(modelOrId?.id || '')).trim().toLowerCase();
  const name = (typeof modelOrId === 'object' && modelOrId ? String(modelOrId.name || '') : '').trim().toLowerCase();
  const haystack = `${id} ${name}`.trim();
  if (!haystack) return null;
  for (const rawRule of blockedModels) {
    if (typeof rawRule !== 'string') continue;
    const rule = rawRule.trim();
    if (!rule) continue;
    if (rule.startsWith('^')) {
      const prefix = rule.slice(1).trim().toLowerCase();
      if (!prefix) continue;
      if ((id && id.startsWith(prefix)) || (name && name.startsWith(prefix))) {
        return rule;
      }
      continue;
    }
    if (haystack.includes(rule.toLowerCase())) {
      return rule;
    }
  }
  return null;
}

/** True when a host-advertised model is non-empty and not matched by `blockedModels` (default `[]`). */
export function isModelEligible(model, blockedModels = []) {
  const id = String(model?.id || '').trim();
  if (!id) return false;
  return findMatchingBlockedModelRule(model, blockedModels) === null;
}

function extractModelThinkingSpec(model) {
  const props = model?.configSchema?.properties;
  if (!props || typeof props !== 'object') return null;
  for (const key of ['thinkingLevel', 'reasoningEffort', 'tier', 'autoTier']) {
    const spec = props[key];
    if (
      spec &&
      typeof spec === 'object' &&
      Array.isArray(spec.enum) &&
      spec.enum.length > 0
    ) {
      return { key, spec };
    }
  }
  return null;
}

/**
 * Extract the model's advertised effort tiers from the native host schema.
 * Copilot Fusion uses `tier` / `autoTier` while ordinary models advertise
 * `thinkingLevel` / `reasoningEffort`.
 */
export function extractModelThinkingLevels(model) {
  const selected = extractModelThinkingSpec(model);
  if (!selected) return [];
  return selected.spec.enum.filter((x) => typeof x === 'string' && x.trim().length > 0);
}

export function extractModelThinkingPresentation(model) {
  const selected = extractModelThinkingSpec(model);
  if (!selected) return { kind: 'reasoning', labels: {} };
  const labelList = Array.isArray(selected.spec.enumLabels)
    ? selected.spec.enumLabels
    : Array.isArray(selected.spec.enumItemLabels)
      ? selected.spec.enumItemLabels
      : [];
  const labels = Object.fromEntries(
    selected.spec.enum.flatMap((value, index) => {
      const label = labelList[index];
      return typeof value === 'string' &&
        value.trim() &&
        typeof label === 'string' &&
        label.trim()
        ? [[value, label.trim()]]
        : [];
    }),
  );
  return {
    kind: selected.key === 'autoTier' ||
      (selected.key === 'tier' && (
        model?.configSchema?.properties?.autoTier ||
        model?._meta?.['vscode.chat.autoTiers']
      ))
      ? 'routing'
      : 'reasoning',
    labels,
  };
}

export function indexStandaloneRoutingTierParents(models) {
  const normalizeName = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const tiers = models.flatMap((model) => {
    if (model?._meta?.byokModelIdentifier) return [];
    const presentation = extractModelThinkingPresentation(model);
    const name = normalizeName(model?.name);
    if (presentation.kind !== 'routing' || !name) return [];
    return extractModelThinkingLevels(model).flatMap((tier) => {
      const label = normalizeName(presentation.labels[tier]);
      return label ? [{ id: tier.toLowerCase(), routerId: model.id, name, label }] : [];
    });
  });
  const parents = new Map();
  for (const model of models) {
    if (model?._meta?.byokModelIdentifier) continue;
    const name = normalizeName(model?.name);
    const tier = tiers.find((candidate) =>
      candidate.id === String(model?.id || '').toLowerCase() &&
      name.startsWith(`${candidate.name} `) &&
      name.endsWith(` ${candidate.label}`)
    );
    if (tier) parents.set(model.id.toLowerCase(), tier.routerId);
  }
  return parents;
}

/**
 * Extract the model's host-advertised native default reasoning tier (if any)
 * from `configSchema.properties.thinkingLevel.default` / `reasoningEffort.default`.
 * Returns `null` when the host does not advertise a default tier.
 */
export function extractModelDefaultThinking(model) {
  const selected = extractModelThinkingSpec(model);
  if (!selected) return null;
  const spec = selected.spec;
  const raw = typeof spec.default === 'string' ? spec.default.trim().toLowerCase() : '';
  if (!raw) return null;
  if (Array.isArray(spec.enum) && spec.enum.length > 0) {
    const allowed = spec.enum
      .filter((x) => typeof x === 'string')
      .map((x) => x.trim().toLowerCase());
    return allowed.includes(raw) ? raw : null;
  }
  return raw;
}

function modelPolicyRank(policyState) {
  const s = typeof policyState === 'string' ? policyState.trim().toLowerCase() : '';
  if (s === 'enabled') return 3;
  if (!s) return 2;
  if (s === 'disabled') return 0;
  return 1;
}

/**
 * Dynamically find the best eligible default model advertised by the live host
 * catalog without hardcoding or guessing any model ID.
 * Prefers an eligible model flagged `isDefault` (or enabled policy), then the
 * first eligible enabled model, then the first eligible model.
 */
export function findHostDefaultEligibleModel(models, blockedModels = []) {
  if (!Array.isArray(models) || models.length === 0) return null;
  const eligible = [];
  for (let idx = 0; idx < models.length; idx += 1) {
    const m = models[idx];
    if (!isModelEligible(m, blockedModels)) continue;
    eligible.push({
      model: m,
      isDefaultRank: m?.isDefault ? 1 : 0,
      policyRank: modelPolicyRank(m?.policyState),
      idx,
    });
  }
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    if (a.isDefaultRank !== b.isDefaultRank) return b.isDefaultRank - a.isDefaultRank;
    if (a.policyRank !== b.policyRank) return b.policyRank - a.policyRank;
    return a.idx - b.idx;
  });
  return eligible[0].model;
}

/**
 * Validate a requested model ID against optional `blockedModels` patterns and
 * (when connected) the VS Code Agent Host's advertised model catalog.
 */
export function validateModelPolicy(modelId, availableModels = null, opts = {}) {
  if (!modelId || typeof modelId !== 'string' || !modelId.trim()) {
    throw new BridgeError(
      'No model specified. Pass --model <id> or configure a default with: vsc config set-model <id>',
      { code: 'MODEL_REQUIRED' }
    );
  }
  const blockedModels = Array.isArray(opts?.blockedModels) ? opts.blockedModels : [];
  const trimmed = modelId.trim();
  const matchedDirect = findMatchingBlockedModelRule(trimmed, blockedModels);
  if (matchedDirect) {
    throw new BridgeError(
      `Refused model "${trimmed}": matches configured blockedModels rule "${matchedDirect}".`,
      { code: 'MODEL_FORBIDDEN' }
    );
  }

  if (Array.isArray(availableModels)) {
    const match = availableModels.find((m) => m.id === trimmed || m.id.toLowerCase() === trimmed.toLowerCase());
    if (!match) {
      const sample = availableModels
        .filter((m) => isModelEligible(m, blockedModels))
        .slice(0, 8)
        .map((m) => m.id)
        .join(', ');
      throw new BridgeError(
        `Model "${trimmed}" is not available on the VS Code agent host. Run "vsc models" to list available models${sample ? ` (e.g. ${sample})` : ''}.`,
        { code: 'MODEL_UNAVAILABLE' }
      );
    }
    const matchedCatalog = findMatchingBlockedModelRule(match, blockedModels);
    if (matchedCatalog) {
      throw new BridgeError(
        `Refused model "${match.id}"${match.name ? ` (${match.name})` : ''}: matches configured blockedModels rule "${matchedCatalog}".`,
        { code: 'MODEL_FORBIDDEN' }
      );
    }
    return match.id;
  }

  return trimmed;
}

/**
 * Validate an effort tier against the model's advertised host schema and build
 * the protocol `ModelSelection` ({ id, config? }).
 */
export function buildModelSelection(modelId, thinkingLevel = null, availableModels = null) {
  if (!thinkingLevel) return { id: modelId };
  const level = String(thinkingLevel).trim().toLowerCase();
  const entry = Array.isArray(availableModels) ? availableModels.find((m) => m.id === modelId) : null;
  if (!entry) {
    throw new BridgeError(`Cannot validate thinking level: model "${modelId}" is not in the host catalog.`, { code: 'MODEL_UNAVAILABLE' });
  }
  const allowed = extractModelThinkingLevels(entry);
  if (allowed.length === 0) {
    throw new BridgeError(`Model "${modelId}" has no thinking levels; omit --thinking.`, { code: 'THINKING_UNSUPPORTED' });
  }
  if (!allowed.includes(level)) {
    throw new BridgeError(`Thinking level "${level}" is not offered by "${modelId}" (choose: ${allowed.join(', ')}).`, {
      code: 'THINKING_UNSUPPORTED',
    });
  }
  const selected = extractModelThinkingSpec(entry);
  const configKey = selected?.key || 'thinkingLevel';
  return { id: modelId, config: { [configKey]: level } };
}

// ─── Interactive input & tool-confirmation action builders ──────────────────

function matchQuestionOption(options, candidate) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const raw = String(candidate ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const exact = options.find((o) => o.id === raw || o.id === trimmed || o.label === raw || o.label === trimmed);
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  const ci = options.find((o) => String(o.id).toLowerCase() === lower || String(o.label).toLowerCase() === lower);
  return ci || null;
}

/**
 * Convert a caller-provided answer (raw primitive or structured object) into an
 * authoritative AHP `InputAnswer` entry matching VS Code's `chat/inputCompleted`
 * wire format (`HYs` / `Ywt` / `_handleUserInputRequest` / `X1e`).
 */
export function buildInputAnswerEntry(question, rawAnswer) {
  if (rawAnswer === undefined || rawAnswer === null) {
    return { state: 'skipped' };
  }
  if (typeof rawAnswer === 'object' && !Array.isArray(rawAnswer) && rawAnswer.skipped === true) {
    return { state: 'skipped' };
  }
  if (typeof rawAnswer === 'object' && !Array.isArray(rawAnswer) && rawAnswer.state === 'skipped') {
    return { state: 'skipped' };
  }
  if (typeof rawAnswer === 'object' && !Array.isArray(rawAnswer) && rawAnswer.state === 'submitted' && rawAnswer.value) {
    return rawAnswer;
  }

  const kind = question?.kind || 'text';
  const options = Array.isArray(question?.options) ? question.options : [];
  const allowFreeform = kind === 'multi-select'
    ? question?.allowFreeformInput === true
    : question?.allowFreeformInput !== false;

  if (kind === 'boolean') {
    let val = typeof rawAnswer === 'boolean'
      ? rawAnswer
      : (typeof rawAnswer === 'object' && !Array.isArray(rawAnswer) && typeof rawAnswer.booleanValue === 'boolean')
        ? rawAnswer.booleanValue
        : undefined;
    if (val === undefined) {
      const s = String(typeof rawAnswer === 'object' && !Array.isArray(rawAnswer) ? (rawAnswer.text ?? rawAnswer.selected ?? '') : rawAnswer)
        .trim()
        .toLowerCase();
      if (!s) return { state: 'skipped' };
      if (['true', 'yes', 'y', '1', '是', '同意', '确定'].includes(s)) val = true;
      else if (['false', 'no', 'n', '0', '否', '不同意', '取消'].includes(s)) val = false;
    }
    if (typeof val !== 'boolean') {
      throw new BridgeError(`Invalid boolean answer for question "${question?.id || 'answer'}".`, {
        code: 'INVALID_ANSWER',
      });
    }
    return { state: 'submitted', value: { kind: 'boolean', value: val } };
  }

  if (kind === 'number' || kind === 'integer') {
    let rawVal;
    if (typeof rawAnswer === 'number') {
      rawVal = rawAnswer;
    } else if (typeof rawAnswer === 'object' && !Array.isArray(rawAnswer) && typeof rawAnswer.numberValue === 'number') {
      rawVal = rawAnswer.numberValue;
    } else {
      const str = String(typeof rawAnswer === 'object' && !Array.isArray(rawAnswer) ? (rawAnswer.text ?? rawAnswer.freeform ?? '') : rawAnswer).trim();
      if (!str) return { state: 'skipped' };
      rawVal = Number(str);
    }
    if (!Number.isFinite(rawVal)) {
      throw new BridgeError(`Invalid ${kind} answer for question "${question?.id || 'answer'}".`, {
        code: 'INVALID_ANSWER',
      });
    }
    if (kind === 'integer' && !Number.isInteger(rawVal)) {
      throw new BridgeError(`Answer for question "${question?.id || 'answer'}" must be an integer.`, {
        code: 'INVALID_ANSWER',
      });
    }
    return { state: 'submitted', value: { kind: 'number', value: rawVal } };
  }

  if (kind === 'multi-select') {
    let selectedRaw = [];
    let freeform = '';
    if (Array.isArray(rawAnswer)) {
      selectedRaw = rawAnswer;
    } else if (typeof rawAnswer === 'object') {
      if (Array.isArray(rawAnswer.selectedMany)) selectedRaw = rawAnswer.selectedMany;
      else if (typeof rawAnswer.selected === 'string' && rawAnswer.selected) selectedRaw = [rawAnswer.selected];
      if (typeof rawAnswer.freeform === 'string') freeform = rawAnswer.freeform.trim();
      else if (typeof rawAnswer.text === 'string') freeform = rawAnswer.text.trim();
    } else {
      const str = String(rawAnswer).trim();
      if (str) selectedRaw = str.split(',').map((s) => s.trim()).filter(Boolean);
    }

    const matchedIds = [];
    const extraFreeform = [];
    for (const item of selectedRaw) {
      const m = matchQuestionOption(options, item);
      if (m) {
        if (!matchedIds.includes(m.id)) matchedIds.push(m.id);
      } else if (allowFreeform) {
        const txt = String(item).trim();
        if (txt) extraFreeform.push(txt);
      } else {
        const valid = options.map((o) => o.label || o.id).join(', ');
        throw new BridgeError(`Option "${item}" is not valid for "${question?.id || 'answer'}" (choices: ${valid}).`, {
          code: 'INVALID_ANSWER',
        });
      }
    }
    if (freeform) {
      if (!allowFreeform) {
        throw new BridgeError(`Freeform input is not allowed for question "${question?.id || 'answer'}".`, {
          code: 'INVALID_ANSWER',
        });
      }
      extraFreeform.push(freeform);
    }
    if (matchedIds.length === 0 && extraFreeform.length === 0) {
      return { state: 'skipped' };
    }
    return {
      state: 'submitted',
      value: {
        kind: 'selected-many',
        value: matchedIds,
        ...(extraFreeform.length > 0 ? { freeformValues: extraFreeform } : {}),
      },
    };
  }

  if (kind === 'single-select') {
    let selectedCandidate = '';
    let freeform = '';
    if (typeof rawAnswer === 'object' && !Array.isArray(rawAnswer)) {
      if (typeof rawAnswer.selected === 'string') selectedCandidate = rawAnswer.selected;
      if (typeof rawAnswer.freeform === 'string') freeform = rawAnswer.freeform.trim();
      else if (!selectedCandidate && typeof rawAnswer.text === 'string') freeform = rawAnswer.text.trim();
    } else {
      const str = String(rawAnswer).trim();
      const matched = matchQuestionOption(options, str);
      if (matched) selectedCandidate = matched.id;
      else freeform = str;
    }

    if (selectedCandidate) {
      const matched = matchQuestionOption(options, selectedCandidate);
      if (!matched) {
        if (!allowFreeform) {
          const valid = options.map((o) => o.label || o.id).join(', ');
          throw new BridgeError(`Option "${selectedCandidate}" is not valid for "${question?.id || 'answer'}" (choices: ${valid}).`, {
            code: 'INVALID_ANSWER',
          });
        }
        return { state: 'submitted', value: { kind: 'text', value: selectedCandidate.trim() } };
      }
      return {
        state: 'submitted',
        value: {
          kind: 'selected',
          value: matched.id,
          ...(freeform ? { freeformValues: [freeform] } : {}),
        },
      };
    }

    if (freeform) {
      if (!allowFreeform) {
        const valid = options.map((o) => o.label || o.id).join(', ');
        throw new BridgeError(`Freeform input is not allowed for "${question?.id || 'answer'}" (choose one of: ${valid}).`, {
          code: 'INVALID_ANSWER',
        });
      }
      // Using kind:'text' works across copilotcli ask_user, AskUserQuestion, and plan review
      return { state: 'submitted', value: { kind: 'text', value: freeform } };
    }

    return { state: 'skipped' };
  }

  // Default: text
  const textVal = typeof rawAnswer === 'object' && !Array.isArray(rawAnswer)
    ? String(rawAnswer.text ?? rawAnswer.freeform ?? rawAnswer.selected ?? '')
    : String(rawAnswer);
  if (!textVal.trim()) {
    return { state: 'skipped' };
  }
  return { state: 'submitted', value: { kind: 'text', value: textVal } };
}

export function buildInputCompletedAction({ requestId, response = 'accept', answers } = {}) {
  if (!requestId || typeof requestId !== 'string') {
    throw new BridgeError('Missing requestId for chat/inputCompleted.', { code: 'INVALID_ARGS' });
  }
  if (!['accept', 'decline', 'cancel'].includes(response)) {
    throw new BridgeError(`Invalid input response "${response}" (expected accept, decline, or cancel).`, {
      code: 'INVALID_ARGS',
    });
  }
  const hasAnswers = response === 'accept' && answers && typeof answers === 'object' && Object.keys(answers).length > 0;
  return {
    type: ActionType.ChatInputCompleted,
    requestId,
    response,
    ...(hasAnswers ? { answers } : {}),
    _meta: { [INPUT_RESPONSE_SOURCE_META_KEY]: 'human_response' },
  };
}

export function buildToolCallConfirmAction({
  turnId,
  toolCallId,
  approved,
  isResultConfirmation = false,
  selectedOptionId,
  reason,
  reasonMessage,
} = {}) {
  if (!turnId || typeof turnId !== 'string') {
    throw new BridgeError('Missing turnId for tool confirmation.', { code: 'INVALID_ARGS' });
  }
  if (!toolCallId || typeof toolCallId !== 'string') {
    throw new BridgeError('Missing toolCallId for tool confirmation.', { code: 'INVALID_ARGS' });
  }
  const meta = { [PERMISSION_DECISION_SOURCE_META_KEY]: 'human_response' };
  if (isResultConfirmation) {
    return {
      type: ActionType.ChatToolCallResultConfirmed,
      turnId,
      toolCallId,
      approved: Boolean(approved),
      _meta: meta,
    };
  }
  if (approved) {
    return {
      type: ActionType.ChatToolCallConfirmed,
      turnId,
      toolCallId,
      approved: true,
      confirmed: 'user-action',
      ...(selectedOptionId ? { selectedOptionId } : {}),
      _meta: meta,
    };
  }
  return {
    type: ActionType.ChatToolCallConfirmed,
    turnId,
    toolCallId,
    approved: false,
    reason: reason || 'denied',
    ...(reasonMessage ? { reasonMessage } : {}),
    ...(selectedOptionId ? { selectedOptionId } : {}),
    _meta: meta,
  };
}

// ─── Steer / Queue & client recovery action builders (AHP 1.2.0) ────────────

export function buildPendingMessageSetAction({ id, kind = 'queued', text, model, attachments } = {}) {
  if (!id || typeof id !== 'string') {
    throw new BridgeError('Missing pending message id for chat/pendingMessageSet.', { code: 'INVALID_ARGS' });
  }
  if (kind !== 'steering' && kind !== 'queued') {
    throw new BridgeError(`Invalid pending message kind "${kind}" (expected "steering" or "queued").`, {
      code: 'INVALID_ARGS',
    });
  }
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) {
    throw new BridgeError('Pending message text must not be empty.', { code: 'EMPTY_PROMPT' });
  }
  return {
    type: ActionType.ChatPendingMessageSet,
    id,
    kind,
    message: {
      text: body,
      origin: { kind: 'user' },
      ...(model ? { model } : {}),
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
    },
  };
}

export function buildPendingMessageRemovedAction({ id, kind = 'queued' } = {}) {
  if (!id || typeof id !== 'string') {
    throw new BridgeError('Missing pending message id for chat/pendingMessageRemoved.', { code: 'INVALID_ARGS' });
  }
  if (kind !== 'steering' && kind !== 'queued') {
    throw new BridgeError(`Invalid pending message kind "${kind}" (expected "steering" or "queued").`, {
      code: 'INVALID_ARGS',
    });
  }
  return {
    type: ActionType.ChatPendingMessageRemoved,
    id,
    kind,
  };
}

export function buildQueuedMessagesReorderedAction({ order } = {}) {
  if (!Array.isArray(order) || order.some((id) => typeof id !== 'string' || !id)) {
    throw new BridgeError('order must be an array of non-empty queued message IDs.', { code: 'INVALID_ARGS' });
  }
  return {
    type: ActionType.ChatQueuedMessagesReordered,
    order,
  };
}

export function buildActiveClientRemovedAction({ clientId } = {}) {
  if (!clientId || typeof clientId !== 'string') {
    throw new BridgeError('Missing clientId for session/activeClientRemoved.', { code: 'INVALID_ARGS' });
  }
  return {
    type: ActionType.SessionActiveClientRemoved,
    clientId,
  };
}
