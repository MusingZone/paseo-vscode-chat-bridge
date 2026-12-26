import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetchSessionDetail, type BridgeSessionDetail, type InputNeededRecord } from "#bridge/commands";
import { extractStringOrMarkdown } from "#bridge/format";
import type { FilePreviewDirectoryEntry, FilePreviewResult } from "../shared/contracts";
import {
  extractFileLinksFromMarkdown,
  extractPromptFileLinks,
  fileBasenameCrossPlatform,
  fileExtensionLower,
  inferToolCallFileTarget,
  isAbsoluteFilePath,
  isHomeRelativePath,
  isUncPath,
  normalizeComparablePath,
  parseFileLinkTarget,
} from "../shared/file-links";
import {
  imageMimeFromExtension,
  matchesImageSignature,
  readImageDimensions,
  type ImageMime,
} from "./image-file";
import { transformImage } from "./image-transform";

const DEFAULT_MAX_LINES = 400;
const HARD_MAX_LINES = 2000;
const DEFAULT_MAX_BYTES = 262_144; // 256 KiB output content cap
const HARD_MAX_BYTES = 1_048_576; // 1 MiB output content cap
const MAX_TEXT_SCAN_BYTES = 10 * 1024 * 1024; // 10 MiB on-disk cap for line-windowed reading
const MAX_IMAGE_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_CHARS = 2 * 1024 * 1024;
const PREVIEW_MAX_IMAGE_EDGE = 2048;
const MAX_DIRECTORY_ENTRIES = 100;

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);
const HTML_EXTENSIONS = new Set(["html", "htm", "xhtml"]);

const KNOWN_BINARY_EXTENSIONS = new Set([
  "exe", "dll", "so", "dylib", "bin", "obj", "o", "a", "lib", "pdb", "wasm",
  "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "vsix", "asar", "jar", "whl",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "db", "sqlite", "sqlite3", "vscdb", "ico", "icns", "ttf", "otf", "woff", "woff2",
  "mp3", "mp4", "mov", "avi", "mkv", "wav", "flac", "ogg", "webm",
]);

const ALLOWED_ENV_EXAMPLES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

const SENSITIVE_BASENAMES = new Set([
  ".netrc",
  "_netrc",
  ".npmrc",
  ".pypirc",
  "credentials",
  "credentials.json",
  "push-tokens.json",
  "daemon-keypair.json",
  "local-credential",
  ".privacy-denylist",
  "agent-host.db",
  "agent-host.db-wal",
  "agent-host.db-shm",
  "state.vscdb",
  "hosts.yml",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

const SENSITIVE_EXTENSIONS = new Set(["pem", "key", "p12", "pfx", "jks", "kdbx"]);

const SENSITIVE_PATH_SEGMENTS = [
  "/.ssh/",
  "/.aws/",
  "/.gnupg/",
  "/.kube/",
  "/agent-host/local-endpoint/",
  "/github cli/",
];

const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export interface SessionPreviewContext {
  workspaceRoots: string[];
  referencedPaths: string[];
}

export interface FilePreviewInput {
  sessionUri: string;
  chatUri?: string | null;
  rawPath: string;
  lineStart?: number | null;
  lineEnd?: number | null;
  windowStartLine?: number | null;
  maxLines?: number;
  maxBytes?: number;
  workspaceHint?: string | null;
  allowExternalAbsolute?: boolean;
}

export interface FilePreviewOptions {
  homeDir?: string;
  globalAccess?: boolean;
  confirmSensitive?: boolean;
  resolveSessionContext?: (
    sessionUri: string,
    chatUri?: string | null,
  ) => Promise<SessionPreviewContext>;
}

export function isSensitiveFilePath(targetPath: string): boolean {
  const norm = targetPath.replaceAll("\\", "/");
  const lower = norm.toLowerCase();
  const base = fileBasenameCrossPlatform(norm).toLowerCase();
  const ext = fileExtensionLower(norm);

  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  if (base === ".env" || (base.startsWith(".env.") && !ALLOWED_ENV_EXAMPLES.has(base))) {
    return true;
  }
  if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)/.test(base)) {
    return true;
  }
  const padded = `${lower.startsWith("/") ? "" : "/"}${lower}${lower.endsWith("/") ? "" : "/"}`;
  for (const seg of SENSITIVE_PATH_SEGMENTS) {
    if (padded.includes(seg)) return true;
  }
  return false;
}

export function isWindowsDevicePath(raw: string): boolean {
  const norm = raw.replaceAll("/", "\\");
  if (norm.startsWith("\\\\.\\") || norm.startsWith("\\\\?\\")) return true;
  return norm
    .split("\\")
    .filter(Boolean)
    .some((segment) => WINDOWS_RESERVED_DEVICE_RE.test(segment));
}

const BROAD_SYSTEM_ROOTS = new Set([
  "/",
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/var",
  "/proc",
  "/sys",
  "/dev",
  "/system",
  "/library",
  "/users",
  "/home",
  "/root",
]);

const BROAD_HOME_SUBDIRS = new Set([
  "documents",
  "desktop",
  "downloads",
  "appdata",
  "pictures",
  "videos",
  "music",
  "library",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".copilot",
  ".gemini",
  ".config",
  ".paseo",
  ".vscode",
]);

function isBroadSystemOrRootDir(targetPath: string, homeDir: string): boolean {
  const norm = normalizeComparablePath(targetPath);
  if (!norm || norm === "/" || /^[a-z]:\/?$/.test(norm)) return true;
  if (BROAD_SYSTEM_ROOTS.has(norm)) return true;
  if (/^[a-z]:\/(?:windows|program files|program files \(x86\)|programdata|users)(?:\/.*)?$/.test(norm)) {
    // Block top-level Windows OS dirs & C:/Users itself (allow deep subdirs under Users/<name>/...)
    const segs = norm.split("/").filter(Boolean);
    if (segs.length <= 2) return true;
    if (segs[1] === "windows" || segs[1] === "programdata") return true;
  }
  // Block homeDir itself, any ancestor of homeDir (e.g. `/Users`, `C:/Users`, `C:/Users/<user>`),
  // and top-level broad user-profile / cloud-sync / dotfile folders directly under homeDir.
  const normHome = normalizeComparablePath(tryRealpath(homeDir));
  if (normHome) {
    if (isPathInsideRoot(norm, normHome)) {
      return true;
    }
    const homePrefix = normHome.endsWith("/") ? normHome : `${normHome}/`;
    if (norm.startsWith(homePrefix)) {
      const rest = norm.slice(homePrefix.length);
      if (rest && !rest.includes("/")) {
        const restLower = rest.toLowerCase();
        if (BROAD_HOME_SUBDIRS.has(restLower) || restLower.startsWith("onedrive")) {
          return true;
        }
      }
    }
  }
  return false;
}

