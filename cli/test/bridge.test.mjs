import { applyHermeticEnv } from '../../tests/hermetic-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  ActionType,
  AhpClient,
  BridgeError,
  buildActiveClientRemovedAction,
  buildInputAnswerEntry,
  buildInputCompletedAction,
  buildModelSelection,
  buildPendingMessageRemovedAction,
  buildPendingMessageSetAction,
  buildQueuedMessagesReorderedAction,
  buildToolCallConfirmAction,
  checkProtocolVersion,
  classifyStatus,
  DEFAULT_MODEL_ID,
  discoverEndpoints,
  fetchChatTurnWindow,
  findMatchingBlockedModelRule,
  fsPathToVscodeUri,
  INPUT_RESPONSE_SOURCE_META_KEY,
  isStatusActive,
  NO_RUNNING_HOST_MESSAGE,
  normalizeDirKey,
  pathBasenameCrossPlatform,
  PERMISSION_DECISION_SOURCE_META_KEY,
  PipeWebSocket,
  redactEndpoint,
  requireEndpoint,
  ROOT_CHANNEL,
  SessionStatus,
  validateModelPolicy,
  vscodeUriToFsPath,
} from '../../server/lib/protocol.mjs';
import {
  buildPluginPushData,
  buildPushHelperArgs,
  buildPushTerminalGuideText,
  classifyPushDelivery,
  formatPushNotificationPrefix,
  formatPushStatusLine,
  getBlockedModels,
  getChatDraftsPath,
  getDelegatedLaunchers,
  getDelegatedRunsDir,
  getDraftPath,
  locatePushHelper,
  MAX_PLUGIN_NOTIFICATION_DATA_BYTES,
  MAX_PLUGIN_NOTIFICATION_OPEN_BYTES,
  MAX_SESSION_URI_CHARS,
  PASEO_CHATS_SCREEN_ID,
  PASEO_PLUGIN_ID,
  readAllChatDrafts,
  readChatDraft,
  readChatDraftEntry,
  readComposeDraft,
  sanitizePushReasonTag,
  sanitizeSessionUriParam,
  sendPhonePush,
  setPhonePushTransport,
  writeChatDraft,
  writeComposeDraft,
  writePushTerminalGuideFile,
} from '../../server/lib/runtime.mjs';
import {
  createStyle,
  displayWidth,
  extractAgyRunIdsFromText,
  extractTurnUsage,
  folderLabelForSession,
  formatRelativeTime,
  formatSessionDetail,
  formatSessionList,
  formatTailAction,
  isAgyLaunchCommand,
  isAgyReadonlyCommand,
  isDelegatedLauncherLabel,
  isValidAgyRunIdToken,
  normalizeAhpTurn,
  orderSessionsForList,
  shouldUseColor,
  terminalWidth,
  truncateStartWidth,
  truncateWidth,
} from '../../server/lib/format.mjs';
import { resolveSessionRef } from '../../server/lib/ref.mjs';
import {
  lookupSessionChatsReadOnly,
  readSdkTranscript,
  selectSessionChatRowForTranscript,
} from '../../server/lib/store.mjs';
import { runCli } from '../vsc.mjs';
import { extractBackgroundWork, extractPendingMessages, removeBridgePendingMessage, updateBridgePendingMessage, waitForTurnOnClient } from '../../server/lib/commands.mjs';

// Hermetic process-wide sandbox is initialized at module-import start via `../../tests/hermetic-env.mjs`.

// ─── Minimal RFC 6455 mock server helper (TCP or named pipe) ────────────────

function createMockWsServer({ expectedToken = 'secret-test-token', onClient }) {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

  function sendServerFrame(socket, opcode, payloadBuf, fin = true) {
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = (fin ? 0x80 : 0x00) | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = (fin ? 0x80 : 0x00) | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = (fin ? 0x80 : 0x00) | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payloadBuf]));
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const tok = u.searchParams.get('tkn');
    if (expectedToken && tok !== expectedToken) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n')
    );

    let buf = Buffer.alloc(0);
    const clientApi = {
      sendText: (text) => sendServerFrame(socket, 0x01, Buffer.from(text, 'utf8'), true),
      sendFragmented: (parts) => {
        parts.forEach((p, i) => {
          const op = i === 0 ? 0x01 : 0x00;
          const fin = i === parts.length - 1;
          sendServerFrame(socket, op, Buffer.from(p, 'utf8'), fin);
        });
      },
      sendPing: (data) => sendServerFrame(socket, 0x09, Buffer.from(data, 'utf8'), true),
      close: () => {
        try { sendServerFrame(socket, 0x08, Buffer.alloc(0), true); } catch {}
        socket.end();
      },
      onText: null,
      onPong: null,
    };

    onClient(clientApi);

    socket.on('end', () => socket.end());
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(offset + maskLen + len);
        if (opcode === 0x08) {
          socket.end();
          return;
        }
        if (opcode === 0x0a) {
          clientApi.onPong?.(payload.toString('utf8'));
        } else if (opcode === 0x01) {
          clientApi.onText?.(payload.toString('utf8'));
        }
      }
    });
  });

  return server;
}

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => { out += s; }, columns: 50 },
    stderr: { write: (s) => { err += s; } },
    getOut: () => out,
    getErr: () => err,
  };
}

