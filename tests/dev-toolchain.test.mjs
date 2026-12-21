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

test("README screenshots and manifest media use language-matched assets", async () => {
  const englishReadme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const chineseReadme = fs.readFileSync(path.join(REPO_ROOT, "README.zh-CN.md"), "utf8");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "paseo-plugin.json"), "utf8"),
  );
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  );
  const imageRefs = (text) =>
    [...text.matchAll(/src="(images\/[^"]+\.(?:png|svg))"/g)].map((match) => match[1]);
  const englishImages = imageRefs(englishReadme);
  const chineseImages = imageRefs(chineseReadme);

  assert.equal(englishImages.filter((file) => file.endsWith(".png")).length, 4);
  assert.ok(
    englishImages
      .filter((file) => file.endsWith(".png"))
      .every((file) => file.endsWith(".en.png")),
    "English README must only use dedicated English screenshot renders",
  );
  assert.ok(
    chineseImages
      .filter((file) => file.endsWith(".png"))
      .every((file) => !file.endsWith(".en.png")),
    "Chinese README must not reuse English screenshot renders",
  );
  assert.ok(chineseImages.includes("images/architecture.zh-CN.svg"));
  for (const file of [...englishImages, ...chineseImages]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, ...file.split("/"))), `missing ${file}`);
  }

  assert.ok(manifest.media.every((file) => file.endsWith(".en.png")));
  assert.ok(packageJson.files.includes("images/*.svg"));
  for (const file of manifest.media) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, ...file.split("/"))), `missing manifest media ${file}`);
  }

  const {
    buildScreenshotInputLayoutCss,
    findUnlocalizedScreenshotText,
    localizeScreenshotText,
  } = await import("../tools/screenshot-localization.mjs");
  const localized = localizeScreenshotText(
    "VS Code 对话 · 需要输入（1 个对话等待处理） · API 鉴权中间件重构",
    "en",
  );
  assert.equal(findUnlocalizedScreenshotText(localized).length, 0);
  assert.match(localized, /VS Code Chats/);
  assert.match(localized, /Needs input/);
  assert.match(localized, /API auth refactor/);

  const multilineInputCss = buildScreenshotInputLayoutCss({
    multiline: true,
    fontSize: 15,
    minHeight: 22,
  });
  assert.match(multilineInputCss, /height:auto/);
  assert.match(multilineInputCss, /white-space:pre-wrap/);
  assert.match(multilineInputCss, /line-height:21px/);
  const singleLineInputCss = buildScreenshotInputLayoutCss({
    multiline: false,
  });
  assert.match(singleLineInputCss, /white-space:nowrap/);
  assert.match(singleLineInputCss, /text-overflow:ellipsis/);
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

