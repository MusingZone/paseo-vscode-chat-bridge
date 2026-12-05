import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BridgeError } from "#bridge/protocol";
import type { ImageAttachment, WorkspaceImageEntry } from "../shared/contracts";

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_ENTRIES = 2_000;
const MAX_SCAN_DEPTH = 4;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".copilot",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".cache",
]);

const IMAGE_MIMES: Readonly<Record<string, ImageAttachment["mimeType"]>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};

function imageMime(filePath: string): ImageAttachment["mimeType"] | null {
  return IMAGE_MIMES[path.extname(filePath).slice(1).toLowerCase()] ?? null;
}

function canonicalDirectory(raw: string): string {
  const candidate = path.resolve(raw);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new BridgeError("工作区目录不存在或暂时不可访问。", { code: "WORKSPACE_NOT_FOUND" });
  }
  if (!stat.isDirectory()) {
    throw new BridgeError("图片只能从已存在的工作区目录中选择。", { code: "WORKSPACE_NOT_DIR" });
  }
  return fs.realpathSync.native(candidate);
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function matchesImageSignature(bytes: Buffer, mimeType: ImageAttachment["mimeType"]): boolean {
  switch (mimeType) {
    case "image/png":
      return (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes.subarray(1, 4).toString("ascii") === "PNG"
      );
    case "image/jpeg":
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif":
      return (
        bytes.length >= 6 &&
        (bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
          bytes.subarray(0, 6).toString("ascii") === "GIF89a")
      );
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case "image/bmp":
      return bytes.length >= 2 && bytes.subarray(0, 2).toString("ascii") === "BM";
  }
}

export function listWorkspaceImages(input: {
  workspaceFolder: string;
  query?: string;
  limit?: number;
}): {
  workspaceFolder: string;
  entries: WorkspaceImageEntry[];
  truncated: boolean;
} {
  const root = canonicalDirectory(input.workspaceFolder);
  const limit = Math.max(1, Math.min(48, input.limit ?? 24));
  const query = input.query?.trim().toLowerCase() ?? "";
  const entries: WorkspaceImageEntry[] = [];
  let scanned = 0;
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (queue.length > 0 && scanned < MAX_SCAN_ENTRIES && entries.length < limit + 1) {
    const current = queue.shift()!;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (scanned++ >= MAX_SCAN_ENTRIES) {
        truncated = true;
        break;
      }
      const child = path.join(current.dir, dirent.name);
      if (dirent.isDirectory()) {
        if (
          current.depth < MAX_SCAN_DEPTH &&
          !SKIPPED_DIRECTORIES.has(dirent.name.toLowerCase()) &&
          !dirent.name.startsWith(".")
        ) {
          queue.push({ dir: child, depth: current.depth + 1 });
        }
        continue;
      }
      if (!dirent.isFile()) continue;
      const mimeType = imageMime(child);
      if (!mimeType) continue;
      const relativePath = path.relative(root, child);
      if (query && !relativePath.toLowerCase().includes(query)) continue;
      let stat: fs.Stats;
      let canonical: string;
      try {
        stat = fs.statSync(child);
        canonical = fs.realpathSync.native(child);
      } catch {
        continue;
      }
      if (
        !stat.isFile() ||
        stat.size <= 0 ||
        stat.size > MAX_IMAGE_BYTES ||
        !isInside(root, canonical)
      ) {
        continue;
      }
      entries.push({
        path: canonical,
        relativePath,
        displayName: dirent.name,
        mimeType,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime?.toISOString() ?? null,
      });
      if (entries.length > limit) {
        truncated = true;
        break;
      }
    }
  }
  entries.sort(
    (a, b) =>
      (Date.parse(b.modifiedAt || "") || 0) - (Date.parse(a.modifiedAt || "") || 0) ||
      a.relativePath.localeCompare(b.relativePath),
  );
  return {
    workspaceFolder: root,
    entries: entries.slice(0, limit),
    truncated: truncated || scanned >= MAX_SCAN_ENTRIES,
  };
}

export function readWorkspaceImage(input: {
  workspaceFolder: string;
  path: string;
}): ImageAttachment {
  const root = canonicalDirectory(input.workspaceFolder);
  const candidate = path.resolve(input.path);
  let canonical: string;
  let stat: fs.Stats;
  try {
    canonical = fs.realpathSync.native(candidate);
    stat = fs.statSync(canonical);
  } catch {
    if (!isInside(root, candidate)) {
      throw new BridgeError("图片路径越出当前工作区，已拒绝读取。", {
        code: "IMAGE_OUTSIDE_WORKSPACE",
      });
    }
    throw new BridgeError("图片不存在或已被移动、删除。", { code: "IMAGE_NOT_FOUND" });
  }
  if (!isInside(root, canonical)) {
    throw new BridgeError("图片解析后的真实路径越出工作区，已拒绝读取。", {
      code: "IMAGE_SYMLINK_ESCAPE",
    });
  }
  const mimeType = imageMime(canonical);
  if (!mimeType) {
    throw new BridgeError("仅支持 PNG、JPG、WebP、GIF 或 BMP 图片。", {
      code: "IMAGE_TYPE_UNSUPPORTED",
    });
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
    throw new BridgeError("图片为空或超过 2 MB 上限。", { code: "IMAGE_TOO_LARGE" });
  }
  const bytes = fs.readFileSync(canonical);
  if (!matchesImageSignature(bytes, mimeType)) {
    throw new BridgeError("文件内容与图片扩展名不匹配，已拒绝读取。", {
      code: "IMAGE_SIGNATURE_MISMATCH",
    });
  }
  return {
    id: `img-${crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 20)}`,
    displayName: path.basename(canonical),
    path: canonical,
    mimeType,
    sizeBytes: bytes.length,
    dataBase64: bytes.toString("base64"),
  };
}
