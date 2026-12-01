'use strict';
/**
 * Workspace TypeScript Language Server (`tsserver`) shim for `paseo-vscode-chat-bridge`.
 *
 * Keeps full VS Code IntelliSense (diagnostics, hover, go-to-definition, completions)
 * working when `node_modules` lives in the OS-local cache outside cloud-synced folders,
 * while remaining a transparent pass-through when in-repo `./node_modules` is present.
 *
 * Zero symlinks/junctions, zero hardcoded machine paths, cross-platform.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const PROJECT_SLUG = 'paseo-vscode-chat-bridge-dev';

function getDefaultLocalDir(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (platform === 'win32') {
    const base = (env.LOCALAPPDATA && env.LOCALAPPDATA.trim()) || path.win32.join(homeDir, 'AppData', 'Local');
    return path.win32.join(base, PROJECT_SLUG);
  }
  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'Caches', PROJECT_SLUG);
  }
  const xdg = (env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim()) || path.posix.join(homeDir, '.cache');
  return path.posix.join(xdg, PROJECT_SLUG);
}

function hasTsServerAt(nmDir) {
  try {
    return (
      fs.existsSync(path.join(nmDir, 'typescript', 'lib', 'tsserver.js')) &&
      fs.existsSync(path.join(nmDir, 'typescript', 'lib', 'typescript.js'))
    );
  } catch {
    return false;
  }
}

function findBundledVsCodeTsServer() {
  const candidates = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, 'app', 'extensions', 'node_modules', 'typescript', 'lib', 'tsserver.js'),
    );
  }
  const execDir = path.dirname(process.execPath);
  candidates.push(
    path.join(execDir, 'resources', 'app', 'extensions', 'node_modules', 'typescript', 'lib', 'tsserver.js'),
    path.join(execDir, '..', 'Resources', 'app', 'extensions', 'node_modules', 'typescript', 'lib', 'tsserver.js'),
  );
  try {
    for (const ent of fs.readdirSync(execDir, { withFileTypes: true })) {
      if (ent.isDirectory() && /^[0-9a-f]{8,16}$/i.test(ent.name)) {
        candidates.push(
          path.join(execDir, ent.name, 'resources', 'app', 'extensions', 'node_modules', 'typescript', 'lib', 'tsserver.js'),
        );
      }
    }
  } catch {
    // ignore unreadable install dir
  }
  return candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  }) || '';
}

function normalizePath(p) {
  const resolved = path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function installLocalCacheHooks(ts, repoRoot, localDir, localNm) {
  if (!ts || !ts.server || !ts.server.Project || !ts.server.Project.prototype) {
    return;
  }
  const PATCH_FLAG = '__paseoVscLocalCachePatched';
  const proto = ts.server.Project.prototype;
  if (proto[PATCH_FLAG]) {
    return;
  }
  proto[PATCH_FLAG] = true;

  const repoNorm = normalizePath(repoRoot);
  const repoPrefix = repoNorm.endsWith('/') ? repoNorm : `${repoNorm}/`;
  const localTypesDir = path.join(localNm, '@types');
  const normLocalTypesPosix = localTypesDir.replace(/\\/g, '/');
  const normLocalTypesKey = normalizePath(localTypesDir);
  const virtualContainingFile = path.join(localDir, '__tsserver_local_cache_virtual__.ts');

  function isInsideRepo(filePath) {
    if (typeof filePath !== 'string' || !filePath) return false;
    const norm = normalizePath(filePath);
    return norm === repoNorm || norm.startsWith(repoPrefix);
  }

  function isTargetProject(proj) {
    if (!proj) return false;
    if (typeof proj.getConfigFilePath === 'function') {
      return isInsideRepo(proj.getConfigFilePath());
    }
    if (typeof proj.getCurrentDirectory === 'function' && isInsideRepo(proj.getCurrentDirectory())) {
      return true;
    }
    return false;
  }

  function isTargetFileInProject(proj, filePath) {
    if (!proj) return false;
    if (typeof proj.getConfigFilePath === 'function') {
      return isInsideRepo(proj.getConfigFilePath()) && (!filePath || isInsideRepo(filePath));
    }
    return Boolean((filePath && isInsideRepo(filePath)) || isTargetProject(proj));
  }

  function augmentCompilerOptions(proj, opts) {
    if (!opts || !isTargetProject(proj) || !fs.existsSync(localTypesDir)) {
      return opts;
    }
    const existing = Array.isArray(opts.typeRoots) ? opts.typeRoots : [];
    const hasLocalTypes = existing.some((r) => typeof r === 'string' && normalizePath(r) === normLocalTypesKey);
    if (hasLocalTypes) {
      return opts;
    }
    return {
      ...opts,
      typeRoots: existing.length > 0 ? [...existing, normLocalTypesPosix] : [normLocalTypesPosix],
    };
  }

  const origGetCompilationSettings = proto.getCompilationSettings;
  if (typeof origGetCompilationSettings === 'function') {
    proto.getCompilationSettings = function getCompilationSettingsPatched() {
      const base = origGetCompilationSettings.call(this);
      if (!base) return base;
      if (this.__paseoBaseOpts === base && this.__paseoAugmentedOpts) {
        return this.__paseoAugmentedOpts;
      }
      const next = augmentCompilerOptions(this, base);
      this.__paseoBaseOpts = base;
      this.__paseoAugmentedOpts = next;
      return next;
    };
  }

  const origSetCompilerOptions = proto.setCompilerOptions;
  if (typeof origSetCompilerOptions === 'function') {
    proto.setCompilerOptions = function setCompilerOptionsPatched(compilerOptions) {
      this.__paseoLocalModuleCache = undefined;
      this.__paseoBaseOpts = undefined;
      this.__paseoAugmentedOpts = undefined;
      return origSetCompilerOptions.call(this, augmentCompilerOptions(this, compilerOptions));
    };
  }

  const origResolveModules = proto.resolveModuleNameLiterals;
  if (typeof origResolveModules === 'function') {
    proto.resolveModuleNameLiterals = function resolveModuleNameLiteralsPatched(
      moduleLiterals,
      containingFile,
      redirectedReference,
      options,
      containingSourceFile,
      reusedNames,
    ) {
      const results = origResolveModules.call(
        this,
        moduleLiterals,
        containingFile,
        redirectedReference,
        options,
        containingSourceFile,
        reusedNames,
      );
      if (!Array.isArray(results) || !isTargetFileInProject(this, containingFile)) {
        return results;
      }
      if (!this.__paseoLocalModuleCache) {
        this.__paseoLocalModuleCache = ts.createModuleResolutionCache(
          localDir,
          (s) => this.projectService.toCanonicalFileName(s),
          options,
        );
      }
      return results.map((res, idx) => {
        if (res && res.resolvedModule) return res;
        const lit = moduleLiterals && moduleLiterals[idx];
        const name = lit && lit.text;
        if (!name || name.startsWith('.') || name.startsWith('#') || path.isAbsolute(name)) {
          return res;
        }
        return ts.resolveModuleName(
          name,
          virtualContainingFile,
          options,
          this,
          this.__paseoLocalModuleCache,
          redirectedReference,
          containingSourceFile && containingSourceFile.impliedNodeFormat,
        );
      });
    };
  }

  const origResolveTypes = proto.resolveTypeReferenceDirectiveReferences;
  if (typeof origResolveTypes === 'function') {
    proto.resolveTypeReferenceDirectiveReferences = function resolveTypeReferenceDirectiveReferencesPatched(
      typeDirectiveReferences,
      containingFile,
      redirectedReference,
      options,
      containingSourceFile,
      reusedNames,
    ) {
      const results = origResolveTypes.call(
        this,
        typeDirectiveReferences,
        containingFile,
        redirectedReference,
        options,
        containingSourceFile,
        reusedNames,
      );
      if (!Array.isArray(results) || !isTargetFileInProject(this, containingFile)) {
        return results;
      }
      return results.map((res, idx) => {
        if (res && res.resolvedTypeReferenceDirective) return res;
        const entry = typeDirectiveReferences && typeDirectiveReferences[idx];
        const name = typeof entry === 'string' ? entry : entry && entry.fileName;
        if (!name) return res;
        const modeOverride =
          (typeof entry === 'object' && entry !== null ? entry.resolutionMode : undefined) ??
          (containingSourceFile && containingSourceFile.impliedNodeFormat);
        return ts.resolveTypeReferenceDirective(
          name,
          virtualContainingFile,
          options,
          this,
          redirectedReference,
          undefined,
          modeOverride,
        );
      });
    };
  }
}

function main() {
  const explicitLocal = (process.env.PASEO_VSC_LOCAL_DIR && process.env.PASEO_VSC_LOCAL_DIR.trim()) || '';
  const localDir = explicitLocal ? path.resolve(explicitLocal) : getDefaultLocalDir();
  const repoNm = path.join(REPO_ROOT, 'node_modules');
  const localNm = path.join(localDir, 'node_modules');

  if (!explicitLocal && hasTsServerAt(repoNm)) {
    // Standard in-repo checkout (e.g. after `npm ci`): pure pass-through.
    module.exports = require(path.join(repoNm, 'typescript', 'lib', 'tsserver.js'));
    return;
  }

  if (hasTsServerAt(localNm)) {
    const tsLibDir = path.join(localNm, 'typescript', 'lib');
    const ts = require(path.join(tsLibDir, 'typescript.js'));
    installLocalCacheHooks(ts, REPO_ROOT, localDir, localNm);
    module.exports = require(path.join(tsLibDir, 'tsserver.js'));
    return;
  }

  if (!explicitLocal && process.env.ELECTRON_RUN_AS_NODE === '1') {
    const bundled = findBundledVsCodeTsServer();
    if (bundled) {
      module.exports = require(bundled);
      return;
    }
  }

  process.stderr.write(
    `ERROR: TypeScript server not found at ${localNm} (or ./node_modules).\n` +
      `Run "npm run setup:local" (recommended for cloud-synced folders) or "npm ci", then restart the TS server.\n`,
  );
  process.exit(1);
}

main();
