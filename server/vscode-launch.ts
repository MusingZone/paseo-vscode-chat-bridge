import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { VscodeLaunchStatus } from "../shared/vscode-launch-contract";

export type VscodeLaunchMethod = "keepalive" | "task" | "exe";

export interface VscodeLaunchPlan {
  method: VscodeLaunchMethod;
  command: string;
  args: string[];
  /** GUI processes are left running on their own; helpers are awaited for their result. */
  detached: boolean;
}

export interface VscodeLaunchResult {
  status: VscodeLaunchStatus;
  method: VscodeLaunchMethod | null;
  message: string;
}

export interface VscodeLaunchDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists(file: string): boolean;
  isCodeRunning(): Promise<boolean>;
  taskExists(name: string): Promise<boolean>;
  run(plan: VscodeLaunchPlan, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<RunOutcome>;
}

export type RunOutcome =
  | { kind: "exited"; code: number | null; output: string }
  | { kind: "pending" }
  | { kind: "spawned" }
  | { kind: "error"; message: string };

export const VSCODE_ADMIN_TASK = "VSCodeAdmin";
const HELPER_WAIT_MS = 20_000;

/**
 * The Paseo daemon runs inside Electron with ELECTRON_RUN_AS_NODE set; Code.exe inheriting it would
 * start as plain Node instead of VS Code. VS Code's own variables would likewise confuse a new instance.
 */
export function buildLaunchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || /^(ELECTRON_|VSCODE_)/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export async function planVscodeLaunch(
  deps: Pick<VscodeLaunchDeps, "env" | "exists" | "taskExists">,
): Promise<VscodeLaunchPlan | null> {
  const { env, exists } = deps;
  const systemRoot = env.SystemRoot || env.windir || "C:\\Windows";
  const keepAlive = env.LOCALAPPDATA
    ? path.win32.join(env.LOCALAPPDATA, "PaseoWatchdog", "VSCode-KeepAlive.ps1")
    : null;
  if (keepAlive && exists(keepAlive)) {
    return {
      method: "keepalive",
      command: path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", keepAlive, "-Mode", "start"],
      detached: false,
    };
  }
  if (await deps.taskExists(VSCODE_ADMIN_TASK)) {
    return {
      method: "task",
      command: path.win32.join(systemRoot, "System32", "schtasks.exe"),
      args: ["/Run", "/TN", VSCODE_ADMIN_TASK],
      detached: false,
    };
  }
  const candidates = [
    env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"),
    env.ProgramFiles && path.win32.join(env.ProgramFiles, "Microsoft VS Code", "Code.exe"),
    env["ProgramFiles(x86)"] && path.win32.join(env["ProgramFiles(x86)"], "Microsoft VS Code", "Code.exe"),
  ].filter((p): p is string => Boolean(p));
  const exe = candidates.find((p) => exists(p));
  return exe ? { method: "exe", command: exe, args: [], detached: true } : null;
}

function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] || "").slice(0, 240);
}

export async function launchVscode(deps: VscodeLaunchDeps = defaultDeps): Promise<VscodeLaunchResult> {
  if (deps.platform !== "win32") {
    return { status: "unsupported", method: null, message: "远程启动 VS Code 目前只支持 Windows 主机。" };
  }
  if (await deps.isCodeRunning()) {
    return {
      status: "already_running",
      method: null,
      message: "VS Code 已在运行；Agent Host 可能仍在启动，请稍后重新连接。",
    };
  }
  const plan = await planVscodeLaunch(deps);
  if (!plan) {
    return { status: "failed", method: null, message: "这台电脑上没有找到 VS Code（Code.exe）。" };
  }
  const outcome = await deps.run(plan, buildLaunchEnv(deps.env), HELPER_WAIT_MS);
  switch (outcome.kind) {
    case "spawned":
      return { status: "requested", method: plan.method, message: "已启动 VS Code，Agent Host 就绪后会自动重连。" };
    case "pending":
      return { status: "requested", method: plan.method, message: "正在启动 VS Code，Agent Host 就绪后会自动重连。" };
    case "error":
      return { status: "failed", method: plan.method, message: `启动 VS Code 失败：${outcome.message}` };
    case "exited":
      if (outcome.code === 0) {
        if (/updater is running/i.test(outcome.output)) {
          return { status: "requested", method: plan.method, message: "VS Code 正在更新，更新完成后会自行启动。" };
        }
        return {
          status: plan.method === "task" ? "requested" : "started",
          method: plan.method,
          message: "已启动 VS Code，Agent Host 就绪后会自动重连。",
        };
      }
      return {
        status: "failed",
        method: plan.method,
        message: `启动 VS Code 失败（退出码 ${outcome.code ?? "?"}）：${lastLine(outcome.output) || "无输出"}`,
      };
  }
}

let inFlight: Promise<VscodeLaunchResult> | null = null;

/** RPC entry point: concurrent taps from several clients share one launch. */
export function handleLaunchVscode(deps: VscodeLaunchDeps = defaultDeps): Promise<VscodeLaunchResult> {
  if (!inFlight) {
    inFlight = launchVscode(deps).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

function execQuiet(command: string, args: string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true, timeout: 15_000 }, (err, stdout) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? "") });
    });
  });
}

const defaultDeps: VscodeLaunchDeps = {
  platform: process.platform,
  env: process.env,
  exists: (file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  },
  async isCodeRunning() {
    // CSV output quotes the image name, which keeps the check independent of the Windows display language.
    const { stdout } = await execQuiet("tasklist.exe", ["/FI", "IMAGENAME eq Code.exe", "/FO", "CSV", "/NH"]);
    return /"Code\.exe"/i.test(stdout);
  },
  async taskExists(name) {
    return (await execQuiet("schtasks.exe", ["/Query", "/TN", name])).code === 0;
  },
  run(plan, env, timeoutMs) {
    return new Promise<RunOutcome>((resolve) => {
      let settled = false;
      const finish = (o: RunOutcome) => {
        if (!settled) {
          settled = true;
          resolve(o);
        }
      };
      try {
        if (plan.detached) {
          const child = spawn(plan.command, plan.args, { detached: true, stdio: "ignore", env, windowsHide: false });
          child.once("error", (err) => finish({ kind: "error", message: err.message }));
          child.once("spawn", () => {
            child.unref();
            finish({ kind: "spawned" });
          });
          return;
        }
        const child = spawn(plan.command, plan.args, { stdio: ["ignore", "pipe", "pipe"], env, windowsHide: true });
        let output = "";
        child.stdout?.on("data", (d) => (output += String(d)));
        child.stderr?.on("data", (d) => (output += String(d)));
        child.once("error", (err) => finish({ kind: "error", message: err.message }));
        child.once("close", (code) => finish({ kind: "exited", code, output }));
        // The keep-alive helper waits up to 90 s for Code.exe; keep the RPC short and let it finish alone.
        setTimeout(() => finish({ kind: "pending" }), timeoutMs).unref?.();
      } catch (err) {
        finish({ kind: "error", message: err instanceof Error ? err.message : String(err) });
      }
    });
  },
};
