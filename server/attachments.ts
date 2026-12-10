import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeError } from "#bridge/protocol";
import {
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENTS,
  MAX_MESSAGE_ATTACHMENTS,
  type AttachmentEntry,
  type AttachmentSource,
  type MessageAttachment,
} from "../shared/contracts";
import { transformImage } from "./image-transform";

const MAX_SCAN_ENTRIES = 2_000;
const MAX_SCAN_DEPTH = 4;
const MAX_INBOX_DIRECTORIES = 400;
const DEFAULT_LIST_LIMIT = 30;
const MAX_LIST_LIMIT = 60;
/** Photos above this size, or above SEND_MAX_EDGE pixels, are re-encoded before sending. */
const COMPRESS_ABOVE_BYTES = 1.5 * 1024 * 1024;
const SEND_MAX_EDGE = 2048;
const SEND_JPEG_QUALITY = 85;
const THUMBNAIL_EDGE = 192;
const THUMBNAIL_QUALITY = 70;
const MAX_THUMBNAIL_DATA_URL = 150_000;
const RAW_THUMBNAIL_MAX_BYTES = 96 * 1024;
const INBOX_DIRECTORY_PATTERN = /^upload_[A-Za-z0-9_-]{1,80}$/;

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

type ImageMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "image/bmp"
  | "image/heic";

const IMAGE_MIMES: Readonly<Record<string, ImageMime>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heic",
};

/** Non-image types offered from workspaces; the inbox lists every file the user uploaded. */
const DOCUMENT_MIMES: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  jsonl: "application/jsonl",
  yaml: "application/yaml",
  yml: "application/yaml",
  xml: "application/xml",
  log: "text/plain",
  html: "text/html",
  htm: "text/html",
  svg: "image/svg+xml",
  zip: "application/zip",
  "7z": "application/x-7z-compressed",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  mp4: "video/mp4",
  mov: "video/quicktime",
};

function extension(filePath: string): string {
  return path.extname(filePath).slice(1).toLowerCase();
}

function imageMime(filePath: string): ImageMime | null {
  return IMAGE_MIMES[extension(filePath)] ?? null;
}

function fileMime(filePath: string, source: AttachmentSource): string | null {
  const image = imageMime(filePath);
  if (image) return image;
  const known = DOCUMENT_MIMES[extension(filePath)];
  if (known) return known;
  return source === "inbox" ? "application/octet-stream" : null;
}

function classify(mimeType: string, sizeBytes: number): "image" | "file" {
  return mimeType.startsWith("image/") &&
    mimeType !== "image/svg+xml" &&
    sizeBytes <= MAX_IMAGE_ATTACHMENT_BYTES
    ? "image"
    : "file";
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

export function paseoUploadsRoot(): string {
  const home = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(home, "uploads");
}

function canonicalWorkspace(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) {
    throw new BridgeError("当前对话没有工作区目录，请改用“手机上传”来源。", {
      code: "WORKSPACE_REQUIRED",
    });
  }
  const candidate = path.resolve(raw);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new BridgeError("工作区目录不存在或暂时不可访问。", { code: "WORKSPACE_NOT_FOUND" });
  }
  if (!stat.isDirectory()) {
    throw new BridgeError("附件只能从已存在的工作区目录中选择。", { code: "WORKSPACE_NOT_DIR" });
  }
  return fs.realpathSync.native(candidate);
}

function canonicalInbox(): string | null {
  const root = paseoUploadsRoot();
  try {
    if (!fs.statSync(root).isDirectory()) return null;
    return fs.realpathSync.native(root);
  } catch {
    return null;
  }
}

function matchesImageSignature(bytes: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case "image/png":
      return bytes.length >= 8 && bytes[0] === 0x89 && bytes.subarray(1, 4).toString("ascii") === "PNG";
    case "image/jpeg":
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif": {
      const head = bytes.subarray(0, 6).toString("ascii");
      return head === "GIF87a" || head === "GIF89a";
    }
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case "image/bmp":
      return bytes.length >= 2 && bytes.subarray(0, 2).toString("ascii") === "BM";
    case "image/heic":
      return bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp";
    default:
      return true;
  }
}