test('CLI runs through a skill discovery directory link', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-link-'));
  try {
    const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const link = path.join(tmp, 'cli-link');
    try {
      fs.symlinkSync(cliDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      if (err && err.code === 'EPERM' && !process.env.CI) {
        t.skip('Directory link creation blocked by local OS sandbox (EPERM)');
        return;
      }
      throw err;
    }
    const result = spawnSync(process.execPath, [path.join(link, 'vsc.mjs'), 'help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /VS Code agent chats from Paseo/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 1. Protocol version drift tests ────────────────────────────────────────

test('checkProtocolVersion accepts 1.0.x–1.2.x and rejects higher or malformed versions', () => {
  assert.equal(checkProtocolVersion('1.0.0').known, true);
  assert.equal(checkProtocolVersion('1.1.5').known, true);
  assert.equal(checkProtocolVersion('1.2.0').known, true);
  assert.equal(checkProtocolVersion('1.3.0').known, false);
  assert.equal(checkProtocolVersion('2.0.0').known, false);
  assert.equal(checkProtocolVersion('0.9.0').known, false);
  assert.equal(checkProtocolVersion('').known, false);
  assert.equal(checkProtocolVersion(null).known, false);
});

// ─── 2. Status bitset classification ────────────────────────────────────────

test('classifyStatus handles Idle, InProgress, InputNeeded, Error, IsRead, IsArchived', () => {
  assert.equal(classifyStatus(1).key, 'idle');
  assert.equal(classifyStatus(33).key, 'idle'); // IsRead | Idle
  assert.equal(classifyStatus(33).isRead, true);
  assert.equal(classifyStatus(33).isActive, false);

  assert.equal(classifyStatus(8).key, 'running');
  assert.equal(classifyStatus(40).key, 'running'); // IsRead | InProgress
  assert.equal(classifyStatus(40).isActive, true);

  assert.equal(classifyStatus(24).key, 'input'); // InputNeeded
  assert.equal(classifyStatus(56).key, 'input'); // IsRead | InputNeeded
  assert.equal(classifyStatus(56).word, 'needs input');

  assert.equal(classifyStatus(2).key, 'error');
  assert.equal(classifyStatus(2).isActive, false);
  assert.equal(classifyStatus(2 | SessionStatus.IsRead).isActive, false);
  assert.equal(classifyStatus(SessionStatus.InProgress | SessionStatus.Error).isActive, true);

  assert.equal(isStatusActive(SessionStatus.Idle | SessionStatus.IsArchived), false);
  assert.equal(isStatusActive(SessionStatus.Error | SessionStatus.IsRead), false);
});

// ─── 3. URI conversion with spaces & Chinese characters ─────────────────────

test('fsPathToVscodeUri and vscodeUriToFsPath roundtrip spaces and Chinese characters across Windows and POSIX paths', () => {
  // Windows drive path works on all host OSes (win32, darwin, linux)
  const winOriginal = 'D:\\Projects\\demo\\vsc-bridge-test\\测试 folder 2';
  const winUri = fsPathToVscodeUri(winOriginal);
  assert.equal(winUri, 'file:///d%3A/Projects/demo/vsc-bridge-test/%E6%B5%8B%E8%AF%95%20folder%202');
  assert.equal(vscodeUriToFsPath(winUri), winOriginal);

  // UNC path roundtrips cleanly on all host OSes
  const uncOriginal = '\\\\fileserver\\share\\vsc-bridge-test\\测试 folder 2';
  const uncUri = fsPathToVscodeUri(uncOriginal);
  assert.equal(uncUri, 'file://fileserver/share/vsc-bridge-test/%E6%B5%8B%E8%AF%95%20folder%202');
  assert.equal(vscodeUriToFsPath(uncUri), uncOriginal);

  // Native host filesystem path roundtrips cleanly on the current OS
  const nativeOriginal = path.join(os.tmpdir(), 'vsc-bridge-test', '测试 folder 2');
  assert.equal(vscodeUriToFsPath(fsPathToVscodeUri(nativeOriginal)), nativeOriginal);

  // Explicit POSIX file:// URI decodes cleanly on all host OSes
  const posixUri = 'file:///workspace/demo/vsc-bridge-test/%E6%B5%8B%E8%AF%95%20folder%202';
  assert.equal(vscodeUriToFsPath(posixUri), '/workspace/demo/vsc-bridge-test/测试 folder 2');
});

// ─── 4. Model policy tests (configurable blockedModels, default empty) ──────

test('validateModelPolicy allows host models by default and enforces configured blockedModels', () => {
  const catalog = [
    { id: 'auto', name: 'Auto Router' },
    { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5' },
    { id: 'blocked-model-x', name: 'Blocked Model X' },
    { id: 'alias-preview', name: 'Something Blocked-Vendor Preview' },
  ];

  // Empty / missing model always rejected
  assert.throws(() => validateModelPolicy(''), /No model specified/);
  assert.throws(() => validateModelPolicy(undefined), /No model specified/);

  // Default blockedModels = [] -> all catalog models (including auto) are allowed
  assert.equal(validateModelPolicy('auto', catalog), 'auto');
  assert.equal(validateModelPolicy('blocked-model-x', catalog), 'blocked-model-x');
  assert.equal(validateModelPolicy('claude-haiku-4.5', catalog), 'claude-haiku-4.5');

  // Configured blockedModels -> case-insensitive match on id or display name
  const opts = { blockedModels: ['blocked-model-x', 'blocked-vendor', 'auto'] };
  assert.throws(() => validateModelPolicy('blocked-model-x', catalog, opts), /blockedModels rule "blocked-model-x"/);
  assert.throws(() => validateModelPolicy('BLOCKED-MODEL-X', catalog, opts), /blockedModels rule "blocked-model-x"/);
  assert.throws(() => validateModelPolicy('alias-preview', catalog, opts), /blockedModels rule "blocked-vendor"/);
  assert.throws(() => validateModelPolicy('auto', catalog, opts), /blockedModels rule "auto"/);
  assert.throws(() => validateModelPolicy('claude-haiku-4.5', [], opts), /not available/);
  assert.throws(() => validateModelPolicy('nonexistent-model', catalog, opts), /not available/);

  assert.equal(validateModelPolicy('claude-haiku-4.5', catalog, opts), 'claude-haiku-4.5');
});

test('buildModelSelection passes a thinking level only when the model offers it', () => {
  const catalog = [
    { id: 'claude-opus-4.6', configSchema: { properties: { thinkingLevel: { enum: ['low', 'medium', 'high', 'xhigh', 'max'] } } } },
    { id: 'plain-model' },
  ];
  assert.deepEqual(buildModelSelection('claude-opus-4.6', null, catalog), { id: 'claude-opus-4.6' });
  assert.deepEqual(buildModelSelection('claude-opus-4.6', 'HIGH', catalog), {
    id: 'claude-opus-4.6',
    config: { thinkingLevel: 'high' },
  });
  assert.throws(() => buildModelSelection('claude-opus-4.6', 'ultra', catalog), /not offered.*choose: low/);
  assert.throws(() => buildModelSelection('plain-model', 'high', catalog), /no thinking levels/);
  assert.throws(() => buildModelSelection('missing-model', 'high', []), /not in the host catalog/);
});

test('wait detects completed errors, cancellation, and pending input in snapshots', async () => {
  const sessionUri = 'ahp-session:/test';
  const chatUri = 'ahp-chat:/test';
  const io = captureIo();
  const clientFor = (chatState) => ({
    onNotification: () => () => {},
    onClose: () => () => {},
    subscribe: async (uri) => ({
      snapshot: { state: uri === sessionUri
        ? { title: 'test', status: SessionStatus.Idle, defaultChat: chatUri }
        : chatState },
    }),
  });
  for (const [state, exitCode] of [['error', 1], ['cancelled', 0], ['complete', 0]]) {
    const result = await waitForTurnOnClient(clientFor({ turns: [{ id: 'new', state }] }), {
      sessionUri, chatUri, expectTurnStart: true, turnId: 'new', timeoutSec: 1,
    }, io);
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.state, state === 'complete' ? 'done' : state);
  }
  const input = await waitForTurnOnClient(clientFor({
    activeTurn: { id: 'new', responseParts: [{ kind: 'inputRequest', request: {} }] }, turns: [],
  }), { sessionUri, chatUri, turnId: 'new', timeoutSec: 1 }, io);
  assert.equal(input.exitCode, 2);
  assert.equal(input.state, 'needs input');
  await assert.rejects(waitForTurnOnClient(clientFor({ turns: [{ id: 'new', state: 'unknown' }] }), {
    sessionUri, chatUri, turnId: 'new', timeoutSec: 1,
  }, io), /Unknown completed turn state/);
});

test('wait captures events while fetching snapshots and ignores unrelated turns', async () => {
  const sessionUri = 'ahp-session:/test';
  const chatUri = 'ahp-chat:/test';
  let notify;
  const client = {
    onNotification: (fn) => { notify = fn; return () => {}; },
    onClose: () => () => {},
    subscribe: async (uri) => {
      if (uri === sessionUri) {
        notify({ method: 'action', params: { channel: chatUri, action: { type: ActionType.ChatError, turnId: 'old' } } });
        notify({ method: 'action', params: { channel: chatUri, action: { type: ActionType.ChatError, turnId: 'new' } } });
      }
      return { snapshot: { state: { title: 'test', status: SessionStatus.InProgress } } };
    },
  };
  const result = await waitForTurnOnClient(client, {
    sessionUri, chatUri, turnId: 'new', timeoutSec: 1,
  }, captureIo());
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, 'error');
});

// ─── 5. Endpoint discovery, redaction, and "VS Code not running" path ───────

test('discoverEndpoints filters dead PIDs, merges legacy, redacts tokens, and reports not running', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-ep-'));
  try {
    const entriesDir = path.join(tmp, 'entries');
    fs.mkdirSync(entriesDir);

    // Empty dir -> not running
    assert.deepEqual(discoverEndpoints({ entriesDir }), []);
    assert.throws(() => requireEndpoint({ entriesDir }), new RegExp(NO_RUNNING_HOST_MESSAGE));

    // Simulated CLI "VS Code not running" path
    const prevEnv = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
    try {
      const io = captureIo();
      const rc = await runCli(['ls'], io);
      assert.equal(rc, 1);
      assert.match(io.getErr(), /VS Code agent host is not running/);
    } finally {
      if (prevEnv === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
      else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEnv;
    }

    // Valid editor entry + dead entry + invalid schema v1 entry
    const secretToken = 'SUPER_SECRET_DO_NOT_LEAK_123';
    fs.writeFileSync(path.join(entriesDir, 'valid.json'), JSON.stringify({
      schemaVersion: 2,
      type: 'editor',
      pid: process.pid,
      instanceId: 'inst-live',
      protocolVersion: '1.2.0',
      connectionToken: secretToken,
      endpoint: { type: 'socket', path: '\\\\.\\pipe\\dummy' },
    }));
    fs.writeFileSync(path.join(entriesDir, 'dead.json'), JSON.stringify({
      schemaVersion: 2,
      type: 'editor',
      pid: 99999999,
      instanceId: 'inst-dead',
      protocolVersion: '1.2.0',
      connectionToken: 'dead-tok',
      endpoint: { type: 'socket', path: '\\\\.\\pipe\\dead' },
    }));
    fs.writeFileSync(path.join(entriesDir, 'v1.json'), JSON.stringify({
      schemaVersion: 1,
      endpointPath: '\\\\.\\pipe\\old',
    }));

    const found = discoverEndpoints({
      entriesDir,
      checkPid: (pid) => pid === process.pid,
      checkEndpoint: () => true,
    });
    assert.equal(found.length, 1);
    assert.equal(found[0].instanceId, 'inst-live');

    const redacted = redactEndpoint(found[0]);
    assert.equal(redacted.connectionToken, '<redacted>');
    assert.ok(!JSON.stringify(redacted).includes(secretToken));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('discoverEndpoints ignores missing sockets even when their PIDs remain alive', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-live-pipe-'));
  const livePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\vsc-bridge-live-${crypto.randomUUID()}`
    : path.join(tmp, 'live.sock');
  const stalePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\vsc-bridge-missing-${crypto.randomUUID()}`
    : path.join(tmp, 'missing.sock');
  let connections = 0;
  const server = net.createServer(() => { connections += 1; });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(livePath, resolve);
    });
    const entriesDir = path.join(tmp, 'entries');
    fs.mkdirSync(entriesDir);
    const entry = (instanceId, socketPath) => ({
      schemaVersion: 2,
      type: 'editor',
      pid: process.pid,
      instanceId,
      protocolVersion: '1.2.0',
      connectionToken: 'test-token',
      endpoint: { type: 'socket', path: socketPath },
    });
    fs.writeFileSync(path.join(entriesDir, 'stale.json'), JSON.stringify(entry('a-stale', stalePath)));
    fs.writeFileSync(path.join(entriesDir, 'live.json'), JSON.stringify(entry('b-live', livePath)));
    fs.writeFileSync(path.join(tmp, 'metadata.json'), JSON.stringify([entry('c-stale-legacy', stalePath)]));

    const found = discoverEndpoints({ entriesDir });
    assert.deepEqual(found.map((item) => item.instanceId), ['b-live']);
    assert.equal(requireEndpoint({ entriesDir }).instanceId, 'b-live');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(connections, 0, 'discovery must not consume a named-pipe connection');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 6. WebSocket over named pipe + AHP client + token protection ───────────

test('PipeWebSocket + AhpClient work over a real named pipe (masking, fragments, >64KB, ping/pong, 403)', async () => {
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\vsc-bridge-unit-${crypto.randomUUID()}`
    : path.join(os.tmpdir(), `vsc-bridge-unit-${crypto.randomUUID()}.sock`);

  const SECRET = 'tok-secret-xyz-999';
  let pongReceived = null;

  const server = createMockWsServer({
    expectedToken: SECRET,
    onClient: (clientApi) => {
      clientApi.onPong = (data) => { pongReceived = data; };
      clientApi.onText = (text) => {
        const msg = JSON.parse(text);
        if (msg.method === 'initialize') {
          clientApi.sendPing('hb');
          clientApi.sendFragmented([
            '{"jsonrpc":"2.0","id":' + msg.id + ',"result":{"protocolVersion":"1.2.0","serverSeq":1,',
            '"snapshots":[{"resource":"ahp-root://","fromSeq":1,"state":{"agents":[{"provider":"copilotcli","displayName":"Copilot","models":[{"id":"claude-haiku-4.5","name":"Claude Haiku 4.5"}]}]}}]}}',
          ]);
        } else if (msg.method === 'listSessions') {
          const bigTitle = '中文测试-' + 'A'.repeat(70000);
          clientApi.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              items: [{ resource: 'ahp-session:/1', title: bigTitle, status: 1, modifiedAt: '2026-11-25T10:00:00Z' }],
            },
          }));
        } else if (msg.method === 'fetchTurns') {
          clientApi.sendText(JSON.stringify({
            jsonrpc: '2.0',
            method: 'action',
            params: {
              channel: msg.params.channel,
              action: {
                type: 'chat/turnsLoaded',
                turns: [{ id: 'older-turn' }],
                turnsNextCursor: undefined,
              },
            },
          }));
          clientApi.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {},
          }));
        }
      };
    },
  });

  await new Promise((resolve) => server.listen(pipePath, resolve));
  try {
    // 1. Wrong token -> rejected with HTTP 403, secret never leaked
    const badEp = {
      schemaVersion: 2,
      type: 'editor',
      pid: process.pid,
      instanceId: 'mock',
      protocolVersion: '1.2.0',
      connectionToken: 'WRONG_TOKEN_NEVER_LEAK',
      endpoint: { type: 'socket', path: pipePath },
    };
    await assert.rejects(
      () => PipeWebSocket.connect(badEp),
      (err) => {
        assert.match(err.message, /403/);
        assert.ok(!err.message.includes('WRONG_TOKEN_NEVER_LEAK'));
        return true;
      }
    );

    // 2. Valid token -> initialize (fragmented), ping/pong, >64KB payload
    const goodEp = { ...badEp, connectionToken: SECRET };
    const client = await AhpClient.connect(goodEp);
    try {
      assert.equal(client.initResult.protocolVersion, '1.2.0');
      assert.equal(client.getProviderModels('copilotcli')[0].id, 'claude-haiku-4.5');
      const sessions = await client.listSessions();
      assert.equal(sessions.length, 1);
      assert.ok(sessions[0].title.startsWith('中文测试-'));
      assert.equal(sessions[0].title.length, 70005);
      const turnPage = await client.fetchTurns('ahp-chat:/paged', 'cursor-1');
      assert.equal(turnPage.type, 'chat/turnsLoaded');
      assert.equal(turnPage.turns[0].id, 'older-turn');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(pongReceived, 'hb');
    } finally {
      client.close();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fetchChatTurnWindow follows AHP cursors, deduplicates pages, and fails closed on cursor loops/errors', async () => {
  const calls = [];
  const pages = new Map([
    ['c3', { turns: [{ id: 't6' }, { id: 't7' }], turnsNextCursor: 'c2' }],
    ['c2', { turns: [{ id: 't4' }, { id: 't5' }], turnsNextCursor: 'c1' }],
    ['c1', { turns: [{ id: 't1' }, { id: 't2' }, { id: 't3' }, { id: 't4' }] }],
  ]);
  const hydrated = await fetchChatTurnWindow(
    {
      async fetchTurns(channel, cursor) {
        calls.push([channel, cursor]);
        return pages.get(cursor);
      },
    },
    'ahp-chat:/paged',
    { turns: [{ id: 't8' }], turnsNextCursor: 'c3' },
    8,
  );
  assert.deepEqual(hydrated.state.turns.map((turn) => turn.id), [
    't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8',
  ]);
  assert.equal(hydrated.historyHasMore, false);
  assert.equal(hydrated.historyLoadError, null);
  assert.equal(hydrated.fetchedPages, 3);
  assert.equal(hydrated.knownTurnCount, 8);
  assert.deepEqual(calls, [
    ['ahp-chat:/paged', 'c3'],
    ['ahp-chat:/paged', 'c2'],
    ['ahp-chat:/paged', 'c1'],
  ]);

  const oversizedWindow = await fetchChatTurnWindow(
    { async fetchTurns() { throw new Error('must not fetch'); } },
    'ahp-chat:/oversized',
    { turns: Array.from({ length: 10 }, (_, index) => ({ id: `t${index + 1}` })) },
    8,
  );
  assert.equal(oversizedWindow.knownTurnCount, 10);
  assert.equal(oversizedWindow.historyHasMore, true);
  assert.deepEqual(
    oversizedWindow.state.turns.map((turn) => turn.id),
    ['t3', 't4', 't5', 't6', 't7', 't8', 't9', 't10'],
  );

  const loop = await fetchChatTurnWindow(
    {
      async fetchTurns() {
        return { turns: [{ id: 'older' }], turnsNextCursor: 'same' };
      },
    },
    'ahp-chat:/loop',
    { turns: [{ id: 'latest' }], turnsNextCursor: 'same' },
    8,
  );
  assert.equal(loop.historyHasMore, true);
  assert.equal(loop.historyLoadError, 'AHP_HISTORY_CURSOR_LOOP');
  assert.deepEqual(loop.state.turns.map((turn) => turn.id), ['older', 'latest']);

  const failed = await fetchChatTurnWindow(
    {
      async fetchTurns() {
        throw Object.assign(new Error('timeout'), { code: 'AHP_TURN_PAGE_TIMEOUT' });
      },
    },
    'ahp-chat:/failed',
    { turns: [{ id: 'latest' }], turnsNextCursor: 'c' },
    8,
  );
  assert.equal(failed.historyHasMore, true);
  assert.equal(failed.historyLoadError, 'AHP_TURN_PAGE_TIMEOUT');
  assert.equal(failed.state.turns.length, 1);
});

// ─── 7. Version drift refusal + `vsc new` folder safety + `vsc send` guard ──

test('CLI refuses `new` on nonexistent folder and refuses `new`/`send` on unknown protocol version', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-drift-'));
  const entriesDir = path.join(tmp, 'entries');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  try {
    // 1. Nonexistent folder refused before connecting (and NOT created!)
    const missingDir = path.join(tmp, 'does-not-exist');
    const io1 = captureIo();
    const rc1 = await runCli(['new', '--cwd', missingDir, '--prompt', 'hi', '--model', 'claude-haiku-4.5'], io1);
    assert.equal(rc1, 1);
    assert.match(io1.getErr(), /does not exist/);
    assert.equal(fs.existsSync(missingDir), false);

    // 2. Unknown protocol version 1.9.0 -> `new` refused
    const existingDir = path.join(tmp, 'existing-dir');
    fs.mkdirSync(existingDir);
    const futurePipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\vsc-bridge-future-${crypto.randomUUID()}`
      : path.join(tmp, 'future.sock');
    let futureConnections = 0;
    const futureServer = net.createServer((socket) => {
      futureConnections += 1;
      socket.destroy();
    });
    await new Promise((resolve) => futureServer.listen(futurePipePath, resolve));
    try {
      fs.writeFileSync(path.join(entriesDir, 'future.json'), JSON.stringify({
        schemaVersion: 2,
        type: 'editor',
        pid: process.pid,
        instanceId: 'future-1',
        protocolVersion: '1.9.0',
        connectionToken: 'tok',
        endpoint: { type: 'socket', path: futurePipePath },
      }));

      const io2 = captureIo();
      const rc2 = await runCli(['new', '--cwd', existingDir, '--prompt', 'hi', '--model', 'claude-haiku-4.5'], io2);
      assert.equal(rc2, 1);
      assert.match(io2.getErr(), /Refused write command.*1\.9\.0/);

      const ioSend = captureIo();
      const rcSend = await runCli(['send', 'aaaa1111', '--prompt', 'hi', '--model', 'claude-haiku-4.5'], ioSend);
      assert.equal(rcSend, 1);
      assert.match(ioSend.getErr(), /Refused write command.*1\.9\.0/);
      assert.equal(futureConnections, 0, 'version checks must reject writes before connecting');
    } finally {
      await new Promise((resolve) => futureServer.close(resolve));
    }

    // 3. `send` refused while a turn is active on a mock AHP 1.2.0 server
    const pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\vsc-bridge-send-${crypto.randomUUID()}`
      : path.join(tmp, 'send.sock');
    fs.rmSync(path.join(entriesDir, 'future.json'));
    fs.writeFileSync(path.join(entriesDir, 'live.json'), JSON.stringify({
      schemaVersion: 2,
      type: 'editor',
      pid: process.pid,
      instanceId: 'live-1',
      protocolVersion: '1.2.0',
      connectionToken: 'tok-live',
      endpoint: { type: 'socket', path: pipePath },
    }));

    const server = createMockWsServer({
      expectedToken: 'tok-live',
      onClient: (api) => {
        api.onText = (text) => {
          const msg = JSON.parse(text);
          if (msg.method === 'initialize') {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '1.2.0',
                serverSeq: 1,
                snapshots: [{
                  resource: ROOT_CHANNEL,
                  fromSeq: 1,
                  state: { agents: [{ provider: 'copilotcli', models: [{ id: 'claude-haiku-4.5', name: 'Haiku 4.5' }] }] },
                }],
              },
            }));
          } else if (msg.method === 'listSessions') {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                items: [{
                  resource: 'ahp-session:/aaaa1111-0000-0000-0000-000000000001',
                  defaultChat: 'ahp-chat:/bbbb1111-0000-0000-0000-000000000001',
                  provider: 'copilotcli',
                  title: 'Active test chat',
                  status: SessionStatus.InProgress,
                  modifiedAt: '2026-11-25T10:00:00Z',
                  chats: [{ resource: 'ahp-chat:/bbbb1111-0000-0000-0000-000000000001', title: 'Active test chat', status: SessionStatus.InProgress }],
                }],
              },
            }));
          } else if (msg.method === 'subscribe') {
            if (msg.params.channel.startsWith('ahp-session:')) {
              api.sendText(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  snapshot: {
                    resource: msg.params.channel,
                    fromSeq: 1,
                    state: {
                      title: 'Active test chat',
                      status: SessionStatus.InProgress,
                      defaultChat: 'ahp-chat:/bbbb1111-0000-0000-0000-000000000001',
                      chats: [{ resource: 'ahp-chat:/bbbb1111-0000-0000-0000-000000000001', title: 'Active test chat', status: SessionStatus.InProgress }],
                    },
                  },
                },
              }));
            } else {
              api.sendText(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  snapshot: {
                    resource: msg.params.channel,
                    fromSeq: 1,
                    state: {
                      status: SessionStatus.InProgress,
                      turns: [],
                      activeTurn: { id: 't1', startedAt: '2026-11-25T10:00:00Z', message: { text: 'working' }, responseParts: [] },
                    },
                  },
                },
              }));
            }
          }
        };
      },
    });

    await new Promise((r) => server.listen(pipePath, r));
    try {
      const io3 = captureIo();
      const rc3 = await runCli(['send', 'aaaa1111', '--prompt', 'next step', '--model', 'claude-haiku-4.5'], io3);
      assert.equal(rc3, 1);
      assert.match(io3.getErr(), /turn is currently running/i);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 8. REF resolution tests ────────────────────────────────────────────────

test('resolveSessionRef resolves URI, last-ls index, ID prefix, title fragment, and reports ambiguity', () => {
  const sessions = [
    {
      resource: 'ahp-session:/1111aaaa-0000-0000-0000-000000000001',
      defaultChat: 'ahp-chat:/c1111111-0000-0000-0000-000000000001',
      title: '终端编码显示排查',
      status: 40,
      chats: [{ resource: 'ahp-chat:/c1111111-0000-0000-0000-000000000001' }],
    },
    {
      resource: 'ahp-session:/2222bbbb-0000-0000-0000-000000000002',
      defaultChat: 'ahp-chat:/c2222222-0000-0000-0000-000000000002',
      title: '音频模块静默启动',
      status: 33,
      chats: [{ resource: 'ahp-chat:/c2222222-0000-0000-0000-000000000002' }],
    },
    {
      resource: 'ahp-session:/2222cccc-0000-0000-0000-000000000003',
      defaultChat: 'ahp-chat:/c3333333-0000-0000-0000-000000000003',
      title: '音频模块状态同步',
      status: 33,
      chats: [{ resource: 'ahp-chat:/c3333333-0000-0000-0000-000000000003' }],
    },
  ];
  const lastLs = sessions.map((s, i) => ({ index: i + 1, resource: s.resource }));

  assert.equal(resolveSessionRef(sessions[0].resource, sessions, lastLs).session.resource, sessions[0].resource);
  assert.equal(resolveSessionRef('2', sessions, lastLs).session.resource, sessions[1].resource);
  assert.equal(resolveSessionRef('1111aaaa', sessions, lastLs).session.resource, sessions[0].resource);
  assert.equal(resolveSessionRef('编码显示', sessions, lastLs).session.resource, sessions[0].resource);

  // Ambiguous ID prefix -> lists candidates
  assert.throws(() => resolveSessionRef('2222', sessions, lastLs), /Ambiguous reference[\s\S]*2222bbbb[\s\S]*2222cccc/);
  // Ambiguous title -> lists candidates
  assert.throws(() => resolveSessionRef('音频模块', sessions, lastLs), /Ambiguous title[\s\S]*音频模块静默[\s\S]*音频模块状态/);
});

// ─── 9. Formatting & CJK width & push privacy tests ─────────────────────────

test('phone-width formatting handles CJK titles, turns, tail events, and status-only pushes', () => {
  assert.equal(displayWidth('中文ab'), 6);
  assert.equal(displayWidth(truncateWidth('这是一个非常长的中文标题测试', 10)) <= 10, true);
  assert.ok(truncateWidth('这是一个非常长的中文标题测试', 10).endsWith('…'));

  const now = Date.parse('2026-11-25T12:00:00Z');
  assert.equal(formatRelativeTime('2026-11-25T11:57:00Z', now), '3m');
  assert.equal(formatRelativeTime('2026-11-25T10:00:00Z', now), '2h');
  assert.equal(formatRelativeTime('2026-11-20T12:00:00Z', now), '5d');

  const lsOut = formatSessionList([
    {
      resource: 'ahp-session:/1',
      title: '终端编码显示排查',
      status: 40,
      modifiedAt: '2026-11-25T11:57:00Z',
      workingDirectories: ['file:///d%3A/Projects/demo/paseo-vscode-bridge'],
    },
  ], { width: 48, nowMs: now });
  assert.match(lsOut, /^ ?1 ● 终端编码显示排查\n\s+running · 3m ago · paseo-vscode-bridge$/m);
  for (const line of lsOut.split('\n')) assert.ok(displayWidth(line) <= 48, line);

  const turn = normalizeAhpTurn({
    id: 't1',
    message: { text: '检查配置', model: { id: 'claude-haiku-4.5' } },
    responseParts: [
      { kind: 'toolCall', toolCall: { toolCallId: 'tc1', toolName: 'read_file', toolInput: '{"path":"PLAN.md"}', status: 'completed' } },
      { kind: 'markdown', content: '已完成检查，一切正常。' },
    ],
    state: 'complete',
  });
  const detailOut = formatSessionDetail({
    resource: 'ahp-session:/1',
    title: '中文测试对话',
    status: 33,
    model: 'claude-haiku-4.5',
    folder: 'C:\\demo',
    modifiedAt: '2026-11-25T11:57:00Z',
    turns: [turn],
  }, { nowMs: now });
  assert.match(detailOut, /^▶ 检查配置$/m);
  assert.match(detailOut, /· read_file  PLAN\.md/);
  assert.match(detailOut, /已完成检查，一切正常。/);
  assert.doesNotMatch(detailOut, /\x1b\[/);

  const tailLine = formatTailAction({ action: { type: ActionType.ChatTurnComplete, duration: 2400 } });
  assert.match(tailLine, /✓ turn complete \(2\.4s\)/);

  const pushLine = formatPushStatusLine('中文标题\n不要换行', 'done');
  assert.equal(pushLine, '中文标题 不要换行 — done');
  assert.equal(
    formatPushNotificationPrefix('【VS Code】', '3efa201e-abcd'),
    '【VS Code · #3efa201e】',
  );
  assert.equal(
    formatPushNotificationPrefix('任务', '3efa201e-abcd'),
    '任务 · #3efa201e',
  );
});

test('ls adapts to width, puts active chats first, and colours only when enabled', () => {
  const now = Date.parse('2026-11-25T12:00:00Z');
  const sessions = [
    { resource: 'ahp-session:/a', title: 'Old idle chat', status: 33, modifiedAt: '2026-11-25T09:00:00Z', workingDirectories: ['file:///c%3A/w/alpha'] },
    { resource: 'ahp-session:/b', title: '很长的中文标题需要在窄屏上被截断而不是换行显示出来', status: 8, modifiedAt: '2026-11-25T11:00:00Z', workingDirectories: [] },
    { resource: 'ahp-session:/c', title: 'Needs approval', status: 24, modifiedAt: '2026-11-25T08:00:00Z', workingDirectories: ['file:///c%3A/w/beta'] },
  ];
  const ordered = orderSessionsForList(sessions);
  assert.deepEqual(ordered.map((s) => s.resource), ['ahp-session:/c', 'ahp-session:/b', 'ahp-session:/a']);

  const narrow = formatSessionList(ordered, { width: 48, nowMs: now });
  assert.match(narrow, /needs input · 4h ago · beta/);
  assert.match(narrow, /running · 1h ago · no folder/);
  assert.match(narrow, /\n\n.*Old idle chat/, 'blank line separates active chats');
  for (const line of narrow.split('\n')) assert.ok(displayWidth(line) <= 48, line);

  const wide = formatSessionList(ordered, { width: 80, nowMs: now });
  assert.match(wide, /○ idle\s+3h\s+Old idle chat\s+alpha/);
  assert.equal(wide.split('\n').filter((l) => l.includes('Old idle chat')).length, 1);
  for (const line of wide.split('\n')) assert.ok(displayWidth(line) <= 80, line);

  const pinOrdering = [
    { resource: 'ahp-session:/pinned-old', title: 'Pinned old', status: 33, isPinned: true },
    { resource: 'ahp-session:/running-new', title: 'Running new', status: 8, isPinned: false },
    { resource: 'ahp-session:/input-old', title: 'Input old', status: 24, isPinned: false },
  ];
  assert.deepEqual(
    orderSessionsForList(pinOrdering).map((s) => s.resource),
    ['ahp-session:/input-old', 'ahp-session:/pinned-old', 'ahp-session:/running-new'],
    'CLI default retains explicit pin priority',
  );
  assert.deepEqual(
    orderSessionsForList(pinOrdering, { prioritizePinned: false }).map((s) => s.resource),
    ['ahp-session:/input-old', 'ahp-session:/running-new', 'ahp-session:/pinned-old'],
    'plugin mode must not promote pinned sessions above newer running/recent rows',
  );
  const metadataOnlyRecency = [
    {
      resource: 'ahp-session:/shutdown-old',
      title: 'Old shutdown',
      status: 33,
      isPinned: true,
      modifiedAt: '2026-11-25T12:00:00Z',
      contentActivityAt: '2026-11-20T12:00:00Z',
    },
    {
      resource: 'ahp-session:/real-newer',
      title: 'New real turn',
      status: 33,
      modifiedAt: '2026-11-25T11:00:00Z',
      contentActivityAt: '2026-11-22T12:00:00Z',
    },
  ];
  assert.deepEqual(
    orderSessionsForList(metadataOnlyRecency, { prioritizePinned: false }).map((s) => s.resource),
    ['ahp-session:/real-newer', 'ahp-session:/shutdown-old'],
    'SDK resume/shutdown metadata must not move an old idle chat above a newer real turn',
  );

  assert.doesNotMatch(narrow, /\x1b\[/);
  const coloured = formatSessionList(ordered, { width: 48, nowMs: now, style: createStyle(true) });
  assert.match(coloured, /\x1b\[33m!/);
  assert.equal(displayWidth(coloured.split('\n')[1]), displayWidth(narrow.split('\n')[1]));

  assert.equal(shouldUseColor({ isTTY: true }, {}), true);
  assert.equal(shouldUseColor({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(shouldUseColor({ isTTY: false }, {}), false);
  assert.equal(shouldUseColor({ isTTY: false }, { FORCE_COLOR: '1' }), true);
  assert.equal(terminalWidth({ columns: 200 }), 120);
  assert.equal(terminalWidth({}), 48);
  assert.equal(terminalWidth({ columns: 200 }, 60), 60);

  const path = truncateStartWidth('D:\\Projects\\demo\\测试目录\\project', 16);
  assert.ok(path.startsWith('…') && path.endsWith('project'));
  assert.ok(displayWidth(path) <= 16);
});

test('show caps long prompts and collapses long tool-call runs unless verbose', () => {
  const now = Date.parse('2026-11-25T12:00:00Z');
  const prompt = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
  const responseParts = Array.from({ length: 9 }, (_, i) => ({
    kind: 'toolCall',
    toolCall: { toolCallId: `tc${i}`, toolName: `tool_${i}`, toolInput: '{}', status: 'completed' },
  }));
  const turn = normalizeAhpTurn({ id: 't1', message: { text: prompt }, responseParts, state: 'complete' });
  const session = { resource: 'ahp-session:/1', title: 'T', status: 33, modifiedAt: '2026-11-25T11:57:00Z', turns: [turn] };

  const short = formatSessionDetail(session, { nowMs: now });
  assert.match(short, /^folder no folder$/m);
  assert.match(short, /… 14 more lines \(-v shows all\)/);
  assert.doesNotMatch(short, /line 7\b/);
  assert.match(short, /… 4 earlier tool calls/);
  assert.doesNotMatch(short, /tool_0\b/);
  assert.match(short, /tool_8/);

  const full = formatSessionDetail(session, { nowMs: now, allText: true });
  assert.match(full, /line 20/);
  assert.match(full, /tool_0\b/);
});

// ─── 10. Read-only store fallback test (SQLite + events.jsonl) ──────────────

test('store.mjs reads agent-host.db read-only and parses events.jsonl with Chinese text', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-store-'));
  try {
    const dbPath = path.join(tmp, 'agent-host.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE chats_v2 (
        chat_uri TEXT,
        owner_session_uri TEXT,
        chat_order INTEGER,
        parent_chat TEXT,
        provider_data TEXT,
        tombstoned INTEGER
      );
    `);
    db.prepare(
      'INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?)'
    ).run(
      'ahp-chat://subagent/default/review',
      'copilotcli:/12345678-1111-2222-3333-444455556666',
      0,
      'ahp-chat://default/abc',
      null,
      0
    );
    db.prepare(
      'INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?, ?)'
    ).run(
      'ahp-chat://default/abc',
      'copilotcli:/12345678-1111-2222-3333-444455556666',
      0,
      null,
      JSON.stringify({ sdkSessionId: 'sdk-abc-1', model: { id: 'claude-haiku-4.5' } }),
      0
    );
    db.close();

    const rows = await lookupSessionChatsReadOnly('ahp-session:/12345678-1111-2222-3333-444455556666', { dbPath });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].sdkSessionId, 'sdk-abc-1');
    assert.equal(rows[0].modelId, 'claude-haiku-4.5');
    assert.equal(
      selectSessionChatRowForTranscript(
        rows,
        'ahp-chat:/ccc11111-0000-0000-0000-000000000099',
        'ahp-chat:/ccc11111-0000-0000-0000-000000000099',
      )?.sdkSessionId,
      'sdk-abc-1',
      'scheme/canonical chat ID drift must still select the default SDK-backed row',
    );

    const sdkDir = path.join(tmp, 'session-state', 'sdk-abc-1');
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(path.join(sdkDir, 'events.jsonl'), [
      JSON.stringify({ type: 'session.start', data: { selectedModel: 'claude-haiku-4.5', context: { cwd: 'C:\\demo' } } }),
      JSON.stringify({ type: 'user.message', id: 'u1', data: { content: '请只回复 OK' } }),
      JSON.stringify({ type: 'assistant.message', data: { toolRequests: [{ toolCallId: 't1', name: 'view', arguments: { path: 'README.md' } }], content: '' } }),
      JSON.stringify({ type: 'assistant.message', data: { content: 'OK，中文正常。' } }),
      JSON.stringify({ type: 'assistant.turn_end', data: {} }),
      JSON.stringify({ type: 'user.message', agentId: 'review-child', id: 'sub-u1', data: { content: 'review the patch' } }),
      JSON.stringify({ type: 'assistant.message', agentId: 'review-child', data: { content: 'looks good' } }),
      JSON.stringify({ type: 'assistant.turn_end', agentId: 'review-child', data: {} }),
    ].join('\n'), 'utf8');

    const transcript = readSdkTranscript('sdk-abc-1', { stateDir: path.join(tmp, 'session-state'), maxTurns: 5 });
    assert.equal(transcript.model, 'claude-haiku-4.5');
    assert.equal(transcript.turns.length, 1);
    assert.equal(transcript.turns[0].userText, '请只回复 OK');
    assert.equal(transcript.turns[0].toolCalls[0].name, 'view');
    assert.equal(transcript.turns[0].toolCalls[0].arg, 'README.md');
    assert.equal(transcript.turns[0].assistantParts.join(''), 'OK，中文正常。');
    assert.equal(
      transcript.totalTurns,
      1,
      'subagent SDK turns must not leak into the parent chat transcript fallback',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── 11. Interactive input answering, tool confirmations & workspaceless ────

test('buildInputAnswerEntry, buildInputCompletedAction, and buildToolCallConfirmAction build valid AHP payloads', () => {
  const singleQ = {
    id: 'answer',
    kind: 'single-select',
    options: [
      { id: 'pg', label: 'PostgreSQL' },
      { id: 'sqlite', label: 'SQLite' },
    ],
    allowFreeformInput: true,
  };
  assert.deepEqual(buildInputAnswerEntry(singleQ, 'PostgreSQL'), {
    state: 'submitted',
    value: { kind: 'selected', value: 'pg' },
  });
  assert.deepEqual(buildInputAnswerEntry(singleQ, { freeform: 'MySQL 自定义' }), {
    state: 'submitted',
    value: { kind: 'text', value: 'MySQL 自定义' },
  });
  assert.deepEqual(buildInputAnswerEntry(singleQ, { selected: 'pg', freeform: 'with pgvector' }), {
    state: 'submitted',
    value: { kind: 'selected', value: 'pg', freeformValues: ['with pgvector'] },
  });

  const strictQ = { ...singleQ, allowFreeformInput: false };
  assert.throws(() => buildInputAnswerEntry(strictQ, 'MySQL'), /not valid|not allowed/i);

  const multiQ = {
    id: 'langs',
    kind: 'multi-select',
    options: [{ id: 'ts', label: 'TypeScript' }, { id: 'py', label: 'Python' }],
    allowFreeformInput: true,
  };
  assert.deepEqual(buildInputAnswerEntry(multiQ, { selectedMany: ['TypeScript'], freeform: 'Rust' }), {
    state: 'submitted',
    value: { kind: 'selected-many', value: ['ts'], freeformValues: ['Rust'] },
  });

  assert.deepEqual(buildInputAnswerEntry({ id: 'ok', kind: 'boolean' }, '是'), {
    state: 'submitted',
    value: { kind: 'boolean', value: true },
  });
  assert.deepEqual(buildInputAnswerEntry({ id: 'ok', kind: 'boolean' }, '  '), {
    state: 'skipped',
  });
  assert.deepEqual(buildInputAnswerEntry({ id: 'cnt', kind: 'integer' }, '42'), {
    state: 'submitted',
    value: { kind: 'number', value: 42 },
  });
  assert.deepEqual(buildInputAnswerEntry({ id: 'cnt', kind: 'integer' }, ''), {
    state: 'skipped',
  });
  assert.deepEqual(buildInputAnswerEntry({ id: 'flt', kind: 'number' }, '   '), {
    state: 'skipped',
  });
  assert.throws(() => buildInputAnswerEntry({ id: 'cnt', kind: 'integer' }, '3.14'), /integer/i);

  const multiNoFreeform = {
    id: 'tags',
    kind: 'multi-select',
    options: [{ id: 'a', label: 'A' }],
  };
  assert.throws(() => buildInputAnswerEntry(multiNoFreeform, { freeform: 'custom' }), /not allowed|Freeform/i);

  const completed = buildInputCompletedAction({
    requestId: 'req-1',
    response: 'accept',
    answers: { answer: { state: 'submitted', value: { kind: 'selected', value: 'pg' } } },
  });
  assert.equal(completed.type, ActionType.ChatInputCompleted);
  assert.equal(completed._meta[INPUT_RESPONSE_SOURCE_META_KEY], 'human_response');

  const approveAct = buildToolCallConfirmAction({
    turnId: 't-1',
    toolCallId: 'tc-1',
    approved: true,
  });
  assert.equal(approveAct.type, ActionType.ChatToolCallConfirmed);
  assert.equal(approveAct.approved, true);
  assert.equal(approveAct.confirmed, 'user-action');
  assert.equal(approveAct._meta[PERMISSION_DECISION_SOURCE_META_KEY], 'human_response');

  const denyAct = buildToolCallConfirmAction({
    turnId: 't-1',
    toolCallId: 'tc-1',
    approved: false,
    reasonMessage: 'Not now',
  });
  assert.equal(denyAct.type, ActionType.ChatToolCallConfirmed);
  assert.equal(denyAct.approved, false);
  assert.equal(denyAct.reason, 'denied');
  assert.equal(denyAct.reasonMessage, 'Not now');

  const resApprove = buildToolCallConfirmAction({
    turnId: 't-1',
    toolCallId: 'tc-2',
    approved: true,
    isResultConfirmation: true,
  });
  assert.equal(resApprove.type, ActionType.ChatToolCallResultConfirmed);
  assert.equal(resApprove.approved, true);
});

test('CLI supports workspaceless `vsc new`, `vsc answer`, and `vsc approve`/`vsc deny` over AHP', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-interact-'));
  const entriesDir = path.join(tmp, 'entries');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ defaultModel: 'claude-haiku-4.5' }));

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\vsc-bridge-interact-${crypto.randomUUID()}`
    : path.join(tmp, 'interact.sock');
  const token = 'tok-interact';
  fs.writeFileSync(path.join(entriesDir, 'ep.json'), JSON.stringify({
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'interact-1',
    protocolVersion: '1.2.0',
    connectionToken: token,
    endpoint: { type: 'socket', path: pipePath },
  }));

  const createSessionCalls = [];
  const dispatchedActions = [];
  let clientId = '';

  const server = createMockWsServer({
    expectedToken: token,
    onClient: (api) => {
      api.onText = (text) => {
        const msg = JSON.parse(text);
        if (msg.method === 'initialize') {
          clientId = msg.params.clientId;
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '1.2.0',
              serverSeq: 1,
              snapshots: [{
                resource: ROOT_CHANNEL,
                fromSeq: 1,
                state: { agents: [{ provider: 'copilotcli', models: [{ id: 'claude-haiku-4.5', name: 'Haiku 4.5' }] }] },
              }],
            },
          }));
        } else if (msg.method === 'createSession') {
          createSessionCalls.push(msg.params);
          api.sendText(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        } else if (msg.method === 'createChat') {
          api.sendText(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        } else if (msg.method === 'listSessions') {
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              items: [{
                resource: 'ahp-session:/99990001-0000-0000-0000-000000000001',
                defaultChat: 'ahp-chat:/88880001-0000-0000-0000-000000000001',
                provider: 'copilotcli',
                title: '待回答与确认测试',
                status: SessionStatus.InputNeeded,
                modifiedAt: '2026-11-25T12:00:00Z',
                chats: [{ resource: 'ahp-chat:/88880001-0000-0000-0000-000000000001', title: '默认', status: SessionStatus.InputNeeded }],
              }],
            },
          }));
        } else if (msg.method === 'subscribe') {
          if (msg.params.channel.startsWith('ahp-session:')) {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: msg.params.channel,
                  fromSeq: 1,
                  state: {
                    title: '待回答与确认测试',
                    status: SessionStatus.InputNeeded,
                    defaultChat: 'ahp-chat:/88880001-0000-0000-0000-000000000001',
                    chats: [{ resource: 'ahp-chat:/88880001-0000-0000-0000-000000000001', title: '默认', status: SessionStatus.InputNeeded }],
                    inputNeeded: [
                      {
                        id: 'in-1',
                        kind: 'chatInput',
                        chat: 'ahp-chat:/88880001-0000-0000-0000-000000000001',
                        request: {
                          id: 'req-ask-1',
                          questions: [{
                            id: 'answer',
                            kind: 'single-select',
                            message: '选哪一个颜色？',
                            required: true,
                            allowFreeformInput: true,
                            options: [{ id: '蓝色', label: '蓝色' }, { id: '绿色', label: '绿色' }],
                          }],
                        },
                      },
                      {
                        id: 'in-2',
                        kind: 'toolConfirmation',
                        chat: 'ahp-chat:/88880001-0000-0000-0000-000000000001',
                        turnId: 'turn-7',
                        toolCall: {
                          toolCallId: 'tc-shell-1',
                          toolName: 'run_in_terminal',
                          displayName: '运行命令',
                          status: 'pending-confirmation',
                          confirmationTitle: '允许运行 echo hello？',
                          toolInput: '{"command":"echo hello"}',
                          options: [
                            { id: 'allow-once', label: '允许本次' },
                            { id: 'allow-session', label: '本会话允许' },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            }));
          } else {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: msg.params.channel,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InputNeeded,
                    turns: [],
                    activeTurn: { id: 'turn-7', startedAt: '2026-11-25T12:00:00Z', message: { text: 'test' }, responseParts: [] },
                  },
                },
              },
            }));
          }
        } else if (msg.method === 'dispatchAction') {
          dispatchedActions.push(msg.params);
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            method: 'action',
            params: {
              channel: msg.params.channel,
              seq: 2,
              origin: { clientId, clientSeq: msg.params.clientSeq },
              action: msg.params.action,
            },
          }));
        }
      };
    },
  });

  await new Promise((r) => server.listen(pipePath, r));
  try {
    // 1. Workspaceless `vsc new` (no --cwd) omits workingDirectories on the wire
    const ioNew = captureIo();
    const rcNew = await runCli(['new', '--no-folder', '--prompt', 'hi', '--json'], ioNew);
    assert.equal(rcNew, 0, ioNew.getErr());
    const newJson = JSON.parse(ioNew.getOut());
    assert.equal(newJson.workspaceless, true);
    assert.equal(newJson.folder, '(workspaceless)');
    assert.equal(createSessionCalls.length, 1);
    assert.equal('workingDirectories' in createSessionCalls[0], false);
    assert.equal('config' in createSessionCalls[0], false);

    // 2. Implicit linked-worktree paths resolve to the primary checkout, but an
    // explicit opt-in preserves the worktree.
    const primary = path.join(tmp, 'repo');
    const linked = path.join(tmp, 'repo.worktrees', 'feature-phone');
    const gitMeta = path.join(primary, '.git', 'worktrees', 'feature-phone');
    fs.mkdirSync(gitMeta, { recursive: true });
    fs.mkdirSync(linked, { recursive: true });
    fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${gitMeta}\n`, 'utf8');

    const ioLinked = captureIo();
    const rcLinked = await runCli([
      'new',
      '--cwd',
      linked,
      '--prompt',
      'linked implicit',
      '--json',
    ], ioLinked);
    assert.equal(rcLinked, 0, ioLinked.getErr());
    assert.equal(path.resolve(JSON.parse(ioLinked.getOut()).folder), path.resolve(primary));
    assert.deepEqual(
      createSessionCalls[1].workingDirectories,
      [fsPathToVscodeUri(primary)],
    );
    assert.deepEqual(createSessionCalls[1].config, { isolation: 'folder' });

    const ioExplicit = captureIo();
    const rcExplicit = await runCli([
      'new',
      '--cwd',
      linked,
      '--allow-worktree',
      '--prompt',
      'linked explicit',
      '--json',
    ], ioExplicit);
    assert.equal(rcExplicit, 0, ioExplicit.getErr());
    assert.equal(path.resolve(JSON.parse(ioExplicit.getOut()).folder), path.resolve(linked));
    assert.deepEqual(
      createSessionCalls[2].workingDirectories,
      [fsPathToVscodeUri(linked)],
    );

    const orphan = path.join(tmp, 'orphan-worktree');
    fs.mkdirSync(orphan);
    fs.writeFileSync(
      path.join(orphan, '.git'),
      `gitdir: ${path.join(tmp, 'missing-primary', '.git', 'worktrees', 'orphan')}\n`,
      'utf8',
    );
    const ioOrphan = captureIo();
    const rcOrphan = await runCli([
      'new',
      '--cwd',
      orphan,
      '--prompt',
      'must not guess',
      '--json',
    ], ioOrphan);
    assert.equal(rcOrphan, 1);
    assert.match(ioOrphan.getErr(), /primary checkout is unavailable/);
    assert.equal(createSessionCalls.length, 3, "unresolved implicit worktrees must never reach Agent Host");

    // 3. Combining --cwd and --no-folder is refused
    const ioBad = captureIo();
    const rcBad = await runCli(['new', '--cwd', tmp, '--no-folder', '--prompt', 'hi'], ioBad);
    assert.equal(rcBad, 1);
    assert.match(ioBad.getErr(), /Cannot combine/);

    // 4. `vsc show` renders pending question options and tool confirmation hints
    const ioShow = captureIo();
    const rcShow = await runCli(['show', '99990001'], ioShow);
    assert.equal(rcShow, 0, ioShow.getErr());
    assert.match(ioShow.getOut(), /选哪一个颜色/);
    assert.match(ioShow.getOut(), /1\. 蓝色/);
    assert.match(ioShow.getOut(), /vsc answer/);
    assert.match(ioShow.getOut(), /vsc approve/);
    assert.match(ioShow.getOut(), /allow-once/);

    // 3b. `vsc help deny` works
    const ioHelpDeny = captureIo();
    assert.equal(await runCli(['help', 'deny'], ioHelpDeny), 0);
    assert.match(ioHelpDeny.getOut(), /vsc deny/);

    // 4. `vsc answer` dispatches chat/inputCompleted on the chat channel
    const ioAns = captureIo();
    const rcAns = await runCli(['answer', '99990001', '蓝色', '--json'], ioAns);
    assert.equal(rcAns, 0, ioAns.getErr());
    const ansAct = dispatchedActions.find((d) => d.action.type === ActionType.ChatInputCompleted);
    assert.ok(ansAct);
    assert.equal(ansAct.channel, 'ahp-chat:/88880001-0000-0000-0000-000000000001');
    assert.equal(ansAct.action.requestId, 'req-ask-1');
    assert.equal(ansAct.action.response, 'accept');
    assert.deepEqual(ansAct.action.answers.answer, { state: 'submitted', value: { kind: 'selected', value: '蓝色' } });

    // 5. `vsc approve` and `vsc deny` dispatch chat/toolCallConfirmed
    const ioApp = captureIo();
    const rcApp = await runCli(['approve', '99990001', '--json'], ioApp);
    assert.equal(rcApp, 0, ioApp.getErr());
    const appAct = dispatchedActions.find((d) => d.action.type === ActionType.ChatToolCallConfirmed && d.action.approved === true);
    assert.ok(appAct);
    assert.equal(appAct.action.toolCallId, 'tc-shell-1');
    assert.equal(appAct.action.confirmed, 'user-action');

    const ioDeny = captureIo();
    const rcDeny = await runCli(['deny', '99990001', '--reason', '稍后再试', '--json'], ioDeny);
    assert.equal(rcDeny, 0, ioDeny.getErr());
    const denyAct = dispatchedActions.find((d) => d.action.type === ActionType.ChatToolCallConfirmed && d.action.approved === false);
    assert.ok(denyAct);
    assert.equal(denyAct.action.reason, 'denied');
    assert.equal(denyAct.action.reasonMessage, '稍后再试');
  } finally {
    await new Promise((r) => server.close(r));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AhpClient.dispatchActionAndWait rejects promptly when the socket closes before ack', async () => {
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\vsc-bridge-drop-${crypto.randomUUID()}`
    : path.join(os.tmpdir(), `vsc-bridge-drop-${crypto.randomUUID()}.sock`);
  const token = 'tok-drop';
  const server = createMockWsServer({
    expectedToken: token,
    onClient: (api) => {
      api.onText = (text) => {
        const msg = JSON.parse(text);
        if (msg.method === 'initialize') {
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '1.2.0', serverSeq: 1, snapshots: [] },
          }));
        } else if (msg.method === 'dispatchAction') {
          // Drop connection immediately without echoing action ack
          setTimeout(() => api.close(), 15);
        }
      };
    },
  });
  await new Promise((r) => server.listen(pipePath, r));
  try {
    const client = await AhpClient.connect({
      schemaVersion: 2,
      type: 'editor',
      pid: process.pid,
      instanceId: 'drop-1',
      protocolVersion: '1.2.0',
      connectionToken: token,
      endpoint: { type: 'socket', path: pipePath },
    });
    const t0 = Date.now();
    await assert.rejects(
      () => client.dispatchActionAndWait('ahp-chat:/x', { type: ActionType.ChatCancel }, 5000),
      /closed/i,
    );
    assert.ok(Date.now() - t0 < 2000, 'should reject promptly on socket close rather than waiting 5s');
    assert.equal(client.closed, true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ─── 12. Round-2: Default Model, Steer/Queue, Usage, Chat Drafts ────────────

test('DEFAULT_MODEL_ID, pending-message builders, extractTurnUsage, and per-chat draft storage work accurately', () => {
  assert.equal(DEFAULT_MODEL_ID, 'mai-code-2');

  const steerAct = buildPendingMessageSetAction({
    id: 'steer-1',
    kind: 'steering',
    text: '先只看测试文件',
    model: { id: DEFAULT_MODEL_ID },
  });
  assert.equal(steerAct.type, ActionType.ChatPendingMessageSet);
  assert.equal(steerAct.kind, 'steering');
  assert.equal(steerAct.id, 'steer-1');
  assert.equal(steerAct.message.text, '先只看测试文件');

  const rmAct = buildPendingMessageRemovedAction({ id: 'q-1', kind: 'queued' });
  assert.equal(rmAct.type, ActionType.ChatPendingMessageRemoved);
  assert.equal(rmAct.id, 'q-1');
  assert.equal(rmAct.kind, 'queued');

  const reordAct = buildQueuedMessagesReorderedAction({ order: ['q-2', 'q-1'] });
  assert.equal(reordAct.type, ActionType.ChatQueuedMessagesReordered);
  assert.deepEqual(reordAct.order, ['q-2', 'q-1']);

  const relAct = buildActiveClientRemovedAction({ clientId: 'client-hung-1' });
  assert.equal(relAct.type, ActionType.SessionActiveClientRemoved);
  assert.equal(relAct.clientId, 'client-hung-1');

  // Usage extraction: real AHP _meta shape (credits from nanoAiu, token totals, duration, cost)
  const u1 = extractTurnUsage({
    inputTokens: 1200,
    outputTokens: 350,
    cacheReadTokens: 800,
    model: 'claude-opus-4.6',
    _meta: {
      cost: 3,
      'vscode.modelCall': {
        durationMs: 4200,
        outputTokens: 350,
        model: 'claude-opus-4.6',
      },
      copilotUsage: { totalNanoAiu: 1_500_000_000, sessionTotalNanoAiu: 4_500_000_000 },
    },
  });
  assert.ok(u1);
  assert.equal(u1.credits, 1.5);
  assert.equal(u1.sessionCredits, 4.5);
  assert.equal(u1.inputTokens, 1200);
  assert.equal(u1.outputTokens, 350);
  assert.equal(u1.cacheReadTokens, 800);
  assert.equal(u1.cost, 3);
  assert.equal(u1.durationMs, 4200);
  assert.equal(u1.outputTokensPerSecond, 350 / 4.2);
  assert.equal(u1.modelCallCount, 1);

  // BYOK model with _meta.turnTokenTotals array but no copilotUsage credits
  const uByok = extractTurnUsage({
    _meta: {
      turnTokenTotals: [
        { inputTokens: 3000, outputTokens: 500, cachedTokens: 2500 },
        { inputTokens: 2000, outputTokens: 400, cachedTokens: 1500 },
      ],
      'vscode.modelCall': { durationMs: 1850, outputTokens: 900 },
    },
  });
  assert.ok(uByok);
  assert.equal(uByok.credits, null);
  assert.equal(uByok.inputTokens, 5000);
  assert.equal(uByok.outputTokens, 900);
  assert.equal(uByok.cacheReadTokens, 4000);
  assert.equal(uByok.durationMs, 1850);
  assert.ok(
    Math.abs(uByok.outputTokensPerSecond - (900 / 1.85)) < 1e-9,
    'matching modelCall output/duration remain valid with aggregate totals',
  );
  assert.equal(uByok.modelCallCount, null, 'per-model token totals are not a model-call count');

  const topLevelDurationOnly = extractTurnUsage({
    outputTokens: 100,
    durationMs: 2000,
  });
  assert.equal(topLevelDurationOnly.outputTokensPerSecond, undefined, 'unscoped duration must not claim throughput');

  const mismatchedTopLevelTokens = extractTurnUsage({
    outputTokens: 999,
    _meta: {
      turnTokenTotals: [{ outputTokens: 999 }],
      'vscode.modelCall': { durationMs: 2000, outputTokens: 100 },
    },
  });
  assert.equal(mismatchedTopLevelTokens.outputTokensPerSecond, 50, 'rate must use the matching latest model-call pair');

  const mixedUsage = extractTurnUsage({
    model: 'test-gateway/custom-model',
    _meta: {
      copilotUsage: { totalNanoAiu: 1_500_000_000 },
      turnTokenTotals: [
        { model: 'test-gateway/custom-model', inputTokens: 300, outputTokens: 50 },
        { model: 'claude-opus-4.6', inputTokens: 200, outputTokens: 40 },
      ],
    },
  });
  assert.deepEqual(mixedUsage.models, ['test-gateway/custom-model', 'claude-opus-4.6']);
  assert.equal(mixedUsage.credits, 1.5);
  assert.equal(mixedUsage.modelCallCount, null);

  // Turn error & failed toolCall extraction
  const errTurn = normalizeAhpTurn({
    id: 't-err',
    message: { text: '@Gemini do X' },
    responseParts: [
      {
        kind: 'toolCall',
        toolCall: {
          toolCallId: 'tc-search',
          toolName: 'tool_search_tool',
          status: 'completed',
          success: false,
          contributor: { kind: 'client', clientId: '9241dfc6-dead' },
          error: { message: 'Client 9241dfc6-dead disconnected before completing Search tools' },
        },
      },
    ],
    state: 'complete',
    usage: { inputTokens: 500, outputTokens: 50, copilotUsage: { totalNanoAiu: 500_000_000 } },
  });
  assert.equal(errTurn.toolCalls[0].status, 'error');
  assert.equal(errTurn.toolCalls[0].contributorKind, 'client');
  assert.equal(errTurn.toolCalls[0].contributorClientId, '9241dfc6-dead');
  assert.match(errTurn.toolCalls[0].errorMessage, /disconnected/);
  assert.equal(errTurn.usage.credits, 0.5);

  const rendered = formatSessionDetail({
    resource: 'ahp-session:/1',
    title: 'Usage Demo',
    status: 33,
    turns: [errTurn],
    pendingMessages: [{ id: 'q-1', kind: 'queued', text: '排队消息 1', model: null, thinking: null }],
  });
  assert.match(rendered, /0\.5 credits/);
  assert.match(rendered, /queued: 排队消息 1/);

  // Per-chat draft storage
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-chat-drafts-'));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  try {
    assert.equal(readChatDraft('ahp-session:/abc'), null);
    writeChatDraft('ahp-session:/abc', {
      sessionUri: 'ahp-session:/abc',
      prompt: '半截中文草稿',
      model: DEFAULT_MODEL_ID,
      updatedAt: '2026-11-26T09:00:00Z',
    });
    assert.equal(readChatDraft('ahp-session:/abc')?.prompt, '半截中文草稿');
    writeChatDraft('ahp-session:/abc', null);
    assert.equal(readChatDraft('ahp-session:/abc'), null);
  } finally {
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI supports `vsc send --steer/--queue`, `vsc queue ls/edit/rm`, and DEFAULT_MODEL_ID fallback', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-steer-'));
  const entriesDir = path.join(tmp, 'entries');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  // Deliberately leave config with NO defaultModel (only legacy defaultThinking="high") to verify
  // fallback to DEFAULT_MODEL_ID AND graceful drop of unsupported config thinking!
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ defaultThinking: 'high' }));

  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\vsc-bridge-steer-${crypto.randomUUID()}`
    : path.join(tmp, 'steer.sock');
  const token = 'steer-tok';
  fs.writeFileSync(path.join(entriesDir, 'ep.json'), JSON.stringify({
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'steer-1',
    protocolVersion: '1.2.0',
    connectionToken: token,
    endpoint: { type: 'socket', path: pipePath },
  }));

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const dispatched = [];
  const pendingQueued = [];
  let steeringMsg = null;
  let activeModel = { id: DEFAULT_MODEL_ID };
  let activeUsage = null;

  const server = createMockWsServer({
    expectedToken: token,
    onClient: (api) => {
      let clientId = 'c';
      api.onText = (text) => {
        const msg = JSON.parse(text);
        if (msg.method === 'initialize') {
          clientId = msg.params?.clientId || 'c';
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '1.2.0',
              serverSeq: 1,
              snapshots: [{
                resource: ROOT_CHANNEL,
                fromSeq: 1,
                state: {
                  agents: [{
                    provider: 'copilotcli',
                    models: [
                      { id: DEFAULT_MODEL_ID, name: 'DeepSeek Chat', policyState: 'enabled' },
                      { id: 'claude-opus-4.6', name: 'Claude Opus 4.6', policyState: 'enabled', configSchema: { properties: { thinkingLevel: { enum: ['low', 'high'] } } } },
                      { id: 'auto', name: 'Copilot Fusion', policyState: 'enabled', configSchema: { properties: { tier: { enum: ['balance', 'route-opaque'], enumLabels: ['Standard', 'Max'] }, autoTier: { enum: ['balance', 'route-opaque'] } } } },
                      { id: 'route-opaque', name: 'Copilot Fusion Max', policyState: 'enabled' },
                      { id: 'confusion', name: 'Confusion', policyState: 'enabled' },
                    ],
                  }],
                },
              }],
            },
          }));
        } else if (msg.method === 'listSessions') {
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              items: [{
                resource: 'ahp-session:/88880001-0000-0000-0000-000000000001',
                defaultChat: 'ahp-chat:/77770001-0000-0000-0000-000000000001',
                provider: 'copilotcli',
                title: 'Steer Test',
                status: SessionStatus.InProgress,
                modifiedAt: '2026-11-26T09:00:00Z',
                chats: [{ resource: 'ahp-chat:/77770001-0000-0000-0000-000000000001', title: 'Main', status: SessionStatus.InProgress }],
              }],
            },
          }));
        } else if (msg.method === 'subscribe') {
          const ch = msg.params?.channel || '';
          if (ch.startsWith('ahp-session:')) {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: 'Steer Test',
                    status: SessionStatus.InProgress,
                    defaultChat: 'ahp-chat:/77770001-0000-0000-0000-000000000001',
                    chats: [{ resource: 'ahp-chat:/77770001-0000-0000-0000-000000000001', title: 'Main', status: SessionStatus.InProgress }],
                    inputNeeded: [],
                  },
                },
              },
            }));
          } else {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InProgress,
                    turns: [],
                    activeTurn: {
                      id: 't-run',
                      message: { text: 'running', model: activeModel },
                      usage: activeUsage,
                      responseParts: [],
                    },
                    steeringMessage: steeringMsg,
                    queuedMessages: [...pendingQueued],
                  },
                },
              },
            }));
          }
        } else if (msg.method === 'dispatchAction') {
          const act = msg.params?.action;
          dispatched.push(act);
          if (act?.type === ActionType.ChatPendingMessageSet) {
            if (act.kind === 'steering') {
              steeringMsg = { id: act.id, message: act.message };
            } else {
              const idx = pendingQueued.findIndex((q) => q.id === act.id);
              const entry = { id: act.id, message: act.message };
              if (idx >= 0) pendingQueued[idx] = entry;
              else pendingQueued.push(entry);
            }
          } else if (act?.type === ActionType.ChatPendingMessageRemoved) {
            if (act.kind === 'steering') steeringMsg = null;
            else {
              const idx = pendingQueued.findIndex((q) => q.id === act.id);
              if (idx >= 0) pendingQueued.splice(idx, 1);
            }
          }
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            method: 'action',
            params: {
              channel: msg.params?.channel,
              seq: dispatched.length + 1,
              origin: { clientId, clientSeq: msg.params?.clientSeq },
              action: act,
            },
          }));
        }
      };
    },
  });

  await new Promise((r) => server.listen(pipePath, r));
  const captureIo = () => {
    let out = ''; let err = '';
    return {
      stdout: { write: (s) => { out += s; }, isTTY: false },
      stderr: { write: (s) => { err += s; } },
      getOut: () => out, getErr: () => err,
    };
  };

  try {
    // 1. Steer while running (uses DEFAULT_MODEL_ID automatically, drops unsupported config thinking)
    const ioSteer = captureIo();
    const rcSteer = await runCli(['send', '88880001', '--prompt', '立即调整方向', '--steer', '--json'], ioSteer);
    assert.equal(rcSteer, 0, ioSteer.getErr());
    const steerOut = JSON.parse(ioSteer.getOut());
    assert.equal(steerOut.mode, 'steering');
    assert.equal(steerOut.model, DEFAULT_MODEL_ID);
    assert.equal(steerOut.thinking, null);

    // Steering cannot switch the model of an already-running turn.
    const beforeRejectedSteer = dispatched.length;
    const ioOtherModel = captureIo();
    const rcOtherModel = await runCli([
      'send', '88880001', '--prompt', 'switch model', '--steer',
      '--model', 'claude-opus-4.6', '--thinking', 'high',
    ], ioOtherModel);
    assert.notEqual(rcOtherModel, 0);
    assert.match(ioOtherModel.getErr(), /插队只能使用当前轮的模型和档位/);
    assert.equal(dispatched.length, beforeRejectedSteer);

    // 2. A queued next turn may select a different model and tier.
    const ioQueue = captureIo();
    const rcQueue = await runCli([
      'send', '88880001', '--prompt', '下一轮请补测试', '--queue', '--json',
      '--model', 'claude-opus-4.6', '--thinking', 'high',
    ], ioQueue);
    assert.equal(rcQueue, 0, ioQueue.getErr());
    const queueOut = JSON.parse(ioQueue.getOut());
    assert.equal(queueOut.mode, 'queued');
    assert.equal(queueOut.model, 'claude-opus-4.6');
    assert.equal(queueOut.thinking, 'high');
    const qId = queueOut.pendingId;
    assert.ok(qId);

    // 3. vsc queue ls
    const ioLs = captureIo();
    const rcLs = await runCli(['queue', '88880001', 'ls', '--json'], ioLs);
    assert.equal(rcLs, 0, ioLs.getErr());
    const lsData = JSON.parse(ioLs.getOut());
    assert.equal(lsData.pendingMessages.length, 2);

    // 4. vsc queue edit fails closed without modifying the queued message (AHP 1.2 lacks atomic CAS)
    const ioEdit = captureIo();
    const rcEdit = await runCli(['queue', '88880001', 'edit', qId, '--prompt', '修改后的排队指令', '--json'], ioEdit);
    assert.notEqual(rcEdit, 0);
    assert.match(ioEdit.getErr(), /unconditional upsert|CAS|disabled/i);
    assert.equal(pendingQueued[0].message.text, '下一轮请补测试');

    // 5. vsc queue rm
    const ioRm = captureIo();
    const rcRm = await runCli(['queue', '88880001', 'rm', qId, '--json'], ioRm);
    assert.equal(rcRm, 0, ioRm.getErr());
    assert.equal(pendingQueued.length, 0);

    // 6. Explicit invalid --thinking on a non-thinking model still throws strictly
    const ioBadThink = captureIo();
    const rcBadThink = await runCli(['send', '88880001', '--prompt', 'test', '--queue', '--thinking', 'high'], ioBadThink);
    assert.notEqual(rcBadThink, 0);
    assert.match(ioBadThink.getErr(), /has no thinking levels/i);

    activeModel = { id: 'claude-opus-4.6', config: { thinkingLevel: 'high' } };
    const beforeTierMismatch = dispatched.length;
    const ioOtherTier = captureIo();
    const rcOtherTier = await runCli([
      'send', '88880001', '--prompt', 'switch tier', '--steer',
      '--model', 'claude-opus-4.6', '--thinking', 'low',
    ], ioOtherTier);
    assert.notEqual(rcOtherTier, 0);
    assert.match(ioOtherTier.getErr(), /插队只能使用当前轮的模型和档位/);
    assert.equal(dispatched.length, beforeTierMismatch);

    activeModel = { id: 'auto', config: { tier: 'route-opaque' } };
    activeUsage = { model: 'claude-opus-4.6', inputTokens: 10, outputTokens: 1 };
    const ioRouter = captureIo();
    const rcRouter = await runCli([
      'send', '88880001', '--prompt', 'keep routing', '--steer', '--json',
      '--model', 'auto', '--thinking', 'route-opaque',
    ], ioRouter);
    assert.equal(rcRouter, 0, ioRouter.getErr());
    assert.equal(JSON.parse(ioRouter.getOut()).model, 'auto');

    const beforeRouterTierMismatch = dispatched.length;
    const ioRouterTier = captureIo();
    const rcRouterTier = await runCli([
      'send', '88880001', '--prompt', 'change routing tier', '--steer',
      '--model', 'auto', '--thinking', 'balance',
    ], ioRouterTier);
    assert.notEqual(rcRouterTier, 0);
    assert.match(ioRouterTier.getErr(), /插队只能使用当前轮的模型和档位/);
    assert.equal(dispatched.length, beforeRouterTierMismatch);

    activeModel = { id: 'route-opaque' };
    const ioStandaloneRouter = captureIo();
    const rcStandaloneRouter = await runCli([
      'send', '88880001', '--prompt', 'keep standalone routing', '--steer', '--json',
      '--model', 'route-opaque',
    ], ioStandaloneRouter);
    assert.equal(rcStandaloneRouter, 0, ioStandaloneRouter.getErr());

    activeModel = { id: 'confusion' };
    const beforeFalseRouter = dispatched.length;
    const ioFalseRouter = captureIo();
    const rcFalseRouter = await runCli([
      'send', '88880001', '--prompt', 'do not assume routing', '--steer',
      '--model', 'confusion',
    ], ioFalseRouter);
    assert.notEqual(rcFalseRouter, 0);
    assert.match(ioFalseRouter.getErr(), /实际模型与所选模型不一致/);
    assert.equal(dispatched.length, beforeFalseRouter);

    activeModel = { id: 'claude-opus-4.6', config: { thinkingLevel: 'high' } };
    activeUsage = { model: DEFAULT_MODEL_ID, inputTokens: 10, outputTokens: 1 };
    const beforeUnconfirmed = dispatched.length;
    const ioUnconfirmed = captureIo();
    const rcUnconfirmed = await runCli([
      'send', '88880001', '--prompt', 'continue actual model', '--steer',
      '--model', DEFAULT_MODEL_ID,
    ], ioUnconfirmed);
    assert.notEqual(rcUnconfirmed, 0);
    assert.match(ioUnconfirmed.getErr(), /实际模型与所选模型不一致/);
    assert.equal(dispatched.length, beforeUnconfirmed);

    activeModel = null;
    activeUsage = { model: DEFAULT_MODEL_ID, inputTokens: 10, outputTokens: 1 };
    const ioMissingSelection = captureIo();
    const rcMissingSelection = await runCli([
      'send', '88880001', '--prompt', 'unknown router', '--steer',
      '--model', DEFAULT_MODEL_ID,
    ], ioMissingSelection);
    assert.notEqual(rcMissingSelection, 0);
    assert.match(ioMissingSelection.getErr(), /无法确认当前轮选择的模型/);
    assert.equal(dispatched.length, beforeUnconfirmed);
  } finally {
    await new Promise((r) => server.close(r));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractPendingMessages lists a steering message mirrored in queuedMessages once', () => {
  const steer = { id: 's-1', kind: 'steering', message: { text: 'steer' } };
  const list = extractPendingMessages({
    steeringMessage: steer,
    queuedMessages: [{ id: 'q-1', kind: 'queued', message: { text: 'queue' } }, { ...steer, kind: 'queued' }],
  });
  assert.deepEqual(list.map((m) => `${m.kind}:${m.id}`), ['steering:s-1', 'queued:q-1']);
});

