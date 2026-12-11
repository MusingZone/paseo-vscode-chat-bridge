'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vscode = require('vscode');

const AGENT_SESSION_CONTEXT_ID = 25;
const REQUEST_ID_RE = /^[a-f0-9]{32}$/;
const UI_RESOURCE_RE = /^(?:agent-host-[a-z0-9][a-z0-9._-]*):\/[^#\s]{1,510}$/i;
const REQUEST_MAX_BYTES = 16 * 1024;

let scanInFlight = false;
let watcher;
let fallbackTimer;

function bridgeDir() {
  const configured = process.env.VSC_BRIDGE_STATE_DIR?.trim();
  const stateDir =
    configured ||
    (process.platform === 'win32'
      ? path.win32.join(
          process.env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local'),
          'vscode-chat-bridge',
        )
      : path.posix.join(
          process.env.XDG_STATE_HOME || path.posix.join(os.homedir(), '.local', 'state'),
          'vscode-chat-bridge',
        ));
  return path.join(stateDir, 'vscode-pin-sync');
}

function normalizeFsPath(value) {
  return path.resolve(value).replace(/\\/g, '/').toLowerCase();
}

async function isAgentsWorkspace() {
  const workspaceFile = vscode.workspace.workspaceFile;
  if (workspaceFile?.scheme === 'file') {
    const appData = process.env.APPDATA;
    if (appData) {
      const expected = path.join(appData, 'Code', 'User', 'agent-sessions.code-workspace');
      if (normalizeFsPath(workspaceFile.fsPath) === normalizeFsPath(expected)) {
        return true;
      }
    }
  }
  const commands = await vscode.commands.getCommands(true);
  return commands.includes('sessionsViewPane.refresh');
}

function parseRequestId(fileName) {
  if (!fileName.endsWith('.json')) return null;
  const id = fileName.slice(0, -'.json'.length);
  return REQUEST_ID_RE.test(id) ? id : null;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error;
    fs.rmSync(filePath, { force: true });
    fs.renameSync(tmp, filePath);
  }
}

async function beginNativeSessionDelete(resource) {
  const commands = await vscode.commands.getCommands(true);
  if (!commands.includes('agentSession.delete')) {
    throw new Error('VS Code agentSession.delete is unavailable.');
  }
  const item = { resource };
  const pending = vscode.commands.executeCommand(
    'agentSession.delete',
    {
      $mid: AGENT_SESSION_CONTEXT_ID,
      session: item,
      sessions: [item],
    },
  );
  const early = await Promise.race([
    pending.then(
      () => ({ settled: true, error: null }),
      (error) => ({ settled: true, error }),
    ),
    new Promise((resolve) => setTimeout(resolve, 250, { settled: false, error: null })),
  ]);
  if (early?.error) {
    throw early.error;
  }
  if (!early?.settled) {
    void pending.catch((error) => {
      console.warn('[vscode-chat-session-sync] native delete command failed', error);
    });
  }
}

