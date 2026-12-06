export interface InspectedGitWorkspaceFolder {
  path: string;
  primaryPath: string | null;
  isWorktree: boolean;
}

export function inspectGitWorkspaceFolder(raw: string): InspectedGitWorkspaceFolder;
