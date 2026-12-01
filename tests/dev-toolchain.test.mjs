import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildTestPluginArgs, isDirectEntryInvocation, resolveDevPaths } from "../tools/dev-toolchain.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, "..");

function createIsolatedToolchainFixture() {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-vsc-toolchain-reg-"));
  const compiledOut = path.join(fixtureRoot, "compiled-out");

  fs.mkdirSync(path.join(fixtureRoot, "tools"), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, "tests"), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, "cli", "test"), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, "custom"), { recursive: true });

  fs.copyFileSync(
    path.join(REPO_ROOT, "tools", "dev-toolchain.mjs"),
    path.join(fixtureRoot, "tools", "dev-toolchain.mjs"),
  );

  fs.writeFileSync(
    path.join(fixtureRoot, "package.json"),
    JSON.stringify(
      {
        name: "fixture-paseo-vsc-toolchain",
        private: true,
        type: "module",
        devDependencies: {
          typescript: "^5.9.3",
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  fs.writeFileSync(
    path.join(fixtureRoot, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2020",
          module: "ESNext",
          moduleResolution: "Bundler",
          lib: ["ES2023"],
          strict: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["tests/**/*.ts", "tests/**/*.tsx"],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  fs.writeFileSync(
    path.join(fixtureRoot, "tsconfig.test.json"),
    JSON.stringify(
      {
        extends: "./tsconfig.json",
        compilerOptions: {
          noEmit: false,
          outDir: "./tests/.compiled",
          rootDir: ".",
          sourceMap: false,
        },
        include: ["tests/**/*.ts", "tests/**/*.tsx"],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  // Lightweight ESM mock-env preload so test-plugin never touches real env/state.
  fs.writeFileSync(
    path.join(fixtureRoot, "tests", "mock-env.mjs"),
    "export const MOCK_LOADED = true;\n",
    "utf8",
  );

  const markerFile = path.join(fixtureRoot, "executed-tests.log");
  const contractCanary = path.join(fixtureRoot, "canary-contract-ran.txt");
  const bridgeCanary = path.join(fixtureRoot, "canary-bridge-ran.txt");

  const logHelper = (name) =>
    `import fs from "node:fs";\nimport test from "node:test";\n` +
    `const LOG = ${JSON.stringify(markerFile)};\n` +
    name;

  fs.writeFileSync(
    path.join(fixtureRoot, "tests", "markdown.test.ts"),
    logHelper(
      `test("markdown linear sanitize", () => { fs.appendFileSync(LOG, "markdown:linear\\n"); });\n` +
        `test("markdown other check", () => { fs.appendFileSync(LOG, "markdown:other\\n"); });\n`,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(fixtureRoot, "tests", "contracts-server.test.ts"),
    logHelper(
      `test("server contract alpha", () => { fs.appendFileSync(LOG, "server:alpha\\n"); });\n`,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(fixtureRoot, "tests", "components.test.tsx"),
    logHelper(
      `test("component render beta", () => { fs.appendFileSync(LOG, "component:beta\\n"); });\n`,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(fixtureRoot, "custom", "selected.test.mjs"),
    logHelper(
      `test("custom selected case", () => { fs.appendFileSync(LOG, "custom:selected\\n"); });\n` +
        `test("custom secondary case", () => { fs.appendFileSync(LOG, "custom:secondary\\n"); });\n`,
    ),
    "utf8",
  );

  // Canary traps mimicking live cli/test/contract.mjs and cli/test/bridge.test.mjs.
  // If Node default discovery ever triggers, these write sentinels and abort loudly.
  fs.writeFileSync(
    path.join(fixtureRoot, "cli", "test", "contract.mjs"),
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(contractCanary)}, "CONTRACT_DISCOVERED\\n");\nprocess.exit(99);\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(fixtureRoot, "cli", "test", "bridge.test.mjs"),
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(bridgeCanary)}, "BRIDGE_DISCOVERED\\n");\nprocess.exit(98);\n`,
    "utf8",
  );

  const realPaths = resolveDevPaths();
  assert.equal(realPaths.ready, true, `Expected ready toolchain at ${realPaths.nodeModulesDir}`);
  const sharedLocalDir = path.dirname(realPaths.nodeModulesDir);

  function runTestPlugin(args) {
    fs.rmSync(markerFile, { force: true });
    fs.rmSync(contractCanary, { force: true });
    fs.rmSync(bridgeCanary, { force: true });
    const env = {
      ...process.env,
      PASEO_VSC_LOCAL_DIR: sharedLocalDir,
      PASEO_VSC_COMPILED_DIR: compiledOut,
    };
    delete env.PASEO_VSC_IN_PLACE;
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(
      process.execPath,
      [path.join(fixtureRoot, "tools", "dev-toolchain.mjs"), "test-plugin", ...args],
      {
        cwd: fixtureRoot,
        env,
        encoding: "utf8",
        windowsHide: true,
      },
    );
    const ran = fs.existsSync(markerFile)
      ? fs
          .readFileSync(markerFile, "utf8")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    return {
      res,
      ran,
      contractTriggered: fs.existsSync(contractCanary),
      bridgeTriggered: fs.existsSync(bridgeCanary),
    };
  }

  return {
    fixtureRoot,
    compiledOut,
    runTestPlugin,
    cleanup() {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    },
  };
}

test("test-plugin baseline runs all default compiled suites without cli discovery", () => {
  const fx = createIsolatedToolchainFixture();
  try {
    const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([]);
    assert.equal(res.status, 0, `baseline failed:\n${res.stdout}\n${res.stderr}`);
    assert.equal(contractTriggered, false, "live contract canary must not run");
    assert.equal(bridgeTriggered, false, "cli bridge canary must not run");
    assert.deepEqual(ran.sort(), [
      "component:beta",
      "markdown:linear",
      "markdown:other",
      "server:alpha",
    ]);
  } finally {
    fx.cleanup();
  }
});

test("test-plugin option-only invocations preserve default suites and never trigger live contract discovery", () => {
  const fx = createIsolatedToolchainFixture();
  try {
    // '=' syntax option-only
    {
      const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([
        "--test-name-pattern=linear",
      ]);
      assert.equal(res.status, 0, `option-only '=' failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(contractTriggered, false, "option-only '=' must never trigger contract discovery");
      assert.equal(bridgeTriggered, false, "option-only '=' must never trigger bridge discovery");
      assert.deepEqual(ran, ["markdown:linear"]);
    }

    // Boolean flag option-only
    {
      const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([
        "--test-force-exit",
      ]);
      assert.equal(res.status, 0, `boolean option failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(contractTriggered, false, "boolean option must never trigger contract discovery");
      assert.equal(bridgeTriggered, false, "boolean option must never trigger bridge discovery");
      assert.deepEqual(ran.sort(), [
        "component:beta",
        "markdown:linear",
        "markdown:other",
        "server:alpha",
      ]);
    }

    // Trailing '--' with no positional suite still uses default suites
    {
      const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([
        "--test-name-pattern=linear",
        "--",
      ]);
      assert.equal(res.status, 0, `trailing '--' failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(contractTriggered, false, "trailing '--' must never trigger contract discovery");
      assert.equal(bridgeTriggered, false, "trailing '--' must never trigger bridge discovery");
      assert.deepEqual(ran, ["markdown:linear"]);
    }
  } finally {
    fx.cleanup();
  }
});

test("test-plugin options with separate values preserve default suites and reject missing values safely", () => {
  const fx = createIsolatedToolchainFixture();
  try {
    // Space-separated values must NOT be mistaken for explicit suite paths
    {
      const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([
        "--test-name-pattern",
        "linear",
        "--test-reporter",
        "spec",
        "--test-concurrency",
        "1",
      ]);
      assert.equal(res.status, 0, `options with values failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(contractTriggered, false, "options with values must never trigger contract discovery");
      assert.equal(bridgeTriggered, false, "options with values must never trigger bridge discovery");
      assert.deepEqual(ran, ["markdown:linear"]);
    }

    // Missing required value fails fast without running Node discovery
    {
      const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([
        "--test-name-pattern",
      ]);
      assert.notEqual(res.status, 0, "missing option value should exit non-zero");
      assert.equal(contractTriggered, false, "missing value must never trigger contract discovery");
      assert.equal(bridgeTriggered, false, "missing value must never trigger bridge discovery");
      assert.deepEqual(ran, []);
    }
  } finally {
    fx.cleanup();
  }
});

test("test-plugin explicit suite selection runs only the intentionally selected suites", () => {
  const fx = createIsolatedToolchainFixture();
  try {
    const selectedSuite = path.join(fx.fixtureRoot, "custom", "selected.test.mjs");

    // Positional file only
    {
      const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([selectedSuite]);
      assert.equal(res.status, 0, `explicit suite failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(contractTriggered, false);
      assert.equal(bridgeTriggered, false);
      assert.deepEqual(ran.sort(), ["custom:secondary", "custom:selected"]);
    }

    // Option with separate value + explicit suite
    {
      const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([
        "--test-name-pattern",
        "custom selected",
        selectedSuite,
      ]);
      assert.equal(res.status, 0, `option + explicit suite failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(contractTriggered, false);
      assert.equal(bridgeTriggered, false);
      assert.deepEqual(ran, ["custom:selected"]);
    }

    // '--' + explicit suite
    {
      const { res, ran, contractTriggered, bridgeTriggered } = fx.runTestPlugin([
        "--",
        selectedSuite,
      ]);
      assert.equal(res.status, 0, `'--' + explicit suite failed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(contractTriggered, false);
      assert.equal(bridgeTriggered, false);
      assert.deepEqual(ran.sort(), ["custom:secondary", "custom:selected"]);
    }
  } finally {
    fx.cleanup();
  }
});

test("buildTestPluginArgs preserves Node option semantics across unit edge cases", () => {
  const defaults = ["compiled/a.js", "compiled/b.js"];
  assert.deepEqual(buildTestPluginArgs([], defaults), ["--test", ...defaults]);
  assert.deepEqual(buildTestPluginArgs(["--test-name-pattern=linear"], defaults), [
    "--test",
    "--test-name-pattern=linear",
    ...defaults,
  ]);
  assert.deepEqual(
    buildTestPluginArgs(["--test-name-pattern", "linear", "--test-reporter", "spec"], defaults),
    ["--test", "--test-name-pattern", "linear", "--test-reporter", "spec", ...defaults],
  );
  assert.deepEqual(buildTestPluginArgs(["--test-name-pattern", "-negated"], defaults), [
    "--test",
    "--test-name-pattern",
    "-negated",
    ...defaults,
  ]);
  assert.deepEqual(buildTestPluginArgs(["-C", "node", "--test-only"], defaults), [
    "--test",
    "-C",
    "node",
    "--test-only",
    ...defaults,
  ]);
  assert.deepEqual(buildTestPluginArgs(["--test-name-pattern=foo", "--"], defaults), [
    "--test",
    "--test-name-pattern=foo",
    "--",
    ...defaults,
  ]);
  assert.deepEqual(buildTestPluginArgs(["--test-only", "custom.test.js"], defaults), [
    "--test",
    "--test-only",
    "custom.test.js",
  ]);
  assert.deepEqual(
    buildTestPluginArgs(["--test-name-pattern", "foo", "custom.test.js"], defaults),
    ["--test", "--test-name-pattern", "foo", "custom.test.js"],
  );
  assert.deepEqual(buildTestPluginArgs(["--", "custom.test.js"], defaults), [
    "--test",
    "--",
    "custom.test.js",
  ]);
  assert.throws(() => buildTestPluginArgs(["--test-name-pattern"], defaults), /requires a value/i);
  assert.throws(() => buildTestPluginArgs(["--test-reporter"], defaults), /requires a value/i);
});

function createIpcTsServerSession(tsserverPath, cwd, envOverrides = {}, extraArgs = []) {
  const childEnv = { ...process.env, ...envOverrides };
  delete childEnv.NODE_TEST_CONTEXT;
  const child = fork(tsserverPath, ["--useInferredProjectPerProjectRoot", "--useNodeIpc", ...extraArgs], {
    cwd,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  let seq = 0;
  const pending = new Map();
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.on("message", (msg) => {
    if (msg && msg.type === "response" && pending.has(msg.request_seq)) {
      const fn = pending.get(msg.request_seq);
      pending.delete(msg.request_seq);
      fn(msg);
    }
  });
  function send(command, args) {
    seq += 1;
    const id = seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`tsserver request '${command}' timed out (stderr: ${stderr})`));
      }, 20_000);
      pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      child.send({ seq: id, type: "request", command, arguments: args });
    });
  }
  return {
    send,
    getStderr: () => stderr,
    close() {
      try {
        child.send({ seq: ++seq, type: "request", command: "exit" });
      } catch {
        // ignore if already closed
      }
      child.kill();
    },
  };
}

test("workspace tsdk tsserver shim resolves local-cache types, hover, definition, surfaces TS2322, and isolates unrelated projects", async () => {
  const settings = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".vscode", "settings.json"), "utf8"),
  );
  assert.equal(settings["typescript.tsdk"], "tools/tsdk/lib");
  assert.equal(settings["typescript.enablePromptUseWorkspaceTsdk"], true);

  const tsdkPkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "tools", "tsdk", "package.json"), "utf8"),
  );
  assert.equal(tsdkPkg.type, "commonjs");
  assert.match(tsdkPkg.version, /^\d+\.\d+\.\d+/);

  const tsserverPath = path.join(REPO_ROOT, "tools", "tsdk", "lib", "tsserver.js");
  assert.equal(fs.existsSync(tsserverPath), true);

  // Missing explicit PASEO_VSC_LOCAL_DIR fails fast and clearly without creating dir
  {
    const missingDir = path.join(os.tmpdir(), `paseo-tsdk-missing-${process.pid}-${Date.now()}`);
    const env = { ...process.env, PASEO_VSC_LOCAL_DIR: missingDir };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(process.execPath, [tsserverPath], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /setup:local|TypeScript server not found/i);
    assert.equal(fs.existsSync(missingDir), false);
  }

  // In-repo pass-through check on an isolated stub repo with ./node_modules/typescript
  {
    const inRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-tsdk-inrepo-"));
    try {
      fs.mkdirSync(path.join(inRepoDir, "tools", "tsdk", "lib"), { recursive: true });
      fs.mkdirSync(path.join(inRepoDir, "node_modules", "typescript", "lib"), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, "tools", "tsdk", "package.json"), path.join(inRepoDir, "tools", "tsdk", "package.json"));
      fs.copyFileSync(tsserverPath, path.join(inRepoDir, "tools", "tsdk", "lib", "tsserver.js"));
      fs.writeFileSync(path.join(inRepoDir, "node_modules", "typescript", "lib", "typescript.js"), "module.exports = {};\n", "utf8");
      fs.writeFileSync(
        path.join(inRepoDir, "node_modules", "typescript", "lib", "tsserver.js"),
        'process.stdout.write("IN_REPO_TSSERVER_PASSTHROUGH\\n");\n',
        "utf8",
      );
      const env = { ...process.env };
      delete env.PASEO_VSC_LOCAL_DIR;
      delete env.NODE_TEST_CONTEXT;
      const res = spawnSync(process.execPath, [path.join(inRepoDir, "tools", "tsdk", "lib", "tsserver.js")], {
        cwd: inRepoDir,
        env,
        encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /IN_REPO_TSSERVER_PASSTHROUGH/);
    } finally {
      fs.rmSync(inRepoDir, { recursive: true, force: true });
    }
  }

  // Real --useNodeIpc tsserver verification against actual workspace files + external isolation
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-tsdk-external-"));
  const extFile = path.join(extDir, "outside.ts");
  fs.writeFileSync(
    path.join(extDir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true } }) + "\n",
    "utf8",
  );
  fs.writeFileSync(extFile, 'import { defineRpc } from "@getpaseo/plugin";\nexport const x = defineRpc;\n', "utf8");

  const srv = createIpcTsServerSession(tsserverPath, REPO_ROOT);
  try {
    for (const rel of ["index.server.ts", "index.client.tsx", "client/chat-detail.tsx", "tests/components.test.tsx"]) {
      const file = path.join(REPO_ROOT, rel);
      await srv.send("open", { file, projectRootPath: REPO_ROOT });
      const sem = await srv.send("semanticDiagnosticsSync", { file, includeLinePosition: true });
      assert.equal(sem.success, true, `semanticDiagnosticsSync failed for ${rel}`);
      assert.deepEqual(
        sem.body,
        [],
        `Expected 0 semantic diagnostics for ${rel}, got: ${JSON.stringify(sem.body?.slice(0, 5))}`,
      );
    }

    // Hover + Go-to-Definition on real dependency import in client/chat-detail.tsx
    const detailFile = path.join(REPO_ROOT, "client", "chat-detail.tsx");
    const lines = fs.readFileSync(detailFile, "utf8").split(/\r?\n/);
    const useRpcLine = lines.findIndex((l) => l.includes("useRpc"));
    assert.ok(useRpcLine >= 0, "expected useRpc in client/chat-detail.tsx");
    const useRpcCol = lines[useRpcLine].indexOf("useRpc") + 1;
    const hover = await srv.send("quickinfo", { file: detailFile, line: useRpcLine + 1, offset: useRpcCol });
    assert.equal(hover.success, true);
    assert.match(hover.body?.displayString || "", /useRpc/);

    const def = await srv.send("definition", { file: detailFile, line: useRpcLine + 1, offset: useRpcCol });
    assert.equal(def.success, true);
    assert.ok(
      Array.isArray(def.body) && def.body.some((d) => String(d.file).includes("@getpaseo/plugin")),
      `Expected definition inside @getpaseo/plugin, got: ${JSON.stringify(def.body)}`,
    );

    // Deliberate in-memory TS2322 type error must still surface (zero disk mutation)
    const probeFile = path.join(REPO_ROOT, "shared", "__tsdk_probe_virtual__.ts");
    await srv.send("open", {
      file: probeFile,
      fileContent: 'import { z } from "zod";\nexport const bad: number = z.string().parse("hi");\n',
      scriptKindName: "TS",
      projectRootPath: REPO_ROOT,
    });
    const probeSem = await srv.send("semanticDiagnosticsSync", { file: probeFile, includeLinePosition: true });
    assert.equal(probeSem.success, true);
    assert.ok(
      Array.isArray(probeSem.body) && probeSem.body.some((d) => d.code === 2322),
      `Expected TS2322 on deliberate type mismatch, got: ${JSON.stringify(probeSem.body)}`,
    );
    await srv.send("close", { file: probeFile });

    // VS Code separate syntax server (--serverMode partialSemantic) must also boot and answer cleanly
    const syntaxSrv = createIpcTsServerSession(tsserverPath, REPO_ROOT, {}, ["--serverMode", "partialSemantic"]);
    try {
      await syntaxSrv.send("open", { file: detailFile, projectRootPath: REPO_ROOT });
      const synDiag = await syntaxSrv.send("syntacticDiagnosticsSync", { file: detailFile, includeLinePosition: true });
      assert.equal(synDiag.success, true);
      assert.deepEqual(synDiag.body, []);
    } finally {
      syntaxSrv.close();
    }

    // Unrelated project outside REPO_ROOT must NOT inherit this project's local cache
    await srv.send("open", { file: extFile, projectRootPath: extDir });
    const extSem = await srv.send("semanticDiagnosticsSync", { file: extFile, includeLinePosition: true });
    assert.equal(extSem.success, true);
    assert.ok(
      Array.isArray(extSem.body) && extSem.body.some((d) => d.code === 2307),
      `Expected TS2307 in unrelated project outside repo, got: ${JSON.stringify(extSem.body)}`,
    );
  } finally {
    srv.close();
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test("isDirectEntryInvocation matches canonicalized and symlinked entry paths", () => {
  const realEntry = path.join(REPO_ROOT, "tools", "dev-toolchain.mjs");
  const entryUrl = pathToFileURL(realEntry).href;
  assert.equal(isDirectEntryInvocation("", entryUrl), false);
  assert.equal(isDirectEntryInvocation(undefined, entryUrl), false);
  assert.equal(isDirectEntryInvocation(realEntry, entryUrl), true);
  assert.equal(isDirectEntryInvocation(path.join(REPO_ROOT, "tools", ".", "dev-toolchain.mjs"), entryUrl), true);
  assert.equal(isDirectEntryInvocation(path.join(REPO_ROOT, "package.json"), entryUrl), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-vsc-entry-link-"));
  try {
    const linkDir = path.join(tmpDir, "link-tools");
    try {
      fs.symlinkSync(path.join(REPO_ROOT, "tools"), linkDir, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      if (err && (err.code === "EPERM" || err.code === "EACCES")) {
        return;
      }
      throw err;
    }
    const viaLink = path.join(linkDir, "dev-toolchain.mjs");
    assert.equal(isDirectEntryInvocation(viaLink, entryUrl), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
