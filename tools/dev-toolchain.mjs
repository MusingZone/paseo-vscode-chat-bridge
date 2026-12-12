#!/usr/bin/env node
/**
 * Machine-local development toolchain helper (`tools/dev-toolchain.mjs`).
 *
 * Keeps high-cardinality devDependencies (`node_modules`) and compiled test
 * artifacts (`compiled`) in an OS-local cache directory outside cloud-synced
 * workspaces, while preserving zero-config `npm ci && npm test` compatibility
 * in CI and standard local checkouts.
 *
 * Environment overrides:
 *   - PASEO_VSC_LOCAL_DIR: explicit machine-local cache root for this project
 *   - PASEO_VSC_COMPILED_DIR: explicit output directory for compiled test JS
 *   - PASEO_VSC_IN_PLACE=1: force in-repo ./tests/.compiled output
 */

import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SELF_DIR, "..");
const PROJECT_SLUG = "paseo-vscode-chat-bridge-dev";
const LOCK_HASH_FILE = ".lock-sha256";
const MIGRATION_MANIFEST_FILE = "migration-manifest.json";

const NODE_VALUE_OPTIONS = new Set([
  "-C",
  "--conditions",
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--allow-fs-read",
  "--allow-fs-write",
  "--bench-isolation",
  "--bench-name-pattern",
  "--bench-reporter",
  "--bench-reporter-destination",
  "--bench-samples",
  "--bench-warmup",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--cpu-prof-name",
  "--diagnostic-dir",
  "--disable-proto",
  "--disable-warning",
  "--dns-result-order",
  "--env-file",
  "--env-file-if-exists",
  "--experimental-loader",
  "--experimental-package-map",
  "--experimental-sea-config",
  "--experimental-test-tag-filter",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--heap-prof-name",
  "--heapsnapshot-near-heap-limit",
  "--heapsnapshot-signal",
  "--icu-data-dir",
  "--import",
  "--input-type",
  "--inspect-port",
  "--inspect-publish-uid",
  "--loader",
  "--localstorage-file",
  "--max-http-header-size",
  "--max-old-space-size",
  "--max-old-space-size-percentage",
  "--network-family-autoselection-attempt-timeout",
  "--openssl-config",
  "--process-timeout",
  "--redirect-warnings",
  "--report-dir",
  "--report-directory",
  "--report-filename",
  "--report-signal",
  "--run",
  "--secure-heap",
  "--secure-heap-min",
  "--snapshot-blob",
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-global-setup",
  "--test-isolation",
  "--test-name-pattern",
  "--test-random-seed",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-rerun-failures",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
  "--title",
  "--tls-cipher-list",
  "--tls-keylog",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--trace-require-module",
  "--unhandled-rejections",
  "--v8-pool-size",
  "--vfs-load",
  "--watch-kill-signal",
  "--watch-path",
]);

/**
 * Builds the `node --test` argument list for `test-plugin`.
 *
 * Preserves Node option semantics (including `--opt=val`, boolean flags,
 * space-separated value options, and `--`), keeping `defaultSuites` whenever
 * no explicit positional suite path was provided so Node never falls back to
 * repository-wide discovery (which could execute live `cli/test/contract.mjs`).
 */
export function buildTestPluginArgs(rawArgs, defaultSuites) {
  const args = Array.isArray(rawArgs) ? [...rawArgs] : [];
  let hasExplicitSuite = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--") {
      if (i + 1 < args.length) {
        hasExplicitSuite = true;
      }
      break;
    }
    if (token.startsWith("-") && token !== "-") {
      if (token.includes("=")) {
        continue;
      }
      if (NODE_VALUE_OPTIONS.has(token)) {
        if (i + 1 >= args.length) {
          throw new Error(`Option ${token} requires a value.`);
        }
        i += 1;
      }
      continue;
    }
    hasExplicitSuite = true;
    break;
  }

  return hasExplicitSuite ? ["--test", ...args] : ["--test", ...args, ...defaultSuites];
}

