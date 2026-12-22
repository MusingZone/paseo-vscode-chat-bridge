import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { fetchBridgeSessions, fetchSessionDetail } from "#bridge/commands";
import { readLastLs, readUiState } from "#bridge/runtime";
import type {
  PcDirectoryEntry,
  PcFileGroup,
  PcFileItem,
  PcFilesListResult,
  PcFileVersion,
  listPcDirectoryRpc,
  listPcFilesRpc,
  previewPcFileRpc,
  resolvePcPathRpc,
} from "../shared/contracts";
import {
  fileBasenameCrossPlatform,
  fileExtensionLower,
} from "../shared/file-links";
import {
  collectSessionPreviewContextFromDetail,
  handleFilePreview,
  isSensitiveFilePath,
  isWindowsDevicePath,
} from "./file-preview";
import {
  readSessionArtifactPathIndex,
  type SessionArtifactPathCandidate,
} from "./session-file-index";

const DEFAULT_FS_TIMEOUT_MS = 3_500;
const SESSION_LIST_TIMEOUT_MS = 20_000;
const DRIVE_TIMEOUT_MS = 750;
const MAX_DIRECTORY_SCAN = 2_500;
const DEFAULT_DIRECTORY_LIMIT = 80;
const MAX_GLOBAL_RECENT_SESSIONS = 48;
const MAX_DEFAULT_DEEP_INDEX_SESSIONS = 24;
const MAX_LOCAL_SESSION_SCAN = 256;
const MAX_REFERENCE_SESSIONS = 8;
const MAX_FILES_PER_SESSION = 80;
const MAX_TOTAL_FILES = 500;
const MAX_REFERENCES_PER_SESSION = 512;
const MAX_TRANSCRIPT_TARGETS = 768;

export interface NormalizePcPathOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface NormalizedPcPath {
  path: string | null;
  error: string | null;
  errorCode: string | null;
  devicePath: boolean;
}

export interface RawPcFileItem extends Omit<PcFileItem, "foldedName" | "versions"> {
  versionNumber?: number | null;
}

interface SessionDescriptor {
  sessionUri: string | null;
  sessionId: string | null;
  title: string;
  modifiedAt: string | null;
  defaultChat: string | null;
  workspaceRoots: string[];
}

type CachedStatResult = ReturnType<typeof statPcEntry>;

export interface PcFilesOptions extends NormalizePcPathOptions {
  sessionStateDir?: string;
  timeoutMs?: number;
  maxDirectoryScan?: number;
  listSessions?: (input: {
    all: true;
    archived: false;
    includeArchived: true;
    includeContentActivity: false;
    updateLastLs: false;
    prioritizePinned: false;
  }) => Promise<{
    sessions: Array<{
      resource: string;
      title?: string | null;
      modifiedAt?: string | null;
      contentActivityAt?: string | null;
      defaultChat?: string | null;
      workingDirectories?: string[];
    }>;
  }>;
  resolveSessionContext?: (
    sessionUri: string,
    chatUri?: string | null,
  ) => Promise<{ workspaceRoots: string[]; referencedPaths: string[] }>;
  resolveTranscriptReferences?: (
    sessionUris: readonly string[],
  ) => Promise<Map<string, SessionArtifactPathCandidate[]>>;
}

function trimMatchingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return trimmed;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function expandEnvironment(input: string, env: NodeJS.ProcessEnv): {
  value: string;
  unknown: string | null;
} {
  let unknown: string | null = null;
  const value = input.replace(/%([^%]+)%/g, (full, name: string) => {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (!key) {
      unknown ??= name;
      return full;
    }
    return String(env[key] ?? "");
  });
  return { value, unknown };
}