test("tools/vscode-bg-host.ps1 Finding #4 regression: lazy Code.exe resolution, narrow access-denied fallback, and structured status/stop JSON", { skip: process.platform !== "win32" }, () => {
  const scriptPath = path.join(REPO_ROOT, "tools", "vscode-bg-host.ps1");
  // Long-path form: CI runners report TEMP as an 8.3 short path (RUNNER~1) that PowerShell expands.
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "paseo-vsc-bghost-test-")));
  const udd = path.join(tmpDir, "udd");
  const stateDir = path.join(tmpDir, "state");
  const fakeCode = path.join(tmpDir, "Code.exe");
  fs.mkdirSync(udd, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(fakeCode, "stub", "utf8");

  try {
    // 1. status and stop succeed with valid structured JSON WITHOUT resolving Code.exe
    for (const action of ["status", "stop"]) {
      const res = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          "-Action",
          action,
          "-UserDataDir",
          udd,
          "-StateDir",
          stateDir,
          "-Json",
        ],
        { encoding: "utf8", windowsHide: true },
      );
      assert.equal(res.status, 0, `${action} failed: ${res.stdout}\n${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.action, action);
      assert.equal(parsed.codeRunning, false);
      assert.equal(typeof parsed.currentDesktop, "string");
      assert.ok(parsed.currentDesktop.length > 0, `${action} should report currentDesktop`);
      if (action === "stop") {
        assert.equal(parsed.result, "not_running");
      }
    }

    // 1b. Read-only default-profile status -Json never resolves Code.exe and always emits valid structured JSON
    //     even if Program Files / AppData / CIM are ACL-restricted in a sandbox.
    const defaultStatus = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-Action",
        "status",
        "-StateDir",
        stateDir,
        "-Json",
      ],
      { encoding: "utf8", windowsHide: true },
    );
    const parsedDefaultStatus = JSON.parse(defaultStatus.stdout);
    assert.equal(parsedDefaultStatus.action, "status");
    assert.equal(typeof parsedDefaultStatus.ok, "boolean");
    assert.equal(typeof parsedDefaultStatus.currentDesktop, "string");
    assert.notEqual(parsedDefaultStatus.errorCode, "CODE_EXE_ACCESS_DENIED");
    assert.notEqual(parsedDefaultStatus.errorCode, "CODE_EXE_NOT_FOUND");

    // 1c. stop with an existing bg-host.json MUST fail closed and preserve bg-host.json whenever
    //     endpointAccessDenied, elevationMismatch, or restricted process visibility (cimFallbackUsed) occurs.
    const preservedStateDir = path.join(tmpDir, "state-preserved");
    fs.mkdirSync(preservedStateDir, { recursive: true });
    const preservedStateFile = path.join(preservedStateDir, "bg-host.json");
    const sentinelStateText =
      JSON.stringify(
        {
          schemaVersion: 2,
          mainPid: 999999,
          pidCreateTime: "2026-12-01T00:00:00.0000000Z",
          anchorHwnd: 123456,
          anchorWorkspaceDir: path.join(preservedStateDir, "bg-anchor-workspace"),
          userDataDir: udd,
          startedAt: "2026-12-01T00:00:00.0000000Z",
        },
        null,
        2,
      ) + "\n";
    fs.writeFileSync(preservedStateFile, sentinelStateText, "utf8");

    if (parsedDefaultStatus.endpointAccessDenied || parsedDefaultStatus.elevationMismatch || !parsedDefaultStatus.ok) {
      const defaultStop = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          "-Action",
          "stop",
          "-StateDir",
          preservedStateDir,
          "-Json",
        ],
        { encoding: "utf8", windowsHide: true },
      );
      assert.notEqual(defaultStop.status, 0, `stop must exit non-zero when access/elevation is blocked: ${defaultStop.stdout}`);
      const parsedDefaultStop = JSON.parse(defaultStop.stdout);
      assert.equal(parsedDefaultStop.ok, false);
      assert.ok(parsedDefaultStop.errorCode && parsedDefaultStop.errorCode !== "CODE_EXE_ACCESS_DENIED");
      assert.equal(fs.existsSync(preservedStateFile), true, "stop MUST preserve bg-host.json on access/elevation block");
      assert.equal(fs.readFileSync(preservedStateFile, "utf8"), sentinelStateText);
    }

    // Isolated UDD stop with existing bg-host.json: when CIM is denied (sandbox), stop MUST fail closed
    // with PROCESS_VISIBILITY_RESTRICTED and preserve bg-host.json.
    const customStop = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-Action",
        "stop",
        "-UserDataDir",
        udd,
        "-StateDir",
        preservedStateDir,
        "-Json",
      ],
      { encoding: "utf8", windowsHide: true },
    );
    const parsedCustomStop = JSON.parse(customStop.stdout);
    if (parsedCustomStop.cimFallbackUsed) {
      assert.notEqual(customStop.status, 0);
      assert.equal(parsedCustomStop.ok, false);
      assert.equal(parsedCustomStop.errorCode, "PROCESS_VISIBILITY_RESTRICTED");
      assert.equal(fs.existsSync(preservedStateFile), true, "stop MUST preserve bg-host.json when cimFallbackUsed=true");
      assert.equal(fs.readFileSync(preservedStateFile, "utf8"), sentinelStateText);
    } else {
      assert.equal(customStop.status, 0);
      assert.equal(parsedCustomStop.ok, true);
      assert.equal(parsedCustomStop.result, "not_running");
    }

    // 2. ensure with an explicit missing -CodeExe returns valid structured failure JSON (not empty stdout)
    const missingExe = path.join(tmpDir, "NonExistentCode.exe");
    const ensureMissing = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-Action",
        "ensure",
        "-CodeExe",
        missingExe,
        "-UserDataDir",
        udd,
        "-StateDir",
        stateDir,
        "-Json",
      ],
      { encoding: "utf8", windowsHide: true },
    );
    assert.notEqual(ensureMissing.status, 0);
    const parsedMissing = JSON.parse(ensureMissing.stdout);
    assert.equal(parsedMissing.ok, false);
    assert.equal(parsedMissing.errorCode, "CODE_EXE_NOT_FOUND");
    assert.match(parsedMissing.error, /not found/i);

    // 3. Dot-sourced unit tests: denied first candidate skips to valid second candidate,
    //    all-denied surfaces CODE_EXE_ACCESS_DENIED, and unrelated exceptions propagate narrowly.
    const psTestFile = path.join(tmpDir, "run-resolve-tests.ps1");
    fs.writeFileSync(
      psTestFile,
      [
        "Set-StrictMode -Version Latest",
        "$ErrorActionPreference = 'Stop'",
        `$scriptPath = '${scriptPath.replace(/'/g, "''")}'`,
        `$fakeCode = '${fakeCode.replace(/'/g, "''")}'`,
        "",
        "# AST syntax verification",
        "$tokens = $null; $errs = $null",
        "[void][System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$errs)",
        "if ($errs.Count -gt 0) { throw ('AST errors: ' + ($errs | Out-String)) }",
        "",
        ". $scriptPath",
        "",
        "# 3a. Denied first candidate (UnauthorizedAccessException) falls through to valid second candidate",
        "$probed = New-Object System.Collections.Generic.List[string]",
        "$probe1 = {",
        "  param([string]$p)",
        "  $probed.Add($p)",
        "  if ($p -eq 'C:\\Restricted\\Code.exe') { throw (New-Object System.UnauthorizedAccessException('Access is denied')) }",
        "  return (Test-Path -LiteralPath $p -PathType Leaf)",
        "}",
        "$resolved = Resolve-CodeExecutable -CandidatePaths @('C:\\Restricted\\Code.exe', $fakeCode) -PathProbe $probe1",
        "if ($resolved -ne $fakeCode) { throw \"Expected $fakeCode, got $resolved\" }",
        "if ($probed.Count -ne 2) { throw \"Expected 2 probes, got $($probed.Count)\" }",
        "",
        "# 3b. All candidates denied surfaces clear CODE_EXE_ACCESS_DENIED",
        "$probeAllDenied = { param([string]$p) throw (New-Object System.UnauthorizedAccessException('Access is denied')) }",
        "$gotDenied = $false",
        "try {",
        "  [void](Resolve-CodeExecutable -CandidatePaths @('C:\\RestrictedA\\Code.exe', 'C:\\RestrictedB\\Code.exe') -PathProbe $probeAllDenied)",
        "} catch {",
        "  if ($_.Exception.Data['BgHostErrorCode'] -eq 'CODE_EXE_ACCESS_DENIED' -and $_.Exception.Message -match 'RestrictedA' -and $_.Exception.Message -match 'RestrictedB') { $gotDenied = $true }",
        "}",
        "if (-not $gotDenied) { throw 'Expected CODE_EXE_ACCESS_DENIED naming denied candidates' }",
        "",
        "# 3c. Narrow error handling: unrelated exceptions (e.g. ArgumentException) are NOT swallowed",
        "$probeBug = { param([string]$p) throw (New-Object System.ArgumentException('synthetic bug')) }",
        "$propagated = $false",
        "try {",
        "  [void](Resolve-CodeExecutable -CandidatePaths @('C:\\Any\\Code.exe', $fakeCode) -PathProbe $probeBug)",
        "} catch {",
        "  if ($_.Exception -is [System.ArgumentException]) { $propagated = $true }",
        "}",
        "if (-not $propagated) { throw 'Expected non-access ArgumentException to propagate rather than be swallowed' }",
        "",
        "# 3d. Real filesystem denied candidate (Program Files in sandbox) + valid second candidate",
        "$pfCand = Join-Path $env:ProgramFiles 'Microsoft VS Code\\Code.exe'",
        "$pfProbe = Test-PathAccessSafe -LiteralPath $pfCand -PathType Leaf",
        "if ($pfProbe.accessDenied) {",
        "  $realFallback = Resolve-CodeExecutable -CandidatePaths @($pfCand, $fakeCode)",
        "  if ($realFallback -ne $fakeCode) { throw \"Expected real fallback $fakeCode, got $realFallback\" }",
        "}",
        "",
        "# 3e. Get-StopBlockDecision fail-closed matrix (preserves bg-host.json under access-denied, CIM-fallback, elevation, and cross-desktop conditions)",
        "$fakeState = [pscustomobject]@{ mainPid = 32052; anchorHwnd = 4444 }",
        "$statePresent = [ordered]@{ state = $fakeState; accessDenied = $false; error = '' }",
        "$stateMissing = [ordered]@{ state = $null; accessDenied = $false; error = '' }",
        "$stateDenied  = [ordered]@{ state = $null; accessDenied = $true; error = 'denied state' }",
        "$baseStatus = {",
        "  return [ordered]@{",
        "    ok = $true; codeRunning = $false; mainPid = 0; currentDesktop = 'Default';",
        "    elevationMismatch = $false; elevationError = ''; cimFallbackUsed = $false;",
        "    endpointAccessDenied = $false; stateAccessDenied = $false; anchorAlive = $false;",
        "    totalWindowCount = 0",
        "  }",
        "}",
        "$s1 = & $baseStatus; $s1.ok = $false; $s1.endpointAccessDenied = $true; $s1.result = 'endpoint_access_denied'; $s1.errorCode = 'ENDPOINT_ACCESS_DENIED'; $s1.error = 'denied ep'",
        "$b1 = Get-StopBlockDecision -Status $s1 -StateInfo $statePresent",
        "if (-not $b1 -or $b1.errorCode -ne 'ENDPOINT_ACCESS_DENIED') { throw 'Expected ENDPOINT_ACCESS_DENIED when endpointAccessDenied=true with state' }",
        "$b1b = Get-StopBlockDecision -Status $s1 -StateInfo $stateMissing",
        "if (-not $b1b -or $b1b.errorCode -ne 'ENDPOINT_ACCESS_DENIED') { throw 'Expected ENDPOINT_ACCESS_DENIED even without state' }",
        "$s2 = & $baseStatus; $s2.ok = $false; $s2.stateAccessDenied = $true",
        "$b2 = Get-StopBlockDecision -Status $s2 -StateInfo $stateDenied",
        "if (-not $b2 -or $b2.errorCode -ne 'STATE_ACCESS_DENIED') { throw 'Expected STATE_ACCESS_DENIED' }",
        "$s3 = & $baseStatus; $s3.elevationMismatch = $true; $s3.elevationError = 'elev mismatch'",
        "$b3 = Get-StopBlockDecision -Status $s3 -StateInfo $statePresent",
        "if (-not $b3 -or $b3.errorCode -ne 'ELEVATION_MISMATCH') { throw 'Expected ELEVATION_MISMATCH' }",
        "$s4 = & $baseStatus; $s4.cimFallbackUsed = $true",
        "$b4 = Get-StopBlockDecision -Status $s4 -StateInfo $statePresent",
        "if (-not $b4 -or $b4.errorCode -ne 'PROCESS_VISIBILITY_RESTRICTED') { throw 'Expected PROCESS_VISIBILITY_RESTRICTED when cimFallbackUsed=true with state' }",
        "$b4NoState = Get-StopBlockDecision -Status $s4 -StateInfo $stateMissing",
        "if ($null -ne $b4NoState) { throw 'Expected stop with no state file to allow not_running even when cimFallbackUsed=true' }",
        "$s5 = & $baseStatus; $s5.codeRunning = $true; $s5.mainPid = 32052; $s5.currentDesktop = 'exebox-12345'; $s5.totalWindowCount = 0",
        "$b5 = Get-StopBlockDecision -Status $s5 -StateInfo $statePresent",
        "if (-not $b5 -or $b5.errorCode -ne 'DESKTOP_ISOLATION_MISMATCH') { throw 'Expected DESKTOP_ISOLATION_MISMATCH on non-Default desktop with 0 observable windows' }",
        "$s6 = & $baseStatus; $s6.currentDesktop = 'exebox-12345'",
        "$b6 = Get-StopBlockDecision -Status $s6 -StateInfo $statePresent -StatePidAliveUnobservable $true",
        "if (-not $b6 -or $b6.errorCode -ne 'DESKTOP_ISOLATION_MISMATCH') { throw 'Expected DESKTOP_ISOLATION_MISMATCH when recorded PID is alive but unobservable' }",
        "$s7 = & $baseStatus; $s7.codeRunning = $true; $s7.anchorAlive = $true; $s7.currentDesktop = 'exebox-12345'; $s7.totalWindowCount = 1",
        "$b7 = Get-StopBlockDecision -Status $s7 -StateInfo $statePresent",
        "if ($null -ne $b7) { throw 'Expected verified same-desktop anchorAlive=true to be stoppable' }",
        "$s8 = & $baseStatus; $s8.currentDesktop = 'Default'; $s8.codeRunning = $false",
        "$b8 = Get-StopBlockDecision -Status $s8 -StateInfo $statePresent",
        "if ($null -ne $b8) { throw 'Expected genuinely stale state on Default with codeRunning=false to be cleanable' }",
        "Write-Output 'BG_HOST_FINDING4_OK'",
      ].join("\r\n"),
      "utf8",
    );

    const psRes = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psTestFile],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(psRes.status, 0, `PS resolve tests failed:\n${psRes.stdout}\n${psRes.stderr}`);
    assert.match(psRes.stdout, /BG_HOST_FINDING4_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