export function getDefaultLocalDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || path.win32.join(homeDir, "AppData", "Local");
    return path.win32.join(base, PROJECT_SLUG);
  }
  if (platform === "darwin") {
    return path.posix.join(homeDir, "Library", "Caches", PROJECT_SLUG);
  }
  const xdg = env.XDG_CACHE_HOME?.trim() || path.posix.join(homeDir, ".cache");
  return path.posix.join(xdg, PROJECT_SLUG);
}

export function inspectPathState(targetPath) {
  try {
    const lst = fs.lstatSync(targetPath);
    const isLink = lst.isSymbolicLink();
    try {
      const st = fs.statSync(targetPath);
      return { exists: true, isDirectory: st.isDirectory(), isFile: st.isFile(), isLink, danglingLink: false };
    } catch {
      return { exists: false, isDirectory: false, isFile: false, isLink, danglingLink: isLink };
    }
  } catch {
    return { exists: false, isDirectory: false, isFile: false, isLink: false, danglingLink: false };
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function countTreeStats(rootDir) {
  const state = inspectPathState(rootDir);
  if (!state.exists || !state.isDirectory) {
    return { files: 0, dirs: 0, bytes: 0 };
  }
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) {
        continue;
      }
      if (ent.isDirectory()) {
        dirs += 1;
        stack.push(full);
      } else if (ent.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // ignore transient stat errors
        }
      }
    }
  }
  return { files, dirs, bytes };
}

function hasValidToolchainAt(nmDir) {
  const st = inspectPathState(nmDir);
  if (!st.exists || !st.isDirectory) return false;
  return fs.existsSync(path.join(nmDir, "typescript", "lib", "typescript.js"));
}

export function resolveDevPaths(env = process.env) {
  const explicitLocal = env.PASEO_VSC_LOCAL_DIR?.trim() || "";
  const explicitCompiled = env.PASEO_VSC_COMPILED_DIR?.trim() || "";
  const inPlace = env.PASEO_VSC_IN_PLACE === "1";

  const localDir = explicitLocal ? path.resolve(explicitLocal) : getDefaultLocalDir(process.platform, env);
  const repoNodeModules = path.join(REPO_ROOT, "node_modules");
  const localNodeModules = path.join(localDir, "node_modules");
  const repoNmState = inspectPathState(repoNodeModules);

  let mode = "local";
  let nodeModulesDir = localNodeModules;
  if (!explicitLocal && hasValidToolchainAt(repoNodeModules)) {
    mode = "in-repo";
    nodeModulesDir = repoNodeModules;
  }

  let compiledDir;
  if (explicitCompiled) {
    compiledDir = path.resolve(explicitCompiled);
  } else if (inPlace || (mode === "in-repo" && !explicitLocal)) {
    compiledDir = path.join(REPO_ROOT, "tests", ".compiled");
  } else {
    compiledDir = path.join(localDir, "compiled");
  }

  const ready = hasValidToolchainAt(nodeModulesDir);
  const lockStatus = checkLockfileSync(localDir, mode);

  return {
    repoRoot: REPO_ROOT,
    mode,
    localDir,
    nodeModulesDir,
    compiledDir,
    ready,
    lockStatus,
    danglingRepoNodeModules: repoNmState.danglingLink,
  };
}

export function checkLockfileSync(localDir, mode) {
  if (mode === "in-repo") return "in-repo";
  const repoLock = path.join(REPO_ROOT, "package-lock.json");
  if (!fs.existsSync(repoLock)) return "no-lockfile";
  const stampFile = path.join(localDir, LOCK_HASH_FILE);
  const localLock = path.join(localDir, "package-lock.json");
  const expected = sha256File(repoLock);
  if (fs.existsSync(stampFile)) {
    const recorded = fs.readFileSync(stampFile, "utf8").trim();
    return recorded === expected ? "in-sync" : "stale";
  }
  if (fs.existsSync(localLock) || fs.existsSync(path.join(localDir, "node_modules"))) {
    return "stale";
  }
  return "unrecorded";
}

