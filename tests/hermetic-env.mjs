/**
 * Unified hermetic environment isolation helper for both plugin (`tests/mock-env.mjs`)
 * and standalone CLI (`cli/test/bridge.test.mjs`) test suites.
 *
 * Must be imported BEFORE any `#bridge/*` or `server/*` module so module-load
 * constants (such as `DEFAULT_MODEL_ID`) never inherit ambient shell variables.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const EXTRA_SCRUBBED_ENV_KEYS = [
  "AGY_RUN_STATE_DIR",
  "PASEO_CLI_PATH",
  "EXPO_PUSH_TOKEN",
  "PRIVACY_DENYLIST_FILE",
];

/**
 * Scrubs all `VSC_*` and related external bridge environment variables on `env`,
 * then assigns isolated hermetic directory paths.
 */
export function applyHermeticEnv(env, dirs) {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("VSC_")) {
      delete env[key];
    }
  }
  for (const key of EXTRA_SCRUBBED_ENV_KEYS) {
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === key) {
        delete env[existing];
      }
    }
  }
  env.VSC_TEST_HERMETIC = "1";
  env.VSC_PUSH_SCRIPT = "";
  env.VSC_BRIDGE_STATE_DIR = dirs.stateDir;
  env.VSC_BRIDGE_ENDPOINTS_DIR = dirs.endpointsDir;
  env.VSC_BRIDGE_USER_DATA_DIR = dirs.userDataDir;
  env.VSC_BRIDGE_AGENT_HOST_DB = path.join(dirs.userDataDir, "agent-host.db");
  env.VSC_BRIDGE_COPILOT_STATE_DIR = dirs.copilotDir;
  env.AGY_RUN_STATE_DIR = dirs.delegatedStateDir;
  return dirs;
}

export function installHermeticTestEnv(prefix = "vsc-hermetic-") {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dirs = {
    rootDir,
    stateDir: path.join(rootDir, "state"),
    endpointsDir: path.join(rootDir, "endpoints"),
    userDataDir: path.join(rootDir, "user-data"),
    copilotDir: path.join(rootDir, "copilot-state"),
    delegatedStateDir: path.join(rootDir, "agy-runs"),
  };
  for (const dir of [
    dirs.stateDir,
    dirs.endpointsDir,
    dirs.userDataDir,
    dirs.copilotDir,
    dirs.delegatedStateDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  applyHermeticEnv(process.env, dirs);
  process.once("exit", () => {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  });
  return dirs;
}

// Auto-install once per test process as soon as this module is imported first.
if (!globalThis.__VSC_HERMETIC_ENV_DIRS__) {
  globalThis.__VSC_HERMETIC_ENV_DIRS__ = installHermeticTestEnv("vsc-hermetic-");
}

export const HERMETIC_ENV_DIRS = globalThis.__VSC_HERMETIC_ENV_DIRS__;