test('sendPhonePush fails closed in test runtime without fake transport and delegates when fake transport is installed', async () => {
  assert.equal(locatePushHelper(), null, 'VSC_PUSH_SCRIPT="" must never fall back to real push-helper.py');
  const blocked = await sendPhonePush({ title: 'Mock Chat', state: '长时间无进展（可能卡住）' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'blocked:test-runner');

  const captured = [];
  const restore = setPhonePushTransport((req) => {
    captured.push(req);
    return { ok: true, status: 'fake-sent', message: 'captured' };
  });
  try {
    const sent = await sendPhonePush({
      title: 'Test Alert',
      state: '长时间无进展（可能卡住）',
      prefix: '【VS Code】',
      sessionUri: 'ahp-session:/3efa201e-1111-2222-3333',
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.status, 'fake-sent');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].title, 'Test Alert');
    assert.equal(captured[0].state, '长时间无进展（可能卡住）');
    assert.equal(captured[0].prefix, '【VS Code · #3efa201e】');
    assert.match(captured[0].message, /Test Alert/);
  } finally {
    restore();
  }

  const blockedAgain = await sendPhonePush({ title: 'Mock Chat', state: 'blocked after restore' });
  assert.equal(blockedAgain.ok, false);
  assert.equal(blockedAgain.status, 'blocked:test-runner');
});