function stageManifestsForInstall(localDir) {
  fs.mkdirSync(localDir, { recursive: true });
  fs.rmSync(path.join(localDir, LOCK_HASH_FILE), { force: true });
  const pkgSrc = path.join(REPO_ROOT, "package.json");
  const lockSrc = path.join(REPO_ROOT, "package-lock.json");
  const lockDst = path.join(localDir, "package-lock.json");
  fs.copyFileSync(pkgSrc, path.join(localDir, "package.json"));
  if (fs.existsSync(lockSrc)) {
    fs.copyFileSync(lockSrc, lockDst);
  } else {
    fs.rmSync(lockDst, { force: true });
  }
}

function recordCompletedInstall(localDir) {
  fs.mkdirSync(localDir, { recursive: true });
  const pkgSrc = path.join(REPO_ROOT, "package.json");
  const lockSrc = path.join(REPO_ROOT, "package-lock.json");
  fs.copyFileSync(pkgSrc, path.join(localDir, "package.json"));
  if (fs.existsSync(lockSrc)) {
    fs.copyFileSync(lockSrc, path.join(localDir, "package-lock.json"));
    fs.writeFileSync(path.join(localDir, LOCK_HASH_FILE), sha256File(lockSrc) + "\n", "utf8");
  }
}

function verifyDeclaredDevDepsInstalled(nmDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const devDeps = Object.keys(pkg.devDependencies || {});
  const missing = [];
  for (const dep of devDeps) {
    const depPkgJson = path.join(nmDir, ...dep.split("/"), "package.json");
    if (!fs.existsSync(depPkgJson)) {
      missing.push(dep);
    }
  }
  return missing;
}