function decodeFileUrl(raw: string, platform: NodeJS.Platform): string | null {
  if (!/^file:\/\//i.test(raw)) return raw;
  try {
    const url = new URL(raw);
    let decoded = decodeURIComponent(url.pathname);
    if (url.hostname) {
      decoded = `\\\\${decodeURIComponent(url.hostname)}${decoded.replaceAll("/", "\\")}`;
    } else if (platform === "win32" && /^\/[a-z]:\//i.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded;
  } catch {
    return null;
  }
}

export function normalizePcPathInput(
  raw: string,
  options: NormalizePcPathOptions = {},
): NormalizedPcPath {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  let value = trimMatchingQuotes(raw);
  if (!value) {
    return { path: null, error: "路径不能为空", errorCode: "INVALID_PATH", devicePath: false };
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { path: null, error: "路径包含控制字符", errorCode: "INVALID_PATH", devicePath: false };
  }
  const expanded = expandEnvironment(value, env);
  value = expanded.value;
  if (expanded.unknown) {
    return {
      path: null,
      error: `环境变量 %${expanded.unknown}% 未设置`,
      errorCode: "ENV_NOT_FOUND",
      devicePath: false,
    };
  }
  if (value === "~") {
    value = homeDir;
  } else if (/^~[\\/]/.test(value)) {
    value = `${homeDir}${value.slice(1)}`;
  }
  const decoded = decodeFileUrl(value, platform);
  if (decoded === null) {
    return {
      path: null,
      error: "无法解析 file:/// 路径",
      errorCode: "INVALID_FILE_URL",
      devicePath: false,
    };
  }
  value = decoded;
  if (isWindowsDevicePath(value)) {
    return {
      path: null,
      error: "不支持 Windows 设备路径或保留设备名",
      errorCode: "DEVICE_PATH_BLOCKED",
      devicePath: true,
    };
  }
  const normalized =
    platform === "win32"
      ? path.win32.normalize(value.replaceAll("/", "\\"))
      : path.posix.normalize(value.replaceAll("\\", "/"));
  if (isWindowsDevicePath(normalized)) {
    return {
      path: normalized,
      error: "不支持 Windows 设备路径或保留设备名",
      errorCode: "DEVICE_PATH_BLOCKED",
      devicePath: true,
    };
  }
  return { path: normalized, error: null, errorCode: null, devicePath: false };
}

async function withFsTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  errorCode = "PATH_TIMEOUT",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error("文件系统路径响应超时");
          (error as NodeJS.ErrnoException).code = errorCode;
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        output[index] = await mapper(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return output;
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && code ? code : "FS_ERROR";
}

function comparablePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function fuzzyContains(value: string, query: string): boolean {
  const target = value.toLocaleLowerCase();
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  if (target.includes(needle)) return true;
  if (needle.length < 8) return false;
  let cursor = 0;
  for (const char of needle) {
    cursor = target.indexOf(char, cursor);
    if (cursor < 0) return false;
    cursor += 1;
  }
  return true;
}

function extensionAliases(rawExtension: string): string[] {
  const extension = rawExtension.trim().toLocaleLowerCase();
  const aliases =
    extension === "htm" || extension === "xhtml"
      ? ["html", extension]
      : extension === "jpeg" || extension === "jpg"
        ? ["jpg", "jpeg", "image"]
        : extension
          ? [extension]
          : [];
  return [...new Set(aliases)];
}

function pcFileExtensionAliases(item: PcFileItem): string[] {
  return extensionAliases(item.extension);
}

function pcFileSearchText(item: PcFileItem): string {
  const extensionAliases = pcFileExtensionAliases(item).join(" ");
  const extension = item.extension.trim().toLocaleLowerCase();
  return [
    item.foldedName,
    item.name,
    item.path,
    item.sessionTitle ?? "",
    extensionAliases,
    extension ? `.${extension}` : "",
  ].join(" ");
}

function pcFileMatchesQuery(item: PcFileItem, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase().replace(/^\./, "");
  if (!needle) return true;
  const target = pcFileSearchText(item).toLocaleLowerCase();
  if (needle.length < 8 && /^[\p{L}\p{N}]+$/u.test(needle)) {
    if (pcFileExtensionAliases(item).includes(needle)) return true;
    return target
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .some((token) => token.startsWith(needle));
  }
  return fuzzyContains(target, needle);
}

function artifactPathMatchesQuery(rawPath: string, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase().replace(/^\./, "");
  if (!needle) return true;
  if (needle.length < 8 && /^[\p{L}\p{N}]+$/u.test(needle)) {
    if (extensionAliases(fileExtensionLower(rawPath)).includes(needle)) return true;
    return rawPath
      .toLocaleLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .some((token) => token.startsWith(needle));
  }
  return fuzzyContains(rawPath, needle);
}

function normalizedWorkspaceRoots(
  rawRoots: readonly string[],
): string[] {
  const roots: string[] = [];
  for (const rawRoot of rawRoots) {
    const normalized = normalizePcPathInput(rawRoot, {
      homeDir: os.homedir(),
      platform: process.platform,
    });
    if (normalized.path) roots.push(normalized.path);
  }
  return [...new Set(roots.map(comparablePath))].map((comparable) =>
    roots.find((root) => comparablePath(root) === comparable) ?? comparable,
  );
}

function pathInsideWorkspaceRoots(targetPath: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return true;
  const normTarget = comparablePath(path.resolve(targetPath));
  return roots.some((root) => {
    const normRoot = comparablePath(path.resolve(root));
    return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
  });
}

function isStrongArtifactPath(rawPath: string): boolean {
  const clean = rawPath.trim();
  return (
    /^[A-Za-z]:[\\/]/.test(clean) ||
    clean.startsWith("\\\\") ||
    clean.startsWith("/") ||
    /^file:\/\//i.test(clean) ||
    clean.startsWith("~/") ||
    clean.startsWith("~\\")
  );
}

function parentPath(targetPath: string, platform = process.platform): string | null {
  if (platform === "win32") {
    const parent = path.win32.dirname(targetPath);
    return parent === targetPath ? null : parent;
  }
  const parent = path.posix.dirname(targetPath);
  return parent === targetPath ? null : parent;
}

function makeVersionEntry(item: RawPcFileItem, versionLabel: string): PcFileVersion {
  return {
    path: item.path,
    name: item.name,
    versionLabel,
    extension: item.extension,
    sizeBytes: item.sizeBytes,
    modifiedAt: item.modifiedAt,
    sensitive: item.sensitive,
  };
}

export function foldPcFileVersions(items: readonly RawPcFileItem[]): PcFileItem[] {
  const families = new Map<string, RawPcFileItem[]>();
  for (const item of items) {
    const slashPath = item.path.replaceAll("\\", "/");
    const dir = slashPath.slice(0, Math.max(0, slashPath.lastIndexOf("/")));
    const ext = item.extension ? `.${item.extension}` : "";
    const base = ext && item.name.toLowerCase().endsWith(ext.toLowerCase())
      ? item.name.slice(0, -ext.length)
      : item.name;
    const match = /(?:[._\-\s])?v(\d+)$/i.exec(base);
    const familyBase = match ? base.slice(0, match.index) : base;
    const key = `${dir.toLowerCase()}/${familyBase.toLowerCase()}${ext.toLowerCase()}`;
    const normalized: RawPcFileItem = {
      ...item,
      versionNumber: match ? Number.parseInt(match[1], 10) : null,
    };
    const bucket = families.get(key) ?? [];
    bucket.push(normalized);
    families.set(key, bucket);
  }

  const folded: PcFileItem[] = [];
  for (const bucket of families.values()) {
    bucket.sort((a, b) => {
      const versionDelta = (b.versionNumber ?? -1) - (a.versionNumber ?? -1);
      if (versionDelta !== 0) return versionDelta;
      return Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt);
    });
    const primary = bucket[0];
    const extension = primary.extension ? `.${primary.extension}` : "";
    const base = primary.name.toLowerCase().endsWith(extension.toLowerCase()) && extension
      ? primary.name.slice(0, -extension.length)
      : primary.name;
    const match = /(?:[._\-\s])?v(\d+)$/i.exec(base);
    const foldedStem = match ? base.slice(0, match.index) : base;
    const versions = bucket
      .filter((item) => item.versionNumber !== null)
      .map((item) => makeVersionEntry(item, `v${item.versionNumber}`));
    folded.push({
      path: primary.path,
      name: primary.name,
      foldedName: `${foldedStem}${extension}`,
      extension: primary.extension,
      sizeBytes: primary.sizeBytes,
      modifiedAt: primary.modifiedAt,
      sensitive: primary.sensitive,
      source: primary.source,
      sessionUri: primary.sessionUri,
      sessionTitle: primary.sessionTitle,
      ...(versions.length > 0 ? { versions } : {}),
    });
  }
  folded.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
  return folded;
}

export function groupPcFilesBySession(items: readonly PcFileItem[]): PcFileGroup[] {
  const grouped = new Map<string, PcFileGroup>();
  for (const item of items) {
    const key = item.sessionUri ?? `__unscoped__${item.sessionTitle ?? ""}`;
    const current = grouped.get(key) ?? {
      sessionUri: item.sessionUri,
      title: item.sessionTitle || "电脑文件",
      modifiedAt: null,
      items: [],
      truncated: false,
    };
    current.items.push(item);
    if (!current.modifiedAt || Date.parse(item.modifiedAt) > Date.parse(current.modifiedAt)) {
      current.modifiedAt = item.modifiedAt;
    }
    grouped.set(key, current);
  }
  const groups = [...grouped.values()];
  for (const group of groups) {
    group.items.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
  }
  groups.sort((a, b) => Date.parse(b.modifiedAt ?? "") - Date.parse(a.modifiedAt ?? ""));
  return groups;
}

function sessionIdFromResource(resource: string): string | null {
  const match = /(?:^|[/:])([a-z0-9][a-z0-9._-]{5,80})$/i.exec(resource);
  return match?.[1] ?? null;
}

async function statPcEntry(
  targetPath: string,
  timeoutMs: number,
): Promise<{
  ok: true;
  stat: fs.Stats;
  lstat: fs.Stats;
} | { ok: false; error: unknown }> {
  try {
    const lstat = await withFsTimeout(fs.promises.lstat(targetPath), timeoutMs);
    const stat = lstat.isSymbolicLink()
      ? await withFsTimeout(fs.promises.stat(targetPath), timeoutMs)
      : lstat;
    return { ok: true, stat, lstat };
  } catch (err) {
    return { ok: false, error: err };
  }
}

async function buildDirectoryEntry(
  targetPath: string,
  name: string,
  timeoutMs: number,
): Promise<PcDirectoryEntry | null> {
  const result = await statPcEntry(targetPath, timeoutMs);
  if (!result.ok) return null;
  return {
    name,
    path: targetPath,
    isDirectory: result.stat.isDirectory(),
    isSymlink: result.lstat.isSymbolicLink(),
    sizeBytes: result.stat.isDirectory() ? null : result.stat.size,
    modifiedAt: result.stat.mtime ? result.stat.mtime.toISOString() : null,
    sensitive: isSensitiveFilePath(targetPath),
  };
}

async function enumerateDrives(timeoutMs: number): Promise<PcDirectoryEntry[]> {
  if (process.platform !== "win32") {
    const result = await buildDirectoryEntry(path.parse(os.homedir()).root, "/", timeoutMs);
    return result ? [result] : [];
  }
  const letters = Array.from({ length: 26 }, (_, index) =>
    String.fromCharCode("A".charCodeAt(0) + index),
  );
  const entries = await Promise.all(
    letters.map(async (letter) => {
      const drivePath = `${letter}:\\`;
      const result = await buildDirectoryEntry(drivePath, letter + ":", Math.min(timeoutMs, DRIVE_TIMEOUT_MS));
      return result && result.isDirectory ? result : null;
    }),
  );
  return entries.filter((entry): entry is PcDirectoryEntry => entry !== null);
}

async function buildCompletions(
  normalizedPath: string,
  timeoutMs: number,
): Promise<PcDirectoryEntry[]> {
  const separatorTrailing = /[\\/]$/.test(normalizedPath);
  const parent = separatorTrailing ? normalizedPath : parentPath(normalizedPath);
  const prefix = separatorTrailing ? "" : fileBasenameCrossPlatform(normalizedPath);
  if (!parent) return [];
  try {
    const names = await withFsTimeout(
      fs.promises.readdir(parent, { withFileTypes: true }),
      timeoutMs,
    );
    const selected = names
      .filter((entry) => !prefix || entry.name.toLowerCase().startsWith(prefix.toLowerCase()))
      .sort((a, b) => {
        const dirDelta = Number(b.isDirectory()) - Number(a.isDirectory());
        return dirDelta || a.name.localeCompare(b.name);
      })
      .slice(0, 12);
    const entries = await Promise.all(
      selected.map((entry) =>
        buildDirectoryEntry(path.join(parent, entry.name), entry.name, timeoutMs),
      ),
    );
    return entries.filter((entry): entry is PcDirectoryEntry => entry !== null);
  } catch {
    return [];
  }
}

export async function handleResolvePcPath(
  input: RpcInput<typeof resolvePcPathRpc>,
  options: PcFilesOptions = {},
): Promise<RpcOutput<typeof resolvePcPathRpc>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FS_TIMEOUT_MS;
  const normalized = normalizePcPathInput(input.path, options);
  if (!normalized.path) {
    return {
      ok: false,
      kind: normalized.devicePath ? "access_denied" : "error",
      inputPath: input.path,
      normalizedPath: null,
      name: fileBasenameCrossPlatform(input.path),
      sizeBytes: null,
      modifiedAt: null,
      sensitive: false,
      error: normalized.error,
      errorCode: normalized.errorCode,
      completions: [],
    };
  }
  const targetPath = normalized.path;
  const result = await statPcEntry(targetPath, timeoutMs);
  if (!result.ok) {
    const code = errorCode(result.error);
    const accessDenied = code === "EACCES" || code === "EPERM";
    const missing = code === "ENOENT" || code === "ENOTDIR";
    return {
      ok: false,
      kind: accessDenied ? "access_denied" : missing ? "not_found" : "error",
      inputPath: input.path,
      normalizedPath: targetPath,
      name: fileBasenameCrossPlatform(targetPath),
      sizeBytes: null,
      modifiedAt: null,
      sensitive: isSensitiveFilePath(targetPath),
      error:
        code === "PATH_TIMEOUT"
          ? "路径响应超时，可能是无法访问的网络位置"
          : accessDenied
            ? "没有权限访问该路径"
            : missing
              ? "路径不存在"
              : "无法读取该路径",
      errorCode: code,
      completions: missing ? await buildCompletions(targetPath, timeoutMs) : [],
    };
  }
  return {
    ok: true,
    kind: result.stat.isDirectory()
      ? process.platform === "win32" && /^[A-Za-z]:\\$/.test(targetPath)
        ? "drive_root"
        : "directory"
      : "file",
    inputPath: input.path,
    normalizedPath: targetPath,
    name: fileBasenameCrossPlatform(targetPath) || targetPath,
    sizeBytes: result.stat.isDirectory() ? null : result.stat.size,
    modifiedAt: result.stat.mtime ? result.stat.mtime.toISOString() : null,
    sensitive: isSensitiveFilePath(targetPath),
    error: null,
    errorCode: null,
    completions: [],
  };
}