async function claimAndHandleRequest(root, requestId) {
  const requestPath = path.join(root, 'requests', `${requestId}.json`);
  const claimPath = `${requestPath}.claim`;
  let claim;
  try {
    claim = await fs.promises.open(claimPath, 'wx');
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw error;
    }
    return;
  }

  let response;
  try {
    const stat = await fs.promises.stat(requestPath);
    if (!stat.isFile() || stat.size > REQUEST_MAX_BYTES) {
      throw new Error('Session sync request is missing or too large.');
    }
    const request = JSON.parse(await fs.promises.readFile(requestPath, 'utf8'));
    const operation =
      request?.operation === 'pin' || request?.operation === 'delete'
        ? request.operation
        : typeof request?.isPinned === 'boolean'
          ? 'pin'
          : null;
    if (
      request?.version !== 1 ||
      request?.requestId !== requestId ||
      typeof request?.sessionUri !== 'string' ||
      typeof request?.vscodeSessionUri !== 'string' ||
      (operation === 'pin' && typeof request?.isPinned !== 'boolean') ||
      (operation !== 'pin' && operation !== 'delete') ||
      !UI_RESOURCE_RE.test(request.vscodeSessionUri) ||
      !Number.isFinite(request?.expiresAtMs) ||
      request.expiresAtMs < Date.now()
    ) {
      throw new Error('Session sync request is invalid or expired.');
    }

    const resource = vscode.Uri.parse(request.vscodeSessionUri);
    if (operation === 'delete') {
      await beginNativeSessionDelete(resource);
      response = {
        version: 1,
        requestId,
        operation,
        ok: true,
        requestAccepted: true,
        requiresHostConfirmation: true,
        hostSynced: true,
        completedAt: new Date().toISOString(),
      };
    } else {
      const commands = await vscode.commands.getCommands(true);
      if (
        commands.includes('sessionsViewPane.pinSession') &&
        commands.includes('sessionsViewPane.unpinSession')
      ) {
        await vscode.commands.executeCommand(
          request.isPinned
            ? 'sessionsViewPane.pinSession'
            : 'sessionsViewPane.unpinSession',
          {
            sessionId: `local-agent-host:${request.vscodeSessionUri}`,
            resource,
          },
        );
      } else {
        const item = { resource };
        await vscode.commands.executeCommand(
          request.isPinned ? 'agentSession.pin' : 'agentSession.unpin',
          {
            $mid: AGENT_SESSION_CONTEXT_ID,
            session: item,
            sessions: [item],
          },
        );
      }
      response = {
        version: 1,
        requestId,
        operation,
        ok: true,
        isPinned: request.isPinned,
        hostSynced: true,
        completedAt: new Date().toISOString(),
      };
    }
  } catch (error) {
    response = {
      version: 1,
      requestId,
      ok: false,
      isPinned: null,
      hostSynced: false,
      error: error instanceof Error ? error.message.slice(0, 512) : 'Session command failed.',
      completedAt: new Date().toISOString(),
    };
  } finally {
    try {
      writeJsonAtomic(path.join(root, 'responses', `${requestId}.json`), response);
    } catch {
      // The requesting process has its own timeout and fallback.
    }
    await claim.close();
    for (const file of [requestPath, claimPath]) {
      try {
        await fs.promises.unlink(file);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw error;
        }
      }
    }
  }
}

async function scanRequests(root) {
  if (scanInFlight) return;
  scanInFlight = true;
  try {
    const entries = (await fs.promises.readdir(path.join(root, 'requests'))).slice(0, 32);
    await Promise.all(entries.map((name) => {
      const requestId = parseRequestId(name);
      return requestId ? claimAndHandleRequest(root, requestId) : Promise.resolve();
    }));
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('[vscode-chat-session-sync] request scan failed', error);
    }
  } finally {
    scanInFlight = false;
  }
}

function writeHeartbeat(root) {
  try {
    writeJsonAtomic(path.join(root, 'host.json'), {
      version: 1,
      pid: process.pid,
      extension: 'musingzone.vscode-chat-pin-sync',
      operations: ['pin', 'delete'],
      workspace: vscode.workspace.workspaceFile?.toString() || null,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.warn('[vscode-chat-session-sync] failed to publish heartbeat', error);
  }
}

async function activate() {
  if (!await isAgentsWorkspace()) {
    return;
  }
  const root = bridgeDir();
  fs.mkdirSync(path.join(root, 'requests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'responses'), { recursive: true });
  writeHeartbeat(root);
  void scanRequests(root);
  try {
    watcher = fs.watch(path.join(root, 'requests'), { persistent: false }, () => {
      void scanRequests(root);
    });
  } catch (error) {
    console.warn('[vscode-chat-session-sync] request watcher failed; polling remains active', error);
  }
  fallbackTimer = setInterval(() => {
    void scanRequests(root);
    writeHeartbeat(root);
  }, 1000);
  fallbackTimer.unref?.();
}

function deactivate() {
  watcher?.close();
  if (fallbackTimer) clearInterval(fallbackTimer);
}

module.exports = { activate, deactivate };