function tryRealpath(p: string): string {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

async function tryRealpathAsync(p: string, timeoutMs = 3_000): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      fs.promises.realpath(p),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(path.resolve(p)), timeoutMs);
      }),
    ]);
  } catch {
    return path.resolve(p);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeComparablePath(rootDir);
  const normCand = normalizeComparablePath(candidatePath);
  if (!normRoot || !normCand) return false;
  if (normCand === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normCand.startsWith(prefix);
}

function computeRelativeDisplayPath(rootDir: string, candidatePath: string): string | null {
  if (!isPathInsideRoot(rootDir, candidatePath)) return null;
  const normRoot = rootDir.replaceAll("\\", "/").replace(/\/+$/, "");
  const normCand = candidatePath.replaceAll("\\", "/");
  if (normCand.length <= normRoot.length) return ".";
  return normCand.slice(normRoot.length).replace(/^\/+/, "");
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isBufferBinary(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 0x07 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      suspicious += 1;
    }
  }
  return suspicious / buf.length > 0.3;
}

const DIRECT_MOBILE_IMAGE_MIMES = new Set<ImageMime>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const IMAGE_TRANSFORM_PROFILES = [
  { maxEdge: PREVIEW_MAX_IMAGE_EDGE, quality: 85 },
  { maxEdge: 1600, quality: 80 },
  { maxEdge: 1280, quality: 74 },
  { maxEdge: 1024, quality: 68 },
] as const;

function validImageDimensions(
  dimensions: { width: number; height: number } | null,
): { width: number; height: number } | null {
  return dimensions &&
    Number.isFinite(dimensions.width) &&
    Number.isFinite(dimensions.height) &&
    dimensions.width > 0 &&
    dimensions.height > 0
    ? dimensions
    : null;
}

function imageDataUrl(mimeType: ImageMime, bytes: Buffer): string {
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

async function prepareImageForPreview(
  bytes: Buffer,
  mimeType: ImageMime,
):
  Promise<
    | {
        ok: true;
        mimeType: ImageMime;
        dataUrl: string;
        width: number | null;
        height: number | null;
        optimized: boolean;
      }
    | {
        ok: false;
        error: string;
        errorCode: "IMAGE_TOO_LARGE" | "IMAGE_PREVIEW_UNSUPPORTED";
      }
  > {
  const dimensions = validImageDimensions(readImageDimensions(bytes, mimeType));
  const originalUrl = imageDataUrl(mimeType, bytes);
  const needsTranscode =
    !DIRECT_MOBILE_IMAGE_MIMES.has(mimeType) ||
    originalUrl.length > MAX_IMAGE_DATA_URL_CHARS ||
    Boolean(
      dimensions &&
      Math.max(dimensions.width, dimensions.height) > PREVIEW_MAX_IMAGE_EDGE,
    );

  if (!needsTranscode) {
    return {
      ok: true,
      mimeType,
      dataUrl: originalUrl,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      optimized: false,
    };
  }

  if (mimeType !== "image/gif") {
    for (const profile of IMAGE_TRANSFORM_PROFILES) {
      const transformed = await transformImage({
        bytes,
        maxEdge: profile.maxEdge,
        quality: profile.quality,
      });
      if (!transformed) break;
      if (!matchesImageSignature(transformed, "image/jpeg")) break;
      const dataUrl = imageDataUrl("image/jpeg", transformed);
      if (dataUrl.length > MAX_IMAGE_DATA_URL_CHARS) continue;
      const transformedDimensions = validImageDimensions(
        readImageDimensions(transformed, "image/jpeg"),
      );
      return {
        ok: true,
        mimeType: "image/jpeg",
        dataUrl,
        width: transformedDimensions?.width ?? null,
        height: transformedDimensions?.height ?? null,
        optimized: true,
      };
    }
  }

  if (
    DIRECT_MOBILE_IMAGE_MIMES.has(mimeType) &&
    originalUrl.length <= MAX_IMAGE_DATA_URL_CHARS
  ) {
    return {
      ok: true,
      mimeType,
      dataUrl: originalUrl,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      optimized: false,
    };
  }

  if (!DIRECT_MOBILE_IMAGE_MIMES.has(mimeType)) {
    return {
      ok: false,
      error:
        mimeType === "image/heic"
          ? "HEIC/HEIF 图片需要电脑端转换，但当前主机无法解码；请将图片另存为 JPEG、PNG 或 WebP。"
          : "当前主机无法把该图片转换成手机可显示的格式。",
      errorCode: "IMAGE_PREVIEW_UNSUPPORTED",
    };
  }

  return {
    ok: false,
    error: "图片即使压缩后仍超过 2 MB 手机预览传输上限。",
    errorCode: "IMAGE_TOO_LARGE",
  };
}

function buildErrorResult(
  partial: Partial<FilePreviewResult> & {
    kind: FilePreviewResult["kind"];
    displayPath: string;
    fileName: string;
    scope: FilePreviewResult["scope"];
    error: string;
    errorCode: string;
  },
): FilePreviewResult {
  return {
    ok: false,
    resolvedPath: null,
    relativePath: null,
    extension: "",
    mimeType: null,
    sizeBytes: null,
    modifiedAt: null,
    encoding: null,
    totalLines: null,
    startLine: null,
    endLine: null,
    highlightStartLine: null,
    highlightEndLine: null,
    truncated: false,
    content: null,
    imageDataUrl: null,
    ...partial,
  };
}

const INITIAL_CONTEXT_TURNS = 200;
const MAX_CONTEXT_TURNS = 2000;

interface FlatInputNeededLike {
  label?: string | null;
  title?: string | null;
  message?: string | null;
  description?: string | null;
  url?: string | null;
  planReview?: {
    title?: string | null;
    content?: string | null;
    planUri?: string | null;
  } | null;
  questions?: Array<{
    title?: string | null;
    message?: string | null;
    description?: string | null;
    options?: Array<{
      label?: string | null;
      description?: string | null;
    }>;
  }>;
  toolName?: string | null;
  toolInput?: unknown;
  confirmationTitle?: string | null;
  confirmationMessage?: string | null;
  invocationMessage?: string | null;
  disclaimer?: string | null;
  riskAssessment?: string | null;
}

type InputNeededContextEntry = InputNeededRecord | FlatInputNeededLike;

interface DetailLikeForPreviewContext {
  workspaceless?: boolean;
  folder?: string | null;
  totalTurns?: number;
  turns?: Array<{
    userText?: string | null;
    finalAssistantText?: string | null;
    assistantParts?: Array<string | null | undefined>;
    reasoningParts?: Array<string | null | undefined>;
    inputRequests?: Array<string | null | undefined>;
    errors?: Array<string | null | undefined>;
    toolCalls?: Array<{
      name: string;
      arg?: string | null;
      filePath?: string | null;
      filePaths?: string[];
      lineStart?: number | null;
      lineEnd?: number | null;
    }>;
  }>;
  inputNeeded?: InputNeededContextEntry[];
}

function extractFilePathsFromToolInput(rawToolInput: unknown): string[] {
  if (!rawToolInput) return [];
  let obj: Record<string, unknown> | null = null;
  if (typeof rawToolInput === "string") {
    if (rawToolInput.length > 65_536) return [];
    const trimmed = rawToolInput.trim();
    if (!trimmed.startsWith("{")) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return [];
    }
  } else if (typeof rawToolInput === "object" && !Array.isArray(rawToolInput)) {
    obj = rawToolInput as Record<string, unknown>;
  }
  if (!obj) return [];
  const out: string[] = [];
  for (const key of ["filePath", "path", "file", "targetFile", "target_file", "uri", "fileName"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      out.push(val.trim());
    }
  }
  return out;
}