function decodeDirectoryCursor(cursor: string | null | undefined): number {
  if (!cursor) return 0;
  const parsed = Number.parseInt(cursor, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export async function handleListPcDirectory(
  input: RpcInput<typeof listPcDirectoryRpc>,
  options: PcFilesOptions = {},
): Promise<RpcOutput<typeof listPcDirectoryRpc>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FS_TIMEOUT_MS;
  const limit = Math.max(1, Math.min(200, input.limit ?? DEFAULT_DIRECTORY_LIMIT));
  if (input.path === "pc://drives") {
    const entries = await enumerateDrives(timeoutMs);
    const offset = decodeDirectoryCursor(input.cursor);
    return {
      ok: true,
      path: input.path,
      parentPath: null,
      entries: entries.slice(offset, offset + limit),
      nextCursor: offset + limit < entries.length ? String(offset + limit) : null,
      totalCount: entries.length,
      capped: false,
      error: null,
      errorCode: null,
    };
  }

  const normalized = normalizePcPathInput(input.path, options);
  if (!normalized.path) {
    return {
      ok: false,
      path: input.path,
      parentPath: null,
      entries: [],
      nextCursor: null,
      totalCount: 0,
      capped: false,
      error: normalized.error,
      errorCode: normalized.errorCode,
    };
  }
  try {
    const stat = await withFsTimeout(fs.promises.stat(normalized.path), timeoutMs);
    if (!stat.isDirectory()) {
      return {
        ok: false,
        path: normalized.path,
        parentPath: parentPath(normalized.path),
        entries: [],
        nextCursor: null,
        totalCount: 0,
        capped: false,
        error: "目标不是目录",
        errorCode: "NOT_A_DIRECTORY",
      };
    }
    const allNames = await withFsTimeout(
      fs.promises.readdir(normalized.path),
      timeoutMs,
    );
    const maxDirectoryScan = Math.max(
      1,
      Math.min(MAX_DIRECTORY_SCAN, options.maxDirectoryScan ?? MAX_DIRECTORY_SCAN),
    );
    const capped = allNames.length > maxDirectoryScan;
    const names = allNames.slice(0, maxDirectoryScan);
    const pending = mapWithConcurrency(names, 24, (name) =>
      buildDirectoryEntry(path.join(normalized.path!, name), name, Math.min(timeoutMs, 2_000)),
    );
    const entries = (await pending).filter(
      (entry): entry is PcDirectoryEntry => entry !== null,
    );
    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      if (input.sort === "modified") {
        const delta = Date.parse(b.modifiedAt ?? "") - Date.parse(a.modifiedAt ?? "");
        if (delta !== 0) return delta;
      }
      return a.name.localeCompare(b.name);
    });
    const offset = decodeDirectoryCursor(input.cursor);
    return {
      ok: true,
      path: normalized.path,
      parentPath: parentPath(normalized.path),
      entries: entries.slice(offset, offset + limit),
      nextCursor: offset + limit < entries.length ? String(offset + limit) : null,
      totalCount: entries.length,
      capped,
      error: null,
      errorCode: null,
    };
  } catch (err) {
    const code = errorCode(err);
    return {
      ok: false,
      path: normalized.path,
      parentPath: parentPath(normalized.path),
      entries: [],
      nextCursor: null,
      totalCount: 0,
      capped: false,
      error:
        code === "PATH_TIMEOUT"
          ? "目录响应超时，可能是无法访问的网络位置"
          : code === "EACCES" || code === "EPERM"
            ? "没有读取目录的权限"
            : code === "ENOENT"
              ? "目录不存在"
              : "无法读取目录",
      errorCode: code,
    };
  }
}

