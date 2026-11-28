#!/usr/bin/env node
/**
 * Live VS Code Agent Host Protocol contract test (STRICTLY READ-ONLY).
 *
 * Rerun this script after every VS Code update to verify that:
 * 1. Endpoint registry schema v2 discovery succeeds (without printing connectionToken)
 * 2. Endpoint protocolVersion is within our verified range (1.0.x–1.2.x)
 * 3. WebSocket upgrade + AHP `initialize` handshake succeed
 * 4. `RootState.agents` includes `copilotcli` with non-empty models
 * 5. `listSessions` over AHP matches `code agent ps --json -a`
 * 6. Read-only `subscribe` on one session + its default chat returns expected state shapes
 * 7. Read-only `agent-host.db` `chats_v2` lookup works
 */

import assert from 'node:assert/strict';
import {
  AhpClient,
  checkProtocolVersion,
  discoverEndpoints,
  redactEndpoint,
  ROOT_CHANNEL,
} from '../../server/lib/protocol.mjs';
import { getCodeVersion, runCodeAgentPs } from '../../server/lib/runtime.mjs';
import { defaultAgentHostDbPath, lookupSessionChatsReadOnly } from '../../server/lib/store.mjs';

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    const info = await fn();
    passed += 1;
    console.log(`PASS  ${name}${info ? ' — ' + info : ''}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name} — ${err?.message || err}`);
  }
}

let endpoint = null;
let client = null;
let ahpSessions = [];

await check('code --version', async () => {
  const v = await getCodeVersion();
  assert.ok(v && v.version && v.version !== 'unknown', 'code CLI not found or returned empty version');
  return `${v.version} (${v.commit.slice(0, 10)})`;
});

await check('endpoint discovery (redacted)', async () => {
  const eps = discoverEndpoints();
  assert.ok(eps.length > 0, 'No live VS Code agent-host endpoint found');
  endpoint = eps[0];
  const safe = redactEndpoint(endpoint);
  assert.equal(safe.connectionToken, '<redacted>');
  return `type=${safe.type}, pid=${safe.pid}, protocolVersion=${safe.protocolVersion}, transport=${safe.endpoint.type}`;
});

await check('protocolVersion compatibility', async () => {
  assert.ok(endpoint, 'Missing endpoint');
  const vc = checkProtocolVersion(endpoint.protocolVersion);
  assert.equal(vc.known, true, vc.reason || 'Unknown protocolVersion');
  return vc.version;
});

await check('WebSocket upgrade + AHP initialize + RootState', async () => {
  assert.ok(endpoint, 'Missing endpoint');
  client = await AhpClient.connect(endpoint, { initialSubscriptions: [ROOT_CHANNEL] });
  assert.ok(client.initResult?.protocolVersion, 'Missing negotiated protocolVersion');
  const vc = checkProtocolVersion(client.initResult.protocolVersion);
  assert.equal(vc.known, true, vc.reason);
  const models = client.getProviderModels('copilotcli');
  assert.ok(models.length > 0, 'No models advertised for copilotcli');
  return `negotiated=${client.initResult.protocolVersion}, copilotcli models=${models.length}`;
});

await check('AHP listSessions matches code agent ps --json -a', async () => {
  assert.ok(client, 'Not connected');
  ahpSessions = await client.listSessions();
  const psSessions = await runCodeAgentPs({ all: true });
  const aSet = new Set(ahpSessions.map((s) => s.resource));
  const pSet = new Set(psSessions.map((s) => s.resource));
  assert.equal(aSet.size, pSet.size, `count mismatch: AHP=${aSet.size}, ps=${pSet.size}`);
  for (const r of aSet) {
    assert.ok(pSet.has(r), `Session ${r} in AHP listSessions missing from code agent ps`);
  }
  return `${ahpSessions.length} sessions matched`;
});

await check('read-only subscribe session + defaultChat', async () => {
  assert.ok(client, 'Not connected');
  const sample = ahpSessions.find((s) => s.defaultChat) || ahpSessions[0];
  if (!sample) return 'skipped (no sessions)';
  const sessSub = await client.subscribe(sample.resource);
  const sessState = sessSub?.snapshot?.state;
  assert.ok(sessState && Array.isArray(sessState.chats), 'SessionState.chats missing');
  const chatUri = sessState.defaultChat || sessState.chats[0]?.resource;
  assert.ok(chatUri, 'No chat URI on session');
  const chatSub = await client.subscribe(chatUri, { view: { turns: 1 } });
  const chatState = chatSub?.snapshot?.state;
  assert.ok(chatState && Array.isArray(chatState.turns), 'ChatState.turns missing');
  client.unsubscribe(chatUri);
  client.unsubscribe(sample.resource);
  return `session=${sample.resource.slice(0, 22)}…, chats=${sessState.chats.length}, turns=${chatState.turns.length}`;
});

await check('read-only agent-host.db chats_v2 lookup', async () => {
  const dbPath = defaultAgentHostDbPath();
  assert.ok(dbPath, 'agent-host.db path unavailable');
  const sample = ahpSessions[0];
  if (!sample) return 'skipped (no sessions)';
  const rows = await lookupSessionChatsReadOnly(sample.resource, { dbPath });
  assert.ok(Array.isArray(rows), 'lookup did not return array');
  return `db rows for latest session: ${rows.length}`;
});

client?.close();

console.log(`\nContract summary: ${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