export function collectSessionPreviewContextFromDetail(
  detail: BridgeSessionDetail | DetailLikeForPreviewContext | null | undefined,
): SessionPreviewContext {
  const workspaceRoots: string[] = [];
  const referencedPaths: string[] = [];
  const seenRefs = new Set<string>();

  const addRef = (p: string | null | undefined) => {
    if (!p || !p.trim()) return;
    const key = normalizeComparablePath(p);
    if (!key || seenRefs.has(key)) return;
    seenRefs.add(key);
    referencedPaths.push(p.trim());
  };

  const addExplicitLinkRef = (raw: unknown) => {
    const txt = extractStringOrMarkdown(raw);
    if (!txt || !txt.trim()) return;
    const parsed = parseFileLinkTarget(txt.trim(), { explicitLink: true });
    if (parsed?.path) addRef(parsed.path);
  };

  const scanMarkdown = (raw: unknown) => {
    const txt = extractStringOrMarkdown(raw);
    if (!txt) return;
    for (const ref of extractFileLinksFromMarkdown(txt)) {
      addRef(ref.path);
    }
  };

  if (!detail) {
    return { workspaceRoots, referencedPaths };
  }

  if (!detail.workspaceless && detail.folder && detail.folder !== "(workspaceless)") {
    workspaceRoots.push(detail.folder);
  }

  for (const turn of detail.turns || []) {
    if (typeof turn.userText === "string" && turn.userText) {
      for (const ref of extractPromptFileLinks(turn.userText)) {
        addRef(ref.path);
      }
    }
    const texts = [
      turn.finalAssistantText,
      ...(turn.assistantParts || []),
      ...(turn.reasoningParts || []),
      ...(turn.inputRequests || []),
      ...(turn.errors || []),
    ];
    for (const txt of texts) {
      scanMarkdown(txt);
    }
    for (const tc of turn.toolCalls || []) {
      const target = inferToolCallFileTarget(tc);
      if (target) addRef(target.path);
      if (tc.filePath) addRef(tc.filePath);
      for (const filePath of tc.filePaths || []) {
        addExplicitLinkRef(filePath);
      }
    }
  }

  for (const rawItem of detail.inputNeeded || []) {
    const rec = rawItem as Record<string, unknown>;
    // Support both flat normalized InputNeededItem fields and raw AHP InputNeededRecord (`request` / `toolCall`)
    const reqObj = rec.request && typeof rec.request === "object" ? (rec.request as Record<string, unknown>) : null;
    const tcObj = rec.toolCall && typeof rec.toolCall === "object" ? (rec.toolCall as Record<string, unknown>) : null;

    scanMarkdown(rec.label);
    for (const src of [rec, reqObj]) {
      if (!src) continue;
      scanMarkdown(src.title);
      scanMarkdown(src.message);
      scanMarkdown(src.description);
      scanMarkdown(src.subtitle);
      addExplicitLinkRef(src.url);

      const pr = src.planReview && typeof src.planReview === "object" ? (src.planReview as Record<string, unknown>) : null;
      if (pr) {
        scanMarkdown(pr.title);
        scanMarkdown(pr.content);
        addExplicitLinkRef(pr.planUri);
      }

      const qs = Array.isArray(src.questions) ? (src.questions as Array<Record<string, unknown>>) : [];
      for (const q of qs) {
        if (!q || typeof q !== "object") continue;
        scanMarkdown(q.title);
        scanMarkdown(q.message);
        scanMarkdown(q.description);
        const opts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
        for (const opt of opts) {
          if (!opt || typeof opt !== "object") continue;
          scanMarkdown(opt.label);
          scanMarkdown(opt.description);
        }
      }
    }

    for (const tcSrc of [rec, tcObj]) {
      if (!tcSrc) continue;
      scanMarkdown(tcSrc.confirmationTitle);
      scanMarkdown(tcSrc.confirmationMessage);
      if (tcSrc === tcObj) scanMarkdown(tcSrc.message);
      scanMarkdown(tcSrc.invocationMessage);
      scanMarkdown(tcSrc.disclaimer);
      scanMarkdown(tcSrc.riskAssessment);
      for (const toolPath of extractFilePathsFromToolInput(tcSrc.toolInput)) {
        addExplicitLinkRef(toolPath);
      }
    }
  }

  return { workspaceRoots, referencedPaths };
}