async function metaToPcItem(params: {
  targetPath: string;
  session?: SessionDescriptor | null;
  source: RawPcFileItem["source"];
  timeoutMs: number;
  statCache?: Map<string, CachedStatResult>;
}): Promise<RawPcFileItem | null> {
  const statKey = comparablePath(params.targetPath);
  let statPromise = params.statCache?.get(statKey);
  if (!statPromise) {
    statPromise = statPcEntry(params.targetPath, params.timeoutMs);
    params.statCache?.set(statKey, statPromise);
  }
  const result = await statPromise;
  if (!result.ok || !result.stat.isFile()) return null;
  return {
    path: params.targetPath,
    name: fileBasenameCrossPlatform(params.targetPath),
    extension: fileExtensionLower(params.targetPath),
    sizeBytes: result.stat.size,
    modifiedAt: result.stat.mtime.toISOString(),
    sensitive: isSensitiveFilePath(params.targetPath),
    source: params.source,
    sessionUri: params.session?.sessionUri ?? null,
    sessionTitle: params.session?.title ?? null,
  };
}

async function defaultResolvePcSessionContext(
  sessionUri: string,
  chatUri?: string | null,
): Promise<{ workspaceRoots: string[]; referencedPaths: string[] }> {
  const result = await fetchSessionDetail(sessionUri, {
    turns: 50,
    ...(chatUri ? { chat: chatUri } : {}),
  });
  return collectSessionPreviewContextFromDetail(result.detail);
}