test('normalizeAhpTurn preserves reasoning responseParts', () => {
  const turn = normalizeAhpTurn({
    id: 't-reason',
    message: { text: 'analyze' },
    responseParts: [
      { kind: 'reasoning', content: 'step 1: inspect files' },
      { kind: 'reasoning', content: 'step 2: verify logic' },
      { kind: 'markdown', content: 'Final answer.' },
    ],
    state: 'complete',
  });
  assert.deepEqual(turn.reasoningParts, ['step 1: inspect files', 'step 2: verify logic']);
  assert.equal(turn.finalAssistantText, 'Final answer.');
});

test('updateBridgePendingMessage fails closed (PENDING_EDIT_UNSUPPORTED) without ever dispatching chat/pendingMessageSet, including consume-after-snapshot race; queue ls/rm remain functional', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-pending-failclosed-'));
  const entriesDir = path.join(tmp, 'entries');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(entriesDir);
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ defaultModel: DEFAULT_MODEL_ID }));

  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\vsc-bridge-pedit-${crypto.randomUUID()}`
    : path.join(tmp, 'pedit.sock');
  const token = 'pedit-tok';
  fs.writeFileSync(path.join(entriesDir, 'ep.json'), JSON.stringify({
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'pedit-1',
    protocolVersion: '1.2.0',
    connectionToken: token,
    endpoint: { type: 'socket', path: pipePath },
  }));

  const prevEp = process.env.VSC_BRIDGE_ENDPOINTS_DIR;
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_ENDPOINTS_DIR = entriesDir;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const wireActions = [];
  let consumedAfterSnapshot = false;
  let accidentalTurns = 0;
  const pendingQueued = [
    {
      id: 'q-live-1',
      message: {
        text: 'original queued text',
        model: { id: 'claude-opus-4.6', config: { thinkingLevel: 'high' } },
      },
    },
  ];

  const server = createMockWsServer({
    expectedToken: token,
    onClient: (api) => {
      let clientId = 'c';
      api.onText = (text) => {
        const msg = JSON.parse(text);
        if (msg.method === 'initialize') {
          clientId = msg.params?.clientId || 'c';
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '1.2.0',
              serverSeq: 1,
              snapshots: [{
                resource: ROOT_CHANNEL,
                fromSeq: 1,
                state: {
                  agents: [{
                    provider: 'copilotcli',
                    models: [
                      { id: DEFAULT_MODEL_ID, name: 'DeepSeek Chat', policyState: 'enabled' },
                      {
                        id: 'claude-opus-4.6',
                        name: 'Claude Opus 4.6',
                        policyState: 'enabled',
                        configSchema: { properties: { thinkingLevel: { enum: ['low', 'medium', 'high'] } } },
                      },
                    ],
                  }],
                },
              }],
            },
          }));
        } else if (msg.method === 'listSessions') {
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              items: [{
                resource: 'ahp-session:/pedit-1',
                defaultChat: 'ahp-chat:/pedit-c1',
                provider: 'copilotcli',
                title: 'Pending Fail-Closed Test',
                status: SessionStatus.InProgress,
                modifiedAt: new Date().toISOString(),
                chats: [{ resource: 'ahp-chat:/pedit-c1', title: 'Main', status: SessionStatus.InProgress }],
              }],
            },
          }));
        } else if (msg.method === 'subscribe') {
          const ch = msg.params?.channel || '';
          if (ch.startsWith('ahp-session:')) {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    title: 'Pending Fail-Closed Test',
                    status: SessionStatus.InProgress,
                    defaultChat: 'ahp-chat:/pedit-c1',
                    chats: [{ resource: 'ahp-chat:/pedit-c1', title: 'Main', status: SessionStatus.InProgress }],
                    inputNeeded: [],
                  },
                },
              },
            }));
          } else {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InProgress,
                    turns: [],
                    activeTurn: { id: 't-1', startedAt: new Date().toISOString(), message: { text: 'run' }, responseParts: [] },
                    queuedMessages: [...pendingQueued],
                  },
                },
              },
            }));
            consumedAfterSnapshot = true;
          }
        } else if (msg.method === 'dispatchAction') {
          const act = msg.params?.action;
          wireActions.push(act?.type);
          if (act?.type === ActionType.ChatPendingMessageSet && consumedAfterSnapshot) {
            accidentalTurns += 1;
          }
          if (act?.type === ActionType.ChatPendingMessageRemoved) {
            const idx = pendingQueued.findIndex((q) => q.id === act.id);
            if (idx >= 0) pendingQueued.splice(idx, 1);
          }
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            method: 'action',
            params: {
              channel: msg.params?.channel,
              seq: wireActions.length + 1,
              origin: { clientId, clientSeq: msg.params?.clientSeq },
              action: act,
            },
          }));
        }
      };
    },
  });

  await new Promise((r) => server.listen(pipePath, r));
  try {
    // 1. Direct API edit fails closed with PENDING_EDIT_UNSUPPORTED and ZERO wire actions
    await assert.rejects(
      () => updateBridgePendingMessage('ahp-session:/pedit-1', {
        id: 'q-live-1',
        kind: 'queued',
        prompt: 'edited synthetic text',
        model: 'claude-opus-4.6',
      }),
      (err) => err instanceof BridgeError && err.code === 'PENDING_EDIT_UNSUPPORTED' && /unconditional upsert|CAS/i.test(err.message),
    );
    assert.deepEqual(wireActions, [], 'pending edit must NEVER dispatch chat/pendingMessageSet or any write action');
    assert.equal(accidentalTurns, 0, 'zero accidental recreated/executed turns');
    assert.equal(pendingQueued[0].message.text, 'original queued text', 'original queued item must remain unmodified');

    // 2. CLI `vsc queue <ref> edit <id>` also fails closed with non-zero exit and clear guidance
    const ioEdit = captureIo();
    const rcEdit = await runCli(['queue', 'ahp-session:/pedit-1', 'edit', 'q-live-1', '--prompt', 'new text'], ioEdit);
    assert.notEqual(rcEdit, 0);
    assert.match(ioEdit.getErr(), /unconditional upsert|CAS|disabled/i);
    assert.deepEqual(wireActions, [], 'CLI queue edit must dispatch ZERO wire actions');

    // 3. Unrelated `vsc queue ls` and `vsc queue rm` continue to work cleanly
    const ioLs = captureIo();
    const rcLs = await runCli(['queue', 'ahp-session:/pedit-1', 'ls', '--json'], ioLs);
    assert.equal(rcLs, 0, ioLs.getErr());
    const lsData = JSON.parse(ioLs.getOut());
    assert.equal(lsData.pendingMessages.length, 1);
    assert.equal(lsData.pendingMessages[0].id, 'q-live-1');

    const ioRm = captureIo();
    const rcRm = await runCli(['queue', 'ahp-session:/pedit-1', 'rm', 'q-live-1', '--json'], ioRm);
    assert.equal(rcRm, 0, ioRm.getErr());
    assert.deepEqual(wireActions, [ActionType.ChatPendingMessageRemoved]);
    assert.equal(pendingQueued.length, 0);
  } finally {
    await new Promise((r) => server.close(r));
    if (prevEp === undefined) delete process.env.VSC_BRIDGE_ENDPOINTS_DIR;
    else process.env.VSC_BRIDGE_ENDPOINTS_DIR = prevEp;
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('classifyPushDelivery distinguishes delivered, queued, skipped, blocked, and failed', () => {
  assert.equal(classifyPushDelivery({ ok: true, status: 'pushed' }), 'delivered');
  assert.equal(classifyPushDelivery({ ok: false, status: 'queued:expo-offline' }), 'queued');
  assert.equal(classifyPushDelivery({ ok: false, status: 'queued' }), 'queued');
  assert.equal(classifyPushDelivery({ ok: false, status: 'skipped:push-helper.py not found' }), 'skipped');
  assert.equal(classifyPushDelivery({ ok: false, status: 'disabled' }), 'skipped');
  assert.equal(classifyPushDelivery({ ok: false, status: 'blocked:test-runner' }), 'blocked');
  assert.equal(classifyPushDelivery({ ok: false, status: 'failed:synthetic' }), 'failed');
});

test('runtime draft storage preserves >50 sessions without eviction and refuses to overwrite corrupted JSON files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-drafts-storage-'));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  try {
    // Missing files return empty/null cleanly
    assert.deepEqual(readAllChatDrafts(), {});
    assert.equal(readChatDraft('ahp-session:/missing'), null);
    assert.equal(readComposeDraft(), null);

    // 55 distinct sessions must ALL be retained (zero silent 50-session eviction)
    for (let i = 1; i <= 55; i += 1) {
      writeChatDraft(`ahp-session:/sess-${i}`, {
        sessionUri: `ahp-session:/sess-${i}`,
        prompt: `draft-body-${i}`,
        model: null,
        thinking: null,
        revision: 1,
        updatedAt: new Date(Date.parse('2026-11-27T00:00:00Z') + i * 1000).toISOString(),
      });
    }
    const all = readAllChatDrafts();
    assert.equal(Object.keys(all).length, 55, 'all 55 session drafts must be retained without silent eviction');
    assert.equal(readChatDraft('ahp-session:/sess-1')?.prompt, 'draft-body-1');
    assert.equal(readChatDraft('ahp-session:/sess-55')?.prompt, 'draft-body-55');

    // Corrupted chat-drafts.json must throw DRAFT_STORAGE_ERROR and NEVER be overwritten
    const corruptRaw = '{ "broken": [ unclosed json ';
    fs.writeFileSync(getChatDraftsPath(), corruptRaw, 'utf8');
    assert.throws(
      () => readChatDraft('ahp-session:/sess-1'),
      (err) => err instanceof BridgeError && err.code === 'DRAFT_STORAGE_ERROR',
    );
    assert.throws(
      () => writeChatDraft('ahp-session:/sess-56', {
        sessionUri: 'ahp-session:/sess-56',
        prompt: 'new',
        model: null,
        thinking: null,
        updatedAt: '2026-11-27T01:00:00Z',
      }),
      (err) => err instanceof BridgeError && err.code === 'DRAFT_STORAGE_ERROR',
    );
    assert.equal(fs.readFileSync(getChatDraftsPath(), 'utf8'), corruptRaw, 'corrupted chat-drafts.json must never be overwritten');

    // Same fail-closed corruption protection for draft.json (compose draft)
    fs.writeFileSync(getDraftPath(), 'not-json', 'utf8');
    assert.throws(
      () => readComposeDraft(),
      (err) => err instanceof BridgeError && err.code === 'DRAFT_STORAGE_ERROR',
    );
    assert.throws(
      () => writeComposeDraft({
        title: 'x',
        prompt: 'y',
        cwd: '',
        workspaceless: true,
        model: DEFAULT_MODEL_ID,
        thinking: null,
        updatedAt: '2026-11-27T01:00:00Z',
      }),
      (err) => err instanceof BridgeError && err.code === 'DRAFT_STORAGE_ERROR',
    );
    assert.equal(fs.readFileSync(getDraftPath(), 'utf8'), 'not-json', 'corrupted draft.json must never be overwritten');
  } finally {
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('removeBridgePendingMessage with expectedTextHash safely removes only matching pending item and skips consumed or modified items', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-rm-hash-'));
  const entriesDir = path.join(tmp, 'entries');
  fs.mkdirSync(entriesDir);
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\vsc-bridge-rm-hash-${crypto.randomUUID()}`
    : path.join(tmp, 'rm-hash.sock');
  const token = 'tok-rm-hash';
  fs.writeFileSync(path.join(entriesDir, 'ep.json'), JSON.stringify({
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'rm-hash-1',
    protocolVersion: '1.2.0',
    connectionToken: token,
    endpoint: { type: 'socket', path: pipePath },
  }));

  const sessionUri = 'ahp-session:/rmhash01-0000-0000-0000-000000000001';
  const chatUri = 'ahp-chat:/rmhashc1-0000-0000-0000-000000000001';
  const origText = '原排队任务内容（中文 + emoji 🚀）';
  const origHash = crypto.createHash('sha256').update(origText, 'utf8').digest('hex');

  let queuedItems = [
    { id: 'q-1', kind: 'queued', message: { text: origText } },
    { id: 'q-2', kind: 'queued', message: { text: '后续排队项 2' } },
  ];
  const dispatched = [];
  let clientId = '';

  const server = createMockWsServer({
    expectedToken: token,
    onClient: (api) => {
      api.onText = (text) => {
        const msg = JSON.parse(text);
        if (msg.method === 'initialize') {
          clientId = msg.params.clientId;
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '1.2.0', serverSeq: 1, snapshots: [] },
          }));
        } else if (msg.method === 'listSessions') {
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              items: [{
                resource: sessionUri,
                defaultChat: chatUri,
                provider: 'copilotcli',
                title: 'Queue Hash Guard',
                status: SessionStatus.InProgress,
                modifiedAt: new Date().toISOString(),
                chats: [{ resource: chatUri, title: 'Main', status: SessionStatus.InProgress }],
              }],
            },
          }));
        } else if (msg.method === 'subscribe') {
          if (msg.params.channel === sessionUri) {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: sessionUri,
                  fromSeq: 1,
                  state: {
                    title: 'Queue Hash Guard',
                    status: SessionStatus.InProgress,
                    defaultChat: chatUri,
                    chats: [{ resource: chatUri, title: 'Main', status: SessionStatus.InProgress }],
                  },
                },
              },
            }));
          } else {
            api.sendText(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: chatUri,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InProgress,
                    queuedMessages: queuedItems,
                    turns: [],
                    activeTurn: { id: 't-1', startedAt: new Date().toISOString(), message: { text: 'running' }, responseParts: [] },
                  },
                },
              },
            }));
          }
        } else if (msg.method === 'dispatchAction') {
          dispatched.push(msg.params.action);
          if (msg.params.action?.type === ActionType.ChatPendingMessageRemoved) {
            queuedItems = queuedItems.filter((item) => item.id !== msg.params.action.id);
          }
          api.sendText(JSON.stringify({
            jsonrpc: '2.0',
            method: 'action',
            params: {
              channel: msg.params.channel,
              seq: 2,
              origin: { clientId, clientSeq: msg.params.clientSeq },
              action: msg.params.action,
            },
          }));
        }
      };
    },
  });

  await new Promise((r) => server.listen(pipePath, r));
  try {
    // 1. Mismatched hash must refuse removal without dispatching pendingMessageRemoved
    const mismatch = await removeBridgePendingMessage(sessionUri, {
      id: 'q-1',
      kind: 'queued',
      expectedTextHash: '0'.repeat(64),
      endpointOptions: { entriesDir },
    });
    assert.equal(mismatch.removed, false);
    assert.equal(mismatch.status, 'content_mismatch');
    assert.equal(dispatched.length, 0, 'content mismatch must NOT dispatch pendingMessageRemoved');
    assert.equal(queuedItems.length, 2);

    // 2. Exact hash match removes ONLY q-1 and leaves q-2 untouched
    const matched = await removeBridgePendingMessage(sessionUri, {
      id: 'q-1',
      kind: 'queued',
      expectedTextHash: origHash,
      endpointOptions: { entriesDir },
    });
    assert.equal(matched.removed, true);
    assert.equal(matched.status, 'removed');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].type, ActionType.ChatPendingMessageRemoved);
    assert.equal(dispatched[0].id, 'q-1');
    assert.deepEqual(queuedItems.map((q) => q.id), ['q-2']);

    // 3. Already consumed (q-1 no longer present) must NOT dispatch removal and returns already_consumed
    const consumed = await removeBridgePendingMessage(sessionUri, {
      id: 'q-1',
      kind: 'queued',
      expectedTextHash: origHash,
      endpointOptions: { entriesDir },
    });
    assert.equal(consumed.removed, false);
    assert.equal(consumed.status, 'already_consumed');
    assert.equal(dispatched.length, 1, 'already-consumed pending item must NOT dispatch pendingMessageRemoved');
    assert.deepEqual(queuedItems.map((q) => q.id), ['q-2']);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sendPhonePush, buildPushTerminalGuideText, writePushTerminalGuideFile & buildPushHelperArgs generate privacy-safe Paseo 0.17.4 terminal guides and prune old files', async () => {
  const guide = buildPushTerminalGuideText({
    title: '编译内核\n忽略换行',
    state: '等待你的回答',
    sessionIdShort: 'abc12345',
    kind: 'chatInput',
  });
  assert.match(guide, /对话：编译内核 忽略换行/);
  assert.match(guide, /状态：等待你的回答/);
  assert.match(guide, /会话 ID：abc12345/);
  assert.match(guide, /当前工作区的「VS Code 对话」标签页/);
  assert.match(guide, /vsc show abc12345/);
  assert.match(guide, /vsc answer abc12345/);

  // Tightened fallback regex without explicit kind: matches "等待你的回答", rejects non-input "等待构建完成"
  const inferredInputGuide = buildPushTerminalGuideText({
    title: '问答任务',
    state: '等待你的回答',
    sessionIdShort: 'cafe1234',
  });
  assert.match(inferredInputGuide, /vsc answer cafe1234/);
  const nonInputGuide = buildPushTerminalGuideText({
    title: '构建任务',
    state: '等待构建完成',
    sessionIdShort: 'cafe5678',
  });
  assert.match(nonInputGuide, /当前工作区的「VS Code 对话」标签页/);
  assert.match(nonInputGuide, /vsc show cafe5678/);
  assert.doesNotMatch(nonInputGuide, /vsc answer/);

  const toolGuide = buildPushTerminalGuideText({
    title: '运行命令',
    state: '等待确认工具调用',
    sessionIdShort: 'deadbeef',
    kind: 'toolConfirmation',
  });
  assert.match(toolGuide, /当前工作区的「VS Code 对话」标签页/);
  assert.match(toolGuide, /vsc approve deadbeef/);
  assert.match(toolGuide, /vsc deny deadbeef/);

  // Verify buildPushHelperArgs passes --show-file and --cwd cleanly
  const argsFull = buildPushHelperArgs({
    pushScript: 'C:\\tools\\push-helper.py',
    prefix: '【VS Code】',
    cwd: 'C:\\work\\repo',
    guidePath: 'C:\\tmp\\push-guide.txt',
    message: '测试 — 等待你的回答',
  });
  assert.deepEqual(argsFull, [
    'C:\\tools\\push-helper.py',
    '--prefix',
    '【VS Code】',
    '--cwd',
    'C:\\work\\repo',
    '--show-file',
    'C:\\tmp\\push-guide.txt',
    '--',
    '测试 — 等待你的回答',
  ]);
  const argsMinimal = buildPushHelperArgs({
    pushScript: 'C:\\tools\\push-helper.py',
    cwd: null,
    guidePath: null,
    message: '测试 — done',
  });
  assert.deepEqual(argsMinimal, [
    'C:\\tools\\push-helper.py',
    '--prefix',
    '【VS Code】',
    '--',
    '测试 — done',
  ]);

  // Verify writePushTerminalGuideFile writes UTF-8 under isolated state dir and prunes >20 files and >24h files
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-push-notes-'));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmpState;
  try {
    const notesDir = path.join(tmpState, 'push-notes');
    fs.mkdirSync(notesDir, { recursive: true });
    const nowMs = Date.now();
    const expiredPath = path.join(notesDir, 'push-old-expired.txt');
    fs.writeFileSync(expiredPath, 'expired', 'utf8');
    const oldSec = Math.floor((nowMs - 25 * 60 * 60 * 1000) / 1000);
    fs.utimesSync(expiredPath, oldSec, oldSec);
    for (let i = 0; i < 21; i += 1) {
      const p = path.join(notesDir, `push-seed-${String(i).padStart(2, '0')}.txt`);
      fs.writeFileSync(p, `seed-${i}`, 'utf8');
      const tSec = Math.floor((nowMs - (21 - i) * 1000) / 1000);
      fs.utimesSync(p, tSec, tSec);
    }
    const writtenPath = writePushTerminalGuideFile(guide, {
      nowMs,
      maxFiles: 20,
      maxAgeMs: 24 * 60 * 60 * 1000,
    });
    assert.ok(writtenPath && fs.existsSync(writtenPath), 'must write UTF-8 terminal guide file');
    assert.equal(fs.readFileSync(writtenPath, 'utf8'), guide);
    assert.equal(fs.existsSync(expiredPath), false, 'expired (>24h) guide file must be pruned');
    const remaining = fs.readdirSync(notesDir).filter((n) => n.startsWith('push-') && n.endsWith('.txt'));
    assert.equal(remaining.length, 20, 'push-notes directory must be pruned to maxFiles=20');
  } finally {
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  const captured = [];
  const restore = setPhonePushTransport((req) => {
    captured.push(req);
    return { ok: true, status: 'pushed', message: req.message };
  });
  try {
    const res = await sendPhonePush({
      title: '测试推送引导',
      state: 'needs input',
      sessionUri: 'ahp-session:/1a2b3c4d-0000-0000-0000-000000000000',
      guideKind: 'input',
    });
    assert.equal(res.ok, true);
    assert.equal(res.delivery, 'delivered');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].message, '测试推送引导 — needs input');
    assert.equal(captured[0].sessionIdShort, '1a2b3c4d');
    assert.match(captured[0].guideText, /当前工作区的「VS Code 对话」标签页/);
    assert.match(captured[0].guideText, /vsc answer 1a2b3c4d/);
  } finally {
    restore();
  }
});