/** Reads pixel dimensions from the image header; null when the format is not understood. */
export function readImageDimensions(
  bytes: Buffer,
  mimeType: string,
): { width: number; height: number } | null {
  try {
    if (mimeType === "image/png" && bytes.length >= 24) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    if (mimeType === "image/gif" && bytes.length >= 10) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    }
    if (mimeType === "image/bmp" && bytes.length >= 26) {
      return { width: Math.abs(bytes.readInt32LE(18)), height: Math.abs(bytes.readInt32LE(22)) };
    }
    if (mimeType === "image/jpeg") {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) return null;
        const marker = bytes[offset + 1];
        if (marker === 0xff) {
          offset += 1;
          continue;
        }
        const length = bytes.readUInt16BE(offset + 2);
        const isSof =
          marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) {
          return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
        }
        offset += 2 + length;
      }
      return null;
    }
    if (mimeType === "image/webp" && bytes.length >= 30) {
      const chunk = bytes.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X") {
        return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
      }
      if (chunk === "VP8 ") {
        return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === "VP8L") {
        const bits = bytes.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
  } catch {
    return null;
  }
  return null;
}

interface CandidateFile {
  canonical: string;
  relativePath: string;
  displayName: string;
  stat: fs.Stats;
}

function toEntry(source: AttachmentSource, file: CandidateFile): AttachmentEntry | null {
  const mimeType = fileMime(file.canonical, source);
  if (!mimeType) return null;
  if (file.stat.size <= 0 || file.stat.size > MAX_FILE_ATTACHMENT_BYTES) return null;
  return {
    source,
    kind: classify(mimeType, file.stat.size),
    path: file.canonical,
    relativePath: file.relativePath,
    displayName: file.displayName,
    mimeType,
    sizeBytes: file.stat.size,
    modifiedAt: file.stat.mtime?.toISOString() ?? null,
  };
}

function sortNewestFirst(entries: AttachmentEntry[]): AttachmentEntry[] {
  return entries.sort(
    (a, b) =>
      (Date.parse(b.modifiedAt || "") || 0) - (Date.parse(a.modifiedAt || "") || 0) ||
      a.relativePath.localeCompare(b.relativePath),
  );
}

function listInbox(query: string, limit: number) {
  const root = canonicalInbox();
  if (!root) return { source: "inbox" as const, root: null, entries: [], truncated: false };
  let directories: Array<{ name: string; mtimeMs: number }> = [];
  try {
    directories = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory() && INBOX_DIRECTORY_PATTERN.test(dirent.name))
      .map((dirent) => {
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(path.join(root, dirent.name)).mtimeMs;
        } catch {
          // Keep it listable; sorting falls back to the file mtime.
        }
        return { name: dirent.name, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return { source: "inbox" as const, root, entries: [], truncated: false };
  }
  const truncatedDirectories = directories.length > MAX_INBOX_DIRECTORIES;
  const entries: AttachmentEntry[] = [];
  for (const directory of directories.slice(0, MAX_INBOX_DIRECTORIES)) {
    const dirPath = path.join(root, directory.name);
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (!dirent.isFile()) continue;
      if (query && !dirent.name.toLowerCase().includes(query)) continue;
      const child = path.join(dirPath, dirent.name);
      let canonical: string;
      let stat: fs.Stats;
      try {
        canonical = fs.realpathSync.native(child);
        stat = fs.statSync(canonical);
      } catch {
        continue;
      }
      if (!stat.isFile() || !isInside(root, canonical)) continue;
      const entry = toEntry("inbox", {
        canonical,
        relativePath: `${directory.name}/${dirent.name}`,
        displayName: dirent.name,
        stat,
      });
      if (entry) entries.push(entry);
    }
  }
  sortNewestFirst(entries);
  return {
    source: "inbox" as const,
    root,
    entries: entries.slice(0, limit),
    truncated: truncatedDirectories || entries.length > limit,
  };
}

function listWorkspace(workspaceFolder: string | null | undefined, query: string, limit: number) {
  const root = canonicalWorkspace(workspaceFolder);
  const entries: AttachmentEntry[] = [];
  let scanned = 0;
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  // Collect a wider pool than requested so "newest first" is meaningful across folders.
  const pool = Math.min(limit * 4, 240);

  while (queue.length > 0 && scanned < MAX_SCAN_ENTRIES && entries.length < pool) {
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
      if (!dirent.isFile() || !fileMime(child, "workspace")) continue;
      const relativePath = path.relative(root, child);
      if (query && !relativePath.toLowerCase().includes(query)) continue;
      let canonical: string;
      let stat: fs.Stats;
      try {
        canonical = fs.realpathSync.native(child);
        stat = fs.statSync(canonical);
      } catch {
        continue;
      }
      if (!stat.isFile() || !isInside(root, canonical)) continue;
      const entry = toEntry("workspace", {
        canonical,
        relativePath,
        displayName: dirent.name,
        stat,
      });
      if (entry) entries.push(entry);
      if (entries.length >= pool) {
        truncated = true;
        break;
      }
    }
  }
  sortNewestFirst(entries);
  return {
    source: "workspace" as const,
    root,
    entries: entries.slice(0, limit),
    truncated: truncated || scanned >= MAX_SCAN_ENTRIES || entries.length > limit,
  };
}

