import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLaunchEnv,
  handleLaunchVscode,
  launchVscode,
  planVscodeLaunch,
  type RunOutcome,
  type VscodeLaunchDeps,
  type VscodeLaunchPlan,
} from "../server/vscode-launch";

const ENV = {
  LOCALAPPDATA: "D:\\Profile\\Local",
  ProgramFiles: "C:\\Program Files",
  SystemRoot: "C:\\Windows",
};
const KEEPALIVE = "D:\\Profile\\Local\\PaseoWatchdog\\VSCode-KeepAlive.ps1";
const USER_EXE = "D:\\Profile\\Local\\Programs\\Microsoft VS Code\\Code.exe";
const SYSTEM_EXE = "C:\\Program Files\\Microsoft VS Code\\Code.exe";

function deps(over: Partial<VscodeLaunchDeps> & { files?: string[]; outcome?: RunOutcome } = {}) {
  const runs: { plan: VscodeLaunchPlan; env: NodeJS.ProcessEnv }[] = [];
  const files = new Set(over.files ?? []);
  const d: VscodeLaunchDeps = {
    platform: "win32",
    env: ENV,
    exists: (f) => files.has(f),
    isCodeRunning: async () => false,
    taskExists: async () => false,
    run: async (plan, env) => {
      runs.push({ plan, env });
      return over.outcome ?? { kind: "exited", code: 0, output: "" };
    },
    ...over,
  };
  return { d, runs };
}

test("launch plan prefers the keep-alive helper, then the VSCodeAdmin task, then Code.exe", async () => {
  const all = [KEEPALIVE, USER_EXE, SYSTEM_EXE];
  const keep = await planVscodeLaunch({ env: ENV, exists: (f) => all.includes(f), taskExists: async () => true });
  assert.equal(keep?.method, "keepalive");
  assert.deepEqual(keep?.args.slice(-3), [KEEPALIVE, "-Mode", "start"]);

  const task = await planVscodeLaunch({ env: ENV, exists: (f) => f !== KEEPALIVE && all.includes(f), taskExists: async () => true });
  assert.equal(task?.method, "task");
  assert.deepEqual(task?.args, ["/Run", "/TN", "VSCodeAdmin"]);

  const exe = await planVscodeLaunch({ env: ENV, exists: (f) => f === SYSTEM_EXE, taskExists: async () => false });
  assert.deepEqual([exe?.method, exe?.command, exe?.detached], ["exe", SYSTEM_EXE, true]);

  assert.equal(await planVscodeLaunch({ env: ENV, exists: () => false, taskExists: async () => false }), null);
});

test("launched VS Code does not inherit the daemon's Electron or VS Code variables", async () => {
  const env = buildLaunchEnv({ PATH: "p", ELECTRON_RUN_AS_NODE: "1", VSCODE_PID: "9", electron_x: "1", USERPROFILE: "u" });
  assert.deepEqual(env, { PATH: "p", USERPROFILE: "u" });

  const { d, runs } = deps({ files: [USER_EXE], env: { ...ENV, ELECTRON_RUN_AS_NODE: "1" }, outcome: { kind: "spawned" } });
  const res = await launchVscode(d);
  assert.equal(res.status, "requested");
  assert.equal(runs[0].plan.command, USER_EXE);
  assert.equal(runs[0].env.ELECTRON_RUN_AS_NODE, undefined);
});

test("launch reports running, unsupported, missing and failing cases without starting anything twice", async () => {
  const running = deps({ files: [USER_EXE], isCodeRunning: async () => true });
  assert.equal((await launchVscode(running.d)).status, "already_running");
  assert.equal(running.runs.length, 0);

  assert.equal((await launchVscode(deps({ platform: "linux" }).d)).status, "unsupported");
  assert.equal((await launchVscode(deps().d)).status, "failed");

  const failed = await launchVscode(deps({ files: [KEEPALIVE], outcome: { kind: "exited", code: 1, output: "x\nno Code.exe\n" } }).d);
  assert.equal(failed.status, "failed");
  assert.match(failed.message, /no Code\.exe/);

  const updating = await launchVscode(deps({ files: [KEEPALIVE], outcome: { kind: "exited", code: 0, output: "VS Code updater is running; skipped" } }).d);
  assert.equal(updating.status, "requested");

  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const shared = deps({ files: [USER_EXE] });
  const slow = { ...shared.d, run: async (plan: VscodeLaunchPlan, env: NodeJS.ProcessEnv, ms: number) => (await gate, shared.d.run(plan, env, ms)) };
  const first = handleLaunchVscode(slow);
  const second = handleLaunchVscode(slow);
  release();
  assert.equal(await first, await second);
  assert.equal(shared.runs.length, 1);
});