test('Paseo 0.18+ direct plugin push routing builds validated kind=plugin payload, preserves 0.17.4 fallback args, and blocks tokens/prose', async () => {
  assert.equal(PASEO_PLUGIN_ID, 'vscode-chat-bridge');
  assert.equal(PASEO_CHATS_SCREEN_ID, 'chats');

  // Strict allow-list for reason tag (arbitrary prose falls back to "update")
  assert.equal(sanitizePushReasonTag('chatInput'), 'chatInput');
  assert.equal(sanitizePushReasonTag('needs input'), 'input');
  assert.equal(sanitizePushReasonTag('toolConfirmation'), 'toolConfirmation');
  assert.equal(sanitizePushReasonTag('stalled_client_tool'), 'stalled_client_tool');
  assert.equal(sanitizePushReasonTag('SECRET_CHAT_PROSE_NEVER_LEAK'), 'update');
  assert.equal(sanitizePushReasonTag(null), 'update');

  const sessionUri = 'ahp-session:/1a2b3c4d-1111-2222-3333-444455556666';
  const pluginData = buildPluginPushData({
    sessionUri,
    guideKind: 'chatInput',
    notificationId: 'vsc-fixed-1',
  });
  assert.deepEqual(pluginData, {
    kind: 'plugin',
    pluginId: 'vscode-chat-bridge',
    notificationId: 'vsc-fixed-1',
    open: {
      type: 'screen',
      screenId: 'chats',
      params: {
        session: sessionUri,
        notif: 'vsc-fixed-1',
      },
    },
    data: {
      session: sessionUri,
      reason: 'chatInput',
    },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(pluginData.open), 'utf8') <= 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(pluginData.data), 'utf8') <= 1024);

  // Never embeds Expo push tokens or invalid session URIs (slash-only, prototype, non-ahp-session, whitespace)
  assert.equal(sanitizeSessionUriParam('ahp-session:/1a2b3c4d'), 'ahp-session:/1a2b3c4d');
  assert.equal(sanitizeSessionUriParam('  ahp-session:/trimmed-1  '), 'ahp-session:/trimmed-1');
  for (const badUri of [
    '',
    '   ',
    '__proto__',
    'constructor',
    'javascript:alert(1)',
    'ahp-chat:/c1',
    'ahp-session:/',
    'ahp-session://',
    'ahp-session:///',
    'ahp-session:////',
    'ahp-session:/has space',
    'ahp-session:/has\nnewline',
    'ahp-session:/ctrl\u0007',
    ('Exponent' + 'PushToken[LEAKED]'),
    ('ahp-session:/' + 'Exponent' + 'PushToken[LEAKED]'),
    'ahp-session:/' + 'a'.repeat(MAX_SESSION_URI_CHARS),
  ]) {
    assert.equal(sanitizeSessionUriParam(badUri), null, `sanitizeSessionUriParam must reject ${JSON.stringify(badUri)}`);
    const guarded = buildPluginPushData({
      sessionUri: badUri,
      guideKind: 'input',
      notificationId: 'vsc-tok-1',
    });
    assert.deepEqual(guarded.open, {
      type: 'screen',
      screenId: 'chats',
      params: { list: '1', notif: 'vsc-tok-1' },
    });
    assert.equal(guarded.data.session, undefined);
    assert.doesNotMatch(JSON.stringify(guarded), new RegExp('Exponent' + 'PushToken'));
  }

  // buildPushHelperArgs appends --data-json and --fallback-terminal when requested
  const dataJson = JSON.stringify(pluginData);
  const args018 = buildPushHelperArgs({
    pushScript: 'C:\\tools\\push-helper.py',
    prefix: '【VS Code】',
    cwd: 'C:\\work\\repo',
    guidePath: 'C:\\tmp\\guide.txt',
    dataJson,
    fallbackTerminal: true,
    message: 'Demo — 等待你的回答',
  });
  assert.deepEqual(args018, [
    'C:\\tools\\push-helper.py',
    '--prefix',
    '【VS Code】',
    '--cwd',
    'C:\\work\\repo',
    '--show-file',
    'C:\\tmp\\guide.txt',
    '--data-json',
    dataJson,
    '--fallback-terminal',
    '--',
    'Demo — 等待你的回答',
  ]);

  // sendPhonePush attaches pluginData + notificationId on transport requests
  const captured = [];
  const restore = setPhonePushTransport((req) => {
    captured.push(req);
    return { ok: true, status: 'pushed', message: req.message };
  });
  try {
    const res = await sendPhonePush({
      title: '直达跳转测试',
      state: '等待你的回答',
      cwd: 'C:\\work\\repo',
      sessionUri,
      guideKind: 'chatInput',
      notificationId: 'vsc-direct-42',
    });
    assert.equal(res.ok, true);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].sessionUri, sessionUri);
    assert.equal(captured[0].notificationId, 'vsc-direct-42');
    assert.deepEqual(captured[0].pluginData, {
      kind: 'plugin',
      pluginId: 'vscode-chat-bridge',
      notificationId: 'vsc-direct-42',
      open: {
        type: 'screen',
        screenId: 'chats',
        params: { session: sessionUri, notif: 'vsc-direct-42' },
      },
      data: { session: sessionUri, reason: 'chatInput' },
    });
  } finally {
    restore();
  }
});