export function listAttachments(input: {
  source: AttachmentSource;
  workspaceFolder?: string | null;
  query?: string;
  limit?: number;
}): { source: AttachmentSource; root: string | null; entries: AttachmentEntry[]; truncated: boolean } {
  const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, input.limit ?? DEFAULT_LIST_LIMIT));
  const query = input.query?.trim().toLowerCase() ?? "";
  return input.source === "inbox"
    ? listInbox(query, limit)
    : listWorkspace(input.workspaceFolder, query, limit);
}

interface ValidatedFile {
  canonical: string;
  stat: fs.Stats;
  mimeType: string;
  kind: "image" | "file";
}

/** Re-checks containment, size and type; used both when selecting and again at send time. */
function validateReference(input: {
  source: AttachmentSource;
  workspaceFolder?: string | null;
  path: string;
}): ValidatedFile {
  let root: string;
  if (input.source === "inbox") {
    const inbox = canonicalInbox();
    if (!inbox) {
      throw new BridgeError("手机上传收件箱为空：请先在任意 Paseo 对话中附加文件并发送。", {
        code: "ATTACHMENT_INBOX_EMPTY",
      });
    }
    root = inbox;
  } else {
    root = canonicalWorkspace(input.workspaceFolder);
  }
  const candidate = path.resolve(input.path);
  let canonical: string;
  let stat: fs.Stats;
  try {
    canonical = fs.realpathSync.native(candidate);
    stat = fs.statSync(canonical);
  } catch {
    if (!isInside(root, candidate)) {
      throw new BridgeError("附件路径越出允许的目录，已拒绝读取。", {
        code: "ATTACHMENT_OUTSIDE_ROOT",
      });
    }
    throw new BridgeError("附件不存在或已被移动、删除。", { code: "ATTACHMENT_NOT_FOUND" });
  }
  if (!isInside(root, canonical)) {
    throw new BridgeError("附件解析后的真实路径越出允许的目录，已拒绝读取。", {
      code: "ATTACHMENT_OUTSIDE_ROOT",
    });
  }
  if (input.source === "inbox") {
    const segments = path.relative(root, canonical).split(path.sep);
    if (segments.length !== 2 || !INBOX_DIRECTORY_PATTERN.test(segments[0] ?? "")) {
      throw new BridgeError("只能选择 Paseo 上传收件箱中的文件。", {
        code: "ATTACHMENT_OUTSIDE_ROOT",
      });
    }
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new BridgeError("附件为空或不是普通文件。", { code: "ATTACHMENT_NOT_FOUND" });
  }
  if (stat.size > MAX_FILE_ATTACHMENT_BYTES) {
    throw new BridgeError("附件超过 50 MB 上限。", { code: "ATTACHMENT_TOO_LARGE" });
  }
  const mimeType = fileMime(canonical, input.source);
  if (!mimeType) {
    throw new BridgeError("不支持该文件类型。", { code: "ATTACHMENT_TYPE_UNSUPPORTED" });
  }
  const kind = classify(mimeType, stat.size);
  if (kind === "image") {
    const head = Buffer.alloc(16);
    const fd = fs.openSync(canonical, "r");
    try {
      fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (!matchesImageSignature(head, mimeType)) {
      throw new BridgeError("文件内容与图片扩展名不匹配，已拒绝读取。", {
        code: "IMAGE_SIGNATURE_MISMATCH",
      });
    }
  }
  return { canonical, stat, mimeType, kind };
}

async function buildThumbnail(file: ValidatedFile): Promise<string | null> {
  if (file.kind !== "image") return null;
  const bytes = fs.readFileSync(file.canonical);
  const small = await transformImage({ bytes, maxEdge: THUMBNAIL_EDGE, quality: THUMBNAIL_QUALITY });
  if (small) {
    const url = `data:image/jpeg;base64,${small.toString("base64")}`;
    if (url.length <= MAX_THUMBNAIL_DATA_URL) return url;
  }
  if (bytes.length <= RAW_THUMBNAIL_MAX_BYTES && file.mimeType !== "image/heic") {
    return `data:${file.mimeType};base64,${bytes.toString("base64")}`;
  }
  return null;
}

export async function selectAttachment(input: {
  source: AttachmentSource;
  workspaceFolder?: string | null;
  path: string;
}): Promise<MessageAttachment> {
  const file = validateReference(input);
  const id = `att-${crypto
    .createHash("sha256")
    .update(`${file.canonical}\0${file.stat.size}\0${file.stat.mtimeMs}`)
    .digest("hex")
    .slice(0, 20)}`;
  return {
    id,
    kind: file.kind,
    source: input.source,
    workspaceFolder: input.source === "workspace" ? (input.workspaceFolder ?? null) : null,
    displayName: path.basename(file.canonical).slice(0, 256),
    path: file.canonical,
    mimeType: file.mimeType,
    sizeBytes: file.stat.size,
    thumbnailDataUrl: await buildThumbnail(file),
  };
}

export interface ResolvedImageAttachment {
  id: string;
  displayName: string;
  path: string;
  mimeType: string;
  sizeBytes: number;
  dataBase64: string;
}

export interface ResolvedAttachments {
  images: ResolvedImageAttachment[];
  /** Appended to the prompt so the agent reads non-image files with its own tools. */
  promptSuffix: string;
}

async function prepareImageForSend(
  bytes: Buffer,
  mimeType: string,
): Promise<{ bytes: Buffer; mimeType: string } | null> {
  if (mimeType === "image/gif") return { bytes, mimeType };
  const dimensions = readImageDimensions(bytes, mimeType);
  const needsWork =
    mimeType === "image/heic" ||
    bytes.length > COMPRESS_ABOVE_BYTES ||
    (dimensions !== null && Math.max(dimensions.width, dimensions.height) > SEND_MAX_EDGE);
  if (!needsWork) return { bytes, mimeType };
  const compressed = await transformImage({ bytes, maxEdge: SEND_MAX_EDGE, quality: SEND_JPEG_QUALITY });
  if (compressed && (mimeType === "image/heic" || compressed.length < bytes.length)) {
    return { bytes: compressed, mimeType: "image/jpeg" };
  }
  // HEIC cannot be sent as-is when no decoder is available; the caller falls back to a path reference.
  return mimeType === "image/heic" ? null : { bytes, mimeType };
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export async function resolveAttachmentsForSend(
  attachments: readonly MessageAttachment[] | undefined,
): Promise<ResolvedAttachments> {
  if (!attachments || attachments.length === 0) return { images: [], promptSuffix: "" };
  if (attachments.length > MAX_MESSAGE_ATTACHMENTS) {
    throw new BridgeError(`每条消息最多附带 ${MAX_MESSAGE_ATTACHMENTS} 个附件。`, {
      code: "ATTACHMENT_LIMIT",
    });
  }
  const images: ResolvedImageAttachment[] = [];
  const files: Array<{ displayName: string; path: string; sizeBytes: number }> = [];
  const seen = new Set<string>();
  for (const attachment of attachments) {
    const file = validateReference({
      source: attachment.source,
      workspaceFolder: attachment.workspaceFolder,
      path: attachment.path,
    });
    if (seen.has(file.canonical.toLowerCase())) continue;
    seen.add(file.canonical.toLowerCase());
    const displayName = path.basename(file.canonical).slice(0, 256);
    if (file.kind === "image" && images.length < MAX_IMAGE_ATTACHMENTS) {
      const prepared = await prepareImageForSend(fs.readFileSync(file.canonical), file.mimeType);
      if (prepared && prepared.bytes.length <= MAX_IMAGE_ATTACHMENT_BYTES) {
        images.push({
          id: attachment.id,
          displayName,
          path: file.canonical,
          mimeType: prepared.mimeType,
          sizeBytes: prepared.bytes.length,
          dataBase64: prepared.bytes.toString("base64"),
        });
        continue;
      }
    }
    files.push({ displayName, path: file.canonical, sizeBytes: file.stat.size });
  }
  const promptSuffix =
    files.length === 0
      ? ""
      : `\n\n附件文件（位于本机，请用工具读取）：\n${files
          .map((item) => `- \`${item.path}\` (${formatSize(item.sizeBytes)})`)
          .join("\n")}`;
  return { images, promptSuffix };
}