async function defaultResolveSessionContext(
  sessionUri: string,
  chatUri?: string | null,
): Promise<SessionPreviewContext> {
  try {
    let res = await fetchSessionDetail(sessionUri, {
      turns: INITIAL_CONTEXT_TURNS,
      ...(chatUri ? { chat: chatUri } : {}),
    });
    const firstDetail = res?.detail;
    if (
      firstDetail &&
      typeof firstDetail.totalTurns === "number" &&
      firstDetail.totalTurns > (firstDetail.turns?.length ?? 0) &&
      INITIAL_CONTEXT_TURNS < MAX_CONTEXT_TURNS
    ) {
      const neededTurns = Math.min(MAX_CONTEXT_TURNS, firstDetail.totalTurns);
      if (neededTurns > INITIAL_CONTEXT_TURNS) {
        const wider = await fetchSessionDetail(sessionUri, {
          turns: neededTurns,
          ...(chatUri ? { chat: chatUri } : {}),
        });
        if (wider?.detail) {
          res = wider;
        }
      }
    }
    return collectSessionPreviewContextFromDetail(res?.detail);
  } catch {
    // Session detail fetch may fail if host is offline and no local transcript exists.
    return { workspaceRoots: [], referencedPaths: [] };
  }
}

function expandHomePath(p: string, homeDir: string): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

function mergePreviewContexts(
  first: SessionPreviewContext,
  second: SessionPreviewContext,
): SessionPreviewContext {
  const roots = new Map<string, string>();
  for (const value of [...first.workspaceRoots, ...second.workspaceRoots]) {
    const key = normalizeComparablePath(value);
    if (key && !roots.has(key)) roots.set(key, value);
  }
  const references = new Map<string, string>();
  for (const value of [...first.referencedPaths, ...second.referencedPaths]) {
    const key = normalizeComparablePath(value);
    if (key && !references.has(key)) references.set(key, value);
  }
  return {
    workspaceRoots: [...roots.values()],
    referencedPaths: [...references.values()],
  };
}

function canonicalPreviewRoots(context: SessionPreviewContext): string[] {
  const roots: string[] = [];
  for (const rawRoot of context.workspaceRoots) {
    if (
      !rawRoot ||
      !rawRoot.trim() ||
      rawRoot === "(workspaceless)" ||
      isWindowsDevicePath(rawRoot) ||
      isUncPath(rawRoot)
    ) {
      continue;
    }
    const canonicalRoot = tryRealpath(rawRoot);
    if (!roots.some((root) => normalizeComparablePath(root) === normalizeComparablePath(canonicalRoot))) {
      roots.push(canonicalRoot);
    }
  }
  return roots;
}

function referenceTargetVariants(
  rawReference: string,
  canonicalRoots: readonly string[],
  homeDir: string,
): Array<{ path: string; wasRelative: boolean }> {
  const parsedReference = parseFileLinkTarget(rawReference.trim(), { explicitLink: true });
  if (!parsedReference?.path) return [];
  let referencePath = parsedReference.path;
  if (isHomeRelativePath(referencePath)) {
    return [{ path: path.resolve(expandHomePath(referencePath, homeDir)), wasRelative: false }];
  }
  if (isAbsoluteFilePath(referencePath)) {
    return [{ path: path.resolve(referencePath), wasRelative: false }];
  }
  return canonicalRoots.map((root) => ({
    path: path.resolve(root, referencePath),
    wasRelative: true,
  }));
}

function relativeReferencePathMatches(
  requestedPath: string,
  candidatePath: string,
): boolean {
  const normalizeKey = (value: string) => {
    let key = normalizeComparablePath(value).replaceAll("\\", "/");
    while (key.startsWith("./")) key = key.slice(2);
    return process.platform === "win32" ? key.toLowerCase() : key;
  };
  const requestedKey = normalizeKey(requestedPath);
  const candidateKey = normalizeKey(candidatePath);
  if (!requestedKey || !candidateKey) return false;
  return candidateKey === requestedKey || candidateKey.endsWith(`/${requestedKey}`);
}

async function resolveReferencedRelativeTarget(
  requestedPath: string,
  context: SessionPreviewContext,
  canonicalRoots: readonly string[],
  homeDir: string,
  options: FilePreviewOptions,
): Promise<
  | { kind: "none" }
  | { kind: "ambiguous" }
  | {
      kind: "match";
      path: string;
      stat: fs.Stats | null;
      statDenied: boolean;
    }
> {
  const paths = new Map<string, string>();
  for (const reference of context.referencedPaths) {
    for (const variant of referenceTargetVariants(reference, canonicalRoots, homeDir)) {
      if (
        variant.wasRelative &&
        !canonicalRoots.some((root) => isPathInsideRoot(root, variant.path))
      ) {
        continue;
      }
      if (!relativeReferencePathMatches(requestedPath, variant.path)) continue;
      const key = normalizeComparablePath(variant.path);
      if (key && !paths.has(key)) paths.set(key, variant.path);
    }
  }

  const existing: Array<{ path: string; stat: fs.Stats | null; statDenied: boolean }> = [];
  for (const candidatePath of paths.values()) {
    if (
      isWindowsDevicePath(candidatePath) ||
      (!options.globalAccess && isUncPath(candidatePath)) ||
      (isSensitiveFilePath(candidatePath) && !options.confirmSensitive)
    ) {
      existing.push({ path: candidatePath, stat: null, statDenied: false });
      continue;
    }
    try {
      const stat = await fs.promises.stat(candidatePath);
      existing.push({ path: candidatePath, stat, statDenied: false });
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EACCES" || code === "EPERM") {
        existing.push({ path: candidatePath, stat: null, statDenied: true });
      }
    }
  }
  if (existing.length > 1) return { kind: "ambiguous" };
  if (existing.length === 0) return { kind: "none" };
  return { kind: "match", ...existing[0] };
}

