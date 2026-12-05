export interface WorkspaceFolderLike {
  path: string;
  isWorktree?: boolean;
  primaryPath?: string | null;
}

export function normalizeWorkspacePath(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim().replaceAll("\\", "/") : "";
}

function restorePathStyle(raw: string, normalized: string): string {
  if (!raw.includes("\\")) return normalized;
  return normalized.replaceAll("/", "\\");
}

/**
 * Best-effort client-side detection for linked-worktree naming conventions.
 * The daemon additionally verifies the `.git` file and primary checkout on disk.
 */
export function inferPrimaryWorkspacePath(raw: string | null | undefined): string | null {
  const original = typeof raw === "string" ? raw.trim() : "";
  const normalized = normalizeWorkspacePath(original);
  if (!normalized) return null;

  const lower = normalized.toLowerCase();
  const gitWorktreeMarker = "/.git/worktrees/";
  const gitMarkerIndex = lower.indexOf(gitWorktreeMarker);
  if (gitMarkerIndex > 0) {
    return restorePathStyle(original, normalized.slice(0, gitMarkerIndex));
  }

  const worktreesMarker = ".worktrees/";
  const worktreesIndex = lower.indexOf(worktreesMarker);
  if (worktreesIndex > 0) {
    const primary = normalized.slice(0, worktreesIndex);
    return primary ? restorePathStyle(original, primary.replace(/\/+$/, "")) : null;
  }
  return null;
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
    const inferred = inferPrimaryWorkspacePath(preferred);
    if (inferred) return inferred;
    return preferred;
  }

  const primary = params.folders.find((folder) => !folder.isWorktree)?.path?.trim();
  if (primary) return primary;
  const mapped = params.folders.find((folder) => folder.primaryPath?.trim())?.primaryPath?.trim();
  return mapped || "";
}