const PC_FILES_SESSION_LIST_INPUT = {
  all: true,
  archived: false,
  includeArchived: true,
  includeContentActivity: false,
  updateLastLs: false,
  prioritizePinned: false,
} as const;

async function defaultListPcSessions(
  listSessions: NonNullable<PcFilesOptions["listSessions"]> = fetchBridgeSessions,
): Promise<{
  sessions: Array<{
    resource: string;
    title?: string | null;
    modifiedAt?: string | null;
    contentActivityAt?: string | null;
    defaultChat?: string | null;
    workingDirectories?: string[];
  }>;
}> {
  const result = await listSessions(PC_FILES_SESSION_LIST_INPUT);
  return { sessions: result.sessions };
}

function sessionDescriptors(
  sessions: Array<{
    resource: string;
    title?: string | null;
    modifiedAt?: string | null;
    contentActivityAt?: string | null;
    defaultChat?: string | null;
    workingDirectories?: string[];
  }>,
): SessionDescriptor[] {
  return sessions.map((session) => ({
    sessionUri: session.resource,
    sessionId: sessionIdFromResource(session.resource),
    title: session.title?.trim() || "(未命名对话)",
    modifiedAt: session.contentActivityAt ?? session.modifiedAt ?? null,
    defaultChat: session.defaultChat ?? null,
    workspaceRoots: (session.workingDirectories ?? []).filter(Boolean),
  }));
}

async function scanSessionOutputFiles(
  session: SessionDescriptor,
  sessionStateDir: string,
  timeoutMs: number,
  statCache: Map<string, CachedStatResult>,
): Promise<RawPcFileItem[]> {
  if (!session.sessionId) return [];
  const filesDir = path.join(sessionStateDir, session.sessionId, "files");
  try {
    const names = await withFsTimeout(fs.promises.readdir(filesDir), timeoutMs);
    const entries = await Promise.all(
      names.map((name) =>
        metaToPcItem({
          targetPath: path.join(filesDir, name),
          session,
          source: "session_output",
          timeoutMs: Math.min(timeoutMs, 1_500),
          statCache,
        }),
      ),
    );
    return entries
      .filter((entry): entry is RawPcFileItem => entry !== null)
      .sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt))
      .slice(0, MAX_FILES_PER_SESSION);
  } catch {
    return [];
  }
}

