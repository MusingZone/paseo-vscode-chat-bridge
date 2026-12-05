import fs from "node:fs";
import path from "node:path";
import { inferPrimaryWorkspacePath } from "../shared/workspaces";

export interface InspectedWorkspaceFolder {
  path: string;
  primaryPath: string | null;
  isWorktree: boolean;
}

function isDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function inspectGitFile(folderPath: string): string | null {
  const gitMarker = path.join(folderPath, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(gitMarker);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  let raw = "";
  try {
    raw = fs.readFileSync(gitMarker, "utf8").slice(0, 4096);
  } catch {
    return null;
  }
  const match = raw.match(/^gitdir:\s*(.+?)\s*$/im);
  if (!match?.[1]) return null;
  const gitDir = path.resolve(folderPath, match[1].trim());
  return inferPrimaryWorkspacePath(gitDir);
}

export function inspectWorkspaceFolder(raw: string): InspectedWorkspaceFolder {
  const candidate = path.resolve(raw);
  const gitPrimary = inspectGitFile(candidate);
  const inferred = gitPrimary ?? inferPrimaryWorkspacePath(candidate);
  const primaryPath = inferred && isDirectory(inferred) ? path.resolve(inferred) : null;
  return {
    path: candidate,
    primaryPath,
    isWorktree: Boolean(inferred),
  };
}

export function resolveImplicitWorkspaceFolder(raw: string): {
  path: string;
  isWorktree: boolean;
  primaryPath: string | null;
} {
  const inspected = inspectWorkspaceFolder(raw);
  return {
    path: inspected.primaryPath ?? inspected.path,
    isWorktree: inspected.isWorktree,
    primaryPath: inspected.primaryPath,
  };
}