function moveDirectoryVerified(srcDir, dstDir) {
  const before = countTreeStats(srcDir);
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  try {
    fs.renameSync(srcDir, dstDir);
  } catch (err) {
    if (err && (err.code === "EXDEV" || err.code === "EPERM" || err.code === "EACCES")) {
      fs.cpSync(srcDir, dstDir, { recursive: true, verbatimSymlinks: true });
      const copied = countTreeStats(dstDir);
      if (copied.files !== before.files || copied.bytes !== before.bytes) {
        throw new Error(
          `Copy verification mismatch for ${srcDir} -> ${dstDir}: expected ${before.files} files (${before.bytes} B), got ${copied.files} files (${copied.bytes} B).`,
        );
      }
      fs.rmSync(srcDir, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
  const after = countTreeStats(dstDir);
  if (after.files !== before.files || after.bytes !== before.bytes) {
    throw new Error(
      `Move verification mismatch for ${srcDir} -> ${dstDir}: expected ${before.files} files (${before.bytes} B), got ${after.files} files (${after.bytes} B).`,
    );
  }
  return { before, after };
}

function ensureZeroGitTracked(relPrefix) {
  const gitDir = path.join(REPO_ROOT, ".git");
  if (!fs.existsSync(gitDir)) return;
  const out = execFileSync("git", ["-c", "safe.directory=*", "ls-files", "--", relPrefix], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  if (out.length > 0) {
    throw new Error(`Refusing to move ${relPrefix}: contains git-tracked files:\n${out}`);
  }
}

function requireReadyToolchain(paths) {
  if (paths.danglingRepoNodeModules) {
    process.stderr.write(
      `WARN: ./node_modules is a broken link/junction and was ignored. Remove the broken link or run "npm run setup:local".\n`,
    );
  }
  if (!paths.ready) {
    process.stderr.write(
      `ERROR: Development dependencies not found at ${paths.nodeModulesDir}.\n` +
        `Run "npm run setup:local" (recommended for cloud-synced folders) or "npm ci".\n`,
    );
    process.exit(1);
  }
  const missing = verifyDeclaredDevDepsInstalled(paths.nodeModulesDir);
  if (missing.length > 0) {
    process.stderr.write(
      `ERROR: Missing devDependencies in ${paths.nodeModulesDir}: ${missing.join(", ")}.\n` +
        `Run "npm run setup:local" to synchronize packages with package.json.\n`,
    );
    process.exit(1);
  }
  if (paths.lockStatus === "stale") {
    process.stderr.write(
      `WARN: package-lock.json changed since ${paths.localDir} was initialized. Run "npm run setup:local" to update local dependencies.\n`,
    );
  }
}

function runTypeScriptConfig(configFileName, overrides = {}) {
  const paths = resolveDevPaths();
  requireReadyToolchain(paths);

  const req = createRequire(import.meta.url);
  const ts = req(path.join(paths.nodeModulesDir, "typescript", "lib", "typescript.js"));

  const configPath = path.join(REPO_ROOT, configFileName);
  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readResult.error) {
    process.stderr.write(
      ts.formatDiagnosticsWithColorAndContext([readResult.error], {
        getCanonicalFileName: (f) => f,
        getCurrentDirectory: () => REPO_ROOT,
        getNewLine: () => "\n",
      }),
    );
    return 1;
  }

  const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, REPO_ROOT, overrides, configPath);
  if (parsed.errors && parsed.errors.length > 0) {
    process.stderr.write(
      ts.formatDiagnosticsWithColorAndContext(parsed.errors, {
        getCanonicalFileName: (f) => f,
        getCurrentDirectory: () => REPO_ROOT,
        getNewLine: () => "\n",
      }),
    );
    return 1;
  }

  const options = { ...parsed.options, ...overrides };
  if (paths.mode === "local") {
    options.typeRoots = [path.join(paths.nodeModulesDir, "@types")];
  }

  const host = ts.createCompilerHost(options);
  if (paths.mode === "local") {
    const repoCache = ts.createModuleResolutionCache(
      REPO_ROOT,
      (s) => host.getCanonicalFileName(s),
      options,
    );
    const localCache = ts.createModuleResolutionCache(
      paths.localDir,
      (s) => host.getCanonicalFileName(s),
      options,
    );
    const virtualContainingFile = path.join(paths.localDir, "__virtual_containing__.ts");

    host.resolveModuleNameLiterals = (
      moduleLiterals,
      containingFile,
      redirectedReference,
      compilerOptions,
      containingSourceFile,
    ) =>
      moduleLiterals.map((lit) => {
        const name = lit.text;
        const primary = ts.resolveModuleName(
          name,
          containingFile,
          compilerOptions,
          host,
          repoCache,
          redirectedReference,
          containingSourceFile?.impliedNodeFormat,
        );
        if (primary.resolvedModule || name.startsWith(".") || name.startsWith("#") || path.isAbsolute(name)) {
          return primary;
        }
        return ts.resolveModuleName(
          name,
          virtualContainingFile,
          compilerOptions,
          host,
          localCache,
          redirectedReference,
          containingSourceFile?.impliedNodeFormat,
        );
      });

    host.resolveTypeReferenceDirectiveReferences = (
      typeDirectiveNames,
      containingFile,
      redirectedReference,
      compilerOptions,
      containingSourceFile,
    ) =>
      typeDirectiveNames.map((entry) => {
        const name = typeof entry === "string" ? entry : entry.fileName;
        const modeOverride =
          (typeof entry === "object" && entry !== null ? entry.resolutionMode : undefined) ??
          containingSourceFile?.impliedNodeFormat;
        const primary = ts.resolveTypeReferenceDirective(
          name,
          containingFile,
          compilerOptions,
          host,
          redirectedReference,
          undefined,
          modeOverride,
        );
        if (primary.resolvedTypeReferenceDirective) {
          return primary;
        }
        return ts.resolveTypeReferenceDirective(
          name,
          virtualContainingFile,
          compilerOptions,
          host,
          redirectedReference,
          undefined,
          modeOverride,
        );
      });
  }

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options,
    host,
  });

  const emitResult = options.noEmit ? { diagnostics: [], emitSkipped: false } : program.emit();
  const allDiagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);

  if (allDiagnostics.length > 0) {
    process.stderr.write(
      ts.formatDiagnosticsWithColorAndContext(allDiagnostics, {
        getCanonicalFileName: (f) => host.getCanonicalFileName(f),
        getCurrentDirectory: () => REPO_ROOT,
        getNewLine: () => "\n",
      }),
    );
    return 1;
  }
  if (emitResult.emitSkipped) {
    return 1;
  }
  return 0;
}