async function discoverLocalSessionDescriptors(
  sessionStateDir: string,
  existing: readonly SessionDescriptor[],
  timeoutMs: number,
): Promise<SessionDescriptor[]> {
  try {
    const names = await withFsTimeout(fs.promises.readdir(sessionStateDir), timeoutMs);
    const ids = names.filter((name) => /^[a-z0-9][a-z0-9._-]{5,80}$/i.test(name));
    const existingIds = new Set(existing.map((session) => session.sessionId).filter(Boolean));
    const rows = await Promise.all(
      ids
        .filter((id) => !existingIds.has(id))
        .slice(0, MAX_LOCAL_SESSION_SCAN)
        .map(async (id): Promise<SessionDescriptor | null> => {
          const stat = await statPcEntry(path.join(sessionStateDir, id), Math.min(timeoutMs, 1_500));
          return stat.ok && stat.stat.isDirectory()
            ? {
                sessionUri: `ahp-session:/${id}`,
                sessionId: id,
                title: `历史对话 #${id.slice(0, 8)}`,
                modifiedAt: stat.stat.mtime.toISOString(),
                defaultChat: null,
                workspaceRoots: [],
              }
            : null;
        }),
    );
    return rows
      .filter((row): row is SessionDescriptor => row !== null)
      .sort((a, b) => Date.parse(b.modifiedAt ?? "") - Date.parse(a.modifiedAt ?? ""))
      .slice(0, MAX_LOCAL_SESSION_SCAN);
  } catch {
    return [];
  }
}

function exactLocalSessionDescriptor(
  sessionUri: string,
  chatUri: string | null,
  sessionStateDir: string,
): SessionDescriptor {
  const sessionId = sessionIdFromResource(sessionUri);
  const cached = sessionDescriptors(readLastLs()).find(
    (session) => session.sessionUri === sessionUri,
  );
  if (cached) return cached;
  const stat = sessionId ? (() => {
    try {
      return fs.statSync(path.join(sessionStateDir, sessionId));
    } catch {
      return null;
    }
  })() : null;
  return {
    sessionUri,
    sessionId,
    title: "当前对话",
    modifiedAt: stat?.isDirectory() ? stat.mtime.toISOString() : null,
    defaultChat: chatUri,
    workspaceRoots: [],
  };
}