export async function handleFilePreview(
  input: FilePreviewInput,
  options: FilePreviewOptions = {},
): Promise<FilePreviewResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const resolveContext = options.resolveSessionContext ?? defaultResolveSessionContext;

  const rawTrimmed = (input.rawPath || "").trim();
  if (!rawTrimmed || hasControlChars(rawTrimmed)) {
    return buildErrorResult({
      kind: "error",
      displayPath: rawTrimmed || "(空路径)",
      fileName: "",
      scope: "unknown",
      error: "无效的文件路径",
      errorCode: "INVALID_PATH",
    });
  }

  let parsed = parseFileLinkTarget(rawTrimmed, { explicitLink: true });
  if (!parsed && !/^[a-z][a-z0-9+.-]{1,15}:/i.test(rawTrimmed)) {
    // Allow explicit single-segment relative workspace targets (e.g. `.`, `docs`, `Makefile`, `id_rsa`)
    // directly on the preview RPC so every security/scope/sensitive check runs on them uniformly.
    const cleanRel = rawTrimmed.replace(/^<(.+)>$/, "$1").trim();
    if (cleanRel) {
      parsed = {
        raw: rawTrimmed,
        displayLabel: fileBasenameCrossPlatform(cleanRel) || cleanRel,
        path: cleanRel,
        lineStart: null,
        lineEnd: null,
        isAbsolute: isAbsoluteFilePath(cleanRel),
        isFileUrl: false,
        isHomeRelative: isHomeRelativePath(cleanRel),
        sourceType: "bare",
      };
    }

  }
  if (!parsed || !parsed.path) {
    return buildErrorResult({
      kind: "error",
      displayPath: rawTrimmed,
      fileName: fileBasenameCrossPlatform(rawTrimmed),
      scope: "unknown",
      error: "无法解析该文件链接格式（仅支持本地文件路径或 file:// 链接）",
      errorCode: "UNSUPPORTED_LINK",
    });
  }

  const targetLineStart = input.lineStart ?? parsed.lineStart ?? null;
  const targetLineEnd =
    input.lineEnd ??
    parsed.lineEnd ??
    (targetLineStart !== null && input.lineEnd === undefined ? parsed.lineEnd : null);

  if (
    isWindowsDevicePath(parsed.path) ||
    (!options.globalAccess && isUncPath(parsed.path))
  ) {
    const isDev = isWindowsDevicePath(parsed.path);
    return buildErrorResult({
      kind: "access_denied",
      displayPath: parsed.path,
      fileName: fileBasenameCrossPlatform(parsed.path),
      scope: "external_blocked",
      error: "出于安全限制，不支持预览网络共享路径 (UNC) 或系统设备路径",
      errorCode: isDev ? "DEVICE_PATH_BLOCKED" : "UNC_BLOCKED",
    });
  }

  const explicitAbsoluteOpen =
    input.allowExternalAbsolute === true &&
    (parsed.isAbsolute || parsed.isHomeRelative || parsed.isFileUrl);
  const explicitWorkspaceOpen =
    input.allowExternalAbsolute === true &&
    !parsed.isAbsolute &&
    !parsed.isHomeRelative &&
    !parsed.isFileUrl &&
    Boolean(input.workspaceHint && input.workspaceHint !== "(workspaceless)");
  // A user tap already authorizes a direct target; the session folder is enough
  // to resolve an existing relative path without replaying session history.
  // If that direct target is missing, the fallback below re-reads only the
  // indexed session references to disambiguate a basename such as `src/ui.js`.
  let ctx: SessionPreviewContext = explicitAbsoluteOpen || explicitWorkspaceOpen
    ? {
        workspaceRoots:
          input.workspaceHint && input.workspaceHint !== "(workspaceless)"
            ? [input.workspaceHint]
            : [],
        referencedPaths: [],
      }
    : await resolveContext(input.sessionUri, input.chatUri);
  let canonicalRoots = canonicalPreviewRoots(ctx);

  // Resolve requested path against workspace root (when relative) or expand home
  let candidateFsPath: string | null = parsed.path;
  let wasRelative = false;
  if (isHomeRelativePath(candidateFsPath)) {
    candidateFsPath = expandHomePath(candidateFsPath, homeDir);
  } else if (!isAbsoluteFilePath(candidateFsPath)) {
    wasRelative = true;
    const baseRoot = canonicalRoots[0];
    candidateFsPath = baseRoot ? path.resolve(baseRoot, candidateFsPath) : null;
  } else {
    candidateFsPath = path.resolve(candidateFsPath);
  }

  let exists = false;
  let stat: fs.Stats | null = null;
  let statDenied = false;
  const guardCandidatePath = (targetPath: string | null): FilePreviewResult | null => {
    if (!targetPath) return null;
    // Re-check after path resolution so mixed slash/device forms never reach fs.stat.
    if (
      isWindowsDevicePath(targetPath) ||
      (!options.globalAccess && isUncPath(targetPath))
    ) {
      return buildErrorResult({
        kind: "access_denied",
        displayPath: fileBasenameCrossPlatform(parsed.path) || parsed.path,
        fileName: fileBasenameCrossPlatform(parsed.path),
        scope: "external_blocked",
        error: "出于安全限制，不支持预览网络共享路径 (UNC) 或系统设备路径",
        errorCode: isWindowsDevicePath(targetPath) ? "DEVICE_PATH_BLOCKED" : "UNC_BLOCKED",
      });
    }
    if (isSensitiveFilePath(targetPath) && !options.confirmSensitive) {
      return buildErrorResult({
        kind: "access_denied",
        displayPath: fileBasenameCrossPlatform(targetPath) || parsed.path,
        fileName: fileBasenameCrossPlatform(targetPath),
        scope: "external_blocked",
        error: options.globalAccess
          ? "该文件可能包含凭据或密钥。请先确认后再显示内容。"
          : "出于安全限制，不允许预览包含凭据、令牌或密钥的敏感文件",
        errorCode: options.globalAccess
          ? "SENSITIVE_CONFIRM_REQUIRED"
          : "SENSITIVE_FILE_BLOCKED",
        sensitive: true,
        requiresSensitiveConfirmation: options.globalAccess,
      });
    }
    return null;
  };
  const directGuard = guardCandidatePath(candidateFsPath);
  if (directGuard) return directGuard;

  if (candidateFsPath) {
    try {
      stat = await fs.promises.stat(candidateFsPath);
      exists = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EACCES" || code === "EPERM") {
        statDenied = true;
      }
      exists = false;
    }
  }

  if (wasRelative && !exists && !statDenied) {
    const directTargetIsInsideWorkspace =
      candidateFsPath !== null &&
      canonicalRoots.some((root) => isPathInsideRoot(root, candidateFsPath as string));
    if (candidateFsPath === null || directTargetIsInsideWorkspace) {
      if (explicitWorkspaceOpen) {
        const resolvedContext = await resolveContext(input.sessionUri, input.chatUri);
        ctx = mergePreviewContexts(ctx, resolvedContext);
        canonicalRoots = canonicalPreviewRoots(ctx);
      }
      const fallback = await resolveReferencedRelativeTarget(
        parsed.path,
        ctx,
        canonicalRoots,
        homeDir,
        options,
      );
      if (fallback.kind === "ambiguous") {
        return buildErrorResult({
          kind: "error",
          displayPath: parsed.path,
          fileName: fileBasenameCrossPlatform(parsed.path),
          scope: "unknown",
          error:
            "该相对路径在当前会话中匹配多个文件，请使用完整路径打开以避免选错文件",
          errorCode: "AMBIGUOUS_RELATIVE_PATH",
        });
      }
      if (fallback.kind === "match") {
        candidateFsPath = fallback.path;
        const fallbackGuard = guardCandidatePath(candidateFsPath);
        if (fallbackGuard) return fallbackGuard;
        stat = fallback.stat;
        statDenied = fallback.statDenied;
        exists = Boolean(stat);
      }
    }
  }

  if (!candidateFsPath) {
    return buildErrorResult({
      kind: "not_found",
      displayPath: parsed.path,
      fileName: fileBasenameCrossPlatform(parsed.path),
      scope: "unknown",
      error: "当前对话没有关联工作区目录，无法定位相对路径文件",
      errorCode: "NO_WORKSPACE_FOR_RELATIVE_PATH",
    });
  }

  // Resolve symlinks to canonical path before scope & sensitive checks (defer permission
  // and post-realpath sensitive checks until after authorization scope so external paths never leak).
  const canonicalTarget = exists
    ? options.globalAccess
      ? await tryRealpathAsync(candidateFsPath)
      : tryRealpath(candidateFsPath)
    : candidateFsPath;

  // Check authorization scope: (1) inside workspace root, or (2) explicitly referenced in session
  let matchedWorkspaceRoot: string | null = null;
  for (const root of canonicalRoots) {
    if (isPathInsideRoot(root, canonicalTarget)) {
      matchedWorkspaceRoot = root;
      break;
    }
  }

  let scope: FilePreviewResult["scope"] = options.globalAccess
    ? "external"
    : "external_blocked";
  if (matchedWorkspaceRoot && !options.globalAccess) {
    scope = "workspace";
  } else if (!options.globalAccess) {
    // External authorization is exact-target only. Transcript references may authorize
    // one exact file, while directory enumeration additionally requires the explicit
    // absolute/home/file-URL tap represented by allowExternalAbsolute.
    const targetIsDir = Boolean(exists && stat?.isDirectory());
    if (!targetIsDir) {
      const normTarget = normalizeComparablePath(canonicalTarget);
      const normCand = normalizeComparablePath(candidateFsPath);
      for (const rawRef of ctx.referencedPaths) {
        for (const variant of referenceTargetVariants(
          rawRef,
          canonicalRoots,
          homeDir,
        )) {
          if (isWindowsDevicePath(variant.path) || isUncPath(variant.path)) continue;
          // Relative references extracted from chat prose MUST NOT escape any workspace root.
          if (
            variant.wasRelative &&
            !canonicalRoots.some((root) => isPathInsideRoot(root, variant.path))
          ) {
            continue;
          }
          const refCanonical = tryRealpath(variant.path);
          if (
            variant.wasRelative &&
            !canonicalRoots.some((root) => isPathInsideRoot(root, refCanonical))
          ) {
            continue;
          }
          if (isBroadSystemOrRootDir(refCanonical, homeDir)) continue;

          const normRef = normalizeComparablePath(refCanonical);
          if (normRef === normTarget || normRef === normCand) {
            scope = "session_referenced";
            break;
          }
        }
        if (scope === "session_referenced") break;
      }
    }
    if (
      scope === "external_blocked" &&
      !wasRelative &&
      input.allowExternalAbsolute === true &&
      (parsed.isAbsolute || parsed.isHomeRelative || parsed.isFileUrl) &&
      (
        !isBroadSystemOrRootDir(canonicalTarget, homeDir) ||
        (targetIsDir && !isSensitiveFilePath(canonicalTarget))
      )
    ) {
      // A file/directory tap is an explicit user action. Direct external files do
      // not need a transcript repetition, and explicit external directories are
      // browsable read-only with sensitive children and escaping symlinks omitted.
      scope = "external";
    }
  }

  if (scope === "external_blocked") {
    const isTraversal = wasRelative && canonicalRoots.length > 0;
    return buildErrorResult({
      kind: "access_denied",
      resolvedPath: null,
      displayPath: fileBasenameCrossPlatform(parsed.path) || parsed.path,
      fileName: fileBasenameCrossPlatform(parsed.path),
      scope: "external_blocked",
      error: isTraversal
        ? "路径越界：相对路径不能访问当前工作区之外的文件"
        : "该路径不在当前对话工作区或对话引用范围内，已阻止访问",
      errorCode: isTraversal ? "PATH_TRAVERSAL_BLOCKED" : "OUTSIDE_WORKSPACE",
    });
  }

  // Post-realpath sensitive-file check runs AFTER scope validation (so external symlinks never act as an oracle)
  if (isSensitiveFilePath(canonicalTarget) && !options.confirmSensitive) {
    return buildErrorResult({
      kind: "access_denied",
      displayPath: fileBasenameCrossPlatform(candidateFsPath) || parsed.path,
      fileName: fileBasenameCrossPlatform(candidateFsPath),
      scope: "external_blocked",
      error: options.globalAccess
        ? "该文件可能包含凭据或密钥。请先确认后再显示内容。"
        : "出于安全限制，不允许预览包含凭据、令牌或密钥的敏感文件",
      errorCode: options.globalAccess
        ? "SENSITIVE_CONFIRM_REQUIRED"
        : "SENSITIVE_FILE_BLOCKED",
      sensitive: true,
      requiresSensitiveConfirmation: options.globalAccess,
    });
  }

  const relativePath = matchedWorkspaceRoot
    ? computeRelativeDisplayPath(matchedWorkspaceRoot, canonicalTarget)
    : null;
  const fileName = fileBasenameCrossPlatform(canonicalTarget) || canonicalTarget;
  const displayPath = relativePath || canonicalTarget;
  const ext = fileExtensionLower(canonicalTarget);

  if (statDenied) {
    return buildErrorResult({
      kind: "access_denied",
      resolvedPath: canonicalTarget,
      displayPath,
      relativePath,
      fileName,
      extension: ext,
      scope,
      error: "没有读取该文件的权限",
      errorCode: "PERMISSION_DENIED",
    });
  }

  if (!exists || !stat) {
    return buildErrorResult({
      kind: "not_found",
      resolvedPath: canonicalTarget,
      displayPath,
      relativePath,
      fileName,
      extension: ext,
      scope,
      error: "文件不存在或已被移动、删除",
      errorCode: "FILE_NOT_FOUND",
    });
  }

  const modifiedAt = stat.mtime ? stat.mtime.toISOString() : null;

  // Directory listing (read-only, capped, sensitive files omitted)
  if (stat.isDirectory()) {
    try {
      const dirents = await fs.promises.readdir(canonicalTarget, { withFileTypes: true });
      const entries: FilePreviewDirectoryEntry[] = [];
      for (const d of dirents) {
        const childPath = path.join(canonicalTarget, d.name);
        if (!options.globalAccess && isSensitiveFilePath(childPath)) continue;
        const childCanonical = options.globalAccess ? childPath : tryRealpath(childPath);
        if (!options.globalAccess && isSensitiveFilePath(childCanonical)) continue;
        if (matchedWorkspaceRoot && !isPathInsideRoot(matchedWorkspaceRoot, childCanonical)) continue;
        if (
          scope === "external" &&
          !options.globalAccess &&
          !isPathInsideRoot(canonicalTarget, childCanonical)
        ) {
          continue;
        }
        let isDir = d.isDirectory();
        let sizeBytes: number | null = null;
        try {
          const cst = await fs.promises.stat(childPath);
          isDir = cst.isDirectory();
          sizeBytes = isDir ? null : cst.size;
        } catch {
          // keep dirent info
        }
        entries.push({
          name: d.name,
          isDirectory: isDir,
          path: childPath,
          sizeBytes,
        });
      }
      entries.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const truncated = entries.length > MAX_DIRECTORY_ENTRIES;
      return {
        ok: true,
        kind: "directory",
        resolvedPath: canonicalTarget,
        displayPath,
        relativePath,
        fileName,
        extension: "",
        mimeType: "inode/directory",
        sizeBytes: entries.length,
        modifiedAt,
        encoding: null,
        totalLines: null,
        startLine: null,
        endLine: null,
        highlightStartLine: null,
        highlightEndLine: null,
        truncated,
        content: null,
        imageDataUrl: null,
        entries: entries.slice(0, MAX_DIRECTORY_ENTRIES),
        scope,
        error: null,
        errorCode: null,
      };
    } catch (err: unknown) {
      return buildErrorResult({
        kind: "access_denied",
        resolvedPath: canonicalTarget,
        displayPath,
        relativePath,
        fileName,
        extension: "",
        scope,
        error: `无法读取目录内容：${err instanceof Error ? err.message : String(err)}`,
        errorCode: "DIRECTORY_READ_ERROR",
      });
    }
  }

  if (!stat.isFile()) {
    return buildErrorResult({
      kind: "error",
      resolvedPath: canonicalTarget,
      displayPath,
      relativePath,
      fileName,
      extension: ext,
      scope,
      error: "目标不是普通文件或目录，无法预览",
      errorCode: "UNSUPPORTED_FILE_TYPE",
    });
  }

  // Explicit user-tapped image preview: decode/normalize on the PC, then send a
  // bounded data URL that the phone can render without loading local PC paths.
  const imageMime = imageMimeFromExtension(ext);
  if (imageMime) {
    if (stat.size > MAX_IMAGE_SOURCE_BYTES) {
      return {
        ok: true,
        kind: "too_large",
        resolvedPath: canonicalTarget,
        displayPath,
        relativePath,
        fileName,
        extension: ext,
        mimeType: imageMime,
        sizeBytes: stat.size,
        modifiedAt,
        encoding: null,
        totalLines: null,
        startLine: null,
        endLine: null,
        highlightStartLine: null,
        highlightEndLine: null,
        truncated: true,
        content: null,
        imageDataUrl: null,
        scope,
        error: `图片体积过大（${(stat.size / (1024 * 1024)).toFixed(1)} MB），超过 20 MB 预览源上限`,
        errorCode: "IMAGE_TOO_LARGE",
      };
    }
    try {
      const bytes = await fs.promises.readFile(canonicalTarget);
      if (!matchesImageSignature(bytes, imageMime)) {
        return buildErrorResult({
          kind: "error",
          resolvedPath: canonicalTarget,
          displayPath,
          relativePath,
          fileName,
          extension: ext,
          mimeType: imageMime,
          sizeBytes: stat.size,
          modifiedAt,
          scope,
          error: "文件扩展名与图片内容签名不匹配，已拒绝显示该图片。",
          errorCode: "IMAGE_SIGNATURE_MISMATCH",
        });
      }
      const prepared = await prepareImageForPreview(bytes, imageMime);
      if (!prepared.ok) {
        const tooLarge = prepared.errorCode === "IMAGE_TOO_LARGE";
        return {
          ok: tooLarge,
          kind: tooLarge ? "too_large" : "error",
          resolvedPath: canonicalTarget,
          displayPath,
          relativePath,
          fileName,
          extension: ext,
          mimeType: imageMime,
          sizeBytes: stat.size,
          modifiedAt,
          encoding: null,
          totalLines: null,
          startLine: null,
          endLine: null,
          highlightStartLine: null,
          highlightEndLine: null,
          truncated: true,
          content: null,
          imageDataUrl: null,
          scope,
          error: prepared.error,
          errorCode: prepared.errorCode,
        };
      }
      return {
        ok: true,
        kind: "image",
        resolvedPath: canonicalTarget,
        displayPath,
        relativePath,
        fileName,
        extension: ext,
        mimeType: prepared.mimeType,
        sizeBytes: bytes.length,
        modifiedAt,
        encoding: "base64",
        totalLines: null,
        startLine: null,
        endLine: null,
        highlightStartLine: null,
        highlightEndLine: null,
        truncated: false,
        content: null,
        imageDataUrl: prepared.dataUrl,
        imageWidth: prepared.width,
        imageHeight: prepared.height,
        imageOptimized: prepared.optimized,
        scope,
        error: null,
        errorCode: null,
      };
    } catch (err: unknown) {
      return buildErrorResult({
        kind: "access_denied",
        resolvedPath: canonicalTarget,
        displayPath,
        relativePath,
        fileName,
        extension: ext,
        scope,
        error: `读取图片失败：${err instanceof Error ? err.message : String(err)}`,
        errorCode: "READ_ERROR",
      });
    }
  }

  if (KNOWN_BINARY_EXTENSIONS.has(ext)) {
    return {
      ok: true,
      kind: "binary",
      resolvedPath: canonicalTarget,
      displayPath,
      relativePath,
      fileName,
      extension: ext,
      mimeType: "application/octet-stream",
      sizeBytes: stat.size,
      modifiedAt,
      encoding: null,
      totalLines: null,
      startLine: null,
      endLine: null,
      highlightStartLine: null,
      highlightEndLine: null,
      truncated: false,
      content: null,
      imageDataUrl: null,
      scope,
      error: `二进制文件（.${ext}）不支持文本预览`,
      errorCode: "BINARY_FILE",
    };
  }

  // Probe first 8 KiB for binary bytes before deciding large/text
  let probeBuf = Buffer.alloc(0);
  try {
    const probeLen = Math.min(8192, stat.size);
    if (probeLen > 0) {
      const fd = await fs.promises.open(canonicalTarget, "r");
      try {
        probeBuf = Buffer.alloc(probeLen);
        const { bytesRead } = await fd.read(probeBuf, 0, probeLen, 0);
        probeBuf = probeBuf.subarray(0, bytesRead);
      } finally {
        await fd.close();
      }
    }
  } catch (err: unknown) {
    return buildErrorResult({
      kind: "access_denied",
      resolvedPath: canonicalTarget,
      displayPath,
      relativePath,
      fileName,
      extension: ext,
      scope,
      error: `无法读取文件：${err instanceof Error ? err.message : String(err)}`,
      errorCode: "READ_ERROR",
    });
  }

  if (isBufferBinary(probeBuf)) {
    return {
      ok: true,
      kind: "binary",
      resolvedPath: canonicalTarget,
      displayPath,
      relativePath,
      fileName,
      extension: ext,
      mimeType: "application/octet-stream",
      sizeBytes: stat.size,
      modifiedAt,
      encoding: null,
      totalLines: null,
      startLine: null,
      endLine: null,
      highlightStartLine: null,
      highlightEndLine: null,
      truncated: false,
      content: null,
      imageDataUrl: null,
      scope,
      error: "检测到二进制内容，不支持文本预览",
      errorCode: "BINARY_FILE",
    };
  }

  if (stat.size > MAX_TEXT_SCAN_BYTES) {
    return {
      ok: true,
      kind: "too_large",
      resolvedPath: canonicalTarget,
      displayPath,
      relativePath,
      fileName,
      extension: ext,
      mimeType: "text/plain",
      sizeBytes: stat.size,
      modifiedAt,
      encoding: "utf-8",
      totalLines: null,
      startLine: null,
      endLine: null,
      highlightStartLine: targetLineStart,
      highlightEndLine: targetLineEnd,
      truncated: true,
      content: null,
      imageDataUrl: null,
      scope,
      error: `文件过大（${(stat.size / (1024 * 1024)).toFixed(2)} MB），超出 10 MB 预览上限`,
      errorCode: "FILE_TOO_LARGE",
    };
  }

  // Read UTF-8 text and slice the requested line window within line & byte caps
  let rawText = "";
  try {
    rawText = await fs.promises.readFile(canonicalTarget, "utf8");
  } catch (err: unknown) {
    return buildErrorResult({
      kind: "access_denied",
      resolvedPath: canonicalTarget,
      displayPath,
      relativePath,
      fileName,
      extension: ext,
      scope,
      error: `读取文本文件失败：${err instanceof Error ? err.message : String(err)}`,
      errorCode: "READ_ERROR",
    });
  }

  if (rawText.charCodeAt(0) === 0xfeff) {
    rawText = rawText.slice(1);
  }
  const normalized = rawText.replaceAll("\r\n", "\n");
  const allLines = normalized.length === 0 ? [] : normalized.split("\n");
  const totalLines = allLines.length;

  const maxLines = Math.max(1, Math.min(HARD_MAX_LINES, input.maxLines ?? DEFAULT_MAX_LINES));
  const maxBytes = Math.max(1024, Math.min(HARD_MAX_BYTES, input.maxBytes ?? DEFAULT_MAX_BYTES));

  const clampedHighlightStart =
    targetLineStart !== null && totalLines > 0
      ? Math.max(1, Math.min(totalLines, targetLineStart))
      : null;
  const clampedHighlightEnd =
    clampedHighlightStart !== null && targetLineEnd !== null
      ? Math.max(clampedHighlightStart, Math.min(totalLines, targetLineEnd))
      : clampedHighlightStart;

  let startLine = 1;
  if (totalLines === 0) {
    startLine = 1;
  } else if (typeof input.windowStartLine === "number" && input.windowStartLine > 0) {
    startLine = Math.max(1, Math.min(totalLines, Math.floor(input.windowStartLine)));
  } else if (clampedHighlightStart !== null && totalLines > maxLines) {
    startLine = Math.max(1, Math.min(totalLines - Math.min(maxLines, totalLines) + 1, clampedHighlightStart - 15));
  }

  const outLines: string[] = [];
  let usedBytes = 0;
  let endLine = totalLines === 0 ? 1 : startLine - 1;
  for (let idx = startLine - 1; idx < totalLines && outLines.length < maxLines; idx += 1) {
    const line = allLines[idx];
    const lineBytes = Buffer.byteLength(line, "utf8") + (outLines.length > 0 ? 1 : 0);
    if (outLines.length > 0 && usedBytes + lineBytes > maxBytes) {
      break;
    }
    if (outLines.length === 0 && lineBytes > maxBytes) {
      // Single ultra-long minified line: slice safely on code-unit boundary
      outLines.push(`${line.slice(0, Math.min(line.length, Math.floor(maxBytes / 2)))}…`);
      endLine = idx + 1;
      break;
    }
    outLines.push(line);
    usedBytes += lineBytes;
    endLine = idx + 1;
  }

  const truncated = totalLines > 0 && (startLine > 1 || endLine < totalLines);
  const kind: FilePreviewResult["kind"] = MARKDOWN_EXTENSIONS.has(ext)
    ? "markdown"
    : HTML_EXTENSIONS.has(ext)
      ? "html"
      : "text";

  return {
    ok: true,
    kind,
    resolvedPath: canonicalTarget,
    displayPath,
    relativePath,
    fileName,
    extension: ext,
    mimeType:
      kind === "markdown"
        ? "text/markdown"
        : kind === "html"
          ? "text/html"
          : "text/plain",
    sizeBytes: stat.size,
    modifiedAt,
    encoding: "utf-8",
    totalLines,
    startLine: totalLines > 0 ? startLine : null,
    endLine: totalLines > 0 ? endLine : null,
    highlightStartLine: clampedHighlightStart,
    highlightEndLine: clampedHighlightEnd,
    truncated,
    content: outLines.join("\n"),
    imageDataUrl: null,
    scope,
    error: null,
    errorCode: null,
  };
}
