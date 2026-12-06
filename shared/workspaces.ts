export interface WorkspaceFolderLike {
  path: string;
  isWorktree?: boolean;
  primaryPath?: string | null;
}

export function normalizeWorkspacePath(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim().replaceAll("\\", "/") : "";
}

export function resolveRecommendedWorkspaceFolder(params: {
  preferredFolder?: string | null;
  recommendedFolder?: string | null;
  folders: readonly WorkspaceFolderLike[];
}): string {
  const byNormalizedPath = new Map(
    params.folders.map((folder) => [normalizeWorkspacePath(folder.path).toLowerCase(), folder]),
  );

  const serverRecommended = params.recommendedFolder?.trim() || "";
  if (serverRecommended) return serverRecommended;

  const preferred = params.preferredFolder?.trim() || "";
  if (preferred) {
    const match = byNormalizedPath.get(normalizeWorkspacePath(preferred).toLowerCase());
    if (match?.primaryPath) return match.primaryPath;
    if (match?.isWorktree) return "";
    return preferred;
  }

  const primary = params.folders.find((folder) => !folder.isWorktree)?.path?.trim();
  if (primary) return primary;
  const mapped = params.folders.find((folder) => folder.primaryPath?.trim())?.primaryPath?.trim();
  return mapped || "";
}