async function scanSessionReferencedFiles(
  session: SessionDescriptor,
  chatUri: string | null,
  resolveContext: NonNullable<PcFilesOptions["resolveSessionContext"]> | null,
  timeoutMs: number,
  extraReferences: readonly SessionArtifactPathCandidate[] = [],
  statCache?: Map<string, CachedStatResult>,
  restrictTranscriptToWorkspace = false,
  pathQuery = "",
): Promise<RawPcFileItem[]> {
  if (!session.sessionUri) return [];
  let context: Awaited<ReturnType<NonNullable<PcFilesOptions["resolveSessionContext"]>>> = {
    workspaceRoots: session.workspaceRoots,
    referencedPaths: [],
  };
  if (resolveContext) {
    try {
      context = await withFsTimeout(
        resolveContext(session.sessionUri, chatUri),
        timeoutMs,
        "CONTEXT_TIMEOUT",
      );
    } catch {
      // Transcript-derived references below still provide useful local results.
    }
  }
  const roots = normalizedWorkspaceRoots([
    ...context.workspaceRoots,
    ...session.workspaceRoots,
  ]);
  const root = roots[0] ?? "";
  const targets = new Map<string, string>();
  const transcriptPaths = [...extraReferences]
    .sort(
      (left, right) =>
        (Date.parse(right.activityAt || "") || 0) -
        (Date.parse(left.activityAt || "") || 0),
    )
    .map((candidate) => candidate.path);
  try {
    const acpReferences = pathQuery
      ? context.referencedPaths.filter((rawPath) =>
          artifactPathMatchesQuery(rawPath, pathQuery),
        )
      : context.referencedPaths;
    const references = pathQuery
      ? [
          ...transcriptPaths.map((value) => ({ value, transcript: true })),
          ...acpReferences.map((value) => ({ value, transcript: false })),
        ]
      : [
          ...acpReferences.map((value) => ({ value, transcript: false })),
          ...transcriptPaths.map((value) => ({ value, transcript: true })),
        ];
    const targetLimit =
      MAX_REFERENCES_PER_SESSION +
      (pathQuery ? Math.min(transcriptPaths.length, 128) : 0);
    for (let index = 0; index < references.length; index += 1) {
      const reference = references[index];
      const rawRef = reference.value;
      const normalized = normalizePcPathInput(rawRef, {
        homeDir: os.homedir(),
        platform: process.platform,
      });
      if (!normalized.path) continue;
      let target = normalized.path;
      if (!path.isAbsolute(target) && root) {
        target = path.resolve(root, target);
      }
      if (!path.isAbsolute(target) || isWindowsDevicePath(target)) continue;
      if (
        restrictTranscriptToWorkspace &&
        reference.transcript &&
        !pathInsideWorkspaceRoots(target, roots)
      ) {
        continue;
      }
      targets.set(comparablePath(target), target);
      if (targets.size >= targetLimit) break;
      if (index > 0 && index % 32 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    const entries = await mapWithConcurrency(
      [...targets.values()],
      12,
      (targetPath) =>
        metaToPcItem({
          targetPath,
          session,
          source: "chat_reference",
          timeoutMs: Math.min(timeoutMs, 1_500),
          statCache,
        }),
    );
    return entries.filter((entry): entry is RawPcFileItem => entry !== null);
  } catch {
    return [];
  }
}

function buildQuickRoots(
  homeDir: string,
  sessions: readonly SessionDescriptor[],
): PcFilesListResult["quickRoots"] {
  const roots: PcFilesListResult["quickRoots"] = [
    { key: "computer", label: "此电脑", path: "pc://drives", available: true },
    { key: "home", label: "用户主目录", path: homeDir, available: true },
    { key: "desktop", label: "桌面", path: path.join(homeDir, "Desktop"), available: true },
    { key: "documents", label: "文档", path: path.join(homeDir, "Documents"), available: true },
    { key: "downloads", label: "下载", path: path.join(homeDir, "Downloads"), available: true },
  ];
  const seen = new Set(roots.map((root) => comparablePath(root.path)));
  for (const session of sessions) {
    for (const root of session.workspaceRoots) {
      const key = comparablePath(root);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      roots.push({
        key: "workspace",
        label: fileBasenameCrossPlatform(root) || root,
        path: root,
        available: true,
      });
      if (roots.filter((entry) => entry.key === "workspace").length >= 6) break;
    }
    if (roots.filter((entry) => entry.key === "workspace").length >= 6) break;
  }
  for (const root of roots) {
    if (root.key === "computer") continue;
    try {
      root.available = fs.statSync(root.path).isDirectory();
    } catch {
      root.available = false;
    }
  }
  return roots;
}

async function stateItems(
  records: Array<{ path: string; updatedAt: string }>,
  source: "pinned" | "recent_open",
  timeoutMs: number,
): Promise<PcFileItem[]> {
  const entries = await Promise.all(
    records.map(async (record) => {
      const item = await metaToPcItem({
        targetPath: record.path,
        source,
        timeoutMs,
      });
      return item ? { ...item, modifiedAt: record.updatedAt } : null;
    }),
  );
  return foldPcFileVersions(
    entries.filter((entry): entry is RawPcFileItem => entry !== null),
  );
}

export async function handleListPcFiles(
  input: RpcInput<typeof listPcFilesRpc>,
  options: PcFilesOptions = {},
): Promise<RpcOutput<typeof listPcFilesRpc>> {
  const homeDir = options.homeDir ?? os.homedir();
  const sessionStateDir =
    options.sessionStateDir ?? path.join(homeDir, ".copilot", "session-state");
  const timeoutMs = options.timeoutMs ?? DEFAULT_FS_TIMEOUT_MS;
  const limit = Math.max(1, Math.min(1000, input.limit ?? MAX_TOTAL_FILES));
  const query = input.query?.trim() ?? "";
  const resolveContext = options.resolveSessionContext ?? defaultResolvePcSessionContext;

  let sessions: SessionDescriptor[] = [];
  let warning: string | null = null;
  if (input.sessionUri) {
    sessions = [
      exactLocalSessionDescriptor(
        input.sessionUri.trim(),
        input.chatUri ?? null,
        sessionStateDir,
      ),
    ];
  } else {
    try {
      const listResult = await withFsTimeout(
        defaultListPcSessions(options.listSessions),
        Math.max(timeoutMs, SESSION_LIST_TIMEOUT_MS),
        "SESSION_LIST_TIMEOUT",
      );
      sessions = sessionDescriptors(listResult.sessions);
    } catch (err) {
      warning = `Agent Host 离线或暂时不可用：仅显示本机已保存文件（${errorCode(err)}）`;
      sessions = sessionDescriptors(readLastLs());
    }
    sessions.push(
      ...await discoverLocalSessionDescriptors(sessionStateDir, sessions, timeoutMs),
    );
    sessions.sort((a, b) => Date.parse(b.modifiedAt ?? "") - Date.parse(a.modifiedAt ?? ""));
    if (!query) {
      sessions = sessions.slice(0, MAX_GLOBAL_RECENT_SESSIONS);
    }
  }
  if (input.sessionUri) sessions = sessions.slice(0, 1);

  const rawFiles: RawPcFileItem[] = [];
  const statCache = new Map<string, CachedStatResult>();
  const outputBatches = await mapWithConcurrency(
    sessions,
    4,
    (session) => scanSessionOutputFiles(session, sessionStateDir, timeoutMs, statCache),
  );
  for (const batch of outputBatches) rawFiles.push(...batch);
  const artifactIndexSessions = input.sessionUri || query
    ? sessions
    : sessions.slice(0, MAX_DEFAULT_DEEP_INDEX_SESSIONS);
  const transcriptReferences = await withFsTimeout(
    (options.resolveTranscriptReferences
      ? options.resolveTranscriptReferences(artifactIndexSessions.map((session) => session.sessionUri).filter(Boolean) as string[])
      : readSessionArtifactPathIndex(
          artifactIndexSessions.map((session) => session.sessionUri).filter(Boolean) as string[],
          {
            stateDir: sessionStateDir,
            ...(query ? {
              maxBytes: 512 * 1024,
              pathQuery: query,
            } : {}),
          },
        )),
    Math.max(15_000, timeoutMs),
    "TRANSCRIPT_FILE_INDEX_TIMEOUT",
  ).catch((err) => {
    warning ??= `会话文件索引暂时不可用（${errorCode(err)}），仅显示已解析的最近引用`;
    return new Map<string, SessionArtifactPathCandidate[]>();
  });
  let transcriptTargets = [...transcriptReferences]
    .flatMap(([sessionUri, candidates]) =>
      candidates.map((candidate) => ({ sessionUri, candidate })),
    )
    .filter(({ candidate }) =>
      !query ||
      artifactPathMatchesQuery(candidate.path, query),
    )
    .sort(
      (left, right) =>
        (Date.parse(right.candidate.activityAt || "") || 0) -
        (Date.parse(left.candidate.activityAt || "") || 0),
    )
    .slice(0, query ? Number.MAX_SAFE_INTEGER : MAX_TRANSCRIPT_TARGETS);
  if (query) {
    const strongBasenames = new Set(
      transcriptTargets
        .filter(({ candidate }) => isStrongArtifactPath(candidate.path))
        .map(({ candidate }) => fileBasenameCrossPlatform(candidate.path).toLowerCase()),
    );
    transcriptTargets = transcriptTargets.filter(({ candidate }) =>
      !strongBasenames.has(fileBasenameCrossPlatform(candidate.path).toLowerCase()) ||
      isStrongArtifactPath(candidate.path),
    );
  }
  const useAcpReferences =
    !query ||
    Boolean(input.sessionUri) ||
    transcriptTargets.length === 0;
  const boundedTranscriptReferences = new Map<string, SessionArtifactPathCandidate[]>();
  for (const { sessionUri, candidate } of transcriptTargets) {
    const current = boundedTranscriptReferences.get(sessionUri) ?? [];
    current.push(candidate);
    boundedTranscriptReferences.set(sessionUri, current);
  }
  const referenceSessions = sessions.slice(0, input.sessionUri ? 1 : MAX_REFERENCE_SESSIONS);
  const referenceBatches = await mapWithConcurrency(
    sessions,
    4,
    (session, index) =>
      scanSessionReferencedFiles(
        session,
        input.sessionUri ? (input.chatUri ?? null) : (session.defaultChat ?? null),
        useAcpReferences && index < referenceSessions.length
          ? resolveContext
          : null,
        timeoutMs,
        session.sessionUri
          ? boundedTranscriptReferences.get(session.sessionUri) ?? []
          : [],
        statCache,
        !query && boundedTranscriptReferences.has(session.sessionUri ?? ""),
        query,
      ),
  );
  for (const batch of referenceBatches) rawFiles.push(...batch);

  const deduped = new Map<string, RawPcFileItem>();
  for (const item of rawFiles) {
    const key = `${item.sessionUri ?? ""}\u0000${comparablePath(item.path)}`;
    const existing = deduped.get(key);
    if (!existing || Date.parse(item.modifiedAt) > Date.parse(existing.modifiedAt)) {
      deduped.set(key, item);
    }
  }
  const folded = foldPcFileVersions([...deduped.values()])
    .filter((item) =>
      !query ||
      pcFileMatchesQuery(item, query),
    )
    .slice(0, limit);
  const groups = groupPcFilesBySession(folded).map((group) => ({
    ...group,
    truncated: group.items.length >= MAX_FILES_PER_SESSION,
  }));

  const uiState = readUiState();
  const pinned = await stateItems(uiState.pcPinnedFiles ?? [], "pinned", timeoutMs);
  const recentlyOpened = await stateItems(
    uiState.pcRecentlyOpenedFiles ?? [],
    "recent_open",
    timeoutMs,
  );
  return {
    ok: true,
    groups,
    pinned,
    recentlyOpened: recentlyOpened.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt)),
    quickRoots: buildQuickRoots(homeDir, sessions),
    generatedAt: new Date().toISOString(),
    warning,
  };
}

