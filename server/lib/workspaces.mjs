import fs from 'node:fs';
import path from 'node:path';

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function inferPrimaryRootFromGitDir(gitDir) {
  const normalized = path.resolve(gitDir).replaceAll('\\', '/');
  const marker = '/.git/worktrees/';
  const markerIndex = normalized.toLowerCase().lastIndexOf(marker);
  if (markerIndex < 0) return null;
  const primaryRoot = normalized.slice(0, markerIndex);
  return primaryRoot ? path.resolve(primaryRoot) : null;
}

function readGitDir(folderPath) {
  const gitMarker = path.join(folderPath, '.git');
  let stat;
  try {
    stat = fs.statSync(gitMarker);
  } catch {
    return { found: false, gitDir: null };
  }
  if (!stat.isFile()) {
    return { found: true, gitDir: null };
  }
  let raw = '';
  try {
    raw = fs.readFileSync(gitMarker, 'utf8').slice(0, 4096);
  } catch {
    return { found: true, gitDir: null };
  }
  const match = raw.match(/^gitdir:\s*(.+?)\s*$/im);
  return {
    found: true,
    gitDir: match?.[1] ? path.resolve(folderPath, match[1].trim()) : null,
  };
}

/**
 * Authoritative on-disk linked-worktree inspection. Walks parent directories so
 * a workspace rooted inside a linked worktree is mapped to the equivalent path
 * in the primary checkout.
 */
export function inspectGitWorkspaceFolder(raw) {
  const candidate = path.resolve(String(raw ?? '').trim());
  let cursor = candidate;
  while (true) {
    const marker = readGitDir(cursor);
    if (marker.found) {
      if (!marker.gitDir) {
        return { path: candidate, primaryPath: null, isWorktree: false };
      }
      const primaryRoot = inferPrimaryRootFromGitDir(marker.gitDir);
      if (!primaryRoot) {
        return { path: candidate, primaryPath: null, isWorktree: false };
      }
      const relative = path.relative(cursor, candidate);
      const equivalent = path.resolve(primaryRoot, relative);
      const primaryPath = isDirectory(equivalent)
        ? equivalent
        : isDirectory(primaryRoot)
          ? primaryRoot
          : null;
      return { path: candidate, primaryPath, isWorktree: true };
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return { path: candidate, primaryPath: null, isWorktree: false };
    }
    cursor = parent;
  }
}