function cmdSetup(extraArgs) {
  const forceInstall = extraArgs.includes("--force");
  const noInstall = extraArgs.includes("--no-install");
  const runScripts = extraArgs.includes("--run-scripts");
  const paths = resolveDevPaths();
  const targetLocalDir = paths.localDir;
  const targetNm = path.join(targetLocalDir, "node_modules");

  fs.mkdirSync(targetLocalDir, { recursive: true });
  const currentSync = checkLockfileSync(targetLocalDir, "local");
  const hasTs = hasValidToolchainAt(targetNm);
  const missingDeps = hasTs ? verifyDeclaredDevDepsInstalled(targetNm) : ["typescript"];

  if (!forceInstall && hasTs && missingDeps.length === 0 && currentSync === "in-sync") {
    recordCompletedInstall(targetLocalDir);
    process.stdout.write(`Local dev environment is already up to date: ${targetLocalDir}\n`);
    return 0;
  }

  if (noInstall) {
    process.stderr.write(
      `ERROR: Local dev environment at ${targetLocalDir} requires installation (status=${currentSync}, missing=${missingDeps.join(",") || "none"}).\n`,
    );
    return 1;
  }

  stageManifestsForInstall(targetLocalDir);
  const hasLock = fs.existsSync(path.join(targetLocalDir, "package-lock.json"));
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const scriptFlags = runScripts ? [] : ["--ignore-scripts"];
  const npmArgs = hasLock
    ? ["ci", ...scriptFlags, "--no-audit", "--no-fund"]
    : ["install", ...scriptFlags, "--no-audit", "--no-fund"];

  process.stdout.write(`Installing devDependencies into ${targetLocalDir} via ${npmCmd} ${npmArgs[0]}...\n`);
  const res = spawnSync(npmCmd, npmArgs, {
    cwd: targetLocalDir,
    stdio: "inherit",
    shell: process.platform === "win32",
    windowsHide: true,
  });
  if (res.error || res.signal || res.status !== 0) {
    return res.status || 1;
  }
  const postMissing = hasValidToolchainAt(targetNm)
    ? verifyDeclaredDevDepsInstalled(targetNm)
    : ["typescript"];
  if (postMissing.length > 0) {
    process.stderr.write(
      `ERROR: Package install exited 0, but devDependencies are still missing in ${targetNm}: ${postMissing.join(", ")}.\n`,
    );
    return 1;
  }
  recordCompletedInstall(targetLocalDir);
  process.stdout.write(`Local dev environment ready: ${targetLocalDir}\n`);
  return 0;
}