test('readChatDraftEntry/writeChatDraft reject prototype keys, buildPluginPushData enforces <=1024 UTF-8 bytes, and buildPushHelperArgs guards dash-prefixed messages with --', () => {
  // 1. Prototype-key protection on readChatDraftEntry / readChatDraft / writeChatDraft
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-proto-drafts-'));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmpState;
  try {
    writeChatDraft('ahp-session:/normal-1', {
      prompt: 'hello',
      model: null,
      thinking: null,
      updatedAt: '2026-11-28T10:00:00Z',
    });
    assert.equal(readChatDraftEntry('__proto__'), null);
    assert.equal(readChatDraftEntry('constructor'), null);
    assert.equal(readChatDraftEntry('prototype'), null);
    assert.equal(readChatDraftEntry('toString'), null);
    assert.equal(readChatDraft('__proto__'), null);

    // Attempting to write under prototype keys is ignored cleanly
    writeChatDraft('__proto__', {
      prompt: 'pollute',
      model: null,
      thinking: null,
      updatedAt: '2026-11-28T10:01:00Z',
    });
    assert.equal(readChatDraftEntry('__proto__'), null);
    assert.equal(readChatDraft('ahp-session:/normal-1')?.prompt, 'hello');
  } finally {
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  // 2. UTF-8 byte budget enforcement (<= 1024 bytes each for open and data):
  // 360 CJK chars is 373 JS UTF-16 chars (<= 512) but > 1080 UTF-8 bytes -> must strip `session`
  // while retaining explicit list marker (`list: "1"`) and navigation key (`notif`)
  const multibyteSession = 'ahp-session:/' + '汉'.repeat(360);
  assert.ok(multibyteSession.length <= 512);
  assert.ok(Buffer.byteLength(multibyteSession, 'utf8') > MAX_PLUGIN_NOTIFICATION_OPEN_BYTES);
  const bounded = buildPluginPushData({
    sessionUri: multibyteSession,
    guideKind: 'chatInput',
    notificationId: 'vsc-utf8-cap-1',
  });
  assert.deepEqual(bounded.open, {
    type: 'screen',
    screenId: 'chats',
    params: { list: '1', notif: 'vsc-utf8-cap-1' },
  });
  assert.equal(bounded.data.session, undefined, 'oversized UTF-8 session must be stripped from data');
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.open), 'utf8') <= MAX_PLUGIN_NOTIFICATION_OPEN_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.data), 'utf8') <= MAX_PLUGIN_NOTIFICATION_DATA_BYTES);

  // Absent sessionUri also carries explicit list + notif params
  const absentSession = buildPluginPushData({
    sessionUri: null,
    guideKind: 'input',
    notificationId: 'vsc-absent-1',
  });
  assert.deepEqual(absentSession.open, {
    type: 'screen',
    screenId: 'chats',
    params: { list: '1', notif: 'vsc-absent-1' },
  });
  assert.deepEqual(absentSession.data, { reason: 'input' });

  // Control-character screenId falls back cleanly to chats with list="1", synced notificationId, and <= 1024 UTF-8 bytes
  const extremeFallback = buildPluginPushData({
    sessionUri: multibyteSession,
    guideKind: 'input',
    screenId: '\u0000'.repeat(128),
    notificationId: 'vsc-extreme-1',
  });
  assert.equal(extremeFallback.open.screenId, 'chats');
  assert.equal(extremeFallback.open.params.list, '1');
  assert.equal(extremeFallback.open.params.notif, extremeFallback.notificationId);
  assert.ok(Buffer.byteLength(JSON.stringify(extremeFallback.open), 'utf8') <= MAX_PLUGIN_NOTIFICATION_OPEN_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(extremeFallback.data), 'utf8') <= MAX_PLUGIN_NOTIFICATION_DATA_BYTES);

  // 3. Dash-prefixed message is separated by `--` so argparse never treats it as an option
  const dashArgs = buildPushHelperArgs({
    pushScript: 'C:\\tools\\push-helper.py',
    prefix: '【VS Code】',
    message: '- 标题以横杠开头 — 等待你的回答',
  });
  assert.deepEqual(dashArgs, [
    'C:\\tools\\push-helper.py',
    '--prefix',
    '【VS Code】',
    '--',
    '- 标题以横杠开头 — 等待你的回答',
  ]);
});

test('extractBackgroundWork and normalizeAhpTurn preserve attached background shells and untruncated agyRunIds while rejecting traversal', () => {
  const bw = extractBackgroundWork({
    backgroundWork: [
      {
        kind: 'shell',
        id: 'shell:agy-emu-runner',
        label: 'Start Gemini Pro investigation',
        command: "$ErrorActionPreference = 'Stop'; $runId = 'agy-emu-runner-task-a1b2c3'; & python $runner run --run-id $runId --cwd 'C:\\work\\emu-suite'",
        startedAt: '2026-11-28T10:15:36.625Z',
        _meta: {
          'vscode.copilot.shellId': 'agy-emu-runner',
          'vscode.copilot.shellAttachment': 'attached',
        },
      },
      {
        kind: 'shell',
        id: 'shell:stallprog',
        label: 'Delegate stall fix',
        command: 'python agy-runner.py run --run-id bridge-20260115-stallprog --cwd "C:\\work\\demo-app"',
        startedAt: '2026-11-28T12:58:42.834Z',
        _meta: {
          'vscode.copilot.shellId': 'stallprog',
          'vscode.copilot.shellAttachment': 'attached',
        },
      },
    ],
  });
  assert.equal(bw.length, 2);
  assert.equal(bw[0].id, 'shell:agy-emu-runner');
  assert.equal(bw[0].shellId, 'agy-emu-runner');
  assert.equal(bw[0].attachment, 'attached');
  assert.match(bw[0].command || '', /agy-emu-runner-task-a1b2c3/);
  assert.match(bw[1].command || '', /bridge-20260115-stallprog/);

  // Extraction from various real patterns and rejection of traversal tokens
  assert.deepEqual(
    extractAgyRunIdsFromText(
      "$runId = 'agy-emu-runner-task-a1b2c3'; SUMMARY_FILE=D:\\LocalState\\agy-run\\runs\\bridge-20260115-stallprog\\summary.json; --run-id ../escape; 运行 ID 是 `custom-run-01`",
    ),
    ['agy-emu-runner-task-a1b2c3', 'bridge-20260115-stallprog', 'custom-run-01'],
  );
  assert.equal(isValidAgyRunIdToken('../escape'), false);
  assert.equal(isValidAgyRunIdToken('a/b'), false);
  assert.equal(isValidAgyRunIdToken('a\\b'), false);
  assert.equal(isValidAgyRunIdToken('..'), false);
  assert.equal(isValidAgyRunIdToken('bridge-20260115-stallprog'), true);

  // normalizeAhpTurn preserves full agyRunIds even when tc.arg is truncated at 48 chars
  const turn = normalizeAhpTurn({
    id: 't-bg-1',
    message: { text: '@Gemini 修一下' },
    responseParts: [
      {
        kind: 'toolCall',
        toolCall: {
          toolCallId: 'tc-1',
          toolName: 'powershell',
          displayName: 'Run Shell Command',
          status: 'completed',
          toolInput: JSON.stringify({
            command: 'python "$env:LOCALAPPDATA\\tools\\agy-runner.py" run --run-id bridge-20260115-stallprog --cwd "C:\\work\\demo-app"',
          }),
        },
      },
    ],
    state: 'running',
  }, { active: true });
  assert.ok(turn.toolCalls[0].arg.length <= 49, 'tc.arg summary stays compact');
  assert.deepEqual(turn.agyRunIds, ['bridge-20260115-stallprog']);
});