export async function handlePreviewPcFile(
  input: RpcInput<typeof previewPcFileRpc>,
  options: PcFilesOptions = {},
): Promise<RpcOutput<typeof previewPcFileRpc>> {
  const normalized = normalizePcPathInput(input.path, options);
  if (!normalized.path) {
    return {
      ok: false,
      kind: normalized.devicePath ? "access_denied" : "error",
      resolvedPath: null,
      displayPath: input.path,
      relativePath: null,
      fileName: fileBasenameCrossPlatform(input.path),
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
      scope: "unknown",
      error: normalized.error,
      errorCode: normalized.errorCode,
      sensitive: false,
      requiresSensitiveConfirmation: false,
    };
  }
  const targetPath = normalized.path;
  const sensitive = isSensitiveFilePath(targetPath);
  const result = await withFsTimeout(
    handleFilePreview(
      {
        sessionUri: "pc-files:global",
        rawPath: targetPath,
        windowStartLine: input.windowStartLine,
        maxLines: input.maxLines ?? 2000,
        maxBytes: input.maxBytes ?? 1_048_576,
        allowExternalAbsolute: true,
      },
      {
        homeDir: options.homeDir,
        globalAccess: true,
        confirmSensitive: input.confirmSensitive === true,
        resolveSessionContext: async () => ({ workspaceRoots: [], referencedPaths: [] }),
      },
    ),
    options.timeoutMs ?? 8_000,
    "PREVIEW_TIMEOUT",
  );
  return {
    ...result,
    sensitive,
    requiresSensitiveConfirmation: result.errorCode === "SENSITIVE_CONFIRM_REQUIRED",
  };
}