function cmdMigrate() {
  const paths = resolveDevPaths();
  const targetLocalDir = paths.localDir;
  fs.mkdirSync(targetLocalDir, { recursive: true });

  const moves = [
    {
      label: "node_modules",
      rel: "node_modules",
      src: path.join(REPO_ROOT, "node_modules"),
      dst: path.join(targetLocalDir, "node_modules"),
    },
    {
      label: "tests/.compiled",
      rel: "tests/.compiled",
      src: path.join(REPO_ROOT, "tests", ".compiled"),
      dst: path.join(targetLocalDir, "compiled"),
    },
  ];

  const movedRecords = [];
  for (const item of moves) {
    const srcState = inspectPathState(item.src);
    if (srcState.danglingLink || srcState.isLink) {
      throw new Error(`Refusing to migrate ${item.label}: source is a symbolic link or junction (${item.src}).`);
    }
    if (!srcState.exists) {
      continue;
    }
    ensureZeroGitTracked(item.rel);
    const dstState = inspectPathState(item.dst);
    if (dstState.exists || dstState.isLink) {
      throw new Error(
        `Refusing to overwrite existing destination ${item.dst}. Inspect or remove it before running migrate.`,
      );
    }
    const stats = moveDirectoryVerified(item.src, item.dst);
    movedRecords.push({
      label: item.label,
      from: item.rel,
      to: path.relative(targetLocalDir, item.dst).replace(/\\/g, "/"),
      files: stats.after.files,
      dirs: stats.after.dirs,
      bytes: stats.after.bytes,
    });
    process.stdout.write(
      `Moved ${item.label} -> ${item.dst} (${stats.after.files} files, ${stats.after.dirs} dirs, ${stats.after.bytes} bytes)\n`,
    );
  }

  if (movedRecords.length === 0) {
    process.stdout.write(`Nothing to migrate in workspace; local dev root is ${targetLocalDir}\n`);
    return 0;
  }

  if (movedRecords.some((r) => r.label === "node_modules")) {
    recordCompletedInstall(targetLocalDir);
  }
  const manifestPath = path.join(targetLocalDir, MIGRATION_MANIFEST_FILE);
  let previousHistory = [];
  if (fs.existsSync(manifestPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (Array.isArray(prev.history)) {
        previousHistory = prev.history;
      } else if (Array.isArray(prev.moved) && prev.moved.length > 0) {
        previousHistory = [{ migratedAt: prev.migratedAt ?? null, moved: prev.moved }];
      }
    } catch {
      // ignore malformed prior manifest
    }
  }
  const migratedAt = new Date().toISOString();
  const manifestPayload = {
    migratedAt,
    moved: movedRecords,
    ...(previousHistory.length > 0
      ? { history: [...previousHistory, { migratedAt, moved: movedRecords }] }
      : {}),
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifestPayload, null, 2) + "\n", "utf8");
  return 0;
}

function cmdRollback() {
  const paths = resolveDevPaths();
  const targetLocalDir = paths.localDir;

  const restores = [
    {
      label: "node_modules",
      src: path.join(targetLocalDir, "node_modules"),
      dst: path.join(REPO_ROOT, "node_modules"),
    },
    {
      label: "tests/.compiled",
      src: path.join(targetLocalDir, "compiled"),
      dst: path.join(REPO_ROOT, "tests", ".compiled"),
    },
  ];

  let restoredAny = false;
  let restoredNodeModules = false;
  for (const item of restores) {
    const srcState = inspectPathState(item.src);
    if (srcState.danglingLink || srcState.isLink) {
      throw new Error(`Refusing to roll back ${item.label}: local cache path is a symbolic link or junction (${item.src}).`);
    }
    if (!srcState.exists) continue;
    const dstState = inspectPathState(item.dst);
    if (dstState.exists || dstState.isLink) {
      throw new Error(`Refusing to overwrite existing workspace path during rollback: ${item.dst}`);
    }
    const stats = moveDirectoryVerified(item.src, item.dst);
    restoredAny = true;
    if (item.label === "node_modules") {
      restoredNodeModules = true;
    }
    process.stdout.write(
      `Restored ${item.label} -> ${item.dst} (${stats.after.files} files, ${stats.after.dirs} dirs, ${stats.after.bytes} bytes)\n`,
    );
  }

  if (restoredNodeModules) {
    fs.rmSync(path.join(targetLocalDir, LOCK_HASH_FILE), { force: true });
  }

  if (!restoredAny) {
    process.stdout.write(`No machine-local directories found to roll back from ${targetLocalDir}\n`);
  }
  return 0;
}

