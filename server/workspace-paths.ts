import { inspectGitWorkspaceFolder } from "#bridge/workspaces";

export interface InspectedWorkspaceFolder {
  path: string;
  primaryPath: string | null;
  isWorktree: boolean;
}

export function inspectWorkspaceFolder(raw: string): InspectedWorkspaceFolder {
  return inspectGitWorkspaceFolder(raw);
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
