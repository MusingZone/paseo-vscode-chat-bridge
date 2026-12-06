#!/usr/bin/env node
/**
 * `vsc` — Paseo <-> VS Code chat bridge CLI.
 * Built with Node.js built-ins only; no npm install, no build step, no daemon.
 */

import { BridgeError } from '../server/lib/protocol.mjs';
import fs from 'node:fs';
import { createStyle, shouldUseColor } from '../server/lib/format.mjs';
import {
  cmdAnswer,
  cmdArchive,
  cmdApprove,
  cmdConfig,
  cmdFolders,
  cmdLs,
  cmdModels,
  cmdNew,
  cmdPin,
  cmdQueue,
  cmdRead,
  cmdRename,
  cmdSend,
  cmdShow,
  cmdStop,
  cmdTail,
  cmdWait,
} from '../server/lib/commands.mjs';

// Help is laid out for a ~48-column phone terminal.
const ROOT_HELP = `vsc — VS Code agent chats from Paseo

Usage: vsc <command> [options]

Read
  ls             recent chats (active first)
  show REF       status + last turns
  tail REF       live events until Ctrl+C
  wait REF       block until done / needs input
  folders        workspace folders in use
  models         models you may pass to new

Write
  new [--cwd DIR | --no-folder] --prompt-file F [--model M]
                 start a native VS Code chat
  send REF --prompt-file F [--steer|--queue]
                 follow up, steer, or queue
  queue REF [ls|rm ID]
                 inspect or remove queued messages
  answer REF [TEXT]
                 answer a pending question
  approve REF [--option ID]
                 approve pending tool call
  deny REF [--reason TEXT]
                 deny pending tool call
  read REF       mark session as read
  unread REF     mark session as unread
  rename REF --title T
                 rename the native VS Code session
  pin REF        pin in Paseo (VS Code import is read-only)
  unpin REF      unpin in Paseo
  archive REF    archive natively in VS Code
  unarchive REF  restore an archived session
  stop REF       cancel the running turn

Setup
  config         show | path | set-model ID |
                 set-blocked-models LIST|off |
                 set-thinking L|off |
                 set-push-script PATH|auto|off |
                 set-runs-dir PATH|auto|off
  help CMD       options for one command

REF    number from the last \`vsc ls\`, ID
       prefix, title fragment, or full URI
Exit   0 ok · 1 error · 2 needs input
       124 timeout · 130 interrupted
Output --json for scripts; --width N to
       override the terminal width;
       NO_COLOR=1 disables colour`;