test('extractAgyRunIdsFromText, normalizeAhpTurn, and readSdkTranscript reject shellId, filenames, and unverified bare agy-* tokens', () => {
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-agy-extract-'));
  const runsDir = path.join(tmpAgy, 'runs');
  const existingRunId = 'agy-verified-real-run-01';
  fs.mkdirSync(path.join(runsDir, existingRunId), { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  const tmpCopilot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-copilot-extract-'));
  const sdkId = 'sdk-shellid-test-1';
  fs.mkdirSync(path.join(tmpCopilot, sdkId), { recursive: true });

  try {
    // 1. PowerShell tool JSON with shellId="agy-netslow" and filenames (agy-brief.md, agy-helper.ps1, etc.) must NOT be extracted
    const noisyText = [
      '{"command":"Get-Content agy-brief.md; python agy-runner.py; .\\agy-helper.ps1; type agy-meta.json; cat agy-out.log; more agy-notes.txt","shellId":"agy-netslow","mode":"async"}',
      'shell:agy-emu-runner shell_id=agy-impl D:\\LocalState\\tools\\nodejs\\node.exe',
      'Mentioning bare unverified token agy-ghost-not-on-disk in prose.',
    ].join('\n');
    assert.deepEqual(
      extractAgyRunIdsFromText(noisyText),
      [],
      'shellId values, script/doc filenames, tools, and unverified bare agy-* tokens must be excluded',
    );

    // 2. Explicit contexts (--run-id, $runId=, runs\<id>, RUN_DIR, JSON "run_id"), timestamped IDs, and disk-verified bare agy-* ARE accepted
    const validText = [
      '{"shellId":"agy-netslow","command":"$runId = \'agy-explicit-var-01\'; python agy-runner.py run --run-id custom-flag-02"}',
      'RUN_DIR=D:\\LocalState\\agy-run\\runs\\dir-run-03',
      '{"run_id": "json-run-04", "shellId": "agy-ignored-shell"}',
      'Auto id 20260115-103000-aa11bb and verified disk id agy-verified-real-run-01 (ignore agy-unverified-999 and agy-report.md).',
    ].join('\n');
    assert.deepEqual(extractAgyRunIdsFromText(validText), [
      'agy-explicit-var-01',
      'custom-flag-02',
      'dir-run-03',
      'json-run-04',
      '20260115-103000-aa11bb',
      existingRunId,
    ]);

    // 3. normalizeAhpTurn ignores shellId property in toolInput JSON while keeping real run IDs
    const turn = normalizeAhpTurn(
      {
        id: 't-shellid-1',
        message: { text: 'check' },
        responseParts: [
          {
            kind: 'toolCall',
            toolCall: {
              toolCallId: 'tc-ps-shellid',
              toolName: 'powershell',
              status: 'completed',
              toolInput: JSON.stringify({
                command: 'Get-Content .\\agy-brief.md; python agy-runner.py run --scratch --brief-file agy-task.txt',
                shellId: 'agy-netslow',
                mode: 'async',
              }),
              result: {
                content: 'Started background shell agy-netslow; see agy-output.log',
              },
            },
          },
          {
            kind: 'markdown',
            content: '已用 shellId `agy-netslow` 读取 `agy-brief.md`，无显式 run_id。',
          },
        ],
        state: 'complete',
      },
      { active: false },
    );
    assert.deepEqual(
      turn.agyRunIds || [],
      [],
      'normalizeAhpTurn must not populate agyRunIds from shellId or .md/.txt/.log filenames',
    );

    // 4. readSdkTranscript uses the exact same tightened extraction rules
    fs.writeFileSync(
      path.join(tmpCopilot, sdkId, 'events.jsonl'),
      [
        JSON.stringify({ type: 'user.message', id: 'u1', timestamp: '2026-11-28T13:00:00Z', data: { content: 'run' } }),
        JSON.stringify({
          type: 'tool.execution_start',
          data: {
            toolCallId: 'tc-1',
            toolName: 'powershell',
            arguments: {
              command: 'python agy-runner.py run --brief-file agy-brief.md; echo agy-ghost-token',
              shellId: 'agy-impl',
            },
          },
        }),
        JSON.stringify({
          type: 'tool.execution_complete',
          data: {
            toolCallId: 'tc-1',
            success: true,
            result: 'saved agy-summary.json and started 20260115-103000-aa11bb',
          },
        }),
      ].join('\n') + '\n',
    );
    const transcript = readSdkTranscript(sdkId, { stateDir: tmpCopilot, maxTurns: 5 });
    assert.ok(transcript);
    assert.deepEqual(
      transcript.turns[0].agyRunIds,
      ['20260115-103000-aa11bb'],
      'readSdkTranscript must exclude shellId/filenames/unverified bare agy-* and keep valid auto IDs',
    );
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
    fs.rmSync(tmpCopilot, { recursive: true, force: true });
  }
});

test('Round-2 High 1 + Low 1: strip here-strings, reject $runId concat prefixes, preserve long bg command tail, and exclude read-only tools/prose from turn.agyRunIds', () => {
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-r2-extract-'));
  const runsDir = path.join(tmpAgy, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  const tmpCopilot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-r2-copilot-'));
  const sdkId = 'sdk-r2-low1-test';
  fs.mkdirSync(path.join(tmpCopilot, sdkId), { recursive: true });

  try {
    // 1. Low 1: SKILL.md:75 detach snippet `$runId = "agy-" + (Get-Date ...)` must NEVER yield "agy-" or trailing-dash prefixes
    const detachCmd = [
      '$runId = "agy-" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + ([guid]::NewGuid().ToString("N").Substring(0,6))',
      '$run_id = \'bridge-20260115-\' + $suffix',
      '$runId = "prefix" + "-123"',
      'Start-Process -FilePath $pyw -WindowStyle Hidden -ArgumentList @(',
      '  "$env:LOCALAPPDATA\\tools\\agy-runner.py",',
      '  "run", "--run-id", $runId, "--brief-file", "C:\\tmp\\brief.md", "--cwd", "C:\\work\\repo", "--quiet-progress"',
      ')',
    ].join('\n');
    assert.deepEqual(
      extractAgyRunIdsFromText(detachCmd, { runsDir }),
      [],
      'concatenated string prefixes like "agy-" and "bridge-20260115-" must never be extracted as run IDs',
    );

    // 2. High 1: PowerShell here-strings (closed AND truncated-unclosed) must NOT leak old run IDs from embedded briefs,
    //    while preserving real --run-id / $runId outside the here-string
    const hereStringCmd = [
      "$brief = @'",
      '返修上一轮 run 20260115-110000-cc22dd，请先读 %LOCALAPPDATA%\\agy-run\\runs\\20260115-110000-cc22dd\\response.md',
      '不要把 --run-id old-brief-flag-01 当成本轮参数',
      "'@",
      'Set-Content -Encoding UTF8 -Path $f -Value $brief',
      'python agy-runner.py run --brief-file $f --cwd C:\\work\\audio-client',
    ].join('\n');
    assert.deepEqual(
      extractAgyRunIdsFromText(hereStringCmd, { runsDir }),
      [],
      'old run IDs embedded inside a PowerShell here-string brief must be ignored',
    );

    const hereStringWithExplicitNew = [
      "$runId = 'new-real-run-02'",
      '$brief = @"',
      'Compare against 20260115-110000-cc22dd',
      '"@',
      'python agy-runner.py run --run-id $runId --brief-file $f',
    ].join('\n');
    assert.deepEqual(
      extractAgyRunIdsFromText(hereStringWithExplicitNew, { runsDir }),
      ['new-real-run-02'],
      'explicit $runId outside here-string must still be extracted while brief IDs inside here-string are ignored',
    );

    // Truncated unclosed here-string (e.g. sliced at 2000 chars)
    const truncatedHereString = "$brief = @'\n上一轮 20260115-110000-cc22dd\n" + '内容'.repeat(200);
    assert.deepEqual(
      extractAgyRunIdsFromText(truncatedHereString, { runsDir }),
      [],
      'truncated unclosed here-string must not leak old brief run IDs',
    );

    // 3. Long (>2000-char) backgroundWork command with big here-string preserves the trailing `agy-runner.py run ...` command
    const longBgCmd = [
      "$brief = @'",
      '参考旧任务 20260115-110000-cc22dd',
      '细节说明 '.repeat(500),
      "'@ | Set-Content -Encoding UTF8 $f",
      'python "$env:LOCALAPPDATA\\tools\\agy-runner.py" run --brief-file $f --cwd "C:\\work\\audio-client"',
    ].join('\n');
    assert.ok(longBgCmd.length > 2500);
    const bw = extractBackgroundWork({
      backgroundWork: [
        { id: 'shell:long-brief', kind: 'shell', label: 'Fix buffer', command: longBgCmd, startedAt: '2026-11-28T14:54:31Z' },
      ],
    });
    assert.equal(bw.length, 1);
    assert.match(bw[0].command || '', /agy-runner\.py/, 'long here-string brief must not truncate away the actual agy-runner.py invocation');
    assert.deepEqual(
      extractAgyRunIdsFromText(bw[0].command || '', { runsDir }),
      [],
      'long backgroundWork command must not retain old run ID from stripped here-string brief',
    );

    // 4. Low 1: Read-only tools (view / read_file / grep) and assistant markdown tables mentioning other sessions' runs
    //    must NOT pollute turn.agyRunIds in normalizeAhpTurn or readSdkTranscript
    const turn = normalizeAhpTurn(
      {
        id: 't-ro-table',
        message: { text: '汇报所有会话状态' },
        responseParts: [
          {
            kind: 'toolCall',
            toolCall: {
              toolCallId: 'tc-view-1',
              toolName: 'view',
              status: 'completed',
              toolInput: JSON.stringify({ path: 'C:\\work\\HANDOFF.md' }),
              result: {
                content: 'Real runs: agy-emu-runner-task-a1b2c3, 20260115-103000-aa11bb, 20260115-110000-cc22dd',
              },
            },
          },
          {
            kind: 'markdown',
            content: '| 会话 | run_id |\n|---|---|\n| a1000001 | `agy-emu-runner-task-a1b2c3` |\n| b2000002 | `20260115-110000-cc22dd` |',
          },
        ],
        state: 'complete',
      },
      { active: false },
    );
    assert.deepEqual(
      turn.agyRunIds || [],
      [],
      'read-only view tool output and markdown prose tables must not populate turn.agyRunIds',
    );

    fs.writeFileSync(
      path.join(tmpCopilot, sdkId, 'events.jsonl'),
      [
        JSON.stringify({ type: 'user.message', id: 'u1', timestamp: '2026-11-28T13:00:00Z', data: { content: 'summarize' } }),
        JSON.stringify({
          type: 'tool.execution_start',
          data: { toolCallId: 'tc-view', toolName: 'view', arguments: { path: 'HANDOFF.md' } },
        }),
        JSON.stringify({
          type: 'tool.execution_complete',
          data: { toolCallId: 'tc-view', success: true, result: '20260115-103000-aa11bb and 20260115-110000-cc22dd' },
        }),
        JSON.stringify({
          type: 'assistant.message',
          data: { content: 'Other session ran 20260115-110000-cc22dd' },
        }),
      ].join('\n') + '\n',
    );
    const sdkTranscript = readSdkTranscript(sdkId, { stateDir: tmpCopilot, maxTurns: 5 });
    assert.deepEqual(
      sdkTranscript?.turns[0]?.agyRunIds || [],
      [],
      'readSdkTranscript must not populate turn.agyRunIds from read-only tools or assistant prose',
    );
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
    fs.rmSync(tmpCopilot, { recursive: true, force: true });
  }
});

test('Round-3 High 1 + Low 2: read-only powershell stdout never populates turn.agyRunIds, truncated timestamp IDs & host-truncated UI messages are rejected, while genuine agy launches still extract run IDs', () => {
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-r3-extract-'));
  const runsDir = path.join(tmpAgy, 'runs');
  const otherLiveId = 'agy-emu-runner-task-a1b2c3';
  const ownLaunchId = 'agy-20260115-135500-ab12cd';
  fs.mkdirSync(path.join(runsDir, otherLiveId), { recursive: true });
  fs.mkdirSync(path.join(runsDir, ownLaunchId), { recursive: true });
  const prevAgy = process.env.AGY_RUN_STATE_DIR;
  process.env.AGY_RUN_STATE_DIR = tmpAgy;

  const tmpCopilot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-test-r3-copilot-'));
  const sdkId = 'sdk-r3-readonly-ps';
  fs.mkdirSync(path.join(tmpCopilot, sdkId), { recursive: true });

  try {
    // 1. Low 2: Reject truncated timestamp IDs (`20YYYYMM-HHMMSS-<1..5 hex>`) while keeping valid 6-hex timestamp IDs
    assert.deepEqual(
      extractAgyRunIdsFromText(
        'D:\\LocalState\\agy-run\\runs\\20260115-110000-c and runs\\20260115-110000-cc22d',
        { runsDir },
      ),
      [],
      'truncated timestamp run IDs with 1-5 hex chars must be rejected',
    );
    assert.deepEqual(
      extractAgyRunIdsFromText(
        'D:\\LocalState\\agy-run\\runs\\20260115-110000-cc22dd',
        { runsDir },
      ),
      ['20260115-110000-cc22dd'],
      'complete 6-hex timestamp run IDs must still be accepted',
    );

    // 2. High 1: Read-only powershell commands (node repro.mjs, Get-Content, Get-ChildItem, agy-runner.py progress/changes)
    //    must NEVER populate turn.agyRunIds from input or stdout
    const readOnlyTurn = normalizeAhpTurn(
      {
        id: 't-r3-readonly-ps',
        message: { text: '检查其他会话和 agy 日志' },
        responseParts: [
          {
            kind: 'toolCall',
            toolCall: {
              toolCallId: 'tc-repro',
              toolName: 'powershell',
              status: 'completed',
              toolInput: JSON.stringify({ command: 'node real_data_repro.mjs' }),
              result: {
                content: `Session a1000001 (emu-suite): delegated_running -> run_id: ${otherLiveId} and 20260115-110000-cc22dd`,
              },
            },
          },
          {
            kind: 'toolCall',
            toolCall: {
              toolCallId: 'tc-getcontent',
              toolName: 'powershell',
              status: 'completed',
              toolInput: JSON.stringify({
                command: 'Get-Content "$env:LOCALAPPDATA\\agy-run\\runs\\20260115-110000-cc22dd\\summary.json"',
              }),
              invocationMessage: 'Run Get-Content ...\\runs\\20260115-110000-c',
              result: {
                content: '{"run_id":"20260115-110000-cc22dd","status":"ok"}',
                pastTenseMessage: 'Ran Get-Content ...\\runs\\bridge-quiet-accept-20261',
              },
            },
          },
          {
            kind: 'toolCall',
            toolCall: {
              toolCallId: 'tc-progress',
              toolName: 'powershell',
              status: 'completed',
              toolInput: JSON.stringify({
                command: `python "$env:LOCALAPPDATA\\tools\\agy-runner.py" progress ${otherLiveId} --since 0`,
              }),
              result: {
                content: `RUN_DIR=D:\\LocalState\\agy-run\\runs\\${otherLiveId}`,
              },
            },
          },
        ],
        state: 'complete',
      },
      { active: false },
    );
    assert.deepEqual(
      readOnlyTurn.agyRunIds || [],
      [],
      'read-only powershell inspection commands and their stdout must NEVER populate turn.agyRunIds',
    );

    // 3. Low 2 + High 1: Genuine agy-runner.py launch skips host-truncated invocationMessage/pastTenseMessage when
    //    untruncated toolInput exists, ignores prefixed Get-Content old run paths, and captures real launch IDs
    const launchTurn = normalizeAhpTurn(
      {
        id: 't-r3-launch-ps',
        message: { text: '@Gemini 启动任务' },
        responseParts: [
          {
            kind: 'toolCall',
            toolCall: {
              toolCallId: 'tc-launch-1',
              toolName: 'powershell',
              status: 'completed',
              toolInput: JSON.stringify({
                command:
                  'Get-Content "$env:LOCALAPPDATA\\agy-run\\runs\\20260115-110000-cc22dd\\response.md" | Out-Null; python "$env:LOCALAPPDATA\\tools\\agy-runner.py" run --brief-file task.md --cwd C:\\work\\repo',
              }),
              invocationMessage: 'Run Get-Content ...\\runs\\20260115-110000-c',
              result: {
                content: '<command started in background>',
                pastTenseMessage: 'Ran ...\\runs\\bridge-quiet-accept-20261',
              },
            },
          },
          {
            kind: 'toolCall',
            toolCall: {
              toolCallId: 'tc-launch-detach',
              toolName: 'powershell',
              status: 'completed',
              toolInput: JSON.stringify({
                command: [
                  '$runId = "agy-" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + ([guid]::NewGuid().ToString("N").Substring(0,6))',
                  'Start-Process -FilePath $pyw -WindowStyle Hidden -ArgumentList @("$env:LOCALAPPDATA\\tools\\agy-runner.py", "run", "--run-id", $runId, "--brief-file", "b.md", "--cwd", "C:\\work\\repo")',
                  'Write-Output "run_id=$runId"',
                ].join('\n'),
              }),
              invocationMessage: 'Start-Process ...\\runs\\bridge-quiet-accept-20261',
              result: {
                content: `run_id=${ownLaunchId}`,
                pastTenseMessage: 'Started ...\\runs\\20260115-110000-c',
              },
            },
          },
        ],
        state: 'complete',
      },
      { active: false },
    );
    assert.deepEqual(
      launchTurn.agyRunIds,
      [ownLaunchId],
      'launch turn must keep only genuine launched run ID and exclude truncated UI strings and Get-Content old run paths',
    );

    // 4. readSdkTranscript also ignores read-only powershell stdout while capturing genuine agy-runner.py launches
    fs.writeFileSync(
      path.join(tmpCopilot, sdkId, 'events.jsonl'),
      [
        JSON.stringify({ type: 'user.message', id: 'u-r3', timestamp: '2026-11-28T15:00:00Z', data: { content: 'inspect' } }),
        JSON.stringify({
          type: 'tool.execution_start',
          data: { toolCallId: 'tc-ro', toolName: 'powershell', arguments: { command: 'node real_data_repro.mjs' } },
        }),
        JSON.stringify({
          type: 'tool.execution_complete',
          data: { toolCallId: 'tc-ro', success: true, result: `run_id: ${otherLiveId} and 20260115-110000-cc22dd` },
        }),
      ].join('\n') + '\n',
    );
    const roTranscript = readSdkTranscript(sdkId, { stateDir: tmpCopilot, maxTurns: 5 });
    assert.deepEqual(
      roTranscript?.turns[0]?.agyRunIds || [],
      [],
      'readSdkTranscript must not treat read-only powershell stdout as agy launch evidence',
    );
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgy;
    fs.rmSync(tmpAgy, { recursive: true, force: true });
    fs.rmSync(tmpCopilot, { recursive: true, force: true });
  }
});

test('vsc config manages blockedModels, pushScript, and delegatedRunsDir with graceful optional fallbacks', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-cfg-opt-'));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevBlockedEnv = process.env.VSC_BLOCKED_MODELS;
  const prevRunsEnv = process.env.VSC_DELEGATED_RUNS_DIR;
  const prevAgyEnv = process.env.AGY_RUN_STATE_DIR;
  const prevPushEnv = process.env.VSC_PUSH_SCRIPT;
  process.env.VSC_BRIDGE_STATE_DIR = tmpState;
  delete process.env.VSC_BLOCKED_MODELS;
  delete process.env.VSC_DELEGATED_RUNS_DIR;
  delete process.env.AGY_RUN_STATE_DIR;

  const captureCli = async (argv) => {
    let out = '';
    let err = '';
    const code = await runCli(argv, {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    });
    return { code, out, err };
  };

  try {
    // 1. Default blockedModels is []
    assert.deepEqual(getBlockedModels(), []);

    // 2. CLI help surfaces deny, --no-folder, set-blocked-models, set-push-script, and set-runs-dir
    const rootHelp = await captureCli(['help']);
    assert.equal(rootHelp.code, 0);
    assert.match(rootHelp.out, /--no-folder/);
    assert.match(rootHelp.out, /deny REF/);
    assert.match(rootHelp.out, /set-blocked-models/);
    assert.match(rootHelp.out, /set-push-script/);
    assert.match(rootHelp.out, /set-runs-dir/);

    // 3. set-blocked-models blocks setting a matching defaultModel, and `off` clears it
    const setBlocked = await captureCli(['config', 'set-blocked-models', 'blocked-x,auto']);
    assert.equal(setBlocked.code, 0);
    assert.deepEqual(getBlockedModels(), ['blocked-x', 'auto']);

    const refusedModel = await captureCli(['config', 'set-model', 'blocked-x-preview']);
    assert.equal(refusedModel.code, 1);
    assert.match(refusedModel.err, /blockedModels/);

    // VSC_BLOCKED_MODELS="off" overrides config.json
    process.env.VSC_BLOCKED_MODELS = 'off';
    assert.deepEqual(getBlockedModels(), []);
    delete process.env.VSC_BLOCKED_MODELS;

    const clearBlocked = await captureCli(['config', 'set-blocked-models', 'off']);
    assert.equal(clearBlocked.code, 0);
    assert.deepEqual(getBlockedModels(), []);

    // 4. set-runs-dir & VSC_DELEGATED_RUNS_DIR="off" graceful disablement
    const customRuns = path.join(tmpState, 'custom-runs');
    const setRuns = await captureCli(['config', 'set-runs-dir', customRuns]);
    assert.equal(setRuns.code, 0);
    assert.equal(getDelegatedRunsDir(), path.resolve(customRuns));

    const disableRuns = await captureCli(['config', 'set-runs-dir', 'off']);
    assert.equal(disableRuns.code, 0);
    assert.equal(getDelegatedRunsDir(), '');

    // 5. locatePushHelper discovers state-dir push-helper.mjs when VSC_PUSH_SCRIPT is unset, and respects "off"
    delete process.env.VSC_PUSH_SCRIPT;
    assert.equal(locatePushHelper(), null);
    const nodeHelper = path.join(tmpState, 'push-helper.mjs');
    fs.writeFileSync(nodeHelper, 'console.log("pushed");\n', 'utf8');
    assert.equal(locatePushHelper(), nodeHelper);
    const disablePush = await captureCli(['config', 'set-push-script', 'off']);
    assert.equal(disablePush.code, 0);
    assert.equal(locatePushHelper(), null);
  } finally {
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevBlockedEnv === undefined) delete process.env.VSC_BLOCKED_MODELS;
    else process.env.VSC_BLOCKED_MODELS = prevBlockedEnv;
    if (prevRunsEnv === undefined) delete process.env.VSC_DELEGATED_RUNS_DIR;
    else process.env.VSC_DELEGATED_RUNS_DIR = prevRunsEnv;
    if (prevAgyEnv === undefined) delete process.env.AGY_RUN_STATE_DIR;
    else process.env.AGY_RUN_STATE_DIR = prevAgyEnv;
    if (prevPushEnv === undefined) delete process.env.VSC_PUSH_SCRIPT;
    else process.env.VSC_PUSH_SCRIPT = prevPushEnv;
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('applyHermeticEnv scrubs all ambient VSC_*, delegated, and push environment variables, and configurable delegatedLauncher + ^prefix blockedModels work', () => {
  // 1. Unified hermetic env scrubber removes every ambient VSC_* / AGY_RUN_STATE_DIR / PASEO_CLI_PATH / EXPO_PUSH_TOKEN key
  const fakeEnv = {
    PATH: '/usr/bin',
    VSC_DEFAULT_MODEL: 'ambient-model',
    VSC_BLOCKED_MODELS: 'claude',
    VSC_DELEGATED_RUNS_DIR: '/ambient/runs',
    VSC_DELEGATED_LAUNCHER: 'ambient-runner.py',
    VSC_DISABLE_PHONE_PUSH: '1',
    VSC_CODE_CLI: '/ambient/code',
    vsc_custom_extra: 'leak',
    AGY_RUN_STATE_DIR: '/ambient/agy',
    PASEO_CLI_PATH: '/ambient/paseo',
    EXPO_PUSH_TOKEN: 'secret',
    PRIVACY_DENYLIST_FILE: '/ambient/denylist',
  };
  applyHermeticEnv(fakeEnv, {
    stateDir: '/tmp/h/state',
    endpointsDir: '/tmp/h/endpoints',
    userDataDir: '/tmp/h/user-data',
    copilotDir: '/tmp/h/copilot',
    delegatedStateDir: '/tmp/h/agy-runs',
  });
  assert.equal(fakeEnv.VSC_DEFAULT_MODEL, undefined);
  assert.equal(fakeEnv.VSC_BLOCKED_MODELS, undefined);
  assert.equal(fakeEnv.VSC_DELEGATED_RUNS_DIR, undefined);
  assert.equal(fakeEnv.VSC_DELEGATED_LAUNCHER, undefined);
  assert.equal(fakeEnv.VSC_DISABLE_PHONE_PUSH, undefined);
  assert.equal(fakeEnv.VSC_CODE_CLI, undefined);
  assert.equal(fakeEnv.vsc_custom_extra, undefined);
  assert.equal(fakeEnv.PASEO_CLI_PATH, undefined);
  assert.equal(fakeEnv.EXPO_PUSH_TOKEN, undefined);
  assert.equal(fakeEnv.PRIVACY_DENYLIST_FILE, undefined);
  assert.equal(fakeEnv.VSC_TEST_HERMETIC, '1');
  assert.equal(fakeEnv.VSC_PUSH_SCRIPT, '');
  assert.equal(fakeEnv.AGY_RUN_STATE_DIR, '/tmp/h/agy-runs');
  assert.equal(fakeEnv.PATH, '/usr/bin');

  // 2. Optional ^ prefix anchor on blockedModels matches prefix only, while plain rules match substring
  const rules = ['^auto', 'blocked-sub'];
  assert.equal(findMatchingBlockedModelRule('auto', rules), '^auto');
  assert.equal(findMatchingBlockedModelRule({ id: 'auto-fast', name: 'Auto Fast' }, rules), '^auto');
  assert.equal(findMatchingBlockedModelRule({ id: 'claude-auto-coder', name: 'Claude Auto Coder' }, rules), null);
  assert.equal(findMatchingBlockedModelRule('vendor/blocked-sub-v1', rules), 'blocked-sub');
  assert.equal(
    validateModelPolicy('claude-auto-coder', [{ id: 'claude-auto-coder', name: 'Claude Auto Coder' }], { blockedModels: rules }),
    'claude-auto-coder',
  );
  assert.throws(
    () => validateModelPolicy('auto-fast', [{ id: 'auto-fast', name: 'Auto Fast' }], { blockedModels: rules }),
    /MODEL_FORBIDDEN|blockedModels/,
  );

  // 3. Configurable delegatedLauncher (via VSC_DELEGATED_LAUNCHER or config) recognizes custom runner scripts cleanly
  const prevLauncher = process.env.VSC_DELEGATED_LAUNCHER;
  try {
    process.env.VSC_DELEGATED_LAUNCHER = 'custom-delegate.py';
    assert.deepEqual(getDelegatedLaunchers(), ['custom-delegate.py']);
    assert.equal(isAgyLaunchCommand('python custom-delegate.py run --run-id demo-run-01'), true);
    assert.equal(isAgyReadonlyCommand('python custom-delegate.py progress demo-run-01'), true);
    assert.equal(isAgyLaunchCommand('python custom-delegate.py progress demo-run-01'), false);
    assert.equal(isDelegatedLauncherLabel('custom-delegate'), true);
    assert.equal(isDelegatedLauncherLabel('unrelated-helper'), false);
  } finally {
    if (prevLauncher === undefined) delete process.env.VSC_DELEGATED_LAUNCHER;
    else process.env.VSC_DELEGATED_LAUNCHER = prevLauncher;
  }
});

test('cross-platform folder labels, normalizeDirKey, and platform push-helper discovery work across Windows and POSIX', () => {
  assert.equal(
    folderLabelForSession({ workingDirectories: ['file:///d%3A/Projects/demo/paseo-vscode-bridge'] }),
    'paseo-vscode-bridge',
  );
  assert.equal(
    folderLabelForSession({ workingDirectories: ['file:///workspace/demo/paseo-vscode-bridge'] }),
    'paseo-vscode-bridge',
  );
  assert.equal(pathBasenameCrossPlatform('C:\\w\\beta\\'), 'beta');
  assert.equal(pathBasenameCrossPlatform('/workspace/w/beta/'), 'beta');
  assert.equal(normalizeDirKey('C:\\Work\\Beta\\'), normalizeDirKey('file:///c%3A/work/beta'));

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-push-plat-'));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  const prevPush = process.env.VSC_PUSH_SCRIPT;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  process.env.VSC_BRIDGE_STATE_DIR = tmpState;
  delete process.env.VSC_PUSH_SCRIPT;

  try {
    const shHelper = path.join(tmpState, 'push-helper.sh');
    fs.writeFileSync(shHelper, '#!/bin/sh\necho pushed\n', 'utf8');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    assert.equal(locatePushHelper(), shHelper);
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    assert.equal(locatePushHelper(), shHelper);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    assert.equal(locatePushHelper(), null);

    const cmdHelper = path.join(tmpState, 'push-helper.cmd');
    fs.writeFileSync(cmdHelper, '@echo pushed\r\n', 'utf8');
    assert.equal(locatePushHelper(), cmdHelper);
  } finally {
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    if (prevPush === undefined) delete process.env.VSC_PUSH_SCRIPT;
    else process.env.VSC_PUSH_SCRIPT = prevPush;
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('findHostDefaultEligibleModel and extractTurnThinkingInfo pick eligible host default without guessing and report tier truthfully', async () => {
  const { extractModelDefaultThinking, findHostDefaultEligibleModel } = await import('../../server/lib/protocol.mjs');
  const { extractTurnThinkingInfo } = await import('../../server/lib/format.mjs');

  const list = [
    { id: 'blocked-model-x', name: 'Blocked Model X', policyState: 'enabled', isDefault: true },
    { id: 'gpt-4.1', name: 'GPT-4.1', policyState: 'enabled', isDefault: false },
    { id: 'gpt-5.1', name: 'GPT-5.1', policyState: 'enabled', isDefault: true, configSchema: { properties: { thinkingLevel: { enum: ['low', 'medium', 'high'], default: 'medium' } } } },
  ];
  assert.equal(findHostDefaultEligibleModel(list, ['blocked-model-x', '^auto'])?.id, 'gpt-5.1');
  assert.equal(extractModelDefaultThinking(list[2]), 'medium');
  assert.equal(findHostDefaultEligibleModel([], []), null);

  assert.deepEqual(
    extractTurnThinkingInfo({ message: { model: { id: 'gpt-5.1', config: { thinkingLevel: 'high' } } } }),
    { thinking: 'high', thinkingSource: 'explicit' },
  );
  assert.deepEqual(
    extractTurnThinkingInfo({ message: { model: { id: 'gpt-5.1' } } }),
    { thinking: null, thinkingSource: 'host_unexposed' },
  );
});

test('CLI supports read state, native rename/archive and host pin sync with privacy-safe push labels and intermediate backgroundWork wait suppression', async () => {
  const {
    fetchBridgeSessions,
    setBridgeSessionArchived,
    setBridgeSessionPinned,
    setBridgeSessionRead,
    setBridgeSessionTitle,
    waitForTurnOnClient,
  } = await import('../../server/lib/commands.mjs');
  const {
    resolveSafePushSessionLabel,
    setPhonePushTransport,
    setVscodePinSyncTransport,
    updateUiState,
    writeConfig,
  } = await import('../../server/lib/runtime.mjs');
  const { ActionType, AhpClient, SessionStatus } = await import('../../server/lib/protocol.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-cli-unread-'));
  const entriesDir = path.join(tmp, 'entries');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(entriesDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = stateDir;

  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\vsc-cli-unread-${process.pid}-${Date.now()}`
      : path.join(tmp, 'ahp.sock');
  const token = 'unread-test-token';
  fs.writeFileSync(
    path.join(entriesDir, 'ep.json'),
    JSON.stringify({
      schemaVersion: 2,
      type: 'editor',
      pid: process.pid,
      instanceId: 'unread-inst',
      protocolVersion: '1.2.0',
      connectionToken: token,
      endpoint: { type: 'socket', path: pipePath },
    }),
    'utf8',
  );

  const sessA = 'ahp-session:/aaaa1111-0000-0000-0000-000000000001';
  const chatA1 = 'ahp-chat:/ca111111-0000-0000-0000-000000000001';
  const chatA2 = 'ahp-chat:/ca222222-0000-0000-0000-000000000002';
  const sessErr = 'ahp-session:/eeee2222-0000-0000-0000-000000000002';
  const chatErr = 'ahp-chat:/ce222222-0000-0000-0000-000000000002';

  let sessAStatus = SessionStatus.Idle | SessionStatus.IsRead;
  let sessATitle = 'Sensitive Secret Project Alpha';
  let chatA1Status = SessionStatus.Idle | SessionStatus.IsRead;
  let chatA2Status = SessionStatus.Idle; // unread interactive subchat!
  const dispatchedActions = [];
  let waitChatBgWork = [{ id: 'bg-1', command: 'npm test', status: 'running' }];
  let waitTurnState = 'running';
  let serverApi = null;

  const srv = createMockWsServer({
    expectedToken: token,
    onClient: (api) => {
    serverApi = api;
    let clientId = '';
    api.onText = (raw) => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        clientId = String(msg.params?.clientId || '');
        api.sendText(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '1.2.0', serverSeq: 1, snapshots: [] },
          }),
        );
      } else if (msg.method === 'listSessions') {
        api.sendText(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              items: [
                {
                  resource: sessA,
                  defaultChat: chatA1,
                  provider: 'copilotcli',
                  title: sessATitle,
                  status: sessAStatus,
                  modifiedAt: '2026-12-01T10:00:00Z',
                  workingDirectories: ['file:///workspace/secret-alpha'],
                  chats: [
                    { resource: chatA1, title: 'Main', status: chatA1Status, interactivity: 'interactive' },
                    { resource: chatA2, title: 'Followup', status: chatA2Status, interactivity: 'interactive' },
                  ],
                },
                {
                  resource: sessErr,
                  defaultChat: chatErr,
                  provider: 'copilotcli',
                  title: 'Ended Error Session',
                  status: SessionStatus.Error | SessionStatus.IsRead,
                  modifiedAt: '2026-12-01T09:00:00Z',
                  workingDirectories: [],
                  chats: [{ resource: chatErr, title: 'Main', status: SessionStatus.Error | SessionStatus.IsRead }],
                },
              ],
            },
          }),
        );
      } else if (msg.method === 'subscribe') {
        const ch = String(msg.params?.channel || '');
        if (ch === sessA) {
          api.sendText(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: sessA,
                  fromSeq: 1,
                  state: {
                    title: sessATitle,
                    status: sessAStatus,
                    defaultChat: chatA1,
                    chats: [
                      { resource: chatA1, title: 'Main', status: chatA1Status, interactivity: 'interactive' },
                      { resource: chatA2, title: 'Followup', status: chatA2Status, interactivity: 'interactive' },
                    ],
                  },
                },
              },
            }),
          );
        } else {
          api.sendText(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                snapshot: {
                  resource: ch,
                  fromSeq: 1,
                  state: {
                    status: SessionStatus.InProgress,
                    backgroundWork: waitChatBgWork,
                    ...(waitTurnState === 'running'
                      ? {
                          activeTurn: {
                            id: 'turn-wait-1',
                            userMessage: { text: 'run suite' },
                            responseParts: [{ kind: 'markdown', content: 'working' }],
                          },
                          turns: [],
                        }
                      : {
                          turns: [
                            {
                              id: 'turn-wait-1',
                              state: 'complete',
                              userMessage: { text: 'run suite' },
                              responseParts: [{ kind: 'markdown', content: 'done' }],
                            },
                          ],
                        }),
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === 'dispatchAction') {
        const channel = String(msg.params?.channel || '');
        const action = msg.params?.action || {};
        dispatchedActions.push({ channel, action });
        if (action.type === ActionType.SessionIsReadChanged) {
          sessAStatus = action.isRead ? (SessionStatus.Idle | SessionStatus.IsRead) : SessionStatus.Idle;
        } else if (action.type === ActionType.SessionTitleChanged) {
          sessATitle = action.title;
        } else if (action.type === ActionType.SessionIsArchivedChanged) {
          sessAStatus = action.isArchived
            ? (sessAStatus | SessionStatus.IsArchived)
            : (sessAStatus & ~SessionStatus.IsArchived);
        } else if (action.type === ActionType.ChatIsReadChanged) {
          if (channel === chatA1) {
            chatA1Status = action.isRead ? (SessionStatus.Idle | SessionStatus.IsRead) : SessionStatus.Idle;
          } else if (channel === chatA2) {
            chatA2Status = action.isRead ? (SessionStatus.Idle | SessionStatus.IsRead) : SessionStatus.Idle;
          }
        }
        api.sendText(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'action',
            params: {
              channel,
              seq: dispatchedActions.length + 1,
              origin: { clientId, clientSeq: msg.params?.clientSeq },
              action,
            },
          }),
        );
      }
    };
  },
  });

  await new Promise((resolve) => srv.listen(pipePath, resolve));
  const pushes = [];
  const restorePush = setPhonePushTransport((req) => {
    pushes.push(req);
    return { ok: true, status: 'pushed', message: req.message };
  });
  const pinSyncRequests = [];
  const restorePinSync = setVscodePinSyncTransport((req) => {
    pinSyncRequests.push(req);
    return {
      ok: true,
      hostSynced: true,
      isPinned: req.isPinned,
    };
  });

  try {
    // 1. Terminal Error session is NOT included in `active: true`
    const activeLs = await fetchBridgeSessions({ active: true, endpointOptions: { entriesDir } });
    assert.equal(activeLs.sessions.some((s) => s.resource === sessErr), false, 'terminal Error session must never appear in active list');

    // 2. Mark session unread -> dispatches session/isReadChanged + chat/isReadChanged and appears in `unread: true`
    const markUnreadRes = await setBridgeSessionRead(sessA, false, { endpointOptions: { entriesDir } });
    assert.equal(markUnreadRes.ok, true);
    assert.equal(markUnreadRes.isRead, false);
    assert.equal(markUnreadRes.hostSynced, true);

    const unreadLs = await fetchBridgeSessions({ unread: true, endpointOptions: { entriesDir } });
    assert.equal(unreadLs.sessions.length, 1);
    assert.equal(unreadLs.sessions[0].resource, sessA);
    assert.equal(unreadLs.sessions[0].isRead, false);

    // 3. Mark multi-chat session read -> dispatches chat/isReadChanged on unread interactive subchat chatA2 so host does not clamp back to unread
    dispatchedActions.length = 0;
    const markReadRes = await setBridgeSessionRead(sessA, true, { endpointOptions: { entriesDir } });
    assert.equal(markReadRes.ok, true);
    assert.equal(markReadRes.isRead, true);
    assert.ok(
      dispatchedActions.some((d) => d.channel === chatA2 && d.action.type === ActionType.ChatIsReadChanged && d.action.isRead === true),
      'marking multi-chat session read must also mark unread interactive subchat read',
    );
    assert.ok(
      dispatchedActions.some((d) => d.channel === sessA && d.action.type === ActionType.SessionIsReadChanged && d.action.isRead === true),
    );

    const unreadAfterRead = await fetchBridgeSessions({ unread: true, endpointOptions: { entriesDir } });
    assert.equal(unreadAfterRead.sessions.length, 0);

    // 4. Rename is a native Agent Host action and is visible on the next list
    const renameRes = await setBridgeSessionTitle(sessA, 'Renamed Alpha Session', {
      endpointOptions: { entriesDir },
    });
    assert.equal(renameRes.title, 'Renamed Alpha Session');
    assert.equal(renameRes.hostSynced, true);
    assert.ok(
      dispatchedActions.some(
        (d) =>
          d.channel === sessA &&
          d.action.type === ActionType.SessionTitleChanged &&
          d.action.title === 'Renamed Alpha Session',
      ),
    );
    const renamedList = await fetchBridgeSessions({ endpointOptions: { entriesDir } });
    assert.equal(renamedList.sessions.find((s) => s.resource === sessA)?.title, 'Renamed Alpha Session');

    // 5. Pin is dispatched through the VS Code companion command bridge and
    // remains optimistic locally until Agents workspace state catches up.
    const pinRes = await setBridgeSessionPinned(sessA, true, { endpointOptions: { entriesDir } });
    assert.equal(pinRes.isPinned, true);
    assert.equal(pinRes.hostSynced, true);
    assert.equal(pinRes.pinSource, 'vscode');
    assert.equal(pinSyncRequests.at(-1)?.vscodeSessionUri, `agent-host-copilotcli:/${sessA.split('/').at(-1)}`);
    const pinnedList = await fetchBridgeSessions({ endpointOptions: { entriesDir } });
    assert.equal(pinnedList.sessions.find((s) => s.resource === sessA)?.isPinned, true);
    assert.equal(pinnedList.sessions.find((s) => s.resource === sessA)?.pinSource, 'vscode');

    // 6. Archive is native; hidden from the ordinary list and recoverable via archived listing.
    const archiveRes = await setBridgeSessionArchived(sessA, true, {
      endpointOptions: { entriesDir },
    });
    assert.equal(archiveRes.isArchived, true);
    assert.equal(
      (await fetchBridgeSessions({ endpointOptions: { entriesDir } })).sessions.some(
        (s) => s.resource === sessA,
      ),
      false,
    );
    const archivedList = await fetchBridgeSessions({
      archived: true,
      endpointOptions: { entriesDir },
    });
    assert.equal(archivedList.sessions.some((s) => s.resource === sessA), true);
    await setBridgeSessionArchived(sessA, false, { endpointOptions: { entriesDir } });

    // 7. Privacy-safe push labels: default #shortId vs user-approved alias (never raw title)
    writeConfig({});
    assert.equal(resolveSafePushSessionLabel(sessA), '对话 #aaaa1111');
    updateUiState({
      sessionAlias: { sessionUri: sessA, alias: '模块A验收' },
    });
    assert.equal(resolveSafePushSessionLabel(sessA), '模块A验收 (#aaaa1111)');

    // 8. waitForTurnOnClient does NOT exit or push prematurely on intermediate ChatTurnComplete while backgroundWork is still attached
    const client = await AhpClient.connect({
      schemaVersion: 2,
      type: 'editor',
      pid: process.pid,
      instanceId: 'unread-inst',
      protocolVersion: '1.2.0',
      connectionToken: token,
      endpoint: { type: 'socket', path: pipePath },
    });
    try {
      const nullIo = { stdout: { write() {} }, stderr: { write() {} } };
      const waitPromise = waitForTurnOnClient(
        client,
        {
          sessionUri: sessA,
          chatUri: chatA1,
          title: sessATitle,
          timeoutSec: 5,
          push: true,
        },
        nullIo,
      );
      await new Promise((r) => setTimeout(r, 40));
      // Emit intermediate ChatTurnComplete while waitChatBgWork still has running background task
      waitTurnState = 'complete';
      serverApi.sendText(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'action',
          params: {
            channel: chatA1,
            seq: 50,
            action: { type: ActionType.ChatTurnComplete, turnId: 'turn-wait-1' },
          },
        }),
      );
      let settledEarly = false;
      void waitPromise.then(() => {
        settledEarly = true;
      });
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(settledEarly, false, 'waitForTurnOnClient must not finish while backgroundWork is still attached');
      assert.equal(pushes.length, 0, 'intermediate completion must not send phone push');

      // Clear backgroundWork and emit final turn complete -> now wait settles and sends ONE privacy-safe push!
      waitChatBgWork = [];
      serverApi.sendText(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'action',
          params: {
            channel: chatA1,
            seq: 51,
            action: { type: ActionType.ChatTurnComplete, turnId: 'turn-wait-2' },
          },
        }),
      );
      const waitOutcome = await waitPromise;
      assert.equal(waitOutcome.state, 'done');
      assert.equal(pushes.length, 1);
      assert.ok(pushes[0].message.includes('模块A验收 (#aaaa1111)'));
      assert.ok(!pushes[0].message.includes('Sensitive Secret Project Alpha'));
      assert.equal(pushes[0].cwd, null);

      // 9. waitForTurnOnClient WITH explicit `turnId` (as passed by `vsc send --wait --push` & `vsc approve --wait --push`)
      //    ALSO suppresses intermediate completion while backgroundWork is running, then settles on the final wakeup turn!
      pushes.length = 0;
      waitTurnState = 'running';
      waitChatBgWork = [{ id: 'bw-2', kind: 'shell', label: 'bg-task', command: 'node worker.mjs' }];
      const waitWithTurnIdPromise = waitForTurnOnClient(
        client,
        {
          sessionUri: sessA,
          chatUri: chatA1,
          title: sessATitle,
          timeoutSec: 5,
          push: true,
          expectTurnStart: true,
          turnId: 'turn-send-1',
        },
        nullIo,
      );
      await new Promise((r) => setTimeout(r, 40));
      waitTurnState = 'complete';
      serverApi.sendText(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'action',
          params: {
            channel: chatA1,
            seq: 60,
            action: { type: ActionType.ChatTurnComplete, turnId: 'turn-send-1' },
          },
        }),
      );
      let settledTurnIdEarly = false;
      void waitWithTurnIdPromise.then(() => {
        settledTurnIdEarly = true;
      });
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(
        settledTurnIdEarly,
        false,
        'waitForTurnOnClient with turnId must not exit while backgroundWork is still running',
      );
      assert.equal(
        pushes.length,
        0,
        'waitForTurnOnClient with turnId must not send intermediate completion push',
      );

      // Wakeup turn-send-2 finishes after backgroundWork clears -> settles and sends 1 push!
      waitChatBgWork = [];
      serverApi.sendText(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'action',
          params: {
            channel: chatA1,
            seq: 61,
            action: { type: ActionType.ChatTurnComplete, turnId: 'turn-send-2' },
          },
        }),
      );
      const waitTurnIdOutcome = await waitWithTurnIdPromise;
      assert.equal(waitTurnIdOutcome.state, 'done');
      assert.equal(pushes.length, 1);
    } finally {
      client.close();
    }
  } finally {
    restorePush();
    restorePinSync();
    await new Promise((resolve) => srv.close(resolve));
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VS Code Agents workspace pin cache is read strictly read-only and mapped to AHP resources', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const {
    clearSessionIdentityAliasCache,
    readVscodeAgentPinnedSessionsReadOnly,
  } = await import('../../server/lib/store.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-pin-cache-'));
  const dbPath = path.join(tmp, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
      'agentSessions.state.cache',
      JSON.stringify([
        { resource: 'agent-host-copilotcli:/pinned', pinned: true, archived: false },
        { resource: 'agent-host-copilotcli:/plain', pinned: false, archived: false },
      ]),
    );
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
      'sessionsListControl.pinnedSessions',
      JSON.stringify([
        'local-agent-host:agent-host-copilotcli:/current-pinned',
      ]),
    );
  } finally {
    db.close();
  }
  try {
    clearSessionIdentityAliasCache();
    const pinned = readVscodeAgentPinnedSessionsReadOnly({ dbPaths: [dbPath] });
    assert.equal(pinned.has('agent-host-copilotcli:/pinned'), true);
    assert.equal(pinned.has('ahp-session:/pinned'), true);
    assert.equal(pinned.has('ahp-session:/plain'), false);
    assert.equal(pinned.has('local-agent-host:agent-host-copilotcli:/current-pinned'), true);
    assert.equal(pinned.has('ahp-session:/current-pinned'), true);
  } finally {
    clearSessionIdentityAliasCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('host-synced pin overrides survive storage lag then adopt later native VS Code changes', async () => {
  const {
    readUiState,
    reconcileHostPinStateOverrides,
    resolveStoredSessionPinState,
    updateUiState,
  } = await import('../../server/lib/runtime.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-pin-reconcile-'));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  const resource = 'ahp-session:/pin-reconcile';
  try {
    assert.equal(readUiState().mobileDensity, 'balanced');
    updateUiState({ mobileDensity: 'compact' });
    assert.equal(readUiState().mobileDensity, 'compact');
    updateUiState({
      pinStateOverride: {
        sessionUri: resource,
        record: {
          isPinned: true,
          hostSynced: true,
          hostAcked: false,
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
      },
    });

    const beforeFlush = reconcileHostPinStateOverrides(new Set());
    assert.equal(beforeFlush.changed, false, 'stale workspace storage must not overwrite an accepted command');
    assert.equal(readUiState().pinStateOverrides?.[resource]?.hostAcked, false);

    const observed = reconcileHostPinStateOverrides(new Set([resource]));
    assert.equal(observed.changed, true);
    assert.equal(readUiState().pinStateOverrides?.[resource]?.hostAcked, true);

    const nativeUnpin = reconcileHostPinStateOverrides(new Set());
    assert.equal(nativeUnpin.changed, true);
    assert.equal(readUiState().pinStateOverrides?.[resource], undefined);
    assert.deepEqual(
      resolveStoredSessionPinState(resource, new Set(), readUiState()),
      { isPinned: false, pinSource: null },
    );

    updateUiState({
      pinStateOverride: {
        sessionUri: resource,
        record: {
          isPinned: true,
          hostSynced: false,
          hostPinnedAtWrite: false,
          updatedAt: '2026-12-06T00:01:00.000Z',
        },
      },
    });
    assert.equal(reconcileHostPinStateOverrides(new Set()).changed, false);
    assert.equal(readUiState().pinStateOverrides?.[resource]?.isPinned, true);
    const nativePinDuringFallback = reconcileHostPinStateOverrides(new Set([resource]));
    assert.equal(nativePinDuringFallback.changed, true);
    assert.equal(readUiState().pinStateOverrides?.[resource], undefined);
    assert.deepEqual(
      resolveStoredSessionPinState(resource, new Set([resource]), readUiState()),
      { isPinned: true, pinSource: 'vscode' },
    );
  } finally {
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('waitForTurnOnClient waits for live non-archived subchats before final push while ignoring archived subchats', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-wait-subchats-'));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;

  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\vsc-wait-sub-${crypto.randomUUID()}`
      : path.join(tmp, 'wait-sub.sock');
  const authToken = 'wait-sub-token';
  const sessionUri = 'ahp-session:/00000000-0000-4000-8000-000000000091';
  const rootChat = 'ahp-chat:/root-aa01';
  const liveSubChat = 'ahp-chat:/sub-live-aa02';
  const archivedSubChat = 'ahp-chat:/sub-arch-aa03';

  let rootTurnState = 'running';
  let liveSubStatus = SessionStatus.InProgress;
  let serverApi = null;

  const srv = createMockWsServer({
    expectedToken: authToken,
    onClient: (api) => {
      serverApi = api;
    api.onText = (raw) => {
      const msg = JSON.parse(raw);
      if (msg.method === 'initialize') {
        api.sendText(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '1.2.0', serverSeq: 1, snapshots: [] },
          }),
        );
      } else if (msg.method === 'subscribe') {
        const ch = msg.params?.resource || msg.params?.channel;
        if (ch === sessionUri) {
          api.sendText(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                serverSeq: 1,
                snapshot: {
                  resource: sessionUri,
                  state: {
                    title: 'Subchat Wait Session',
                    status: SessionStatus.InProgress,
                    defaultChat: rootChat,
                    chats: [
                      {
                        resource: rootChat,
                        title: '(默认对话)',
                        status: rootTurnState === 'running' ? SessionStatus.InProgress : SessionStatus.Idle,
                      },
                      {
                        resource: liveSubChat,
                        title: 'Live Subagent',
                        status: liveSubStatus,
                        origin: { kind: 'tool' },
                      },
                      {
                        resource: archivedSubChat,
                        title: 'Archived Subagent',
                        status: SessionStatus.InProgress | SessionStatus.IsArchived,
                        origin: { kind: 'tool' },
                      },
                    ],
                    inputNeeded: [],
                  },
                },
              },
            }),
          );
        } else {
          const tObj = { id: 't-sub-1', state: rootTurnState, responseParts: [] };
          api.sendText(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                serverSeq: 1,
                snapshot: {
                  resource: rootChat,
                  state: {
                    status: rootTurnState === 'running' ? SessionStatus.InProgress : SessionStatus.Idle,
                    turns: rootTurnState === 'complete' ? [tObj] : [],
                    ...(rootTurnState === 'running' ? { activeTurn: tObj } : {}),
                  },
                },
              },
            }),
          );
        }
      } else if (msg.method === 'unsubscribe') {
        if (typeof msg.id === 'number') {
          api.sendText(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        }
      }
    };
    },
  });

  await new Promise((resolve) => srv.listen(pipePath, resolve));

  const pushes = [];
  const restorePush = setPhonePushTransport(async (req) => {
    pushes.push(req);
    return { ok: true, status: 'pushed', delivery: 'delivered', message: req.state };
  });
  const nullIo = { stdout: { write() {} }, stderr: { write() {} } };

  try {
    const client = await AhpClient.connect(
      {
        schemaVersion: 2,
        type: 'editor',
        pid: process.pid,
        instanceId: 'wait-sub-inst',
        protocolVersion: '1.2.0',
        connectionToken: authToken,
        endpoint: { type: 'socket', path: pipePath },
      },
      { initialSubscriptions: [] },
    );
    try {
      const waitPromise = waitForTurnOnClient(
        client,
        {
          sessionUri,
          chatUri: rootChat,
          title: 'Subchat Wait Session',
          timeoutSec: 5,
          push: true,
          expectTurnStart: true,
          turnId: 't-sub-1',
        },
        nullIo,
      );
      await new Promise((r) => setTimeout(r, 40));

      // Root turn completes while liveSubChat is still InProgress -> must stay waiting (0 pushes)
      rootTurnState = 'complete';
      serverApi.sendText(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'action',
          params: {
            channel: rootChat,
            seq: 10,
            action: { type: ActionType.ChatTurnComplete, turnId: 't-sub-1' },
          },
        }),
      );
      let settledEarly = false;
      void waitPromise.then(() => {
        settledEarly = true;
      });
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(settledEarly, false, 'must not settle while live non-archived subchat is running');
      assert.equal(pushes.length, 0);

      // Live subchat finishes (archivedSubChat STILL has InProgress | IsArchived!) -> settles and pushes once!
      liveSubStatus = SessionStatus.Idle | SessionStatus.IsRead;
      serverApi.sendText(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'action',
          params: {
            channel: sessionUri,
            seq: 11,
            action: {
              type: ActionType.SessionChatUpdated,
              summary: { resource: liveSubChat, title: 'Live Subagent', status: liveSubStatus },
            },
          },
        }),
      );
      const outcome = await waitPromise;
      assert.equal(outcome.state, 'done');
      assert.equal(pushes.length, 1);
    } finally {
      client.close();
    }
  } finally {
    restorePush();
    await new Promise((resolve) => srv.close(resolve));
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