function compileTests() {
  const paths = resolveDevPaths();
  requireReadyToolchain(paths);
  fs.rmSync(paths.compiledDir, { recursive: true, force: true });
  fs.mkdirSync(paths.compiledDir, { recursive: true });
  const rc = runTypeScriptConfig("tsconfig.test.json", {
    noEmit: false,
    outDir: paths.compiledDir,
    rootDir: REPO_ROOT,
  });
  return { rc, paths };
}

function spawnNodeWithMockEnv(nodeArgs, paths) {
  const childEnv = {
    ...process.env,
    PASEO_VSC_COMPILED_DIR: paths.compiledDir,
  };
  if (paths.mode === "local") {
    childEnv.PASEO_VSC_LOCAL_DIR = paths.localDir;
  } else {
    delete childEnv.PASEO_VSC_LOCAL_DIR;
  }
  const res = spawnSync(
    process.execPath,
    ["--import", "./tests/mock-env.mjs", ...nodeArgs],
    {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: "inherit",
      windowsHide: true,
    },
  );
  if (res.error) {
    process.stderr.write(`ERROR: Failed to launch Node runner: ${res.error.message}\n`);
    return 1;
  }
  if (res.signal) {
    process.stderr.write(`ERROR: Node runner terminated by signal ${res.signal}\n`);
    return 1;
  }
  return res.status ?? 1;
}

function main() {
  const [subcmd = "paths", ...rest] = process.argv.slice(2);
  if (subcmd === "paths") {
    const info = resolveDevPaths();
    if (rest.includes("--json")) {
      process.stdout.write(JSON.stringify(info, null, 2) + "\n");
    } else {
      process.stdout.write(
        `mode=${info.mode}\nlocalDir=${info.localDir}\nnodeModulesDir=${info.nodeModulesDir}\ncompiledDir=${info.compiledDir}\nready=${info.ready}\nlockStatus=${info.lockStatus}\n`,
      );
    }
    process.exit(0);
  }
  if (subcmd === "setup") {
    process.exit(cmdSetup(rest));
  }
  if (subcmd === "migrate") {
    process.exit(cmdMigrate());
  }
  if (subcmd === "rollback") {
    process.exit(cmdRollback());
  }
  if (subcmd === "typecheck") {
    process.exit(runTypeScriptConfig("tsconfig.json", { noEmit: true }));
  }
  if (subcmd === "compile-tests") {
    const { rc, paths } = compileTests();
    if (rc === 0) {
      process.stdout.write(`Compiled tests -> ${paths.compiledDir}\n`);
    }
    process.exit(rc);
  }
  if (subcmd === "test-plugin") {
    const previewPaths = resolveDevPaths();
    const previewSuites = [
      path.join(previewPaths.compiledDir, "tests", "markdown.test.js"),
      path.join(previewPaths.compiledDir, "tests", "contracts-server.test.js"),
      path.join(previewPaths.compiledDir, "tests", "components.test.js"),
      path.join(previewPaths.compiledDir, "tests", "vscode-launch.test.js"),
    ];
    let testArgs;
    try {
      testArgs = buildTestPluginArgs(rest, previewSuites);
    } catch (err) {
      process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
    const { rc, paths } = compileTests();
    if (rc !== 0) process.exit(rc);
    process.exit(spawnNodeWithMockEnv(testArgs, paths));
  }
  if (subcmd === "screenshots") {
    const { rc, paths } = compileTests();
    if (rc !== 0) process.exit(rc);
    process.exit(spawnNodeWithMockEnv(["tools/render-screenshots.mjs", ...rest], paths));
  }

  process.stderr.write(
    `Unknown command: ${subcmd}\nUsage: node tools/dev-toolchain.mjs <paths|setup|migrate|rollback|typecheck|compile-tests|test-plugin|screenshots>\n`,
  );
  process.exit(1);
}

export function isDirectEntryInvocation(argv1, moduleUrl = import.meta.url) {
  if (!argv1) return false;
  const canonical = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  return canonical(argv1) === canonical(fileURLToPath(moduleUrl));
}

if (isDirectEntryInvocation(process.argv[1], import.meta.url)) {
  main();
}