const CMD_HELP = {
  ls: `Usage: vsc ls [options]

Chats that need input or are running come
first, then the most recently updated.
The numbers can be used as REF afterwards.

  --active      only running / needs input
  --unread      only unread chats
  --archived    only archived chats
  --cwd DIR     folder path or name fragment
  -a, --all     no limit (default 15)
  --limit N     show at most N chats
  --json        full metadata`,

  show: `Usage: vsc show REF [options]

Header (status, model, folder, id) and the
last turns: prompt, tool calls, final reply.

  -n, --turns N   turns to show (default 5)
  --chat C        nested chat: number, URI or
                  ID prefix
  -v, --all-text  every reply part, full
                  prompts, all tool calls
  --json          structured detail`,

  tail: `Usage: vsc tail REF [options]

Stream live events (tool calls, approvals,
reply text) until Ctrl+C.

  --duration S  stop after S seconds
  --raw         raw JSON action envelopes`,

  wait: `Usage: vsc wait REF [options]

Block until the current turn ends or needs
input; prints "<title> — <state>".

  --timeout S   give up after S seconds
  --push        one status-only phone push
  --json        {title, state, exitCode}

Exit  0 done or cancelled · 1 error
      2 needs input · 124 timeout`,

  stop: `Usage: vsc stop REF [--json]

Cancel the running turn of a chat. Use only
on a chat the user named.`,

  rename: `Usage: vsc rename REF --title TITLE [--json]

Rename the native VS Code session. The title
is persisted by Agent Host and updates VS Code.`,

  pin: `Usage: vsc pin REF [--json]
       vsc unpin REF [--json]

Pin or unpin in Paseo. VS Code Agents pin
is synchronized when the optional Agents
window companion extension is installed.`,

  archive: `Usage: vsc archive REF [--json]
       vsc unarchive REF [--json]

Archive or restore a native VS Code session.`,

  new: `Usage: vsc new [--cwd DIR | --no-folder]
               --prompt-file F [options]

Create a native VS Code chat (in an existing
folder, or workspaceless if --cwd is omitted)
and start its first turn. Never creates
folders; enforces configured blockedModels.

  --cwd DIR           existing folder
  --allow-worktree    explicitly keep a linked Git
                      worktree instead of using the
                      primary checkout
  --no-folder         workspaceless chat
  --prompt-file F     UTF-8 prompt ('-' =
                      stdin); preferred
  --prompt TEXT       short one-line prompt
  --model ID          default: vsc config
  --thinking L        low|medium|high|xhigh|
                      max (default: config)
  --provider ID       default: copilotcli
  --title T           explicit chat title
  --wait              wait for first turn
  --push              wait + phone push
  --timeout S         limit for --wait
  --json              machine-readable result`,

  send: `Usage: vsc send REF --prompt-file F [options]

Send a follow-up to an idle chat, or pass
--steer / --queue while a turn is running.

  --prompt-file F     UTF-8 prompt ('-' =
                      stdin)
  --prompt TEXT       short one-line prompt
  --steer             inject into running turn
  --queue             queue after running turn
  --model ID          default: config, then
                      the chat's last model
  --thinking L        thinking level
  --chat C            nested chat in session
  --wait / --push     as for \`vsc new\`
  --timeout S         limit for --wait
  --json              machine-readable result`,

  queue: `Usage: vsc queue REF [ls | rm ID]

List or remove steering / queued messages on
a VS Code chat. In-place \`edit\` is disabled
because AHP 1.2 chat/pendingMessageSet is an
unconditional upsert without atomic CAS; use
\`rm ID\` and \`vsc send --queue\` / \`--steer\`.

  --steer             target steering message
  --chat C            nested chat in session
  --json              machine-readable result`,

  answer: `Usage: vsc answer REF [ANSWER] [options]

Answer a pending question (ask_user / input
request) on a VS Code chat.

  --answer TEXT       single-question answer
  --answers-json JSON map of {questionId: val}
  --request ID        disambiguate requestId
  --cancel            cancel the prompt
  --decline           decline the prompt
  --chat C            nested chat in session
  --wait / --push     wait for turn after
  --timeout S         limit for --wait
  --json              machine-readable result`,

  approve: `Usage: vsc approve REF [options]
       vsc deny REF [options]

Approve or deny a pending tool confirmation
on a VS Code chat.

  --deny              deny the tool call
  --tool ID           disambiguate toolCallId
  --option ID         specific option ID
  --reason TEXT       denial message
  --chat C            nested chat in session
  --wait / --push     wait for turn after
  --timeout S         limit for --wait
  --json              machine-readable result`,

  models: `Usage: vsc models [--provider ID] [--json]

Models advertised by the VS Code host that
\`vsc new\` accepts (filtered by blockedModels).
✓ = enabled by policy, * = configured default.`,

  folders: `Usage: vsc folders [--json]

Workspace folders used by existing chats,
most recent first. Use one as \`new --cwd\`.`,

  config: `Usage: vsc config [show | path |
         set-model ID | set-blocked-models LIST|off |
         set-thinking L|off |
         set-push-script PATH|auto|off |
         set-runs-dir PATH|auto|off]

Machine-local settings in
%LOCALAPPDATA%\\vscode-chat-bridge\\config.json
(or ~/.local/state/vscode-chat-bridge/config.json).`,
};
// --width applies to every command that renders text.
function parseFlags(argv, valueFlags, boolFlags) {
  valueFlags = new Map([...valueFlags, ['--width', 'width']]);
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-h' || a === '--help') {
      opts.help = true;
      continue;
    }
    if (boolFlags.has(a)) {
      const key = boolFlags.get(a);
      opts[key] = true;
      continue;
    }
    if (valueFlags.has(a)) {
      const key = valueFlags.get(a);
      if (i + 1 >= argv.length) {
        throw new BridgeError(`Missing value for ${a}`, { code: 'INVALID_ARGS' });
      }
      opts[key] = argv[++i];
      continue;
    }
    if (a.startsWith('--') && a.includes('=')) {
      const eq = a.indexOf('=');
      const flag = a.slice(0, eq);
      const val = a.slice(eq + 1);
      if (valueFlags.has(flag)) {
        opts[valueFlags.get(flag)] = val;
        continue;
      }
    }
    if (a.startsWith('-')) {
      throw new BridgeError(`Unknown option: ${a} (see --help)`, { code: 'INVALID_ARGS' });
    }
    positional.push(a);
  }
  if (opts.width !== undefined) opts.width = parsePositiveInt(opts.width, '--width');
  return { opts, positional };
}

function parsePositiveInt(val, name) {
  if (val === undefined) return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) {
    throw new BridgeError(`Invalid ${name}: "${val}" (expected positive integer).`, { code: 'INVALID_ARGS' });
  }
  return n;
}

function parsePositiveNumber(val, name) {
  if (val === undefined) return undefined;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) {
    throw new BridgeError(`Invalid ${name}: "${val}" (expected positive number).`, { code: 'INVALID_ARGS' });
  }
  return n;
}

export async function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const [rawCmd, ...rest] = argv;
  if (!rawCmd || rawCmd === '-h' || rawCmd === '--help') {
    io.stdout.write(ROOT_HELP + '\n');
    return 0;
  }

  const cmd = rawCmd.toLowerCase();
  if (cmd === 'help') {
    const rawTopic = rest[0]?.toLowerCase();
    const topic =
      rawTopic === 'deny'
        ? 'approve'
        : rawTopic === 'unpin'
          ? 'pin'
          : rawTopic === 'unarchive'
            ? 'archive'
            : rawTopic;
    if (topic && CMD_HELP[topic]) {
      io.stdout.write(CMD_HELP[topic] + '\n');
      return 0;
    }
    io.stdout.write(ROOT_HELP + '\n');
    return 0;
  }

  try {
    switch (cmd) {
      case 'ls': {
        const { opts } = parseFlags(
          rest,
          new Map([['--cwd', 'cwd'], ['--limit', 'limit']]),
          new Map([
            ['--active', 'active'],
            ['--unread', 'unread'],
            ['--archived', 'archived'],
            ['-a', 'all'],
            ['--all', 'all'],
            ['--json', 'json'],
          ])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.ls + '\n'); return 0; }
        opts.limit = parsePositiveInt(opts.limit, '--limit');
        return await cmdLs(opts, io);
      }

      case 'read':
      case 'unread': {
        const { opts, positional } = parseFlags(rest, new Map(), new Map([['--json', 'json']]));
        if (opts.help) {
          io.stdout.write('Usage: vsc read REF [--json]\n       vsc unread REF [--json]\n');
          return 0;
        }
        return await cmdRead(positional.join(' '), { ...opts, unread: cmd === 'unread' }, io);
      }

      case 'rename': {
        const { opts, positional } = parseFlags(
          rest,
          new Map([['--title', 'title']]),
          new Map([['--json', 'json']]),
        );
        if (opts.help) { io.stdout.write(CMD_HELP.rename + '\n'); return 0; }
        const ref = positional.shift() || '';
        const title = opts.title ?? positional.join(' ');
        return await cmdRename(ref, title, opts, io);
      }

      case 'pin':
      case 'unpin': {
        const { opts, positional } = parseFlags(rest, new Map(), new Map([['--json', 'json']]));
        if (opts.help) { io.stdout.write(CMD_HELP.pin + '\n'); return 0; }
        return await cmdPin(positional.join(' '), { ...opts, unpin: cmd === 'unpin' }, io);
      }

      case 'archive':
      case 'unarchive': {
        const { opts, positional } = parseFlags(rest, new Map(), new Map([['--json', 'json']]));
        if (opts.help) { io.stdout.write(CMD_HELP.archive + '\n'); return 0; }
        return await cmdArchive(
          positional.join(' '),
          { ...opts, unarchive: cmd === 'unarchive' },
          io,
        );
      }

      case 'show': {
        const { opts, positional } = parseFlags(
          rest,
          new Map([['--turns', 'turns'], ['-n', 'turns'], ['--chat', 'chat']]),
          new Map([['--json', 'json'], ['--all-text', 'allText'], ['-v', 'allText']])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.show + '\n'); return 0; }
        opts.turns = parsePositiveInt(opts.turns, '--turns');
        return await cmdShow(positional.join(' '), opts, io);
      }

      case 'tail': {
        const { opts, positional } = parseFlags(
          rest,
          new Map([['--duration', 'duration']]),
          new Map([['--raw', 'raw']])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.tail + '\n'); return 0; }
        opts.duration = parsePositiveNumber(opts.duration, '--duration');
        return await cmdTail(positional.join(' '), opts, io);
      }

      case 'wait': {
        const { opts, positional } = parseFlags(
          rest,
          new Map([['--timeout', 'timeout']]),
          new Map([['--push', 'push'], ['--json', 'json']])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.wait + '\n'); return 0; }
        opts.timeout = parsePositiveNumber(opts.timeout, '--timeout');
        return await cmdWait(positional.join(' '), opts, io);
      }

      case 'stop': {
        const { opts, positional } = parseFlags(rest, new Map(), new Map([['--json', 'json']]));
        if (opts.help) { io.stdout.write(CMD_HELP.stop + '\n'); return 0; }
        return await cmdStop(positional.join(' '), opts, io);
      }

      case 'new': {
        const { opts } = parseFlags(
          rest,
          new Map([
            ['--cwd', 'cwd'],
            ['--prompt', 'prompt'],
            ['--prompt-file', 'promptFile'],
            ['--title', 'title'],
            ['--model', 'model'],
            ['--thinking', 'thinking'],
            ['--provider', 'provider'],
            ['--timeout', 'timeout'],
          ]),
          new Map([
            ['--no-folder', 'noFolder'],
            ['--workspaceless', 'workspaceless'],
            ['--allow-worktree', 'allowWorktree'],
            ['--wait', 'wait'],
            ['--push', 'push'],
            ['--json', 'json'],
          ])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.new + '\n'); return 0; }
        opts.timeout = parsePositiveNumber(opts.timeout, '--timeout');
        return await cmdNew(opts, io);
      }

      case 'send': {
        const { opts, positional } = parseFlags(
          rest,
          new Map([
            ['--prompt', 'prompt'],
            ['--prompt-file', 'promptFile'],
            ['--model', 'model'],
            ['--thinking', 'thinking'],
            ['--chat', 'chat'],
            ['--timeout', 'timeout'],
          ]),
          new Map([
            ['--steer', 'steer'],
            ['--queue', 'queue'],
            ['--wait', 'wait'],
            ['--push', 'push'],
            ['--json', 'json'],
          ])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.send + '\n'); return 0; }
        if (opts.steer && opts.queue) {
          throw new BridgeError('Cannot combine --steer with --queue.', { code: 'INVALID_ARGS' });
        }
        opts.timeout = parsePositiveNumber(opts.timeout, '--timeout');
        return await cmdSend(positional.join(' '), opts, io);
      }

      case 'queue': {
        const { opts, positional } = parseFlags(
          rest,
          new Map([
            ['--prompt', 'prompt'],
            ['--prompt-file', 'promptFile'],
            ['--model', 'model'],
            ['--thinking', 'thinking'],
            ['--chat', 'chat'],
            ['--id', 'id'],
          ]),
          new Map([['--steer', 'steer'], ['--json', 'json']])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.queue + '\n'); return 0; }
        const ref = positional[0] || '';
        const subcmd = positional[1] || 'ls';
        return await cmdQueue(ref, subcmd, positional.slice(2), opts, io);
      }

      case 'answer': {
        const { opts, positional } = parseFlags(
          rest,
          new Map([
            ['--answer', 'answer'],
            ['--answers-json', 'answersJson'],
            ['--request', 'requestId'],
            ['--chat', 'chat'],
            ['--timeout', 'timeout'],
          ]),
          new Map([
            ['--cancel', 'cancel'],
            ['--decline', 'decline'],
            ['--wait', 'wait'],
            ['--push', 'push'],
            ['--json', 'json'],
          ])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.answer + '\n'); return 0; }
        opts.timeout = parsePositiveNumber(opts.timeout, '--timeout');
        const ref = positional[0] || '';
        if (opts.answer === undefined && positional.length > 1) {
          opts.answer = positional.slice(1).join(' ');
        }
        return await cmdAnswer(ref, opts, io);
      }

      case 'approve':
      case 'deny': {
        const { opts, positional } = parseFlags(
          rest,
          new Map([
            ['--tool', 'toolCallId'],
            ['--turn', 'turnId'],
            ['--option', 'optionId'],
            ['--reason', 'reason'],
            ['--chat', 'chat'],
            ['--timeout', 'timeout'],
          ]),
          new Map([
            ['--deny', 'deny'],
            ['--wait', 'wait'],
            ['--push', 'push'],
            ['--json', 'json'],
          ])
        );
        if (opts.help) { io.stdout.write(CMD_HELP.approve + '\n'); return 0; }
        if (cmd === 'deny') opts.deny = true;
        opts.timeout = parsePositiveNumber(opts.timeout, '--timeout');
        return await cmdApprove(positional.join(' '), opts, io);
      }

      case 'models': {
        const { opts } = parseFlags(rest, new Map([['--provider', 'provider']]), new Map([['--json', 'json']]));
        if (opts.help) { io.stdout.write(CMD_HELP.models + '\n'); return 0; }
        return await cmdModels(opts, io);
      }

      case 'folders': {
        const { opts } = parseFlags(rest, new Map(), new Map([['--json', 'json']]));
        if (opts.help) { io.stdout.write(CMD_HELP.folders + '\n'); return 0; }
        return await cmdFolders(opts, io);
      }

      case 'config': {
        const { opts, positional } = parseFlags(rest, new Map(), new Map());
        if (opts.help) { io.stdout.write(CMD_HELP.config + '\n'); return 0; }
        return await cmdConfig(positional[0], positional.slice(1), io);
      }

      default:
        throw new BridgeError(`Unknown command "${rawCmd}". Run \`vsc help\` for usage.`, { code: 'UNKNOWN_CMD' });
    }
  } catch (err) {
    const message = err instanceof BridgeError ? err.message : (err?.message || String(err));
    const style = createStyle(shouldUseColor(io.stderr));
    io.stderr.write(`${style.red('Error:')} ${message}\n`);
    return (err instanceof BridgeError && err.exitCode) || 1;
  }
}

// Run when invoked directly as main script
import { pathToFileURL } from 'node:url';
if (process.argv[1] && fs.existsSync(process.argv[1]) &&
    import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const code = await runCli();
  process.exit(code);
}
